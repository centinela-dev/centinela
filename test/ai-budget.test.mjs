import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AI_COSTS_MARKER,
  AI_MARKER,
  REPLY_MARKER,
  addAiCost,
  applyReviewCostCap,
  applySingleCallCostCap,
  estimateMaxReviewCostUsd,
  formatAiCostMarker,
  readAiBlobs,
  readAiCost,
  readAiFindings,
  readAiRunTimestamps,
  renderAiComment,
  replaceAiCostMarker,
  serializeBlobMap,
  serializeFindings,
  sumMonthlyCostUsd,
} from '../src/lib/ai.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { FEEDBACK_MARKER, countBotReplies, renderThreadReply } from '../src/lib/conversation.mjs';
import { parseMarker, readMarker } from '../src/lib/core.mjs';
import { createClient } from '../src/lib/github.mjs';
import { ISSUE_AI_MARKER, readIssueAiKey, renderIssueAiComment } from '../src/lib/issues.mjs';
import { estimateCostUsd } from '../src/lib/providers.mjs';
import { renderComment, tuCoverageGaps } from '../src/lib/render.mjs';
import { MAX_COMMENT_CHARS } from '../src/lib/walkthrough.mjs';
import {
  runAiReview,
  runBackfill,
  runConversation,
  runLabeledAiReview,
  runLearn,
  runLifecyclePass,
  triageIssue,
  triagePullRequest,
} from '../src/centinela.mjs';

function makePrClient({
  prOverrides = {},
  files = [
    {
      filename: 'src/app.js',
      status: 'modified',
      sha: 'abcdef1234567890',
      additions: 10,
      deletions: 2,
      changes: 12,
      patch: '@@ -1,2 +1,10 @@\n+const a = 1;\n+const b = 2;',
    },
  ],
  comments = [],
  reviews = [],
  repoIssueCommentsImpl = async () => [],
  repoReviewCommentsImpl = async () => [],
} = {}) {
  const postedComments = [];
  const updatedComments = [];
  const statuses = [];
  const labels = [];
  const pr = {
    number: 42,
    state: 'open',
    title: 'feat(core): add helper',
    body: '## What\nAdds helper.\n\n## Why\nReuse logic.\n\n## How to test\nnpm test',
    user: { login: 'outside-dev' },
    author_association: 'CONTRIBUTOR',
    changed_files: files.length,
    commits: 1,
    head: { sha: '1111111111111111111111111111111111111111', ref: 'feat', repo: { full_name: 'outside-dev/repo' } },
    base: { sha: '2222222222222222222222222222222222222222', ref: 'main', repo: { full_name: 'acme/repo' } },
    labels: [],
    ...prOverrides,
  };
  return {
    postedComments,
    updatedComments,
    statuses,
    labels,
    pull: async () => pr,
    pullFiles: async () => files,
    pullCommits: async () => [{ sha: 'c1', commit: { message: 'feat(core): add helper', author: { name: 'Dev', email: 'dev@example.com' }, verification: { verified: true } } }],
    comments: async () => comments,
    reviewComments: async () => [],
    reviews: async () => reviews,
    reviewThreads: async () => [],
    repoIssueComments: repoIssueCommentsImpl,
    repoReviewComments: repoReviewCommentsImpl,
    tree: async () => files.map(f => f.filename),
    fileAt: async () => null,
    commitTree: async () => 'tree123',
    repository: async () => ({ default_branch: 'main', private: false }),
    collaboratorPermission: async () => 'read',
    checkRuns: async () => [],
    openPulls: async () => [],
    compare: async () => null,
    ensureLabel: async () => {},
    addLabels: async (_n, ls) => labels.push(...ls),
    removeLabel: async () => {},
    updateComment: async (id, body) => {
      updatedComments.push(body);
      return { status: 200, data: { id, body } };
    },
    upsertComment: async (_n, existing, body) => {
      if (existing) updatedComments.push(body);
      else postedComments.push(body);
      return { id: existing?.id ?? 1, body };
    },
    setStatus: async (sha, state, desc) => statuses.push({ sha, state, desc }),
    createReview: async () => ({}),
  };
}

test('resolveConfig validates ai USD spending cap and showCost settings', () => {
  assert.equal(resolveConfig({}).ai.maxCostUsdPerReview, null);
  assert.equal(resolveConfig({}).ai.maxCostUsdPerMonth, null);
  assert.equal(resolveConfig({}).ai.showCost, false);

  for (const ok of [null, 0, 0.05, 25]) {
    const cfg = resolveConfig({ ai: { maxCostUsdPerReview: ok, maxCostUsdPerMonth: ok, showCost: true } });
    assert.equal(cfg.ai.maxCostUsdPerReview, ok);
    assert.equal(cfg.ai.maxCostUsdPerMonth, ok);
    assert.equal(cfg.ai.showCost, true);
  }

  for (const bad of [-0.01, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
    assert.throws(
      () => resolveConfig({ ai: { maxCostUsdPerReview: bad } }),
      /ai\.maxCostUsdPerReview must be zero, a positive number or null/
    );
    assert.throws(
      () => resolveConfig({ ai: { maxCostUsdPerMonth: bad } }),
      /ai\.maxCostUsdPerMonth must be zero, a positive number or null/
    );
  }
  assert.throws(
    () => resolveConfig({ ai: { showCost: 'yes' } }),
    /ai\.showCost must be a boolean/
  );
});

test('Claude prices match the published USD per 1M tokens', () => {
  // [model, input, output, cache read]
  const published = [
    ['claude-fable-5-2', 8, 40, 0.2],
    ['claude-fable-5-1', 10, 50, 0.25],
    ['claude-fable-5', 10, 50, 1],
    ['claude-opus-5-6', 4, 20, 0.2],
    ['claude-opus-5-5', 4, 20, 0.2],
    ['anthropic/claude-opus-5.5', 4, 20, 0.2],
    ['claude-opus-5', 5, 25, 0.5],
    ['claude-opus-4-8', 5, 25, 0.5],
    ['claude-opus-4-1-20250805', 15, 75, 1.5],
    ['claude-opus-4-20250514', 15, 75, 1.5],
    ['claude-opus-4@20250514', 15, 75, 1.5],
    ['anthropic/claude-opus-4', 15, 75, 1.5],
    ['claude-sonnet-5-6', 2, 10, 0.1],
    ['claude-sonnet-5-5', 2, 10, 0.1],
    ['claude-sonnet-5', 2, 10, 0.2],
    ['claude-sonnet-4-6', 3, 15, 0.3],
    ['claude-haiku-4-5', 1, 5, 0.1],
  ];
  const cost = (model, usage) => estimateCostUsd({ model, provider: 'anthropic', usage }).usd;
  for (const [model, input, output, cacheRead] of published) {
    assert.equal(cost(model, { input: 1_000_000 }), input, `${model} input`);
    assert.equal(cost(model, { output: 1_000_000 }), output, `${model} output`);
    assert.equal(cost(model, { cacheRead: 1_000_000 }), cacheRead, `${model} cache read`);
  }
  // Haiku 5.5 costs more once the prompt passes 100k tokens.
  assert.equal(cost('claude-haiku-5-5', { input: 100_000 }), 0.01);
  assert.equal(cost('claude-haiku-5-5', { input: 200_000 }), 0.1);
});

test('estimateMaxReviewCostUsd and applyReviewCostCap downgrade by worst-case cost and respect PR size', () => {
  const cfg = resolveConfig({
    ai: {
      model: 'claude-opus-5-5',
      fastModel: 'claude-sonnet-5-5',
      verifierModel: 'claude-sonnet-5-5',
      maxCostUsdPerReview: 0.05,
    },
  });
  const capped = applyReviewCostCap({
    promptTokens: 80_000,
    config: cfg,
    provider: 'anthropic',
    tier: 'deep',
    agentic: true,
  });
  assert.equal(capped.downgraded, true);
  assert.equal(capped.tier, 'fast');
  assert.equal(capped.agentic, false);
  assert.equal(capped.stillOverCap, true);
  assert.ok(capped.initialEstimateUsd > capped.finalEstimateUsd);
  assert.ok(capped.finalEstimateUsd > 0.05);

  // Size-sensitive paired check: same model and cap, small PR stays deep while large PR downgrades to fast.
  const noExploreCfg = resolveConfig({
    ai: {
      model: 'claude-opus-5-5',
      fastModel: 'claude-sonnet-5-5',
      agentic: false,
      verify: false,
    },
  });
  const smallEst = estimateMaxReviewCostUsd({ promptTokens: 2_000, config: noExploreCfg, provider: 'anthropic', tier: 'deep', agentic: false });
  const largeEst = estimateMaxReviewCostUsd({ promptTokens: 150_000, config: noExploreCfg, provider: 'anthropic', tier: 'deep', agentic: false });
  assert.ok(largeEst > smallEst);
  const midCap = (smallEst + largeEst) / 2;
  const pairedCfg = resolveConfig({
    ai: {
      model: 'claude-opus-5-5',
      fastModel: 'claude-sonnet-5-5',
      agentic: false,
      verify: false,
      maxCostUsdPerReview: midCap,
    },
  });
  assert.equal(
    applyReviewCostCap({ promptTokens: 2_000, config: pairedCfg, provider: 'anthropic', tier: 'deep', agentic: false }).tier,
    'deep'
  );
  assert.equal(
    applyReviewCostCap({ promptTokens: 150_000, config: pairedCfg, provider: 'anthropic', tier: 'deep', agentic: false }).tier,
    'fast'
  );

  // A cap that fits the fast tier keeps its exploration.
  const roomy = applyReviewCostCap({
    promptTokens: 30_000,
    config: resolveConfig({ ai: { maxCostUsdPerReview: 1 } }),
    provider: 'anthropic',
  });
  assert.deepEqual([roomy.tier, roomy.agentic, roomy.stillOverCap], ['fast', true, false]);

  // A fast model that costs more, or has no listed price, is no downgrade.
  for (const fastModel of ['claude-fable-5', 'claude-unpriced-9-9']) {
    const kept = applyReviewCostCap({
      promptTokens: 30_000,
      config: resolveConfig({
        ai: { model: 'claude-haiku-4-5', fastModel, agentic: false, verify: false, maxCostUsdPerReview: 0.1 },
      }),
      provider: 'anthropic',
    });
    assert.deepEqual([kept.tier, kept.downgraded, kept.stillOverCap], ['deep', false, true], fastModel);
  }

  // Unknown pricing fails open (returns null estimate).
  const unknownCfg = resolveConfig({
    ai: { model: 'claude-unpriced-9-9', maxCostUsdPerReview: 0.05 },
  });
  const unknownRes = applyReviewCostCap({
    promptTokens: 10_000,
    config: unknownCfg,
    provider: 'anthropic',
    tier: 'deep',
    agentic: true,
  });
  assert.equal(unknownRes.downgraded, false);
  assert.equal(unknownRes.initialEstimateUsd, null);
});

test('cost marker round-trips without breaking existing AI header markers and ignores spoofed comments', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const november = addAiCost(null, { now: Date.parse('2026-11-10T12:00:00Z'), usd: 0.5 });
  assert.deepEqual(november, { month: '2026-11', usd: 0.5, partial: false });
  const cost = addAiCost(addAiCost(november, { now, usd: 0.4 }), { now, usd: 0.2 });
  assert.deepEqual(cost, { month: '2026-12', usd: 0.6, partial: false });
  // An unpriced review keeps the known spend and marks the month partial from then on.
  const partial = addAiCost(addAiCost(cost, { now, usd: null }), { now, usd: 0.1 });
  assert.deepEqual(partial, { month: '2026-12', usd: 0.7, partial: true });

  const findings = [
    {
      file: 'src/a.js',
      line: 1,
      category: 'correctness',
      severity: 'maintainer',
      title: 'Check null',
      detail: 'Guard null.',
    },
  ];
  const body = renderAiComment({
    head: 'deadbeef1234567890',
    language: 'en',
    model: 'claude-sonnet-5-5',
    outcome: { result: { summary: 'ok', findings } },
    files: ['src/a.js'],
    blobs: 'eyJzcmMvYS5qcyI6ImFiYzEyMzQ1Njc4OSJ9',
    runTimestamps: [1000, 2000],
    findingsMarker: serializeFindings(findings),
    cost,
    costUsd: 0.0123,
    showCost: true,
  });
  assert.ok(body.includes(AI_COSTS_MARKER));
  assert.deepEqual(readAiRunTimestamps(body), [1000, 2000]);
  assert.deepEqual({ ...readAiBlobs(body) }, { 'src/a.js': 'abc123456789' });
  assert.equal(readAiFindings(body).length, 1);
  assert.deepEqual(readAiCost(body), cost);
  assert.match(body, /Estimated cost: ~\$0\.0123/);

  const bodyEsUsted = renderAiComment({
    head: 'deadbeef1234567890',
    language: 'es',
    formality: 'usted',
    model: 'claude-sonnet-5-5',
    outcome: { result: { summary: 'ok', findings: [] } },
    costUsd: 0.0123,
    showCost: true,
  });
  assert.match(bodyEsUsted, /Costo estimado: ~\$0\.0123/);

  const bodyEsTu = renderAiComment({
    head: 'deadbeef1234567890',
    language: 'es',
    formality: 'tu',
    model: 'claude-sonnet-5-5',
    outcome: { result: { summary: 'ok', findings: [] } },
    costUsd: 0.0123,
    showCost: true,
  });
  assert.match(bodyEsTu, /Costo estimado: ~\$0\.0123/);

  const bodyHidden = renderAiComment({
    head: 'deadbeef1234567890',
    language: 'en',
    model: 'claude-sonnet-5-5',
    outcome: { result: { summary: 'ok', findings: [] } },
    costUsd: 0.0123,
    showCost: false,
  });
  assert.doesNotMatch(bodyHidden, /Estimated cost/);

  const total = sumMonthlyCostUsd({
    now,
    botLogin: 'github-actions[bot]',
    comments: [
      { user: { type: 'Bot', login: 'github-actions[bot]' }, body },
      { user: { type: 'Bot', login: 'github-actions[bot]' }, body: `${AI_MARKER} head=abc -->\n<!-- centinela-ai-costs 2026-12:1.400000 -->\nBody` },
      { user: { type: 'User', login: 'attacker' }, body: `${AI_MARKER} head=abc -->\n<!-- centinela-ai-costs 2026-12:999.000000 -->\nSpoof` },
    ],
  });
  assert.equal(total, 2);

  const own = (id, text) => ({ id, user: { type: 'Bot', login: 'github-actions[bot]' }, body: text });
  assert.equal(sumMonthlyCostUsd({ now, comments: [own(1, body), own(1, body)] }), 0.6, 'repeated comment');
  const render = extra =>
    renderAiComment({
      head: 'deadbeef1234567890',
      language: 'en',
      model: 'claude-sonnet-5-5',
      outcome: { result: { summary: 'ok', findings } },
      ...extra,
    });
  assert.equal(sumMonthlyCostUsd({ now, comments: [own(1, render({ cost: partial }))] }), null);
  // Hidden markers alone over the comment limit: the body is cut, the spend is not.
  const cut = render({ cost, blobs: 'a'.repeat(32_000), findingsMarker: 'b'.repeat(30_000) });
  assert.equal(cut.length, MAX_COMMENT_CHARS);
  assert.deepEqual(readAiCost(cut), cost);
});

