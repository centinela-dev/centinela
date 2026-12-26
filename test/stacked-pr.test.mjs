import assert from 'node:assert/strict';
import test from 'node:test';
import { runAiReview, triagePullRequest } from '../src/centinela.mjs';
import {
  AI_BASE_MARKER,
  AI_STACK_MARKER,
  buildPrompt,
  findingFingerprint,
  inlineComment,
  openParentFingerprints,
  readAiBase,
  readAiBlobs,
  readAiCost,
  readAiFindings,
  readAiHead,
  readAiRunTimestamps,
  readAiStack,
  renderAiComment,
  selectStackedFiles,
  serializeBaseRef,
  serializeBlobMap,
  serializeFindings,
} from '../src/lib/ai.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { reviewKey } from '../src/lib/core.mjs';
import { collectHygiene, detectStackedParent } from '../src/lib/hygiene.mjs';
import { renderComment } from '../src/lib/render.mjs';

const REPO = 'acme/widget';
const BASE_REPO = { id: 100, full_name: REPO, default_branch: 'main' };
const FORK_REPO = { id: 200, full_name: 'contrib/widget', default_branch: 'main' };

const SHA_A = 'aaaaaaaaaaaa1111111111111111111111111111';
const SHA_B = 'bbbbbbbbbbbb2222222222222222222222222222';
const SHA_C = 'cccccccccccc3333333333333333333333333333';
const BLOB_A = '111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BLOB_A2 = '111111111112aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BLOB_B = '222222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const BLOB_C = '333333333333cccccccccccccccccccccccccccc';

function makeFile(filename, sha, patch = '@@ -1,0 +1,2 @@\n+export const x = 1;\n', status = 'added') {
  return { filename, sha, status, additions: 2, deletions: 0, patch };
}

function makeAiBody({
  head = SHA_A,
  baseRef = null,
  files = [],
  findings = [],
  stackedParents = [],
  runTimestamps = [],
  cost = null,
  tooLarge = false,
  error = null,
} = {}) {
  const blobs = !tooLarge && !error && files.length ? serializeBlobMap(files) : null;
  const outcome = tooLarge
    ? { tooLarge: true }
    : error
      ? { error }
      : { result: { summary: 'Reviewed.', findings }, model: 'claude-sonnet-4-6' };
  return renderAiComment({
    head,
    baseRef,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome,
    files: files.map(f => f.filename),
    blobs,
    runTimestamps,
    cost,
    findingsMarker: serializeFindings(findings),
    stackedParents,
  });
}

function makeMockModel(findingsOrFn) {
  const calls = [];
  const model = {
    provider: 'anthropic',
    capabilities: { maxInputTokens: 180_000, supportsCaching: false },
    beta: {
      messages: {
        stream(req) {
          calls.push(req);
          return {
            async finalMessage() {
              const result =
                typeof findingsOrFn === 'function'
                  ? await findingsOrFn(req, calls.length)
                  : { summary: 'Looks good.', findings: findingsOrFn ?? [], linkedIssues: [] };
              return {
                model: 'claude-sonnet-4-6',
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: JSON.stringify(result) }],
                usage: { input_tokens: 500, output_tokens: 100 },
              };
            },
          };
        },
      },
    },
    messages: {
      async create(req) {
        // Verifier pass: keep every candidate finding as-is.
        const raw = String(req.messages?.[0]?.content ?? '');
        const match = raw.match(/<candidates>\n([\s\S]*?)\n<\/candidates>/);
        const candidates = match ? JSON.parse(match[1]) : [];
        return {
          model: 'claude-haiku-4-5',
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                decisions: candidates.map((c, index) => ({
                  index,
                  keep: true,
                  reason: 'Confirmed',
                  severity: c.severity ?? 'maintainer',
                })),
              }),
            },
          ],
          usage: { input_tokens: 100, output_tokens: 50 },
        };
      },
    },
  };
  return { model, calls };
}

test('detectStackedParent identifies base-branch stacks including hotfix branches and suppresses pr-overlap only for ancestors', async () => {
  const parentPr = {
    number: 10,
    state: 'open',
    title: 'feat(auth): add token helper for api clients',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'hotfix/auth-token', sha: SHA_A, repo: BASE_REPO },
  };
  const unrelatedPr = {
    number: 99,
    state: 'open',
    title: 'feat(billing): add invoice export utility for csv',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/billing', sha: '999999999999', repo: BASE_REPO },
  };
  const childPr = {
    number: 11,
    state: 'open',
    base: { ref: 'hotfix/auth-token', sha: SHA_A, repo: BASE_REPO },
    head: { ref: 'feat/auth-ui', sha: SHA_B, repo: BASE_REPO },
  };
  const commits = [
    { sha: SHA_A, message: 'feat(auth): add token helper for api clients' },
    { sha: SHA_B, message: 'feat(billing): add invoice export utility for csv' },
  ];

  const stack = detectStackedParent({
    pr: childPr,
    commits,
    openPulls: [parentPr, unrelatedPr],
    repo: REPO,
  });
  assert.equal(stack?.number, 10);
  assert.equal(stack?.kind, 'base-branch');
  assert.deepEqual(
    stack.ancestors.map(a => a.number),
    [10]
  );

  const cfg = resolveConfig({});
  const hygiene = await collectHygiene({
    client: { openPulls: async () => [parentPr, unrelatedPr] },
    pr: childPr,
    files: [],
    commits,
    basePaths: [],
    config: cfg,
    repo: REPO,
  });
  assert.equal(hygiene.openPullsOk, true);
  assert.equal(hygiene.stack?.number, 10);
  const overlaps = hygiene.findings.filter(f => f.id === 'pr-overlap');
  assert.deepEqual(
    overlaps.map(f => f.params.number),
    [99]
  );
});

test('detectStackedParent identifies commit-ancestor stacks (including fork-to-fork) and 3-PR chains', () => {
  const pr10 = {
    number: 10,
    state: 'open',
    title: 'feat(auth): add token helper for api clients',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/auth-1', sha: SHA_A, repo: FORK_REPO },
  };
  const pr11 = {
    number: 11,
    state: 'open',
    title: 'feat(auth): add middleware for token verification',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/auth-2', sha: SHA_B, repo: FORK_REPO },
  };
  const pr12 = {
    number: 12,
    state: 'open',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/auth-3', sha: SHA_C, repo: FORK_REPO },
  };
  const commits = [
    { sha: SHA_A, message: 'feat(auth): add token helper for api clients' },
    { sha: SHA_B, message: 'feat(auth): add middleware for token verification' },
    { sha: SHA_C, message: 'feat(auth): wire middleware into router' },
  ];

  const stack12 = detectStackedParent({
    pr: pr12,
    commits,
    openPulls: [pr10, pr11],
    repo: REPO,
  });
  assert.equal(stack12?.number, 11);
  assert.equal(stack12?.kind, 'commit-ancestor');
  assert.deepEqual(
    stack12.ancestors.map(a => a.number),
    [11, 10]
  );
});

test('detectStackedParent rejects fork branch-name spoofing, deleted forks, duplicate head SHA, integration branches, and closed parents', () => {
  const childTargetingFeat = {
    number: 11,
    state: 'open',
    base: { ref: 'feat/auth', sha: SHA_A, repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: BASE_REPO },
  };

  // Same branch name from a fork must NOT match Form 1.
  assert.equal(
    detectStackedParent({
      pr: childTargetingFeat,
      commits: [{ sha: SHA_B, message: 'feat: child work' }],
      openPulls: [
        {
          number: 10,
          state: 'open',
          base: { ref: 'main', repo: BASE_REPO },
          head: { ref: 'feat/auth', sha: 'dddddddddddd', repo: FORK_REPO },
        },
      ],
      repo: REPO,
    }),
    null
  );

  // Deleted fork (head.repo === null) must fail closed.
  assert.equal(
    detectStackedParent({
      pr: childTargetingFeat,
      commits: [{ sha: SHA_B, message: 'feat: child work' }],
      openPulls: [
        {
          number: 10,
          state: 'open',
          base: { ref: 'main', repo: BASE_REPO },
          head: { ref: 'feat/auth', sha: 'dddddddddddd', repo: null },
        },
      ],
      repo: REPO,
    }),
    null
  );

  // Duplicate PR with identical head.sha must NOT match Form 2.
  assert.equal(
    detectStackedParent({
      pr: {
        number: 11,
        state: 'open',
        base: { ref: 'main', repo: BASE_REPO },
        head: { ref: 'feat/dup', sha: SHA_A, repo: FORK_REPO },
      },
      commits: [{ sha: SHA_A, message: 'feat: identical commit' }],
      openPulls: [
        {
          number: 10,
          state: 'open',
          base: { ref: 'main', repo: BASE_REPO },
          head: { ref: 'feat/orig', sha: SHA_A, repo: BASE_REPO },
        },
      ],
      repo: REPO,
    }),
    null
  );

  // Long-lived integration branches (develop, main, release/1.0) must NOT match Form 1.
  for (const baseBranch of ['develop', 'main', 'release/1.0', 'staging']) {
    assert.equal(
      detectStackedParent({
        pr: {
          number: 20,
          state: 'open',
          base: { ref: baseBranch, sha: '000', repo: BASE_REPO },
          head: { ref: 'feat/unrelated', sha: SHA_B, repo: BASE_REPO },
        },
        commits: [{ sha: SHA_B, message: 'feat: unrelated feature' }],
        openPulls: [
          {
            number: 19,
            state: 'open',
            base: { ref: baseBranch === 'main' ? 'develop' : 'main', repo: BASE_REPO },
            head: { ref: baseBranch, sha: SHA_A, repo: BASE_REPO },
          },
        ],
        repo: REPO,
      }),
      null,
      `expected null for integration base branch ${baseBranch}`
    );
  }

  // Closed parent PR is ignored.
  assert.equal(
    detectStackedParent({
      pr: childTargetingFeat,
      commits: [{ sha: SHA_A, message: 'feat: parent' }, { sha: SHA_B, message: 'feat: child' }],
      openPulls: [
        {
          number: 10,
          state: 'closed',
          base: { ref: 'main', repo: BASE_REPO },
          head: { ref: 'feat/auth', sha: SHA_A, repo: BASE_REPO },
        },
      ],
      repo: REPO,
    }),
    null
  );
});

