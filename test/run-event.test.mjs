import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/lib/config.mjs';
import { verifyOpenThreads } from '../src/lib/conversation.mjs';
import { sha256 } from '../src/lib/core.mjs';
import { actionsRunId, buildRunEvent, RUN_EVENT_SCHEMA, summarizeUsage } from '../src/lib/run-event.mjs';
import {
  configOnDefaultBranch,
  createRunFlusher,
  engineVersion,
  installSignalHandlers,
  main,
  runAiReview,
  runBackfill,
  runCommand,
  runEventSink,
  runLabeledAction,
  triageIssue,
  triagePullRequest,
} from '../src/centinela.mjs';

const schema = JSON.parse(
  readFileSync(new URL('../schema/run-event.schema.json', import.meta.url), 'utf8')
);
const config = parseConfig(
  readFileSync(new URL('./fixtures/electron-monorepo.json', import.meta.url), 'utf8')
);
const BODY =
  '## What\n\nAdds a thing.\n\n## Why\n\nUsers asked.\n\n## How to test\n\n1. Open sales\n';
const file = (filename, lines = ['x']) => ({
  filename,
  status: 'modified',
  additions: lines.length,
  deletions: 0,
  patch: `@@ -1,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}`,
});

/** Checks the JSON Schema keywords the run event schema uses; returns the violations found. */
function violations(node, value, at = '$') {
  const out = [];
  const typeOf = v =>
    v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
  if ('const' in node && value !== node.const) out.push(`${at}: not ${node.const}`);
  if (node.enum && !node.enum.includes(value)) out.push(`${at}: ${value} not in enum`);
  if (node.type) {
    const allowed = [node.type].flat();
    const actual = typeOf(value);
    if (!allowed.includes(actual) && !(actual === 'integer' && allowed.includes('number'))) {
      out.push(`${at}: ${actual} is not ${allowed.join('|')}`);
    }
  }
  if (typeof value === 'string') {
    if (node.maxLength !== undefined && value.length > node.maxLength) out.push(`${at}: too long`);
    if (node.minLength !== undefined && value.length < node.minLength) out.push(`${at}: too short`);
    if (node.pattern && !new RegExp(node.pattern).test(value)) out.push(`${at}: pattern`);
    if (
      node.format === 'date-time' &&
      (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) ||
        Number.isNaN(Date.parse(value)))
    ) {
      out.push(`${at}: date-time`);
    }
  }
  if (typeof value === 'number' && node.minimum !== undefined && value < node.minimum) {
    out.push(`${at}: below minimum`);
  }
  if (Array.isArray(value)) {
    if (node.maxItems !== undefined && value.length > node.maxItems) out.push(`${at}: too many`);
    if (node.uniqueItems && new Set(value).size !== value.length) out.push(`${at}: duplicates`);
    value.forEach((item, i) => out.push(...violations(node.items ?? {}, item, `${at}[${i}]`)));
  } else if (value && typeof value === 'object') {
    for (const key of node.required ?? []) if (!(key in value)) out.push(`${at}.${key}: missing`);
    for (const [key, child] of Object.entries(value)) {
      if (node.properties?.[key]) out.push(...violations(node.properties[key], child, `${at}.${key}`));
      else if (node.additionalProperties === false) out.push(`${at}.${key}: not allowed`);
    }
  }
  return out;
}

const base = {
  phase: 'triage',
  kind: 'pr',
  number: 482,
  headSha: '9f3c2a1d4be7d10a41d0e75c1e9b0000aaaabbbb',
  repository: { id: '1001', ownerId: 77 },
  engine: { version: '1.0.0', rules: 'abc123' },
  author: { association: 'FIRST_TIME_CONTRIBUTOR', type: 'User', login: 'dcastro' },
  language: 'es',
  mode: 'external',
  profile: 'chill',
  state: 'failure',
  status: ['waiting-on-author', false, 'needs-maintainer'],
  startedAt: 1_000,
  endedAt: 7_200,
};

test('a run event carries counts and rule ids but no prose, paths or logins', () => {
  const findings = [
    { id: 'screenshots', severity: 'blocking', file: 'src/billing/PlanPicker.tsx', params: { files: ['src/billing/PlanPicker.tsx'] }, isNew: true },
    { id: 'sensitive-paths', severity: 'maintainer', file: 'migrations/0109_plan_changes.sql' },
    { id: 'typo', severity: 'suggestion', params: { typo: 'prorateo' } },
    { id: 'ignored', severity: 'info' },
  ];
  const event = buildRunEvent({ ...base, findings, resolved: 2, size: { label: 'M', lines: 214 } });

  assert.deepEqual(violations(schema, event), []);
  assert.equal(event.schema, RUN_EVENT_SCHEMA);
  assert.equal(event.at, new Date(7_200).toISOString());
  assert.equal(event.durationMs, 6_200);
  assert.deepEqual(event.repository, { id: 1001, ownerId: 77 });
  assert.deepEqual(event.author, { firstTime: true, bot: false, maintainer: false });
  assert.deepEqual(event.status, ['waiting-on-author', 'needs-maintainer']);
  assert.deepEqual(event.counts, { blocking: 1, maintainer: 1, suggestion: 1, new: 1, resolved: 2 });
  assert.equal(event.outcome, 'ok');
  const expectedFp = sha256(`1001:77\0${sha256('screenshots').slice(0, 8)}`).slice(0, 12);
  assert.deepEqual(event.findings[0], {
    id: 'screenshots',
    severity: 'blocking',
    fingerprint: expectedFp,
    new: true,
  });
  const otherRepo = buildRunEvent({
    ...base,
    repository: { id: 2002, ownerId: 88 },
    findings,
  });
  assert.notEqual(otherRepo.findings[0].fingerprint, event.findings[0].fingerprint);
  // A deterministic fingerprint must not let anyone test candidate paths or package names.
  const elsewhere = buildRunEvent({
    ...base,
    findings: [{ ...findings[1], file: 'docs/acquisition-target.pdf', params: { name: 'left-pad' } }],
  });
  assert.equal(elsewhere.findings[0].fingerprint, event.findings[1].fingerprint);
  assert.equal(event.findings.length, 3);
  assert.deepEqual(event.size, { label: 'M', lines: 214 });
  assert.equal(event.usage, null);

  const wire = JSON.stringify(event);
  for (const secret of ['PlanPicker', 'migrations', 'prorateo', 'dcastro']) {
    assert.ok(!wire.includes(secret), `the event leaks ${secret}`);
  }
  // The schema names exactly the fields the builder emits, so neither can drift alone.
  assert.deepEqual(Object.keys(event).sort(), Object.keys(schema.properties).sort());
  // Optional, so events from engines that do not send them stay valid.
  assert.deepEqual(
    Object.keys(schema.properties).filter(key => !schema.required.includes(key)),
    ['defaultBranch', 'runId']
  );
});

