import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { main, parseTarget, runCommand, runLabeledAction, triageIssue } from '../src/centinela.mjs';
import { DEFAULTS, resolveConfig } from '../src/lib/config.mjs';
import {
  ISSUE_AI_MARKER,
  ISSUE_AI_RUNS_MARKER,
  MAX_ISSUE_RUN_TIMESTAMPS,
  checkIssueAiTriageQuota,
  issueAiKey,
  readIssueAiKey,
  readIssueAiRunTimestamps,
  renderIssueAiComment,
  renderPendingIssueAiComment,
  stampIssueAiRunTimestamps,
} from '../src/lib/issues.mjs';

const schema = JSON.parse(
  readFileSync(new URL('../schema/centinela.schema.json', import.meta.url), 'utf8')
);

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

function makeStatefulIssueClient({
  number = 69,
  title = 'Crash when exporting CSV',
  body = 'Steps to reproduce: open app, click export, crash.',
  labels = ['bug'],
  author = 'contributor',
  initialComments = [],
  botLogin = 'centinela[bot]',
  upsertOverride = null,
} = {}) {
  let current = {
    number,
    state: 'open',
    title,
    body,
    labels: labels.map(name => ({ name })),
    user: { login: author, type: 'User' },
    author_association: 'FIRST_TIME_CONTRIBUTOR',
  };
  let nextId = 500;
  const comments = initialComments.map(c => ({ ...c }));
  const writes = [];

  const client = {
    stateComments: comments,
    writes,
    setIssue(patch) {
      current = {
        ...current,
        ...patch,
        labels: patch.labels ? patch.labels.map(name => ({ name })) : current.labels,
      };
    },
    issue: async () => current,
    comments: async () => comments.map(c => ({ ...c })),
    repository: async () => ({ id: 1001, owner: { id: 77 }, default_branch: 'main' }),
    fileAt: async () => null,
    tree: async () => [],
    searchIssues: async () => [],
    closedPulls: async () => [],
    recentMergedPrs: async () => [],
    collaboratorPermission: async login => (login === 'maintainer' ? 'admin' : 'none'),
    ensureLabel: async def => writes.push(['ensureLabel', def.name]),
    addLabels: async (n, names) => {
      writes.push(['addLabels', names]);
      for (const name of names) {
        if (!current.labels.some(l => l.name === name)) current.labels.push({ name });
      }
    },
    removeLabel: async (n, name) => {
      writes.push(['removeLabel', name]);
      current.labels = current.labels.filter(l => l.name !== name);
    },
    react: async (commentId, reaction) => writes.push(['react', commentId, reaction]),
    comment: async (n, text) => writes.push(['comment', n, text]),
    upsertComment: async (n, existing, text) => {
      writes.push(['upsertComment', existing?.id ?? null, text]);
      if (upsertOverride) {
        return upsertOverride({ number: n, existing, body: text, comments, nextId: () => ++nextId });
      }
      if (existing) {
        const idx = comments.findIndex(c => c.id === existing.id);
        if (idx >= 0) {
          comments[idx] = { ...comments[idx], body: text };
          return { data: { id: existing.id } };
        }
      }
      const id = ++nextId;
      comments.push({ id, user: { type: 'Bot', login: botLogin }, body: text });
      return { data: { id } };
    },
  };
  return client;
}

function makeOkModel(onCall = null) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    messages: {
      create: async req => {
        calls++;
        if (onCall) await onCall(calls, req);
        return {
          model: 'claude-sonnet-5-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 200, output_tokens: 80 },
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                kind: 'code-bug',
                labels: ['bug'],
                duplicateOf: 0,
                fixedByPr: 0,
                closeIfFixed: false,
                needsClarification: false,
                questions: [],
                relevantFiles: ['src/export.mjs'],
                contributionBrief: '',
                summary: `Triaged revision ${calls}.`,
              }),
            },
          ],
        };
      },
    },
  };
}

