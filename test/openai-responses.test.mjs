import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyReviewCostCap,
  askClaude,
  buildPrompt,
  createModel,
  estimateMaxReviewCostUsd,
  executeReadOnlyTool,
  exploreContext,
  FINDINGS_SCHEMA,
  VERIFIER_SCHEMA,
  verifyFindings,
} from '../src/lib/ai.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { THREAD_PROGRESS_SCHEMA, THREAD_REPLY_SCHEMA } from '../src/lib/conversation.mjs';
import { ISSUE_TRIAGE_SCHEMA } from '../src/lib/issues.mjs';
import { DISTILL_SCHEMA, REGRESSION_DISTILL_SCHEMA } from '../src/lib/learnings.mjs';
import * as providers from '../src/lib/providers.mjs';
import { runAiSuite } from '../evals/run-eval.mjs';

const {
  createAnthropicFetchModel,
  createFetchProvider,
  estimateCostUsd,
  providerCapabilities,
  sanitizeOpenAiStrictSchema,
} = providers;

function makeSseResponse(chunks, { status = 200, contentType = 'text/event-stream' } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': contentType }),
    text: async () => chunks.join(''),
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { value: undefined, done: true };
            return { value: encoder.encode(chunks[idx++]), done: false };
          },
          async cancel() {},
        };
      },
    },
  };
}

function makeJsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