test('a run knows whether its config came from the default branch', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-branch-'));
  const file = path.join(dir, 'event.json');
  const onDefault = (event, env = {}, target = { ref: 'b1' }) => {
    writeFileSync(file, JSON.stringify(event));
    return configOnDefaultBranch(target, { GITHUB_EVENT_PATH: file, ...env });
  };
  const repository = { default_branch: 'main' };
  const against = ref => ({ repository, pull_request: { base: { ref } } });
  try {
    assert.equal(onDefault(against('main')), true);
    // Runs of pull_request_target report the default branch in GITHUB_REF whatever the base is.
    assert.equal(onDefault(against('release/1.x'), { GITHUB_REF: 'refs/heads/main' }), false);
    // A command on that pull request reads the config of the branch the workflow runs on.
    const comment = { repository, issue: { number: 9, pull_request: {} } };
    assert.equal(onDefault(comment, { GITHUB_REF: 'refs/heads/main' }), true);
    assert.equal(onDefault({ repository }, { GITHUB_REF: 'refs/heads/release/1.x' }), false);
    assert.equal(onDefault({ repository }), null);
    assert.equal(onDefault({ pull_request: { base: { ref: 'main' } } }), null);
    // Reviews and their comments name the base like any pull request event.
    for (const event of ['pull_request_review', 'pull_request_review_comment']) {
      assert.equal(onDefault(against('main'), { GITHUB_EVENT_NAME: event }), true, event);
      assert.equal(onDefault(against('release/1.x'), { GITHUB_EVENT_NAME: event }), false, event);
    }
    // A manual run reads the config of the branch it was started from.
    const manual = { repository, inputs: { mode: 'review', number: '9' } };
    assert.equal(onDefault(manual, { GITHUB_REF: 'refs/heads/main' }, { ref: 'c1' }), true);
    assert.equal(onDefault(manual, { GITHUB_REF: 'refs/heads/release/1.x' }, { ref: 'c1' }), false);
    // A missing or unreadable event never stops a review.
    assert.equal(configOnDefaultBranch({ ref: 'b1' }, { GITHUB_EVENT_PATH: path.join(dir, 'none.json') }), null);
    writeFileSync(file, '{');
    assert.equal(configOnDefaultBranch({ ref: 'b1' }, { GITHUB_EVENT_PATH: file }), null);
    // Without a ref, as in the daily run, the config is read from the default branch.
    assert.equal(configOnDefaultBranch({ ref: null }, {}), true);
    assert.equal(configOnDefaultBranch({ ref: null, configFile: 'local.json' }, {}), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a run event degrades unknown inputs to null and rejects impossible ones', () => {
  const event = buildRunEvent({
    ...base,
    headSha: 'not a sha',
    repository: { id: 5 },
    author: { login: 'codex[bot]', maintainer: true },
    state: 'weird',
    status: ['made-up'],
    size: null,
  });
  assert.deepEqual(violations(schema, event), []);
  assert.equal(event.headSha, null);
  assert.equal(event.repository, null);
  assert.deepEqual(event.author, { firstTime: false, bot: true, maintainer: true });
  assert.equal(event.state, null);
  assert.deepEqual(event.status, []);

  assert.throws(() => buildRunEvent({ ...base, phase: 'deploy' }), /phase/);
  assert.throws(() => buildRunEvent({ ...base, kind: 'discussion' }), /kind/);
  assert.throws(() => buildRunEvent({ ...base, number: 0 }), /number/);
  assert.throws(() => buildRunEvent({ ...base, endedAt: 10 }), /startedAt/);
  assert.throws(() => buildRunEvent({ ...base, endedAt: 1e17 }), TypeError);
  assert.throws(() => buildRunEvent({ ...base, outcome: 'exploded' }), /outcome/);

  const nullish = buildRunEvent({
    ...base,
    headSha: 1234567,
    repository: { id: true, ownerId: true },
    engine: null,
    author: null,
    status: null,
    findings: null,
    usage: null,
  });
  assert.deepEqual(violations(schema, nullish), []);
  assert.equal(nullish.headSha, null);
  assert.equal(nullish.repository, null);
  assert.deepEqual(nullish.status, []);
  assert.deepEqual(nullish.findings, []);
  assert.equal(nullish.usage, null);

  const objectSha = buildRunEvent({
    ...base,
    headSha: { toString: () => 'deadbeef', secret: 'leaked' },
    findings: [{ id: 'secret', severity: 'blocking', file: 'src/secret/keys.ts', fingerprint: 'src/secret/keys.ts:42' }],
  });
  assert.deepEqual(violations(schema, objectSha), []);
  assert.equal(objectSha.headSha, null);
  assert.match(objectSha.findings[0].fingerprint, /^[a-f0-9]{8,64}$/);
  assert.ok(!JSON.stringify(objectSha).includes('secret/keys.ts'));

  const many = Array.from({ length: 205 }, (_, i) => ({
    id: `rule-${i}`,
    severity: 'suggestion',
    file: `f${i}.js`,
  }));
  const capped = buildRunEvent({ ...base, findings: many });
  assert.deepEqual(violations(schema, capped), []);
  assert.equal(capped.findings.length, 200);
  assert.equal(capped.counts.suggestion, 205);
});

test('usage totals add every model call and an unknown price makes the cost unknown', () => {
  assert.equal(summarizeUsage([]), null);
  assert.equal(summarizeUsage([{ model: 'claude-haiku-5-5', usage: { input: 0, output: 0 } }]), null);

  const priced = summarizeUsage([
    { model: 'claude-haiku-5-5', provider: 'anthropic', usage: { input: 900, output: 120 } },
    { model: 'claude-opus-5-5', provider: 'anthropic', usage: { input: 100, output: 30, cacheRead: 50 } },
  ]);
  assert.equal(priced.input, 1_000);
  assert.equal(priced.output, 150);
  assert.equal(priced.cacheRead, 50);
  assert.deepEqual(priced.models, ['claude-haiku-5-5', 'claude-opus-5-5']);
  assert.equal(priced.provider, 'anthropic');
  assert.ok(priced.usd > 0);

  const unknown = summarizeUsage([
    { model: 'claude-haiku-5-5', usage: { input: 900, output: 120 } },
    { model: 'in-house-model', usage: { input: 10, output: 10 } },
  ]);
  assert.equal(unknown.usd, null);
  assert.equal(unknown.input, 910);

  assert.equal(summarizeUsage(null), null);
  const sanitized = summarizeUsage([
    { model: 'claude-opus-5-5', usage: { input: -100, output: 2.7, cacheRead: Infinity } },
  ]);
  assert.deepEqual(sanitized, {
    input: 0,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    usd: 0.00004,
    models: ['claude-opus-5-5'],
    provider: null,
  });
  assert.deepEqual(violations(schema.properties.usage, sanitized), []);
});

function fakeClient({ pr, issue, comments = [] }) {
  const writes = [];
  return {
    writes,
    pull: async () => pr,
    issue: async () => issue,
    comments: async () => comments,
    pullFiles: async () => [file('docs/a.md', ['hello'])],
    pullCommits: async () => [],
    fileAt: async () => null,
    tree: async () => [],
    commitTree: async sha => `f${sha}`,
    repository: async () => ({ default_branch: 'main' }),
    ensureLabel: async label => writes.push(['label', label.name]),
    upsertComment: async (number, existing, body) => {
      writes.push(['comment', existing?.id ?? null, body]);
      comments.push({ id: 1, user: { type: 'Bot', login: 'centinela[bot]' }, body });
    },
    addLabels: async (number, labels) => writes.push(['add', ...labels]),
    removeLabel: async (number, name) => writes.push(['remove', name]),
    setStatus: async (sha, state) => writes.push(['status', sha, state]),
  };
}

const pullRequest = () => ({
  number: 9,
  state: 'open',
  draft: false,
  title: 'docs(readme): fix wording',
  body: BODY,
  user: { login: 'ana', type: 'User' },
  author_association: 'FIRST_TIME_CONTRIBUTOR',
  labels: [],
  head: { sha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2' },
  base: { sha: 'b1', repo: { id: 4242, owner: { id: 99 } } },
});

function ticking(...values) {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
}

test('a published pull request review reports one triage event, and only when it publishes', async () => {
  process.env.TYPOS_BIN = '/nonexistent/typos';
  const events = [];
  const options = {
    config,
    number: 9,
    force: false,
    repo: 'o/r',
    version: 'v1',
    botLogin: 'centinela[bot]',
    engineVersion: '9.9.9',
    defaultBranch: false,
    env: {},
    log: () => {},
    onRunComplete: event => events.push(event),
  };
  const client = fakeClient({ pr: pullRequest() });

  await triagePullRequest({ ...options, client, dryRun: true });
  assert.equal(events.length, 0, 'a dry run publishes nothing, so it reports nothing');

  await triagePullRequest({ ...options, client, dryRun: false, clock: ticking(5_000, 5_400) });
  assert.equal(events.length, 1);
  const [event] = events;
  assert.deepEqual(violations(schema, event), []);
  assert.equal(event.phase, 'triage');
  assert.equal(event.kind, 'pr');
  assert.equal(event.number, 9);
  assert.equal(event.durationMs, 400);
  assert.deepEqual(event.repository, { id: 4242, ownerId: 99 });
  assert.deepEqual(event.engine, { version: '9.9.9', rules: 'v1' });
  assert.equal(event.defaultBranch, false);
  assert.equal(event.author.firstTime, true);
  assert.equal(event.headSha, 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2');
  assert.equal(event.state, client.writes.find(w => w[0] === 'status')[2]);
  assert.equal(
    event.counts.blocking + event.counts.maintainer + event.counts.suggestion,
    event.findings.length
  );
  assert.ok(!JSON.stringify(event).includes('ana'));

  await triagePullRequest({ ...options, client, dryRun: false });
  assert.equal(events.length, 1, 'an unchanged pull request is not reviewed again');
});

test('an Actions run reports its repository and where its config came from', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-main-'));
  const eventFile = path.join(dir, 'event.json');
  const runsFile = path.join(dir, 'runs.jsonl');
  const issue = {
    number: 9,
    state: 'open',
    title: 'Export the daily report as CSV',
    body: '## Problem\n\nThe daily report can only be read on screen, so the totals are copied by hand.\n',
    user: { login: 'ana', type: 'User' },
    author_association: 'NONE',
    labels: [],
  };
  writeFileSync(
    eventFile,
    JSON.stringify({ action: 'opened', issue, repository: { default_branch: 'main' } })
  );
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, { method = 'GET' } = {}) => {
    const { pathname } = new URL(url);
    if (method !== 'GET') return Response.json({});
    if (pathname === '/repos/o/r/issues/9') return Response.json(issue);
    if (pathname === '/repos/o/r/issues/9/comments') return Response.json([]);
    if (pathname === '/repos/o/r') return Response.json({ default_branch: 'main' });
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
  try {
    const run = branch =>
      main(
        [],
        {
          GITHUB_EVENT_NAME: 'issues',
          GITHUB_EVENT_PATH: eventFile,
          GITHUB_REF: `refs/heads/${branch}`,
          GITHUB_SHA: 'b1',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_REPOSITORY_ID: '4242',
          GITHUB_REPOSITORY_OWNER_ID: '99',
          GITHUB_TOKEN: 'ghs_test',
          CENTINELA_RUN_EVENTS_FILE: runsFile,
        },
        () => {}
      );
    await run('main');
    await run('release/1.x');
    const runs = readFileSync(runsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(runs.map(event => violations(schema, event)), [[], []]);
    assert.deepEqual(runs.map(event => event.defaultBranch), [true, false]);
    assert.deepEqual(runs[0].repository, { id: 4242, ownerId: 99 });
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing reporter never fails the review', async () => {
  process.env.TYPOS_BIN = '/nonexistent/typos';
  const logs = [];
  const client = fakeClient({ pr: pullRequest() });
  await triagePullRequest({
    client,
    config,
    number: 9,
    dryRun: false,
    force: false,
    repo: 'o/r',
    version: 'v1',
    env: {},
    log: line => logs.push(line),
    onRunComplete: () => {
      throw new Error('disk full');
    },
  });
  assert.ok(client.writes.some(w => w[0] === 'status'), 'the status was still set');
  assert.ok(logs.some(line => line === 'run event not reported: disk full'));

  const nullLogs = [];
  const client2 = fakeClient({ pr: pullRequest() });
  await triagePullRequest({
    client: client2,
    config,
    number: 9,
    dryRun: false,
    force: false,
    repo: 'o/r',
    version: 'v1',
    env: {},
    log: line => nullLogs.push(line),
    onRunComplete: () => {
      throw null;
    },
  });
  assert.ok(nullLogs.some(line => line === 'run event not reported: null'));
});

test('an issue that lacks information reports needs-info with the repository ids it was given', async () => {
  const events = [];
  const issue = {
    number: 31,
    state: 'open',
    title: 'It crashes',
    body: 'It crashes when I export.',
    user: { login: 'mkato', type: 'User' },
    author_association: 'NONE',
    labels: [{ name: config.issues.bugLabel }],
  };
  const client = fakeClient({ issue });
  const result = await triageIssue({
    client,
    config: { ...config, issues: { ...config.issues, aiTriage: false } },
    number: 31,
    dryRun: false,
    force: false,
    repo: 'o/r',
    version: 'v1',
    env: {},
    log: () => {},
    repositoryIds: { id: '4242', ownerId: '99' },
    defaultBranch: true,
    onRunComplete: event => events.push(event),
  });
  assert.ok(result.findings.some(f => f.severity === 'blocking'), 'the fixture issue is incomplete');
  assert.equal(events.length, 1);
  const [event] = events;
  assert.deepEqual(violations(schema, event), []);
  assert.equal(event.kind, 'issue');
  assert.equal(event.phase, 'triage');
  assert.equal(event.headSha, null);
  assert.deepEqual(event.repository, { id: 4242, ownerId: 99 });
  assert.equal(event.defaultBranch, true);
  assert.deepEqual(event.status, ['needs-info']);
  assert.equal(event.state, 'failure');
  assert.ok(!JSON.stringify(event).includes('mkato'));
});

test('an AI review reports its findings by category and what the model calls cost', async () => {
  const events = [];
  const model = {
    beta: {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            usage: { input_tokens: 900, output_tokens: 120 },
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  summary: 'One freeze.',
                  findings: [
                    {
                      file: 'docs/a.md',
                      line: 1,
                      category: 'freeze',
                      severity: 'maintainer',
                      title: 'Blocks the main thread',
                      detail: 'Use the async version.',
                    },
                  ],
                }),
              },
            ],
          }),
        }),
      },
    },
  };
  const client = fakeClient({ pr: pullRequest() });
  client.reviewComments = async () => [];
  client.createReview = async (number, review) => client.writes.push(['review', review]);
  await runAiReview({
    options: {
      client,
      config,
      number: 9,
      dryRun: false,
      repo: 'o/r',
      version: 'v1',
      botLogin: null,
      defaultBranch: false,
      log: () => {},
      onRunComplete: event => events.push(event),
    },
    model,
    env: {},
  });
  assert.equal(events.length, 1);
  const [event] = events;
  assert.deepEqual(violations(schema, event), []);
  assert.equal(event.phase, 'ai-review');
  assert.equal(event.defaultBranch, false);
  assert.equal(event.state, null);
  assert.ok(event.usage.input >= 900);
  assert.ok(event.usage.models.includes('claude-opus-5-5'));
  assert.deepEqual(
    event.findings.map(f => [f.id, f.severity]),
    [['ai/freeze', 'maintainer']]
  );
  assert.ok(!JSON.stringify(event).includes('main thread'));
  assert.ok(!JSON.stringify(event).includes('docs/a.md'));
});

