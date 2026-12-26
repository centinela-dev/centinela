import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { renderAiComment, serializeFindings } from '../src/lib/ai.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import {
  QUEUE_MARKER,
  markerFor,
  parseMarker,
  parseStateMarker,
  stateMarkerFor,
} from '../src/lib/core.mjs';
import { createClient } from '../src/lib/github.mjs';
import {
  countAuthorBursts,
  daysWithoutResponse,
  detectMassGeneratedSignals,
  isEmptyTemplate,
  isOwnQueueIssue,
  ownQueueIssue,
  parsePrState,
  rankPullRequests,
  scorePullRequest,
} from '../src/lib/queue.mjs';
import { QUEUE_TEXT, queueTitle, renderComment, renderQueue } from '../src/lib/render.mjs';
import { MAX_COMMENT_CHARS } from '../src/lib/walkthrough.mjs';
import {
  main,
  parseTarget,
  runBackfill,
  runLifecycle,
  runQueue,
  triageIssue,
  triagePullRequest,
} from '../src/centinela.mjs';
import { runSuite } from '../evals/run-eval.mjs';

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-12-26T12:00:00Z');
const isoDaysAgo = days => new Date(NOW - days * DAY_MS).toISOString();

function makePr(overrides = {}) {
  const number = overrides.number ?? 1;
  return {
    number,
    title: `feat: change ${number}`,
    body: '## What\nAdds a feature.\n## How to test\nRun npm test.',
    html_url: `https://github.com/owner/repo/pull/${number}`,
    draft: false,
    user: { login: `contrib${number}`, type: 'User' },
    author_association: 'NONE',
    labels: [],
    created_at: isoDaysAgo(2),
    updated_at: isoDaysAgo(1),
    head: { sha: 'a'.repeat(40) },
    base: { sha: 'b'.repeat(40), ref: 'main' },
    ...overrides,
  };
}

function makeTriageComment({
  key = 'deadbeef',
  approved = null,
  state = null,
  bodyText = 'Thanks!',
  login = 'centinela[bot]',
} = {}) {
  const lines = [markerFor(key, { approved })];
  if (state) lines.push(stateMarkerFor(state));
  lines.push(bodyText);
  return {
    id: 100,
    event: 'commented',
    user: { login, type: 'Bot' },
    author_association: 'NONE',
    created_at: isoDaysAgo(1),
    body: lines.join('\n'),
  };
}

function makeAiComment({ head, findings = [], login = 'centinela[bot]' } = {}) {
  const findingsMarker = serializeFindings(findings);
  return {
    id: 200,
    event: 'commented',
    user: { login, type: 'Bot' },
    author_association: 'NONE',
    created_at: isoDaysAgo(1),
    body: renderAiComment({
      head,
      language: 'en',
      model: 'claude-sonnet-5-5',
      outcome: { summary: 'Summary', findings },
      findingsMarker,
    }),
  };
}

