import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { triagePullRequest } from '../src/centinela.mjs';
import { reviewLocalRepo } from '../src/cli-review.mjs';
import { checkPullRequest } from '../src/lib/checks.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { fingerprint } from '../src/lib/core.mjs';
import * as libBarrel from '../src/lib/index.mjs';
import { applySuppressions, parseLearningsDoc } from '../src/lib/learnings.mjs';
import {
  checkRetiredModels,
  findRetiredModelsOnLine,
  MODEL_LIFECYCLE,
  MODEL_LIFECYCLE_BY_ID,
  MODEL_LIFECYCLE_CHECKED_AT,
  modelRetirementSeverity,
} from '../src/lib/model-lifecycle.mjs';
import { renderComment, tuCoverageGaps } from '../src/lib/render.mjs';

const patchFor = lines => `@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`;

const makePrCtx = (files, { config = resolveConfig({}), now = Date.parse('2026-12-26T00:00:00Z') } = {}) => ({
  totals: { files: files.length, commits: 1 },
  title: 'feat(ai): wire model config',
  body: '## What\nAdds config.\n\n## Why\nTesting.\n\n## How to test\nRun tests.',
  author: 'contributor',
  files,
  commits: [],
  config,
  rules: [],
  workflows: [],
  repo: 'owner/repo',
  localeGaps: [],
  dependencies: [],
  typos: [],
  now,
});