test('ai.openaiApi config validation and endpoint routing matrix', async () => {
  assert.deepEqual(providers.OPENAI_APIS, ['auto', 'responses', 'chat-completions']);
  assert.equal(resolveConfig({}).ai.openaiApi, 'auto');
  assert.equal(resolveConfig({ ai: { openaiApi: 'responses' } }).ai.openaiApi, 'responses');
  assert.equal(
    resolveConfig({ ai: { openaiApi: 'chat-completions' } }).ai.openaiApi,
    'chat-completions'
  );
  assert.throws(
    () => resolveConfig({ ai: { openaiApi: null } }),
    /ai\.openaiApi must be auto, responses or chat-completions/
  );
  assert.throws(
    () => resolveConfig({ ai: { openaiApi: 'legacy' } }),
    /ai\.openaiApi must be auto, responses or chat-completions/
  );

  const callEndpoint = async ({ baseUrl, openaiApi = 'auto', provider = 'openai' }) => {
    const urls = [];
    const env =
      provider === 'github-models'
        ? { GITHUB_MODELS_TOKEN: 'gh-tok', ...(baseUrl ? { GITHUB_MODELS_BASE_URL: baseUrl } : {}) }
        : { OPENAI_API_KEY: 'sk-test', ...(baseUrl ? { OPENAI_BASE_URL: baseUrl } : {}) };
    const model = createFetchProvider({
      provider,
      env,
      config: resolveConfig({ ai: { openaiApi } }),
      fetchImpl: async url => {
        urls.push(url);
        if (url.endsWith('/responses')) {
          return makeJsonResponse({
            model: 'gpt-4.1-mini',
            status: 'completed',
            output: [
              { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          });
        }
        return makeJsonResponse({
          model: 'gpt-4.1-mini',
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      },
    });
    await model.messages.create({
      model: 'gpt-4.1-mini',
      messages: [{ role: 'user', content: 'hi' }],
    });
    return { url: urls[0], capabilities: model.capabilities };
  };

  // Official api.openai.com routes to /responses in auto mode (including trailing slash and uppercase).
  for (const baseUrl of [
    undefined,
    'https://api.openai.com/v1',
    'https://api.openai.com/v1/',
    'https://API.OPENAI.COM/v1',
  ]) {
    const res = await callEndpoint({ baseUrl, openaiApi: 'auto' });
    assert.match(res.url, /\/responses$/, `expected /responses for ${baseUrl}`);
    assert.equal(res.capabilities.supportsCaching, true);
    assert.equal(res.capabilities.supportsEffort, true);
    assert.equal(res.capabilities.supportsPromptCacheKey, true);
  }

  // Non-official, non-HTTPS, spoofed, custom-port, credentialed, query or hash URLs stay on /chat/completions.
  for (const baseUrl of [
    'https://openrouter.ai/api/v1',
    'http://api.openai.com/v1',
    'https://api.openai.com.example.com/v1',
    'https://api.openai.com:8443/v1',
    'https://user:pass@api.openai.com/v1',
    'https://api.openai.com/v1?x=1',
    'https://api.openai.com/v1#frag',
    'not-a-valid-url',
  ]) {
    const res = await callEndpoint({ baseUrl, openaiApi: 'auto' });
    assert.match(res.url, /\/chat\/completions$/, `expected /chat/completions for ${baseUrl}`);
    assert.equal(res.capabilities.supportsPromptCacheKey, undefined);
  }

  // Explicit overrides force either endpoint.
  const forcedResponses = await callEndpoint({
    baseUrl: 'https://gateway.internal/v1',
    openaiApi: 'responses',
  });
  assert.equal(forcedResponses.url, 'https://gateway.internal/v1/responses');

  const forcedChat = await callEndpoint({
    baseUrl: 'https://api.openai.com/v1',
    openaiApi: 'chat-completions',
  });
  assert.equal(forcedChat.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(forcedChat.capabilities.supportsCaching, false);
  assert.equal(forcedChat.capabilities.supportsEffort, false);

  // github-models always stays on /chat/completions even if openaiApi is responses.
  const ghModels = await callEndpoint({ provider: 'github-models', openaiApi: 'responses' });
  assert.match(ghModels.url, /\/chat\/completions$/);

  // createModel forwards config to createFetchProvider.
  const seenUrls = [];
  const viaCreateModel = await createModel(
    { OPENAI_API_KEY: 'sk-test' },
    async url => {
      seenUrls.push(url);
      return makeJsonResponse({
        model: 'gpt-4.1-mini',
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    },
    resolveConfig({ ai: { provider: 'openai', openaiApi: 'chat-completions' } })
  );
  await viaCreateModel.messages.create({
    model: 'gpt-4.1-mini',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(seenUrls[0], 'https://api.openai.com/v1/chat/completions');
});

test('OpenAI Responses contract for reasoning models (gpt-5 and gpt-5-pro)', async () => {
  const requests = [];
  const model = providers.createOpenAiResponsesModel({
    apiKey: 'sk-secret',
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return makeJsonResponse({
        model: JSON.parse(init.body).model,
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '{"choice":"a"}' }],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 20 },
      });
    },
  });

  // One-shot call with xhigh effort, optional enum schema, and >64 char cacheKey.
  await model.messages.create({
    model: 'gpt-5',
    max_tokens: 4096,
    system: 'Be strict.',
    cacheKey: 'k'.repeat(80),
    output_config: {
      effort: 'xhigh',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            choice: { type: 'string', enum: ['a', 'b'] },
            optionalChoice: { type: 'string', enum: ['x', 'y'] },
          },
          required: ['choice'],
        },
      },
    },
    messages: [{ role: 'user', content: 'Review this' }],
  });

  const req1 = requests[0];
  assert.equal(req1.url, 'https://api.openai.com/v1/responses');
  assert.equal(req1.headers.authorization, 'Bearer sk-secret');
  assert.equal(req1.body.model, 'gpt-5');
  assert.equal(req1.body.instructions, 'Be strict.');
  assert.deepEqual(req1.body.input, [{ role: 'user', content: 'Review this' }]);
  assert.equal(req1.body.store, false);
  assert.equal(req1.body.max_output_tokens, 4096 + 25_000);
  assert.deepEqual(req1.body.reasoning, { effort: 'high' });
  assert.equal(req1.body.include, undefined, 'one-shot call omits reasoning.encrypted_content');
  assert.ok(
    typeof req1.body.prompt_cache_key === 'string' && req1.body.prompt_cache_key.length <= 64
  );
  assert.equal(req1.body.text.format.type, 'json_schema');
  assert.equal(req1.body.text.format.strict, true);
  assert.equal(req1.body.text.format.schema.additionalProperties, false);
  assert.deepEqual(req1.body.text.format.schema.properties.optionalChoice.type, ['string', 'null']);
  assert.deepEqual(req1.body.text.format.schema.properties.optionalChoice.enum, ['x', 'y', null]);

  // Tool call with max effort on gpt-5 includes encrypted reasoning and maps tools with strict: false.
  await model.messages.create({
    model: 'gpt-5',
    max_tokens: 2048,
    tools: [
      {
        name: 'read_file',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
    messages: [{ role: 'user', content: 'Inspect' }],
  });
  const req2 = requests[1];
  assert.deepEqual(req2.body.include, ['reasoning.encrypted_content']);
  assert.deepEqual(req2.body.reasoning, { effort: 'low' });
  assert.equal(req2.body.max_output_tokens, 2048 + 25_000);
  assert.deepEqual(req2.body.tools, [
    {
      type: 'function',
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      strict: false,
    },
  ]);

  // gpt-5-pro always clamps effort to high (including low/medium/omitted).
  await model.messages.create({
    model: 'gpt-5-pro',
    max_tokens: 64_000,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: 'Deep check' }],
  });
  assert.deepEqual(requests[2].body.reasoning, { effort: 'high' });
  assert.equal(requests[2].body.max_output_tokens, 65_536);
});

test('OpenAI Responses SSE streaming handles completed, incomplete, failed, error, and EOF', async () => {
  const seen = [];
  const makeStreamModel = responseFactory =>
    providers.createOpenAiResponsesModel({
      apiKey: 'sk-sse',
      fetchImpl: async (url, init) => {
        seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return responseFactory();
      },
    });

  // response.completed split across chunks.
  const m1 = makeStreamModel(() =>
    makeSseResponse([
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"{\\"ok\\":true}"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5","status":"completed",',
      '"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"{\\"ok\\":true}"}]}],',
      '"usage":{"input_tokens":120,"output_tokens":30,"input_tokens_details":{"cached_tokens":40}}}}\n\n',
    ])
  );
  const completed = await m1.beta.messages
    .stream({ model: 'gpt-5', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] })
    .finalMessage();
  assert.equal(seen[0].body.stream, true);
  assert.equal(seen[0].headers.accept, 'text/event-stream');
  assert.equal(completed.stop_reason, 'end_turn');
  assert.equal(completed.content[0].text, '{"ok":true}');
  assert.equal(completed.usage.input_tokens, 80);
  assert.equal(completed.usage.cache_read_input_tokens, 40);

  // response.incomplete -> stop_reason: 'max_tokens'
  const m2 = makeStreamModel(() =>
    makeSseResponse([
      'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"model":"gpt-5","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[],"usage":{"input_tokens":10,"output_tokens":100}}}\n\n',
    ])
  );
  const incomplete = await m2.beta.messages
    .stream({ model: 'gpt-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })
    .finalMessage();
  assert.equal(incomplete.stop_reason, 'max_tokens');

  // response.failed -> throws
  const m3 = makeStreamModel(() =>
    makeSseResponse([
      'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"message":"server overloaded"}}}\n\n',
    ])
  );
  await assert.rejects(
    () =>
      m3.beta.messages
        .stream({ model: 'gpt-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })
        .finalMessage(),
    /server overloaded/
  );

  // error event -> throws
  const m4 = makeStreamModel(() =>
    makeSseResponse(['event: error\ndata: {"type":"error","message":"rate limited"}\n\n'])
  );
  await assert.rejects(
    () =>
      m4.beta.messages
        .stream({ model: 'gpt-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })
        .finalMessage(),
    /rate limited/
  );

  // EOF without terminal event -> throws
  const m5 = makeStreamModel(() =>
    makeSseResponse([
      'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress"}}\n\n',
    ])
  );
  await assert.rejects(
    () =>
      m5.beta.messages
        .stream({ model: 'gpt-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })
        .finalMessage(),
    /without a terminal response event/
  );
});

test('Non-reasoning OpenAI models omit reasoning/include, cap output at 16384, and strip stale reasoning items', async () => {
  const nonReasoningModels = [
    'gpt-4.1-mini',
    'gpt-4o',
    'gpt-5-chat-latest',
    'o1-mini',
    'o1-preview',
    'gpt-5-search-api',
  ];
  for (const modelId of nonReasoningModels) {
    const bodies = [];
    const model = providers.createOpenAiResponsesModel({
      apiKey: 'sk-test',
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return makeJsonResponse({
          model: modelId,
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { input_tokens: 50, output_tokens: 5 },
        });
      },
    });
    await model.messages.create({
      model: modelId,
      max_tokens: 64_000,
      output_config: { effort: 'high' },
      tools: [
        {
          name: 'list_dir',
          description: 'List dir',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      messages: [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              id: 'rs_stale',
              summary: [],
              encrypted_content: 'enc_stale',
              rawItem: { type: 'reasoning', id: 'rs_stale', summary: [], encrypted_content: 'enc_stale' },
            },
            {
              type: 'tool_use',
              id: 'call_1',
              itemId: 'fc_1',
              name: 'list_dir',
              input: {},
              rawArguments: '{}',
            },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'src/' }] },
      ],
    });
    assert.equal(bodies[0].reasoning, undefined, `${modelId} must omit reasoning`);
    assert.equal(bodies[0].include, undefined, `${modelId} must omit include`);
    assert.equal(bodies[0].max_output_tokens, 16_384, `${modelId} must stay capped at 16384`);
    assert.equal(
      bodies[0].input.some(i => i.type === 'reasoning'),
      false,
      `${modelId} must strip stale reasoning items`
    );
    const fnCall = bodies[0].input.find(i => i.type === 'function_call');
    assert.equal(fnCall.id, undefined, `${modelId} must omit fc id when preceding reasoning was stripped`);
  }
});

test('Multi-step exploreContext replays encrypted reasoning, caps parallel tool calls, and drops fc id after unencrypted reasoning', async () => {
  // 1. Two-step exploration with gpt-5 replays reasoning + function_call + function_call_output with stable prompt_cache_key.
  const calls = [];
  const reasoningRaw = {
    id: 'rs_step1',
    type: 'reasoning',
    summary: [{ type: 'summary_text', text: 'Checking callers' }],
    encrypted_content: 'gAAAAAB_encrypted_blob',
  };
  let turn = 0;
  const model = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      turn++;
      if (turn === 1) {
        return makeJsonResponse({
          model: 'gpt-5',
          status: 'completed',
          output: [
            reasoningRaw,
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_abc',
              name: 'list_dir',
              arguments: '{"path":"src"}',
            },
          ],
          usage: { input_tokens: 1000, output_tokens: 120 },
        });
      }
      return makeJsonResponse({
        model: 'gpt-5',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Found src/lib/providers.mjs' }],
          },
        ],
        usage: {
          input_tokens: 1500,
          output_tokens: 40,
          input_tokens_details: { cached_tokens: 900 },
        },
      });
    },
  });

  const config = resolveConfig({ ai: { fastModel: 'gpt-5', maxToolSteps: 4 } });
  const explored = await exploreContext({
    model,
    prompt: { system: 'sys', user: 'diff here' },
    client: { file: async () => null },
    pr: { number: 29, head: { sha: 'abc' }, base: { sha: 'def' } },
    tracked: ['src/lib/providers.mjs'],
    config,
    tier: 'deep',
    repo: 'centinela-dev/centinela',
  });

  assert.equal(explored.steps, 1);
  assert.equal(explored.context, 'Found src/lib/providers.mjs');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].reasoning, { effort: 'low' });
  assert.deepEqual(calls[0].include, ['reasoning.encrypted_content']);
  assert.equal(calls[0].max_output_tokens, 2048 + 25_000);
  assert.ok(calls[0].prompt_cache_key?.startsWith('centinela:'));
  assert.equal(calls[1].prompt_cache_key, calls[0].prompt_cache_key);
  assert.deepEqual(calls[1].input[1], reasoningRaw);
  assert.deepEqual(calls[1].input[2], {
    id: 'fc_1',
    type: 'function_call',
    call_id: 'call_abc',
    name: 'list_dir',
    arguments: '{"path":"src"}',
  });
  assert.equal(calls[1].input[3].type, 'function_call_output');
  assert.equal(calls[1].input[3].call_id, 'call_abc');
  assert.equal(explored.usages[1].cacheRead, 900);
  assert.equal(explored.usages[1].input, 600);

  // 2. Five parallel tool calls in one step: first 4 execute, 5th gets synthetic tool_result.
  const parallelCalls = [];
  let pTurn = 0;
  const parallelModel = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    fetchImpl: async (_url, init) => {
      parallelCalls.push(JSON.parse(init.body));
      pTurn++;
      if (pTurn === 1) {
        return makeJsonResponse({
          model: 'gpt-5',
          status: 'completed',
          output: [1, 2, 3, 4, 5].map(n => ({
            id: `fc_${n}`,
            type: 'function_call',
            call_id: `call_${n}`,
            name: 'list_dir',
            arguments: '{"path":"src"}',
          })),
          usage: { input_tokens: 100, output_tokens: 50 },
        });
      }
      return makeJsonResponse({
        model: 'gpt-5',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
        usage: { input_tokens: 200, output_tokens: 10 },
      });
    },
  });
  const res5 = await exploreContext({
    model: parallelModel,
    prompt: { system: 'sys', user: 'diff' },
    client: { file: async () => null },
    pr: { number: 30, head: { sha: 'a' }, base: { sha: 'b' } },
    tracked: ['src/a.mjs'],
    config,
    tier: 'deep',
    repo: 'centinela-dev/centinela',
  });
  assert.equal(res5.steps, 4);
  const outputs = parallelCalls[1].input.filter(i => i.type === 'function_call_output');
  assert.equal(outputs.length, 5);
  assert.deepEqual(
    outputs.map(o => o.call_id),
    ['call_1', 'call_2', 'call_3', 'call_4', 'call_5']
  );
  assert.equal(outputs[4].output, 'Skipped: per-step tool limit reached');

  // 3. Dropped unencrypted reasoning item omits id from subsequent function_call.
  const unencBodies = [];
  let uTurn = 0;
  const unencModel = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    fetchImpl: async (_url, init) => {
      unencBodies.push(JSON.parse(init.body));
      uTurn++;
      if (uTurn === 1) {
        return makeJsonResponse({
          model: 'gpt-5',
          status: 'completed',
          output: [
            { id: 'rs_unenc', type: 'reasoning', summary: [] },
            {
              id: 'fc_drop_id',
              type: 'function_call',
              call_id: 'call_u1',
              name: 'list_dir',
              arguments: '{}',
            },
          ],
          usage: { input_tokens: 100, output_tokens: 20 },
        });
      }
      return makeJsonResponse({
        model: 'gpt-5',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
        usage: { input_tokens: 150, output_tokens: 10 },
      });
    },
  });
  await exploreContext({
    model: unencModel,
    prompt: { system: 'sys', user: 'diff' },
    client: { file: async () => null },
    pr: { number: 31, head: { sha: 'a' }, base: { sha: 'b' } },
    tracked: ['src/a.mjs'],
    config,
    tier: 'deep',
    repo: 'centinela-dev/centinela',
  });
  assert.equal(unencBodies[1].input.some(i => i.type === 'reasoning'), false);
  const replayedCall = unencBodies[1].input.find(i => i.type === 'function_call');
  assert.equal(replayedCall.id, undefined);
  assert.equal(replayedCall.call_id, 'call_u1');
});