test('triagePullRequest skips repoIssueComments on count cap, pauses fail-closed on API error/truncation, and emits non-optional status notice', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const baseCfg = resolveConfig({
    mode: 'external',
    ai: {
      provider: 'anthropic',
      autoReview: 'tiered',
      maxAutoReviewsPerHour: 1,
      maxAutoReviewsPerPr: 8,
      maxCostUsdPerMonth: 0.005,
    },
  });
  let apiCalls = 0;
  const mockModel = {
    provider: 'anthropic',
    capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsEffort: true, supportsTools: true, cacheReadMultiplier: 0.1 },
    messages: { create: async () => ({ content: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }) },
    beta: { messages: { stream: () => ({ finalMessage: async () => ({ model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }], usage: { input_tokens: 100, output_tokens: 50 } }) }) } },
  };

  const triage = (client, config = baseCfg) =>
    triagePullRequest({
      client,
      config,
      number: 42,
      repo: 'acme/repo',
      version: 'abcdef12',
      botLogin: 'github-actions[bot]',
      env: {},
      log: () => {},
      clock: () => now,
      model: mockModel,
    });

  // 1. Count quota blocks first -> zero repoIssueComments calls.
  const countClient = makePrClient({
    comments: [{ id: 10, user: { type: 'Bot', login: 'github-actions[bot]' }, body: `${AI_MARKER} head=old -->\n<!-- centinela-ai-runs ${now - 1000} -->\nok` }],
    repoIssueCommentsImpl: async () => {
      apiCalls++;
      return [];
    },
  });
  await triage(countClient);
  assert.equal(apiCalls, 0);

  // 2. Monthly spend reached -> skips runAiReview and posts sub-cent notice.
  const overClient = makePrClient({
    repoIssueCommentsImpl: async () => [
      { user: { type: 'Bot', login: 'github-actions[bot]' }, body: `${AI_MARKER} head=old -->\n<!-- centinela-ai-costs 2026-12:0.006000 -->\nok` },
    ],
  });
  await triage(overClient);
  assert.equal(overClient.postedComments.length, 1);
  assert.match(overClient.postedComments[0], /monthly spending cap \(\$0\.0060 \/ \$0\.0050\) reached/);

  // 3. API error -> fail-closed monthly-budget-unknown notice.
  const errClient = makePrClient({
    repoIssueCommentsImpl: async () => {
      throw new Error('rate limit');
    },
  });
  await triage(errClient);
  assert.match(errClient.postedComments[0], /monthly spend could not be verified against the \$0\.0050 cap/);

  // 4. Truncated repo comments (length >= 3000) -> fail-closed.
  const truncClient = makePrClient({
    repoIssueCommentsImpl: async () => Array.from({ length: 3000 }, () => ({ user: { type: 'User', login: 'x' }, body: 'hi' })),
  });
  await triage(truncClient);
  assert.match(truncClient.postedComments[0], /monthly spend could not be verified/);

  // 5. A model without a listed price would never move the recorded spend -> fail-closed.
  const unpricedClient = makePrClient();
  await triage(unpricedClient, {
    ...baseCfg,
    ai: { ...baseCfg.ai, fastModel: 'claude-unpriced-9-9' },
  });
  assert.match(unpricedClient.postedComments[0], /monthly spend could not be verified/);

  // 6. Spend under the cap still reviews.
  const underClient = makePrClient();
  await triage(underClient);
  assert.doesNotMatch(underClient.postedComments[0], /monthly spend/);
  assert.ok(underClient.postedComments.some(body => body.startsWith(AI_MARKER)));

  // 7. No notice when this head, or every file in it, already has an AI review.
  const [file] = await makePrClient().pullFiles();
  for (const header of [
    `${AI_MARKER} head=${'1'.repeat(40)} -->`,
    `${AI_MARKER} head=abc123 -->\n<!-- centinela-ai-blobs ${serializeBlobMap([file])} -->`,
  ]) {
    const comment = {
      id: 10,
      user: { type: 'Bot', login: 'github-actions[bot]' },
      body: header.replace(' -->', ' -->\n<!-- centinela-ai-costs 2026-12:9.000000 -->'),
    };
    const doneClient = makePrClient({
      comments: [comment],
      repoIssueCommentsImpl: async () => [comment],
    });
    await triage(doneClient);
    assert.equal(doneClient.postedComments.length, 1);
    assert.doesNotMatch(doneClient.postedComments[0], /spending cap/);
  }

  // 8. The notice stays when the comment is cut to GitHub's limit.
  const findings = Array.from({ length: 900 }, (_, i) => ({
    id: 'tests',
    severity: 'suggestion',
    params: { lines: i + 10 },
    file: `src/file-${i}.js`,
  }));
  for (const [language, notice] of [
    ['en', /monthly spending cap \(\$0\.0060 \/ \$0\.0050\)/],
    ['es', /límite mensual de gasto \(\$0\.0060 \/ \$0\.0050\)/],
  ]) {
    const comment = renderComment({
      kind: 'pr',
      repo: 'acme/repo',
      config: resolveConfig({ language: { output: language, formality: 'tu' } }),
      author: 'dev',
      findings,
      language,
      key: 'abc',
      rulesVersion: '12345678',
      aiBudgetNotice: { reason: 'monthly-budget', spentUsd: 0.006, limitUsd: 0.005 },
    });
    assert.doesNotMatch(comment, /file-899/);
    assert.match(comment, notice);
  }
  assert.deepEqual(tuCoverageGaps(), []);
});

