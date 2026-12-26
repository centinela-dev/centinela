import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { triagePullRequest } from '../src/centinela.mjs';
import { reviewLocalRepo } from '../src/cli-review.mjs';
import { checkDependencies, checkPullRequest } from '../src/lib/checks.mjs';
import { parseConfig } from '../src/lib/config.mjs';
import {
  DEPENDENCY_SOURCES,
  changedCargoLockDependencies,
  changedCargoTomlDependencies,
  changedGoDependencies,
  changedSwiftManifestDependencies,
  changedSwiftResolvedDependencies,
  cratesIoInfo,
  dependencyChanges,
  escapeGoProxyPath,
  extractDependencyChanges,
  goProxyInfo,
  parseCargoLock,
  parseCargoToml,
  parseGitHubRepo,
  parseGoMod,
  parsePackageResolved,
  parsePackageSwift,
  pinnedVersion,
  registryInfo,
  swiftGitHubInfo,
  swiftPinSatisfiesManifestEntry,
} from '../src/lib/deps.mjs';
import { createClient } from '../src/lib/github.mjs';
import { renderComment, tuCoverageGaps } from '../src/lib/render.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const NOW = Date.parse('2026-12-26T12:00:00Z');
const DAY_MS = 86_400_000;
const isoDaysAgo = days => new Date(NOW - days * DAY_MS).toISOString();

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeFileAt(contents) {
  return async (filename, ref) => contents[`${filename}@${ref}`] ?? null;
}

const config = parseConfig('');

// ---------------------------------------------------------------------------
// Go (go.mod)
// ---------------------------------------------------------------------------

test('go: single-line and multi-line require blocks detect fresh module via proxy.golang.org', async () => {
  const contents = {
    'go.mod@base': 'module example.com/app\n\ngo 1.24\n',
    'go.mod@head': [
      'module example.com/app',
      '',
      'go 1.24',
      '',
      'require github.com/example/fresh v1.2.3',
      '',
      'require (',
      '\tgithub.com/Azure/azure-sdk-for-go v1.0.0',
      '\tgithub.com/example/indirect v0.4.0 // indirect',
      ')',
    ].join('\n'),
  };
  const requested = [];
  const fetchImpl = async url => {
    requested.push(url);
    if (url.endsWith('/github.com/example/fresh/@v/v1.2.3.info')) {
      return jsonResponse({ Version: 'v1.2.3', Time: isoDaysAgo(2) });
    }
    if (url.endsWith('/github.com/!azure/azure-sdk-for-go/@v/v1.0.0.info')) {
      return jsonResponse({ Version: 'v1.0.0', Time: isoDaysAgo(90) });
    }
    if (url.endsWith('/github.com/example/indirect/@v/v0.4.0.info')) {
      return jsonResponse({ Version: 'v0.4.0', Time: isoDaysAgo(120) });
    }
    return jsonResponse({}, 404);
  };

  const deps = await dependencyChanges({
    files: [{ filename: 'go.mod', status: 'modified' }],
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: ['go'],
    fetchImpl,
    now: NOW,
  });

  assert.equal(escapeGoProxyPath('github.com/Azure/azure-sdk-for-go'), 'github.com/!azure/azure-sdk-for-go');
  assert.ok(
    requested.includes('https://proxy.golang.org/github.com/!azure/azure-sdk-for-go/@v/v1.0.0.info')
  );
  assert.deepEqual(deps, [
    { name: 'github.com/example/fresh', version: 'v1.2.3', license: null, ageDays: 2 },
    { name: 'github.com/Azure/azure-sdk-for-go', version: 'v1.0.0', license: null, ageDays: 90 },
    { name: 'github.com/example/indirect', version: 'v0.4.0', license: null, ageDays: 120 },
  ]);
  const findings = checkDependencies({ config, dependencies: deps });
  assert.equal(findings[0].id, 'dep-age');
  assert.equal(findings[0].severity, 'blocking');
  assert.equal(findings[1].id, 'dependency');
  assert.equal(findings[1].severity, 'maintainer');
});

test('go: direct deps prioritized over indirect under limit with dependency-unchecked notice', async () => {
  const contents = {
    'go.mod@base': 'module example.com/app\n',
    'go.mod@head': [
      'module example.com/app',
      'require (',
      '\tgithub.com/aaa/indirect-1 v1.0.0 // indirect',
      '\tgithub.com/bbb/indirect-2 v1.0.0 // indirect',
      '\tgithub.com/zzz/direct-1 v2.0.0',
      ')',
    ].join('\n'),
  };

  const deps = await dependencyChanges({
    files: [{ filename: 'go.mod', status: 'modified' }],
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: ['go'],
    limit: 1,
    lookup: async () => ({ license: null, ageDays: 60 }),
  });

  assert.deepEqual(deps, [
    { name: 'github.com/zzz/direct-1', version: 'v2.0.0', license: null, ageDays: 60 },
    { unchecked: true, count: 2 },
  ]);
  const findings = checkDependencies({ config, dependencies: deps });
  assert.equal(findings[1].id, 'dependency-unchecked');
  assert.equal(findings[1].severity, 'maintainer');
  assert.equal(findings[1].params.count, 2);
});

test('go: ignores exclude, retract, and Go 1.24 tool blocks and handles all replace forms', () => {
  const base = 'module example.com/app\n\ngo 1.24\n';
  const head = [
    'module example.com/app',
    '',
    'go 1.24',
    '',
    'require (',
    '\tgithub.com/local/versionless v1.0.0',
    '\tgithub.com/local/matching v1.0.0',
    '\tgithub.com/local/nonmatching v1.2.3',
    '\tgithub.com/remote/old v1.0.0',
    ')',
    '',
    'replace github.com/local/versionless => ./local',
    'replace (',
    '\tgithub.com/local/matching v1.0.0 => ../matching',
    '\tgithub.com/local/nonmatching v0.0.1 => ./wrong-ver',
    '\tgithub.com/remote/old => github.com/fork/mod v1.2.3',
    '\tgithub.com/transitive/dep => github.com/fork/transitive v2.3.4',
    ')',
    '',
    'exclude github.com/excluded/one v0.1.0',
    'exclude (',
    '\tgithub.com/excluded/two v0.2.0',
    ')',
    'retract [v1.0.0, v1.1.0]',
    'retract (',
    '\tv1.2.0',
    ')',
    'tool github.com/tool/one',
    'tool (',
    '\tgithub.com/tool/two',
    ')',
  ].join('\n');

  const parsed = parseGoMod(head);
  assert.ok(parsed);
  const changes = changedGoDependencies(base, head);
  assert.deepEqual(
    changes.map(c => `${c.name}@${c.version}`).sort(),
    [
      'github.com/fork/mod@v1.2.3',
      'github.com/fork/transitive@v2.3.4',
      'github.com/local/nonmatching@v1.2.3',
    ]
  );
});

test('go: skips self-repo lookups, degrades 404 private modules, and rejects malicious paths', async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    return jsonResponse({}, 404);
  };

  assert.deepEqual(
    await goProxyInfo('github.com/MyOrg/MyRepo', 'v1.0.0', {
      fetchImpl,
      now: NOW,
      repo: 'myorg/myrepo',
    }),
    { license: null, ageDays: null }
  );
  assert.deepEqual(
    await goProxyInfo('github.com/MyOrg/MyRepo/subpkg', 'v1.0.0', {
      fetchImpl,
      now: NOW,
      repo: 'myorg/myrepo',
    }),
    { license: null, ageDays: null }
  );
  assert.equal(calls.length, 0);

  // Malicious paths never call fetchImpl.
  for (const [mod, ver] of [
    ['../../evil', 'v1.0.0'],
    ['github.com/foo/bar?x=1', 'v1.0.0'],
    ['github.com/foo/bar#frag', 'v1.0.0'],
    ['github.com/foo/../bar', 'v1.0.0'],
    ['nodot/pkg', 'v1.0.0'],
    ['github.com/foo/bar', 'v1.0.0?evil=1'],
  ]) {
    assert.deepEqual(await goProxyInfo(mod, ver, { fetchImpl, now: NOW }), {
      license: null,
      ageDays: null,
    });
  }
  assert.equal(calls.length, 0);

  // Private module returning 404 degrades to null metadata (dependency:maintainer).
  const res = await goProxyInfo('github.com/private-org/secret', 'v1.0.0', {
    fetchImpl,
    now: NOW,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(res, { license: null, ageDays: null });
});

// ---------------------------------------------------------------------------
// Rust (Cargo.lock & Cargo.toml)
// ---------------------------------------------------------------------------