test('queue config defaults to disabled and rejects invalid queue settings', async () => {
  const config = resolveConfig({});
  assert.equal(config.queue.enabled, false);
  assert.equal(config.queue.pin, true);
  assert.equal(config.queue.maxPrs, 100);
  assert.equal(config.queue.title, null);
  assert.equal(config.queue.suggestLabel, null);
  assert.deepEqual(config.queue.weights, {
    blocking: 30,
    maintainer: 20,
    sensitivePath: 25,
    size: 5,
    dependency: 15,
    firstContribution: 10,
    daysWithoutResponse: 2,
  });

  assert.throws(() => resolveConfig({ queue: 'yes' }), /queue/);
  assert.throws(() => resolveConfig({ queue: { unknownKey: true } }), /queue/);
  assert.throws(() => resolveConfig({ queue: { enabled: 'true' } }), /queue\.enabled/);
  assert.throws(() => resolveConfig({ queue: { pin: 1 } }), /queue\.pin/);
  assert.throws(() => resolveConfig({ queue: { maxPrs: 0 } }), /queue\.maxPrs/);
  assert.throws(() => resolveConfig({ queue: { maxPrs: 201 } }), /queue\.maxPrs/);
  assert.throws(() => resolveConfig({ queue: { maxPrs: 12.5 } }), /queue\.maxPrs/);
  assert.throws(() => resolveConfig({ queue: { title: {} } }), /queue\.title/);
  assert.throws(() => resolveConfig({ queue: { title: '   ' } }), /queue\.title/);
  assert.throws(() => resolveConfig({ queue: { title: 'x'.repeat(121) } }), /queue\.title/);
  assert.throws(() => resolveConfig({ queue: { title: { en: '' } } }), /queue\.title/);
  assert.throws(() => resolveConfig({ queue: { suggestLabel: '' } }), /queue\.suggestLabel/);
  assert.throws(() => resolveConfig({ queue: { suggestLabel: 'x'.repeat(51) } }), /queue\.suggestLabel/);
  assert.throws(() => resolveConfig({ queue: { weights: null } }), /queue\.weights/);
  assert.throws(() => resolveConfig({ queue: { weights: { extra: 1 } } }), /queue\.weights/);
  assert.throws(() => resolveConfig({ queue: { weights: { blocking: -1 } } }), /queue\.weights/);
  assert.throws(() => resolveConfig({ queue: { weights: { size: Number.NaN } } }), /queue\.weights/);
  assert.throws(() => resolveConfig({ queue: { weights: { size: Number.POSITIVE_INFINITY } } }), /queue\.weights/);

  const custom = resolveConfig({
    queue: {
      enabled: true,
      pin: false,
      maxPrs: 50,
      title: { en: 'Open PRs', es: 'PRs abiertos' },
      suggestLabel: 'needs-human-check',
      weights: { blocking: 40, daysWithoutResponse: 1.5 },
    },
  });
  assert.equal(custom.queue.enabled, true);
  assert.equal(custom.queue.maxPrs, 50);
  assert.equal(custom.queue.weights.blocking, 40);
  assert.equal(custom.queue.weights.daysWithoutResponse, 1.5);
  assert.equal(custom.queue.weights.sensitivePath, 25);

  const schema = JSON.parse(await readFile(new URL('../schema/centinela.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.properties.queue.additionalProperties, false);
  assert.equal(schema.properties.queue.properties.weights.additionalProperties, false);
});

test('stateMarkerFor and parseStateMarker round-trip under line 1 and reject spoofed markers', () => {
  const head = '1234567890abcdef1234567890abcdef12345678';
  const comment = [
    markerFor('abcd1234', { approved: head, seen: ['11223344'] }),
    stateMarkerFor({
      head,
      size: 'XL',
      blocking: 2,
      maintainer: 1,
      suggestion: 3,
      rules: ['sensitive-paths', 'dep-age', 'sensitive-paths', 'INVALID RULE!'],
    }),
    'Thanks for your contribution!',
  ].join('\n');

  const parsedMarker = parseMarker(comment);
  assert.equal(parsedMarker.key, 'abcd1234');
  assert.equal(parsedMarker.approved, head);
  assert.deepEqual(parsedMarker.seen, ['11223344']);

  const parsedState = parseStateMarker(comment);
  assert.deepEqual(parsedState, {
    head,
    size: 'XL',
    blocking: 2,
    maintainer: 1,
    suggestion: 3,
    rules: ['dep-age', 'sensitive-paths'],
  });

  // Spoofed state marker buried in body or quoted reply must be ignored.
  assert.equal(
    parseStateMarker(`PR body text\n${stateMarkerFor({ head, size: 'XS', blocking: 5 })}`),
    null
  );
  assert.equal(
    parseStateMarker(
      `${markerFor('abcd1234')}\nSome reply\n${stateMarkerFor({ head, size: 'XS', blocking: 5 })}`
    ),
    null
  );
  assert.equal(
    parseStateMarker(`> ${markerFor('abcd1234')}\n> ${stateMarkerFor({ head, size: 'XS' })}`),
    null
  );
});

test('deterministic scoring and ranking prioritize blocking+sensitive over long-waiting clean PRs and demote approved PRs', () => {
  const config = resolveConfig({ queue: { enabled: true } });

  const pr1 = makePr({ number: 1, created_at: isoDaysAgo(1) });
  const state1 = {
    reviewed: true,
    approved: false,
    headStale: false,
    sizeLabel: 'S',
    blocking: 1,
    maintainer: 1,
    suggestion: 0,
    aiMaintainer: 0,
    rules: ['title', 'sensitive-paths'],
  };

  const pr2 = makePr({
    number: 2,
    author_association: 'FIRST_TIME_CONTRIBUTOR',
    created_at: isoDaysAgo(35),
  });
  const state2 = {
    reviewed: true,
    approved: false,
    headStale: false,
    sizeLabel: 'L',
    blocking: 0,
    maintainer: 0,
    suggestion: 0,
    aiMaintainer: 0,
    rules: [],
  };

  const pr3 = makePr({ number: 3, created_at: isoDaysAgo(1) });
  const state3 = {
    reviewed: true,
    approved: false,
    headStale: false,
    sizeLabel: 'XS',
    blocking: 0,
    maintainer: 0,
    suggestion: 0,
    aiMaintainer: 0,
    rules: [],
  };

  const pr4 = makePr({
    number: 4,
    author_association: 'FIRST_TIME_CONTRIBUTOR',
    created_at: isoDaysAgo(40),
  });
  const state4 = {
    reviewed: true,
    approved: true,
    headStale: false,
    sizeLabel: 'XXL',
    blocking: 3,
    maintainer: 2,
    suggestion: 0,
    aiMaintainer: 1,
    rules: ['sensitive-paths', 'dep-age'],
  };

  const entries = [
    scorePullRequest({ pr: pr3, state: state3, daysWaiting: 1, config }),
    scorePullRequest({ pr: pr4, state: state4, daysWaiting: 40, config }),
    scorePullRequest({ pr: pr2, state: state2, daysWaiting: 35, config }),
    scorePullRequest({ pr: pr1, state: state1, daysWaiting: 1, config }),
  ];
  const ranked = rankPullRequests(entries);

  assert.deepEqual(
    ranked.map(e => e.number),
    [1, 2, 3, 4]
  );
  // PR #1: blocking(30) + maintainer(20) + sensitivePath(25) + days(2) = 77
  assert.equal(ranked[0].score, 77);
  // PR #2: size L(2*5=10) + firstTimer(10) + capped days(10*2=20) = 40
  assert.equal(ranked[1].score, 40);
  // PR #4: approved zeroes risk/size signals (keeps firstTimer 10 + capped days 20 = 30) and sorts after all unapproved PRs
  assert.equal(ranked[3].score, 30);
  assert.ok(ranked[3].reasons.includes('approved'));

  // Custom weights reorder deterministically.
  const customConfig = resolveConfig({
    queue: { enabled: true, weights: { blocking: 0, maintainer: 0, sensitivePath: 0, firstContribution: 100 } },
  });
  const reweighted = rankPullRequests([
    scorePullRequest({ pr: pr1, state: state1, daysWaiting: 1, config: customConfig }),
    scorePullRequest({ pr: pr2, state: state2, daysWaiting: 35, config: customConfig }),
  ]);
  assert.deepEqual(
    reweighted.map(e => e.number),
    [2, 1]
  );
});

test('parsePrState extracts legacy renderComment counts in EN/ES and invalidates stale approval or AI head', () => {
  const config = resolveConfig({});
  const headSha = '1'.repeat(40);
  const oldSha = '2'.repeat(40);

  const findings = [
    { id: 'title', severity: 'blocking', params: { title: 'bad title' } },
    { id: 'tests', severity: 'blocking', params: { lines: 50 } },
    { id: 'sensitive-paths', severity: 'maintainer', params: { files: ['.github/workflows/ci.yml'] } },
  ];

  for (const language of ['en', 'es']) {
    const legacyBody = renderComment({
      kind: 'pr',
      repo: 'owner/repo',
      config,
      author: 'alice',
      findings,
      language,
      key: 'abcd1234',
      rulesVersion: '12345678',
      approved: false,
      approvedSha: null,
    });
    const pr = makePr({ head: { sha: headSha }, labels: [{ name: 'size/L' }] });
    const parsed = parsePrState({
      pr,
      triageComment: { user: { type: 'Bot', login: 'centinela[bot]' }, body: legacyBody },
      config,
    });
    assert.equal(parsed.reviewed, true, language);
    assert.equal(parsed.blocking, 2, language);
    assert.equal(parsed.maintainer, 1, language);
    assert.equal(parsed.sizeLabel, 'L', language);
    assert.equal(parsed.approved, false, language);
  }

  // Stale override label (label present, marker approved oldSha) is NOT approved and marked stale.
  const staleApprovedPr = makePr({
    head: { sha: headSha },
    labels: [{ name: config.overrideLabel }],
  });
  const staleComment = makeTriageComment({
    approved: oldSha,
    state: { head: oldSha, size: 'M', blocking: 1, maintainer: 0, suggestion: 0, rules: ['title'] },
  });
  const staleState = parsePrState({ pr: staleApprovedPr, triageComment: staleComment, config });
  assert.equal(staleState.approved, false);
  assert.equal(staleState.headStale, true);

  // Matching override label + marker approved headSha IS approved.
  const validApprovedComment = makeTriageComment({
    approved: headSha,
    state: { head: headSha, size: 'M', blocking: 1, maintainer: 0, suggestion: 0, rules: ['title'] },
  });
  const validState = parsePrState({ pr: staleApprovedPr, triageComment: validApprovedComment, config });
  assert.equal(validState.approved, true);
  assert.equal(validState.headStale, false);

  // AI findings count only when AI head matches pr.head.sha.
  const aiFinding = {
    file: 'src/a.mjs',
    line: 10,
    category: 'bug',
    severity: 'maintainer',
    title: 'Null deref',
    detail: 'Guard against null input.',
  };
  const freshAi = parsePrState({
    pr: makePr({ head: { sha: headSha } }),
    triageComment: validApprovedComment,
    aiComment: makeAiComment({ head: headSha, findings: [aiFinding] }),
    config,
  });
  assert.equal(freshAi.aiMaintainer, 1);
  assert.equal(freshAi.headStale, false);

  const staleAi = parsePrState({
    pr: makePr({ head: { sha: headSha } }),
    triageComment: validApprovedComment,
    aiComment: makeAiComment({ head: oldSha, findings: [aiFinding] }),
    config,
  });
  assert.equal(staleAi.aiMaintainer, 0);
  assert.equal(staleAi.headStale, true);
});

test('daysWithoutResponse uses server-recorded timeline timestamps and ignores spoofable committed dates', () => {
  const config = resolveConfig({});
  const pr = makePr({ user: { login: 'Contrib1' }, created_at: isoDaysAgo(10) });

  // No maintainer activity -> days since PR created.
  assert.equal(daysWithoutResponse({ pr, timeline: [], config, now: NOW }), 10);

  // Maintainer review (submitted_at + user) resets waiting days to 0.
  const reviewedTimeline = [
    {
      event: 'reviewed',
      user: { login: 'owner1', type: 'User' },
      author_association: 'OWNER',
      submitted_at: isoDaysAgo(4),
    },
  ];
  assert.equal(daysWithoutResponse({ pr, timeline: reviewedTimeline, config, now: NOW }), 0);

  // A backdated committed event right after the maintainer review must NOT inflate waiting days.
  const backdatedCommit = [
    ...reviewedTimeline,
    {
      event: 'committed',
      committer: { date: new Date(Date.parse(isoDaysAgo(4)) + 1000).toISOString() },
      author: { date: new Date(Date.parse(isoDaysAgo(4)) + 1000).toISOString() },
    },
  ];
  assert.equal(daysWithoutResponse({ pr, timeline: backdatedCommit, config, now: NOW }), 0);

  // A server-recorded author comment after maintainer review restarts waiting days accurately.
  const authorReplyAfterReview = [
    ...backdatedCommit,
    {
      event: 'commented',
      user: { login: 'contrib1', type: 'User' },
      author_association: 'NONE',
      created_at: isoDaysAgo(2),
    },
  ];
  assert.equal(daysWithoutResponse({ pr, timeline: authorReplyAfterReview, config, now: NOW }), 2);

  // Bot comments do not count as a maintainer response.
  const botOnly = [
    {
      event: 'commented',
      actor: { login: 'centinela[bot]', type: 'Bot' },
      author_association: 'NONE',
      created_at: isoDaysAgo(1),
    },
  ];
  assert.equal(
    daysWithoutResponse({ pr, timeline: botOnly, config, botLogin: 'centinela[bot]', now: NOW }),
    10
  );
});

test('mass-generated signals require at least two combined signals and avoid false positives on valid bodies', () => {
  const config = resolveConfig({
    queue: { enabled: true, suggestLabel: 'needs-human-check' },
  });

  // Short valid description + AI trailer -> only 1 signal -> no suggested label.
  const shortPr = makePr({
    body: 'Fixes #12\n\nCo-Authored-By: Claude <noreply@anthropic.com>',
  });
  assert.equal(isEmptyTemplate(shortPr.body), false);
  const shortSignals = detectMassGeneratedSignals({ pr: shortPr, authorBurstCount: 1 });
  assert.deepEqual(shortSignals, ['tool-signature']);
  assert.equal(
    scorePullRequest({
      pr: shortPr,
      state: { reviewed: false, approved: false, headStale: false, blocking: 0, maintainer: 0, suggestion: 0, aiMaintainer: 0, rules: [] },
      massSignals: shortSignals,
      config,
    }).suggestedLabel,
    null
  );

  // Partial template + AI trailer -> only 1 signal -> no suggested label.
  const partialPr = makePr({
    body: '## What\nFix retry timeout.\n## Checklist\n- [ ] Tests\n\nCo-Authored-By: Claude',
  });
  assert.equal(isEmptyTemplate(partialPr.body), false);
  assert.deepEqual(detectMassGeneratedSignals({ pr: partialPr, authorBurstCount: 1 }), ['tool-signature']);

  // Empty template + author burst -> 2 signals -> suggestedLabel populated.
  const emptyPr = makePr({
    body: '<!-- describe your change -->\n## What\n_No response_\n## Checklist\n- [ ] Added tests\n---',
  });
  assert.equal(isEmptyTemplate(emptyPr.body), true);
  const burstSignals = detectMassGeneratedSignals({ pr: emptyPr, authorBurstCount: 3 });
  assert.deepEqual(burstSignals, ['empty-template', 'author-burst']);
  assert.equal(
    scorePullRequest({
      pr: emptyPr,
      state: { reviewed: false, approved: false, headStale: false, blocking: 0, maintainer: 0, suggestion: 0, aiMaintainer: 0, rules: [] },
      massSignals: burstSignals,
      config,
    }).suggestedLabel,
    'needs-human-check'
  );

  // Empty template + commit tool signature -> 2 signals.
  const commitSignals = detectMassGeneratedSignals({
    pr: emptyPr,
    authorBurstCount: 1,
    commits: [{ commit: { message: 'feat: stuff\n\nGenerated with Claude Code' } }],
  });
  assert.deepEqual(commitSignals, ['empty-template', 'tool-signature']);
});

test('runQueue respects disabled default, scan cap, read-only MEMBER scope, burst across cap, and conditional pullCommits', async () => {
  let apiCalls = 0;
  const noopClient = {
    openPulls: async () => {
      apiCalls++;
      return [];
    },
  };
  const disabledResult = await runQueue({
    client: noopClient,
    config: resolveConfig({}),
    repo: 'owner/repo',
    now: NOW,
  });
  assert.equal(disabledResult, null);
  assert.equal(apiCalls, 0);

  // force + dryRun previews even when queue.enabled is false without creating/updating any issue.
  let writes = 0;
  const previewResult = await runQueue({
    client: {
      openPulls: async () => [makePr({ number: 10 })],
      timeline: async () => [],
      collaboratorPermission: async () => 'none',
      createIssue: async () => {
        writes++;
      },
      updateIssue: async () => {
        writes++;
      },
    },
    config: resolveConfig({}),
    repo: 'owner/repo',
    dryRun: true,
    force: true,
    now: NOW,
  });
  assert.equal(previewResult.action, 'dry-run');
  assert.equal(previewResult.entries.length, 1);
  assert.equal(writes, 0);

  // 200 out-of-scope drafts/bots/maintainers older than 1 in-scope PR + read-only MEMBER in external mode.
  const outOfScope = Array.from({ length: 200 }, (_, i) =>
    makePr({
      number: i + 1,
      draft: i % 3 === 0,
      user: { login: i % 3 === 1 ? 'dependabot[bot]' : `maint${i % 2}`, type: i % 3 === 1 ? 'Bot' : 'User' },
      author_association: i % 3 === 2 ? 'OWNER' : 'NONE',
      created_at: isoDaysAgo(20),
    })
  );
  const readOnlyMemberPr = makePr({
    number: 201,
    user: { login: 'readonly-member', type: 'User' },
    author_association: 'MEMBER',
    created_at: isoDaysAgo(2),
  });
  const scopeResult = await runQueue({
    client: {
      openPulls: async () => [...outOfScope, readOnlyMemberPr],
      collaboratorPermission: async login => (login === 'readonly-member' ? 'read' : 'admin'),
      timeline: async () => [],
    },
    config: resolveConfig({ queue: { enabled: true, maxPrs: 10 } }),
    repo: 'owner/repo',
    dryRun: true,
    now: NOW,
  });
  assert.deepEqual(
    scopeResult.entries.map(e => e.number),
    [201]
  );
  assert.equal(scopeResult.body.includes('additional open pull requests were not scored'), false);

  // Burst spanning maxPrs boundary + conditional pullCommits (never calls addLabels).
  let commitCalls = [];
  let labelCalls = 0;
  const burstPrs = [
    makePr({ number: 1, user: { login: 'spammer' }, body: '<!-- empty -->', created_at: isoDaysAgo(1) }),
    makePr({ number: 2, user: { login: 'empty-only' }, body: '<!-- empty -->', created_at: isoDaysAgo(1) }),
    makePr({ number: 3, user: { login: 'normal' }, body: 'Valid PR body', created_at: isoDaysAgo(1) }),
    makePr({ number: 4, user: { login: 'spammer' }, body: '<!-- empty -->', created_at: isoDaysAgo(1) }),
    makePr({ number: 5, user: { login: 'spammer' }, body: '<!-- empty -->', created_at: isoDaysAgo(1) }),
  ];
  const burstCounts = countAuthorBursts(burstPrs);
  assert.equal(burstCounts.get(1), 3);

  const burstRun = await runQueue({
    client: {
      openPulls: async () => burstPrs,
      collaboratorPermission: async () => 'none',
      timeline: async () => [],
      pullCommits: async number => {
        commitCalls.push(number);
        return [{ commit: { message: 'feat: x\n\nGenerated with Claude Code' } }];
      },
      addLabels: async () => {
        labelCalls++;
      },
    },
    config: resolveConfig({ queue: { enabled: true, maxPrs: 3, suggestLabel: 'needs-human-check' } }),
    repo: 'owner/repo',
    dryRun: true,
    now: NOW,
  });
  // PR #1 already has 2 non-commit signals (empty-template + burst across maxPrs) -> skips pullCommits.
  // PR #2 has 1 non-commit signal (empty-template) -> calls pullCommits and gets suggestedLabel.
  // PR #3 has 0 non-commit signals -> skips pullCommits.
  assert.deepEqual(commitCalls, [2]);
  assert.equal(labelCalls, 0);
  const byNum = new Map(burstRun.entries.map(e => [e.number, e]));
  assert.equal(byNum.get(1).suggestedLabel, 'needs-human-check');
  assert.equal(byNum.get(2).suggestedLabel, 'needs-human-check');
  assert.equal(byNum.get(3).suggestedLabel, null);
  assert.match(burstRun.body, /additional open pull requests were not scored/);
});

test('runQueue creates, pins, updates idempotently, and skips create on incomplete lookup', async () => {
  const config = resolveConfig({ queue: { enabled: true, pin: true } });
  const createdIssues = [];
  const updatedIssues = [];
  const pinnedIds = [];
  let storedIssues = Array.from({ length: 205 }, (_, i) => ({
    number: i + 1,
    node_id: `I_${i + 1}`,
    title: `Regular issue ${i + 1}`,
    body: 'User bug report',
    pinned: false,
    user: { login: 'user1', type: 'User' },
  }));

  const client = {
    openPulls: async () => [makePr({ number: 12 })],
    collaboratorPermission: async () => 'none',
    timeline: async () => [],
    openIssues: async () => ({ issues: storedIssues, complete: true }),
    createIssue: async payload => {
      const created = {
        number: 500,
        node_id: 'I_QUEUE_500',
        ...payload,
        pinned: false,
        user: { login: 'centinela[bot]', type: 'Bot' },
      };
      createdIssues.push(created);
      storedIssues = [created, ...storedIssues];
      return created;
    },
    updateIssue: async (number, payload) => {
      updatedIssues.push({ number, ...payload });
      return { number, ...payload };
    },
    pinIssue: async id => {
      pinnedIds.push(id);
      const target = storedIssues.find(i => i.node_id === id);
      if (target) target.pinned = true;
      return true;
    },
  };

  // Run 1: creates and pins queue issue even with 205 existing open issues.
  const first = await runQueue({
    client,
    config,
    repo: 'owner/repo',
    botLogin: 'centinela[bot]',
    now: NOW,
  });
  assert.equal(first.action, 'created');
  assert.equal(first.issueNumber, 500);
  assert.equal(createdIssues.length, 1);
  assert.deepEqual(pinnedIds, ['I_QUEUE_500']);

  // Run 2: updates existing queue issue, never creates a second one, and does not re-pin.
  const second = await runQueue({
    client,
    config,
    repo: 'owner/repo',
    botLogin: 'centinela[bot]',
    now: NOW,
  });
  assert.equal(second.action, 'updated');
  assert.equal(second.issueNumber, 500);
  assert.equal(createdIssues.length, 1);
  assert.equal(updatedIssues.length, 1);
  assert.deepEqual(pinnedIds, ['I_QUEUE_500']);

  // Incomplete lookup without an existing match must NOT create a duplicate issue.
  let createdOnIncomplete = 0;
  const incomplete = await runQueue({
    client: {
      ...client,
      openIssues: async () => ({ issues: [], complete: false }),
      createIssue: async () => {
        createdOnIncomplete++;
      },
    },
    config,
    repo: 'owner/repo',
    botLogin: 'centinela[bot]',
    now: NOW,
  });
  assert.equal(incomplete.action, 'skipped-incomplete');
  assert.equal(createdOnIncomplete, 0);
});

test('security: non-bot queue issue cannot hijack queue or bypass triage, while bot queue issue is skipped by triage and backfill', async () => {
  const config = resolveConfig({});
  const spoofedIssue = {
    number: 77,
    state: 'open',
    title: 'Spoofed queue',
    body: `${QUEUE_MARKER}\nExternal user trying to evade triage`,
    labels: [],
    user: { login: 'attacker', type: 'User' },
    author_association: 'NONE',
  };
  const realQueueIssue = {
    number: 88,
    state: 'open',
    title: 'Pull request queue',
    body: `${QUEUE_MARKER}\nQueue table`,
    labels: [],
    user: { login: 'centinela[bot]', type: 'Bot' },
    author_association: 'NONE',
  };

  assert.equal(isOwnQueueIssue(spoofedIssue, 'centinela[bot]'), false);
  assert.equal(isOwnQueueIssue(realQueueIssue, 'centinela[bot]'), true);
  assert.equal(ownQueueIssue([spoofedIssue], 'centinela[bot]'), null);
  assert.equal(ownQueueIssue([spoofedIssue, realQueueIssue], 'centinela[bot]').number, 88);

  // Bot-owned queue issue is skipped early in triageIssue even with force & runAi.
  let permissionChecks = 0;
  const logs = [];
  await triageIssue({
    client: {
      issue: async () => realQueueIssue,
      collaboratorPermission: async () => {
        permissionChecks++;
        return 'none';
      },
    },
    config,
    number: 88,
    dryRun: false,
    force: true,
    runAi: true,
    repo: 'owner/repo',
    version: '12345678',
    botLogin: 'centinela[bot]',
    log: msg => logs.push(msg),
  });
  assert.equal(permissionChecks, 0);
  assert.ok(logs.some(m => m.includes("Centinela's queue issue; skipped")));

  // Spoofed external issue starting with QUEUE_MARKER is NOT skipped by triageIssue.
  let spoofCommentsFetched = false;
  await triageIssue({
    client: {
      issue: async () => spoofedIssue,
      collaboratorPermission: async () => 'none',
      comments: async () => {
        spoofCommentsFetched = true;
        return [];
      },
      ensureLabel: async () => {},
      addLabels: async () => {},
      upsertComment: async () => {},
    },
    config,
    number: 77,
    dryRun: true,
    force: true,
    repo: 'owner/repo',
    version: '12345678',
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  assert.equal(spoofCommentsFetched, true);

  // Bot-owned queue issue is skipped by runBackfill before permission/comment calls.
  let backfillComments = 0;
  const reviewed = await runBackfill({
    client: {
      openItems: async () => [realQueueIssue],
      collaboratorPermission: async () => {
        backfillComments++;
        return 'none';
      },
      comments: async () => {
        backfillComments++;
        return [];
      },
    },
    config,
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  assert.equal(reviewed, 0);
  assert.equal(backfillComments, 0);
});

test('renderQueue sanitizes hostile PR titles/authors and stays under MAX_COMMENT_CHARS with intact rows', () => {
  const config = resolveConfig({ queue: { enabled: true } });
  const hostileEntry = scorePullRequest({
    pr: makePr({
      number: 42,
      title: `foo \\| \`unclosed bar <script> @everyone ![img](https://evil.test/x.png)\nnewline ${'a'.repeat(80)}`,
      html_url: 'javascript:alert(1)',
      user: { login: 'bad`|user\n' },
    }),
    state: {
      reviewed: true,
      approved: false,
      headStale: false,
      sizeLabel: 'M',
      blocking: 1,
      maintainer: 0,
      suggestion: 0,
      aiMaintainer: 0,
      rules: ['title'],
    },
    daysWaiting: 2,
    config,
  });

  const md = renderQueue({ entries: [hostileEntry], repo: 'owner/repo', config, now: NOW });
  assert.ok(md.startsWith(`${QUEUE_MARKER}\n`));
  assert.doesNotMatch(md, /<script>/);
  assert.doesNotMatch(md, /@everyone/);
  assert.match(md, /@\u200beveryone/);
  assert.doesNotMatch(md, /javascript:alert/);
  assert.doesNotMatch(md, /!\[img\]\(/);
  assert.match(md, /`baduser`/);

  // Row-aware budget with 200 max-length escaped rows stays under MAX_COMMENT_CHARS, omits trailing rows, and keeps every row intact.
  const manyEntries = Array.from({ length: 200 }, (_, i) =>
    scorePullRequest({
      pr: makePr({
        number: i + 1,
        title: `feat(module-${i}): ${'<>&|'.repeat(25)}`,
        user: { login: `contributor-${i}` },
      }),
      state: {
        reviewed: true,
        approved: false,
        headStale: true,
        sizeLabel: 'XXL',
        blocking: 3,
        maintainer: 2,
        suggestion: 1,
        aiMaintainer: 1,
        rules: ['sensitive-paths', 'dep-age'],
      },
      daysWaiting: 12,
      massSignals: ['empty-template', 'author-burst'],
      config: resolveConfig({ queue: { enabled: true, suggestLabel: 'needs-human-check' } }),
    })
  );
  const budgeted = renderQueue({
    entries: manyEntries,
    repo: 'owner/repo',
    config: resolveConfig({ queue: { enabled: true, suggestLabel: 'needs-human-check' } }),
    now: NOW,
  });
  assert.ok(budgeted.length <= MAX_COMMENT_CHARS);
  const tableRows = budgeted.split('\n').filter(line => line.startsWith('| ['));
  assert.ok(tableRows.length > 0 && tableRows.length < 200);
  for (const row of tableRows) {
    assert.ok(row.endsWith(' |'), `row must end cleanly: ${row}`);
  }
  assert.match(budgeted, /more pull requests? omitted due to comment length limit/);

  // Empty repo renders clean empty-state copy.
  const emptyMd = renderQueue({ entries: [], repo: 'owner/repo', config, now: NOW });
  assert.ok(emptyMd.startsWith(`${QUEUE_MARKER}\n`));
  assert.ok(emptyMd.includes(QUEUE_TEXT.en.empty));
});

test('createClient openIssues handles PinnedIssue unwrapping, Bot [bot] normalization, cursor pagination, REST fallback, and pinIssue 403', async () => {
  // 1. GraphQL pagination across 2 pages + PinnedIssue unwrapping + Bot normalization + OPEN filter.
  const gqlCalls = [];
  const gqlClient = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      gqlCalls.push(body.variables);
      if (!body.variables.after) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pinnedIssues: {
                  nodes: [
                    {
                      issue: {
                        id: 'I_CLOSED',
                        number: 1,
                        state: 'CLOSED',
                        title: 'Closed pinned',
                        body: QUEUE_MARKER,
                        author: { __typename: 'Bot', login: 'github-actions' },
                      },
                    },
                    {
                      issue: {
                        id: 'I_PINNED',
                        number: 2,
                        state: 'OPEN',
                        title: 'Other pinned',
                        body: 'Regular pinned',
                        author: { __typename: 'User', login: 'maint' },
                      },
                    },
                  ],
                },
                issues: {
                  pageInfo: { hasNextPage: true, endCursor: 'CUR_1' },
                  nodes: [
                    {
                      id: 'I_PINNED',
                      number: 2,
                      title: 'Other pinned',
                      body: 'Regular pinned',
                      author: { __typename: 'User', login: 'maint' },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              pinnedIssues: { nodes: [] },
              issues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: 'I_QUEUE',
                    number: 99,
                    title: 'Pull request queue',
                    body: `${QUEUE_MARKER}\nBody`,
                    author: { __typename: 'Bot', login: 'github-actions' },
                  },
                ],
              },
            },
          },
        }),
        { status: 200 }
      );
    },
  });

  const found = await gqlClient.openIssues(2000, {
    stopWhen: issue => isOwnQueueIssue(issue, 'github-actions[bot]'),
  });
  assert.equal(found.complete, true);
  assert.equal(gqlCalls.length, 2);
  assert.equal(found.issues.some(i => i.number === 1), false);
  const pinnedIssue = found.issues.find(i => i.number === 2);
  assert.equal(pinnedIssue.pinned, true);
  const queueIssue = found.issues.find(i => i.number === 99);
  assert.equal(queueIssue.user.type, 'Bot');
  assert.equal(queueIssue.user.login, 'github-actions[bot]');
  assert.equal(queueIssue.node_id, 'I_QUEUE');

  // 2. GraphQL 403 falls back to REST paginateWithMeta across pages and filters PRs.
  let restPage = 0;
  const fallbackClient = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async url => {
      if (url.endsWith('/graphql')) return new Response('Forbidden', { status: 403 });
      restPage++;
      if (restPage === 1) {
        return new Response(
          JSON.stringify([
            { number: 1, title: 'PR', pull_request: {} },
            { number: 2, title: 'Issue 2', body: 'hi', user: { login: 'u', type: 'User' } },
          ]),
          {
            status: 200,
            headers: { link: '<https://api.github.com/repos/owner/repo/issues?page=2>; rel="next"' },
          }
        );
      }
      return new Response(
        JSON.stringify([
          {
            number: 150,
            title: 'Pull request queue',
            body: `${QUEUE_MARKER}\nRest`,
            user: { login: 'centinela[bot]', type: 'Bot' },
          },
        ]),
        { status: 200 }
      );
    },
  });
  const restRes = await fallbackClient.openIssues(2000);
  assert.equal(restRes.complete, true);
  assert.deepEqual(
    restRes.issues.map(i => i.number),
    [2, 150]
  );

  // 3. Incomplete REST fallback when rel="next" remains at limit.
  const capClient = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async url => {
      if (url.endsWith('/graphql')) return new Response('Forbidden', { status: 403 });
      return new Response(
        JSON.stringify([{ number: 1, title: 'Issue', body: '', user: { login: 'u', type: 'User' } }]),
        {
          status: 200,
          headers: { link: '<https://api.github.com/repos/owner/repo/issues?page=2>; rel="next"' },
        }
      );
    },
  });
  const capRes = await capClient.openIssues(1);
  assert.equal(capRes.complete, false);

  // 4. pinIssue returns false gracefully on 403 or GraphQL error.
  const deniedPin = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async () => new Response('Forbidden', { status: 403 }),
  });
  assert.equal(await deniedPin.pinIssue('I_1'), false);

  const errorPin = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async () =>
      new Response(JSON.stringify({ errors: [{ message: 'Repository already has 3 pinned issues' }] }), {
        status: 200,
      }),
  });
  assert.equal(await errorPin.pinIssue('I_1'), false);

  // 5. GraphQL paginates across 3 pages (205 open issues) and marks complete=true when exhausted.
  let pageCount = 0;
  const multiPageClient = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async () => {
      pageCount++;
      const start = (pageCount - 1) * 100 + 1;
      const count = pageCount < 3 ? 100 : 5;
      const nodes = Array.from({ length: count }, (_, idx) => ({
        id: `I_${start + idx}`,
        number: start + idx,
        title: `Issue ${start + idx}`,
        body: 'Regular issue',
        author: { __typename: 'User', login: 'user1' },
      }));
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              pinnedIssues: { nodes: [] },
              issues: {
                pageInfo: {
                  hasNextPage: pageCount < 3,
                  endCursor: pageCount < 3 ? `CUR_${pageCount}` : null,
                },
                nodes,
              },
            },
          },
        }),
        { status: 200 }
      );
    },
  });
  const threePages = await multiPageClient.openIssues(2000);
  assert.equal(pageCount, 3);
  assert.equal(threePages.complete, true);
  assert.equal(threePages.issues.length, 205);
});