test('readIssueAiRunTimestamps reads LF/CRLF markers, ignores legacy/spoofed markers, and caps length', () => {
  assert.deepEqual(
    readIssueAiRunTimestamps(`${ISSUE_AI_MARKER} key=abcdef0123456789 -->\n${ISSUE_AI_RUNS_MARKER}1000,2000 -->\nSummary`),
    [1000, 2000]
  );
  assert.deepEqual(
    readIssueAiRunTimestamps(`${ISSUE_AI_MARKER} key=abcdef0123456789 -->\r\n${ISSUE_AI_RUNS_MARKER}1000,2000 -->\r\nSummary`),
    [1000, 2000]
  );
  assert.deepEqual(
    readIssueAiRunTimestamps(`${ISSUE_AI_MARKER} key=abcdef0123456789 -->\nLegacy summary without runs`),
    []
  );
  assert.deepEqual(
    readIssueAiRunTimestamps(
      `${ISSUE_AI_MARKER} key=abcdef0123456789 -->\nQuoted by user:\n${ISSUE_AI_RUNS_MARKER}1000,2000 -->`
    ),
    []
  );
  assert.deepEqual(
    readIssueAiRunTimestamps(`${ISSUE_AI_RUNS_MARKER}1000,2000 -->\nBare runs line`),
    []
  );

  const many = Array.from({ length: MAX_ISSUE_RUN_TIMESTAMPS + 15 }, (_, i) => T0 + i * 1000);
  const body = `${ISSUE_AI_MARKER} key=abcdef0123456789 -->\n${ISSUE_AI_RUNS_MARKER}${many.join(',')} -->\nBody`;
  const parsed = readIssueAiRunTimestamps(body);
  assert.equal(parsed.length, MAX_ISSUE_RUN_TIMESTAMPS);
  assert.deepEqual(parsed, many.slice(-MAX_ISSUE_RUN_TIMESTAMPS));
});

test('stampIssueAiRunTimestamps inserts, updates in place, preserves key/body (LF & CRLF), and strips on empty', () => {
  const legacyLf = `${ISSUE_AI_MARKER} key=0123456789abcdef -->\nVisible body\nLine 2`;
  const stampedLf = stampIssueAiRunTimestamps(legacyLf, [1000]);
  assert.equal(readIssueAiKey(stampedLf), '0123456789abcdef');
  assert.deepEqual(readIssueAiRunTimestamps(stampedLf), [1000]);
  assert.equal(
    stampedLf,
    `${ISSUE_AI_MARKER} key=0123456789abcdef -->\n${ISSUE_AI_RUNS_MARKER}1000 -->\nVisible body\nLine 2`
  );

  const updatedLf = stampIssueAiRunTimestamps(stampedLf, [1000, 2000]);
  assert.equal(readIssueAiKey(updatedLf), '0123456789abcdef');
  assert.deepEqual(readIssueAiRunTimestamps(updatedLf), [1000, 2000]);
  assert.equal(
    updatedLf,
    `${ISSUE_AI_MARKER} key=0123456789abcdef -->\n${ISSUE_AI_RUNS_MARKER}1000,2000 -->\nVisible body\nLine 2`
  );

  const legacyCrlf = `${ISSUE_AI_MARKER} key=0123456789abcdef -->\r\nVisible body\r\nLine 2`;
  const stampedCrlf = stampIssueAiRunTimestamps(legacyCrlf, [1000]);
  assert.equal(
    stampedCrlf,
    `${ISSUE_AI_MARKER} key=0123456789abcdef -->\r\n${ISSUE_AI_RUNS_MARKER}1000 -->\r\nVisible body\r\nLine 2`
  );
  const updatedCrlf = stampIssueAiRunTimestamps(stampedCrlf, [1000, 2000]);
  assert.equal(
    updatedCrlf,
    `${ISSUE_AI_MARKER} key=0123456789abcdef -->\r\n${ISSUE_AI_RUNS_MARKER}1000,2000 -->\r\nVisible body\r\nLine 2`
  );

  const singleLine = `${ISSUE_AI_MARKER} key=0123456789abcdef -->`;
  const stampedSingle = stampIssueAiRunTimestamps(singleLine, [1000]);
  assert.equal(
    stampedSingle,
    `${ISSUE_AI_MARKER} key=0123456789abcdef -->\n${ISSUE_AI_RUNS_MARKER}1000 -->`
  );
  assert.deepEqual(readIssueAiRunTimestamps(stampedSingle), [1000]);

  assert.equal(stampIssueAiRunTimestamps(updatedLf, []), legacyLf);
  assert.equal(stampIssueAiRunTimestamps(updatedLf, [0, -5, Number.NaN]), legacyLf);
  assert.equal(stampIssueAiRunTimestamps(legacyLf, []), legacyLf);
  assert.equal(stampIssueAiRunTimestamps(stampedSingle, []), singleLine);

  const nonMarker = 'Plain comment without marker';
  assert.equal(stampIssueAiRunTimestamps(nonMarker, [1000]), nonMarker);

  const malformedHeader = `${ISSUE_AI_MARKER} key=0123456789abcdef --> trailing\nBody`;
  assert.equal(stampIssueAiRunTimestamps(malformedHeader, [1000]), malformedHeader);
});

