import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  AI_COSTS_MARKER,
  AI_MARKER,
  addAiCost,
  applyReviewCostCap,
  estimateMaxReviewCostUsd,
  exploreContext,
  formatUsageTelemetry,
  readAiBlobs,
  readAiCost,
  readAiFindings,
  readAiRunTimestamps,
  renderAiComment,
  serializeBlobMap,
  serializeFindings,
  sumMonthlyCostUsd,
  verifyFindings,
} from '../src/lib/ai.mjs';
import { DEFAULTS, merge, resolveConfig } from '../src/lib/config.mjs';
import * as providers from '../src/lib/providers.mjs';
import { renderComment, tuCoverageGaps } from '../src/lib/render.mjs';
import { MAX_COMMENT_CHARS } from '../src/lib/walkthrough.mjs';
import { loadConfig, runAiReview, runLabeledAiReview, triagePullRequest } from '../src/centinela.mjs';

const { estimateCostUsd, PROVIDER_CAPABILITIES } = providers;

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

test('unlisted and invented model versions fail closed with usd: null across every family', () => {
  const unlisted = [
    'claude-opus-6-0',
    'claude-opus-5-7',
    'claude-sonnet-6-0',
    'claude-sonnet-5-7',
    'claude-haiku-6-0',
    'claude-fable-5-3',
    'gpt-5.99',
    'gpt-5.6',
    'gpt-4.9-mini',
    'gemini-9-flash',
    'gemini-9-pro',
    'gemini-9-flash-lite',
    'toString',
    'constructor',
  ];
  for (const model of unlisted) {
    const res = estimateCostUsd({ model, usage: { input: 1_000_000, output: 1_000_000 } });
    assert.equal(res.usd, null, `${model} should return usd: null`);
  }
});

test('every default model in PROVIDER_CAPABILITIES and DEFAULTS has a listed price', () => {
  for (const [provider, caps] of Object.entries(PROVIDER_CAPABILITIES)) {
    for (const field of ['defaultModel', 'defaultFastModel']) {
      const model = caps[field];
      const res = estimateCostUsd({
        model,
        provider: provider === 'github-models' ? null : provider,
        usage: { input: 1000, output: 1000 },
      });
      assert.ok(
        typeof res?.usd === 'number' && Number.isFinite(res.usd) && res.usd >= 0,
        `${provider}.${field} (${model}) must have a listed price`
      );
    }
  }
  const defaultModels = [
    ['ai.model', DEFAULTS.ai.model],
    ['ai.fastModel', DEFAULTS.ai.fastModel],
    ['ai.verifierModel', DEFAULTS.ai.verifierModel],
    ['conversation.model', DEFAULTS.conversation.model],
    ['issues.aiModel', DEFAULTS.issues.aiModel],
  ];
  for (const [key, model] of defaultModels) {
    const res = estimateCostUsd({ model, usage: { input: 1000, output: 1000 } });
    assert.ok(
      typeof res?.usd === 'number' && Number.isFinite(res.usd) && res.usd >= 0,
      `DEFAULTS.${key} (${model}) must have a listed price`
    );
  }
});