test('QUEUE_TEXT has full key parity across en/es/esTu and runQueue respects Spanish tu formality', async () => {
  const keys = obj => Object.keys(obj).sort();
  assert.deepEqual(keys(QUEUE_TEXT.en), keys(QUEUE_TEXT.es));
  assert.deepEqual(keys(QUEUE_TEXT.en), keys(QUEUE_TEXT.esTu));
  assert.deepEqual(keys(QUEUE_TEXT.en.headers), keys(QUEUE_TEXT.es.headers));
  assert.deepEqual(keys(QUEUE_TEXT.en.headers), keys(QUEUE_TEXT.esTu.headers));
  assert.deepEqual(keys(QUEUE_TEXT.en.reasons), keys(QUEUE_TEXT.es.reasons));
  assert.deepEqual(keys(QUEUE_TEXT.en.reasons), keys(QUEUE_TEXT.esTu.reasons));

  const config = resolveConfig({
    language: { output: 'es', formality: 'tu' },
    queue: { enabled: true },
  });
  assert.equal(queueTitle({ config, language: 'es' }), QUEUE_TEXT.es.defaultTitle);

  const esResult = await runQueue({
    client: {
      openPulls: async () => [makePr({ number: 7 })],
      collaboratorPermission: async () => 'none',
      timeline: async () => [],
    },
    config,
    repo: 'owner/repo',
    dryRun: true,
    now: NOW,
  });
  assert.equal(esResult.title, QUEUE_TEXT.esTu.defaultTitle);
  assert.ok(esResult.body.includes(QUEUE_TEXT.esTu.intro));
});

