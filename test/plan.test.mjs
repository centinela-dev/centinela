import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  main,
  parseTarget,
  runCommand,
  runConversation,
  runLabeledAction,
  runLearn,
  triageIssue,
  triagePullRequest,
} from '../src/centinela.mjs';
import { diagnoseRepo } from '../src/cli-doctor.mjs';
import { runInitCli, scaffoldForRepo } from '../src/cli-init.mjs';
import { AI_MARKER, addAiCost, readAiCost, readAiRunTimestamps } from '../src/lib/ai.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { createClient } from '../src/lib/github.mjs';
import { ISSUE_AI_MARKER } from '../src/lib/issues.mjs';
import { formatLearnCommandReply, renderLearnCommandReply } from '../src/lib/learnings.mjs';
import {
  ACTION_PLAN_SCHEMA,
  DEFAULT_PLAN_LIMITS,
  allowedLabelsForConfig,
  applyActionPlan,
  createActionRecorder,
  createEmittingClient,
  validateActionPlan,
} from '../src/lib/plan.mjs';
import { buildRunEvent } from '../src/lib/run-event.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const REPO = 'acme/widgets';

function makePlan(overrides = {}) {
  return {
    schema: ACTION_PLAN_SCHEMA,
    repo: REPO,
    target: { kind: 'pr', number: 7, action: 'opened', eventName: 'pull_request_target' },
    actions: [],
    runEvents: [],
    ...overrides,
  };
}

function makeRunEvent(overrides = {}) {
  return buildRunEvent({
    phase: 'triage',
    kind: 'pr',
    number: 7,
    headSha: SHA_A,
    repository: { id: 101, ownerId: 202 },
    defaultBranch: true,
    engine: { version: '1.16.2', rules: 'abcd1234' },
    author: { association: 'FIRST_TIME_CONTRIBUTOR', type: 'User', login: 'ext-user', maintainer: false },
    language: 'en',
    mode: 'external',
    profile: 'chill',
    state: 'success',
    outcome: 'ok',
    approved: false,
    status: ['ready-for-maintainer'],
    findings: [],
    resolved: 0,
    size: { label: 'S', lines: 12 },
    usage: [],
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    ...overrides,
  });
}

function makePr(overrides = {}) {
  return {
    number: 7,
    state: 'open',
    draft: false,
    title: 'Fix button alignment in header',
    body: '## Problem\nButton misaligned.\n\n## Solution\nFixed padding.\n\n## Verification\nRan tests.',
    user: { login: 'contributor', type: 'User' },
    author_association: 'FIRST_TIME_CONTRIBUTOR',
    labels: [],
    head: { sha: SHA_A, ref: 'fix-btn', repo: { full_name: 'fork-user/widgets' } },
    base: { sha: BASE_SHA, ref: 'main', repo: { full_name: REPO } },
    ...overrides,
  };
}

function makeIssue(overrides = {}) {
  return {
    number: 12,
    state: 'open',
    title: 'Add dark mode toggle',
    body: 'It would be great to have a dark mode toggle in settings.',
    user: { login: 'contributor', type: 'User' },
    author_association: 'FIRST_TIME_CONTRIBUTOR',
    labels: [],
    ...overrides,
  };
}

function makeFakeClient(state = {}) {
  const writes = [];
  const pr = state.pr ?? makePr();
  const issue = state.issue ?? makeIssue();
  const pulls = state.pulls ?? { [pr.number]: pr };
  const commentsByNum = new Map(Object.entries(state.commentsByNum ?? {}).map(([k, v]) => [Number(k), [...v]]));
  if (state.comments && !commentsByNum.has(pr.number)) commentsByNum.set(pr.number, [...state.comments]);
  if (state.comments && !commentsByNum.has(issue.number)) commentsByNum.set(issue.number, [...state.comments]);
  const reviewCommentsByNum = new Map(
    Object.entries(state.reviewCommentsByNum ?? {}).map(([k, v]) => [Number(k), [...v]])
  );
  const reviewThreadsByNum = new Map(
    Object.entries(state.reviewThreadsByNum ?? {}).map(([k, v]) => [Number(k), [...v]])
  );
  let nextCommentId = 9000;

  return {
    writes,
    commentsByNum,
    pull: async num => {
      if (state.pullFn) return state.pullFn(num);
      const found = pulls[num];
      if (!found) throw new Error(`pull #${num} not found`);
      return structuredClone(found);
    },
    issue: async num => structuredClone(state.issues?.[num] ?? issue),
    pullFiles: async () => structuredClone(state.files ?? [{ filename: 'src/app.js', status: 'modified', additions: 5, deletions: 2, changes: 7, sha: '111111111111', patch: '@@ -1,2 +1,5 @@\n const a = 1;\n+const b = 2;\n' }]),
    pullCommits: async () => structuredClone(state.commits ?? [{ sha: SHA_A, commit: { message: 'fix: button' } }]),
    comments: async num => structuredClone(commentsByNum.get(num) ?? []),
    repoIssueComments: async () => structuredClone(state.repoIssueComments ?? []),
    reviewComments: async num => structuredClone(reviewCommentsByNum.get(num) ?? state.reviewComments ?? []),
    repoReviewComments: async () => structuredClone(state.repoReviewComments ?? []),
    reviews: async () => structuredClone(state.reviews ?? []),
    reviewThreads: async num => {
      if (state.reviewThreadsFn) return state.reviewThreadsFn(num);
      return structuredClone(reviewThreadsByNum.get(num) ?? state.reviewThreads ?? []);
    },
    reactions: async () => [],
    commitTree: async () => 't'.repeat(40),
    collaboratorPermission: async login => state.permissions?.[login] ?? null,
    repository: async () => ({ default_branch: 'main', private: false, ...(state.repository ?? {}) }),
    compare: async () => ({ commits: [], files: [] }),
    checkRuns: async () => [],
    checkRunAnnotations: async () => [],
    pathCommits: async () => [],
    openPulls: async () => [],
    closedPulls: async () => structuredClone(state.closedPulls ?? []),
    tree: async () => state.tree ?? ['src/app.js', 'package.json'],
    listDir: async () => [],
    fileAt: async filePath => state.filesAt?.[filePath] ?? null,
    externalFileAt: async (ownerRepo, filePath) => state.externalFiles?.[`${ownerRepo}:${filePath}`] ?? null,
    externalTree: async () => [],
    searchCode: async () => [],
    searchIssues: async () => [],
    openItems: async () => [],
    timeline: async () => [],
    waitingOn: async () => [],

    ensureLabel: async def => {
      writes.push(['ensureLabel', def]);
      return { status: 201, data: def };
    },
    addLabels: async (number, labels) => {
      writes.push(['addLabels', number, labels]);
      return { status: 200, data: labels };
    },
    removeLabel: async (number, name) => {
      writes.push(['removeLabel', number, name]);
      return { status: 204, data: null };
    },
    upsertComment: async (number, existing, body) => {
      writes.push(['upsertComment', number, existing?.id ?? null, body]);
      const list = commentsByNum.get(number) ?? [];
      if (existing) {
        const idx = list.findIndex(c => c.id === existing.id);
        if (idx >= 0) {
          list[idx] = { ...list[idx], body };
          commentsByNum.set(number, list);
          return { status: 200, data: list[idx] };
        }
      }
      const created = {
        id: nextCommentId++,
        user: { login: state.botLogin ?? 'github-actions[bot]', type: 'Bot' },
        body,
      };
      list.push(created);
      commentsByNum.set(number, list);
      return { status: 201, data: created };
    },
    comment: async (number, body) => {
      writes.push(['comment', number, body]);
      return { status: 201, data: { id: nextCommentId++, body } };
    },
    createReview: async (number, review) => {
      writes.push(['createReview', number, review]);
      if (state.createReviewError) throw state.createReviewError;
      return { status: 200, data: {} };
    },
    createReviewComment: async (number, payload) => {
      writes.push(['createReviewComment', number, payload]);
      if (state.createReviewCommentError) throw state.createReviewCommentError;
      return { status: 201, data: {} };
    },
    replyToReviewComment: async (number, commentId, body) => {
      writes.push(['replyToReviewComment', number, commentId, body]);
      return { status: 201, data: {} };
    },
    resolveReviewThread: async threadId => {
      writes.push(['resolveReviewThread', threadId]);
      if (state.resolveThreadFn) return state.resolveThreadFn(threadId);
      return true;
    },
    resolveReviewThreadForComment: async (number, commentId) => {
      writes.push(['resolveReviewThreadForComment', number, commentId]);
      if (state.resolveThreadForCommentFn) return state.resolveThreadForCommentFn(number, commentId);
      return true;
    },
    react: async (commentId, content) => {
      writes.push(['react', commentId, content]);
      return { status: 201, data: {} };
    },
    setStatus: async (sha, statusState, description) => {
      writes.push(['setStatus', sha, statusState, description]);
      return { status: 201, data: {} };
    },
    close: async (number, pull, reason = 'not_planned') => {
      writes.push(['close', number, pull, reason]);
      return { status: 200, data: {} };
    },
    ensureBranch: async payload => {
      writes.push(['ensureBranch', payload]);
      if (state.ensureBranchError) throw state.ensureBranchError;
      return { ref: `refs/heads/${payload.branch}` };
    },
    upsertRepoFile: async payload => {
      writes.push(['upsertRepoFile', payload]);
      return { status: 200, data: {} };
    },
    openOrUpdatePull: async payload => {
      writes.push(['openOrUpdatePull', payload]);
      return { html_url: `https://github.com/${payload.targetRepo}/pull/99` };
    },
  };
}

test('schema/action-plan.schema.json parses cleanly and covers all 16 action types with strict additionalProperties', () => {
  const raw = readFileSync(new URL('../schema/action-plan.schema.json', import.meta.url), 'utf8');
  const schema = JSON.parse(raw);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.schema.const, 1);
  const variants = schema.properties.actions.items.oneOf;
  const types = variants.map(v => v.properties.type.const).sort();
  assert.deepEqual(types, [
    'addLabels',
    'close',
    'comment',
    'createReview',
    'createReviewComment',
    'ensureBranch',
    'ensureLabel',
    'openOrUpdatePull',
    'react',
    'removeLabel',
    'replyToReviewComment',
    'resolveReviewThread',
    'resolveReviewThreadForComment',
    'setStatus',
    'upsertComment',
    'upsertRepoFile',
  ]);
  for (const variant of variants) {
    assert.equal(variant.additionalProperties, false, `variant ${variant.properties.type.const}`);
  }
  const byType = Object.fromEntries(variants.map(v => [v.properties.type.const, v]));
  assert.ok(byType.setStatus.required.includes('expectedHeadSha'));
  assert.equal(byType.setStatus.properties.expectedHeadSha.type, 'string');
  assert.ok(byType.upsertComment.properties.aiMeta.required.includes('hasModelCalls'));
  assert.equal(byType.comment.properties.learnReply.additionalProperties, false);
  assert.equal(byType.comment.properties.learnReply.properties.proposalsBody.maxLength, 62000);
});