test('runAiReview applies maxCostUsdPerReview downgrade on manual calls and persists cost with injected clock', async () => {
  const fixedNow = Date.parse('2026-12-15T18:30:00Z');
  const logs = [];
  const usedModels = [];
  const cfg = resolveConfig({
    ai: {
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      fastModel: 'claude-sonnet-5-5',
      maxCostUsdPerReview: 0.05,
      showCost: true,
    },
  });
  const client = makePrClient();
  const mockModel = {
    provider: 'anthropic',
    capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsEffort: true, supportsTools: true, cacheReadMultiplier: 0.1 },
    messages: {
      create: async req => {
        usedModels.push(`explore:${req.model}`);
        return { content: [], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } };
      },
    },
    beta: {
      messages: {
        stream: req => {
          usedModels.push(`review:${req.model}`);
          return {
            finalMessage: async () => ({
              model: req.model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '{"summary":"Clean.","findings":[]}' }],
              usage: { input_tokens: 1000, output_tokens: 200 },
            }),
          };
        },
      },
    },
  };
  await runAiReview({
    options: {
      client,
      config: cfg,
      number: 42,
      dryRun: false,
      repo: 'acme/repo',
      version: 'abcdef12',
      botLogin: 'github-actions[bot]',
      log: msg => logs.push(msg),
      clock: () => fixedNow,
    },
    again: true,
    tier: 'deep',
    automatic: false,
    model: mockModel,
  });

  // Downgraded from deep (opus) to fast (sonnet) with agentic exploration disabled.
  assert.deepEqual(usedModels, ['review:claude-sonnet-5-5']);
  assert.ok(logs.some(l => l.includes('fast/full') && l.includes('claude-sonnet-5-5')));
  assert.ok(logs.some(l => /per-review budget|still exceeds/.test(l)));
  assert.equal(client.postedComments.length, 1);
  assert.deepEqual(readAiCost(client.postedComments[0]), { month: '2026-12', usd: 0.004, partial: false });
  assert.match(client.postedComments[0], /Estimated cost: ~\$0\.0040/);
});

test('worst-case estimate adds the explorer, review and verifier calls', () => {
  const estimate = ai =>
    estimateMaxReviewCostUsd({
      promptTokens: 30_000,
      config: resolveConfig({ ai: { promptCaching: false, maxToolSteps: 2, ...ai } }),
      provider: 'anthropic',
      tier: 'deep',
    });
  // Opus review: 30k input at $4 and 64k output at $20.
  const review = estimate({ agentic: false, verify: false });
  assert.equal(review, 1.4);
  // Sonnet verifier: 60k characters of evidence and 30k of candidates (39,131 tokens) at $2, and
  // 4,096 output at $10.
  assert.equal(estimate({ agentic: false, verify: true }), 1.519222);
  // The OpenAI adapter never asks for more than 16,384 output tokens.
  const openai = estimateMaxReviewCostUsd({
    promptTokens: 20_000,
    config: resolveConfig({ ai: { model: 'gpt-5', agentic: false, verify: false } }),
    provider: 'openai',
  });
  assert.equal(openai, estimateCostUsd({ model: 'gpt-5', usage: { input: 20_000, output: 16_384 } }).usd);
  // Two explorer steps re-send the 30k prompt, and the second also carries the first one's output.
  assert.ok(estimate({ agentic: true, verify: false }) > review + (2 * 30_000 * 2 + 2 * 2_048 * 10) / 1e6);
});

test('runAiReview uses the injected clock and the labeled route honors the per-review cap', async () => {
  const cfg = resolveConfig({
    ai: {
      model: 'claude-opus-5-5',
      fastModel: 'claude-sonnet-5-5',
      maxCostUsdPerReview: 0.05,
      maxCostUsdPerMonth: 0.001,
    },
  });

  // Automatic run uses injected clock for runTimestamps even when monthly cap is already exceeded on manual calls.
  const fixedNow = Date.parse('2026-12-16T09:00:00Z');
  const autoClient = makePrClient();
  const mockModel = {
    provider: 'anthropic',
    capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsEffort: true, supportsTools: true, cacheReadMultiplier: 0.1 },
    messages: { create: async () => ({ content: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }) },
    beta: {
      messages: {
        stream: req => ({
          finalMessage: async () => ({
            model: req.model,
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
            usage: { input_tokens: 1000, output_tokens: 200 },
          }),
        }),
      },
    },
  };
  await runAiReview({
    options: {
      client: autoClient,
      config: cfg,
      number: 42,
      dryRun: false,
      repo: 'acme/repo',
      version: 'abcdef12',
      botLogin: 'github-actions[bot]',
      log: () => {},
      clock: () => fixedNow,
    },
    again: true,
    tier: 'fast',
    automatic: true,
    model: mockModel,
  });
  assert.deepEqual(readAiRunTimestamps(autoClient.postedComments[0]), [fixedNow]);

  // Labeled AI review route also downgrades via maxCostUsdPerReview.
  const labeledModels = [];
  const labelClient = makePrClient({
    prOverrides: { labels: [{ name: cfg.labels.aiReview.name }] },
    repoIssueCommentsImpl: async () => [
      { user: { type: 'Bot', login: 'github-actions[bot]' }, body: `${AI_MARKER} head=old -->\n<!-- centinela-ai-costs 2026-12:5.000000 -->\nok` },
    ],
  });
  await runLabeledAiReview({
    client: labelClient,
    config: cfg,
    number: 42,
    dryRun: false,
    repo: 'acme/repo',
    version: 'abcdef12',
    botLogin: 'github-actions[bot]',
    log: () => {},
    clock: () => fixedNow,
    model: {
      ...mockModel,
      beta: {
        messages: {
          stream: req => {
            labeledModels.push(req.model);
            return {
              finalMessage: async () => ({
                model: req.model,
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
                usage: { input_tokens: 500, output_tokens: 100 },
              }),
            };
          },
        },
      },
    },
  });
  assert.deepEqual(labeledModels, ['claude-sonnet-5-5']);
});

test('runAiReview keeps a paid review when the verifier fails, and prices each explorer request on its own', async () => {
  const now = Date.parse('2026-12-16T09:00:00Z');
  const review = async (ai, { onCreate, model }) => {
    const client = makePrClient();
    const finding = {
      file: 'src/app.js',
      line: 1,
      category: 'correctness',
      severity: 'maintainer',
      title: 'Check null',
      detail: 'Guard null.',
    };
    await runAiReview({
      options: {
        client,
        config: resolveConfig({ ai }),
        number: 42,
        repo: 'acme/repo',
        version: 'abcdef12',
        botLogin: 'github-actions[bot]',
        log: () => {},
        clock: () => now,
      },
      model: {
        provider: 'anthropic',
        capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsTools: true },
        messages: { create: onCreate },
        beta: {
          messages: {
            stream: () => ({
              finalMessage: async () => ({
                model,
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: JSON.stringify({ summary: 'ok', findings: [finding] }) }],
                usage: { input_tokens: 1_000, output_tokens: 100 },
              }),
            }),
          },
        },
      },
    });
    return client.postedComments[0];
  };

  const overloaded = async () => {
    throw new Error('529 overloaded');
  };
  const kept = await review({ agentic: false }, { onCreate: overloaded, model: 'claude-opus-5-5' });
  assert.equal(readAiFindings(kept).length, 1);
  assert.deepEqual(readAiCost(kept), { month: '2026-12', usd: 0.006, partial: false });
  const unpriced = await review({ agentic: false }, { onCreate: overloaded, model: 'unlisted-model' });
  assert.deepEqual(readAiCost(unpriced), { month: '2026-12', usd: 0, partial: true });

  // Three 40k-token requests stay under the 100k-token rate: 3 x $0.0045, plus the $0.006 review.
  let step = 0;
  const explored = await review(
    { fastModel: 'claude-haiku-5-5', verify: false },
    {
      model: 'claude-opus-5-5',
      onCreate: async () => ({
        stop_reason: ++step < 3 ? 'tool_use' : 'end_turn',
        content: step < 3 ? [{ type: 'tool_use', id: `t${step}`, name: 'list_dir', input: { path: '.' } }] : [],
        usage: { input_tokens: 40_000, output_tokens: 1_000 },
      }),
    }
  );
  assert.equal(step, 3);
  assert.equal(readAiCost(explored).usd, 0.0195);
});

test('cost markers cover all 4 Centinela comment types, separate review comment IDs, resist spoofing, and avoid AI_MARKER collision', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const cost = usd => ({ month: '2026-12', usd, partial: false });

  assert.equal(typeof REPLY_MARKER, 'string');
  assert.equal(typeof formatAiCostMarker, 'function');
  assert.equal(typeof replaceAiCostMarker, 'function');

  const prAiBody = renderAiComment({
    head: 'deadbeef1234567890',
    language: 'en',
    model: 'claude-sonnet-5-5',
    outcome: { result: { summary: 'ok', findings: [] } },
    cost: cost(0.1),
  });
  const issueAiBody = renderIssueAiComment({
    issue: { number: 7, title: 'Bug', body: 'Details' },
    result: { summary: 'Triaged', labels: [], questions: [] },
    language: 'en',
    cost: cost(0.2),
  });
  const prTriageBody = renderComment({
    kind: 'pr',
    repo: 'acme/repo',
    config: resolveConfig({}),
    author: 'dev',
    findings: [],
    language: 'en',
    key: 'abcdef1234',
    rulesVersion: 'v1',
    approved: false,
    cost: cost(0.3),
  });
  const replyBody = renderThreadReply({
    result: { reply: 'Makes sense.', outcome: 'clarified' },
    parentFp: 'deadbeef1234',
    cost: cost(0.4),
  });

  // Headers stay intact alongside AI_COSTS_MARKER.
  assert.equal(readIssueAiKey(issueAiBody).length, 16);
  assert.equal(readMarker(prTriageBody), 'abcdef1234');
  assert.equal(parseMarker(prTriageBody).key, 'abcdef1234');
  assert.ok(replyBody.startsWith(REPLY_MARKER));
  assert.ok(!replyBody.startsWith(AI_MARKER));
  assert.ok(replyBody.includes(`${FEEDBACK_MARKER} outcome=clarified fp=deadbeef1234 -->`));
  assert.equal(
    countBotReplies([{ user: { type: 'Bot', login: 'github-actions[bot]' }, body: replyBody }], 'github-actions[bot]'),
    1
  );

  assert.deepEqual(readAiCost(prAiBody), cost(0.1));
  assert.deepEqual(readAiCost(issueAiBody), cost(0.2));
  assert.deepEqual(readAiCost(prTriageBody), cost(0.3));
  assert.deepEqual(readAiCost(replyBody), cost(0.4));
  // Bare cost marker without a recognized Centinela header is rejected.
  assert.equal(readAiCost(`${AI_COSTS_MARKER}2026-12:5.000000 -->\nSpoof`), null);

  // Colliding numeric IDs across issue comments and PR review comments both count.
  const bot = { type: 'Bot', login: 'github-actions[bot]' };
  const total = sumMonthlyCostUsd({
    now,
    botLogin: 'github-actions[bot]',
    comments: [
      { id: 1, user: bot, body: prAiBody },
      { id: 2, user: bot, body: issueAiBody },
      { id: 3, user: bot, body: prTriageBody },
      // Spoofed/non-Centinela comments are ignored.
      { id: 4, user: bot, body: `${AI_COSTS_MARKER}2026-12:9.000000 -->\nbare` },
      { id: 5, user: bot, body: `<!-- other-bot -->\n${AI_COSTS_MARKER}2026-12:9.000000 -->` },
      { id: 6, user: { type: 'User', login: 'attacker' }, body: replyBody },
    ],
    reviewComments: [
      { id: 1, user: bot, body: replyBody },
      { id: 1, user: bot, body: replyBody },
    ],
  });
  assert.equal(total, 1);

  // Any partial (+) marker in reviewComments fails closed to null.
  assert.equal(
    sumMonthlyCostUsd({
      now,
      botLogin: 'github-actions[bot]',
      comments: [{ id: 1, user: bot, body: prAiBody }],
      reviewComments: [
        {
          id: 2,
          user: bot,
          body: renderThreadReply({
            result: { reply: 'Ok', outcome: 'acknowledged' },
            parentFp: null,
            cost: { month: '2026-12', usd: 0.01, partial: true },
          }),
        },
      ],
    }),
    null
  );

  // replaceAiCostMarker updates in place and leaves unrecognized bodies untouched.
  const patchedTriage = replaceAiCostMarker(prTriageBody, cost(0.55));
  assert.deepEqual(readAiCost(patchedTriage), cost(0.55));
  assert.equal(readMarker(patchedTriage), 'abcdef1234');
  assert.equal(
    replaceAiCostMarker('<!-- other-bot -->\nhello', cost(0.55)),
    '<!-- other-bot -->\nhello'
  );

  // Regression: PR with an AI review comment followed by a cost-bearing conversation reply in the
  // main thread still updates the AI review comment rather than overwriting the reply.
  const updatedTargets = [];
  const collisionClient = makePrClient({
    comments: [
      { id: 100, user: bot, body: prAiBody },
      { id: 200, user: bot, body: replyBody },
    ],
  });
  collisionClient.upsertComment = async (_n, existing, body) => {
    updatedTargets.push({ id: existing?.id ?? null, body });
    return { id: existing?.id ?? 999, body };
  };
  await runAiReview({
    options: {
      client: collisionClient,
      config: resolveConfig({ ai: { provider: 'anthropic', agentic: false, verify: false } }),
      number: 42,
      dryRun: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'github-actions[bot]',
      log: () => {},
      clock: () => now,
    },
    again: true,
    tier: 'fast',
    model: {
      provider: 'anthropic',
      capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsTools: true },
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => ({
              model: 'claude-sonnet-5-5',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '{"summary":"Updated.","findings":[]}' }],
              usage: { input_tokens: 100, output_tokens: 50 },
            }),
          }),
        },
      },
    },
  });
  assert.equal(updatedTargets.length, 1);
  assert.equal(updatedTargets[0].id, 100);
});