test('the run event sink appends one JSON line per event and is off unless a file is set', () => {
  assert.equal(runEventSink(), null);
  assert.equal(runEventSink({}), null);
  assert.equal(runEventSink({ CENTINELA_RUN_EVENTS_FILE: '' }), null);
  assert.equal(runEventSink({ CENTINELA_RUN_EVENTS_FILE: '   ' }), null);
  assert.equal(runEventSink({ CENTINELA_RUN_EVENTS_FILE: 2 }), null);
  const written = [];
  const sink = runEventSink({ CENTINELA_RUN_EVENTS_FILE: ' /tmp/events.jsonl ' }, (p, text) =>
    written.push([p, text])
  );
  sink({ schema: 1, number: 9 });
  assert.deepEqual(written, [['/tmp/events.jsonl', '{"schema":1,"number":9}\n']]);
  assert.match(engineVersion(), /^\d+\.\d+\.\d+/);

  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-events-'));
  try {
    const nested = path.join(dir, 'nested', 'dir', 'events.jsonl');
    const fsSink = runEventSink({ CENTINELA_RUN_EVENTS_FILE: nested });
    fsSink({ schema: 1, number: 12 });
    assert.equal(readFileSync(nested, 'utf8'), '{"schema":1,"number":12}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('action.yml preserves workflow-level CENTINELA_RUN_EVENTS_FILE when input is empty', () => {
  const yml = readFileSync(new URL('../action.yml', import.meta.url), 'utf8');
  assert.ok(!/^\s*CENTINELA_RUN_EVENTS_FILE:\s*\$\{\{\s*inputs\.run-events-file\s*\}\}/m.test(yml));
  assert.match(yml, /CENTINELA_RUN_EVENTS_FILE_INPUT:\s*\$\{\{\s*inputs\.run-events-file\s*\}\}/);
  assert.match(yml, /if \[ -n "\$CENTINELA_RUN_EVENTS_FILE_INPUT" \]; then export CENTINELA_RUN_EVENTS_FILE="\$CENTINELA_RUN_EVENTS_FILE_INPUT"; fi/);
  assert.match(yml, /^ {8}exec node "\$GITHUB_ACTION_PATH\/src\/centinela\.mjs"$/m);
  assert.match(yml, /run-events-file:\n {4}description:[^\n]*aborted/i);
  assert.match(yml, /cloud-url:\n {4}description:[^\n]*aborted/i);
});

test('the reusable workflow passes run-events-file to every Centinela step and uploads it', () => {
  const yml = readFileSync(
    new URL('../.github/workflows/reusable-centinela.yml', import.meta.url),
    'utf8'
  );
  assert.match(
    yml,
    /^ {6}run-events-file:\n(?: {8}.+\n)*? {8}required: false\n {8}type: string\n {8}default: ''$/m
  );
  const jobsSection = yml.split(/^jobs:\n/m)[1] ?? '';
  const jobBlocks = jobsSection.split(/(?=^ {2}[a-z0-9_-]+:\n)/m).filter(Boolean);
  assert.ok(jobBlocks.length >= 2);
  for (const job of jobBlocks) {
    const steps = job.split(/^ {6}- /m).slice(1);
    const centinelaIdx = steps.findIndex(step =>
      /(?:^|\n)(?: {8})?uses: centinela-dev\/centinela@/.test(step)
    );
    const uploadIdx = steps.findIndex(step =>
      /(?:^|\n)(?: {8})?uses: actions\/upload-artifact@[0-9a-f]{40}\b/.test(step)
    );
    assert.ok(centinelaIdx >= 0, 'each job runs centinela-dev/centinela');
    assert.ok(uploadIdx > centinelaIdx, 'upload step runs after the Centinela step in the same job');
    assert.match(steps[centinelaIdx], /run-events-file: \$\{\{ inputs\.run-events-file \}\}/);
    const upload = steps[uploadIdx];
    assert.match(upload, /if: \$\{\{ always\(\) && inputs\.run-events-file != '' \}\}/);
    assert.match(upload, /timeout-minutes: 1/);
    assert.match(upload, /continue-on-error: true/);
    assert.match(upload, /name: centinela-run-events/);
    assert.match(upload, /path: \$\{\{ inputs\.run-events-file \}\}/);
    assert.match(upload, /if-no-files-found: ignore/);
    assert.match(upload, /overwrite: true/);
    assert.match(upload, /include-hidden-files: true/);
  }
});

test('skipped PRs emit no events, backwards clocks clamp to 0, and thread verification reports usage', async () => {
  process.env.TYPOS_BIN = '/nonexistent/typos';
  const events = [];
  const draftClient = fakeClient({ pr: { ...pullRequest(), draft: true } });
  await triagePullRequest({
    client: draftClient,
    config,
    number: 9,
    dryRun: false,
    force: false,
    repo: 'o/r',
    version: 'v1',
    env: {},
    log: () => {},
    onRunComplete: event => events.push(event),
  });
  assert.equal(events.length, 0);

  const pr = {
    ...pullRequest(),
    base: { sha: 'b1', repo: {} },
  };
  const client = fakeClient({ pr });
  client.reviewThreads = async () => [
    {
      id: 'T1',
      isResolved: false,
      isOutdated: false,
      path: 'docs/a.md',
      line: 1,
      comments: {
        nodes: [
          {
            id: 101,
            author: { login: 'centinela', __typename: 'Bot' },
            body: '<!-- centinela-ai-finding fp=abcdef123456 sev=suggestion -->\nFix typo',
          },
        ],
      },
    },
  ];
  client.replyToReviewComment = async () => {};
  client.resolveReviewThread = async () => true;
  const threadModel = {
    provider: 'anthropic',
    messages: {
      create: async () => ({
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 300, output_tokens: 40, cache_read_input_tokens: 50 },
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              decisions: [{ threadId: 'T1', status: 'addressed', reason: 'Fixed.' }],
            }),
          },
        ],
      }),
    },
  };
  await triagePullRequest({
    client,
    config: { ...config, ai: { ...config.ai, autoReview: 'off' } },
    number: 9,
    dryRun: false,
    force: false,
    repo: 'o/r',
    version: 'v1',
    botLogin: 'centinela[bot]',
    repositoryIds: { id: '4242', ownerId: '99' },
    model: threadModel,
    clock: ticking(5_000, 4_500),
    env: {},
    log: () => {},
    onRunComplete: event => events.push(event),
  });
  assert.equal(events.length, 1);
  assert.deepEqual(violations(schema, events[0]), []);
  assert.equal(events[0].durationMs, 0);
  assert.deepEqual(events[0].repository, { id: 4242, ownerId: 99 });
  assert.equal(events[0].usage.input, 300);
  assert.equal(events[0].usage.output, 40);
  assert.equal(events[0].usage.cacheRead, 50);
  assert.deepEqual(events[0].usage.models, ['claude-sonnet-5-5']);
  assert.equal(events[0].usage.provider, 'anthropic');
});

test('ai-review reports author.maintainer, resolved error model, empty exploration usage, and cache-only calls', async () => {
  const events = [];
  const maintainerPr = {
    ...pullRequest(),
    user: { login: 'alice', type: 'User' },
    author_association: 'OWNER',
  };
  const model = {
    provider: 'gemini',
    messages: {
      create: async () => ({
        stop_reason: 'tool_use',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 500 },
        content: [{ type: 'tool_use', id: 'u1', name: 'read_file', input: { path: 'docs/a.md' } }],
      }),
    },
    beta: {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            stop_reason: 'max_tokens',
            usage: { input_tokens: 10_000, output_tokens: 2_000 },
            content: [],
          }),
        }),
      },
    },
  };
  const client = fakeClient({ pr: maintainerPr });
  client.reviewComments = async () => [];
  await runAiReview({
    options: {
      client,
      config: { ...config, ai: { ...config.ai, agentic: true, maxToolSteps: 1 } },
      number: 9,
      dryRun: false,
      repo: 'o/r',
      version: 'v1',
      botLogin: null,
      log: () => {},
      onRunComplete: event => events.push(event),
    },
    tier: 'fast',
    model,
    env: {},
  });
  assert.equal(events.length, 1);
  const [event] = events;
  assert.deepEqual(violations(schema, event), []);
  assert.equal(event.outcome, 'truncated');
  assert.equal(event.author.maintainer, true);
  assert.equal(event.usage.provider, 'gemini');
  assert.deepEqual(event.usage.models, ['gemini-2.5-flash']);
  assert.equal(event.usage.input, 10_000);
  assert.equal(event.usage.output, 2_000);
  assert.equal(event.usage.cacheRead, 500);
  assert.ok(event.usage.usd < 0.02, `expected Gemini flash cost, got ${event.usage.usd}`);
});

