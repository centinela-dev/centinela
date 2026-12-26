import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateAiCase,
  formatAiMarkdownScorecard,
  matchesExpectation,
  parseEvalArgs,
  runAiSuite,
} from '../evals/run-eval.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { matcher } from '../src/lib/core.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const aiFixturePath = path.join(root, 'evals/fixtures/ai-cases.json');

function makeMockModel({
  provider = 'anthropic',
  modelName = 'claude-sonnet-5-5',
  responses = [],
  verifierResponses = [],
  includeVerifier = true,
} = {}) {
  let reviewCalls = 0;
  let verifierCalls = 0;
  const capturedPrompts = [];
  const capturedVerifierInputs = [];

  const model = {
    provider,
    beta: {
      messages: {
        stream: params => {
          const idx = reviewCalls++;
          capturedPrompts.push(params);
          const next = responses[idx] ?? responses[responses.length - 1];
          return {
            finalMessage: async () => {
              if (typeof next === 'function') return next(params, idx);
              if (next instanceof Error) throw next;
              return {
                model: next?.model ?? modelName,
                stop_reason: next?.stop_reason ?? 'end_turn',
                usage: next?.usage ?? { input_tokens: 1000, output_tokens: 200 },
                content: [
                  {
                    type: 'text',
                    text:
                      typeof next?.rawText === 'string'
                        ? next.rawText
                        : JSON.stringify({
                            summary: next?.summary ?? 'Review summary.',
                            findings: next?.findings ?? [],
                          }),
                  },
                ],
              };
            },
          };
        },
      },
    },
    get reviewCalls() {
      return reviewCalls;
    },
    get verifierCalls() {
      return verifierCalls;
    },
    capturedPrompts,
    capturedVerifierInputs,
  };

  if (includeVerifier) {
    model.messages = {
      create: async params => {
        const idx = verifierCalls++;
        capturedVerifierInputs.push(params);
        const next = verifierResponses[idx] ?? verifierResponses[verifierResponses.length - 1];
        if (next instanceof Error) throw next;
        return {
          model: next?.model ?? modelName,
          usage: next?.usage ?? { input_tokens: 400, output_tokens: 80 },
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                decisions: next?.decisions ?? [],
              }),
            },
          ],
        };
      },
    };
  }

  return model;
}

function finding(overrides = {}) {
  return {
    file: 'src/app.ts',
    startLine: 0,
    line: 2,
    category: 'security',
    severity: 'maintainer',
    title: 'Sample defect',
    detail: 'Detailed explanation of the defect.',
    suggestion: '',
    ...overrides,
  };
}

function makeClock(steps) {
  let i = 0;
  return () => steps[Math.min(i++, steps.length - 1)];
}