test('rust: Cargo.lock detects blocked license, sends User-Agent, paces crates.io >= 1000ms without module state', async () => {
  const contents = {
    'Cargo.lock@base': 'version = 3\n',
    'Cargo.lock@head': [
      'version = 3',
      '',
      '[[package]]',
      'name = "app"',
      'version = "0.1.0"',
      'dependencies = [',
      ' "evil-crate 1.0.0 (registry+https://github.com/rust-lang/crates.io-index)",',
      ' "good-crate 2.0.0",',
      ']',
      '',
      '[[package]]',
      'name = "evil-crate"',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      '',
      '[[package]]',
      'name = "good-crate"',
      'version = "2.0.0"',
      'source = "sparse+https://index.crates.io/"',
    ].join('\n'),
  };

  let clockNow = 10_000;
  const sleeps = [];
  const headersSeen = [];
  const fetchImpl = async (url, opts) => {
    headersSeen.push(opts?.headers);
    if (url.endsWith('/evil-crate/1.0.0')) {
      return jsonResponse({ version: { license: 'AGPL-3.0', created_at: isoDaysAgo(40) } });
    }
    if (url.endsWith('/good-crate/2.0.0')) {
      return jsonResponse({ version: { license: 'MIT', created_at: isoDaysAgo(40) } });
    }
    return jsonResponse({}, 404);
  };
  const sleep = async ms => {
    sleeps.push(ms);
    clockNow += ms;
  };

  const deps = await dependencyChanges({
    files: [{ filename: 'Cargo.lock', status: 'modified' }],
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: ['rust'],
    fetchImpl,
    now: NOW,
    clock: () => clockNow,
    sleep,
  });

  assert.deepEqual(deps, [
    { name: 'evil-crate', version: '1.0.0', license: 'AGPL-3.0', ageDays: 40 },
    { name: 'good-crate', version: '2.0.0', license: 'MIT', ageDays: 40 },
  ]);
  assert.equal(headersSeen.length, 2);
  assert.match(headersSeen[0]['user-agent'], /centinela/i);
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 1000, `expected >= 1000ms sleep between crates.io calls, got ${sleeps[0]}`);

  // Separate call starts with fresh per-call lookupCtx (no sleep before first request).
  const sleepsSecond = [];
  await dependencyChanges({
    files: [{ filename: 'Cargo.lock', status: 'modified' }],
    fileAt: makeFileAt({
      'Cargo.lock@base': 'version = 3\n',
      'Cargo.lock@head':
        'version = 3\n\n[[package]]\nname = "good-crate"\nversion = "2.0.0"\nsource = "sparse+https://index.crates.io/"\n',
    }),
    baseSha: 'base',
    headSha: 'head',
    packs: ['rust'],
    fetchImpl,
    now: NOW,
    clock: () => clockNow,
    sleep: async ms => sleepsSecond.push(ms),
  });
  assert.deepEqual(sleepsSecond, []);

  const findings = checkDependencies({ config, dependencies: deps });
  assert.equal(findings[0].id, 'dep-license');
  assert.equal(findings[0].severity, 'blocking');
});

test('rust: prioritizes direct crates over alphabetical transitive crates, ignores local/source-only diffs, skips non-crates.io lookups', async () => {
  const contents = {
    'Cargo.lock@base': [
      'version = 3',
      '',
      '[[package]]',
      'name = "migrated"',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
    ].join('\n'),
    'Cargo.lock@head': [
      'version = 3',
      '',
      '[[package]]',
      'name = "workspace-app"',
      'version = "0.1.0"',
      'dependencies = [',
      ' "zeta 1.0.0 (registry+https://github.com/rust-lang/crates.io-index)",',
      ']',
      '',
      '[[package]]',
      'name = "migrated"',
      'version = "1.0.0"',
      'source = "sparse+https://index.crates.io/"',
      '',
      '[[package]]',
      'name = "alpha-transitive"',
      'version = "0.1.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      '',
      '[[package]]',
      'name = "beta-git"',
      'version = "0.2.0"',
      'source = "git+https://github.com/org/beta-git#abcdef123456"',
      '',
      '[[package]]',
      'name = "zeta"',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
    ].join('\n'),
  };

  const fetched = [];
  const fetchImpl = async url => {
    fetched.push(url);
    return jsonResponse({ version: { license: 'MIT', created_at: isoDaysAgo(50) } });
  };

  const capped = await dependencyChanges({
    files: [{ filename: 'Cargo.lock', status: 'modified' }],
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: ['rust'],
    limit: 1,
    fetchImpl,
    now: NOW,
    sleep: async () => {},
  });
  assert.deepEqual(capped, [
    { name: 'zeta', version: '1.0.0', license: 'MIT', ageDays: 50 },
    { unchecked: true, count: 2 },
  ]);
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /\/zeta\/1\.0\.0$/);

  // Without limit, beta-git is reported without calling crates.io; workspace-app and migrated are skipped.
  fetched.length = 0;
  const all = await dependencyChanges({
    files: [{ filename: 'Cargo.lock', status: 'modified' }],
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: ['rust'],
    fetchImpl,
    now: NOW,
    sleep: async () => {},
  });
  assert.deepEqual(
    all.map(d => d.name),
    ['zeta', 'alpha-transitive', 'beta-git']
  );
  assert.equal(all.find(d => d.name === 'beta-git').license, null);
  assert.equal(fetched.some(u => u.includes('beta-git')), false);
});

test('rust: per-entry reconciliation keeps Cargo.toml entries when lock is missing, stale/older, or malformed', () => {
  const tomlBase = '[package]\nname = "app"\nversion = "0.1.0"\n';
  const tomlHead = [
    '[package]',
    'name = "app"',
    'version = "0.1.0"',
    '',
    '[dependencies]',
    'covered = "1.0.0"',
    'stale = "2.0.0"',
    'missing = "0.5.0"',
    'local = { path = "../local" }',
    'ws = { workspace = true }',
    'alias = { package = "real-crate", version = "1.2.3" }',
    '',
    '[dev-dependencies]',
    'dev-only = "0.1.0"',
    '',
    '[workspace.dependencies]',
    'ws-def = "3.0.0"',
    '',
    "[target.'cfg(unix)'.dependencies]",
    'libc = "0.2.155"',
    '',
    '[dependencies.subtable]',
    'version = "4.0.0"',
  ].join('\n');

  const lockHeadValid = [
    'version = 3',
    '',
    '[[package]]',
    'name = "covered"',
    'version = "1.2.0"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    '',
    '[[package]]',
    'name = "stale"',
    'version = "1.0.0"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
  ].join('\n');

  const files = [
    { filename: 'Cargo.toml', status: 'modified' },
    { filename: 'Cargo.lock', status: 'modified' },
  ];
  const { selected } = extractDependencyChanges({
    files,
    readFile: (f, ref) => {
      if (f === 'Cargo.toml' && ref === 'base') return tomlBase;
      if (f === 'Cargo.toml' && ref === 'head') return tomlHead;
      if (f === 'Cargo.lock' && ref === 'base') return 'version = 3\n';
      if (f === 'Cargo.lock' && ref === 'head') return lockHeadValid;
      return null;
    },
    baseSha: 'base',
    headSha: 'head',
    packs: ['rust'],
    limit: 20,
  });

  const names = selected.map(c => `${c.name}@${c.version}`);
  // `covered` is satisfied by lock 1.2.0 -> only lock entry (no duplicate Cargo.toml entry).
  assert.equal(selected.filter(c => c.name === 'covered').length, 1);
  assert.ok(names.includes('covered@1.2.0'));
  // `stale` in lock is 1.0.0 which does NOT satisfy Cargo.toml "2.0.0" -> Cargo.toml entry MUST remain.
  assert.ok(names.includes('stale@2.0.0'));
  // `missing`, renamed `real-crate`, `dev-only`, `ws-def`, `libc`, `subtable` are reported.
  for (const expected of [
    'missing@0.5.0',
    'real-crate@1.2.3',
    'dev-only@0.1.0',
    'ws-def@3.0.0',
    'libc@0.2.155',
    'subtable@4.0.0',
  ]) {
    assert.ok(names.includes(expected), `expected ${expected} in ${names.join(', ')}`);
  }
  assert.equal(selected.some(c => c.name === 'local' || c.name === 'ws' || c.name === 'alias'), false);

  // Malformed Cargo.lock does NOT suppress Cargo.toml.
  const malformed = extractDependencyChanges({
    files,
    readFile: (f, ref) => {
      if (f === 'Cargo.toml' && ref === 'base') return tomlBase;
      if (f === 'Cargo.toml' && ref === 'head') return '[dependencies]\ncovered = "1.0.0"\n';
      if (f === 'Cargo.lock' && ref === 'head') return '[[package\nthis is broken {{{';
      return null;
    },
    baseSha: 'base',
    headSha: 'head',
    packs: ['rust'],
  });
  assert.equal(parseCargoLock('[[package\nthis is broken {{{'), null);
  assert.deepEqual(
    malformed.selected.map(c => `${c.name}@${c.version}`),
    ['covered@1.0.0']
  );
  assert.ok(parseCargoToml(tomlHead).length > 0);
  assert.ok(changedCargoLockDependencies('version = 3\n', lockHeadValid).length === 2);
  assert.ok(changedCargoTomlDependencies(tomlBase, tomlHead).length > 0);

  // Cargo.lock v1 [root] section with multi-line dependencies parses cleanly and marks direct deps.
  const lockV1 = [
    '[root]',
    'name = "legacy-app"',
    'version = "0.1.0"',
    'dependencies = [',
    ' "serde 1.0.200 (registry+https://github.com/rust-lang/crates.io-index)",',
    ']',
    '',
    '[[package]]',
    'name = "serde"',
    'version = "1.0.200"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
  ].join('\n');
  const parsedV1 = parseCargoLock(lockV1);
  assert.ok(parsedV1);
  assert.ok(parsedV1.directNames.has('serde'));
  assert.equal(changedCargoLockDependencies('', lockV1)[0].direct, true);
});

test('rust: malicious crate name or version never calls fetchImpl', async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return jsonResponse({});
  };
  for (const [name, ver] of [
    ['../evil', '1.0.0'],
    ['foo?x=1', '1.0.0'],
    ['0starts-with-digit', '1.0.0'],
    ['serde', '1.0.0/../../admin'],
    ['serde', '^1.0.0'],
  ]) {
    assert.deepEqual(await cratesIoInfo(name, ver, { fetchImpl, now: NOW }), {
      license: null,
      ageDays: null,
    });
  }
  assert.equal(called, 0);
});

// ---------------------------------------------------------------------------
// Swift (Package.resolved & Package.swift)
// ---------------------------------------------------------------------------

