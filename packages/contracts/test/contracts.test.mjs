import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  RUN_EVENT_SCHEMA,
  buildRunEvent,
  centinelaSchema,
  estimateCostUsd,
  runEventSchema,
  summarizeUsage,
  validateRunEvent,
} from '../src/index.mjs';

test('packaged schemas stay byte-identical to root schema/ directory', () => {
  for (const name of ['centinela.schema.json', 'run-event.schema.json']) {
    const rootBytes = readFileSync(new URL(`../../../schema/${name}`, import.meta.url), 'utf8');
    const pkgBytes = readFileSync(new URL(`../schema/${name}`, import.meta.url), 'utf8');
    assert.equal(pkgBytes, rootBytes, `${name} drifted from root schema/`);
  }
  assert.equal(runEventSchema.properties.schema.const, RUN_EVENT_SCHEMA);
  assert.equal(typeof centinelaSchema.$schema, 'string');
});

test('buildRunEvent matches the event the Rust core emits, without the login', () => {
  // rust/crates/centinela-core/tests/run_event_contract.rs asserts the same fixture.
  const { input, event } = JSON.parse(
    readFileSync(new URL('./fixtures/run-event.json', import.meta.url), 'utf8')
  );
  assert.deepEqual(buildRunEvent(input), event);
  assert.equal(input.author.login, 'alice');
  assert.equal(JSON.stringify(event).includes('alice'), false);
  assert.deepEqual(validateRunEvent(event), { valid: true, errors: [] });
});

test('summarizeUsage honors scheduled gemini-3.8-flash rate change', () => {
  const calls = [
    {
      model: 'gemini-3.8-flash',
      provider: 'gemini',
      usage: { input: 1_000_000, output: 100_000 },
    },
  ];
  const before = Date.UTC(2026, 11, 31, 23, 59, 59);
  const after = Date.UTC(2027, 0, 1, 0, 0, 0);

  assert.equal(summarizeUsage(calls, { now: before }).usd, 1.125);
  assert.equal(summarizeUsage(calls, { now: after }).usd, 2.25);
});

test('estimateCostUsd honors gemini-helium cache read and 2027-01-12 cache write schedule', () => {
  const usage = {
    input: 1_000_000,
    output: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
  };
  const before = Date.UTC(2027, 0, 11, 23, 59, 59, 999);
  const atCutoff = Date.UTC(2027, 0, 12, 0, 0, 0);

  for (const model of ['gemini-helium', 'gemini-4-helium']) {
    assert.equal(
      estimateCostUsd({ model, provider: 'gemini', usage, now: before }).usd.toFixed(6),
      '10.575000',
      `${model} before cutoff`
    );
    assert.equal(
      estimateCostUsd({ model, provider: 'gemini', usage, now: atCutoff }).usd.toFixed(6),
      '10.950000',
      `${model} at cutoff`
    );
  }
});

test('validateRunEvent rejects extra fields (no code/prose/login leakage)', () => {
  const valid = buildRunEvent({
    phase: 'triage',
    kind: 'issue',
    number: 7,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
  });
  const leaked = { ...valid, diff: 'secret code', authorLogin: 'alice' };
  const result = validateRunEvent(leaked);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(e => e.includes('unexpected property: diff')));
  assert.ok(result.errors.some(e => e.includes('unexpected property: authorLogin')));
});

