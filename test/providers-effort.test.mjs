import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_CAPABILITIES,
  createFetchProvider,
  effectiveMaxOutputTokens,
  modelMaxOutputTokens,
} from '../src/lib/providers.mjs';
import {
  askClaude,
  exploreContext,
  formatUsageTelemetry,
  renderAiComment,
  verifyFindings,
} from '../src/lib/ai.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { triageIssueWithAi } from '../src/lib/issues.mjs';
import { answerThread, verifyOpenThreads } from '../src/lib/conversation.mjs';

const defaults = resolveConfig({});

function mockOpenAiFetch(bodies, responseFactory) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const payload = responseFactory
      ? responseFactory(body)
      : {
          model: body.model,
          choices: [{ finish_reason: 'stop', message: { content: '{"summary":"ok","findings":[]}' } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        };
    return { ok: true, json: async () => payload };
  };
}

function mockGeminiFetch(bodies, responseFactory) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const payload = responseFactory
      ? responseFactory(body)
      : {
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ text: '{"summary":"ok","findings":[]}' }] },
            },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
        };
    return { ok: true, json: async () => payload };
  };
}

test('OpenAI effort mapping, compatibility gating, and non-reasoning exclusions', async () => {
  assert.equal(PROVIDER_CAPABILITIES.openai.supportsEffort, true);
  assert.equal(PROVIDER_CAPABILITIES.openai.maxOutputTokens, 128_000);

  const bodies = [];
  const openai = createFetchProvider({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-test' },
    fetchImpl: mockOpenAiFetch(bodies),
  });
  assert.equal(openai.capabilities.supportsEffort, true);

  for (const [effort, expected] of [
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'high'],
    ['max', 'high'],
  ]) {
    await openai.messages.create({
      model: 'gpt-5',
      max_tokens: 4096,
      output_config: { effort },
      messages: [{ role: 'user', content: 'diff' }],
    });
    assert.equal(bodies.at(-1).reasoning_effort, expected, `gpt-5 effort=${effort}`);
  }

  for (const model of ['o3', 'o4-mini', 'o1', 'o1-pro']) {
    await openai.messages.create({
      model,
      max_tokens: 4096,
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: 'diff' }],
    });
    assert.equal(bodies.at(-1).reasoning_effort, 'low', `${model} accepts reasoning_effort`);
  }

  // Omitted effort never sends reasoning_effort.
  await openai.messages.create({
    model: 'gpt-5',
    max_tokens: 4096,
    messages: [{ role: 'user', content: 'diff' }],
  });
  assert.equal(bodies.at(-1).reasoning_effort, undefined);

  // Non-reasoning models never get reasoning_effort or reasoning headroom, and chat-latest caps at 16k.
  for (const model of ['gpt-4.1-mini', 'gpt-4o', 'gpt-5-chat-latest']) {
    await openai.messages.create({
      model,
      max_tokens: 4096,
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'diff' }],
    });
    assert.equal(bodies.at(-1).reasoning_effort, undefined, `${model} omits reasoning_effort`);
    assert.equal(bodies.at(-1).max_completion_tokens, 4096, `${model} adds no headroom`);
  }
  await openai.messages.create({
    model: 'gpt-5-chat-latest',
    max_tokens: 64_000,
    output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'diff' }],
  });
  assert.equal(bodies.at(-1).reasoning_effort, undefined);
  assert.equal(bodies.at(-1).max_completion_tokens, 16_384);

  // o1-mini and o1-preview spend reasoning tokens (get headroom) but reject reasoning_effort.
  for (const [model, expectedTokens] of [
    ['o1-mini', 4096 + 16_384],
    ['o1-preview', 4096 + 16_384],
  ]) {
    await openai.messages.create({
      model,
      max_tokens: 4096,
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'diff' }],
    });
    assert.equal(bodies.at(-1).reasoning_effort, undefined, `${model} omits reasoning_effort`);
    assert.equal(bodies.at(-1).max_completion_tokens, expectedTokens, `${model} adds headroom`);
  }

  // Custom OPENAI_BASE_URL (OpenRouter, malformed URL) and github-models disable supportsEffort
  // without mutating PROVIDER_CAPABILITIES.
  const customBodies = [];
  const openrouter = createFetchProvider({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-or', OPENAI_BASE_URL: 'https://openrouter.ai/api/v1' },
    fetchImpl: mockOpenAiFetch(customBodies),
  });
  assert.equal(openrouter.capabilities.supportsEffort, false);
  assert.equal(PROVIDER_CAPABILITIES.openai.supportsEffort, true);
  await openrouter.messages.create({
    model: 'gpt-5',
    max_tokens: 4096,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: 'diff' }],
  });
  assert.equal(customBodies[0].reasoning_effort, undefined);

  const malformed = createFetchProvider({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-bad', OPENAI_BASE_URL: 'not-a-valid-url' },
    fetchImpl: mockOpenAiFetch(customBodies),
  });
  assert.equal(malformed.capabilities.supportsEffort, false);

  const ghBodies = [];
  const ghModels = createFetchProvider({
    provider: 'github-models',
    env: { GITHUB_MODELS_TOKEN: 'ghs-test' },
    fetchImpl: mockOpenAiFetch(ghBodies),
  });
  assert.equal(ghModels.capabilities.supportsEffort, false);
  await ghModels.messages.create({
    model: 'openai/gpt-5',
    max_tokens: 64_000,
    output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'diff' }],
  });
  assert.equal(ghBodies[0].reasoning_effort, undefined);
  assert.equal(ghBodies[0].max_completion_tokens, 16_384);
});