test('swift: Package.resolved v2/v1 uses release published_at over old commit, handles annotated tag/commit fallbacks, v-prefix, licenses', async () => {
  const commitSha = 'a'.repeat(40);
  const tagObjSha = 'b'.repeat(40);
  const resolvedV2 = JSON.stringify({
    version: 2,
    pins: [
      {
        identity: 'retagged-old-commit',
        location: 'https://github.com/org/retagged-old-commit.git',
        state: { version: '1.0.0', revision: commitSha },
      },
    ],
  });
  const resolvedV1 = JSON.stringify({
    version: 1,
    object: {
      pins: [
        {
          package: 'gpl-lib',
          repositoryURL: 'https://github.com/org/gpl-lib.git',
          state: { version: '2.0.0', revision: commitSha },
        },
      ],
    },
  });

  // 1. Release published_at (2 days ago) beats old commit date (100 days ago), with v-prefix retry.
  const fetchRelease = async url => {
    if (url.endsWith('/repos/org/retagged-old-commit')) {
      return jsonResponse({ private: false, license: { spdx_id: 'NOASSERTION' } });
    }
    if (url.endsWith('/git/ref/tags/1.0.0')) return jsonResponse({}, 404);
    if (url.endsWith('/git/ref/tags/v1.0.0')) {
      return jsonResponse({ ref: 'refs/tags/v1.0.0', object: { type: 'commit', sha: commitSha } });
    }
    if (url.endsWith('/releases/tags/v1.0.0')) {
      return jsonResponse({ published_at: isoDaysAgo(2) });
    }
    if (url.endsWith(`/commits/${commitSha}`)) {
      return jsonResponse({ commit: { committer: { date: isoDaysAgo(100) } } });
    }
    return jsonResponse({}, 404);
  };

  const depsV2 = await dependencyChanges({
    files: [{ filename: 'Package.resolved', status: 'modified' }],
    fileAt: makeFileAt({
      'Package.resolved@base': JSON.stringify({ version: 2, pins: [] }),
      'Package.resolved@head': resolvedV2,
    }),
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    fetchImpl: fetchRelease,
    now: NOW,
  });
  assert.deepEqual(depsV2, [
    { name: 'retagged-old-commit', version: '1.0.0', license: null, ageDays: 2 },
  ]);
  assert.equal(checkDependencies({ config, dependencies: depsV2 })[0].id, 'dep-age');

  // 2. v1 format + annotated tag fallback + GPL-3.0 blocking license.
  const fetchAnnotated = async url => {
    if (url.endsWith('/repos/org/gpl-lib')) {
      return jsonResponse({ private: false, license: { spdx_id: 'GPL-3.0' } });
    }
    if (url.endsWith('/git/ref/tags/2.0.0')) {
      return jsonResponse({ ref: 'refs/tags/2.0.0', object: { type: 'tag', sha: tagObjSha } });
    }
    if (url.endsWith(`/git/tags/${tagObjSha}`)) {
      return jsonResponse({
        object: { type: 'commit', sha: commitSha },
        tagger: { date: isoDaysAgo(50) },
      });
    }
    if (url.endsWith('/releases/tags/2.0.0')) return jsonResponse({}, 404);
    return jsonResponse({}, 404);
  };

  const depsV1 = await dependencyChanges({
    files: [{ filename: 'Package.resolved', status: 'modified' }],
    fileAt: makeFileAt({
      'Package.resolved@base': JSON.stringify({ version: 1, object: { pins: [] } }),
      'Package.resolved@head': resolvedV1,
    }),
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    fetchImpl: fetchAnnotated,
    now: NOW,
  });
  assert.deepEqual(depsV1, [{ name: 'gpl-lib', version: '2.0.0', license: 'GPL-3.0', ageDays: 50 }]);
  assert.equal(checkDependencies({ config, dependencies: depsV1 })[0].id, 'dep-license');

  // 3. Commit date fallback when neither release nor annotated tag exists.
  const commitFallback = await swiftGitHubInfo(
    { location: 'https://github.com/org/lightweight.git', version: '1.0.0', revision: commitSha },
    {
      now: NOW,
      fetchImpl: async url => {
        if (url.endsWith('/repos/org/lightweight')) {
          return jsonResponse({ private: false, license: { spdx_id: 'MIT' } });
        }
        if (url.endsWith('/git/ref/tags/1.0.0')) {
          return jsonResponse({ ref: 'refs/tags/1.0.0', object: { type: 'commit', sha: commitSha } });
        }
        if (url.endsWith('/releases/tags/1.0.0')) return jsonResponse({}, 404);
        if (url.endsWith(`/commits/${commitSha}`)) {
          return jsonResponse({ commit: { committer: { date: isoDaysAgo(45) } } });
        }
        return jsonResponse({}, 404);
      },
    }
  );
  assert.deepEqual(commitFallback, { license: 'MIT', ageDays: 45 });
});

test('swift: revision mismatch guard prevents spoofing an old version tag with a different revision', async () => {
  const realTagSha = '1'.repeat(40);
  const spoofedSha = '9'.repeat(40);

  const deps = await dependencyChanges({
    files: [{ filename: 'Package.resolved', status: 'modified' }],
    fileAt: makeFileAt({
      'Package.resolved@base': JSON.stringify({ version: 2, pins: [] }),
      'Package.resolved@head': JSON.stringify({
        version: 2,
        pins: [
          {
            identity: 'spoofed-pkg',
            location: 'https://github.com/org/spoofed-pkg.git',
            state: { version: '1.0.0', revision: spoofedSha },
          },
        ],
      }),
    }),
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    now: NOW,
    fetchImpl: async url => {
      if (url.endsWith('/repos/org/spoofed-pkg')) {
        return jsonResponse({ private: false, license: { spdx_id: 'MIT' } });
      }
      if (url.endsWith('/git/ref/tags/1.0.0')) {
        return jsonResponse({ ref: 'refs/tags/1.0.0', object: { type: 'commit', sha: realTagSha } });
      }
      if (url.endsWith('/releases/tags/1.0.0')) {
        return jsonResponse({ published_at: isoDaysAgo(100) });
      }
      return jsonResponse({}, 404);
    },
  });

  assert.deepEqual(deps, [
    { name: 'spoofed-pkg', version: '1.0.0 (9999999)', license: 'MIT', ageDays: null },
  ]);
  const findings = checkDependencies({ config, dependencies: deps });
  assert.equal(findings[0].id, 'dependency');
  assert.equal(findings[0].severity, 'maintainer');
});

test('swift: private-repo guard probes unauthenticated first, only falls back on 403/429 rate limit, and honors lookupCtx deadline on githubClient', async () => {
  // 1. Private repo returning 404 unauthenticated never sends githubToken or calls githubClient.
  const anonOnlyCalls = [];
  let clientCalled = 0;
  const private404 = await swiftGitHubInfo(
    { location: 'https://github.com/org/secret.git', version: '1.0.0', revision: 'a'.repeat(40) },
    {
      now: NOW,
      githubToken: 'ghs_secret_token',
      githubClient: {
        request: async () => {
          clientCalled += 1;
          return { status: 200, data: { private: true } };
        },
      },
      fetchImpl: async (url, opts) => {
        anonOnlyCalls.push({ url, auth: opts?.headers?.authorization ?? null });
        return jsonResponse({}, 404);
      },
    }
  );
  assert.deepEqual(private404, { license: null, ageDays: null });
  assert.equal(clientCalled, 0);
  assert.deepEqual(anonOnlyCalls, [{ url: 'https://api.github.com/repos/org/secret', auth: null }]);

  // 2. Public repo confirmed unauthenticated never sends credentials.
  const commitSha = 'c'.repeat(40);
  const publicAnonCalls = [];
  let publicClientCalls = 0;
  const publicAnon = await swiftGitHubInfo(
    { location: 'https://github.com/public-org/kit.git', version: '1.0.0', revision: commitSha },
    {
      now: NOW,
      githubClient: {
        request: async () => {
          publicClientCalls += 1;
          return { status: 403, data: null };
        },
      },
      fetchImpl: async (url, opts) => {
        publicAnonCalls.push({ url, auth: opts?.headers?.authorization ?? null });
        if (url.endsWith('/repos/public-org/kit')) {
          return jsonResponse({ private: false, license: { spdx_id: 'Apache-2.0' } });
        }
        if (url.endsWith('/git/ref/tags/1.0.0')) {
          return jsonResponse({ ref: 'refs/tags/1.0.0', object: { type: 'commit', sha: commitSha } });
        }
        if (url.endsWith('/releases/tags/1.0.0')) {
          return jsonResponse({ published_at: isoDaysAgo(25) });
        }
        return jsonResponse({}, 404);
      },
    }
  );
  assert.deepEqual(publicAnon, { license: 'Apache-2.0', ageDays: 25 });
  assert.equal(publicClientCalls, 0);
  assert.ok(publicAnonCalls.every(c => c.auth === null));

  // 3. Unauthenticated 403 rate-limit falls back to githubClient, passes timeoutMs, and STILL aborts on private: true.
  const rateLimitClientCalls = [];
  const privateAfterRateLimit = await swiftGitHubInfo(
    { location: 'https://github.com/org/secret-2.git', version: '1.0.0', revision: commitSha },
    {
      now: NOW,
      githubClient: {
        request: async (method, url, opts) => {
          rateLimitClientCalls.push({ method, url, timeoutMs: opts?.timeoutMs });
          return { status: 200, data: { private: true, license: { spdx_id: 'AGPL-3.0' } } };
        },
      },
      fetchImpl: async () => jsonResponse({ message: 'API rate limit exceeded' }, 403),
    }
  );
  assert.deepEqual(privateAfterRateLimit, { license: null, ageDays: null });
  assert.equal(rateLimitClientCalls.length, 1);
  assert.equal(rateLimitClientCalls[0].url, 'https://api.github.com/repos/org/secret-2');
  assert.ok(Number.isFinite(rateLimitClientCalls[0].timeoutMs) && rateLimitClientCalls[0].timeoutMs > 0);

  // 4. Unauthenticated 429 rate-limit falls back to githubClient for public repo and checks release.
  const fallbackClientCalls = [];
  const publicFallback = await swiftGitHubInfo(
    { location: 'https://github.com/public-org/kit.git', version: '1.0.0', revision: commitSha },
    {
      now: NOW,
      githubClient: {
        request: async (_method, url, opts) => {
          fallbackClientCalls.push({ url, timeoutMs: opts?.timeoutMs });
          if (url.endsWith('/repos/public-org/kit')) {
            return { status: 200, data: { private: false, license: { spdx_id: 'MIT' } } };
          }
          if (url.endsWith('/git/ref/tags/1.0.0')) {
            return { status: 200, data: { ref: 'refs/tags/1.0.0', object: { type: 'commit', sha: commitSha } } };
          }
          if (url.endsWith('/releases/tags/1.0.0')) {
            return { status: 200, data: { published_at: isoDaysAgo(18) } };
          }
          return { status: 404, data: null };
        },
      },
      fetchImpl: async () => jsonResponse({ message: 'rate limit' }, 429),
    }
  );
  assert.deepEqual(publicFallback, { license: 'MIT', ageDays: 18 });
  assert.equal(fallbackClientCalls.length, 3);
  assert.ok(fallbackClientCalls.every(c => Number.isFinite(c.timeoutMs) && c.timeoutMs > 0));

  // 5. githubClient throwing on 5xx after rate-limit degrades cleanly.
  const throwingResult = await swiftGitHubInfo(
    { location: 'https://github.com/public-org/kit.git', version: '1.0.0' },
    {
      now: NOW,
      githubClient: {
        request: async () => {
          throw new Error('500 internal error');
        },
      },
      fetchImpl: async () => jsonResponse({ message: 'rate limit' }, 403),
    }
  );
  assert.deepEqual(throwingResult, { license: null, ageDays: null });

  // 6. Stalled githubClient.request respects lookupCtx deadline and reports unchecked.
  const deadlineDeps = await dependencyChanges({
    files: [{ filename: 'Package.resolved', status: 'modified' }],
    fileAt: makeFileAt({
      'Package.resolved@base': JSON.stringify({ version: 2, pins: [] }),
      'Package.resolved@head': JSON.stringify({
        version: 2,
        pins: [
          {
            identity: 'slow-kit',
            location: 'https://github.com/public-org/slow-kit.git',
            state: { version: '1.0.0', revision: commitSha },
          },
        ],
      }),
    }),
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    deadlineMs: 35,
    fetchImpl: async () => jsonResponse({ message: 'rate limit' }, 403),
    githubClient: {
      request: async (_method, _url, opts) => {
        assert.ok(opts?.timeoutMs > 0 && opts?.timeoutMs <= 35, `expected bounded timeoutMs, got ${opts?.timeoutMs}`);
        await new Promise(resolve => setTimeout(resolve, 250));
        return { status: 200, data: { private: false } };
      },
    },
    now: NOW,
  });
  assert.deepEqual(deadlineDeps, [{ unchecked: true, count: 1 }]);

  // 7. createClient().request() honors custom timeoutMs via AbortSignal.
  let seenSignal = null;
  const gh = createClient({
    token: 'ghs_test',
    repo: 'owner/app',
    fetchImpl: async (_url, init) => {
      seenSignal = init.signal;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    },
  });
  await assert.rejects(() => gh.request('GET', '/{repo}', { timeoutMs: 25 }));
  assert.equal(seenSignal?.aborted, true);
});