test('applySingleCallCostCap downgrades expensive explicit models, clamps provider caps, and resolves foreign names', () => {
  // Anthropic has no caps.maxOutputTokens: output tokens must still be priced using maxOutputTokens.
  const anthropicCfg = resolveConfig({
    ai: { model: 'claude-opus-5-5', fastModel: 'claude-sonnet-5-5', maxCostUsdPerReview: 0.1 },
  });
  const downgraded = applySingleCallCostCap({
    model: 'claude-opus-5-5',
    explicitModel: true,
    fallbackModel: 'claude-sonnet-5-5',
    promptChars: 2_300,
    maxOutputTokens: 8192,
    config: anthropicCfg,
    provider: 'anthropic',
  });
  assert.equal(downgraded.model, 'claude-sonnet-5-5');
  assert.equal(downgraded.downgraded, true);
  assert.ok(downgraded.initialEstimateUsd > 0.1);
  assert.ok(downgraded.finalEstimateUsd < downgraded.initialEstimateUsd);

  // Keeps explicit model when worst-case cost is within cap.
  const kept = applySingleCallCostCap({
    model: 'claude-opus-5-5',
    explicitModel: true,
    fallbackModel: 'claude-sonnet-5-5',
    promptChars: 2_300,
    maxOutputTokens: 4096,
    config: resolveConfig({ ai: { maxCostUsdPerReview: 5 } }),
    provider: 'anthropic',
  });
  assert.equal(kept.model, 'claude-opus-5-5');
  assert.equal(kept.downgraded, false);
  assert.equal(kept.stillOverCap, false);

  // Never downgrades when fallback is pricier or unpriced.
  const noDowngrade = applySingleCallCostCap({
    model: 'claude-haiku-4-5',
    explicitModel: true,
    fallbackModel: 'claude-opus-5-5',
    promptChars: 2_300,
    maxOutputTokens: 4096,
    config: resolveConfig({ ai: { maxCostUsdPerReview: 0.001 } }),
    provider: 'anthropic',
  });
  assert.equal(noDowngrade.model, 'claude-haiku-4-5');
  assert.equal(noDowngrade.downgraded, false);
  assert.equal(noDowngrade.stillOverCap, true);

  // Clamps input to provider limit (github-models: $0 free tier, capped at 7k tokens).
  const ghModels = applySingleCallCostCap({
    model: 'openai/gpt-4.1-mini',
    explicitModel: true,
    fallbackModel: 'openai/gpt-4.1-mini',
    promptChars: 1_000_000,
    maxOutputTokens: 4096,
    config: resolveConfig({ ai: { maxCostUsdPerReview: 0.01 } }),
    provider: 'github-models',
  });
  assert.equal(ghModels.model, 'openai/gpt-4.1-mini');
  assert.equal(ghModels.initialEstimateUsd, 0);
  assert.equal(ghModels.downgraded, false);

  // Foreign deep Claude model on OpenAI resolves to gpt-5 even without a cap, and downgrades to gpt-4.1-mini under cap.
  const resolvedNoCap = applySingleCallCostCap({
    model: 'claude-opus-5-5',
    explicitModel: true,
    fallbackModel: 'claude-sonnet-5-5',
    promptChars: 2_300,
    maxOutputTokens: 4096,
    config: resolveConfig({ ai: { maxCostUsdPerReview: null } }),
    provider: 'openai',
  });
  assert.equal(resolvedNoCap.model, 'gpt-5');
  assert.equal(resolvedNoCap.downgraded, false);

  const resolvedUnderCap = applySingleCallCostCap({
    model: 'claude-opus-5-5',
    explicitModel: true,
    fallbackModel: 'claude-sonnet-5-5',
    promptChars: 2_300,
    maxOutputTokens: 4096,
    config: resolveConfig({ ai: { maxCostUsdPerReview: 0.02 } }),
    provider: 'openai',
  });
  assert.equal(resolvedUnderCap.model, 'gpt-4.1-mini');
  assert.equal(resolvedUnderCap.downgraded, true);
});

test('triageIssue enforces monthly cap, records AI_COSTS_MARKER, patches failed edits, and downgrades under per-review cap', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const bot = { type: 'Bot', login: 'github-actions[bot]' };
  const makeIssueClient = ({
    comments = [],
    repoIssueComments = [],
    repoReviewComments = [],
    repoIssueCommentsErr = null,
    reReadComments = null,
  } = {}) => {
    const upserts = [];
    const updates = [];
    let readCount = 0;
    return {
      upserts,
      updates,
      issue: async () => ({
        number: 11,
        state: 'open',
        title: 'Add dark mode',
        body: 'Please support dark mode across the settings page.',
        user: { login: 'outside-dev', type: 'User' },
        author_association: 'NONE',
        labels: [],
      }),
      comments: async () => {
        readCount++;
        return reReadComments && readCount > 1 ? reReadComments : comments;
      },
      repoIssueComments: async () => {
        if (repoIssueCommentsErr) throw repoIssueCommentsErr;
        return repoIssueComments;
      },
      repoReviewComments: async () => repoReviewComments,
      repository: async () => ({ default_branch: 'main', private: false }),
      collaboratorPermission: async () => 'read',
      fileAt: async () => null,
      tree: async () => [],
      searchIssues: async () => [],
      recentMergedPrs: async () => [],
      ensureLabel: async () => {},
      addLabels: async () => {},
      removeLabel: async () => {},
      updateComment: async (id, body) => {
        updates.push({ id, body });
        return { status: 200, data: { id, body } };
      },
      upsertComment: async (_n, existing, body) => {
        upserts.push({ existing, body });
        return { id: existing?.id ?? 50, body };
      },
    };
  };

  let modelCalls = 0;
  const seenModels = [];
  const makeModel = (reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"summary":"Repro needed","labels":[],"questions":[],"needsClarification":false,"contributionBrief":""}' }] }) => ({
    provider: 'anthropic',
    messages: {
      create: async req => {
        modelCalls++;
        seenModels.push(req.model);
        return {
          model: req.model,
          usage: { input_tokens: 1_000, output_tokens: 200 },
          ...reply,
        };
      },
    },
  });

  const cfg = resolveConfig({
    mode: 'external',
    ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', maxCostUsdPerMonth: 0.01 },
    issues: { aiTriage: true, aiModel: 'claude-sonnet-5-5' },
  });

  // 1. Pauses when monthly cap is reached via conversation review comments.
  const reviewReplyOverCap = renderThreadReply({
    result: { reply: 'Answered', outcome: 'clarified' },
    parentFp: null,
    cost: { month: '2026-12', usd: 0.02, partial: false },
  });
  await triageIssue({
    client: makeIssueClient({ repoReviewComments: [{ id: 1, user: bot, body: reviewReplyOverCap }] }),
    config: cfg,
    number: 11,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: makeModel(),
    log: () => {},
    clock: () => now,
  });
  assert.equal(modelCalls, 0);

  // 2. Pauses fail-closed on unpriced issues.aiModel or history error.
  await triageIssue({
    client: makeIssueClient(),
    config: { ...cfg, issues: { ...cfg.issues, aiModel: 'claude-unpriced-9-9' } },
    number: 11,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: makeModel(),
    log: () => {},
    clock: () => now,
  });
  await triageIssue({
    client: makeIssueClient({ repoIssueCommentsErr: new Error('503') }),
    config: cfg,
    number: 11,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: makeModel(),
    log: () => {},
    clock: () => now,
  });
  assert.equal(modelCalls, 0);

  // 3. Under cap writes AI_COSTS_MARKER without breaking readIssueAiKey, and downgrades expensive aiModel.
  const underClient = makeIssueClient();
  await triageIssue({
    client: underClient,
    config: resolveConfig({
      mode: 'external',
      ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', maxCostUsdPerMonth: 1, maxCostUsdPerReview: 0.1 },
      issues: { aiTriage: true, aiModel: 'claude-opus-5-5' },
    }),
    number: 11,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: makeModel(),
    log: () => {},
    clock: () => now,
  });
  assert.equal(modelCalls, 1);
  assert.equal(seenModels[0], 'claude-sonnet-5-5');
  assert.equal(underClient.upserts.length, 1);
  assert.ok(readIssueAiKey(underClient.upserts[0].body));
  assert.deepEqual(readAiCost(underClient.upserts[0].body), { month: '2026-12', usd: 0.004, partial: false });

  // 4. Manual runAi: true bypasses monthly cap and still records spend.
  const manualClient = makeIssueClient({
    repoIssueComments: [
      { id: 9, user: bot, body: `${AI_MARKER} head=abc -->\n${AI_COSTS_MARKER}2026-12:5.000000 -->\nok` },
    ],
  });
  await triageIssue({
    client: manualClient,
    config: cfg,
    number: 11,
    dryRun: false,
    force: false,
    runAi: true,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: makeModel(),
    log: () => {},
    clock: () => now,
  });
  assert.equal(manualClient.upserts.length, 1);
  assert.deepEqual(readAiCost(manualClient.upserts[0].body), { month: '2026-12', usd: 0.004, partial: false });

  // 5. First-time failed call stays comment-free; failed edit with existingAi re-reads and patches only cost.
  const firstFailClient = makeIssueClient();
  await triageIssue({
    client: firstFailClient,
    config: { ...cfg, ai: { ...cfg.ai, maxCostUsdPerMonth: 1 } },
    number: 11,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: makeModel({ stop_reason: 'max_tokens', content: [] }),
    log: () => {},
    clock: () => now,
  });
  assert.equal(firstFailClient.upserts.length, 0);

  const priorAi = {
    id: 77,
    user: bot,
    body: `${ISSUE_AI_MARKER} key=0000000000000000 -->\n${AI_COSTS_MARKER}2026-12:0.002000 -->\nOld summary`,
  };
  const concurrentAi = {
    id: 77,
    user: bot,
    body: `${ISSUE_AI_MARKER} key=0000000000000000 -->\n${AI_COSTS_MARKER}2026-12:0.003000 -->\nConcurrent summary`,
  };
  const editFailClient = makeIssueClient({
    comments: [priorAi],
    reReadComments: [concurrentAi],
  });
  await triageIssue({
    client: editFailClient,
    config: { ...cfg, ai: { ...cfg.ai, maxCostUsdPerMonth: 1 } },
    number: 11,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: makeModel({ stop_reason: 'max_tokens', content: [] }),
    log: () => {},
    clock: () => now,
  });
  assert.equal(editFailClient.upserts.length, 0);
  assert.equal(editFailClient.updates.length, 1);
  assert.ok(editFailClient.updates[0].body.includes('Concurrent summary'));
  assert.deepEqual(readAiCost(editFailClient.updates[0].body), { month: '2026-12', usd: 0.007, partial: false });
});