test('model-lifecycle catalog integrity', () => {
  assert.match(MODEL_LIFECYCLE_CHECKED_AT, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Object.isFrozen(MODEL_LIFECYCLE));
  assert.ok(MODEL_LIFECYCLE.length > 0);

  const validProviders = new Set(['openai', 'anthropic', 'google']);
  const seen = new Set();

  for (const entry of MODEL_LIFECYCLE) {
    assert.ok(Object.isFrozen(entry), `${entry.id} should be frozen`);
    assert.equal(entry.id, entry.id.toLowerCase(), `${entry.id} must be lowercase`);
    assert.ok(!seen.has(entry.id), `duplicate catalog id: ${entry.id}`);
    seen.add(entry.id);
    assert.ok(validProviders.has(entry.provider), `invalid provider for ${entry.id}: ${entry.provider}`);
    assert.match(entry.retiresOn, /^\d{4}-\d{2}-\d{2}$/, `invalid date format for ${entry.id}`);
    // Throws if calendar date is impossible (e.g. 2026-02-30).
    assert.doesNotThrow(() => modelRetirementSeverity(entry.retiresOn, Date.parse('2026-12-26T00:00:00Z')));
    assert.match(entry.source, /^https:\/\//, `source must be https for ${entry.id}`);
    assert.ok(entry.replacement && typeof entry.replacement === 'string', `missing replacement for ${entry.id}`);
    assert.ok(
      !MODEL_LIFECYCLE_BY_ID.has(entry.replacement),
      `replacement ${entry.replacement} for ${entry.id} must not itself be in the retired catalog`
    );
  }
  assert.equal(MODEL_LIFECYCLE_BY_ID.size, MODEL_LIFECYCLE.length);
});

test('modelRetirementSeverity thresholds and validation', () => {
  const retiresOn = '2027-01-14';
  const cases = [
    ['2026-10-16T12:00:00Z', 'suggestion', 90],
    ['2026-11-14T23:59:59Z', 'suggestion', 61],
    ['2026-11-15T00:00:00Z', 'maintainer', 60],
    ['2026-12-15T08:00:00Z', 'maintainer', 30],
    ['2027-01-13T23:59:59Z', 'maintainer', 1],
    ['2027-01-14T00:00:00Z', 'blocking', 0],
    ['2027-01-15T00:00:00Z', 'blocking', -1],
  ];
  for (const [iso, expectedSeverity, expectedDays] of cases) {
    assert.deepEqual(modelRetirementSeverity(retiresOn, iso), {
      severity: expectedSeverity,
      daysUntil: expectedDays,
    });
    assert.deepEqual(modelRetirementSeverity(retiresOn, new Date(iso)), {
      severity: expectedSeverity,
      daysUntil: expectedDays,
    });
    assert.deepEqual(modelRetirementSeverity(retiresOn, Date.parse(iso)), {
      severity: expectedSeverity,
      daysUntil: expectedDays,
    });
  }

  assert.throws(() => modelRetirementSeverity(retiresOn, Number.NaN), /centinela:/);
  assert.throws(() => modelRetirementSeverity(retiresOn, 'not-a-date'), /centinela:/);
  assert.throws(() => modelRetirementSeverity(retiresOn, null), /centinela:/);
  assert.throws(() => modelRetirementSeverity('2026-02-30', Date.parse('2026-12-26T00:00:00Z')), /centinela:/);
  assert.throws(() => modelRetirementSeverity('2026-13-01', Date.parse('2026-12-26T00:00:00Z')), /centinela:/);
  assert.throws(() => modelRetirementSeverity('invalid', Date.parse('2026-12-26T00:00:00Z')), /centinela:/);
});

test('findRetiredModelsOnLine precision, recall, and edge cases', () => {
  const ids = (line, opts) => findRetiredModelsOnLine(line, opts).map(e => e.id);

  // Quoted strings: single, double, backtick, multiple, dedup, apostrophe recovery, #define.
  assert.deepEqual(ids("const m = 'gpt-5';"), ['gpt-5']);
  assert.deepEqual(ids('const m = "gpt-4.1-mini";'), ['gpt-4.1-mini']);
  assert.deepEqual(ids('const m = `gemini-2.5-pro`;'), ['gemini-2.5-pro']);
  assert.deepEqual(ids("const MODELS = ['gpt-5', 'gpt-4.1-mini'];"), ['gpt-5', 'gpt-4.1-mini']);
  assert.deepEqual(ids("const pair = ['gpt-5', 'gpt-5'];"), ['gpt-5']);
  assert.deepEqual(ids('<p>Don\'t use "gpt-5"</p>'), ['gpt-5']);
  assert.deepEqual(ids('#define MODEL "gpt-5"'), ['gpt-5']);
  assert.deepEqual(ids('  #define MODEL "gpt-5"'), ['gpt-5']);

  // Short-ID context guard (o1 / o3) across plain, snake_case, and camelCase boundaries.
  assert.deepEqual(ids("model: 'o3'"), ['o3']);
  assert.deepEqual(ids("const m = 'openai/o3';"), ['o3']);
  assert.deepEqual(ids("const m = 'openai:o3';"), ['o3']);
  assert.deepEqual(ids('models: [o3]', { isConfig: true, isYaml: true }), ['o3']);
  assert.deepEqual(ids('OPENAI_MODEL=o3', { isConfig: true }), ['o3']);
  assert.deepEqual(ids('default_model = "o3"'), ['o3']);
  assert.deepEqual(ids("const defaultModel = 'o3';"), ['o3']);
  assert.deepEqual(ids("const AIModel = 'o3';"), ['o3']);
  assert.deepEqual(ids("const APIModel = 'o3';"), ['o3']);
  assert.deepEqual(ids('model_id: o3', { isConfig: true, isYaml: true }), ['o3']);
  assert.deepEqual(ids("const llmClient = 'o1';"), ['o1']);
  assert.deepEqual(ids("{ id: 'o1', label: 'Option 1' }"), []);
  assert.deepEqual(ids("const remodel = 'o1';"), []);
  assert.deepEqual(ids("const MODELING = 'o3';"), []);
  assert.deepEqual(ids("const modeling = 'o3';"), []);
  assert.deepEqual(ids("const code = 'o3';"), []);
  assert.deepEqual(ids('result = o3'), []);
  assert.deepEqual(ids('x: o3'), []);

  // First-party provider prefixes validated against each model's provider.
  assert.deepEqual(ids("defaultModel: 'openai/gpt-4.1-mini'"), ['gpt-4.1-mini']);
  assert.deepEqual(ids("defaultModel: 'models/gemini-2.5-pro'"), ['gemini-2.5-pro']);
  assert.deepEqual(ids("defaultModel: 'google/gemini-2.5-pro'"), ['gemini-2.5-pro']);
  assert.deepEqual(ids("defaultModel: 'google:gemini-2.5-pro'"), ['gemini-2.5-pro']);
  assert.deepEqual(ids("defaultModel: 'gemini/gemini-2.5-pro'"), ['gemini-2.5-pro']);
  assert.deepEqual(ids("defaultModel: 'gemini:gemini-2.5-pro'"), ['gemini-2.5-pro']);
  assert.deepEqual(ids("defaultModel: 'anthropic/claude-3-opus-20240229'"), ['claude-3-opus-20240229']);
  assert.deepEqual(ids("defaultModel: 'anthropic:claude-3-opus-20240229'"), ['claude-3-opus-20240229']);
  assert.deepEqual(ids("defaultModel: 'openai:gpt-5'"), ['gpt-5']);

  // Leading inline comments, Rust attributes, Swift raw strings, and quote-desync recovery.
  assert.deepEqual(ids('/* */ const m = "gpt-4o";'), ['gpt-4o']);
  assert.deepEqual(ids('<!-- x --> <Chat model="gpt-4o" />'), ['gpt-4o']);
  assert.deepEqual(ids('#[cfg(test)] const M: &str = "gpt-5";'), ['gpt-5']);
  assert.deepEqual(ids('#[default("gpt-4o")]'), ['gpt-4o']);
  assert.deepEqual(ids('#![allow(dead_code)] const M: &str = "gpt-5";'), ['gpt-5']);
  assert.deepEqual(ids('let model = #"gpt-5"#'), ['gpt-5']);
  assert.deepEqual(ids('let model = ##"gpt-5"##'), ['gpt-5']);
  assert.deepEqual(ids('  #"gpt-5"#,'), ['gpt-5']);
  assert.deepEqual(ids('  ##"gpt-5"##,'), ['gpt-5']);
  assert.deepEqual(ids('const MODEL: &\'static str = "gpt-5"; // don\'t change'), ['gpt-5']);
  assert.deepEqual(ids('fn f<\'a>(s: &\'a str) { const m = "gpt-5"; } // it\'s fine'), ['gpt-5']);
  assert.deepEqual(ids('fn f<T: \'static>() { const M = "gpt-5"; } // don\'t'), ['gpt-5']);
  assert.deepEqual(ids('fn f(x: Box<dyn Trait + \'static>) { const M = "gpt-5"; } // don\'t'), ['gpt-5']);
  assert.deepEqual(ids('fn f<\'a, \'b>() { const M = "gpt-5"; } // don\'t'), ['gpt-5']);
  assert.deepEqual(ids('model: \'gpt-4o\''), ['gpt-4o']);
  assert.deepEqual(ids("('gpt-5')"), ['gpt-5']);
  assert.deepEqual(ids('<p>Don\'t use "gpt-5", it\'s retired</p>'), ['gpt-5']);
  assert.deepEqual(ids("m = r'gpt-5'"), ['gpt-5']);
  assert.deepEqual(ids("a='\\' b='gpt-4o'", { isConfig: true }), ['gpt-4o']);
  assert.deepEqual(ids("models: ['\\', 'gpt-4o']", { isConfig: true, isYaml: true }), ['gpt-4o']);
  assert.deepEqual(ids('sep := `\\`; m := `gpt-4o`'), ['gpt-4o']);
  assert.deepEqual(ids('const re = /"/; const m = "gpt-4o";'), ['gpt-4o']);
  assert.deepEqual(ids('const re = /["/]/; const m = "gpt-4o";'), ['gpt-4o']);
  assert.deepEqual(ids('const re = /\\/"/; const m = "gpt-4o";'), ['gpt-4o']);
  assert.deepEqual(ids('return /"/g.test(s) ? "gpt-4o" : "gpt-6-luna";'), ['gpt-4o']);
  assert.deepEqual(ids('const ratio = a / b; const m = "gpt-4o";'), ['gpt-4o']);
  assert.deepEqual(ids('def complete(prompt: str, /, model: str = "openai/gpt-4o"):'), ['gpt-4o']);
  assert.deepEqual(ids('def complete(prompt: str, /, model: str = "gpt-4o", ratio: float = 1 / 2):'), ['gpt-4o']);
  assert.deepEqual(ids('<img src=/logo.png><Chat model="gpt-4o" />'), ['gpt-4o']);
  assert.deepEqual(ids('<div data-url=/api model="gpt-4o">hi</div>'), ['gpt-4o']);
  assert.deepEqual(ids('<svg data-url=/api model="gpt-4o"></svg>'), ['gpt-4o']);
  assert.deepEqual(ids('<img data-url=/api model="gpt-4o"></img>'), ['gpt-4o']);
  assert.deepEqual(ids('<p>Don\'t</p><Chat model="gpt-4o" />'), ['gpt-4o']);
  assert.deepEqual(ids('A=/foo MODEL="gpt-4o" B=/bar', { isConfig: true }), ['gpt-4o']);

  // Retired official Anthropic API aliases.
  for (const alias of [
    'claude-3-5-sonnet-latest',
    'claude-3-7-sonnet-latest',
    'claude-3-5-haiku-latest',
    'claude-sonnet-4-0',
    'claude-opus-4-0',
    'claude-opus-4-1',
  ]) {
    assert.deepEqual(ids(`const m = '${alias}';`), [alias]);
  }

  // Config files (Pass 3).
  assert.deepEqual(ids('model: gpt-5', { isConfig: true, isYaml: true }), ['gpt-5']);
  assert.deepEqual(ids('fast: gpt-4.1-mini # note', { isConfig: true, isYaml: true }), ['gpt-4.1-mini']);
  assert.deepEqual(ids('- gpt-5', { isConfig: true, isYaml: true }), ['gpt-5']);
  assert.deepEqual(ids('  - model: gpt-5', { isConfig: true, isYaml: true }), ['gpt-5']);
  assert.deepEqual(ids('models: [gpt-5, gpt-4o]', { isConfig: true, isYaml: true }), ['gpt-5', 'gpt-4o']);
  assert.deepEqual(ids('- [gpt-5, gpt-4o]', { isConfig: true, isYaml: true }), ['gpt-5', 'gpt-4o']);
  assert.deepEqual(ids('OPENAI_MODEL=gpt-4.1-mini', { isConfig: true }), ['gpt-4.1-mini']);
  assert.deepEqual(ids('export MODEL=gpt-5', { isConfig: true }), ['gpt-5']);
  assert.deepEqual(ids('ENV MODEL=gemini-2.5-pro', { isConfig: true }), ['gemini-2.5-pro']);

  // Non-matches (zero false positives).
  const nonMatches = [
    ["const m = 'gpt-5.2';"],
    ["const m = 'gpt-5-turbo';"],
    ["const m = 'my-gpt-5';"],
    ["const m = 'gpt-50';"],
    ["const m = 'azure/gpt-5';"],
    ["const m = 'vertex/gemini-2.5-pro';"],
    ["const m = 'vertex_ai/claude-3-opus-20240229';"],
    ["const m = 'anthropic/gpt-5';"],
    ["const m = 'google/gpt-5';"],
    ["const m = 'models:gpt-5';"],
    ["const m = 'models:gemini-2.5-pro';"],
    ["const m = 'openai/gemini-2.5-pro';"],
    ["const route = 'models/o1';"],
    ["const route = 'models/o3';"],
    ["const url = 'https://developers.openai.com/models/gpt-5';"],
    ["const url = 'https://example.com/gpt-5';"],
    ["const p = 'docs/gpt-5';"],
    ["const msg = 'Migrating off gpt-5';"],
    ["const label = 'GPT-5';"],
    ["// was 'gpt-5'"],
    ['# old: gpt-5'],
    ['/* gpt-5 */'],
    ['/* unclosed "gpt-5"'],
    ['<!-- gpt-5 -->'],
    ['<!-- unclosed "gpt-5"'],
    [' * docblock "gpt-5"'],
    ["const m = 'gpt-6.2-sol'; // was 'gpt-5'"],
    ["const m = 'gpt-6.2-sol'; /* was 'gpt-5' */"],
    ["const m = 'gpt-6.2-sol' # was 'gpt-5'"],
    ['model: gpt-6.2-sol #"gpt-5"#', { isConfig: true, isYaml: true }],
    ["model = 'gpt-6.2-sol' #\"old\" 'gpt-5'"],
    ['/* note */ # was "gpt-5"'],
    ['<!-- note --> # was "gpt-5"'],
    ['const obj = { msg: \'do not use "gpt-5"\', model: \'gpt-6.2-sol\' };'],
    ['const obj = { msg: \'deprecated, do not use "gpt-5"\', model: \'gpt-6.2-sol\' };'],
    ['warn(\'id\', \'old, use "gpt-6" not "gpt-5"\');'],
    ['const s = ok ? \'ok\' : \'old + "gpt-5"\';'],
    ['<Chat model="gpt-6.2-sol" /><!-- was "gpt-5" -->'],
    ['- gpt-5', { isConfig: false, isYaml: false }],
  ];
  for (const [line, opts] of nonMatches) {
    assert.deepEqual(ids(line, opts), [], `should not match: ${line}`);
  }
});

test('findRetiredModelsOnLine runs in linear time on pathological lines', () => {
  const longPadded = `${' '.repeat(12_000)}const m = "gpt-5";`;
  const t0 = performance.now();
  assert.deepEqual(
    findRetiredModelsOnLine(longPadded).map(e => e.id),
    ['gpt-5']
  );
  assert.ok(performance.now() - t0 < 20, 'long padded line should complete in <20ms');

  const apostrophes = `${"'".repeat(12_001)} "gpt-5"`;
  const t1 = performance.now();
  assert.deepEqual(
    findRetiredModelsOnLine(apostrophes).map(e => e.id),
    ['gpt-5']
  );
  assert.ok(performance.now() - t1 < 20, 'pathological apostrophe line should complete in <20ms');

  const stressCases = [
    ['repeated o1 tokens', '"o1"'.repeat(50 * 256)],
    ['repeated block comment openers', '/*'.repeat(20_000)],
    ['unclosed regex slash', `/${'a'.repeat(50_000)}`],
    ['repeated single quotes', "'".repeat(50_000)],
    ['repeated html comment openers', '<!--'.repeat(20_000)],
    ['repeated unclosed regex char class', '= /a[b '.repeat(10_000)],
    ['repeated rejected regex char class', `${'= /a[b '.repeat(10_000)}]/z`],
    ['repeated swift raw openers', '#"'.repeat(20_000)],
    ['repeated hash characters', '#'.repeat(50_000)],
    ['inline repeated hash characters', `a ${'#'.repeat(50_000)}`],
  ];
  for (const [label, line] of stressCases) {
    const start = performance.now();
    assert.deepEqual(findRetiredModelsOnLine(line), [], label);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 20, `${label} took ${elapsed.toFixed(2)}ms (expected <20ms)`);
  }
});