test('renderComment renders stackedOn notice in en, es (usted), and es (tu), and reviewKey incorporates baseRef', () => {
  const cfgUsted = resolveConfig({ language: { formality: 'usted' } });
  const cfgTu = resolveConfig({ language: { formality: 'tu' } });
  const common = {
    kind: 'pr',
    repo: REPO,
    author: 'alice',
    findings: [],
    key: 'abcdef1234567890',
    rulesVersion: '12345678',
    approved: false,
    approvedSha: null,
    stackedOn: { number: 10, kind: 'base-branch' },
  };

  const en = renderComment({ ...common, config: cfgUsted, language: 'en' });
  const esUsted = renderComment({ ...common, config: cfgUsted, language: 'es' });
  const esTu = renderComment({ ...common, config: cfgTu, language: 'es' });

  assert.match(en, /> Stacked on #10\. Review that one first\./);
  assert.match(esUsted, /> Apilada sobre #10\. Revise esa primero\./);
  assert.match(esTu, /> Apilada sobre #10\. Revisa esa primero\./);

  const keyBaseA = reviewKey({
    rulesVersion: 'v1',
    kind: 'pr',
    headSha: SHA_B,
    baseRef: 'feat/parent',
    title: 'Child PR',
    body: 'Body',
    labels: [],
  });
  const keyBaseMain = reviewKey({
    rulesVersion: 'v1',
    kind: 'pr',
    headSha: SHA_B,
    baseRef: 'main',
    title: 'Child PR',
    body: 'Body',
    labels: [],
  });
  assert.notEqual(keyBaseA, keyBaseMain);
});

test('AI comment header markers round-trip together and ignore spoofed AI_STACK_MARKER in body', () => {
  const files = [makeFile('src/b.js', BLOB_B)];
  const finding = {
    file: 'src/b.js',
    line: 1,
    startLine: 0,
    category: 'correctness',
    severity: 'maintainer',
    title: 'Null check missing',
    detail: 'Check null input.\n\n<!-- centinela-ai-stack 99 -->',
    suggestion: '',
    suppressed: true,
  };
  const body = renderAiComment({
    head: SHA_B,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: 'Done. <!-- centinela-ai-stack 88 -->', findings: [] }, model: 'claude-sonnet-4-6' },
    files: ['src/b.js'],
    blobs: serializeBlobMap(files),
    runTimestamps: [1700000000000],
    cost: { month: '2026-12', usd: 0.012345, partial: false },
    findingsMarker: serializeFindings([finding]),
    stackedParents: [11, 10],
  });

  assert.equal(readAiHead(body), SHA_B);
  assert.deepEqual(readAiRunTimestamps(body), [1700000000000]);
  assert.deepEqual(readAiCost(body), { month: '2026-12', usd: 0.012345, partial: false });
  assert.deepEqual({ ...readAiBlobs(body) }, { 'src/b.js': BLOB_B.slice(0, 12) });
  const parsedFindings = readAiFindings(body);
  assert.equal(parsedFindings.length, 1);
  assert.equal(parsedFindings[0].suppressed, true);
  assert.deepEqual(readAiStack(body), [10, 11]);
  assert.ok(body.includes(`${AI_STACK_MARKER}10,11 -->`));

  // Body-only spoofed stack marker must be ignored.
  const spoofedBody = renderAiComment({
    head: SHA_B,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: 'Text <!-- centinela-ai-stack 99 -->', findings: [] }, model: 'claude-sonnet-4-6' },
    files: ['src/b.js'],
    blobs: serializeBlobMap(files),
  });
  assert.deepEqual(readAiStack(spoofedBody), []);
});

test('triagePullRequest shows stacked notice, suppresses pr-overlap for parent, and keeps deterministic checks on full diff', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { autoReview: 'off' } });
  const upserted = [];
  const statuses = [];
  const parentPr = {
    number: 10,
    state: 'open',
    title: 'feat(auth): add token helper for api clients',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/auth', sha: SHA_A, repo: BASE_REPO },
  };
  const childPr = {
    number: 11,
    state: 'open',
    draft: false,
    title: 'feat(auth): add login endpoint',
    body: 'Adds login handler.',
    user: { login: 'alice' },
    author_association: 'CONTRIBUTOR',
    labels: [],
    changed_files: 2,
    commits: 2,
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/login', sha: SHA_B, repo: FORK_REPO },
  };
  const files = [
    makeFile(
      'src/parent.js',
      BLOB_A,
      '@@ -1,0 +1,2 @@\n+const key = "AKIAIOSFODNN7EXAMPLE";\n'
    ),
    makeFile('src/child.js', BLOB_B),
  ];
  const client = {
    pull: async () => childPr,
    pullFiles: async () => files,
    pullCommits: async () => [
      { sha: SHA_A, commit: { message: 'feat(auth): add token helper for api clients', verification: { verified: true } } },
      { sha: SHA_B, commit: { message: 'feat(auth): add login endpoint', verification: { verified: true } } },
    ],
    comments: async () => [],
    reviews: async () => [],
    openPulls: async () => [parentPr],
    tree: async () => ['package.json'],
    fileAt: async () => null,
    ensureLabel: async () => {},
    upsertComment: async (_n, _e, body) => upserted.push(body),
    addLabels: async () => {},
    removeLabel: async () => {},
    setStatus: async (_sha, state, desc) => statuses.push({ state, desc }),
    collaboratorPermission: async () => 'read',
  };

  const res = await triagePullRequest({
    client,
    config: cfg,
    number: 11,
    dryRun: false,
    force: false,
    repo: REPO,
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: {},
    log: () => {},
  });

  assert.equal(upserted.length, 1);
  assert.match(upserted[0], /> Stacked on #10\. Review that one first\./);
  assert.equal(res.findings.some(f => f.id === 'pr-overlap'), false);
  assert.equal(res.findings.some(f => f.id === 'secret'), true);
  assert.equal(statuses[0].state, 'failure');
});

test('non-stacked full review preserves Not shown for ignored/generated files in both user and dynamicUser', () => {
  const cfg = resolveConfig({});
  const prompt = buildPrompt({
    pr: { title: 'Update deps', body: '' },
    files: [
      makeFile('src/app.js', BLOB_B),
      makeFile('package-lock.json', BLOB_C, '@@ -1,0 +1,2 @@\n+{}\n'),
    ],
    contents: new Map([['src/app.js', 'export const x = 1;\n']]),
    stack: [],
    language: 'en',
    config: cfg,
  });

  assert.match(prompt.user, /Not shown \(generated, binary or too large\): package-lock\.json/);
  assert.match(prompt.dynamicUser, /Not shown \(generated, binary or too large\): package-lock\.json/);
});

test('runAiReview narrows commit-ancestor child PR, lists parent files safely, keeps related imports, and does not persist parent blobs', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false } });
  const parentFile = makeFile('src/parent`helper.js', BLOB_A, '@@ -1,0 +1,2 @@\n+export const helper = () => 1;\n');
  const modifiedParentFile = makeFile('src/shared.js', BLOB_A2, '@@ -1,0 +1,2 @@\n+export const shared = 2;\n');
  const childFile = makeFile(
    'src/child.js',
    BLOB_B,
    '@@ -1,0 +1,3 @@\n+import { helper } from "./parent`helper.js";\n+export const run = () => helper();\n'
  );
  const parentReviewedFiles = [
    parentFile,
    makeFile('src/shared.js', BLOB_A, '@@ -1,0 +1,2 @@\n+export const shared = 1;\n'),
  ];
  const parentPr = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/parent', sha: SHA_A, repo: FORK_REPO },
  };
  const childPr = {
    number: 11,
    state: 'open',
    title: 'feat: child',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: FORK_REPO },
  };
  const { model, calls } = makeMockModel([]);
  const upserted = [];
  const client = {
    pull: async () => childPr,
    pullFiles: async n => (n === 10 ? parentReviewedFiles : [parentFile, modifiedParentFile, childFile]),
    pullCommits: async () => [
      { sha: SHA_A, commit: { message: 'feat: parent' } },
      { sha: SHA_B, commit: { message: 'feat: child' } },
    ],
    openPulls: async () => [parentPr],
    comments: async n =>
      n === 10
        ? [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_A, files: parentReviewedFiles }) }]
        : [],
    reviewComments: async () => [],
    reviewThreads: async () => [],
    tree: async () => ['package.json'],
    fileAt: async file => {
      if (file === 'src/child.js') return 'import { helper } from "./parent`helper.js";\nexport const run = () => helper();\n';
      if (file === 'src/shared.js') return 'export const shared = 2;\n';
      if (file === 'src/parent`helper.js') return 'export const helper = () => 1;\n';
      return null;
    },
    upsertComment: async (_n, _e, body) => upserted.push(body),
  };

  const res = await runAiReview({
    options: { client, config: cfg, number: 11, dryRun: false, botLogin: 'centinela[bot]', repo: REPO, log: () => {} },
    env: {},
    model,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(res.prompt.files, ['src/shared.js', 'src/child.js']);
  assert.match(res.prompt.user, /<parent_pr_files parent="#10">/);
  assert.match(res.prompt.dynamicUser, /<parent_pr_files parent="#10">/);
  // Child imported parent-added module -> resolved via tracked into <related_files>.
  assert.match(res.prompt.user, /<related_files>[\s\S]*src\/parent`helper\.js/);
  // Rendered comment sanitizes backticks and lists parent-reviewed file.
  assert.match(upserted[0], /Reviewed in parent #10 \(unchanged\): `src\/parent'helper\.js`\./);
  // Parent file is NOT persisted in child's own blob map, while stack marker records #10.
  assert.deepEqual(
    { ...readAiBlobs(upserted[0]) },
    {
      'src/shared.js': BLOB_A2.slice(0, 12),
      'src/child.js': BLOB_B.slice(0, 12),
    }
  );
  assert.deepEqual(readAiStack(upserted[0]), [10]);
});

test('runAiReview sends parent file when modified after parent AI review, fails soft on unreviewed/errored parent, and respects --full vs --again', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false } });
  const fileAtHead = makeFile('src/a.js', BLOB_A2);
  const fileAtReview = makeFile('src/a.js', BLOB_A);
  const childFile = makeFile('src/b.js', BLOB_B);
  const parentPr = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
  };
  const childPr = {
    number: 11,
    state: 'open',
    title: 'feat: child',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: BASE_REPO },
  };

  // Case 1: Parent file changed after parent's AI review -> must NOT be omitted.
  const { model: m1 } = makeMockModel([]);
  const res1 = await runAiReview({
    options: {
      client: {
        pull: async () => childPr,
        pullFiles: async n => (n === 10 ? [fileAtHead] : [fileAtHead, childFile]),
        pullCommits: async () => [{ sha: SHA_A, commit: { message: 'p' } }, { sha: SHA_B, commit: { message: 'c' } }],
        openPulls: async () => [parentPr],
        comments: async n =>
          n === 10
            ? [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: 'oldsha1234', files: [fileAtReview] }) }]
            : [],
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const x = 1;\n',
        upsertComment: async () => {},
      },
      config: cfg,
      number: 11,
      dryRun: true,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m1,
  });
  assert.deepEqual(res1.prompt.files, ['src/a.js', 'src/b.js']);

  // Case 2: Parent AI comment failed (tooLarge) or comments() throws -> fails soft to full review.
  const { model: m2 } = makeMockModel([]);
  const res2 = await runAiReview({
    options: {
      client: {
        pull: async () => childPr,
        pullFiles: async () => [fileAtReview, childFile],
        pullCommits: async () => [{ sha: SHA_A, commit: { message: 'p' } }, { sha: SHA_B, commit: { message: 'c' } }],
        openPulls: async () => [parentPr],
        comments: async n => {
          if (n === 10) throw new Error('500 parent comments failed');
          return [];
        },
        reviewComments: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const x = 1;\n',
        upsertComment: async () => {},
      },
      config: cfg,
      number: 11,
      dryRun: true,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m2,
  });
  assert.deepEqual(res2.prompt.files, ['src/a.js', 'src/b.js']);

  // Case 3: full: true bypasses parent omission; again: true honors parent omission.
  const makeBaseClient = () => ({
    pull: async () => childPr,
    pullFiles: async n => (n === 10 ? [fileAtReview] : [fileAtReview, childFile]),
    pullCommits: async () => [{ sha: SHA_A, commit: { message: 'p' } }, { sha: SHA_B, commit: { message: 'c' } }],
    openPulls: async () => [parentPr],
    comments: async n =>
      n === 10
        ? [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_A, files: [fileAtReview] }) }]
        : [],
    reviewComments: async () => [],
    reviewThreads: async () => [],
    tree: async () => [],
    fileAt: async () => 'export const x = 1;\n',
    upsertComment: async () => {},
  });

  const resFull = await runAiReview({
    options: { client: makeBaseClient(), config: cfg, number: 11, dryRun: true, botLogin: 'centinela[bot]', repo: REPO, log: () => {} },
    full: true,
    env: {},
    model: makeMockModel([]).model,
  });
  assert.deepEqual(resFull.prompt.files, ['src/a.js', 'src/b.js']);

  const resAgain = await runAiReview({
    options: { client: makeBaseClient(), config: cfg, number: 11, dryRun: true, botLogin: 'centinela[bot]', repo: REPO, log: () => {} },
    again: true,
    env: {},
    model: makeMockModel([]).model,
  });
  assert.deepEqual(resAgain.prompt.files, ['src/b.js']);
});