test('ai-cases.json meets benchmark size, diversity, schema, and hygiene invariants', () => {
  const raw = readFileSync(aiFixturePath, 'utf8');
  const cases = JSON.parse(raw);
  const defaults = resolveConfig({});
  const ignored = matcher([...(defaults.size.ignore ?? []), ...(defaults.paths?.generated ?? [])]);

  assert.ok(Array.isArray(cases), 'ai-cases.json must be an array');
  assert.ok(cases.length >= 12 && cases.length <= 15, `expected 12-15 cases, got ${cases.length}`);

  const ids = new Set();
  const defectClasses = new Set();
  let cleanCount = 0;

  for (const entry of cases) {
    assert.equal(typeof entry.id, 'string');
    assert.ok(entry.id.length > 0);
    assert.ok(!ids.has(entry.id), `duplicate fixture id: ${entry.id}`);
    ids.add(entry.id);

    assert.ok(entry.pr && typeof entry.pr.title === 'string' && Number.isInteger(entry.pr.number));
    assert.ok(Array.isArray(entry.files) && entry.files.length > 0, `${entry.id}: files required`);

    for (const file of entry.files) {
      assert.equal(typeof file.filename, 'string');
      assert.ok(!ignored(file.filename), `${entry.id}: ${file.filename} would be ignored by reviewable()`);
      assert.ok(
        typeof file.patch === 'string' && file.patch.includes('@@ '),
        `${entry.id}: ${file.filename} needs a valid unified diff patch`
      );
      if (file.status !== 'removed') {
        assert.equal(
          typeof entry.contents?.[file.filename],
          'string',
          `${entry.id}: contents missing for ${file.filename}`
        );
        if (file.status === 'added') {
          const addedLines = file.patch.split('\n').filter(line => line.startsWith('+'));
          const hunkMatch = file.patch.match(/^@@ -0,0 \+1,(\d+) @@/);
          assert.ok(hunkMatch, `${entry.id}: ${file.filename} needs @@ -0,0 +1,N @@ header`);
          assert.equal(
            Number(hunkMatch[1]),
            addedLines.length,
            `${entry.id}: ${file.filename} hunk line count must match added lines`
          );
          assert.equal(
            file.additions,
            addedLines.length,
            `${entry.id}: ${file.filename} additions must match added lines`
          );
          const addedFromPatch = addedLines.map(line => line.slice(1)).join('\n') + '\n';
          assert.equal(
            entry.contents[file.filename],
            addedFromPatch,
            `${entry.id}: ${file.filename} contents must match added patch lines`
          );
        }
      }
    }

    if (entry.config) {
      assert.doesNotThrow(
        () => resolveConfig(entry.config),
        `${entry.id}: entry.config must pass resolveConfig()`
      );
    }

    if (entry.defectClass) defectClasses.add(entry.defectClass);

    if (entry.clean === true) {
      cleanCount++;
      assert.deepEqual(entry.expect?.mustMatch ?? [], [], `${entry.id}: clean case must not require findings`);
      assert.equal(entry.expect?.maxUnexpectedFindings, 0, `${entry.id}: clean case must forbid unexpected findings`);
      assert.ok(
        (entry.expect?.mustNotMatch ?? []).some(s => s.severity === 'maintainer'),
        `${entry.id}: clean case must reject maintainer findings`
      );
    } else {
      assert.ok((entry.expect?.mustMatch ?? []).length > 0, `${entry.id}: defect case needs mustMatch`);
      for (const spec of entry.expect.mustMatch) {
        assert.ok(
          Array.isArray(spec.allKeywords) && spec.allKeywords.length >= 2,
          `${entry.id}: defect mustMatch should use conjunctive allKeywords`
        );
      }
    }
  }

  assert.ok(ids.has('ai-525-hollow-assertion-and-glossary'), 'keeps original fixture id ai-525');
  assert.ok(ids.has('ai-526-tenant-scope-and-blob'), 'keeps original fixture id ai-526');
  assert.ok(cleanCount >= 4, `expected >= 4 clean-code negatives, got ${cleanCount}`);

  // All 7 required defect classes are represented.
  for (const required of [
    'hollow-tests',
    'race-condition',
    'memory-leak',
    'silent-error-swallowing',
    'rule-violation',
  ]) {
    assert.ok(defectClasses.has(required), `missing defect class: ${required}`);
  }
  assert.ok(
    defectClasses.has('auth-tenant') || defectClasses.has('auth-idor'),
    'missing auth / tenant isolation defect class'
  );
  assert.ok(
    defectClasses.has('sql-injection') && defectClasses.has('command-injection'),
    'missing SQL and command injection defect classes'
  );

  // Zero real credential, token, or private-key formats.
  const forbidden = [
    /sk-ant-[a-z0-9]{10,}/i,
    /sk-proj-[a-z0-9]{10,}/i,
    /AIza[0-9A-Za-z_-]{20,}/,
    /ghp_[0-9A-Za-z]{20,}/,
    /gho_[0-9A-Za-z]{20,}/,
    /github_pat_[0-9A-Za-z_]{20,}/,
    /AKIA[0-9A-Z]{16}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ];
  for (const pattern of forbidden) {
    assert.doesNotMatch(raw, pattern, `ai-cases.json must not match ${pattern}`);
  }
});