test('runConversation enforces monthly cap for non-maintainers, records spend, posts fallback on billed failures, and downgrades model', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const bot = { type: 'Bot', login: 'github-actions[bot]' };
  const makeConvClient = ({
    repoIssueComments = [],
    repoReviewComments = [],
    repoIssueCommentsErr = null,
    permission = 'read',
  } = {}) => {
    const replies = [];
    const issueComments = [];
    return {
      replies,
      issueComments,
      pull: async () => ({
        number: 42,
        title: 'feat(core): demo',
        user: { login: 'author', type: 'User' },
        author_association: 'CONTRIBUTOR',
        head: { sha: '1111111111111111111111111111111111111111' },
        base: { ref: 'main', sha: '2222222222222222222222222222222222222222' },
      }),
      reviewComments: async () => [
        {
          id: 500,
          user: bot,
          path: 'src/app.js',
          line: 10,
          body: 'Check null.\n\n<!-- centinela-ai-finding fp=deadbeef1234 sev=suggestion -->',
        },
      ],
      comments: async () => [],
      repoIssueComments: async () => {
        if (repoIssueCommentsErr) throw repoIssueCommentsErr;
        return repoIssueComments;
      },
      repoReviewComments: async () => repoReviewComments,
      repository: async () => ({ default_branch: 'main', private: false }),
      collaboratorPermission: async () => permission,
      fileAt: async () => null,
      tree: async () => [],
      replyToReviewComment: async (_n, id, body) => replies.push({ id, body }),
      comment: async (_n, body) => issueComments.push(body),
      resolveReviewThreadForComment: async () => true,
    };
  };

  let calls = 0;
  const usedModels = [];
  const makeModel = (reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"reply":"Good point.","outcome":"clarified","learningCandidate":""}' }] }) => ({
    provider: 'anthropic',
    messages: {
      create: async req => {
        calls++;
        usedModels.push(req.model);
        return {
          model: req.model,
          usage: { input_tokens: 1_000, output_tokens: 200 },
          ...reply,
        };
      },
    },
  });

  const cfg = resolveConfig({
    ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', maxCostUsdPerMonth: 0.01 },
    conversation: { enabled: true, model: 'claude-sonnet-5-5', maxAuthorReplies: 5 },
  });
  const baseConv = {
    isReviewComment: true,
    inReplyToId: 500,
    language: 'en',
    comment: { id: 501, user: { login: 'author', type: 'User' }, author_association: 'CONTRIBUTOR', body: 'Why?' },
  };

  // 1. Non-maintainer blocked by review-comment spend, unpriced model, or history error.
  const overReply = renderThreadReply({
    result: { reply: 'Prev', outcome: 'clarified' },
    parentFp: null,
    cost: { month: '2026-12', usd: 0.02, partial: false },
  });
  await runConversation({
    options: {
      client: makeConvClient({ repoReviewComments: [{ id: 1, user: bot, body: overReply }] }),
      config: cfg,
      number: 42,
      dryRun: false,
      botLogin: 'github-actions[bot]',
      log: () => {},
      clock: () => now,
    },
    conversation: baseConv,
    env: {},
    model: makeModel(),
  });
  await runConversation({
    options: {
      client: makeConvClient(),
      config: { ...cfg, conversation: { ...cfg.conversation, model: 'claude-unpriced-9-9' } },
      number: 42,
      dryRun: false,
      botLogin: 'github-actions[bot]',
      log: () => {},
      clock: () => now,
    },
    conversation: baseConv,
    env: {},
    model: makeModel(),
  });
  await runConversation({
    options: {
      client: makeConvClient({ repoIssueCommentsErr: new Error('timeout') }),
      config: cfg,
      number: 42,
      dryRun: false,
      botLogin: 'github-actions[bot]',
      log: () => {},
      clock: () => now,
    },
    conversation: baseConv,
    env: {},
    model: makeModel(),
  });
  assert.equal(calls, 0);

  // 2. Maintainer runs over cap, downgrades expensive conversation.model, and records REPLY_MARKER + cost.
  const maintClient = makeConvClient({
    permission: 'write',
    repoReviewComments: [{ id: 1, user: bot, body: overReply }],
  });
  await runConversation({
    options: {
      client: maintClient,
      config: resolveConfig({
        ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', maxCostUsdPerMonth: 0.01, maxCostUsdPerReview: 0.05 },
        conversation: { enabled: true, model: 'claude-opus-5-5', maxAuthorReplies: 5 },
      }),
      number: 42,
      dryRun: false,
      botLogin: 'github-actions[bot]',
      log: () => {},
      clock: () => now,
    },
    conversation: {
      ...baseConv,
      comment: { id: 502, user: { login: 'maint', type: 'User' }, author_association: 'OWNER', body: 'Explain?' },
    },
    env: {},
    model: makeModel(),
  });
  assert.equal(calls, 1);
  assert.equal(usedModels[0], 'claude-sonnet-5-5');
  assert.equal(maintClient.replies.length, 1);
  assert.ok(maintClient.replies[0].body.startsWith(REPLY_MARKER));
  assert.deepEqual(readAiCost(maintClient.replies[0].body), { month: '2026-12', usd: 0.004, partial: false });
  assert.ok(maintClient.replies[0].body.includes('<!-- centinela-feedback outcome=clarified fp=deadbeef1234 -->'));

  // 3. Billed failure (truncated / refusal / unreadable with usage) posts localized fallback with markers.
  for (const [language, reply, expectedRe] of [
    ['en', { stop_reason: 'max_tokens', content: [] }, /Could not generate/i],
    ['es', { stop_reason: 'refusal', content: [] }, /No se pudo generar/i],
    ['en', { stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] }, /Could not generate/i],
  ]) {
    const failClient = makeConvClient();
    await runConversation({
      options: {
        client: failClient,
        config: { ...cfg, ai: { ...cfg.ai, maxCostUsdPerMonth: 1 } },
        number: 42,
        dryRun: false,
        botLogin: 'github-actions[bot]',
        log: () => {},
        clock: () => now,
      },
      conversation: { ...baseConv, language },
      env: {},
      model: makeModel(reply),
    });
    assert.equal(failClient.replies.length, 1);
    const body = failClient.replies[0].body;
    assert.ok(body.startsWith(REPLY_MARKER));
    assert.deepEqual(readAiCost(body), { month: '2026-12', usd: 0.004, partial: false });
    assert.ok(body.includes('<!-- centinela-feedback outcome=acknowledged fp=deadbeef1234 -->'));
    assert.match(body, expectedRe);
    assert.equal(countBotReplies([{ user: bot, body }], 'github-actions[bot]'), 1);
  }
});