test('ai-triage measures only its own duration, includes cache tokens, and emits after labels with needs-info status', async () => {
  const events = [];
  const issue = {
    number: 31,
    state: 'open',
    title: 'It crashes',
    body: 'It crashes when I export.',
    user: { login: 'mkato', type: 'User' },
    author_association: 'NONE',
    labels: [{ name: config.issues.bugLabel }],
  };
  const client = fakeClient({ issue });
  client.searchIssues = async () => [];
  client.recentMergedPrs = async () => [];
  const order = [];
  const origAddLabels = client.addLabels;
  client.addLabels = async (...args) => {
    order.push('addLabels');
    return origAddLabels(...args);
  };
  const model = {
    provider: 'openai',
    messages: {
      create: async () => ({
        model: 'gpt-4.1-mini',
        usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 400 },
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              category: 'bug',
              summary: 'Needs reproduction steps.',
              labels: ['needs-info'],
              questions: ['Which version?'],
              duplicateOf: 0,
              fixedByPr: 0,
              closeIfFixed: false,
              contributionBrief: '',
            }),
          },
        ],
      }),
    },
  };
  await triageIssue({
    client,
    config: { ...config, issues: { ...config.issues, aiTriage: true } },
    number: 31,
    dryRun: false,
    force: false,
    repo: 'o/r',
    version: 'v1',
    env: {},
    model,
    clock: ticking(1_000, 1_500, 1_600, 2_300),
    log: () => {},
    repositoryIds: { id: '4242', ownerId: '99' },
    onRunComplete: event => {
      order.push(`report:${event.phase}`);
      events.push(event);
    },
  });
  assert.equal(events.length, 2);
  const [triage, aiTriage] = events;
  assert.deepEqual(violations(schema, triage), []);
  assert.deepEqual(violations(schema, aiTriage), []);
  assert.equal(triage.phase, 'triage');
  assert.equal(triage.durationMs, 500);
  assert.equal(aiTriage.phase, 'ai-triage');
  assert.equal(aiTriage.durationMs, 700);
  assert.equal(aiTriage.usage.cacheRead, 400);
  assert.equal(aiTriage.usage.provider, 'openai');
  assert.deepEqual(aiTriage.status, ['needs-info']);
  assert.ok(order.indexOf('addLabels') < order.indexOf('report:ai-triage'));
});

test('auto-triggered ai-review from triagePullRequest preserves author.maintainer', async () => {
  process.env.TYPOS_BIN = '/nonexistent/typos';
  const events = [];
  const pr = {
    ...pullRequest(),
    user: { login: 'alice', type: 'User' },
    author_association: 'OWNER',
  };
  const client = fakeClient({ pr });
  client.reviewComments = async () => [];
  client.reviews = async () => [];
  const model = {
    provider: 'anthropic',
    beta: {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            model: 'claude-sonnet-5-5',
            stop_reason: 'end_turn',
            usage: { input_tokens: 400, output_tokens: 60 },
            content: [{ type: 'text', text: JSON.stringify({ summary: 'Looks good.', findings: [] }) }],
          }),
        }),
      },
    },
  };
  await triagePullRequest({
    client,
    config: {
      ...config,
      mode: 'all',
      ai: { ...config.ai, agentic: false, autoReview: { enabled: true, maxLines: 500 } },
    },
    number: 9,
    dryRun: false,
    force: false,
    repo: 'o/r',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model,
    log: () => {},
    onRunComplete: event => events.push(event),
  });
  assert.deepEqual(
    events.map(e => [e.phase, e.author.maintainer]),
    [
      ['triage', true],
      ['ai-review', true],
    ]
  );
  for (const event of events) assert.deepEqual(violations(schema, event), []);
  assert.equal(events[1].outcome, 'ok');
});

test('the opt-in label reports a clean issue only when its review required that label', async () => {
  const run = async (mode, association) => {
    const events = [];
    await triageIssue({
      client: fakeClient({
        issue: {
          number: 45,
          state: 'open',
          title: 'Check the connection',
          body: 'Opened to start the first run.',
          user: { login: 'alice', type: 'User' },
          author_association: association,
          labels: [{ name: config.optInLabel }],
        },
      }),
      config: { ...config, mode, issues: { ...config.issues, aiTriage: false } },
      number: 45,
      dryRun: false,
      force: false,
      repo: 'o/r',
      version: 'v1',
      env: {},
      log: () => {},
      labelEvent: { action: 'labeled', eventLabel: config.optInLabel },
      onRunComplete: event => events.push(event),
    });
    return events.length;
  };
  assert.equal(await run('external', 'OWNER'), 1, 'a maintainer was skipped without the label');
  assert.equal(await run('team', 'NONE'), 1, 'a contributor was skipped without the label');
  assert.equal(await run('external', 'NONE'), 0, 'the opened event already reported it');
  assert.equal(await run('team', 'OWNER'), 0, 'the opened event already reported it');
  assert.equal(await run('all', 'OWNER'), 0, 'the opened event already reported it');
});

test('clean issues report on each review but not in a backfill, and oversized ai-review reports too-large', async () => {
  const events = [];
  const cleanIssue = {
    number: 44,
    state: 'open',
    title: 'Feature idea: export CSV',
    body: 'Please support CSV export for quarterly summaries.',
    user: { login: 'dev', type: 'User' },
    author_association: 'NONE',
    labels: [],
  };
  const client = fakeClient({ issue: cleanIssue });
  const issueOpts = {
    client,
    config: { ...config, issues: { ...config.issues, aiTriage: false } },
    number: 44,
    dryRun: false,
    force: false,
    repo: 'o/r',
    version: 'v1',
    env: {},
    log: () => {},
    repositoryIds: { id: '4242', ownerId: '99' },
    onRunComplete: event => events.push(event),
  };
  await triageIssue(issueOpts);
  assert.equal(events.length, 1, 'a clean issue is ready for a maintainer, so it reports');
  assert.deepEqual(
    [events[0].kind, events[0].phase, events[0].state, events[0].status, events[0].findings],
    ['issue', 'triage', 'success', [], []]
  );
  assert.deepEqual(violations(schema, events[0]), []);
  assert.deepEqual(client.writes, [], 'it still publishes nothing on GitHub');

  client.openItems = async () => [cleanIssue];
  await runBackfill({ ...issueOpts, botLogin: 'centinela[bot]' });
  assert.equal(events.length, 1, 'a backfill cannot tell a clean issue was already reported');
  events.length = 0;

  const clearedClient = fakeClient({
    issue: { ...cleanIssue, labels: [{ name: config.labels.needsInfo.name }] },
  });
  await triageIssue({ ...issueOpts, client: clearedClient, reportClean: false });
  assert.equal(events.length, 1, 'removing needs-info publishes a label change and reports once');
  assert.equal(events[0].state, 'success');
  assert.deepEqual(events[0].status, []);

  const bigEvents = [];
  const bigClient = fakeClient({ pr: pullRequest() });
  bigClient.reviewComments = async () => [];
  bigClient.pullFiles = async () => [file('docs/big.md', Array.from({ length: 400 }, () => 'x'.repeat(200)))];
  await runAiReview({
    options: {
      client: bigClient,
      config: { ...config, ai: { ...config.ai, agentic: false, maxInputTokens: 500 } },
      number: 9,
      dryRun: false,
      repo: 'o/r',
      version: 'v1',
      botLogin: null,
      log: () => {},
      onRunComplete: event => bigEvents.push(event),
    },
    model: { provider: 'anthropic', beta: { messages: { stream: () => { throw new Error('should not call'); } } } },
    env: {},
  });
  assert.equal(bigEvents.length, 1);
  assert.deepEqual(violations(schema, bigEvents[0]), []);
  assert.equal(bigEvents[0].outcome, 'too-large');
});

test('ai-review marks findings new or resolved against the previous summary, and skips the maintainer lookup without a reporter', async () => {
  const finding = title => ({
    file: 'docs/a.md',
    line: 1,
    category: 'freeze',
    severity: 'maintainer',
    title,
    detail: 'Use the async version.',
  });
  const replies = [[finding('First')], [finding('First'), finding('Second')], [finding('Second')]];
  const model = {
    beta: {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [
              { type: 'text', text: JSON.stringify({ summary: 'S.', findings: replies.shift() }) },
            ],
          }),
        }),
      },
    },
  };
  const client = fakeClient({ pr: pullRequest() });
  let permissionCalls = 0;
  client.collaboratorPermission = async () => {
    permissionCalls++;
    return 'read';
  };
  client.reviewComments = async () => [];
  client.createReview = async () => {};
  const events = [];
  const run = onRunComplete =>
    runAiReview({
      options: {
        client,
        config,
        number: 9,
        dryRun: false,
        repo: 'o/r',
        version: 'v1',
        botLogin: null,
        log: () => {},
        onRunComplete,
      },
      again: true,
      model,
      env: {},
    });
  await run(null);
  assert.equal(permissionCalls, 0);
  await run(event => events.push(event));
  await run(event => events.push(event));
  assert.equal(permissionCalls, 2);
  assert.deepEqual(
    events.map(e => [e.findings.map(f => f.new), e.counts.new, e.counts.resolved]),
    [
      [[false, true], 1, 0],
      [[false], 0, 1],
    ]
  );
});

test('a failed ai-triage call still reports its outcome and what it cost', async () => {
  const issue = {
    number: 32,
    state: 'open',
    title: 'It crashes',
    body: 'It crashes when I export.',
    user: { login: 'mkato', type: 'User' },
    author_association: 'NONE',
    labels: [{ name: config.issues.bugLabel }],
  };
  for (const [reply, outcome] of [
    [{ stop_reason: 'max_tokens', content: [] }, 'truncated'],
    [{ stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] }, 'unreadable'],
  ]) {
    const events = [];
    const client = fakeClient({ issue });
    client.searchIssues = async () => [];
    client.recentMergedPrs = async () => [];
    const model = {
      messages: {
        create: async () => ({ ...reply, usage: { input_tokens: 300, output_tokens: 20 } }),
      },
    };
    await triageIssue({
      client,
      config: { ...config, issues: { ...config.issues, aiTriage: true } },
      number: 32,
      dryRun: false,
      force: false,
      repo: 'o/r',
      version: 'v1',
      env: {},
      model,
      log: () => {},
      onRunComplete: event => events.push(event),
    });
    const aiTriage = events.find(e => e.phase === 'ai-triage');
    assert.ok(aiTriage, `no ai-triage event for ${outcome}`);
    assert.deepEqual(violations(schema, aiTriage), []);
    assert.equal(aiTriage.outcome, outcome);
    assert.equal(aiTriage.usage.input, 300);
    assert.equal(aiTriage.usage.models.length, 1);
  }
});

test('aborted outcome and runId validate against the schema and sanitize invalid runId values', () => {
  const event = buildRunEvent({
    ...base,
    outcome: 'aborted',
    state: null,
    runId: '12345:2:ai-review',
    usage: [{ model: 'claude-haiku-5-5', provider: 'anthropic', usage: { input: 200, output: 30 } }],
  });
  assert.deepEqual(violations(schema, event), []);
  assert.equal(event.outcome, 'aborted');
  assert.equal(event.runId, '12345:2:ai-review');
  assert.deepEqual(Object.keys(event).sort(), Object.keys(schema.properties).sort());

  for (const bad of ['', '1 2', '12\n34', 'a'.repeat(81), { toString: () => '1:1:triage' }, 123]) {
    const sanitized = buildRunEvent({ ...base, runId: bad });
    assert.equal(sanitized.runId, null, `expected invalid runId ${JSON.stringify(bad)} to degrade to null`);
    assert.deepEqual(violations(schema, sanitized), []);
  }
});

