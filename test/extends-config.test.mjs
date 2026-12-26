import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadConfig, main, rulesVersion, triageIssue, triagePullRequest } from '../src/centinela.mjs';
import { checkConfigFile } from '../src/cli.mjs';
import * as doctorMod from '../src/cli-doctor.mjs';
import { runInitCli, scaffoldForRepo } from '../src/cli-init.mjs';
import { formatReviewOutput, reviewLocalRepo } from '../src/cli-review.mjs';
import * as configMod from '../src/lib/config.mjs';
import { createClient } from '../src/lib/github.mjs';
import { renderComment, tuCoverageGaps } from '../src/lib/render.mjs';
import { checkWorkflows } from '../src/lib/workflows.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  };
}

function extractActionRepoScript() {
  const yml = readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  const match = yml.match(
    /- name: Repository name[\s\S]*?run:\s*\|\n([\s\S]*?)\n\s+- name: Mint Centinela app token/
  );
  assert.ok(match, 'action.yml should have a multiline bash block in Repository name step');
  const lines = match[1].split('\n');
  const minIndent = Math.min(
    ...lines.filter(l => l.trim().length > 0).map(l => l.match(/^ */)[0].length)
  );
  return lines.map(l => l.slice(minIndent)).join('\n');
}

function runActionRepoScript({ githubRepository, sharedMemoryRepo = '', extendsRepo = '' }) {
  const dir = makeTempDir('centinela-action-repo-');
  try {
    const outFile = path.join(dir, 'github_output');
    writeFileSync(outFile, '');
    const script = extractActionRepoScript();
    const stdout = execFileSync('/bin/bash', ['-euo', 'pipefail', '-c', script], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: githubRepository,
        GITHUB_OUTPUT: outFile,
        SHARED_MEMORY_REPO: sharedMemoryRepo,
        EXTENDS_REPO: extendsRepo,
      },
    });
    const outputs = Object.fromEntries(
      readFileSync(outFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const idx = line.indexOf('=');
          return [line.slice(0, idx), line.slice(idx + 1)];
        })
    );
    return { outputs, stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('parseRemoteRef hardens control chars, traversal, tags with @, and trailing @', () => {
  const { parseRemoteRef } = configMod;
  assert.deepEqual(parseRemoteRef('org/repo/base.json@policy@1.2.0'), {
    repo: 'org/repo',
    path: 'base.json',
    ref: 'policy@1.2.0',
  });
  assert.deepEqual(parseRemoteRef('org/mem@'), {
    repo: 'org/mem',
    path: '',
    ref: 'main',
  });
  for (const bad of [
    'org/../other/base.json',
    'org/repo/../secret.json',
    './repo/base.json',
    'org/./base.json',
    'org/repo/./base.json',
    'org/repo/base.json\n@main',
    'org/repo/base.json\r@main',
    'org/repo/base.json@\x1b[31mmain',
  ]) {
    assert.equal(parseRemoteRef(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('github client externalFileStatus reports exact status, validates paths, and attaches error.status', async () => {
  const client = createClient({
    token: 'tok',
    repo: 'org/app',
    fetchImpl: async url => {
      if (url.includes('/ok.json')) return makeResponse(200, '{"license":"MIT"}');
      if (url.includes('/denied.json')) return makeResponse(403, 'Forbidden');
      if (url.includes('/missing.json')) return makeResponse(404, 'Not Found');
      if (url.includes('/boom.json')) return makeResponse(503, 'HTTP 403 SECRET_SENTINEL');
      return makeResponse(404, 'Not Found');
    },
  });

  assert.equal(typeof client.externalFileStatus, 'function');
  assert.deepEqual(await client.externalFileStatus('org/policy', 'ok.json', 'v1'), {
    status: 200,
    data: '{"license":"MIT"}',
  });
  assert.deepEqual(await client.externalFileStatus('org/policy', 'denied.json', 'v1'), {
    status: 403,
    data: null,
  });
  assert.deepEqual(await client.externalFileStatus('org/policy', 'missing.json', 'v1'), {
    status: 404,
    data: null,
  });
  assert.equal(await client.externalFileAt('org/policy', 'ok.json', 'v1'), '{"license":"MIT"}');
  assert.equal(await client.externalFileAt('org/policy', 'denied.json', 'v1'), null);

  for (const [repo, filePath] of [
    ['org/policy', ''],
    ['org/policy', '   '],
    ['org/policy', '../secret.json'],
    ['org/policy', 'a/../b.json'],
    ['org/policy', './base.json'],
    ['org/..', 'base.json'],
    ['../org', 'base.json'],
  ]) {
    assert.deepEqual(
      await client.externalFileStatus(repo, filePath, 'main'),
      { status: 0, data: null },
      `expected status 0 for ${repo}:${filePath}`
    );
  }

  await assert.rejects(
    () => client.externalFileStatus('org/policy', 'boom.json', 'v1'),
    err => {
      assert.equal(err.status, 503);
      return true;
    }
  );
});

test('loadConfig surfaces HTTP 503 via error.status without leaking response body or misreporting 403', async () => {
  const makeClient = localConfig =>
    createClient({
      token: 'tok',
      repo: 'org/app',
      fetchImpl: async url => {
        if (url.endsWith('/repos/org/app')) return makeResponse(200, { default_branch: 'main' });
        if (url.includes('/repos/org/app/contents/.github/centinela.json')) {
          return makeResponse(200, JSON.stringify(localConfig));
        }
        if (url.includes('/repos/org/policy/contents/base.json')) {
          return makeResponse(503, 'HTTP 403 SECRET_SENTINEL');
        }
        return makeResponse(404, 'Not Found');
      },
    });

  const warnings = [];
  const cfg = await loadConfig({
    client: makeClient({ extends: 'org/policy/base.json@v1' }),
    warn: msg => warnings.push(msg),
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /HTTP 503/);
  assert.doesNotMatch(warnings[0], /403/);
  assert.doesNotMatch(warnings[0], /SECRET_SENTINEL/);
  assert.deepEqual(cfg.extendsWarning, {
    code: 'read-error',
    spec: 'org/policy/base.json@v1',
    repo: 'org/policy',
    path: 'base.json',
    ref: 'v1',
  });

  await assert.rejects(
    () =>
      loadConfig({
        client: makeClient({ extends: 'org/policy/base.json@v1', extendsRequired: true }),
      }),
    err => {
      assert.match(err.message, /HTTP 503/);
      assert.doesNotMatch(err.message, /403/);
      assert.doesNotMatch(err.message, /SECRET_SENTINEL/);
      return true;
    }
  );
});

test('loadConfig distinguishes 403 forbidden, 404 not-found, empty/bad JSON, invalid config, missing path, and unsupported client', async () => {
  const baseClient = (localObj, extra = {}) => ({
    repository: async () => ({ default_branch: 'main' }),
    fileAt: async () => JSON.stringify(localObj),
    ...extra,
  });

  // 403 forbidden
  {
    const warnings = [];
    const cfg = await loadConfig({
      client: baseClient(
        { extends: 'org/policy/base.json@v1' },
        { externalFileStatus: async () => ({ status: 403, data: null }) }
      ),
      warn: m => warnings.push(m),
    });
    assert.equal(cfg.extendsWarning?.code, 'forbidden');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /access denied or rate limited/i);
  }

  // 404 via externalFileStatus and null via externalFileAt
  for (const extra of [
    { externalFileStatus: async () => ({ status: 404, data: null }) },
    { externalFileAt: async () => null },
  ]) {
    const warnings = [];
    const cfg = await loadConfig({
      client: baseClient({ extends: 'org/policy/base.json@v1' }, extra),
      warn: m => warnings.push(m),
    });
    assert.equal(cfg.extendsWarning?.code, 'not-found');
    assert.equal(warnings.length, 1);
  }

  // Empty HTTP 200 file and malformed JSON -> invalid-json (never not-found, never leaks content)
  for (const payload of ['', '{bad SECRET_SENTINEL']) {
    const warnings = [];
    const cfg = await loadConfig({
      client: baseClient(
        { extends: 'org/policy/base.json@v1' },
        { externalFileStatus: async () => ({ status: 200, data: payload }) }
      ),
      warn: m => warnings.push(m),
    });
    assert.equal(cfg.extendsWarning?.code, 'invalid-json');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /centinela check-config base\.json/);
    assert.doesNotMatch(warnings[0], /SECRET_SENTINEL/);

    await assert.rejects(
      () =>
        loadConfig({
          client: baseClient(
            { extends: 'org/policy/base.json@v1', extendsRequired: true },
            { externalFileStatus: async () => ({ status: 200, data: payload }) }
          ),
        }),
      err => {
        assert.match(err.message, /centinela check-config base\.json/);
        assert.doesNotMatch(err.message, /SECRET_SENTINEL/);
        return true;
      }
    );
  }

  // Non-object JSON and invalid schema -> invalid-config (never leaks secret keys or regexes)
  for (const payload of [
    '[]',
    'null',
    '123',
    JSON.stringify({ SECRET_KEY: true }),
    JSON.stringify({
      rules: { custom: [{ id: 'bad', severity: 'blocking', message: 'm', pattern: '[SECRET_SENTINEL' }] },
    }),
  ]) {
    const warnings = [];
    const cfg = await loadConfig({
      client: baseClient(
        { extends: 'org/policy/base.json@v1', license: 'MIT' },
        { externalFileStatus: async () => ({ status: 200, data: payload }) }
      ),
      warn: m => warnings.push(m),
    });
    assert.equal(cfg.extendsWarning?.code, 'invalid-config');
    assert.equal(cfg.license, 'MIT');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /centinela check-config base\.json/);
    assert.doesNotMatch(warnings[0], /SECRET_KEY|SECRET_SENTINEL/);

    await assert.rejects(
      () =>
        loadConfig({
          client: baseClient(
            { extends: 'org/policy/base.json@v1', extendsRequired: true },
            { externalFileStatus: async () => ({ status: 200, data: payload }) }
          ),
        }),
      err => {
        assert.match(err.message, /centinela check-config base\.json/);
        assert.doesNotMatch(err.message, /SECRET_KEY|SECRET_SENTINEL/);
        return true;
      }
    );
  }

  // Pathless extends -> single warning; throws when extendsRequired: true
  {
    const warnings = [];
    const cfg = await loadConfig({
      client: baseClient({ extends: 'org/policy@main' }),
      warn: m => warnings.push(m),
    });
    assert.equal(cfg.extendsWarning?.code, 'missing-path');
    assert.equal(warnings.length, 1);

    await assert.rejects(
      () => loadConfig({ client: baseClient({ extends: 'org/policy@main', extendsRequired: true }) }),
      /file path/i
    );
  }

  // Unsupported client & file-only loadConfig without client
  {
    const warnings = [];
    const cfg = await loadConfig({
      client: baseClient({ extends: 'org/policy/base.json@v1' }),
      warn: m => warnings.push(m),
    });
    assert.equal(cfg.extendsWarning?.code, 'unsupported-client');
    assert.equal(warnings.length, 1);

    await assert.rejects(
      () => loadConfig({ client: baseClient({ extends: 'org/policy/base.json@v1', extendsRequired: true }) }),
      /external repositories/i
    );

    const dir = makeTempDir('centinela-file-cfg-');
    try {
      const cfgPath = path.join(dir, 'centinela.json');
      writeFileSync(cfgPath, JSON.stringify({ extends: 'org/policy/base.json@v1' }));
      const fileWarnings = [];
      const fromFile = await loadConfig({ file: cfgPath, warn: m => fileWarnings.push(m) });
      assert.equal(fromFile.extendsWarning?.code, 'unsupported-client');
      assert.equal(fileWarnings.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('resolveExtendedConfig handles merged-only validity, warning buffering, and fast local-envelope rejection', async () => {
  const { resolveExtendedConfig } = configMod;
  assert.equal(typeof resolveExtendedConfig, 'function');

  // Remote base references HUGE size label defined by local -> valid with 0 warnings
  {
    const warnings = [];
    const cfg = await resolveExtendedConfig({
      rawText: JSON.stringify({
        extends: 'org/policy/base.json@v1',
        labels: { size: { HUGE: { max: 5000, color: 'ff0000' } } },
      }),
      client: {
        externalFileStatus: async () => ({
          status: 200,
          data: JSON.stringify({ size: { justifyFrom: 'HUGE' } }),
        }),
      },
      warn: m => warnings.push(m),
    });
    assert.equal(cfg.size.justifyFrom, 'HUGE');
    assert.equal(cfg.extendsWarning, undefined);
    assert.equal(warnings.length, 0);
  }

  // Local references HUGE size label defined by remote base -> valid with 0 warnings
  {
    const warnings = [];
    const cfg = await resolveExtendedConfig({
      rawText: JSON.stringify({
        extends: 'org/policy/base.json@v1',
        size: { justifyFrom: 'HUGE' },
      }),
      client: {
        externalFileStatus: async () => ({
          status: 200,
          data: JSON.stringify({ labels: { size: { HUGE: { max: 5000, color: 'ff0000' } } } }),
        }),
      },
      warn: m => warnings.push(m),
    });
    assert.equal(cfg.size.justifyFrom, 'HUGE');
    assert.equal(cfg.extendsWarning, undefined);
    assert.equal(warnings.length, 0);
  }

  // Discarded remote base with risky regex + invalid key must not emit phantom warnings or duplicate local warnings
  {
    const warnings = [];
    const cfg = await resolveExtendedConfig({
      rawText: JSON.stringify({
        extends: 'org/policy/base.json@v1',
        rules: {
          custom: [
            { id: 'local-risky', severity: 'suggestion', message: 'm', pattern: '(b+)+$' },
          ],
        },
      }),
      client: {
        externalFileStatus: async () => ({
          status: 200,
          data: JSON.stringify({
            unknownKey: true,
            rules: {
              custom: [
                { id: 'remote-risky', severity: 'suggestion', message: 'm', pattern: '(a+)+$' },
              ],
            },
          }),
        }),
      },
      warn: m => warnings.push(m),
    });
    assert.equal(cfg.extendsWarning?.code, 'invalid-config');
    const regexWarnings = warnings.filter(w => w.includes('may stall'));
    assert.equal(regexWarnings.length, 1);
    assert.equal(warnings.filter(w => w.includes('remote-risky')).length, 0);
  }

  // Both merged and local-only throw -> emits content-free invalid-config warning before throwing local error
  {
    const warnings = [];
    await assert.rejects(
      () =>
        resolveExtendedConfig({
          rawText: JSON.stringify({
            extends: 'org/policy/base.json@v1',
            size: { justifyFrom: 'HUGE' },
          }),
          client: {
            externalFileStatus: async () => ({
              status: 200,
              data: JSON.stringify({ SECRET_BROKEN_KEY: 1 }),
            }),
          },
          warn: m => warnings.push(m),
        }),
      /centinela: invalid config:.*size\.justifyFrom/
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /centinela check-config base\.json/);
    assert.doesNotMatch(warnings[0], /SECRET_BROKEN_KEY/);
  }

  // Healthy remote base + invalid local non-envelope field -> throws local error with 0 remote warnings
  {
    const warnings = [];
    await assert.rejects(
      () =>
        resolveExtendedConfig({
          rawText: JSON.stringify({
            extends: 'org/policy/base.json@v1',
            mode: 'bogus',
          }),
          client: {
            externalFileStatus: async () => ({
              status: 200,
              data: JSON.stringify({ license: 'MIT' }),
            }),
          },
          warn: m => warnings.push(m),
        }),
      /centinela: invalid config:.*mode/
    );
    assert.equal(warnings.length, 0);
  }

  // Invalid local envelope fails fast with 0 remote fetch calls
  for (const badLocal of [{ unknownLocal: true }, { extendsRequired: 'true' }]) {
    let fetched = 0;
    await assert.rejects(
      () =>
        resolveExtendedConfig({
          rawText: JSON.stringify({ extends: 'org/policy/base.json@v1', ...badLocal }),
          client: {
            externalFileStatus: async () => {
              fetched++;
              return { status: 200, data: '{}' };
            },
          },
        }),
      /^Error: centinela: invalid config: /
    );
    assert.equal(fetched, 0, `expected 0 remote fetches for ${JSON.stringify(badLocal)}`);
  }
});

test('main emits a single-line GitHub Actions ::warning:: annotation when extends cannot be read', async () => {
  const dir = makeTempDir('centinela-main-warn-');
  const eventPath = path.join(dir, 'event.json');
  writeFileSync(
    eventPath,
    JSON.stringify({
      action: 'labeled',
      label: { name: 'unrelated-label' },
      issue: { number: 10 },
    })
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const s = String(url);
    if (s.endsWith('/repos/org/app')) return makeResponse(200, { default_branch: 'main' });
    if (s.includes('/repos/org/app/contents/.github/centinela.json')) {
      return makeResponse(200, JSON.stringify({ extends: 'org/policy/base.json@v1' }));
    }
    if (s.includes('/repos/org/policy/contents/base.json')) {
      return makeResponse(403, 'Forbidden');
    }
    return makeResponse(404, 'Not Found');
  };
  try {
    const logs = [];
    await main(
      [],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_REPOSITORY: 'org/app',
        GITHUB_TOKEN: 'tok',
        GITHUB_EVENT_NAME: 'issues',
        GITHUB_EVENT_PATH: eventPath,
      },
      msg => logs.push(msg)
    );
    const warningLine = logs.find(line => line.startsWith('::warning::'));
    assert.ok(warningLine, `expected ::warning:: line in logs, got: ${JSON.stringify(logs)}`);
    assert.doesNotMatch(warningLine, /[\r\n]/);
    assert.match(warningLine, /org\/policy/);
    assert.match(warningLine, /base\.json/);
    assert.match(warningLine, /HTTP 403/);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderComment, triagePullRequest, triageIssue, and rulesVersion surface extendsWarning safely in EN and ES', async () => {
  assert.deepEqual(tuCoverageGaps(), []);

  const warning = {
    code: 'forbidden',
    spec: 'org/policy/base.json@v1',
    repo: 'org/policy',
    path: 'base.json',
    ref: 'v1',
  };

  for (const [language, formality, expectedPhrase] of [
    ['en', 'usted', /access denied or rate limited/i],
    ['es', 'usted', /acceso denegado o límite de peticiones alcanzado/i],
    ['es', 'tu', /acceso denegado o límite de peticiones alcanzado/i],
  ]) {
    const cfg = configMod.resolveConfig({ language: { output: language, formality } });
    cfg.extendsWarning = warning;
    const body = renderComment({
      kind: 'pr',
      repo: 'org/app',
      config: cfg,
      author: 'dev',
      findings: [],
      language,
      key: 'pr-1',
      rulesVersion: '12345678',
      approved: false,
    });
    assert.match(body, /^> .*`org\/policy\/base\.json@v1`/m);
    assert.match(body, expectedPhrase);
  }

  // Crafted spec sanitization (no @mention outside code or raw <script> or raw error leakage)
  {
    const cfg = configMod.resolveConfig({});
    cfg.extendsWarning = {
      code: 'read-error',
      spec: 'org/policy/base.json@v1` @victim <script>alert(1)</script> ![x](https://evil)',
      repo: 'org/policy',
      path: 'base.json',
      ref: 'v1',
      message: 'RAW_ERROR_SECRET',
    };
    const body = renderComment({
      kind: 'pr',
      repo: 'org/app',
      config: cfg,
      author: 'dev',
      findings: [],
      language: 'en',
      key: 'pr-1',
      rulesVersion: '12345678',
      approved: false,
    });
    assert.doesNotMatch(body, /RAW_ERROR_SECRET/);
    assert.doesNotMatch(body, /<script>/i);
    assert.doesNotMatch(body, /@victim/);
    assert.doesNotMatch(body, /!\[x\]/);
  }

  // rulesVersion changes when extendsWarning is present vs absent
  const cleanCfg = configMod.resolveConfig({ extends: 'org/policy/base.json@v1' });
  const warnCfg = { ...cleanCfg, extendsWarning: warning };
  assert.notEqual(rulesVersion(warnCfg), rulesVersion(cleanCfg));

  // triagePullRequest includes extendsWarning in comment while keeping check status success
  {
    let postedBody = '';
    let postedStatus = null;
    const cfg = configMod.resolveConfig({ mode: 'all', pullRequest: { sections: [] } });
    cfg.extendsWarning = warning;
    await triagePullRequest({
      client: {
        pull: async () => ({
          number: 7,
          state: 'open',
          title: 'feat: add button',
          body: 'Simple change.',
          draft: false,
          user: { login: 'contrib', type: 'User' },
          author_association: 'NONE',
          base: { sha: 'base1', ref: 'main' },
          head: { sha: 'head1', repo: { full_name: 'org/app' } },
          labels: [],
          changed_files: 1,
          commits: 1,
        }),
        pullFiles: async () => [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+hi' }],
        pullCommits: async () => [{ sha: 'head1', commit: { message: 'feat: add button' } }],
        comments: async () => [],
        reviews: async () => [],
        reviewThreads: async () => [],
        openPulls: async () => [],
        tree: async () => ['README.md'],
        fileAt: async () => null,
        commitTree: async () => 'tree1',
        checkRuns: async () => [],
        compare: async () => ({ behind_by: 0 }),
        upsertComment: async (_n, _e, body) => {
          postedBody = body;
          return { id: 1 };
        },
        ensureLabel: async () => {},
        addLabels: async () => {},
        removeLabel: async () => {},
        setStatus: async (_sha, state) => {
          postedStatus = state;
        },
      },
      config: cfg,
      version: rulesVersion(cfg),
      botLogin: 'centinela[bot]',
      number: 7,
      repo: 'org/app',
      log: () => {},
    });
    assert.equal(postedStatus, 'success');
    assert.match(postedBody, /`org\/policy\/base\.json@v1`/);
    assert.match(postedBody, /access denied or rate limited/i);
  }

  // triageIssue stays silent on clean issue, includes warning when findings exist
  for (const [label, title, bodyText, labels, expectComment] of [
    ['clean', 'Feature: add dark mode', 'Please support a dark mode option in settings so the application matches the operating system theme at night.', [], false],
    ['incomplete', 'Bug: crash on launch', 'it broke', [{ name: 'bug' }], true],
  ]) {
    let postedBody = null;
    const cfg = configMod.resolveConfig({ mode: 'all', issues: { aiTriage: false } });
    cfg.extendsWarning = warning;
    await triageIssue({
      client: {
        issue: async () => ({
          number: 8,
          state: 'open',
          title,
          body: bodyText,
          user: { login: 'contrib', type: 'User' },
          author_association: 'NONE',
          labels,
        }),
        comments: async () => [],
        repository: async () => ({ default_branch: 'main' }),
        tree: async () => ['README.md'],
        upsertComment: async (_n, _e, body) => {
          postedBody = body;
          return { id: 1 };
        },
        ensureLabel: async () => {},
        addLabels: async () => {},
        removeLabel: async () => {},
      },
      config: cfg,
      version: rulesVersion(cfg),
      botLogin: 'centinela[bot]',
      number: 8,
      repo: 'org/app',
      log: () => {},
    });
    if (expectComment) {
      assert.ok(postedBody, `${label} issue should post a comment`);
      assert.match(postedBody, /`org\/policy\/base\.json@v1`/);
    } else {
      assert.equal(postedBody, null, 'clean issue should stay silent');
    }
  }
});

test('CLI callers: cli-review, check-config, and cli-init warn or fail consistently on extends', async () => {
  const dir = makeTempDir('centinela-cli-extends-');
  try {
    // 1. cli-review: warns on stderr and includes extendsWarning in JSON for both empty and non-empty diffs
    const cfgPath = path.join(dir, 'centinela.json');
    writeFileSync(cfgPath, JSON.stringify({ extends: 'org/policy/base.json@v1', language: { typos: false } }));

    for (const files of [[], [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+ok' }]]) {
      const warnings = [];
      const res = await reviewLocalRepo({
        dir,
        configFile: cfgPath,
        warn: m => warnings.push(m),
        source: {
          root: dir,
          mode: 'working-tree',
          pullFiles: async () => files,
          tree: async () => ['README.md'],
          fileAt: async () => '',
        },
      });
      assert.equal(warnings.length, 1);
      assert.equal(res.extendsWarning?.code, 'unsupported-client');
      const parsedJson = JSON.parse(formatReviewOutput(res, 'json'));
      assert.equal(parsedJson.extendsWarning?.code, 'unsupported-client');
    }

    // cli-review fails fast when extendsRequired: true
    const reqCfgPath = path.join(dir, 'centinela-req.json');
    writeFileSync(reqCfgPath, JSON.stringify({ extends: 'org/policy/base.json@v1', extendsRequired: true }));
    await assert.rejects(
      () =>
        reviewLocalRepo({
          dir,
          configFile: reqCfgPath,
          warn: () => {},
          source: { root: dir, mode: 'working-tree', pullFiles: async () => [], tree: async () => [], fileAt: async () => '' },
        }),
      /extendsRequired|does not fetch remote extends/i
    );

    // 2. check-config warns on pathless extends, fails when extendsRequired: true
    const pathlessCfg = path.join(dir, 'pathless.json');
    writeFileSync(pathlessCfg, JSON.stringify({ extends: 'org/policy@main' }));
    const checkWarnings = [];
    checkConfigFile(pathlessCfg, { warn: m => checkWarnings.push(m) });
    assert.equal(checkWarnings.length, 1);
    assert.match(checkWarnings[0], /no file path/i);

    const pathlessReqCfg = path.join(dir, 'pathless-req.json');
    writeFileSync(pathlessReqCfg, JSON.stringify({ extends: 'org/policy@main', extendsRequired: true }));
    assert.throws(() => checkConfigFile(pathlessReqCfg), /must include a file path/i);

    // 3. cli-init rejects pathless --extends, preserves garbage error, and prints CENTINELA_EXTENDS_REPO hint
    assert.throws(
      () => scaffoldForRepo({ dir, extendsRef: 'garbage' }),
      /centinela init: extends must look like/
    );
    assert.throws(
      () => scaffoldForRepo({ dir, extendsRef: 'org/policy@main' }),
      /extends must include a file path/i
    );
    const initLogs = [];
    runInitCli([`--dir=${dir}`, '--extends=org/policy/base.json@v1'], msg => initLogs.push(msg));
    assert.ok(initLogs.some(line => line.includes('CENTINELA_EXTENDS_REPO')));
    assert.equal(initLogs.at(-1), 'Pass --write to write these files.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli-doctor checkExtendsBase and diagnoseRepo verify extends reachability, merged validity, offline mode, and no-workflow runs', () => {
  const { checkExtendsBase, diagnoseRepo } = doctorMod;
  assert.equal(typeof checkExtendsBase, 'function');

  // Direct checkExtendsBase: valid merged-only base (local references HUGE defined in remote)
  {
    const cfg = configMod.resolveConfig({ extends: 'org/policy/base.json@v1' });
    const check = checkExtendsBase({
      config: cfg,
      localRaw: { extends: 'org/policy/base.json@v1', size: { justifyFrom: 'HUGE' } },
      ghRaw: apiPath => {
        assert.equal(apiPath, 'repos/org/policy/contents/base.json?ref=v1');
        return JSON.stringify({ labels: { size: { HUGE: { max: 5000, color: 'ff0000' } } } });
      },
      offline: false,
    });
    assert.equal(check.name, 'extends');
    assert.equal(check.status, 'ok');
    assert.match(check.detail, /readable with your gh login/i);
    assert.match(check.detail, /CI access not verified/i);
    assert.match(check.detail, /CENTINELA_EXTENDS_REPO/);
  }

  // Direct checkExtendsBase: pathless with extendsRequired: true -> fail even when offline
  {
    const check = checkExtendsBase({
      config: { extends: 'org/policy@main', extendsRequired: true },
      ghRaw: () => {
        throw new Error('should not call gh');
      },
      offline: true,
    });
    assert.equal(check.name, 'extends');
    assert.equal(check.status, 'fail');
  }

  // Direct checkExtendsBase: inaccessible 404 and invalid remote JSON/config (never leaks secret)
  {
    const err404 = Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' });
    const warnCheck = checkExtendsBase({
      config: configMod.resolveConfig({ extends: 'org/policy/base.json@v1' }),
      ghRaw: () => {
        throw err404;
      },
      offline: false,
    });
    assert.equal(warnCheck.status, 'warn');

    const failCheck = checkExtendsBase({
      config: configMod.resolveConfig({ extends: 'org/policy/base.json@v1', extendsRequired: true }),
      ghRaw: () => {
        throw err404;
      },
      offline: false,
    });
    assert.equal(failCheck.status, 'fail');

    const badJsonCheck = checkExtendsBase({
      config: configMod.resolveConfig({ extends: 'org/policy/base.json@v1', extendsRequired: true }),
      ghRaw: () => '{bad SECRET_SENTINEL',
      offline: false,
    });
    assert.equal(badJsonCheck.status, 'fail');
    assert.match(badJsonCheck.detail, /centinela check-config base\.json/);
    assert.doesNotMatch(badJsonCheck.detail, /SECRET_SENTINEL/);
  }

  // Full diagnoseRepo: works without workflow file, respects --offline, avoids duplicating pathless warning
  const dir = makeTempDir('centinela-doctor-extends-');
  try {
    const cfgPath = path.join(dir, 'custom.json');
    writeFileSync(cfgPath, JSON.stringify({ extends: 'org/policy/base.json@main' }));

    let ghCalls = 0;
    const onlineReport = diagnoseRepo({
      dir,
      configFile: cfgPath,
      offline: false,
      nodeVersion: '26.13.1',
      execImpl: (bin, args) => {
        if (bin === 'gh') {
          ghCalls++;
          assert.ok(args.includes('api'));
          return JSON.stringify({ license: 'MIT' });
        }
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.equal(ghCalls, 1);
    const extCheck = onlineReport.checks.find(c => c.name === 'extends');
    assert.equal(extCheck?.status, 'ok');
    assert.match(extCheck.detail, /readable with your gh login/i);
    assert.match(extCheck.detail, /pinning a tag or commit SHA/i);

    // --offline with valid extends -> 0 gh calls
    ghCalls = 0;
    const offlineReport = diagnoseRepo({
      dir,
      configFile: cfgPath,
      offline: true,
      nodeVersion: '26.13.1',
      execImpl: bin => {
        if (bin === 'gh') ghCalls++;
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.equal(ghCalls, 0);
    assert.equal(offlineReport.checks.find(c => c.name === 'extends'), undefined);

    // Pathless extends + extendsRequired: false -> extends warn even offline, NOT duplicated in config-regex
    const pathlessCfg = path.join(dir, 'pathless.json');
    writeFileSync(pathlessCfg, JSON.stringify({ extends: 'org/policy@main' }));
    const pathlessReport = diagnoseRepo({
      dir,
      configFile: pathlessCfg,
      offline: true,
      nodeVersion: '26.13.1',
      execImpl: () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.equal(pathlessReport.checks.filter(c => c.name === 'extends' && c.status === 'warn').length, 1);
    assert.equal(pathlessReport.checks.filter(c => c.name === 'config-regex').length, 0);

    // Pathless extends + extendsRequired: true -> config fail
    const pathlessReqCfg = path.join(dir, 'pathless-req.json');
    writeFileSync(pathlessReqCfg, JSON.stringify({ extends: 'org/policy@main', extendsRequired: true }));
    const pathlessReqReport = diagnoseRepo({
      dir,
      configFile: pathlessReqCfg,
      offline: true,
      nodeVersion: '26.13.1',
      execImpl: () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.equal(pathlessReqReport.checks.find(c => c.name === 'config')?.status, 'fail');

    // Merged-only extends config: valid when merged with remote base -> ok: true, config: ok, extends: ok
    const mergedOnlyCfg = path.join(dir, 'merged-only.json');
    writeFileSync(
      mergedOnlyCfg,
      JSON.stringify({
        extends: 'org/policy/base.json@v1',
        size: { justifyFrom: 'HUGE' },
      })
    );
    let mergedGhCalls = 0;
    const mergedOnlineReport = diagnoseRepo({
      dir,
      configFile: mergedOnlyCfg,
      offline: false,
      nodeVersion: '26.13.1',
      execImpl: (bin, args) => {
        if (bin === 'gh') {
          mergedGhCalls++;
          assert.ok(args.includes('api'));
          return JSON.stringify({
            labels: { size: { HUGE: { max: 5000, color: 'ff0000' } } },
          });
        }
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.equal(mergedGhCalls, 1);
    assert.equal(mergedOnlineReport.ok, true);
    assert.equal(mergedOnlineReport.checks.find(c => c.name === 'config')?.status, 'ok');
    assert.equal(mergedOnlineReport.checks.find(c => c.name === 'extends')?.status, 'ok');

    // Merged-only extends config when offline -> 0 gh calls, config: fail, ok: false
    mergedGhCalls = 0;
    const mergedOfflineReport = diagnoseRepo({
      dir,
      configFile: mergedOnlyCfg,
      offline: true,
      nodeVersion: '26.13.1',
      execImpl: bin => {
        if (bin === 'gh') mergedGhCalls++;
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.equal(mergedGhCalls, 0);
    assert.equal(mergedOfflineReport.ok, false);
    assert.equal(mergedOfflineReport.checks.find(c => c.name === 'config')?.status, 'fail');

    // Merged-only extends config when remote fetch fails -> config: fail, extends: warn, ok: false
    const merged404Report = diagnoseRepo({
      dir,
      configFile: mergedOnlyCfg,
      offline: false,
      nodeVersion: '26.13.1',
      execImpl: bin => {
        if (bin === 'gh') {
          throw Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' });
        }
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.equal(merged404Report.ok, false);
    assert.equal(merged404Report.checks.find(c => c.name === 'config')?.status, 'fail');
    assert.equal(merged404Report.checks.find(c => c.name === 'extends')?.status, 'warn');

    // Invalid local non-envelope field with healthy remote -> config: fail, extends: ok (no false remote blame)
    const badLocalCfg = path.join(dir, 'bad-local.json');
    writeFileSync(
      badLocalCfg,
      JSON.stringify({ extends: 'org/policy/base.json@v1', mode: 'bogus' })
    );
    const badLocalReport = diagnoseRepo({
      dir,
      configFile: badLocalCfg,
      offline: false,
      nodeVersion: '26.13.1',
      execImpl: bin => {
        if (bin === 'gh') return JSON.stringify({ license: 'MIT' });
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.equal(badLocalReport.ok, false);
    assert.equal(badLocalReport.checks.find(c => c.name === 'config')?.status, 'fail');
    assert.match(badLocalReport.checks.find(c => c.name === 'config')?.detail ?? '', /mode/);
    assert.equal(badLocalReport.checks.find(c => c.name === 'extends')?.status, 'ok');

    // Invalid local envelope -> 0 gh calls, config: fail
    let badEnvGhCalls = 0;
    const badEnvCfg = path.join(dir, 'bad-env.json');
    writeFileSync(
      badEnvCfg,
      JSON.stringify({ extends: 'org/policy/base.json@v1', unknownLocalKey: true })
    );
    const badEnvReport = diagnoseRepo({
      dir,
      configFile: badEnvCfg,
      offline: false,
      nodeVersion: '26.13.1',
      execImpl: bin => {
        if (bin === 'gh') badEnvGhCalls++;
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    });
    assert.equal(badEnvGhCalls, 0);
    assert.equal(badEnvReport.ok, false);
    assert.equal(badEnvReport.checks.find(c => c.name === 'config')?.status, 'fail');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('action.yml bash repo-list logic, fallback token wiring, and reusable/example workflows stay valid', () => {
  // Bare name
  {
    const { outputs, stdout } = runActionRepoScript({
      githubRepository: 'Acme/app',
      extendsRepo: 'policy',
    });
    assert.equal(outputs.name, 'app');
    assert.equal(outputs.repositories, 'app,policy');
    assert.equal(outputs.fallback_repositories, 'app');
    assert.equal(outputs.has_extends_repo, 'true');
    assert.equal(stdout.trim(), '');
  }

  // Same-owner prefix normalization (case-insensitive)
  {
    const { outputs, stdout } = runActionRepoScript({
      githubRepository: 'Acme/app',
      extendsRepo: 'acme/policy',
    });
    assert.equal(outputs.repositories, 'app,policy');
    assert.equal(outputs.fallback_repositories, 'app');
    assert.equal(outputs.has_extends_repo, 'true');
    assert.equal(stdout.trim(), '');
  }

  // Case-insensitive dedup when SHARED_MEMORY_REPO equals EXTENDS_REPO: fallback excludes it!
  {
    const { outputs } = runActionRepoScript({
      githubRepository: 'Acme/app',
      sharedMemoryRepo: 'centinela-memory',
      extendsRepo: 'Centinela-Memory',
    });
    assert.equal(outputs.repositories, 'app,centinela-memory');
    assert.equal(outputs.fallback_repositories, 'app');
    assert.equal(outputs.has_extends_repo, 'true');
  }

  // EXTENDS_REPO equals current repo -> has_extends_repo=false
  {
    const { outputs } = runActionRepoScript({
      githubRepository: 'Acme/app',
      extendsRepo: 'APP',
    });
    assert.equal(outputs.repositories, 'app');
    assert.equal(outputs.fallback_repositories, 'app');
    assert.equal(outputs.has_extends_repo, 'false');
  }

  // Cross-owner -> warning + skip
  {
    const { outputs, stdout } = runActionRepoScript({
      githubRepository: 'Acme/app',
      extendsRepo: 'other-org/policy',
    });
    assert.equal(outputs.repositories, 'app');
    assert.equal(outputs.has_extends_repo, 'false');
    assert.match(stdout, /^::warning::/m);
  }

  // Newline and comma rejection
  for (const bad of ['policy\nevil', 'policy,evil']) {
    const { outputs, stdout } = runActionRepoScript({
      githubRepository: 'Acme/app',
      extendsRepo: bad,
    });
    assert.equal(outputs.repositories, 'app');
    assert.equal(outputs.has_extends_repo, 'false');
    assert.match(stdout, /^::warning::/m);
  }

  // Action fallback wiring assertions
  const actionYml = readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  assert.match(actionYml, /extends-repo:/);
  assert.match(actionYml, /continue-on-error:\s*\$\{\{\s*steps\.repo\.outputs\.has_extends_repo == 'true'\s*\}\}/);
  assert.match(actionYml, /id:\s*app_fallback/);
  assert.match(actionYml, /steps\.app\.outputs\.token \|\| steps\.app_fallback\.outputs\.token \|\| inputs\.github-token/);
  assert.match(actionYml, /steps\.app\.outputs\.app-slug \|\| steps\.app_fallback\.outputs\.app-slug/);

  // Reusable and example workflows wire extends-repo / CENTINELA_EXTENDS_REPO on both jobs and pass checkWorkflows
  const reusable = readFileSync(path.join(ROOT, '.github/workflows/reusable-centinela.yml'), 'utf8');
  const example = readFileSync(path.join(ROOT, 'examples/centinela.yml'), 'utf8');
  assert.equal((reusable.match(/extends-repo:\s*\$\{\{\s*inputs\.extends-repo \|\| vars\.CENTINELA_EXTENDS_REPO\s*\}\}/g) ?? []).length, 2);
  assert.equal((example.match(/extends-repo:\s*\$\{\{\s*vars\.CENTINELA_EXTENDS_REPO\s*\}\}/g) ?? []).length, 2);

  const asAddedWorkflowFile = (filename, content) => {
    const lines = content.split('\n');
    return {
      filename,
      status: 'added',
      patch: `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}`,
    };
  };
  const wfFindings = checkWorkflows({
    files: [
      asAddedWorkflowFile('.github/workflows/reusable-centinela.yml', reusable),
      asAddedWorkflowFile('.github/workflows/centinela.yml', example),
    ],
    workflows: [
      { file: '.github/workflows/reusable-centinela.yml', content: reusable },
      { file: '.github/workflows/centinela.yml', content: example },
    ],
    owner: 'centinela-dev',
  });
  assert.deepEqual(wfFindings, []);

  // Negative control: ensure checkWorkflows flags an injected workflow so the assertion above cannot be vacuous
  const injected = [
    'on: pull_request_target',
    'jobs:',
    '  bad:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 5',
    '    steps:',
    '      - run: echo ${{ github.event.pull_request.title }}',
  ].join('\n');
  const injectedFindings = checkWorkflows({
    files: [asAddedWorkflowFile('.github/workflows/injected.yml', injected)],
    workflows: [{ file: '.github/workflows/injected.yml', content: injected }],
    owner: 'centinela-dev',
  });
  assert.ok(
    injectedFindings.some(f => f.id === 'workflow-injection'),
    `expected workflow-injection finding, got: ${JSON.stringify(injectedFindings)}`
  );
});
