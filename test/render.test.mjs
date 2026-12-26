import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveConfig } from '../src/lib/config.mjs';
import { renderComment, tuCoverageGaps } from '../src/lib/render.mjs';

const SAMPLE_FINDINGS = [
  { id: 'title', severity: 'blocking', params: { title: 'bad title' } },
  { id: 'title-lines', severity: 'blocking', params: { title: 'line1 line2' } },
  { id: 'description', severity: 'blocking', params: { missing: ['why'], labels: [{ en: 'Why', es: 'Por qué' }] } },
  { id: 'size', severity: 'suggestion', params: { lines: 900, label: 'XL' } },
  { id: 'screenshots', severity: 'blocking', params: { files: ['src/App.tsx'] } },
  { id: 'reproduction', severity: 'suggestion', params: {} },
  { id: 'tests', severity: 'suggestion', params: { lines: 45 } },
  { id: 'dialect', severity: 'blocking', params: { words: ['podés'], register: 'usted' }, file: 'locales/es.json', line: 3 },
  { id: 'locale-parity', severity: 'blocking', params: { file: 'locales/en.json', missingIn: 'locales/es.json', key: 'save' } },
  { id: 'glossary', severity: 'suggestion', params: { avoid: 'foo', prefer: 'bar' }, file: 'src/a.js', line: 1 },
  { id: 'typo', severity: 'suggestion', params: { typo: 'teh', corrections: ['the'] }, file: 'src/a.js', line: 2 },
  { id: 'sensitive-paths', severity: 'maintainer', params: { files: ['.github/workflows/ci.yml'] } },
  { id: 'incomplete-diff', severity: 'maintainer', params: { files: [10, 20], commits: [5, 10], unread: ['big.js'] } },
  { id: 'binary', severity: 'maintainer', params: {}, file: 'bin/tool.wasm' },
  { id: 'lifecycle-script', severity: 'maintainer', params: {}, file: 'package.json', line: 4 },
  { id: 'authorship', severity: 'maintainer', params: {}, file: 'package.json', line: 5 },
  { id: 'hidden-unicode', severity: 'blocking', params: {}, file: 'src/a.js', line: 6 },
  { id: 'secret', severity: 'blocking', params: { kind: 'GitHub' }, file: 'src/a.js', line: 7 },
  { id: 'electron-hardening', severity: 'blocking', params: {}, file: 'src/main.js', line: 8 },
  { id: 'electron-preload-node', severity: 'blocking', params: {}, file: 'src/preload.js', line: 9 },
  { id: 'electron-remote', severity: 'blocking', params: {}, file: 'src/main.js', line: 10 },
  { id: 'electron-sync-ipc', severity: 'maintainer', params: {}, file: 'src/preload.js', line: 11 },
  { id: 'electron-open-external', severity: 'maintainer', params: {}, file: 'src/main.js', line: 12 },
  { id: 'electron-main-sync-io', severity: 'suggestion', params: {}, file: 'src/main.js', line: 13 },
  { id: 'react-dangerous-html', severity: 'maintainer', params: {}, file: 'src/App.tsx', line: 14 },
  { id: 'react-async-effect', severity: 'suggestion', params: {}, file: 'src/App.tsx', line: 15 },
  { id: 'server-sync-io', severity: 'suggestion', params: {}, file: 'src/server.js', line: 16 },
  { id: 'sql-interpolation', severity: 'maintainer', params: {}, file: 'src/db.js', line: 17 },
  { id: 'swift-unchecked-sendable', severity: 'maintainer', params: {}, file: 'App.swift', line: 18 },
  { id: 'swift-nonisolated-unsafe', severity: 'maintainer', params: {}, file: 'App.swift', line: 19 },
  { id: 'swift-main-sync', severity: 'maintainer', params: {}, file: 'App.swift', line: 20 },
  { id: 'swift-force-try', severity: 'suggestion', params: {}, file: 'App.swift', line: 21 },
  { id: 'swift-untracked-task', severity: 'suggestion', params: {}, file: 'App.swift', line: 22 },
  { id: 'swift-silent-try-optional', severity: 'suggestion', params: {}, file: 'App.swift', line: 23 },
  { id: 'swift-sleep', severity: 'suggestion', params: {}, file: 'App.swift', line: 24 },
  { id: 'swift-xcodeproj-edit', severity: 'maintainer', params: {}, file: 'App.xcodeproj/project.pbxproj' },
  { id: 'go-http-default-client', severity: 'maintainer', params: {}, file: 'main.go', line: 25 },
  { id: 'go-sql-concat', severity: 'maintainer', params: {}, file: 'main.go', line: 26 },
  { id: 'go-ignored-error', severity: 'suggestion', params: {}, file: 'main.go', line: 27 },
  { id: 'go-goroutine-no-ctx', severity: 'suggestion', params: {}, file: 'main.go', line: 28 },
  { id: 'shell-eval', severity: 'maintainer', params: {}, file: 'run.sh', line: 29 },
  { id: 'ui-left-accent-bar', severity: 'suggestion', params: {}, file: 'src/Card.tsx', line: 30 },
  { id: 'internal-comment-ref', severity: 'suggestion', params: {}, file: 'src/a.js', line: 31 },
  { id: 'rust-unsafe', severity: 'maintainer', params: {}, file: 'src/lib.rs', line: 32 },
  { id: 'workflow-injection', severity: 'maintainer', params: {}, file: '.github/workflows/ci.yml', line: 33 },
  { id: 'workflow-pr-target-checkout', severity: 'maintainer', params: { via: 'head' }, file: '.github/workflows/ci.yml' },
  { id: 'workflow-unread', severity: 'maintainer', params: {}, file: '.github/workflows/ci.yml' },
  { id: 'workflow-write-all', severity: 'maintainer', params: {}, file: '.github/workflows/ci.yml' },
  { id: 'workflow-unpinned-action', severity: 'maintainer', params: {}, file: '.github/workflows/ci.yml', line: 34 },
  { id: 'workflow-timeout', severity: 'suggestion', params: { job: 'build' }, file: '.github/workflows/ci.yml' },
  { id: 'dynamic-code', severity: 'maintainer', params: {}, file: 'src/a.js', line: 35 },
  { id: 'process-spawn', severity: 'maintainer', params: {}, file: 'src/a.js', line: 36 },
  { id: 'pipe-to-shell', severity: 'blocking', params: {}, file: 'install.sh', line: 37 },
  { id: 'obfuscation', severity: 'maintainer', params: {}, file: 'src/a.js', line: 38 },
  { id: 'impersonation', severity: 'maintainer', params: { sha: 'abc1234' } },
  { id: 'dep-license', severity: 'blocking', params: { name: 'foo', version: '1.0.0', license: 'GPL-3.0' } },
  { id: 'dep-age', severity: 'blocking', params: { name: 'bar', version: '1.0.0', ageDays: 1, minAgeDays: 7 } },
  { id: 'dependency', severity: 'maintainer', params: { name: 'baz', version: '2.0.0' } },
  { id: 'security-report', severity: 'maintainer', params: {} },
  { id: 'issue-empty', severity: 'blocking', params: {} },
  { id: 'issue-incomplete', severity: 'blocking', params: { missing: ['steps', 'expected', 'actual', 'version', 'platform'] } },
  { id: 'issue-media', severity: 'suggestion', params: {} },
  { id: 'merge-conflict', severity: 'blocking', params: { base: 'main' } },
  { id: 'branch-behind', severity: 'suggestion', params: { behindBy: 40, base: 'main' } },
  { id: 'migration-collision', severity: 'blocking', params: { prefix: '0005', latest: '0008', next: '0009' } },
  { id: 'pr-overlap', severity: 'maintainer', params: { subject: 'feat: overlap', number: 42 } },
  { id: 'ci-failure', severity: 'suggestion', params: { checks: ['test'], total: 2, highlights: ['src/a.js:1 failed'] } },
  { id: 'ast-grep-unchecked', severity: 'maintainer', params: {}, file: 'src/a.js' },
  { id: 'pattern-line-too-long', severity: 'suggestion', params: { count: 1, maxLength: 2000, rules: [{ id: 'custom-1', severity: 'suggestion' }] }, file: 'src/a.js' },
];

test('every built-in finding renders cleanly across en, es (usted), and es (tu) with zero undefined/NaN', () => {
  assert.deepEqual(tuCoverageGaps(), []);
  const config = resolveConfig({ license: 'Apache-2.0', links: { security: 'SECURITY.md', rules: 'AGENTS.md' } });

  for (const [language, formality] of [
    ['en', 'usted'],
    ['es', 'usted'],
    ['es', 'tu'],
  ]) {
    const out = renderComment({
      kind: 'pr',
      repo: 'owner/repo',
      config,
      author: 'contrib',
      findings: SAMPLE_FINDINGS,
      language,
      formality,
      key: 'abc123',
      rulesVersion: 'v1',
      approved: false,
      aiBudgetNotice: { reason: 'monthly-budget-unknown', limitUsd: 5 },
    });
    assert.ok(out.length > 1000, `${language}/${formality} rendered too short`);
    assert.doesNotMatch(out, /\bundefined\b/, `${language}/${formality} leaked "undefined"`);
    assert.doesNotMatch(out, /\bNaN\b/, `${language}/${formality} leaked "NaN"`);
  }
});
