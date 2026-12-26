import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
import { formatReviewOutput, runReviewCli, shouldFailReview } from '../src/cli-review.mjs';
import {
  DEFAULT_FALLBACK_URI,
  formatSarif,
  normalizeSarifUri,
  SARIF_SCHEMA_URI,
  SARIF_VERSION,
  SEVERITY_TO_SARIF_LEVEL,
} from '../src/lib/sarif.mjs';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

function cleanGitEnv() {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

function makeMockSource(dir, files) {
  return {
    root: dir,
    mode: 'working-tree',
    async pullFiles() {
      return files;
    },
    async tree() {
      return files.map(f => f.filename);
    },
    async fileAt() {
      return null;
    },
    async repository() {
      return { default_branch: 'main' };
    },
  };
}

test('formatSarif produces a valid SARIF 2.1.0 envelope and handles empty inputs', () => {
  assert.equal(SARIF_SCHEMA_URI, 'https://json.schemastore.org/sarif-2.1.0.json');
  assert.equal(SARIF_VERSION, '2.1.0');
  assert.deepEqual(SEVERITY_TO_SARIF_LEVEL, {
    blocking: 'error',
    maintainer: 'warning',
    suggestion: 'note',
  });

  for (const input of [{ findings: [] }, {}, null, undefined, []]) {
    const sarif = formatSarif(input);
    assert.equal(sarif.$schema, SARIF_SCHEMA_URI);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs.length, 1);
    const [run] = sarif.runs;
    assert.equal(run.tool.driver.name, 'Centinela');
    assert.equal(run.tool.driver.informationUri, 'https://github.com/centinela-dev/centinela');
    assert.equal('version' in run.tool.driver, false, 'version omitted when not supplied');
    assert.deepEqual(run.tool.driver.rules, []);
    assert.deepEqual(run.results, []);
  }

  const withVersion = formatSarif({ findings: [] }, { toolVersion: '1.16.2' });
  assert.equal(withVersion.runs[0].tool.driver.version, '1.16.2');

  const withBlankVersion = formatSarif({ findings: [] }, { toolVersion: '   ' });
  assert.equal('version' in withBlankVersion.runs[0].tool.driver, false);
});

test('normalizeSarifUri normalizes valid repo-relative paths and rejects unsafe inputs', () => {
  assert.equal(normalizeSarifUri('src/lib/foo.ts'), 'src/lib/foo.ts');
  assert.equal(normalizeSarifUri('./src/foo.ts'), 'src/foo.ts');
  assert.equal(normalizeSarifUri('././src//a/./b.ts'), 'src/a/b.ts');
  assert.equal(
    normalizeSarifUri('app/[id]/my file#1?v=2%ok.tsx'),
    'app/%5Bid%5D/my%20file%231%3Fv%3D2%25ok.tsx'
  );
  assert.equal(normalizeSarifUri('general/notes.md'), 'general/notes.md');
  assert.equal(normalizeSarifUri('  src/foo.ts  '), 'src/foo.ts');
  assert.equal(normalizeSarifUri('src/🚀.ts'), 'src/%F0%9F%9A%80.ts');

  const rejected = [
    null,
    undefined,
    123,
    '',
    '   ',
    '.',
    '  .  ',
    './',
    './.',
    'general',
    '  general  ',
    '../secret.txt',
    ' ../escape.json',
    '  ../escape.json  ',
    'a/../b.ts',
    'a/b/..',
    'a/b/.. ',
    '..',
    '/etc/passwd',
    ' /etc/passwd',
    '/src/foo.ts',
    '//server/share/a.ts',
    'src\\lib\\foo.ts',
    '..\\secret.txt',
    '\\\\server\\share\\a.ts',
    'C:\\repo\\a.ts',
    'C:/repo/a.ts',
    'C:a.ts',
    'file:///etc/passwd',
    'https://example.com/a.ts',
    'a\0b.ts',
    'a\nb.ts',
    'a\rb.ts',
    'a\tb.ts',
    'a\x1bb.ts',
    'a\x7fb.ts',
    'src/\uD800.ts',
    'src/\uDC00.ts',
    'src/\uDC00\uD800.ts',
  ];
  for (const bad of rejected) {
    assert.equal(normalizeSarifUri(bad), null, `expected rejected URI for ${JSON.stringify(bad)}`);
  }
});