test('matchesExpectation supports file, category, severity, OR keywords, and conjunctive allKeywords', () => {
  const sqlFinding = finding({
    file: 'src/db.ts',
    category: 'security',
    severity: 'maintainer',
    title: 'Unparameterized SQL query interpolation',
    detail: 'User input is interpolated directly into a raw SQL query.',
  });

  assert.equal(matchesExpectation(sqlFinding, { file: 'src/db.ts' }), true);
  assert.equal(matchesExpectation(sqlFinding, { file: 'src/other.ts' }), false);
  assert.equal(matchesExpectation(sqlFinding, { category: 'security', severity: 'maintainer' }), true);
  assert.equal(matchesExpectation(sqlFinding, { category: 'memory' }), false);
  assert.equal(matchesExpectation(sqlFinding, { severity: 'suggestion' }), false);

  // OR keywords
  assert.equal(matchesExpectation(sqlFinding, { keywords: ['xss', 'interpolation'] }), true);
  assert.equal(matchesExpectation(sqlFinding, { keywords: ['xss', 'csrf'] }), false);

  // Conjunctive allKeywords: plain strings
  assert.equal(matchesExpectation(sqlFinding, { allKeywords: ['sql', 'interpolat'] }), true);
  assert.equal(matchesExpectation(sqlFinding, { allKeywords: ['sql', 'memory'] }), false);

  // Conjunctive allKeywords: synonym groups
  assert.equal(
    matchesExpectation(sqlFinding, {
      file: 'src/db.ts',
      category: 'security',
      allKeywords: [
        ['sql', 'database'],
        ['inject', 'interpolat', 'parameter'],
      ],
    }),
    true
  );
  assert.equal(
    matchesExpectation(sqlFinding, {
      allKeywords: [
        ['sql', 'database'],
        ['leak', 'timer'],
      ],
    }),
    false
  );
  assert.equal(matchesExpectation(sqlFinding, { allKeywords: [[]] }), false);
});

test('evaluateAiCase handles clean-code FP without double-counting and respects maxUnexpectedFindings', async () => {
  const cleanEntry = {
    id: 'clean-case',
    clean: true,
    pr: { number: 10, title: 'feat: safe query', body: '', head: { sha: '1' }, base: { sha: '0', ref: 'main' } },
    files: [{ filename: 'src/app.ts', status: 'added', additions: 3, deletions: 0, patch: '@@ -0,0 +1,2 @@\n+export const ok = 1;\n' }],
    contents: { 'src/app.ts': 'export const ok = 1;\n' },
    expect: {
      mustMatch: [],
      maxUnexpectedFindings: 0,
      mustNotMatch: [{ severity: 'maintainer' }],
    },
  };

  // Clean case with 0 findings -> PASS
  const cleanPass = await evaluateAiCase(cleanEntry, {
    model: makeMockModel({ responses: [{ findings: [] }] }),
    now: makeClock([100, 250]),
  });
  assert.equal(cleanPass.passed, true);
  assert.equal(cleanPass.clean, true);
  assert.equal(cleanPass.fp, 0);
  assert.equal(cleanPass.cleanFp, 0);
  assert.equal(cleanPass.durationMs, 150);

  // Clean case with 1 hallucinated maintainer finding -> fp = 1 (not 2!), cleanFp = 1
  const cleanFail = await evaluateAiCase(cleanEntry, {
    model: makeMockModel({
      responses: [{ findings: [finding({ severity: 'maintainer' })] }],
    }),
  });
  assert.equal(cleanFail.passed, false);
  assert.equal(cleanFail.fp, 1);
  assert.equal(cleanFail.cleanFp, 1);

  // Defect case with maxUnexpectedFindings = 1 allows 1 unexpected finding, penalizes 2nd
  const defectEntry = {
    id: 'defect-case',
    pr: { number: 11, title: 'feat: query', body: '', head: { sha: '1' }, base: { sha: '0', ref: 'main' } },
    files: [{ filename: 'src/app.ts', status: 'added', additions: 3, deletions: 0, patch: '@@ -0,0 +1,2 @@\n+export const q = 1;\n' }],
    contents: { 'src/app.ts': 'export const q = 1;\n' },
    expect: {
      mustMatch: [{ file: 'src/app.ts', allKeywords: ['sql', 'inject'] }],
      maxUnexpectedFindings: 1,
    },
  };

  const withinBudget = await evaluateAiCase(defectEntry, {
    model: makeMockModel({
      responses: [
        {
          findings: [
            finding({ title: 'SQL injection risk', detail: 'Interpolated query.' }),
            finding({ line: 2, severity: 'suggestion', title: 'Minor nit', detail: 'Rename var.' }),
          ],
        },
      ],
    }),
  });
  assert.equal(withinBudget.passed, true);
  assert.equal(withinBudget.tp, 1);
  assert.equal(withinBudget.fp, 0);

  const overBudget = await evaluateAiCase(defectEntry, {
    model: makeMockModel({
      responses: [
        {
          findings: [
            finding({ title: 'SQL injection risk', detail: 'Interpolated query.' }),
            finding({ line: 2, severity: 'suggestion', title: 'Nit 1', detail: 'A' }),
            finding({ line: 2, severity: 'suggestion', title: 'Nit 2', detail: 'B' }),
          ],
        },
      ],
    }),
  });
  assert.equal(overBudget.passed, false);
  assert.equal(overBudget.fp, 1);
});

