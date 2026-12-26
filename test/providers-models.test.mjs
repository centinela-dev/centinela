import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as centinela from '../src/centinela.mjs';
import * as doctor from '../src/cli-doctor.mjs';
import { scaffoldForRepo } from '../src/cli-init.mjs';
import { reviewLocalRepo, runReviewCli } from '../src/cli-review.mjs';
import {
  createModel,
  estimateMaxReviewCostUsd,
  exploreContext,
  verifyFindings,
} from '../src/lib/ai.mjs';
import { parseConfig, resolveConfig } from '../src/lib/config.mjs';
import * as providers from '../src/lib/providers.mjs';

test('catalog invariants: every provider default is listed, priced, active, and remaps cross-provider', () => {
  const catalog = providers.MODEL_CATALOG;
  assert.ok(catalog && typeof catalog === 'object', 'MODEL_CATALOG must be exported');
  assert.match(catalog.updatedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(providers.PROVIDER_CAPABILITIES.openai.defaultModel, 'gpt-6.2-sol');
  assert.equal(providers.PROVIDER_CAPABILITIES.openai.defaultFastModel, 'gpt-6-luna');

  const updatedAtMs = Date.parse(`${catalog.updatedAt}T00:00:00Z`);
  for (const [id, entry] of Object.entries(catalog.models)) {
    assert.ok(entry.pricing, `${id} must define pricing`);
    assert.equal(typeof entry.pricing.cacheRead, 'number', `${id} must define numeric pricing.cacheRead`);
    if (entry.replacement) {
      assert.ok(
        Object.hasOwn(catalog.models, entry.replacement),
        `${id} replacement ${entry.replacement} must exist in MODEL_CATALOG.models`
      );
      const replCost = providers.estimateCostUsd({
        model: entry.replacement,
        provider: entry.provider,
        usage: { input: 1000, output: 100 },
      });
      assert.ok(
        replCost && typeof replCost.usd === 'number' && replCost.usd > 0,
        `${id} replacement ${entry.replacement} must have positive estimated cost`
      );
      assert.equal(
        providers.modelRetirementWarning(entry.replacement, { now: updatedAtMs }),
        null,
        `${id} replacement ${entry.replacement} must not be retired/retiring as of updatedAt`
      );
    }
  }

  const providerNames = Object.keys(providers.PROVIDER_CAPABILITIES);
  for (const provider of providerNames) {
    const caps = providers.PROVIDER_CAPABILITIES[provider];
    for (const model of [caps.defaultModel, caps.defaultFastModel]) {
      assert.ok(Object.hasOwn(catalog.models, model), `${provider} default ${model} must exist in MODEL_CATALOG.models`);
      const cost = providers.estimateCostUsd({ model, provider, usage: { input: 1000, output: 100 } });
      assert.ok(cost && cost.usd > 0, `${provider} default ${model} must have positive cost`);
      const warning = providers.modelRetirementWarning(model, { now: updatedAtMs });
      assert.equal(warning, null, `${provider} default ${model} must not be retired/retiring as of updatedAt`);
    }
    for (const other of providerNames) {
      if (other === provider) continue;
      if (
        (provider === 'anthropic' && other === 'anthropic-wif') ||
        (provider === 'anthropic-wif' && other === 'anthropic')
      ) {
        continue;
      }
      assert.equal(
        providers.resolveModelForProvider(caps.defaultFastModel, { provider: other }),
        providers.PROVIDER_CAPABILITIES[other].defaultFastModel,
        `${caps.defaultFastModel} should remap to fast default on ${other}`
      );
    }
  }
  assert.equal(
    providers.resolveModelForProvider('gpt-6.1-terra', { provider: 'anthropic' }),
    'claude-sonnet-5-5'
  );
  assert.equal(
    providers.resolveModelForProvider('gpt-6-luna', { provider: 'gemini' }),
    'gemini-2.5-flash'
  );
});

test('pricing parity regression table covers legacy Claude/Gemini/OpenAI models, new GPT-6 models, and dated snapshots', () => {
  const cases = [
    // [model, usage, expectedUsd]
    ['claude-opus-5-5', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.62],
    ['claude-opus-5-5-20260115', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.62],
    ['claude-sonnet-5-5', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.31],
    ['claude-haiku-5-5', { input: 50_000, output: 10_000, cacheRead: 10_000 }, 0.0101],
    ['claude-haiku-5-5', { input: 150_000, output: 10_000, cacheRead: 10_000 }, 0.1005],
    ['gemini-2.5-pro', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.25625],
    ['gemini-2.5-flash', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.0625],
    ['gpt-5', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.475],
    ['gpt-5-2025-08-07', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.475],
    ['gpt-4.1-mini', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.076],
    ['gpt-4o-mini', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.076],
    ['gpt-4.1', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.475],
    ['gpt-4o', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.475],
    // New OpenAI GPT-6 family (short <=272k and long >272k)
    ['gpt-6.2-sol', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.31],
    ['gpt-6.2-sol-2026-10-01', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.31],
    ['gpt-6.2-sol', { input: 300_000, output: 10_000, cacheRead: 0 }, 1.35],
    ['gpt-6.1-terra', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.155],
    ['gpt-6.1-terra', { input: 300_000, output: 10_000, cacheRead: 0 }, 0.675],
    ['gpt-6-luna', { input: 100_000, output: 10_000, cacheRead: 100_000 }, 0.016],
    ['gpt-6-luna', { input: 300_000, output: 10_000, cacheRead: 0 }, 0.0675],
  ];
  for (const [model, usage, expected] of cases) {
    const got = providers.estimateCostUsd({ model, usage });
    assert.ok(got && typeof got.usd === 'number', `${model} must produce numeric usd`);
    assert.ok(
      Math.abs(got.usd - expected) < 1e-9,
      `${model} expected $${expected}, got $${got.usd}`
    );
  }
});

test('OpenAI Chat Completions tool calling, reasoning_effort, exploration skip, and verifier fallback', async () => {
  assert.equal(providers.modelSupportsChatTools('gpt-6-luna', 'openai'), true);
  assert.equal(providers.modelSupportsChatTools('gpt-6.1-terra', 'openai'), false);
  assert.equal(providers.modelSupportsChatTools('gpt-6.1-terra-2026-10-01', 'openai'), false);
  assert.equal(providers.modelSupportsChatTools('gpt-6.2-sol', 'openai'), false);
  assert.equal(providers.modelSupportsChatTools('custom/my-model', 'openai'), true);

  const bodies = [];
  const openai = providers.createFetchProvider({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-test' },
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return {
        ok: true,
        json: async () => ({
          model: JSON.parse(init.body).model,
          choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
      };
    },
  });

  const sampleTools = [
    { name: 'read_file', description: 'Read file', input_schema: { type: 'object', properties: {} } },
  ];

  // 1. gpt-6-luna with tools sends reasoning_effort: 'none'
  await openai.messages.create({
    model: 'gpt-6-luna',
    tools: sampleTools,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(bodies.at(-1).reasoning_effort, 'none');
  assert.equal(bodies.at(-1).tools.length, 1);

  // 2. gpt-6-luna with output_config.effort: 'low' (no tools) sends reasoning_effort: 'low'
  await openai.messages.create({
    model: 'gpt-6-luna',
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(bodies.at(-1).reasoning_effort, 'low');
  assert.equal(bodies.at(-1).tools, undefined);

  // 3. gpt-6.2-sol with effort: 'low' and tools sends neither tools nor reasoning_effort
  await openai.messages.create({
    model: 'gpt-6.2-sol',
    tools: sampleTools,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(bodies.at(-1).tools, undefined);
  assert.equal(bodies.at(-1).reasoning_effort, undefined);

  // 4. Custom gateway model with effort: 'low' never sends reasoning_effort
  await openai.messages.create({
    model: 'custom/my-model',
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(bodies.at(-1).reasoning_effort, undefined);

  // 5. exploreContext & estimateMaxReviewCostUsd skip exploration for gpt-6.1-terra and gpt-6.2-sol
  let called = 0;
  const mockModel = {
    provider: 'openai',
    capabilities: providers.PROVIDER_CAPABILITIES.openai,
    messages: {
      create: async () => {
        called++;
        return { content: [{ type: 'text', text: 'summary' }], stop_reason: 'end_turn', usage: {} };
      },
    },
  };
  for (const fastModel of ['gpt-6.1-terra', 'gpt-6.2-sol']) {
    const cfg = resolveConfig({ ai: { provider: 'openai', model: 'gpt-6.2-sol', fastModel, agentic: true } });
    const res = await exploreContext({
      model: mockModel,
      prompt: { user: 'diff' },
      client: {},
      pr: { number: 1, base: { sha: 'abc' }, head: { sha: 'def' } },
      config: cfg,
    });
    assert.equal(res.steps, 0);
    assert.equal(res.usages.length, 0);

    const estWithAgentic = estimateMaxReviewCostUsd({
      promptTokens: 10_000,
      config: resolveConfig({ ai: { provider: 'openai', model: 'gpt-6.2-sol', fastModel, agentic: true, verify: false } }),
      provider: 'openai',
    });
    const estWithoutAgentic = estimateMaxReviewCostUsd({
      promptTokens: 10_000,
      config: resolveConfig({ ai: { provider: 'openai', model: 'gpt-6.2-sol', fastModel, agentic: false, verify: false } }),
      provider: 'openai',
    });
    assert.equal(estWithAgentic, estWithoutAgentic, `${fastModel} should not budget exploration`);
  }
  assert.equal(called, 0);

  // gpt-6-luna DOES budget exploration
  const lunaWith = estimateMaxReviewCostUsd({
    promptTokens: 10_000,
    config: resolveConfig({ ai: { provider: 'openai', model: 'gpt-6.2-sol', fastModel: 'gpt-6-luna', agentic: true, verify: false } }),
    provider: 'openai',
  });
  const lunaWithout = estimateMaxReviewCostUsd({
    promptTokens: 10_000,
    config: resolveConfig({ ai: { provider: 'openai', model: 'gpt-6.2-sol', fastModel: 'gpt-6-luna', agentic: false, verify: false } }),
    provider: 'openai',
  });
  assert.ok(lunaWith > lunaWithout, 'gpt-6-luna should budget exploration');

  // 6. Truncated/empty verifier JSON response falls back cleanly
  const findings = [{ file: 'src/a.js', line: 1, severity: 'blocking', category: 'bug', title: 'Bug', detail: 'Detail' }];
  const truncatedModel = {
    provider: 'openai',
    capabilities: providers.PROVIDER_CAPABILITIES.openai,
    messages: {
      create: async () => ({
        content: [{ type: 'text', text: '{"decisions":[{"index":0' }],
        stop_reason: 'max_tokens',
        usage: { input_tokens: 100, output_tokens: 4096 },
      }),
    },
  };
  const verified = await verifyFindings({
    model: truncatedModel,
    prompt: { user: 'diff' },
    findings,
    config: resolveConfig({ ai: { provider: 'openai', verifierModel: 'gpt-6-luna' } }),
  });
  assert.equal(verified.dropped, 0);
  assert.equal(verified.findings.length, 1);
});

test('retired provider invariants, schema sync, strict CLI errors, and graceful Action transition', async () => {
  const schema = JSON.parse(
    await readFile(new URL('../schema/centinela.schema.json', import.meta.url), 'utf8')
  );
  assert.deepEqual(providers.AI_PROVIDERS, schema.properties.ai.properties.provider.enum);
  assert.ok(providers.RETIRED_PROVIDERS && providers.RETIRED_PROVIDERS['github-models']);
  for (const retired of Object.keys(providers.RETIRED_PROVIDERS)) {
    assert.ok(!providers.AI_PROVIDERS.includes(retired));
    assert.ok(!Object.hasOwn(providers.PROVIDER_CAPABILITIES, retired));
    assert.ok(!schema.properties.ai.properties.provider.enum.includes(retired));
  }

  const reusable = await readFile(
    new URL('../.github/workflows/reusable-centinela.yml', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(reusable, /GITHUB_MODELS_TOKEN/);
  assert.doesNotMatch(reusable, /github-models-token/);

  assert.match(providers.retiredProviderMessage(' GitHub-Models '), /July 30, 2026/i);
  assert.equal(providers.retiredProviderMessage('openai'), null);

  assert.throws(
    () => resolveConfig({ ai: { provider: 'github-models' } }),
    /July 30, 2026/i
  );
  assert.throws(
    () => providers.createFetchProvider({ provider: 'github-models', env: { GITHUB_MODELS_TOKEN: 't' } }),
    /July 30, 2026/i
  );
  await assert.rejects(
    () => createModel({ GITHUB_MODELS_TOKEN: 't', CENTINELA_AI_PROVIDER: 'github-models' }),
    /July 30, 2026/i
  );
  await assert.rejects(
    () => createModel({ OPENAI_API_KEY: 'sk-1' }, fetch, { ai: { provider: 'github-models' } }),
    /July 30, 2026/i
  );
  assert.throws(
    () => scaffoldForRepo({ dir: '.', provider: 'github-models' }),
    /July 30, 2026/i
  );

  // Config pin vs env precedence: pinned anthropic with missing key + stray CENTINELA_AI_PROVIDER=github-models
  await assert.rejects(
    () => createModel({ CENTINELA_AI_PROVIDER: 'github-models' }, fetch, { ai: { provider: 'anthropic' } }),
    /no AI provider credentials configured/
  );

  // Graceful Action transition: loadConfig with onRetiredProvider accepts github-models without throwing
  const retiredCalls = [];
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-retired-action-'));
  try {
    const cfgPath = path.join(dir, 'centinela.json');
    await writeFile(cfgPath, JSON.stringify({ ai: { provider: 'github-models' } }));
    const cfg = await centinela.loadConfig({
      file: cfgPath,
      onRetiredProvider: (provider, message) => retiredCalls.push({ provider, message }),
    });
    assert.equal(cfg.ai.provider, 'github-models');
    assert.equal(retiredCalls.length, 1);
    assert.equal(retiredCalls[0].provider, 'github-models');
    assert.match(retiredCalls[0].message, /July 30, 2026/i);
    assert.equal(providers.resolveProvider({ GITHUB_MODELS_TOKEN: 't', OPENAI_API_KEY: 'sk-1' }, cfg), null);

    // parseConfig also supports onRetiredProvider
    const parsed = parseConfig(JSON.stringify({ ai: { provider: 'github-models' } }), {
      onRetiredProvider: () => {},
    });
    assert.equal(parsed.ai.provider, 'github-models');

    // main() with ai.provider: "github-models" logs ::error:: in Actions and continues without throwing
    const eventPath = path.join(dir, 'event.json');
    await writeFile(
      eventPath,
      JSON.stringify({
        action: 'labeled',
        label: { name: 'unrelated-label' },
        pull_request: { number: 7 },
      })
    );
    const ghaMainLogs = [];
    await centinela.main(
      ['--config', cfgPath],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request_target',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_TOKEN: 'tok',
        GITHUB_MODELS_TOKEN: 'legacy-tok',
      },
      msg => ghaMainLogs.push(msg)
    );
    assert.ok(
      ghaMainLogs.some(l => l.startsWith('::error::') && /July 30, 2026/i.test(l)),
      'expected ::error:: for retired ai.provider in GitHub Actions'
    );
    assert.ok(
      ghaMainLogs.some(l => l.startsWith('::warning::') && /GITHUB_MODELS_TOKEN/.test(l)),
      'expected ::warning:: for GITHUB_MODELS_TOKEN in GitHub Actions'
    );
    assert.ok(
      ghaMainLogs.some(l => /does not affect the review/.test(l)),
      'main() must continue past retired provider instead of throwing'
    );

    // Without GITHUB_ACTIONS, main() emits plain logs without ::error:: / ::warning::
    const localMainLogs = [];
    await centinela.main(
      ['--config', cfgPath],
      {
        GITHUB_EVENT_NAME: 'pull_request_target',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_TOKEN: 'tok',
        GITHUB_MODELS_TOKEN: 'legacy-tok',
      },
      msg => localMainLogs.push(msg)
    );
    assert.ok(localMainLogs.some(l => /July 30, 2026/i.test(l) && !l.startsWith('::error::')));
    assert.ok(localMainLogs.some(l => l.startsWith('warning: ') && /GITHUB_MODELS_TOKEN/.test(l)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('retirement warnings: 30-day boundary, all 5 slots, dedupe, and stderr isolation in cli-review', async () => {
  // gpt-4.1-mini retires 2027-01-14T00:00:00Z
  const retiredAt = Date.parse('2027-01-14T00:00:00Z');
  const DAY = 86_400_000;
  assert.equal(providers.modelRetirementWarning('gpt-4.1-mini', { now: retiredAt - 31 * DAY }), null);
  const soon = providers.modelRetirementWarning('gpt-4.1-mini', { now: retiredAt - 30 * DAY });
  assert.equal(soon.status, 'retiring-soon');
  assert.equal(soon.daysRemaining, 30);
  assert.equal(soon.replacement, 'gpt-6-luna');

  const retired = providers.modelRetirementWarning('gpt-4.1-mini', { now: retiredAt });
  assert.equal(retired.status, 'retired');
  assert.equal(retired.replacement, 'gpt-6-luna');

  const gpt5Snap = providers.modelRetirementWarning('gpt-5-2025-08-07', { now: Date.parse('2026-12-26T00:00:00Z') });
  assert.equal(gpt5Snap.status, 'retired');
  assert.equal(gpt5Snap.replacement, 'gpt-6.2-sol');

  const gpt5Pro = providers.modelRetirementWarning('gpt-5-pro', { now: Date.parse('2026-12-26T00:00:00Z') });
  assert.equal(gpt5Pro.status, 'retired');
  assert.match(gpt5Pro.message, /Responses API/i);

  const nano = providers.modelRetirementWarning('gpt-4.1-nano', { now: Date.parse('2026-12-26T00:00:00Z') });
  assert.equal(nano.status, 'retired');
  assert.equal(nano.replacement, 'gpt-6-luna');

  // All 5 slots: issues.aiModel: "claude-opus-5-5" on OpenAI resolves to deep gpt-6.2-sol (no forced fast tier)
  const fiveSlotCfg = resolveConfig({
    ai: { provider: 'openai', model: 'gpt-5', fastModel: 'gpt-4.1-mini', verifierModel: 'gpt-4.1-mini' },
    issues: { aiModel: 'claude-opus-5-5' },
    conversation: { model: 'gpt-4o-mini' },
  });
  const resolvedSlots = providers.configuredModelsForProvider(fiveSlotCfg, 'openai');
  assert.deepEqual(resolvedSlots, ['gpt-5', 'gpt-4.1-mini', 'gpt-6.2-sol', 'gpt-4o-mini']);

  const warnings = providers.retiredModelsForConfig(fiveSlotCfg, {
    provider: 'openai',
    now: Date.parse('2026-12-26T00:00:00Z'),
  });
  assert.deepEqual(
    warnings.map(w => w.model),
    ['gpt-5', 'gpt-4.1-mini', 'gpt-4o-mini']
  );

  // warnRetiredModels prefixing & deduplication
  const ghaLogs = [];
  const warned = new Set();
  centinela.warnRetiredModels({
    config: fiveSlotCfg,
    provider: 'openai',
    env: { GITHUB_ACTIONS: 'true' },
    now: Date.parse('2026-12-26T00:00:00Z'),
    log: msg => ghaLogs.push(msg),
    warned,
  });
  assert.equal(ghaLogs.length, 3);
  assert.ok(ghaLogs.every(l => l.startsWith('::warning::')));

  // Calling again with same Set emits nothing (dedupe)
  centinela.warnRetiredModels({
    config: fiveSlotCfg,
    provider: 'openai',
    env: { GITHUB_ACTIONS: 'true' },
    now: Date.parse('2026-12-26T00:00:00Z'),
    log: msg => ghaLogs.push(msg),
    warned,
  });
  assert.equal(ghaLogs.length, 3);

  // Without GITHUB_ACTIONS, uses plain "warning: " prefix
  const cliLogs = [];
  centinela.warnRetiredModels({
    config: fiveSlotCfg,
    provider: 'openai',
    env: {},
    now: Date.parse('2026-12-26T00:00:00Z'),
    log: msg => cliLogs.push(msg),
  });
  assert.equal(cliLogs.length, 3);
  assert.ok(cliLogs.every(l => l.startsWith('warning: ') && !l.includes('::warning::')));

  // Dedupe across triagePullRequest -> nested runAiReview using shared warnedModels Set
  const nestedLogs = [];
  const sharedWarned = new Set();
  const dedupeCfg = resolveConfig({
    ai: { provider: 'openai', model: 'gpt-5', fastModel: 'gpt-6-luna', autoReview: 'always', agentic: false, verify: false },
  });
  centinela.warnRetiredModels({
    config: dedupeCfg,
    provider: 'openai',
    env: { GITHUB_ACTIONS: 'true' },
    now: Date.parse('2026-12-26T00:00:00Z'),
    log: msg => nestedLogs.push(msg),
    warned: sharedWarned,
  });
  const prObj = {
    number: 11,
    state: 'open',
    draft: false,
    title: 'feat: add thing',
    body: '## What\nAdds a thing.\n\n## Testing\nUnit tests.',
    user: { login: 'contrib', type: 'User' },
    author_association: 'FIRST_TIME_CONTRIBUTOR',
    labels: [],
    changed_files: 1,
    commits: 1,
    base: { ref: 'main', sha: 'base111', repo: { full_name: 'o/r' } },
    head: { ref: 'feat', sha: 'head222', repo: { full_name: 'contrib/r' } },
  };
  const stubClient = {
    pull: async () => prObj,
    pullFiles: async () => [
      { filename: 'src/a.js', status: 'added', additions: 2, deletions: 0, sha: 'blob1', patch: '@@ -0,0 +1,2 @@\n+export const a = 1;\n' },
    ],
    pullCommits: async () => [{ sha: 'head222', commit: { message: 'feat: add thing' } }],
    compare: async () => ({ behind_by: 0 }),
    listPulls: async () => [],
    reviewThreads: async () => [],
    comments: async () => [],
    reviewComments: async () => [],
    reviews: async () => [],
    checkRuns: async () => [],
    tree: async () => ['src/a.js'],
    fileAt: async () => 'export const a = 1;\n',
    collaboratorPermission: async () => 'none',
    repository: async () => ({ default_branch: 'main' }),
    ensureLabel: async () => {},
    addLabels: async () => {},
    removeLabel: async () => {},
    comment: async () => {},
    setStatus: async () => {},
  };
  const stubModel = {
    provider: 'openai',
    capabilities: providers.PROVIDER_CAPABILITIES.openai,
    beta: {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            model: 'gpt-6-luna',
            content: [{ type: 'text', text: JSON.stringify({ summary: 'ok', findings: [] }) }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 10 },
          }),
        }),
      },
    },
    messages: {
      create: async () => ({
        model: 'gpt-6-luna',
        content: [{ type: 'text', text: JSON.stringify({ summary: 'ok', findings: [] }) }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 10 },
      }),
    },
  };
  await centinela.triagePullRequest({
    client: stubClient,
    config: dedupeCfg,
    number: 11,
    dryRun: true,
    force: false,
    repo: 'o/r',
    version: 'v1',
    env: { GITHUB_ACTIONS: 'true', OPENAI_API_KEY: 'sk-test' },
    model: stubModel,
    log: msg => nestedLogs.push(msg),
    clock: () => Date.parse('2026-12-26T00:00:00Z'),
    warnedModels: sharedWarned,
  });
  const gpt5Warnings = nestedLogs.filter(l => l.startsWith('::warning::') && l.includes('gpt-5'));
  assert.equal(gpt5Warnings.length, 1, 'gpt-5 retirement warning must not duplicate in nested runAiReview');

  // cli-review --ai --format json writes retirement warning to warn (stderr), keeping stdout valid JSON
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'centinela-review-retire-'));
  try {
    const cfgPath = path.join(tmpDir, 'centinela.json');
    await writeFile(
      cfgPath,
      JSON.stringify({ ai: { provider: 'openai', model: 'gpt-5', fastModel: 'gpt-4.1-mini' } })
    );
    const stdout = [];
    const stderr = [];
    const code = await runReviewCli(
      ['--dir', tmpDir, '--config', cfgPath, '--ai', '--format', 'json'],
      msg => stdout.push(msg),
      {
        warn: msg => stderr.push(msg),
        env: { OPENAI_API_KEY: 'sk-test' },
        model: {
          provider: 'openai',
          capabilities: providers.PROVIDER_CAPABILITIES.openai,
          beta: {
            messages: {
              stream: () => ({
                finalMessage: async () => ({
                  model: 'gpt-4.1-mini',
                  content: [{ type: 'text', text: JSON.stringify({ summary: 'ok', findings: [] }) }],
                  stop_reason: 'end_turn',
                  usage: { input_tokens: 10, output_tokens: 10 },
                }),
              }),
            },
          },
          messages: {
            create: async () => ({
              model: 'gpt-4.1-mini',
              content: [{ type: 'text', text: JSON.stringify({ summary: 'ok', findings: [] }) }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 10, output_tokens: 10 },
            }),
          },
        },
        source: {
          root: tmpDir,
          mode: 'working-tree',
          pullFiles: async () => [{ filename: 'src/a.js', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+const x = 1;' }],
          tree: async () => ['src/a.js'],
          fileAt: async () => 'const x = 1;\n',
          repository: async () => ({ default_branch: 'main' }),
        },
      }
    );
    assert.equal(code, 0);
    const parsedOut = JSON.parse(stdout.join('\n'));
    assert.equal(parsedOut.mode, 'working-tree');
    assert.ok(stderr.some(w => /gpt-5|gpt-4\.1-mini/.test(w)), 'expected retirement warning on stderr');

    // reviewLocalRepo with retired CENTINELA_AI_PROVIDER throws retired error
    await assert.rejects(
      () =>
        reviewLocalRepo({
          dir: tmpDir,
          ai: true,
          env: { CENTINELA_AI_PROVIDER: 'github-models', GITHUB_MODELS_TOKEN: 't' },
          source: {
            root: tmpDir,
            mode: 'working-tree',
            pullFiles: async () => [{ filename: 'src/a.js', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+const x = 1;' }],
            tree: async () => ['src/a.js'],
            fileAt: async () => 'const x = 1;\n',
            repository: async () => ({ default_branch: 'main' }),
          },
        }),
      /July 30, 2026/i
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('centinela doctor remote model probe, one-way snapshot matching, offline/invalid gates, and retired checks', async () => {
  // 1. listProviderModels across openai, anthropic, gemini, anthropic-wif, retired, errors
  const seen = [];
  const okOpenAi = await providers.listProviderModels({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-secret-xyz', OPENAI_BASE_URL: 'https://proxy.example.com/v1///' },
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-6.2-sol-2026-10-01' }, { id: 'gpt-6-luna' }] }) };
    },
  });
  assert.equal(okOpenAi.ok, true);
  assert.equal(seen.at(-1).url, 'https://proxy.example.com/v1/models');
  assert.equal(seen.at(-1).headers.authorization, 'Bearer sk-secret-xyz');

  const okAnthropic = await providers.listProviderModels({
    provider: 'anthropic',
    env: { ANTHROPIC_API_KEY: 'ant-secret', ANTHROPIC_BASE_URL: 'https://ant.example.com/v1/' },
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }] }) };
    },
  });
  assert.equal(okAnthropic.ok, true);
  assert.equal(seen.at(-1).url, 'https://ant.example.com/v1/models?limit=1000');
  assert.equal(seen.at(-1).headers['x-api-key'], 'ant-secret');
  assert.equal(seen.at(-1).headers['anthropic-version'], '2023-06-01');

  const okGemini = await providers.listProviderModels({
    provider: 'gemini',
    env: { GEMINI_API_KEY: 'gem-secret', GEMINI_BASE_URL: 'https://gem.example.com/v1beta/' },
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return {
        ok: true,
        status: 200,
        json: async () => ({ models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/gemini-2.5-flash' }] }),
      };
    },
  });
  assert.equal(okGemini.ok, true);
  assert.deepEqual(okGemini.models, ['gemini-2.5-pro', 'gemini-2.5-flash']);
  assert.doesNotMatch(seen.at(-1).url, /gem-secret/);
  assert.equal(seen.at(-1).headers['x-goog-api-key'], 'gem-secret');

  assert.equal(await providers.listProviderModels({ provider: 'anthropic-wif', env: {} }), null);
  await assert.rejects(
    () => providers.listProviderModels({ provider: 'github-models', env: { GITHUB_MODELS_TOKEN: 't' } }),
    /July 30, 2026/i
  );

  // Error sanitization: never leaks API key on network/JSON/HTTP failure
  const badKey = 'sk-never-leak-me-999';
  const netFail = await providers.listProviderModels({
    provider: 'openai',
    env: { OPENAI_API_KEY: badKey },
    fetchImpl: async () => {
      throw new Error(`connect failed with ${badKey}`);
    },
  });
  assert.equal(netFail.ok, false);
  assert.doesNotMatch(netFail.error, new RegExp(badKey));

  const jsonFail = await providers.listProviderModels({
    provider: 'openai',
    env: { OPENAI_API_KEY: badKey },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }),
  });
  assert.equal(jsonFail.ok, false);

  // 2. checkProviderModels: one-way snapshot matching, autoReview: off still checked, missing -> warn
  const openaiCfg = resolveConfig({
    ai: { provider: 'openai', autoReview: 'off', model: 'gpt-6.2-sol', fastModel: 'gpt-6-luna', verifierModel: 'gpt-6-luna' },
    issues: { aiModel: 'gpt-6-luna' },
    conversation: { model: 'gpt-6-luna' },
  });
  const okCheck = await doctor.checkProviderModels({
    provider: 'openai',
    config: openaiCfg,
    env: { OPENAI_API_KEY: 'sk-1' },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: 'gpt-6.2-sol-2026-10-01' }, { id: 'gpt-6-luna' }] }),
    }),
  });
  assert.equal(okCheck.name, 'ai-models');
  assert.equal(okCheck.status, 'ok');

  // Dated snapshot configured must NOT match a different dated snapshot
  const pinnedSnapCfg = resolveConfig({
    ai: { provider: 'openai', model: 'gpt-5-2025-08-07', fastModel: 'gpt-6-luna', verifierModel: 'gpt-6-luna' },
    issues: { aiModel: 'gpt-6-luna' },
    conversation: { model: 'gpt-6-luna' },
  });
  const snapMiss = await doctor.checkProviderModels({
    provider: 'openai',
    config: pinnedSnapCfg,
    env: { OPENAI_API_KEY: 'sk-1' },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: 'gpt-5-2025-09-01' }, { id: 'gpt-6-luna' }] }),
    }),
  });
  assert.equal(snapMiss.status, 'warn');
  assert.match(snapMiss.detail, /gpt-5-2025-08-07/);

  assert.equal(
    await doctor.checkProviderModels({ provider: 'anthropic-wif', config: openaiCfg, env: {} }),
    null
  );

  // 3. runDoctorCli --json preserves exact top-level keys, respects --offline, skips probe on invalid config
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'centinela-doctor-models-'));
  try {
    await mkdir(path.join(tmpDir, '.github/workflows'), { recursive: true });
    await writeFile(
      path.join(tmpDir, '.github/centinela.json'),
      JSON.stringify({ ai: { provider: 'openai', model: 'gpt-5', fastModel: 'gpt-6-luna', autoReview: 'off' } })
    );
    await writeFile(
      path.join(tmpDir, '.github/workflows/centinela.yml'),
      'on:\n  pull_request:\njobs:\n  centinela:\n    steps:\n      - uses: centinela-dev/centinela@v1\n        with:\n          github-models-token: ${{ secrets.GITHUB_TOKEN }}\n'
    );
    const execImpl = bin => {
      if (bin === 'git') return `${tmpDir}\n`;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };

    let fetchCount = 0;
    const onlineOut = [];
    const codeOnline = await doctor.runDoctorCli(['--dir', tmpDir, '--json'], l => onlineOut.push(l), {
      env: { OPENAI_API_KEY: 'sk-1', GITHUB_MODELS_TOKEN: 'legacy-tok' },
      nodeVersion: '26.14.0',
      execImpl,
      now: Date.parse('2026-12-26T00:00:00Z'),
      fetchImpl: async () => {
        fetchCount++;
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-6-luna' }] }) };
      },
    });
    assert.equal(codeOnline, 0);
    assert.equal(fetchCount, 1);
    const parsedOnline = JSON.parse(onlineOut[0]);
    assert.deepEqual(Object.keys(parsedOnline).sort(), ['checks', 'ok', 'version']);
    assert.equal(parsedOnline.checks.find(c => c.name === 'ai-models').status, 'warn');
    assert.equal(parsedOnline.checks.find(c => c.name === 'ai-models-lifecycle').status, 'warn');
    assert.equal(parsedOnline.checks.find(c => c.name === 'ai-provider-legacy').status, 'warn');
    assert.match(parsedOnline.checks.find(c => c.name === 'workflow').detail, /github-models/i);

    // --offline skips remote probe
    fetchCount = 0;
    const offlineOut = [];
    await doctor.runDoctorCli(['--dir', tmpDir, '--offline', '--json'], l => offlineOut.push(l), {
      env: { OPENAI_API_KEY: 'sk-1' },
      nodeVersion: '26.14.0',
      execImpl,
      fetchImpl: async () => {
        fetchCount++;
        throw new Error('must not fetch offline');
      },
    });
    assert.equal(fetchCount, 0);
    assert.equal(JSON.parse(offlineOut[0]).checks.find(c => c.name === 'ai-models'), undefined);

    // extra.offline: true also skips remote model probe even without --offline flag
    fetchCount = 0;
    const extraOfflineOut = [];
    await doctor.runDoctorCli(['--dir', tmpDir, '--json'], l => extraOfflineOut.push(l), {
      offline: true,
      env: { OPENAI_API_KEY: 'sk-1' },
      nodeVersion: '26.14.0',
      execImpl,
      fetchImpl: async () => {
        fetchCount++;
        throw new Error('must not fetch when extra.offline is true');
      },
    });
    assert.equal(fetchCount, 0);
    assert.equal(JSON.parse(extraOfflineOut[0]).checks.find(c => c.name === 'ai-models'), undefined);

    // Offline retirement warnings still fire without local BYOK API keys (both pinned provider and auto)
    await writeFile(
      path.join(tmpDir, '.github/centinela.json'),
      JSON.stringify({ ai: { provider: 'openai', model: 'gpt-5', fastModel: 'gpt-4.1-mini' } })
    );
    const noKeyPinned = doctor.diagnoseRepo({
      dir: tmpDir,
      env: {},
      offline: true,
      nodeVersion: '26.14.0',
      execImpl,
      now: Date.parse('2026-12-26T00:00:00Z'),
    });
    const pinnedLifecycle = noKeyPinned.checks.find(c => c.name === 'ai-models-lifecycle');
    assert.ok(pinnedLifecycle, 'expected ai-models-lifecycle check without local API keys');
    assert.equal(pinnedLifecycle.status, 'warn');
    assert.match(pinnedLifecycle.detail, /gpt-5/);
    assert.match(pinnedLifecycle.detail, /gpt-4\.1-mini/);

    await writeFile(
      path.join(tmpDir, '.github/centinela.json'),
      JSON.stringify({ ai: { provider: 'auto', model: 'gpt-5', fastModel: 'gpt-4.1-mini' } })
    );
    const noKeyAuto = doctor.diagnoseRepo({
      dir: tmpDir,
      env: {},
      offline: true,
      nodeVersion: '26.14.0',
      execImpl,
      now: Date.parse('2026-12-26T00:00:00Z'),
    });
    const autoLifecycle = noKeyAuto.checks.find(c => c.name === 'ai-models-lifecycle');
    assert.ok(autoLifecycle, 'expected ai-models-lifecycle check with provider=auto and no local API keys');
    assert.equal(autoLifecycle.status, 'warn');
    assert.match(autoLifecycle.detail, /gpt-5/);
    assert.match(autoLifecycle.detail, /gpt-4\.1-mini/);

    // Invalid config skips remote probe
    await writeFile(path.join(tmpDir, '.github/centinela.json'), JSON.stringify({ ai: { provider: 'github-models' } }));
    fetchCount = 0;
    const invalidOut = [];
    const codeInvalid = await doctor.runDoctorCli(['--dir', tmpDir, '--json'], l => invalidOut.push(l), {
      env: { OPENAI_API_KEY: 'sk-1' },
      nodeVersion: '26.14.0',
      execImpl,
      fetchImpl: async () => {
        fetchCount++;
        throw new Error('must not fetch on invalid config');
      },
    });
    assert.equal(codeInvalid, 1);
    assert.equal(fetchCount, 0);
    assert.match(JSON.parse(invalidOut[0]).checks.find(c => c.name === 'config').detail, /July 30, 2026/i);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