test('child with all reviewable files identical to reviewed parent makes 0 LLM calls and renders parentOnly notice', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false } });
  const parentFile = makeFile('src/a.js', BLOB_A);
  const lockFile = makeFile('package-lock.json', BLOB_C, '@@ -1,0 +1,2 @@\n+{}\n');
  const parentPr = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
  };
  const childPr = {
    number: 11,
    state: 'open',
    title: 'feat: stacked only parent files',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: BASE_REPO },
  };
  const { model, calls } = makeMockModel([]);
  const upserted = [];
  const client = {
    pull: async () => childPr,
    pullFiles: async () => [parentFile, lockFile],
    pullCommits: async () => [{ sha: SHA_A, commit: { message: 'p' } }, { sha: SHA_B, commit: { message: 'c' } }],
    openPulls: async () => [parentPr],
    comments: async n =>
      n === 10
        ? [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_A, files: [parentFile] }) }]
        : [],
    reviewComments: async () => [],
    reviewThreads: async () => [],
    tree: async () => [],
    fileAt: async () => {
      throw new Error('should not fetch file contents when 0 reviewable files remain');
    },
    upsertComment: async (_n, _e, body) => upserted.push(body),
  };

  await runAiReview({
    options: { client, config: cfg, number: 11, dryRun: false, botLogin: 'centinela[bot]', repo: REPO, log: () => {} },
    env: {},
    model,
  });
  assert.equal(calls.length, 0);
  assert.equal(upserted.length, 1);
  assert.doesNotMatch(upserted[0], /No problems found/);
  assert.match(upserted[0], /already under review in the parent pull request/);
  assert.match(upserted[0], /Reviewed in parent #10 \(unchanged\): `src\/a\.js`\./);
  assert.deepEqual(readAiStack(upserted[0]), [10]);

  const dryRes = await runAiReview({
    options: { client, config: cfg, number: 11, dryRun: true, botLogin: 'centinela[bot]', repo: REPO, log: () => {} },
    env: {},
    model: null,
  });
  assert.deepEqual(dryRes.inline, []);
  assert.deepEqual(dryRes.prompt.files, []);
  assert.ok(dryRes.outcome.result);
});

test('incremental ordering preserves child own carried findings when child was reviewed before parent', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false } });
  const fileA = makeFile('src/a.js', BLOB_A);
  const fileB = makeFile('src/b.js', BLOB_B);
  const childPriorFinding = {
    file: 'src/a.js',
    line: 1,
    startLine: 0,
    category: 'correctness',
    severity: 'maintainer',
    title: 'Prior child finding on a.js',
    detail: 'Still applies.',
    suggestion: '',
  };
  const parentPr = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
  };
  const childPr = {
    number: 11,
    state: 'open',
    title: 'feat: child',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_C, repo: BASE_REPO },
  };
  const upserted = [];
  const { model } = makeMockModel([]);
  const client = {
    pull: async () => childPr,
    pullFiles: async n => (n === 10 ? [fileA] : [fileA, fileB]),
    pullCommits: async () => [{ sha: SHA_A, commit: { message: 'p' } }, { sha: SHA_C, commit: { message: 'c2' } }],
    openPulls: async () => [parentPr],
    comments: async n =>
      n === 10
        ? [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_A, files: [fileA] }) }]
        : [
            {
              id: 2,
              user: { login: 'centinela[bot]', type: 'Bot' },
              body: makeAiBody({ head: SHA_B, files: [fileA], findings: [childPriorFinding] }),
            },
          ],
    reviewComments: async () => [],
    reviewThreads: async () => [],
    tree: async () => [],
    fileAt: async () => 'export const b = 1;\n',
    upsertComment: async (_n, _e, body) => upserted.push(body),
  };

  await runAiReview({
    options: { client, config: cfg, number: 11, dryRun: false, botLogin: 'centinela[bot]', repo: REPO, log: () => {} },
    env: {},
    model,
  });
  assert.match(upserted[0], /Prior child finding on a\.js/);
});

test('stack drop on unchanged head triggers commit-ancestor review, re-renders base-branch suppressed finding with 0 LLM calls, and ignores failed openPulls', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false } });
  const fileA = makeFile('src/a.js', BLOB_A);
  const fileB = makeFile('src/b.js', BLOB_B);
  const childPr = {
    number: 11,
    state: 'open',
    title: 'feat: child',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: BASE_REPO },
  };

  // 1. commit-ancestor stack: parent #10 closed -> bypasses head match and reviews previously omitted fileA.
  const { model: m1, calls: calls1 } = makeMockModel([]);
  const existingCommitStack = makeAiBody({ head: SHA_B, files: [fileB], stackedParents: [10] });
  const upserted1 = [];
  await runAiReview({
    options: {
      client: {
        pull: async () => childPr,
        pullFiles: async () => [fileA, fileB],
        pullCommits: async () => [{ sha: SHA_A, commit: { message: 'p' } }, { sha: SHA_B, commit: { message: 'c' } }],
        openPulls: async () => [],
        comments: async () => [{ id: 2, user: { login: 'centinela[bot]', type: 'Bot' }, body: existingCommitStack }],
        reviewComments: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const a = 1;\n',
        upsertComment: async (_n, _e, body) => upserted1.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m1,
  });
  assert.equal(calls1.length, 1);
  assert.deepEqual(readAiStack(upserted1[0]), []);
  assert.deepEqual(
    { ...readAiBlobs(upserted1[0]) },
    {
      'src/a.js': BLOB_A.slice(0, 12),
      'src/b.js': BLOB_B.slice(0, 12),
    }
  );

  // 2. base-branch stack with suppressed finding: parent #10 closed -> 0 LLM calls, suppressed finding reappears!
  const suppressedFinding = {
    file: 'src/b.js',
    line: 1,
    startLine: 0,
    category: 'security',
    severity: 'maintainer',
    title: 'Unsanitized query',
    detail: 'Use parameterized SQL.',
    suggestion: '',
    suppressed: true,
  };
  const existingSuppressed = makeAiBody({
    head: SHA_B,
    files: [fileB],
    findings: [suppressedFinding],
    stackedParents: [10],
  });
  const { model: m2, calls: calls2 } = makeMockModel([]);
  const upserted2 = [];
  await runAiReview({
    options: {
      client: {
        pull: async () => childPr,
        pullFiles: async () => [fileB],
        pullCommits: async () => [{ sha: SHA_B, commit: { message: 'c' } }],
        openPulls: async () => [],
        comments: async () => [{ id: 2, user: { login: 'centinela[bot]', type: 'Bot' }, body: existingSuppressed }],
        reviewComments: async () => [],
        tree: async () => [],
        fileAt: async () => {
          throw new Error('should not fetch files on zero-LLM re-render');
        },
        upsertComment: async (_n, _e, body) => upserted2.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m2,
  });
  assert.equal(calls2.length, 0);
  assert.match(upserted2[0], /Unsanitized query/);
  assert.deepEqual(readAiStack(upserted2[0]), []);
  assert.equal(readAiFindings(upserted2[0])[0].suppressed, undefined);

  // 3. Rejected openPulls call (stackLookupOk === false) -> must NOT bypass head match (0 LLM calls, no upsert).
  const { model: m3, calls: calls3 } = makeMockModel([]);
  const upserted3 = [];
  await runAiReview({
    options: {
      client: {
        pull: async () => childPr,
        pullFiles: async () => [fileA, fileB],
        pullCommits: async () => [{ sha: SHA_A, commit: { message: 'p' } }, { sha: SHA_B, commit: { message: 'c' } }],
        openPulls: async () => {
          throw new Error('API outage');
        },
        comments: async () => [{ id: 2, user: { login: 'centinela[bot]', type: 'Bot' }, body: existingCommitStack }],
        reviewComments: async () => [],
        tree: async () => [],
        fileAt: async () => '',
        upsertComment: async (_n, _e, body) => upserted3.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m3,
  });
  assert.equal(calls3.length, 0);
  assert.equal(upserted3.length, 0);
});

test('3-PR stack omits ancestor files, catches 3-PR revert to grandparent blob, and ignores suppressed entries on middle parent', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false } });
  const fileA_10 = makeFile('src/a.js', BLOB_A);
  const fileA_11 = makeFile('src/a.js', BLOB_A2);
  const fileX_10 = makeFile('src/x.js', '444444444444xxxxxxxxxxxxxxxxxxxxxxxxxxxx');
  const fileB_11 = makeFile('src/b.js', BLOB_B);
  const fileC_12 = makeFile('src/c.js', BLOB_C);

  const pr10 = { number: 10, state: 'open', base: { ref: 'main', repo: BASE_REPO }, head: { ref: 'f1', sha: SHA_A, repo: BASE_REPO } };
  const pr11 = { number: 11, state: 'open', base: { ref: 'main', repo: BASE_REPO }, head: { ref: 'f2', sha: SHA_B, repo: BASE_REPO } };
  const pr12 = {
    number: 12,
    state: 'open',
    title: 'feat: third',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'f3', sha: SHA_C, repo: BASE_REPO },
  };

  // #12 reverts src/a.js back to #10's BLOB_A (differs from #11's BLOB_A2), keeps src/x.js (#10) and src/b.js (#11), adds src/c.js.
  const { model } = makeMockModel([]);
  const upserted = [];
  const res = await runAiReview({
    options: {
      client: {
        pull: async () => pr12,
        pullFiles: async n => {
          if (n === 10) return [fileA_10, fileX_10];
          if (n === 11) return [fileA_11, fileX_10, fileB_11];
          return [fileA_10, fileX_10, fileB_11, fileC_12];
        },
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: '1' } },
          { sha: SHA_B, commit: { message: '2' } },
          { sha: SHA_C, commit: { message: '3' } },
        ],
        openPulls: async () => [pr10, pr11],
        comments: async n => {
          if (n === 10) {
            return [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_A, files: [fileA_10, fileX_10] }) }];
          }
          if (n === 11) {
            return [{ id: 2, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_B, files: [fileA_11, fileB_11], stackedParents: [10] }) }];
          }
          return [];
        },
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const x = 1;\n',
        upsertComment: async (_n, _e, body) => upserted.push(body),
      },
      config: cfg,
      number: 12,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model,
  });

  // src/a.js (reverted to #10's blob, differs from #11's head) AND src/c.js MUST be reviewed; src/x.js (#10) and src/b.js (#11) omitted.
  assert.deepEqual(res.prompt.files, ['src/a.js', 'src/c.js']);
  assert.match(upserted[0], /Reviewed in parent #11 \(unchanged\): `src\/b\.js`\./);
  assert.match(upserted[0], /Reviewed in parent #10 \(unchanged\): `src\/x\.js`\./);
  assert.deepEqual(readAiStack(upserted[0]), [10, 11]);

  // Suppressed finding on #11 (from closed #10) must NOT suppress on #12.
  const suppressedOn11 = {
    file: 'src/c.js',
    line: 1,
    startLine: 0,
    category: 'correctness',
    severity: 'suggestion',
    title: 'Hidden on 11',
    detail: 'Was suppressed by 10.',
    suggestion: '',
    suppressed: true,
  };
  const fps11 = openParentFingerprints({
    comments: [{ id: 2, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_B, files: [fileB_11], findings: [suppressedOn11] }) }],
    reviewComments: [],
    threads: [],
    botLogin: 'centinela[bot]',
  });
  assert.equal(fps11.has(findingFingerprint(suppressedOn11)), false);
});