test('renderPendingIssueAiComment renders pending key, runs marker, and localized EN/ES copy', () => {
  const en = renderPendingIssueAiComment({ runTimestamps: [T0], language: 'en' });
  assert.equal(readIssueAiKey(en), null);
  assert.deepEqual(readIssueAiRunTimestamps(en), [T0]);
  assert.match(en, /AI triage has started/);
  assert.match(en, /\/centinela triage/);
  assert.doesNotMatch(en, /edit the issue/i);

  const es = renderPendingIssueAiComment({ runTimestamps: [T0], language: 'es', formality: 'tu' });
  assert.equal(readIssueAiKey(es), null);
  assert.deepEqual(readIssueAiRunTimestamps(es), [T0]);
  assert.match(es, /El triage con IA ha comenzado/);
  assert.match(es, /\/centinela triage/);
  assert.doesNotMatch(es, /edita|edite/i);
});

test('renderIssueAiComment includes runs marker when non-empty and omits when empty', () => {
  const issue = { title: 'Bug', body: 'Details' };
  const result = { summary: 'Summary.', labels: [], questions: [] };
  const withRuns = renderIssueAiComment({ issue, result, runTimestamps: [T0, T0 + 1000] });
  assert.equal(readIssueAiKey(withRuns), issueAiKey(issue));
  assert.deepEqual(readIssueAiRunTimestamps(withRuns), [T0, T0 + 1000]);

  const withoutRuns = renderIssueAiComment({ issue, result });
  assert.equal(readIssueAiKey(withoutRuns), issueAiKey(issue));
  assert.deepEqual(readIssueAiRunTimestamps(withoutRuns), []);
  assert.doesNotMatch(withoutRuns, /centinela-issue-ai-runs/);
});

test('checkIssueAiTriageQuota enforces hourly and per-issue caps, null disables, 0 blocks, 50 works', () => {
  assert.deepEqual(
    checkIssueAiTriageQuota({ runTimestamps: [T0 - 10_000, T0 - 5_000], now: T0 }),
    { allowed: true, reason: null, inLastHour: 2, total: 2 }
  );
  assert.deepEqual(
    checkIssueAiTriageQuota({
      runTimestamps: [T0 - 30_000, T0 - 20_000, T0 - 10_000],
      now: T0,
    }),
    { allowed: false, reason: 'hourly-limit', inLastHour: 3, total: 3 }
  );
  assert.deepEqual(
    checkIssueAiTriageQuota({
      runTimestamps: [T0 - 5 * HOUR, T0 - 4 * HOUR, T0 - 3 * HOUR, T0 - 2 * HOUR, T0 - 10_000],
      now: T0,
    }),
    { allowed: false, reason: 'issue-limit', inLastHour: 1, total: 5 }
  );
  assert.deepEqual(
    checkIssueAiTriageQuota({
      runTimestamps: [T0 - 30_000, T0 - 20_000, T0 - 10_000],
      now: T0,
      config: { issues: { maxAiTriagePerHour: null, maxAiTriagePerIssue: 5 } },
    }),
    { allowed: true, reason: null, inLastHour: 3, total: 3 }
  );
  assert.deepEqual(
    checkIssueAiTriageQuota({
      runTimestamps: [T0 - 5 * HOUR, T0 - 4 * HOUR, T0 - 3 * HOUR, T0 - 2 * HOUR, T0 - 10_000],
      now: T0,
      config: { issues: { maxAiTriagePerHour: 3, maxAiTriagePerIssue: null } },
    }),
    { allowed: true, reason: null, inLastHour: 1, total: 5 }
  );
  assert.deepEqual(
    checkIssueAiTriageQuota({
      runTimestamps: [],
      now: T0,
      config: { issues: { maxAiTriagePerHour: 0, maxAiTriagePerIssue: 5 } },
    }),
    { allowed: false, reason: 'hourly-limit', inLastHour: 0, total: 0 }
  );
  assert.deepEqual(
    checkIssueAiTriageQuota({
      runTimestamps: [],
      now: T0,
      config: { issues: { maxAiTriagePerHour: null, maxAiTriagePerIssue: 0 } },
    }),
    { allowed: false, reason: 'issue-limit', inLastHour: 0, total: 0 }
  );

  const fiftyOld = Array.from({ length: 50 }, (_, i) => T0 - (i + 2) * HOUR);
  assert.deepEqual(
    checkIssueAiTriageQuota({
      runTimestamps: fiftyOld,
      now: T0,
      config: { issues: { maxAiTriagePerHour: 50, maxAiTriagePerIssue: 50 } },
    }),
    { allowed: false, reason: 'issue-limit', inLastHour: 0, total: 50 }
  );
  assert.deepEqual(
    checkIssueAiTriageQuota({
      runTimestamps: [Number.NaN, -10, 0, Number.POSITIVE_INFINITY, T0 - 1000],
      now: T0,
    }),
    { allowed: true, reason: null, inLastHour: 1, total: 1 }
  );
});