test('checkRetiredModels flags retired Anthropic alias claude-sonnet-4-0 as blocking', () => {
  const now = Date.parse('2026-12-26T00:00:00Z');
  const config = resolveConfig({});
  const findings = checkRetiredModels({
    files: [
      {
        filename: 'src/claude.mjs',
        status: 'added',
        patch: patchFor(["const m = 'claude-sonnet-4-0';"]),
      },
    ],
    config,
    now,
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, 'model-retired');
  assert.equal(findings[0].severity, 'blocking');
  assert.equal(findings[0].params.model, 'claude-sonnet-4-0');
  assert.equal(findings[0].params.provider, 'anthropic');
});

test('checkRetiredModels gates Rust lifetimes to .rs and handles Vue/HTML closing tags', () => {
  const now = Date.parse('2026-12-26T00:00:00Z');
  const config = resolveConfig({});

  // Non-.rs prose single-quoted strings with punctuation must not desync into inner quotes.
  const tsProse = checkRetiredModels({
    files: [
      {
        filename: 'src/app.ts',
        status: 'added',
        patch: patchFor([
          'const obj = { msg: \'deprecated, do not use "gpt-5"\', model: \'gpt-6.2-sol\' };',
          'warn(\'id\', \'old, use "gpt-6" not "gpt-5"\');',
          'const s = ok ? \'ok\' : \'old + "gpt-5"\';',
          'const t = ok ? \'ok\' : \'a + "gpt-5"\';',
        ]),
      },
    ],
    config,
    now,
  });
  assert.deepEqual(tsProse, []);

  // .rs files still skip Rust lifetimes cleanly and detect retired models.
  const rsFindings = checkRetiredModels({
    files: [
      {
        filename: 'src/client.rs',
        status: 'added',
        patch: patchFor([
          'fn f<T: \'static>() { const M: &\'static str = "gpt-5"; } // don\'t',
          'fn g<T: \'ctx + Send>() { const M: &str = "gpt-4o"; } // don\'t',
        ]),
      },
    ],
    config,
    now,
  });
  assert.deepEqual(
    rsFindings.map(f => f.params.model),
    ['gpt-5', 'gpt-4o']
  );

  // .vue/.svelte/.astro unquoted attrs before flag-letter closing tags (</div>, </svg>, </img>).
  const vueFindings = checkRetiredModels({
    files: [
      {
        filename: 'src/App.vue',
        status: 'added',
        patch: patchFor([
          '<div data-url=/api model="gpt-4o">hi</div>',
          '<svg data-url=/api model="gpt-5"></svg>',
          '<img data-url=/api model="gpt-4.1-mini"></img>',
        ]),
      },
    ],
    config,
    now,
  });
  assert.deepEqual(
    vueFindings.map(f => f.params.model),
    ['gpt-4o', 'gpt-5', 'gpt-4.1-mini']
  );
});

test('checkRetiredModels path exclusions, config validation, and suppressions', async () => {
  const now = Date.parse('2026-12-26T00:00:00Z');
  const config = resolveConfig({});

  const skippedFiles = [
    { filename: 'README.md', status: 'modified', patch: patchFor(['Use "gpt-5" here']) },
    { filename: 'GUIDE.MD', status: 'added', patch: patchFor(['Use "gpt-5" here']) },
    { filename: 'docs/intro.mdx', status: 'added', patch: patchFor(['const m = "gpt-5";']) },
    { filename: 'CHANGELOG.md', status: 'modified', patch: patchFor(['Removed "gpt-5"']) },
    { filename: 'Changelog.txt', status: 'modified', patch: patchFor(['Removed "gpt-5"']) },
    { filename: 'Release_Notes.txt', status: 'modified', patch: patchFor(['Removed "gpt-5"']) },
    { filename: 'test/models.test.mjs', status: 'added', patch: patchFor(["const m = 'gpt-5';"]) },
    { filename: 'src/old.mjs', status: 'removed', patch: patchFor(["const m = 'gpt-5';"]) },
    { filename: 'src/script.py', status: 'added', patch: patchFor(['result = o3', 'x: o3']) },
  ];
  assert.deepEqual(checkRetiredModels({ files: skippedFiles, config, now }), []);

  // Custom test paths honored.
  const customTestConfig = resolveConfig({ paths: { tests: ['spec/**'] } });
  assert.deepEqual(
    checkRetiredModels({
      files: [{ filename: 'spec/ai.mjs', status: 'added', patch: patchFor(["const m = 'gpt-5';"]) }],
      config: customTestConfig,
      now,
    }),
    []
  );

  // Disabled via rules.retiredModels: false in checkPullRequest.
  const disabledConfig = resolveConfig({ rules: { retiredModels: false } });
  const prFindings = checkPullRequest(
    makePrCtx(
      [{ filename: 'src/ai.mjs', status: 'added', patch: patchFor(["const m = 'gpt-5';"]) }],
      { config: disabledConfig, now }
    )
  );
  assert.ok(!prFindings.some(f => f.id === 'model-retired'));

  // Config validation rejects non-object rules and non-boolean rules.retiredModels.
  assert.throws(() => resolveConfig({ rules: null }), /^Error: centinela:/);
  assert.throws(() => resolveConfig({ rules: { retiredModels: 'yes' } }), /^Error: centinela:/);

  // applySuppressions suppresses model-retired globally and per path glob, including repo's own learnings.json.
  const findings = checkRetiredModels({
    files: [
      { filename: 'src/lib/model-lifecycle.mjs', status: 'modified', patch: patchFor(["id: 'gpt-5',"]) },
      { filename: 'src/app.mjs', status: 'modified', patch: patchFor(["const m = 'gpt-5';"]) },
    ],
    config,
    now,
  });
  assert.equal(findings.length, 2);

  const globalSuppressed = applySuppressions(findings, [{ id: 's1', ruleId: 'model-retired' }]);
  assert.deepEqual(globalSuppressed, []);

  const learningsRaw = await readFile(new URL('../.github/centinela/learnings.json', import.meta.url), 'utf8');
  const learnings = parseLearningsDoc(learningsRaw);
  const pathSuppressed = applySuppressions(findings, learnings.suppressions);
  assert.deepEqual(
    pathSuppressed.map(f => f.file),
    ['src/app.mjs']
  );
});

test('fingerprint distinguishes models in the same file and survives line shifts', () => {
  const now = Date.parse('2026-12-26T00:00:00Z');
  const config = resolveConfig({});
  const a = checkRetiredModels({
    files: [
      {
        filename: 'src/ai.mjs',
        status: 'modified',
        patch: patchFor(["const a = 'gpt-5';", "const b = 'gpt-4.1-mini';"]),
      },
    ],
    config,
    now,
  });
  assert.equal(a.length, 2);
  assert.notEqual(fingerprint(a[0]), fingerprint(a[1]));

  const shifted = checkRetiredModels({
    files: [
      {
        filename: 'src/ai.mjs',
        status: 'modified',
        patch: patchFor(['// spacer', '// spacer', "const a = 'gpt-5';"]),
      },
    ],
    config,
    now,
  });
  assert.equal(fingerprint(shifted[0]), fingerprint(a[0]));
});

test('renderComment renders EN, ES usted, and ES tu for past and upcoming retirements', () => {
  assert.deepEqual(tuCoverageGaps(), []);

  const config = resolveConfig({});
  const pastFinding = checkRetiredModels({
    files: [{ filename: 'src/ai.mjs', status: 'modified', patch: patchFor(["const m = 'gpt-5';"]) }],
    config,
    now: Date.parse('2026-12-26T00:00:00Z'),
  })[0];
  const upcomingFinding = checkRetiredModels({
    files: [{ filename: 'src/ai.mjs', status: 'modified', patch: patchFor(["const m = 'gpt-4.1-mini';"]) }],
    config,
    now: Date.parse('2026-12-26T00:00:00Z'),
  })[0];

  const enComment = renderComment({
    kind: 'pr',
    repo: 'owner/repo',
    config,
    author: 'alice',
    findings: [pastFinding, upcomingFinding],
    language: 'en',
    key: 'k1',
    rulesVersion: 'deadbeef1234',
    approved: false,
    approvedSha: null,
  });
  assert.match(enComment, /`gpt-5` reached its official retirement date \(2026-12-11\)/);
  assert.match(enComment, /Recommended replacement: `gpt-6\.2-sol`/);
  assert.match(enComment, /\[official notice\]\(https:\/\/developers\.openai\.com\/api\/docs\/deprecations\)/);
  assert.match(enComment, new RegExp(`checked ${MODEL_LIFECYCLE_CHECKED_AT}`));
  assert.match(enComment, /`gpt-4\.1-mini` has an official retirement date of 2027-01-14/);

  const esUsted = renderComment({
    kind: 'pr',
    repo: 'owner/repo',
    config: resolveConfig({ language: { formality: 'usted' } }),
    author: 'alice',
    findings: [pastFinding, upcomingFinding],
    language: 'es',
    key: 'k1',
    rulesVersion: 'deadbeef1234',
    approved: false,
    approvedSha: null,
  });
  assert.match(esUsted, /`gpt-5` alcanzó su fecha oficial de retiro \(2026-12-11\)/);
  assert.match(esUsted, /`gpt-4\.1-mini` tiene fecha oficial de retiro el 2027-01-14/);
  assert.match(esUsted, /Reemplazo recomendado: `gpt-6\.2-sol`/);
  assert.match(esUsted, /aviso oficial/);

  const esTu = renderComment({
    kind: 'pr',
    repo: 'owner/repo',
    config: resolveConfig({ language: { formality: 'tu' } }),
    author: 'alice',
    findings: [pastFinding, upcomingFinding],
    language: 'es',
    key: 'k1',
    rulesVersion: 'deadbeef1234',
    approved: false,
    approvedSha: null,
  });
  assert.match(esTu, /`gpt-5` alcanzó su fecha oficial de retiro \(2026-12-11\)/);
  assert.match(esTu, /`gpt-4\.1-mini` tiene fecha oficial de retiro el 2027-01-14/);
});

test('triagePullRequest passes clock to checkPullRequest and escalates severity on recheck', async () => {
  const comments = [];
  const statuses = [];
  const client = {
    pull: async () => ({
      number: 10,
      state: 'open',
      draft: false,
      title: 'feat(ai): configure model',
      body: '## What\nAdds model.\n\n## Why\nFeature.\n\n## How to test\nUnit tests.',
      labels: [],
      user: { login: 'contrib' },
      author_association: 'CONTRIBUTOR',
      changed_files: 1,
      commits: 1,
      head: { sha: 'head-1', ref: 'feat/model', repo: { full_name: 'owner/repo' } },
      base: { sha: 'base-1', ref: 'main', repo: { full_name: 'owner/repo' } },
      mergeable_state: 'clean',
    }),
    comments: async () => comments,
    reviews: async () => [],
    reviewThreads: async () => [],
    pullFiles: async () => [
      {
        filename: 'src/ai.mjs',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: patchFor(["export const MODEL = 'gpt-4.1-mini';"]),
      },
    ],
    pullCommits: async () => [
      {
        sha: 'head-1',
        author: { login: 'contrib' },
        committer: { login: 'contrib' },
        commit: { message: 'feat(ai): configure model', verification: { verified: false } },
      },
    ],
    tree: async () => ['package.json', 'src/ai.mjs'],
    fileAt: async () => null,
    compare: async () => ({ behind_by: 0 }),
    openPulls: async () => [],
    checkRuns: async () => [],
    upsertComment: async (_n, existing, body) => {
      if (existing) {
        existing.body = body;
      } else {
        comments.push({ id: 1, user: { type: 'Bot', login: 'centinela[bot]' }, body });
      }
    },
    ensureLabel: async () => {},
    addLabels: async () => {},
    removeLabel: async () => {},
    setStatus: async (_sha, state, description) => {
      statuses.push({ state, description });
    },
  };

  const config = resolveConfig({
    mode: 'all',
    pullRequest: { sections: [], walkthrough: false },
    language: { typos: false },
    hygiene: { checkConflicts: false, checkOverlap: false, checkCi: false, migrations: 'off' },
  });

  // On 2026-12-26, gpt-4.1-mini retires 2027-01-14 (19 days away) -> maintainer severity.
  await triagePullRequest({
    client,
    config,
    number: 10,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    log: () => {},
    clock: () => Date.parse('2026-12-26T00:00:00Z'),
  });
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /`gpt-4\.1-mini` has an official retirement date of 2027-01-14/);
  assert.match(comments[0].body, /\*\*Needs a maintainer review\*\*/);
  assert.doesNotMatch(comments[0].body, /\*\*To move forward\*\*/);

  // On 2027-01-15 with recheck: true -> escalates to blocking with past phrasing.
  await triagePullRequest({
    client,
    config,
    number: 10,
    dryRun: false,
    force: false,
    recheck: true,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    log: () => {},
    clock: () => Date.parse('2027-01-15T00:00:00Z'),
  });
  assert.match(comments[0].body, /`gpt-4\.1-mini` reached its official retirement date \(2027-01-14\)/);
  assert.match(comments[0].body, /\*\*To move forward\*\*/);
  assert.equal(statuses.at(-1)?.state, 'failure');
});