test('Multi-part output_text, phase preservation, response statuses, missing call_id, and cache_write telemetry', async () => {
  // 1. Two-part output_text joins into one text block and replays rawItem once without duplication.
  const multiPartMsg = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [
      { type: 'output_text', text: '{"summary":"part1 ' },
      { type: 'output_text', text: 'part2","findings":[]}' },
    ],
  };
  const replayBodies = [];
  const model = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    fetchImpl: async (_url, init) => {
      replayBodies.push(JSON.parse(init.body));
      return makeJsonResponse({
        model: 'gpt-5.6',
        status: 'completed',
        output: [multiPartMsg],
        usage: {
          input_tokens: 1000,
          output_tokens: 50,
          input_tokens_details: { cached_tokens: 300, cache_write_tokens: 250 },
        },
      });
    },
  });
  const r1 = await model.messages.create({
    model: 'gpt-5.6',
    messages: [{ role: 'user', content: 'go' }],
  });
  assert.equal(r1.content.length, 1);
  assert.equal(r1.content[0].type, 'text');
  assert.equal(r1.content[0].text, '{"summary":"part1 part2","findings":[]}');
  assert.equal(r1.usage.cache_read_input_tokens, 300);
  assert.equal(r1.usage.cache_creation_input_tokens, 250);
  assert.equal(r1.usage.input_tokens, 450);

  // Replay r1.content and verify multiPartMsg appears once verbatim.
  await model.messages.create({
    model: 'gpt-5.6',
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: r1.content },
      { role: 'user', content: 'follow up' },
    ],
  });
  const replayedMsgs = replayBodies[1].input.filter(i => i.type === 'message');
  assert.equal(replayedMsgs.length, 1);
  assert.deepEqual(replayedMsgs[0], multiPartMsg);

  // 2. commentary + final_answer: only final_answer exposed as text; both replay verbatim with phase.
  const commentaryMsg = {
    id: 'msg_c',
    type: 'message',
    role: 'assistant',
    phase: 'commentary',
    content: [{ type: 'output_text', text: 'Let me think about this PR...' }],
  };
  const finalMsg = {
    id: 'msg_f',
    type: 'message',
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'output_text', text: '{"summary":"Clean","findings":[]}' }],
  };
  const phaseBodies = [];
  const phaseModel = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    fetchImpl: async (_url, init) => {
      phaseBodies.push(JSON.parse(init.body));
      return makeJsonResponse({
        model: 'gpt-5',
        status: 'completed',
        output: [commentaryMsg, finalMsg],
        usage: { input_tokens: 100, output_tokens: 20 },
      });
    },
  });
  const pr = { number: 7, title: 'test', body: '', head: { sha: 'a' }, base: { sha: 'b' } };
  const prompt = buildPrompt({
    pr,
    files: [],
    contents: new Map(),
    related: new Map(),
    stack: [],
    config: resolveConfig({}),
  });
  const outcome = await askClaude({
    model: phaseModel,
    prompt,
    config: resolveConfig({ ai: { model: 'gpt-5' } }),
    tier: 'deep',
    repo: 'acme/repo',
    pr,
  });
  assert.deepEqual(outcome.result, { summary: 'Clean', findings: [] });
  assert.ok(phaseBodies[0].prompt_cache_key?.startsWith('centinela:'));

  const phaseDirect = await phaseModel.messages.create({
    model: 'gpt-5',
    messages: [{ role: 'user', content: 'hi' }],
  });
  await phaseModel.messages.create({
    model: 'gpt-5',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: phaseDirect.content },
      { role: 'user', content: 'next' },
    ],
  });
  assert.deepEqual(phaseBodies[2].input.slice(1, 3), [commentaryMsg, finalMsg]);

  // 3. Response statuses & strict precedence + missing call_id.
  const parseWith = async payload => {
    const m = providers.createOpenAiResponsesModel({
      apiKey: 'sk-test',
      fetchImpl: async () => makeJsonResponse(payload),
    });
    return m.messages.create({ model: 'gpt-5', messages: [{ role: 'user', content: 'x' }] });
  };

  // incomplete with function_call still reports max_tokens (never executes partial tool calls).
  const incTool = await parseWith({
    model: 'gpt-5',
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":' }],
    usage: { input_tokens: 10, output_tokens: 100 },
  });
  assert.equal(incTool.stop_reason, 'max_tokens');

  const incUnknown = await parseWith({
    model: 'gpt-5',
    status: 'incomplete',
    incomplete_details: { reason: 'other' },
    output: [{ type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{}' }],
    usage: { input_tokens: 10, output_tokens: 10 },
  });
  assert.equal(incUnknown.stop_reason, 'max_tokens');

  const incFilter = await parseWith({
    model: 'gpt-5',
    status: 'incomplete',
    incomplete_details: { reason: 'content_filter' },
    output: [],
    usage: { input_tokens: 10, output_tokens: 0 },
  });
  assert.equal(incFilter.stop_reason, 'refusal');

  const refusalPart = await parseWith({
    model: 'gpt-5',
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'nope' }] }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  assert.equal(refusalPart.stop_reason, 'refusal');

  for (const badStatus of ['failed', 'cancelled', 'in_progress', 'queued']) {
    await assert.rejects(
      () => parseWith({ model: 'gpt-5', status: badStatus, error: { message: 'boom' }, output: [] }),
      new RegExp(`status ${badStatus}`)
    );
  }

  await assert.rejects(
    () =>
      parseWith({
        model: 'gpt-5',
        status: 'completed',
        output: [{ id: 'fc_only', type: 'function_call', name: 'list_dir', arguments: '{}' }],
      }),
    /call_id/
  );
});