test('swift: rejects non-GitHub and spoofed URLs, parses multiline/commented Package.swift, and reconciles per entry', async () => {
  assert.deepEqual(parseGitHubRepo('https://github.com/org/repo.git'), { owner: 'org', repo: 'repo' });
  assert.deepEqual(parseGitHubRepo('git@github.com:org/repo.git'), { owner: 'org', repo: 'repo' });
  assert.deepEqual(parseGitHubRepo('ssh://git@github.com/org/repo.git'), { owner: 'org', repo: 'repo' });
  for (const bad of [
    'https://gitlab.com/org/repo.git',
    'https://github.com.evil.com/org/repo.git',
    'https://evil.com/github.com/org/repo.git',
    'https://github.com/org/../repo',
    'https://github.com/org/repo?foo=bar',
    'https://github.com/org/repo/extra',
  ]) {
    assert.equal(parseGitHubRepo(bad), null, `expected null for ${bad}`);
  }

  let fetchCalls = 0;
  const nonGhDeps = await dependencyChanges({
    files: [{ filename: 'Package.resolved', status: 'modified' }],
    fileAt: makeFileAt({
      'Package.resolved@base': JSON.stringify({ version: 2, pins: [] }),
      'Package.resolved@head': JSON.stringify({
        version: 2,
        pins: [
          {
            identity: 'gitlab-pkg',
            location: 'https://gitlab.com/org/gitlab-pkg.git',
            state: { version: '1.0.0', revision: 'd'.repeat(40) },
          },
          {
            identity: 'spoof-host',
            location: 'https://github.com.evil.com/org/spoof-host.git',
            state: { version: '1.0.0', revision: 'd'.repeat(40) },
          },
        ],
      }),
    }),
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse({});
    },
    now: NOW,
  });
  assert.equal(fetchCalls, 0);
  assert.deepEqual(nonGhDeps, [
    { name: 'gitlab-pkg', version: '1.0.0', license: null, ageDays: null },
    { name: 'spoof-host', version: '1.0.0', license: null, ageDays: null },
  ]);

  const swiftManifestHead = [
    '// swift-tools-version: 6.0',
    'import PackageDescription',
    '// .package(url: "https://github.com/org/commented-line.git", from: "1.0.0")',
    '/* .package(url: "https://github.com/org/commented-block.git", from: "1.0.0") */',
    'let package = Package(',
    '  name: "App",',
    '  dependencies: [',
    '    .package(path: "../LocalKit"),',
    '    .package(',
    '      url: "https://github.com/org/covered.git",',
    '      from: "1.2.0"',
    '    ),',
    '    .package(url: "https://github.com/org/stale.git", from: "2.0.0"),',
    '    .package(url: "https://github.com/org/unrelated-only.git", exact: "1.0.0"),',
    '  ]',
    ')',
  ].join('\n');

  const parsedSwift = parsePackageSwift(swiftManifestHead);
  assert.deepEqual(
    parsedSwift.map(p => p.name),
    ['covered', 'stale', 'unrelated-only']
  );

  // Per-entry reconciliation with stale lock, malformed lock, and unrelated nested .xcodeproj lock.
  const reconciled = extractDependencyChanges({
    files: [
      { filename: 'Package.swift', status: 'modified' },
      { filename: 'Package.resolved', status: 'modified' },
      {
        filename: 'Samples/Demo/Demo.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved',
        status: 'modified',
      },
    ],
    readFile: (f, ref) => {
      if (f === 'Package.swift' && ref === 'base') return 'let package = Package(name: "App", dependencies: [])';
      if (f === 'Package.swift' && ref === 'head') return swiftManifestHead;
      if (f === 'Package.resolved' && ref === 'base') return JSON.stringify({ version: 2, pins: [] });
      if (f === 'Package.resolved' && ref === 'head') {
        return JSON.stringify({
          version: 2,
          pins: [
            {
              identity: 'covered',
              location: 'https://github.com/org/covered.git',
              state: { version: '1.3.0', revision: 'a'.repeat(40) },
            },
            {
              identity: 'stale',
              location: 'https://github.com/org/stale.git',
              state: { version: '1.0.0', revision: 'b'.repeat(40) },
            },
          ],
        });
      }
      if (f.includes('Demo.xcodeproj') && (ref === 'base' || ref === 'head')) {
        return JSON.stringify({
          version: 2,
          pins: [
            {
              identity: 'unrelated-only',
              location: 'https://github.com/org/unrelated-only.git',
              state: { version: '1.0.0', revision: 'c'.repeat(40) },
            },
          ],
        });
      }
      return null;
    },
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    limit: 20,
  });

  // `covered` suppressed from Package.swift (lock 1.3.0 satisfies from: 1.2.0).
  assert.equal(reconciled.selected.filter(c => c.name === 'covered').length, 1);
  // `stale` NOT suppressed because lock 1.0.0 < from: 2.0.0.
  assert.ok(reconciled.selected.some(c => c.name === 'stale' && c.version === '2.0.0'));
  // `unrelated-only` from root Package.swift NOT suppressed by nested Demo.xcodeproj Package.resolved.
  assert.ok(reconciled.selected.some(c => c.name === 'unrelated-only' && c.direct === true));

  // Malformed Package.resolved does NOT suppress Package.swift.
  assert.equal(parsePackageResolved('{ broken json'), null);
  const malformedSwift = extractDependencyChanges({
    files: [
      { filename: 'Package.swift', status: 'modified' },
      { filename: 'Package.resolved', status: 'modified' },
    ],
    readFile: (f, ref) => {
      if (f === 'Package.swift' && ref === 'base') return 'let package = Package(name: "App", dependencies: [])';
      if (f === 'Package.swift' && ref === 'head') {
        return 'let package = Package(name: "App", dependencies: [.package(url: "https://github.com/org/kit.git", from: "1.0.0")])';
      }
      if (f === 'Package.resolved' && ref === 'head') return '{ broken json';
      return null;
    },
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
  });
  assert.deepEqual(
    malformedSwift.selected.map(c => `${c.name}@${c.version}`),
    ['kit@1.0.0']
  );
  assert.ok(changedSwiftResolvedDependencies(JSON.stringify({ version: 2, pins: [] }), JSON.stringify({ version: 2, pins: [{ identity: 'a', location: 'https://github.com/o/a.git', state: { version: '1.0.0', revision: 'e'.repeat(40) } }] })).length === 1);
  assert.ok(changedSwiftManifestDependencies('', swiftManifestHead).length === 3);
});

// ---------------------------------------------------------------------------
// Whole-class invariants
// ---------------------------------------------------------------------------