test('triagePullRequest enforces budget for verifyOpenThreads, shares spendState, and preserves spend when PR head moves', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const bot = { type: 'Bot', login: 'github-actions[bot]' };
  const openThread = {
    id: 'T1',
    isResolved: false,
    isOutdated: false,
    path: 'src/app.js',
    line: 2,
    comments: {
      nodes: [
        {
          databaseId: 901,
          body: 'Fix null.\n\n<!-- centinela-ai-finding fp=abc12345 sev=suggestion -->',
          author: { login: 'github-actions' },
        },
      ],
    },
  };

  // 1. Over monthly cap -> skips verifyOpenThreads (0 model calls) AND auto AI review.
  let modelCalls = 0;
  const mockModel = {
    provider: 'anthropic',
    capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsTools: true },
    messages: {
      create: async req => {
        modelCalls++;
        return {
          model: req.model,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"decisions":[{"threadId":"T1","status":"still_open","reason":"Still open"}]}' }],
          usage: { input_tokens: 1_000, output_tokens: 200 },
        };
      },
    },
    beta: {
      messages: {
        stream: req => ({
          finalMessage: async () => {
            modelCalls++;
            return {
              model: req.model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
              usage: { input_tokens: 1_000, output_tokens: 200 },
            };
          },
        }),
      },
    },
  };

  let historyReads = 0;
  const overClient = makePrClient({
    repoIssueCommentsImpl: async () => {
      historyReads++;
      return [
        { id: 1, user: bot, body: `${AI_MARKER} head=old -->\n${AI_COSTS_MARKER}2026-12:0.050000 -->\nok` },
      ];
    },
  });
  overClient.reviewThreads = async () => [openThread];
  await triagePullRequest({
    client: overClient,
    config: resolveConfig({
      mode: 'external',
      ai: { provider: 'anthropic', autoReview: 'tiered', maxCostUsdPerMonth: 0.01 },
    }),
    number: 42,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: mockModel,
    log: () => {},
    clock: () => now,
  });
  assert.equal(modelCalls, 0);
  // Shared spendState reads monthly history only once across verifyOpenThreads + auto AI review.
  assert.equal(historyReads, 1);

  // 2. Unpriced conversation.model blocks verifyOpenThreads WITHOUT falsely blocking auto AI review.
  let verifyCalls = 0;
  let reviewCalls = 0;
  const mixedModel = {
    ...mockModel,
    messages: {
      create: async req => {
        verifyCalls++;
        return { model: req.model, stop_reason: 'end_turn', content: [{ type: 'text', text: '{"decisions":[]}' }], usage: { input_tokens: 100, output_tokens: 50 } };
      },
    },
    beta: {
      messages: {
        stream: req => ({
          finalMessage: async () => {
            reviewCalls++;
            return { model: req.model, stop_reason: 'end_turn', content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }], usage: { input_tokens: 100, output_tokens: 50 } };
          },
        }),
      },
    },
  };
  const unpricedConvClient = makePrClient();
  unpricedConvClient.reviewThreads = async () => [openThread];
  await triagePullRequest({
    client: unpricedConvClient,
    config: resolveConfig({
      mode: 'external',
      ai: {
        provider: 'anthropic',
        autoReview: 'tiered',
        agentic: false,
        verify: false,
        fastModel: 'claude-sonnet-5-5',
        maxCostUsdPerMonth: 1,
      },
      conversation: { model: 'claude-unpriced-9-9' },
    }),
    number: 42,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: mixedModel,
    log: () => {},
    clock: () => now,
  });
  assert.equal(verifyCalls, 0);
  assert.equal(reviewCalls, 1);

  // 3. verifyOpenThreads downgrades under maxCostUsdPerReview, writes cost to PR triage comment,
  //    and pushes spendState over cap to pause auto AI review in the same run.
  const verifySeenModels = [];
  let autoReviewRuns = 0;
  let singleReadCount = 0;
  const verifyThenPauseClient = makePrClient({
    repoIssueCommentsImpl: async () => {
      singleReadCount++;
      return [];
    },
  });
  verifyThenPauseClient.reviewThreads = async () => [openThread];
  await triagePullRequest({
    client: verifyThenPauseClient,
    config: resolveConfig({
      mode: 'external',
      ai: {
        provider: 'anthropic',
        autoReview: 'tiered',
        fastModel: 'claude-sonnet-5-5',
        maxCostUsdPerReview: 0.05,
        maxCostUsdPerMonth: 0.003,
      },
      conversation: { model: 'claude-opus-5-5' },
    }),
    number: 42,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: {
      ...mockModel,
      messages: {
        create: async req => {
          verifySeenModels.push(req.model);
          return {
            model: req.model,
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"decisions":[{"threadId":"T1","status":"still_open","reason":"Still open"}]}' }],
            usage: { input_tokens: 1_000, output_tokens: 200 },
          };
        },
      },
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => {
              autoReviewRuns++;
              return { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }], usage: { input_tokens: 100, output_tokens: 50 } };
            },
          }),
        },
      },
    },
    log: () => {},
    clock: () => now,
  });
  assert.deepEqual(verifySeenModels, ['claude-sonnet-5-5']);
  assert.equal(singleReadCount, 1);
  assert.equal(autoReviewRuns, 0);
  assert.equal(verifyThenPauseClient.postedComments.length, 1);
  assert.deepEqual(readAiCost(verifyThenPauseClient.postedComments[0]), { month: '2026-12', usd: 0.004, partial: false });
  assert.match(verifyThenPauseClient.postedComments[0], /monthly spending cap/);

  // 4. When PR head moves after verifyOpenThreads, re-reads comments and patches latest triage comment cost only.
  const concurrentBody = '<!-- centinela key=cafe1234 -->\n<!-- centinela-ai-costs 2026-12:0.002000 -->\nConcurrent update';
  let pullReads = 0;
  let commentReads = 0;
  const headMovedClient = makePrClient({
    comments: [{ id: 88, user: bot, body: '<!-- centinela key=dead0000 -->\nOld body' }],
  });
  headMovedClient.pull = async () => {
    pullReads++;
    return {
      number: 42,
      state: 'open',
      title: 'feat(core): add helper',
      body: '## What\nAdds helper.\n\n## Why\nReuse logic.\n\n## How to test\nnpm test',
      user: { login: 'outside-dev' },
      author_association: 'CONTRIBUTOR',
      changed_files: 1,
      commits: 1,
      head: { sha: pullReads === 1 ? '1'.repeat(40) : '9'.repeat(40), ref: 'feat', repo: { full_name: 'outside-dev/repo' } },
      base: { sha: '2'.repeat(40), ref: 'main', repo: { full_name: 'acme/repo' } },
      labels: [],
    };
  };
  headMovedClient.comments = async () => {
    commentReads++;
    return commentReads === 1
      ? [{ id: 88, user: bot, body: '<!-- centinela key=dead0000 -->\nOld body' }]
      : [{ id: 88, user: bot, body: concurrentBody }];
  };
  headMovedClient.reviewThreads = async () => [openThread];
  await triagePullRequest({
    client: headMovedClient,
    config: resolveConfig({ mode: 'external', ai: { provider: 'anthropic', autoReview: 'off', maxCostUsdPerMonth: 1 } }),
    number: 42,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: mockModel,
    log: () => {},
    clock: () => now,
  });
  assert.equal(headMovedClient.updatedComments.length, 1);
  assert.ok(headMovedClient.updatedComments[0].includes('Concurrent update'));
  assert.equal(readMarker(headMovedClient.updatedComments[0]), 'cafe1234');
  assert.deepEqual(readAiCost(headMovedClient.updatedComments[0]), { month: '2026-12', usd: 0.006, partial: false });
});

test('runLearn pauses AI distillation on automatic weekly runs over cap, while manual runLearn stays available', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const bot = { type: 'Bot', login: 'github-actions[bot]' };
  const makeLearnClient = () => ({
    repository: async () => ({ default_branch: 'main', private: false }),
    fileAt: async () => null,
    tree: async () => ['src/app.js'],
    repoReviewComments: async () => [
      {
        id: 1,
        user: { login: 'maint', type: 'User' },
        author_association: 'OWNER',
        body: 'Always guard null before reading .length in handlers.',
        path: 'src/app.js',
        created_at: new Date(now - 3600_000).toISOString(),
      },
    ],
    repoIssueComments: async () => [
      { id: 2, user: bot, body: `${AI_MARKER} head=old -->\n${AI_COSTS_MARKER}2026-12:5.000000 -->\nok` },
    ],
    mergedPulls: async () => [],
    collaboratorPermission: async () => 'admin',
  });

  let aiCalls = 0;
  const mockModel = {
    provider: 'anthropic',
    messages: {
      create: async req => {
        aiCalls++;
        return {
          model: req.model,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"candidates":[]}' }],
          usage: { input_tokens: 100, output_tokens: 50 },
        };
      },
    },
  };
  const cfg = resolveConfig({
    ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', maxCostUsdPerMonth: 0.01 },
    learnings: { enabled: true, harvestRegressions: false },
  });

  // Automatic weekly run skips AI distillation over cap.
  await runLearn({
    options: { client: makeLearnClient(), config: cfg, dryRun: true, botLogin: 'github-actions[bot]', repo: 'acme/repo', log: () => {} },
    openPr: false,
    automatic: true,
    now,
    env: {},
    model: mockModel,
  });
  assert.equal(aiCalls, 0);

  // Manual runLearn still runs AI distillation over cap.
  await runLearn({
    options: { client: makeLearnClient(), config: cfg, dryRun: true, botLogin: 'github-actions[bot]', repo: 'acme/repo', log: () => {} },
    openPr: false,
    automatic: false,
    now,
    env: {},
    model: mockModel,
  });
  assert.equal(aiCalls, 1);
});

test('runBackfill shares spendState across items so history is fetched once and earlier PR spend pauses later PRs', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  let historyReads = 0;
  let aiReviews = 0;
  const prFor = number => ({
    number,
    state: 'open',
    title: `feat(core): item ${number}`,
    body: '## What\nWork.\n\n## Why\nNeed.\n\n## How to test\nnpm test',
    user: { login: 'outside-dev', type: 'User' },
    author_association: 'CONTRIBUTOR',
    changed_files: 1,
    commits: 1,
    head: { sha: `${number}`.repeat(40).slice(0, 40), ref: `feat-${number}`, repo: { full_name: 'outside-dev/repo' } },
    base: { sha: '2'.repeat(40), ref: 'main', repo: { full_name: 'acme/repo' } },
    labels: [],
    pull_request: { url: `https://api.github.com/repos/acme/repo/pulls/${number}` },
  });

  const base = makePrClient({
    repoIssueCommentsImpl: async () => {
      historyReads++;
      return [];
    },
  });
  const backfillClient = {
    ...base,
    openItems: async () => [prFor(1), prFor(2)],
    pull: async n => prFor(n),
    repoReviewComments: async () => [],
  };

  const mockModel = {
    provider: 'anthropic',
    capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsTools: true },
    messages: { create: async () => ({ content: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }) },
    beta: {
      messages: {
        stream: req => ({
          finalMessage: async () => {
            aiReviews++;
            return {
              model: req.model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
              usage: { input_tokens: 1_000, output_tokens: 200 },
            };
          },
        }),
      },
    },
  };

  await runBackfill({
    client: backfillClient,
    config: resolveConfig({
      mode: 'external',
      ai: { provider: 'anthropic', autoReview: 'tiered', agentic: false, verify: false, maxCostUsdPerMonth: 0.003 },
    }),
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: mockModel,
    log: () => {},
    clock: () => now,
  });

  assert.equal(historyReads, 1);
  assert.equal(aiReviews, 1);
});