test('resolveConfig and schema validate issues.maxAiTriagePerHour and issues.maxAiTriagePerIssue', () => {
  assert.equal(DEFAULTS.issues.maxAiTriagePerHour, 3);
  assert.equal(DEFAULTS.issues.maxAiTriagePerIssue, 5);

  const defaultsIssuesSnapshot = structuredClone(DEFAULTS.issues);
  assert.equal(resolveConfig({ issues: { maxAiTriagePerHour: null, maxAiTriagePerIssue: null } }).issues.maxAiTriagePerHour, null);
  assert.equal(resolveConfig({ issues: { maxAiTriagePerHour: 0, maxAiTriagePerIssue: 0 } }).issues.maxAiTriagePerIssue, 0);
  assert.equal(resolveConfig({ issues: { maxAiTriagePerHour: 50, maxAiTriagePerIssue: 50 } }).issues.maxAiTriagePerHour, 50);
  assert.deepEqual(DEFAULTS.issues, defaultsIssuesSnapshot);

  for (const key of ['maxAiTriagePerHour', 'maxAiTriagePerIssue']) {
    for (const bad of [-1, 51, 1.5, '3', true]) {
      assert.throws(
        () => resolveConfig({ issues: { [key]: bad } }),
        new RegExp(`issues\\.${key} must be an integer between 0 and 50, or null`)
      );
    }
    assert.deepEqual(schema.properties.issues.properties[key], {
      type: ['integer', 'null'],
      minimum: 0,
      maximum: 50,
    });
  }
  assert.throws(() => resolveConfig({ issues: null }), /issues must be an object/);
  assert.throws(() => resolveConfig({ issues: [] }), /issues must be an object/);
});

test('5 sequential edits within 1 hour make 3 model calls, log 2 pauses, and keep deterministic checks running', async () => {
  const client = makeStatefulIssueClient({ body: 'Too short' });
  const model = makeOkModel();
  const config = resolveConfig({ issues: { aiTriage: true, maxAiTriagePerHour: 3, maxAiTriagePerIssue: 5 } });
  const logs = [];
  const eventsByEdit = [];

  for (let i = 1; i <= 5; i++) {
    client.setIssue({ body: `Edit ${i}: still missing details` });
    const events = [];
    const res = await triageIssue({
      client,
      config,
      number: 69,
      dryRun: false,
      force: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      model,
      clock: () => T0 + i * 60_000,
      log: msg => logs.push(msg),
      onRunComplete: e => events.push(e),
    });
    assert.ok(res.findings.length > 0, `deterministic checks should still run on edit ${i}`);
    eventsByEdit.push(events.map(e => e.phase));
  }

  assert.equal(model.calls, 3);
  const paused = logs.filter(l => l.includes('auto AI issue triage paused') && l.includes('/centinela triage'));
  assert.equal(paused.length, 2);
  assert.match(paused[0], /hourly-limit: 3\/hr, 3 total/);
  assert.deepEqual(eventsByEdit[0], ['triage', 'ai-triage']);
  assert.deepEqual(eventsByEdit[2], ['triage', 'ai-triage']);
  assert.deepEqual(eventsByEdit[3], ['triage']);
  assert.deepEqual(eventsByEdit[4], ['triage']);
});

test('first-run failure or cancellation cannot bypass the quota (throw, truncated, unreadable)', async () => {
  const config = resolveConfig({ issues: { aiTriage: true, maxAiTriagePerHour: 3, maxAiTriagePerIssue: 5 } });
  const modes = [
    {
      name: 'throws',
      run: async () => {
        throw new Error('simulated cancel/network error');
      },
    },
    {
      name: 'truncated',
      run: async () => ({ stop_reason: 'max_tokens', content: [], usage: { input_tokens: 100, output_tokens: 10 } }),
    },
    {
      name: 'unreadable',
      run: async () => ({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'not json' }],
        usage: { input_tokens: 100, output_tokens: 10 },
      }),
    },
  ];

  for (const mode of modes) {
    const client = makeStatefulIssueClient();
    let calls = 0;
    const seenStampsInsideModel = [];
    const model = {
      messages: {
        create: async () => {
          calls++;
          const aiComments = client.stateComments.filter(c => c.body.startsWith(`${ISSUE_AI_MARKER} `));
          assert.equal(aiComments.length, 1, `${mode.name}: expected 1 AI comment before model call`);
          seenStampsInsideModel.push(readIssueAiRunTimestamps(aiComments[0].body).length);
          return mode.run();
        },
      },
    };

    for (let i = 1; i <= 5; i++) {
      client.setIssue({ body: `Mode ${mode.name} revision ${i}` });
      await triageIssue({
        client,
        config,
        number: 69,
        dryRun: false,
        force: false,
        repo: 'owner/repo',
        version: 'v1',
        botLogin: 'centinela[bot]',
        env: {},
        model,
        clock: () => T0 + i * 60_000,
        log: () => {},
      }).catch(() => null);
    }

    assert.equal(calls, 3, `${mode.name}: expected 3 model calls`);
    assert.deepEqual(seenStampsInsideModel, [1, 2, 3], `${mode.name}: pre-call timestamp must exist before each call`);
    const aiComments = client.stateComments.filter(c => c.body.startsWith(`${ISSUE_AI_MARKER} `));
    assert.equal(aiComments.length, 1, `${mode.name}: should reuse single AI comment`);
  }
});

