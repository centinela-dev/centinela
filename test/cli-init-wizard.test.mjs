import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
    const cfg = JSON.parse(await readFile(path.join(dir, '.github/centinela.json'), 'utf8'));
    assert.deepEqual(cfg.stack, ['react', 'node-server']);
    resolveConfig(cfg);

    // Selecting 'none' writes stack: []
    const dirNone = await mkdtemp(path.join(tmpdir(), 'centinela-wizard-stack-none-'));
    try {
      const ttyNone = makeMockTty('\nnone\n\n\n2\nn\ny\n');
      const resNone = await runInitCli([], () => {}, {
        input: ttyNone.input,
        output: ttyNone.output,
        cwd: dirNone,
        env: {},
      });
      assert.equal(resNone.written, true);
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
    assert.match(out, /centinela doctor --dir "my repo"/);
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
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('formatNextSteps formats doctor --dir and omits event policy warning in team mode', () => {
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
});