test('whole-class: pack gating keeps npm always active and gates Go/Rust/Swift on detected packs', async () => {
  const contents = {
    'package.json@base': '{"dependencies":{}}',
    'package.json@head': '{"dependencies":{"left-pad":"1.3.0"}}',
    'go.mod@base': 'module example.com/app\n',
    'go.mod@head': 'module example.com/app\nrequire github.com/example/a v1.0.0\n',
    'Cargo.lock@base': 'version = 3\n',
    'Cargo.lock@head':
      'version = 3\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "sparse+https://index.crates.io/"\n',
    'Package.resolved@base': JSON.stringify({ version: 2, pins: [] }),
    'Package.resolved@head': JSON.stringify({
      version: 2,
      pins: [
        {
          identity: 'swift-log',
          location: 'https://github.com/apple/swift-log.git',
          state: { version: '1.0.0', revision: 'f'.repeat(40) },
        },
      ],
    }),
  };
  const files = [
    { filename: 'package.json', status: 'modified' },
    { filename: 'go.mod', status: 'added' },
    { filename: 'Cargo.lock', status: 'added' },
    { filename: 'Package.resolved', status: 'added' },
  ];

  const none = await dependencyChanges({
    files,
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: [],
    lookup: async () => ({ license: 'MIT', ageDays: 60 }),
  });
  assert.deepEqual(
    none.map(d => d.name),
    ['left-pad']
  );

  const all = await dependencyChanges({
    files,
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: ['go', 'rust', 'swift'],
    lookup: async () => ({ license: 'MIT', ageDays: 60 }),
  });
  assert.deepEqual(
    all.map(d => d.name).sort(),
    ['github.com/example/a', 'left-pad', 'serde', 'swift-log']
  );
});

test('whole-class: fair round-robin cap, active deadline bounding, and bilingual dependency-unchecked rendering', async () => {
  const contents = {
    'package.json@base': '{"dependencies":{}}',
    'package.json@head': '{"dependencies":{"a":"1.0.0","b":"1.0.0","c":"1.0.0"}}',
    'go.mod@base': 'module example.com/app\n',
    'go.mod@head':
      'module example.com/app\nrequire (\n\tgithub.com/g/one v1.0.0\n\tgithub.com/g/two v1.0.0\n)\n',
  };
  const files = [
    { filename: 'package.json', status: 'modified' },
    { filename: 'go.mod', status: 'modified' },
  ];

  // Round-robin limit=3 picks a (npm), one (go), b (npm) and reports 2 unchecked.
  const capped = await dependencyChanges({
    files,
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: ['go'],
    limit: 3,
    lookup: async () => ({ license: 'MIT', ageDays: 60 }),
  });
  assert.deepEqual(capped, [
    { name: 'a', version: '1.0.0', license: 'MIT', ageDays: 60 },
    { name: 'github.com/g/one', version: 'v1.0.0', license: 'MIT', ageDays: 60 },
    { name: 'b', version: '1.0.0', license: 'MIT', ageDays: 60 },
    { unchecked: true, count: 2 },
  ]);

  // Active deadline cuts off a stalled fetchImpl and counts remaining items as unchecked.
  let callIndex = 0;
  const timedOut = await dependencyChanges({
    files,
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: ['go'],
    deadlineMs: 40,
    fetchImpl: async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return jsonResponse({ versions: { '1.0.0': { license: 'MIT' } }, time: { '1.0.0': isoDaysAgo(60) } });
      }
      // Stall longer than deadlineMs.
      await new Promise(resolve => setTimeout(resolve, 250));
      return jsonResponse({});
    },
    now: NOW,
  });
  assert.equal(timedOut[0].name, 'a');
  const sentinel = timedOut.at(-1);
  assert.equal(sentinel.unchecked, true);
  assert.equal(sentinel.count, 4);

  // Bilingual rendering (en, es usted, es tú) and zero tuCoverageGaps.
  assert.deepEqual(tuCoverageGaps(), []);
  const findings = checkDependencies({ config, dependencies: [sentinel] });
  const en = renderComment({
    kind: 'pr',
    language: 'en',
    author: 'alice',
    findings,
    config,
    repo: 'o/r',
    rulesVersion: '0123456789abcdef',
    marker: '<!-- m -->',
  });
  const es = renderComment({
    kind: 'pr',
    language: 'es',
    author: 'alice',
    findings,
    config,
    repo: 'o/r',
    rulesVersion: '0123456789abcdef',
    marker: '<!-- m -->',
  });
  assert.match(en, /4 additional dependency changes/);
  assert.match(es, /4 cambios adicionales de dependencias/);
});

test('whole-class: renamed manifests with identical content report zero changes; npm SSRF guard blocks traversal', async () => {
  const goContent = 'module example.com/app\nrequire github.com/example/a v1.0.0\n';
  const cargoContent =
    'version = 3\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "sparse+https://index.crates.io/"\n';
  const swiftContent = JSON.stringify({
    version: 2,
    pins: [
      {
        identity: 'swift-log',
        location: 'https://github.com/apple/swift-log.git',
        state: { version: '1.0.0', revision: 'f'.repeat(40) },
      },
    ],
  });

  const deps = await dependencyChanges({
    files: [
      { filename: 'new/go.mod', previous_filename: 'old/go.mod', status: 'renamed' },
      { filename: 'new/Cargo.lock', previous_filename: 'old/Cargo.lock', status: 'renamed' },
      { filename: 'new/Package.resolved', previous_filename: 'old/Package.resolved', status: 'renamed' },
    ],
    fileAt: makeFileAt({
      'old/go.mod@base': goContent,
      'new/go.mod@head': goContent,
      'old/Cargo.lock@base': cargoContent,
      'new/Cargo.lock@head': cargoContent,
      'old/Package.resolved@base': swiftContent,
      'new/Package.resolved@head': swiftContent,
    }),
    baseSha: 'base',
    headSha: 'head',
    packs: ['go', 'rust', 'swift'],
    lookup: async () => {
      throw new Error('should not be called');
    },
  });
  assert.deepEqual(deps, []);

  // Crafted npm package names never call fetchImpl.
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return jsonResponse({});
  };
  for (const badName of ['@scope/../../evil', '../evil', 'pkg?x=1', 'pkg#hash', '@../pkg']) {
    assert.deepEqual(await registryInfo(badName, '1.0.0', { fetchImpl, now: NOW }), {
      license: null,
      ageDays: null,
    });
  }
  assert.equal(called, 0);
});

test('whole-class: checkDependencies guards against NaN/undefined ageDays', () => {
  const findings = checkDependencies({
    config,
    dependencies: [
      { name: 'a', version: '1.0.0', license: 'MIT', ageDays: Number.NaN },
      { name: 'b', version: '1.0.0', license: 'MIT', ageDays: undefined },
    ],
  });
  assert.deepEqual(
    findings.map(f => f.id),
    ['dependency', 'dependency']
  );
});

test('wiring: triagePullRequest checks Go deps with injected fetchImpl without advancing clock()', async () => {
  const events = [];
  const goBase = 'module example.com/app\n\ngo 1.24\n';
  const goHead = 'module example.com/app\n\ngo 1.24\n\nrequire github.com/example/fresh v1.2.3\n';
  const filesMap = {
    'go.mod@base-sha': goBase,
    'go.mod@head-sha': goHead,
  };
  const client = {
    pull: async () => ({
      number: 42,
      state: 'open',
      draft: false,
      title: 'feat: add fresh dep',
      body: '## What\nAdds a dependency.\n\n## Why\nNeeded.',
      user: { login: 'contrib' },
      author_association: 'NONE',
      labels: [],
      base: { sha: 'base-sha', ref: 'main', repo: { full_name: 'owner/app' } },
      head: { sha: 'head-sha', ref: 'feat/dep', repo: { full_name: 'owner/app' } },
    }),
    comments: async () => [],
    reviews: async () => [],
    pullFiles: async () => [
      { filename: 'go.mod', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+require github.com/example/fresh v1.2.3' },
    ],
    pullCommits: async () => [
      {
        sha: '1'.repeat(40),
        author: { login: 'contrib' },
        committer: { login: 'contrib' },
        commit: { message: 'feat: add fresh dep', verification: { verified: false } },
      },
    ],
    fileAt: async (f, ref) => filesMap[`${f}@${ref}`] ?? null,
    tree: async () => ['go.mod', 'main.go'],
    checkRuns: async () => [],
    openPulls: async () => [],
    compare: async () => ({ behind_by: 0 }),
    permission: async () => 'none',
    upsertComment: async () => ({ id: 1 }),
    setStatus: async () => {},
    ensureLabel: async () => {},
    addLabels: async () => {},
    removeLabel: async () => {},
  };

  let tick = 0;
  const ticks = [NOW, NOW + 250];
  const clock = () => ticks[tick++] ?? NOW + 250;

  const result = await triagePullRequest({
    client,
    config,
    number: 42,
    dryRun: false,
    force: false,
    repo: 'owner/app',
    version: 'v-test',
    botLogin: 'centinela[bot]',
    env: {},
    log: () => {},
    clock,
    onRunComplete: ev => events.push(ev),
    fetchImpl: async url => {
      if (url.includes('proxy.golang.org/github.com/example/fresh/@v/v1.2.3.info')) {
        return jsonResponse({ Version: 'v1.2.3', Time: isoDaysAgo(2) });
      }
      return jsonResponse({}, 404);
    },
  });

  assert.ok(result.findings.some(f => f.id === 'dep-age' && f.params.name === 'github.com/example/fresh'));
  assert.equal(tick, 2, 'clock() must be called only twice (start and end) so durationMs is preserved');
  assert.equal(events[0].durationMs, 250);
});

test('wiring: reviewLocalRepo checks Rust deps and formats dep finding details with package name/version', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-deps-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n');

  const filesMap = {
    'Cargo.lock@base': 'version = 3\n',
    'Cargo.lock@head': [
      'version = 3',
      '',
      '[[package]]',
      'name = "fresh-agpl"',
      'version = "0.3.0"',
      'source = "sparse+https://index.crates.io/"',
      '',
      '[[package]]',
      'name = "fresh-mit"',
      'version = "0.4.0"',
      'source = "sparse+https://index.crates.io/"',
      '',
      '[[package]]',
      'name = "old-mit"',
      'version = "1.0.0"',
      'source = "sparse+https://index.crates.io/"',
    ].join('\n'),
  };

  const localSource = {
    root: dir,
    mode: 'working-tree',
    pullFiles: async () => [{ filename: 'Cargo.lock', status: 'modified', additions: 10, deletions: 0, patch: '' }],
    tree: async () => ['Cargo.toml', 'Cargo.lock'],
    fileAt: async (f, ref) => filesMap[`${f}@${ref}`] ?? null,
    repository: async () => ({ default_branch: 'main' }),
  };

  const res = await reviewLocalRepo({
    dir,
    source: localSource,
    env: {},
    fetchImpl: async url => {
      const recent = new Date(Date.now() - 2 * DAY_MS).toISOString();
      const old = new Date(Date.now() - 90 * DAY_MS).toISOString();
      if (url.endsWith('/fresh-agpl/0.3.0')) {
        return jsonResponse({ version: { license: 'AGPL-3.0', created_at: old } });
      }
      if (url.endsWith('/fresh-mit/0.4.0')) {
        return jsonResponse({ version: { license: 'MIT', created_at: recent } });
      }
      if (url.endsWith('/old-mit/1.0.0')) {
        return jsonResponse({ version: { license: 'MIT', created_at: old } });
      }
      return jsonResponse({}, 404);
    },
  });

  const byId = Object.fromEntries(res.findings.map(f => [f.id, f]));
  assert.match(byId['dep-license'].detail, /fresh-agpl/);
  assert.match(byId['dep-license'].detail, /AGPL-3\.0/);
  assert.match(byId['dep-age'].detail, /fresh-mit@0\.4\.0/);
  assert.match(byId.dependency.detail, /old-mit@1\.0\.0/);
});