test('provider pricing covers updated OpenAI, Gemini, Anthropic, Bedrock canonicalization, long tiers, and metadata', () => {
  const cost = (model, usage, provider = null) =>
    estimateCostUsd({ model, provider, usage }).usd;

  // Anthropic exact + Bedrock canonicalization + Haiku 5.5 long-context cacheRead tier.
  assert.equal(cost('claude-opus-5-5', { input: 1_000_000, output: 100_000 }, 'anthropic'), 6);
  assert.equal(cost('claude-haiku-5-5', { input: 100_000 }, 'anthropic'), 0.01);
  assert.equal(cost('claude-haiku-5-5', { input: 150_000 }, 'anthropic'), 0.075);
  assert.equal(cost('claude-haiku-5-5', { input: 150_000, cacheRead: 1_000_000 }, 'anthropic'), 0.125);
  assert.equal(cost('us.anthropic.claude-opus-4-1-20250805-v1:0', { input: 1_000_000, output: 1_000_000 }), 90);
  assert.equal(cost('apac.anthropic.claude-opus-5-5-v1:0', { input: 1_000_000, output: 1_000_000 }), 24);

  // OpenAI published rates, dated snapshots, 272k long-context tiers, and 1x cacheWrite even when provider is null.
  const openaiRows = [
    ['gpt-5', 1.25, 10, 0.125],
    ['gpt-5-2025-08-07', 1.25, 10, 0.125],
    ['gpt-5-mini', 0.25, 2, 0.025],
    ['gpt-5-nano', 0.05, 0.4, 0.005],
    ['gpt-5.1', 1.25, 10, 0.125],
    ['gpt-5.2', 1.75, 14, 0.175],
    ['gpt-5.2-pro', 21, 168, 21],
    ['gpt-5.4', 2.5, 15, 0.25],
    ['gpt-5.4-mini', 0.75, 4.5, 0.075],
    ['gpt-5.4-nano', 0.2, 1.25, 0.02],
    ['gpt-5.4-pro', 30, 180, 30],
    ['gpt-5.5', 5, 30, 0.5],
    ['gpt-5.5-pro', 30, 180, 30],
    ['gpt-4.1', 2, 8, 0.5],
    ['gpt-4.1-mini', 0.4, 1.6, 0.1],
    ['gpt-4.1-nano', 0.1, 0.4, 0.025],
    ['gpt-4o', 2.5, 10, 1.25],
    ['gpt-4o-mini', 0.15, 0.6, 0.075],
  ];
  for (const [model, inp, out, cacheRead] of openaiRows) {
    assert.equal(cost(model, { input: 100_000 }), (100_000 * inp) / 1e6, `${model} input`);
    assert.equal(cost(model, { output: 100_000 }), (100_000 * out) / 1e6, `${model} output`);
    assert.equal(cost(model, { cacheRead: 100_000 }), (100_000 * cacheRead) / 1e6, `${model} cacheRead`);
    assert.equal(cost(model, { cacheWrite: 100_000 }), (100_000 * inp) / 1e6, `${model} cacheWrite 1x`);
  }
  // OpenAI >272k long-context tiers.
  assert.equal(cost('gpt-5.4', { input: 272_000 }), (272_000 * 2.5) / 1e6);
  assert.equal(cost('gpt-5.4', { input: 300_000, output: 100_000 }), (300_000 * 5 + 100_000 * 22.5) / 1e6);
  assert.equal(cost('gpt-5.4-pro', { input: 300_000, output: 100_000 }), (300_000 * 60 + 100_000 * 270) / 1e6);
  assert.equal(cost('gpt-5.5', { input: 272_000 }), (272_000 * 5) / 1e6);
  assert.equal(cost('gpt-5.5', { input: 300_000, output: 100_000 }), (300_000 * 10 + 100_000 * 45) / 1e6);
  assert.equal(cost('gpt-5.5-pro', { input: 300_000, output: 100_000 }), (300_000 * 60 + 100_000 * 270) / 1e6);

  // Gemini published rates, preview/prefix canonicalization, >200k tiers, and 1x cacheWrite.
  const geminiRows = [
    ['gemini-2.5-pro', 1.25, 10, 0.125],
    ['models/gemini-2.5-pro', 1.25, 10, 0.125],
    ['gemini-2.5-flash', 0.3, 2.5, 0.03],
    ['gemini-2.5-flash-lite', 0.1, 0.4, 0.01],
    ['gemini-3-flash-preview', 0.5, 3, 0.05],
    ['gemini-3.1-pro-preview', 2, 12, 0.2],
    ['gemini-3.1-flash-lite-preview', 0.25, 1.5, 0.025],
    ['gemini-3.5-flash-lite', 0.3, 2.5, 0.03],
    ['gemini-3.6-flash', 1.5, 7.5, 0.15],
    ['gemini-3.8-flash', 1.5, 7.5, 0.15],
  ];
  for (const [model, inp, out, cacheRead] of geminiRows) {
    assert.equal(cost(model, { input: 100_000 }), (100_000 * inp) / 1e6, `${model} input`);
    assert.equal(cost(model, { output: 100_000 }), (100_000 * out) / 1e6, `${model} output`);
    assert.equal(cost(model, { cacheRead: 100_000 }), (100_000 * cacheRead) / 1e6, `${model} cacheRead`);
    assert.equal(cost(model, { cacheWrite: 100_000 }), (100_000 * inp) / 1e6, `${model} cacheWrite 1x`);
  }
  assert.equal(cost('gemini-2.5-pro', { input: 200_000 }), (200_000 * 1.25) / 1e6);
  assert.equal(cost('gemini-2.5-pro', { input: 250_000, output: 100_000 }), (250_000 * 2.5 + 100_000 * 15) / 1e6);
  assert.equal(cost('gemini-3.1-pro-preview', { input: 200_000 }), (200_000 * 2) / 1e6);
  assert.equal(cost('gemini-3.1-pro-preview', { input: 250_000, output: 100_000 }), (250_000 * 4 + 100_000 * 18) / 1e6);

  // Verification date metadata and deep-frozen MODEL_PRICING.
  assert.match(String(providers.PRICING_VERIFIED_DATE), /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(providers.MODEL_PRICING && Object.isFrozen(providers.MODEL_PRICING));
  for (const [id, row] of Object.entries(providers.MODEL_PRICING)) {
    assert.match(row.checkedOn, /^\d{4}-\d{2}-\d{2}$/, `${id}.checkedOn`);
    assert.ok(Object.isFrozen(row), `${id} frozen`);
    if (row.long) assert.ok(Object.isFrozen(row.long), `${id}.long frozen`);
  }
});

test('unlisted OpenAI model pauses monthly cap, skips per-review downgrade, and honors ai.pricing + partial-month stickiness', async () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  const mockOpenAi = {
    provider: 'openai',
    capabilities: PROVIDER_CAPABILITIES.openai,
    messages: { create: async () => ({ model: 'gpt-5.99-2026-12-01', content: [], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } }) },
    beta: {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            model: 'gpt-5.99-2026-12-01',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
            usage: { input_tokens: 1000, output_tokens: 200 },
          }),
        }),
      },
    },
  };

  // Unlisted model pauses monthly cap fail-closed.
  const unlistedCfg = resolveConfig({
    mode: 'external',
    ai: {
      provider: 'openai',
      model: 'gpt-5.99',
      fastModel: 'gpt-5.99',
      verifierModel: 'gpt-5.99',
      maxCostUsdPerMonth: 20,
    },
  });
  const pausedClient = makePrClient();
  await triagePullRequest({
    client: pausedClient,
    config: unlistedCfg,
    number: 42,
    repo: 'acme/repo',
    version: 'abcdef12',
    botLogin: 'github-actions[bot]',
    env: {},
    log: () => {},
    clock: () => now,
    model: mockOpenAi,
  });
  assert.match(pausedClient.postedComments[0], /monthly spend could not be verified/);

  // Per-review cap skips downgrade for unlisted gpt-5.99, and restores it with ai.pricing.
  const skipCapCfg = resolveConfig({
    ai: {
      provider: 'openai',
      model: 'gpt-5.99',
      fastModel: 'gpt-4.1-mini',
      verifierModel: 'gpt-4.1-mini',
      maxCostUsdPerReview: 0.05,
    },
  });
  const skipped = applyReviewCostCap({ promptTokens: 40_000, config: skipCapCfg, provider: 'openai', tier: 'deep', agentic: true });
  assert.equal(skipped.initialEstimateUsd, null);
  assert.equal(skipped.downgraded, false);

  const pricedCapCfg = resolveConfig({
    ai: {
      provider: 'openai',
      model: 'gpt-5.99',
      fastModel: 'gpt-4.1-mini',
      verifierModel: 'gpt-4.1-mini',
      maxCostUsdPerReview: 0.05,
      pricing: { 'gpt-5.99': { in: 5, out: 30 } },
    },
  });
  const downgraded = applyReviewCostCap({ promptTokens: 40_000, config: pricedCapCfg, provider: 'openai', tier: 'deep', agentic: true });
  assert.ok(downgraded.initialEstimateUsd > 0.05);
  assert.equal(downgraded.downgraded, true);
  assert.equal(downgraded.tier, 'fast');

  // Adding ai.pricing allows monthly cap to run when the month has no partial (+) marker.
  const pricedCfg = resolveConfig({
    mode: 'external',
    ai: {
      provider: 'openai',
      model: 'gpt-5.99',
      fastModel: 'gpt-5.99',
      verifierModel: 'gpt-5.99',
      maxCostUsdPerMonth: 20,
      pricing: { 'gpt-5.99': { in: 5, out: 30 } },
    },
  });
  const okClient = makePrClient();
  await triagePullRequest({
    client: okClient,
    config: pricedCfg,
    number: 42,
    repo: 'acme/repo',
    version: 'abcdef12',
    botLogin: 'github-actions[bot]',
    env: {},
    log: () => {},
    clock: () => now,
    model: mockOpenAi,
  });
  assert.ok(okClient.postedComments.some(body => body.startsWith(AI_MARKER)));
  const aiBody = okClient.postedComments.find(body => body.startsWith(AI_MARKER));
  // 1 explore step ($0.002) + 1 review call ($0.011) = $0.013.
  assert.deepEqual(readAiCost(aiBody), { month: '2026-12', usd: 0.013, partial: false });

  // Partial-month (+) stickiness: an earlier unpriced review in the same UTC month still pauses.
  const stickyClient = makePrClient({
    repoIssueCommentsImpl: async () => [
      {
        id: 99,
        user: { type: 'Bot', login: 'github-actions[bot]' },
        body: `${AI_MARKER} head=old -->\n<!-- centinela-ai-costs 2026-12:0.500000+ -->\nok`,
      },
    ],
  });
  await triagePullRequest({
    client: stickyClient,
    config: pricedCfg,
    number: 42,
    repo: 'acme/repo',
    version: 'abcdef12',
    botLogin: 'github-actions[bot]',
    env: {},
    log: () => {},
    clock: () => now,
    model: mockOpenAi,
  });
  assert.match(stickyClient.postedComments[0], /monthly spend could not be verified/);
  assert.ok(!stickyClient.postedComments.some(body => body.startsWith(AI_MARKER)));
});