test('runAiReview emits aborted events for paid calls on failure and never on unpaid failures or duplicates', async () => {
  const reviewReply = {
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    usage: { input_tokens: 400, output_tokens: 60 },
    content: [{ type: 'text', text: JSON.stringify({ summary: 'Clean.', findings: [] }) }],
  };
  const makeClient = (extra = {}) => {
    const client = fakeClient({ pr: pullRequest() });
    client.reviewComments = async () => [];
    client.createReview = async () => {};
    return Object.assign(client, extra);
  };

  // 1. askClaude throws after exploreContext completed a paid call
  {
    const events = [];
    const model = {
      provider: 'anthropic',
      messages: {
        create: async () => ({
          stop_reason: 'end_turn',
          usage: { input_tokens: 180, output_tokens: 25 },
          content: [{ type: 'text', text: 'Explored.' }],
        }),
      },
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => {
              throw new Error('upstream 500');
            },
          }),
        },
      },
    };
    await assert.rejects(
      runAiReview({
        options: {
          client: makeClient(),
          config: { ...config, ai: { ...config.ai, agentic: true, maxToolSteps: 2 } },
          number: 9,
          dryRun: false,
          repo: 'o/r',
          version: 'v1',
          botLogin: null,
          log: () => {},
          onRunComplete: event => events.push(event),
        },
        model,
        env: { GITHUB_RUN_ID: '501', GITHUB_RUN_ATTEMPT: '1' },
      }),
      /upstream 500/
    );
    assert.equal(events.length, 1);
    assert.deepEqual(violations(schema, events[0]), []);
    assert.equal(events[0].phase, 'ai-review');
    assert.equal(events[0].outcome, 'aborted');
    assert.equal(events[0].state, null);
    assert.deepEqual(events[0].findings, []);
    assert.equal(events[0].runId, '501:1:ai-review');
    assert.equal(events[0].usage.input, 180);
    assert.equal(events[0].usage.output, 25);
  }

  // 2. exploreContext step 2 throws after step 1 completed a paid call
  {
    const events = [];
    let step = 0;
    const model = {
      provider: 'anthropic',
      messages: {
        create: async () => {
          step++;
          if (step === 1) {
            return {
              stop_reason: 'tool_use',
              usage: { input_tokens: 210, output_tokens: 40 },
              content: [{ type: 'tool_use', id: 'tu_1', name: 'list_files', input: {} }],
            };
          }
          throw new Error('step 2 timeout');
        },
      },
    };
    await assert.rejects(
      runAiReview({
        options: {
          client: makeClient(),
          config: { ...config, ai: { ...config.ai, agentic: true, maxToolSteps: 3 } },
          number: 9,
          dryRun: false,
          repo: 'o/r',
          version: 'v1',
          botLogin: null,
          log: () => {},
          onRunComplete: event => events.push(event),
        },
        model,
        env: { GITHUB_RUN_ID: '502' },
      }),
      /step 2 timeout/
    );
    assert.equal(events.length, 1);
    assert.deepEqual(violations(schema, events[0]), []);
    assert.equal(events[0].outcome, 'aborted');
    assert.equal(events[0].runId, '502:1:ai-review');
    assert.equal(events[0].usage.input, 210);
  }

  // 3. upsertComment throws after askClaude succeeded + verified maintainer preserved
  {
    const events = [];
    let permissionCalls = 0;
    const client = makeClient({
      collaboratorPermission: async () => {
        permissionCalls++;
        return 'write';
      },
      upsertComment: async () => {
        throw new Error('github 502');
      },
    });
    const model = {
      provider: 'anthropic',
      beta: { messages: { stream: () => ({ finalMessage: async () => reviewReply }) } },
    };
    await assert.rejects(
      runAiReview({
        options: {
          client,
          config: { ...config, ai: { ...config.ai, agentic: false } },
          number: 9,
          dryRun: false,
          repo: 'o/r',
          version: 'v1',
          botLogin: null,
          log: () => {},
          onRunComplete: event => events.push(event),
        },
        model,
        env: { GITHUB_RUN_ID: '503', GITHUB_RUN_ATTEMPT: '2' },
      }),
      /github 502/
    );
    assert.equal(events.length, 1);
    assert.deepEqual(violations(schema, events[0]), []);
    assert.equal(events[0].outcome, 'aborted');
    assert.equal(events[0].runId, '503:2:ai-review');
    assert.equal(events[0].author.maintainer, true);
    assert.equal(permissionCalls, 1);
    assert.equal(events[0].usage.input, 400);
  }

  // 4. Exception before any model call emits 0 events
  {
    const events = [];
    const model = {
      provider: 'anthropic',
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => {
              throw new Error('bad key');
            },
          }),
        },
      },
    };
    await assert.rejects(
      runAiReview({
        options: {
          client: makeClient(),
          config: { ...config, ai: { ...config.ai, agentic: false } },
          number: 9,
          dryRun: false,
          repo: 'o/r',
          version: 'v1',
          botLogin: null,
          log: () => {},
          onRunComplete: event => events.push(event),
        },
        model,
        env: {},
      }),
      /bad key/
    );
    assert.equal(events.length, 0);
  }

  // 5. Published runAiReview emits exactly 1 event
  {
    const events = [];
    const model = {
      provider: 'anthropic',
      beta: { messages: { stream: () => ({ finalMessage: async () => reviewReply }) } },
    };
    await runAiReview({
      options: {
        client: makeClient(),
        config: { ...config, ai: { ...config.ai, agentic: false } },
        number: 9,
        dryRun: false,
        repo: 'o/r',
        version: 'v1',
        botLogin: null,
        log: () => {},
        onRunComplete: event => events.push(event),
      },
      model,
      env: { GITHUB_RUN_ID: '504' },
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].outcome, 'ok');
    assert.equal(events[0].runId, '504:1:ai-review');
  }
});

test('triagePullRequest reports aborted paid calls on moved head or publish error, isolates auto-AI, and verifyOpenThreads tolerates malformed JSON', async () => {
  process.env.TYPOS_BIN = '/nonexistent/typos';
  const makeThread = () => ({
    id: 'T1',
    isResolved: false,
    isOutdated: false,
    path: 'docs/a.md',
    line: 1,
    comments: {
      nodes: [
        {
          id: 101,
          author: { login: 'centinela', __typename: 'Bot' },
          body: '<!-- centinela-ai-finding fp=abcdef123456 sev=suggestion -->\nFix typo',
        },
      ],
    },
  });
  const threadModel = {
    provider: 'anthropic',
    messages: {
      create: async () => ({
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 300, output_tokens: 40 },
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              decisions: [{ threadId: 'T1', status: 'addressed', reason: 'Fixed.' }],
            }),
          },
        ],
      }),
    },
  };

  // 1. verifyOpenThreads records paid call via onCall even on "null" or non-array decisions
  for (const rawText of ['null', JSON.stringify({ decisions: 'none' })]) {
    const seen = [];
    const res = await verifyOpenThreads({
      model: {
        provider: 'anthropic',
        messages: {
          create: async () => ({
            model: 'claude-haiku-5-5',
            usage: { input_tokens: 120, output_tokens: 15 },
            content: [{ type: 'text', text: rawText }],
          }),
        },
      },
      pr: pullRequest(),
      threads: [{ id: 'T1', path: 'docs/a.md', line: 1, isOutdated: false, body: 'b', replies: [] }],
      files: [file('docs/a.md')],
      config,
      onCall: call => seen.push(call),
    });
    assert.equal(res.error, undefined);
    assert.equal(res.stillOpen.length, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].usage.input, 120);
  }

  // 2. Moved head after verifyOpenThreads paid call -> 1 aborted triage event
  {
    const events = [];
    let pullCount = 0;
    const pr = pullRequest();
    const client = fakeClient({ pr });
    client.pull = async () =>
      ++pullCount === 1 ? pr : { ...pr, head: { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } };
    client.reviewThreads = async () => [makeThread()];
    client.replyToReviewComment = async () => {};
    client.resolveReviewThread = async () => true;
    await triagePullRequest({
      client,
      config,
      number: 9,
      dryRun: false,
      force: false,
      repo: 'o/r',
      version: 'v1',
      env: { GITHUB_RUN_ID: '601' },
      model: threadModel,
      log: () => {},
      onRunComplete: event => events.push(event),
    });
    assert.equal(events.length, 1);
    assert.deepEqual(violations(schema, events[0]), []);
    assert.equal(events[0].phase, 'triage');
    assert.equal(events[0].outcome, 'aborted');
    assert.equal(events[0].runId, '601:1:triage');
    assert.equal(events[0].usage.input, 300);
  }

  // 3. Moved head with no model calls -> 0 events
  {
    const events = [];
    let pullCount = 0;
    const pr = pullRequest();
    const client = fakeClient({ pr });
    client.pull = async () =>
      ++pullCount === 1 ? pr : { ...pr, head: { sha: 'cccccccccccccccccccccccccccccccccccccccc' } };
    await triagePullRequest({
      client,
      config,
      number: 9,
      dryRun: false,
      force: false,
      repo: 'o/r',
      version: 'v1',
      env: { GITHUB_RUN_ID: '601' },
      log: () => {},
      onRunComplete: event => events.push(event),
    });
    assert.equal(events.length, 0);
  }

  // 4. Exception in setStatus after verifyOpenThreads paid call -> 1 aborted triage event
  {
    const events = [];
    const client = fakeClient({ pr: pullRequest() });
    client.reviewThreads = async () => [makeThread()];
    client.replyToReviewComment = async () => {};
    client.resolveReviewThread = async () => true;
    client.setStatus = async () => {
      throw new Error('status 503');
    };
    await assert.rejects(
      triagePullRequest({
        client,
        config,
        number: 9,
        dryRun: false,
        force: false,
        repo: 'o/r',
        version: 'v1',
        env: { GITHUB_RUN_ID: '602' },
        model: threadModel,
        log: () => {},
        onRunComplete: event => events.push(event),
      }),
      /status 503/
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].phase, 'triage');
    assert.equal(events[0].outcome, 'aborted');
    assert.equal(events[0].usage.input, 300);
  }

  // 5. Published triage with thread verification + auto runAiReview failing after exploration
  {
    const events = [];
    const client = fakeClient({ pr: pullRequest() });
    client.reviewThreads = async () => [makeThread()];
    client.replyToReviewComment = async () => {};
    client.resolveReviewThread = async () => true;
    client.reviewComments = async () => [];
    let createCalls = 0;
    const sharedModel = {
      provider: 'anthropic',
      messages: {
        create: async () => {
          createCalls++;
          if (createCalls === 1) {
            return {
              model: 'claude-sonnet-5-5',
              usage: { input_tokens: 300, output_tokens: 40 },
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    decisions: [{ threadId: 'T1', status: 'addressed', reason: 'Fixed.' }],
                  }),
                },
              ],
            };
          }
          return {
            stop_reason: 'end_turn',
            usage: { input_tokens: 150, output_tokens: 20 },
            content: [{ type: 'text', text: 'Context found.' }],
          };
        },
      },
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => {
              throw new Error('auto review exploded');
            },
          }),
        },
      },
    };
    await triagePullRequest({
      client,
      config: { ...config, ai: { ...config.ai, agentic: true, maxToolSteps: 1, autoReview: 'tiered' } },
      number: 9,
      dryRun: false,
      force: false,
      repo: 'o/r',
      version: 'v1',
      env: { GITHUB_RUN_ID: '603', GITHUB_RUN_ATTEMPT: '1' },
      model: sharedModel,
      log: () => {},
      onRunComplete: event => events.push(event),
    });
    assert.equal(events.length, 2);
    assert.equal(events[0].phase, 'triage');
    assert.equal(events[0].outcome, 'ok');
    assert.equal(events[0].runId, '603:1:triage');
    assert.equal(events[0].usage.input, 300);
    assert.equal(events[1].phase, 'ai-review');
    assert.equal(events[1].outcome, 'aborted');
    assert.equal(events[1].runId, '603:1:ai-review');
    assert.equal(events[1].usage.input, 150);
  }
});

