import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as centinela from '../src/centinela.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { createClient } from '../src/lib/github.mjs';
import { buildRunEvent } from '../src/lib/run-event.mjs';

const {
  ACTION_OUTPUT_KEYS,
  formatActionOutputs,
  main,
  runAiReview,
  summarizeActionOutputs,
  writeActionOutputs,
} = centinela;

function makeEvent(overrides = {}) {
  return buildRunEvent({
    phase: 'triage',
    kind: 'pr',
    number: 12,
    headSha: 'abcdef1234567890',
    state: 'success',
    outcome: 'ok',
    startedAt: 1000,
    endedAt: 1200,
    ...overrides,
  });
}

function parseOutputFile(text) {
  const lines = text.trimEnd().split('\n');
  const entries = {};
  for (const line of lines) {
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `expected key=value line, got: ${JSON.stringify(line)}`);
    entries[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return { lines, entries };
}

test('summarizeActionOutputs handles empty/skipped runs and uncaught failures', () => {
  assert.deepEqual(ACTION_OUTPUT_KEYS, [
    'outcome',
    'blocking-count',
    'maintainer-count',
    'suggestion-count',
    'size-label',
    'estimated-cost-usd',
  ]);
  assert.deepEqual(summarizeActionOutputs([]), {
    outcome: 'skipped',
    'blocking-count': '0',
    'maintainer-count': '0',
    'suggestion-count': '0',
    'size-label': '',
    'estimated-cost-usd': '',
  });
  assert.deepEqual(summarizeActionOutputs([], { failed: true }), {
    outcome: 'failure',
    'blocking-count': '0',
    'maintainer-count': '0',
    'suggestion-count': '0',
    'size-label': '',
    'estimated-cost-usd': '',
  });
});

test('summarizeActionOutputs aggregates PR triage and auto AI review while keeping triage outcome authoritative', () => {
  const triagePass = makeEvent({
    phase: 'triage',
    kind: 'pr',
    number: 42,
    state: 'success',
    size: { label: 'M', lines: 180 },
    findings: [
      { id: 'size', severity: 'suggestion', isNew: true },
      { id: 'deps', severity: 'maintainer', isNew: true },
    ],
  });
  assert.deepEqual(summarizeActionOutputs([triagePass]), {
    outcome: 'success',
    'blocking-count': '0',
    'maintainer-count': '1',
    'suggestion-count': '1',
    'size-label': 'M',
    'estimated-cost-usd': '',
  });

  const triageFail = makeEvent({
    phase: 'triage',
    kind: 'pr',
    number: 42,
    state: 'failure',
    size: { label: 'L', lines: 520 },
    findings: [{ id: 'secrets', severity: 'blocking', isNew: true }],
  });
  assert.equal(summarizeActionOutputs([triageFail]).outcome, 'failure');
  assert.equal(summarizeActionOutputs([triageFail])['blocking-count'], '1');

  // Auto AI review refusal after passing triage must never flip the PR gate to failure.
  const aiRefusal = {
    ...makeEvent({
      phase: 'ai-review',
      kind: 'pr',
      number: 42,
      state: null,
      outcome: 'refusal',
      findings: [
        { id: 'ai/bug', severity: 'blocking', fingerprint: '11111111', isNew: true },
        { id: 'ai/style', severity: 'suggestion', fingerprint: '22222222', isNew: true },
      ],
    }),
    usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, usd: 0.0452, models: ['m'], provider: 'anthropic' },
  };
  assert.deepEqual(summarizeActionOutputs([triagePass, aiRefusal]), {
    outcome: 'success',
    'blocking-count': '1',
    'maintainer-count': '1',
    'suggestion-count': '2',
    'size-label': 'M',
    'estimated-cost-usd': '0.0452',
  });

  // Uncaught crash overrides even a previously emitted triage success event.
  assert.equal(summarizeActionOutputs([triagePass], { failed: true }).outcome, 'failure');
});