test('ai.pricing validates config, rejects prototype pollution in local and extends configs, matches schema, and resolves overrides/aliases', async () => {
  // Valid overrides including zero-cost local models.
  const valid = resolveConfig({
    ai: {
      pricing: {
        'local-llm': { in: 0, out: 0 },
        'gpt-5.99': { in: 5, out: 30, cacheRead: 0.5, cacheWrite: 5 },
      },
    },
  });
  assert.deepEqual(valid.ai.pricing['local-llm'], { in: 0, out: 0 });
  assert.equal(
    estimateCostUsd({
      model: 'local-llm',
      usage: { input: 500_000, output: 500_000 },
      pricing: valid.ai.pricing,
    }).usd,
    0
  );

  // Invalid pricing shapes are rejected.
  const invalidPricing = [
    null,
    [],
    '5',
    { '': { in: 1, out: 1 } },
    { ' gpt-5.99 ': { in: 1, out: 1 } },
    { ['a'.repeat(121)]: { in: 1, out: 1 } },
    { 'gpt-5.99': null },
    { 'gpt-5.99': { in: 1 } },
    { 'gpt-5.99': { out: 1 } },
    { 'gpt-5.99': { in: -1, out: 1 } },
    { 'gpt-5.99': { in: Number.NaN, out: 1 } },
    { 'gpt-5.99': { in: 1, out: 1, cacheRead: -0.1 } },
    { 'gpt-5.99': { in: 1, out: 1, long: { over: 1000, in: 2, out: 2 } } },
    Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`m-${i}`, { in: 1, out: 1 }])),
  ];
  for (const pricing of invalidPricing) {
    assert.throws(() => resolveConfig({ ai: { pricing } }), /ai\.pricing/);
  }

  // Prototype pollution in local config is rejected without polluting Object.prototype.
  const poisonedLocal = JSON.parse('{"ai":{"pricing":{"__proto__":{"in":1,"out":1}}}}');
  assert.throws(() => resolveConfig(poisonedLocal), /forbidden config key|ai\.pricing/);
  assert.equal(({}).in, undefined);
  assert.equal(({}).out, undefined);

  // Poisoned remote extends file propagates forbidden-key rejection instead of silently dropping fleet defaults.
  const remoteClient = {
    repository: async () => ({ default_branch: 'main' }),
    fileAt: async () => JSON.stringify({ extends: 'org/shared/base.json@main', mode: 'team' }),
    externalFileAt: async () => '{"ai":{"pricing":{"__proto__":{"in":1,"out":1}}}}',
  };
  await assert.rejects(() => loadConfig({ client: remoteClient }), /forbidden config key/);
  assert.equal(({}).in, undefined);

  // Malformed JSON in a remote extends file still falls back cleanly to local config.
  const malformedRemoteClient = {
    repository: async () => ({ default_branch: 'main' }),
    fileAt: async () => JSON.stringify({ extends: 'org/shared/base.json@main', mode: 'team' }),
    externalFileAt: async () => '{not-valid-json',
  };
  const fallbackLoaded = await loadConfig({ client: malformedRemoteClient });
  assert.equal(fallbackLoaded.mode, 'team');
  assert.deepEqual(fallbackLoaded.ai.pricing, {});

  // JSON Schema includes ai.pricing with matching key pattern and sane rate maximum.
  const schema = JSON.parse(
    readFileSync(new URL('../schema/centinela.schema.json', import.meta.url), 'utf8')
  );
  const pricingSchema = schema.properties?.ai?.properties?.pricing;
  assert.ok(pricingSchema, 'schema.properties.ai.properties.pricing must exist');
  assert.equal(pricingSchema.propertyNames?.pattern, '^\\S(?:.*\\S)?$');
  for (const field of ['in', 'out', 'cacheRead', 'cacheWrite']) {
    assert.equal(pricingSchema.additionalProperties?.properties?.[field]?.maximum, 1_000_000);
  }

  // Override built-in rate (including dated API response), dated unlisted response, and gateway alias via requestedModel.
  const pricing = {
    'gpt-5.4': { in: 10, out: 40 },
    'gpt-5.99': { in: 5, out: 30 },
    'my-custom-model': { in: 2, out: 8 },
    'claude-opus-5-5': { in: 9, out: 45 },
  };
  assert.equal(
    estimateCostUsd({ model: 'gpt-5.4-2026-03-05', usage: { input: 1_000_000 }, pricing }).usd,
    10
  );
  assert.equal(
    estimateCostUsd({ model: 'gpt-5.99-2026-12-01', usage: { input: 1_000_000, output: 1_000_000 }, pricing }).usd,
    35
  );
  assert.equal(
    estimateCostUsd({
      model: 'corp-gw/fast-v2',
      requestedModel: 'my-custom-model',
      provider: 'openai',
      usage: { input: 1_000_000, output: 1_000_000 },
      pricing,
    }).usd,
    10
  );
  // Anthropic server-side fallback to unlisted model must stay usd: null even when requestedModel is in ai.pricing.
  assert.equal(
    estimateCostUsd({
      model: 'claude-opus-6-0',
      requestedModel: 'claude-opus-5-5',
      provider: 'anthropic',
      usage: { input: 1_000_000, output: 1_000_000 },
      pricing,
    }).usd,
    null
  );
  // formatUsageTelemetry forwards pricing and requestedModel.
  assert.match(
    formatUsageTelemetry({
      model: 'corp-gw/fast-v2',
      requestedModel: 'my-custom-model',
      provider: 'openai',
      usage: { input: 1000, output: 1000 },
      pricing,
    }),
    /~\$0\.0100/
  );
});