test('structural guard: every automatic AI entry point makes zero model calls when maxCostUsdPerMonth is exceeded', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const bot = { type: 'Bot', login: 'github-actions[bot]' };
  const overSpendComments = [
    { id: 1, user: bot, body: `${AI_MARKER} head=old -->\n${AI_COSTS_MARKER}2026-12:5.000000 -->\nok` },
  ];
  let totalModelCalls = 0;
  const countingModel = {
    provider: 'anthropic',
    capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsTools: true },
    messages: {
      create: async () => {
        totalModelCalls++;
        throw new Error('should not call model over monthly cap');
      },
    },
    beta: {
      messages: {
        stream: () => {
          totalModelCalls++;
          throw new Error('should not stream model over monthly cap');
        },
      },
    },
  };
  const cfg = resolveConfig({
    mode: 'external',
    ai: { provider: 'anthropic', autoReview: 'tiered', maxCostUsdPerMonth: 0.01 },
    issues: { aiTriage: true },
    conversation: { enabled: true },
    learnings: { enabled: true, harvestRegressions: false },
  });

  // 1. triagePullRequest (verifyOpenThreads + auto AI review)
  const prClient = makePrClient({ repoIssueCommentsImpl: async () => overSpendComments });
  prClient.repoReviewComments = async () => [];
  prClient.reviewThreads = async () => [
    {
      id: 'T1',
      isResolved: false,
      isOutdated: false,
      path: 'src/app.js',
      line: 2,
      comments: {
        nodes: [{ databaseId: 10, body: 'Fix.\n\n<!-- centinela-ai-finding fp=abc12345 sev=suggestion -->', author: { login: 'github-actions' } }],
      },
    },
  ];
  await triagePullRequest({
    client: prClient,
    config: cfg,
    number: 42,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: countingModel,
    log: () => {},
    clock: () => now,
  });

  // 2. triageIssue (auto AI issue triage)
  await triageIssue({
    client: {
      ...prClient,
      issue: async () => ({
        number: 12,
        state: 'open',
        title: 'Feature idea',
        body: 'Details.',
        user: { login: 'outside-dev', type: 'User' },
        author_association: 'NONE',
        labels: [],
      }),
      searchIssues: async () => [],
      recentMergedPrs: async () => [],
    },
    config: cfg,
    number: 12,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: countingModel,
    log: () => {},
    clock: () => now,
  });

  // 3. runConversation (non-maintainer reply)
  await runConversation({
    options: {
      client: {
        ...prClient,
        issue: async () => ({
          number: 12,
          title: 'Feature idea',
          user: { login: 'outside-dev', type: 'User' },
          author_association: 'NONE',
        }),
        comment: async () => {},
      },
      config: cfg,
      number: 12,
      dryRun: false,
      botLogin: 'github-actions[bot]',
      log: () => {},
      clock: () => now,
    },
    conversation: {
      isReviewComment: false,
      inReplyToId: null,
      language: 'en',
      comment: { id: 90, user: { login: 'outside-dev', type: 'User' }, author_association: 'NONE', body: '@centinela hi' },
    },
    env: {},
    model: countingModel,
  });

  // 4. runLearn (automatic weekly run)
  await runLearn({
    options: {
      client: {
        repository: async () => ({ default_branch: 'main', private: false }),
        fileAt: async () => null,
        tree: async () => ['src/app.js'],
        repoIssueComments: async () => overSpendComments,
        repoReviewComments: async () => [
          {
            id: 2,
            user: { login: 'maint', type: 'User' },
            author_association: 'OWNER',
            body: 'Always guard null.',
            path: 'src/app.js',
            created_at: new Date(now - 3600_000).toISOString(),
          },
        ],
        mergedPulls: async () => [],
        collaboratorPermission: async () => 'admin',
      },
      config: cfg,
      dryRun: true,
      botLogin: 'github-actions[bot]',
      repo: 'acme/repo',
      log: () => {},
    },
    openPr: false,
    automatic: true,
    now,
    env: {},
    model: countingModel,
  });

  assert.equal(totalModelCalls, 0);
});

test('patchCommentCost uses PATCH-only updateComment and never POSTs a duplicate comment on 403/404', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const bot = { type: 'Bot', login: 'github-actions[bot]' };
  const makeHttpMock = ({ patchStatus, prHeadSeq, existingComment }) => {
    const requests = [];
    let pullCalls = 0;
    const fetchImpl = async (url, init = {}) => {
      const method = init.method ?? 'GET';
      requests.push({ method, url: String(url) });
      const json = (data, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      const u = String(url);
      if (method === 'PATCH' && u.includes('/issues/comments/')) {
        return new Response('nope', { status: patchStatus });
      }
      if (method === 'POST' && /\/issues\/\d+\/comments$/.test(u)) {
        return json({ id: 999 }, 201);
      }
      if (method === 'GET' && /\/pulls\/42$/.test(u)) {
        const sha = prHeadSeq[Math.min(pullCalls++, prHeadSeq.length - 1)];
        return json({
          number: 42,
          state: 'open',
          title: 'feat(core): add helper',
          body: '## What\nAdds helper.\n\n## Why\nReuse logic.\n\n## How to test\nnpm test',
          user: { login: 'outside-dev', type: 'User' },
          author_association: 'CONTRIBUTOR',
          changed_files: 1,
          commits: 1,
          head: { sha, ref: 'feat', repo: { full_name: 'outside-dev/repo' } },
          base: { sha: '2'.repeat(40), ref: 'main', repo: { full_name: 'acme/repo' } },
          labels: [],
        });
      }
      if (method === 'GET' && /\/issues\/11$/.test(u)) {
        return json({
          number: 11,
          state: 'open',
          title: 'Add dark mode',
          body: 'Please support dark mode across the settings page.',
          user: { login: 'outside-dev', type: 'User' },
          author_association: 'NONE',
          labels: [],
        });
      }
      if (method === 'GET' && /\/pulls\/42\/files/.test(u)) {
        return json([{ filename: 'src/app.js', status: 'modified', sha: 'abc123', additions: 4, deletions: 1, changes: 5, patch: '@@ -1 +1 @@\n+const a = 1;' }]);
      }
      if (method === 'GET' && /\/pulls\/42\/commits/.test(u)) {
        return json([{ sha: 'c1', commit: { message: 'feat(core): add helper', author: { name: 'Dev', email: 'dev@example.com' }, verification: { verified: true } } }]);
      }
      if (method === 'GET' && /\/issues\/(?:42|11)\/comments/.test(u)) {
        return json([existingComment]);
      }
      if (method === 'POST' && u.endsWith('/graphql')) {
        return json({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: 'T1',
                      isResolved: false,
                      isOutdated: false,
                      path: 'src/app.js',
                      line: 2,
                      originalLine: 2,
                      root: { nodes: [{ databaseId: 100, author: { login: 'github-actions[bot]' }, body: '<!-- centinela-ai-finding fp=abc sev=maintainer -->\nFix null guard' }] },
                      recent: { nodes: [] },
                    },
                  ],
                },
              },
            },
          },
        });
      }
      if (method === 'GET' && /\/repos\/acme\/repo$/.test(u)) {
        return json({ default_branch: 'main', private: false });
      }
      if (method === 'GET' && /\/git\/trees\//.test(u)) {
        return json({ tree: [{ type: 'blob', path: 'src/app.js' }] });
      }
      if (method === 'GET' && /\/contents\//.test(u)) {
        return new Response('not found', { status: 404 });
      }
      if (method === 'GET' && /\/collaborators\//.test(u)) {
        return json({ permission: 'read' });
      }
      if (method === 'GET' && /\/check-runs/.test(u)) {
        return json({ check_runs: [] });
      }
      if (method === 'GET' && /\/search\/issues/.test(u)) {
        return json({ items: [] });
      }
      if (method === 'POST' && /\/labels$/.test(u)) {
        return json({}, 201);
      }
      return json([]);
    };
    return { client: createClient({ token: 't', repo: 'acme/repo', fetchImpl }), requests };
  };

  // 1. Head-moved triagePullRequest against PATCH 404 never POSTs a duplicate comment.
  const prMock = makeHttpMock({
    patchStatus: 404,
    prHeadSeq: ['1'.repeat(40), '9'.repeat(40)],
    existingComment: { id: 88, user: bot, body: '<!-- centinela key=dead0000 -->\nOld triage body' },
  });
  await triagePullRequest({
    client: prMock.client,
    config: resolveConfig({ mode: 'external', ai: { provider: 'anthropic', autoReview: 'off', maxCostUsdPerMonth: 1 } }),
    number: 42,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: {
      provider: 'anthropic',
      messages: {
        create: async req => ({
          model: req.model,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"decisions":[{"threadId":"T1","status":"still_open","reason":"Still open"}]}' }],
          usage: { input_tokens: 1_000, output_tokens: 200 },
        }),
      },
    },
    log: () => {},
    clock: () => now,
  });
  assert.equal(prMock.requests.filter(r => r.method === 'PATCH' && r.url.endsWith('/issues/comments/88')).length, 1);
  assert.equal(prMock.requests.filter(r => r.method === 'POST' && r.url.endsWith('/issues/42/comments')).length, 0);

  // 2. Failed triageIssue edit against PATCH 403 never POSTs a duplicate comment.
  const issueMock = makeHttpMock({
    patchStatus: 403,
    prHeadSeq: ['1'.repeat(40)],
    existingComment: { id: 77, user: bot, body: `${ISSUE_AI_MARKER} key=0000000000000000 -->\nOld issue AI body` },
  });
  await triageIssue({
    client: issueMock.client,
    config: resolveConfig({ mode: 'external', ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', maxCostUsdPerMonth: 1 } }),
    number: 11,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: {
      provider: 'anthropic',
      messages: {
        create: async req => ({
          model: req.model,
          stop_reason: 'max_tokens',
          content: [],
          usage: { input_tokens: 1_000, output_tokens: 200 },
        }),
      },
    },
    log: () => {},
    clock: () => now,
  });
  assert.equal(issueMock.requests.filter(r => r.method === 'PATCH' && r.url.endsWith('/issues/comments/77')).length, 1);
  assert.equal(issueMock.requests.filter(r => r.method === 'POST' && r.url.endsWith('/issues/11/comments')).length, 0);
});

