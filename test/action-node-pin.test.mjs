import { strict as assert } from 'node:assert';
import { execFile as execFileCb } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { checkWorkflows, jobs } from '../src/lib/workflows.mjs';

const execFile = promisify(execFileCb);
const ROOT = resolve(import.meta.dirname, '..');
const UPDATE_SCRIPT = join(ROOT, 'scripts', 'update-action-node.mjs');
const SYNC_SCRIPT = join(ROOT, 'scripts', 'sync-action-node-pr.mjs');
const WORKFLOW_PATH = join(ROOT, '.github', 'workflows', 'update-action-node.yml');

const ALL_PLATFORMS = ['linux-x64', 'linux-arm64', 'osx-arm64-tar', 'osx-x64-tar'];

function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      k.startsWith('GITHUB_') ||
      k.startsWith('GH_') ||
      k.startsWith('ACTIONS_') ||
      k.startsWith('RUNNER_')
    ) {
      continue;
    }
    env[k] = v;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
}

function parseGithubOutput(filePath) {
  const out = {};
  const text = readFileSync(filePath, 'utf8');
  for (const line of text.split('\n')) {
    if (!line) continue;
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `invalid GITHUB_OUTPUT line: ${line}`);
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function sliceStepBlock(yml, stepName) {
  const lines = yml.split('\n');
  const startPattern = new RegExp(
    `^(\\s*)-\\s+name:\\s*['"]?${stepName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*(?:#.*)?$`
  );
  const start = lines.findIndex(line => startPattern.test(line));
  assert.ok(start >= 0, `step "${stepName}" not found`);
  const indent = lines[start].match(/^(\s*)/)[1].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const lineIndent = line.match(/^(\s*)/)[1].length;
    if (lineIndent < indent) {
      end = i;
      break;
    }
    if (lineIndent === indent && new RegExp(`^\\s{${indent}}-\\s`).test(line)) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function compareSemverLocal(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function makeActionFixture(nodeBlock) {
  return [
    'name: Fixture Action',
    'runs:',
    '  using: composite',
    '  steps:',
    '    - name: Unrelated step',
    '      run: echo "node-version: 18.0.0"',
    nodeBlock,
    '    - name: Review',
    '      shell: bash',
    '      run: node "$GITHUB_ACTION_PATH/src/centinela.mjs"',
    '',
  ].join('\n');
}

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'centinela-node-pin-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withIndexServer(handler, fn) {
  const server = createServer(handler);
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/index.json`;
  try {
    return await fn(url);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
}

async function setupGitRepoWithStubGh(dir, { remoteActionYml = null, openPrs = [], failPrCreate = false } = {}) {
  const bareDir = join(dir, 'origin.git');
  const seedDir = join(dir, 'seed');
  const workDir = join(dir, 'work');
  const binDir = join(dir, 'bin');
  const logFile = join(dir, 'gh-log.jsonl');
  const stateFile = join(dir, 'gh-state.json');

  mkdirSync(binDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ openPrs, failPrCreate }));
  writeFileSync(logFile, '');

  const ghStub = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
let bodyContent = null;
const bodyIdx = args.indexOf('--body-file');
if (bodyIdx >= 0 && args[bodyIdx + 1]) {
  bodyContent = readFileSync(args[bodyIdx + 1], 'utf8');
}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, bodyContent }) + '\\n');

if (args[0] === 'pr' && args[1] === 'list') {
  const jsonIdx = args.indexOf('--json');
  const jsonFields = jsonIdx >= 0 && args[jsonIdx + 1] ? args[jsonIdx + 1].split(',') : [];
  const jqIdx = args.indexOf('--jq');
  const jq = jqIdx >= 0 ? args[jqIdx + 1] : '';
  const projected = state.openPrs.map(pr => {
    const row = {};
    for (const field of jsonFields) {
      if (field === 'isCrossRepository') row.isCrossRepository = Boolean(pr.isCrossRepository);
      else if (field in pr) row[field] = pr[field];
    }
    return row;
  });
  if (!jq) {
    process.stdout.write(JSON.stringify(projected) + '\\n');
  } else if (jq === 'length') {
    process.stdout.write(String(projected.length) + '\\n');
  } else {
    const first = projected[0]?.number ?? '';
    process.stdout.write(String(first) + '\\n');
  }
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'create') {
  if (state.failPrCreate) {
    process.stderr.write('pull request create failed: GitHub Actions is not permitted to create or approve pull requests\\n');
    process.exit(1);
  }
  process.stdout.write('https://github.com/centinela-dev/centinela/pull/999\\n');
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'edit') {
  if (args.includes('--add-label') && args.includes('security')) {
    process.stderr.write("could not add label: 'security' not found\\n");
    process.exit(1);
  }
  process.exit(0);
}
process.exit(0);
`;
  const ghPath = join(binDir, 'gh');
  writeFileSync(ghPath, ghStub, 'utf8');
  chmodSync(ghPath, 0o755);

  const env = cleanEnv({
    PATH: `${binDir}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });

  await execFile('git', ['init', '--bare', '--initial-branch=main', bareDir], { env });
  await execFile('git', ['clone', bareDir, seedDir], { env });

  const mainAction = makeActionFixture(
    [
      '    - name: Setup Node.js',
      '      uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
      '      with:',
      "        node-version: '26.14.0'",
    ].join('\n')
  );
  writeFileSync(join(seedDir, 'action.yml'), mainAction, 'utf8');
  writeFileSync(join(seedDir, '.nvmrc'), '26\n', 'utf8');
  await execFile('git', ['add', '.'], { cwd: seedDir, env });
  await execFile('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], {
    cwd: seedDir,
    env,
  });
  await execFile('git', ['push', 'origin', 'main'], { cwd: seedDir, env });

  let remoteBranchSha = '';
  if (remoteActionYml !== null) {
    await execFile('git', ['switch', '-c', 'chore/action-node-pin'], { cwd: seedDir, env });
    writeFileSync(join(seedDir, 'action.yml'), remoteActionYml, 'utf8');
    await execFile('git', ['add', 'action.yml'], { cwd: seedDir, env });
    await execFile('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'remote bot commit'], {
      cwd: seedDir,
      env,
    });
    const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: seedDir, env });
    remoteBranchSha = stdout.trim();
    await execFile('git', ['push', 'origin', 'chore/action-node-pin'], { cwd: seedDir, env });
  }

  // Mirror actions/checkout: single-branch shallow clone of main
  await execFile(
    'git',
    ['clone', '--depth', '1', '--single-branch', '--branch', 'main', bareDir, workDir],
    { env }
  );

  const readGhCalls = () =>
    readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));

  return { bareDir, seedDir, workDir, env, remoteBranchSha, readGhCalls };
}

// ---------------------------------------------------------------------------
// 1. action.yml exact pin & whole-class pin invariants
// ---------------------------------------------------------------------------

test('action.yml pins exact X.Y.Z Node.js without check-latest or .nvmrc read', () => {
  const actionYml = readFileSync(join(ROOT, 'action.yml'), 'utf8');
  const nvmrc = readFileSync(join(ROOT, '.nvmrc'), 'utf8').trim();
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const ciYml = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  // Every uses: in action.yml must be pinned by a 40-char lowercase hex commit SHA
  const usesLines = actionYml
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith('uses:') || l.startsWith('- uses:'));
  assert.ok(usesLines.length >= 2, 'expected at least setup-node and create-github-app-token');
  for (const line of usesLines) {
    assert.match(
      line,
      /uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}\b/,
      `unpinned uses: in action.yml: ${line}`
    );
  }

  // No active (non-comment) line in action.yml may read .nvmrc
  const nonCommentAction = actionYml
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n');
  assert.doesNotMatch(nonCommentAction, /\.nvmrc/, 'action.yml must not read .nvmrc');

  // Setup Node.js step invariants
  const setupBlock = sliceStepBlock(actionYml, 'Setup Node.js');
  assert.match(setupBlock, /uses:\s*actions\/setup-node@[0-9a-f]{40}\b/);
  const activeLines = setupBlock
    .split('\n')
    .filter(line => line.trim() && !/^\s*#/.test(line));
  assert.ok(
    !activeLines.some(line => /\bnode-version-file\s*:/.test(line)),
    'Setup Node.js must not use node-version-file'
  );
  assert.ok(
    !activeLines.some(line => /\bcheck-latest\s*:/.test(line)),
    'Setup Node.js must not use check-latest'
  );
  assert.ok(
    !activeLines.some(line => /\$\{\{/.test(line)),
    'Setup Node.js must not use expressions'
  );

  const versionLines = activeLines.filter(line => /^\s*node-version\s*:/.test(line));
  assert.equal(versionLines.length, 1, 'Setup Node.js must declare node-version once');
  const versionMatch = versionLines[0].match(/^\s*node-version:\s*['"]?(\d+\.\d+\.\d+)['"]?\s*(?:#.*)?$/);
  assert.ok(versionMatch, `expected exact X.Y.Z node-version, got: ${versionLines[0]}`);
  const pinnedVersion = versionMatch[1];

  // .nvmrc stays major-only and matches pinned major
  assert.match(nvmrc, /^\d+$/, '.nvmrc must remain major-only');
  assert.equal(
    Number(pinnedVersion.split('.')[0]),
    Number(nvmrc),
    'action.yml pinned major must match .nvmrc'
  );

  // Pinned version satisfies package.json#engines.node (>=X.Y.Z)
  const engineMatch = pkg.engines.node.match(/^>=(\d+\.\d+\.\d+)$/);
  assert.ok(engineMatch, `unexpected engines.node format: ${pkg.engines.node}`);
  assert.ok(
    compareSemverLocal(pinnedVersion, engineMatch[1]) >= 0,
    `pinned Node.js ${pinnedVersion} must satisfy engines.node ${pkg.engines.node}`
  );

  // CI workflow keeps node-version-file: .nvmrc and check-latest: true
  assert.match(ciYml, /node-version-file:\s*\.nvmrc/);
  assert.match(ciYml, /check-latest:\s*true/);
});

// ---------------------------------------------------------------------------
// 2. scripts/update-action-node.mjs pure functions & CLI end-to-end
// ---------------------------------------------------------------------------

test('update-action-node.mjs parseActionNodePin & replaceActionNodePin scope strictly to Setup Node.js', async () => {
  const mod = await import(UPDATE_SCRIPT);

  const quoted = makeActionFixture(
    [
      '    - name: Setup Node.js',
      '      uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
      '      with:',
      '        # node-version: 22.0.0',
      "        node-version: '26.15.1'",
    ].join('\n')
  );
  assert.equal(mod.parseActionNodePin(quoted), '26.15.1');

  const doubleQuoted = makeActionFixture(
    [
      '    - name: Setup Node.js',
      '      uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
      '      with:',
      '        node-version: "26.15.1"',
    ].join('\n')
  );
  assert.equal(mod.parseActionNodePin(doubleQuoted), '26.15.1');

  const unquoted = makeActionFixture(
    [
      '    - name: Setup Node.js',
      '      uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
      '      with:',
      '        node-version: 26.15.1',
    ].join('\n')
  );
  assert.equal(mod.parseActionNodePin(unquoted), '26.15.1');

  // Replaces only inside Setup Node.js, preserving comments and unrelated node-version: text byte-for-byte
  const updated = mod.replaceActionNodePin(quoted, '26.16.0');
  assert.equal(mod.parseActionNodePin(updated), '26.16.0');
  assert.ok(updated.includes('echo "node-version: 18.0.0"'));
  assert.ok(updated.includes('# node-version: 22.0.0'));
  assert.equal(updated.replace("'26.16.0'", "'26.15.1'"), quoted);

  // Rejects invalid configs
  for (const bad of [
    'runs:\n  steps:\n    - name: Other\n      with:\n        node-version: 26.15.1\n',
    makeActionFixture('    - name: Setup Node.js\n      with:\n        node-version: 26'),
    makeActionFixture('    - name: Setup Node.js\n      with:\n        node-version: 26.x'),
    makeActionFixture(
      '    - name: Setup Node.js\n      with:\n        node-version: ${{ steps.node.outputs.version }}'
    ),
    makeActionFixture(
      '    - name: Setup Node.js\n      with:\n        node-version: 26.15.1\n        node-version-file: .nvmrc'
    ),
    makeActionFixture(
      '    - name: Setup Node.js\n      with:\n        node-version: 26.15.1\n        check-latest: true'
    ),
  ]) {
    assert.throws(() => mod.parseActionNodePin(bad));
    assert.throws(() => mod.replaceActionNodePin(bad, '26.16.0'));
  }
  assert.throws(() => mod.replaceActionNodePin(quoted, '26.16'));
});

test('update-action-node.mjs selectLatestForLine handles semver, security, and incomplete releases', async () => {
  const mod = await import(UPDATE_SCRIPT);

  // Unsorted index, multi-digit minor, prerelease, other major lines
  const index = [
    { version: 'v27.1.0', date: '2026-12-20', security: false, files: ALL_PLATFORMS },
    { version: 'v26.9.0', date: '2026-07-01', security: false, files: ALL_PLATFORMS },
    { version: 'v26.16.0-rc.1', date: '2026-12-22', security: true, files: ALL_PLATFORMS },
    { version: 'v26.15.1', date: '2026-12-17', security: false, files: ALL_PLATFORMS },
    { version: 'v26.15.0', date: '2026-12-07', security: true, files: ALL_PLATFORMS },
    { version: 'v24.12.0', date: '2026-11-01', security: false, files: ALL_PLATFORMS },
  ];

  // Up to date
  const upToDate = mod.selectLatestForLine(index, 26, '26.15.1');
  assert.equal(upToDate.latest, '26.15.1');
  assert.equal(upToDate.needsUpdate, false);
  assert.equal(upToDate.isSecurity, false);
  assert.deepEqual(upToDate.securityReleases, []);
  assert.deepEqual(upToDate.skippedIncomplete, []);
  assert.equal(upToDate.hasSkippedSecurity, false);

  // Normal update (26.15.0 -> 26.15.1, no security release strictly after 26.15.0)
  const normal = mod.selectLatestForLine(index, 26, '26.15.0');
  assert.equal(normal.latest, '26.15.1');
  assert.equal(normal.needsUpdate, true);
  assert.equal(normal.isSecurity, false);
  assert.deepEqual(normal.securityReleases, []);

  // Intermediate security release (26.9.0 -> 26.15.1 crosses 26.15.0 security: true)
  const intermediateSec = mod.selectLatestForLine(index, 26, '26.9.0');
  assert.equal(intermediateSec.latest, '26.15.1');
  assert.equal(intermediateSec.needsUpdate, true);
  assert.equal(intermediateSec.isSecurity, true);
  assert.deepEqual(intermediateSec.securityReleases, ['26.15.0']);

  // Incomplete release newer than latest (non-security vs security)
  const withIncompleteNonSec = mod.selectLatestForLine(
    [
      { version: 'v26.16.0', date: '2026-12-25', security: false, files: ['linux-x64'] },
      ...index,
    ],
    26,
    '26.15.1'
  );
  assert.equal(withIncompleteNonSec.latest, '26.15.1');
  assert.equal(withIncompleteNonSec.skippedIncomplete.length, 1);
  assert.equal(withIncompleteNonSec.skippedIncomplete[0].version, '26.16.0');
  assert.equal(withIncompleteNonSec.hasSkippedSecurity, false);

  const withIncompleteSec = mod.selectLatestForLine(
    [
      { version: 'v26.16.0', date: '2026-12-25', security: true, files: ['linux-x64'] },
      ...index,
    ],
    26,
    '26.15.1'
  );
  assert.equal(withIncompleteSec.latest, '26.15.1');
  assert.equal(withIncompleteSec.skippedIncomplete.length, 1);
  assert.equal(withIncompleteSec.hasSkippedSecurity, true);

  // Superseded incomplete security release: 26.16.0 incomplete security + 26.16.1 complete
  const superseded = mod.selectLatestForLine(
    [
      { version: 'v26.16.1', date: '2026-12-26', security: false, files: ALL_PLATFORMS },
      { version: 'v26.16.0', date: '2026-12-25', security: true, files: ['linux-x64'] },
      ...index,
    ],
    26,
    '26.15.1'
  );
  assert.equal(superseded.latest, '26.16.1');
  assert.equal(superseded.needsUpdate, true);
  assert.equal(superseded.isSecurity, true);
  assert.deepEqual(superseded.securityReleases, ['26.16.0']);
  assert.deepEqual(superseded.skippedIncomplete, []);
  assert.equal(superseded.hasSkippedSecurity, false);

  // Malformed entry.date values are dropped to '' instead of throwing or leaking into PR metadata
  const malformedDates = mod.selectLatestForLine(
    [
      {
        version: 'v26.15.2',
        date: '2026-12-20 ![](https://example.test/x) @org',
        security: true,
        files: ALL_PLATFORMS,
      },
      ...index,
    ],
    26,
    '26.15.1'
  );
  assert.equal(malformedDates.latest, '26.15.2');
  assert.equal(malformedDates.isSecurity, true);
  assert.equal(malformedDates.releaseDate, '');

  const newlineDate = mod.selectLatestForLine(
    [
      {
        version: 'v26.15.2',
        date: '2026-12-20\nfoo',
        security: true,
        files: ALL_PLATFORMS,
      },
      ...index,
    ],
    26,
    '26.15.1'
  );
  assert.equal(newlineDate.latest, '26.15.2');
  assert.equal(newlineDate.isSecurity, true);
  assert.equal(newlineDate.releaseDate, '');

  // Major mismatch, downgrade, and empty major line all throw
  assert.throws(() => mod.selectLatestForLine(index, 24, '26.15.1'), /major/i);
  assert.throws(() => mod.selectLatestForLine(index, 26, '26.99.0'), /ahead|downgrade/i);
  assert.throws(
    () =>
      mod.selectLatestForLine(
        [{ version: 'v26.15.1', date: '2026-12-17', security: false, files: ['linux-x64'] }],
        26,
        '26.15.0'
      ),
    /complete/i
  );
});

test('update-action-node.mjs fetchNodeReleaseIndex validates HTTP, JSON, redirects, byte cap, and AbortSignal', async () => {
  const mod = await import(UPDATE_SCRIPT);

  let seenInit = null;
  const okData = [{ version: 'v26.15.1', files: ALL_PLATFORMS }];
  const fetched = await mod.fetchNodeReleaseIndex({
    url: 'https://example.test/index.json',
    fetchImpl: async (_url, init) => {
      seenInit = init;
      return Response.json(okData);
    },
  });
  assert.deepEqual(fetched, okData);
  assert.ok(seenInit?.signal instanceof AbortSignal);
  assert.equal(seenInit?.redirect, 'error');

  // Real HTTP 302 redirect is rejected without following the redirect target
  let followedRedirect = false;
  await withIndexServer(
    (req, res) => {
      if (req.url === '/other.json') {
        followedRedirect = true;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(okData));
        return;
      }
      res.writeHead(302, { location: '/other.json' }).end();
    },
    async url => {
      await assert.rejects(mod.fetchNodeReleaseIndex({ url }));
      assert.equal(followedRedirect, false, 'must not follow 302 redirect');
    }
  );

  // Content-Length above byte cap rejects upfront
  await assert.rejects(
    mod.fetchNodeReleaseIndex({
      url: 'https://example.test/index.json',
      maxBytes: 64,
      fetchImpl: async () =>
        new Response(JSON.stringify(okData), {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-length': '1024' },
        }),
    }),
    /exceed/i
  );

  // Streaming body exceeding byte cap cancels reader without pulling unbounded chunks
  let pulledChunks = 0;
  let cancelled = false;
  const hugeStream = new ReadableStream({
    pull(controller) {
      pulledChunks += 1;
      controller.enqueue(new Uint8Array(64).fill(0x61));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    mod.fetchNodeReleaseIndex({
      url: 'https://example.test/index.json',
      maxBytes: 128,
      fetchImpl: async () => new Response(hugeStream, { status: 200 }),
    }),
    /exceed/i
  );
  assert.equal(cancelled, true, 'stream must be cancelled on byte cap overflow');
  assert.ok(pulledChunks <= 4, `expected bounded pulls, got ${pulledChunks}`);

  await assert.rejects(
    mod.fetchNodeReleaseIndex({
      fetchImpl: async () => {
        throw new TypeError('network down');
      },
    }),
    /network down/
  );
  await assert.rejects(
    mod.fetchNodeReleaseIndex({
      fetchImpl: async () => new Response('fail', { status: 503 }),
    }),
    /503/
  );
  await assert.rejects(
    mod.fetchNodeReleaseIndex({
      fetchImpl: async () => new Response('{not json', { status: 200 }),
    })
  );
  await assert.rejects(
    mod.fetchNodeReleaseIndex({
      fetchImpl: async () => Response.json([]),
    })
  );
  await assert.rejects(
    mod.fetchNodeReleaseIndex({
      fetchImpl: async () => Response.json({ not: 'array' }),
    })
  );
});

test('update-action-node.mjs formatPrMetadata formats normal and security PRs without newlines or AI trailers', async () => {
  const mod = await import(UPDATE_SCRIPT);

  const normal = mod.formatPrMetadata({
    current: '26.15.0',
    latest: '26.15.1',
    releaseDate: '2026-12-17',
    isSecurity: false,
    securityReleases: [],
  });
  assert.equal(normal.title, 'chore(action): pin Node.js to 26.15.1');
  assert.equal(normal.commitMessage, 'chore(action): pin Node.js to 26.15.1');
  assert.doesNotMatch(normal.title, /[\r\n]/);
  assert.match(normal.body, /Approve workflows to run/);
  assert.doesNotMatch(normal.body, /Co-Authored-By|Generated with/i);

  const sec = mod.formatPrMetadata({
    current: '26.14.0',
    latest: '26.15.1',
    releaseDate: '2026-12-17',
    isSecurity: true,
    securityReleases: ['26.15.0'],
  });
  assert.equal(sec.title, 'fix(action): [security] pin Node.js to 26.15.1');
  assert.equal(sec.commitMessage, 'fix(action): [security] pin Node.js to 26.15.1');
  assert.match(sec.body, /26\.15\.0/);
  assert.match(sec.body, /`v1`/);
  assert.match(sec.body, /Approve workflows to run/);

  for (const badDate of [
    '2026-12-17\ninjected=1',
    '2026-12-20 ![](https://example.test/x) @org',
    'Dec 20, 2026',
  ]) {
    assert.throws(() =>
      mod.formatPrMetadata({
        current: '26.14.0',
        latest: '26.15.1',
        releaseDate: badDate,
        isSecurity: false,
      })
    );
  }

  for (const badSecurity of [
    ['26.15.0\ninjected=1'],
    ['26.15.0 ![](https://example.test/x) @org'],
    ['v26.15.0'],
    ['not-a-semver'],
  ]) {
    assert.throws(() =>
      mod.formatPrMetadata({
        current: '26.14.0',
        latest: '26.15.1',
        releaseDate: '2026-12-17',
        isSecurity: true,
        securityReleases: badSecurity,
      })
    );
  }
});

test('update-action-node.mjs CLI handles updates, security releases, warnings, and errors', async () => {
  await withTempDir(async dir => {
    const actionPath = join(dir, 'action.yml');
    const nvmrcPath = join(dir, '.nvmrc');
    const outPath = join(dir, 'github-output.txt');
    const bodyPath = join(dir, 'pr-body.md');

    const writeFixtures = pin => {
      writeFileSync(
        actionPath,
        makeActionFixture(
          [
            '    - name: Setup Node.js',
            '      uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
            '      with:',
            `        node-version: '${pin}'`,
          ].join('\n')
        ),
        'utf8'
      );
      writeFileSync(nvmrcPath, '26\n', 'utf8');
      writeFileSync(outPath, '', 'utf8');
    };

    let mode = 'http500';
    await withIndexServer(
      (_req, res) => {
        if (mode === 'http500') {
          res.writeHead(500).end('boom');
          return;
        }
        if (mode === 'bad-json') {
          res.writeHead(200, { 'content-type': 'application/json' }).end('{broken');
          return;
        }
        if (mode === 'incomplete-sec') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify([
              { version: 'v26.16.0', date: '2026-12-26', security: true, files: ['linux-x64'] },
              { version: 'v26.15.1', date: '2026-12-17', security: false, files: ALL_PLATFORMS },
            ])
          );
          return;
        }
        if (mode === 'superseded-sec') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify([
              { version: 'v26.16.1', date: '2026-12-26', security: false, files: ALL_PLATFORMS },
              { version: 'v26.16.0', date: '2026-12-25', security: true, files: ['linux-x64'] },
              { version: 'v26.15.1', date: '2026-12-17', security: false, files: ALL_PLATFORMS },
            ])
          );
          return;
        }
        if (mode === 'incomplete-nonsec') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify([
              { version: 'v26.16.0', date: '2026-12-26', security: false, files: ['linux-x64'] },
              { version: 'v26.15.1', date: '2026-12-17', security: false, files: ALL_PLATFORMS },
            ])
          );
          return;
        }
        if (mode === 'malformed-date-markdown') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify([
              {
                version: 'v26.15.1',
                date: '2026-12-20 ![](https://example.test/x) @org',
                security: true,
                files: ALL_PLATFORMS,
              },
            ])
          );
          return;
        }
        if (mode === 'malformed-date-newline') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify([
              {
                version: 'v26.15.1',
                date: '2026-12-20\nfoo',
                security: true,
                files: ALL_PLATFORMS,
              },
            ])
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify([
            { version: 'v26.15.1', date: '2026-12-17', security: false, files: ALL_PLATFORMS },
            { version: 'v26.15.0', date: '2026-12-07', security: true, files: ALL_PLATFORMS },
          ])
        );
      },
      async url => {
        const env = cleanEnv();

        // HTTP 500 -> non-zero with stderr
        writeFixtures('26.15.1');
        mode = 'http500';
        await assert.rejects(
          execFile(
            process.execPath,
            [UPDATE_SCRIPT, '--action', actionPath, '--nvmrc', nvmrcPath, '--index-url', url],
            { env }
          ),
          err => err.code !== 0 && /500/.test(err.stderr)
        );

        // Invalid JSON -> non-zero
        mode = 'bad-json';
        await assert.rejects(
          execFile(
            process.execPath,
            [UPDATE_SCRIPT, '--action', actionPath, '--nvmrc', nvmrcPath, '--index-url', url],
            { env }
          ),
          err => err.code !== 0 && err.stderr.length > 0
        );

        // Incomplete security release newer than latest -> non-zero
        mode = 'incomplete-sec';
        await assert.rejects(
          execFile(
            process.execPath,
            [UPDATE_SCRIPT, '--action', actionPath, '--nvmrc', nvmrcPath, '--index-url', url],
            { env }
          ),
          err => err.code !== 0 && /26\.16\.0/.test(err.stderr + err.stdout)
        );

        // Superseded incomplete security release -> exits 0, selects 26.16.1, marks is_security=true
        writeFixtures('26.15.1');
        mode = 'superseded-sec';
        await execFile(
          process.execPath,
          [
            UPDATE_SCRIPT,
            '--action',
            actionPath,
            '--nvmrc',
            nvmrcPath,
            '--index-url',
            url,
            '--github-output',
            outPath,
          ],
          { env }
        );
        const supOut = parseGithubOutput(outPath);
        assert.equal(supOut.latest, '26.16.1');
        assert.equal(supOut.needs_update, 'true');
        assert.equal(supOut.is_security, 'true');
        assert.equal(supOut.security_versions, '26.16.0');

        // Incomplete non-security release -> emits ::warning:: and exits 0
        writeFixtures('26.15.1');
        mode = 'incomplete-nonsec';
        const warnRes = await execFile(
          process.execPath,
          [UPDATE_SCRIPT, '--action', actionPath, '--nvmrc', nvmrcPath, '--index-url', url],
          { env }
        );
        assert.match(warnRes.stdout, /::warning::.*26\.16\.0/);

        // Malformed entry.date values never block security updates or leak into PR body / GITHUB_OUTPUT
        for (const badMode of ['malformed-date-markdown', 'malformed-date-newline']) {
          writeFixtures('26.14.0');
          mode = badMode;
          await execFile(
            process.execPath,
            [
              UPDATE_SCRIPT,
              '--action',
              actionPath,
              '--nvmrc',
              nvmrcPath,
              '--index-url',
              url,
              '--pr-body-file',
              bodyPath,
              '--github-output',
              outPath,
            ],
            { env }
          );
          const body = readFileSync(bodyPath, 'utf8');
          assert.doesNotMatch(body, /example\.test|@org|\(released|foo/);
          const out = parseGithubOutput(outPath);
          assert.equal(out.latest, '26.15.1');
          assert.equal(out.is_security, 'true');
          assert.equal(out.release_date, '');
        }

        // --write + --pr-body-file + --github-output on update crossing a security release
        writeFixtures('26.14.0');
        mode = 'normal';
        await execFile(
          process.execPath,
          [
            UPDATE_SCRIPT,
            '--action',
            actionPath,
            '--nvmrc',
            nvmrcPath,
            '--index-url',
            url,
            '--write',
            '--expect-version',
            '26.15.1',
            '--pr-body-file',
            bodyPath,
            '--github-output',
            outPath,
          ],
          { env }
        );
        assert.match(readFileSync(actionPath, 'utf8'), /node-version: '26\.15\.1'/);
        assert.match(readFileSync(bodyPath, 'utf8'), /26\.15\.0/);
        const writeOut = parseGithubOutput(outPath);
        assert.equal(writeOut.current, '26.14.0');
        assert.equal(writeOut.latest, '26.15.1');
        assert.equal(writeOut.needs_update, 'true');
        assert.equal(writeOut.is_security, 'true');
        assert.equal(writeOut.security_versions, '26.15.0');
        assert.equal(writeOut.release_date, '2026-12-17');
        assert.equal(writeOut.pr_title, 'fix(action): [security] pin Node.js to 26.15.1');
        assert.equal(writeOut.commit_message, 'fix(action): [security] pin Node.js to 26.15.1');

        // --expect-version mismatch exits non-zero
        await assert.rejects(
          execFile(
            process.execPath,
            [
              UPDATE_SCRIPT,
              '--action',
              actionPath,
              '--nvmrc',
              nvmrcPath,
              '--index-url',
              url,
              '--expect-version',
              '26.16.0',
            ],
            { env }
          ),
          err => err.code !== 0
        );

        // Up to date leaves action.yml untouched and sets needs_update=false
        const beforeContent = readFileSync(actionPath, 'utf8');
        writeFileSync(outPath, '', 'utf8');
        await execFile(
          process.execPath,
          [
            UPDATE_SCRIPT,
            '--action',
            actionPath,
            '--nvmrc',
            nvmrcPath,
            '--index-url',
            url,
            '--write',
            '--github-output',
            outPath,
          ],
          { env }
        );
        assert.equal(readFileSync(actionPath, 'utf8'), beforeContent);
        const sameOut = parseGithubOutput(outPath);
        assert.equal(sameOut.needs_update, 'false');
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 3. scripts/sync-action-node-pr.mjs status & rolling-branch PR sync tests
// ---------------------------------------------------------------------------

test('sync-action-node-pr.mjs --status reports already_open_current accurately across branch states', async () => {
  const scenarios = [
    { name: 'branch absent', remoteActionYml: null, openPrs: [], expected: 'false' },
    {
      name: 'remote pin older with open PR',
      remoteActionYml: makeActionFixture(
        "    - name: Setup Node.js\n      with:\n        node-version: '26.15.0'"
      ),
      openPrs: [{ number: 42 }],
      expected: 'false',
    },
    {
      name: 'remote pin current with NO open PR',
      remoteActionYml: makeActionFixture(
        "    - name: Setup Node.js\n      with:\n        node-version: '26.15.1'"
      ),
      openPrs: [],
      expected: 'false',
    },
    {
      name: 'remote pin malformed does not throw',
      remoteActionYml: 'name: broken\nruns:\n  steps: []\n',
      openPrs: [{ number: 42 }],
      expected: 'false',
    },
    {
      name: 'remote pin current AND only cross-repo fork PR exists',
      remoteActionYml: makeActionFixture(
        "    - name: Setup Node.js\n      with:\n        node-version: '26.15.1'"
      ),
      openPrs: [{ number: 55, isCrossRepository: true }],
      expected: 'false',
      expectedOpenPrCount: 0,
    },
    {
      name: 'remote pin current AND open PR exists',
      remoteActionYml: makeActionFixture(
        "    - name: Setup Node.js\n      with:\n        node-version: '26.15.1'"
      ),
      openPrs: [{ number: 42 }],
      expected: 'true',
      expectedOpenPrCount: 1,
    },
  ];

  for (const sc of scenarios) {
    await withTempDir(async dir => {
      const { workDir, env } = await setupGitRepoWithStubGh(dir, sc);
      const outPath = join(dir, 'out.txt');
      writeFileSync(outPath, '', 'utf8');
      const { stdout } = await execFile(
        process.execPath,
        [SYNC_SCRIPT, '--status', '--version', '26.15.1', '--github-output', outPath],
        { cwd: workDir, env }
      );
      const out = parseGithubOutput(outPath);
      assert.equal(out.already_open_current, sc.expected, sc.name);
      if (sc.expectedOpenPrCount !== undefined) {
        const parsed = JSON.parse(stdout.trim());
        assert.equal(parsed.openPrCount, sc.expectedOpenPrCount, sc.name);
        assert.equal(parsed.alreadyOpenCurrent, sc.expected === 'true', sc.name);
      }
    });
  }
});

test('sync-action-node-pr.mjs ignores cross-repo fork PRs when syncing', async () => {
  const currentRemote = makeActionFixture(
    "    - name: Setup Node.js\n      with:\n        node-version: '26.15.1'"
  );

  // Fork-only open PR -> creates same-repo PR, never edits fork PR #55
  await withTempDir(async dir => {
    const { workDir, env, readGhCalls } = await setupGitRepoWithStubGh(dir, {
      remoteActionYml: currentRemote,
      openPrs: [{ number: 55, isCrossRepository: true }],
    });
    const bodyFile = join(dir, 'body.md');
    writeFileSync(bodyFile, 'Body\n', 'utf8');
    writeFileSync(join(workDir, 'action.yml'), currentRemote, 'utf8');

    await execFile(
      process.execPath,
      [
        SYNC_SCRIPT,
        '--version',
        '26.15.1',
        '--title',
        'chore(action): pin Node.js to 26.15.1',
        '--commit-message',
        'chore(action): pin Node.js to 26.15.1',
        '--body-file',
        bodyFile,
      ],
      { cwd: workDir, env }
    );

    const calls = readGhCalls();
    assert.ok(calls.some(c => c.args[0] === 'pr' && c.args[1] === 'create'), 'expected gh pr create');
    assert.ok(
      !calls.some(c => c.args[0] === 'pr' && c.args[1] === 'edit' && c.args[2] === '55'),
      'must never edit cross-repo fork PR #55'
    );
  });

  // Mixed fork PR #55 + same-repo PR #77 -> edits #77, never #55
  await withTempDir(async dir => {
    const { workDir, env, readGhCalls } = await setupGitRepoWithStubGh(dir, {
      remoteActionYml: currentRemote,
      openPrs: [
        { number: 55, isCrossRepository: true },
        { number: 77, isCrossRepository: false },
      ],
    });
    const bodyFile = join(dir, 'body.md');
    writeFileSync(bodyFile, 'Body\n', 'utf8');
    writeFileSync(join(workDir, 'action.yml'), currentRemote, 'utf8');

    await execFile(
      process.execPath,
      [
        SYNC_SCRIPT,
        '--version',
        '26.15.1',
        '--title',
        'chore(action): pin Node.js to 26.15.1',
        '--commit-message',
        'chore(action): pin Node.js to 26.15.1',
        '--body-file',
        bodyFile,
      ],
      { cwd: workDir, env }
    );

    const calls = readGhCalls();
    assert.ok(calls.some(c => c.args[0] === 'pr' && c.args[1] === 'edit' && c.args[2] === '77'));
    assert.ok(!calls.some(c => c.args[0] === 'pr' && c.args[1] === 'edit' && c.args[2] === '55'));
  });
});

test('sync-action-node-pr.mjs creates branch and PR when absent, with best-effort security label', async () => {
  await withTempDir(async dir => {
    const { bareDir, workDir, env, readGhCalls } = await setupGitRepoWithStubGh(dir, {
      remoteActionYml: null,
      openPrs: [],
    });
    const bodyFile = join(dir, 'body.md');
    writeFileSync(bodyFile, 'Security update body\n', 'utf8');
    writeFileSync(
      join(workDir, 'action.yml'),
      makeActionFixture(
        [
          '    - name: Setup Node.js',
          '      uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
          '      with:',
          "        node-version: '26.15.1'",
        ].join('\n')
      ),
      'utf8'
    );

    await execFile(
      process.execPath,
      [
        SYNC_SCRIPT,
        '--version',
        '26.15.1',
        '--title',
        'fix(action): [security] pin Node.js to 26.15.1',
        '--commit-message',
        'fix(action): [security] pin Node.js to 26.15.1',
        '--body-file',
        bodyFile,
        '--is-security',
      ],
      { cwd: workDir, env }
    );

    // Remote branch exists and holds 26.15.1
    const { stdout: remoteFile } = await execFile(
      'git',
      ['--git-dir', bareDir, 'show', 'refs/heads/chore/action-node-pin:action.yml'],
      { env }
    );
    assert.match(remoteFile, /node-version: '26\.15\.1'/);

    const calls = readGhCalls();
    const createCall = calls.find(c => c.args[0] === 'pr' && c.args[1] === 'create');
    assert.ok(createCall, 'expected gh pr create');
    assert.ok(!createCall.args.includes('--label'), 'gh pr create must not pass --label');
    assert.equal(createCall.bodyContent, 'Security update body\n');

    // Best-effort security label edit uses the PR URL returned by gh pr create and ignores missing label error
    const labelCall = calls.find(
      c => c.args[0] === 'pr' && c.args[1] === 'edit' && c.args.includes('--add-label')
    );
    assert.ok(labelCall, 'expected best-effort gh pr edit --add-label security');
    assert.equal(labelCall.args[2], 'https://github.com/centinela-dev/centinela/pull/999');
  });
});

test('sync-action-node-pr.mjs updates older/malformed remote branch and edits existing PR', async () => {
  for (const remoteActionYml of [
    makeActionFixture("    - name: Setup Node.js\n      with:\n        node-version: '26.15.0'"),
    'broken yaml without Setup Node.js step\n',
  ]) {
    await withTempDir(async dir => {
      const { bareDir, workDir, env, remoteBranchSha, readGhCalls } = await setupGitRepoWithStubGh(
        dir,
        { remoteActionYml, openPrs: [{ number: 77 }] }
      );
      const bodyFile = join(dir, 'body.md');
      writeFileSync(bodyFile, 'Updated body\n', 'utf8');
      writeFileSync(
        join(workDir, 'action.yml'),
        makeActionFixture("    - name: Setup Node.js\n      with:\n        node-version: '26.15.1'"),
        'utf8'
      );

      await execFile(
        process.execPath,
        [
          SYNC_SCRIPT,
          '--version',
          '26.15.1',
          '--title',
          'chore(action): pin Node.js to 26.15.1',
          '--commit-message',
          'chore(action): pin Node.js to 26.15.1',
          '--body-file',
          bodyFile,
        ],
        { cwd: workDir, env }
      );

      const { stdout: newSha } = await execFile(
        'git',
        ['--git-dir', bareDir, 'rev-parse', 'refs/heads/chore/action-node-pin'],
        { env }
      );
      assert.notEqual(newSha.trim(), remoteBranchSha, 'branch should have been updated');

      const calls = readGhCalls();
      const editCall = calls.find(
        c => c.args[0] === 'pr' && c.args[1] === 'edit' && c.args[2] === '77'
      );
      assert.ok(editCall, 'expected gh pr edit on existing PR #77');
      assert.ok(!calls.some(c => c.args[0] === 'pr' && c.args[1] === 'create'));
    });
  }
});

test('sync-action-node-pr.mjs skips push when remote pin matches, and creates or edits PR independently', async () => {
  const currentRemote = makeActionFixture(
    "    - name: Setup Node.js\n      with:\n        node-version: '26.15.1'"
  );

  // Same pin + open PR -> skips push, edits PR
  await withTempDir(async dir => {
    const { bareDir, workDir, env, remoteBranchSha, readGhCalls } = await setupGitRepoWithStubGh(
      dir,
      { remoteActionYml: currentRemote, openPrs: [{ number: 88 }] }
    );
    const bodyFile = join(dir, 'body.md');
    writeFileSync(bodyFile, 'Refreshed body\n', 'utf8');
    writeFileSync(join(workDir, 'action.yml'), currentRemote, 'utf8');

    await execFile(
      process.execPath,
      [
        SYNC_SCRIPT,
        '--version',
        '26.15.1',
        '--title',
        'chore(action): pin Node.js to 26.15.1',
        '--commit-message',
        'chore(action): pin Node.js to 26.15.1',
        '--body-file',
        bodyFile,
      ],
      { cwd: workDir, env }
    );

    const { stdout: afterSha } = await execFile(
      'git',
      ['--git-dir', bareDir, 'rev-parse', 'refs/heads/chore/action-node-pin'],
      { env }
    );
    assert.equal(afterSha.trim(), remoteBranchSha, 'must skip push when remote pin already matches');
    const calls = readGhCalls();
    assert.ok(calls.some(c => c.args[0] === 'pr' && c.args[1] === 'edit' && c.args[2] === '88'));
  });

  // Same pin + NO open PR (stale remote branch after main advanced) -> pushes fresh commit parented on main@HEAD before gh pr create
  await withTempDir(async dir => {
    const { bareDir, seedDir, env, remoteBranchSha, readGhCalls } = await setupGitRepoWithStubGh(
      dir,
      { remoteActionYml: currentRemote, openPrs: [] }
    );
    // Advance main (simulating new commits / reverted pin on main while origin/chore/action-node-pin stays stale)
    await execFile('git', ['switch', 'main'], { cwd: seedDir, env });
    writeFileSync(join(seedDir, 'README.md'), 'main advanced\n', 'utf8');
    await execFile('git', ['add', 'README.md'], { cwd: seedDir, env });
    await execFile('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'advance main'], {
      cwd: seedDir,
      env,
    });
    const { stdout: mainHeadOut } = await execFile('git', ['rev-parse', 'HEAD'], {
      cwd: seedDir,
      env,
    });
    const mainHeadSha = mainHeadOut.trim();
    await execFile('git', ['push', 'origin', 'main'], { cwd: seedDir, env });

    const freshWorkDir = join(dir, 'fresh-work');
    await execFile(
      'git',
      ['clone', '--depth', '1', '--single-branch', '--branch', 'main', bareDir, freshWorkDir],
      { env }
    );

    const bodyFile = join(dir, 'body.md');
    writeFileSync(bodyFile, 'Body for recreated PR\n', 'utf8');
    writeFileSync(join(freshWorkDir, 'action.yml'), currentRemote, 'utf8');

    await execFile(
      process.execPath,
      [
        SYNC_SCRIPT,
        '--version',
        '26.15.1',
        '--title',
        'chore(action): pin Node.js to 26.15.1',
        '--commit-message',
        'chore(action): pin Node.js to 26.15.1',
        '--body-file',
        bodyFile,
      ],
      { cwd: freshWorkDir, env }
    );

    const { stdout: afterSha } = await execFile(
      'git',
      ['--git-dir', bareDir, 'rev-parse', 'refs/heads/chore/action-node-pin'],
      { env }
    );
    assert.notEqual(
      afterSha.trim(),
      remoteBranchSha,
      'must push a fresh commit when creating a new PR over a stale remote branch'
    );
    const { stdout: parentSha } = await execFile(
      'git',
      ['--git-dir', bareDir, 'rev-parse', 'refs/heads/chore/action-node-pin^'],
      { env }
    );
    assert.equal(parentSha.trim(), mainHeadSha, 'new commit must be parented on main@HEAD');
    const calls = readGhCalls();
    assert.ok(calls.some(c => c.args[0] === 'pr' && c.args[1] === 'create'));
  });

  // gh pr create failure emits actionable ::error:: and exits non-zero
  await withTempDir(async dir => {
    const { workDir, env } = await setupGitRepoWithStubGh(dir, {
      remoteActionYml: currentRemote,
      openPrs: [],
      failPrCreate: true,
    });
    const bodyFile = join(dir, 'body.md');
    writeFileSync(bodyFile, 'Body\n', 'utf8');
    writeFileSync(join(workDir, 'action.yml'), currentRemote, 'utf8');

    await assert.rejects(
      execFile(
        process.execPath,
        [
          SYNC_SCRIPT,
          '--version',
          '26.15.1',
          '--title',
          'chore(action): pin Node.js to 26.15.1',
          '--commit-message',
          'chore(action): pin Node.js to 26.15.1',
          '--body-file',
          bodyFile,
        ],
        { cwd: workDir, env }
      ),
      err =>
        err.code !== 0 &&
        /::error::/.test(err.stdout + err.stderr) &&
        /CENTINELA_APP_CLIENT_ID/.test(err.stdout + err.stderr) &&
        /Allow GitHub Actions to create and approve pull requests/.test(err.stdout + err.stderr)
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Workflow hygiene & privilege-separation checks
// ---------------------------------------------------------------------------

test('update-action-node.yml passes checkWorkflows and enforces strict privilege separation', () => {
  assert.ok(existsSync(WORKFLOW_PATH), 'expected .github/workflows/update-action-node.yml');
  const content = readFileSync(WORKFLOW_PATH, 'utf8');
  const file = '.github/workflows/update-action-node.yml';
  const patch =
    `@@ -0,0 +1,${content.split('\n').length} @@\n` +
    content
      .split('\n')
      .map(line => `+${line}`)
      .join('\n');

  const findings = checkWorkflows({
    files: [{ filename: file, status: 'added', patch }],
    workflows: [{ file, content }],
    owner: 'centinela-dev',
  });
  assert.deepEqual(findings, [], `checkWorkflows findings: ${JSON.stringify(findings)}`);

  // action.yml also passes checkWorkflows cleanly
  const actionContent = readFileSync(join(ROOT, 'action.yml'), 'utf8');
  const actionPatch =
    `@@ -0,0 +1,${actionContent.split('\n').length} @@\n` +
    actionContent
      .split('\n')
      .map(line => `+${line}`)
      .join('\n');
  const actionFindings = checkWorkflows({
    files: [{ filename: 'action.yml', status: 'modified', patch: actionPatch }],
    workflows: [{ file: 'action.yml', content: actionContent }],
    owner: 'centinela-dev',
  });
  assert.deepEqual(actionFindings, [], `action.yml checkWorkflows findings: ${JSON.stringify(actionFindings)}`);

  // Top-level permissions: {}, schedule + workflow_dispatch
  assert.match(content, /^permissions:\s*\{\}\s*$/m);
  assert.match(content, /^\s+schedule:\s*$/m);
  assert.match(content, /^\s+workflow_dispatch:\s*$/m);

  // Two distinct jobs: verify and open-pr, each with timeout-minutes
  const parsedJobs = jobs(content);
  assert.deepEqual(
    parsedJobs.map(j => j.name),
    ['verify', 'open-pr']
  );
  for (const job of parsedJobs) {
    assert.equal(job.timeout, true, `job ${job.name} must define timeout-minutes`);
  }

  // Every uses: in workflow is 40-char SHA pinned
  const usesLines = content
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith('uses:') || l.startsWith('- uses:'));
  assert.ok(usesLines.length >= 5);
  for (const line of usesLines) {
    assert.match(line, /uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}\b/, `unpinned uses: ${line}`);
  }

  // Every checkout pins ref: main and persist-credentials: false
  const checkoutCount = (content.match(/actions\/checkout@/g) || []).length;
  assert.equal(checkoutCount, 2);
  assert.equal((content.match(/\bref:\s*main\b/g) || []).length, 2);
  assert.equal((content.match(/\bpersist-credentials:\s*false\b/g) || []).length, 2);

  // Split verify vs open-pr job blocks
  const openPrIdx = content.indexOf('\n  open-pr:');
  assert.ok(openPrIdx > 0);
  const verifyBlock = content.slice(content.indexOf('\n  verify:'), openPrIdx);
  const openPrBlock = content.slice(openPrIdx);

  // verify is strictly read-only
  assert.match(verifyBlock, /contents:\s*read/);
  assert.match(verifyBlock, /pull-requests:\s*read/);
  assert.doesNotMatch(verifyBlock, /:\s*write\b/);

  // open-pr never uses node-version-file, check-latest, npm, or untrusted candidate version in setup-node
  assert.match(openPrBlock, /contents:\s*write/);
  assert.match(openPrBlock, /pull-requests:\s*write/);
  assert.doesNotMatch(openPrBlock, /\bnode-version-file\b/);
  assert.doesNotMatch(openPrBlock, /\bcheck-latest\b/);
  assert.doesNotMatch(openPrBlock, /\bnpm\b/);

  const openPrSetupNode = sliceStepBlock(openPrBlock, 'Setup pinned Node.js');
  assert.doesNotMatch(openPrSetupNode, /needs\.verify\.outputs\.latest/);
  assert.match(openPrSetupNode, /steps\.current_pin\.outputs\.version/);
});