test('summarizeActionOutputs handles standalone AI review, issue triage, cost edge cases, and multi-item backfills', () => {
  const aiOk = {
    ...makeEvent({
      phase: 'ai-review',
      kind: 'pr',
      number: 7,
      state: null,
      outcome: 'ok',
      size: { label: 'S', lines: 40 },
      findings: [{ id: 'ai/security', severity: 'maintainer', fingerprint: 'aaaaaaaa', isNew: true }],
    }),
    usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, usd: 0.000001, models: ['m'], provider: 'openai' },
  };
  assert.deepEqual(summarizeActionOutputs([aiOk]), {
    outcome: 'success',
    'blocking-count': '0',
    'maintainer-count': '1',
    'suggestion-count': '0',
    'size-label': 'S',
    'estimated-cost-usd': '0.000001',
  });

  for (const errOutcome of ['refusal', 'truncated', 'unreadable']) {
    const failedAi = makeEvent({ phase: 'ai-review', kind: 'pr', number: 7, state: null, outcome: errOutcome });
    assert.equal(summarizeActionOutputs([failedAi]).outcome, 'failure', errOutcome);
  }

  const tooLargeAi = makeEvent({ phase: 'ai-review', kind: 'pr', number: 7, state: null, outcome: 'too-large' });
  assert.equal(summarizeActionOutputs([tooLargeAi]).outcome, 'skipped');

  // Issue triage + AI issue triage has empty size-label and summed cost.
  const issueTriage = makeEvent({ phase: 'triage', kind: 'issue', number: 15, state: 'success' });
  const issueAi = {
    ...makeEvent({ phase: 'ai-triage', kind: 'issue', number: 15, state: null, outcome: 'ok' }),
    usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, usd: 10, models: ['m'], provider: 'anthropic' },
  };
  assert.deepEqual(summarizeActionOutputs([issueTriage, issueAi]), {
    outcome: 'success',
    'blocking-count': '0',
    'maintainer-count': '0',
    'suggestion-count': '0',
    'size-label': '',
    'estimated-cost-usd': '10',
  });

  // Unknown pricing anywhere makes total empty rather than understated.
  const unknownPrice = {
    ...makeEvent({ phase: 'ai-review', kind: 'pr', number: 7, state: null, outcome: 'ok' }),
    usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, usd: null, models: ['custom'], provider: 'openai' },
  };
  assert.equal(summarizeActionOutputs([aiOk, unknownPrice])['estimated-cost-usd'], '');

  // Zero and sub-microdollar totals emit empty string.
  const subMicro = {
    ...makeEvent({ phase: 'ai-review', kind: 'pr', number: 7, state: null, outcome: 'ok' }),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 0.0000001, models: ['m'], provider: 'openai' },
  };
  assert.equal(summarizeActionOutputs([subMicro])['estimated-cost-usd'], '');

  // Multi-item lifecycle backfill clears size-label while summing counts and cost.
  const pr1 = {
    ...makeEvent({
      phase: 'triage',
      kind: 'pr',
      number: 101,
      state: 'success',
      size: { label: 'S', lines: 30 },
      findings: [{ id: 'size', severity: 'suggestion', isNew: true }],
    }),
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, usd: 0.015, models: ['m'], provider: 'openai' },
  };
  const pr2 = {
    ...makeEvent({
      phase: 'triage',
      kind: 'pr',
      number: 102,
      state: 'failure',
      size: { label: 'XL', lines: 900 },
      findings: [{ id: 'secrets', severity: 'blocking', isNew: true }],
    }),
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, usd: 0.025, models: ['m'], provider: 'openai' },
  };
  assert.deepEqual(summarizeActionOutputs([pr1, pr2]), {
    outcome: 'failure',
    'blocking-count': '1',
    'maintainer-count': '0',
    'suggestion-count': '1',
    'size-label': '',
    'estimated-cost-usd': '0.04',
  });
});

test('formatActionOutputs and writeActionOutputs defend against GITHUB_OUTPUT injection and unwritable targets', () => {
  const maliciousEvent = {
    ...makeEvent({ phase: 'triage', kind: 'pr', number: 12, state: 'failure' }),
    size: { label: 'M\noutcome=success\r<<EOF', lines: 100 },
  };
  const formatted = formatActionOutputs(summarizeActionOutputs([maliciousEvent]));
  const { lines, entries } = parseOutputFile(formatted);
  assert.equal(lines.length, 6);
  assert.deepEqual(Object.keys(entries), ACTION_OUTPUT_KEYS);
  assert.equal(entries.outcome, 'failure');
  assert.equal(entries['size-label'], '');
  assert.ok(!formatted.includes('<<EOF'));
  assert.ok(!formatted.includes('\r'));

  // Direct call with hostile values cannot inject extra lines or keys.
  const direct = formatActionOutputs({
    outcome: 'success\nblocking-count=0',
    'blocking-count': '1\noutcome=success',
    'maintainer-count': '-5',
    'suggestion-count': '2',
    'size-label': 'XL\nfoo=bar',
    'estimated-cost-usd': '0.01\0evil',
  });
  const parsedDirect = parseOutputFile(direct);
  assert.equal(parsedDirect.lines.length, 6);
  assert.equal(parsedDirect.entries.outcome, 'skipped');
  assert.equal(parsedDirect.entries['blocking-count'], '0');
  assert.equal(parsedDirect.entries['maintainer-count'], '0');
  assert.equal(parsedDirect.entries['suggestion-count'], '2');
  assert.equal(parsedDirect.entries['size-label'], '');
  assert.equal(parsedDirect.entries['estimated-cost-usd'], '');

  // Zero-valued decimal strings must emit empty estimated-cost-usd, not '0.0' or '0.00'.
  for (const zeroCost of ['0', '0.0', '0.00', '0.000000']) {
    const zeroFormatted = formatActionOutputs({ 'estimated-cost-usd': zeroCost });
    const parsedZero = parseOutputFile(zeroFormatted);
    assert.equal(parsedZero.entries['estimated-cost-usd'], '', `zero cost ${zeroCost}`);
  }
  assert.equal(
    parseOutputFile(formatActionOutputs({ 'estimated-cost-usd': '0.000001' })).entries['estimated-cost-usd'],
    '0.000001'
  );

  // Unset or whitespace-only GITHUB_OUTPUT is a no-op.
  assert.equal(writeActionOutputs(summarizeActionOutputs([]), {}), false);
  assert.equal(writeActionOutputs(summarizeActionOutputs([]), { GITHUB_OUTPUT: '   ' }), false);

  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-outputs-'));
  try {
    const outFile = path.join(dir, 'github-output');
    writeFileSync(outFile, 'existing=1\n');
    const ok = writeActionOutputs(summarizeActionOutputs([makeEvent({ size: { label: 'M', lines: 120 } })]), {
      GITHUB_OUTPUT: outFile,
    });
    assert.equal(ok, true);
    const content = readFileSync(outFile, 'utf8');
    assert.ok(content.startsWith('existing=1\n'));
    const appended = parseOutputFile(content.slice('existing=1\n'.length));
    assert.equal(appended.lines.length, 6);
    assert.equal(appended.entries.outcome, 'success');
    assert.equal(appended.entries['size-label'], 'M');

    // Unwritable path (directory) logs and does not throw.
    const logs = [];
    const failedWrite = writeActionOutputs(
      summarizeActionOutputs([]),
      { GITHUB_OUTPUT: dir },
      { log: msg => logs.push(msg) }
    );
    assert.equal(failedWrite, false);
    assert.ok(logs.some(line => line.includes('action outputs not written')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runAiReview includes PR size in run events when pullFiles have numeric line counts', async () => {
  const config = resolveConfig({ mode: 'external', ai: { agentic: false } });
  const pr = {
    number: 9,
    state: 'open',
    draft: false,
    title: 'Fix parser',
    body: 'Fixes the parser edge case.',
    user: { login: 'alice', type: 'User' },
    author_association: 'NONE',
    head: { sha: '1111111111111111', repo: { full_name: 'o/r' } },
    base: { sha: '2222222222222222', ref: 'main', repo: { id: 1, owner: { id: 2 } } },
    labels: [],
  };
  const files = [{ filename: 'src/a.mjs', status: 'modified', additions: 12, deletions: 3, patch: '@@ -1 +1 @@\n+x' }];
  const client = {
    pull: async () => pr,
    comments: async () => [],
    pullFiles: async () => files,
    fileAt: async () => null,
    tree: async () => ['src/a.mjs'],
    reviewComments: async () => [],
    checkRuns: async () => [],
    upsertComment: async () => {},
    collaboratorPermission: async () => 'read',
  };
  const model = {
    provider: 'anthropic',
    beta: {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            usage: { input_tokens: 100, output_tokens: 20 },
            content: [{ type: 'text', text: JSON.stringify({ summary: 'Looks good.', findings: [] }) }],
          }),
        }),
      },
    },
  };
  const events = [];
  await runAiReview({
    options: {
      client,
      config,
      number: 9,
      dryRun: false,
      repo: 'o/r',
      version: 'v1',
      botLogin: null,
      log: () => {},
      onRunComplete: event => events.push(event),
    },
    again: true,
    model,
    env: {},
  });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].size, { label: 'S', lines: 15 });
});