test('formatSarif maps severities, deduplicates rules, escalates rule level, and preserves ruleIndex parity', () => {
  const sarif = formatSarif({
    findings: [
      {
        id: 'custom-rule',
        category: 'custom-rule',
        severity: 'suggestion',
        file: 'src/a.ts',
        line: 4,
        title: 'custom-rule',
        detail: 'Low-priority match.',
        source: 'deterministic',
      },
      {
        id: 'custom-rule',
        category: 'custom-rule',
        severity: 'blocking',
        file: 'src/b.ts',
        line: 8,
        title: 'custom-rule',
        detail: 'High-priority match.',
        source: 'deterministic',
      },
      {
        id: 'custom-rule',
        category: 'custom-rule',
        severity: 'maintainer',
        file: 'src/c.ts',
        line: 12,
        title: 'custom-rule',
        detail: 'Medium-priority match.',
        source: 'deterministic',
      },
      {
        id: 'unknown-sev-rule',
        category: 'unknown-sev-rule',
        severity: 'unexpected',
        file: 'src/d.ts',
        line: 1,
        title: 'Custom rule title',
        detail: 'Fallback note severity.',
        source: 'deterministic',
      },
    ],
  });

  const { rules } = sarif.runs[0].tool.driver;
  const { results } = sarif.runs[0];

  assert.equal(rules.length, 2);
  assert.equal(rules[0].id, 'custom-rule');
  assert.equal(rules[0].shortDescription.text, 'Centinela rule: custom-rule');
  assert.equal(rules[0].defaultConfiguration.level, 'error', 'rule level escalates and never downgrades');
  assert.equal(rules[1].id, 'unknown-sev-rule');
  assert.equal(rules[1].shortDescription.text, 'Custom rule title');
  assert.equal(rules[1].defaultConfiguration.level, 'note');

  assert.equal(results.length, 4);
  assert.deepEqual(
    results.map(r => [r.ruleId, r.ruleIndex, r.level]),
    [
      ['custom-rule', 0, 'note'],
      ['custom-rule', 0, 'error'],
      ['custom-rule', 0, 'warning'],
      ['unknown-sev-rule', 1, 'note'],
    ]
  );
  for (const r of results) {
    assert.equal(rules[r.ruleIndex].id, r.ruleId);
  }
});