test('per-model output caps, reasoning headroom, and exploreContext effort propagation', async () => {
  assert.equal(modelMaxOutputTokens('gpt-5', 'openai'), 128_000);
  assert.equal(modelMaxOutputTokens('gpt-5-chat-latest', 'openai'), 16_384);
  assert.equal(modelMaxOutputTokens('gpt-5.2-chat-latest', 'openai'), 16_384);
  assert.equal(modelMaxOutputTokens('o3', 'openai'), 100_000);
  assert.equal(modelMaxOutputTokens('o1-mini', 'openai'), 65_536);
  assert.equal(modelMaxOutputTokens('o1-preview', 'openai'), 32_768);
  assert.equal(modelMaxOutputTokens('gpt-4.1', 'openai'), 32_768);
  assert.equal(modelMaxOutputTokens('gpt-4o', 'openai'), 16_384);
  assert.equal(modelMaxOutputTokens('custom-model', 'openai'), 16_384);
  assert.equal(modelMaxOutputTokens('openai/gpt-5', 'github-models'), 16_384);
  assert.equal(modelMaxOutputTokens('gemini-2.5-pro', 'gemini'), 65_536);
  assert.equal(modelMaxOutputTokens('gemini-3.8-flash', 'gemini'), 65_536);
  assert.equal(modelMaxOutputTokens('gemini-2.0-flash', 'gemini'), 8_192);
  assert.equal(modelMaxOutputTokens('gemini-1.5-pro', 'gemini'), 8_192);
  assert.equal(modelMaxOutputTokens('claude-opus-5-5', 'anthropic'), Infinity);

  assert.equal(
    effectiveMaxOutputTokens({ model: 'gpt-5', provider: 'openai', maxTokens: 64_000, effort: 'high' }),
    80_384
  );
  assert.equal(
    effectiveMaxOutputTokens({ model: 'gpt-5', provider: 'openai', maxTokens: 120_000, effort: 'high' }),
    128_000
  );
  assert.equal(
    effectiveMaxOutputTokens({ model: 'o3', provider: 'openai', maxTokens: 64_000, effort: 'high' }),
    80_384
  );
  assert.equal(
    effectiveMaxOutputTokens({ model: 'o3', provider: 'openai', maxTokens: 90_000, effort: 'high' }),
    100_000
  );
  assert.equal(
    effectiveMaxOutputTokens({ model: 'gpt-4.1', provider: 'openai', maxTokens: 64_000, effort: 'high' }),
    32_768
  );
  assert.equal(
    effectiveMaxOutputTokens({ model: 'gpt-4.1-mini', provider: 'openai', maxTokens: 16_000, effort: 'medium' }),
    16_000
  );
  assert.equal(
    effectiveMaxOutputTokens({ model: 'gpt-4o', provider: 'openai', maxTokens: 64_000, effort: 'high' }),
    16_384
  );
  assert.equal(
    effectiveMaxOutputTokens({
      model: 'gpt-5-chat-latest',
      provider: 'openai',
      maxTokens: 64_000,
      effort: 'high',
    }),
    16_384
  );
  assert.equal(
    effectiveMaxOutputTokens({ model: 'o4-mini', provider: 'openai', maxTokens: 2_048, effort: 'low' }),
    6_144
  );
  assert.equal(
    effectiveMaxOutputTokens({ model: 'o4-mini', provider: 'openai', maxTokens: 4_096, effort: 'low' }),
    8_192
  );

  // Verify live OpenAI adapter sends >16,384 on gpt-5 deep review and adds headroom on explore/verify.
  const bodies = [];
  const openai = createFetchProvider({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-test' },
    fetchImpl: mockOpenAiFetch(bodies, body => ({
      model: body.model,
      choices: [{ finish_reason: 'stop', message: { content: 'Findings checked.' } }],
      usage: {
        prompt_tokens: 500,
        completion_tokens: 300,
        completion_tokens_details: { reasoning_tokens: 210 },
      },
    })),
  });
  await openai.beta.messages
    .stream({
      model: 'gpt-5',
      max_tokens: 64_000,
      output_config: { effort: 'high' },
      system: 'Review',
      messages: [{ role: 'user', content: 'diff' }],
    })
    .finalMessage();
  assert.equal(bodies[0].max_completion_tokens, 80_384);
  assert.equal(bodies[0].reasoning_effort, 'high');

  const explored = await exploreContext({
    model: openai,
    prompt: { user: 'small diff' },
    client: {},
    pr: { number: 1, base: { sha: 'a' }, head: { sha: 'b' } },
    config: resolveConfig({ ai: { fastModel: 'o4-mini', maxToolSteps: 1 } }),
    tier: 'deep',
  });
  assert.equal(bodies[1].reasoning_effort, 'low');
  assert.equal(bodies[1].max_completion_tokens, 6_144);
  assert.equal(explored.usages[0].reasoning, 210);

  // exploreContext omits output_config when model.capabilities.supportsEffort === false.
  const seenExploreReqs = [];
  await exploreContext({
    model: {
      provider: 'openai',
      capabilities: { supportsCaching: false, supportsTools: true, supportsEffort: false },
      messages: {
        create: async req => {
          seenExploreReqs.push(req);
          return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 10, output_tokens: 5 } };
        },
      },
    },
    prompt: { user: 'small diff' },
    client: {},
    pr: { number: 1, base: { sha: 'a' }, head: { sha: 'b' } },
    config: defaults,
    tier: 'deep',
  });
  assert.equal(seenExploreReqs[0].output_config, undefined);

  const audited = await verifyFindings({
    model: openai,
    prompt: { user: 'diff' },
    findings: [{ file: 'a.js', line: 1, severity: 'maintainer', category: 'correctness', title: 'Bug', detail: 'Details' }],
    files: [{ filename: 'a.js', patch: '@@ -1 +1 @@\n+x' }],
    config: resolveConfig({ ai: { verifierModel: 'o4-mini' } }),
  });
  assert.equal(bodies[2].reasoning_effort, 'low');
  assert.equal(bodies[2].max_completion_tokens, 8_192);
  assert.equal(audited.usage.reasoning, 210);
});

