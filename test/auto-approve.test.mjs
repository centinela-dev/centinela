import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AI_MARKER,
  checkAutoReviewQuota,
  readAiBlobs,
  readAiCost,
  readAiFindings,
  readAiHead,
  readAiRunTimestamps,
  readAiStatus,
  renderAiComment,
  serializeBlobMap,
  serializeFindings,
} from '../src/lib/ai.mjs';
import {
  AUTO_APPROVE_MARKER,
  activeAutoApprovals,
  evaluateAutoApprove,
  hasActiveChangesRequested,
  hasDismissedAutoApproval,
  isCentinelaAutoApproveReview,
  planAutoApproveActions,
  readAutoApproveBase,
  renderAutoApproveBody,
  renderAutoApproveDismissMessage,
} from '../src/lib/auto-approve.mjs';
import { MAX_AUTO_APPROVE_PATHS, resolveConfig } from '../src/lib/config.mjs';
import {
  MAX_AUTO_APPROVE_GLOB_LENGTH,
  isOverlyBroadGlob,
  markerFor,
  parseMarker,
  readAutoPending,
} from '../src/lib/core.mjs';
import { createClient } from '../src/lib/github.mjs';
import { scaffoldForRepo } from '../src/cli-init.mjs';
import {
  nativeReviewApprovalFor,
  parseTarget,
  relevantEvent,
  runAiReview,
  runCommand,
  runConversation,
  runLabeledAiReview,
  triagePullRequest,
} from '../src/centinela.mjs';

const DOC_FILE = {
  filename: 'docs/guide.md',
  status: 'modified',
  sha: 'abcdef1234567890',
  additions: 5,
  deletions: 2,
  changes: 7,
  patch: '@@ -1,2 +1,5 @@\n-Old line\n+Updated guide line\n+More details',
};

function autoConfig(overrides = {}) {
  return resolveConfig({
    language: { typos: false },
    autoApprove: { enabled: true, paths: ['docs/**'] },
    ...overrides,
  });
}

function makeClient({
  prOverrides = {},
  files = [DOC_FILE],
  comments = [],
  reviews = [],
  threads = [],
  treeFiles = [],
  pullImpl = null,
  reviewsImpl = null,
  reviewThreadsImpl = null,
  createReviewImpl = null,
  dismissReviewImpl = null,
  collaboratorPermission = 'read',
} = {}) {
  const createdReviews = [];
  const dismissedReviews = [];
  const statuses = [];
  const upsertedComments = [];
  const addedLabels = [];
  const removedLabels = [];
  const pr = {
    number: 77,
    state: 'open',
    draft: false,
    title: 'docs: clarify installation steps',
    body: '## What\nClarifies installation steps.\n\n## Testing\nVerified markdown links.',
    user: { login: 'outside-dev' },
    author_association: 'CONTRIBUTOR',
    changed_files: files.length,
    commits: 1,
    head: {
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ref: 'docs-fix',
      repo: { full_name: 'outside-dev/repo' },
    },
    base: {
      sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      ref: 'main',
      repo: { full_name: 'acme/repo', default_branch: 'main' },
    },
    labels: [],
    ...prOverrides,
  };
  let storedComments = [...comments];
  return {
    pr,
    createdReviews,
    dismissedReviews,
    statuses,
    upsertedComments,
    addedLabels,
    removedLabels,
    pull: pullImpl ?? (async () => pr),
    pullFiles: async () => files,
    pullCommits: async () => [
      {
        sha: 'c1',
        commit: {
          message: 'docs: clarify installation steps',
          author: { name: 'Dev', email: 'dev@example.com' },
          verification: { verified: true },
        },
      },
    ],
    comments: async () => storedComments,
    comment: async (_n, body) => {
      storedComments.push({ id: storedComments.length + 100, user: { login: 'centinela[bot]', type: 'Bot' }, body });
    },
    reviewComments: async () => [],
    reviews: reviewsImpl ?? (async () => reviews),
    reviewThreads: reviewThreadsImpl ?? (async () => threads),
    repoIssueComments: async () => [],
    tree: async () => (treeFiles.length ? treeFiles : files.map(f => f.filename)),
    fileAt: async () => null,
    commitTree: async () => 'tree123',
    repository: async () => ({ default_branch: 'main', private: false }),
    collaboratorPermission: async () => collaboratorPermission,
    checkRuns: async () => [],
    openPulls: async () => [],
    compare: async () => null,
    ensureLabel: async () => {},
    addLabels: async (_n, ls) => addedLabels.push(...ls),
    removeLabel: async (_n, l) => removedLabels.push(l),
    react: async () => {},
    upsertComment: async (_n, existing, body) => {
      upsertedComments.push(body);
      if (existing) {
        existing.body = body;
      } else {
        storedComments.push({
          id: storedComments.length + 1,
          user: { login: 'centinela[bot]', type: 'Bot' },
          body,
        });
      }
      return { id: existing?.id ?? storedComments.length, body };
    },
    setStatus: async (sha, state, desc) => statuses.push({ sha, state, desc }),
    createReview:
      createReviewImpl ??
      (async (num, review) => {
        createdReviews.push({ num, review });
        return { id: 900 + createdReviews.length };
      }),
    dismissReview:
      dismissReviewImpl ??
      (async (num, id, message) => {
        dismissedReviews.push({ num, id, message });
        return { status: 200, data: { id, state: 'DISMISSED' } };
      }),
  };
}

function makeFakeModel(findings = [], { error = null } = {}) {
  return {
    provider: 'anthropic',
    capabilities: { maxInputTokens: 200_000, supportsCaching: false, supportsTools: false },
    messages: {
      create: async () => ({
        content: [{ type: 'text', text: JSON.stringify({ decisions: findings.map((_, i) => ({ index: i, keep: true })) }) }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 50, output_tokens: 20 },
      }),
    },
    beta: {
      messages: {
        stream: req => ({
          finalMessage: async () => {
            if (error) throw new Error(error);
            return {
              model: req.model,
              stop_reason: 'end_turn',
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    summary: findings.length ? 'Found issues.' : 'Looks clean.',
                    findings,
                  }),
                },
              ],
              usage: { input_tokens: 100, output_tokens: 50 },
            };
          },
        }),
      },
    },
  };
}

test('resolveConfig validates autoApprove defaults, keys, limits, and overly-broad globs', () => {
  const def = resolveConfig({});
  assert.deepEqual(def.autoApprove, { enabled: false, paths: [] });

  assert.throws(() => resolveConfig({ autoApprove: null }), /autoApprove must be an object/);
  assert.throws(
    () => resolveConfig({ autoApprove: { enabled: false, paths: [], extra: 1 } }),
    /unknown config key "autoApprove\.extra"/
  );
  assert.throws(
    () => resolveConfig({ autoApprove: { enabled: 'yes', paths: ['docs/**'] } }),
    /autoApprove\.enabled must be a boolean/
  );
  assert.throws(
    () => resolveConfig({ autoApprove: { enabled: true, paths: [] } }),
    /non-empty list of globs/
  );
  assert.throws(
    () =>
      resolveConfig({
        autoApprove: {
          enabled: true,
          paths: Array.from({ length: MAX_AUTO_APPROVE_PATHS + 1 }, (_, i) => `docs/d${i}/**`),
        },
      }),
    /at most 20/
  );
  assert.throws(
    () =>
      resolveConfig({
        autoApprove: {
          enabled: true,
          paths: [`docs/${'a'.repeat(MAX_AUTO_APPROVE_GLOB_LENGTH)}.md`],
        },
      }),
    /200/
  );

  for (const invalid of ['/docs/**', 'docs/', './docs/**', '../docs/**', 'docs/../a.md', ' docs/**']) {
    assert.equal(isOverlyBroadGlob(invalid), true, `expected invalid glob rejected: ${invalid}`);
    assert.throws(() => resolveConfig({ autoApprove: { enabled: true, paths: [invalid] } }));
  }

  for (const broad of [
    '**',
    '*',
    '**/*',
    '**/**',
    '*.*',
    '**/*.*',
    '*/**',
    '*/*',
    '*/*/*/**',
    '**/*/*/*/*',
    '**/.*',
    '?*',
    '{**,docs/**}',
    '{*,README.md}',
    '*.{md,*}',
  ]) {
    assert.equal(isOverlyBroadGlob(broad), true, `expected overly broad glob rejected: ${broad}`);
    assert.throws(() => resolveConfig({ autoApprove: { enabled: true, paths: [broad] } }));
  }

  for (const scoped of [
    'docs/**',
    '**/*.md',
    '*.md',
    'tests/**',
    '**/*.test.ts',
    'packages/*/docs/**',
    'docs/*.{md,png}',
    'docs/{**,README.md}',
    'docs/{,sub/}*.md',
    'src/locales/*.json',
    'CHANGELOG.md',
  ]) {
    assert.equal(isOverlyBroadGlob(scoped), false, `expected scoped glob accepted: ${scoped}`);
    const resolved = resolveConfig({ autoApprove: { enabled: true, paths: [scoped] } });
    assert.deepEqual(resolved.autoApprove, { enabled: true, paths: [scoped] });
  }

  // Linear-time check on 40 brace groups (200 chars exact).
  const manyBraces = '{a,b}'.repeat(40);
  const start = performance.now();
  assert.equal(isOverlyBroadGlob(manyBraces), false);
  assert.ok(performance.now() - start < 50, '40 brace groups must stay linear and fast');
});

test('markerFor and readAutoPending preserve parseMarker exact 4-key return shape', () => {
  const m = markerFor('abcd1234', { approved: '1111', tree: '2222', seen: ['aa'], autoPending: true });
  assert.match(m, /auto=1/);
  assert.equal(readAutoPending(m), true);
  assert.deepEqual(parseMarker(`${m}\nbody`), {
    key: 'abcd1234',
    approved: '1111',
    tree: '2222',
    seen: ['aa'],
  });

  const plain = markerFor('abcd1234', { seen: [] });
  assert.doesNotMatch(plain, /auto=/);
  assert.equal(readAutoPending(plain), false);
});