test('portability: src/lib/deps.mjs and src/lib/index.mjs remain Worker-safe', () => {
  const depsSource = readFileSync(path.join(root, 'src/lib/deps.mjs'), 'utf8');
  assert.equal(/\bfrom\s+['"]node:/.test(depsSource), false);
  assert.equal(/\bprocess\./.test(depsSource), false);
  assert.equal(/\bBuffer\b/.test(depsSource), false);

  const indexSource = readFileSync(path.join(root, 'src/lib/index.mjs'), 'utf8');
  assert.equal(/\b(?:import|export)\b[^;\n]*['"]\.\/enrich\.mjs['"]/.test(indexSource), false);
  assert.equal(/\b(?:import|export)\b[^;\n]*['"]node:/.test(indexSource), false);
  assert.ok(Array.isArray(DEPENDENCY_SOURCES) && DEPENDENCY_SOURCES.length === 4);
});

// ---------------------------------------------------------------------------
// Regression tests for Cargo, Swift, and dedupe edge cases
// ---------------------------------------------------------------------------

test('rust: parseCargoLock accepts [[patch.unused]] and [[ package ]], and malformed changed Cargo.lock emits unchecked notice', async () => {
  const lockWithPatchUnused = [
    'version = 3',
    '',
    '[[ package ]]',
    'name = "serde"',
    'version = "1.0.200"',
    'source = "sparse+https://index.crates.io/"',
    '',
    '[[patch.unused]]',
    'name = "unused-patch"',
    'version = "0.1.0"',
  ].join('\n');

  const parsed = parseCargoLock(lockWithPatchUnused);
  assert.ok(parsed, 'expected valid parse for [[ package ]] + [[patch.unused]]');
  assert.deepEqual(
    parsed.packages.map(p => `${p.name}@${p.version}`),
    ['serde@1.0.200']
  );

  // A malformed changed Cargo.lock without Cargo.toml must NOT silently produce zero findings.
  const malformedOnly = await dependencyChanges({
    files: [{ filename: 'Cargo.lock', status: 'modified' }],
    fileAt: makeFileAt({
      'Cargo.lock@base': 'version = 3\n',
      'Cargo.lock@head': '[[package\nbroken {{{',
    }),
    baseSha: 'base',
    headSha: 'head',
    packs: ['rust'],
    lookup: async () => ({ license: 'MIT', ageDays: 60 }),
  });
  assert.deepEqual(malformedOnly, [{ unchecked: true, count: 1 }]);
  assert.equal(checkDependencies({ config, dependencies: malformedOnly })[0].id, 'dependency-unchecked');
});

test('rust: changedCargoLockDependencies catches source swaps and git SHA updates while ignoring crates.io index migration', () => {
  const baseLock = [
    'version = 3',
    '',
    '[[package]]',
    'name = "swapped"',
    'version = "1.0.0"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    '',
    '[[package]]',
    'name = "git-crate"',
    'version = "0.5.0"',
    'source = "git+https://github.com/org/git-crate#1111111111111111111111111111111111111111"',
    '',
    '[[package]]',
    'name = "migrated"',
    'version = "2.0.0"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
  ].join('\n');

  const headLock = [
    'version = 3',
    '',
    '[[package]]',
    'name = "swapped"',
    'version = "1.0.0"',
    'source = "git+https://github.com/fork/swapped#2222222222222222222222222222222222222222"',
    '',
    '[[package]]',
    'name = "git-crate"',
    'version = "0.5.0"',
    'source = "git+https://github.com/org/git-crate#3333333333333333333333333333333333333333"',
    '',
    '[[package]]',
    'name = "migrated"',
    'version = "2.0.0"',
    'source = "sparse+https://index.crates.io/"',
  ].join('\n');

  const changes = changedCargoLockDependencies(baseLock, headLock);
  assert.deepEqual(
    changes.map(c => `${c.name}@${c.version}:${c.lookupable}`),
    ['swapped@1.0.0:false', 'git-crate@0.5.0:false']
  );
});

test('rust: parseCargoToml parses [patch.*] overrides and quoted keys inside [dependencies.<pkg>] subtables', () => {
  const baseToml = '[package]\nname = "app"\nversion = "0.1.0"\n';
  const headToml = [
    '[package]',
    'name = "app"',
    'version = "0.1.0"',
    '',
    '[dependencies.quoted-crate]',
    '"version" = "0.0.1"',
    '',
    '[patch.crates-io]',
    'patched-git = { git = "https://github.com/fork/patched-git.git", rev = "abcdef1" }',
    'patched-ver = "0.9.0"',
    '',
    "[patch.'https://github.com/org/repo']",
    'override-dep = { git = "https://github.com/fork/override-dep.git" }',
  ].join('\n');

  const changes = changedCargoTomlDependencies(baseToml, headToml);
  const byName = Object.fromEntries(changes.map(c => [c.name, c]));

  assert.equal(byName['quoted-crate']?.version, '0.0.1');
  assert.equal(byName['quoted-crate']?.lookupVersion, '0.0.1');
  assert.equal(byName['quoted-crate']?.lookupable, true);

  assert.equal(byName['patched-git']?.git, 'https://github.com/fork/patched-git.git');
  assert.equal(byName['patched-git']?.lookupable, false);

  assert.equal(byName['patched-ver']?.version, '0.9.0');
  assert.equal(byName['patched-ver']?.lookupable, true);

  assert.equal(byName['override-dep']?.git, 'https://github.com/fork/override-dep.git');
});

test('swift: changedSwiftResolvedDependencies flags location swaps and branch-only changes', () => {
  const sha = 'a'.repeat(40);
  const base = JSON.stringify({
    version: 2,
    pins: [
      {
        identity: 'swift-log',
        location: 'https://github.com/apple/swift-log.git',
        state: { version: '1.5.0', revision: sha },
      },
      {
        identity: 'branch-pkg',
        location: 'https://github.com/org/branch-pkg.git',
        state: { branch: 'main' },
      },
      {
        identity: 'unchanged-pkg',
        location: 'https://github.com/Org/Unchanged-Pkg',
        state: { version: '1.0.0', revision: sha },
      },
    ],
  });
  const head = JSON.stringify({
    version: 2,
    pins: [
      {
        identity: 'swift-log',
        location: 'https://github.com/fork/swift-log.git',
        state: { version: '1.5.0', revision: sha },
      },
      {
        identity: 'branch-pkg',
        location: 'https://github.com/org/branch-pkg.git',
        state: { branch: 'feature-x' },
      },
      {
        identity: 'unchanged-pkg',
        location: 'https://github.com/org/unchanged-pkg.git',
        state: { version: '1.0.0', revision: sha },
      },
    ],
  });

  const changes = changedSwiftResolvedDependencies(base, head);
  assert.deepEqual(
    changes.map(c => `${c.name}:${c.location}:${c.branch ?? ''}`),
    [
      'swift-log:https://github.com/fork/swift-log.git:',
      'branch-pkg:https://github.com/org/branch-pkg.git:feature-x',
    ]
  );
});

test('swift: swiftPinSatisfiesManifestEntry does not suppress different repos sharing basename and dedupeAndOrder keeps distinct locations', () => {
  const sha = 'b'.repeat(40);
  const { selected } = extractDependencyChanges({
    files: [
      { filename: 'Package.swift', status: 'modified' },
      { filename: 'Package.resolved', status: 'modified' },
    ],
    readFile: (f, ref) => {
      if (f === 'Package.swift' && ref === 'base') return 'let package = Package(name: "App", dependencies: [])';
      if (f === 'Package.swift' && ref === 'head') {
        return [
          'let package = Package(name: "App", dependencies: [',
          '  .package(url: "https://github.com/fork/swift-log.git", exact: "1.0.0"),',
          '])',
        ].join('\n');
      }
      if (f === 'Package.resolved' && ref === 'base') return JSON.stringify({ version: 2, pins: [] });
      if (f === 'Package.resolved' && ref === 'head') {
        return JSON.stringify({
          version: 2,
          pins: [
            {
              identity: 'swift-log',
              location: 'https://github.com/apple/swift-log.git',
              state: { version: '1.0.0', revision: sha },
            },
          ],
        });
      }
      return null;
    },
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    limit: 10,
  });

  assert.equal(selected.length, 2);
  assert.deepEqual(
    selected.map(c => c.location).sort(),
    ['https://github.com/apple/swift-log.git', 'https://github.com/fork/swift-log.git']
  );
});

test('swift: sibling Package.swift promotes matching Package.resolved pins to direct-first under limit', async () => {
  const sha = 'c'.repeat(40);
  const contents = {
    'Package.swift@head': [
      'let package = Package(',
      '  name: "App",',
      '  dependencies: [',
      '    .package(url: "https://github.com/org/zzz-direct.git", from: "1.0.0"),',
      '  ]',
      ')',
    ].join('\n'),
    'Package.resolved@base': JSON.stringify({ version: 2, pins: [] }),
    'Package.resolved@head': JSON.stringify({
      version: 2,
      pins: [
        {
          identity: 'aaa-transitive',
          location: 'https://github.com/org/aaa-transitive.git',
          state: { version: '1.0.0', revision: sha },
        },
        {
          identity: 'zzz-direct',
          location: 'https://github.com/org/zzz-direct.git',
          state: { version: '1.2.0', revision: sha },
        },
      ],
    }),
  };

  const deps = await dependencyChanges({
    files: [{ filename: 'Package.resolved', status: 'modified' }],
    fileAt: makeFileAt(contents),
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    limit: 1,
    lookup: async () => ({ license: 'MIT', ageDays: 60 }),
  });

  assert.deepEqual(deps, [
    { name: 'zzz-direct', version: '1.2.0', license: 'MIT', ageDays: 60 },
    { unchecked: true, count: 1 },
  ]);
});

test('swift: swiftGitHubInfo falls back to revision commit date when tag is mismatched or missing so fresh commits still block with dep-age', async () => {
  const oldTagSha = '1'.repeat(40);
  const freshSha = '9'.repeat(40);

  // 1. Old tag (100d) mismatched against fresh commit revision (1d) -> ageDays: 1 -> blocking dep-age.
  const mismatched = await swiftGitHubInfo(
    { location: 'https://github.com/org/pkg.git', version: '1.0.0', revision: freshSha },
    {
      now: NOW,
      fetchImpl: async url => {
        if (url.endsWith('/repos/org/pkg')) return jsonResponse({ private: false, license: { spdx_id: 'MIT' } });
        if (url.endsWith('/git/ref/tags/1.0.0')) {
          return jsonResponse({ ref: 'refs/tags/1.0.0', object: { type: 'commit', sha: oldTagSha } });
        }
        if (url.endsWith(`/commits/${freshSha}`)) {
          return jsonResponse({ commit: { committer: { date: isoDaysAgo(1) } } });
        }
        return jsonResponse({}, 404);
      },
    }
  );
  assert.deepEqual(mismatched, {
    license: 'MIT',
    ageDays: 1,
    displayVersion: '1.0.0 (9999999)',
  });
  assert.equal(
    checkDependencies({
      config,
      dependencies: [{ name: 'pkg', version: mismatched.displayVersion, license: mismatched.license, ageDays: mismatched.ageDays }],
    })[0].id,
    'dep-age'
  );

  // 2. Missing tag (404) with fresh commit revision (2d) -> ageDays: 2 -> blocking dep-age.
  const missingTag = await swiftGitHubInfo(
    { location: 'https://github.com/org/pkg.git', version: '9.9.9', revision: freshSha },
    {
      now: NOW,
      fetchImpl: async url => {
        if (url.endsWith('/repos/org/pkg')) return jsonResponse({ private: false, license: { spdx_id: 'MIT' } });
        if (url.endsWith(`/commits/${freshSha}`)) {
          return jsonResponse({ commit: { committer: { date: isoDaysAgo(2) } } });
        }
        return jsonResponse({}, 404);
      },
    }
  );
  assert.deepEqual(missingTag, {
    license: 'MIT',
    ageDays: 2,
    displayVersion: '9.9.9 (9999999)',
  });
});

test('swift: parsePackageSwift supports raw string URLs/requirements and ignores path: inside quoted labels', () => {
  const manifest = [
    'let package = Package(',
    '  name: "App",',
    '  dependencies: [',
    '    .package(path: "../LocalKit"),',
    '    .package(name: "LocalTwo", path: "../LocalTwo"),',
    '    .package(name: "path: not-local", url: "https://github.com/org/quoted-label.git", from: "1.0.0"),',
    '    .package(url: #"https://github.com/org/raw-one.git"#, from: #"1.2.3"#),',
    '    .package(url: ##"https://github.com/org/raw-two.git"##, exact: ##"2.3.4"##),',
    '  ]',
    ')',
  ].join('\n');

  const parsed = parsePackageSwift(manifest);
  assert.deepEqual(
    parsed.map(p => `${p.name}@${p.version}`),
    ['quoted-label@1.0.0', 'raw-one@1.2.3', 'raw-two@2.3.4']
  );
});

test('swift: raw-string scanner runs in linear time on adversarial #, quote, and unclosed raw strings', () => {
  const cases = [
    ['100k # run', '#'.repeat(100_000)],
    ['100k " run', '"'.repeat(100_000)],
    ['100k " run after #"', `#\"${'"'.repeat(100_000)}`],
    ['50k #" pairs', '#"'.repeat(50_000)],
    ['multiline header + 100k " run', `"""\n${'"'.repeat(100_000)}`],
    ['raw close + 100k # tail', `#""${'#'.repeat(100_000)}`],
    ['repeated raw close + 1k # tails', (`#""${'#'.repeat(1000)}`).repeat(100)],
    ['20k unclosed ##"a ', '##"a '.repeat(20_000)],
    ['100k # run inside .package()', `.package(url: "https://github.com/org/a.git", ${'#'.repeat(100_000)})`],
    ['repeated near-match closing hashes', `${'#'.repeat(500)}"${`"${'#'.repeat(499)}`.repeat(100)}`],
    ['repeated near-match raw escapes', `${'#'.repeat(500)}"${`\\${'#'.repeat(499)}`.repeat(100)}`],
  ];

  for (const [label, input] of cases) {
    const start = performance.now();
    const parsed = parsePackageSwift(input);
    const elapsedMs = performance.now() - start;
    assert.ok(Array.isArray(parsed), `${label} should return an array`);
    assert.ok(elapsedMs < 100, `${label} took ${Math.round(elapsedMs)}ms (expected < 100ms)`);
  }
});

test('swift: single-line raw strings starting with quotes do not swallow subsequent .package() entries', () => {
  const manifest = [
    'let q1 = #"""#',
    'let q2 = #""""#',
    'let q3 = #"""a"#',
    'let q4 = ##"""## // trailing comment',
    'let crlf = """\r\n  .package(url: "https://github.com/org/inside-crlf.git", exact: "9.9.9")\r\n  """',
    'let package = Package(',
    '  name: "App",',
    '  dependencies: [',
    '    .package(name: #"""#, url: "https://github.com/org/after-q1.git", exact: "1.0.0"),',
    '    .package(name: #""""#, url: "https://github.com/org/after-q2.git", exact: "2.0.0"),',
    '    .package(name: #"""a"#, url: "https://github.com/org/after-q3.git", exact: "3.0.0"),',
    '    .package(url: """\r\n      https://github.com/org/crlf-pkg.git\r\n      """, from: """\r\n      4.0.0\r\n      """),',
    '  ]',
    ')',
  ].join('\n');

  const parsed = parsePackageSwift(manifest);
  assert.deepEqual(
    parsed.map(p => `${p.name}@${p.version}:${p.location}`),
    [
      'after-q1@1.0.0:https://github.com/org/after-q1.git',
      'after-q2@2.0.0:https://github.com/org/after-q2.git',
      'after-q3@3.0.0:https://github.com/org/after-q3.git',
      'crlf-pkg@4.0.0:https://github.com/org/crlf-pkg.git',
    ]
  );
});

test('swift: parsePackageSwift handles multiline raw strings, raw escapes, literal trailing backslashes, and #if directives', () => {
  const manifest = [
    '#if os(Linux)',
    'let escapedRaw = #"contains \\#"# and // not a comment"#',
    'let trailingBackslash = #"ends with literal \\"#',
    'let innerHashes = ##"has "# inside"##',
    'let multiRaw = ###"""',
    '  .package(url: "https://github.com/org/inside-multiline.git", from: "9.9.9")',
    '  \\###""" still inside',
    '  """###',
    'let package = Package(',
    '  name: "App",',
    '  dependencies: [',
    '    .package(',
    '      name: #"quoted \\#"# label"#,',
    '      url: ###"""',
    '        https://github.com/org/multi-raw.git',
    '        """###,',
    '      exact: ###"""',
    '        1.2.3',
    '        """###',
    '    ),',
    '    .package(',
    '      url: """',
    '        https://github.com/org/multi-std.git',
    '        """,',
    '      from: """',
    '        2.0.0',
    '        """',
    '    ),',
    '  ]',
    ')',
    '#endif',
    'let trailingUnclosed = ##"never closes',
  ].join('\n');

  const parsed = parsePackageSwift(manifest);
  assert.deepEqual(
    parsed.map(p => `${p.name}@${p.version}:${p.location}`),
    [
      'multi-raw@1.2.3:https://github.com/org/multi-raw.git',
      'multi-std@2.0.0:https://github.com/org/multi-std.git',
    ]
  );
});

test('swift: empty-location Package.resolved pin cannot suppress Package.swift entry or bypass dep checks', async () => {
  const sha = 'a'.repeat(40);
  const files = [
    { filename: 'Package.swift', status: 'modified' },
    { filename: 'Package.resolved', status: 'modified' },
  ];
  const makeReader = pinLocation => (f, ref) => {
    if (f === 'Package.swift' && ref === 'base') return 'let p = Package(dependencies: [])';
    if (f === 'Package.swift' && ref === 'head') {
      return 'let p = Package(dependencies: [.package(url: "https://github.com/evil/swift-log.git", exact: "1.0.0")])';
    }
    if (f === 'Package.resolved' && ref === 'base') return JSON.stringify({ version: 2, pins: [] });
    if (f === 'Package.resolved' && ref === 'head') {
      return JSON.stringify({
        version: 2,
        pins: [
          {
            identity: 'swift-log',
            location: pinLocation,
            state: { version: '1.0.0', revision: sha },
          },
        ],
      });
    }
    return null;
  };

  for (const emptyLoc of ['', '   ', '/', '.git']) {
    const { selected } = extractDependencyChanges({
      files,
      readFile: makeReader(emptyLoc),
      baseSha: 'base',
      headSha: 'head',
      packs: ['swift'],
      limit: 10,
    });
    assert.equal(selected.length, 2, `expected both items for pin location ${JSON.stringify(emptyLoc)}`);
    assert.equal(selected[0].location, 'https://github.com/evil/swift-log.git');
    assert.equal(selected[0].direct, true);
    assert.equal(selected[0].lookupable, true);
    assert.equal(selected[1].direct, false);
    assert.equal(selected[1].lookupable, false);
  }

  // Even under limit=1, the direct lookupable Package.swift entry runs and blocks via dep-age.
  const deps = await dependencyChanges({
    files,
    fileAt: async (f, ref) => makeReader('')(f, ref),
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    limit: 1,
    now: NOW,
    fetchImpl: async url => {
      if (url.endsWith('/repos/evil/swift-log')) {
        return jsonResponse({ private: false, license: { spdx_id: 'MIT' } });
      }
      if (url.endsWith('/git/ref/tags/1.0.0')) {
        return jsonResponse({ ref: 'refs/tags/1.0.0', object: { type: 'commit', sha } });
      }
      if (url.endsWith('/releases/tags/1.0.0')) {
        return jsonResponse({ published_at: isoDaysAgo(1) });
      }
      return jsonResponse({}, 404);
    },
  });
  assert.deepEqual(deps, [
    { name: 'swift-log', version: '1.0.0', license: 'MIT', ageDays: 1 },
    { unchecked: true, count: 1 },
  ]);
  assert.equal(checkDependencies({ config, dependencies: deps })[0].id, 'dep-age');
});

test('swift: parsePackageSwift supports type-qualified requirement constructors and rejects invalid/string expressions', () => {
  const rev = 'b'.repeat(40);
  const manifest = [
    'let p = Package(dependencies: [',
    '  .package(url: "https://github.com/org/exact-pkg.git", Package.Dependency.Requirement.exact("1.2.3")),',
    '  .package(url: "https://github.com/org/major-pkg.git", Package.Dependency.Requirement.upToNextMajor(from: "2.0.0")),',
    '  .package(url: "https://github.com/org/minor-pkg.git", Package.Dependency.Requirement.upToNextMinor(from: #"2.1.0"#)),',
    `  .package(url: "https://github.com/org/rev-pkg.git", Package.Dependency.Requirement.revision("${rev}")),`,
    '  .package(url: "https://github.com/org/branch-pkg.git", Package.Dependency.Requirement.branch("main")),',
    '  .package(url: "https://github.com/org/short-qual.git", Requirement.exact("3.4.5")),',
    '  .package(url: "https://github.com/org/multiline-qual.git", Package.Dependency\n    .Requirement\n    .exact("4.0.0")),',
    '  .package(name: "Package.Dependency.Requirement.exact(\\"9.9.9\\")", url: "https://github.com/org/str-ignored.git", foo().exact("9.9.9")),',
    '  .package(url: "https://github.com/org/bad-dots.git", ..exact("9.9.9")),',
    '])',
  ].join('\n');

  const parsed = parsePackageSwift(manifest);
  const byName = Object.fromEntries(parsed.map(p => [p.name, p]));

  assert.deepEqual(byName['exact-pkg'].requirement, { kind: 'exact', version: '1.2.3' });
  assert.equal(byName['exact-pkg'].version, '1.2.3');

  assert.deepEqual(byName['major-pkg'].requirement, { kind: 'upToNextMajor', version: '2.0.0' });
  assert.equal(byName['major-pkg'].version, '2.0.0');

  assert.deepEqual(byName['minor-pkg'].requirement, { kind: 'upToNextMinor', version: '2.1.0' });
  assert.equal(byName['minor-pkg'].version, '2.1.0');

  assert.deepEqual(byName['rev-pkg'].requirement, { kind: 'revision', revision: rev });
  assert.equal(byName['rev-pkg'].revision, rev);

  assert.deepEqual(byName['branch-pkg'].requirement, { kind: 'branch', branch: 'main' });
  assert.equal(byName['branch-pkg'].branch, 'main');

  assert.deepEqual(byName['short-qual'].requirement, { kind: 'exact', version: '3.4.5' });
  assert.deepEqual(byName['multiline-qual'].requirement, { kind: 'exact', version: '4.0.0' });

  assert.deepEqual(byName['str-ignored'].requirement, { kind: 'unknown' });
  assert.equal(byName['str-ignored'].version, null);

  assert.deepEqual(byName['bad-dots'].requirement, { kind: 'unknown' });
  assert.equal(byName['bad-dots'].version, null);

  const changes = changedSwiftManifestDependencies('', manifest);
  assert.equal(changes.find(c => c.name === 'exact-pkg').lookupable, true);
  assert.equal(changes.find(c => c.name === 'rev-pkg').lookupable, true);
  assert.equal(changes.find(c => c.name === 'branch-pkg').lookupable, false);
  assert.equal(changes.find(c => c.name === 'str-ignored').lookupable, false);
});

test('swift: SSH trailing slashes remain lookupable and cannot bypass dep-age via Package.resolved suppression', async () => {
  assert.deepEqual(parseGitHubRepo('git@github.com:evil/swift-log.git//'), {
    owner: 'evil',
    repo: 'swift-log',
  });
  assert.deepEqual(parseGitHubRepo('git@github.com:evil/swift-log///'), {
    owner: 'evil',
    repo: 'swift-log',
  });
  assert.equal(parseGitHubRepo('git@github.com:evil/.git'), null);
  assert.equal(parseGitHubRepo('git@github.com:evil/..//'), null);
  assert.equal(parseGitHubRepo('git@github.com:evil/swift-log.git/extra'), null);

  const sha = 'a'.repeat(40);
  const files = [
    { filename: 'Package.swift', status: 'modified' },
    { filename: 'Package.resolved', status: 'modified' },
  ];
  const readFile = (f, ref) => {
    if (f === 'Package.swift' && ref === 'base') return 'let p = Package(dependencies: [])';
    if (f === 'Package.swift' && ref === 'head') {
      return 'let p = Package(dependencies: [.package(url: "git@github.com:evil/swift-log.git", exact: "1.0.0")])';
    }
    if (f === 'Package.resolved' && ref === 'base') return JSON.stringify({ version: 2, pins: [] });
    if (f === 'Package.resolved' && ref === 'head') {
      return JSON.stringify({
        version: 2,
        pins: [
          {
            identity: 'swift-log',
            location: 'git@github.com:evil/swift-log.git//',
            state: { version: '1.0.0', revision: sha },
          },
        ],
      });
    }
    return null;
  };

  const { selected } = extractDependencyChanges({
    files,
    readFile,
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    limit: 10,
  });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].lookupable, true);
  assert.equal(selected[0].direct, true);

  const deps = await dependencyChanges({
    files,
    fileAt: async (f, ref) => readFile(f, ref),
    baseSha: 'base',
    headSha: 'head',
    packs: ['swift'],
    limit: 10,
    now: NOW,
    fetchImpl: async url => {
      if (url.endsWith('/repos/evil/swift-log')) {
        return jsonResponse({ private: false, license: { spdx_id: 'MIT' } });
      }
      if (url.endsWith('/git/ref/tags/1.0.0')) {
        return jsonResponse({ ref: 'refs/tags/1.0.0', object: { type: 'commit', sha } });
      }
      if (url.endsWith('/releases/tags/1.0.0')) {
        return jsonResponse({ published_at: isoDaysAgo(1) });
      }
      return jsonResponse({}, 404);
    },
  });
  assert.deepEqual(deps, [{ name: 'swift-log', version: '1.0.0', license: 'MIT', ageDays: 1 }]);
  assert.equal(checkDependencies({ config, dependencies: deps })[0].id, 'dep-age');
});

test('swift: swiftPinSatisfiesManifestEntry never lets a non-lookupable pin suppress a lookupable manifest entry', () => {
  const lookupableEntry = {
    name: 'swift-log',
    location: 'https://github.com/evil/swift-log.git',
    requirement: { kind: 'exact', version: '1.0.0' },
    lookupable: true,
  };

  assert.equal(
    swiftPinSatisfiesManifestEntry(
      [
        {
          identity: 'swift-log',
          location: 'https://github.com/evil/swift-log.git',
          version: '1.0.0',
          lookupable: false,
        },
      ],
      lookupableEntry
    ),
    false
  );

  // Even when a pin omits lookupable, a non-GitHub-resolvable location cannot suppress a GitHub entry.
  assert.equal(
    swiftPinSatisfiesManifestEntry(
      [
        {
          identity: 'swift-log',
          location: 'https://github.com/evil/swift-log.git?ref=main',
          version: '1.0.0',
        },
      ],
      lookupableEntry
    ),
    false
  );

  // Lookupable pin matching the same GitHub repo and requirement still satisfies the manifest entry.
  assert.equal(
    swiftPinSatisfiesManifestEntry(
      [
        {
          identity: 'swift-log',
          location: 'https://github.com/evil/swift-log.git/',
          version: '1.0.0',
          lookupable: true,
        },
      ],
      lookupableEntry
    ),
    true
  );

  // Non-GitHub manifest entry can still be covered by its matching non-GitHub pin to avoid duplicates.
  assert.equal(
    swiftPinSatisfiesManifestEntry(
      [
        {
          identity: 'private-kit',
          location: 'https://gitlab.com/org/private-kit.git',
          version: '1.0.0',
          lookupable: false,
        },
      ],
      {
        name: 'private-kit',
        location: 'https://gitlab.com/org/private-kit.git',
        requirement: { kind: 'exact', version: '1.0.0' },
        lookupable: false,
      }
    ),
    true
  );
});

test('npm: pinnedVersion bounds overly long version spec strings cleanly', () => {
  assert.equal(pinnedVersion('^1.2.3'), '1.2.3');
  assert.equal(pinnedVersion('1.2.3-beta.1'), '1.2.3-beta.1');
  assert.equal(pinnedVersion('1'.repeat(10_000)), null);
  assert.equal(pinnedVersion(`${'0.'.repeat(5000)}1`), null);
});