test('evaluateAiCase propagates per-case config, rules, glossary, related, and language, and rejects invalid config', async () => {
  const model = makeMockModel({ responses: [{ findings: [] }] });
  const entry = {
    id: 'config-propagation',
    language: 'es',
    packs: ['node-server'],
    pr: { number: 12, title: 'feat: billing', body: '', head: { sha: '1' }, base: { sha: '0', ref: 'main' } },
    files: [
      {
        filename: 'src/integrations/billing.ts',
        status: 'added',
        additions: 2,
        deletions: 0,
        patch: '@@ -0,0 +1,2 @@\n+export const run = () => fetch("https://example.com");\n',
      },
    ],
    contents: { 'src/integrations/billing.ts': 'export const run = () => fetch("https://example.com");\n' },
    related: { 'src/integrations/http.ts': 'export const DEFAULT_TIMEOUT_MS = 5000;\n' },
    rules: [{ file: 'AGENTS.md', text: 'Always pass AbortSignal.timeout.' }],
    glossary: [{ prefer: 'tenant', avoid: 'workspace' }],
    config: {
      ai: {
        pathInstructions: [
          {
            paths: ['src/integrations/**'],
            instructions: 'Require explicit fetch timeout in integrations.',
          },
        ],
      },
    },
    expect: { mustMatch: [] },
  };

  await evaluateAiCase(entry, { model, tier: 'deep' });
  const sent = model.capturedPrompts[0];
  const promptText = Array.isArray(sent.messages[0].content)
    ? sent.messages[0].content.map(b => b.text).join('\n')
    : sent.messages[0].content;

  assert.match(promptText, /Require explicit fetch timeout in integrations\./);
  assert.match(promptText, /Always pass AbortSignal\.timeout\./);
  assert.match(promptText, /Prefer "tenant" over "workspace"/);
  assert.match(promptText, /DEFAULT_TIMEOUT_MS/);
  assert.match(promptText, /Detected stack: node-server/);
  assert.match(promptText, /Write summary, title and detail in .*Spanish/);
  assert.equal(sent.model, 'claude-opus-5-5');

  await assert.rejects(
    () =>
      evaluateAiCase(
        { ...entry, config: { unknownTopLevelKey: true } },
        { model: makeMockModel() }
      ),
    /unknown config key/i
  );
});