test('formatSarif builds valid SARIF 2.1.0 locations and positive line regions', () => {
  assert.equal(DEFAULT_FALLBACK_URI, '.github/centinela.json');

  const sarif = formatSarif({
    findings: [
      { id: 'size', severity: 'maintainer', file: null, line: null, title: 'size', detail: 'PR is large.' },
      { id: 'bad-path', severity: 'blocking', file: '../etc/passwd', line: 3, title: 'bad-path', detail: 'Unsafe.' },
      { id: 'file-only', severity: 'suggestion', file: 'src/no-line.ts', line: null, title: 'file-only', detail: 'No line.' },
      { id: 'single-det', severity: 'blocking', file: 'src/single.ts', line: 12, title: 'single-det', detail: 'Line 12.' },
      {
        source: 'ai',
        category: 'correctness',
        severity: 'maintainer',
        file: 'src/ai-single.ts',
        startLine: 0,
        line: 14,
        title: 'Null dereference',
        detail: 'Guard user before access.',
      },
      {
        source: 'ai',
        category: 'correctness',
        severity: 'maintainer',
        file: 'src/ai-same.ts',
        startLine: 14,
        line: 14,
        title: 'Same start and end',
        detail: 'Single line range.',
      },
      {
        source: 'ai',
        category: 'memory',
        severity: 'maintainer',
        file: 'src/ai-range.ts',
        startLine: 10,
        line: 15,
        title: 'Leaked listener',
        detail: 'Remove listener on unmount.',
      },
      {
        source: 'ai',
        category: 'hack',
        severity: 'suggestion',
        file: 'src/inverted.ts',
        startLine: 20,
        line: 10,
        title: 'Inverted range',
        detail: 'Falls back to line.',
      },
      {
        id: 'neg-lines',
        severity: 'suggestion',
        file: 'src/neg.ts',
        startLine: -3,
        line: 0,
        title: 'neg-lines',
        detail: 'Invalid line numbers omitted.',
      },
      {
        id: 'start-only',
        severity: 'suggestion',
        file: 'src/start-only.ts',
        startLine: 7,
        line: 0,
        title: 'start-only',
        detail: 'Uses positive startLine.',
      },
    ],
  });

  const byMsg = Object.fromEntries(sarif.runs[0].results.map(r => [r.message.text, r]));

  // Without result.files, locationless/unsafe-path findings fall back to DEFAULT_FALLBACK_URI without region.
  assert.deepEqual(byMsg['PR is large.'].locations, [
    { physicalLocation: { artifactLocation: { uri: DEFAULT_FALLBACK_URI } } },
  ]);
  assert.equal(byMsg['PR is large.'].properties.locationFallback, true);
  assert.deepEqual(byMsg['Unsafe.'].locations, [
    { physicalLocation: { artifactLocation: { uri: DEFAULT_FALLBACK_URI } } },
  ]);
  assert.equal(byMsg['Unsafe.'].properties.locationFallback, true);

  assert.deepEqual(byMsg['No line.'].locations, [
    { physicalLocation: { artifactLocation: { uri: 'src/no-line.ts' } } },
  ]);
  assert.equal('locationFallback' in (byMsg['No line.'].properties ?? {}), false);
  assert.deepEqual(byMsg['Line 12.'].locations, [
    { physicalLocation: { artifactLocation: { uri: 'src/single.ts' }, region: { startLine: 12 } } },
  ]);
  assert.deepEqual(byMsg['Null dereference: Guard user before access.'].locations, [
    { physicalLocation: { artifactLocation: { uri: 'src/ai-single.ts' }, region: { startLine: 14 } } },
  ]);
  assert.deepEqual(byMsg['Same start and end: Single line range.'].locations, [
    { physicalLocation: { artifactLocation: { uri: 'src/ai-same.ts' }, region: { startLine: 14 } } },
  ]);
  assert.deepEqual(byMsg['Leaked listener: Remove listener on unmount.'].locations, [
    {
      physicalLocation: {
        artifactLocation: { uri: 'src/ai-range.ts' },
        region: { startLine: 10, endLine: 15 },
      },
    },
  ]);
  assert.deepEqual(byMsg['Inverted range: Falls back to line.'].locations, [
    { physicalLocation: { artifactLocation: { uri: 'src/inverted.ts' }, region: { startLine: 10 } } },
  ]);
  assert.deepEqual(byMsg['Invalid line numbers omitted.'].locations, [
    { physicalLocation: { artifactLocation: { uri: 'src/neg.ts' } } },
  ]);
  assert.deepEqual(byMsg['Uses positive startLine.'].locations, [
    { physicalLocation: { artifactLocation: { uri: 'src/start-only.ts' }, region: { startLine: 7 } } },
  ]);
});