test('pricing fail-closes on overflow/non-finite/negative inputs, unvalidated long tiers, and omitted Anthropic provider', async () => {
  // Finding 1: rate cap rejects overflowing / absurd rates in config and direct estimateCostUsd calls.
  assert.throws(
    () => resolveConfig({ ai: { pricing: { 'gpt-5.99': { in: 1.5e308, out: 0 } } } }),
    /ai\.pricing/
  );
  assert.throws(
    () => resolveConfig({ ai: { pricing: { 'gpt-5.99': { in: 1_000_001, out: 0 } } } }),
    /ai\.pricing/
  );
  const maxValid = resolveConfig({ ai: { pricing: { 'gpt-5.99': { in: 1_000_000, out: 1_000_000 } } } });
  assert.equal(maxValid.ai.pricing['gpt-5.99'].in, 1_000_000);

  const overflowPricing = { 'custom-overflow': { in: 1.5e308, out: 0 } };
  assert.equal(
    estimateCostUsd({
      model: 'custom-overflow',
      usage: { input: 1000, output: 0 },
      pricing: overflowPricing,
    }).usd,
    null
  );
  assert.equal(
    estimateMaxReviewCostUsd({
      promptTokens: 1000,
      config: { ai: { model: 'custom-overflow', fastModel: 'custom-overflow', pricing: overflowPricing } },
      provider: 'openai',
    }),
    null
  );
  const capOnOverflow = applyReviewCostCap({
    promptTokens: 1000,
    config: {
      ai: {
        model: 'custom-overflow',
        fastModel: 'custom-overflow',
        maxCostUsdPerReview: 0.05,
        pricing: overflowPricing,
      },
    },
    provider: 'openai',
  });
  assert.equal(capOnOverflow.initialEstimateUsd, null);
  assert.equal(capOnOverflow.stillOverCap, false);
  assert.doesNotMatch(
    formatUsageTelemetry({
      model: 'custom-overflow',
      usage: { input: 1000, output: 0 },
      pricing: overflowPricing,
    }),
    /NaN|Infinity/
  );

  // Negative, NaN, and Infinity token counts fail closed to usd: null (including zero-priced and github-models).
  for (const badUsage of [
    { input: -1e6, output: 0 },
    { input: 0, output: -1 },
    { input: 100, cacheRead: -5 },
    { input: 100, cacheWrite: -5 },
    { input: Number.POSITIVE_INFINITY, output: 0 },
    { input: Number.NaN, output: 100 },
  ]) {
    assert.equal(
      estimateCostUsd({
        model: 'gpt-5',
        usage: badUsage,
        pricing: { 'zero-model': { in: 0, out: 0 } },
      }).usd,
      null
    );
    assert.equal(
      estimateCostUsd({
        model: 'zero-model',
        usage: badUsage,
        pricing: { 'zero-model': { in: 0, out: 0 } },
      }).usd,
      null
    );
    assert.equal(
      estimateCostUsd({
        model: 'openai/gpt-4.1-mini',
        provider: 'github-models',
        usage: badUsage,
      }).usd,
      null
    );
  }
  // Intermediate multiplication and prompt-total overflows fail closed to usd: null.
  assert.equal(
    estimateCostUsd({ model: 'gpt-5', usage: { input: 1.5e308, output: 0 } }).usd,
    null
  );
  assert.equal(
    estimateCostUsd({ model: 'gpt-5', usage: { input: 1e308, cacheRead: 1e308 } }).usd,
    null
  );

  // checkMonthlyAiBudget fails closed when an unvalidated/overflowing pricing rate is supplied directly.
  const overflowBudgetCfg = {
    ...resolveConfig({
      mode: 'external',
      ai: {
        provider: 'openai',
        model: 'custom-overflow',
        fastModel: 'custom-overflow',
        verifierModel: 'custom-overflow',
        maxCostUsdPerMonth: 20,
      },
    }),
    ai: {
      ...resolveConfig({
        mode: 'external',
        ai: {
          provider: 'openai',
          model: 'custom-overflow',
          fastModel: 'custom-overflow',
          verifierModel: 'custom-overflow',
          maxCostUsdPerMonth: 20,
        },
      }).ai,
      pricing: overflowPricing,
    },
  };
  const overflowClient = makePrClient();
  await triagePullRequest({
    client: overflowClient,
    config: overflowBudgetCfg,
    number: 42,
    repo: 'acme/repo',
    version: 'abcdef12',
    botLogin: 'github-actions[bot]',
    env: {},
    log: () => {},
    clock: () => Date.UTC(2026, 11, 20, 12, 0, 0),
    model: { provider: 'openai', capabilities: { supportsTools: true, supportsCaching: false } },
  });
  assert.match(overflowClient.postedComments[0], /monthly spend could not be verified/);
  assert.ok(!overflowClient.postedComments.some(body => body.startsWith(AI_MARKER)));

  // Unvalidated entry.long on direct user pricing callers must never be spread.
  assert.equal(
    estimateCostUsd({
      model: 'custom-long',
      usage: { input: 500_000, output: 1000 },
      pricing: { 'custom-long': { in: 1, out: 1, long: { over: 0, in: -5, out: Number.NaN } } },
    }).usd,
    null
  );

  // Finding 2: Anthropic server-side fallback stays fail-closed when provider is omitted/null.
  const pricing = {
    'claude-opus-5-5': { in: 9, out: 45 },
    'my-alias': { in: 2, out: 8 },
  };
  assert.equal(
    estimateCostUsd({
      model: 'claude-opus-6-0',
      requestedModel: 'claude-opus-5-5',
      usage: { input: 1_000_000, output: 1_000_000 },
      pricing,
    }).usd,
    null
  );
  assert.equal(
    estimateCostUsd({
      model: 'us.anthropic.claude-opus-6-0-v1:0',
      requestedModel: 'my-alias',
      provider: null,
      usage: { input: 1_000_000, output: 1_000_000 },
      pricing,
    }).usd,
    null
  );
  assert.equal(
    estimateCostUsd({
      model: 'mystery-fallback',
      requestedModel: 'anthropic/claude-opus-5-5',
      provider: null,
      usage: { input: 1_000_000, output: 1_000_000 },
      pricing,
    }).usd,
    null
  );
  // Non-Claude gateway alias with omitted provider still resolves via requestedModel.
  assert.equal(
    estimateCostUsd({
      model: 'corp-gw/fast-v2',
      requestedModel: 'my-alias',
      usage: { input: 1_000_000, output: 1_000_000 },
      pricing,
    }).usd,
    10
  );

  // Finding 5: merge() must not read inherited Object.prototype properties on base[key].
  const mergedRoot = merge({}, { toString: undefined });
  assert.equal(Object.hasOwn(mergedRoot, 'toString'), false);
  assert.equal(mergedRoot.toString, Object.prototype.toString);
  const mergedNested = merge({ a: { x: 1 } }, { a: { toString: undefined, valueOf: undefined } });
  assert.equal(Object.hasOwn(mergedNested.a, 'toString'), false);
  assert.equal(Object.hasOwn(mergedNested.a, 'valueOf'), false);
  assert.equal(mergedNested.a.x, 1);
});