test('parseTarget handles --queue and workflow_dispatch mode=queue without leaking ambient env', async () => {
  const cliTarget = parseTarget(['--queue', '--dry-run', '--force'], {});
  assert.equal(cliTarget.kind, 'queue');
  assert.equal(cliTarget.dryRun, true);
  assert.equal(cliTarget.force, true);

  const { writeFileSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-queue-ev-'));
  try {
    const evPath = path.join(dir, 'event.json');
    writeFileSync(evPath, JSON.stringify({ inputs: { mode: 'queue', dry_run: 'true' } }));
    const dispatchTarget = parseTarget([], {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_EVENT_PATH: evPath,
    });
    assert.equal(dispatchTarget.kind, 'queue');
    assert.equal(dispatchTarget.dryRun, true);
    assert.equal(dispatchTarget.force, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('triagePullRequest emits structured state marker readable by parseStateMarker', async () => {
  const config = resolveConfig({ pullRequest: { walkthrough: false } });
  const logs = [];
  const headSha = 'c'.repeat(40);
  await triagePullRequest({
    client: {
      pull: async () => makePr({ number: 15, title: 'bad title', head: { sha: headSha } }),
      pullFiles: async () => [{ filename: 'src/a.mjs', additions: 5, deletions: 0, patch: '+const x = 1;' }],
      pullCommits: async () => [{ sha: headSha, commit: { message: 'bad title', verification: { verified: true } } }],
      comments: async () => [],
      reviews: async () => [],
      collaboratorPermission: async () => 'none',
      fileAt: async () => null,
      tree: async () => ['src/a.mjs'],
      compare: async () => null,
      openPulls: async () => [],
      checkRuns: async () => [],
    },
    config,
    number: 15,
    dryRun: true,
    force: true,
    repo: 'owner/repo',
    version: '12345678',
    botLogin: 'centinela[bot]',
    env: {},
    log: msg => logs.push(msg),
  });
  const output = logs.join('\n');
  const commentStart = output.indexOf('<!-- centinela ');
  assert.ok(commentStart >= 0);
  const parsed = parseStateMarker(output.slice(commentStart));
  assert.equal(parsed.head, headSha);
  assert.equal(parsed.size, 'XS');
  assert.ok(parsed.blocking >= 1);
  assert.ok(parsed.rules.includes('title'));
});

test('eval suite includes queue precision and recall cases', () => {
  const suite = runSuite();
  assert.equal(suite.passed, true);
  assert.ok(suite.results.some(r => r.id === 'queue-ranking-priority-and-approval-demotion'));
  assert.ok(suite.results.some(r => r.id === 'queue-mass-generated-precision-recall'));
});

test('main schedule runs queue only when queue.enabled is true and skips it by default', async () => {
  const { writeFileSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-main-sched-'));
  const originalFetch = globalThis.fetch;

  async function runScheduleWithConfig(configJson) {
    const requests = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method ?? 'GET';
      requests.push({ method, url: String(url) });
      if (String(url).includes('/contents/.github/centinela.json')) {
        return new Response(JSON.stringify(configJson), { status: 200 });
      }
      if (String(url).endsWith('/graphql')) {
        const parsed = JSON.parse(init.body ?? '{}');
        if (String(parsed.query).includes('pinIssue')) {
          return new Response(
            JSON.stringify({ data: { pinIssue: { issue: { id: 'I_Q', number: 77 } } } }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pinnedIssues: { nodes: [] },
                issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          }),
          { status: 200 }
        );
      }
      if (method === 'POST' && String(url).endsWith('/repos/owner/repo/issues')) {
        return new Response(JSON.stringify({ number: 77, node_id: 'I_Q' }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };

    const evPath = path.join(dir, 'schedule.json');
    writeFileSync(evPath, JSON.stringify({}));
    await main(
      [],
      {
        GITHUB_EVENT_NAME: 'schedule',
        GITHUB_EVENT_PATH: evPath,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_TOKEN: 'test-token',
        GITHUB_ACTIONS: 'true',
      },
      () => {}
    );
    return requests;
  }

  try {
    const disabledReqs = await runScheduleWithConfig({});
    assert.equal(
      disabledReqs.some(r => r.url.includes('/pulls?state=open&sort=created')),
      false
    );
    assert.equal(
      disabledReqs.some(r => r.method === 'POST' && r.url.endsWith('/repos/owner/repo/issues')),
      false
    );

    const enabledReqs = await runScheduleWithConfig({ queue: { enabled: true } });
    assert.equal(
      enabledReqs.some(r => r.url.includes('/pulls?state=open&sort=created')),
      true
    );
    assert.equal(
      enabledReqs.some(r => r.method === 'POST' && r.url.endsWith('/repos/owner/repo/issues')),
      true
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tool-signature detection stays linear-time on pathological input and is skipped when suggestLabel is null', async () => {
  const pathological = 'co-authored-by:'.repeat(13333);
  const start = performance.now();
  const signals = detectMassGeneratedSignals({
    pr: makePr({ body: pathological }),
    commits: [{ commit: { message: pathological } }],
  });
  const elapsedMs = performance.now() - start;
  assert.equal(signals.includes('tool-signature'), false);
  assert.ok(elapsedMs < 20, `expected <20ms, took ${elapsedMs.toFixed(1)}ms`);

  // Valid Co-Authored-By line still matches.
  const matched = detectMassGeneratedSignals({
    pr: makePr({ body: 'Fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>' }),
  });
  assert.ok(matched.includes('tool-signature'));

  // When suggestLabel is null, runQueue does not compute massSignals or scan PR bodies.
  const result = await runQueue({
    client: {
      openPulls: async () => [
        makePr({
          number: 1,
          body: '<!-- empty -->\n\nCo-Authored-By: Claude <noreply@anthropic.com>',
        }),
      ],
      timeline: async () => [],
    },
    config: resolveConfig({ queue: { enabled: true, suggestLabel: null } }),
    repo: 'owner/repo',
    dryRun: true,
    now: NOW,
  });
  assert.deepEqual(result.entries[0].massSignals, []);
  assert.equal(result.entries[0].suggestedLabel, null);
});

test('runQueue avoids collaboratorPermission amplification for non-maintainer associations, optInLabel, and caps scanning when suggestLabel is null', async () => {
  // 300 distinct external PRs (author_association: 'NONE') with maxPrs: 10, suggestLabel: null -> 0 permission calls.
  let extPermCalls = 0;
  const externalPrs = Array.from({ length: 300 }, (_, i) =>
    makePr({
      number: i + 1,
      user: { login: `ext-${i + 1}`, type: 'User' },
      author_association: 'NONE',
      created_at: isoDaysAgo(10),
    })
  );
  const extResult = await runQueue({
    client: {
      openPulls: async () => externalPrs,
      collaboratorPermission: async () => {
        extPermCalls++;
        return 'none';
      },
      timeline: async () => [],
    },
    config: resolveConfig({ queue: { enabled: true, maxPrs: 10, suggestLabel: null } }),
    repo: 'owner/repo',
    dryRun: true,
    now: NOW,
  });
  assert.equal(extPermCalls, 0);
  assert.equal(extResult.entries.length, 10);
  assert.match(extResult.body, /additional open pull requests were not scored/);

  // PR with optInLabel bypasses collaboratorPermission even for COLLABORATOR association.
  let optInPermCalls = 0;
  const optInConfig = resolveConfig({ queue: { enabled: true, maxPrs: 10, suggestLabel: null } });
  const optInResult = await runQueue({
    client: {
      openPulls: async () => [
        makePr({
          number: 5,
          user: { login: 'collab-optin', type: 'User' },
          author_association: 'COLLABORATOR',
          labels: [{ name: optInConfig.optInLabel }],
        }),
      ],
      collaboratorPermission: async () => {
        optInPermCalls++;
        return 'admin';
      },
      timeline: async () => [],
    },
    config: optInConfig,
    repo: 'owner/repo',
    dryRun: true,
    now: NOW,
  });
  assert.equal(optInPermCalls, 0);
  assert.deepEqual(
    optInResult.entries.map(e => e.number),
    [5]
  );

  // 250 distinct read-only COLLABORATOR PRs with maxPrs: 10, suggestLabel: null -> <= maxPrs + 1 permission calls.
  let collabPermCalls = 0;
  const collabPrs = Array.from({ length: 250 }, (_, i) =>
    makePr({
      number: i + 1,
      user: { login: `collab-${i + 1}`, type: 'User' },
      author_association: 'COLLABORATOR',
      created_at: isoDaysAgo(10),
    })
  );
  const collabResult = await runQueue({
    client: {
      openPulls: async () => collabPrs,
      collaboratorPermission: async () => {
        collabPermCalls++;
        return 'read';
      },
      timeline: async () => [],
    },
    config: resolveConfig({ queue: { enabled: true, maxPrs: 10, suggestLabel: null } }),
    repo: 'owner/repo',
    dryRun: true,
    now: NOW,
  });
  assert.ok(collabPermCalls <= 11, `expected <= 11 calls, got ${collabPermCalls}`);
  assert.equal(collabResult.entries.length, 10);
  assert.match(collabResult.body, /additional open pull requests were not scored/);
});

test('parsePrState recognizes active native maintainer approvals and rejects dismissed, stale-SHA, changes-requested, or label-removed approvals', async () => {
  const config = resolveConfig({});
  const headSha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  const pr = makePr({ number: 40, head: { sha: headSha }, labels: [] });
  const triage = makeTriageComment({
    approved: headSha,
    state: { head: headSha, size: 'L', blocking: 1, maintainer: 1, suggestion: 0, rules: ['sensitive-paths'] },
  });

  // 1. Native maintainer approval (timeline lowercase 'approved') on headSha -> approved & demoted.
  const nativeApproved = parsePrState({
    pr,
    triageComment: triage,
    timeline: [
      {
        id: 11,
        event: 'reviewed',
        user: { login: 'owner1', type: 'User' },
        author_association: 'OWNER',
        state: 'approved',
        commit_id: headSha,
        submitted_at: isoDaysAgo(1),
      },
    ],
    config,
  });
  assert.equal(nativeApproved.approved, true);
  const scoredApproved = scorePullRequest({ pr, state: nativeApproved, daysWaiting: 5, config });
  assert.ok(scoredApproved.reasons.includes('approved'));
  assert.equal(scoredApproved.breakdown.blocking, 0);
  assert.equal(scoredApproved.breakdown.sensitivePath, 0);

  // 2. Label removed without native approval -> NOT approved even when marker.approved === headSha.
  const labelRemoved = parsePrState({
    pr,
    triageComment: triage,
    timeline: [],
    config,
  });
  assert.equal(labelRemoved.approved, false);

  // 3. Stale-SHA native approval -> NOT approved.
  const staleNative = parsePrState({
    pr,
    triageComment: triage,
    timeline: [
      {
        id: 12,
        event: 'reviewed',
        user: { login: 'owner1', type: 'User' },
        author_association: 'OWNER',
        state: 'approved',
        commit_id: oldSha,
        submitted_at: isoDaysAgo(2),
      },
    ],
    config,
  });
  assert.equal(staleNative.approved, false);

  // 4. Dismissed native approval (via state: 'dismissed' or review_dismissed event) -> NOT approved.
  const dismissedState = parsePrState({
    pr,
    triageComment: triage,
    timeline: [
      {
        id: 13,
        event: 'reviewed',
        user: { login: 'owner1', type: 'User' },
        author_association: 'OWNER',
        state: 'dismissed',
        commit_id: headSha,
        submitted_at: isoDaysAgo(1),
      },
    ],
    config,
  });
  assert.equal(dismissedState.approved, false);

  const dismissedEvent = parsePrState({
    pr,
    triageComment: triage,
    timeline: [
      {
        id: 14,
        event: 'reviewed',
        user: { login: 'owner1', type: 'User' },
        author_association: 'OWNER',
        state: 'approved',
        commit_id: headSha,
        submitted_at: isoDaysAgo(2),
      },
      {
        event: 'review_dismissed',
        dismissed_review: { review_id: 14 },
      },
    ],
    config,
  });
  assert.equal(dismissedEvent.approved, false);

  // 5. Maintainer requested changes after approval -> NOT approved.
  const changesRequested = parsePrState({
    pr,
    triageComment: triage,
    timeline: [
      {
        id: 15,
        event: 'reviewed',
        user: { login: 'owner1', type: 'User' },
        author_association: 'OWNER',
        state: 'approved',
        commit_id: headSha,
        submitted_at: isoDaysAgo(2),
      },
      {
        id: 16,
        event: 'reviewed',
        user: { login: 'maint2', type: 'User' },
        author_association: 'COLLABORATOR',
        state: 'changes_requested',
        commit_id: headSha,
        submitted_at: isoDaysAgo(1),
      },
    ],
    config,
  });
  assert.equal(changesRequested.approved, false);

  // 6. Non-maintainer or Bot approval -> NOT approved.
  const nonMaint = parsePrState({
    pr,
    triageComment: triage,
    timeline: [
      {
        id: 17,
        event: 'reviewed',
        user: { login: 'random', type: 'User' },
        author_association: 'NONE',
        state: 'approved',
        commit_id: headSha,
        submitted_at: isoDaysAgo(1),
      },
      {
        id: 18,
        event: 'reviewed',
        user: { login: 'bot[bot]', type: 'Bot' },
        author_association: 'COLLABORATOR',
        state: 'approved',
        commit_id: headSha,
        submitted_at: isoDaysAgo(1),
      },
    ],
    config,
  });
  assert.equal(nonMaint.approved, false);

  // 7. End-to-end through runQueue: natively-approved PR demotes below unapproved PR.
  const prNative = makePr({ number: 41, head: { sha: headSha }, labels: [] });
  const prUnapproved = makePr({ number: 42, head: { sha: headSha }, labels: [] });
  const endToEnd = await runQueue({
    client: {
      openPulls: async () => [prNative, prUnapproved],
      timeline: async number =>
        number === 41
          ? [
              triage,
              {
                id: 21,
                event: 'reviewed',
                user: { login: 'owner1', type: 'User' },
                author_association: 'OWNER',
                state: 'approved',
                commit_id: headSha,
                submitted_at: isoDaysAgo(1),
              },
            ]
          : [],
    },
    config: resolveConfig({ queue: { enabled: true } }),
    repo: 'owner/repo',
    dryRun: true,
    now: NOW,
  });
  assert.deepEqual(
    endToEnd.entries.map(e => e.number),
    [42, 41]
  );
  assert.equal(endToEnd.entries[1].state.approved, true);
  assert.match(endToEnd.body, /\| \[#41\]\([^)]+\) [^|]+ \| \d+ \| `contrib41` \| Approved \|/);
});

test('pinIssue swallows transient 5xx/422/network errors and openIssues REST fallback respects stopWhen', async () => {
  // 5a: pinIssue returns false on HTTP 500, 422, and network throw.
  const pin500 = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async () => new Response('Internal Server Error', { status: 500 }),
  });
  assert.equal(await pin500.pinIssue('I_1'), false);

  const pin422 = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async () => new Response('Unprocessable Entity', { status: 422 }),
  });
  assert.equal(await pin422.pinIssue('I_1'), false);

  const pinNetworkErr = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(await pinNetworkErr.pinIssue('I_1'), false);

  // Even if a custom client.pinIssue rejects, runQueue still succeeds with a warning log.
  const logs = [];
  const res = await runQueue({
    client: {
      openPulls: async () => [],
      openIssues: async () => ({ issues: [], complete: true }),
      createIssue: async () => ({ number: 99, node_id: 'I_99' }),
      pinIssue: async () => {
        throw new Error('502 Bad Gateway');
      },
    },
    config: resolveConfig({ queue: { enabled: true, pin: true } }),
    repo: 'owner/repo',
    botLogin: 'centinela[bot]',
    log: m => logs.push(m),
    now: NOW,
  });
  assert.equal(res.action, 'created');
  assert.equal(res.issueNumber, 99);
  assert.ok(logs.some(m => m.includes('could not pin #99')));

  // Also succeeds with a warning log when pinning fails after updateIssue.
  const updateLogs = [];
  const updateRes = await runQueue({
    client: {
      openPulls: async () => [],
      openIssues: async () => ({
        issues: [
          {
            number: 99,
            node_id: 'I_99',
            pinned: false,
            title: 'Pull request queue',
            body: `${QUEUE_MARKER}\nold`,
            user: { login: 'centinela[bot]', type: 'Bot' },
          },
        ],
        complete: true,
      }),
      updateIssue: async () => ({ number: 99, node_id: 'I_99' }),
      pinIssue: async () => {
        throw new Error('503 Service Unavailable');
      },
    },
    config: resolveConfig({ queue: { enabled: true, pin: true } }),
    repo: 'owner/repo',
    botLogin: 'centinela[bot]',
    log: m => updateLogs.push(m),
    now: NOW,
  });
  assert.equal(updateRes.action, 'updated');
  assert.equal(updateRes.issueNumber, 99);
  assert.ok(updateLogs.some(m => m.includes('could not pin #99')));

  // 5b: openIssues REST fallback stops on page 1 when stopWhen matches.
  let restPages = 0;
  const restStopClient = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async url => {
      if (url.endsWith('/graphql')) return new Response('Forbidden', { status: 403 });
      restPages++;
      return new Response(
        JSON.stringify([
          { number: 1, title: 'PR', pull_request: {}, body: `${QUEUE_MARKER}\nPR`, user: { login: 'centinela[bot]', type: 'Bot' } },
          { number: 2, title: 'Queue', body: `${QUEUE_MARKER}\nQueue`, user: { login: 'centinela[bot]', type: 'Bot' } },
        ]),
        {
          status: 200,
          headers: { link: '<https://api.github.com/repos/owner/repo/issues?page=2>; rel="next"' },
        }
      );
    },
  });
  const restFound = await restStopClient.openIssues(2000, {
    stopWhen: issue => isOwnQueueIssue(issue, 'centinela[bot]'),
  });
  assert.equal(restPages, 1);
  assert.equal(restFound.complete, true);
  assert.deepEqual(
    restFound.issues.map(i => i.number),
    [2]
  );
});

test('runLifecycle skips Centinela own queue issue even when labeled needs-info', async () => {
  const config = resolveConfig({});
  const queueIssue = {
    number: 88,
    title: 'Pull request queue',
    body: `${QUEUE_MARKER}\nQueue table`,
    labels: [{ name: config.labels.needsInfo.name }],
    user: { login: 'centinela[bot]', type: 'Bot' },
    author_association: 'NONE',
    created_at: isoDaysAgo(30),
  };
  let timelineCalls = 0;
  let commentCalls = 0;
  const actions = await runLifecycle({
    client: {
      ensureLabel: async () => {},
      waitingOn: async label => (label === config.labels.needsInfo.name ? [queueIssue] : []),
      timeline: async () => {
        timelineCalls++;
        return [];
      },
      comment: async () => {
        commentCalls++;
      },
      close: async () => {
        commentCalls++;
      },
    },
    config,
    dryRun: false,
    botLogin: 'centinela[bot]',
    log: () => {},
    now: NOW,
  });
  assert.deepEqual(actions, []);
  assert.equal(timelineCalls, 0);
  assert.equal(commentCalls, 0);
});

test('Spanish singularizes 1 bloqueante and renderQueue shows truncation note when entries is empty', () => {
  assert.equal(QUEUE_TEXT.es.blockingDetail(1), '1 bloqueante');
  assert.equal(QUEUE_TEXT.es.blockingDetail(2), '2 bloqueantes');
  assert.equal(QUEUE_TEXT.esTu.blockingDetail(1), '1 bloqueante');
  assert.equal(QUEUE_TEXT.esTu.blockingDetail(3), '3 bloqueantes');

  const config = resolveConfig({ queue: { enabled: true } });
  const emptyTruncEn = renderQueue({
    entries: [],
    repo: 'owner/repo',
    config,
    language: 'en',
    now: NOW,
    truncated: true,
  });
  assert.match(emptyTruncEn, /additional open pull requests were not scored/);
  assert.equal(emptyTruncEn.includes(QUEUE_TEXT.en.empty), false);

  const emptyTruncEs = renderQueue({
    entries: [],
    repo: 'owner/repo',
    config,
    language: 'es',
    formality: 'tu',
    now: NOW,
    truncated: true,
  });
  assert.match(emptyTruncEs, /no se puntuaron/);
  assert.equal(emptyTruncEs.includes(QUEUE_TEXT.esTu.empty), false);
});