test('formatSarif anchors repo-level findings to the most relevant changed or manifest file for Code Scanning', () => {
  const sarif = formatSarif({
    files: [
      'README.md',
      { filename: 'packages/app/package.json' },
      'migrations/001_init.sql',
      'dist/bundle.min.js',
    ],
    findings: [
      {
        id: 'sensitive-paths',
        severity: 'maintainer',
        file: null,
        files: ['../unsafe.sql', 'migrations/001_init.sql'],
        title: 'sensitive-paths',
        detail: 'Sensitive path modified.',
        source: 'deterministic',
      },
      {
        id: 'incomplete-diff',
        severity: 'maintainer',
        file: null,
        params: { files: [10, 20], unread: ['dist/bundle.min.js'] },
        title: 'incomplete-diff',
        detail: 'Unread file in diff.',
        source: 'deterministic',
      },
      {
        id: 'dependency',
        severity: 'maintainer',
        file: null,
        title: 'dependency',
        detail: 'New dependency added.',
        source: 'deterministic',
      },
      {
        id: 'dep-license',
        severity: 'blocking',
        file: null,
        title: 'dep-license',
        detail: 'Blocked license.',
        source: 'deterministic',
      },
      {
        id: 'dep-age',
        severity: 'blocking',
        file: null,
        title: 'dep-age',
        detail: 'Package too new.',
        source: 'deterministic',
      },
      {
        id: 'size',
        severity: 'suggestion',
        file: null,
        title: 'size',
        detail: 'Large change.',
        source: 'deterministic',
      },
    ],
  });

  const byRule = Object.fromEntries(sarif.runs[0].results.map(r => [r.ruleId, r]));
  assert.equal(
    byRule['sensitive-paths'].locations[0].physicalLocation.artifactLocation.uri,
    'migrations/001_init.sql'
  );
  assert.equal(
    byRule['incomplete-diff'].locations[0].physicalLocation.artifactLocation.uri,
    'dist/bundle.min.js'
  );
  assert.equal(
    byRule.dependency.locations[0].physicalLocation.artifactLocation.uri,
    'packages/app/package.json'
  );
  assert.equal(
    byRule['dep-license'].locations[0].physicalLocation.artifactLocation.uri,
    'packages/app/package.json'
  );
  assert.equal(
    byRule['dep-age'].locations[0].physicalLocation.artifactLocation.uri,
    'packages/app/package.json'
  );
  assert.equal(byRule.size.locations[0].physicalLocation.artifactLocation.uri, 'README.md');

  for (const r of sarif.runs[0].results) {
    const uri = r.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
    assert.ok(typeof uri === 'string' && uri.length > 0, `missing URI for ${r.ruleId}`);
    assert.equal(uri.startsWith('/'), false);
    assert.equal(uri.includes('..'), false);
    assert.equal('region' in r.locations[0].physicalLocation, false);
    assert.equal(r.properties.locationFallback, true);
  }

  // Prefer root package.json over nested package.json for dependency rules.
  const rootManifestSarif = formatSarif({
    files: ['packages/app/package.json', 'package.json'],
    findings: [{ id: 'dependency', severity: 'maintainer', file: null, detail: 'Added dep.' }],
  });
  assert.equal(
    rootManifestSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    'package.json'
  );

  // Custom fallbackUri is honored when safe and ignored when unsafe.
  const customFallback = formatSarif(
    { findings: [{ id: 'size', severity: 'suggestion', file: null, detail: 'Large.' }] },
    { fallbackUri: 'docs/manifest.json' }
  );
  assert.equal(
    customFallback.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    'docs/manifest.json'
  );

  const unsafeFallback = formatSarif(
    { findings: [{ id: 'size', severity: 'suggestion', file: null, detail: 'Large.' }] },
    { fallbackUri: '../escape.json' }
  );
  assert.equal(
    unsafeFallback.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    DEFAULT_FALLBACK_URI
  );

  // Lone surrogates in finding paths, result.files, and fallbackUri never throw URIError.
  const surrogateSarif = formatSarif(
    {
      files: ['src/\uD800.ts', 'src/valid.ts'],
      findings: [
        {
          id: 'bad-surrogate',
          severity: 'maintainer',
          file: 'src/\uD800.ts',
          files: ['src/\uDC00.ts'],
          detail: 'Malformed path falls back.',
        },
      ],
    },
    { fallbackUri: 'src/\uD800.ts' }
  );
  assert.equal(
    surrogateSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    'src/valid.ts'
  );
  assert.equal(surrogateSarif.runs[0].results[0].properties.locationFallback, true);

  const surrogateFallbackOnly = formatSarif(
    { findings: [{ id: 'size', severity: 'suggestion', file: null, detail: 'Large.' }] },
    { fallbackUri: 'src/\uD800.ts' }
  );
  assert.equal(
    surrogateFallbackOnly.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    DEFAULT_FALLBACK_URI
  );
});