test('All 7 exported JSON schemas pass sanitizeOpenAiStrictSchema and createOpenAiResponsesModel', async () => {
  const schemas = [
    ['FINDINGS_SCHEMA', FINDINGS_SCHEMA],
    ['VERIFIER_SCHEMA', VERIFIER_SCHEMA],
    ['ISSUE_TRIAGE_SCHEMA', ISSUE_TRIAGE_SCHEMA],
    ['THREAD_REPLY_SCHEMA', THREAD_REPLY_SCHEMA],
    ['THREAD_PROGRESS_SCHEMA', THREAD_PROGRESS_SCHEMA],
    ['DISTILL_SCHEMA', DISTILL_SCHEMA],
    ['REGRESSION_DISTILL_SCHEMA', REGRESSION_DISTILL_SCHEMA],
  ];

  const assertStrict = (node, label) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object' && node.properties) {
      assert.equal(node.additionalProperties, false, `${label} must set additionalProperties: false`);
      assert.deepEqual(
        [...(node.required ?? [])].sort(),
        Object.keys(node.properties).sort(),
        `${label} must require every property`
      );
      for (const [k, v] of Object.entries(node.properties)) {
        if (Array.isArray(v?.type) && v.type.includes('null') && Array.isArray(v.enum)) {
          assert.ok(v.enum.includes(null), `${label}.${k} nullable enum must include null`);
        }
        assertStrict(v, `${label}.${k}`);
      }
    } else if (node.items) {
      assertStrict(node.items, `${label}[]`);
    }
  };

  for (const [name, schema] of schemas) {
    let sentFormat = null;
    const model = providers.createOpenAiResponsesModel({
      apiKey: 'sk-test',
      fetchImpl: async (_url, init) => {
        sentFormat = JSON.parse(init.body).text?.format;
        return makeJsonResponse({
          model: 'gpt-5',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{}' }] }],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
    });
    await model.messages.create({
      model: 'gpt-5',
      output_config: { format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content: 'test' }],
    });
    assert.equal(sentFormat?.type, 'json_schema', `${name} format type`);
    assert.equal(sentFormat?.strict, true, `${name} strict`);
    assertStrict(sentFormat.schema, name);
    assertStrict(sanitizeOpenAiStrictSchema(schema), `${name}:direct`);
  }
});