test('subsequent-run failure or truncation still persists and counts the pre-call timestamp', async () => {
  const client = makeStatefulIssueClient();
  const config = resolveConfig({ issues: { aiTriage: true, maxAiTriagePerHour: 3, maxAiTriagePerIssue: 5 } });
  let calls = 0;
  const model = {
    messages: {
      create: async () => {
        calls++;
        if (calls === 2) throw new Error('network drop');
        if (calls === 3) return { stop_reason: 'max_tokens', content: [], usage: { input_tokens: 10, output_tokens: 5 } };
        return {
          model: 'claude-sonnet-5-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                kind: 'code-bug',
                labels: ['bug'],
                duplicateOf: 0,
                fixedByPr: 0,
                closeIfFixed: false,
                needsClarification: false,
                questions: [],
                relevantFiles: [],
                contributionBrief: '',
                summary: `Run ${calls} summary.`,
              }),
            },
          ],
        };
      },
    },
  };

  for (let i = 1; i <= 4; i++) {
    client.setIssue({ body: `Subsequent failure edit ${i}` });
    await triageIssue({
      client,
      config,
      number: 69,
      dryRun: false,
      force: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      model,
      clock: () => T0 + i * 60_000,
      log: () => {},
    }).catch(() => null);
  }

  assert.equal(calls, 3);
  const aiComment = client.stateComments.find(c => c.body.startsWith(`${ISSUE_AI_MARKER} `));
  assert.equal(readIssueAiRunTimestamps(aiComment.body).length, 3);
  assert.match(aiComment.body, /Run 1 summary\./);
});

test('403/404 fallback comment ID returned from pre-call write is reused on post-call update', async () => {
  const client = makeStatefulIssueClient({
    title: 'Add dark mode toggle',
    body: 'Please add a dark mode toggle in settings.',
    labels: ['enhancement'],
    initialComments: [
      {
        id: 42,
        user: { type: 'Bot', login: 'centinela[bot]' },
        body: `${ISSUE_AI_MARKER} key=0000000000000000 -->\nOld bot comment`,
      },
    ],
    upsertOverride: ({ existing, body, comments, nextId }) => {
      if (existing?.id === 42) {
        // Simulate 403/404 PATCH fallback creating a new comment with id 999.
        comments.push({ id: 999, user: { type: 'Bot', login: 'centinela[bot]' }, body });
        return { data: { id: 999 } };
      }
      if (existing) {
        const idx = comments.findIndex(c => c.id === existing.id);
        if (idx >= 0) comments[idx] = { ...comments[idx], body };
        return { data: { id: existing.id } };
      }
      const id = nextId();
      comments.push({ id, user: { type: 'Bot', login: 'centinela[bot]' }, body });
      return { data: { id } };
    },
  });
  const model = makeOkModel();
  const config = resolveConfig({ issues: { aiTriage: true } });

  await triageIssue({
    client,
    config,
    number: 69,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model,
    clock: () => T0,
    log: () => {},
  });

  const aiUpserts = client.writes.filter(
    w => w[0] === 'upsertComment' && w[2].startsWith(`${ISSUE_AI_MARKER} `)
  );
  assert.equal(aiUpserts.length, 2);
  assert.equal(aiUpserts[0][1], 42);
  assert.equal(aiUpserts[1][1], 999);
  assert.equal(client.stateComments.filter(c => c.id === 999).length, 1);
  assert.match(client.stateComments.find(c => c.id === 999).body, /Triaged revision 1\./);
});