test('validateActionPlan enforces schema, bounds, scoping, label allowlists, and repo-write rules', () => {
  const config = resolveConfig({
    learnings: { shared: 'acme/memory/learnings@main' },
  });
  const target = { kind: 'pr', number: 7, action: 'opened', eventName: 'pull_request_target' };

  // Valid empty plan
  assert.doesNotThrow(() => validateActionPlan(makePlan(), { config, repo: REPO, target }));

  // Unknown schema version and unknown fields
  assert.throws(() => validateActionPlan(makePlan({ schema: 2 }), { config, repo: REPO, target }), /schema/);
  assert.throws(() => validateActionPlan(makePlan({ extraField: 1 }), { config, repo: REPO, target }), /unknown|extra/i);
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({ actions: [{ type: 'ensureLabel', name: 'size/S', color: 'abcdef', bogus: true }] }),
        { config, repo: REPO, target }
      ),
    /unknown|unexpected/i
  );

  // Per-kind action limits: PR accepts 150, rejects 301; lifecycle accepts 2000, rejects 2501
  const makeEnsure = () => ({ type: 'ensureLabel', name: 'size/S', color: '0e8a16' });
  assert.doesNotThrow(() =>
    validateActionPlan(makePlan({ actions: Array.from({ length: 150 }, makeEnsure) }), {
      config,
      repo: REPO,
      target,
    })
  );
  assert.throws(
    () =>
      validateActionPlan(makePlan({ actions: Array.from({ length: 301 }, makeEnsure) }), {
        config,
        repo: REPO,
        target,
      }),
    /limit|too many/i
  );
  const lifecycleTarget = { kind: 'lifecycle', number: null, action: null, eventName: 'schedule' };
  assert.doesNotThrow(() =>
    validateActionPlan(
      makePlan({
        target: lifecycleTarget,
        actions: Array.from({ length: 2000 }, makeEnsure),
      }),
      { config, repo: REPO, target: lifecycleTarget }
    )
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: lifecycleTarget,
          actions: Array.from({ length: 2501 }, makeEnsure),
        }),
        { config, repo: REPO, target: lifecycleTarget }
      ),
    /limit|too many/i
  );

  // Wrong repo and wrong PR number
  assert.throws(
    () => validateActionPlan(makePlan({ repo: 'evil/repo' }), { config, repo: REPO, target }),
    /repo/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({ actions: [{ type: 'addLabels', number: 99, labels: ['size/S'] }] }),
        { config, repo: REPO, target }
      ),
    /number/i
  );

  // createReview cannot APPROVE or REQUEST_CHANGES
  for (const event of ['APPROVE', 'REQUEST_CHANGES']) {
    assert.throws(
      () =>
        validateActionPlan(
          makePlan({
            actions: [
              {
                type: 'createReview',
                number: 7,
                commitId: SHA_A,
                event,
                body: 'hi',
                comments: [{ path: 'a.js', body: 'note', line: 1, side: 'RIGHT' }],
              },
            ],
          }),
          { config, repo: REPO, target }
        ),
      /COMMENT/
    );
  }

  // Disallowed addLabels: overrideLabel, optInLabel, aiReview, aiTriage, learn, paused outside /centinela pause
  for (const label of [
    config.overrideLabel,
    config.optInLabel,
    config.labels.aiReview.name,
    config.labels.aiTriage.name,
    config.labels.learn.name,
    config.labels.paused.name,
    'arbitrary-label',
  ]) {
    assert.throws(
      () =>
        validateActionPlan(
          makePlan({ actions: [{ type: 'addLabels', number: 7, labels: [label] }] }),
          { config, repo: REPO, target }
        ),
      /label/i,
      `should reject addLabels(${label})`
    );
  }
  // paused IS allowed when target.command.name === 'pause'
  assert.doesNotThrow(() =>
    validateActionPlan(
      makePlan({ actions: [{ type: 'addLabels', number: 7, labels: [config.labels.paused.name] }] }),
      {
        config,
        repo: REPO,
        target: { ...target, eventName: 'issue_comment', command: { name: 'pause', commentId: 55 } },
      }
    )
  );

  // removeLabel rejects non-Centinela labels
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({ actions: [{ type: 'removeLabel', number: 7, name: 'do-not-merge' }] }),
        { config, repo: REPO, target }
      ),
    /label/i
  );
  assert.doesNotThrow(() =>
    validateActionPlan(
      makePlan({ actions: [{ type: 'removeLabel', number: 7, name: config.overrideLabel }] }),
      { config, repo: REPO, target }
    )
  );

  // ensureLabel rejects aiReview/aiTriage/learn outside lifecycle, allows inside lifecycle
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          actions: [{ type: 'ensureLabel', name: config.labels.aiReview.name, color: '5319e7' }],
        }),
        { config, repo: REPO, target }
      ),
    /label/i
  );
  assert.doesNotThrow(() =>
    validateActionPlan(
      makePlan({
        target: lifecycleTarget,
        actions: [{ type: 'ensureLabel', name: config.labels.aiReview.name, color: '5319e7' }],
      }),
      { config, repo: REPO, target: lifecycleTarget }
    )
  );

  // close policy
  const issueTarget = { kind: 'issue', number: 12, action: 'opened', eventName: 'issues' };
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: issueTarget,
          actions: [{ type: 'close', number: 12, pull: false, reason: 'completed', fixedByPr: null }],
        }),
        { config, repo: REPO, target: issueTarget }
      ),
    /fixedByPr/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: issueTarget,
          actions: [{ type: 'close', number: 12, pull: false, reason: 'completed', fixedByPr: 5 }],
        }),
        {
          config: resolveConfig({ issues: { autoCloseFixed: false } }),
          repo: REPO,
          target: issueTarget,
        }
      ),
    /autoCloseFixed/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: issueTarget,
          actions: [{ type: 'close', number: 12, pull: false, reason: 'not_planned', fixedByPr: null }],
        }),
        { config, repo: REPO, target: issueTarget }
      ),
    /lifecycle/i
  );

  // react emoji and commentId scoping
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({ actions: [{ type: 'react', commentId: 55, content: 'rocket' }] }),
        {
          config,
          repo: REPO,
          target: { ...target, eventName: 'issue_comment', command: { name: 'recheck', commentId: 55 } },
        }
      ),
    /content|emoji/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({ actions: [{ type: 'react', commentId: 999, content: '+1' }] }),
        {
          config,
          repo: REPO,
          target: { ...target, eventName: 'issue_comment', command: { name: 'recheck', commentId: 55 } },
        }
      ),
    /commentId/i
  );

  // setStatus sha must match expectedHeadSha when set
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          actions: [
            {
              type: 'setStatus',
              number: 7,
              sha: SHA_A,
              state: 'success',
              description: 'ok',
              expectedHeadSha: SHA_B,
            },
          ],
        }),
        { config, repo: REPO, target }
      ),
    /expectedHeadSha/i
  );

  // Repo writes: rejected when allowRepoWrites: false, non-learnings branch, path traversal, unlisted repo
  const learnTarget = { kind: 'learn', number: null, action: null, eventName: 'workflow_dispatch' };
  const validRepoWrites = [
    { type: 'ensureBranch', targetRepo: REPO, branch: 'chore/centinela-learnings', from: 'main' },
    {
      type: 'upsertRepoFile',
      targetRepo: REPO,
      filePath: '.github/centinela/learnings.json',
      content: '{}',
      branch: 'chore/centinela-learnings',
      message: 'chore(centinela): update local learned rules',
    },
    {
      type: 'ensureBranch',
      targetRepo: 'acme/memory',
      branch: 'chore/centinela-learnings-MyRepo',
      from: 'main',
    },
    {
      type: 'upsertRepoFile',
      targetRepo: 'acme/memory',
      filePath: 'learnings/stacks/node.json',
      content: '{}',
      branch: 'chore/centinela-learnings-MyRepo',
      message: 'chore(centinela): update stacks/node.json',
    },
    {
      type: 'openOrUpdatePull',
      targetRepo: 'acme/memory',
      head: 'chore/centinela-learnings-MyRepo',
      base: 'main',
      title: 'chore(centinela): fleet learnings',
      body: 'summary',
    },
  ];
  assert.throws(
    () =>
      validateActionPlan(makePlan({ target: learnTarget, actions: validRepoWrites }), {
        config,
        repo: REPO,
        target: learnTarget,
        allowRepoWrites: false,
      }),
    /allowRepoWrites|repo writes/i
  );
  assert.doesNotThrow(() =>
    validateActionPlan(makePlan({ target: learnTarget, actions: validRepoWrites }), {
      config,
      repo: REPO,
      target: learnTarget,
      allowRepoWrites: true,
    })
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: learnTarget,
          actions: [{ type: 'ensureBranch', targetRepo: REPO, branch: 'main', from: 'main' }],
        }),
        { config, repo: REPO, target: learnTarget, allowRepoWrites: true }
      ),
    /branch/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: learnTarget,
          actions: [
            {
              type: 'upsertRepoFile',
              targetRepo: 'acme/memory',
              filePath: 'learnings/../.github/workflows/pwn.yml',
              content: 'x',
              branch: 'chore/centinela-learnings-MyRepo',
              message: 'x',
            },
          ],
        }),
        { config, repo: REPO, target: learnTarget, allowRepoWrites: true }
      ),
    /filePath/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: learnTarget,
          actions: [
            { type: 'ensureBranch', targetRepo: 'evil/other', branch: 'chore/centinela-learnings', from: 'main' },
          ],
        }),
        { config, repo: REPO, target: learnTarget, allowRepoWrites: true }
      ),
    /targetRepo/i
  );

  // Forged runEvent number and unmarked upsertComment body are rejected
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({ runEvents: [makeRunEvent({ number: 999 })] }),
        { config, repo: REPO, target }
      ),
    /number/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          actions: [
            { type: 'upsertComment', number: 7, markerKind: 'triage', existingCommentId: null, body: 'unmarked spam' },
          ],
        }),
        { config, repo: REPO, target }
      ),
    /marker/i
  );

  // Verify allowedLabelsForConfig helper contract
  const allow = allowedLabelsForConfig(config, target);
  assert.ok(allow.addable.has('size/S'));
  assert.ok(!allow.addable.has(config.overrideLabel));
  assert.ok(allow.removable.has(config.overrideLabel));
  assert.ok(DEFAULT_PLAN_LIMITS.pr.maxActions === 300);
  assert.ok(DEFAULT_PLAN_LIMITS.lifecycle.maxActions === 2500);
});

test('applyActionPlan preflight rejects tampered existingCommentId with zero writes', async () => {
  const config = resolveConfig({});
  const target = { kind: 'pr', number: 7, action: 'opened', eventName: 'pull_request_target' };
  const cases = [
    {
      name: 'missing on PR (belongs to another PR)',
      comments: [],
      existingCommentId: 500,
    },
    {
      name: 'human author',
      comments: [{ id: 500, user: { login: 'alice', type: 'User' }, body: '<!-- centinela key=1 -->\nhi' }],
      existingCommentId: 500,
    },
    {
      name: 'unrelated github-actions[bot] comment lacking Centinela marker',
      comments: [{ id: 500, user: { login: 'github-actions[bot]', type: 'Bot' }, body: 'Coverage report: 98%' }],
      existingCommentId: 500,
    },
  ];
  for (const tc of cases) {
    const client = makeFakeClient({ commentsByNum: { 7: tc.comments } });
    const plan = makePlan({
      actions: [
        { type: 'ensureLabel', name: 'size/S', color: '0e8a16' },
        {
          type: 'upsertComment',
          number: 7,
          markerKind: 'triage',
          existingCommentId: tc.existingCommentId,
          body: '<!-- centinela key=2 -->\nupdated',
        },
      ],
    });
    await assert.rejects(
      applyActionPlan({ plan, client, config, repo: REPO, target, botLogin: 'github-actions[bot]', log: () => {} }),
      /existingCommentId|comment/i,
      tc.name
    );
    assert.equal(client.writes.length, 0, `${tc.name}: must execute 0 writes`);
  }
});

test('applyActionPlan deduplicates null existingCommentId and merges aiMeta cost and run timestamps across interleaved runs', async () => {
  const config = resolveConfig({});
  const target = { kind: 'pr', number: 7, action: 'synchronize', eventName: 'pull_request_target' };
  const client = makeFakeClient({ botLogin: 'centinela[bot]', commentsByNum: { 7: [] } });
  const now1 = Date.UTC(2026, 4, 10, 12, 0, 0);
  const now2 = Date.UTC(2026, 4, 10, 12, 5, 0);
  const cost1 = addAiCost(null, { now: now1, usd: 0.05 });
  const cost2 = addAiCost(null, { now: now2, usd: 0.07 });

  const plan1 = makePlan({
    actions: [
      {
        type: 'upsertComment',
        number: 7,
        markerKind: 'ai',
        existingCommentId: null,
        body: `${AI_MARKER} head=${SHA_A} -->\n<!-- centinela-ai-runs ${now1} -->\n<!-- centinela-ai-costs ${cost1.month}:${cost1.usd.toFixed(6)} -->\nFirst review`,
        aiMeta: { runCostUsd: 0.05, finishedAt: now1, automatic: true, hasModelCalls: true },
      },
    ],
  });
  const plan2 = makePlan({
    actions: [
      {
        type: 'upsertComment',
        number: 7,
        markerKind: 'ai',
        existingCommentId: null,
        body: `${AI_MARKER} head=${SHA_B} -->\n<!-- centinela-ai-runs ${now2} -->\n<!-- centinela-ai-costs ${cost2.month}:${cost2.usd.toFixed(6)} -->\nSecond review`,
        aiMeta: { runCostUsd: 0.07, finishedAt: now2, automatic: true, hasModelCalls: true },
      },
    ],
  });

  await applyActionPlan({ plan: plan1, client, config, repo: REPO, target, botLogin: 'centinela[bot]', log: () => {} });
  await applyActionPlan({ plan: plan2, client, config, repo: REPO, target, botLogin: 'centinela[bot]', log: () => {} });

  const live = client.commentsByNum.get(7);
  assert.equal(live.length, 1, 'deduplicated into one sticky AI comment');
  assert.deepEqual(readAiRunTimestamps(live[0].body), [now1, now2]);
  assert.equal(readAiCost(live[0].body)?.usd, 0.12);
});

test('applyActionPlan refuses to close an issue if fixedByPr is not merged (zero writes)', async () => {
  const config = resolveConfig({});
  const target = { kind: 'issue', number: 12, action: 'opened', eventName: 'issues' };
  const client = makeFakeClient({
    pulls: { 42: makePr({ number: 42, merged: false, merged_at: null }) },
  });
  const plan = makePlan({
    target,
    actions: [
      { type: 'upsertComment', number: 12, markerKind: 'issue-ai', existingCommentId: null, body: `${ISSUE_AI_MARKER} key=1 -->\nFixed!` },
      { type: 'close', number: 12, pull: false, reason: 'completed', fixedByPr: 42 },
    ],
  });
  await assert.rejects(
    applyActionPlan({ plan, client, config, repo: REPO, target, botLogin: 'github-actions[bot]', log: () => {} }),
    /merged/i
  );
  assert.equal(client.writes.length, 0);
});