test('Anthropic never receives cacheKey and Responses omits prompt_cache_key when promptCaching is false or repo is missing', async () => {
  // 1. Anthropic fetch adapter strips cacheKey defensively.
  const anthropicBodies = [];
  const anthropic = createAnthropicFetchModel({
    apiKey: 'sk-ant',
    fetchImpl: async (_url, init) => {
      anthropicBodies.push(JSON.parse(init.body));
      return makeJsonResponse({
        model: 'claude-sonnet-5-5',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    },
  });
  await anthropic.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 100,
    cacheKey: 'should-be-stripped',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal('cacheKey' in anthropicBodies[0], false);

  // 2. exploreContext / askClaude / verifyFindings never pass cacheKey to Anthropic models.
  const receivedKeys = [];
  const spyAnthropic = {
    provider: 'anthropic-wif',
    capabilities: providerCapabilities('anthropic-wif'),
    messages: {
      create: async params => {
        receivedKeys.push('cacheKey' in params);
        return {
          model: params.model,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"decisions":[]}' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    },
    beta: {
      messages: {
        stream: params => {
          receivedKeys.push('cacheKey' in params);
          return {
            finalMessage: async () => ({
              model: params.model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
          };
        },
      },
    },
  };
  const cfg = resolveConfig({});
  const pr = { number: 12, title: 'x', body: '', head: { sha: 'a' }, base: { sha: 'b' } };
  const prompt = buildPrompt({
    pr,
    files: [],
    contents: new Map(),
    related: new Map(),
    stack: [],
    config: cfg,
  });
  await exploreContext({ model: spyAnthropic, prompt, client: { file: async () => null }, pr, config: cfg, repo: 'acme/repo' });
  await askClaude({ model: spyAnthropic, prompt, config: cfg, repo: 'acme/repo', pr });
  await verifyFindings({
    model: spyAnthropic,
    prompt,
    findings: [{ file: 'a.js', line: 1, category: 'correctness', severity: 'maintainer', title: 't', detail: 'd' }],
    config: cfg,
    repo: 'acme/repo',
    pr,
  });
  assert.deepEqual(receivedKeys, [false, false, false]);

  // 3. Responses omits prompt_cache_key when promptCaching: false or repo is missing.
  const oaBodies = [];
  const oaModel = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    fetchImpl: async (_url, init) => {
      oaBodies.push(JSON.parse(init.body));
      return makeJsonResponse({
        model: 'gpt-5',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"summary":"ok","findings":[]}' }] }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    },
  });
  await askClaude({
    model: oaModel,
    prompt,
    config: resolveConfig({ ai: { model: 'gpt-5', promptCaching: false } }),
    repo: 'acme/repo',
    pr,
  });
  await askClaude({
    model: oaModel,
    prompt,
    config: resolveConfig({ ai: { model: 'gpt-5', promptCaching: true } }),
    repo: null,
    pr,
  });
  assert.equal(oaBodies[0].prompt_cache_key, undefined);
  assert.equal(oaBodies[1].prompt_cache_key, undefined);
  assert.equal(providers.buildPromptCacheKey({ repo: '' }), null);
  assert.equal(providers.buildPromptCacheKey({ repo: null, prNumber: 5 }), null);
});

test('Cost estimator & review cap parity across Chat Completions, custom gateway, gpt-5 Responses, and gpt-5.6 surcharge', () => {
  // 1. Chat Completions stays at 16,384 output tokens.
  const chatEst = estimateMaxReviewCostUsd({
    promptTokens: 20_000,
    config: resolveConfig({ ai: { model: 'gpt-5', openaiApi: 'chat-completions', agentic: false, verify: false } }),
    provider: 'openai',
  });
  assert.equal(chatEst, estimateCostUsd({ model: 'gpt-5', usage: { input: 20_000, output: 16_384 } }).usd);

  // 2. auto + custom gateway capabilities (no supportsPromptCacheKey) stays at 16,384 output tokens.
  const gatewayCaps = providerCapabilities('openai');
  const gatewayCap = applyReviewCostCap({
    promptTokens: 20_000,
    config: resolveConfig({
      ai: { model: 'gpt-5', fastModel: 'gpt-4.1-mini', openaiApi: 'auto', agentic: false, verify: false, maxCostUsdPerReview: 0.25 },
    }),
    provider: 'openai',
    capabilities: gatewayCaps,
    tier: 'deep',
  });
  assert.equal(gatewayCap.initialEstimateUsd, chatEst);
  assert.equal(gatewayCap.downgraded, false, 'custom gateway must not be falsely downgraded by Responses 65k cap');

  // 3. gpt-5 Responses uses 65,536 output tokens and no 1.25x cache-write surcharge.
  const responsesCaps = {
    ...providerCapabilities('openai'),
    supportsCaching: true,
    supportsEffort: true,
    supportsPromptCacheKey: true,
  };
  const gpt5Resp = estimateMaxReviewCostUsd({
    promptTokens: 20_000,
    config: resolveConfig({ ai: { model: 'gpt-5', openaiApi: 'auto', agentic: false, verify: false } }),
    provider: 'openai',
    capabilities: responsesCaps,
  });
  assert.equal(
    gpt5Resp,
    estimateCostUsd({ model: 'gpt-5', usage: { input: 20_000, output: 65_536 } }).usd
  );

  // 4. gpt-5 explorer stepGrowth includes reasoning reserve (+25,000) in step output.
  const gpt5Explore = estimateMaxReviewCostUsd({
    promptTokens: 20_000,
    config: resolveConfig({
      ai: { model: 'gpt-5', fastModel: 'gpt-5', maxToolSteps: 2, agentic: true, verify: false },
    }),
    provider: 'openai',
    capabilities: responsesCaps,
  });
  const exploreOut = 2_048 + 25_000;
  const stepGrowth = Math.ceil((4 * 14_000) / 2.3) + exploreOut;
  const expectedExplore =
    estimateCostUsd({ model: 'gpt-5', provider: 'openai', usage: { input: 20_000, output: exploreOut } }).usd +
    estimateCostUsd({
      model: 'gpt-5',
      provider: 'openai',
      usage: { cacheRead: 20_000, input: stepGrowth, output: exploreOut },
    }).usd +
    estimateCostUsd({
      model: 'gpt-5',
      provider: 'openai',
      usage: { input: 20_000 + Math.ceil(16_000 / 2.3), output: 65_536 },
    }).usd;
  assert.equal(gpt5Explore, Number(expectedExplore.toFixed(6)));

  // 5. gpt-5.6 Responses prices full inputs as 1.25x cacheWrite even when promptCaching is false.
  for (const promptCaching of [true, false]) {
    const gpt56 = estimateMaxReviewCostUsd({
      promptTokens: 20_000,
      config: resolveConfig({
        ai: {
          model: 'gpt-5.6',
          fastModel: 'gpt-5.6',
          verifierModel: 'gpt-5.6',
          openaiApi: 'responses',
          promptCaching,
          agentic: false,
          verify: false,
        },
      }),
      provider: 'openai',
      capabilities: responsesCaps,
    });
    assert.equal(
      gpt56,
      estimateCostUsd({ model: 'gpt-5.6', provider: 'openai', usage: { cacheWrite: 20_000, output: 65_536 } }).usd
    );
  }
});

test('runAiSuite forwards config and aggregates cacheReadTokens and cacheWriteTokens', async () => {
  const seenModels = [];
  const fakeModel = {
    provider: 'openai',
    capabilities: {
      ...providerCapabilities('openai'),
      supportsCaching: true,
      supportsEffort: true,
      supportsPromptCacheKey: true,
    },
    beta: {
      messages: {
        stream: params => {
          seenModels.push({ model: params.model, cacheKey: params.cacheKey });
          return {
            finalMessage: async () => ({
              model: params.model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }],
              usage: {
                input_tokens: 100,
                output_tokens: 20,
                cache_read_input_tokens: 60,
                cache_creation_input_tokens: 15,
              },
            }),
          };
        },
      },
    },
  };
  const cfg = resolveConfig({ ai: { fastModel: 'gpt-5', openaiApi: 'responses' } });
  const summary = await runAiSuite({ model: fakeModel, config: cfg });
  assert.ok(seenModels.length > 0);
  assert.equal(seenModels[0].model, 'gpt-5');
  assert.ok(seenModels[0].cacheKey?.startsWith('centinela:'));
  assert.equal(summary.cacheReadTokens, 60 * summary.results.length);
  assert.equal(summary.cacheWriteTokens, 15 * summary.results.length);
});

test('Dropped reasoning strips id from responses_item and text rawItem on unencrypted and cross-model replay', async () => {
  const commentaryRaw = {
    id: 'msg_commentary_1',
    type: 'message',
    role: 'assistant',
    phase: 'commentary',
    content: [{ type: 'output_text', text: 'Checking files...' }],
  };
  const finalRaw = {
    id: 'msg_final_1',
    type: 'message',
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'output_text', text: 'Let me inspect src/a.mjs.' }],
  };

  // 1a. Unencrypted reasoning dropped on gpt-5 strips id from responses_item, text, and function_call.
  const sentBodies = [];
  const model = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    fetchImpl: async (_url, init) => {
      sentBodies.push(JSON.parse(init.body));
      return makeJsonResponse({
        model: JSON.parse(init.body).model,
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    },
  });

  await model.messages.create({
    model: 'gpt-5',
    messages: [
      { role: 'user', content: 'start' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', id: 'rs_unenc', summary: [], encrypted_content: null },
          { type: 'responses_item', rawItem: commentaryRaw },
          { type: 'text', text: 'Let me inspect src/a.mjs.', rawItem: finalRaw },
          { type: 'tool_use', id: 'call_1', itemId: 'fc_1', name: 'list_dir', input: {}, rawArguments: '{}' },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'a.mjs' }] },
    ],
  });

  const replayedUnenc = sentBodies[0].input;
  const msgsUnenc = replayedUnenc.filter(i => i.type === 'message');
  assert.equal(msgsUnenc.length, 2);
  assert.equal(msgsUnenc[0].id, undefined, 'commentary rawItem must strip id when reasoning dropped');
  assert.equal(msgsUnenc[0].phase, 'commentary');
  assert.deepEqual(msgsUnenc[0].content, commentaryRaw.content);
  assert.equal(msgsUnenc[1].id, undefined, 'text rawItem must strip id when reasoning dropped');
  assert.equal(msgsUnenc[1].phase, 'final_answer');
  assert.deepEqual(msgsUnenc[1].content, finalRaw.content);
  assert.equal(replayedUnenc.find(i => i.type === 'function_call').id, undefined);
  // Original rawItem objects must not be mutated.
  assert.equal(commentaryRaw.id, 'msg_commentary_1');
  assert.equal(finalRaw.id, 'msg_final_1');

  // 1b. Cross-model replay onto non-reasoning gpt-4.1-mini strips id even when reasoning had encrypted_content.
  await model.messages.create({
    model: 'gpt-4.1-mini',
    messages: [
      { role: 'user', content: 'start' },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            id: 'rs_enc',
            summary: [],
            encrypted_content: 'enc_blob',
            rawItem: { type: 'reasoning', id: 'rs_enc', summary: [], encrypted_content: 'enc_blob' },
          },
          { type: 'responses_item', rawItem: commentaryRaw },
          { type: 'text', text: 'Let me inspect src/a.mjs.', rawItem: finalRaw },
          { type: 'tool_use', id: 'call_2', itemId: 'fc_2', name: 'list_dir', input: {}, rawArguments: '{}' },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_2', content: 'a.mjs' }] },
    ],
  });

  const replayedCross = sentBodies[1].input;
  assert.equal(replayedCross.some(i => i.type === 'reasoning'), false);
  const msgsCross = replayedCross.filter(i => i.type === 'message');
  assert.equal(msgsCross.length, 2);
  assert.equal(msgsCross[0].id, undefined);
  assert.equal(msgsCross[0].phase, 'commentary');
  assert.equal(msgsCross[1].id, undefined);
  assert.equal(msgsCross[1].phase, 'final_answer');
  assert.equal(replayedCross.find(i => i.type === 'function_call').id, undefined);
});