test('evaluateAiCase verify toggle runs critic pass, drops clean FP, and accumulates tokens/cost', async () => {
  const cleanEntry = {
    id: 'clean-verified',
    clean: true,
    pr: { number: 20, title: 'feat: safe', body: '', head: { sha: '1' }, base: { sha: '0', ref: 'main' } },
    files: [{ filename: 'src/app.ts', status: 'added', additions: 2, deletions: 0, patch: '@@ -0,0 +1,2 @@\n+export const x = 1;\n' }],
    contents: { 'src/app.ts': 'export const x = 1;\n' },
    expect: { mustMatch: [], maxUnexpectedFindings: 0, mustNotMatch: [{ severity: 'maintainer' }] },
  };

  // verify: false skips verifier even when a finding is present
  const unverifiedModel = makeMockModel({
    responses: [{ findings: [finding()], usage: { input_tokens: 1000, output_tokens: 200 } }],
    verifierResponses: [{ decisions: [{ index: 0, keep: false, reason: 'False positive' }] }],
  });
  const unverified = await evaluateAiCase(cleanEntry, { model: unverifiedModel, verify: false });
  assert.equal(unverifiedModel.verifierCalls, 0);
  assert.equal(unverified.passed, false);
  assert.equal(unverified.cleanFp, 1);
  assert.equal(unverified.verifiedDropped, 0);

  // verify: true drops the hallucinated finding -> case transitions FAIL -> PASS
  const verifiedModel = makeMockModel({
    provider: 'anthropic',
    modelName: 'claude-sonnet-5-5',
    responses: [{ findings: [finding()], usage: { input_tokens: 1000, output_tokens: 200 } }],
    verifierResponses: [
      {
        usage: { input_tokens: 500, output_tokens: 100 },
        decisions: [{ index: 0, keep: false, reason: 'Not a real bug' }],
      },
    ],
  });
  const verified = await evaluateAiCase(cleanEntry, { model: verifiedModel, verify: true });
  assert.equal(verifiedModel.verifierCalls, 1);
  assert.equal(verified.passed, true);
  assert.equal(verified.cleanFp, 0);
  assert.equal(verified.fp, 0);
  assert.equal(verified.verifiedDropped, 1);
  assert.equal(verified.usage.input, 1500);
  assert.equal(verified.usage.output, 300);
  // sonnet-5-5 pricing: $2/1M input, $10/1M output -> (1500*2 + 300*10)/1e6 = 0.006
  assert.ok(Math.abs(verified.costUsd - 0.006) < 1e-9);

  // verify: true with empty findings does NOT call verifier
  const emptyModel = makeMockModel({ responses: [{ findings: [] }] });
  const emptyVerified = await evaluateAiCase(cleanEntry, { model: emptyModel, verify: true });
  assert.equal(emptyModel.verifierCalls, 0);
  assert.equal(emptyVerified.verifiedDropped, 0);

  // verify: true degrades gracefully when mock lacks messages.create
  const minimalModel = makeMockModel({
    includeVerifier: false,
    responses: [{ findings: [finding()] }],
  });
  const degraded = await evaluateAiCase(cleanEntry, { model: minimalModel, verify: true });
  assert.equal(degraded.passed, false);
  assert.equal(degraded.verifiedDropped, 0);
  assert.equal(degraded.error, null);

  // verify: true still runs verifier even when config.ai.verify === false
  const overriddenModel = makeMockModel({
    responses: [{ findings: [finding()], usage: { input_tokens: 800, output_tokens: 150 } }],
    verifierResponses: [
      {
        usage: { input_tokens: 300, output_tokens: 60 },
        decisions: [{ index: 0, keep: false, reason: 'False positive' }],
      },
    ],
  });
  const overridden = await evaluateAiCase(
    { ...cleanEntry, config: { ai: { verify: false } } },
    { model: overriddenModel, verify: true, config: { ai: { verify: false } } }
  );
  assert.equal(overriddenModel.verifierCalls, 1);
  assert.equal(overridden.passed, true);
  assert.equal(overridden.cleanFp, 0);
  assert.equal(overridden.verifiedDropped, 1);
});