test('formatSarif skips removed files when anchoring repo-level and dependency findings', () => {
  // Repro: removed root package.json alongside modified nested package.json.
  const removedRootManifest = formatSarif({
    files: [
      { filename: 'package.json', status: 'removed' },
      { filename: 'packages/app/package.json', status: 'modified' },
    ],
    findings: [
      { id: 'dependency', severity: 'maintainer', file: null, detail: 'Added dep' },
      { id: 'size', severity: 'suggestion', file: null, detail: 'Large PR' },
    ],
  });
  const byRule = Object.fromEntries(removedRootManifest.runs[0].results.map(r => [r.ruleId, r]));
  assert.equal(
    byRule.dependency.locations[0].physicalLocation.artifactLocation.uri,
    'packages/app/package.json'
  );
  assert.equal(
    byRule.size.locations[0].physicalLocation.artifactLocation.uri,
    'packages/app/package.json'
  );

  // Removed root package.json with no other manifest -> never anchors dependency alert to removed manifest.
  const removedManifestOnly = formatSarif({
    files: [
      { filename: 'package.json', status: 'removed' },
      { filename: 'src/index.ts', status: 'modified' },
    ],
    findings: [{ id: 'dep-license', severity: 'blocking', file: null, detail: 'Blocked license' }],
  });
  assert.equal(
    removedManifestOnly.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    'src/index.ts'
  );

  // Sensitive-paths skips removed candidate in favor of non-removed candidate.
  const mixedSensitive = formatSarif({
    files: [
      { filename: 'migrations/001_old.sql', status: 'removed' },
      { filename: 'migrations/002_new.sql', status: 'modified' },
    ],
    findings: [
      {
        id: 'sensitive-paths',
        severity: 'maintainer',
        file: null,
        files: ['migrations/001_old.sql', 'migrations/002_new.sql'],
        detail: 'Sensitive paths touched.',
      },
    ],
  });
  assert.equal(
    mixedSensitive.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    'migrations/002_new.sql'
  );

  // Pure-deletion diff falls back to DEFAULT_FALLBACK_URI instead of a deleted file.
  const allRemoved = formatSarif({
    files: [
      { filename: 'package.json', status: 'removed' },
      { filename: 'old.ts', status: 'removed' },
    ],
    findings: [
      { id: 'dependency', severity: 'maintainer', file: null, detail: 'Added dep' },
      { id: 'size', severity: 'suggestion', file: null, detail: 'Large PR' },
    ],
  });
  for (const r of allRemoved.runs[0].results) {
    assert.equal(r.locations[0].physicalLocation.artifactLocation.uri, DEFAULT_FALLBACK_URI);
  }
});

test('formatSarif namespaces AI findings without colliding with deterministic rule IDs', () => {
  const sarif = formatSarif({
    findings: [
      {
        id: 'security',
        category: 'security',
        severity: 'blocking',
        file: 'src/a.ts',
        line: 2,
        title: 'security',
        detail: 'Deterministic security rule.',
        source: 'deterministic',
      },
      {
        category: 'security',
        severity: 'maintainer',
        file: 'src/a.ts',
        startLine: 5,
        line: 8,
        title: 'SQL injection',
        detail: 'Use parameterized queries.',
        suggestion: '',
        source: 'ai',
      },
    ],
  });

  const { rules } = sarif.runs[0].tool.driver;
  const { results } = sarif.runs[0];
  assert.deepEqual(
    rules.map(r => [r.id, r.shortDescription.text, r.defaultConfiguration.level]),
    [
      ['security', 'Centinela rule: security', 'error'],
      ['ai/security', 'Centinela AI review (security)', 'warning'],
    ]
  );
  assert.equal(results[0].properties.source, 'deterministic');
  assert.equal(results[1].ruleId, 'ai/security');
  assert.equal(results[1].ruleIndex, 1);
  assert.equal(results[1].message.text, 'SQL injection: Use parameterized queries.');
  assert.equal(results[1].properties.source, 'ai');
});