test('triageIssue reports aborted ai-triage on publish error and respects dryRun on failed ai-triage', async () => {
  const issue = {
    number: 33,
    state: 'open',
    title: 'Crash on export',
    body: '## Problem\n\nExporting crashes immediately.\n',
    user: { login: 'mkato', type: 'User' },
    author_association: 'NONE',
    labels: [],
  };

  // 1. upsertComment throws during ai-triage publish -> 1 aborted ai-triage event
  {
    const events = [];
    const client = fakeClient({ issue });
    client.searchIssues = async () => [];
    client.recentMergedPrs = async () => [];
    const baseUpsert = client.upsertComment;
    client.upsertComment = async (num, existing, body) => {
      if (body.includes('centinela-issue-ai')) throw new Error('comment write failed');
      return baseUpsert(num, existing, body);
    };
    const model = {
      provider: 'anthropic',
      messages: {
        create: async () => ({
          model: 'claude-haiku-5-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 250, output_tokens: 45 },
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                category: 'bug',
                labels: ['bug'],
                summary: 'Export crash.',
                nextStep: 'Share logs.',
              }),
            },
          ],
        }),
      },
    };
    await assert.rejects(
      triageIssue({
        client,
        config: { ...config, issues: { ...config.issues, aiTriage: true } },
        number: 33,
        dryRun: false,
        force: false,
        repo: 'o/r',
        version: 'v1',
        env: { GITHUB_RUN_ID: '701' },
        model,
        log: () => {},
        onRunComplete: event => events.push(event),
      }),
      /comment write failed/
    );
    const aiEvents = events.filter(e => e.phase === 'ai-triage');
    assert.equal(aiEvents.length, 1);
    assert.deepEqual(violations(schema, aiEvents[0]), []);
    assert.equal(aiEvents[0].outcome, 'aborted');
    assert.equal(aiEvents[0].runId, '701:1:ai-triage');
    assert.equal(aiEvents[0].usage.input, 250);
  }

  // 2. dryRun: true with failed ai-triage emits 0 events
  {
    const events = [];
    const client = fakeClient({ issue });
    client.searchIssues = async () => [];
    client.recentMergedPrs = async () => [];
    const model = {
      provider: 'anthropic',
      messages: {
        create: async () => ({
          stop_reason: 'max_tokens',
          usage: { input_tokens: 300, output_tokens: 20 },
          content: [],
        }),
      },
    };
    await triageIssue({
      client,
      config: { ...config, issues: { ...config.issues, aiTriage: true } },
      number: 33,
      dryRun: true,
      force: false,
      repo: 'o/r',
      version: 'v1',
      env: { GITHUB_RUN_ID: '702' },
      model,
      log: () => {},
      onRunComplete: event => events.push(event),
    });
    assert.equal(events.length, 0);
  }
});

