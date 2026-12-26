import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkWorkflows } from '../src/lib/workflows.mjs';

const REPO_ROOT = new URL('../', import.meta.url);
const WORKFLOW_REL = '.github/workflows/reusable-centinela-execute.yml';
const BASH_BIN = existsSync('/bin/bash') ? '/bin/bash' : 'bash';

const readRepoFile = rel => readFile(new URL(rel, REPO_ROOT), 'utf8');
const indentOf = line => line.match(/^ */)[0].length;

/**
 * Parse `on.workflow_call.inputs` from a workflow YAML using indentation.
 * Returns a map of input name -> { description, required, type, default }.
 */
function parseWorkflowInputs(content) {
  const lines = content.split('\n');
  const inputsIdx = lines.findIndex(line => /^    inputs:\s*$/.test(line));
  if (inputsIdx < 0) return {};
  const inputs = {};
  let current = null;
  for (let i = inputsIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const ind = indentOf(line);
    if (ind <= 4) break;
    if (ind === 6) {
      const m = line.match(/^ {6}([\w-]+):\s*$/);
      if (m) {
        current = m[1];
        inputs[current] = {};
      }
      continue;
    }
    if (current && ind === 8) {
      const m = line.match(/^ {8}([\w-]+):\s*(.*)$/);
      if (m) inputs[current][m[1]] = m[2].trim();
    }
  }
  return inputs;
}

/**
 * Extract ordered steps for a named job under `jobs:` using line/indentation structure.
 * Each step has `{ index, name, uses, if, shell, env, run }`.
 */
function extractJobSteps(content, jobName) {
  const lines = content.split('\n');
  const jobHeader = new RegExp(`^  ${jobName}:\\s*$`);
  const jobIdx = lines.findIndex(line => jobHeader.test(line));
  assert.ok(jobIdx >= 0, `Job '${jobName}' not found in workflow`);

  let jobEnd = lines.length;
  for (let i = jobIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() && !lines[i].trim().startsWith('#') && indentOf(lines[i]) <= 2) {
      jobEnd = i;
      break;
    }
  }

  let stepsIdx = -1;
  for (let i = jobIdx + 1; i < jobEnd; i++) {
    if (/^    steps:\s*$/.test(lines[i])) {
      stepsIdx = i;
      break;
    }
  }
  assert.ok(stepsIdx >= 0, `steps: not found in job '${jobName}'`);

  const rawSteps = [];
  let cur = null;
  for (let i = stepsIdx + 1; i < jobEnd; i++) {
    const line = lines[i];
    if (/^      - /.test(line)) {
      if (cur) rawSteps.push(cur);
      cur = [line];
    } else if (cur) {
      cur.push(line);
    }
  }
  if (cur) rawSteps.push(cur);

  return rawSteps.map((stepLines, index) => {
    const step = { index, name: null, uses: null, if: null, shell: null, env: {}, run: null };
    const normalized = stepLines.map((line, idx) =>
      idx === 0 ? line.replace(/^      - /, '        ') : line
    );

    for (let i = 0; i < normalized.length; i++) {
      const line = normalized[i];
      if (!line.trim() || line.trim().startsWith('#')) continue;
      if (indentOf(line) !== 8) continue;

      const kv = line.match(/^ {8}([\w-]+):\s*(.*)$/);
      if (!kv) continue;
      const [, key, value] = kv;

      if (key === 'name' || key === 'uses' || key === 'if' || key === 'shell') {
        step[key] = value.trim();
      } else if (key === 'env') {
        for (let j = i + 1; j < normalized.length; j++) {
          const sub = normalized[j];
          if (!sub.trim() || sub.trim().startsWith('#')) continue;
          if (indentOf(sub) <= 8) break;
          const envMatch = sub.match(/^ {10}([\w-]+):\s*(.*)$/);
          if (envMatch) step.env[envMatch[1]] = envMatch[2].trim();
        }
      } else if (key === 'run') {
        if (/^\|[+-]?$/.test(value.trim())) {
          const block = [];
          let bodyIndent = null;
          for (let j = i + 1; j < normalized.length; j++) {
            const sub = normalized[j];
            if (!sub.trim()) {
              block.push('');
              continue;
            }
            const subIndent = indentOf(sub);
            if (subIndent <= 8) break;
            bodyIndent ??= subIndent;
            block.push(sub.slice(bodyIndent));
          }
          while (block.length > 0 && block[block.length - 1] === '') block.pop();
          step.run = `${block.join('\n')}\n`;
        } else {
          step.run = value.trim();
        }
      }
    }
    return step;
  });
}

function findUniqueStep(steps, predicate, label) {
  const matches = steps.filter(predicate);
  assert.equal(matches.length, 1, `Expected exactly 1 match for ${label}, found ${matches.length}`);
  return matches[0];
}