test('parent open findings skip duplicate inline and summary items, keep suppressed marker, report resolved=0, and fail-closed on spoofing or GraphQL 403', async () => {
  const inlineFinding = {
    file: 'src/child.js',
    line: 1,
    startLine: 0,
    category: 'security',
    severity: 'maintainer',
    title: 'Missing auth check',
    detail: 'Validate session.',
    suggestion: '',
  };
  const summaryFinding = {
    file: 'src/child.js',
    line: 1,
    startLine: 0,
    category: 'maintainability',
    severity: 'suggestion',
    title: 'Extract helper',
    detail: 'Avoid duplication.',
    suggestion: '',
  };
  const resolvedFinding = {
    file: 'src/child.js',
    line: 1,
    startLine: 0,
    category: 'correctness',
    severity: 'maintainer',
    title: 'Off by one',
    detail: 'Use < instead of <=.',
    suggestion: '',
  };
  const inlineFp = findingFingerprint(inlineFinding);
  const summaryFp = findingFingerprint(summaryFinding);
  const resolvedFp = findingFingerprint(resolvedFinding);

  const parentAiComment = {
    id: 100,
    user: { login: 'centinela[bot]', type: 'Bot' },
    body: makeAiBody({
      head: SHA_A,
      files: [makeFile('src/child.js', BLOB_A)],
      findings: [inlineFinding, summaryFinding, resolvedFinding],
    }),
  };
  const botReviewComments = [
    { id: 501, user: { login: 'centinela[bot]', type: 'Bot' }, body: inlineComment(inlineFinding, 'en') },
    { id: 502, user: { login: 'centinela[bot]', type: 'Bot' }, body: inlineComment(resolvedFinding, 'en') },
  ];
  const parentThreads = [
    {
      id: 't1',
      isResolved: false,
      comments: { nodes: [{ databaseId: 501, author: { login: 'centinela' }, body: inlineComment(inlineFinding, 'en') }] },
    },
    {
      id: 't2',
      isResolved: true,
      comments: { nodes: [{ databaseId: 502, author: { login: 'centinela' }, body: inlineComment(resolvedFinding, 'en') }] },
    },
  ];

  // Open inline + chill summary-only are suppressed; resolved inline is NOT suppressed.
  const openFps = openParentFingerprints({
    comments: [parentAiComment],
    reviewComments: botReviewComments,
    threads: parentThreads,
    botLogin: 'centinela[bot]',
  });
  assert.equal(openFps.has(inlineFp), true);
  assert.equal(openFps.has(summaryFp), true);
  assert.equal(openFps.has(resolvedFp), false);

  // GraphQL 403 (threads = []) with inline Bot review comments -> inline findings must NOT be suppressed (fail-safe).
  const fpsNoGraphql = openParentFingerprints({
    comments: [parentAiComment],
    reviewComments: botReviewComments,
    threads: [],
    botLogin: 'centinela[bot]',
  });
  assert.equal(fpsNoGraphql.has(inlineFp), false);
  assert.equal(fpsNoGraphql.has(resolvedFp), false);
  assert.equal(fpsNoGraphql.has(summaryFp), true);

  // Spoofed finding marker by a non-bot user -> ignored with botLogin set AND with botLogin === null.
  const spoofedReviewComments = [
    { id: 999, user: { login: 'attacker', type: 'User' }, body: inlineComment(inlineFinding, 'en') },
  ];
  const spoofedThreads = [
    {
      id: 't-spoof',
      isResolved: false,
      comments: { nodes: [{ databaseId: 999, author: { login: 'attacker' }, body: inlineComment(inlineFinding, 'en') }] },
    },
  ];
  assert.equal(
    openParentFingerprints({
      comments: [],
      reviewComments: spoofedReviewComments,
      threads: spoofedThreads,
      botLogin: 'centinela[bot]',
    }).size,
    0
  );
  assert.equal(
    openParentFingerprints({
      comments: [],
      reviewComments: spoofedReviewComments,
      threads: spoofedThreads,
      botLogin: null,
    }).size,
    0
  );
  // Spoofed thread with empty REST reviewComments and botLogin === null -> fail-closed.
  assert.equal(
    openParentFingerprints({
      comments: [],
      reviewComments: [],
      threads: spoofedThreads,
      botLogin: null,
    }).size,
    0
  );

  // End-to-end runAiReview on base-branch stack: suppresses parent-open findings in inline + summary,
  // keeps them in findingsMarker with suppressed: true, and reports resolved: 0 across consecutive runs.
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: true, profile: 'assertive' } });
  const parentPr = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
  };
  const childPr = {
    number: 11,
    state: 'open',
    title: 'feat: child',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: BASE_REPO },
  };
  const childFile = makeFile('src/child.js', BLOB_B);
  const postedReviews = [];
  const upserted = [];
  const runEvents = [];
  let childComment = null;

  const makeClient = () => ({
    pull: async () => childPr,
    pullFiles: async () => [childFile],
    pullCommits: async () => [{ sha: SHA_B, commit: { message: 'child' } }],
    openPulls: async () => [parentPr],
    comments: async n => (n === 10 ? [parentAiComment] : childComment ? [childComment] : []),
    reviewComments: async n => (n === 10 ? botReviewComments : []),
    reviewThreads: async n => (n === 10 ? parentThreads : []),
    tree: async () => [],
    fileAt: async () => 'export const x = 1;\n',
    createReview: async (_n, review) => postedReviews.push(review),
    upsertComment: async (_n, _e, body) => {
      upserted.push(body);
      childComment = { id: 200, user: { login: 'centinela[bot]', type: 'Bot' }, body };
    },
  });

  // Run 1: inlineFinding + summaryFinding suppressed; resolvedFinding posted inline & visible in summary.
  await runAiReview({
    options: {
      client: makeClient(),
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      authorIsMaintainer: true,
      onRunComplete: async ev => runEvents.push(ev),
      log: () => {},
    },
    env: {},
    model: makeMockModel([inlineFinding, summaryFinding, resolvedFinding]).model,
  });

  assert.equal(postedReviews.length, 1);
  assert.equal(postedReviews[0].comments.length, 1);
  assert.match(postedReviews[0].comments[0].body, /Off by one/);
  assert.doesNotMatch(upserted[0], /Missing auth check/);
  assert.doesNotMatch(upserted[0], /Extract helper/);
  assert.match(upserted[0], /Off by one/);
  assert.deepEqual(readAiStack(upserted[0]), [10]);
  const stored = readAiFindings(upserted[0]);
  assert.equal(stored.length, 3);
  assert.equal(stored.filter(f => f.suppressed === true).length, 2);

  // Run 2 (--again): resolved count must remain 0 (suppressed findings never overcounted as resolved).
  await runAiReview({
    options: {
      client: makeClient(),
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      authorIsMaintainer: true,
      onRunComplete: async ev => runEvents.push(ev),
      log: () => {},
    },
    again: true,
    env: {},
    model: makeMockModel([inlineFinding, summaryFinding, resolvedFinding]).model,
  });
  assert.equal(runEvents.length, 2);
  assert.equal(runEvents[1].counts.resolved, 0);
  assert.equal(runEvents[1].findings.length, 1);
});

test('selectStackedFiles excludes reviewable files matching parent blobs and ignores non-reviewable files', () => {
  const cfg = resolveConfig({});
  const res = selectStackedFiles({
    files: [
      makeFile('src/a.js', BLOB_A),
      makeFile('src/b.js', BLOB_B),
      makeFile('package-lock.json', BLOB_C, '@@ -1,0 +1,2 @@\n+{}\n'),
    ],
    parentBlobs: {
      'src/a.js': { blob: BLOB_A.slice(0, 12), number: 10 },
      'package-lock.json': { blob: BLOB_C.slice(0, 12), number: 10 },
    },
    config: cfg,
  });
  assert.deepEqual(
    res.targetFiles.map(f => f.filename),
    ['src/b.js']
  );
  assert.deepEqual(
    res.parentFiles.map(f => [f.filename, f.parentNumber]),
    [['src/a.js', 10]]
  );
});