test('reviewLocalRepo flags retired models, formats details, and honors rules.retiredModels: false', async () => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'centinela-model-lifecycle-'));
  const git = args =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
  try {
    git(['init', '-b', 'main']);
    await writeFile(path.join(repoDir, 'models.mjs'), "export const CURRENT = 'claude-sonnet-5-5';\n");
    git(['add', '.']);
    git(['commit', '-m', 'chore: init']);

    await writeFile(
      path.join(repoDir, 'models.mjs'),
      "export const PAST = 'gpt-5';\nexport const SOON = 'gpt-4.1-mini';\n"
    );

    const res = await reviewLocalRepo({
      dir: repoDir,
      now: Date.parse('2026-12-26T00:00:00Z'),
      env: {},
      warn: () => {},
    });
    const modelFindings = res.findings.filter(f => f.id === 'model-retired');
    assert.equal(modelFindings.length, 2);
    assert.equal(modelFindings[0].severity, 'blocking');
    assert.match(modelFindings[0].detail, /gpt-5 reached its official retirement date \(2026-12-11\)/);
    assert.match(modelFindings[0].detail, /gpt-6\.2-sol/);
    assert.equal(modelFindings[1].severity, 'maintainer');
    assert.match(modelFindings[1].detail, /gpt-4\.1-mini has an official retirement date of 2027-01-14/);

    // Disabled via config file.
    const cfgPath = path.join(repoDir, 'custom-centinela.json');
    await writeFile(cfgPath, JSON.stringify({ rules: { retiredModels: false } }));
    const disabledRes = await reviewLocalRepo({
      dir: repoDir,
      configFile: cfgPath,
      now: Date.parse('2026-12-26T00:00:00Z'),
      env: {},
      warn: () => {},
    });
    assert.deepEqual(
      disabledRes.findings.filter(f => f.id === 'model-retired'),
      []
    );
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

test('runtime-agnostic barrel exports model-lifecycle API', () => {
  assert.equal(typeof libBarrel.checkRetiredModels, 'function');
  assert.equal(libBarrel.MODEL_LIFECYCLE, MODEL_LIFECYCLE);
});