test('estimateMaxReviewCostUsd gates gpt-5.6 explorer cacheRead on promptCaching', () => {
  const responsesCaps = {
    ...providerCapabilities('openai'),
    supportsCaching: true,
    supportsEffort: true,
    supportsPromptCacheKey: true,
  };
  const baseCfg = {
    maxToolSteps: 2,
    agentic: true,
    verify: false,
    openaiApi: 'responses',
  };

  // With promptCaching: false, gpt-5.6 bills full accumulated input as cacheWrite (1.25x) on step > 0.
  const gpt56NoCache = estimateMaxReviewCostUsd({
    promptTokens: 20_000,
    config: resolveConfig({ ai: { ...baseCfg, model: 'gpt-5.6', fastModel: 'gpt-5.6', promptCaching: false } }),
    provider: 'openai',
    capabilities: responsesCaps,
  });
  const gpt5NoCache = estimateMaxReviewCostUsd({
    promptTokens: 20_000,
    config: resolveConfig({ ai: { ...baseCfg, model: 'gpt-5', fastModel: 'gpt-5', promptCaching: false } }),
    provider: 'openai',
    capabilities: responsesCaps,
  });

  const exploreOut = 2_048 + 25_000;
  const stepGrowth = Math.ceil((4 * 14_000) / 2.3) + exploreOut;
  const expectedNoCache =
    estimateCostUsd({ model: 'gpt-5.6', provider: 'openai', usage: { cacheWrite: 20_000, output: exploreOut } }).usd +
    estimateCostUsd({
      model: 'gpt-5.6',
      provider: 'openai',
      usage: { cacheWrite: 20_000 + stepGrowth, output: exploreOut },
    }).usd +
    estimateCostUsd({
      model: 'gpt-5.6',
      provider: 'openai',
      usage: { cacheWrite: 20_000 + Math.ceil(16_000 / 2.3), output: 65_536 },
    }).usd;

  assert.equal(gpt56NoCache, Number(expectedNoCache.toFixed(6)));
  assert.ok(
    gpt56NoCache > gpt5NoCache,
    `gpt-5.6 without caching (${gpt56NoCache}) must not estimate lower than gpt-5 (${gpt5NoCache})`
  );

  // With promptCaching: true, gpt-5.6 still gets cacheRead on baseInput for step > 0.
  const gpt56WithCache = estimateMaxReviewCostUsd({
    promptTokens: 20_000,
    config: resolveConfig({ ai: { ...baseCfg, model: 'gpt-5.6', fastModel: 'gpt-5.6', promptCaching: true } }),
    provider: 'openai',
    capabilities: responsesCaps,
  });
  const expectedWithCache =
    estimateCostUsd({ model: 'gpt-5.6', provider: 'openai', usage: { cacheWrite: 20_000, output: exploreOut } }).usd +
    estimateCostUsd({
      model: 'gpt-5.6',
      provider: 'openai',
      usage: { cacheRead: 20_000, cacheWrite: stepGrowth, output: exploreOut },
    }).usd +
    estimateCostUsd({
      model: 'gpt-5.6',
      provider: 'openai',
      usage: { cacheWrite: 20_000 + Math.ceil(16_000 / 2.3), output: 65_536 },
    }).usd;
  assert.equal(gpt56WithCache, Number(expectedWithCache.toFixed(6)));
  assert.ok(gpt56NoCache > gpt56WithCache);

  // applyReviewCostCap reflects the higher no-cache worst-case cost for gpt-5.6.
  const midCap = (gpt56WithCache + gpt56NoCache) / 2;
  const capped = applyReviewCostCap({
    promptTokens: 20_000,
    config: resolveConfig({
      ai: {
        ...baseCfg,
        model: 'gpt-5.6',
        fastModel: 'gpt-5.6',
        promptCaching: false,
        maxCostUsdPerReview: midCap,
      },
    }),
    provider: 'openai',
    capabilities: responsesCaps,
    tier: 'deep',
    agentic: true,
  });
  assert.equal(capped.initialEstimateUsd, gpt56NoCache);
  assert.equal(capped.downgraded, true);
});