test('pre-call persistence failure fails closed without calling the model', async () => {
  const config = resolveConfig({ issues: { aiTriage: true } });

  for (const scenario of [
    {
      name: 'rejected write',
      client: makeStatefulIssueClient({
        title: 'Add dark mode toggle',
        body: 'Please add a dark mode toggle in settings.',
        labels: ['enhancement'],
        upsertOverride: async () => {
          throw new Error('rate limited');
        },
      }),
      match: /could not record AI issue triage attempt \(rate limited\); skipping/,
    },
    {
      name: 'missing id in API response',
      client: makeStatefulIssueClient({
        title: 'Add dark mode toggle',
        body: 'Please add a dark mode toggle in settings.',
        labels: ['enhancement'],
        upsertOverride: async () => ({ data: null }),
      }),
      match: /could not record AI issue triage attempt \(missing comment id\); skipping/,
    },
    {
      name: 'malformed existing header',
      client: makeStatefulIssueClient({
        title: 'Add dark mode toggle',
        body: 'Please add a dark mode toggle in settings.',
        labels: ['enhancement'],
        initialComments: [
          {
            id: 42,
            user: { type: 'Bot', login: 'centinela[bot]' },
            body: `${ISSUE_AI_MARKER} key=abcdef0123456789 --> extra\nCorrupted header`,
          },
        ],
      }),
      match: /could not record AI issue triage attempt \(invalid marker\); skipping/,
    },
  ]) {
    const model = makeOkModel();
    const logs = [];
    await triageIssue({
      client: scenario.client,
      config,
      number: 69,
      dryRun: false,
      force: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      model,
      clock: () => T0,
      log: msg => logs.push(msg),
    });
    assert.equal(model.calls, 0, `${scenario.name}: model must not be called`);
    assert.ok(logs.some(l => scenario.match.test(l)), `${scenario.name}: expected skip log, got ${logs.join('; ')}`);
  }
});

test('per-issue cap stops edits spaced >1h apart once maxAiTriagePerIssue is reached', async () => {
  const client = makeStatefulIssueClient();
  const model = makeOkModel();
  const config = resolveConfig({ issues: { aiTriage: true, maxAiTriagePerHour: 2, maxAiTriagePerIssue: 4 } });
  const logs = [];

  for (let i = 1; i <= 5; i++) {
    client.setIssue({ body: `Hourly spaced edit ${i}` });
    await triageIssue({
      client,
      config,
      number: 69,
      dryRun: false,
      force: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      model,
      clock: () => T0 + i * 2 * HOUR,
      log: msg => logs.push(msg),
    });
  }

  assert.equal(model.calls, 4);
  assert.ok(logs.some(l => /issue-limit: 0\/hr, 4 total/.test(l)));
});

test('manual /centinela triage, aiTriage label, and force bypass quota while preserving history; author /centinela recheck stays capped', async () => {
  const priorRuns = [T0 + 1000, T0 + 2000, T0 + 3000];
  const client = makeStatefulIssueClient({
    body: 'Initial body with edits',
    initialComments: [
      {
        id: 77,
        user: { type: 'Bot', login: 'centinela[bot]' },
        body: `${ISSUE_AI_MARKER} key=deadbeefdeadbeef -->\n${ISSUE_AI_RUNS_MARKER}${priorRuns.join(',')} -->\nPrevious triage`,
      },
    ],
  });
  const model = makeOkModel();
  const config = resolveConfig({
    maintainers: ['maintainer'],
    issues: { aiTriage: true, maxAiTriagePerHour: 3, maxAiTriagePerIssue: 5 },
  });
  const baseOptions = {
    client,
    config,
    number: 69,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    clock: () => T0 + 4000,
    log: () => {},
  };

  // 1. Author /centinela recheck remains capped.
  await runCommand({
    command: {
      name: 'recheck',
      login: 'contributor',
      association: 'FIRST_TIME_CONTRIBUTOR',
      author: 'contributor',
      commentId: 10,
      language: 'en',
    },
    options: baseOptions,
    kind: 'issue',
    env: {},
  });
  assert.equal(model.calls, 0);

  // 2. Maintainer /centinela triage bypasses cap and preserves timestamps.
  await runCommand({
    command: {
      name: 'triage',
      login: 'maintainer',
      association: 'OWNER',
      author: 'contributor',
      commentId: 11,
      language: 'en',
    },
    options: baseOptions,
    kind: 'issue',
    env: {},
  });
  assert.equal(model.calls, 1);
  assert.deepEqual(readIssueAiRunTimestamps(client.stateComments[0].body), priorRuns);

  // 3. Maintainer `centinela: triage` label bypasses cap and preserves timestamps.
  await runLabeledAction(baseOptions, config.labels.aiTriage.name, () =>
    triageIssue({
      ...baseOptions,
      runAi: true,
      env: {},
      labelEvent: { action: 'labeled', eventLabel: config.labels.aiTriage.name },
    })
  );
  assert.equal(model.calls, 2);
  assert.deepEqual(readIssueAiRunTimestamps(client.stateComments[0].body), priorRuns);

  // 4. force: true bypasses cap and preserves timestamps.
  await triageIssue({ ...baseOptions, force: true, env: {} });
  assert.equal(model.calls, 3);
  assert.deepEqual(readIssueAiRunTimestamps(client.stateComments[0].body), priorRuns);

  // 5. Subsequent automatic author edit is still blocked because history was preserved.
  client.setIssue({ body: 'Author edits again after manual triage' });
  await triageIssue({ ...baseOptions, env: {} });
  assert.equal(model.calls, 3);
});