test('renderAiComment renders Spanish parent-reviewed singular/plural and parentOnly, and failed reviewComments suppresses nothing', async () => {
  const esSingular = renderAiComment({
    head: SHA_B,
    language: 'es',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: '', findings: [] }, model: 'claude-sonnet-4-6' },
    files: [],
    parentReviewed: [{ number: 10, files: ['src/a.js'] }],
    parentOnly: true,
    stackedParents: [10],
  });
  assert.match(esSingular, /Todos los cambios revisables de esta pull request ya están en revisión en la pull request padre\./);
  assert.match(esSingular, /Revisado en la PR padre #10 \(sin cambios\): `src\/a\.js`\./);

  const esPlural = renderAiComment({
    head: SHA_B,
    language: 'es',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: 'Resumen.', findings: [] }, model: 'claude-sonnet-4-6' },
    files: ['src/c.js'],
    parentReviewed: [{ number: 10, files: ['src/a.js', 'src/b.js'] }],
    stackedParents: [10],
  });
  assert.match(esPlural, /Revisados en la PR padre #10 \(sin cambios\): `src\/a\.js`, `src\/b\.js`\./);

  // Failed client.reviewComments(10) must suppress nothing for #10 (even if parent has summary finding).
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false } });
  const finding = {
    file: 'src/child.js',
    line: 1,
    startLine: 0,
    category: 'maintainability',
    severity: 'suggestion',
    title: 'Extract helper',
    detail: 'Keep it small.',
    suggestion: '',
  };
  const parentPr = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
  };
  const childPr = {
    number: 11,
    state: 'open',
    title: 'feat: child',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: BASE_REPO },
  };
  const upserted = [];
  await runAiReview({
    options: {
      client: {
        pull: async () => childPr,
        pullFiles: async () => [makeFile('src/child.js', BLOB_B)],
        pullCommits: async () => [{ sha: SHA_B, commit: { message: 'child' } }],
        openPulls: async () => [parentPr],
        comments: async n =>
          n === 10
            ? [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_A, files: [makeFile('src/child.js', BLOB_A)], findings: [finding] }) }]
            : [],
        reviewComments: async n => {
          if (n === 10) throw new Error('500 reviewComments');
          return [];
        },
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const x = 1;\n',
        upsertComment: async (_n, _e, body) => upserted.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: makeMockModel([finding]).model,
  });
  assert.match(upserted[0], /Extract helper/);
  assert.equal(readAiFindings(upserted[0])[0].suppressed, undefined);
  assert.deepEqual(readAiStack(upserted[0]), [10]);
});

test('base-branch stack records ancestor and retargeting after parent close triggers triagePullRequest and runAiReview', async () => {
  const cfg = resolveConfig({
    mode: 'all',
    ai: { autoReview: 'tiered', agentic: false, inline: false },
    pullRequest: { sections: [], conventionalTitle: false, requireScreenshots: 'off' },
  });
  const parentPr = {
    number: 10,
    state: 'open',
    title: 'feat(auth): parent',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
  };
  const childFile = makeFile('src/child.js', BLOB_B);
  const parentVulnFile = makeFile('src/parent-vuln.js', BLOB_A);
  const childOnParent = {
    number: 11,
    state: 'open',
    draft: false,
    title: 'feat(auth): child',
    body: 'Child PR body.',
    user: { login: 'alice' },
    author_association: 'CONTRIBUTOR',
    labels: [],
    base: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: BASE_REPO },
  };

  // Step 1: Review base-branch child #11 with 0 omitted files and 0 suppressed findings.
  const firstUpserts = [];
  const { model: m1 } = makeMockModel([]);
  await runAiReview({
    options: {
      client: {
        pull: async () => childOnParent,
        pullFiles: async () => [childFile],
        pullCommits: async () => [{ sha: SHA_B, commit: { message: 'feat: child' } }],
        openPulls: async () => [parentPr],
        comments: async () => [],
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const x = 1;\n',
        upsertComment: async (_n, _e, body) => firstUpserts.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m1,
  });
  assert.equal(firstUpserts.length, 1);
  assert.deepEqual(readAiStack(firstUpserts[0]), [10]);

  // Step 2a: Parent #10 closes and #11 retargets to main on the SAME head.sha; pullFiles gains src/parent-vuln.js.
  const childRetargeted = {
    ...childOnParent,
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
  };
  const triageUpserts = [];
  const { model: m2, calls: calls2 } = makeMockModel([]);
  await triagePullRequest({
    client: {
      pull: async () => childRetargeted,
      pullFiles: async () => [parentVulnFile, childFile],
      pullCommits: async () => [
        { sha: SHA_A, commit: { message: 'feat: parent' } },
        { sha: SHA_B, commit: { message: 'feat: child' } },
      ],
      openPulls: async () => [],
      comments: async () => [
        { id: 100, user: { login: 'centinela[bot]', type: 'Bot' }, body: firstUpserts[0] },
      ],
      reviews: async () => [],
      reviewComments: async () => [],
      reviewThreads: async () => [],
      checkRuns: async () => [],
      tree: async () => ['package.json'],
      fileAt: async () => 'export const vuln = true;\n',
      ensureLabel: async () => {},
      addLabels: async () => {},
      removeLabel: async () => {},
      setStatus: async () => {},
      upsertComment: async (_n, _e, body) => triageUpserts.push(body),
    },
    config: cfg,
    number: 11,
    dryRun: false,
    botLogin: 'centinela[bot]',
    repo: REPO,
    version: 'test',
    env: {},
    model: m2,
    log: () => {},
  });
  assert.equal(calls2.length, 1);
  const aiUpsert = triageUpserts.find(body => readAiHead(body) === SHA_B);
  assert.ok(aiUpsert, 'triagePullRequest should have triggered runAiReview');
  assert.deepEqual(readAiStack(aiUpsert), []);
  assert.ok(Object.hasOwn(readAiBlobs(aiUpsert), 'src/parent-vuln.js'));

  // Step 2b: Even with a pre-existing AI comment lacking AI_STACK_MARKER, retargeting baseRef reviews newly exposed files on unchanged head.sha.
  const baseOnlyBody = makeAiBody({
    head: SHA_B,
    baseRef: 'feat/parent',
    files: [childFile],
    stackedParents: [],
  });
  const directUpserts = [];
  const { model: m3, calls: calls3 } = makeMockModel([]);
  const res3 = await runAiReview({
    options: {
      client: {
        pull: async () => childRetargeted,
        pullFiles: async () => [parentVulnFile, childFile],
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'feat: parent' } },
          { sha: SHA_B, commit: { message: 'feat: child' } },
        ],
        openPulls: async () => [],
        comments: async () => [
          { id: 101, user: { login: 'centinela[bot]', type: 'Bot' }, body: baseOnlyBody },
        ],
        reviewComments: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const vuln = true;\n',
        upsertComment: async (_n, _e, body) => directUpserts.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m3,
  });
  assert.equal(calls3.length, 1);
  assert.deepEqual(res3.prompt.files, ['src/parent-vuln.js']);
  assert.ok(Object.hasOwn(readAiBlobs(directUpserts[0]), 'src/parent-vuln.js'));
});

test('cross-base-branch commit-ancestor does not omit parent files when parent targets a different base branch', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false } });
  const authFile = makeFile('src/auth.js', BLOB_A);
  const loginFile = makeFile('src/login.js', BLOB_B);
  const parentOnRelease = {
    number: 10,
    state: 'open',
    base: { ref: 'release/v1', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/old-auth', sha: SHA_A, repo: FORK_REPO },
  };
  const childOnMain = {
    number: 11,
    state: 'open',
    title: 'feat(auth): login',
    body: '',
    user: { login: 'contrib' },
    labels: [],
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/login', sha: SHA_B, repo: FORK_REPO },
  };
  const { model, calls } = makeMockModel([]);
  const res = await runAiReview({
    options: {
      client: {
        pull: async () => childOnMain,
        pullFiles: async n => (n === 10 ? [authFile] : [authFile, loginFile]),
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'parent on release/v1' } },
          { sha: SHA_B, commit: { message: 'child on main' } },
        ],
        openPulls: async () => [parentOnRelease],
        comments: async n =>
          n === 10
            ? [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_A, files: [authFile] }) }]
            : [],
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const auth = () => {};\n',
        upsertComment: async () => {},
      },
      config: cfg,
      number: 11,
      dryRun: true,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(res.prompt.files, ['src/auth.js', 'src/login.js']);

  // Hybrid chain: same-repo #10 (base=main) -> same-repo #11 (base=feat/p1) -> fork #12 (base=main) terminates at main and omits unchanged files.
  const hybrid10 = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/p1', sha: SHA_A, repo: BASE_REPO },
  };
  const hybrid11 = {
    number: 11,
    state: 'open',
    base: { ref: 'feat/p1', sha: SHA_A, repo: BASE_REPO },
    head: { ref: 'feat/p2', sha: SHA_B, repo: BASE_REPO },
  };
  const hybrid12 = {
    number: 12,
    state: 'open',
    title: 'feat(auth): fork on hybrid stack',
    body: '',
    user: { login: 'contrib' },
    labels: [],
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/p3', sha: SHA_C, repo: FORK_REPO },
  };
  const fileC = makeFile('src/c.js', BLOB_C);
  const resHybrid = await runAiReview({
    options: {
      client: {
        pull: async () => hybrid12,
        pullFiles: async n => {
          if (n === 10) return [authFile];
          if (n === 11) return [authFile, loginFile];
          return [authFile, loginFile, fileC];
        },
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'p1' } },
          { sha: SHA_B, commit: { message: 'p2' } },
          { sha: SHA_C, commit: { message: 'p3' } },
        ],
        openPulls: async () => [hybrid10, hybrid11],
        comments: async n => {
          if (n === 10) return [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_A, files: [authFile] }) }];
          if (n === 11) return [{ id: 2, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_B, files: [loginFile], stackedParents: [10] }) }];
          return [];
        },
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const c = 1;\n',
        upsertComment: async () => {},
      },
      config: cfg,
      number: 12,
      dryRun: true,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: makeMockModel([]).model,
  });
  assert.deepEqual(resHybrid.prompt.files, ['src/c.js']);

  // Per-ancestor target-base check: grandparent #10 targets release/v1 while #11 and #12 target main -> #12 omits #11's loginFile but NOT #10's authFile.
  const middleOnMain = {
    number: 11,
    state: 'open',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/mid', sha: SHA_B, repo: FORK_REPO },
  };
  const grandchildOnMain = {
    number: 12,
    state: 'open',
    title: 'feat(auth): grandchild',
    body: '',
    user: { login: 'contrib' },
    labels: [],
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/grandchild', sha: SHA_C, repo: FORK_REPO },
  };
  const resPerAncestor = await runAiReview({
    options: {
      client: {
        pull: async () => grandchildOnMain,
        pullFiles: async n => {
          if (n === 10) return [authFile];
          if (n === 11) return [authFile, loginFile];
          return [authFile, loginFile, fileC];
        },
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'p1' } },
          { sha: SHA_B, commit: { message: 'p2' } },
          { sha: SHA_C, commit: { message: 'p3' } },
        ],
        openPulls: async () => [parentOnRelease, middleOnMain],
        comments: async n => {
          if (n === 10) return [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_A, files: [authFile] }) }];
          if (n === 11) return [{ id: 2, user: { login: 'centinela[bot]', type: 'Bot' }, body: makeAiBody({ head: SHA_B, files: [loginFile] }) }];
          return [];
        },
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const x = 1;\n',
        upsertComment: async () => {},
      },
      config: cfg,
      number: 12,
      dryRun: true,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: makeMockModel([]).model,
  });
  assert.deepEqual(resPerAncestor.prompt.files, ['src/auth.js', 'src/c.js']);
});