test('src/lib/sarif.mjs stays runtime-agnostic for WinterCG / Cloudflare Workers', async () => {
  const src = await readFile(new URL('../src/lib/sarif.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]node:/);
  assert.doesNotMatch(src, /\bprocess\./);
  assert.doesNotMatch(src, /\bGITHUB_/);
});

test('shouldFailReview enforces blocking, maintainer, and none thresholds', () => {
  const blocking = [{ severity: 'blocking' }];
  const maintainer = [{ severity: 'maintainer' }];
  const suggestion = [{ severity: 'suggestion' }];

  assert.equal(shouldFailReview(blocking, 'blocking'), true);
  assert.equal(shouldFailReview(maintainer, 'blocking'), false);
  assert.equal(shouldFailReview(suggestion, 'blocking'), false);
  assert.equal(shouldFailReview([], 'blocking'), false);

  assert.equal(shouldFailReview(blocking, 'maintainer'), true);
  assert.equal(shouldFailReview(maintainer, 'maintainer'), true);
  assert.equal(shouldFailReview(suggestion, 'maintainer'), false);
  assert.equal(shouldFailReview([], 'maintainer'), false);

  assert.equal(shouldFailReview(blocking, 'none'), false);
  assert.equal(shouldFailReview(maintainer, 'none'), false);
  assert.equal(shouldFailReview(suggestion, 'none'), false);

  assert.throws(() => shouldFailReview(blocking, 'warning'), /invalid --fail-on/);
});

test('centinela review CLI supports --format sarif, --fail-on, and pure stdout', async () => {
  const repoDir = await mkdtemp(path.join(tmpdir(), 'centinela-sarif-cli-'));
  try {
    const git = args =>
      execFileSync('git', args, {
        cwd: repoDir,
        encoding: 'utf8',
        env: cleanGitEnv(),
      });
    git(['init', '-b', 'main']);
    await writeFile(path.join(repoDir, 'app.ts'), 'export const ok = 1;\n');
    git(['add', '.']);
    git(['commit', '-m', 'chore: init']);

    const configPath = path.join(repoDir, 'centinela-test.json');
    await writeFile(
      configPath,
      JSON.stringify({
        language: { typos: false },
        rules: {
          custom: [
            { id: 'no-blocker', severity: 'blocking', pattern: 'BLOCK_MARKER', message: 'Remove BLOCK_MARKER.' },
            { id: 'no-warn', severity: 'maintainer', pattern: 'WARN_MARKER', message: 'Check WARN_MARKER.' },
            { id: 'no-hint', severity: 'suggestion', pattern: 'HINT_MARKER', message: 'Consider HINT_MARKER.' },
          ],
        },
      })
    );

    // 1. Clean repo (0 changed files) -> valid empty SARIF 2.1.0, exit 0.
    const emptyOut = [];
    const emptyCode = await runReviewCli(
      ['--dir', repoDir, '--staged', '--format', 'sarif', '--config', configPath],
      line => emptyOut.push(line),
      { env: {} }
    );
    assert.equal(emptyCode, 0);
    const emptySarif = JSON.parse(emptyOut.join('\n'));
    assert.equal(emptySarif.$schema, SARIF_SCHEMA_URI);
    assert.equal(emptySarif.version, '2.1.0');
    assert.equal(emptySarif.runs[0].tool.driver.version, pkg.version);
    assert.deepEqual(emptySarif.runs[0].tool.driver.rules, []);
    assert.deepEqual(emptySarif.runs[0].results, []);

    // 2. Blocking + maintainer findings on a real staged diff.
    await writeFile(path.join(repoDir, 'app.ts'), 'export const a = "BLOCK_MARKER";\nexport const b = "WARN_MARKER";\n');
    git(['add', 'app.ts']);

    const sarifOut = [];
    const blockingCode = await runReviewCli(
      ['--dir', repoDir, '--staged', '--format', 'sarif', '--config', configPath],
      line => sarifOut.push(line),
      { env: {} }
    );
    assert.equal(blockingCode, 1);
    const parsed = JSON.parse(sarifOut.join('\n'));
    assert.equal(parsed.runs[0].tool.driver.version, pkg.version);
    assert.equal(parsed.runs[0].results.length, 2);
    assert.deepEqual(
      parsed.runs[0].results.map(r => [r.ruleId, r.level, r.locations[0].physicalLocation.artifactLocation.uri, r.locations[0].physicalLocation.region.startLine]),
      [
        ['no-blocker', 'error', 'app.ts', 1],
        ['no-warn', 'warning', 'app.ts', 2],
      ]
    );

    // 3. --fail-on none and --no-fail both exit 0 on blocking findings.
    assert.equal(
      await runReviewCli(
        ['--dir', repoDir, '--staged', '--format', 'sarif', '--fail-on', 'none', '--config', configPath],
        () => {},
        { env: {} }
      ),
      0
    );
    assert.equal(
      await runReviewCli(
        ['--dir', repoDir, '--staged', '--format', 'sarif', '--no-fail', '--config', configPath],
        () => {},
        { env: {} }
      ),
      0
    );

    // 4. Maintainer-only finding: blocking passes (0), maintainer fails (1), none passes (0).
    const maintSource = makeMockSource(repoDir, [
      { filename: 'app.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,0 +1,1 @@\n+const w = "WARN_MARKER";' },
    ]);
    assert.equal(
      await runReviewCli(
        ['--dir', repoDir, '--format', 'sarif', '--fail-on', 'blocking', '--config', configPath],
        () => {},
        { env: {}, source: maintSource }
      ),
      0
    );
    assert.equal(
      await runReviewCli(
        ['--dir', repoDir, '--format', 'sarif', '--fail-on', 'maintainer', '--config', configPath],
        () => {},
        { env: {}, source: maintSource }
      ),
      1
    );
    assert.equal(
      await runReviewCli(
        ['--dir', repoDir, '--format', 'sarif', '--fail-on', 'none', '--config', configPath],
        () => {},
        { env: {}, source: maintSource }
      ),
      0
    );

    // 5. Suggestion-only finding: even --fail-on maintainer exits 0.
    const hintSource = makeMockSource(repoDir, [
      { filename: 'app.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,0 +1,1 @@\n+const h = "HINT_MARKER";' },
    ]);
    assert.equal(
      await runReviewCli(
        ['--dir', repoDir, '--format', 'sarif', '--fail-on', 'maintainer', '--config', configPath],
        () => {},
        { env: {}, source: hintSource }
      ),
      0
    );

    // 6. Warnings go to warn (stderr), keeping SARIF stdout strictly valid JSON.
    const warnConfigPath = path.join(repoDir, 'centinela-warn.json');
    await writeFile(
      warnConfigPath,
      JSON.stringify({
        language: { typos: false },
        rules: {
          custom: [
            { id: 'bad-regex', severity: 'blocking', pattern: '(a+)+$', message: 'Unsafe regex.' },
            { id: 'no-warn', severity: 'maintainer', pattern: 'WARN_MARKER', message: 'Check WARN_MARKER.' },
          ],
        },
      })
    );
    const pureOut = [];
    const warnings = [];
    await runReviewCli(
      ['--dir', repoDir, '--format', 'sarif', '--fail-on', 'none', '--config', warnConfigPath],
      line => pureOut.push(line),
      { env: {}, source: maintSource, warn: msg => warnings.push(msg) }
    );
    assert.ok(warnings.length > 0, 'warning emitted to warn callback');
    const pureSarif = JSON.parse(pureOut.join('\n'));
    assert.equal(pureSarif.version, '2.1.0');
    assert.equal(pureSarif.runs[0].results.length, 1);

    // 7. Flag validation errors and help text.
    await assert.rejects(
      () => runReviewCli(['--fail-on', 'blocking', '--no-fail'], () => {}, { env: {} }),
      /not both/
    );
    await assert.rejects(
      () => runReviewCli(['--fail-on', 'invalid'], () => {}, { env: {} }),
      /invalid --fail-on/
    );
    await assert.rejects(
      () => runReviewCli(['--fail-on', ''], () => {}, { env: {} }),
      /invalid --fail-on/
    );
    await assert.rejects(
      () => runReviewCli(['--format', ''], () => {}, { env: {} }),
      /invalid --format/
    );

    const reviewHelp = [];
    assert.equal(await runReviewCli(['--help'], msg => reviewHelp.push(msg)), 0);
    assert.match(reviewHelp[0], /sarif/);
    assert.match(reviewHelp[0], /--fail-on/);

    const rootHelp = [];
    assert.equal(runCli(['--help'], msg => rootHelp.push(msg)), 0);
    assert.match(rootHelp[0], /sarif/);
    assert.match(rootHelp[0], /--fail-on/);

    // 8. formatReviewOutput supports direct 'sarif' formatting with default package version.
    const direct = JSON.parse(formatReviewOutput({ findings: [] }, 'sarif'));
    assert.equal(direct.runs[0].tool.driver.version, pkg.version);

    // 9. Repo-level findings in CLI SARIF output (size, sensitive-paths, dependency) always have Code-Scanning URIs.
    const repoLevelConfigPath = path.join(repoDir, 'centinela-repo-level.json');
    await writeFile(
      repoLevelConfigPath,
      JSON.stringify({
        language: { typos: false },
        paths: { sensitive: ['migrations/**'] },
        size: { justifyFrom: 'S' },
      })
    );
    const bigLines = Array.from({ length: 60 }, (_, i) => `+export const n${i} = ${i};`).join('\n');
    const repoLevelSource = {
      root: repoDir,
      mode: 'working-tree',
      async pullFiles() {
        return [
          {
            filename: 'README.md',
            status: 'modified',
            additions: 60,
            deletions: 0,
            patch: `@@ -1,0 +1,60 @@\n${bigLines}`,
          },
          {
            filename: 'migrations/001_init.sql',
            status: 'added',
            additions: 1,
            deletions: 0,
            patch: '@@ -0,0 +1,1 @@\n+CREATE TABLE t (id INT);',
          },
          {
            filename: 'package.json',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: '@@ -1,1 +1,2 @@\n {"dependencies":{"left-pad":"1.3.0"}}',
          },
        ];
      },
      async tree() {
        return ['README.md', 'migrations/001_init.sql', 'package.json'];
      },
      async fileAt(file, ref) {
        if (file === 'package.json' && ref === 'base') return '{"dependencies":{}}';
        if (file === 'package.json' && ref === 'head') {
          return '{"dependencies":{"local-pkg":"workspace:*"}}';
        }
        return null;
      },
      async repository() {
        return { default_branch: 'main' };
      },
    };
    const repoLevelOut = [];
    const repoLevelCode = await runReviewCli(
      ['--dir', repoDir, '--format', 'sarif', '--fail-on', 'none', '--config', repoLevelConfigPath],
      line => repoLevelOut.push(line),
      { env: {}, source: repoLevelSource }
    );
    assert.equal(repoLevelCode, 0);
    const repoLevelSarif = JSON.parse(repoLevelOut.join('\n'));
    const byRuleId = Object.fromEntries(repoLevelSarif.runs[0].results.map(r => [r.ruleId, r]));
    assert.ok(byRuleId.size, 'expected size finding');
    assert.ok(byRuleId['sensitive-paths'], 'expected sensitive-paths finding');
    assert.ok(byRuleId.dependency, 'expected dependency finding');
    assert.equal(
      byRuleId.size.locations[0].physicalLocation.artifactLocation.uri,
      'README.md'
    );
    assert.equal(
      byRuleId['sensitive-paths'].locations[0].physicalLocation.artifactLocation.uri,
      'migrations/001_init.sql'
    );
    assert.equal(
      byRuleId.dependency.locations[0].physicalLocation.artifactLocation.uri,
      'package.json'
    );
    for (const r of repoLevelSarif.runs[0].results) {
      const uri = r.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
      assert.ok(typeof uri === 'string' && uri.length > 0);
      assert.equal(uri.startsWith('/'), false);
      assert.equal(uri.includes('..'), false);
    }

    // 10. CLI SARIF skips removed files for anchoring while keeping JSON result.files as string[].
    const removedDiffSource = {
      root: repoDir,
      mode: 'working-tree',
      async pullFiles() {
        return [
          {
            filename: 'a-deleted.md',
            status: 'removed',
            additions: 0,
            deletions: 60,
            patch: '@@ -1,60 +0,0 @@\n-removed',
          },
          {
            filename: 'package.json',
            status: 'removed',
            additions: 0,
            deletions: 3,
            patch: '@@ -1,3 +0,0 @@\n-{}',
          },
          {
            filename: 'packages/app/package.json',
            status: 'modified',
            additions: 60,
            deletions: 0,
            patch: `@@ -1,1 +1,61 @@\n${bigLines}`,
          },
        ];
      },
      async tree() {
        return ['packages/app/package.json'];
      },
      async fileAt(file, ref) {
        if (file === 'packages/app/package.json' && ref === 'base') return '{"dependencies":{}}';
        if (file === 'packages/app/package.json' && ref === 'head') {
          return '{"dependencies":{"local-pkg":"workspace:*"}}';
        }
        return null;
      },
      async repository() {
        return { default_branch: 'main' };
      },
    };
    const removedSarifOut = [];
    assert.equal(
      await runReviewCli(
        ['--dir', repoDir, '--format', 'sarif', '--fail-on', 'none', '--config', repoLevelConfigPath],
        line => removedSarifOut.push(line),
        { env: {}, source: removedDiffSource }
      ),
      0
    );
    const removedSarif = JSON.parse(removedSarifOut.join('\n'));
    const removedByRule = Object.fromEntries(removedSarif.runs[0].results.map(r => [r.ruleId, r]));
    assert.ok(removedByRule.size, 'expected size finding on removed-file diff');
    assert.ok(removedByRule.dependency, 'expected dependency finding on removed-file diff');
    assert.equal(
      removedByRule.size.locations[0].physicalLocation.artifactLocation.uri,
      'packages/app/package.json'
    );
    assert.equal(
      removedByRule.dependency.locations[0].physicalLocation.artifactLocation.uri,
      'packages/app/package.json'
    );

    const removedJsonOut = [];
    assert.equal(
      await runReviewCli(
        ['--dir', repoDir, '--format', 'json', '--fail-on', 'none', '--config', repoLevelConfigPath],
        line => removedJsonOut.push(line),
        { env: {}, source: removedDiffSource }
      ),
      0
    );
    const removedJson = JSON.parse(removedJsonOut.join('\n'));
    assert.deepEqual(removedJson.files, ['a-deleted.md', 'package.json', 'packages/app/package.json']);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});