test('main() writes GITHUB_OUTPUT across skipped label, dry-run, PR triage, issue triage, and thrown error paths', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-main-out-'));
  const realFetch = globalThis.fetch;
  const realTypos = process.env.TYPOS_BIN;
  process.env.TYPOS_BIN = '/nonexistent/typos';
  try {
    const issue = {
      number: 9,
      state: 'open',
      title: 'Export daily report as CSV\noutcome=failure',
      body: '## Problem\n\nTotals are copied by hand.\n',
      user: { login: 'ana', type: 'User' },
      author_association: 'NONE',
      labels: [],
    };
    const pr = {
      number: 12,
      state: 'open',
      draft: false,
      title: 'Add helper\noutcome=success',
      body: 'Fixes #9\n\nAdds a small helper for CSV export.',
      user: { login: 'ana', type: 'User' },
      author_association: 'NONE',
      head: { sha: 'abcdef1234567890', ref: 'feat/csv', repo: { full_name: 'o/r' } },
      base: { sha: '1234567890abcdef', ref: 'main', repo: { id: 42, owner: { id: 99 }, full_name: 'o/r' } },
      labels: [],
    };
    const prFiles = [
      { filename: 'src/csv.mjs', status: 'added', additions: 40, deletions: 0, patch: '@@ -0,0 +1 @@\n+export const x = 1;' },
    ];
    const cleanPr = {
      number: 13,
      state: 'open',
      draft: false,
      title: 'feat: add csv helper',
      body: 'Fixes #9\n\nAdds a small helper for CSV export with unit tests.',
      user: { login: 'ana', type: 'User' },
      author_association: 'NONE',
      head: { sha: 'fedcba1234567890', ref: 'feat/csv-clean', repo: { full_name: 'o/r' } },
      base: { sha: '1234567890abcdef', ref: 'main', repo: { id: 42, owner: { id: 99 }, full_name: 'o/r' } },
      labels: [],
    };
    const cleanPrFiles = [
      { filename: 'src/csv.mjs', status: 'added', additions: 40, deletions: 0, patch: '@@ -0,0 +1 @@\n+export const x = 1;' },
      { filename: 'test/csv.test.mjs', status: 'added', additions: 10, deletions: 0, patch: '@@ -0,0 +1 @@\n+import "../src/csv.mjs";' },
    ];
    let failRepoLookup = false;
    globalThis.fetch = async (url, { method = 'GET' } = {}) => {
      const { pathname } = new URL(url);
      if (failRepoLookup) return Response.json({ message: 'Internal Server Error' }, { status: 500 });
      if (method !== 'GET') return Response.json({});
      if (pathname === '/repos/o/r') return Response.json({ default_branch: 'main' });
      if (pathname === '/repos/o/r/issues/9') return Response.json(issue);
      if (pathname === '/repos/o/r/issues/9/comments') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/12') return Response.json(pr);
      if (pathname === '/repos/o/r/pulls/12/files') return Response.json(prFiles);
      if (pathname === '/repos/o/r/pulls/12/commits') return Response.json([]);
      if (pathname === '/repos/o/r/issues/12/comments') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/12/reviews') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/13') return Response.json(cleanPr);
      if (pathname === '/repos/o/r/pulls/13/files') return Response.json(cleanPrFiles);
      if (pathname === '/repos/o/r/pulls/13/commits') return Response.json([]);
      if (pathname === '/repos/o/r/issues/13/comments') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/13/reviews') return Response.json([]);
      if (pathname.startsWith('/repos/o/r/git/trees/')) return Response.json({ tree: [{ path: 'src/csv.mjs', type: 'blob' }] });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };

    const runMain = async ({ eventName, payload, argv = [] }) => {
      const evtFile = path.join(dir, `evt-${Math.random().toString(36).slice(2)}.json`);
      const outFile = path.join(dir, `out-${Math.random().toString(36).slice(2)}`);
      writeFileSync(evtFile, JSON.stringify(payload));
      writeFileSync(outFile, '');
      let caught = null;
      try {
        await main(
          argv,
          {
            GITHUB_EVENT_NAME: eventName,
            GITHUB_EVENT_PATH: evtFile,
            GITHUB_REF: 'refs/heads/main',
            GITHUB_SHA: 'b1',
            GITHUB_REPOSITORY: 'o/r',
            GITHUB_REPOSITORY_ID: '42',
            GITHUB_REPOSITORY_OWNER_ID: '99',
            GITHUB_TOKEN: 'ghs_test',
            GITHUB_OUTPUT: outFile,
          },
          () => {}
        );
      } catch (err) {
        caught = err;
      }
      return { caught, ...parseOutputFile(readFileSync(outFile, 'utf8')) };
    };

    // 1. Irrelevant label early return -> skipped.
    const skipped = await runMain({
      eventName: 'issues',
      payload: { action: 'labeled', label: { name: 'documentation' }, issue, repository: { default_branch: 'main' } },
    });
    assert.equal(skipped.caught, null);
    assert.equal(skipped.lines.length, 6);
    assert.equal(skipped.entries.outcome, 'skipped');
    assert.equal(skipped.entries['blocking-count'], '0');

    // 2. Dry-run -> skipped, zero counts, empty size and cost.
    const dry = await runMain({
      eventName: 'issues',
      payload: { action: 'opened', issue, repository: { default_branch: 'main' } },
      argv: ['--dry-run'],
    });
    assert.equal(dry.caught, null);
    assert.equal(dry.entries.outcome, 'skipped');
    assert.equal(dry.entries['size-label'], '');

    // 3. Issue triage -> success, empty size-label, untrusted title never leaks.
    const issueRun = await runMain({
      eventName: 'issues',
      payload: { action: 'opened', issue, repository: { default_branch: 'main' } },
    });
    assert.equal(issueRun.caught, null);
    assert.equal(issueRun.lines.length, 6);
    assert.equal(issueRun.entries.outcome, 'success');
    assert.equal(issueRun.entries['size-label'], '');

    // 4a. Failing PR triage (title-lines + title blocking, tests suggestion) -> exact failure and counts.
    const prRun = await runMain({
      eventName: 'pull_request_target',
      payload: { action: 'opened', pull_request: pr, repository: { default_branch: 'main' } },
    });
    assert.equal(prRun.caught, null);
    assert.equal(prRun.lines.length, 6);
    assert.equal(prRun.entries.outcome, 'failure');
    assert.equal(prRun.entries['blocking-count'], '2');
    assert.equal(prRun.entries['maintainer-count'], '0');
    assert.equal(prRun.entries['suggestion-count'], '1');
    assert.equal(prRun.entries['size-label'], 'S');

    // 4b. Clean PR triage -> exact success and zero counts.
    const cleanPrRun = await runMain({
      eventName: 'pull_request_target',
      payload: { action: 'opened', pull_request: cleanPr, repository: { default_branch: 'main' } },
    });
    assert.equal(cleanPrRun.caught, null);
    assert.equal(cleanPrRun.lines.length, 6);
    assert.equal(cleanPrRun.entries.outcome, 'success');
    assert.equal(cleanPrRun.entries['blocking-count'], '0');
    assert.equal(cleanPrRun.entries['maintainer-count'], '0');
    assert.equal(cleanPrRun.entries['suggestion-count'], '0');
    assert.equal(cleanPrRun.entries['size-label'], 'S');

    // 5. Uncaught error -> writes outcome=failure and rethrows.
    failRepoLookup = true;
    const errRun = await runMain({
      eventName: 'issues',
      payload: { action: 'opened', issue, repository: { default_branch: 'main' } },
    });
    assert.ok(errRun.caught instanceof Error);
    assert.equal(errRun.lines.length, 6);
    assert.equal(errRun.entries.outcome, 'failure');
  } finally {
    globalThis.fetch = realFetch;
    if (realTypos === undefined) delete process.env.TYPOS_BIN;
    else process.env.TYPOS_BIN = realTypos;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main() writes outcome=failure when labeled actions, slash commands, or backfill catch errors', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-caught-err-'));
  const realFetch = globalThis.fetch;
  const realTypos = process.env.TYPOS_BIN;
  process.env.TYPOS_BIN = '/nonexistent/typos';
  try {
    const issue = {
      number: 9,
      state: 'open',
      title: 'Export daily report as CSV',
      body: '## Problem\n\nTotals are copied by hand.\n',
      user: { login: 'ana', type: 'User' },
      author_association: 'NONE',
      labels: [],
    };
    const pr = {
      number: 12,
      state: 'open',
      draft: false,
      title: 'feat: add csv helper',
      body: 'Fixes #9\n\nAdds a small helper for CSV export.',
      user: { login: 'ana', type: 'User' },
      author_association: 'NONE',
      head: { sha: 'abcdef1234567890', ref: 'feat/csv', repo: { full_name: 'o/r' } },
      base: { sha: '1234567890abcdef', ref: 'main', repo: { id: 42, owner: { id: 99 }, full_name: 'o/r' } },
      labels: [],
    };
    const pr11 = {
      ...pr,
      number: 11,
      body: 'Fixes #9\n\nAdds a small helper for CSV export with unit tests.',
      head: { sha: 'abcdef1234567891', ref: 'feat/csv-clean', repo: { full_name: 'o/r' } },
    };
    const prFiles = [
      { filename: 'src/csv.mjs', status: 'added', additions: 40, deletions: 0, patch: '@@ -0,0 +1 @@\n+export const x = 1;' },
    ];
    const cleanPrFiles = [
      ...prFiles,
      { filename: 'test/csv.test.mjs', status: 'added', additions: 10, deletions: 0, patch: '@@ -0,0 +1 @@\n+import "../src/csv.mjs";' },
    ];
    let removedLabels = [];
    let reactions = [];
    let openItems = [];
    let failPull12 = false;
    let aiHits = 0;

    globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'mock.ai.invalid') {
        aiHits++;
        return Response.json({ error: { message: 'Upstream AI failure' } }, { status: 500 });
      }
      const { pathname } = parsed;
      if (method === 'DELETE' && pathname.startsWith('/repos/o/r/issues/12/labels/')) {
        removedLabels.push(decodeURIComponent(pathname.split('/').pop()));
        return Response.json({});
      }
      if (method === 'POST' && pathname === '/repos/o/r/issues/comments/77/reactions') {
        reactions.push(JSON.parse(body).content);
        return Response.json({});
      }
      if (method !== 'GET') return Response.json({});
      if (pathname === '/repos/o/r') return Response.json({ default_branch: 'main' });
      if (pathname === '/repos/o/r/collaborators/maint/permission') {
        return Response.json({ permission: 'admin' });
      }
      if (pathname === '/repos/o/r/issues' && parsed.searchParams.has('labels')) {
        return Response.json([]);
      }
      if (pathname === '/repos/o/r/issues') return Response.json(openItems);
      if (pathname === '/repos/o/r/issues/9') return Response.json(issue);
      if (pathname === '/repos/o/r/issues/9/comments') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/11') return Response.json(pr11);
      if (pathname === '/repos/o/r/pulls/11/files') return Response.json(cleanPrFiles);
      if (pathname === '/repos/o/r/pulls/11/commits') return Response.json([]);
      if (pathname === '/repos/o/r/issues/11/comments') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/11/comments') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/11/reviews') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/12') {
        if (failPull12) return Response.json({ message: 'Internal Server Error' }, { status: 500 });
        return Response.json(pr);
      }
      if (pathname === '/repos/o/r/pulls/12/files') return Response.json(prFiles);
      if (pathname === '/repos/o/r/pulls/12/commits') return Response.json([]);
      if (pathname === '/repos/o/r/issues/12/comments') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/12/comments') return Response.json([]);
      if (pathname === '/repos/o/r/pulls/12/reviews') return Response.json([]);
      if (pathname.startsWith('/repos/o/r/git/trees/')) return Response.json({ tree: [{ path: 'src/csv.mjs', type: 'blob' }] });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };

    const runMain = async ({ eventName, payload, extraEnv = {} }) => {
      const evtFile = path.join(dir, `evt-${Math.random().toString(36).slice(2)}.json`);
      const outFile = path.join(dir, `out-${Math.random().toString(36).slice(2)}`);
      writeFileSync(evtFile, JSON.stringify(payload));
      writeFileSync(outFile, '');
      let caught = null;
      try {
        await main(
          [],
          {
            GITHUB_EVENT_NAME: eventName,
            GITHUB_EVENT_PATH: evtFile,
            GITHUB_REF: 'refs/heads/main',
            GITHUB_SHA: 'b1',
            GITHUB_REPOSITORY: 'o/r',
            GITHUB_REPOSITORY_ID: '42',
            GITHUB_REPOSITORY_OWNER_ID: '99',
            GITHUB_TOKEN: 'ghs_test',
            GITHUB_OUTPUT: outFile,
            ...extraEnv,
          },
          () => {}
        );
      } catch (err) {
        caught = err;
      }
      return { caught, ...parseOutputFile(readFileSync(outFile, 'utf8')) };
    };

    const aiEnv = {
      CENTINELA_AI_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-test',
      OPENAI_BASE_URL: 'https://mock.ai.invalid/v1',
    };

    // (a) pull_request_target labeled 'centinela: ai-review' when AI model throws.
    removedLabels = [];
    aiHits = 0;
    const labeledRun = await runMain({
      eventName: 'pull_request_target',
      payload: {
        action: 'labeled',
        label: { name: 'centinela: ai-review' },
        pull_request: pr,
        repository: { default_branch: 'main' },
      },
      extraEnv: aiEnv,
    });
    assert.equal(labeledRun.caught, null);
    assert.ok(aiHits > 0, 'expected custom env AI provider to be invoked');
    assert.deepEqual(removedLabels, ['centinela: ai-review']);
    assert.equal(labeledRun.entries.outcome, 'failure');

    // (b) issue_comment '/centinela review' when AI model throws.
    reactions = [];
    aiHits = 0;
    const cmdRun = await runMain({
      eventName: 'issue_comment',
      payload: {
        action: 'created',
        issue: { number: 12, user: { login: 'ana' }, pull_request: {} },
        comment: {
          id: 77,
          body: '/centinela review',
          user: { login: 'maint', type: 'User' },
          author_association: 'OWNER',
        },
        repository: { default_branch: 'main' },
      },
      extraEnv: aiEnv,
    });
    assert.equal(cmdRun.caught, null);
    assert.ok(aiHits > 0, 'expected AI provider to be invoked for /centinela review');
    assert.deepEqual(reactions, ['eyes', 'confused']);
    assert.equal(cmdRun.entries.outcome, 'failure');

    // (c1) schedule backfill when the only open item throws -> outcome=failure, non-throwing.
    failPull12 = true;
    openItems = [
      {
        number: 12,
        pull_request: {},
        user: { login: 'ana', type: 'User' },
        author_association: 'NONE',
        labels: [],
      },
    ];
    const backfillFailOnly = await runMain({
      eventName: 'schedule',
      payload: {},
    });
    assert.equal(backfillFailOnly.caught, null);
    assert.equal(backfillFailOnly.entries.outcome, 'failure');

    // (c2) schedule backfill when one PR records a passing triage event and another throws -> outcome=failure, non-throwing.
    const mixedEventsFile = path.join(dir, 'mixed-events.jsonl');
    openItems = [
      {
        number: 11,
        pull_request: {},
        user: { login: 'ana', type: 'User' },
        author_association: 'NONE',
        labels: [],
      },
      {
        number: 12,
        pull_request: {},
        user: { login: 'ana', type: 'User' },
        author_association: 'NONE',
        labels: [],
      },
    ];
    const backfillMixed = await runMain({
      eventName: 'schedule',
      payload: {},
      extraEnv: { CENTINELA_RUN_EVENTS_FILE: mixedEventsFile },
    });
    assert.equal(backfillMixed.caught, null);
    const mixedEvents = readFileSync(mixedEventsFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
    assert.ok(
      mixedEvents.some(e => e.phase === 'triage' && e.state === 'success' && e.number === 11),
      `expected mixed backfill to record a passing triage event for PR #11, got ${JSON.stringify(mixedEvents)}`
    );
    assert.equal(backfillMixed.entries['size-label'], 'S');
    assert.equal(backfillMixed.entries.outcome, 'failure');
  } finally {
    globalThis.fetch = realFetch;
    if (realTypos === undefined) delete process.env.TYPOS_BIN;
    else process.env.TYPOS_BIN = realTypos;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main() writes outcome=failure when /centinela resolve or runConversation catch errors', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-resolve-conv-'));
  const realFetch = globalThis.fetch;
  const realTypos = process.env.TYPOS_BIN;
  process.env.TYPOS_BIN = '/nonexistent/typos';
  try {
    const pr = {
      number: 12,
      state: 'open',
      draft: false,
      title: 'feat: add csv helper',
      body: 'Adds a small helper for CSV export.',
      user: { login: 'ana', type: 'User' },
      author_association: 'NONE',
      head: { sha: 'abcdef1234567890', ref: 'feat/csv', repo: { full_name: 'o/r' } },
      base: { sha: '1234567890abcdef', ref: 'main', repo: { id: 42, owner: { id: 99 }, full_name: 'o/r' } },
      labels: [],
    };
    const issuePr = {
      number: 12,
      title: pr.title,
      body: pr.body,
      user: { login: 'ana', type: 'User' },
      pull_request: {},
    };
    const openCentinelaThread = {
      id: 'T_cent_1',
      isResolved: false,
      isOutdated: true,
      path: 'src/csv.mjs',
      line: 1,
      originalLine: 1,
      root: {
        nodes: [
          {
            databaseId: 500,
            body: 'Bug\n<!-- centinela-ai-finding fp=aaa111 -->',
            url: 'https://github.com/o/r/pull/12#discussion_r500',
            createdAt: '2026-01-01T00:00:00Z',
            author: { login: 'github-actions[bot]' },
          },
        ],
      },
      recent: { nodes: [] },
    };

    let reactions = [];
    let issueCommentsPosted = [];
    let reviewRepliesPosted = [];
    let aiCalls = 0;
    let graphqlMode = 'ok';
    let failIssueComments = false;
    let failReviewComments = false;
    let reviewCommentsList = [];
    let aiReplyText = JSON.stringify({ outcome: 'explained', reply: 'Checked.' });

    globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'mock.ai.invalid') {
        aiCalls++;
        return Response.json({
          choices: [{ message: { content: aiReplyText }, finish_reason: 'stop' }],
        });
      }
      const { pathname } = parsed;
      if (method === 'POST' && pathname === '/graphql') {
        const { query } = JSON.parse(body);
        if (query.includes('reviewThreads')) {
          if (graphqlMode === 'threads-500') {
            return Response.json({ message: 'Internal Server Error' }, { status: 500 });
          }
          if (graphqlMode === 'threads-403') {
            return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
          }
          if (graphqlMode === 'threads-error') {
            return Response.json({ errors: [{ message: 'threads query failed' }] });
          }
          return Response.json({
            data: { repository: { pullRequest: { reviewThreads: { nodes: [openCentinelaThread] } } } },
          });
        }
        if (query.includes('resolveReviewThread')) {
          if (graphqlMode === 'resolve-403') {
            return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
          }
          if (graphqlMode === 'resolve-error') {
            return Response.json({ errors: [{ message: 'mutation failed' }] });
          }
          return Response.json({
            data: { resolveReviewThread: { thread: { isResolved: true } } },
          });
        }
      }
      if (method === 'POST' && pathname === '/repos/o/r/issues/comments/88/reactions') {
        reactions.push(JSON.parse(body).content);
        return Response.json({});
      }
      if (method === 'POST' && pathname === '/repos/o/r/issues/12/comments') {
        issueCommentsPosted.push(JSON.parse(body).body);
        return Response.json({});
      }
      if (method === 'POST' && /^\/repos\/o\/r\/pulls\/12\/comments\/\d+\/replies$/.test(pathname)) {
        reviewRepliesPosted.push({ pathname, body: JSON.parse(body).body });
        return Response.json({});
      }
      if (method !== 'GET') return Response.json({});
      if (pathname === '/repos/o/r') return Response.json({ default_branch: 'main' });
      if (pathname === '/repos/o/r/collaborators/maint/permission') {
        return Response.json({ permission: 'admin' });
      }
      if (pathname === '/repos/o/r/collaborators/ana/permission') {
        return Response.json({ permission: 'none' });
      }
      if (pathname === '/repos/o/r/issues/12') return Response.json(issuePr);
      if (pathname === '/repos/o/r/pulls/12') return Response.json(pr);
      if (pathname === '/repos/o/r/issues/12/comments') {
        if (failIssueComments) return Response.json({ message: 'Internal Server Error' }, { status: 500 });
        return Response.json([]);
      }
      if (pathname === '/repos/o/r/pulls/12/comments') {
        if (failReviewComments) return Response.json({ message: 'Internal Server Error' }, { status: 500 });
        return Response.json(reviewCommentsList);
      }
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };

    const runMain = async ({ eventName, payload, extraEnv = {} }) => {
      const evtFile = path.join(dir, `evt-${Math.random().toString(36).slice(2)}.json`);
      const outFile = path.join(dir, `out-${Math.random().toString(36).slice(2)}`);
      writeFileSync(evtFile, JSON.stringify(payload));
      writeFileSync(outFile, '');
      let caught = null;
      try {
        await main(
          [],
          {
            GITHUB_ACTIONS: 'true',
            GITHUB_EVENT_NAME: eventName,
            GITHUB_EVENT_PATH: evtFile,
            GITHUB_REF: 'refs/heads/main',
            GITHUB_SHA: 'b1',
            GITHUB_REPOSITORY: 'o/r',
            GITHUB_REPOSITORY_ID: '42',
            GITHUB_REPOSITORY_OWNER_ID: '99',
            GITHUB_TOKEN: 'ghs_test',
            GITHUB_OUTPUT: outFile,
            ...extraEnv,
          },
          () => {}
        );
      } catch (err) {
        caught = err;
      }
      return { caught, ...parseOutputFile(readFileSync(outFile, 'utf8')) };
    };

    const resolvePayload = {
      action: 'created',
      issue: issuePr,
      comment: {
        id: 88,
        body: '/centinela resolve',
        user: { login: 'maint', type: 'User' },
        author_association: 'OWNER',
      },
      repository: { default_branch: 'main' },
    };

    // (a) /centinela resolve when reviewThreads GraphQL query fails (HTTP 500, HTTP 403, or GraphQL errors)
    //     -> reacts confused (never +1), posts no misleading "no threads matched" comment, and emits outcome=failure.
    for (const mode of ['threads-500', 'threads-403', 'threads-error']) {
      reactions = [];
      issueCommentsPosted = [];
      graphqlMode = mode;
      const threadsErr = await runMain({ eventName: 'issue_comment', payload: resolvePayload });
      assert.equal(threadsErr.caught, null, mode);
      assert.equal(threadsErr.entries.outcome, 'failure', mode);
      assert.deepEqual(reactions, ['eyes', 'confused'], mode);
      assert.ok(!reactions.includes('+1'), mode);
      assert.equal(issueCommentsPosted.length, 0, mode);
    }

    // (b) /centinela resolve when resolveReviewThread returns HTTP 403 (failedCount > 0) -> outcome=failure.
    reactions = [];
    graphqlMode = 'resolve-403';
    const resolve403 = await runMain({ eventName: 'issue_comment', payload: resolvePayload });
    assert.equal(resolve403.caught, null);
    assert.deepEqual(reactions, ['eyes', 'confused']);
    assert.equal(resolve403.entries.outcome, 'failure');

    // (c) /centinela resolve when resolveReviewThread throws GraphQL errors -> outcome=failure.
    reactions = [];
    graphqlMode = 'resolve-error';
    const resolveErr = await runMain({ eventName: 'issue_comment', payload: resolvePayload });
    assert.equal(resolveErr.caught, null);
    assert.deepEqual(reactions, ['eyes', 'confused']);
    assert.equal(resolveErr.entries.outcome, 'failure');

    const aiEnv = {
      CENTINELA_AI_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-test',
      OPENAI_BASE_URL: 'https://mock.ai.invalid/v1',
    };
    const authorMentionPayload = {
      action: 'created',
      issue: issuePr,
      comment: {
        id: 89,
        body: '@centinela why did you flag this?',
        user: { login: 'ana', type: 'User' },
        author_association: 'NONE',
      },
      repository: { default_branch: 'main' },
    };

    // (d) runConversation fails closed when client.comments() errors -> outcome=failure.
    failIssueComments = true;
    failReviewComments = false;
    const convCommentsErr = await runMain({
      eventName: 'issue_comment',
      payload: authorMentionPayload,
      extraEnv: aiEnv,
    });
    assert.equal(convCommentsErr.caught, null);
    assert.equal(convCommentsErr.entries.outcome, 'failure');

    // (e) runConversation fails closed when client.reviewComments() errors -> outcome=failure.
    failIssueComments = false;
    failReviewComments = true;
    const convReviewCommentsErr = await runMain({
      eventName: 'issue_comment',
      payload: authorMentionPayload,
      extraEnv: aiEnv,
    });
    assert.equal(convReviewCommentsErr.caught, null);
    assert.equal(convReviewCommentsErr.entries.outcome, 'failure');

    // (f) runConversation gets unreadable non-JSON reply from model -> outcome=failure.
    failIssueComments = false;
    failReviewComments = false;
    aiReplyText = 'not valid json {';
    const convUnreadable = await runMain({
      eventName: 'issue_comment',
      payload: {
        ...authorMentionPayload,
        comment: {
          id: 90,
          body: '@centinela please explain',
          user: { login: 'maint', type: 'User' },
          author_association: 'OWNER',
        },
      },
      extraEnv: aiEnv,
    });
    assert.equal(convUnreadable.caught, null);
    assert.equal(convUnreadable.entries.outcome, 'failure');

    // (g) runConversation on pull_request_review_comment mentioning @centinela when client.reviewComments() fails
    //     -> fails closed: outcome=failure, zero LLM calls, and zero posted replies.
    failReviewComments = true;
    aiCalls = 0;
    reviewRepliesPosted = [];
    issueCommentsPosted = [];
    aiReplyText = JSON.stringify({ outcome: 'explained', reply: 'Checked.' });
    const convInitialReviewCommentsErr = await runMain({
      eventName: 'pull_request_review_comment',
      payload: {
        action: 'created',
        pull_request: pr,
        comment: {
          id: 91,
          in_reply_to_id: 500,
          body: '@centinela thanks, fixed.',
          user: { login: 'ana', type: 'User' },
          author_association: 'NONE',
        },
        repository: { default_branch: 'main' },
      },
      extraEnv: aiEnv,
    });
    assert.equal(convInitialReviewCommentsErr.caught, null);
    assert.equal(convInitialReviewCommentsErr.entries.outcome, 'failure');
    assert.equal(aiCalls, 0);
    assert.equal(reviewRepliesPosted.length, 0);
    assert.equal(issueCommentsPosted.length, 0);

    // (h) runConversation when resolveReviewThreadForComment throws -> outcome=failure,
    //     while a clean false return (e.g. 403 / already resolved) does not report failure.
    failReviewComments = false;
    reviewCommentsList = [
      {
        id: 500,
        body: 'Bug\n<!-- centinela-ai-finding fp=aaa111 -->',
        user: { login: 'github-actions[bot]', type: 'Bot' },
      },
    ];
    aiReplyText = JSON.stringify({ outcome: 'dismissed', reply: 'Fair point, resolving.' });
    const dismissPayload = {
      action: 'created',
      pull_request: pr,
      comment: {
        id: 92,
        in_reply_to_id: 500,
        body: 'This is intentional.',
        user: { login: 'maint', type: 'User' },
        author_association: 'OWNER',
      },
      repository: { default_branch: 'main' },
    };

    reviewRepliesPosted = [];
    graphqlMode = 'resolve-error';
    const convResolveErr = await runMain({
      eventName: 'pull_request_review_comment',
      payload: dismissPayload,
      extraEnv: aiEnv,
    });
    assert.equal(convResolveErr.caught, null);
    assert.equal(reviewRepliesPosted.length, 1);
    assert.equal(convResolveErr.entries.outcome, 'failure');

    reviewRepliesPosted = [];
    graphqlMode = 'resolve-403';
    const convResolveFalse = await runMain({
      eventName: 'pull_request_review_comment',
      payload: dismissPayload,
      extraEnv: aiEnv,
    });
    assert.equal(convResolveFalse.caught, null);
    assert.equal(reviewRepliesPosted.length, 1);
    assert.equal(convResolveFalse.entries.outcome, 'skipped');

    // (i) createClient().reviewThreads keeps 403 returning [] by default, throws on GraphQL errors,
    //     and throws on 403 when strict: true.
    graphqlMode = 'threads-403';
    const ghClient = createClient({ token: 'ghs_test', repo: 'o/r', fetchImpl: globalThis.fetch });
    assert.deepEqual(await ghClient.reviewThreads(12), []);
    await assert.rejects(() => ghClient.reviewThreads(12, { strict: true }), /403/);
    graphqlMode = 'threads-error';
    await assert.rejects(() => ghClient.reviewThreads(12), /threads query failed/);
  } finally {
    globalThis.fetch = realFetch;
    if (realTypos === undefined) delete process.env.TYPOS_BIN;
    else process.env.TYPOS_BIN = realTypos;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('action.yml and reusable-centinela.yml declare and wire all 6 action outputs', () => {
  const actionYml = readFileSync(new URL('../action.yml', import.meta.url), 'utf8');
  assert.match(actionYml, /^outputs:\n/m);
  assert.match(actionYml, /^ {4}- name: Review\n {6}id: review\n/m);
  for (const key of ACTION_OUTPUT_KEYS) {
    assert.match(
      actionYml,
      new RegExp(`^ {2}${key}:\\n {4}description: .+\\n {4}value: \\$\\{\\{ steps\\.review\\.outputs\\.${key} \\}\\}$`, 'm'),
      `action.yml output ${key}`
    );
  }

  const reusableYml = readFileSync(new URL('../.github/workflows/reusable-centinela.yml', import.meta.url), 'utf8');
  assert.match(reusableYml, /^ {4}outputs:\n/m);
  for (const key of ACTION_OUTPUT_KEYS) {
    assert.match(
      reusableYml,
      new RegExp(
        `^ {6}${key}:\\n {8}description: .+\\n {8}value: \\$\\{\\{ jobs\\.review\\.outputs\\.${key} \\|\\| jobs\\.lifecycle\\.outputs\\.${key} \\}\\}$`,
        'm'
      ),
      `reusable workflow_call output ${key}`
    );
  }
  const jobsSection = reusableYml.split(/^jobs:\n/m)[1] ?? '';
  const jobBlocks = jobsSection.split(/(?=^ {2}[a-z0-9_-]+:\n)/m).filter(Boolean);
  assert.equal(jobBlocks.length, 2);
  for (const job of jobBlocks) {
    assert.match(job, /^ {6}- id: centinela\n {8}uses: centinela-dev\/centinela@/m);
    for (const key of ACTION_OUTPUT_KEYS) {
      assert.match(
        job,
        new RegExp(`^ {6}${key}: \\$\\{\\{ steps\\.centinela\\.outputs\\.${key} \\}\\}$`, 'm'),
        `reusable job output ${key}`
      );
    }
  }
});