test('AI_STACK_MARKER survives comment budget truncation and stays backward-compatible with pre-existing header order', () => {
  const manyFiles = Array.from({ length: 200 }, (_, i) => {
    const pad = 'a'.repeat(205);
    const filename = `src/${pad}-${String(i).padStart(3, '0')}.js`;
    return makeFile(filename, BLOB_A);
  });
  const blobs = serializeBlobMap(manyFiles);
  const rendered = renderAiComment({
    head: SHA_B,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: 'Big PR.', findings: [] }, model: 'claude-sonnet-4-6' },
    files: manyFiles.map(f => f.filename),
    blobs,
    runTimestamps: [1700000000000],
    cost: { month: '2026-12', usd: 0.05, partial: false },
    stackedParents: [10],
  });
  assert.ok(rendered.length <= 55_000);
  assert.deepEqual(readAiStack(rendered), [10]);
  assert.deepEqual(readAiCost(rendered), { month: '2026-12', usd: 0.05, partial: false });

  // Backward compatibility: pre-existing comment without AI_STACK_MARKER and with legacy end-of-header AI_STACK_MARKER.
  const oneFile = [makeFile('src/b.js', BLOB_B)];
  const oneBlob = serializeBlobMap(oneFile);
  const oneFinding = serializeFindings([
    {
      file: 'src/b.js',
      line: 1,
      category: 'correctness',
      severity: 'maintainer',
      title: 'Old finding',
      detail: 'Detail.',
    },
  ]);
  const legacyNoStack = [
    `<!-- centinela-ai head=${SHA_B} -->`,
    `<!-- centinela-ai-runs 1700000000000 -->`,
    `<!-- centinela-ai-costs 2026-12:0.010000 -->`,
    `<!-- centinela-ai-blobs ${oneBlob} -->`,
    `<!-- centinela-ai-findings ${oneFinding} -->`,
    '**AI Review**',
  ].join('\n');
  assert.deepEqual({ ...readAiBlobs(legacyNoStack) }, { 'src/b.js': BLOB_B.slice(0, 12) });
  assert.equal(readAiFindings(legacyNoStack).length, 1);
  assert.deepEqual(readAiStack(legacyNoStack), []);

  const legacyEndStack = [
    `<!-- centinela-ai head=${SHA_B} -->`,
    `<!-- centinela-ai-runs 1700000000000 -->`,
    `<!-- centinela-ai-costs 2026-12:0.010000 -->`,
    `<!-- centinela-ai-blobs ${oneBlob} -->`,
    `<!-- centinela-ai-findings ${oneFinding} -->`,
    `<!-- centinela-ai-stack 10,11 -->`,
    '**AI Review**',
  ].join('\n');
  assert.deepEqual({ ...readAiBlobs(legacyEndStack) }, { 'src/b.js': BLOB_B.slice(0, 12) });
  assert.equal(readAiFindings(legacyEndStack).length, 1);
  assert.deepEqual(readAiStack(legacyEndStack), [10, 11]);
});

test('non-reviewable push on commit-ancestor stacked PR does not overwrite clean review with parentOnly', async () => {
  const cfg = resolveConfig({
    mode: 'all',
    size: { ignore: ['**/*.md'] },
    ai: { agentic: false, inline: false },
  });
  const authFile = makeFile('src/auth.js', BLOB_A);
  const loginFile = makeFile('src/login.js', BLOB_B);
  const readmeFile = makeFile('README.md', BLOB_C, '@@ -1,0 +1,2 @@\n+# Docs\n');
  const parentPr = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/auth', sha: SHA_A, repo: BASE_REPO },
  };
  const childPrRun1 = {
    number: 11,
    state: 'open',
    title: 'feat(auth): login',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/login', sha: SHA_B, repo: BASE_REPO },
  };
  const parentComment = makeAiBody({ head: SHA_A, files: [authFile] });
  const upsertsRun1 = [];
  const { model: m1 } = makeMockModel(() => ({
    summary: 'Login handler looks solid.',
    findings: [],
    linkedIssues: [],
  }));
  await runAiReview({
    options: {
      client: {
        pull: async () => childPrRun1,
        pullFiles: async n => (n === 10 ? [authFile] : [authFile, loginFile]),
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'feat: auth' } },
          { sha: SHA_B, commit: { message: 'feat: login' } },
        ],
        openPulls: async () => [parentPr],
        comments: async n =>
          n === 10
            ? [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: parentComment }]
            : [],
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const login = () => true;\n',
        upsertComment: async (_n, _e, body) => upsertsRun1.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m1,
  });
  assert.equal(upsertsRun1.length, 1);
  assert.match(upsertsRun1[0], /Login handler looks solid\./);

  // Push 2 touches only README.md (non-reviewable): must NOT overwrite comment with parentOnly.
  const childPrRun2 = {
    ...childPrRun1,
    head: { ref: 'feat/login', sha: SHA_C, repo: BASE_REPO },
  };
  const upsertsRun2 = [];
  const { model: m2, calls: calls2 } = makeMockModel([]);
  await runAiReview({
    options: {
      client: {
        pull: async () => childPrRun2,
        pullFiles: async n => (n === 10 ? [authFile] : [authFile, loginFile, readmeFile]),
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'feat: auth' } },
          { sha: SHA_B, commit: { message: 'feat: login' } },
          { sha: SHA_C, commit: { message: 'docs: update README' } },
        ],
        openPulls: async () => [parentPr],
        comments: async n =>
          n === 10
            ? [{ id: 1, user: { login: 'centinela[bot]', type: 'Bot' }, body: parentComment }]
            : [{ id: 2, user: { login: 'centinela[bot]', type: 'Bot' }, body: upsertsRun1[0] }],
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const login = () => true;\n',
        upsertComment: async (_n, _e, body) => upsertsRun2.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m2,
  });
  assert.equal(calls2.length, 0);
  assert.equal(upsertsRun2.length, 0);

  // Also verify renderAiComment does not force parentOnly when explicitly false.
  const rendered = renderAiComment({
    head: SHA_C,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: '', findings: [] }, model: 'claude-sonnet-4-6' },
    files: [],
    parentReviewed: [{ number: 10, files: ['src/auth.js'] }],
    parentOnly: false,
    stackedParents: [10],
  });
  assert.doesNotMatch(rendered, /already under review in the parent pull request/);
});

test('3-PR stack preserves grandparent blobs and open findings through a parentOnly middle parent', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false } });
  const fileA = makeFile('src/a.js', BLOB_A);
  const fileC = makeFile('src/c.js', BLOB_C);
  const grandparentFinding = {
    file: 'src/c.js',
    line: 1,
    startLine: 0,
    category: 'security',
    severity: 'maintainer',
    title: 'Missing auth check',
    detail: 'Verify session.',
    suggestion: '',
  };
  const childFinding = {
    file: 'src/c.js',
    line: 2,
    startLine: 0,
    category: 'correctness',
    severity: 'maintainer',
    title: 'Child null deref',
    detail: 'Guard against null.',
    suggestion: '',
  };
  const pr10 = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/p1', sha: SHA_A, repo: BASE_REPO },
  };
  const pr11 = {
    number: 11,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/p2', sha: SHA_B, repo: BASE_REPO },
  };
  const pr12 = {
    number: 12,
    state: 'open',
    title: 'feat: third',
    body: '',
    user: { login: 'alice' },
    labels: [],
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/p3', sha: SHA_C, repo: BASE_REPO },
  };
  const pr10Ai = makeAiBody({ head: SHA_A, files: [fileA], findings: [grandparentFinding] });
  const pr11ParentOnlyAi = renderAiComment({
    head: SHA_B,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: '', findings: [] }, model: 'claude-sonnet-4-6' },
    files: [],
    blobs: null,
    parentReviewed: [{ number: 10, files: ['src/a.js'] }],
    parentOnly: true,
    stackedParents: [10],
  });
  assert.equal(readAiBlobs(pr11ParentOnlyAi), null);
  assert.deepEqual(readAiStack(pr11ParentOnlyAi), [10]);

  const upserted = [];
  const { model } = makeMockModel([grandparentFinding, childFinding]);
  const res = await runAiReview({
    options: {
      client: {
        pull: async () => pr12,
        pullFiles: async n => {
          if (n === 10 || n === 11) return [fileA];
          return [fileA, fileC];
        },
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'p1' } },
          { sha: SHA_B, commit: { message: 'p2' } },
          { sha: SHA_C, commit: { message: 'p3' } },
        ],
        openPulls: async () => [pr10, pr11],
        comments: async n => {
          if (n === 10) return [{ id: 10, user: { login: 'centinela[bot]', type: 'Bot' }, body: pr10Ai }];
          if (n === 11) return [{ id: 11, user: { login: 'centinela[bot]', type: 'Bot' }, body: pr11ParentOnlyAi }];
          return [];
        },
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const c = 1;\nexport const d = 2;\n',
        upsertComment: async (_n, _e, body) => upserted.push(body),
      },
      config: cfg,
      number: 12,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model,
  });
  assert.deepEqual(res.prompt.files, ['src/c.js']);
  assert.match(upserted[0], /Reviewed in parent #10 \(unchanged\): `src\/a\.js`\./);
  assert.doesNotMatch(upserted[0], /Missing auth check/);
  assert.match(upserted[0], /Child null deref/);
  assert.deepEqual(readAiStack(upserted[0]), [10]);
  const stored = readAiFindings(upserted[0]);
  assert.equal(stored.filter(f => f.suppressed === true).length, 1);
});