test('schema and package.json expose autoApprove and ./auto-approve', () => {
  const schema = JSON.parse(readFileSync(new URL('../schema/centinela.schema.json', import.meta.url), 'utf8'));
  assert.ok(schema.properties.autoApprove);
  assert.equal(schema.properties.autoApprove.additionalProperties, false);
  assert.equal(schema.properties.autoApprove.properties.paths.maxItems, 20);
  assert.equal(schema.properties.autoApprove.properties.paths.items.maxLength, 200);

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['./auto-approve'], './src/lib/auto-approve.mjs');
});

test('evaluateAutoApprove enforces every deterministic and fail-closed security invariant', () => {
  const baseInput = () => ({
    config: autoConfig(),
    files: [DOC_FILE],
    totals: { files: 1, commits: 1 },
    commits: [{ sha: 'c1' }],
    findings: [],
    aiStatus: 'not-required',
    reviews: [],
    reviewsLoaded: true,
    openThreads: 0,
    threadsLoaded: true,
    incompleteChecks: false,
    defaultBranch: true,
    baseRef: 'main',
    repoDefaultBranch: 'main',
    eventName: 'pull_request_target',
    authorIsMaintainer: false,
    paused: false,
    draft: false,
    state: 'open',
  });

  assert.equal(evaluateAutoApprove(baseInput()).eligible, true);
  assert.equal(evaluateAutoApprove({ ...baseInput(), config: resolveConfig({}) }).eligible, false);

  // Runtime re-validation rejects invalid/broad paths even if resolveConfig was bypassed.
  assert.equal(
    evaluateAutoApprove({
      ...baseInput(),
      config: { ...autoConfig(), autoApprove: { enabled: true, paths: ['**'] } },
    }).eligible,
    false
  );

  // Empty, truncated, binary, unread files.
  assert.equal(evaluateAutoApprove({ ...baseInput(), files: [] }).eligible, false);
  assert.equal(evaluateAutoApprove({ ...baseInput(), totals: { files: 2, commits: 1 } }).eligible, false);
  assert.equal(evaluateAutoApprove({ ...baseInput(), totals: { files: 1, commits: 2 } }).eligible, false);
  assert.equal(
    evaluateAutoApprove({ ...baseInput(), files: [{ ...DOC_FILE, binary: true }] }).eligible,
    false
  );
  assert.equal(
    evaluateAutoApprove({ ...baseInput(), files: [{ ...DOC_FILE, patch: undefined, status: 'modified' }] }).eligible,
    false
  );
  assert.equal(
    evaluateAutoApprove({ ...baseInput(), files: [{ ...DOC_FILE, patch: undefined, status: 'removed' }] }).eligible,
    true
  );

  // Renames must match both filename and previous_filename and never touch sensitive paths.
  assert.equal(
    evaluateAutoApprove({
      ...baseInput(),
      files: [{ ...DOC_FILE, previous_filename: 'src/auth.js' }],
    }).eligible,
    false
  );
  assert.equal(
    evaluateAutoApprove({
      ...baseInput(),
      config: autoConfig({ autoApprove: { enabled: true, paths: ['**/*.md'] } }),
      files: [{ ...DOC_FILE, filename: 'docs/x.md', previous_filename: 'SECURITY.md' }],
    }).eligible,
    false
  );

  // SENSITIVE_FLOOR, ai.rules, learnings.localPath, stack sensitive paths immunity.
  for (const blockedFile of [
    'SECURITY.md',
    'AGENTS.md',
    'CLAUDE.md',
    '.github/centinela.json',
    '.github/centinela/learnings.json',
  ]) {
    const res = evaluateAutoApprove({
      ...baseInput(),
      config: autoConfig({
        autoApprove: { enabled: true, paths: ['**/*.md', '.github/**', '**/*.json'] },
      }),
      files: [{ ...DOC_FILE, filename: blockedFile }],
    });
    assert.equal(res.eligible, false, `expected ${blockedFile} to be blocked`);
    assert.equal(res.reason, 'sensitive-path');
  }

  // Findings of any severity (including suggestion) block.
  assert.equal(
    evaluateAutoApprove({ ...baseInput(), findings: [{ id: 'size', severity: 'suggestion' }] }).eligible,
    false
  );

  // Fail-closed API/check/AI states.
  assert.equal(evaluateAutoApprove({ ...baseInput(), reviewsLoaded: false }).eligible, false);
  assert.equal(evaluateAutoApprove({ ...baseInput(), threadsLoaded: false }).eligible, false);
  assert.equal(evaluateAutoApprove({ ...baseInput(), incompleteChecks: true }).eligible, false);
  assert.equal(evaluateAutoApprove({ ...baseInput(), openThreads: 1 }).eligible, false);
  assert.equal(evaluateAutoApprove({ ...baseInput(), aiStatus: 'findings' }).eligible, false);
  assert.equal(evaluateAutoApprove({ ...baseInput(), aiStatus: 'unavailable' }).eligible, false);
  assert.equal(evaluateAutoApprove({ ...baseInput(), aiStatus: 'clean' }).eligible, true);

  // Default branch confirmation (fails closed when unknown or false).
  assert.equal(
    evaluateAutoApprove({ ...baseInput(), repoDefaultBranch: null, defaultBranch: null }).eligible,
    false
  );
  assert.equal(
    evaluateAutoApprove({ ...baseInput(), repoDefaultBranch: null, defaultBranch: true }).eligible,
    true
  );
  assert.equal(
    evaluateAutoApprove({ ...baseInput(), baseRef: 'release/1', repoDefaultBranch: 'main' }).eligible,
    false
  );
  assert.equal(
    evaluateAutoApprove({ ...baseInput(), baseRef: 'main', repoDefaultBranch: 'main', defaultBranch: false }).eligible,
    false
  );

  // PR-head-executing events require verified maintainer.
  for (const ev of ['pull_request', 'pull_request_review', 'pull_request_review_comment']) {
    assert.equal(
      evaluateAutoApprove({ ...baseInput(), eventName: ev, authorIsMaintainer: false }).eligible,
      false
    );
    assert.equal(
      evaluateAutoApprove({ ...baseInput(), eventName: ev, authorIsMaintainer: true }).eligible,
      true
    );
  }

  // Effort & raw line count (including size.ignore files like CHANGELOG.md).
  assert.equal(
    evaluateAutoApprove({
      ...baseInput(),
      config: autoConfig({ autoApprove: { enabled: true, paths: ['CHANGELOG.md'] } }),
      files: [{ ...DOC_FILE, filename: 'CHANGELOG.md', additions: 250, deletions: 0 }],
    }).eligible,
    false
  );

  // Human CHANGES_REQUESTED including null-login deleted user.
  assert.equal(
    evaluateAutoApprove({
      ...baseInput(),
      reviews: [{ id: 1, state: 'CHANGES_REQUESTED', user: null }],
    }).eligible,
    false
  );
  assert.equal(
    hasActiveChangesRequested([
      { id: 1, state: 'CHANGES_REQUESTED', user: null },
      { id: 2, state: 'APPROVED', user: null },
    ]),
    true,
    'deleted users must not collide on null login'
  );
  assert.equal(
    hasActiveChangesRequested([
      { id: 1, state: 'CHANGES_REQUESTED', user: { login: 'alice', type: 'User' } },
      { id: 2, state: 'APPROVED', user: { login: 'alice', type: 'User' } },
    ]),
    false
  );
});

test('planAutoApproveActions handles stale SHA/base and respects manual dismissal', () => {
  const bot = 'centinela[bot]';
  const bodyMain = renderAutoApproveBody({ sha: 'aaaa111', baseRef: 'main' });
  const bodyRel = renderAutoApproveBody({ sha: 'aaaa111', baseRef: 'release/1' });
  assert.equal(readAutoApproveBase(bodyMain), 'main');
  assert.equal(readAutoApproveBase(bodyRel), 'release/1');

  // Matching active approval -> idempotent.
  const activeMain = { id: 10, state: 'APPROVED', commit_id: 'aaaa111', user: { login: bot, type: 'Bot' }, body: bodyMain };
  assert.deepEqual(
    planAutoApproveActions({ reviews: [activeMain], botLogin: bot, headSha: 'aaaa111', baseRef: 'main', eligible: true }),
    { dismiss: [], approve: false }
  );

  // Base mismatch -> dismiss old and approve new.
  const activeRel = { id: 11, state: 'APPROVED', commit_id: 'aaaa111', user: { login: bot, type: 'Bot' }, body: bodyRel };
  assert.deepEqual(
    planAutoApproveActions({ reviews: [activeRel], botLogin: bot, headSha: 'aaaa111', baseRef: 'main', eligible: true }),
    { dismiss: [activeRel], approve: true }
  );

  // Manual dismissal respected unless recheckByMaintainer === true.
  const dismissed = { id: 12, state: 'DISMISSED', commit_id: 'aaaa111', user: { login: bot, type: 'Bot' }, body: bodyMain };
  assert.equal(hasDismissedAutoApproval([dismissed], { botLogin: bot, headSha: 'aaaa111', baseRef: 'main' }), true);
  assert.deepEqual(
    planAutoApproveActions({ reviews: [dismissed], botLogin: bot, headSha: 'aaaa111', baseRef: 'main', eligible: true, recheckByMaintainer: false }),
    { dismiss: [], approve: false }
  );
  assert.deepEqual(
    planAutoApproveActions({ reviews: [dismissed], botLogin: bot, headSha: 'aaaa111', baseRef: 'main', eligible: true, recheckByMaintainer: true }),
    { dismiss: [], approve: true }
  );
});