test('Gemini thinkingConfig mapping for 2.5, 3+, older models, and omitted effort', async () => {
  assert.equal(PROVIDER_CAPABILITIES.gemini.supportsEffort, true);

  const bodies = [];
  const gemini = createFetchProvider({
    provider: 'gemini',
    env: { GEMINI_API_KEY: 'gem-test' },
    fetchImpl: mockGeminiFetch(bodies),
  });
  assert.equal(gemini.capabilities.supportsEffort, true);

  // Gemini 2.5 uses thinkingBudget (never thinkingLevel) and adds matching headroom capped at 65,536.
  for (const [effort, budget, requested, expectedMax] of [
    ['low', 1_024, 4_096, 5_120],
    ['medium', 8_192, 8_192, 16_384],
    ['high', 24_576, 64_000, 65_536],
    ['xhigh', 24_576, 16_000, 40_576],
    ['max', 24_576, 16_000, 40_576],
  ]) {
    await gemini.messages.create({
      model: 'gemini-2.5-pro',
      max_tokens: requested,
      output_config: { effort },
      messages: [{ role: 'user', content: 'diff' }],
    });
    assert.deepEqual(bodies.at(-1).generationConfig.thinkingConfig, { thinkingBudget: budget });
    assert.equal(bodies.at(-1).generationConfig.thinkingConfig.thinkingLevel, undefined);
    assert.equal(bodies.at(-1).generationConfig.maxOutputTokens, expectedMax);
  }

  // Gemini 3+ uses thinkingLevel (never thinkingBudget) and adds qualitative headroom capped at 65,536.
  // Gemini 3.0 Pro only accepts low/high (medium promotes to high); Flash and 3.1+ accept medium.
  for (const [model, effort, level, requested, expectedMax] of [
    ['gemini-3-flash', 'medium', 'medium', 4_096, 12_288],
    ['gemini-3.8-flash', 'low', 'low', 4_096, 8_192],
    ['gemini-3.8-flash', 'medium', 'medium', 4_096, 12_288],
    ['gemini-3.1-pro', 'medium', 'medium', 4_096, 12_288],
    ['gemini-3-pro', 'low', 'low', 4_096, 8_192],
    ['gemini-3-pro', 'medium', 'high', 4_096, 20_480],
    ['gemini-3-pro-preview', 'medium', 'high', 4_096, 20_480],
    ['gemini-3-pro', 'high', 'high', 64_000, 65_536],
    ['gemini-3-pro', 'max', 'high', 16_000, 32_384],
  ]) {
    await gemini.messages.create({
      model,
      max_tokens: requested,
      output_config: { effort },
      messages: [{ role: 'user', content: 'diff' }],
    });
    assert.deepEqual(bodies.at(-1).generationConfig.thinkingConfig, { thinkingLevel: level });
    assert.equal(bodies.at(-1).generationConfig.thinkingConfig.thinkingBudget, undefined);
    assert.equal(bodies.at(-1).generationConfig.maxOutputTokens, expectedMax);
  }

  // Older Gemini 1.5/2.0 models omit thinkingConfig and cap maxOutputTokens at 8,192.
  for (const model of ['gemini-2.0-flash', 'gemini-1.5-pro']) {
    await gemini.messages.create({
      model,
      max_tokens: 16_000,
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'diff' }],
    });
    assert.equal(bodies.at(-1).generationConfig.thinkingConfig, undefined);
    assert.equal(bodies.at(-1).generationConfig.maxOutputTokens, 8_192);
  }

  // Omitted effort on Gemini 2.5 omits thinkingConfig.
  await gemini.messages.create({
    model: 'gemini-2.5-flash',
    max_tokens: 4_096,
    messages: [{ role: 'user', content: 'diff' }],
  });
  assert.equal(bodies.at(-1).generationConfig.thinkingConfig, undefined);
});