test('main propagates injected env to runBackfill and runLabeledAiReview without leaking process.env', async () => {
  process.env.TYPOS_BIN = '/nonexistent/typos';
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-env-prop-'));
  const prevRunId = process.env.GITHUB_RUN_ID;
  process.env.GITHUB_RUN_ID = '999999';
  const realFetch = globalThis.fetch;
  try {
    // 1. Two-item runBackfill through main() uses injected GITHUB_RUN_ID
    const backfillRunsFile = path.join(dir, 'backfill.jsonl');
    const issue1 = {
      number: 11,
      state: 'open',
      title: 'Missing repro 1',
      body: 'Broken.',
      user: { login: 'u1', type: 'User' },
      author_association: 'NONE',
      labels: [{ name: 'bug' }],
    };
    const issue2 = {
      number: 12,
      state: 'open',
      title: 'Missing repro 2',
      body: 'Broken too.',
      user: { login: 'u2', type: 'User' },
      author_association: 'NONE',
      labels: [{ name: 'bug' }],
    };
    globalThis.fetch = async (url, { method = 'GET' } = {}) => {
      const parsed = new URL(url);
      const { pathname } = parsed;
      if (method !== 'GET') return Response.json({});
      if (pathname === '/repos/o/r') return Response.json({ default_branch: 'main' });
      if (pathname === '/repos/o/r/issues') {
        return Response.json(parsed.searchParams.has('labels') ? [] : [issue1, issue2]);
      }
      if (pathname === '/repos/o/r/issues/11') return Response.json(issue1);
      if (pathname === '/repos/o/r/issues/12') return Response.json(issue2);
      if (pathname.endsWith('/comments')) return Response.json([]);
      if (pathname.includes('/git/trees/')) return Response.json({ tree: [] });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };
    await main(
      ['--lifecycle'],
      {
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_REPOSITORY_ID: '4242',
        GITHUB_REPOSITORY_OWNER_ID: '99',
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_RUN_ID: '801',
        GITHUB_RUN_ATTEMPT: '2',
        CENTINELA_RUN_EVENTS_FILE: backfillRunsFile,
      },
      () => {}
    );
    const backfillEvents = readFileSync(backfillRunsFile, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(backfillEvents.length, 2);
    assert.deepEqual(
      backfillEvents.map(e => [e.number, e.runId]),
      [
        [11, '801:2:triage'],
        [12, '801:2:triage'],
      ]
    );

    // 2. runLabeledAiReview through main() uses injected GITHUB_RUN_ID
    const labeledRunsFile = path.join(dir, 'labeled.jsonl');
    const eventFile = path.join(dir, 'labeled-event.json');
    const pr = {
      ...pullRequest(),
      number: 21,
      base: { ref: 'main', sha: 'b1', repo: { full_name: 'o/r', id: 4242, owner: { id: 99 } } },
      head: { sha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2', repo: { full_name: 'o/r' } },
    };
    writeFileSync(
      eventFile,
      JSON.stringify({
        action: 'labeled',
        label: { name: 'centinela: ai-review' },
        pull_request: pr,
        repository: { default_branch: 'main' },
      })
    );
    globalThis.fetch = async (url, { method = 'GET' } = {}) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'api.openai.com') {
        return Response.json({
          model: 'gpt-4o-mini',
          usage: { prompt_tokens: 100, completion_tokens: 20 },
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify({ summary: 'Looks good.', findings: [] }) },
            },
          ],
        });
      }
      if (method !== 'GET') return Response.json({});
      if (parsed.pathname === '/repos/o/r') return Response.json({ default_branch: 'main' });
      if (parsed.pathname === '/repos/o/r/pulls/21') return Response.json(pr);
      if (parsed.pathname === '/repos/o/r/pulls/21/files') return Response.json([file('docs/a.md')]);
      if (parsed.pathname.endsWith('/comments')) return Response.json([]);
      if (parsed.pathname.endsWith('/check-runs')) return Response.json({ check_runs: [] });
      if (parsed.pathname.includes('/git/trees/')) return Response.json({ tree: [] });
      if (parsed.pathname.includes('/collaborators/')) return Response.json({ permission: 'read' });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };
    await main(
      [],
      {
        GITHUB_EVENT_NAME: 'pull_request_target',
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_REF: 'refs/heads/main',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_REPOSITORY_ID: '4242',
        GITHUB_REPOSITORY_OWNER_ID: '99',
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_RUN_ID: '802',
        GITHUB_RUN_ATTEMPT: '3',
        OPENAI_API_KEY: 'sk-test',
        CENTINELA_RUN_EVENTS_FILE: labeledRunsFile,
      },
      () => {}
    );
    const labeledEvents = readFileSync(labeledRunsFile, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(labeledEvents.length, 1);
    assert.equal(labeledEvents[0].phase, 'ai-review');
    assert.equal(labeledEvents[0].runId, '802:3:ai-review');
  } finally {
    globalThis.fetch = realFetch;
    if (prevRunId === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = prevRunId;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subprocess SIGINT flushes completed paid calls before exiting with 130 even on repeat SIGINT', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-sigint-'));
  const eventFile = path.join(dir, 'event.json');
  const runsFile = path.join(dir, 'runs.jsonl');
  const readyFile = path.join(dir, 'step1-done');
  const cloudFile = path.join(dir, 'cloud-done');
  const stubFile = path.join(dir, 'fetch-stub.mjs');
  const pr = {
    ...pullRequest(),
    number: 55,
    base: { ref: 'main', sha: 'b1', repo: { full_name: 'o/r', id: 4242, owner: { id: 99 } } },
    head: { sha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2', repo: { full_name: 'o/r' } },
  };
  writeFileSync(
    eventFile,
    JSON.stringify({
      action: 'labeled',
      label: { name: 'centinela: ai-review' },
      pull_request: pr,
      repository: { default_branch: 'main' },
    })
  );
  writeFileSync(
    stubFile,
    `
import { writeFileSync } from 'node:fs';
const pr = ${JSON.stringify(pr)};
const readyFile = ${JSON.stringify(readyFile)};
const cloudFile = ${JSON.stringify(cloudFile)};
let aiCalls = 0;
globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
  const parsed = new URL(url);
  if (parsed.hostname === 'oidc.local') {
    return Response.json({ value: 'oidc-jwt-token' });
  }
  if (parsed.hostname === 'cloud.local') {
    writeFileSync(cloudFile + '.started', '1');
    await new Promise(resolve => setTimeout(resolve, 250));
    writeFileSync(cloudFile, String(body ?? ''));
    return new Response(null, { status: 204 });
  }
  if (parsed.hostname === 'api.openai.com') {
    aiCalls++;
    if (aiCalls === 1) {
      return Response.json({
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 175, completion_tokens: 35 },
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'list_files', arguments: '{}' } }],
            },
          },
        ],
      });
    }
    writeFileSync(readyFile, '1');
    await new Promise(resolve => setTimeout(resolve, 30_000));
    return Response.json({ choices: [] });
  }
  if (method !== 'GET') return Response.json({});
  if (parsed.pathname === '/repos/o/r') return Response.json({ default_branch: 'main' });
  if (parsed.pathname === '/repos/o/r/pulls/55') return Response.json(pr);
  if (parsed.pathname === '/repos/o/r/pulls/55/files') {
    return Response.json([{ filename: 'docs/a.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,0 +1,1 @@\\n+hi' }]);
  }
  if (parsed.pathname.endsWith('/comments')) return Response.json([]);
  if (parsed.pathname.endsWith('/check-runs')) return Response.json({ check_runs: [] });
  if (parsed.pathname.includes('/git/trees/')) return Response.json({ tree: [] });
  if (parsed.pathname.includes('/collaborators/')) return Response.json({ permission: 'read' });
  return Response.json({ message: 'Not Found' }, { status: 404 });
};
`
  );

  try {
    const child = spawn(
      process.execPath,
      ['--import', stubFile, path.resolve(new URL('../src/centinela.mjs', import.meta.url).pathname)],
      {
        env: {
          PATH: process.env.PATH ?? '',
          GITHUB_EVENT_NAME: 'pull_request_target',
          GITHUB_EVENT_PATH: eventFile,
          GITHUB_REF: 'refs/heads/main',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_REPOSITORY_ID: '4242',
          GITHUB_REPOSITORY_OWNER_ID: '99',
          GITHUB_TOKEN: 'ghs_test',
          GITHUB_RUN_ID: '909',
          GITHUB_RUN_ATTEMPT: '2',
          OPENAI_API_KEY: 'sk-test',
          CENTINELA_RUN_EVENTS_FILE: runsFile,
          CENTINELA_CLOUD_URL: 'https://cloud.local',
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.local/token',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let stderr = '';
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    let exited = false;
    const exitPromise = new Promise(resolve =>
      child.once('exit', (code, signal) => {
        exited = true;
        resolve({ code, signal });
      })
    );

    const waitUntil = async (predicate, limitMs = 10_000) => {
      const start = Date.now();
      while (!predicate()) {
        if (exited) throw new Error(`child exited early; stderr=${stderr}`);
        if (Date.now() - start > limitMs) throw new Error(`timed out waiting; stderr=${stderr}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };

    await waitUntil(() => existsSync(readyFile));
    child.kill('SIGINT');
    await waitUntil(() => existsSync(cloudFile + '.started'));
    // Second SIGINT while cloud delivery is in flight must not abort the flush.
    child.kill('SIGINT');

    const { code, signal } = await exitPromise;
    assert.equal(signal, null, `expected clean exit, got signal ${signal}; stderr=${stderr}`);
    assert.equal(code, 130, `expected exit 130, got ${code}; stderr=${stderr}`);

    const lines = readFileSync(runsFile, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.deepEqual(violations(schema, lines[0]), []);
    assert.equal(lines[0].phase, 'ai-review');
    assert.equal(lines[0].outcome, 'aborted');
    assert.equal(lines[0].runId, '909:2:ai-review');
    assert.equal(lines[0].usage.input, 175);

    const cloudBody = JSON.parse(readFileSync(cloudFile, 'utf8'));
    assert.equal(cloudBody.outcome, 'aborted');
    assert.equal(cloudBody.runId, '909:2:ai-review');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('actionsRunId builds valid workflow-run phase ids and rejects malformed inputs', () => {
  assert.equal(
    actionsRunId({ GITHUB_RUN_ID: '12345', GITHUB_RUN_ATTEMPT: '2' }, 'ai-review'),
    '12345:2:ai-review'
  );
  assert.equal(actionsRunId({ GITHUB_RUN_ID: '12345' }, 'triage'), '12345:1:triage');
  assert.equal(
    actionsRunId({ GITHUB_RUN_ID: ' 987 ', GITHUB_RUN_ATTEMPT: ' 3 ' }, 'ai-triage'),
    '987:3:ai-triage'
  );
  assert.equal(actionsRunId({ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '   ' }, 'triage'), '123:1:triage');

  for (const [env, phase] of [
    [{}, 'triage'],
    [{ GITHUB_RUN_ID: '0' }, 'triage'],
    [{ GITHUB_RUN_ID: '00' }, 'triage'],
    [{ GITHUB_RUN_ID: '-1' }, 'triage'],
    [{ GITHUB_RUN_ID: 'abc' }, 'triage'],
    [{ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '0' }, 'triage'],
    [{ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '00' }, 'triage'],
    [{ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '-2' }, 'triage'],
    [{ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: 'x' }, 'triage'],
    [{ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: 2 }, 'triage'],
    [{ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' }, 'deploy'],
    [{ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' }, null],
    [{ GITHUB_RUN_ID: '1'.repeat(80), GITHUB_RUN_ATTEMPT: '1' }, 'ai-review'],
  ]) {
    assert.equal(actionsRunId(env, phase), null, `expected null for ${JSON.stringify([env, phase])}`);
  }
});

test('createRunFlusher and installSignalHandlers flush once, bound hangs, isolate sync throws, and keep listeners across repeat signals', async () => {
  // 1. SIGTERM exits once with 143 even if SIGINT follows, sync throws do not block sibling flushes
  {
    const flusher = createRunFlusher();
    const proc = new EventEmitter();
    const exits = [];
    proc.exit = code => exits.push(code);
    let flushes = 0;
    flusher.register(() => {
      throw new Error('sync boom');
    });
    flusher.register(async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
      flushes++;
    });
    const cleanup = installSignalHandlers(flusher, { proc, timeoutMs: 500, log: () => {} });
    proc.emit('SIGTERM');
    proc.emit('SIGINT');
    assert.equal(flusher.stopping, true);
    assert.equal(proc.listenerCount('SIGINT'), 1);
    assert.equal(proc.listenerCount('SIGTERM'), 1);
    await flusher.flush();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(flushes, 1);
    assert.deepEqual(exits, [143]);
    cleanup();
    assert.equal(proc.listenerCount('SIGINT'), 0);
    assert.equal(proc.listenerCount('SIGTERM'), 0);
  }

  // 2. SIGINT exits once with 130 even if SIGTERM arrives, and hanging reporters are bounded by timeoutMs
  {
    const flusher = createRunFlusher();
    const proc = new EventEmitter();
    const exits = [];
    proc.exit = code => exits.push(code);
    flusher.register(() => new Promise(() => {}));
    const cleanup = installSignalHandlers(flusher, { proc, timeoutMs: 40, log: () => {} });
    const start = Date.now();
    proc.emit('SIGINT');
    proc.emit('SIGTERM');
    await flusher.flush(40);
    const elapsed = Date.now() - start;
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.ok(elapsed < 400, `flush took ${elapsed}ms`);
    assert.deepEqual(exits, [130]);
    cleanup();
  }

  // 3. Settled tracked promises (including rejections) settle cleanly without unhandledRejection
  {
    const flusher = createRunFlusher();
    const ok = flusher.track(Promise.resolve('done'));
    assert.equal(await ok, 'done');
    const bad = flusher.track(Promise.reject(new Error('expected')));
    await assert.rejects(bad, /expected/);
    await flusher.flush(50);
  }
});

test('cancellation gates stop exploreContext step 2, auto AI review, runBackfill item 2, runCommand react, runLabeledAction removeLabel, and in-process main flush', async () => {
  process.env.TYPOS_BIN = '/nonexistent/typos';

  // 1. Flush between exploration steps 1 and 2 stops before step 2 and emits 1 aborted event
  {
    const flusher = createRunFlusher();
    const events = [];
    let calls = 0;
    const client = fakeClient({ pr: pullRequest() });
    client.reviewComments = async () => [];
    client.fileAt = async filePath => {
      if (filePath === 'src/other.js') {
        await flusher.flush();
        return 'export const x = 1;';
      }
      return null;
    };
    const model = {
      provider: 'anthropic',
      messages: {
        create: async () => {
          calls++;
          return {
            stop_reason: 'tool_use',
            usage: { input_tokens: 190, output_tokens: 30 },
            content: [{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'src/other.js' } }],
          };
        },
      },
    };
    await assert.rejects(
      runAiReview({
        options: {
          client,
          config: { ...config, ai: { ...config.ai, agentic: true, maxToolSteps: 3 } },
          number: 9,
          dryRun: false,
          repo: 'o/r',
          version: 'v1',
          botLogin: null,
          log: () => {},
          flusher,
          onRunComplete: event => events.push(event),
        },
        model,
        env: { GITHUB_RUN_ID: '910' },
      }),
      err => err.code === 'CENTINELA_ABORTED'
    );
    assert.equal(calls, 1, 'step 2 must not run after flusher stops');
    assert.equal(events.length, 1);
    assert.equal(events[0].outcome, 'aborted');
    assert.equal(events[0].usage.input, 190);
  }

  // 2. Signal arriving during triagePullRequest reportRun prevents auto runAiReview from calling a model
  {
    const flusher = createRunFlusher();
    const events = [];
    let aiCalls = 0;
    const client = fakeClient({ pr: pullRequest() });
    client.reviewComments = async () => [];
    const model = {
      provider: 'anthropic',
      messages: {
        create: async () => {
          aiCalls++;
          return { stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 }, content: [] };
        },
      },
      beta: {
        messages: {
          stream: () => {
            aiCalls++;
            throw new Error('auto AI must not start');
          },
        },
      },
    };
    await triagePullRequest({
      client,
      config: { ...config, ai: { ...config.ai, autoReview: 'tiered', agentic: false } },
      number: 9,
      dryRun: false,
      force: false,
      repo: 'o/r',
      version: 'v1',
      env: { GITHUB_RUN_ID: '911' },
      model,
      log: () => {},
      flusher,
      onRunComplete: async event => {
        events.push(event);
        void flusher.flush();
      },
    });
    assert.equal(aiCalls, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0].phase, 'triage');
    assert.equal(events[0].outcome, 'ok');
  }

  // 3. Flush after item 1 in runBackfill stops before item 2
  {
    const flusher = createRunFlusher();
    const events = [];
    const makeIssue = number => ({
      number,
      state: 'open',
      title: `Broken ${number}`,
      body: 'Broken.',
      user: { login: `u${number}`, type: 'User' },
      author_association: 'NONE',
      labels: [{ name: config.issues.bugLabel }],
    });
    const issues = new Map([
      [101, makeIssue(101)],
      [102, makeIssue(102)],
    ]);
    const client = fakeClient({ issue: issues.get(101) });
    client.openItems = async () => [issues.get(101), issues.get(102)];
    client.issue = async n => issues.get(n);
    const count = await runBackfill({
      client,
      config: { ...config, issues: { ...config.issues, aiTriage: false } },
      dryRun: false,
      force: false,
      repo: 'o/r',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: { GITHUB_RUN_ID: '912' },
      log: () => {},
      flusher,
      onRunComplete: async event => {
        events.push(event);
        await flusher.flush();
      },
    });
    assert.equal(count, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0].number, 101);
  }

  // 4. runCommand skips react and runLabeledAction skips removeLabel when flusher.stopping is true
  {
    const flusher = createRunFlusher();
    const reacted = [];
    const removed = [];
    const client = fakeClient({ pr: pullRequest() });
    client.collaboratorPermission = async () => 'write';
    client.comment = async () => {};
    client.react = async (id, emoji) => reacted.push([id, emoji]);
    client.removeLabel = async (n, name) => removed.push([n, name]);
    await flusher.flush();
    await runCommand({
      command: { name: 'help', commentId: 7, login: 'maint', association: 'OWNER', language: 'en' },
      options: { client, config, number: 9, dryRun: false, log: () => {}, flusher },
      kind: 'pr',
      env: {},
    });
    assert.deepEqual(reacted, []);
    await runLabeledAction(
      { client, config, number: 9, dryRun: false, log: () => {}, flusher },
      'centinela: ai-review',
      async () => false
    );
    assert.deepEqual(removed, []);
  }

  // 5. In-process main(argv, env, log, { flusher }) writes aborted JSONL with runId on flush
  {
    const dir = mkdtempSync(path.join(tmpdir(), 'centinela-main-flush-'));
    const eventFile = path.join(dir, 'event.json');
    const runsFile = path.join(dir, 'runs.jsonl');
    const pr = {
      ...pullRequest(),
      number: 77,
      base: { ref: 'main', sha: 'b1', repo: { full_name: 'o/r', id: 4242, owner: { id: 99 } } },
      head: { sha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2', repo: { full_name: 'o/r' } },
    };
    writeFileSync(
      eventFile,
      JSON.stringify({
        action: 'labeled',
        label: { name: 'centinela: ai-review' },
        pull_request: pr,
        repository: { default_branch: 'main' },
      })
    );
    const flusher = createRunFlusher();
    const realFetch = globalThis.fetch;
    let aiStep = 0;
    let releaseStep2;
    let markStep2Started;
    const step2Started = new Promise(resolve => {
      markStep2Started = resolve;
    });
    const step2Gate = new Promise(resolve => {
      releaseStep2 = resolve;
    });
    globalThis.fetch = async (url, { method = 'GET' } = {}) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'api.openai.com') {
        aiStep++;
        if (aiStep === 1) {
          return Response.json({
            model: 'gpt-4o-mini',
            usage: { prompt_tokens: 140, completion_tokens: 22 },
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: null,
                  tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'list_files', arguments: '{}' } }],
                },
              },
            ],
          });
        }
        markStep2Started();
        await step2Gate;
        throw new Error('aborted fetch');
      }
      if (method !== 'GET') return Response.json({});
      if (parsed.pathname === '/repos/o/r') return Response.json({ default_branch: 'main' });
      if (parsed.pathname === '/repos/o/r/pulls/77') return Response.json(pr);
      if (parsed.pathname === '/repos/o/r/pulls/77/files') return Response.json([file('docs/a.md')]);
      if (parsed.pathname.endsWith('/comments')) return Response.json([]);
      if (parsed.pathname.endsWith('/check-runs')) return Response.json({ check_runs: [] });
      if (parsed.pathname.includes('/git/trees/')) return Response.json({ tree: [] });
      if (parsed.pathname.includes('/collaborators/')) return Response.json({ permission: 'read' });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };
    try {
      const runPromise = main(
        [],
        {
          GITHUB_EVENT_NAME: 'pull_request_target',
          GITHUB_EVENT_PATH: eventFile,
          GITHUB_REF: 'refs/heads/main',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_REPOSITORY_ID: '4242',
          GITHUB_REPOSITORY_OWNER_ID: '99',
          GITHUB_TOKEN: 'ghs_test',
          GITHUB_RUN_ID: '913',
          GITHUB_RUN_ATTEMPT: '1',
          OPENAI_API_KEY: 'sk-test',
          CENTINELA_RUN_EVENTS_FILE: runsFile,
        },
        () => {},
        { flusher }
      );
      await step2Started;
      await flusher.flush();
      releaseStep2();
      await runPromise;

      const lines = readFileSync(runsFile, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      assert.equal(lines.length, 1);
      assert.deepEqual(violations(schema, lines[0]), []);
      assert.equal(lines[0].phase, 'ai-review');
      assert.equal(lines[0].outcome, 'aborted');
      assert.equal(lines[0].runId, '913:1:ai-review');
      assert.equal(lines[0].usage.input, 140);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('signal race during verifyOpenThreads batch 2 fileAt stops before second model call', async () => {
  process.env.TYPOS_BIN = '/nonexistent/typos';
  const flusher = createRunFlusher();
  const events = [];
  let markReportStarted;
  let releaseReport;
  const reportStarted = new Promise(resolve => {
    markReportStarted = resolve;
  });
  const reportGate = new Promise(resolve => {
    releaseReport = resolve;
  });
  const threads = Array.from({ length: 16 }, (_, i) => ({
    id: `T${i + 1}`,
    isResolved: false,
    isOutdated: false,
    path: 'docs/a.md',
    line: 1,
    comments: {
      nodes: [
        {
          id: 200 + i,
          author: { login: 'centinela', __typename: 'Bot' },
          body: `<!-- centinela-ai-finding fp=${String(i + 1).padStart(12, '0')} sev=suggestion -->\nFix #${i + 1}`,
        },
      ],
    },
  }));
  let createCalls = 0;
  let flushPromise = null;
  const client = fakeClient({ pr: pullRequest() });
  client.reviewThreads = async () => threads;
  client.fileAt = async () => {
    if (createCalls === 1 && !flushPromise) {
      flushPromise = flusher.flush();
    }
    return 'hello\n';
  };
  const model = {
    provider: 'anthropic',
    messages: {
      create: async () => {
        createCalls++;
        return {
          model: 'claude-sonnet-5-5',
          usage: { input_tokens: 300, output_tokens: 40 },
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                decisions: threads.slice(0, 15).map(t => ({
                  threadId: t.id,
                  status: 'still_open',
                  reason: 'Still present.',
                })),
              }),
            },
          ],
        };
      },
    },
  };
  const runPromise = triagePullRequest({
    client,
    config,
    number: 9,
    dryRun: false,
    force: false,
    repo: 'o/r',
    version: 'v1',
    env: { GITHUB_RUN_ID: '920' },
    model,
    flusher,
    log: () => {},
    onRunComplete: async event => {
      events.push(event);
      markReportStarted();
      await reportGate;
    },
  });
  await reportStarted;
  releaseReport();
  await assert.rejects(runPromise, err => err.code === 'CENTINELA_ABORTED');
  await flushPromise;
  assert.equal(createCalls, 1, 'batch 2 must not invoke model.messages.create after flusher stops');
  assert.equal(events.length, 1);
  assert.deepEqual(violations(schema, events[0]), []);
  assert.equal(events[0].phase, 'triage');
  assert.equal(events[0].outcome, 'aborted');
  assert.equal(events[0].runId, '920:1:triage');
  assert.equal(events[0].usage.input, 300);
});