test('cross-module invariants: AI quota exclusion, AI status marker, nativeReviewApprovalFor, GitHub client', async () => {
  // 1. checkAutoReviewQuota ignores auto-approve reviews.
  const now = Date.parse('2026-12-26T12:00:00Z');
  const approveReview = {
    id: 1,
    state: 'APPROVED',
    commit_id: 'aaa',
    submitted_at: new Date(now - 60_000).toISOString(),
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: 'aaa', baseRef: 'main' }),
  };
  const quota = checkAutoReviewQuota({
    reviews: [approveReview, approveReview, approveReview, approveReview, approveReview],
    botLogin: 'centinela[bot]',
    now,
    config: resolveConfig({ ai: { maxAutoReviewsPerHour: 1, maxAutoReviewsPerPr: 1 } }),
  });
  assert.equal(quota.allowed, true);
  assert.equal(quota.total, 0);

  // 2. renderAiComment + readAiStatus round-trip without breaking existing header readers.
  const blobs = serializeBlobMap([DOC_FILE]);
  const findingsMarker = serializeFindings([
    { file: 'docs/guide.md', line: 2, category: 'correctness', severity: 'maintainer', title: 'Bad link', detail: 'Broken.' },
  ]);
  const cleanComment = renderAiComment({
    head: 'abcdef1234',
    language: 'en',
    model: 'claude-sonnet-5-5',
    outcome: { result: { summary: 'All good', findings: [] } },
    files: ['docs/guide.md'],
    blobs,
    runTimestamps: [now],
    cost: { month: '2026-12', usd: 0.01, partial: false },
  });
  assert.equal(readAiStatus(cleanComment), 'clean');
  assert.equal(readAiHead(cleanComment), 'abcdef1234');
  assert.deepEqual(readAiRunTimestamps(cleanComment), [now]);
  assert.equal(readAiCost(cleanComment)?.month, '2026-12');
  assert.ok(readAiBlobs(cleanComment));

  const findingsComment = renderAiComment({
    head: 'abcdef1234',
    language: 'en',
    model: 'claude-sonnet-5-5',
    outcome: { result: { summary: 'Issues', findings: [] } },
    files: ['docs/guide.md'],
    findingsMarker,
  });
  assert.equal(readAiStatus(findingsComment), 'findings');
  assert.equal(readAiFindings(findingsComment).length, 1);

  const errorComment = renderAiComment({
    head: 'abcdef1234',
    language: 'en',
    model: 'claude-sonnet-5-5',
    outcome: { error: 'api' },
    files: ['docs/guide.md'],
  });
  assert.equal(readAiStatus(errorComment), 'error');

  const tooLargeComment = renderAiComment({
    head: 'abcdef1234',
    language: 'en',
    model: 'claude-sonnet-5-5',
    outcome: { tooLarge: true },
    files: ['docs/guide.md'],
  });
  assert.equal(readAiStatus(tooLargeComment), 'too-large');

  // 3. nativeReviewApprovalFor ignores Centinela's bot APPROVE review.
  assert.equal(
    nativeReviewApprovalFor({
      reviews: [approveReview],
      headSha: 'aaa',
      config: resolveConfig({ maintainers: ['centinela[bot]'] }),
    }),
    null
  );

  // 4. createClient dismissReview & fail-closed reviewThreads.
  const calls = [];
  const client = createClient({
    token: 'tok',
    repo: 'acme/repo',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body });
      if (url.includes('/reviews/10/dismissals')) {
        return new Response(JSON.stringify({ id: 10, state: 'DISMISSED' }), { status: 200 });
      }
      if (url.includes('/reviews/11/dismissals')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.includes('/reviews/12/dismissals')) {
        return new Response('Unprocessable', { status: 422 });
      }
      if (url.includes('/graphql')) {
        return new Response(JSON.stringify({ errors: [{ message: 'Forbidden' }] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
  });

  const ok = await client.dismissReview(5, 10, 'stale');
  assert.equal(ok.status, 200);
  assert.equal(calls[0].method, 'PUT');
  assert.match(calls[0].url, /\/repos\/acme\/repo\/pulls\/5\/reviews\/10\/dismissals$/);
  assert.deepEqual(JSON.parse(calls[0].body), { message: 'stale' });

  const notFound = await client.dismissReview(5, 11, 'stale');
  assert.equal(notFound.status, 404);

  await assert.rejects(() => client.dismissReview(5, 12, 'stale'), err => err.status === 422);
  await assert.rejects(() => client.reviewThreads(5), /Forbidden/);
  // resolveReviewThreadForComment preserves its false-on-error contract.
  assert.equal(await client.resolveReviewThreadForComment(5, 123), false);

  // Also test GraphQL 403 throws on reviewThreads.
  const client403 = createClient({
    token: 'tok',
    repo: 'acme/repo',
    fetchImpl: async () => new Response('Forbidden', { status: 403 }),
  });
  await assert.rejects(() => client403.reviewThreads(5), /403/);
  assert.equal(await client403.resolveReviewThreadForComment(5, 123), false);
});