test('reasoning-token truncation diagnostics propagate across providers, callers, telemetry, and EN/ES comments', async () => {
  const oaBodies = [];
  const openai = createFetchProvider({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-test' },
    fetchImpl: mockOpenAiFetch(oaBodies, () => ({
      model: 'gpt-5',
      choices: [{ finish_reason: 'length', message: { content: '' } }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 16_384,
        completion_tokens_details: { reasoning_tokens: 16_384 },
      },
    })),
  });

  const gemBodies = [];
  const gemini = createFetchProvider({
    provider: 'gemini',
    env: { GEMINI_API_KEY: 'gem-test' },
    fetchImpl: mockGeminiFetch(gemBodies, () => ({
      candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 0, thoughtsTokenCount: 4_096 },
    })),
  });

  // askClaude surfaces truncated + reasoningTokens on OpenAI.
  const reviewOutcome = await askClaude({
    model: openai,
    prompt: { system: 'Review', user: 'diff', staticContext: '', dynamicUser: 'diff' },
    config: resolveConfig({ ai: { model: 'gpt-5' } }),
    tier: 'deep',
  });
  assert.equal(reviewOutcome.error, 'truncated');
  assert.equal(reviewOutcome.reasoningTokens, 16_384);
  assert.equal(reviewOutcome.usage.reasoning, 16_384);

  // triageIssueWithAi surfaces truncated + reasoningTokens on Gemini.
  const triageOutcome = await triageIssueWithAi({
    model: gemini,
    client: {},
    issue: { number: 24, title: 'Bug', body: 'Details' },
    language: 'en',
    config: resolveConfig({ ai: { model: 'gemini-2.5-pro', fastModel: 'gemini-2.5-flash' } }),
  });
  assert.equal(triageOutcome.error, 'truncated');
  assert.equal(triageOutcome.reasoningTokens, 4_096);
  assert.equal(triageOutcome.usage.reasoning, 4_096);

  // answerThread returns truncated + reasoningTokens instead of falling through to 'unreadable'.
  const replyOutcome = await answerThread({
    model: gemini,
    item: { number: 7, title: 'PR' },
    comment: { body: 'Why?', user: { login: 'dev' } },
    language: 'en',
    config: resolveConfig({ ai: { fastModel: 'gemini-2.5-flash' } }),
  });
  assert.equal(replyOutcome.error, 'truncated');
  assert.equal(replyOutcome.reasoningTokens, 4_096);

  // verifyOpenThreads returns truncated + reasoningTokens instead of 'unreadable'.
  const threadOutcome = await verifyOpenThreads({
    model: gemini,
    pr: { number: 7, title: 'PR', body: '', head: { sha: 'abc1234' } },
    threads: [{ id: 't1', path: 'a.js', line: 1, isOutdated: false, body: 'Fix this', replies: [] }],
    files: [{ filename: 'a.js', patch: '@@ -1 +1 @@\n+x' }],
    language: 'en',
    config: resolveConfig({ ai: { fastModel: 'gemini-2.5-flash' } }),
  });
  assert.equal(threadOutcome.error, 'truncated');
  assert.equal(threadOutcome.reasoningTokens, 4_096);
  assert.equal(threadOutcome.usage.reasoning, 4_096);

  // formatUsageTelemetry appends reasoning count only when > 0.
  const withReasoning = formatUsageTelemetry({
    model: 'gpt-5',
    provider: 'openai',
    usage: { input: 1000, output: 16_384, reasoning: 16_384 },
  });
  assert.match(withReasoning, /16384 output \(16384 reasoning\) tokens/);
  const withoutReasoning = formatUsageTelemetry({
    model: 'gpt-5',
    provider: 'openai',
    usage: { input: 1000, output: 200 },
  });
  assert.doesNotMatch(withoutReasoning, /reasoning/);

  // renderAiComment reports reasoning tokens in EN, ES usted, and ES tú, and preserves old copy when absent.
  const enReasoning = renderAiComment({
    head: 'abc1234',
    language: 'en',
    model: 'gpt-5',
    outcome: { error: 'truncated', reasoningTokens: 16_384 },
  });
  assert.match(enReasoning, /16,384 reasoning tokens/);
  assert.match(enReasoning, /lower `ai\.effort`/);

  const esUstedReasoning = renderAiComment({
    head: 'abc1234',
    language: 'es',
    model: 'gpt-5',
    outcome: { error: 'truncated', reasoningTokens: 16_384 },
    formality: 'usted',
  });
  assert.match(esUstedReasoning, /tokens de razonamiento/);
  assert.match(esUstedReasoning, /Inténtelo de nuevo con un `ai\.effort` más bajo/);

  const esTuReasoning = renderAiComment({
    head: 'abc1234',
    language: 'es',
    model: 'gpt-5',
    outcome: { error: 'truncated', reasoningTokens: 16_384 },
    formality: 'tu',
  });
  assert.match(esTuReasoning, /tokens de razonamiento/);
  assert.match(esTuReasoning, /Inténtalo de nuevo con un `ai\.effort` más bajo/);

  const enPlain = renderAiComment({
    head: 'abc1234',
    language: 'en',
    model: 'claude-opus-5-5',
    outcome: { error: 'truncated' },
  });
  assert.doesNotMatch(enPlain, /reasoning tokens/);
  assert.match(enPlain, /Try again after splitting the pull request\./);

  // Zero / absent reasoning tokens are omitted from normalized provider usage.
  const quietOa = createFetchProvider({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-test' },
    fetchImpl: mockOpenAiFetch([]),
  });
  const quietOaRes = await quietOa.messages.create({
    model: 'gpt-4.1-mini',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(quietOaRes.usage.reasoning_tokens, undefined);

  const quietGem = createFetchProvider({
    provider: 'gemini',
    env: { GEMINI_API_KEY: 'gem-test' },
    fetchImpl: mockGeminiFetch([]),
  });
  const quietGemRes = await quietGem.messages.create({
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(quietGemRes.usage.reasoning_tokens, undefined);
});
