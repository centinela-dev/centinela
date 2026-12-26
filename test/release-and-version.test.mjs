import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPackageVersion, compareSemver, diagnoseRepo, runDoctorCli } from '../src/cli-doctor.mjs';
import { checkWorkflows, runLines } from '../src/lib/workflows.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const VALIDATE_SCRIPT = path.join(REPO_ROOT, 'scripts/validate-release.mjs');
const RELEASE_WORKFLOW = path.join(REPO_ROOT, '.github/workflows/release.yml');

function fullAddedPatch(content) {
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}`;
}

test('validateRelease accepts matching stable and prerelease tags and rejects invalid metadata', async () => {
  const { validateRelease } = await import('../scripts/validate-release.mjs');

  const stable = validateRelease({
    refName: 'v1.16.3',
    pkg: { version: '1.16.3' },
    lockfile: { version: '1.16.3', packages: { '': { version: '1.16.3' } } },
    npmVersion: '11.21.3',
  });
  assert.deepEqual(stable, { version: '1.16.3', isPrerelease: false });

  const prerelease = validateRelease({
    refName: 'v1.16.3-rc.0',
    pkg: { version: '1.16.3-rc.0' },
    lockfile: { version: '1.16.3-rc.0', packages: { '': { version: '1.16.3-rc.0' } } },
    npmVersion: '11.5.1',
  });
  assert.deepEqual(prerelease, { version: '1.16.3-rc.0', isPrerelease: true });

  const badTags = ['v1', 'v1.16', '1.16.3', 'v01.0.0', 'v1.16.3-rc..0', 'v1.16.3-01', 'v1.16.3+1', 'v1.16.3-'];
  for (const refName of badTags) {
    assert.throws(
      () =>
        validateRelease({
          refName,
          pkg: { version: refName.replace(/^v/, '') },
          lockfile: { version: refName.replace(/^v/, ''), packages: { '': { version: refName.replace(/^v/, '') } } },
          npmVersion: '11.21.3',
        }),
      /tag|semver/i,
      `expected tag "${refName}" to be rejected`
    );
  }

  assert.throws(
    () =>
      validateRelease({
        refName: 'v1.16.3',
        pkg: { version: '1.16.2' },
        lockfile: { version: '1.16.3', packages: { '': { version: '1.16.3' } } },
        npmVersion: '11.21.3',
      }),
    /package\.json/
  );

  assert.throws(
    () =>
      validateRelease({
        refName: 'v1.16.3',
        pkg: { version: '1.16.3' },
        lockfile: { version: '1.16.2', packages: { '': { version: '1.16.3' } } },
        npmVersion: '11.21.3',
      }),
    /package-lock\.json/
  );

  assert.throws(
    () =>
      validateRelease({
        refName: 'v1.16.3',
        pkg: { version: '1.16.3' },
        lockfile: { version: '1.16.3', packages: { '': { version: '1.16.2' } } },
        npmVersion: '11.21.3',
      }),
    /package-lock\.json/
  );

  for (const oldNpm of ['11.5.0', '10.9.2', '11.5.1-rc.0', 'invalid']) {
    assert.throws(
      () =>
        validateRelease({
          refName: 'v1.16.3',
          pkg: { version: '1.16.3' },
          lockfile: { version: '1.16.3', packages: { '': { version: '1.16.3' } } },
          npmVersion: oldNpm,
        }),
      /npm/i,
      `expected npm "${oldNpm}" to be rejected`
    );
  }
});

test('readNpmVersion invokes cmd.exe without shell on win32 and npm without shell on POSIX', async () => {
  const { readNpmVersion } = await import('../scripts/validate-release.mjs');
  assert.equal(typeof readNpmVersion, 'function');

  const calls = [];
  const fakeExec = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return '11.21.3\r\n';
  };

  assert.equal(
    readNpmVersion({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      execFileSyncImpl: fakeExec,
    }),
    '11.21.3'
  );
  assert.deepEqual(calls[0], {
    bin: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/c', 'npm.cmd --version'],
    opts: {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  });
  assert.equal('shell' in calls[0].opts, false);

  assert.equal(readNpmVersion({ platform: 'win32', env: {}, execFileSyncImpl: fakeExec }), '11.21.3');
  assert.deepEqual(calls[1], {
    bin: 'cmd.exe',
    args: ['/d', '/s', '/c', 'npm.cmd --version'],
    opts: {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  });
  assert.equal('shell' in calls[1].opts, false);

  assert.equal(readNpmVersion({ platform: 'linux', execFileSyncImpl: fakeExec }), '11.21.3');
  assert.deepEqual(calls[2], {
    bin: 'npm',
    args: ['--version'],
    opts: {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  });
  assert.equal('shell' in calls[2].opts, false);
});

test('validate-release CLI writes is_prerelease to GITHUB_OUTPUT in an isolated environment', async () => {
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-release-out-'));
  try {
    const outFile = path.join(dir, 'github-output.txt');
    execFileSync(process.execPath, [VALIDATE_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        REF_NAME: `v${pkg.version}`,
        GITHUB_OUTPUT: outFile,
      },
    });
    const written = await readFile(outFile, 'utf8');
    assert.equal(written.trim(), `is_prerelease=${pkg.version.includes('-')}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('release workflow enforces tag trigger, OIDC job isolation, SHA pinning, and passes checkWorkflows', async () => {
  const content = await readFile(RELEASE_WORKFLOW, 'utf8');

  // Trigger uses v*.*.* (never bare v*) and constant non-canceling concurrency group.
  assert.match(content, /tags:\s*(?:\[\s*['"]v\*\.\*\.\*['"]\s*\]|\n\s+-\s+['"]v\*\.\*\.\*['"])/);
  assert.doesNotMatch(content, /tags:\s*(?:\[\s*['"]v\*['"]\s*\]|\n\s+-\s+['"]v\*['"])/);
  assert.match(content, /concurrency:\s*\n\s+group:\s+npm-release\s*\n\s+cancel-in-progress:\s+false/);
  assert.match(content, /^permissions:\s*\{\s*\}\s*$/m);

  // Split into verify and publish job blocks.
  const verifyStart = content.indexOf('\n  verify:\n');
  const publishStart = content.indexOf('\n  publish:\n');
  assert.ok(verifyStart !== -1 && publishStart !== -1 && verifyStart < publishStart, 'release.yml must define verify then publish jobs');
  const verifyBlock = content.slice(verifyStart, publishStart);
  const publishBlock = content.slice(publishStart);

  // verify job: read-only, ancestry check, zero id-token, runs all gates.
  assert.match(verifyBlock, /permissions:\s*\n\s+contents:\s+read/);
  assert.doesNotMatch(verifyBlock, /id-token:\s*write/);
  assert.match(verifyBlock, /fetch-depth:\s*0/);
  assert.match(verifyBlock, /git merge-base --is-ancestor "\$GITHUB_SHA" refs\/remotes\/origin\/main/);
  assert.doesNotMatch(verifyBlock, /(?<!refs\/remotes\/)\borigin\/main\b/);
  assert.match(verifyBlock, /node scripts\/validate-release\.mjs/);
  assert.match(verifyBlock, /npm ci --ignore-scripts/);
  assert.match(verifyBlock, /npm test/);
  assert.match(verifyBlock, /npm run eval/);
  assert.match(verifyBlock, /resolveConfig\(\{\}\)/);

  // publish job: depends on verify, OIDC id-token: write, no npm ci/test, provenance publish with next only on prerelease.
  assert.match(publishBlock, /needs:\s*verify/);
  assert.match(publishBlock, /id-token:\s*write/);
  assert.match(publishBlock, /contents:\s*read/);
  assert.match(publishBlock, /node scripts\/validate-release\.mjs/);
  assert.match(
    publishBlock,
    /if \[ "\$IS_PRERELEASE" = "true" \]; then\s+npm publish --provenance --access public --tag next\s+elif \[ "\$IS_PRERELEASE" = "false" \]; then\s+npm publish --provenance --access public\s+else\b[\s\S]*?\bexit 1\b[\s\S]*?\bfi\b/
  );
  const elseMatch = publishBlock.match(/\belse\b([\s\S]*?)\bfi\b/);
  assert.ok(elseMatch, 'publish job must have a fail-closed else branch');
  assert.match(elseMatch[1], /\bexit 1\b/);
  assert.doesNotMatch(elseMatch[1], /npm publish/);
  assert.doesNotMatch(publishBlock, /--tag\s+latest/);
  assert.doesNotMatch(publishBlock, /npm ci\b/);
  assert.doesNotMatch(publishBlock, /npm test\b/);

  // Every action is SHA-pinned; checkout disables persisted credentials; setup-node omits registry-url; no auth tokens or run expression injection.
  const usesMatches = [...content.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)];
  assert.ok(usesMatches.length >= 4, 'expected pinned checkout and setup-node in both jobs');
  for (const [, spec] of usesMatches) {
    assert.match(spec, /@[0-9a-f]{40}$/, `action must be pinned to 40-char SHA: ${spec}`);
  }
  const checkoutCount = (content.match(/uses:\s*actions\/checkout@/g) ?? []).length;
  const persistFalseCount = (content.match(/persist-credentials:\s*false/g) ?? []).length;
  assert.equal(persistFalseCount, checkoutCount, 'every checkout must set persist-credentials: false');
  assert.doesNotMatch(content, /registry-url\s*:/);
  assert.doesNotMatch(content, /\bNODE_AUTH_TOKEN\b|\bNPM_TOKEN\b/);
  const scriptLines = runLines(content);
  const workflowLines = content.split('\n');
  for (const lineNo of scriptLines) {
    assert.doesNotMatch(
      workflowLines[lineNo - 1],
      /\$\{\{/,
      `run: line ${lineNo} must not interpolate GitHub Actions expressions`
    );
  }

  // Passes Centinela's own workflow security checker with 0 findings.
  const findings = checkWorkflows({
    files: [{ filename: '.github/workflows/release.yml', status: 'added', patch: fullAddedPatch(content) }],
    workflows: [{ file: '.github/workflows/release.yml', content }],
    owner: 'centinela-dev',
  });
  assert.deepEqual(findings, []);

  // Negative control: removing timeout-minutes triggers workflow-timeout.
  const withoutTimeout = content.replace(/^\s+timeout-minutes:.*$/gm, '');
  const negativeFindings = checkWorkflows({
    files: [{ filename: '.github/workflows/release.yml', status: 'added', patch: fullAddedPatch(withoutTimeout) }],
    workflows: [{ file: '.github/workflows/release.yml', content: withoutTimeout }],
    owner: 'centinela-dev',
  });
  assert.ok(negativeFindings.some(f => f.id === 'workflow-timeout'), 'negative control must trigger workflow-timeout');
});

test('compareSemver handles SemVer 2.0.0 ordering and rejects invalid or terminal-injection strings', () => {
  assert.equal(compareSemver('1.13.0', '1.16.2'), -1);
  assert.equal(compareSemver('1.16.2', '2.0.0'), -1);
  assert.equal(compareSemver('1.16.2', '1.16.2'), 0);
  assert.equal(compareSemver('1.16.3', '1.16.2'), 1);
  assert.equal(compareSemver('1.16.3-rc.0', '1.16.3'), -1);
  assert.equal(compareSemver('1.16.3', '1.16.3-rc.0'), 1);
  assert.equal(compareSemver('1.16.3-rc.2', '1.16.3-rc.10'), -1);
  assert.equal(compareSemver('1.16.3-1', '1.16.3-alpha'), -1);
  assert.equal(compareSemver('1.16.3-alpha', '1.16.3-alpha.1'), -1);
  assert.equal(compareSemver('1.16.2+build.1', '1.16.2+build.99'), 0);

  for (const invalid of [
    '',
    'v1.16.2',
    '1.16',
    '01.2.3',
    '1.16.2\x1b[31m',
    '1.16.2\nmalicious',
    '1.16.2; rm -rf /',
    null,
    undefined,
    123,
  ]) {
    assert.equal(compareSemver(invalid, '1.16.2'), null, `expected invalid lhs ${String(invalid)} -> null`);
    assert.equal(compareSemver('1.16.2', invalid), null, `expected invalid rhs ${String(invalid)} -> null`);
  }
});

test('checkPackageVersion warns when outdated, passes when current or ahead, and degrades cleanly on errors', async () => {
  let capturedUrl = null;
  let capturedSignal = null;
  const mockJsonFetch = payload => async (url, opts) => {
    capturedUrl = url;
    capturedSignal = opts?.signal ?? null;
    return {
      ok: true,
      async json() {
        return payload;
      },
      body: { async cancel() {} },
    };
  };

  // Outdated minor
  const outdated = await checkPackageVersion({
    currentVersion: '1.13.0',
    packageName: 'centinela-dev',
    fetchImpl: mockJsonFetch({ latest: '1.16.2' }),
  });
  assert.equal(capturedUrl, 'https://registry.npmjs.org/-/package/centinela-dev/dist-tags');
  assert.ok(capturedSignal instanceof AbortSignal, 'fetch must receive an AbortSignal');
  assert.equal(outdated.name, 'version');
  assert.equal(outdated.status, 'warn');
  assert.match(outdated.detail, /v1\.13\.0/);
  assert.match(outdated.detail, /npx centinela-dev@1\.16\.2/);
  assert.match(outdated.detail, /npm i -g centinela-dev@1\.16\.2/);

  // Outdated prerelease
  const prerelease = await checkPackageVersion({
    currentVersion: '1.16.2-rc.0',
    packageName: 'centinela-dev',
    fetchImpl: mockJsonFetch({ latest: '1.16.2' }),
  });
  assert.equal(prerelease.status, 'warn');
  assert.match(prerelease.detail, /centinela-dev@1\.16\.2/);

  // Cross-major outdated recommends exact @2.0.0 (not @1)
  const crossMajor = await checkPackageVersion({
    currentVersion: '1.16.2',
    packageName: 'centinela-dev',
    fetchImpl: mockJsonFetch({ latest: '2.0.0' }),
  });
  assert.equal(crossMajor.status, 'warn');
  assert.match(crossMajor.detail, /npx centinela-dev@2\.0\.0/);
  assert.match(crossMajor.detail, /npm i -g centinela-dev@2\.0\.0/);

  // Equal and ahead -> ok
  const same = await checkPackageVersion({
    currentVersion: '1.16.2',
    packageName: 'centinela-dev',
    fetchImpl: mockJsonFetch({ latest: '1.16.2' }),
  });
  assert.equal(same.status, 'ok');
  assert.match(same.detail, /v1\.16\.2/);

  const ahead = await checkPackageVersion({
    currentVersion: '1.16.2',
    packageName: 'centinela-dev',
    fetchImpl: mockJsonFetch({ latest: '1.13.0' }),
  });
  assert.equal(ahead.status, 'ok');

  // Non-2xx cancels response body and returns null
  let canceled = false;
  const http500 = await checkPackageVersion({
    currentVersion: '1.16.2',
    packageName: 'centinela-dev',
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      body: {
        async cancel() {
          canceled = true;
        },
      },
    }),
  });
  assert.equal(http500, null);
  assert.equal(canceled, true, 'unread non-2xx response body must be canceled');

  // Network error -> null
  assert.equal(
    await checkPackageVersion({
      currentVersion: '1.16.2',
      packageName: 'centinela-dev',
      fetchImpl: async () => {
        throw new Error('network down');
      },
    }),
    null
  );

  // Invalid JSON -> null
  assert.equal(
    await checkPackageVersion({
      currentVersion: '1.16.2',
      packageName: 'centinela-dev',
      fetchImpl: async () => ({
        ok: true,
        async json() {
          throw new SyntaxError('bad json');
        },
      }),
    }),
    null
  );

  // Missing or malformed latest -> null
  assert.equal(
    await checkPackageVersion({
      currentVersion: '1.16.2',
      packageName: 'centinela-dev',
      fetchImpl: mockJsonFetch({}),
    }),
    null
  );
  assert.equal(
    await checkPackageVersion({
      currentVersion: '1.16.2',
      packageName: 'centinela-dev',
      fetchImpl: mockJsonFetch({ latest: '1.16.2\x1b[31m' }),
    }),
    null
  );
});

test('diagnoseRepo and runDoctorCli warn on outdated npm version online and skip fetch with --offline', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-doctor-version-'));
  try {
    await mkdir(path.join(dir, '.github/workflows'), { recursive: true });
    await writeFile(path.join(dir, '.github/centinela.json'), JSON.stringify({ mode: 'team', ai: { autoReview: 'off' } }));
    await writeFile(
      path.join(dir, '.github/workflows/centinela.yml'),
      'on:\n  pull_request:\njobs:\n  centinela:\n    permissions:\n      id-token: write\n    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1\n'
    );

    const execImpl = bin => {
      if (bin === 'git') return `${dir}\n`;
      if (bin === 'typos') return 'typos-cli 1.51.1\n';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };

    let fetchCalls = 0;
    const fetchImpl = async () => {
      fetchCalls++;
      return {
        ok: true,
        async json() {
          return { latest: '9.9.9' };
        },
      };
    };

    const online = await diagnoseRepo({
      dir,
      env: {},
      nodeVersion: '26.14.0',
      currentVersion: '1.13.0',
      execImpl,
      fetchImpl,
    });
    assert.equal(online.ok, true);
    assert.equal(fetchCalls, 1);
    const versionCheck = online.checks.find(c => c.name === 'version');
    assert.equal(versionCheck?.status, 'warn');
    assert.match(versionCheck.detail, /centinela-dev@9\.9\.9/);

    const logs = [];
    const code = await runDoctorCli(['--dir', dir, '--json'], msg => logs.push(msg), {
      env: {},
      nodeVersion: '26.14.0',
      currentVersion: '1.13.0',
      execImpl,
      fetchImpl,
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(logs[0]).checks.find(c => c.name === 'version')?.status, 'warn');

    fetchCalls = 0;
    const offlineReport = await diagnoseRepo({
      dir,
      env: {},
      nodeVersion: '26.14.0',
      currentVersion: '1.13.0',
      offline: true,
      execImpl,
      fetchImpl,
    });
    assert.equal(fetchCalls, 0, '--offline must not call fetchImpl');
    assert.equal(offlineReport.checks.find(c => c.name === 'version'), undefined);

    const offlineLogs = [];
    const offlineCode = await runDoctorCli(['--dir', dir, '--offline', '--json'], msg => offlineLogs.push(msg), {
      env: {},
      nodeVersion: '26.14.0',
      currentVersion: '1.13.0',
      execImpl,
      fetchImpl,
    });
    assert.equal(offlineCode, 0);
    assert.equal(fetchCalls, 0);
    assert.equal(JSON.parse(offlineLogs[0]).checks.find(c => c.name === 'version'), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI docs pin centinela-dev@1 instead of unpinned github:centinela-dev/centinela', async () => {
  const [readmeEn, readmeEs, cliSrc] = await Promise.all([
    readFile(path.join(REPO_ROOT, 'README.md'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'README.es.md'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'src/cli.mjs'), 'utf8'),
  ]);

  const extractSetupBlock = (md, heading) => {
    const start = md.indexOf(heading);
    assert.notEqual(start, -1, `missing heading ${heading}`);
    const match = md.slice(start).match(/```bash\n([\s\S]*?)```/);
    assert.ok(match, `missing setup bash block under ${heading}`);
    return match[1];
  };

  for (const [label, md, heading] of [
    ['README.md', readmeEn, '## Setup'],
    ['README.es.md', readmeEs, '## Instalación'],
  ]) {
    const setupBlock = extractSetupBlock(md, heading);
    assert.match(setupBlock, /npx centinela-dev@1 init/, `${label} setup block must use npx centinela-dev@1`);
    assert.doesNotMatch(setupBlock, /npx github:centinela-dev\/centinela/, `${label} primary setup must not use unpinned github: spec`);
    assert.match(md, /npm i -g centinela-dev@1/, `${label} must document npm i -g centinela-dev@1`);
    assert.doesNotMatch(md, /centinela-dev@1\.16\.2/, `${label} must not hardcode unpublished 1.16.2`);
  }

  assert.doesNotMatch(cliSrc, /npx github:centinela-dev\/centinela/);
  assert.match(cliSrc, /npx centinela-dev@1 <command>/);
});