test('legacy AI comment starts at 0 runs and upgrades cleanly on the next edit', async () => {
  const client = makeStatefulIssueClient({
    body: 'Updated body',
    initialComments: [
      {
        id: 88,
        user: { type: 'Bot', login: 'centinela[bot]' },
        body: `${ISSUE_AI_MARKER} key=0000000000000000 -->\nLegacy triage body`,
      },
    ],
  });
  const model = makeOkModel();
  const config = resolveConfig({ issues: { aiTriage: true, maxAiTriagePerHour: 1, maxAiTriagePerIssue: 5 } });

  await triageIssue({
    client,
    config,
    number: 69,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model,
    clock: () => T0,
    log: () => {},
  });

  assert.equal(model.calls, 1);
  assert.deepEqual(readIssueAiRunTimestamps(client.stateComments[0].body), [T0]);

  client.setIssue({ body: 'Updated body again' });
  await triageIssue({
    client,
    config,
    number: 69,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model,
    clock: () => T0 + 10_000,
    log: () => {},
  });
  assert.equal(model.calls, 1);
});

test('null caps disable automatic AI issue triage limits', async () => {
  const client = makeStatefulIssueClient();
  const model = makeOkModel();
  const config = resolveConfig({
    issues: { aiTriage: true, maxAiTriagePerHour: null, maxAiTriagePerIssue: null },
  });

  for (let i = 1; i <= 5; i++) {
    client.setIssue({ body: `Unlimited edit ${i}` });
    await triageIssue({
      client,
      config,
      number: 69,
      dryRun: false,
      force: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      model,
      clock: () => T0 + i * 1000,
      log: () => {},
    });
  }
  assert.equal(model.calls, 5);
});

test('dryRun performs zero upsertComment writes with or without existing AI comment', async () => {
  const config = resolveConfig({ issues: { aiTriage: true } });

  for (const initialComments of [
    [],
    [
      {
        id: 91,
        user: { type: 'Bot', login: 'centinela[bot]' },
        body: `${ISSUE_AI_MARKER} key=0000000000000000 -->\nOld triage`,
      },
    ],
  ]) {
    const client = makeStatefulIssueClient({ initialComments });
    const model = makeOkModel();
    await triageIssue({
      client,
      config,
      number: 69,
      dryRun: true,
      force: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      model,
      clock: () => T0,
      log: () => {},
    });
    assert.equal(model.calls, 1);
    assert.equal(client.writes.filter(w => w[0] === 'upsertComment').length, 0);
  }
});