test('exploreContext and verifyFindings preserve response.model and requestedModel end-to-end', async () => {
  const cfg = resolveConfig({
    mode: 'external',
    ai: {
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      fastModel: 'claude-haiku-4-5',
      verifierModel: 'claude-haiku-4-5',
      agentic: true,
      verify: true,
    },
  });

  // Unit check: exploreContext preserves response.model + requestedModel per step.
  const explored = await exploreContext({
    model: {
      provider: 'anthropic',
      capabilities: { supportsTools: true, supportsCaching: false },
      messages: {
        create: async () => ({
          model: 'claude-opus-6-0',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'context' }],
          usage: { input_tokens: 1000, output_tokens: 100 },
        }),
      },
    },
    prompt: { user: 'diff' },
    client: {},
    pr: { number: 1, base: { sha: 'a' }, head: { sha: 'b' } },
    config: cfg,
    tier: 'deep',
  });
  assert.equal(explored.usages[0].model, 'claude-opus-6-0');
  assert.equal(explored.usages[0].requestedModel, 'claude-haiku-4-5');

  // Unit check: verifyFindings preserves response.model + requestedModel.
  const verified = await verifyFindings({
    model: {
      provider: 'anthropic',
      messages: {
        create: async () => ({
          model: 'claude-opus-6-0',
          content: [{ type: 'text', text: '{"decisions":[{"index":0,"keep":true}]}' }],
          usage: { input_tokens: 500, output_tokens: 50 },
        }),
      },
    },
    prompt: { user: 'diff' },
    findings: [
      {
        file: 'src/app.js',
        startLine: 1,
        line: 1,
        category: 'correctness',
        severity: 'maintainer',
        title: 'Bug',
        detail: 'Detail',
      },
    ],
    files: [{ filename: 'src/app.js', patch: '@@ -1,1 +1,1 @@\n+const a = 1;' }],
    config: cfg,
  });
  assert.equal(verified.model, 'claude-opus-6-0');
  assert.equal(verified.requestedModel, 'claude-haiku-4-5');

  // End-to-end: Anthropic fallback to unlisted model during explore/verify marks spend partial & usd null.
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const events = [];
  const client = makePrClient();
  const fallbackModel = {
    provider: 'anthropic',
    capabilities: { supportsTools: true, supportsCaching: false },
    messages: {
      create: async req => {
        if (req.tools) {
          return {
            model: 'claude-opus-6-0',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'explored' }],
            usage: { input_tokens: 1000, output_tokens: 100 },
          };
        }
        return {
          model: 'claude-sonnet-6-0',
          content: [{ type: 'text', text: '{"decisions":[{"index":0,"keep":true}]}' }],
          usage: { input_tokens: 500, output_tokens: 50 },
        };
      },
    },
    beta: {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  summary: 'Found one issue',
                  findings: [
                    {
                      file: 'src/app.js',
                      startLine: 1,
                      line: 1,
                      category: 'correctness',
                      severity: 'maintainer',
                      title: 'Bug',
                      detail: 'Detail',
                    },
                  ],
                }),
              },
            ],
            usage: { input_tokens: 1000, output_tokens: 200 },
          }),
        }),
      },
    },
  };
  await triagePullRequest({
    client,
    config: cfg,
    number: 42,
    repo: 'acme/repo',
    version: 'abcdef12',
    botLogin: 'github-actions[bot]',
    env: {},
    log: () => {},
    clock: () => now,
    model: fallbackModel,
    onRunComplete: event => events.push(event),
  });
  const aiBody = client.postedComments.find(body => body.startsWith(AI_MARKER));
  assert.ok(aiBody);
  assert.equal(readAiCost(aiBody)?.partial, true);
  const aiEvent = events.find(e => e.phase === 'ai-review');
  assert.equal(aiEvent?.usage?.usd, null);
  assert.ok(aiEvent?.usage?.models.includes('claude-opus-6-0'));
  assert.ok(aiEvent?.usage?.models.includes('claude-sonnet-6-0'));

  // End-to-end positive case: OpenAI gateway alias on explore & verify prices via requestedModel.
  const gwCfg = resolveConfig({
    mode: 'external',
    ai: {
      provider: 'openai',
      autoReview: 'always',
      model: 'my-custom-main',
      fastModel: 'my-custom-fast',
      verifierModel: 'my-custom-fast',
      agentic: true,
      verify: true,
      pricing: {
        'my-custom-main': { in: 10, out: 20 },
        'my-custom-fast': { in: 2, out: 4 },
      },
    },
  });
  const gwEvents = [];
  const gwClient = makePrClient();
  const gwModel = {
    provider: 'openai',
    capabilities: { supportsTools: true, supportsCaching: false },
    messages: {
      create: async req => ({
        model: 'corp-gw/fast-v2',
        stop_reason: 'end_turn',
        content: [
          {
            type: 'text',
            text: req.tools ? 'explored' : '{"decisions":[{"index":0,"keep":true}]}',
          },
        ],
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
      }),
    },
    beta: {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            model: 'corp-gw/main-v2',
            stop_reason: 'end_turn',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  summary: 'Found one issue',
                  findings: [
                    {
                      file: 'src/app.js',
                      startLine: 1,
                      line: 1,
                      category: 'correctness',
                      severity: 'maintainer',
                      title: 'Bug',
                      detail: 'Detail',
                    },
                  ],
                }),
              },
            ],
            usage: { input_tokens: 1_000_000, output_tokens: 0 },
          }),
        }),
      },
    },
  };
  await triagePullRequest({
    client: gwClient,
    config: gwCfg,
    number: 42,
    repo: 'acme/repo',
    version: 'abcdef12',
    botLogin: 'github-actions[bot]',
    env: {},
    log: () => {},
    clock: () => now,
    model: gwModel,
    onRunComplete: event => gwEvents.push(event),
  });
  const gwAiBody = gwClient.postedComments.find(body => body.startsWith(AI_MARKER));
  assert.ok(gwAiBody);
  // explore ($2) + review ($10) + verify ($2) = $14
  assert.deepEqual(readAiCost(gwAiBody), { month: '2026-12', usd: 14, partial: false });
  const gwAiEvent = gwEvents.find(e => e.phase === 'ai-review');
  assert.equal(gwAiEvent?.usage?.usd, 14);
});