test('commitMatches ignores same-repo long-lived integration/release PRs while allowing fork default-branch heads', () => {
  const prBackmerge = {
    number: 18,
    state: 'open',
    base: { ref: 'develop', sha: '000', repo: BASE_REPO },
    head: { ref: 'main', sha: SHA_A, repo: BASE_REPO },
  };
  const prPromote = {
    number: 19,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'develop', sha: SHA_A, repo: BASE_REPO },
  };
  const prRelease = {
    number: 20,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'release/v1', sha: SHA_A, repo: BASE_REPO },
  };
  const featOnDevelop = {
    number: 21,
    base: { ref: 'develop', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/x', sha: SHA_B, repo: BASE_REPO },
  };
  const featOnMain = {
    number: 22,
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/y', sha: SHA_B, repo: BASE_REPO },
  };
  const commits = [
    { sha: SHA_A, message: 'base commit' },
    { sha: SHA_B, message: 'feat commit' },
  ];

  assert.equal(
    detectStackedParent({ pr: featOnDevelop, commits, openPulls: [prBackmerge], repo: REPO }),
    null
  );
  assert.equal(
    detectStackedParent({ pr: featOnMain, commits, openPulls: [prPromote], repo: REPO }),
    null
  );
  assert.equal(
    detectStackedParent({ pr: featOnMain, commits, openPulls: [prRelease], repo: REPO }),
    null
  );

  // Fork PR opened from fork's main branch still matches as commit-ancestor.
  const forkParent = {
    number: 10,
    state: 'open',
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'main', sha: SHA_A, repo: FORK_REPO },
  };
  const forkChild = {
    number: 11,
    base: { ref: 'main', sha: '000', repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: FORK_REPO },
  };
  const stackedFork = detectStackedParent({
    pr: forkChild,
    commits,
    openPulls: [forkParent],
    repo: REPO,
  });
  assert.equal(stackedFork?.number, 10);
  assert.equal(stackedFork?.kind, 'commit-ancestor');
});

test('retargeting child PR to main while parent stays open triggers review for newly exposed parent files', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false, autoReview: 'always' } });
  const parentVulnFile = makeFile('src/parent-vuln.js', BLOB_A);
  const childFile = makeFile('src/child.js', BLOB_B);
  const openUnreviewedParent = {
    number: 10,
    state: 'open',
    title: 'feat(core): parent',
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
  };
  const childOnParent = {
    number: 11,
    state: 'open',
    draft: false,
    title: 'feat(core): child',
    body: '',
    user: { login: 'dev', association: 'MEMBER' },
    author_association: 'MEMBER',
    labels: [],
    base: { ref: 'feat/parent', sha: SHA_A, repo: BASE_REPO },
    head: { ref: 'feat/child', sha: SHA_B, repo: BASE_REPO },
  };

  // Step 1: Review #11 while targeting feat/parent (parent #10 is open & unreviewed).
  const firstUpserts = [];
  const { model: m1 } = makeMockModel([]);
  await runAiReview({
    options: {
      client: {
        pull: async () => childOnParent,
        pullFiles: async () => [childFile],
        pullCommits: async () => [{ sha: SHA_B, commit: { message: 'feat: child' } }],
        openPulls: async () => [openUnreviewedParent],
        comments: async () => [],
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const x = 1;\n',
        upsertComment: async (_n, _e, body) => firstUpserts.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m1,
  });
  assert.equal(firstUpserts.length, 1);
  assert.deepEqual(readAiStack(firstUpserts[0]), [10]);
  assert.equal(readAiBase(firstUpserts[0]), serializeBaseRef('feat/parent'));

  // Step 2a: Retarget #11 to main on unchanged head.sha while #10 remains OPEN and unreviewed.
  const childRetargeted = {
    ...childOnParent,
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
  };
  const triageUpserts = [];
  const { model: m2, calls: calls2 } = makeMockModel([]);
  await triagePullRequest({
    client: {
      pull: async () => childRetargeted,
      pullFiles: async () => [parentVulnFile, childFile],
      pullCommits: async () => [
        { sha: SHA_A, commit: { message: 'feat: parent' } },
        { sha: SHA_B, commit: { message: 'feat: child' } },
      ],
      openPulls: async () => [openUnreviewedParent],
      comments: async n =>
        n === 11
          ? [{ id: 100, user: { login: 'centinela[bot]', type: 'Bot' }, body: firstUpserts[0] }]
          : [],
      reviews: async () => [],
      reviewComments: async () => [],
      reviewThreads: async () => [],
      checkRuns: async () => [],
      tree: async () => ['package.json'],
      fileAt: async () => 'export const vuln = true;\n',
      ensureLabel: async () => {},
      addLabels: async () => {},
      removeLabel: async () => {},
      setStatus: async () => {},
      upsertComment: async (_n, _e, body) => triageUpserts.push(body),
    },
    config: cfg,
    number: 11,
    dryRun: false,
    botLogin: 'centinela[bot]',
    repo: REPO,
    version: 'test',
    env: {},
    model: m2,
    log: () => {},
  });
  assert.equal(calls2.length, 1);
  const aiUpsert = triageUpserts.find(body => readAiHead(body) === SHA_B);
  assert.ok(aiUpsert, 'triagePullRequest should review newly exposed parent files');
  assert.equal(readAiBase(aiUpsert), serializeBaseRef('main'));
  assert.ok(Object.hasOwn(readAiBlobs(aiUpsert), 'src/parent-vuln.js'));

  // Step 2b: Direct runAiReview on the Step 1 comment also reviews src/parent-vuln.js.
  const directUpserts = [];
  const { model: m3, calls: calls3 } = makeMockModel([]);
  const res3 = await runAiReview({
    options: {
      client: {
        pull: async () => childRetargeted,
        pullFiles: async () => [parentVulnFile, childFile],
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'feat: parent' } },
          { sha: SHA_B, commit: { message: 'feat: child' } },
        ],
        openPulls: async () => [openUnreviewedParent],
        comments: async n =>
          n === 11
            ? [{ id: 100, user: { login: 'centinela[bot]', type: 'Bot' }, body: firstUpserts[0] }]
            : [],
        reviewComments: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const vuln = true;\n',
        upsertComment: async (_n, _e, body) => directUpserts.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m3,
  });
  assert.equal(calls3.length, 1);
  assert.deepEqual(res3.prompt.files, ['src/parent-vuln.js']);
  assert.equal(readAiBase(directUpserts[0]), serializeBaseRef('main'));

  // Step 2c: Open parent ALREADY reviewed on main -> retargeting updates AI_BASE_MARKER and parent-reviewed note with 0 LLM calls.
  const reviewedParentAi = makeAiBody({ head: SHA_A, baseRef: 'main', files: [parentVulnFile] });
  const reviewedRetargetUpserts = [];
  const { model: m4, calls: calls4 } = makeMockModel([]);
  await runAiReview({
    options: {
      client: {
        pull: async () => childRetargeted,
        pullFiles: async n => (n === 10 ? [parentVulnFile] : [parentVulnFile, childFile]),
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'feat: parent' } },
          { sha: SHA_B, commit: { message: 'feat: child' } },
        ],
        openPulls: async () => [openUnreviewedParent],
        comments: async n =>
          n === 10
            ? [{ id: 99, user: { login: 'centinela[bot]', type: 'Bot' }, body: reviewedParentAi }]
            : [{ id: 100, user: { login: 'centinela[bot]', type: 'Bot' }, body: firstUpserts[0] }],
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const x = 1;\n',
        upsertComment: async (_n, _e, body) => reviewedRetargetUpserts.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m4,
  });
  assert.equal(calls4.length, 0);
  assert.equal(reviewedRetargetUpserts.length, 1);
  assert.equal(readAiBase(reviewedRetargetUpserts[0]), serializeBaseRef('main'));
  assert.match(reviewedRetargetUpserts[0], /#10/);

  // Step 2d: Repeat on the updated comment -> skips with 0 LLM calls and 0 upserts.
  const repeatUpserts = [];
  const { model: m5, calls: calls5 } = makeMockModel([]);
  await runAiReview({
    options: {
      client: {
        pull: async () => childRetargeted,
        pullFiles: async () => [parentVulnFile, childFile],
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'feat: parent' } },
          { sha: SHA_B, commit: { message: 'feat: child' } },
        ],
        openPulls: async () => [openUnreviewedParent],
        comments: async n =>
          n === 11
            ? [{ id: 100, user: { login: 'centinela[bot]', type: 'Bot' }, body: reviewedRetargetUpserts[0] }]
            : [],
        reviewComments: async () => [],
        tree: async () => [],
        upsertComment: async (_n, _e, body) => repeatUpserts.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m5,
  });
  assert.equal(calls5.length, 0);
  assert.equal(repeatUpserts.length, 0);

  // Step 2e: Open parent reviewed on release/v1 (different base) -> retargeting #11 to main still reviews src/parent-vuln.js.
  const openReleaseParent = {
    ...openUnreviewedParent,
    base: { ref: 'release/v1', sha: '0000000', repo: BASE_REPO },
  };
  const releaseParentAi = makeAiBody({ head: SHA_A, baseRef: 'release/v1', files: [parentVulnFile] });
  const releaseUpserts = [];
  const { model: m6, calls: calls6 } = makeMockModel([]);
  const res6 = await runAiReview({
    options: {
      client: {
        pull: async () => childRetargeted,
        pullFiles: async n => (n === 10 ? [parentVulnFile] : [parentVulnFile, childFile]),
        pullCommits: async () => [
          { sha: SHA_A, commit: { message: 'feat: parent' } },
          { sha: SHA_B, commit: { message: 'feat: child' } },
        ],
        openPulls: async () => [openReleaseParent],
        comments: async n =>
          n === 10
            ? [{ id: 98, user: { login: 'centinela[bot]', type: 'Bot' }, body: releaseParentAi }]
            : [{ id: 100, user: { login: 'centinela[bot]', type: 'Bot' }, body: firstUpserts[0] }],
        reviewComments: async () => [],
        reviewThreads: async () => [],
        tree: async () => [],
        fileAt: async () => 'export const vuln = true;\n',
        upsertComment: async (_n, _e, body) => releaseUpserts.push(body),
      },
      config: cfg,
      number: 11,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m6,
  });
  assert.equal(calls6.length, 1);
  assert.deepEqual(res6.prompt.files, ['src/parent-vuln.js']);
  assert.equal(readAiBase(releaseUpserts[0]), serializeBaseRef('main'));
});