test('createOpenAiResponsesModel trims whitespace-padded baseUrl', async () => {
  const seenUrls = [];
  const fetchImpl = async url => {
    seenUrls.push(url);
    return makeJsonResponse({
      model: 'gpt-4.1-mini',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 5, output_tokens: 2 },
    });
  };

  const viaFactory = createFetchProvider({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: '  https://api.openai.com/v1/  ' },
    config: resolveConfig({ ai: { openaiApi: 'auto' } }),
    fetchImpl,
  });
  await viaFactory.messages.create({
    model: 'gpt-4.1-mini',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(seenUrls[0], 'https://api.openai.com/v1/responses');

  const direct = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    baseUrl: '  https://gateway.internal/v1///  ',
    fetchImpl,
  });
  await direct.messages.create({
    model: 'gpt-4.1-mini',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(seenUrls[1], 'https://gateway.internal/v1/responses');
});

test('parseOpenAiResponsesSse enforces byte, buffer, event caps and truncates error excerpts', async () => {
  const encoder = new TextEncoder();

  // 4a. Rejects early and cancels + releases lock when stream exceeds maxTotalBytes.
  let bytesCancelCount = 0;
  let bytesReleaseCount = 0;
  let bytesReads = 0;
  const hugeBytesResp = {
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          async read() {
            if (bytesReads >= 50) return { value: undefined, done: true };
            bytesReads++;
            return { value: encoder.encode('x'.repeat(100)), done: false };
          },
          async cancel() {
            bytesCancelCount++;
          },
          releaseLock() {
            bytesReleaseCount++;
          },
        };
      },
    },
  };
  await assert.rejects(
    () => providers.parseOpenAiResponsesSse(hugeBytesResp, { maxTotalBytes: 250 }),
    /max byte|byte limit|exceeded/i
  );
  assert.equal(bytesReads, 3);
  assert.equal(bytesCancelCount, 1);
  assert.equal(bytesReleaseCount, 1);

  // 4b. Rejects early when buffer without delimiter exceeds maxBufferChars.
  let bufCancelCount = 0;
  let bufReleaseCount = 0;
  let bufReads = 0;
  const hugeBufResp = {
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          async read() {
            if (bufReads >= 50) return { value: undefined, done: true };
            bufReads++;
            return { value: encoder.encode('a'.repeat(80)), done: false };
          },
          async cancel() {
            bufCancelCount++;
          },
          releaseLock() {
            bufReleaseCount++;
          },
        };
      },
    },
  };
  await assert.rejects(
    () => providers.parseOpenAiResponsesSse(hugeBufResp, { maxTotalBytes: 10_000, maxBufferChars: 200 }),
    /buffer/i
  );
  assert.equal(bufReads, 3);
  assert.equal(bufCancelCount, 1);
  assert.equal(bufReleaseCount, 1);

  // 4c. Rejects early when event count exceeds maxEvents.
  let evtCancelCount = 0;
  let evtReleaseCount = 0;
  let evtReads = 0;
  const manyEventsResp = {
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          async read() {
            if (evtReads >= 50) return { value: undefined, done: true };
            evtReads++;
            return { value: encoder.encode('data: {"type":"ping"}\n\n'.repeat(10)), done: false };
          },
          async cancel() {
            evtCancelCount++;
          },
          releaseLock() {
            evtReleaseCount++;
          },
        };
      },
    },
  };
  await assert.rejects(
    () => providers.parseOpenAiResponsesSse(manyEventsResp, { maxEvents: 15 }),
    /event limit/i
  );
  assert.equal(evtCancelCount, 1);
  assert.equal(evtReleaseCount, 1);

  // 4d. Error payload excerpt is truncated (<= 300 chars of excerpt), including raw payload fallback.
  const hugeMsg = 'E'.repeat(2000);
  const errResp = makeSseResponse([
    `event: error\ndata: {"type":"error","message":"${hugeMsg}"}\n\n`,
  ]);
  await assert.rejects(
    () => providers.parseOpenAiResponsesSse(errResp),
    err => {
      assert.match(err.message, /centinela: openai stream error:/);
      assert.ok(err.message.length < 400, `error message too long: ${err.message.length}`);
      return true;
    }
  );
  const rawFallbackErrResp = makeSseResponse([
    `event: error\ndata: {"type":"error","details":"${hugeMsg}"}\n\n`,
  ]);
  await assert.rejects(
    () => providers.parseOpenAiResponsesSse(rawFallbackErrResp),
    err => {
      assert.match(err.message, /centinela: openai stream error:/);
      assert.ok(err.message.length < 400, `fallback error message too long: ${err.message.length}`);
      return true;
    }
  );
});

test('parseOpenAiResponsesSse exits early, enforces idle timeout without unhandled rejections, and handles CRLF and UTF-8 chunk splits', async () => {
  const encoder = new TextEncoder();

  // 5a. Stream that emits response.completed and never closes returns immediately, cancels, and releases lock.
  const order = [];
  let hangReads = 0;
  const completedPayload = JSON.stringify({
    type: 'response.completed',
    response: {
      model: 'gpt-5',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  });
  const neverClosingResp = {
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          async read() {
            hangReads++;
            if (hangReads === 1) {
              return { value: encoder.encode(`event: response.completed\ndata: ${completedPayload}\n\n`), done: false };
            }
            return new Promise(() => {});
          },
          async cancel() {
            order.push('cancel');
          },
          releaseLock() {
            order.push('releaseLock');
          },
        };
      },
    },
  };
  const parsed = await providers.parseOpenAiResponsesSse(neverClosingResp, { readTimeoutMs: 500 });
  assert.equal(parsed.content[0].text, 'done');
  assert.equal(hangReads, 1, 'must not call read() again after terminal response.completed');
  assert.deepEqual(order, ['cancel', 'releaseLock']);

  // 5b. Stream that emits [DONE] without terminal response exits promptly and cancels.
  let doneCancel = 0;
  let doneRelease = 0;
  let doneReads = 0;
  const doneOnlyResp = {
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          async read() {
            doneReads++;
            if (doneReads === 1) return { value: encoder.encode('data: [DONE]\n\n'), done: false };
            return new Promise(() => {});
          },
          async cancel() {
            doneCancel++;
          },
          releaseLock() {
            doneRelease++;
          },
        };
      },
    },
  };
  await assert.rejects(
    () => providers.parseOpenAiResponsesSse(doneOnlyResp, { readTimeoutMs: 500 }),
    /without a terminal response event/
  );
  assert.equal(doneReads, 1);
  assert.equal(doneCancel, 1);
  assert.equal(doneRelease, 1);

  // 5c. Stalled read rejects on readTimeoutMs, cancels + releases lock, and produces zero unhandled rejections
  // even when the abandoned read() rejects after timeout.
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let rejectPendingRead;
    let timeoutCancel = 0;
    let timeoutRelease = 0;
    const stalledResp = {
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: {
        getReader() {
          return {
            read() {
              return new Promise((_resolve, reject) => {
                rejectPendingRead = reject;
              });
            },
            async cancel() {
              timeoutCancel++;
              rejectPendingRead?.(new Error('stream cancelled after timeout'));
            },
            releaseLock() {
              timeoutRelease++;
            },
          };
        },
      },
    };
    await assert.rejects(
      () => providers.parseOpenAiResponsesSse(stalledResp, { readTimeoutMs: 25 }),
      /idle timeout/i
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(timeoutCancel, 1);
    assert.equal(timeoutRelease, 1);
    assert.deepEqual(unhandled, []);

    // Also verify with a real Web ReadableStream (checks real WHATWG cancel + releaseLock behavior).
    let realCancelled = false;
    const realStream = new ReadableStream({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        realCancelled = true;
      },
    });
    const realResp = new Response(realStream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    await assert.rejects(
      () => providers.parseOpenAiResponsesSse(realResp, { readTimeoutMs: 25 }),
      /idle timeout/i
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(realCancelled, true);
    assert.equal(realStream.locked, false, 'ReadableStream lock must be released in finally');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // 5d. CRLF \r\n\r\n split across chunk boundaries and multi-byte UTF-8 split across Uint8Array chunks.
  const utf8Text = 'café 🚀 日本語';
  const utf8Completed = JSON.stringify({
    type: 'response.completed',
    response: {
      model: 'gpt-5',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: utf8Text }] }],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  });
  const fullBytes = encoder.encode(
    `event: response.created\r\ndata: {"type":"response.created"}\r\n\r\n` +
      `event: response.completed\r\ndata: ${utf8Completed}\r\n\r\n`
  );
  // Feed 1 byte at a time so every CRLF sequence and every multibyte UTF-8 codepoint is split across chunks.
  let byteIdx = 0;
  const oneByteStream = new ReadableStream({
    pull(controller) {
      if (byteIdx >= fullBytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(fullBytes.subarray(byteIdx, byteIdx + 1));
      byteIdx++;
    },
  });
  const crlfParsed = await providers.parseOpenAiResponsesSse(
    new Response(oneByteStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  );
  assert.equal(crlfParsed.content[0].text, utf8Text);
  assert.equal(oneByteStream.locked, false);
});

