import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  checkDescription,
  checkIssue,
  checkLanguage,
  checkPatterns,
  checkSensitive,
} from '../src/lib/checks.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { addedLines, globToRegExp, matcher, sections } from '../src/lib/core.mjs';
import { EXTRA_RULES, PACKS } from '../src/lib/packs.mjs';
import { findSecret } from '../src/lib/secrets.mjs';
import { checkWorkflows } from '../src/lib/workflows.mjs';

const BUDGET_MS = 1_500;
const defaults = resolveConfig({});

function measure(fn) {
  const start = performance.now();
  const result = fn();
  return { ms: performance.now() - start, result };
}

test('globToRegExp and matcher stay within budget on repetitive paths and nested braces', () => {
  const globs = [
    '*a*a*a*a*a*a*a*a*a*x',
    '**/a/'.repeat(10) + 'b',
    '{a,b}/{c,d}/{e,f}/*x*x*x*x*x',
    'src/{**,lib}/x',
    'src/{a/{**,b},c}/**/*.{ts,tsx,js,mjs}',
    '*?'.repeat(25) + 'z',
  ];
  const inputs = [
    'a'.repeat(400),
    'a/'.repeat(150) + 'c',
    'src/' + 'seg/'.repeat(120) + 'y',
    'a/c/e/' + 'x'.repeat(300) + 'y',
  ];

  const { ms } = measure(() => {
    const compiled = globs.map(globToRegExp);
    for (const re of compiled) {
      for (const input of inputs) re.test(input);
    }
    const combined = matcher(globs);
    for (const input of inputs) combined(input);
  });
  assert.ok(ms < BUDGET_MS, `glob matcher took ${ms.toFixed(1)}ms (budget ${BUDGET_MS}ms)`);
});

test('checkPatterns stays within budget across all built-in pack and extra rules on large repetitive patches', () => {
  const allRules = [
    ...Object.values(PACKS).flatMap(pack => pack.rules),
    ...Object.values(EXTRA_RULES).flat(),
  ];
  const repetitiveLines = [
    'const s = ' + ' '.repeat(1800) + 'value;',
    'Task' + ' '.repeat(1500) + 'notABlock',
    'try? await ' + 'x '.repeat(800) + 'noop()',
    'db.Query(' + 'arg, '.repeat(350) + 'end)',
    'sql.raw(`' + 'a'.repeat(1800) + '`)',
    'eval' + ' '.repeat(1500) + 'notCall',
    '// ' + 'decision '.repeat(220) + 'note',
    'a'.repeat(10_000),
  ];
  const patch = `@@ -1,0 +1,${repetitiveLines.length} @@\n${repetitiveLines.map(l => `+${l}`).join('\n')}`;
  const files = [
    'src/main/app.ts',
    'src/preload/index.ts',
    'src/server/handler.ts',
    'src/View.swift',
    'internal/worker.go',
    'src/lib.rs',
    'bin/deploy.sh',
  ].map(filename => ({ filename, status: 'modified', additions: repetitiveLines.length, deletions: 0, patch }));

  const { ms } = measure(() =>
    checkPatterns({
      config: defaults,
      rules: allRules,
      files,
      warn: () => {},
    })
  );
  assert.ok(ms < BUDGET_MS, `checkPatterns took ${ms.toFixed(1)}ms (budget ${BUDGET_MS}ms)`);
});

test('checkSensitive and findSecret stay within budget on long repetitive near-matches', () => {
  const lines = [
    'curl ' + 'a '.repeat(2500) + 'done',
    'String.fromCharCode(' + '1, '.repeat(2000) + '0)',
    '\\x41'.repeat(1500),
    'eval' + ' '.repeat(3000) + 'x',
    'new' + ' '.repeat(3000) + 'Function',
    'AKIA' + 'A'.repeat(4000),
    'sk-proj-' + 'x'.repeat(4000),
    'github_pat_' + 'a'.repeat(4000),
    'https://hooks.slack.com/services/' + 'a'.repeat(4000),
    'https://discord.com/api/webhooks/123456789012345678/' + 'a'.repeat(4000),
    'copyright' + ' '.repeat(4000) + 'notice',
  ];
  const patch = `@@ -1,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`;

  const { ms } = measure(() => {
    for (const line of lines) findSecret(line);
    checkSensitive({
      config: defaults,
      files: [{ filename: 'package.json', status: 'modified', additions: lines.length, deletions: 0, patch }],
    });
  });
  assert.ok(ms < BUDGET_MS, `checkSensitive/findSecret took ${ms.toFixed(1)}ms (budget ${BUDGET_MS}ms)`);
});

test('checkWorkflows stays within budget on large repetitive workflow files', () => {
  const steps = Array.from(
    { length: 40 },
    (_, i) =>
      `      - name: Step ${i}\n        run: |\n          echo "${'${{ github.repository }} '.repeat(20)}"\n      - uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd\n`
  ).join('');
  const jobsYaml = Array.from(
    { length: 8 },
    (_, j) => `  job_${j}:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n${steps}`
  ).join('');
  const content = `name: Large CI\non:\n  pull_request:\njobs:\n${jobsYaml}`;
  const rawLines = content.split('\n');
  const patch = `@@ -0,0 +1,${rawLines.length} @@\n${rawLines.map(l => `+${l}`).join('\n')}`;

  const { ms, result } = measure(() =>
    checkWorkflows({
      owner: 'acme',
      files: [{ filename: '.github/workflows/ci.yml', status: 'added', patch }],
      workflows: [{ file: '.github/workflows/ci.yml', content }],
    })
  );
  assert.deepEqual(result, []);
  assert.ok(ms < BUDGET_MS, `checkWorkflows took ${ms.toFixed(1)}ms (budget ${BUDGET_MS}ms)`);
});

test('markdown, diff, and language scanners stay within budget on large repetitive inputs', () => {
  const bigBody = [
    '<!-- ' + 'comment '.repeat(1500) + '-->',
    '## What\n' + 'Adds a helper. '.repeat(600),
    '## Why\n' + 'Needed for perf. '.repeat(600),
    '## How to test\n1. Run npm test.\n' + '**' + 'a'.repeat(180) + '**\n'.repeat(100),
  ].join('\n\n');
  const bigPatch =
    '@@ -1,0 +1,200 @@\n' +
    Array.from({ length: 200 }, (_, i) => `+  "key_${i}": "${'texto neutral '.repeat(20)}"`).join('\n');
  const cfg = resolveConfig({
    language: { spanishRegister: { register: 'usted', paths: ['locales/es/**'] } },
  });

  const { ms } = measure(() => {
    sections(bigBody);
    addedLines(bigPatch);
    checkDescription({ title: 'feat(core): add helper', body: bigBody, config: cfg });
    checkIssue({ title: 'Bug report crash', body: bigBody, labels: ['bug'], config: cfg });
    checkLanguage({
      config: cfg,
      files: [{ filename: 'locales/es/common.json', status: 'modified', patch: bigPatch }],
    });
  });
  assert.ok(ms < BUDGET_MS, `markdown/diff/language scanners took ${ms.toFixed(1)}ms (budget ${BUDGET_MS}ms)`);
});