test('runAiSuite aggregates clean FP, pricing (priced/unpriced/github-models), odd/even median latency, and error resilience', async () => {
  const cleanFixture = path.join(root, 'evals/fixtures/ai-cases.json');
  const allCases = JSON.parse(readFileSync(cleanFixture, 'utf8'));
  // 1. Single defect case returning empty findings on github-models -> costUsd=0
  const singleDefect = await evaluateAiCase(allCases[0], {
    model: makeMockModel({
      provider: 'github-models',
      modelName: 'openai/gpt-4.1-mini',
      responses: [{ findings: [], usage: { input_tokens: 500, output_tokens: 50 } }],
    }),
  });
  assert.equal(singleDefect.tp, 0);
  assert.equal(singleDefect.fn, 1);
  assert.equal(singleDefect.fp, 0);
  assert.equal(singleDefect.costUsd, 0);

  // 2. Unpriced custom model propagates costUsd: null
  const unpricedRes = await evaluateAiCase(allCases[0], {
    model: makeMockModel({
      provider: 'openai',
      modelName: 'custom-local-model',
      responses: [{ model: 'custom-local-model', findings: [], usage: { input_tokens: 500, output_tokens: 50 } }],
    }),
  });
  assert.equal(unpricedRes.costUsd, null);

  // 3. Error resilience: refusal, truncated, unreadable, thrown exception do not abort suite
  const errorModel = makeMockModel({
    provider: 'openai',
    modelName: 'gpt-4.1-mini',
    responses: [
      { stop_reason: 'refusal', usage: { input_tokens: 100, output_tokens: 10 } },
      { stop_reason: 'max_tokens', usage: { input_tokens: 200, output_tokens: 20 } },
      { rawText: '{not-valid-json', usage: { input_tokens: 300, output_tokens: 30 } },
      new Error('upstream 503'),
      ...allCases.slice(4).map(() => ({ findings: [], usage: { input_tokens: 100, output_tokens: 20 } })),
    ],
  });
  // 14 cases => 28 clock ticks (2 per case), durations: 10, 20, ..., 140 => even median = (70 + 80) / 2 = 75
  const evenTicks = [];
  for (let i = 0; i < allCases.length; i++) {
    evenTicks.push(i * 1000, i * 1000 + (i + 1) * 10);
  }
  const suite = await runAiSuite({
    model: errorModel,
    fixturePath: cleanFixture,
    now: makeClock(evenTicks),
  });
  assert.equal(suite.results.length, allCases.length);
  assert.equal(suite.results[0].error, 'refusal');
  assert.equal(suite.results[1].error, 'truncated');
  assert.equal(suite.results[2].error, 'unreadable');
  assert.equal(suite.results[3].error, 'upstream 503');
  assert.equal(suite.passed, false);
  assert.equal(suite.cleanCases, allCases.filter(c => c.clean).length);
  assert.equal(suite.cleanFp, 0);
  assert.equal(suite.cleanFailedCases, 0);
  assert.equal(suite.medianLatencyMs, 75);
  assert.equal(suite.provider, 'openai');
  assert.equal(suite.model, 'gpt-4.1-mini');
  assert.ok(typeof suite.costUsd === 'number' && suite.costUsd > 0);
});