test('triagePullRequest auto-approves clean docs PR (EN & ES usted/tu) and is idempotent on re-run', async () => {
  const client = makeClient();
  const config = autoConfig();
  await triagePullRequest({
    client,
    config,
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });

  assert.equal(client.createdReviews.length, 1);
  assert.equal(client.createdReviews[0].review.event, 'APPROVE');
  assert.equal(client.createdReviews[0].review.commit_id, client.pr.head.sha);
  assert.ok(client.createdReviews[0].review.body.includes(AUTO_APPROVE_MARKER));
  assert.equal(readAutoApproveBase(client.createdReviews[0].review.body), 'main');
  assert.equal(readAutoPending(client.upsertedComments[0]), true);

  // Re-run with the active approval present -> unchanged, no second APPROVE.
  const activeReview = {
    id: 901,
    state: 'APPROVED',
    commit_id: client.pr.head.sha,
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: client.createdReviews[0].review.body,
  };
  client.reviews = async () => [activeReview];
  await triagePullRequest({
    client,
    config,
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(client.createdReviews.length, 1);

  // ES usted vs tu copy check.
  const bodyUsted = renderAutoApproveBody({ language: 'es', formality: 'usted', sha: '1234567', baseRef: 'main' });
  const bodyTu = renderAutoApproveBody({ language: 'es', formality: 'tu', sha: '1234567', baseRef: 'main' });
  assert.notEqual(bodyUsted, bodyTu);
  assert.ok(bodyUsted.includes(AUTO_APPROVE_MARKER) && bodyTu.includes(AUTO_APPROVE_MARKER));
  const disUsted = renderAutoApproveDismissMessage({ language: 'es', formality: 'usted', reason: 'ineligible' });
  const disTu = renderAutoApproveDismissMessage({ language: 'es', formality: 'tu', reason: 'ineligible' });
  assert.notEqual(disUsted, disTu);
});

test('triagePullRequest handles base-branch retargets, synchronize transitions, early returns, and manual dismissal', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const prevMainReview = {
    id: 501,
    state: 'APPROVED',
    commit_id: head,
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: head, baseRef: 'main' }),
  };

  // 1. Retarget main -> release/1 dismisses old approval and posts no new approval.
  const retargetOut = makeClient({
    prOverrides: {
      base: { sha: 'bbbb', ref: 'release/1', repo: { full_name: 'acme/repo', default_branch: 'main' } },
    },
    reviews: [prevMainReview],
  });
  await triagePullRequest({
    client: retargetOut,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    action: 'edited',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: false,
    log: () => {},
  });
  assert.equal(retargetOut.dismissedReviews.length, 1);
  assert.equal(retargetOut.dismissedReviews[0].id, 501);
  assert.equal(retargetOut.createdReviews.length, 0);

  // 2. Retarget release/1 -> main re-evaluates and approves.
  const retargetIn = makeClient({
    comments: retargetOut.upsertedComments.map((body, i) => ({
      id: i + 1,
      user: { login: 'centinela[bot]', type: 'Bot' },
      body,
    })),
    reviews: [],
  });
  await triagePullRequest({
    client: retargetIn,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    action: 'edited',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(retargetIn.createdReviews.length, 1);

  // 3. Synchronize to a new clean docs commit dismisses old and posts new APPROVE.
  const oldShaReview = {
    id: 502,
    state: 'APPROVED',
    commit_id: '0000000000000000000000000000000000000000',
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: '0000000', baseRef: 'main' }),
  };
  const syncClean = makeClient({ reviews: [oldShaReview] });
  await triagePullRequest({
    client: syncClean,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    action: 'synchronize',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.deepEqual(syncClean.dismissedReviews.map(d => d.id), [502]);
  assert.equal(syncClean.createdReviews.length, 1);

  // 4. Synchronize to sensitive/code path dismisses old and posts none.
  const syncCode = makeClient({
    files: [{ ...DOC_FILE, filename: 'src/app.js' }],
    reviews: [oldShaReview],
  });
  await triagePullRequest({
    client: syncCode,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    action: 'synchronize',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.deepEqual(syncCode.dismissedReviews.map(d => d.id), [502]);
  assert.equal(syncCode.createdReviews.length, 0);

  // 5. Early returns: labeled paused, draft edited, unlabeled optInLabel, and /centinela pause all dismiss.
  assert.equal(relevantEvent({ action: 'labeled', eventLabel: 'centinela: paused' }, autoConfig()), true);
  for (const scenario of [
    { name: 'paused', prOverrides: { labels: [{ name: 'centinela: paused' }] }, action: 'labeled', config: autoConfig() },
    { name: 'draft', prOverrides: { draft: true }, action: 'edited', config: autoConfig() },
    { name: 'unlabeled optIn', prOverrides: { labels: [] }, action: 'unlabeled', config: autoConfig({ mode: 'team' }) },
  ]) {
    const c = makeClient({ prOverrides: scenario.prOverrides, reviews: [prevMainReview] });
    await triagePullRequest({
      client: c,
      config: scenario.config,
      number: 77,
      dryRun: false,
      force: false,
      action: scenario.action,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      eventName: 'pull_request_target',
      defaultBranch: true,
      log: () => {},
    });
    assert.deepEqual(c.dismissedReviews.map(d => d.id), [501], `expected dismissal on ${scenario.name}`);
    assert.equal(c.createdReviews.length, 0);
  }

  // /centinela pause command dismisses active approval.
  const pauseClient = makeClient({ reviews: [prevMainReview], collaboratorPermission: 'write' });
  await runCommand({
    command: { name: 'pause', login: 'maint', association: 'MEMBER', commentId: 1, language: 'en' },
    options: { client: pauseClient, config: autoConfig(), number: 77, dryRun: false, botLogin: 'centinela[bot]', log: () => {} },
    kind: 'pr',
    env: {},
  });
  assert.deepEqual(pauseClient.dismissedReviews.map(d => d.id), [501]);

  // 6. Manual maintainer dismissal respected on routine event, re-approved on /centinela recheck.
  const dismissedByHuman = { ...prevMainReview, state: 'DISMISSED' };
  const manualClient = makeClient({ reviews: [dismissedByHuman] });
  await triagePullRequest({
    client: manualClient,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    action: 'labeled',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(manualClient.createdReviews.length, 0);

  await triagePullRequest({
    client: manualClient,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    recheck: true,
    recheckByMaintainer: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'issue_comment',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(manualClient.createdReviews.length, 0);

  await triagePullRequest({
    client: manualClient,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    recheck: true,
    recheckByMaintainer: true,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'issue_comment',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(manualClient.createdReviews.length, 1);
});

test('triagePullRequest AI gate fails closed and dismisses on defects without double-dismissing', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const activeReview = {
    id: 601,
    state: 'APPROVED',
    commit_id: head,
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: head, baseRef: 'main' }),
  };

  // 1. alreadyReviewed after error / too-large / persisted findings -> NO APPROVE.
  for (const prevOutcome of [{ error: 'api' }, { tooLarge: true }]) {
    const prevComment = renderAiComment({
      head,
      language: 'en',
      model: 'claude-sonnet-5-5',
      outcome: prevOutcome,
      files: ['docs/guide.md'],
    });
    const c = makeClient({
      comments: [{ id: 10, user: { login: 'centinela[bot]', type: 'Bot' }, body: prevComment }],
    });
    await triagePullRequest({
      client: c,
      config: autoConfig({ ai: { autoReview: 'always' } }),
      number: 77,
      dryRun: false,
      force: false,
      recheck: true,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      model: makeFakeModel([]),
      eventName: 'issue_comment',
      defaultBranch: true,
      log: () => {},
    });
    assert.equal(c.createdReviews.length, 0);
  }

  // 2. Auto-AI finding a defect dismisses active approval ONCE (no double dismiss / no false dismissFailed).
  const defectClient = makeClient({ reviews: [activeReview] });
  await triagePullRequest({
    client: defectClient,
    config: autoConfig({ ai: { autoReview: 'always', inline: false } }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model: makeFakeModel([
      {
        file: 'docs/guide.md',
        line: 2,
        category: 'correctness',
        severity: 'maintainer',
        title: 'Wrong command',
        detail: 'Command flag does not exist.',
      },
    ]),
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.deepEqual(defectClient.dismissedReviews.map(d => d.id), [601]);
  assert.equal(defectClient.createdReviews.length, 0);
  assert.equal(defectClient.statuses.at(-1)?.state, 'success');

  // 3. Auto-AI clean approves.
  const cleanAiClient = makeClient();
  await triagePullRequest({
    client: cleanAiClient,
    config: autoConfig({ ai: { autoReview: 'always', inline: false } }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model: makeFakeModel([]),
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(cleanAiClient.createdReviews.length, 1);

  // 4. Auto-AI model throws -> fail closed (no APPROVE).
  const errorAiClient = makeClient();
  await triagePullRequest({
    client: errorAiClient,
    config: autoConfig({ ai: { autoReview: 'always', inline: false } }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model: makeFakeModel([], { error: 'provider timeout' }),
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(errorAiClient.createdReviews.length, 0);

  // 5. Auto-AI quota paused -> fail closed (no APPROVE).
  const quotaClient = makeClient();
  await triagePullRequest({
    client: quotaClient,
    config: autoConfig({ ai: { autoReview: 'always', maxAutoReviewsPerPr: 0 } }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model: makeFakeModel([]),
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(quotaClient.createdReviews.length, 0);

  // 6. Manual /centinela review and centinela: ai-review label finding a defect dismiss active approval.
  const manualAiClient = makeClient({ reviews: [activeReview] });
  await runAiReview({
    options: {
      client: manualAiClient,
      config: autoConfig({ ai: { inline: false } }),
      number: 77,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: 'acme/repo',
      version: 'v1',
      log: () => {},
    },
    again: true,
    tier: 'deep',
    env: {},
    model: makeFakeModel([
      {
        file: 'docs/guide.md',
        line: 2,
        category: 'correctness',
        severity: 'maintainer',
        title: 'Broken link',
        detail: 'Target does not exist.',
      },
    ]),
  });
  assert.deepEqual(manualAiClient.dismissedReviews.map(d => d.id), [601]);

  const labeledAiClient = makeClient({ reviews: [activeReview] });
  await runLabeledAiReview({
    client: labeledAiClient,
    config: autoConfig({ ai: { inline: false } }),
    number: 77,
    dryRun: false,
    botLogin: 'centinela[bot]',
    repo: 'acme/repo',
    version: 'v1',
    env: {},
    model: makeFakeModel([
      {
        file: 'docs/guide.md',
        line: 2,
        category: 'security',
        severity: 'maintainer',
        title: 'Insecure snippet',
        detail: 'Avoid eval.',
      },
    ]),
    log: () => {},
  });
  assert.deepEqual(labeledAiClient.dismissedReviews.map(d => d.id), [601]);
});

test('transient retries, dismissal-failure lock across all status paths, 403 handling, and PR-head maintainer guard', async () => {
  // 1. Transient 5xx on createReview leaves auto=1 so next run retries and approves.
  let failCreate = true;
  const retryCreate = makeClient({
    createReviewImpl: async (num, review) => {
      if (failCreate) throw Object.assign(new Error('502 Bad Gateway'), { status: 502 });
      retryCreate.createdReviews.push({ num, review });
      return { id: 910 };
    },
  });
  await triagePullRequest({
    client: retryCreate,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(retryCreate.createdReviews.length, 0);
  assert.equal(readAutoPending(retryCreate.upsertedComments[0]), true);

  failCreate = false;
  await triagePullRequest({
    client: retryCreate,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(retryCreate.createdReviews.length, 1);

  // 2. Transient reviews read failure fails closed with auto=1, then retries on recovery.
  let failReviews = true;
  const retryReviews = makeClient({
    reviewsImpl: async () => {
      if (failReviews) throw new Error('503 Service Unavailable');
      return [];
    },
  });
  await triagePullRequest({
    client: retryReviews,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(retryReviews.createdReviews.length, 0);
  assert.equal(readAutoPending(retryReviews.upsertedComments[0]), true);

  failReviews = false;
  await triagePullRequest({
    client: retryReviews,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(retryReviews.createdReviews.length, 1);

  // 3. dismissReview returning 422 while review remains APPROVED locks final commit status to 'failure'
  // across normal triage, skip, and isAutomation paths, and posts no new APPROVE.
  const staleApproved = {
    id: 701,
    state: 'APPROVED',
    commit_id: '0000000000000000000000000000000000000000',
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: '0000000', baseRef: 'main' }),
  };
  for (const pathCase of [
    { name: 'normal', prOverrides: {}, config: autoConfig() },
    { name: 'skip', prOverrides: { labels: [] }, config: autoConfig({ mode: 'team' }) },
    { name: 'isAutomation', prOverrides: { user: { login: 'dependabot[bot]' } }, config: autoConfig() },
  ]) {
    const logs = [];
    const c = makeClient({
      prOverrides: pathCase.prOverrides,
      reviews: [staleApproved],
      dismissReviewImpl: async () => {
        throw Object.assign(new Error('422 Unprocessable Entity'), { status: 422 });
      },
    });
    await triagePullRequest({
      client: c,
      config: pathCase.config,
      number: 77,
      dryRun: false,
      force: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      eventName: 'pull_request_target',
      defaultBranch: true,
      log: m => logs.push(m),
    });
    assert.equal(c.createdReviews.length, 0, `${pathCase.name} must not post APPROVE after dismissal failure`);
    assert.equal(c.statuses.at(-1)?.state, 'failure', `${pathCase.name} final status must be failure`);
    assert.ok(logs.some(l => l.includes('701')), `${pathCase.name} must log failed review ID`);
  }

  // 4. createReview returning 403 logs warning and completes triage cleanly.
  const logs403 = [];
  const client403 = makeClient({
    createReviewImpl: async () => {
      throw Object.assign(new Error('403 Forbidden'), { status: 403 });
    },
  });
  const res403 = await triagePullRequest({
    client: client403,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: m => logs403.push(m),
  });
  assert.equal(res403.result.state, 'success');
  assert.ok(logs403.some(l => /could not post automatic approval/i.test(l)));

  // 5. pull_request event by non-maintainer blocked; verified maintainer eligible.
  const prHeadNonMaint = makeClient({ collaboratorPermission: 'read' });
  await triagePullRequest({
    client: prHeadNonMaint,
    config: autoConfig({ mode: 'all' }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(prHeadNonMaint.createdReviews.length, 0);

  const prHeadMaint = makeClient({
    prOverrides: {
      user: { login: 'alice' },
      author_association: 'MEMBER',
      head: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ref: 'docs', repo: { full_name: 'acme/repo' } },
    },
    collaboratorPermission: 'write',
  });
  await triagePullRequest({
    client: prHeadMaint,
    config: autoConfig({ mode: 'all' }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(prHeadMaint.createdReviews.length, 1);

  // 6. AGENTS.md under **/*.md is blocked end-to-end.
  const agentsClient = makeClient({
    files: [{ ...DOC_FILE, filename: 'AGENTS.md' }],
  });
  await triagePullRequest({
    client: agentsClient,
    config: autoConfig({ autoApprove: { enabled: true, paths: ['**/*.md'] } }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(agentsClient.createdReviews.length, 0);

  // 7. 422 on dismissReview when review is already DISMISSED does NOT trigger false failure lock.
  const alreadyDismissed422 = makeClient({
    reviewsImpl: (() => {
      let calls = 0;
      return async () => {
        calls++;
        return [
          {
            ...staleApproved,
            state: calls === 1 ? 'APPROVED' : 'DISMISSED',
          },
        ];
      };
    })(),
    dismissReviewImpl: async () => {
      throw Object.assign(new Error('422 already dismissed'), { status: 422 });
    },
  });
  await triagePullRequest({
    client: alreadyDismissed422,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(alreadyDismissed422.statuses.at(-1)?.state, 'success');
  assert.equal(alreadyDismissed422.createdReviews.length, 1);

  // 8. Incremental carried findings block auto-approve even when new delta has 0 findings.
  const carriedFile = {
    filename: 'docs/old.md',
    status: 'modified',
    sha: '1111111111112222',
    additions: 2,
    deletions: 1,
    changes: 3,
    patch: '@@ -1,1 +1,2 @@\n-old\n+new',
  };
  const newDocFile = {
    filename: 'docs/new.md',
    status: 'modified',
    sha: '9999999999998888',
    additions: 2,
    deletions: 0,
    changes: 2,
    patch: '@@ -0,0 +1,2 @@\n+hello\n+world',
  };
  const prevAiWithCarried = renderAiComment({
    head: '0000000000000000000000000000000000000000',
    language: 'en',
    model: 'claude-sonnet-5-5',
    outcome: { result: { summary: 'Has finding', findings: [] } },
    files: ['docs/old.md'],
    blobs: serializeBlobMap([carriedFile]),
    findingsMarker: serializeFindings([
      {
        file: 'docs/old.md',
        line: 1,
        category: 'correctness',
        severity: 'maintainer',
        title: 'Still broken',
        detail: 'Unresolved on unchanged file.',
      },
    ]),
  });
  const carriedClient = makeClient({
    files: [carriedFile, newDocFile],
    comments: [{ id: 20, user: { login: 'centinela[bot]', type: 'Bot' }, body: prevAiWithCarried }],
  });
  await triagePullRequest({
    client: carriedClient,
    config: autoConfig({ ai: { autoReview: 'always', inline: false, verify: false, agentic: false } }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model: makeFakeModel([]),
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(carriedClient.createdReviews.length, 0);

  // 9. Head SHA changing during runAiReview prevents posting stale APPROVE.
  let pullCount = 0;
  const raceClient = makeClient({
    pullImpl: async () => {
      pullCount++;
      return {
        ...raceClient.pr,
        head: {
          ...raceClient.pr.head,
          sha: pullCount >= 4 ? 'cccccccccccccccccccccccccccccccccccccccc' : raceClient.pr.head.sha,
        },
      };
    },
  });
  await triagePullRequest({
    client: raceClient,
    config: autoConfig({ ai: { autoReview: 'always', inline: false, verify: false, agentic: false } }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    model: makeFakeModel([]),
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(raceClient.createdReviews.length, 0);

  // 10. Suppressed stack-sensitive path (effective.paths.sensitive) still blocks auto-approve.
  const stackSensitiveClient = makeClient({
    files: [
      {
        filename: 'electron/preload.js',
        status: 'modified',
        sha: 'aaaa111122223333',
        additions: 2,
        deletions: 1,
        changes: 3,
        patch: '@@ -1,1 +1,2 @@\n-const x = 1;\n+const x = 2;',
      },
    ],
    treeFiles: ['electron/preload.js', 'package.json'],
  });
  stackSensitiveClient.fileAt = async file => {
    if (file === 'package.json') {
      return JSON.stringify({ dependencies: { electron: '^35.0.0' } });
    }
    if (file === '.github/centinela/learnings.json') {
      return JSON.stringify({
        version: 1,
        suppressions: [{ ruleId: 'sensitive-paths', path: 'electron/preload.js' }],
        learnings: [],
      });
    }
    return null;
  };
  await triagePullRequest({
    client: stackSensitiveClient,
    config: autoConfig({ autoApprove: { enabled: true, paths: ['electron/**'] } }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(stackSensitiveClient.createdReviews.length, 0);
});

test('Finding 1: non-maintainer /centinela recheck cannot override manual dismissal; maintainer can', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const dismissedByHuman = {
    id: 801,
    state: 'DISMISSED',
    commit_id: head,
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: head, baseRef: 'main' }),
  };

  // External PR author runs /centinela recheck -> blocked from re-approving.
  const authorClient = makeClient({ reviews: [dismissedByHuman], collaboratorPermission: 'read' });
  await runCommand({
    command: {
      name: 'recheck',
      login: 'outside-dev',
      association: 'CONTRIBUTOR',
      itemAuthor: 'outside-dev',
      commentId: 11,
      language: 'en',
    },
    options: {
      client: authorClient,
      config: autoConfig(),
      number: 77,
      dryRun: false,
      force: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      eventName: 'issue_comment',
      defaultBranch: true,
      log: () => {},
    },
    kind: 'pr',
    env: {},
  });
  assert.equal(authorClient.createdReviews.length, 0);

  // Verified maintainer runs /centinela recheck -> allowed to re-approve.
  const maintClient = makeClient({ reviews: [dismissedByHuman], collaboratorPermission: 'read' });
  maintClient.collaboratorPermission = async login => (login === 'maint' ? 'write' : 'read');
  await runCommand({
    command: {
      name: 'recheck',
      login: 'maint',
      association: 'MEMBER',
      itemAuthor: 'outside-dev',
      commentId: 12,
      language: 'en',
    },
    options: {
      client: maintClient,
      config: autoConfig(),
      number: 77,
      dryRun: false,
      force: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      eventName: 'issue_comment',
      defaultBranch: true,
      log: () => {},
    },
    kind: 'pr',
    env: {},
  });
  assert.equal(maintClient.createdReviews.length, 1);
});

test('Finding 2: manual AI findings block auto-approve and trigger dismissal even when ai.autoReview is off', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const activeReview = {
    id: 811,
    state: 'APPROVED',
    commit_id: head,
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: head, baseRef: 'main' }),
  };
  const manualAiFindings = renderAiComment({
    head,
    language: 'en',
    model: 'claude-sonnet-5-5',
    outcome: {
      result: {
        summary: 'Found a defect.',
        findings: [
          {
            file: 'docs/guide.md',
            line: 2,
            category: 'correctness',
            severity: 'maintainer',
            title: 'Broken command',
            detail: 'Flag does not exist.',
          },
        ],
      },
    },
    files: ['docs/guide.md'],
    findingsMarker: serializeFindings([
      {
        file: 'docs/guide.md',
        line: 2,
        category: 'correctness',
        severity: 'maintainer',
        title: 'Broken command',
        detail: 'Flag does not exist.',
      },
    ]),
  });

  // 1. With active approval and dismiss succeeding: dismisses approval and posts no new approval.
  const dismissOk = makeClient({
    reviews: [activeReview],
    comments: [{ id: 21, user: { login: 'centinela[bot]', type: 'Bot' }, body: manualAiFindings }],
  });
  await triagePullRequest({
    client: dismissOk,
    config: autoConfig({ ai: { autoReview: 'off' } }),
    number: 77,
    dryRun: false,
    force: false,
    action: 'edited',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.deepEqual(dismissOk.dismissedReviews.map(d => d.id), [811]);
  assert.equal(dismissOk.createdReviews.length, 0);

  // 2. With active approval and dismiss failing: never posts success; locks status to failure.
  const dismissFail = makeClient({
    reviews: [activeReview],
    comments: [{ id: 22, user: { login: 'centinela[bot]', type: 'Bot' }, body: manualAiFindings }],
    dismissReviewImpl: async () => {
      throw Object.assign(new Error('422 Unprocessable Entity'), { status: 422 });
    },
  });
  await triagePullRequest({
    client: dismissFail,
    config: autoConfig({ ai: { autoReview: 'off' } }),
    number: 77,
    dryRun: false,
    force: false,
    action: 'edited',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(dismissFail.createdReviews.length, 0);
  assert.ok(
    dismissFail.statuses.every(s => s.state !== 'success'),
    `must never post success when dismissal fails, got: ${JSON.stringify(dismissFail.statuses)}`
  );
  assert.equal(dismissFail.statuses.at(-1)?.state, 'failure');
});

test('Finding 3: green status never precedes dismissal failure and dismissActiveForPr fails closed on reviews() error', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const activeSameHead = {
    id: 821,
    state: 'APPROVED',
    commit_id: head,
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: head, baseRef: 'main' }),
  };

  // 1. Same-head ineligibility (open thread, narrowed paths) with failing dismissReview must NEVER post success first.
  for (const scenario of [
    {
      name: 'openThreads > 0',
      clientOpts: {
        reviews: [activeSameHead],
        threads: [
          {
            id: 't-open',
            isResolved: false,
            isOutdated: false,
            path: 'docs/guide.md',
            comments: { nodes: [{ id: 'c1', author: { login: 'reviewer', __typename: 'User' }, body: 'Fix this.' }] },
          },
        ],
      },
      config: autoConfig(),
    },
    {
      name: 'narrowed paths',
      clientOpts: { reviews: [activeSameHead] },
      config: autoConfig({ autoApprove: { enabled: true, paths: ['changelog/**'] } }),
    },
  ]) {
    const c = makeClient({
      ...scenario.clientOpts,
      dismissReviewImpl: async () => {
        throw Object.assign(new Error('422 Unprocessable Entity'), { status: 422 });
      },
    });
    await triagePullRequest({
      client: c,
      config: scenario.config,
      number: 77,
      dryRun: false,
      force: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      eventName: 'pull_request_target',
      defaultBranch: true,
      log: () => {},
    });
    assert.ok(
      c.statuses.every(s => s.state !== 'success'),
      `${scenario.name}: must never post success before/after dismissal failure, got ${JSON.stringify(c.statuses)}`
    );
    assert.equal(c.statuses.at(-1)?.state, 'failure', `${scenario.name}: must post failure`);
  }

  // 2. dismissActiveForPr failing closed when client.reviews() rejects across paused, draft, isAutomation, skip, pause command, and runAiReview.
  for (const earlyCase of [
    { name: 'paused', prOverrides: { labels: [{ name: 'centinela: paused' }] }, config: autoConfig() },
    { name: 'draft', prOverrides: { draft: true }, config: autoConfig() },
    { name: 'isAutomation', prOverrides: { user: { login: 'dependabot[bot]' } }, config: autoConfig() },
    { name: 'skip', prOverrides: { labels: [] }, config: autoConfig({ mode: 'team' }) },
  ]) {
    const c = makeClient({
      prOverrides: earlyCase.prOverrides,
      reviewsImpl: async () => {
        throw new Error('503 Service Unavailable');
      },
    });
    await triagePullRequest({
      client: c,
      config: earlyCase.config,
      number: 77,
      dryRun: false,
      force: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      eventName: 'pull_request_target',
      defaultBranch: true,
      log: () => {},
    });
    assert.ok(
      c.statuses.every(s => s.state !== 'success'),
      `${earlyCase.name}: reviews() error must never post success`
    );
    assert.equal(c.statuses.at(-1)?.state, 'failure', `${earlyCase.name}: reviews() error must lock failure`);
  }

  // /centinela pause with reviews() error locks failure.
  const pauseErrClient = makeClient({
    collaboratorPermission: 'write',
    reviewsImpl: async () => {
      throw new Error('503 Service Unavailable');
    },
  });
  await runCommand({
    command: { name: 'pause', login: 'maint', association: 'MEMBER', commentId: 13, language: 'en' },
    options: {
      client: pauseErrClient,
      config: autoConfig(),
      number: 77,
      dryRun: false,
      botLogin: 'centinela[bot]',
      log: () => {},
    },
    kind: 'pr',
    env: {},
  });
  assert.equal(pauseErrClient.statuses.at(-1)?.state, 'failure');

  // runAiReview with findings and reviews() error locks failure and sets dismissFailed.
  const aiErrClient = makeClient({
    reviewsImpl: async () => {
      throw new Error('503 Service Unavailable');
    },
  });
  const aiRes = await runAiReview({
    options: {
      client: aiErrClient,
      config: autoConfig({ ai: { inline: false } }),
      number: 77,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: 'acme/repo',
      version: 'v1',
      log: () => {},
    },
    again: true,
    tier: 'deep',
    env: {},
    model: makeFakeModel([
      {
        file: 'docs/guide.md',
        line: 2,
        category: 'correctness',
        severity: 'maintainer',
        title: 'Defect',
        detail: 'Fix.',
      },
    ]),
  });
  assert.equal(aiRes.dismissFailed, true);
  assert.equal(aiErrClient.statuses.at(-1)?.state, 'failure');
});

test('Finding 4: unchanged fast-path revokes auto-approval on new open review threads or reviewThreads error', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  let currentReviews = [];
  let currentThreads = [];
  let failThreads = false;
  const client = makeClient({
    reviewsImpl: async () => currentReviews,
    reviewThreadsImpl: async () => {
      if (failThreads) throw new Error('GraphQL 502');
      return currentThreads;
    },
  });
  const baseRun = {
    client,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  };

  // Run 1: clean PR gets auto-approved.
  await triagePullRequest(baseRun);
  assert.equal(client.createdReviews.length, 1);
  currentReviews = [
    {
      id: 831,
      state: 'APPROVED',
      commit_id: head,
      user: { login: 'centinela[bot]', type: 'Bot' },
      body: client.createdReviews[0].review.body,
    },
  ];

  // Run 2: new open review thread appears without changing PR title/body/SHA -> must revoke approval.
  currentThreads = [
    {
      id: 't-new',
      isResolved: false,
      isOutdated: false,
      path: 'docs/guide.md',
      comments: {
        nodes: [{ id: 'c2', author: { login: 'human', __typename: 'User' }, body: 'Please clarify.' }],
      },
    },
  ];
  await triagePullRequest({ ...baseRun, eventName: 'pull_request_review_comment' });
  assert.deepEqual(client.dismissedReviews.map(d => d.id), [831]);

  // Run 3: reviewThreads failure on unchanged event with active approval fails closed and revokes.
  client.dismissedReviews.length = 0;
  currentThreads = [];
  failThreads = true;
  await triagePullRequest(baseRun);
  assert.deepEqual(client.dismissedReviews.map(d => d.id), [831]);
});

test('Finding 5: AUTO_APPROVE_MARKER and AUTO_APPROVE_META_RE are anchored strictly to leading header', () => {
  const spoofedReview = {
    id: 841,
    state: 'APPROVED',
    commit_id: 'aaa',
    submitted_at: '2026-12-26T11:59:00Z',
    user: { login: 'other-bot[bot]', type: 'Bot' },
    body: `Quoted PR text:\n${AUTO_APPROVE_MARKER}\n<!-- centinela-auto-approve-meta base=main -->`,
  };
  assert.equal(isCentinelaAutoApproveReview(spoofedReview, null), false);
  assert.equal(readAutoApproveBase(spoofedReview.body), null);
  assert.equal(
    readAutoApproveBase(`<!-- centinela-auto-approve-meta base=main -->\nNot preceded by marker`),
    null
  );
  assert.equal(
    readAutoApproveBase(`${AUTO_APPROVE_MARKER}\nExtra line\n<!-- centinela-auto-approve-meta base=main -->`),
    null
  );

  // Legitimate header still parses cleanly.
  const legitBody = renderAutoApproveBody({ sha: 'aaa', baseRef: 'main' });
  assert.equal(
    isCentinelaAutoApproveReview({ user: { login: 'centinela[bot]', type: 'Bot' }, body: legitBody }, 'centinela[bot]'),
    true
  );
  assert.equal(readAutoApproveBase(legitBody), 'main');

  // AI quota must NOT ignore a Centinela AI review that quotes AUTO_APPROVE_MARKER mid-body.
  const now = Date.parse('2026-12-26T12:00:00Z');
  const aiQuotingMarker = {
    id: 842,
    state: 'COMMENTED',
    submitted_at: new Date(now - 60_000).toISOString(),
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: `<!-- centinela-ai head=aaa -->\nSummary quoting ${AUTO_APPROVE_MARKER}`,
  };
  const quota = checkAutoReviewQuota({
    reviews: [aiQuotingMarker],
    botLogin: 'centinela[bot]',
    now,
    config: resolveConfig({ ai: { maxAutoReviewsPerHour: 1, maxAutoReviewsPerPr: 1 } }),
  });
  assert.equal(quota.allowed, false);
  assert.equal(quota.total, 1);
});

test('Finding 6: maintainer APPROVED review on external PR preserves Centinela auto-approval; CHANGES_REQUESTED dismisses it', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const activeAuto = {
    id: 851,
    state: 'APPROVED',
    commit_id: head,
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: head, baseRef: 'main' }),
  };
  const staleAuto = {
    id: 852,
    state: 'APPROVED',
    commit_id: '0000000000000000000000000000000000000000',
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: '0000000', baseRef: 'main' }),
  };

  // Unit check: planAutoApproveActions preserves matching active approval on untrusted-event, still dismisses stale.
  assert.deepEqual(
    planAutoApproveActions({
      reviews: [activeAuto, staleAuto],
      botLogin: 'centinela[bot]',
      headSha: head,
      baseRef: 'main',
      eligible: false,
      reason: 'untrusted-event',
    }),
    { dismiss: [staleAuto], approve: false }
  );

  // Unit check: CHANGES_REQUESTED is checked before untrusted-event.
  const crEval = evaluateAutoApprove({
    config: autoConfig(),
    files: [DOC_FILE],
    totals: { files: 1, commits: 1 },
    commits: [{ sha: 'c1', message: 'docs: fix', verified: true }],
    findings: [],
    aiStatus: 'not-required',
    reviews: [
      activeAuto,
      { id: 853, state: 'CHANGES_REQUESTED', commit_id: head, user: { login: 'maint', type: 'User' } },
    ],
    reviewsLoaded: true,
    openThreads: 0,
    threadsLoaded: true,
    defaultBranch: true,
    baseRef: 'main',
    repoDefaultBranch: 'main',
    eventName: 'pull_request_review',
    authorIsMaintainer: false,
  });
  assert.equal(crEval.eligible, false);
  assert.equal(crEval.reason, 'changes-requested');

  // End-to-end: maintainer submits APPROVED on external PR -> Centinela keeps its auto-approval.
  const maintApprovedClient = makeClient({
    reviews: [
      activeAuto,
      {
        id: 854,
        state: 'APPROVED',
        commit_id: head,
        author_association: 'MEMBER',
        user: { login: 'maint', type: 'User' },
      },
    ],
  });
  await triagePullRequest({
    client: maintApprovedClient,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    action: 'submitted',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_review',
    defaultBranch: true,
    log: () => {},
  });
  assert.deepEqual(maintApprovedClient.dismissedReviews, []);
  assert.equal(maintApprovedClient.createdReviews.length, 0);

  // End-to-end: human submits CHANGES_REQUESTED on external PR -> Centinela dismisses its auto-approval.
  const crClient = makeClient({
    reviews: [
      activeAuto,
      {
        id: 855,
        state: 'CHANGES_REQUESTED',
        commit_id: head,
        author_association: 'MEMBER',
        user: { login: 'maint', type: 'User' },
      },
    ],
  });
  await triagePullRequest({
    client: crClient,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    action: 'submitted',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_review',
    defaultBranch: true,
    log: () => {},
  });
  assert.deepEqual(crClient.dismissedReviews.map(d => d.id), [851]);
});

test('Finding 7: shipped workflows and init scaffold include auto-approve dismissal triggers', () => {
  const reusable = readFileSync(new URL('../.github/workflows/reusable-centinela.yml', import.meta.url), 'utf8');
  const workflow = readFileSync(new URL('../.github/workflows/centinela.yml', import.meta.url), 'utf8');
  const example = readFileSync(new URL('../examples/centinela.yml', import.meta.url), 'utf8');
  const initReusable = scaffoldForRepo({ dir: process.cwd(), mode: 'external', provider: 'auto' }).workflow;
  const initModels = scaffoldForRepo({ dir: process.cwd(), mode: 'external', provider: 'github-models' }).workflow;

  for (const [name, content] of [
    ['.github/workflows/centinela.yml', workflow],
    ['examples/centinela.yml', example],
    ['cli-init reusable', initReusable],
    ['cli-init github-models', initModels],
  ]) {
    assert.match(content, /converted_to_draft/, `${name} must include converted_to_draft trigger`);
  }

  for (const [name, content] of [
    ['.github/workflows/reusable-centinela.yml', reusable],
    ['examples/centinela.yml', example],
    ['cli-init github-models', initModels],
  ]) {
    assert.match(content, /centinela: paused/, `${name} must allow "centinela: paused" labeled event`);
    assert.match(
      content,
      /contains\(fromJSON\('\["approved",\s*"changes_requested"\]'\),\s*github\.event\.review\.state\)/,
      `${name} must allow changes_requested pull_request_review events`
    );
  }
});

test('Finding 8: auto=1 is cleared after AI error or too-large on the same head SHA', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  for (const prevOutcome of [{ error: 'api' }, { tooLarge: true }]) {
    const prevComment = renderAiComment({
      head,
      language: 'en',
      model: 'claude-sonnet-5-5',
      outcome: prevOutcome,
      files: ['docs/guide.md'],
    });
    let pullFilesCalls = 0;
    const c = makeClient({
      comments: [{ id: 30, user: { login: 'centinela[bot]', type: 'Bot' }, body: prevComment }],
    });
    const origPullFiles = c.pullFiles;
    c.pullFiles = async (...args) => {
      pullFilesCalls++;
      return origPullFiles(...args);
    };
    const logs = [];
    const runOpts = {
      client: c,
      config: autoConfig({ ai: { autoReview: 'always' } }),
      number: 77,
      dryRun: false,
      force: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      env: {},
      model: makeFakeModel([]),
      eventName: 'pull_request_target',
      defaultBranch: true,
      log: m => logs.push(m),
    };

    await triagePullRequest(runOpts);
    assert.equal(c.createdReviews.length, 0);
    assert.equal(readAutoPending(c.upsertedComments.at(-1)), false, 'auto=1 must be cleared on terminal AI failure');
    assert.equal(pullFilesCalls, 1);

    // Subsequent unchanged event must hit the unchanged fast-path (no second pullFiles call).
    await triagePullRequest(runOpts);
    assert.equal(pullFilesCalls, 1, 'subsequent unchanged run must use unchanged fast-path');
    assert.ok(logs.some(l => l.includes('unchanged')));
  }
});

test('Round-2 Finding 1: client.reviews() error fails closed on unchanged pull_request_review and ineligible synchronize', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  // (a) Unchanged pull_request_review when client.reviews() throws 503.
  let failReviews = false;
  let storedReviews = [];
  const unchangedClient = makeClient({
    reviewsImpl: async () => {
      if (failReviews) throw new Error('503 Service Unavailable');
      return storedReviews;
    },
  });
  const baseOpts = {
    client: unchangedClient,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    defaultBranch: true,
    log: () => {},
  };

  await triagePullRequest({ ...baseOpts, eventName: 'pull_request_target' });
  assert.equal(unchangedClient.createdReviews.length, 1);
  storedReviews = [
    {
      id: 871,
      state: 'APPROVED',
      commit_id: head,
      user: { login: 'centinela[bot]', type: 'Bot' },
      body: unchangedClient.createdReviews[0].review.body,
    },
  ];

  unchangedClient.statuses.length = 0;
  failReviews = true;
  await triagePullRequest({
    ...baseOpts,
    action: 'submitted',
    eventName: 'pull_request_review',
  });
  assert.ok(
    unchangedClient.statuses.every(s => s.state !== 'success'),
    `unchanged pull_request_review must never post success on reviews() error, got ${JSON.stringify(unchangedClient.statuses)}`
  );
  assert.equal(unchangedClient.statuses.at(-1)?.state, 'failure');

  // (a2) Pure unchanged fast-path (no auto=1 marker on existing summary) also skips fast-path and posts failure.
  assert.equal(readAutoPending(unchangedClient.upsertedComments.at(-1)), true);
  failReviews = false;
  await triagePullRequest({ ...baseOpts, recheck: true, eventName: 'pull_request_target' });
  assert.equal(readAutoPending(unchangedClient.upsertedComments.at(-1)), false);
  failReviews = true;
  unchangedClient.statuses.length = 0;
  await triagePullRequest({
    ...baseOpts,
    action: 'submitted',
    eventName: 'pull_request_review',
  });
  assert.ok(
    unchangedClient.statuses.every(s => s.state !== 'success'),
    `pure unchanged fast-path must never post success on reviews() error, got ${JSON.stringify(unchangedClient.statuses)}`
  );
  assert.equal(unchangedClient.statuses.at(-1)?.state, 'failure');
  assert.equal(readAutoPending(unchangedClient.upsertedComments.at(-1)), true);

  // (b) Changed ineligible synchronize outside autoApprove.paths when client.reviews() throws 503.
  const syncClient = makeClient({
    prOverrides: {
      head: {
        sha: 'cccccccccccccccccccccccccccccccccccccccc',
        ref: 'docs-fix',
        repo: { full_name: 'outside-dev/repo' },
      },
    },
    files: [
      {
        filename: 'src/helper.js',
        status: 'modified',
        sha: 'fedcba9876543210',
        additions: 3,
        deletions: 1,
        changes: 4,
        patch: '@@ -1,2 +1,4 @@\n-export const x = 1;\n+export const x = 2;\n+export const y = 3;',
      },
    ],
    reviewsImpl: async () => {
      throw new Error('503 Service Unavailable');
    },
  });
  await triagePullRequest({
    client: syncClient,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    action: 'synchronize',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(syncClient.createdReviews.length, 0);
  assert.ok(
    syncClient.statuses.every(s => s.state !== 'success'),
    `ineligible synchronize must never post success on reviews() error, got ${JSON.stringify(syncClient.statuses)}`
  );
  assert.equal(syncClient.statuses.at(-1)?.state, 'failure');

  // (c) When autoApprove is disabled, reviews() error does not trigger auto-approve failure lock.
  const disabledClient = makeClient({
    reviewsImpl: async () => {
      throw new Error('503 Service Unavailable');
    },
  });
  await triagePullRequest({
    client: disabledClient,
    config: resolveConfig({ language: { typos: false } }),
    number: 77,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: () => {},
  });
  assert.equal(disabledClient.statuses.at(-1)?.state, 'success');
});

test('Round-2 Finding 2: top-level human pull_request_review_comment dismisses active auto-approval and fails closed', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const base = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-prrc-'));
  try {
    const writeEvent = (name, payload) => {
      const p = path.join(dir, name);
      writeFileSync(p, JSON.stringify(payload), 'utf8');
      return p;
    };

    const humanEventPath = writeEvent('human-prrc.json', {
      action: 'created',
      pull_request: {
        number: 77,
        head: { sha: head },
        base: { sha: base, ref: 'main' },
      },
      comment: {
        id: 401,
        body: 'Please clarify this installation step.',
        in_reply_to_id: null,
        user: { login: 'reviewer', type: 'User' },
        author_association: 'MEMBER',
      },
    });
    const isolatedEnv = {
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: humanEventPath,
      GITHUB_SHA: base,
    };
    const target = parseTarget([], isolatedEnv);
    assert.equal(target.kind, 'pr');
    assert.equal(target.number, 77);
    assert.equal(target.conversation?.isReviewComment, true);
    assert.equal(target.conversation?.inReplyToId, null);

    const activeAuto = {
      id: 881,
      state: 'APPROVED',
      commit_id: head,
      user: { login: 'centinela[bot]', type: 'Bot' },
      body: renderAutoApproveBody({ sha: head, baseRef: 'main' }),
    };

    // (a) Active auto-approval is dismissed even when conversation replies are off.
    const client = makeClient({ reviews: [activeAuto] });
    await runConversation({
      options: {
        client,
        config: autoConfig({ conversation: { enabled: false } }),
        number: target.number,
        dryRun: false,
        action: target.action,
        eventHeadSha: target.eventHeadSha,
        botLogin: 'centinela[bot]',
        log: () => {},
      },
      conversation: target.conversation,
      env: isolatedEnv,
    });
    assert.deepEqual(client.dismissedReviews.map(d => d.id), [881]);
    assert.deepEqual(client.statuses, []);

    // (b) Dismissal failure (422 while review stays APPROVED) sets failure commit status.
    const failDismissClient = makeClient({
      reviews: [activeAuto],
      dismissReviewImpl: async () => {
        throw Object.assign(new Error('422 Unprocessable'), { status: 422 });
      },
    });
    await runConversation({
      options: {
        client: failDismissClient,
        config: autoConfig(),
        number: target.number,
        dryRun: false,
        action: target.action,
        eventHeadSha: target.eventHeadSha,
        botLogin: 'centinela[bot]',
        log: () => {},
      },
      conversation: target.conversation,
      env: isolatedEnv,
    });
    assert.equal(failDismissClient.statuses.at(-1)?.state, 'failure');
    assert.equal(failDismissClient.statuses.at(-1)?.sha, head);

    // (c) reviews() error fails closed and sets failure commit status.
    const failReadClient = makeClient({
      reviewsImpl: async () => {
        throw new Error('503 Service Unavailable');
      },
    });
    await runConversation({
      options: {
        client: failReadClient,
        config: autoConfig(),
        number: target.number,
        dryRun: false,
        action: target.action,
        eventHeadSha: target.eventHeadSha,
        botLogin: 'centinela[bot]',
        log: () => {},
      },
      conversation: target.conversation,
      env: isolatedEnv,
    });
    assert.equal(failReadClient.statuses.at(-1)?.state, 'failure');
    assert.equal(failReadClient.statuses.at(-1)?.sha, head);

    // (d) Bot top-level review comment does NOT dismiss auto-approval.
    const botEventPath = writeEvent('bot-prrc.json', {
      action: 'created',
      pull_request: {
        number: 77,
        head: { sha: head },
        base: { sha: base, ref: 'main' },
      },
      comment: {
        id: 402,
        body: 'Automated note.',
        in_reply_to_id: null,
        user: { login: 'other-bot[bot]', type: 'Bot' },
        author_association: 'NONE',
      },
    });
    const botEnv = {
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: botEventPath,
      GITHUB_SHA: base,
    };
    const botTarget = parseTarget([], botEnv);
    const botClient = makeClient({ reviews: [activeAuto] });
    await runConversation({
      options: {
        client: botClient,
        config: autoConfig(),
        number: botTarget.number,
        dryRun: false,
        action: botTarget.action,
        eventHeadSha: botTarget.eventHeadSha,
        botLogin: 'centinela[bot]',
        log: () => {},
      },
      conversation: botTarget.conversation,
      env: botEnv,
    });
    assert.deepEqual(botClient.dismissedReviews, []);
    assert.deepEqual(botClient.statuses, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Round-3 Finding 1: recovery rerun after transient reviews() failure dismisses stale approval, restores status, and clears auto=1', async () => {
  const head = 'cccccccccccccccccccccccccccccccccccccccc';
  const staleReview = {
    id: 900,
    state: 'APPROVED',
    commit_id: '0000000000000000000000000000000000000000',
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: renderAutoApproveBody({ sha: '0000000', baseRef: 'main' }),
  };
  let failReviews = true;
  let storedReviews = [staleReview];
  const syncClient = makeClient({
    prOverrides: {
      head: {
        sha: head,
        ref: 'docs-fix',
        repo: { full_name: 'outside-dev/repo' },
      },
    },
    files: [
      {
        filename: 'src/helper.js',
        status: 'modified',
        sha: 'fedcba9876543210',
        additions: 3,
        deletions: 1,
        changes: 4,
        patch: '@@ -1,2 +1,4 @@\n-export const x = 1;\n+export const x = 2;\n+export const y = 3;',
      },
    ],
    reviewsImpl: async () => {
      if (failReviews) throw new Error('503 Service Unavailable');
      return storedReviews;
    },
  });
  const logs = [];
  const opts = {
    client: syncClient,
    config: autoConfig(),
    number: 77,
    dryRun: false,
    force: false,
    action: 'synchronize',
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    eventName: 'pull_request_target',
    defaultBranch: true,
    log: m => logs.push(m),
  };

  // Run 1: transient reviews() 503 fails closed with failure status and sets auto=1 for recovery.
  await triagePullRequest(opts);
  assert.equal(syncClient.createdReviews.length, 0);
  assert.equal(syncClient.statuses.at(-1)?.state, 'failure');
  assert.equal(readAutoPending(syncClient.upsertedComments.at(-1)), true);

  // Run 2: reviews() recovers with stale review 900 -> dismisses [900], restores success status, clears auto=1.
  failReviews = false;
  syncClient.statuses.length = 0;
  await triagePullRequest(opts);
  assert.deepEqual(
    syncClient.dismissedReviews.map(d => d.id),
    [900]
  );
  assert.equal(syncClient.statuses.at(-1)?.state, 'success');
  assert.equal(readAutoPending(syncClient.upsertedComments.at(-1)), false);
  assert.equal(syncClient.createdReviews.length, 0);

  // Run 3: subsequent unchanged rerun takes the unchanged fast-path cleanly.
  storedReviews = [];
  const upsertsBefore = syncClient.upsertedComments.length;
  syncClient.statuses.length = 0;
  logs.length = 0;
  await triagePullRequest(opts);
  assert.equal(syncClient.upsertedComments.length, upsertsBefore);
  assert.deepEqual(syncClient.statuses, []);
  assert.ok(logs.some(l => l.includes('unchanged')));
});

test('Round-3 Finding 2: top-level review comment on merged/closed PR does not dismiss or stamp failure', async () => {
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const base = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-prrc-closed-'));
  try {
    const writeEvent = (name, payload) => {
      const p = path.join(dir, name);
      writeFileSync(p, JSON.stringify(payload), 'utf8');
      return p;
    };
    const activeAuto = {
      id: 882,
      state: 'APPROVED',
      commit_id: head,
      user: { login: 'centinela[bot]', type: 'Bot' },
      body: renderAutoApproveBody({ sha: head, baseRef: 'main' }),
    };

    // (a) Payload omits pull_request.state; client.pull() returns merged/closed PR.
    const noStatePath = writeEvent('no-state.json', {
      action: 'created',
      pull_request: {
        number: 77,
        head: { sha: head },
        base: { sha: base, ref: 'main' },
      },
      comment: {
        id: 501,
        body: 'Post-merge follow-up note.',
        in_reply_to_id: null,
        user: { login: 'reviewer', type: 'User' },
        author_association: 'MEMBER',
      },
    });
    const noStateEnv = {
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: noStatePath,
      GITHUB_SHA: base,
    };
    const noStateTarget = parseTarget([], noStateEnv);
    assert.equal(noStateTarget.prState, null);

    let dismissCallsA = 0;
    const mergedClient = makeClient({
      prOverrides: { state: 'closed', merged: true },
      reviews: [activeAuto],
      dismissReviewImpl: async () => {
        dismissCallsA++;
        throw Object.assign(new Error('422 Unprocessable'), { status: 422 });
      },
    });
    await runConversation({
      options: {
        client: mergedClient,
        config: autoConfig(),
        number: noStateTarget.number,
        dryRun: false,
        action: noStateTarget.action,
        eventHeadSha: noStateTarget.eventHeadSha,
        prState: noStateTarget.prState,
        botLogin: 'centinela[bot]',
        log: () => {},
      },
      conversation: noStateTarget.conversation,
      env: noStateEnv,
    });
    assert.equal(dismissCallsA, 0);
    assert.deepEqual(mergedClient.statuses, []);

    // (b) Payload has pull_request.state === 'closed' -> short-circuits before pull/dismiss/setStatus.
    const closedPath = writeEvent('closed.json', {
      action: 'created',
      pull_request: {
        number: 77,
        state: 'closed',
        merged: true,
        head: { sha: head },
        base: { sha: base, ref: 'main' },
      },
      comment: {
        id: 502,
        body: 'Another post-merge note.',
        in_reply_to_id: null,
        user: { login: 'reviewer', type: 'User' },
        author_association: 'MEMBER',
      },
    });
    const closedEnv = {
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: closedPath,
      GITHUB_SHA: base,
    };
    const closedTarget = parseTarget([], closedEnv);
    assert.equal(closedTarget.prState, 'closed');

    let pullCallsB = 0;
    let dismissCallsB = 0;
    const closedClient = makeClient({
      prOverrides: { state: 'closed', merged: true },
      reviews: [activeAuto],
      pullImpl: async () => {
        pullCallsB++;
        return { number: 77, state: 'closed', merged: true, head: { sha: head } };
      },
      dismissReviewImpl: async () => {
        dismissCallsB++;
        throw Object.assign(new Error('422 Unprocessable'), { status: 422 });
      },
    });
    await runConversation({
      options: {
        client: closedClient,
        config: autoConfig(),
        number: closedTarget.number,
        dryRun: false,
        action: closedTarget.action,
        eventHeadSha: closedTarget.eventHeadSha,
        prState: closedTarget.prState,
        botLogin: 'centinela[bot]',
        log: () => {},
      },
      conversation: closedTarget.conversation,
      env: closedEnv,
    });
    assert.equal(pullCallsB, 0);
    assert.equal(dismissCallsB, 0);
    assert.deepEqual(closedClient.statuses, []);

    // (c) Payload has state === 'open', but PR merged/closed by the time pull() runs.
    const racedPath = writeEvent('raced.json', {
      action: 'created',
      pull_request: {
        number: 77,
        state: 'open',
        head: { sha: head },
        base: { sha: base, ref: 'main' },
      },
      comment: {
        id: 503,
        body: 'Comment right as PR merged.',
        in_reply_to_id: null,
        user: { login: 'reviewer', type: 'User' },
        author_association: 'MEMBER',
      },
    });
    const racedEnv = {
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: racedPath,
      GITHUB_SHA: base,
    };
    const racedTarget = parseTarget([], racedEnv);
    assert.equal(racedTarget.prState, 'open');

    let dismissCallsC = 0;
    const racedClient = makeClient({
      prOverrides: { state: 'closed', merged: true },
      reviews: [activeAuto],
      dismissReviewImpl: async () => {
        dismissCallsC++;
        throw Object.assign(new Error('422 Unprocessable'), { status: 422 });
      },
    });
    await runConversation({
      options: {
        client: racedClient,
        config: autoConfig(),
        number: racedTarget.number,
        dryRun: false,
        action: racedTarget.action,
        eventHeadSha: racedTarget.eventHeadSha,
        prState: racedTarget.prState,
        botLogin: 'centinela[bot]',
        log: () => {},
      },
      conversation: racedTarget.conversation,
      env: racedEnv,
    });
    assert.equal(dismissCallsC, 0);
    assert.deepEqual(racedClient.statuses, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