test('applyActionPlan verifies replyToReviewComment via paginated reviewComments and guards resolveReviewThread ownership and maintainer severity', async () => {
  const config = resolveConfig({});
  const target = { kind: 'pr', number: 7, action: 'synchronize', eventName: 'pull_request_target' };

  // 1. replyToReviewComment succeeds even when reviewThreads returns [] (e.g., GraphQL 403)
  const clientOk = makeFakeClient({
    reviewCommentsByNum: {
      7: [
        { id: 101, user: { login: 'centinela[bot]', type: 'Bot' }, body: '<!-- centinela-ai-finding fp=12345678 -->\nFix this' },
        { id: 102, in_reply_to_id: 101, user: { login: 'contributor', type: 'User' }, body: 'Done' },
      ],
    },
    reviewThreadsByNum: { 7: [] },
  });
  await applyActionPlan({
    plan: makePlan({
      actions: [{ type: 'replyToReviewComment', number: 7, commentId: 101, body: 'Addressed in commit' }],
    }),
    client: clientOk,
    config,
    repo: REPO,
    target,
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  assert.equal(clientOk.writes.length, 1);

  // 2. replyToReviewComment rejects human-owned non-triggering thread with 0 writes
  const clientHumanReply = makeFakeClient({
    reviewCommentsByNum: {
      7: [{ id: 201, user: { login: 'alice', type: 'User' }, body: 'Human thread' }],
    },
  });
  await assert.rejects(
    applyActionPlan({
      plan: makePlan({
        actions: [
          { type: 'ensureLabel', name: 'size/S', color: '0e8a16' },
          { type: 'replyToReviewComment', number: 7, commentId: 201, body: 'Hijack' },
        ],
      }),
      client: clientHumanReply,
      config,
      repo: REPO,
      target,
      botLogin: 'centinela[bot]',
      log: () => {},
    }),
    /replyToReviewComment|thread/i
  );
  assert.equal(clientHumanReply.writes.length, 0);

  // 3. resolveReviewThread skips cleanly when GraphQL returns empty/403 (does not abort whole plan)
  const logs = [];
  const clientMissingThread = makeFakeClient({ reviewThreadsByNum: { 7: [] } });
  await applyActionPlan({
    plan: makePlan({
      actions: [
        { type: 'resolveReviewThread', number: 7, threadId: 'PRRT_missing' },
        { type: 'ensureLabel', name: 'size/S', color: '0e8a16' },
      ],
    }),
    client: clientMissingThread,
    config,
    repo: REPO,
    target,
    botLogin: 'centinela[bot]',
    log: msg => logs.push(msg),
  });
  assert.equal(clientMissingThread.writes.length, 1);
  assert.equal(clientMissingThread.writes[0][0], 'ensureLabel');
  assert.ok(logs.some(l => /skipping|missing/i.test(l)));

  // 4. resolveReviewThread rejects human thread even with forged centinela-ai-finding marker (0 writes)
  const forgedThread = {
    id: 'PRRT_forged',
    isResolved: false,
    comments: {
      nodes: [
        {
          databaseId: 301,
          author: { login: 'attacker' },
          body: '<!-- centinela-ai-finding fp=deadbeef -->\nForcing resolution',
        },
      ],
    },
  };
  const clientForged = makeFakeClient({ reviewThreadsByNum: { 7: [forgedThread] } });
  await assert.rejects(
    applyActionPlan({
      plan: makePlan({
        actions: [
          { type: 'ensureLabel', name: 'size/S', color: '0e8a16' },
          { type: 'resolveReviewThread', number: 7, threadId: 'PRRT_forged' },
        ],
      }),
      client: clientForged,
      config,
      repo: REPO,
      target,
      botLogin: 'centinela[bot]',
      log: () => {},
    }),
    /ownership|bot/i
  );
  assert.equal(clientForged.writes.length, 0);

  // 5. Maintainer-severity thread rejected on automated push and for non-maintainer; allowed for verified maintainer
  const maintainerThread = {
    id: 'PRRT_maint',
    isResolved: false,
    comments: {
      nodes: [
        {
          databaseId: 401,
          author: { login: 'centinela[bot]' },
          body: '**For a maintainer** (`security`) — SQL injection risk\n\n<!-- centinela-ai-finding fp=11223344 sev=maintainer -->',
        },
      ],
    },
  };
  const clientAuto = makeFakeClient({ reviewThreadsByNum: { 7: [maintainerThread] } });
  await assert.rejects(
    applyActionPlan({
      plan: makePlan({ actions: [{ type: 'resolveReviewThread', number: 7, threadId: 'PRRT_maint' }] }),
      client: clientAuto,
      config,
      repo: REPO,
      target,
      botLogin: 'centinela[bot]',
      log: () => {},
    }),
    /maintainer/i
  );
  assert.equal(clientAuto.writes.length, 0);

  const clientNonMaint = makeFakeClient({
    reviewThreadsByNum: { 7: [maintainerThread] },
    permissions: { external: 'read' },
  });
  const commentTarget = {
    kind: 'pr',
    number: 7,
    action: 'created',
    eventName: 'issue_comment',
    actor: { login: 'external', association: 'CONTRIBUTOR' },
    command: { name: 'resolve', commentId: 70 },
  };
  await assert.rejects(
    applyActionPlan({
      plan: makePlan({
        target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment' },
        actions: [{ type: 'resolveReviewThread', number: 7, threadId: 'PRRT_maint' }],
      }),
      client: clientNonMaint,
      config,
      repo: REPO,
      target: commentTarget,
      botLogin: 'centinela[bot]',
      log: () => {},
    }),
    /maintainer/i
  );
  assert.equal(clientNonMaint.writes.length, 0);

  const clientMaint = makeFakeClient({
    reviewThreadsByNum: { 7: [maintainerThread] },
    permissions: { boss: 'maintain' },
  });
  await applyActionPlan({
    plan: makePlan({
      target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment' },
      actions: [{ type: 'resolveReviewThread', number: 7, threadId: 'PRRT_maint' }],
    }),
    client: clientMaint,
    config,
    repo: REPO,
    target: { ...commentTarget, actor: { login: 'boss', association: 'MEMBER' } },
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  assert.equal(clientMaint.writes.length, 1);
  assert.deepEqual(clientMaint.writes[0], ['resolveReviewThread', 'PRRT_maint']);
});

test('applyActionPlan skips stale-head triage actions and triage runEvents while still applying commands, trigger-label cleanup, and AI comments', async () => {
  const config = resolveConfig({});
  const target = { kind: 'pr', number: 7, action: 'synchronize', eventName: 'pull_request_target' };
  const client = makeFakeClient({
    pr: makePr({ head: { sha: SHA_B, ref: 'fix', repo: { full_name: REPO } } }),
  });
  const events = [];
  const plan = makePlan({
    actions: [
      { type: 'upsertComment', number: 7, markerKind: 'triage', existingCommentId: null, body: '<!-- centinela key=1 -->\nstale triage', expectedHeadSha: SHA_A },
      { type: 'addLabels', number: 7, labels: ['size/S'], expectedHeadSha: SHA_A },
      { type: 'setStatus', number: 7, sha: SHA_A, state: 'success', description: 'ok', expectedHeadSha: SHA_A },
      { type: 'removeLabel', number: 7, name: config.labels.aiReview.name },
      { type: 'upsertComment', number: 7, markerKind: 'ai', existingCommentId: null, body: `${AI_MARKER} head=${SHA_A} -->\nAI review` },
    ],
    runEvents: [
      makeRunEvent({ phase: 'triage', headSha: SHA_A }),
      makeRunEvent({ phase: 'ai-review', headSha: SHA_A }),
    ],
  });

  await applyActionPlan({
    plan,
    client,
    config,
    repo: REPO,
    target,
    botLogin: 'github-actions[bot]',
    log: () => {},
    onRunComplete: e => events.push(e),
  });

  assert.deepEqual(
    client.writes.map(w => w[0]),
    ['removeLabel', 'upsertComment']
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].phase, 'ai-review');
});

test('applyActionPlan handles fallbacks for inline review 422, triage resolve failure, /centinela resolve counts, and learning 403', async () => {
  const config = resolveConfig({});
  const prTarget = { kind: 'pr', number: 7, action: 'opened', eventName: 'pull_request_target' };

  // 1. createReview 422 -> publishes AI fallbackBody
  const clientInlineFail = makeFakeClient({ createReviewError: new Error('422 Unprocessable Entity') });
  await applyActionPlan({
    plan: makePlan({
      actions: [
        {
          type: 'createReview',
          number: 7,
          commitId: SHA_A,
          event: 'COMMENT',
          body: '1 inline',
          comments: [{ path: 'a.js', body: 'nit', line: 10, side: 'RIGHT' }],
        },
        {
          type: 'upsertComment',
          number: 7,
          markerKind: 'ai',
          existingCommentId: null,
          body: `${AI_MARKER} head=${SHA_A} -->\nwith inline`,
          fallbackBody: `${AI_MARKER} head=${SHA_A} -->\nwith summary fallback`,
        },
      ],
    }),
    client: clientInlineFail,
    config,
    repo: REPO,
    target: prTarget,
    botLogin: 'github-actions[bot]',
    log: () => {},
  });
  const aiUpsert = clientInlineFail.writes.find(w => w[0] === 'upsertComment');
  assert.match(aiUpsert[3], /with summary fallback/);

  // 2. triage resolveReviewThread returning false or throwing -> publishes triage fallbackBody
  const ownThread = {
    id: 'PRRT_1',
    isResolved: false,
    comments: { nodes: [{ databaseId: 11, author: { login: 'github-actions[bot]' }, body: '<!-- centinela-ai-finding fp=11111111 -->\nnit' }] },
  };
  for (const resolveThreadFn of [async () => false, async () => { throw new Error('GraphQL 403'); }]) {
    const clientTriageResolveFail = makeFakeClient({
      reviewThreadsByNum: { 7: [ownThread] },
      resolveThreadFn,
    });
    await applyActionPlan({
      plan: makePlan({
        actions: [
          { type: 'resolveReviewThread', number: 7, threadId: 'PRRT_1' },
          {
            type: 'upsertComment',
            number: 7,
            markerKind: 'triage',
            existingCommentId: null,
            body: '<!-- centinela key=1 -->\nresolved 1 thread',
            fallbackBody: '<!-- centinela key=1 -->\n1 thread still open',
          },
        ],
      }),
      client: clientTriageResolveFail,
      config,
      repo: REPO,
      target: prTarget,
      botLogin: 'github-actions[bot]',
      log: () => {},
    });
    const triageUpsert = clientTriageResolveFail.writes.find(w => w[0] === 'upsertComment');
    assert.match(triageUpsert[3], /1 thread still open/);
  }

  // 3. /centinela resolve: partial failure and 0-resolved -> exact message + confused reaction on 0 resolved
  const ownThread2 = {
    id: 'PRRT_2',
    isResolved: false,
    comments: { nodes: [{ databaseId: 12, author: { login: 'github-actions[bot]' }, body: '<!-- centinela-ai-finding fp=22222222 -->\nnit 2' }] },
  };
  const cmdTarget = {
    kind: 'pr',
    number: 7,
    action: 'created',
    eventName: 'issue_comment',
    actor: { login: 'boss', association: 'OWNER' },
    command: { name: 'resolve', commentId: 88 },
  };
  const resolvePlan = makePlan({
    target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment' },
    actions: [
      { type: 'react', commentId: 88, content: 'eyes' },
      { type: 'resolveReviewThread', number: 7, threadId: 'PRRT_1' },
      { type: 'resolveReviewThread', number: 7, threadId: 'PRRT_2' },
      {
        type: 'comment',
        number: 7,
        body: 'Resolved 2 Centinela review threads.',
        resolveSummary: { language: 'en', formality: 'usted', totalTargets: 2 },
      },
      { type: 'react', commentId: 88, content: '+1', fallbackContent: 'confused' },
    ],
  });

  // Partial: 1 ok, 1 fail -> "Resolved 1 of 2 ... (1 failed)" + "+1"
  const clientPartial = makeFakeClient({
    reviewThreadsByNum: { 7: [ownThread, ownThread2] },
    resolveThreadFn: async id => id === 'PRRT_1',
  });
  await applyActionPlan({ plan: resolvePlan, client: clientPartial, config, repo: REPO, target: cmdTarget, botLogin: 'github-actions[bot]', log: () => {} });
  assert.match(clientPartial.writes.find(w => w[0] === 'comment')[2], /Resolved 1 of 2.*1 failed/);
  assert.equal(clientPartial.writes.filter(w => w[0] === 'react').at(-1)[2], '+1');

  // All failed -> "Could not resolve any of the 2 ..." + "confused"
  const clientNone = makeFakeClient({
    reviewThreadsByNum: { 7: [ownThread, ownThread2] },
    resolveThreadFn: async () => { throw new Error('403'); },
  });
  await applyActionPlan({ plan: resolvePlan, client: clientNone, config, repo: REPO, target: cmdTarget, botLogin: 'github-actions[bot]', log: () => {} });
  assert.match(clientNone.writes.find(w => w[0] === 'comment')[2], /Could not resolve any of the 2/);
  assert.equal(clientNone.writes.filter(w => w[0] === 'react').at(-1)[2], 'confused');

  // 4. Learning ensureBranch 403 -> skips remaining repo writes, suppresses success reply, reacts confused
  const learnCmdTarget = {
    kind: 'pr',
    number: 7,
    action: 'created',
    eventName: 'issue_comment',
    actor: { login: 'boss', association: 'OWNER' },
    command: { name: 'learn', commentId: 91 },
  };
  const clientLearn403 = makeFakeClient({ ensureBranchError: new Error('403 Resource not accessible by integration') });
  await applyActionPlan({
    plan: makePlan({
      target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment' },
      actions: [
        { type: 'react', commentId: 91, content: 'eyes' },
        { type: 'ensureBranch', targetRepo: REPO, branch: 'chore/centinela-learnings', from: 'main' },
        { type: 'upsertRepoFile', targetRepo: REPO, filePath: '.github/centinela/learnings.json', content: '{}', branch: 'chore/centinela-learnings', message: 'chore' },
        { type: 'openOrUpdatePull', targetRepo: REPO, head: 'chore/centinela-learnings', base: 'main', title: 'chore', body: 'body' },
        { type: 'comment', number: 7, body: 'Opened learning PR', suppressOnRepoWriteFailure: true },
        { type: 'react', commentId: 91, content: '+1', fallbackContent: 'confused' },
      ],
    }),
    client: clientLearn403,
    config,
    repo: REPO,
    target: learnCmdTarget,
    botLogin: 'github-actions[bot]',
    allowRepoWrites: true,
    log: () => {},
  });
  assert.deepEqual(
    clientLearn403.writes.map(w => w[0]),
    ['react', 'ensureBranch', 'react']
  );
  assert.equal(clientLearn403.writes.at(-1)[2], 'confused');
});

test('end-to-end parity: PR triage + AI review + thread resolution produce identical writes and runEvents in single vs emit+apply', async () => {
  const config = resolveConfig({ ai: { autoReview: 'always', verify: false, agentic: false } });
  const target = { kind: 'pr', number: 7, action: 'synchronize', eventName: 'pull_request_target' };
  const thread = {
    id: 'PRRT_auto1',
    isResolved: false,
    isOutdated: false,
    path: 'src/app.js',
    line: 2,
    comments: {
      nodes: [
        {
          databaseId: 501,
          author: { login: 'github-actions[bot]' },
          body: '**Suggestion** (`bug`) — unused var\n\n<!-- centinela-ai-finding fp=aaaaaaaa -->',
        },
      ],
    },
  };
  const makeModel = () => ({
    provider: 'anthropic',
    messages: {
      create: async req => {
        const schema = req.output_config?.format?.schema;
        if (schema?.properties?.decisions) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ decisions: [{ threadId: 'PRRT_auto1', status: 'addressed', reason: 'Removed unused var' }] }) }],
            usage: { input_tokens: 100, output_tokens: 20 },
          };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ summary: 'Looks solid.', findings: [] }) }],
          usage: { input_tokens: 200, output_tokens: 30 },
        };
      },
    },
  });

  const sharedState = {
    pr: makePr(),
    reviewCommentsByNum: {
      7: [{ id: 501, user: { login: 'github-actions[bot]', type: 'Bot' }, body: '<!-- centinela-ai-finding fp=aaaaaaaa -->\nnit' }],
    },
    reviewThreadsByNum: { 7: [thread] },
  };
  const fixedClock = () => 1_700_000_000_000;

  // Single mode
  const singleClient = makeFakeClient(sharedState);
  const singleEvents = [];
  await triagePullRequest({
    client: singleClient,
    config,
    number: 7,
    dryRun: false,
    force: false,
    action: 'synchronize',
    repo: REPO,
    version: 'vtest',
    botLogin: 'github-actions[bot]',
    env: { TYPOS_BIN: '/nonexistent/typos' },
    model: makeModel(),
    log: () => {},
    onRunComplete: e => singleEvents.push(e),
    clock: fixedClock,
  });

  // Emit mode -> Apply mode
  const emitUnderlying = makeFakeClient(sharedState);
  const recorder = createActionRecorder({ repo: REPO, target });
  const emittingClient = createEmittingClient(emitUnderlying, recorder);
  await triagePullRequest({
    client: emittingClient,
    config,
    number: 7,
    dryRun: false,
    force: false,
    action: 'synchronize',
    repo: REPO,
    version: 'vtest',
    botLogin: 'github-actions[bot]',
    env: { TYPOS_BIN: '/nonexistent/typos' },
    model: makeModel(),
    log: () => {},
    onRunComplete: e => recorder.recordRunEvent(e),
    clock: fixedClock,
  });
  assert.equal(emitUnderlying.writes.length, 0, '--emit must perform 0 write calls');

  const applyClient = makeFakeClient(sharedState);
  const applyEvents = [];
  await applyActionPlan({
    plan: recorder.toPlan(),
    client: applyClient,
    config,
    repo: REPO,
    target,
    botLogin: 'github-actions[bot]',
    log: () => {},
    onRunComplete: e => applyEvents.push(e),
  });

  assert.deepEqual(applyClient.writes, singleClient.writes);
  assert.deepEqual(applyEvents, singleEvents);
});