test('validateRunEvent enforces nested additionalProperties, types, lengths, and status uniqueness', () => {
  const valid = buildRunEvent({
    phase: 'ai-review',
    kind: 'pr',
    number: 9,
    repository: { id: 10, ownerId: 20 },
    findings: [{ id: 'secret-token', severity: 'blocking', isNew: true }],
    size: { label: 'S', lines: 12 },
    usage: [{ model: 'gpt-6-luna', provider: 'openai', usage: { input: 1000, output: 200 } }],
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
  });

  // Nested extra keys in author, repository, findings, counts, engine, size, usage must be rejected.
  const nestedLeaks = [
    { ...valid, author: { ...valid.author, login: 'alice' } },
    { ...valid, repository: { ...valid.repository, fullName: 'org/private' } },
    { ...valid, findings: [{ ...valid.findings[0], diff: '+secret' }] },
    { ...valid, counts: { ...valid.counts, extra: 1 } },
    { ...valid, engine: { ...valid.engine, host: 'internal' } },
    { ...valid, size: { ...valid.size, note: 'too big' } },
    { ...valid, usage: { ...valid.usage, prompt: 'raw code' } },
  ];
  for (const payload of nestedLeaks) {
    const res = validateRunEvent(payload);
    assert.equal(res.valid, false, `expected nested extra key to fail: ${JSON.stringify(payload)}`);
  }

  // Unbounded strings, invalid state/defaultBranch, duplicate status, and missing required fields must fail.
  assert.equal(validateRunEvent({ ...valid, language: 'x'.repeat(81) }).valid, false);
  assert.equal(validateRunEvent({ ...valid, state: 'invalid' }).valid, false);
  assert.equal(validateRunEvent({ ...valid, defaultBranch: 'yes' }).valid, false);
  assert.equal(validateRunEvent({ ...valid, status: ['needs-info', 'needs-info'] }).valid, false);
  assert.equal(validateRunEvent({ ...valid, at: 'not-a-timestamp' }).valid, false);
  const missingAuthor = { ...valid };
  delete missingAuthor.author;
  assert.equal(validateRunEvent(missingAuthor).valid, false);
  const missingLanguage = { ...valid };
  delete missingLanguage.language;
  assert.equal(validateRunEvent(missingLanguage).valid, false);

  // defaultBranch may be omitted (absent before 1.15.0).
  const withoutDefaultBranch = { ...valid };
  delete withoutDefaultBranch.defaultBranch;
  assert.deepEqual(validateRunEvent(withoutDefaultBranch), { valid: true, errors: [] });
});

test('the packaged price table is the Rust core one, row for row', () => {
  // Scheduled rates are written differently in each language; the dated-rate test covers them.
  const priceRows = (path, row) => {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    const rows = [...source.matchAll(row)].map(([, model, rates]) => [
      model,
      ...rates
        .replace(/schedule:[\s\S]*/, '')
        .replaceAll('_', '')
        .match(/\d+(?:\.\d+)?/g)
        .map(Number),
    ]);
    assert.ok(rows.length > 20, `${path} has no price table`);
    return rows;
  };
  assert.deepEqual(
    priceRows('../src/pricing.mjs', /\[\s*\/(.+)\/i,\s*\{([\s\S]*?)\},?\s*\],\n/g),
    priceRows(
      '../../../rust/crates/centinela-core/src/pricing.rs',
      /r"\(\?i\)(.+)",\s*RateSpec \{([\s\S]*?)\},?\s*\),\n/g
    )
  );
});

test('estimateCostUsd charges the long-context rate only above the threshold', () => {
  const cost = input =>
    estimateCostUsd({ model: 'gpt-6.2-sol', provider: 'openai', usage: { input, output: 100_000 } }).usd.toFixed(6);
  assert.equal(cost(200_000), '1.400000');
  assert.equal(cost(300_000), '2.700000');
});

test('estimateCostUsd returns 0 for historical github-models run events', () => {
  const est = estimateCostUsd({
    model: 'gpt-4o',
    provider: 'github-models',
    usage: { input: 1_000_000, output: 500_000, cacheRead: 250_000, cacheWrite: 100_000 },
  });
  assert.deepEqual(est, {
    usd: 0,
    input: 1_000_000,
    output: 500_000,
    cacheRead: 250_000,
    cacheWrite: 100_000,
  });
});

test('package.json exports map has dedicated declaration files for subpaths', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['./run-event'].types, './src/run-event.d.ts');
  assert.equal(pkg.exports['./pricing'].types, './src/pricing.d.ts');
  const runEventDts = readFileSync(new URL('../src/run-event.d.ts', import.meta.url), 'utf8');
  const pricingDts = readFileSync(new URL('../src/pricing.d.ts', import.meta.url), 'utf8');
  assert.ok(!runEventDts.includes('estimateCostUsd'));
  assert.ok(!runEventDts.includes('centinelaSchema'));
  assert.ok(pricingDts.includes('estimateCostUsd'));
});
