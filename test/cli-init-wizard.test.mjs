import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  EVENT_POLICY_WARNING,
  detectRepoPacks,
  formatNextSteps,
  runInitCli,
  runInitWizard,
  scaffoldForRepo,
  shouldRunInitWizard,
  writeInitFiles,
} from '../src/cli-init.mjs';
import { isCiEnv } from '../src/cli-init-wizard.mjs';
import { runCli } from '../src/cli.mjs';
import { resolveConfig } from '../src/lib/config.mjs';

function makeMockTty(answers = null, { withRawMode = false } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = true;
  output.isTTY = true;
  let rawMode = false;
  if (withRawMode) {
    input.isRaw = false;
    input.setRawMode = value => {
      rawMode = Boolean(value);
      input.isRaw = rawMode;
    };
  }
  const chunks = [];
  output.on('data', chunk => chunks.push(chunk.toString('utf8')));
  if (answers !== null) {
    input.end(answers);
  }
  return {
    input,
    output,
    getOutput: () => chunks.join(''),
    getRawMode: () => rawMode,
  };
}

test('isCiEnv and shouldRunInitWizard gate interactive mode strictly', async () => {
  assert.equal(isCiEnv({}), false);
  assert.equal(isCiEnv({ CI: '' }), false);
  assert.equal(isCiEnv({ CI: 'false' }), false);
  assert.equal(isCiEnv({ CI: '0' }), false);
  assert.equal(isCiEnv({ CI: 'true' }), true);
  assert.equal(isCiEnv({ CI: '1' }), true);
  assert.equal(isCiEnv({ GITHUB_ACTIONS: 'true' }), true);

  const ttyIn = { isTTY: true };
  const ttyOut = { isTTY: true };
  const nonTty = { isTTY: false };

  assert.equal(shouldRunInitWizard([], { input: ttyIn, output: ttyOut, env: {} }), true);
  assert.equal(shouldRunInitWizard([], { input: ttyIn, output: ttyOut, env: { CI: 'false' } }), true);
  assert.equal(shouldRunInitWizard([], { input: nonTty, output: ttyOut, env: {} }), false);
  assert.equal(shouldRunInitWizard([], { input: ttyIn, output: nonTty, env: {} }), false);
  assert.equal(shouldRunInitWizard([], { input: ttyIn, output: ttyOut, env: { CI: 'true' } }), false);
  assert.equal(
    shouldRunInitWizard([], { input: ttyIn, output: ttyOut, env: { GITHUB_ACTIONS: 'true' } }),
    false
  );
  assert.equal(shouldRunInitWizard(['--non-interactive'], { input: ttyIn, output: ttyOut, env: {} }), false);
  assert.equal(shouldRunInitWizard(['--mode=team'], { input: ttyIn, output: ttyOut, env: {} }), false);
  assert.equal(shouldRunInitWizard(['--help'], { input: ttyIn, output: ttyOut, env: {} }), false);

  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-gate-'));
  try {
    // Non-TTY returns synchronous dry-run plan (not a Promise).
    const logs = [];
    const nonTtyResult = runInitCli([], msg => logs.push(msg), {
      input: nonTty,
      output: nonTty,
      cwd: dir,
      env: {},
    });
    assert.equal(typeof nonTtyResult?.then, 'undefined');
    assert.equal(logs.at(-1), 'Pass --write to write these files.');

    // CI=true bypasses wizard synchronously even with TTY streams.
    const ciLogs = [];
    const ciResult = runInitCli([], msg => ciLogs.push(msg), {
      input: ttyIn,
      output: ttyOut,
      cwd: dir,
      env: { CI: 'true' },
    });
    assert.equal(typeof ciResult?.then, 'undefined');
    assert.equal(ciLogs.at(-1), 'Pass --write to write these files.');

    // --non-interactive bypasses wizard synchronously on a TTY without Unknown option error.
    const flagLogs = [];
    const flagResult = runInitCli(['--non-interactive', `--dir=${dir}`], msg => flagLogs.push(msg), {
      input: ttyIn,
      output: ttyOut,
      cwd: dir,
      env: {},
    });
    assert.equal(typeof flagResult?.then, 'undefined');
    assert.equal(flagLogs.at(-1), 'Pass --write to write these files.');

    // TTY with CI=false launches the async wizard.
    const tty = makeMockTty('\n\n\n\n\n\n\n\n');
    const wizLogs = [];
    const wizPromise = runInitCli([], msg => wizLogs.push(msg), {
      input: tty.input,
      output: tty.output,
      cwd: dir,
      env: { CI: 'false' },
    });
    assert.equal(typeof wizPromise?.then, 'function');
    const wizResult = await wizPromise;
    assert.equal(wizResult.written, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('wizard happy path with default answers detects packs, validates config, writes files, and prints next steps', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-defaults-'));
  try {
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { react: '^19.0.0' } })
    );
    assert.deepEqual(detectRepoPacks(dir), ['react']);

    // Answers: dir(.), stack(auto), mode(external), ai(none), lang(auto), formality(usted), schedule(N), write(Y)
    const tty = makeMockTty('\n\n\n\n\n\n\n\n');
    const logs = [];
    const result = await runInitCli([], msg => logs.push(msg), {
      input: tty.input,
      output: tty.output,
      cwd: dir,
      env: {},
    });

    assert.equal(result.written, true);
    assert.equal(result.aborted, false);
    const joined = logs.join('\n');
    assert.match(joined, /Detected stack packs: react/);
    assert.match(joined, /--- \.github\/centinela\.json ---/);
    assert.match(joined, /--- \.github\/workflows\/centinela\.yml ---/);
    assert.ok(joined.includes(EVENT_POLICY_WARNING));
    assert.match(joined, /centinela doctor/);
    assert.doesNotMatch(joined, /gh secret set/);

    const writtenConfig = JSON.parse(await readFile(path.join(dir, '.github/centinela.json'), 'utf8'));
    assert.equal(writtenConfig.stack, 'auto');
    assert.equal(writtenConfig.ai.autoReview, 'off');
    assert.equal(writtenConfig.mode, undefined);
    resolveConfig(writtenConfig);

    const writtenWorkflow = await readFile(path.join(dir, '.github/workflows/centinela.yml'), 'utf8');
    assert.match(writtenWorkflow, /pull_request_target:/);
    assert.doesNotMatch(writtenWorkflow, /schedule:/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('wizard supports anthropic, openai, gemini, and wif flows with provider-specific next steps', async () => {
  // 1. anthropic + all + es + tu + schedule=y
  const dirAnthropic = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-anthropic-'));
  try {
    const tty = makeMockTty('\n\n3\n2\n3\n2\ny\ny\n');
    const logs = [];
    const res = await runInitWizard({
      input: tty.input,
      output: tty.output,
      log: msg => logs.push(msg),
      cwd: dirAnthropic,
    });
    assert.equal(res.written, true);
    const cfg = JSON.parse(await readFile(path.join(dirAnthropic, '.github/centinela.json'), 'utf8'));
    assert.equal(cfg.mode, 'all');
    assert.equal(cfg.ai.provider, 'anthropic');
    assert.equal(cfg.ai.autoReview, 'tiered');
    assert.deepEqual(cfg.language, { output: 'es', formality: 'tu' });
    resolveConfig(cfg);

    const wf = await readFile(path.join(dirAnthropic, '.github/workflows/centinela.yml'), 'utf8');
    assert.match(wf, /pull_request_target:/);
    assert.match(wf, /schedule:/);

    const out = logs.join('\n');
    assert.match(out, /gh secret set ANTHROPIC_API_KEY/);
    assert.ok(out.includes(EVENT_POLICY_WARNING));
    assert.match(out, /centinela doctor/);
  } finally {
    await rm(dirAnthropic, { recursive: true, force: true });
  }

  // 2. openai + team + en (skips Spanish formality prompt!) + schedule=n
  const dirOpenAi = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-openai-'));
  try {
    // Notice only 7 answers because formality is skipped when language is en!
    const tty = makeMockTty('\n\nteam\nopenai\nen\nn\ny\n');
    const logs = [];
    const res = await runInitWizard({
      input: tty.input,
      output: tty.output,
      log: msg => logs.push(msg),
      cwd: dirOpenAi,
      env: {},
      detectRepoPacks,
      scaffoldForRepo,
      writeInitFiles,
    });
    assert.equal(res.written, true);
    const cfg = JSON.parse(await readFile(path.join(dirOpenAi, '.github/centinela.json'), 'utf8'));
    assert.equal(cfg.mode, 'team');
    assert.equal(cfg.ai.provider, 'openai');
    assert.deepEqual(cfg.language, { output: 'en' });
    resolveConfig(cfg);

    const wf = await readFile(path.join(dirOpenAi, '.github/workflows/centinela.yml'), 'utf8');
    assert.match(wf, /\bpull_request:/);
    assert.doesNotMatch(wf, /pull_request_target:/);

    const out = logs.join('\n');
    assert.doesNotMatch(out, /Spanish formality/i);
    assert.doesNotMatch(tty.getOutput(), /Formality/i);
    assert.equal(out.includes(EVENT_POLICY_WARNING), false);
    assert.match(out, /gh secret set OPENAI_API_KEY/);
    assert.match(out, /gh variable set OPENAI_BASE_URL --body https:\/\/openrouter\.ai\/api\/v1/);
  } finally {
    await rm(dirOpenAi, { recursive: true, force: true });
  }

  // 3. gemini + external + auto + usted + schedule=n
  const dirGemini = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-gemini-'));
  try {
    const tty = makeMockTty('\n\n1\n4\n1\n1\nn\ny\n');
    const logs = [];
    const res = await runInitWizard({
      input: tty.input,
      output: tty.output,
      log: msg => logs.push(msg),
      cwd: dirGemini,
      env: {},
      detectRepoPacks,
      scaffoldForRepo,
      writeInitFiles,
    });
    assert.equal(res.written, true);
    const cfg = JSON.parse(await readFile(path.join(dirGemini, '.github/centinela.json'), 'utf8'));
    assert.equal(cfg.ai.provider, 'gemini');
    resolveConfig(cfg);
    assert.match(logs.join('\n'), /gh secret set GEMINI_API_KEY/);
  } finally {
    await rm(dirGemini, { recursive: true, force: true });
  }

  // 4. wif + external + en + schedule=n
  const dirWif = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-wif-'));
  try {
    const tty = makeMockTty('\n\n1\n5\n2\nn\ny\n');
    const logs = [];
    const res = await runInitWizard({
      input: tty.input,
      output: tty.output,
      log: msg => logs.push(msg),
      cwd: dirWif,
      env: {},
      detectRepoPacks,
      scaffoldForRepo,
      writeInitFiles,
    });
    assert.equal(res.written, true);
    const out = logs.join('\n');
    assert.match(out, /gh variable set ANTHROPIC_FEDERATION_RULE_ID/);
    assert.match(out, /gh variable set ANTHROPIC_ORGANIZATION_ID/);
    assert.match(out, /gh variable set ANTHROPIC_SERVICE_ACCOUNT_ID/);
    assert.match(out, /gh variable set ANTHROPIC_WORKSPACE_ID/);
  } finally {
    await rm(dirWif, { recursive: true, force: true });
  }
});

test('wizard custom stack selection re-prompts on unknown pack IDs and validates custom/none stacks', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-stack-'));
  try {
    // Unknown pack 'bogus' re-prompts, then 'react, node-server' succeeds.
    const tty = makeMockTty('\nbogus\nreact, node-server\n\n\n2\nn\ny\n');
    const logs = [];
    const res = await runInitCli([], msg => logs.push(msg), {
      input: tty.input,
      output: tty.output,
      cwd: dir,
      env: {},
    });
    assert.equal(res.written, true);
    assert.match(logs.join('\n'), /Unknown stack pack/i);
    assert.match(
      logs.join('\n'),
      /Wrote \.github\/centinela\.json and \.github\/workflows\/centinela\.yml \(react, node-server\)/
    );
    const cfg = JSON.parse(await readFile(path.join(dir, '.github/centinela.json'), 'utf8'));
    assert.deepEqual(cfg.stack, ['react', 'node-server']);
    resolveConfig(cfg);

    // Selecting 'none' in a Go repo writes stack: [] and logs (generic), not (go).
    const dirNone = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-stack-none-'));
    try {
      await writeFile(path.join(dirNone, 'go.mod'), 'module example.com/demo\n');
      const ttyNone = makeMockTty('\nnone\n\n\n2\nn\ny\n');
      const noneLogs = [];
      const resNone = await runInitCli([], msg => noneLogs.push(msg), {
        input: ttyNone.input,
        output: ttyNone.output,
        cwd: dirNone,
        env: {},
      });
      assert.equal(resNone.written, true);
      assert.match(
        noneLogs.join('\n'),
        /Wrote \.github\/centinela\.json and \.github\/workflows\/centinela\.yml \(generic\)/
      );
      const cfgNone = JSON.parse(await readFile(path.join(dirNone, '.github/centinela.json'), 'utf8'));
      assert.deepEqual(cfgNone.stack, []);
      resolveConfig(cfgNone);
    } finally {
      await rm(dirNone, { recursive: true, force: true });
    }

    // scaffoldForRepo rejects unknown pack IDs directly too.
    assert.throws(() => scaffoldForRepo({ dir, stack: ['not-a-pack'] }), /invalid stack pack/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('wizard decline write and existing-file overwrite safeguard preserve existing files by default', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-overwrite-'));
  try {
    // 1. Decline write on fresh repo writes nothing.
    const ttyDecline = makeMockTty('\n\n\n\n2\nn\nn\n');
    const declineLogs = [];
    const declineRes = await runInitCli([], msg => declineLogs.push(msg), {
      input: ttyDecline.input,
      output: ttyDecline.output,
      cwd: dir,
      env: {},
    });
    assert.equal(declineRes.written, false);
    assert.equal(declineRes.aborted, false);
    assert.equal(existsSync(path.join(dir, '.github/centinela.json')), false);
    assert.equal(existsSync(path.join(dir, '.github/workflows/centinela.yml')), false);
    assert.match(declineLogs.join('\n'), /No files were written/);

    // 2. Existing file triggers warning and defaults Enter to no (leaves original intact).
    await mkdir(path.join(dir, '.github'), { recursive: true });
    const sentinel = '{"custom":"keep-me"}\n';
    await writeFile(path.join(dir, '.github/centinela.json'), sentinel);

    const ttyDefaultNo = makeMockTty('\n\n\n\n2\nn\n\n');
    const warnLogs = [];
    const keepRes = await runInitCli([], msg => warnLogs.push(msg), {
      input: ttyDefaultNo.input,
      output: ttyDefaultNo.output,
      cwd: dir,
      env: {},
    });
    assert.equal(keepRes.written, false);
    assert.match(warnLogs.join('\n'), /overwrite existing/i);
    assert.match(ttyDefaultNo.getOutput(), /\[y\/N\]/);
    assert.equal(await readFile(path.join(dir, '.github/centinela.json'), 'utf8'), sentinel);

    // 3. Explicit 'y' overwrites existing file.
    const ttyOverwrite = makeMockTty('\n\n\n\n2\nn\ny\n');
    const overwriteRes = await runInitCli([], () => {}, {
      input: ttyOverwrite.input,
      output: ttyOverwrite.output,
      cwd: dir,
      env: {},
    });
    assert.equal(overwriteRes.written, true);
    const updated = JSON.parse(await readFile(path.join(dir, '.github/centinela.json'), 'utf8'));
    assert.equal(updated.stack, 'auto');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('wizard handles relative subdir with spaces, invalid inputs, premature EOF, and Ctrl-C with setRawMode cleanup', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-edges-'));
  try {
    const subDir = path.join(root, 'my repo');
    await mkdir(subDir);
    await writeFile(path.join(subDir, 'go.mod'), 'module example.com/demo\n');
    await writeFile(path.join(root, 'not-a-dir.txt'), 'hi');

    // Invalid dir (missing), file instead of dir, then valid 'my repo'; invalid mode '9', then '2' (team);
    // valid provider '1' (none); valid lang '2' (en); invalid yes/no 'maybe', then 'n'; write 'y'.
    const tty = makeMockTty('missing-dir\nnot-a-dir.txt\nmy repo\n\n9\n2\n1\n2\nmaybe\nn\ny\n');
    const logs = [];
    const res = await runInitCli([], msg => logs.push(msg), {
      input: tty.input,
      output: tty.output,
      cwd: root,
      env: {},
    });
    assert.equal(res.written, true);
    const out = logs.join('\n');
    assert.match(out, /Detected stack packs: go/);
    assert.match(out, /centinela doctor --dir 'my repo'/);
    assert.equal(existsSync(path.join(subDir, '.github/centinela.json')), true);

    // Premature EOF exits cleanly without hanging or writing files.
    const dirEof = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-eof-'));
    try {
      const ttyEof = makeMockTty('\n\n');
      const eofLogs = [];
      const eofRes = await runInitCli([], msg => eofLogs.push(msg), {
        input: ttyEof.input,
        output: ttyEof.output,
        cwd: dirEof,
        env: {},
      });
      assert.equal(eofRes.written, false);
      assert.equal(eofRes.aborted, true);
      assert.match(eofLogs.join('\n'), /Aborted\. No files were written\./);
      assert.equal(existsSync(path.join(dirEof, '.github/centinela.json')), false);
    } finally {
      await rm(dirEof, { recursive: true, force: true });
    }

    // Ctrl+C (\x03) on real TTY with setRawMode exits cleanly and restores raw mode to false.
    const dirCtrlC = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-ctrlc-'));
    try {
      const ttyRaw = makeMockTty(null, { withRawMode: true });
      const ctrlCLogs = [];
      const pending = runInitCli([], msg => ctrlCLogs.push(msg), {
        input: ttyRaw.input,
        output: ttyRaw.output,
        cwd: dirCtrlC,
        env: {},
      });
      setTimeout(() => ttyRaw.input.write('\x03'), 15);
      const ctrlCRes = await pending;
      assert.equal(ctrlCRes.written, false);
      assert.equal(ctrlCRes.aborted, true);
      assert.equal(ttyRaw.getRawMode(), false);
      assert.match(ctrlCLogs.join('\n'), /Aborted\. No files were written\./);
      assert.equal(existsSync(path.join(dirCtrlC, '.github/centinela.json')), false);
    } finally {
      await rm(dirCtrlC, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runCli preserves synchronous return for non-wizard init and awaits interactive wizard Promise', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-cli-dispatch-'));
  try {
    const helpLogs = [];
    assert.equal(runCli(['init', '--help'], msg => helpLogs.push(msg)), 0);
    assert.match(helpLogs[0], /--non-interactive/);

    const nonIntLogs = [];
    assert.equal(runCli(['init', '--non-interactive', `--dir=${dir}`], msg => nonIntLogs.push(msg)), 0);
    assert.equal(nonIntLogs.at(-1), 'Pass --write to write these files.');

    const tty = makeMockTty('\n\n\n\n2\nn\ny\n');
    const wizLogs = [];
    const ret = runCli(['init'], msg => wizLogs.push(msg), {
      input: tty.input,
      output: tty.output,
      cwd: dir,
      env: {},
    });
    assert.equal(typeof ret?.then, 'function');
    assert.equal(await ret, 0);
    assert.equal(existsSync(path.join(dir, '.github/centinela.json')), true);

    // Clean decline at confirmation exits with 0.
    const dirDecline = await mkdtemp(path.join(tmpdir(), 'centinela-cli-decline-'));
    try {
      const ttyDecline = makeMockTty('\n\n\n\n2\nn\nn\n');
      const declineCode = await runCli(['init'], () => {}, {
        input: ttyDecline.input,
        output: ttyDecline.output,
        cwd: dirDecline,
        env: {},
      });
      assert.equal(declineCode, 0);
    } finally {
      await rm(dirDecline, { recursive: true, force: true });
    }

    // Premature EOF exits with 130 (SIGINT/abort convention).
    const dirEof = await mkdtemp(path.join(tmpdir(), 'centinela-cli-eof-'));
    try {
      const ttyEof = makeMockTty('\n');
      const eofCode = await runCli(['init'], () => {}, {
        input: ttyEof.input,
        output: ttyEof.output,
        cwd: dirEof,
        env: {},
      });
      assert.equal(eofCode, 130);
    } finally {
      await rm(dirEof, { recursive: true, force: true });
    }

    // Ctrl+C (\x03) exits with 130.
    const dirCtrlC = await mkdtemp(path.join(tmpdir(), 'centinela-cli-ctrlc-'));
    try {
      const ttyRaw = makeMockTty(null, { withRawMode: true });
      const pending = runCli(['init'], () => {}, {
        input: ttyRaw.input,
        output: ttyRaw.output,
        cwd: dirCtrlC,
        env: {},
      });
      setTimeout(() => ttyRaw.input.write('\x03'), 15);
      assert.equal(await pending, 130);
    } finally {
      await rm(dirCtrlC, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('wizard and writeInitFiles detect dangling symlinks and refuse to follow symlinks outside repo', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-symlink-'));
  try {
    // (a) Dangling symlink .github/centinela.json -> ../../outside.json
    const repoA = path.join(root, 'repo-a');
    const outsideFile = path.join(root, 'outside.json');
    const configLinkA = path.join(repoA, '.github/centinela.json');
    await mkdir(path.join(repoA, '.github'), { recursive: true });
    await symlink('../../outside.json', configLinkA);
    assert.equal(path.resolve(path.dirname(configLinkA), await readlink(configLinkA)), outsideFile);

    // Wizard detects dangling symlink as existing and defaults overwrite prompt to [y/N].
    const ttyDefault = makeMockTty('\n\n\n\n2\nn\n\n');
    const logs = [];
    const res = await runInitCli([], msg => logs.push(msg), {
      input: ttyDefault.input,
      output: ttyDefault.output,
      cwd: repoA,
      env: {},
    });
    assert.equal(res.written, false);
    assert.match(logs.join('\n'), /overwrite existing.*\.github\/centinela\.json/i);
    assert.match(ttyDefault.getOutput(), /\[y\/N\]/);
    assert.equal(existsSync(outsideFile), false);

    // Even when confirming write (or calling writeInitFiles directly), symlinks are refused.
    const planA = scaffoldForRepo({ dir: repoA, provider: 'none' });
    assert.throws(() => writeInitFiles(repoA, planA), /symlink/i);
    assert.equal(existsSync(outsideFile), false);

    // (b) Symlinked .github directory -> ../outside-github
    const repoB = path.join(root, 'repo-b');
    const outsideDir = path.join(root, 'outside-github');
    const githubLinkB = path.join(repoB, '.github');
    await mkdir(repoB, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink('../outside-github', githubLinkB);
    assert.equal(path.resolve(path.dirname(githubLinkB), await readlink(githubLinkB)), outsideDir);

    const planB = scaffoldForRepo({ dir: repoB, provider: 'none' });
    assert.throws(() => writeInitFiles(repoB, planB), /symlink/i);
    assert.equal(existsSync(path.join(outsideDir, 'centinela.json')), false);
    assert.equal(existsSync(path.join(outsideDir, 'workflows')), false);

    // (c) Symlinked .github/workflows directory and dangling workflow file symlink are also refused.
    const repoC = path.join(root, 'repo-c');
    const outsideWfDir = path.join(root, 'outside-workflows');
    const wfDirLinkC = path.join(repoC, '.github/workflows');
    await mkdir(path.join(repoC, '.github'), { recursive: true });
    await mkdir(outsideWfDir, { recursive: true });
    await symlink('../../outside-workflows', wfDirLinkC);
    assert.equal(path.resolve(path.dirname(wfDirLinkC), await readlink(wfDirLinkC)), outsideWfDir);

    const planC = scaffoldForRepo({ dir: repoC, provider: 'none' });
    assert.throws(() => writeInitFiles(repoC, planC), /symlink/i);
    assert.equal(existsSync(path.join(outsideWfDir, 'centinela.yml')), false);

    const repoD = path.join(root, 'repo-d');
    const outsideWfFile = path.join(root, 'outside.yml');
    const wfFileLinkD = path.join(repoD, '.github/workflows/centinela.yml');
    await mkdir(path.join(repoD, '.github/workflows'), { recursive: true });
    await symlink('../../../outside.yml', wfFileLinkD);
    assert.equal(path.resolve(path.dirname(wfFileLinkD), await readlink(wfFileLinkD)), outsideWfFile);

    const planD = scaffoldForRepo({ dir: repoD, provider: 'none' });
    assert.throws(() => writeInitFiles(repoD, planD), /symlink/i);
    assert.equal(existsSync(outsideWfFile), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writeInitFiles creates a non-existent target directory while still rejecting broken dir symlinks and .github symlinks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-newdir-'));
  try {
    // 1. Non-existent nested target directory is created and written cleanly.
    const nonExistentDir = path.join(root, 'nested', 'new-repo');
    const plan = scaffoldForRepo({ dir: nonExistentDir, provider: 'none' });
    writeInitFiles(nonExistentDir, plan);

    const cfg = JSON.parse(await readFile(path.join(nonExistentDir, '.github/centinela.json'), 'utf8'));
    resolveConfig(cfg);
    assert.equal(existsSync(path.join(nonExistentDir, '.github/workflows/centinela.yml')), true);

    // 2. Non-interactive CLI --dir <new-dir> --write also works end-to-end.
    const cliNewDir = path.join(root, 'cli-new-repo');
    runInitCli(['--dir', cliNewDir, '--write'], () => {}, { cwd: root, env: {} });
    assert.equal(existsSync(path.join(cliNewDir, '.github/centinela.json')), true);
    assert.equal(existsSync(path.join(cliNewDir, '.github/workflows/centinela.yml')), true);

    // 3. Broken symlink at target dir (with or without trailing slash) is rejected without creating the target.
    const brokenDir = path.join(root, 'broken-dir');
    const brokenTarget = path.join(root, 'does-not-exist');
    await symlink('does-not-exist', brokenDir);
    assert.equal(path.resolve(path.dirname(brokenDir), await readlink(brokenDir)), brokenTarget);
    assert.throws(() => writeInitFiles(brokenDir, plan), /symlink/i);
    assert.throws(() => writeInitFiles(`${brokenDir}/`, plan), /symlink/i);
    assert.equal(existsSync(brokenTarget), false);

    // 4. Symlink loop at target dir (with or without trailing slash) is rejected cleanly.
    const loopDir = path.join(root, 'loop-dir');
    await symlink('loop-dir', loopDir);
    assert.throws(() => writeInitFiles(loopDir, plan), /symlink/i);
    assert.throws(() => writeInitFiles(`${loopDir}/`, plan), /symlink/i);

    // 5. Symlink target inside .github is still rejected.
    const symlinkRepo = path.join(root, 'symlink-repo');
    const outsideConfig = path.join(root, 'outside.json');
    const symlinkConfigPath = path.join(symlinkRepo, '.github/centinela.json');
    await mkdir(path.join(symlinkRepo, '.github'), { recursive: true });
    await symlink('../../outside.json', symlinkConfigPath);
    assert.equal(
      path.resolve(path.dirname(symlinkConfigPath), await readlink(symlinkConfigPath)),
      outsideConfig
    );
    assert.throws(() => writeInitFiles(symlinkRepo, plan), /symlink/i);
    assert.equal(existsSync(outsideConfig), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('formatNextSteps formats doctor --dir with POSIX single-quote escaping and omits event policy warning in team mode', () => {
  const sameDir = formatNextSteps({ provider: 'none', mode: 'team', dir: '/tmp/repo', cwd: '/tmp/repo' });
  assert.match(sameDir, /centinela doctor$/m);
  assert.equal(sameDir.includes(EVENT_POLICY_WARNING), false);

  const subDir = formatNextSteps({
    provider: 'anthropic',
    mode: 'external',
    dir: '/tmp/repo/packages/app',
    cwd: '/tmp/repo',
  });
  assert.match(subDir, /gh secret set ANTHROPIC_API_KEY/);
  assert.match(subDir, /centinela doctor --dir packages\/app/);
  assert.ok(subDir.includes(EVENT_POLICY_WARNING));

  const spacedDir = formatNextSteps({
    provider: 'none',
    mode: 'team',
    dir: '/tmp/repo/my repo',
    cwd: '/tmp/repo',
  });
  assert.ok(spacedDir.includes("centinela doctor --dir 'my repo'"));

  const expansionDir = formatNextSteps({
    provider: 'none',
    mode: 'team',
    dir: "/tmp/repo/my$foo`bar`$(id)!$'s",
    cwd: '/tmp/repo',
  });
  assert.ok(expansionDir.includes("centinela doctor --dir 'my$foo`bar`$(id)!$'\\''s'"));

  const tabDir = formatNextSteps({
    provider: 'none',
    mode: 'team',
    dir: '/tmp/repo/tab\tdir',
    cwd: '/tmp/repo',
  });
  assert.ok(tabDir.includes("centinela doctor --dir 'tab\tdir'"));
  assert.equal(tabDir.includes('\\t'), false);
});