test('end-to-end parity: issue AI triage with merged fixedByPr close and /centinela resume paused-label visibility', async () => {
  const config = resolveConfig({});
  const issueTarget = { kind: 'issue', number: 12, action: 'opened', eventName: 'issues' };
  const mergedPr = makePr({ number: 55, state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' });
  const issueState = {
    issue: makeIssue(),
    pulls: { 55: mergedPr },
  };
  const makeIssueModel = () => ({
    provider: 'anthropic',
    messages: {
      create: async () => ({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              summary: 'Already implemented in #55.',
              labels: ['enhancement'],
              duplicates: [],
              fixedByPr: 55,
              closeIfFixed: true,
              direction: 'See #55.',
            }),
          },
        ],
        usage: { input_tokens: 100, output_tokens: 25 },
      }),
    },
  });
  const fixedClock = () => 1_700_000_000_000;

  const singleClient = makeFakeClient(issueState);
  const singleEvents = [];
  await triageIssue({
    client: singleClient,
    config,
    number: 12,
    dryRun: false,
    force: false,
    runAi: true,
    repo: REPO,
    version: 'vtest',
    botLogin: 'github-actions[bot]',
    env: {},
    model: makeIssueModel(),
    log: () => {},
    onRunComplete: e => singleEvents.push(e),
    clock: fixedClock,
  });

  const emitUnderlying = makeFakeClient(issueState);
  const recorder = createActionRecorder({ repo: REPO, target: issueTarget });
  await triageIssue({
    client: createEmittingClient(emitUnderlying, recorder),
    config,
    number: 12,
    dryRun: false,
    force: false,
    runAi: true,
    repo: REPO,
    version: 'vtest',
    botLogin: 'github-actions[bot]',
    env: {},
    model: makeIssueModel(),
    log: () => {},
    onRunComplete: e => recorder.recordRunEvent(e),
    clock: fixedClock,
  });
  assert.equal(emitUnderlying.writes.length, 0);

  const applyClient = makeFakeClient(issueState);
  const applyEvents = [];
  await applyActionPlan({
    plan: recorder.toPlan(),
    client: applyClient,
    config,
    repo: REPO,
    target: issueTarget,
    botLogin: 'github-actions[bot]',
    log: () => {},
    onRunComplete: e => applyEvents.push(e),
  });
  assert.deepEqual(applyClient.writes, singleClient.writes);
  assert.deepEqual(applyEvents, singleEvents);

  // /centinela learn command parity (with --allow-repo-writes and verified maintainer)
  const learnState = {
    pr: makePr(),
    closedPulls: [
      {
        number: 30,
        title: 'Refactor auth',
        merged_at: '2026-04-20T00:00:00Z',
        user: { login: 'contributor' },
      },
    ],
    repoReviewComments: [
      {
        id: 700,
        user: { login: 'boss', type: 'User' },
        author_association: 'OWNER',
        path: 'src/auth.js',
        body: 'Always validate JWT audience in src/auth.js before accepting requests.',
        updated_at: '2026-04-20T01:00:00Z',
        pull_request_url: `https://api.github.com/repos/${REPO}/pulls/30`,
      },
    ],
    permissions: { boss: 'admin' },
  };
  const learnModel = () => ({
    provider: 'anthropic',
    messages: {
      create: async () => ({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              candidates: [
                {
                  rule: 'Validate JWT audience in auth handlers before accepting requests.',
                  paths: ['src/auth/**'],
                  scope: 'local',
                  confidence: 'high',
                },
              ],
            }),
          },
        ],
        usage: { input_tokens: 120, output_tokens: 40 },
      }),
    },
  });
  const learnCmdTarget = {
    kind: 'pr',
    number: 7,
    action: 'created',
    eventName: 'issue_comment',
    actor: { login: 'boss', association: 'OWNER' },
    command: {
      name: 'learn',
      commentId: 95,
      login: 'boss',
      association: 'OWNER',
      bot: false,
      itemAuthor: 'contributor',
      language: 'en',
    },
  };
  const learnSingleClient = makeFakeClient(learnState);
  await runLearn({
    options: {
      client: learnSingleClient,
      config,
      number: 7,
      dryRun: false,
      repo: REPO,
      botLogin: 'github-actions[bot]',
      log: () => {},
    },
    openPr: true,
    language: 'en',
    now: Date.parse('2026-04-25T00:00:00Z'),
    env: {},
    model: learnModel(),
  });
  const learnEmitBase = makeFakeClient(learnState);
  const learnRecorder = createActionRecorder({ repo: REPO, target: learnCmdTarget });
  await runLearn({
    options: {
      client: createEmittingClient(learnEmitBase, learnRecorder),
      config,
      number: 7,
      dryRun: false,
      repo: REPO,
      botLogin: 'github-actions[bot]',
      log: () => {},
    },
    openPr: true,
    language: 'en',
    now: Date.parse('2026-04-25T00:00:00Z'),
    env: {},
    model: learnModel(),
  });
  assert.equal(learnEmitBase.writes.length, 0);
  const learnApplyClient = makeFakeClient(learnState);
  await applyActionPlan({
    plan: learnRecorder.toPlan(),
    client: learnApplyClient,
    config,
    repo: REPO,
    target: learnCmdTarget,
    botLogin: 'github-actions[bot]',
    allowRepoWrites: true,
    log: () => {},
  });
  assert.deepEqual(learnApplyClient.writes, learnSingleClient.writes);

  // centinela: learn labeled action parity (runs learn + removes trigger label)
  const learnLabelTarget = {
    kind: 'pr',
    number: 7,
    action: 'labeled',
    eventName: 'pull_request_target',
    eventLabel: config.labels.learn.name,
    actor: { login: 'boss', association: 'OWNER' },
  };
  const labelSingleClient = makeFakeClient(learnState);
  await runLabeledAction(
    {
      client: labelSingleClient,
      config,
      number: 7,
      dryRun: false,
      repo: REPO,
      botLogin: 'github-actions[bot]',
      log: () => {},
    },
    config.labels.learn.name,
    () =>
      runLearn({
        options: {
          client: labelSingleClient,
          config,
          number: 7,
          dryRun: false,
          repo: REPO,
          botLogin: 'github-actions[bot]',
          log: () => {},
        },
        openPr: true,
        language: 'en',
        now: Date.parse('2026-04-25T00:00:00Z'),
        env: {},
        model: learnModel(),
      })
  );
  const labelEmitBase = makeFakeClient(learnState);
  const labelRecorder = createActionRecorder({ repo: REPO, target: learnLabelTarget });
  const labelEmitClient = createEmittingClient(labelEmitBase, labelRecorder);
  await runLabeledAction(
    {
      client: labelEmitClient,
      config,
      number: 7,
      dryRun: false,
      repo: REPO,
      botLogin: 'github-actions[bot]',
      log: () => {},
    },
    config.labels.learn.name,
    () =>
      runLearn({
        options: {
          client: labelEmitClient,
          config,
          number: 7,
          dryRun: false,
          repo: REPO,
          botLogin: 'github-actions[bot]',
          log: () => {},
        },
        openPr: true,
        language: 'en',
        now: Date.parse('2026-04-25T00:00:00Z'),
        env: {},
        model: learnModel(),
      })
  );
  assert.equal(labelEmitBase.writes.length, 0);
  const labelApplyClient = makeFakeClient(learnState);
  await applyActionPlan({
    plan: labelRecorder.toPlan(),
    client: labelApplyClient,
    config,
    repo: REPO,
    target: learnLabelTarget,
    botLogin: 'github-actions[bot]',
    allowRepoWrites: true,
    log: () => {},
  });
  assert.deepEqual(labelApplyClient.writes, labelSingleClient.writes);

  // /centinela resume reflects removed paused label in subsequent pull() read during --emit
  const pausedPr = makePr({ labels: [{ name: config.labels.paused.name }] });
  const resumeUnderlying = makeFakeClient({ pr: pausedPr, permissions: { boss: 'admin' } });
  const resumeTarget = {
    kind: 'pr',
    number: 7,
    action: 'created',
    eventName: 'issue_comment',
    actor: { login: 'boss', association: 'OWNER' },
    command: { name: 'resume', commentId: 77, login: 'boss', association: 'OWNER', bot: false, itemAuthor: 'contributor', language: 'en' },
  };
  const resumeRecorder = createActionRecorder({ repo: REPO, target: resumeTarget });
  const resumeEmitClient = createEmittingClient(resumeUnderlying, resumeRecorder);
  await runCommand({
    command: resumeTarget.command,
    kind: 'pr',
    env: { TYPOS_BIN: '/nonexistent/typos' },
    options: {
      client: resumeEmitClient,
      config,
      number: 7,
      dryRun: false,
      force: false,
      repo: REPO,
      version: 'vtest',
      botLogin: 'github-actions[bot]',
      log: () => {},
    },
  });
  const resumedPrView = await resumeEmitClient.pull(7);
  assert.ok(!resumedPrView.labels.some(l => l.name === config.labels.paused.name));
  assert.ok(resumeRecorder.toPlan().actions.some(a => a.type === 'removeLabel' && a.name === config.labels.paused.name));
  assert.ok(resumeRecorder.toPlan().actions.some(a => a.type === 'upsertComment'));
});