test('non-stacked PR with >200 files or unkeyed SHA skips unchanged head with 0 LLM calls, while non-stacked base retarget still reviews', async () => {
  const cfg = resolveConfig({ mode: 'all', ai: { agentic: false, inline: false, autoReview: 'always' } });
  const files201 = Array.from({ length: 201 }, (_, i) =>
    makeFile(`src/file-${String(i).padStart(3, '0')}.js`, `${String(i).padStart(12, '0')}aaaaaaaaaaaaaaaaaaaaaaaaaaaa`)
  );
  const pr201 = {
    number: 50,
    state: 'open',
    draft: false,
    title: 'feat(core): large non-stacked change',
    body: '',
    user: { login: 'dev', association: 'MEMBER' },
    author_association: 'MEMBER',
    labels: [],
    base: { ref: 'main', sha: '0000000', repo: BASE_REPO },
    head: { ref: 'feat/big', sha: SHA_B, repo: BASE_REPO },
  };
  const existing201 = makeAiBody({ head: SHA_B, baseRef: 'main', files: files201 });
  let pullFilesCalls = 0;
  const { model: m1, calls: calls1 } = makeMockModel([]);
  await runAiReview({
    options: {
      client: {
        pull: async () => pr201,
        pullFiles: async () => {
          pullFilesCalls++;
          return files201;
        },
        openPulls: async () => [],
        pullCommits: async () => [{ sha: SHA_B, commit: { message: 'feat: big' } }],
        comments: async () => [
          { id: 200, user: { login: 'centinela[bot]', type: 'Bot' }, body: existing201 },
        ],
        reviewComments: async () => [],
        tree: async () => [],
        upsertComment: async () => {
          throw new Error('should not upsert on unchanged head');
        },
      },
      config: cfg,
      number: 50,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m1,
  });
  assert.equal(calls1.length, 0);
  assert.equal(pullFilesCalls, 0);

  const { model: m2, calls: calls2 } = makeMockModel([]);
  await triagePullRequest({
    client: {
      pull: async () => pr201,
      pullFiles: async () => files201,
      pullCommits: async () => [{ sha: SHA_B, commit: { message: 'feat: big' } }],
      openPulls: async () => [],
      comments: async () => [
        { id: 200, user: { login: 'centinela[bot]', type: 'Bot' }, body: existing201 },
      ],
      reviews: async () => [],
      reviewComments: async () => [],
      reviewThreads: async () => [],
      checkRuns: async () => [],
      tree: async () => ['package.json'],
      fileAt: async () => 'export const x = 1;\n',
      ensureLabel: async () => {},
      addLabels: async () => {},
      removeLabel: async () => {},
      setStatus: async () => {},
      upsertComment: async () => {},
    },
    config: cfg,
    number: 50,
    dryRun: false,
    botLogin: 'centinela[bot]',
    repo: REPO,
    version: 'test',
    env: {},
    model: m2,
    log: () => {},
  });
  assert.equal(calls2.length, 0);

  // Unkeyed SHA file on unchanged head (and legacy comment without AI_BASE_MARKER) also skips with 0 LLM calls.
  const unkeyedFiles = [makeFile('src/a.js', BLOB_A), makeFile('src/no-sha.js', '')];
  const legacy201 = makeAiBody({ head: SHA_B, files: unkeyedFiles });
  assert.equal(readAiBase(legacy201), null);
  const { model: m3, calls: calls3 } = makeMockModel([]);
  await runAiReview({
    options: {
      client: {
        pull: async () => pr201,
        pullFiles: async () => unkeyedFiles,
        openPulls: async () => [],
        pullCommits: async () => [{ sha: SHA_B, commit: { message: 'feat: big' } }],
        comments: async () => [
          { id: 201, user: { login: 'centinela[bot]', type: 'Bot' }, body: legacy201 },
        ],
        reviewComments: async () => [],
        tree: async () => [],
        upsertComment: async () => {
          throw new Error('should not upsert for unkeyed unchanged head');
        },
      },
      config: cfg,
      number: 50,
      dryRun: false,
      botLogin: 'centinela[bot]',
      repo: REPO,
      log: () => {},
    },
    env: {},
    model: m3,
  });
  assert.equal(calls3.length, 0);

  // Non-stacked PR retargeting from release/v1 to main on unchanged head.sha MUST still review exposed files.
  const fileA = makeFile('src/a.js', BLOB_A);
  const fileExtra = makeFile('src/extra.js', BLOB_B);
  const reviewedOnRelease = makeAiBody({ head: SHA_B, baseRef: 'release/v1', files: [fileA] });
  const retargetedNonStacked = { ...pr201, base: { ref: 'main', sha: '0000000', repo: BASE_REPO } };
  const retargetUpserts = [];
  const { model: m4, calls: calls4 } = makeMockModel([]);
  await triagePullRequest({
    client: {
      pull: async () => retargetedNonStacked,
      pullFiles: async () => [fileA, fileExtra],
      pullCommits: async () => [{ sha: SHA_B, commit: { message: 'feat: big' } }],
      openPulls: async () => [],
      comments: async () => [
        { id: 202, user: { login: 'centinela[bot]', type: 'Bot' }, body: reviewedOnRelease },
      ],
      reviews: async () => [],
      reviewComments: async () => [],
      reviewThreads: async () => [],
      checkRuns: async () => [],
      tree: async () => ['package.json'],
      fileAt: async () => 'export const extra = 1;\n',
      ensureLabel: async () => {},
      addLabels: async () => {},
      removeLabel: async () => {},
      setStatus: async () => {},
      upsertComment: async (_n, _e, body) => retargetUpserts.push(body),
    },
    config: cfg,
    number: 50,
    dryRun: false,
    botLogin: 'centinela[bot]',
    repo: REPO,
    version: 'test',
    env: {},
    model: m4,
    log: () => {},
  });
  assert.equal(calls4.length, 1);
  const aiRetarget = retargetUpserts.find(body => readAiHead(body) === SHA_B);
  assert.ok(aiRetarget, 'non-stacked base retarget should trigger AI review');
  assert.equal(readAiBase(aiRetarget), serializeBaseRef('main'));
  assert.ok(Object.hasOwn(readAiBlobs(aiRetarget), 'src/extra.js'));
});

test('AI_BASE_MARKER encodes tricky branch names safely, ignores spoofed body markers, survives budget truncation, and preserves legacy header compatibility', () => {
  const trickyBranches = [
    'feat/a--b-->breakout',
    'release/🚀-ünîcödé/v1',
    `feat/${'x'.repeat(500)}`,
    `feat/${'x'.repeat(500)}2`,
  ];
  const keys = trickyBranches.map(serializeBaseRef);
  for (const key of keys) {
    assert.match(key, /^[a-f0-9]{16}$/);
    assert.ok(!key.includes('--') && !key.includes('>'));
  }
  assert.equal(new Set(keys).size, trickyBranches.length);
  assert.equal(serializeBaseRef(''), null);
  assert.equal(serializeBaseRef(null), null);

  // Round-trip all header markers together with tricky branch name.
  const files = [makeFile('src/b.js', BLOB_B)];
  const finding = {
    file: 'src/b.js',
    line: 1,
    category: 'correctness',
    severity: 'maintainer',
    title: 'Check input',
    detail: 'Detail <!-- centinela-ai-base 0123456789abcdef -->',
  };
  const body = renderAiComment({
    head: SHA_B,
    baseRef: trickyBranches[0],
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: {
      result: { summary: 'Ok <!-- centinela-ai-base fedcba9876543210 -->', findings: [] },
      model: 'claude-sonnet-4-6',
    },
    files: ['src/b.js'],
    blobs: serializeBlobMap(files),
    runTimestamps: [1700000000000],
    cost: { month: '2026-12', usd: 0.02, partial: false },
    findingsMarker: serializeFindings([finding]),
    stackedParents: [10, 11],
  });
  assert.ok(body.includes(`${AI_BASE_MARKER}${keys[0]} -->`));
  assert.equal(readAiHead(body), SHA_B);
  assert.deepEqual(readAiRunTimestamps(body), [1700000000000]);
  assert.deepEqual(readAiCost(body), { month: '2026-12', usd: 0.02, partial: false });
  assert.equal(readAiBase(body), keys[0]);
  assert.deepEqual(readAiStack(body), [10, 11]);
  assert.deepEqual({ ...readAiBlobs(body) }, { 'src/b.js': BLOB_B.slice(0, 12) });
  assert.equal(readAiFindings(body).length, 1);

  // Spoofed AI_BASE_MARKER in body without header marker is ignored.
  const spoofed = renderAiComment({
    head: SHA_B,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: {
      result: { summary: 'Body <!-- centinela-ai-base 0123456789abcdef -->', findings: [] },
      model: 'claude-sonnet-4-6',
    },
    files: ['src/b.js'],
    blobs: serializeBlobMap(files),
  });
  assert.equal(readAiBase(spoofed), null);

  // Budget truncation keeps fixed-header AI_BASE_MARKER, AI_STACK_MARKER, and AI_COSTS_MARKER intact.
  const manyFiles = Array.from({ length: 200 }, (_, i) =>
    makeFile(`src/${'a'.repeat(205)}-${String(i).padStart(3, '0')}.js`, BLOB_A)
  );
  const truncated = renderAiComment({
    head: SHA_B,
    baseRef: trickyBranches[2],
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: 'Big PR.', findings: [] }, model: 'claude-sonnet-4-6' },
    files: manyFiles.map(f => f.filename),
    blobs: serializeBlobMap(manyFiles),
    runTimestamps: [1700000000000],
    cost: { month: '2026-12', usd: 0.05, partial: false },
    stackedParents: [10],
  });
  assert.ok(truncated.length <= 55_000);
  assert.equal(readAiBase(truncated), keys[2]);
  assert.deepEqual(readAiStack(truncated), [10]);
  assert.deepEqual(readAiCost(truncated), { month: '2026-12', usd: 0.05, partial: false });

  // Backward compatibility with legacy comments lacking AI_BASE_MARKER (with and without AI_STACK_MARKER).
  const oneBlob = serializeBlobMap(files);
  const oneFinding = serializeFindings([finding]);
  const legacyNoBaseNoStack = [
    `<!-- centinela-ai head=${SHA_B} -->`,
    `<!-- centinela-ai-runs 1700000000000 -->`,
    `<!-- centinela-ai-costs 2026-12:0.010000 -->`,
    `<!-- centinela-ai-blobs ${oneBlob} -->`,
    `<!-- centinela-ai-findings ${oneFinding} -->`,
    '**AI Review**',
  ].join('\n');
  assert.equal(readAiBase(legacyNoBaseNoStack), null);
  assert.deepEqual(readAiStack(legacyNoBaseNoStack), []);
  assert.deepEqual({ ...readAiBlobs(legacyNoBaseNoStack) }, { 'src/b.js': BLOB_B.slice(0, 12) });
  assert.equal(readAiFindings(legacyNoBaseNoStack).length, 1);

  const legacyWithStackNoBase = [
    `<!-- centinela-ai head=${SHA_B} -->`,
    `<!-- centinela-ai-runs 1700000000000 -->`,
    `<!-- centinela-ai-costs 2026-12:0.010000 -->`,
    `<!-- centinela-ai-stack 10,11 -->`,
    `<!-- centinela-ai-blobs ${oneBlob} -->`,
    `<!-- centinela-ai-findings ${oneFinding} -->`,
    '**AI Review**',
  ].join('\n');
  assert.equal(readAiBase(legacyWithStackNoBase), null);
  assert.deepEqual(readAiStack(legacyWithStackNoBase), [10, 11]);
  assert.deepEqual({ ...readAiBlobs(legacyWithStackNoBase) }, { 'src/b.js': BLOB_B.slice(0, 12) });
  assert.equal(readAiFindings(legacyWithStackNoBase).length, 1);
});