test('centinela: triage label in main() blocks non-maintainer triage collaborators and allows verified maintainers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-label-auth-'));
  const eventFile = path.join(dir, 'event.json');
  const now = Date.now();
  const priorRuns = [now - 30_000, now - 20_000, now - 10_000];
  const issue = {
    number: 69,
    state: 'open',
    title: 'Crash when exporting CSV',
    body: 'Steps to reproduce: open app, click export, crash.',
    labels: [{ name: 'bug' }, { name: 'centinela: triage' }],
    user: { login: 'contributor', type: 'User' },
    author_association: 'FIRST_TIME_CONTRIBUTOR',
  };
  const existingComment = {
    id: 77,
    user: { type: 'Bot', login: 'github-actions[bot]' },
    body: `${ISSUE_AI_MARKER} key=deadbeefdeadbeef -->\n${ISSUE_AI_RUNS_MARKER}${priorRuns.join(',')} -->\nPrevious triage`,
  };
  const permissions = {
    triager: 'triage',
    writer: 'write',
    maintainer: 'maintain',
    owner: 'admin',
    contributor: 'none',
  };

  async function runLabelEvent({ sender }) {
    const payload = {
      action: 'labeled',
      issue,
      label: { name: 'centinela: triage' },
      repository: { default_branch: 'main' },
      ...(sender !== undefined ? { sender } : {}),
    };
    writeFileSync(eventFile, JSON.stringify(payload));
    const logs = [];
    let aiCalls = 0;
    let labelRemovals = 0;
    let lastPatchedBody = null;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const parsed = new URL(url);
      const method = (init.method ?? 'GET').toUpperCase();
      if (parsed.hostname === 'api.openai.com' && parsed.pathname.endsWith('/chat/completions')) {
        aiCalls++;
        return Response.json({
          model: 'gpt-5-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  kind: 'code-bug',
                  labels: ['bug'],
                  duplicateOf: 0,
                  fixedByPr: 0,
                  closeIfFixed: false,
                  needsClarification: false,
                  questions: [],
                  relevantFiles: ['src/export.mjs'],
                  contributionBrief: '',
                  summary: 'Manual maintainer triage succeeded.',
                }),
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 80 },
        });
      }
      const permMatch = parsed.pathname.match(/^\/repos\/o\/r\/collaborators\/([^/]+)\/permission$/);
      if (method === 'GET' && permMatch) {
        const login = decodeURIComponent(permMatch[1]);
        return Response.json({ permission: permissions[login] ?? 'none' });
      }
      if (method === 'GET' && parsed.pathname === '/repos/o/r/issues/69') {
        return Response.json(issue);
      }
      if (method === 'GET' && parsed.pathname === '/repos/o/r/issues/69/comments') {
        return Response.json([existingComment]);
      }
      if (method === 'GET' && parsed.pathname === '/repos/o/r') {
        return Response.json({ id: 1001, owner: { id: 77 }, default_branch: 'main' });
      }
      if (method === 'GET' && parsed.pathname.startsWith('/repos/o/r/git/trees/')) {
        return Response.json({ tree: [] });
      }
      if (method === 'GET' && parsed.pathname === '/search/issues') {
        return Response.json({ items: [] });
      }
      if (method === 'GET' && (parsed.pathname === '/repos/o/r/issues' || parsed.pathname === '/repos/o/r/pulls')) {
        return Response.json([]);
      }
      if (method === 'PATCH' && parsed.pathname === '/repos/o/r/issues/comments/77') {
        lastPatchedBody = JSON.parse(init.body).body;
        return Response.json({ id: 77 });
      }
      if (method === 'DELETE' && parsed.pathname.startsWith('/repos/o/r/issues/69/labels/')) {
        labelRemovals++;
        return Response.json({});
      }
      if (method !== 'GET') return Response.json({});
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };
    try {
      await main(
        [],
        {
          GITHUB_EVENT_NAME: 'issues',
          GITHUB_EVENT_PATH: eventFile,
          GITHUB_ACTIONS: 'true',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_SHA: 'base-sha',
          GITHUB_TOKEN: 'ghs_test',
          OPENAI_API_KEY: 'sk-test',
          CENTINELA_AI_PROVIDER: 'openai',
        },
        msg => logs.push(msg)
      );
    } finally {
      globalThis.fetch = realFetch;
    }
    return { logs, aiCalls, labelRemovals, lastPatchedBody };
  }

  try {
    // 1. parseTarget captures actor when sender is present and null when omitted.
    writeFileSync(
      eventFile,
      JSON.stringify({
        action: 'labeled',
        issue,
        label: { name: 'centinela: triage' },
        sender: { login: 'triager', type: 'User' },
      })
    );
    const withSender = parseTarget([], { GITHUB_EVENT_NAME: 'issues', GITHUB_EVENT_PATH: eventFile });
    assert.deepEqual(withSender.actor, { login: 'triager', type: 'User' });

    writeFileSync(
      eventFile,
      JSON.stringify({
        action: 'labeled',
        issue,
        label: { name: 'centinela: triage' },
      })
    );
    const withoutSender = parseTarget([], { GITHUB_EVENT_NAME: 'issues', GITHUB_EVENT_PATH: eventFile });
    assert.equal(withoutSender.actor, null);

    // 2. Triage-role collaborator cannot bypass quota via `centinela: triage` label.
    const triagerRun = await runLabelEvent({ sender: { login: 'triager', type: 'User' } });
    assert.equal(triagerRun.aiCalls, 0);
    assert.equal(triagerRun.labelRemovals, 0);
    assert.equal(triagerRun.lastPatchedBody, null);
    assert.ok(
      triagerRun.logs.some(l => l.includes('ignoring') && l.includes('triager')),
      `expected ignore log for triager, got: ${JSON.stringify(triagerRun.logs)}`
    );

    // 3. Verified maintainers (write, maintain, admin) still run manual AI triage cleanly and preserve history.
    for (const login of ['writer', 'maintainer', 'owner']) {
      const maintRun = await runLabelEvent({ sender: { login, type: 'User' } });
      assert.equal(maintRun.aiCalls, 1, `expected verified maintainer ${login} to invoke AI triage`);
      assert.equal(maintRun.labelRemovals, 1, `expected label removal for ${login}`);
      assert.deepEqual(readIssueAiRunTimestamps(maintRun.lastPatchedBody), priorRuns);
    }

    // 4. Legacy payloads omitting event.sender continue to work without breaking.
    const legacyRun = await runLabelEvent({ sender: undefined });
    assert.equal(legacyRun.aiCalls, 1);
    assert.equal(legacyRun.labelRemovals, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