test('parseOpenAiResponsesSse ignores data: null and non-object JSON payloads', async () => {
  const completed = JSON.stringify({
    type: 'response.completed',
    response: {
      model: 'gpt-5',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'recovered' }] }],
      usage: { input_tokens: 10, output_tokens: 3 },
    },
  });
  const resp = makeSseResponse([
    'data: null\n\n',
    'data: 123\n\n',
    'data: "plain string"\n\n',
    `event: response.completed\ndata: ${completed}\n\n`,
  ]);
  const res = await providers.parseOpenAiResponsesSse(resp);
  assert.equal(res.content[0].text, 'recovered');
});

test('parseOpenAiResponsesPayload guards non-array message.content and non-object function_call arguments', async () => {
  // 7a. Non-iterable / non-array item.content does not throw TypeError.
  const badContent = providers.parseOpenAiResponsesPayload({
    model: 'gpt-5',
    status: 'completed',
    output: [
      { type: 'message', role: 'assistant', content: {} },
      { type: 'message', role: 'assistant', content: 123 },
      { type: 'message', role: 'assistant', content: 'not-an-array' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'still ok' }] },
    ],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  assert.equal(badContent.content.length, 1);
  assert.equal(badContent.content[0].text, 'still ok');

  // 7b. Non-plain-object function_call arguments normalize to {} and execute cleanly in executeReadOnlyTool.
  for (const rawArgs of ['null', '123', '"abc"', '[]', 'true']) {
    const parsed = providers.parseOpenAiResponsesPayload({
      model: 'gpt-5',
      status: 'completed',
      output: [{ type: 'function_call', call_id: 'call_x', name: 'list_dir', arguments: rawArgs }],
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    assert.deepEqual(parsed.content[0].input, {}, `arguments=${rawArgs} must normalize to {}`);
    const toolOut = await executeReadOnlyTool({
      name: parsed.content[0].name,
      input: parsed.content[0].input,
      client: {},
      pr: { number: 1, head: { sha: 'a' }, base: { sha: 'b' } },
      tracked: ['src/index.mjs'],
    });
    assert.match(toolOut, /src/);
  }
});

test('OpenAI Responses streaming applies reasoning-aware SSE idle timeout', async () => {
  const encoder = new TextEncoder();
  const makePausedSseResponse = (delayMs, modelId) => {
    const completed = JSON.stringify({
      type: 'response.completed',
      response: {
        model: modelId,
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: `ok:${modelId}` }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    let timer;
    let step = 0;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: {
        getReader() {
          return {
            read() {
              if (step === 0) {
                step = 1;
                return Promise.resolve({
                  value: encoder.encode(
                    'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress"}}\n\n'
                  ),
                  done: false,
                });
              }
              if (step === 1) {
                step = 2;
                return new Promise(resolve => {
                  timer = setTimeout(() => {
                    resolve({
                      value: encoder.encode(`event: response.completed\ndata: ${completed}\n\n`),
                      done: false,
                    });
                  }, delayMs);
                });
              }
              return Promise.resolve({ value: undefined, done: true });
            },
            async cancel() {
              clearTimeout(timer);
            },
            releaseLock() {},
          };
        },
      },
    };
  };

  // Reasoning models survive silent pauses past sseReadTimeoutMs (including omitted effort,
  // where OpenAI defaults to server-side reasoning), while non-reasoning models still abort.
  const model = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    sseReadTimeoutMs: 25,
    reasoningReadTimeoutMs: 2000,
    fetchImpl: async (_url, init) => {
      const { model: modelId } = JSON.parse(init.body);
      const delayMs = providers.isOpenAiReasoningModel(modelId) ? 65 : 500;
      return makePausedSseResponse(delayMs, modelId);
    },
  });

  const [gpt5High, gpt5Default, gpt5Pro, o3Res] = await Promise.all([
    model.beta.messages
      .stream({
        model: 'gpt-5',
        output_config: { effort: 'high' },
        messages: [{ role: 'user', content: 'hi' }],
      })
      .finalMessage(),
    model.beta.messages
      .stream({
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
      })
      .finalMessage(),
    model.beta.messages
      .stream({
        model: 'gpt-5-pro',
        messages: [{ role: 'user', content: 'hi' }],
      })
      .finalMessage(),
    model.beta.messages
      .stream({
        model: 'o3',
        messages: [{ role: 'user', content: 'hi' }],
      })
      .finalMessage(),
  ]);
  assert.equal(gpt5High.content[0].text, 'ok:gpt-5');
  assert.equal(gpt5Default.content[0].text, 'ok:gpt-5');
  assert.equal(gpt5Pro.content[0].text, 'ok:gpt-5-pro');
  assert.equal(o3Res.content[0].text, 'ok:o3');

  await assert.rejects(
    () =>
      model.beta.messages
        .stream({
          model: 'gpt-4.1-mini',
          messages: [{ role: 'user', content: 'hi' }],
        })
        .finalMessage(),
    /idle timeout after 25ms/
  );

  // Reasoning models still enforce reasoningReadTimeoutMs when stalled past their own budget.
  const shortReasoningModel = providers.createOpenAiResponsesModel({
    apiKey: 'sk-test',
    sseReadTimeoutMs: 15,
    reasoningReadTimeoutMs: 30,
    fetchImpl: async (_url, init) => makePausedSseResponse(500, JSON.parse(init.body).model),
  });
  await assert.rejects(
    () =>
      shortReasoningModel.beta.messages
        .stream({
          model: 'gpt-5',
          output_config: { effort: 'high' },
          messages: [{ role: 'user', content: 'hi' }],
        })
        .finalMessage(),
    /idle timeout after 30ms/
  );
});