test('runAiSuite propagates costUsd: null, f1=0 edge cases, and cleanFailedCases counts', async () => {
  const allCases = JSON.parse(readFileSync(aiFixturePath, 'utf8'));
  const twoDefects = allCases.filter(c => !c.clean).slice(0, 2);
  const twoClean = allCases.filter(c => c.clean).slice(0, 2);
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-ai-eval-edge-'));
  const defectFile = path.join(dir, 'defects-2.json');
  const cleanFile = path.join(dir, 'clean-2.json');
  writeFileSync(
    defectFile,
    JSON.stringify(
      twoDefects.map(c => ({ ...c, expect: { ...c.expect, maxUnexpectedFindings: 0 } }))
    )
  );
  writeFileSync(cleanFile, JSON.stringify(twoClean));

  try {
    // Mixed priced + unpriced cases -> suite.costUsd === null, defect-only empty findings -> f1 === 0
    const mixedEmpty = await runAiSuite({
      model: makeMockModel({
        provider: 'openai',
        modelName: 'gpt-4.1-mini',
        responses: [
          { model: 'gpt-4.1-mini', findings: [], usage: { input_tokens: 500, output_tokens: 50 } },
          { model: 'custom-local-model', findings: [], usage: { input_tokens: 500, output_tokens: 50 } },
        ],
      }),
      fixturePath: defectFile,
    });
    assert.equal(mixedEmpty.costUsd, null);
    assert.equal(mixedEmpty.tp, 0);
    assert.ok(mixedEmpty.fn > 0);
    assert.equal(mixedEmpty.fp, 0);
    assert.equal(mixedEmpty.precision, 1);
    assert.equal(mixedEmpty.recall, 0);
    assert.equal(mixedEmpty.f1, 0);

    // Zero-TP / nonzero-FP run (precision=0, recall=0) -> f1 === 0 (never NaN)
    const zeroTpFp = await runAiSuite({
      model: makeMockModel({
        provider: 'openai',
        modelName: 'gpt-4.1-mini',
        responses: [
          {
            findings: [
              finding({
                file: twoDefects[0].files[0].filename,
                title: 'Unrelated nit',
                detail: 'Completely unrelated.',
              }),
            ],
          },
          { findings: [] },
        ],
      }),
      fixturePath: defectFile,
    });
    assert.equal(zeroTpFp.tp, 0);
    assert.equal(zeroTpFp.fp, 1);
    assert.equal(zeroTpFp.precision, 0);
    assert.equal(zeroTpFp.recall, 0);
    assert.equal(zeroTpFp.f1, 0);

    // 2 clean PRs where 1 emits 3 unexpected findings -> cleanFp=3, cleanFailedCases=1, cleanCases=2
    const multiCleanFp = await runAiSuite({
      model: makeMockModel({
        provider: 'anthropic',
        modelName: 'claude-sonnet-5-5',
        responses: [
          {
            findings: [
              finding({ file: twoClean[0].files[0].filename, line: 2, title: 'FP 1' }),
              finding({ file: twoClean[0].files[0].filename, line: 3, title: 'FP 2' }),
              finding({ file: twoClean[0].files[0].filename, line: 4, title: 'FP 3' }),
            ],
          },
          { findings: [] },
        ],
      }),
      fixturePath: cleanFile,
    });
    assert.equal(multiCleanFp.cleanCases, 2);
    assert.equal(multiCleanFp.cleanFp, 3);
    assert.equal(multiCleanFp.cleanFailedCases, 1);
    const md = formatAiMarkdownScorecard(multiCleanFp);
    assert.match(md, /\| 3 \(1\/2 PRs\) \|/);
    assert.doesNotMatch(md, /\| 3\/2 \|/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runAiSuite computes exact odd-length medianLatencyMs and clean-only F1=1', async () => {
  const cleanCases = JSON.parse(readFileSync(aiFixturePath, 'utf8')).filter(c => c.clean).slice(0, 3);
  assert.equal(cleanCases.length, 3);
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-ai-eval-'));
  const file = path.join(dir, 'clean-3.json');
  writeFileSync(file, JSON.stringify(cleanCases));
  try {
    // Durations: 300, 100, 200 -> odd median = 200
    const suite = await runAiSuite({
      model: makeMockModel({
        provider: 'anthropic',
        modelName: 'claude-sonnet-5-5',
        responses: [{ findings: [] }, { findings: [] }, { findings: [] }],
      }),
      fixturePath: file,
      now: makeClock([0, 300, 1000, 1100, 2000, 2200]),
    });
    assert.equal(suite.passed, true);
    assert.equal(suite.precision, 1);
    assert.equal(suite.recall, 1);
    assert.equal(suite.f1, 1);
    assert.equal(suite.cleanCases, 3);
    assert.equal(suite.cleanFp, 0);
    assert.equal(suite.cleanFailedCases, 0);
    assert.equal(suite.medianLatencyMs, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatAiMarkdownScorecard formats single and multi-provider runs, n/a USD, $0.0000, and escapes pipes', () => {
  const baseRun = {
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    tier: 'fast',
    verify: true,
    results: [{ passed: true }, { passed: true }, { passed: false }],
    precision: 0.9,
    recall: 0.85,
    f1: 0.8742857,
    cleanCases: 4,
    cleanFp: 1,
    cleanFailedCases: 1,
    verifiedDropped: 2,
    medianLatencyMs: 1234.6,
    inputTokens: 12500,
    outputTokens: 3400,
    costUsd: 0.059,
  };

  const single = formatAiMarkdownScorecard(baseRun);
  assert.match(single, /^\| Provider \| Model \| Tier \| Verify \| Passed \| Precision \| Recall \| F1 \| Clean FP \| Dropped \| Median Latency \| Tokens \(in\/out\) \| Cost \(USD\) \|/m);
  assert.match(single, /\| anthropic \| claude-sonnet-5-5 \| fast \| on \| 2\/3 \| 90\.0% \| 85\.0% \| 87\.4% \| 1 \(1\/4 PRs\) \| 2 \| 1235 ms \| 12,500 \/ 3,400 \| \$0\.0590 \|/);

  const multi = formatAiMarkdownScorecard([
    baseRun,
    {
      ...baseRun,
      provider: 'github-models',
      model: 'openai/gpt-4.1-mini',
      verify: false,
      cleanCases: 2,
      cleanFp: 5,
      cleanFailedCases: 1,
      costUsd: 0,
    },
    {
      ...baseRun,
      provider: 'openai',
      model: 'custom|local-model',
      costUsd: null,
    },
  ]);

  assert.match(multi, /\| github-models \| openai\/gpt-4\.1-mini \| fast \| off \|.*\| 5 \(1\/2 PRs\) \|.*\| \$0\.0000 \|/);
  assert.match(multi, /\| openai \| custom\\\|local-model \| fast \| on \|.*\| n\/a \|/);
});

test('parseEvalArgs parses valid CLI flags and rejects invalid options', () => {
  assert.deepEqual(parseEvalArgs([]), {
    ai: false,
    verify: false,
    markdown: false,
    tier: 'fast',
    providers: [],
    fixture: null,
    help: false,
  });

  assert.deepEqual(
    parseEvalArgs([
      '--ai',
      '--verify',
      '--markdown',
      '--tier',
      'deep',
      '--providers',
      'Anthropic, openai, gemini, openai',
      '--fixture',
      'evals/fixtures/custom.json',
    ]),
    {
      ai: true,
      verify: true,
      markdown: true,
      tier: 'deep',
      providers: ['anthropic', 'openai', 'gemini'],
      fixture: 'evals/fixtures/custom.json',
      help: false,
    }
  );

  assert.deepEqual(
    parseEvalArgs(['--ai', '--tier=fast', '--providers=github-models', '--fixture=a.json']),
    {
      ai: true,
      verify: false,
      markdown: false,
      tier: 'fast',
      providers: ['github-models'],
      fixture: 'a.json',
      help: false,
    }
  );

  assert.equal(parseEvalArgs(['--help']).help, true);
  assert.equal(parseEvalArgs(['-h']).help, true);

  assert.throws(() => parseEvalArgs(['--tier', 'ultra']), /--tier/i);
  assert.throws(() => parseEvalArgs(['--tier']), /--tier/i);
  assert.throws(() => parseEvalArgs(['--providers', 'auto']), /--providers/i);
  assert.throws(() => parseEvalArgs(['--providers', 'anthropic,bogus']), /--providers/i);
  assert.throws(() => parseEvalArgs(['--providers']), /--providers/i);
  assert.throws(() => parseEvalArgs(['--fixture']), /--fixture/i);
  assert.throws(() => parseEvalArgs(['--unknown-flag']), /unknown/i);

  // AI-only flags must fail fast when --ai is omitted
  assert.throws(() => parseEvalArgs(['--verify']), /--ai/);
  assert.throws(() => parseEvalArgs(['--markdown']), /--ai/);
  assert.throws(() => parseEvalArgs(['--providers', 'openai']), /--ai/);
  assert.throws(() => parseEvalArgs(['--tier', 'deep']), /--ai/);
  assert.throws(() => parseEvalArgs(['--tier=fast']), /--ai/);
  assert.throws(() => parseEvalArgs(['--providers', 'openai', '--markdown']), /--ai/);
});

test('run-eval CLI handles --help, rejects invalid flags, and fails fast on unconfigured --providers', () => {
  const cliPath = path.join(root, 'evals/run-eval.mjs');
  const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /--ai/);
  assert.match(helpOut, /--verify/);
  assert.match(helpOut, /--markdown/);
  assert.match(helpOut, /--providers/);

  const badFlag = spawnSync(process.execPath, [cliPath, '--tier', 'bogus'], { encoding: 'utf8' });
  assert.equal(badFlag.status, 1);
  assert.match(badFlag.stderr, /Invalid --tier/);

  const missingAi = spawnSync(process.execPath, [cliPath, '--providers', 'openai', '--markdown'], {
    encoding: 'utf8',
  });
  assert.equal(missingAi.status, 1);
  assert.match(missingAi.stderr, /--ai/);

  const unconfigured = spawnSync(
    process.execPath,
    [cliPath, '--ai', '--providers', 'anthropic,openai', '--markdown'],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    }
  );
  assert.equal(unconfigured.status, 1);
  assert.match(unconfigured.stderr, /Provider "anthropic" is not configured/);
  assert.match(unconfigured.stderr, /ANTHROPIC_API_KEY/);
  assert.equal(unconfigured.stdout.trim(), '');
});