test('signal race during triageIssue context loading stops triageIssueWithAi before model call', async () => {
  const flusher = createRunFlusher();
  const events = [];
  const issue = {
    number: 34,
    state: 'open',
    title: 'Crash on export',
    body: '## Problem\n\nExporting crashes immediately.\n',
    user: { login: 'mkato', type: 'User' },
    author_association: 'NONE',
    labels: [],
  };
  const client = fakeClient({ issue });
  client.searchIssues = async () => {
    await flusher.flush();
    return [];
  };
  client.recentMergedPrs = async () => [];
  let modelCalls = 0;
  const model = {
    provider: 'anthropic',
    messages: {
      create: async () => {
        modelCalls++;
        return {
          model: 'claude-haiku-5-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 180, output_tokens: 30 },
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                category: 'bug',
                labels: ['bug'],
                summary: 'Export crash.',
                nextStep: 'Share logs.',
              }),
            },
          ],
        };
      },
    },
  };
  await assert.rejects(
    triageIssue({
      client,
      config: { ...config, issues: { ...config.issues, aiTriage: true } },
      number: 34,
      dryRun: false,
      force: false,
      repo: 'o/r',
      version: 'v1',
      env: { GITHUB_RUN_ID: '921' },
      model,
      flusher,
      log: () => {},
      onRunComplete: event => events.push(event),
    }),
    err => err.code === 'CENTINELA_ABORTED'
  );
  assert.equal(modelCalls, 0, 'triageIssueWithAi must not invoke model after flusher stops');
  assert.equal(events.filter(e => e.phase === 'ai-triage').length, 0);
});

test('installSignalHandlers survives sync log throws and rejected or throwing flush without unhandled rejections', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    // 1. Sync log throw (e.g. EPIPE) still runs flush and proc.exit(130)
    const flusher = createRunFlusher();
    const proc = new EventEmitter();
    const exits = [];
    proc.exit = code => exits.push(code);
    let flushed = 0;
    flusher.register(async () => {
      flushed++;
    });
    const cleanup = installSignalHandlers(flusher, {
      proc,
      timeoutMs: 200,
      log: () => {
        throw new Error('EPIPE');
      },
    });
    proc.emit('SIGINT');
    assert.equal(flusher.stopping, true);
    await flusher.flush(200);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(flushed, 1);
    assert.deepEqual(exits, [130]);
    cleanup();

    // 2. Rejected flush promise still calls proc.exit(143) with no unhandled rejection
    const proc2 = new EventEmitter();
    const exits2 = [];
    proc2.exit = code => exits2.push(code);
    let flushCalls2 = 0;
    const cleanup2 = installSignalHandlers(
      {
        flush: () => {
          flushCalls2++;
          return Promise.reject(new Error('flush failed'));
        },
      },
      { proc: proc2, timeoutMs: 200, log: () => {} }
    );
    proc2.emit('SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(flushCalls2, 1);
    assert.deepEqual(exits2, [143]);
    cleanup2();

    // 3. Synchronous flush throw still calls proc.exit(130) with no unhandled rejection
    const proc3 = new EventEmitter();
    const exits3 = [];
    proc3.exit = code => exits3.push(code);
    const cleanup3 = installSignalHandlers(
      {
        flush: () => {
          throw new Error('sync flush failed');
        },
      },
      { proc: proc3, timeoutMs: 200, log: () => {} }
    );
    proc3.emit('SIGINT');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(exits3, [130]);
    cleanup3();

    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