test('CLI flags, fail-fast bot-login check, and empty plan emission for no-op/dry_run runs', async () => {
  // CLI flag validation
  assert.throws(() => parseTarget(['--emit'], {}), /--emit/);
  assert.throws(() => parseTarget(['--emit', '--pr', '1'], {}), /--emit/);
  assert.throws(() => parseTarget(['--apply'], {}), /--apply/);
  assert.throws(() => parseTarget(['--emit', 'a.json', '--apply', 'a.json', '--pr', '1'], {}), /mutually exclusive|cannot be combined/i);
  assert.throws(() => parseTarget(['--emit', 'a.json', '--dry-run', '--pr', '1'], {}), /--dry-run/);
  assert.throws(() => parseTarget(['--apply', 'a.json', '--dry-run', '--pr', '1'], {}), /--dry-run/);

  const tmpDir = mkdtempSync(path.join(tmpdir(), 'centinela-plan-cli-'));
  try {
    const planPath = path.join(tmpDir, 'nested', 'plan.json');
    const eventPath = path.join(tmpDir, 'event.json');

    // workflow_dispatch with dry_run: 'true' IS allowed with --emit
    writeFileSync(eventPath, JSON.stringify({ inputs: { mode: 'lifecycle', dry_run: 'true' } }));
    const parsedDispatch = parseTarget(['--emit', planPath], {
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
    });
    assert.equal(parsedDispatch.emitPath, planPath);
    assert.equal(parsedDispatch.dryRun, true);

    // Fail-fast in main() when CENTINELA_APP_CLIENT_ID is set without valid [bot] CENTINELA_BOT_LOGIN
    await assert.rejects(
      main(['--emit', planPath, '--pr', '7'], {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'tok',
        CENTINELA_APP_CLIENT_ID: '12345',
        CENTINELA_BOT_LOGIN: '',
      }),
      /CENTINELA_BOT_LOGIN.*\[bot\]/i
    );
    await assert.rejects(
      main(['--emit', planPath, '--pr', '7'], {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'tok',
        CENTINELA_APP_CLIENT_ID: '12345',
        CENTINELA_BOT_LOGIN: 'centinela',
      }),
      /CENTINELA_BOT_LOGIN.*\[bot\]/i
    );

    // Irrelevant label event in --emit writes a valid empty plan file (no network writes)
    const cfgPath = path.join(tmpDir, 'centinela.json');
    writeFileSync(cfgPath, '{}');
    writeFileSync(
      eventPath,
      JSON.stringify({
        action: 'labeled',
        label: { name: 'unrelated-label' },
        pull_request: { number: 7, base: { sha: BASE_SHA }, head: { sha: SHA_A } },
      })
    );
    const logs = [];
    await main(
      ['--emit', planPath, '--config', cfgPath],
      {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'tok',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_EVENT_NAME: 'pull_request_target',
      },
      msg => logs.push(msg)
    );
    const emitted = JSON.parse(readFileSync(planPath, 'utf8'));
    assert.equal(emitted.schema, 1);
    assert.deepEqual(emitted.actions, []);
    assert.deepEqual(emitted.runEvents, []);

    // Applying an oversized raw plan file rejects before JSON.parse
    const bigPath = path.join(tmpDir, 'huge.json');
    writeFileSync(bigPath, ' '.repeat(1_200_000));
    await assert.rejects(
      main(['--apply', bigPath, '--config', cfgPath, '--pr', '7'], {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'tok',
      }),
      /size|bytes|too large/i
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('workflow and action.yml privilege separation audit across reusable, example, and centinela init outputs', () => {
  const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const actionYml = read('action.yml');
  const reusableYml = read('.github/workflows/reusable-centinela.yml');
  const exampleYml = read('examples/centinela.yml');

  // action.yml inputs and guards
  assert.match(actionYml, /^ {2}mode:$/m);
  assert.match(actionYml, /^ {2}plan-file:$/m);
  assert.match(actionYml, /^ {2}bot-login:$/m);
  assert.match(actionYml, /if: \$\{\{ inputs\.mode != 'apply' && inputs\.anthropic-federation-rule-id != '' \}\}/);
  assert.match(actionYml, /if: \$\{\{ inputs\.mode != 'apply' && inputs\.typos == 'true' \}\}/);
  assert.match(actionYml, /if: \$\{\{ inputs\.mode != 'apply' && inputs\.ast-grep == 'true' \}\}/);
  assert.match(actionYml, /if: \$\{\{ inputs\.mode != 'emit' && inputs\.app-client-id != '' \}\}/);
  for (const secret of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GITHUB_MODELS_TOKEN',
  ]) {
    assert.match(actionYml, new RegExp(`${secret}: \\$\\{\\{ inputs\\.mode != 'apply' && inputs\\.`));
  }

  // reusable-centinela.yml split-jobs input
  assert.match(reusableYml, /^ {6}split-jobs:\n(?: {8}.+\n)*? {8}type: boolean\n {8}default: false$/m);
  assert.match(reusableYml, /^ {6}bot-login:\n(?: {8}.+\n)*? {8}type: string\n {8}default: ''$/m);

  // Split workflows helper audit
  const parseJobs = yml => {
    const jobsSection = yml.split(/^jobs:\n/m)[1] ?? '';
    return jobsSection
      .split(/(?=^ {2}[a-z0-9_-]+:\n)/m)
      .filter(Boolean)
      .map(block => ({ name: block.match(/^ {2}([a-z0-9_-]+):/)?.[1], block }));
  };

  const ghModelsSplit = scaffoldForRepo({ dir: '.', provider: 'github-models' }).workflow;
  const ghModelsSingle = scaffoldForRepo({ dir: '.', provider: 'github-models', singleJob: true }).workflow;
  const reusableDefault = scaffoldForRepo({ dir: '.', provider: 'anthropic' }).workflow;
  const reusableSingle = scaffoldForRepo({ dir: '.', provider: 'anthropic', singleJob: true }).workflow;

  assert.match(reusableDefault, /split-jobs: true/);
  assert.doesNotMatch(reusableSingle, /split-jobs: true/);
  assert.equal(parseJobs(ghModelsSingle).length, 1);
  assert.equal(parseJobs(ghModelsSplit).length, 2);

  for (const [label, yml] of [
    ['reusable', reusableYml],
    ['example', exampleYml],
    ['github-models-split', ghModelsSplit],
  ]) {
    const jobs = parseJobs(yml);
    const emitJobs = jobs.filter(j => /mode:\s*emit\b/.test(j.block));
    const applyJobs = jobs.filter(j => /mode:\s*apply\b/.test(j.block));
    assert.ok(emitJobs.length >= 1, `${label}: must have emit job(s)`);
    assert.equal(applyJobs.length, emitJobs.length, `${label}: emit and apply jobs must be paired`);

    for (const job of emitJobs) {
      assert.doesNotMatch(
        job.block,
        /^\s+(contents|issues|pull-requests|statuses):\s*write\b/m,
        `${label}/${job.name}: emit job must have read-only repo permissions`
      );
      assert.doesNotMatch(job.block, /app-private-key:/, `${label}/${job.name}: emit job must not receive app-private-key`);
      assert.doesNotMatch(job.block, /cloud-url:/, `${label}/${job.name}: emit job must not receive cloud-url`);
      assert.doesNotMatch(job.block, /run-events-file:/, `${label}/${job.name}: emit job must not receive run-events-file`);
      assert.doesNotMatch(job.block, /outputs:\n {6}plan-artifact:/, `${label}/${job.name}: must not expose untrusted outputs.plan-artifact`);
      assert.match(
        job.block,
        /uses: actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9/,
        `${label}/${job.name}: must pin upload-artifact by SHA`
      );
      assert.match(
        job.block,
        /name:\s*centinela(?:-lifecycle)?-plan-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/,
        `${label}/${job.name}: must upload deterministic artifact name`
      );
    }

    for (const job of applyJobs) {
      assert.doesNotMatch(
        job.block,
        /(anthropic-api-key|openai-api-key|gemini-api-key|github-models-token|anthropic-federation-rule-id|models:\s*read)/,
        `${label}/${job.name}: apply job must not receive AI secrets or models: read`
      );
      assert.match(job.block, /cancel-in-progress:\s*false/, `${label}/${job.name}: apply job must not cancel in-progress`);
      assert.match(job.block, /queue:\s*max/, `${label}/${job.name}: apply job must queue`);
      assert.match(
        job.block,
        /uses: actions\/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333/,
        `${label}/${job.name}: must pin download-artifact by SHA`
      );
      assert.doesNotMatch(
        job.block,
        /needs\.[a-z0-9_-]+\.outputs\.plan-artifact/,
        `${label}/${job.name}: must not trust needs.<job>.outputs.plan-artifact`
      );
      assert.match(
        job.block,
        /name:\s*centinela(?:-lifecycle)?-plan-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/,
        `${label}/${job.name}: must download deterministic artifact name`
      );
      assert.match(
        job.block,
        /path:\s*\$\{\{\s*runner\.temp\s*\}\}\/centinela-plan\b/,
        `${label}/${job.name}: must download action plan into runner.temp`
      );
      assert.match(
        job.block,
        /plan-file:\s*\$\{\{\s*runner\.temp\s*\}\}\/centinela-plan\/centinela-plan\.json\b/,
        `${label}/${job.name}: must read action plan from runner.temp`
      );
    }
  }

  // centinela doctor passes on every workflow generated by centinela init
  for (const opts of [
    { provider: 'anthropic' },
    { provider: 'anthropic', singleJob: true },
    { provider: 'github-models' },
    { provider: 'github-models', singleJob: true },
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'centinela-doctor-split-'));
    try {
      const cliArgs = ['--dir', dir, '--provider', opts.provider, '--write', ...(opts.singleJob ? ['--single-job'] : [])];
      runInitCli(cliArgs, () => {});
      const report = diagnoseRepo({ dir, offline: true, env: { PATH: process.env.PATH } });
      const wfCheck = report.checks.find(c => c.name === 'workflow');
      assert.equal(wfCheck?.status, 'ok', `doctor workflow check for ${JSON.stringify(opts)}: ${wfCheck?.detail}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Execute action.yml Review step bash validation directly for emit/apply bot-login fail-fast
  const reviewScript = actionYml
    .slice(actionYml.indexOf('run: |', actionYml.indexOf('- name: Review')) + 'run: |'.length)
    .split('\n')
    .map(line => line.replace(/^ {8}/, ''))
    .join('\n')
    .replace(
      'node "$GITHUB_ACTION_PATH/src/centinela.mjs" "${args[@]}"',
      'printf "%s|%s\\n" "$CENTINELA_BOT_LOGIN" "${args[*]}"'
    );
  const runActionBash = extraEnv =>
    spawnSync('bash', ['-e', '-c', reviewScript], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...extraEnv },
    });

  // emit + app-client-id without bot-login fails fast
  const missingBot = runActionBash({
    CENTINELA_MODE: 'emit',
    CENTINELA_PLAN_FILE: 'plan.json',
    CENTINELA_APP_CLIENT_ID: 'Iv1.abc',
    CENTINELA_BOT_LOGIN_INPUT: '',
  });
  assert.notEqual(missingBot.status, 0);
  assert.match(missingBot.stdout + missingBot.stderr, /\[bot\]/);

  // emit + app-client-id with valid [bot] succeeds
  const validEmit = runActionBash({
    CENTINELA_MODE: 'emit',
    CENTINELA_PLAN_FILE: 'plan.json',
    CENTINELA_APP_CLIENT_ID: 'Iv1.abc',
    CENTINELA_BOT_LOGIN_INPUT: 'centinela[bot]',
  });
  assert.equal(validEmit.status, 0);
  assert.equal(validEmit.stdout.trim(), 'centinela[bot]|--emit plan.json');

  // apply + mismatched bot-login vs minted app-slug fails fast
  const mismatchApply = runActionBash({
    CENTINELA_MODE: 'apply',
    CENTINELA_PLAN_FILE: 'plan.json',
    CENTINELA_APP_SLUG: 'centinela',
    CENTINELA_BOT_LOGIN_INPUT: 'other[bot]',
  });
  assert.notEqual(mismatchApply.status, 0);
  assert.match(mismatchApply.stdout + mismatchApply.stderr, /does not match/);

  // apply + case-insensitive match + allow-learning-prs passes --allow-repo-writes
  const validApply = runActionBash({
    CENTINELA_MODE: 'apply',
    CENTINELA_PLAN_FILE: 'plan.json',
    CENTINELA_APP_SLUG: 'centinela',
    CENTINELA_BOT_LOGIN_INPUT: 'Centinela[bot]',
    CENTINELA_ALLOW_LEARNING_PRS: 'true',
  });
  assert.equal(validApply.status, 0);
  assert.equal(validApply.stdout.trim(), 'centinela[bot]|--apply plan.json --allow-repo-writes');
});

function assertValidYaml(label, content) {
  const cleanEnv = { PATH: process.env.PATH };
  let res = spawnSync(
    'ruby',
    ['-ryaml', '-e', 'doc = YAML.safe_load(STDIN.read); raise "empty" unless doc.is_a?(Hash)'],
    { input: content, encoding: 'utf8', env: cleanEnv }
  );
  if (res.error?.code === 'ENOENT') {
    res = spawnSync(
      'python3',
      ['-c', 'import sys, yaml; doc = yaml.safe_load(sys.stdin.read()); assert isinstance(doc, dict)'],
      { input: content, encoding: 'utf8', env: cleanEnv }
    );
  }
  assert.equal(res.status, 0, `${label} failed YAML parse:\n${res.stderr || res.stdout || res.error}`);
}

test('YAML syntax validation for reusable workflow, example, action.yml, and scaffoldForRepo outputs', () => {
  const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  assertValidYaml('.github/workflows/reusable-centinela.yml', read('.github/workflows/reusable-centinela.yml'));
  assertValidYaml('examples/centinela.yml', read('examples/centinela.yml'));
  assertValidYaml('action.yml', read('action.yml'));
  assertValidYaml('scaffold github-models split', scaffoldForRepo({ dir: '.', provider: 'github-models' }).workflow);
  assertValidYaml('scaffold github-models single', scaffoldForRepo({ dir: '.', provider: 'github-models', singleJob: true }).workflow);
  assertValidYaml('scaffold anthropic split', scaffoldForRepo({ dir: '.', provider: 'anthropic' }).workflow);
  assertValidYaml('scaffold anthropic single', scaffoldForRepo({ dir: '.', provider: 'anthropic', singleJob: true }).workflow);
});

test('setStatus, close, react, and lifecycle repo-write security boundaries', async () => {
  const config = resolveConfig({
    learnings: { shared: 'acme/memory/learnings@main' },
  });
  const prTarget = { kind: 'pr', number: 7, action: 'opened', eventName: 'pull_request_target' };
  const issueTarget = { kind: 'issue', number: 12, action: 'opened', eventName: 'issues' };
  const learnTarget = { kind: 'learn', number: null, action: null, eventName: 'workflow_dispatch' };
  const lifecycleTarget = { kind: 'lifecycle', number: null, action: null, eventName: 'schedule' };

  // setStatus rejects issue/learn targets, missing/null expectedHeadSha, mismatched sha, and stale/non-PR live targets
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: issueTarget,
          actions: [{ type: 'setStatus', number: 12, sha: SHA_A, state: 'success', description: 'ok', expectedHeadSha: SHA_A }],
        }),
        { config, repo: REPO, target: issueTarget }
      ),
    /setStatus|issue|pr/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: learnTarget,
          actions: [{ type: 'setStatus', number: 7, sha: SHA_A, state: 'success', description: 'ok', expectedHeadSha: SHA_A }],
        }),
        { config, repo: REPO, target: learnTarget }
      ),
    /setStatus|learn|pr/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          actions: [{ type: 'setStatus', number: 7, sha: SHA_A, state: 'success', description: 'ok' }],
        }),
        { config, repo: REPO, target: prTarget }
      ),
    /expectedHeadSha/i
  );
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          actions: [{ type: 'setStatus', number: 7, sha: SHA_A, state: 'success', description: 'ok', expectedHeadSha: null }],
        }),
        { config, repo: REPO, target: prTarget }
      ),
    /expectedHeadSha/i
  );
  // Phase 1 verifies live PR head SHA on setStatus (lifecycle targeting non-PR or mismatched SHA skips with 0 writes)
  const clientWrongHead = makeFakeClient({
    pulls: { 7: makePr({ number: 7, head: { sha: SHA_B, ref: 'fix', repo: { full_name: REPO } } }) },
  });
  await applyActionPlan({
    plan: makePlan({
      target: lifecycleTarget,
      actions: [
        { type: 'setStatus', number: 7, sha: SHA_A, state: 'success', description: 'forged', expectedHeadSha: SHA_A },
        { type: 'setStatus', number: 99, sha: SHA_A, state: 'success', description: 'not a pr', expectedHeadSha: SHA_A },
      ],
    }),
    client: clientWrongHead,
    config,
    repo: REPO,
    target: lifecycleTarget,
    botLogin: 'github-actions[bot]',
    log: () => {},
  });
  assert.equal(clientWrongHead.writes.length, 0);

  // close(reason: 'completed') rejects pr targets and live PR items when pull: false
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          target: prTarget,
          actions: [{ type: 'close', number: 7, pull: false, reason: 'completed', fixedByPr: 42 }],
        }),
        { config, repo: REPO, target: prTarget }
      ),
    /pull|completed|pr/i
  );
  const clientSpoofedPrClose = makeFakeClient({
    pulls: { 42: makePr({ number: 42, merged: true, merged_at: '2026-01-01T00:00:00Z' }) },
    issues: { 7: makeIssue({ number: 7, pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/7' } }) },
  });
  await assert.rejects(
    applyActionPlan({
      plan: makePlan({
        target: lifecycleTarget,
        actions: [
          { type: 'ensureLabel', name: 'size/S', color: '0e8a16' },
          { type: 'close', number: 7, pull: false, reason: 'completed', fixedByPr: 42 },
        ],
      }),
      client: clientSpoofedPrClose,
      config,
      repo: REPO,
      target: lifecycleTarget,
      botLogin: 'github-actions[bot]',
      log: () => {},
    }),
    /pull request|issue/i
  );
  assert.equal(clientSpoofedPrClose.writes.length, 0);

  // Also rejects not_planned close with pull: false when live item is a PR
  const clientSpoofedStaleClose = makeFakeClient({
    issues: { 7: makeIssue({ number: 7, pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/7' } }) },
  });
  await assert.rejects(
    applyActionPlan({
      plan: makePlan({
        target: lifecycleTarget,
        actions: [{ type: 'close', number: 7, pull: false, reason: 'not_planned', fixedByPr: null }],
      }),
      client: clientSpoofedStaleClose,
      config: resolveConfig({ lifecycle: { closeAfterDays: 14 } }),
      repo: REPO,
      target: lifecycleTarget,
      botLogin: 'github-actions[bot]',
      log: () => {},
    }),
    /pull request|issue/i
  );
  assert.equal(clientSpoofedStaleClose.writes.length, 0);

  // react rejected outside issue_comment and without matching command.commentId
  for (const badTarget of [
    prTarget,
    issueTarget,
    lifecycleTarget,
    learnTarget,
    { kind: 'pr', number: 7, action: 'created', eventName: 'pull_request_review_comment', conversation: { comment: { id: 55 } } },
    { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment', conversation: { comment: { id: 55 } } },
  ]) {
    assert.throws(
      () =>
        validateActionPlan(
          makePlan({
            target: { kind: badTarget.kind, number: badTarget.number, action: badTarget.action, eventName: badTarget.eventName },
            actions: [{ type: 'react', commentId: 55, content: '+1' }],
          }),
          { config, repo: REPO, target: badTarget }
        ),
      /react|issue_comment|commentId/i,
      `react should reject on ${badTarget.eventName}`
    );
  }
  assert.doesNotThrow(() =>
    validateActionPlan(
      makePlan({
        target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment' },
        actions: [{ type: 'react', commentId: 55, content: '+1' }],
      }),
      {
        config,
        repo: REPO,
        target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment', command: { name: 'review', commentId: 55 } },
      }
    )
  );

  // repo writes gated on learnings.enabled !== false and (for lifecycle) learnings.weeklyPr === true
  const repoWriteActions = [
    { type: 'ensureBranch', targetRepo: REPO, branch: 'chore/centinela-learnings', from: 'main' },
    {
      type: 'upsertRepoFile',
      targetRepo: REPO,
      filePath: '.github/centinela/learnings.json',
      content: '{}',
      branch: 'chore/centinela-learnings',
      message: 'chore(centinela): update local learned rules',
    },
    {
      type: 'openOrUpdatePull',
      targetRepo: REPO,
      head: 'chore/centinela-learnings',
      base: 'main',
      title: 'chore(centinela): update learned rules',
      body: 'summary',
    },
  ];
  for (const action of repoWriteActions) {
    assert.throws(
      () =>
        validateActionPlan(makePlan({ target: learnTarget, actions: [action] }), {
          config: resolveConfig({ learnings: { enabled: false } }),
          repo: REPO,
          target: learnTarget,
          allowRepoWrites: true,
        }),
      /learnings\.enabled/i
    );
    assert.throws(
      () =>
        validateActionPlan(makePlan({ target: lifecycleTarget, actions: [action] }), {
          config: resolveConfig({}),
          repo: REPO,
          target: lifecycleTarget,
          allowRepoWrites: true,
        }),
      /weeklyPr/i
    );
    assert.doesNotThrow(() =>
      validateActionPlan(makePlan({ target: lifecycleTarget, actions: [action] }), {
        config: resolveConfig({ learnings: { weeklyPr: true } }),
        repo: REPO,
        target: lifecycleTarget,
        allowRepoWrites: true,
      })
    );
  }
});

test('maintainer-thread resolution gate enforces /centinela resolve on issue_comment and triggering thread on pull_request_review_comment, plus GraphQL __typename', async () => {
  const config = resolveConfig({});
  const threadA = {
    id: 'PRRT_maint_A',
    isResolved: false,
    comments: {
      nodes: [
        {
          databaseId: 401,
          author: { __typename: 'Bot', login: 'centinela' },
          body: '**For a maintainer** (`security`) — SQL risk\n\n<!-- centinela-ai-finding fp=11223344 sev=maintainer -->',
        },
        {
          databaseId: 402,
          author: { __typename: 'User', login: 'boss' },
          body: '@centinela this is intentional',
        },
      ],
    },
  };
  const threadB = {
    id: 'PRRT_maint_B',
    isResolved: false,
    comments: {
      nodes: [
        {
          databaseId: 501,
          author: { __typename: 'Bot', login: 'centinela' },
          body: '**For a maintainer** (`auth`) — Auth bypass\n\n<!-- centinela-ai-finding fp=55667788 sev=maintainer -->',
        },
      ],
    },
  };

  // issue_comment /centinela help by verified maintainer CANNOT resolve maintainer thread
  const clientHelp = makeFakeClient({
    reviewThreadsByNum: { 7: [threadA] },
    permissions: { boss: 'maintain' },
  });
  await assert.rejects(
    applyActionPlan({
      plan: makePlan({
        target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment' },
        actions: [{ type: 'resolveReviewThread', number: 7, threadId: 'PRRT_maint_A' }],
      }),
      client: clientHelp,
      config,
      repo: REPO,
      target: {
        kind: 'pr',
        number: 7,
        action: 'created',
        eventName: 'issue_comment',
        actor: { login: 'boss', association: 'MEMBER' },
        command: { name: 'help', commentId: 70 },
      },
      botLogin: 'centinela[bot]',
      log: () => {},
    }),
    /resolve|maintainer/i
  );
  assert.equal(clientHelp.writes.length, 0);

  // issue_comment /centinela resolve by verified maintainer CAN resolve maintainer thread
  const clientResolve = makeFakeClient({
    reviewThreadsByNum: { 7: [threadA] },
    permissions: { boss: 'maintain' },
  });
  await applyActionPlan({
    plan: makePlan({
      target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment' },
      actions: [{ type: 'resolveReviewThread', number: 7, threadId: 'PRRT_maint_A' }],
    }),
    client: clientResolve,
    config,
    repo: REPO,
    target: {
      kind: 'pr',
      number: 7,
      action: 'created',
      eventName: 'issue_comment',
      actor: { login: 'boss', association: 'MEMBER' },
      command: { name: 'resolve', commentId: 71 },
    },
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  assert.deepEqual(clientResolve.writes, [['resolveReviewThread', 'PRRT_maint_A']]);

  // pull_request_review_comment by verified maintainer on threadA CAN resolve threadA
  const reviewCommentTargetOnA = {
    kind: 'pr',
    number: 7,
    action: 'created',
    eventName: 'pull_request_review_comment',
    actor: { login: 'boss', association: 'MEMBER' },
    conversation: {
      isReviewComment: true,
      comment: { id: 402, in_reply_to_id: 401, user: { login: 'boss', type: 'User' }, author_association: 'MEMBER', body: '@centinela intentional' },
      inReplyToId: 401,
    },
  };
  const clientMatchThread = makeFakeClient({
    reviewThreadsByNum: { 7: [threadA, threadB] },
    permissions: { boss: 'maintain' },
  });
  await applyActionPlan({
    plan: makePlan({
      target: { kind: 'pr', number: 7, action: 'created', eventName: 'pull_request_review_comment' },
      actions: [{ type: 'resolveReviewThreadForComment', number: 7, commentId: 401 }],
    }),
    client: clientMatchThread,
    config,
    repo: REPO,
    target: reviewCommentTargetOnA,
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  assert.deepEqual(clientMatchThread.writes, [['resolveReviewThreadForComment', 7, 401]]);

  // pull_request_review_comment on threadA CANNOT resolve unrelated maintainer threadB
  const clientOtherThread = makeFakeClient({
    reviewThreadsByNum: { 7: [threadA, threadB] },
    permissions: { boss: 'maintain' },
  });
  await assert.rejects(
    applyActionPlan({
      plan: makePlan({
        target: { kind: 'pr', number: 7, action: 'created', eventName: 'pull_request_review_comment' },
        actions: [{ type: 'resolveReviewThread', number: 7, threadId: 'PRRT_maint_B' }],
      }),
      client: clientOtherThread,
      config,
      repo: REPO,
      target: reviewCommentTargetOnA,
      botLogin: 'centinela[bot]',
      log: () => {},
    }),
    /maintainer|thread/i
  );
  assert.equal(clientOtherThread.writes.length, 0);

  // GraphQL author.__typename handling
  // 1) botLogin: null accepts GraphQL Bot without [bot] suffix
  const graphqlBotThread = {
    id: 'PRRT_gql_bot',
    isResolved: false,
    comments: {
      nodes: [
        {
          databaseId: 601,
          author: { __typename: 'Bot', login: 'github-actions' },
          body: '<!-- centinela-ai-finding fp=abcdef01 sev=suggestion -->\nnit',
        },
      ],
    },
  };
  const clientNullBot = makeFakeClient({ reviewThreadsByNum: { 7: [graphqlBotThread] } });
  await applyActionPlan({
    plan: makePlan({ actions: [{ type: 'resolveReviewThread', number: 7, threadId: 'PRRT_gql_bot' }] }),
    client: clientNullBot,
    config,
    repo: REPO,
    target: { kind: 'pr', number: 7, action: 'synchronize', eventName: 'pull_request_target' },
    botLogin: null,
    log: () => {},
  });
  assert.deepEqual(clientNullBot.writes, [['resolveReviewThread', 'PRRT_gql_bot']]);

  // 2) Human user with same bare login as bot (__typename: 'User') is rejected
  const spoofedUserThread = {
    id: 'PRRT_user_spoof',
    isResolved: false,
    comments: {
      nodes: [
        {
          databaseId: 602,
          author: { __typename: 'User', login: 'centinela' },
          body: '<!-- centinela-ai-finding fp=abcdef02 sev=suggestion -->\nnit',
        },
      ],
    },
  };
  const clientUserSpoof = makeFakeClient({ reviewThreadsByNum: { 7: [spoofedUserThread] } });
  await assert.rejects(
    applyActionPlan({
      plan: makePlan({ actions: [{ type: 'resolveReviewThread', number: 7, threadId: 'PRRT_user_spoof' }] }),
      client: clientUserSpoof,
      config,
      repo: REPO,
      target: { kind: 'pr', number: 7, action: 'synchronize', eventName: 'pull_request_target' },
      botLogin: 'centinela[bot]',
      log: () => {},
    }),
    /ownership|bot/i
  );
  assert.equal(clientUserSpoof.writes.length, 0);

  // 3) src/lib/github.mjs reviewThreads GraphQL query includes __typename and databaseId
  let capturedQuery = '';
  const ghClient = createClient({
    token: 'tok',
    repo: REPO,
    fetchImpl: async (_url, opts) => {
      capturedQuery = JSON.parse(opts.body).query;
      return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await ghClient.reviewThreads(7);
  assert.match(capturedQuery, /databaseId/);
  assert.match(capturedQuery, /author\s*\{\s*__typename\s+login\s*\}/);
});

test('--apply respects workflow_dispatch dry_run: true and rejects symlinks/directories before reading', async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'centinela-apply-guard-'));
  try {
    const planPath = path.join(tmpDir, 'plan.json');
    const eventPath = path.join(tmpDir, 'dispatch.json');
    const cfgPath = path.join(tmpDir, 'centinela.json');
    writeFileSync(cfgPath, '{}');
    writeFileSync(
      planPath,
      JSON.stringify(
        makePlan({
          target: { kind: 'lifecycle', number: null, action: null, eventName: 'workflow_dispatch' },
          actions: [{ type: 'ensureLabel', name: 'size/S', color: '0e8a16' }],
        })
      )
    );
    writeFileSync(eventPath, JSON.stringify({ inputs: { mode: 'lifecycle', dry_run: 'true' } }));

    // workflow_dispatch dry_run: true skips execution in --apply (isolated env, no ambient GITHUB_*)
    const logs = [];
    const res = await main(
      ['--apply', planPath, '--config', cfgPath],
      {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'tok',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_EVENT_NAME: 'workflow_dispatch',
      },
      msg => logs.push(msg)
    );
    assert.equal(res.executed, 0);
    assert.equal(res.dryRun, true);
    assert.ok(logs.some(l => /dry-run/i.test(l)));

    // Symlink rejected before reading
    const linkPath = path.join(tmpDir, 'plan-link.json');
    symlinkSync(planPath, linkPath);
    await assert.rejects(
      main(['--apply', linkPath, '--config', cfgPath, '--pr', '7'], {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'tok',
      }),
      /regular file/i
    );

    // Directory rejected before reading
    await assert.rejects(
      main(['--apply', tmpDir, '--config', cfgPath, '--pr', '7'], {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'tok',
      }),
      /regular file/i
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('zero-call automatic AI error updates run timestamps without marking monthly spend partial (+)', async () => {
  const config = resolveConfig({});
  const target = { kind: 'pr', number: 7, action: 'synchronize', eventName: 'pull_request_target' };
  const now1 = Date.UTC(2026, 4, 10, 12, 0, 0);
  const now2 = Date.UTC(2026, 4, 10, 12, 5, 0);
  const cost1 = addAiCost(null, { now: now1, usd: 0.05 });

  // Missing hasModelCalls rejected by validator
  assert.throws(
    () =>
      validateActionPlan(
        makePlan({
          actions: [
            {
              type: 'upsertComment',
              number: 7,
              markerKind: 'ai',
              existingCommentId: null,
              body: `${AI_MARKER} head=${SHA_A} -->\nbody`,
              aiMeta: { runCostUsd: null, finishedAt: now2, automatic: true },
            },
          ],
        }),
        { config, repo: REPO, target }
      ),
    /hasModelCalls/i
  );

  // Zero-call error preserves existing exact monthly spend without partial '+'
  const existingComment = {
    id: 500,
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: `${AI_MARKER} head=${SHA_A} -->\n<!-- centinela-ai-runs ${now1} -->\n<!-- centinela-ai-costs ${cost1.month}:${cost1.usd.toFixed(6)} -->\nPrevious review`,
  };
  const client = makeFakeClient({ botLogin: 'centinela[bot]', commentsByNum: { 7: [existingComment] } });
  await applyActionPlan({
    plan: makePlan({
      actions: [
        {
          type: 'upsertComment',
          number: 7,
          markerKind: 'ai',
          existingCommentId: 500,
          body: `${AI_MARKER} head=${SHA_B} -->\n<!-- centinela-ai-runs ${now1},${now2} -->\n<!-- centinela-ai-costs ${cost1.month}:${cost1.usd.toFixed(6)} -->\nError before call`,
          aiMeta: { runCostUsd: null, finishedAt: now2, automatic: true, hasModelCalls: false },
        },
      ],
    }),
    client,
    config,
    repo: REPO,
    target,
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  const live = client.commentsByNum.get(7)[0];
  assert.deepEqual(readAiRunTimestamps(live.body), [now1, now2]);
  assert.equal(readAiCost(live.body)?.usd, 0.05);
  assert.equal(readAiCost(live.body)?.partial, false);

  // Paid call with unknown model price (hasModelCalls: true, runCostUsd: null) DOES mark partial '+'
  const clientPaidUnknown = makeFakeClient({ botLogin: 'centinela[bot]', commentsByNum: { 7: [{ ...existingComment }] } });
  await applyActionPlan({
    plan: makePlan({
      actions: [
        {
          type: 'upsertComment',
          number: 7,
          markerKind: 'ai',
          existingCommentId: 500,
          body: `${AI_MARKER} head=${SHA_B} -->\n<!-- centinela-ai-runs ${now1},${now2} -->\n<!-- centinela-ai-costs ${cost1.month}:${cost1.usd.toFixed(6)}+ -->\nPaid unknown price`,
          aiMeta: { runCostUsd: null, finishedAt: now2, automatic: true, hasModelCalls: true },
        },
      ],
    }),
    client: clientPaidUnknown,
    config,
    repo: REPO,
    target,
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  const livePartial = clientPaidUnknown.commentsByNum.get(7)[0];
  assert.equal(readAiCost(livePartial.body)?.partial, true);
});

test('runConversation on human-authored review thread does not emit resolveReviewThreadForComment', async () => {
  const config = resolveConfig({});
  const target = {
    kind: 'pr',
    number: 7,
    action: 'created',
    eventName: 'pull_request_review_comment',
    actor: { login: 'boss', association: 'MEMBER' },
    conversation: {
      isReviewComment: true,
      inReplyToId: 700,
      comment: {
        id: 701,
        in_reply_to_id: 700,
        user: { login: 'boss', type: 'User' },
        author_association: 'MEMBER',
        body: '@centinela does this look okay to ignore?',
      },
      language: 'en',
    },
  };
  const humanReviewComments = [
    { id: 700, user: { login: 'alice', type: 'User' }, path: 'src/app.js', line: 10, body: 'Human review note' },
    target.conversation.comment,
  ];
  const baseClient = makeFakeClient({
    reviewCommentsByNum: { 7: humanReviewComments },
    permissions: { boss: 'maintain' },
  });
  const recorder = createActionRecorder({ repo: REPO, target });
  const emitClient = createEmittingClient(baseClient, recorder);
  const model = {
    messages: {
      create: async () => ({
        content: [{ type: 'text', text: JSON.stringify({ reply: 'Looks fine to keep as-is.', outcome: 'dismissed', learningCandidate: '' }) }],
      }),
    },
  };

  await runConversation({
    options: { client: emitClient, config, number: 7, dryRun: false, botLogin: 'centinela[bot]', log: () => {} },
    conversation: target.conversation,
    model,
  });

  const plan = recorder.toPlan();
  assert.equal(plan.actions.filter(a => a.type === 'resolveReviewThreadForComment').length, 0);
  assert.equal(plan.actions.filter(a => a.type === 'replyToReviewComment').length, 1);

  const applyClient = makeFakeClient({
    reviewCommentsByNum: { 7: humanReviewComments },
    permissions: { boss: 'maintain' },
  });
  await applyActionPlan({
    plan,
    client: applyClient,
    config,
    repo: REPO,
    target,
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  assert.equal(applyClient.writes.length, 1);
  assert.equal(applyClient.writes[0][0], 'replyToReviewComment');
  assert.equal(applyClient.writes[0][2], 700);
  assert.match(applyClient.writes[0][3], /Looks fine to keep as-is/);
});

test('/centinela learn command reply parity between single mode and emit+apply', async () => {
  const config = resolveConfig({ learnings: { enabled: true } });
  const now = Date.now();
  const recentIso = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
  const learnState = {
    permissions: { boss: 'maintain' },
    closedPulls: [
      {
        number: 30,
        merged_at: recentIso,
        title: 'fix: handle null response in parser',
        body: 'Fixes regression after #25',
        head: { sha: SHA_A },
        base: { sha: BASE_SHA },
        user: { login: 'boss', type: 'User' },
      },
    ],
    repoReviewComments: [
      {
        id: 801,
        pull_request_url: 'https://api.github.com/repos/acme/widgets/pulls/30',
        user: { login: 'boss', type: 'User' },
        author_association: 'MEMBER',
        path: 'src/app.js',
        body: 'Always guard JSON.parse with try/catch in src/app.js.',
        created_at: recentIso,
        updated_at: recentIso,
      },
      {
        id: 802,
        pull_request_url: 'https://api.github.com/repos/acme/widgets/pulls/31',
        user: { login: 'boss', type: 'User' },
        author_association: 'MEMBER',
        path: 'src/app.js',
        body: 'Always guard JSON.parse with try/catch in src/app.js.',
        created_at: recentIso,
        updated_at: recentIso,
      },
    ],
    reviews: [],
    repoIssueComments: [],
  };
  const learnCmd = {
    name: 'learn',
    commentId: 99,
    login: 'boss',
    association: 'MEMBER',
    bot: false,
    itemAuthor: 'contributor',
    language: 'en',
  };
  const learnCmdTarget = {
    kind: 'pr',
    number: 7,
    action: 'created',
    eventName: 'issue_comment',
    actor: { login: 'boss', association: 'MEMBER' },
    command: learnCmd,
  };

  // Direct unit test on applyActionPlan learnReply interpolation (local PR + proposals omitted vs fallback when local PR fails)
  const sampleLearnData = {
    addedLocal: [{ id: 'rule-1', rule: 'Guard JSON.parse' }],
    addedShared: [],
    retirements: [],
    regressions: [{ fixPr: 30, title: 'fix: parser crash', files: ['src/app.js'], summary: 'null guard' }],
    astGrepProposals: [],
    pathInstructionProposals: [],
  };
  const expectedWithLocalPr = renderLearnCommandReply(sampleLearnData, {
    repo: REPO,
    language: 'en',
    formality: 'usted',
    localPrUrl: `https://github.com/${REPO}/pull/99`,
    sharedPrUrl: null,
  });
  assert.match(expectedWithLocalPr, /https:\/\/github\.com\/acme\/widgets\/pull\/99/);
  assert.doesNotMatch(expectedWithLocalPr, /fix: parser crash/);

  // Single vs emit+apply end-to-end parity via runCommand('/centinela learn')
  const singleClient = makeFakeClient(learnState);
  await runCommand({
    command: learnCmd,
    kind: 'pr',
    options: {
      client: singleClient,
      config,
      number: 7,
      dryRun: false,
      repo: REPO,
      botLogin: 'github-actions[bot]',
      log: () => {},
    },
    env: {},
  });

  const emitBase = makeFakeClient(learnState);
  const recorder = createActionRecorder({ repo: REPO, target: learnCmdTarget });
  const emitClient = createEmittingClient(emitBase, recorder);
  await runCommand({
    command: learnCmd,
    kind: 'pr',
    options: {
      client: emitClient,
      config,
      number: 7,
      dryRun: false,
      repo: REPO,
      botLogin: 'github-actions[bot]',
      log: () => {},
    },
    env: {},
  });

  const applyClient = makeFakeClient(learnState);
  await applyActionPlan({
    plan: recorder.toPlan(),
    client: applyClient,
    config,
    repo: REPO,
    target: learnCmdTarget,
    botLogin: 'github-actions[bot]',
    allowRepoWrites: true,
    log: () => {},
  });

  const singleComment = singleClient.writes.find(w => w[0] === 'comment')?.[2];
  const applyComment = applyClient.writes.find(w => w[0] === 'comment')?.[2];
  assert.ok(singleComment, 'single mode should post learn reply');
  assert.equal(applyComment, singleComment, 'emit+apply learn reply must match single mode byte-for-byte');
  assert.match(applyComment, /https:\/\/github\.com\/acme\/widgets\/pull\/99/);
  assert.doesNotMatch(applyComment, /### Post-merge regressions analyzed/);

  // Fallback: when local repo write fails but shared hub PR succeeds, reply includes shared URL + proposals fallback
  const sharedConfig = resolveConfig({ learnings: { enabled: true, shared: 'acme/memory/learnings@main' } });
  const partialFailClient = makeFakeClient({
    permissions: { boss: 'maintain' },
    ensureBranchError: null,
  });
  const origEnsureBranch = partialFailClient.ensureBranch;
  partialFailClient.ensureBranch = async payload => {
    if (payload.targetRepo === REPO) throw new Error('403 local branch denied');
    return origEnsureBranch(payload);
  };
  await applyActionPlan({
    plan: makePlan({
      target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment' },
      actions: [
        { type: 'ensureBranch', targetRepo: REPO, branch: 'chore/centinela-learnings', from: 'main' },
        { type: 'openOrUpdatePull', targetRepo: REPO, head: 'chore/centinela-learnings', base: 'main', title: 'local', body: 'local' },
        { type: 'ensureBranch', targetRepo: 'acme/memory', branch: 'chore/centinela-learnings-widgets', from: 'main' },
        { type: 'openOrUpdatePull', targetRepo: 'acme/memory', head: 'chore/centinela-learnings-widgets', base: 'main', title: 'shared', body: 'shared' },
        {
          type: 'comment',
          number: 7,
          body: 'fallback',
          suppressOnRepoWriteFailure: true,
          learnReply: {
            language: 'en',
            formality: 'usted',
            summary: '**Centinela learn**: +1 local, +1 shared, -0 retired, 1 post-merge regression (0 `rules.astGrep`, 0 `ai.pathInstructions`).',
            localTarget: { targetRepo: REPO, head: 'chore/centinela-learnings' },
            sharedTarget: { targetRepo: 'acme/memory', head: 'chore/centinela-learnings-widgets' },
            proposalsBody: '### Post-merge regressions analyzed\n\n- **Hotfix** PR #30',
          },
        },
      ],
    }),
    client: partialFailClient,
    config: sharedConfig,
    repo: REPO,
    target: learnCmdTarget,
    botLogin: 'github-actions[bot]',
    allowRepoWrites: true,
    log: () => {},
  });
  const partialComment = partialFailClient.writes.find(w => w[0] === 'comment')?.[2];
  assert.match(partialComment, /https:\/\/github\.com\/acme\/memory\/pull\/99/);
  assert.match(partialComment, /### Post-merge regressions analyzed/);
});

test('repo writes require an authorized learn trigger across validateActionPlan, applyActionPlan, and workflows', async () => {
  const config = resolveConfig({ learnings: { enabled: true } });
  const customLabelConfig = resolveConfig({
    learnings: { enabled: true },
    labels: { learn: { name: 'custom: learn', color: '0e8a16' } },
  });
  const repoWriteActions = [
    { type: 'ensureBranch', targetRepo: REPO, branch: 'chore/centinela-learnings', from: 'main' },
    {
      type: 'upsertRepoFile',
      targetRepo: REPO,
      filePath: '.github/centinela/learnings.json',
      content: '{}',
      branch: 'chore/centinela-learnings',
      message: 'chore(centinela): update local learned rules',
    },
    {
      type: 'openOrUpdatePull',
      targetRepo: REPO,
      head: 'chore/centinela-learnings',
      base: 'main',
      title: 'chore(centinela): update learned rules',
      body: 'summary',
    },
  ];

  // Parse real event payloads to verify parseTarget exposes the exact trigger metadata used by the gate.
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'centinela-repo-write-gate-'));
  try {
    const parseEvent = (eventName, payload) => {
      const p = path.join(tmpDir, `${eventName}-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(p, JSON.stringify(payload), 'utf8');
      return parseTarget(['--allow-repo-writes'], {
        GITHUB_EVENT_NAME: eventName,
        GITHUB_EVENT_PATH: p,
        GITHUB_SHA: BASE_SHA,
      });
    };

    const dispatchReviewTarget = parseEvent('workflow_dispatch', {
      inputs: { mode: 'review', number: '7', dry_run: 'false' },
      sender: { login: 'boss' },
    });
    const dispatchTriageTarget = parseEvent('workflow_dispatch', {
      inputs: { mode: 'triage', number: '12', dry_run: 'false' },
      sender: { login: 'boss' },
    });
    const fakeLearnCommentTarget = parseEvent('issue_comment', {
      action: 'created',
      issue: { number: 7, pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/7' }, user: { login: 'author' } },
      comment: { id: 90, body: '/centinela learning something', user: { login: 'boss', type: 'User' }, author_association: 'OWNER' },
      sender: { login: 'boss' },
    });
    assert.equal(fakeLearnCommentTarget.command, null);

    const wrongCommandTarget = parseEvent('issue_comment', {
      action: 'created',
      issue: { number: 7, pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/7' }, user: { login: 'author' } },
      comment: { id: 91, body: '/centinela review', user: { login: 'boss', type: 'User' }, author_association: 'OWNER' },
      sender: { login: 'boss' },
    });
    const wrongLabelTarget = parseEvent('pull_request_target', {
      action: 'labeled',
      label: { name: 'centinela: ai-review' },
      pull_request: { number: 7, base: { sha: BASE_SHA }, head: { sha: SHA_A } },
      sender: { login: 'boss' },
    });
    const openedPrTarget = parseEvent('pull_request_target', {
      action: 'opened',
      pull_request: { number: 7, base: { sha: BASE_SHA }, head: { sha: SHA_A } },
      sender: { login: 'boss' },
    });

    const disallowedTargets = [
      ['workflow_dispatch mode=review', dispatchReviewTarget],
      ['workflow_dispatch mode=triage', dispatchTriageTarget],
      ['issue_comment /centinela learning ...', fakeLearnCommentTarget],
      ['issue_comment /centinela review', wrongCommandTarget],
      ['pull_request_target labeled non-learn', wrongLabelTarget],
      ['pull_request_target opened', openedPrTarget],
    ];

    for (const [label, badTarget] of disallowedTargets) {
      for (const action of repoWriteActions) {
        const plan = makePlan({
          target: {
            kind: badTarget.kind,
            number: badTarget.number ?? null,
            action: badTarget.action ?? null,
            eventName: badTarget.eventName ?? null,
          },
          actions: [action],
        });
        assert.throws(
          () =>
            validateActionPlan(plan, {
              config,
              repo: REPO,
              target: badTarget,
              allowRepoWrites: true,
            }),
          /learn|trigger/i,
          `validateActionPlan must reject ${action.type} on ${label}`
        );
        const client = makeFakeClient({ permissions: { boss: 'admin' } });
        await assert.rejects(
          applyActionPlan({
            plan,
            client,
            config,
            repo: REPO,
            target: badTarget,
            botLogin: 'centinela[bot]',
            allowRepoWrites: true,
            log: () => {},
          }),
          /learn|trigger/i,
          `applyActionPlan must reject ${action.type} on ${label}`
        );
        assert.equal(client.writes.length, 0, `zero writes expected for rejected ${label}`);
      }
    }

    // Authorized triggers MUST still pass validateActionPlan and applyActionPlan.
    const realLearnCommentTarget = parseEvent('issue_comment', {
      action: 'created',
      issue: { number: 7, pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/7' }, user: { login: 'author' } },
      comment: { id: 92, body: '/centinela learn', user: { login: 'boss', type: 'User' }, author_association: 'OWNER' },
      sender: { login: 'boss' },
    });
    const realLearnPrLabelTarget = parseEvent('pull_request_target', {
      action: 'labeled',
      label: { name: 'centinela: learn' },
      pull_request: { number: 7, base: { sha: BASE_SHA }, head: { sha: SHA_A } },
      sender: { login: 'boss' },
    });
    const realLearnIssueLabelTarget = parseEvent('issues', {
      action: 'labeled',
      label: { name: 'centinela: learn' },
      issue: { number: 12 },
      sender: { login: 'boss' },
    });
    const customLearnLabelTarget = parseEvent('pull_request_target', {
      action: 'labeled',
      label: { name: 'custom: learn' },
      pull_request: { number: 7, base: { sha: BASE_SHA }, head: { sha: SHA_A } },
      sender: { login: 'boss' },
    });
    const dispatchLearnTarget = parseEvent('workflow_dispatch', {
      inputs: { mode: 'learn', dry_run: 'false' },
      sender: { login: 'boss' },
    });
    const lifecycleWeeklyTarget = parseEvent('schedule', {});

    const allowedCases = [
      ['issue_comment /centinela learn', realLearnCommentTarget, config],
      ['pull_request_target labeled centinela: learn', realLearnPrLabelTarget, config],
      ['issues labeled centinela: learn', realLearnIssueLabelTarget, config],
      ['pull_request_target labeled custom learn label', customLearnLabelTarget, customLabelConfig],
      ['workflow_dispatch mode=learn', dispatchLearnTarget, config],
      ['schedule lifecycle with weeklyPr: true', lifecycleWeeklyTarget, resolveConfig({ learnings: { enabled: true, weeklyPr: true } })],
    ];
    for (const [label, okTarget, cfg] of allowedCases) {
      const plan = makePlan({
        target: {
          kind: okTarget.kind,
          number: okTarget.number ?? null,
          action: okTarget.action ?? null,
          eventName: okTarget.eventName ?? null,
        },
        actions: repoWriteActions,
      });
      assert.doesNotThrow(
        () => validateActionPlan(plan, { config: cfg, repo: REPO, target: okTarget, allowRepoWrites: true }),
        `validateActionPlan must allow repo writes on ${label}`
      );
      const client = makeFakeClient({ permissions: { boss: 'admin' } });
      await applyActionPlan({
        plan,
        client,
        config: cfg,
        repo: REPO,
        target: okTarget,
        botLogin: 'centinela[bot]',
        allowRepoWrites: true,
        log: () => {},
      });
      assert.equal(client.writes.length, 3, `expected 3 repo writes on ${label}`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Workflows must not unconditionally grant allow-learning-prs: 'true' on lifecycle/workflow_dispatch.
  const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  for (const [label, yml] of [
    ['.github/workflows/reusable-centinela.yml', read('.github/workflows/reusable-centinela.yml')],
    ['examples/centinela.yml', read('examples/centinela.yml')],
    ['scaffold github-models split', scaffoldForRepo({ dir: '.', provider: 'github-models' }).workflow],
  ]) {
    assert.doesNotMatch(
      yml,
      /allow-learning-prs:\s*['"]?true['"]?/,
      `${label} must not grant unconditional allow-learning-prs: true`
    );
    assert.match(
      yml,
      /allow-learning-prs:.*github\.event\.inputs\.mode\s*==\s*'lifecycle'.*github\.event\.inputs\.mode\s*==\s*'learn'/,
      `${label} must scope workflow_dispatch allow-learning-prs to lifecycle/learn modes`
    );
  }
});

test('learnReply caps proposalsBody at 62,000 chars and keeps rendered comment within GitHub 65,000-char limit', async () => {
  const config = resolveConfig({ learnings: { enabled: true, shared: 'acme/memory/learnings@main' } });
  const learnCmdTarget = {
    kind: 'pr',
    number: 7,
    action: 'created',
    eventName: 'issue_comment',
    actor: { login: 'boss', association: 'OWNER' },
    command: { name: 'learn', commentId: 91 },
  };
  const makeLearnCommentPlan = (summary, proposalsBody) =>
    makePlan({
      target: { kind: 'pr', number: 7, action: 'created', eventName: 'issue_comment' },
      actions: [
        {
          type: 'comment',
          number: 7,
          body: 'fallback',
          learnReply: {
            language: 'es',
            formality: 'usted',
            summary,
            localTarget: null,
            sharedTarget: { targetRepo: 'acme/memory', head: 'chore/centinela-learnings-widgets' },
            proposalsBody,
          },
        },
      ],
    });

  // Oversized proposalsBody (> 62,000 chars) rejected by validateActionPlan
  assert.throws(
    () =>
      validateActionPlan(makeLearnCommentPlan('s'.repeat(1000), 'p'.repeat(62001)), {
        config,
        repo: REPO,
        target: learnCmdTarget,
      }),
    /proposalsBody|length/i
  );

  // Max-sized summary (1,000) + proposalsBody (62,000) + sharedPrUrl line stays <= 65,000 chars
  const maxPlan = makeLearnCommentPlan('s'.repeat(1000), 'p'.repeat(62000));
  assert.doesNotThrow(() =>
    validateActionPlan(maxPlan, { config, repo: REPO, target: learnCmdTarget })
  );
  const directRendered = formatLearnCommandReply({
    summary: 's'.repeat(1000),
    language: 'es',
    formality: 'usted',
    localPrUrl: null,
    sharedPrUrl: 'https://github.com/acme/memory/pull/123456',
    proposalsBody: 'p'.repeat(65000),
  });
  assert.ok(
    directRendered.length <= 65000,
    `formatLearnCommandReply length ${directRendered.length} must be <= 65000`
  );

  const client = makeFakeClient({ permissions: { boss: 'admin' } });
  await applyActionPlan({
    plan: maxPlan,
    client,
    config,
    repo: REPO,
    target: learnCmdTarget,
    botLogin: 'centinela[bot]',
    log: () => {},
  });
  const posted = client.writes.find(w => w[0] === 'comment')?.[2];
  assert.ok(posted && posted.length <= 65000, `posted learnReply length ${posted?.length} must be <= 65000`);
});