test('triagePullRequest, triageIssue, and runAiReview re-read comment cost before upsertComment so concurrent patchCommentCost writes are preserved', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const bot = { type: 'Bot', login: 'github-actions[bot]' };
  // 10_000 in * $2/M + 2_000 out * $10/M = $0.04 on claude-sonnet-5-5.
  const fourCentUsage = { input_tokens: 10_000, output_tokens: 2_000 };

  // 1. triagePullRequest: Run 1 patches $0.05 while Run 2 verifyOpenThreads spends $0.04 -> final $0.09.
  let prComments = [{ id: 88, user: bot, body: '<!-- centinela key=dead0000 -->\nOld body' }];
  const prClient = makePrClient();
  prClient.comments = async () => prComments;
  prClient.reviewThreads = async () => [
    {
      id: 'T1',
      isResolved: false,
      isOutdated: false,
      path: 'src/app.js',
      line: 2,
      originalLine: 2,
      comments: {
        nodes: [{ databaseId: 100, author: { login: 'github-actions[bot]' }, body: '<!-- centinela-ai-finding fp=abc sev=maintainer -->\nFix null guard' }],
      },
    },
  ];
  await triagePullRequest({
    client: prClient,
    config: resolveConfig({ mode: 'external', ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', autoReview: 'off', maxCostUsdPerMonth: 1 } }),
    number: 42,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: {
      provider: 'anthropic',
      messages: {
        create: async () => {
          // Interleave Run 1 patchCommentCost adding $0.05 before Run 2 writes.
          prComments = [{ id: 88, user: bot, body: `<!-- centinela key=dead0000 -->\n${AI_COSTS_MARKER}2026-12:0.050000 -->\nOld body` }];
          return {
            model: 'claude-sonnet-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"decisions":[{"threadId":"T1","status":"still_open","reason":"Still open"}]}' }],
            usage: fourCentUsage,
          };
        },
      },
    },
    log: () => {},
    clock: () => now,
  });
  assert.equal(prClient.updatedComments.length, 1);
  assert.deepEqual(readAiCost(prClient.updatedComments[0]), { month: '2026-12', usd: 0.09, partial: false });

  // 2. triageIssue: Run 1 patches $0.05 on existing AI comment while Run 2 spends $0.04 -> final $0.09.
  let issueComments = [{ id: 77, user: bot, body: `${ISSUE_AI_MARKER} key=0000000000000000 -->\nOld issue AI` }];
  const issueUpserts = [];
  await triageIssue({
    client: {
      issue: async () => ({
        number: 11,
        state: 'open',
        title: 'Add dark mode',
        body: 'Please support dark mode across the settings page.',
        user: { login: 'outside-dev', type: 'User' },
        author_association: 'NONE',
        labels: [],
      }),
      comments: async () => issueComments,
      repoIssueComments: async () => [],
      repoReviewComments: async () => [],
      repository: async () => ({ default_branch: 'main', private: false }),
      collaboratorPermission: async () => 'read',
      fileAt: async () => null,
      tree: async () => [],
      searchIssues: async () => [],
      recentMergedPrs: async () => [],
      ensureLabel: async () => {},
      addLabels: async () => {},
      removeLabel: async () => {},
      upsertComment: async (_n, existing, body) => {
        issueUpserts.push({ existing, body });
        return { id: existing?.id ?? 77, body };
      },
    },
    config: resolveConfig({ mode: 'external', ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', maxCostUsdPerMonth: 1 } }),
    number: 11,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: {
      provider: 'anthropic',
      messages: {
        create: async () => {
          issueComments = [{ id: 77, user: bot, body: `${ISSUE_AI_MARKER} key=0000000000000000 -->\n${AI_COSTS_MARKER}2026-12:0.050000 -->\nOld issue AI` }];
          return {
            model: 'claude-sonnet-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"summary":"Repro needed","labels":[],"questions":[],"needsClarification":false,"contributionBrief":""}' }],
            usage: fourCentUsage,
          };
        },
      },
    },
    log: () => {},
    clock: () => now,
  });
  assert.equal(issueUpserts.length, 1);
  assert.deepEqual(readAiCost(issueUpserts[0].body), { month: '2026-12', usd: 0.09, partial: false });

  // 3. runAiReview: Run 1 writes $0.05 while Run 2 spends $0.04 -> final $0.09; refresh error falls back cleanly.
  let reviewCommentsList = [{ id: 55, user: bot, body: `${AI_MARKER} head=old -->\nOld review` }];
  const reviewClient = makePrClient();
  reviewClient.comments = async () => reviewCommentsList;
  await runAiReview({
    options: {
      client: reviewClient,
      config: resolveConfig({ ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', agentic: false, verify: false } }),
      number: 42,
      dryRun: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'github-actions[bot]',
      log: () => {},
      clock: () => now,
    },
    again: true,
    tier: 'fast',
    automatic: true,
    env: {},
    model: {
      provider: 'anthropic',
      capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsTools: true },
      messages: { create: async () => ({ content: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }) },
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => {
              reviewCommentsList = [{ id: 55, user: bot, body: `${AI_MARKER} head=old -->\n${AI_COSTS_MARKER}2026-12:0.050000 -->\nOld review` }];
              return {
                model: 'claude-sonnet-5-5',
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
                usage: fourCentUsage,
              };
            },
          }),
        },
      },
    },
  });
  assert.equal(reviewClient.updatedComments.length, 1);
  assert.deepEqual(readAiCost(reviewClient.updatedComments[0]), { month: '2026-12', usd: 0.09, partial: false });

  // Refresh error falls back cleanly to pre-LLM snapshot ($0.04).
  let fallbackReads = 0;
  const fallbackClient = makePrClient();
  fallbackClient.comments = async () => {
    fallbackReads++;
    if (fallbackReads > 1) throw new Error('transient 502');
    return [{ id: 55, user: bot, body: `${AI_MARKER} head=old -->\nOld review` }];
  };
  await runAiReview({
    options: {
      client: fallbackClient,
      config: resolveConfig({ ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', agentic: false, verify: false } }),
      number: 42,
      dryRun: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'github-actions[bot]',
      log: () => {},
      clock: () => now,
    },
    again: true,
    tier: 'fast',
    automatic: true,
    env: {},
    model: {
      provider: 'anthropic',
      capabilities: { maxInputTokens: 180_000, supportsCaching: true, supportsTools: true },
      messages: { create: async () => ({ content: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }) },
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => ({
              model: 'claude-sonnet-5-5',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
              usage: fourCentUsage,
            }),
          }),
        },
      },
    },
  });
  assert.equal(fallbackClient.updatedComments.length, 1);
  assert.deepEqual(readAiCost(fallbackClient.updatedComments[0]), { month: '2026-12', usd: 0.04, partial: false });
});

test('readMonthlyAiSpend fails closed with monthly-budget-unknown when client.repoReviewComments is missing', async () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const cfg = resolveConfig({
    mode: 'external',
    ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', maxCostUsdPerMonth: 0.01 },
  });
  let modelCalls = 0;
  const countingModel = {
    provider: 'anthropic',
    messages: {
      create: async () => {
        modelCalls++;
        return { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }], usage: { input_tokens: 10, output_tokens: 10 } };
      },
    },
  };

  // 1. triageIssue without client.repoReviewComments pauses with monthly-budget-unknown.
  const issueLogs = [];
  await triageIssue({
    client: {
      issue: async () => ({
        number: 11,
        state: 'open',
        title: 'Add dark mode',
        body: 'Please support dark mode across the settings page.',
        user: { login: 'outside-dev', type: 'User' },
        author_association: 'NONE',
        labels: [],
      }),
      comments: async () => [],
      repoIssueComments: async () => [],
      repository: async () => ({ default_branch: 'main', private: false }),
      collaboratorPermission: async () => 'read',
      fileAt: async () => null,
      tree: async () => [],
      ensureLabel: async () => {},
      addLabels: async () => {},
      removeLabel: async () => {},
      upsertComment: async () => {},
    },
    config: cfg,
    number: 11,
    dryRun: false,
    force: false,
    repo: 'acme/repo',
    version: 'v1',
    botLogin: 'github-actions[bot]',
    env: {},
    model: countingModel,
    log: m => issueLogs.push(m),
    clock: () => now,
  });
  assert.equal(modelCalls, 0);
  assert.ok(issueLogs.some(m => m.includes('monthly-budget-unknown')), `expected monthly-budget-unknown in ${JSON.stringify(issueLogs)}`);

  // 2. runConversation without client.repoReviewComments pauses with monthly-budget-unknown.
  const convLogs = [];
  await runConversation({
    options: {
      client: {
        issue: async () => ({
          number: 12,
          state: 'open',
          title: 'Question',
          body: 'How does this work?',
          user: { login: 'outside-dev', type: 'User' },
          author_association: 'NONE',
          labels: [],
        }),
        comments: async () => [],
        repoIssueComments: async () => [],
        repository: async () => ({ default_branch: 'main', private: false }),
        collaboratorPermission: async () => 'read',
        fileAt: async () => null,
        tree: async () => [],
        comment: async () => {},
      },
      config: cfg,
      number: 12,
      dryRun: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'github-actions[bot]',
      log: m => convLogs.push(m),
      clock: () => now,
    },
    conversation: {
      isReviewComment: false,
      inReplyToId: null,
      language: 'en',
      comment: { id: 90, user: { login: 'outside-dev', type: 'User' }, author_association: 'NONE', body: '@centinela hi' },
    },
    env: {},
    model: countingModel,
  });
  assert.equal(modelCalls, 0);
  assert.ok(convLogs.some(m => m.includes('monthly-budget-unknown')), `expected monthly-budget-unknown in ${JSON.stringify(convLogs)}`);
});

test('Monday lifecycle runBackfill and runLearn share spendState so unposted backfill spend pauses weekly learning', async () => {
  // 2026-12-14 is a Monday (UTC day === 1).
  const monday = Date.parse('2026-12-14T12:00:00Z');
  assert.equal(new Date(monday).getUTCDay(), 1);
  let historyReads = 0;
  let issueModelCalls = 0;
  let learnModelCalls = 0;
  const learnLogs = [];

  const sharedClient = {
    openItems: async () => [
      {
        number: 11,
        state: 'open',
        title: 'Add dark mode',
        body: 'Please support dark mode across the settings page.',
        user: { login: 'outside-dev', type: 'User' },
        author_association: 'NONE',
        labels: [],
      },
    ],
    issue: async () => ({
      number: 11,
      state: 'open',
      title: 'Add dark mode',
      body: 'Please support dark mode across the settings page.',
      user: { login: 'outside-dev', type: 'User' },
      author_association: 'NONE',
      labels: [],
    }),
    comments: async () => [],
    repoIssueComments: async () => {
      historyReads++;
      return [];
    },
    repoReviewComments: async () => [
      {
        id: 1,
        user: { login: 'maint', type: 'User' },
        author_association: 'OWNER',
        body: 'Always guard null before reading .length in handlers.',
        path: 'src/app.js',
        created_at: new Date(monday - 3600_000).toISOString(),
      },
    ],
    mergedPulls: async () => [],
    repository: async () => ({ default_branch: 'main', private: false }),
    collaboratorPermission: async login => (login === 'maint' ? 'admin' : 'read'),
    fileAt: async () => null,
    tree: async () => ['src/app.js'],
    searchIssues: async () => [],
    recentMergedPrs: async () => [],
    ensureLabel: async () => {},
    addLabels: async () => {},
    removeLabel: async () => {},
    upsertComment: async () => {},
    waitingOn: async () => [],
  };

  // Backfill first-time issue AI triage fails while spending $0.06 (15k in * $2/M + 3k out * $10/M).
  const model = {
    provider: 'anthropic',
    messages: {
      create: async req => {
        if (JSON.stringify(req.messages).includes('Add dark mode')) {
          issueModelCalls++;
          return {
            model: 'claude-sonnet-5-5',
            stop_reason: 'max_tokens',
            content: [],
            usage: { input_tokens: 15_000, output_tokens: 3_000 },
          };
        }
        learnModelCalls++;
        return {
          model: 'claude-sonnet-5-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"candidates":[]}' }],
          usage: { input_tokens: 100, output_tokens: 50 },
        };
      },
    },
  };

  const cfg = resolveConfig({
    mode: 'external',
    ai: { provider: 'anthropic', fastModel: 'claude-sonnet-5-5', maxCostUsdPerMonth: 0.05 },
    learnings: { enabled: true, weeklyPr: true, harvestRegressions: false },
  });

  await runLifecyclePass({
    options: {
      client: sharedClient,
      config: cfg,
      dryRun: false,
      force: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'github-actions[bot]',
      log: m => learnLogs.push(m),
      clock: () => monday,
    },
    env: {},
    now: monday,
    model,
  });

  assert.equal(issueModelCalls, 1);
  assert.equal(learnModelCalls, 0);
  assert.equal(historyReads, 1);
  assert.ok(learnLogs.some(m => m.includes('weekly learning AI distillation paused (monthly-budget)')));
});