function makeFullAddedPatch(content) {
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return `@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`;
}

function runBash(script, { cwd, env }) {
  try {
    const stdout = execFileSync(BASH_BIN, ['-euo', 'pipefail', '-c', script], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

async function createFakeSwift(binDir, body) {
  const swiftPath = path.join(binDir, 'swift');
  await writeFile(swiftPath, `#!/bin/sh\n${body}\n`, 'utf8');
  await chmod(swiftPath, 0o755);
  return swiftPath;
}

function rewriteAppsPath(script, tempAppsDir) {
  let count = 0;
  const rewritten = script.replaceAll('/Applications/Xcode', () => {
    count += 1;
    return `${tempAppsDir}/Xcode`;
  });
  assert.equal(
    count,
    2,
    `Expected exactly 2 '/Applications/Xcode' occurrences to rewrite, found ${count}`
  );
  return rewritten;
}

test('reusable-centinela-execute.yml declares runs-on (macos-26), xcode-version, and developer-dir inputs', async () => {
  const content = await readRepoFile(WORKFLOW_REL);
  const inputs = parseWorkflowInputs(content);

  assert.ok(inputs['runs-on'], 'runs-on input must be declared');
  assert.match(inputs['runs-on'].description, /macos-26/);
  assert.doesNotMatch(inputs['runs-on'].description, /macos-15/);
  assert.equal(inputs['runs-on'].default, 'ubuntu-latest');

  assert.ok(inputs['xcode-version'], 'xcode-version input must be declared');
  assert.equal(inputs['xcode-version'].required, 'false');
  assert.equal(inputs['xcode-version'].type, 'string');
  assert.equal(inputs['xcode-version'].default, "''");

  assert.ok(inputs['developer-dir'], 'developer-dir input must be declared');
  assert.equal(inputs['developer-dir'].required, 'false');
  assert.equal(inputs['developer-dir'].type, 'string');
  assert.equal(inputs['developer-dir'].default, "''");
});

test('draft-pr and fix-nits include identical, properly gated and ordered Xcode selection and Swift toolchain steps', async () => {
  const content = await readRepoFile(WORKFLOW_REL);

  const draftSteps = extractJobSteps(content, 'draft-pr');
  const draftCheckout = findUniqueStep(
    draftSteps,
    s => s.uses?.startsWith('actions/checkout@'),
    'draft-pr checkout'
  );
  const draftAck = findUniqueStep(
    draftSteps,
    s => s.name === 'Acknowledge and remove trigger label',
    'draft-pr acknowledge'
  );
  const draftSelect = findUniqueStep(
    draftSteps,
    s => s.name === 'Select Xcode',
    'draft-pr Select Xcode'
  );
  const draftSwift = findUniqueStep(
    draftSteps,
    s => s.name === 'Check Swift toolchain',
    'draft-pr Check Swift toolchain'
  );
  const draftAgent = findUniqueStep(
    draftSteps,
    s => s.name === 'Run autonomous implementation agent',
    'draft-pr agent'
  );

  assert.ok(draftCheckout.index < draftAck.index, 'checkout precedes acknowledge in draft-pr');
  assert.ok(draftAck.index < draftSelect.index, 'acknowledge precedes Select Xcode in draft-pr');
  assert.ok(
    draftSelect.index < draftSwift.index,
    'Select Xcode precedes Check Swift toolchain in draft-pr'
  );
  assert.ok(draftSwift.index < draftAgent.index, 'Check Swift toolchain precedes agent in draft-pr');

  assert.equal(
    draftSelect.if,
    "steps.perm.outputs.allowed == 'true' && (inputs.xcode-version != '' || inputs.developer-dir != '')"
  );
  assert.equal(draftSwift.if, "steps.perm.outputs.allowed == 'true'");

  const fixSteps = extractJobSteps(content, 'fix-nits');
  const fixCheckoutPr = findUniqueStep(
    fixSteps,
    s => s.name === 'Check out verified PR commit',
    'fix-nits verified checkout'
  );
  const fixSelect = findUniqueStep(
    fixSteps,
    s => s.name === 'Select Xcode',
    'fix-nits Select Xcode'
  );
  const fixSwift = findUniqueStep(
    fixSteps,
    s => s.name === 'Check Swift toolchain',
    'fix-nits Check Swift toolchain'
  );
  const fixAgent = findUniqueStep(
    fixSteps,
    s => s.name === 'Run mechanical PR nit fixer',
    'fix-nits agent'
  );

  assert.ok(
    fixCheckoutPr.index < fixSelect.index,
    'verified PR checkout precedes Select Xcode in fix-nits'
  );
  assert.ok(
    fixSelect.index < fixSwift.index,
    'Select Xcode precedes Check Swift toolchain in fix-nits'
  );
  assert.ok(fixSwift.index < fixAgent.index, 'Check Swift toolchain precedes agent in fix-nits');

  assert.equal(
    fixSelect.if,
    "steps.guard.outputs.allowed == 'true' && (inputs.xcode-version != '' || inputs.developer-dir != '')"
  );
  assert.equal(fixSwift.if, "steps.guard.outputs.allowed == 'true'");

  for (const [label, step] of [
    ['draft-pr Select Xcode', draftSelect],
    ['fix-nits Select Xcode', fixSelect],
  ]) {
    assert.equal(step.shell, 'bash', `${label} must set shell: bash`);
    assert.equal(step.env.XCODE_VERSION, '${{ inputs.xcode-version }}', `${label} XCODE_VERSION`);
    assert.equal(
      step.env.REQUESTED_DEVELOPER_DIR,
      '${{ inputs.developer-dir }}',
      `${label} REQUESTED_DEVELOPER_DIR`
    );
    assert.equal(step.env.DEVELOPER_DIR, undefined, `${label} must not bind DEVELOPER_DIR in env`);
    assert.doesNotMatch(step.run, /\$\{\{/, `${label} run script must not interpolate \${{ }}`);
    assert.ok(
      step.run.includes('/Applications/Xcode_${xcode_version}.app/Contents/Developer'),
      `${label} must resolve /Applications/Xcode_\${xcode_version}.app/Contents/Developer`
    );
  }

  for (const [label, step] of [
    ['draft-pr Check Swift toolchain', draftSwift],
    ['fix-nits Check Swift toolchain', fixSwift],
  ]) {
    assert.equal(step.shell, 'bash', `${label} must set shell: bash`);
    assert.doesNotMatch(step.run, /\$\{\{/, `${label} run script must not interpolate \${{ }}`);
  }

  assert.equal(draftSelect.run, fixSelect.run, 'Select Xcode scripts must be identical across jobs');
  assert.equal(
    draftSwift.run,
    fixSwift.run,
    'Check Swift toolchain scripts must be identical across jobs'
  );
});

test('reusable-centinela-execute.yml passes Centinela workflow security lint with negative control', async () => {
  const content = await readRepoFile(WORKFLOW_REL);
  const findings = checkWorkflows({
    files: [{ filename: WORKFLOW_REL, status: 'added', patch: makeFullAddedPatch(content) }],
    workflows: [{ file: WORKFLOW_REL, content }],
    owner: 'centinela-dev',
  });
  // fix-nits checks out a guard-verified SHA on issue_comment, which requires maintainer review.
  const checkoutLine =
    content.split('\n').findIndex(line => line.includes('ref: ${{ steps.guard.outputs.head_sha }}')) + 1;
  assert.ok(checkoutLine > 0, 'expected fix-nits computed checkout ref in workflow');
  assert.deepEqual(findings, [
    {
      id: 'workflow-pr-target-checkout',
      severity: 'maintainer',
      params: { via: 'computed' },
      file: WORKFLOW_REL,
      line: checkoutLine,
    },
  ]);

  // Negative control: injecting an untrusted event field into a run: line must trigger workflow-injection.
  const injected = content.replace(
    'echo "Selected DEVELOPER_DIR=${target_dir}"',
    'echo "Selected DEVELOPER_DIR=${target_dir} ${{ github.event.issue.title }}"'
  );
  assert.notEqual(injected, content, 'negative control must modify workflow content');
  const injectedFindings = checkWorkflows({
    files: [{ filename: WORKFLOW_REL, status: 'added', patch: makeFullAddedPatch(injected) }],
    workflows: [{ file: WORKFLOW_REL, content: injected }],
    owner: 'centinela-dev',
  });
  assert.ok(
    injectedFindings.some(f => f.id === 'workflow-injection'),
    `expected workflow-injection finding, got: ${JSON.stringify(injectedFindings)}`
  );
});

test('Select Xcode resolves versions, supports developer-dir, rejects invalid or conflicting inputs', async () => {
  const content = await readRepoFile(WORKFLOW_REL);
  const draftSteps = extractJobSteps(content, 'draft-pr');
  const selectStep = findUniqueStep(draftSteps, s => s.name === 'Select Xcode', 'Select Xcode');

  const tmp = await mkdtemp(path.join(tmpdir(), 'centinela-xcode-select-'));
  try {
    const appsDir = path.join(tmp, 'Applications');
    const emptyAppsDir = path.join(tmp, 'EmptyApps');
    await mkdir(appsDir, { recursive: true });
    await mkdir(emptyAppsDir, { recursive: true });

    for (const version of ['26.2', '26.4.1', '26.0_beta_2']) {
      await mkdir(path.join(appsDir, `Xcode_${version}.app`, 'Contents', 'Developer'), {
        recursive: true,
      });
    }

    const scriptWithApps = rewriteAppsPath(selectStep.run, appsDir);
    const scriptEmptyApps = rewriteAppsPath(selectStep.run, emptyAppsDir);

    // Valid xcode-version cases (REQUESTED_DEVELOPER_DIR omitted from env to test set -u safety).
    for (const version of ['26.2', '26.4.1', '26.0_beta_2']) {
      const ghEnv = path.join(tmp, `gh-env-${version}`);
      await writeFile(ghEnv, '', 'utf8');
      const res = runBash(scriptWithApps, {
        cwd: tmp,
        env: { PATH: '', GITHUB_ENV: ghEnv, XCODE_VERSION: version },
      });
      assert.equal(res.status, 0, `expected exit 0 for ${version}: ${res.stdout}\n${res.stderr}`);
      const expectedDir = path.join(appsDir, `Xcode_${version}.app`, 'Contents', 'Developer');
      assert.equal(await readFile(ghEnv, 'utf8'), `DEVELOPER_DIR=${expectedDir}\n`);
    }

    // Missing xcode-version lists available Xcode*.app bundles.
    {
      const ghEnv = path.join(tmp, 'gh-env-missing');
      await writeFile(ghEnv, '', 'utf8');
      const res = runBash(scriptWithApps, {
        cwd: tmp,
        env: { PATH: '', GITHUB_ENV: ghEnv, XCODE_VERSION: '99.0' },
      });
      assert.equal(res.status, 1);
      assert.match(res.stdout, /::error::Xcode developer directory not found:/);
      assert.match(res.stdout, /Xcode_26\.2\.app/);
      assert.match(res.stdout, /Xcode_26\.4\.1\.app/);
      assert.match(res.stdout, /Xcode_26\.0_beta_2\.app/);
      assert.equal(await readFile(ghEnv, 'utf8'), '');
    }

    // Missing xcode-version when no Xcode*.app bundles exist hints runs-on: macos-26.
    {
      const ghEnv = path.join(tmp, 'gh-env-no-apps');
      await writeFile(ghEnv, '', 'utf8');
      const res = runBash(scriptEmptyApps, {
        cwd: tmp,
        env: { PATH: '', GITHUB_ENV: ghEnv, XCODE_VERSION: '26.2' },
      });
      assert.equal(res.status, 1);
      assert.match(res.stdout, /runs-on: macos-26/);
      assert.equal(await readFile(ghEnv, 'utf8'), '');
    }

    // Invalid xcode-version values are rejected without writing to GITHUB_ENV.
    for (const bad of ['../etc', '26.2/bad', '26.2\nFOO=bar', '26.2\rFOO=bar', '26.2; id', '26..2']) {
      const ghEnv = path.join(tmp, `gh-env-bad-ver-${Buffer.from(bad).toString('hex')}`);
      await writeFile(ghEnv, '', 'utf8');
      const res = runBash(scriptWithApps, {
        cwd: tmp,
        env: { PATH: '', GITHUB_ENV: ghEnv, XCODE_VERSION: bad },
      });
      assert.equal(res.status, 1, `expected rejection for xcode-version=${JSON.stringify(bad)}`);
      assert.match(res.stdout, /::error::/);
      assert.equal(await readFile(ghEnv, 'utf8'), '');
    }

    // Valid developer-dir including non-.app path and path with spaces (XCODE_VERSION omitted).
    for (const dirName of ['CommandLineTools', 'Custom Developer Dir']) {
      const customDir = path.join(tmp, dirName);
      await mkdir(customDir, { recursive: true });
      const ghEnv = path.join(tmp, `gh-env-dev-${dirName.replace(/\s+/g, '_')}`);
      await writeFile(ghEnv, '', 'utf8');
      const res = runBash(scriptWithApps, {
        cwd: tmp,
        env: { PATH: '', GITHUB_ENV: ghEnv, REQUESTED_DEVELOPER_DIR: customDir },
      });
      assert.equal(res.status, 0, `expected exit 0 for developer-dir=${customDir}: ${res.stdout}`);
      assert.equal(await readFile(ghEnv, 'utf8'), `DEVELOPER_DIR=${customDir}\n`);
    }

    // Invalid developer-dir values (relative, .., newline, CR, missing directory).
    const missingDir = path.join(tmp, 'does-not-exist');
    for (const bad of [
      'relative/Developer',
      `${tmp}/../etc`,
      '/Applications/Xcode.app\nFOO=bar',
      '/Applications/Xcode.app\rFOO=bar',
      missingDir,
    ]) {
      const ghEnv = path.join(tmp, `gh-env-bad-dir-${Buffer.from(bad).toString('hex')}`);
      await writeFile(ghEnv, '', 'utf8');
      const res = runBash(scriptWithApps, {
        cwd: tmp,
        env: { PATH: '', GITHUB_ENV: ghEnv, REQUESTED_DEVELOPER_DIR: bad },
      });
      assert.equal(res.status, 1, `expected rejection for developer-dir=${JSON.stringify(bad)}`);
      assert.match(res.stdout, /::error::/);
      assert.equal(await readFile(ghEnv, 'utf8'), '');
    }

    // Mutual exclusion when both xcode-version and developer-dir are set.
    {
      const ghEnv = path.join(tmp, 'gh-env-both');
      await writeFile(ghEnv, '', 'utf8');
      const res = runBash(scriptWithApps, {
        cwd: tmp,
        env: {
          PATH: '',
          GITHUB_ENV: ghEnv,
          XCODE_VERSION: '26.2',
          REQUESTED_DEVELOPER_DIR: path.join(appsDir, 'Xcode_26.2.app', 'Contents', 'Developer'),
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stdout, /not both/i);
      assert.equal(await readFile(ghEnv, 'utf8'), '');
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Check Swift toolchain validates Package.swift against swift --version across formats and edge cases', async () => {
  const content = await readRepoFile(WORKFLOW_REL);
  const draftSteps = extractJobSteps(content, 'draft-pr');
  const swiftStep = findUniqueStep(
    draftSteps,
    s => s.name === 'Check Swift toolchain',
    'Check Swift toolchain'
  );

  const tmp = await mkdtemp(path.join(tmpdir(), 'centinela-swift-check-'));
  try {
    const emptyBin = path.join(tmp, 'empty-bin');
    await mkdir(emptyBin, { recursive: true });

    async function runCase(name, { manifest, extraFiles = {}, swiftScript, extraEnv = {} }) {
      const dir = path.join(tmp, name);
      const binDir = path.join(dir, '_bin');
      await mkdir(binDir, { recursive: true });
      if (manifest !== null) {
        await writeFile(path.join(dir, 'Package.swift'), manifest);
      }
      for (const [file, body] of Object.entries(extraFiles)) {
        await writeFile(path.join(dir, file), body, 'utf8');
      }
      if (swiftScript !== null) {
        await createFakeSwift(binDir, swiftScript);
      }
      return runBash(swiftStep.run, {
        cwd: dir,
        env: { PATH: swiftScript === null ? emptyBin : binDir, ...extraEnv },
      });
    }

    // 1. No Package.swift -> exits 0 even with no swift on PATH.
    {
      const res = await runCase('no-package', { manifest: null, swiftScript: null });
      assert.equal(res.status, 0);
    }

    // 2. Apple Swift 6.2 and 6.4.4 satisfy // swift-tools-version: 6.2.
    for (const [id, ver] of [
      ['apple-exact', '6.2'],
      ['apple-newer', '6.4.4'],
    ]) {
      const res = await runCase(id, {
        manifest: '// swift-tools-version: 6.2\nimport PackageDescription\n',
        swiftScript: `printf 'swift-driver version: 1.120 Apple Swift version ${ver} (swiftlang-${ver}.0)\\nTarget: arm64-apple-macosx26.0\\n'`,
      });
      assert.equal(res.status, 0, `${id} failed: ${res.stdout}\n${res.stderr}`);
    }

    // 3. No space, UTF-8 BOM, CRLF, and no trailing newline with Linux Swift output.
    for (const [id, manifest] of [
      ['no-space', '// swift-tools-version:6.2\n'],
      ['utf8-bom', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('// swift-tools-version: 6.2\n')])],
      ['crlf', '// swift-tools-version: 6.2\r\nimport PackageDescription\r\n'],
      ['no-trailing-newline', '// swift-tools-version: 6.2'],
    ]) {
      const res = await runCase(id, {
        manifest,
        swiftScript: `printf 'Swift version 6.2.1 (swift-6.2.1-RELEASE)\\nTarget: x86_64-unknown-linux-gnu\\n'`,
      });
      assert.equal(res.status, 0, `${id} failed: ${res.stdout}\n${res.stderr}`);
    }

    // 4. Leading comments above declaration, leading blank line, and mixed-case header.
    for (const [id, manifest] of [
      ['leading-comments', '// File header\n// Second line\n// swift-tools-version: 6.2\n'],
      ['leading-blank', '\n\n// swift-tools-version: 6.2\n'],
      ['mixed-case', '// Swift-Tools-Version: 6.2\n'],
    ]) {
      const ok = await runCase(`${id}-ok`, {
        manifest,
        swiftScript: `printf 'Swift version 6.2.0 (swift-6.2-RELEASE)\\n'`,
      });
      assert.equal(ok.status, 0, `${id}-ok failed: ${ok.stdout}`);

      const fail = await runCase(`${id}-fail`, {
        manifest,
        swiftScript: `printf 'Swift version 6.1.0 (swift-6.1-RELEASE)\\n'`,
      });
      assert.equal(fail.status, 1, `${id}-fail should have failed`);
    }

    // 5. Numeric comparison: 6.10.0 >= 6.2 (not lexicographical).
    {
      const res = await runCase('multi-digit-minor', {
        manifest: '// swift-tools-version: 6.2\n',
        swiftScript: `printf 'Swift version 6.10.0 (swift-6.10.0-RELEASE)\\n'`,
      });
      assert.equal(res.status, 0, `multi-digit minor failed: ${res.stdout}`);
    }

    // 6. Lower minor (6.1.2 < 6.2) fails with clear guidance naming both versions, xcode-version, and macos-26.
    {
      const res = await runCase('lower-minor', {
        manifest: '// swift-tools-version: 6.2\n',
        swiftScript: `printf 'Apple Swift version 6.1.2 (swiftlang-6.1.2)\\n'`,
      });
      assert.equal(res.status, 1);
      assert.match(res.stdout, /::error::/);
      assert.match(res.stdout, /6\.2/);
      assert.match(res.stdout, /6\.1\.2/);
      assert.match(res.stdout, /xcode-version/);
      assert.match(res.stdout, /runs-on: macos-26/);
    }

    // 7. Version-specific manifest handling: applicable fallback warns, while injected, newer, or symlinked manifests fail.
    {
      const res = await runCase('version-specific-manifest', {
        manifest: '// swift-tools-version: 6.2\n',
        extraFiles: { 'Package@swift-6.1.swift': '// swift-tools-version: 6.1\n' },
        swiftScript: `printf 'Apple Swift version 6.1.2 (swiftlang-6.1.2)\\n'`,
      });
      assert.equal(res.status, 0, `version-specific manifest should warn not fail: ${res.stdout}`);
      assert.match(res.stdout, /::warning::.*Package@swift-6\.1\.swift/);

      const majorOnly = await runCase('version-specific-manifest-major-only', {
        manifest: '// swift-tools-version: 6.2\n',
        extraFiles: { 'Package@swift-6.swift': '// swift-tools-version: 6.0\n' },
        swiftScript: `printf 'Apple Swift version 6.1.2 (swiftlang-6.1.2)\\n'`,
      });
      assert.equal(majorOnly.status, 0, `major-only fallback manifest should warn not fail: ${majorOnly.stdout}`);
      assert.match(majorOnly.stdout, /::warning::.*Package@swift-6\.swift/);

      const injected = await runCase('version-specific-manifest-injected', {
        manifest: '// swift-tools-version: 6.2\n',
        extraFiles: { 'Package@swift-6.1\n::error::injected\n.swift': '// swift-tools-version: 6.1\n' },
        swiftScript: `printf 'Apple Swift version 6.1.2 (swiftlang-6.1.2)\\n'`,
      });
      assert.equal(injected.status, 1, `malformed manifest filename must fail: ${injected.stdout}`);
      assert.doesNotMatch(injected.stdout, /::error::injected/);
      assert.match(injected.stdout, /::error::Package\.swift requires Swift 6\.2/);

      const newer = await runCase('version-specific-manifest-newer', {
        manifest: '// swift-tools-version: 6.2\n',
        extraFiles: { 'Package@swift-6.3.swift': '// swift-tools-version: 6.3\n' },
        swiftScript: `printf 'Apple Swift version 6.1.2 (swiftlang-6.1.2)\\n'`,
      });
      assert.equal(newer.status, 1, `newer version-specific manifest must fail: ${newer.stdout}`);
      assert.match(newer.stdout, /::error::Package\.swift requires Swift 6\.2/);

      const newerPatch = await runCase('version-specific-manifest-newer-patch', {
        manifest: '// swift-tools-version: 6.2\n',
        extraFiles: { 'Package@swift-6.1.3.swift': '// swift-tools-version: 6.1.3\n' },
        swiftScript: `printf 'Apple Swift version 6.1.2 (swiftlang-6.1.2)\\n'`,
      });
      assert.equal(newerPatch.status, 1, `newer patch manifest must fail: ${newerPatch.stdout}`);

      const symlinkDir = path.join(tmp, 'version-specific-manifest-symlink');
      const symlinkBin = path.join(symlinkDir, '_bin');
      const symlinkTarget = path.join(tmp, 'external-fallback.swift');
      await mkdir(symlinkBin, { recursive: true });
      await writeFile(symlinkTarget, '// swift-tools-version: 6.1\n', 'utf8');
      await writeFile(path.join(symlinkDir, 'Package.swift'), '// swift-tools-version: 6.2\n', 'utf8');
      await symlink(symlinkTarget, path.join(symlinkDir, 'Package@swift-6.1.swift'));
      await createFakeSwift(symlinkBin, `printf 'Apple Swift version 6.1.2 (swiftlang-6.1.2)\\n'`);
      const symlinkRes = runBash(swiftStep.run, { cwd: symlinkDir, env: { PATH: symlinkBin } });
      assert.equal(symlinkRes.status, 1, `symlinked version-specific manifest must fail: ${symlinkRes.stdout}`);
      assert.match(symlinkRes.stdout, /::error::Package\.swift requires Swift 6\.2/);
    }

    // 8. Lower patch (6.2 < 6.2.1) and lower major (5.10 < 6.0) both fail.
    {
      const patchRes = await runCase('lower-patch', {
        manifest: '// swift-tools-version: 6.2.1\n',
        swiftScript: `printf 'Swift version 6.2 (swift-6.2-RELEASE)\\n'`,
      });
      assert.equal(patchRes.status, 1);

      const majorRes = await runCase('lower-major', {
        manifest: '// swift-tools-version: 6.0\n',
        swiftScript: `printf 'Swift version 5.10 (swift-5.10-RELEASE)\\n'`,
      });
      assert.equal(majorRes.status, 1);
    }

    // 9. Missing swift binary with Package.swift fails recommending xcode-version and runs-on: macos-26.
    {
      const res = await runCase('missing-swift', {
        manifest: '// swift-tools-version: 6.2\n',
        swiftScript: null,
      });
      assert.equal(res.status, 1);
      assert.match(res.stdout, /::error::.*6\.2/);
      assert.match(res.stdout, /xcode-version/);
      assert.match(res.stdout, /runs-on: macos-26/);
    }

    // 10. Non-zero exit or unparsable multi-line output collapses newlines so ::error:: stays one line.
    {
      const errRes = await runCase('swift-nonzero', {
        manifest: '// swift-tools-version: 6.2\n',
        swiftScript: `printf 'xcrun: error: line one\\nline two\\r\\nline three\\n' >&2\nexit 72`,
      });
      assert.equal(errRes.status, 1);
      const errLines = errRes.stdout.trim().split('\n');
      assert.equal(errLines.length, 1, `expected single-line ::error::, got: ${errRes.stdout}`);
      assert.match(errLines[0], /^::error::Failed to run 'swift --version'.*line one.*line two.*line three/);

      const unparsable = await runCase('swift-unparsable', {
        manifest: '// swift-tools-version: 6.2\n',
        swiftScript: `printf 'unexpected output line 1\\nunexpected output line 2\\n'`,
      });
      assert.equal(unparsable.status, 1);
      const unpLines = unparsable.stdout.trim().split('\n');
      assert.equal(unpLines.length, 1, `expected single-line ::error::, got: ${unparsable.stdout}`);
      assert.match(unpLines[0], /^::error::Could not determine Swift version.*line 1.*line 2/);
    }

    // 11. Package.swift without swift-tools-version emits ::warning:: and exits 0.
    {
      const res = await runCase('no-tools-version', {
        manifest: 'import PackageDescription\nlet package = Package(name: "Demo")\n',
        swiftScript: null,
      });
      assert.equal(res.status, 0);
      assert.match(res.stdout, /::warning::/);
    }

    // 12. Pre-release swift-tools-version suffix (e.g. 6.2-dev) passes on Swift 6.2 and fails on Swift 6.1.
    {
      const ok = await runCase('prerelease-suffix-ok', {
        manifest: '// swift-tools-version: 6.2-dev\n',
        swiftScript: `printf 'Swift version 6.2 (swift-6.2-RELEASE)\\n'`,
      });
      assert.equal(ok.status, 0, `prerelease suffix should pass on Swift 6.2: ${ok.stdout}`);
      assert.doesNotMatch(ok.stdout, /::warning::/);

      const fail = await runCase('prerelease-suffix-fail', {
        manifest: '// swift-tools-version: 6.2-dev\n',
        swiftScript: `printf 'Swift version 6.1 (swift-6.1-RELEASE)\\n'`,
      });
      assert.equal(fail.status, 1, `prerelease suffix should fail on Swift 6.1: ${fail.stdout}`);
      assert.match(fail.stdout, /::error::Package\.swift requires Swift 6\.2/);
    }

    // 13. Symlinked Package.swift is skipped without reading the external target.
    {
      const externalFile = path.join(tmp, 'external-package.swift');
      await writeFile(externalFile, '// swift-tools-version: 99.0\n', 'utf8');
      const dir = path.join(tmp, 'symlink-package');
      const binDir = path.join(dir, '_bin');
      await mkdir(binDir, { recursive: true });
      await symlink(externalFile, path.join(dir, 'Package.swift'));
      await createFakeSwift(binDir, `printf 'Apple Swift version 6.1.2 (swiftlang-6.1.2)\\n'`);
      const res = runBash(swiftStep.run, { cwd: dir, env: { PATH: binDir } });
      assert.equal(res.status, 0, `symlinked Package.swift must be skipped: ${res.stdout}`);
      assert.equal(res.stdout.trim(), '', `symlinked Package.swift must not emit warnings/errors: ${res.stdout}`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Select Xcode chains DEVELOPER_DIR via GITHUB_ENV into Check Swift toolchain', async () => {
  const content = await readRepoFile(WORKFLOW_REL);
  const draftSteps = extractJobSteps(content, 'draft-pr');
  const selectStep = findUniqueStep(draftSteps, s => s.name === 'Select Xcode', 'Select Xcode');
  const swiftStep = findUniqueStep(
    draftSteps,
    s => s.name === 'Check Swift toolchain',
    'Check Swift toolchain'
  );

  const tmp = await mkdtemp(path.join(tmpdir(), 'centinela-xcode-chain-'));
  try {
    const appsDir = path.join(tmp, 'Applications');
    const dev26 = path.join(appsDir, 'Xcode_26.2.app', 'Contents', 'Developer');
    const dev16 = path.join(appsDir, 'Xcode_16.4.app', 'Contents', 'Developer');
    await mkdir(dev26, { recursive: true });
    await mkdir(dev16, { recursive: true });

    const pkgDir = path.join(tmp, 'pkg');
    const binDir = path.join(tmp, 'bin');
    await mkdir(pkgDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(path.join(pkgDir, 'Package.swift'), '// swift-tools-version: 6.2\n', 'utf8');
    await createFakeSwift(
      binDir,
      `if [ "\${DEVELOPER_DIR:-}" = "${dev26}" ]; then
  printf 'Apple Swift version 6.2 (swiftlang-6.2.0)\\n'
else
  printf 'Apple Swift version 6.0.3 (swiftlang-6.0.3)\\n'
fi`
    );

    const selectScript = rewriteAppsPath(selectStep.run, appsDir);

    // Selecting 26.2 propagates DEVELOPER_DIR and passes Check Swift toolchain.
    const ghEnv26 = path.join(tmp, 'gh-env-26');
    await writeFile(ghEnv26, '', 'utf8');
    const sel26 = runBash(selectScript, {
      cwd: pkgDir,
      env: { PATH: '', GITHUB_ENV: ghEnv26, XCODE_VERSION: '26.2' },
    });
    assert.equal(sel26.status, 0);
    const devDir26 = (await readFile(ghEnv26, 'utf8')).trim().replace(/^DEVELOPER_DIR=/, '');
    const chk26 = runBash(swiftStep.run, {
      cwd: pkgDir,
      env: { PATH: binDir, DEVELOPER_DIR: devDir26 },
    });
    assert.equal(chk26.status, 0, `expected 26.2 to pass: ${chk26.stdout}`);

    // Selecting 16.4 propagates DEVELOPER_DIR and fails Check Swift toolchain.
    const ghEnv16 = path.join(tmp, 'gh-env-16');
    await writeFile(ghEnv16, '', 'utf8');
    const sel16 = runBash(selectScript, {
      cwd: pkgDir,
      env: { PATH: '', GITHUB_ENV: ghEnv16, XCODE_VERSION: '16.4' },
    });
    assert.equal(sel16.status, 0);
    const devDir16 = (await readFile(ghEnv16, 'utf8')).trim().replace(/^DEVELOPER_DIR=/, '');
    const chk16 = runBash(swiftStep.run, {
      cwd: pkgDir,
      env: { PATH: binDir, DEVELOPER_DIR: devDir16 },
    });
    assert.equal(chk16.status, 1, `expected 16.4 to fail: ${chk16.stdout}`);
    assert.match(chk16.stdout, /6\.0\.3/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('examples/centinela-execute.yml, README.md, and README.es.md document macos-26 and xcode-version', async () => {
  for (const file of ['examples/centinela-execute.yml', 'README.md', 'README.es.md']) {
    const text = await readRepoFile(file);
    assert.match(text, /macos-26/, `${file} should mention macos-26`);
    assert.match(text, /xcode-version/, `${file} should mention xcode-version`);
    assert.doesNotMatch(text, /^\s*secrets:\s*inherit/m, `${file} must not use secrets: inherit`);
  }
});
