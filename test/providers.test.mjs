import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAnthropicFetchModel,
  createFetchProvider,
  createGeminiFetchModel,
  createOpenAiFetchModel,
  parseAnthropicSse,
} from '../src/lib/providers.mjs';
import { runAiSuite } from '../evals/run-eval.mjs';

test('createAnthropicFetchModel sends x-api-key, anthropic-beta, countTokens, SSE stream, and surfaces HTTP errors', async () => {
  const requests = [];
  const sseBody = [
    'data: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":12,"cache_read_input_tokens":4}}}\n\n',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"read_file","input":{}}}\n\n',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.js\\"}"}}\n\n',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}\n\n',
    'data: [DONE]\n\n',
  ].join('');

  const model = createAnthropicFetchModel({
    apiKey: 'sk-ant-test',
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      if (url.endsWith('/count_tokens')) return Response.json({ input_tokens: 99 });
      if (init.body.includes('"stream":true')) {
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(sseBody));
            c.close();
          },
        }), { status: 200 });
      }
      if (init.body.includes('"fail"')) return new Response('rate limited', { status: 429 });
      return Response.json({ model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: {} });
    },
  });

  const created = await model.messages.create({
    model: 'claude-sonnet-4-6',
    betas: ['prompt-caching-2024-07-31'],
    fallbacks: ['claude-haiku-4-5'],
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.equal(created.content[0].text, 'ok');
  assert.equal(requests[0].headers['x-api-key'], 'sk-ant-test');
  assert.equal(requests[0].headers['anthropic-beta'], 'prompt-caching-2024-07-31');
  assert.equal('fallbacks' in requests[0].body, false);

  const counted = await model.messages.countTokens({ model: 'claude-sonnet-4-6', system: 's', messages: [] });
  assert.equal(counted.input_tokens, 99);

  const streamed = await model.beta.messages.stream({ model: 'claude-sonnet-4-6', messages: [] }).finalMessage();
  assert.equal(streamed.stop_reason, 'tool_use');
  assert.equal(streamed.content[0].text, 'hi');
  assert.deepEqual(streamed.content[1], { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.js' } });
  assert.equal(streamed.usage.output_tokens, 7);

  await assert.rejects(
    () => model.messages.create({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'fail' }] }),
    /failed with 429/
  );
});

test('parseAnthropicSse handles error events and no-reader JSON fallback', async () => {
  const errStream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('data: {"type":"error","error":{"message":"overloaded"}}\n\n'));
      c.close();
    },
  });
  await assert.rejects(() => parseAnthropicSse({ body: errStream }), /overloaded/);

  const fallback = await parseAnthropicSse({
    body: null,
    json: async () => ({ model: 'm', stop_reason: 'end_turn', content: [], usage: {} }),
  });
  assert.equal(fallback.model, 'm');
});

test('createOpenAiFetchModel supports tool-calling roundtrip, json_schema, finish_reasons, and HTTP errors', async () => {
  const bodies = [];
  let responsePayload = null;
  let status = 200;
  const model = createOpenAiFetchModel({
    apiKey: 'sk-openai',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      if (status !== 200) return new Response('bad key', { status });
      return Response.json(responsePayload);
    },
  });

  responsePayload = {
    model: 'gpt-5',
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          content: null,
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"src"}' } },
            { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{broken-json' } },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 10 },
  };
  const res = await model.messages.create({
    model: 'gpt-5',
    system: 'Be strict',
    tools: [{ name: 'list_dir', description: 'List dir', input_schema: { type: 'object', properties: {} } }],
    output_config: { format: { type: 'json_schema', schema: { type: 'object', properties: {} } } },
    messages: [
      { role: 'user', content: 'check' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'prev', name: 'list_dir', input: { path: '.' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'prev', content: 'a.js' }] },
    ],
  });
  assert.equal(res.stop_reason, 'tool_use');
  assert.deepEqual(res.content[0].input, { path: 'src' });
  assert.deepEqual(res.content[1].input, {});
  assert.equal(bodies[0].tools[0].function.name, 'list_dir');
  assert.equal(bodies[0].response_format.type, 'json_schema');
  assert.equal(bodies[0].messages.some(m => m.role === 'tool' && m.tool_call_id === 'prev'), true);

  responsePayload = { model: 'gpt-5', choices: [{ finish_reason: 'length', message: { content: 'cut' } }], usage: {} };
  assert.equal((await model.messages.create({ model: 'gpt-5', messages: [] })).stop_reason, 'max_tokens');

  responsePayload = { model: 'gpt-5', choices: [{ finish_reason: 'content_filter', message: { content: '' } }], usage: {} };
  assert.equal((await model.messages.create({ model: 'gpt-5', messages: [] })).stop_reason, 'refusal');

  status = 401;
  await assert.rejects(() => model.messages.create({ model: 'gpt-5', messages: [] }), /failed with 401/);
});

test('createGeminiFetchModel handles tools, MAX_TOKENS, refusal, HTTP errors, and createFetchProvider rejects unknown provider', async () => {
  const bodies = [];
  let status = 200;
  let payload = {
    candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'partial' }] } }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
  };
  const gemini = createGeminiFetchModel({
    apiKey: 'gem-key',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      if (status !== 200) return new Response('denied', { status });
      return Response.json(payload);
    },
  });

  const truncated = await gemini.messages.create({
    model: 'gemini-2.5-flash',
    tools: [{ name: 'list_dir', description: 'List', input_schema: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(truncated.stop_reason, 'max_tokens');
  assert.equal(bodies[0].tools[0].functionDeclarations[0].name, 'list_dir');

  payload = { candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] };
  assert.equal((await gemini.messages.create({ model: 'gemini-2.5-flash', messages: [] })).stop_reason, 'refusal');

  status = 500;
  await assert.rejects(() => gemini.messages.create({ model: 'gemini-2.5-flash', messages: [] }), /failed with 500/);

  assert.throws(() => createFetchProvider({ provider: 'unknown-llm', env: {} }), /unsupported AI provider/);
});

test('runAiSuite evaluates ai-cases.json end-to-end against a mocked model', async () => {
  const mockModel = {
    provider: 'anthropic',
    capabilities: { supportsTools: false, supportsCaching: false },
    beta: {
      messages: {
        stream: ({ messages }) => ({
          finalMessage: async () => {
            const text = JSON.stringify(messages);
            const findings = text.includes('setTimeout')
              ? [
                  {
                    file: 'src/cache.ts',
                    line: 4,
                    severity: 'maintainer',
                    category: 'bug',
                    title: 'Unbounded cache TTL / 7-day retention',
                    detail: 'Missing expiry and HTML sanitization.',
                  },
                ]
              : [
                  {
                    file: 'test/api.test.ts',
                    line: 5,
                    severity: 'suggestion',
                    category: 'tests',
                    title: 'Hollow test without assert',
                    detail: 'Test passes without asserting response.',
                  },
                ];
            return {
              model: 'claude-sonnet-4-6',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: JSON.stringify({ summary: 'ok', findings, linkedIssues: [] }) }],
              usage: { input_tokens: 50, output_tokens: 20 },
            };
          },
        }),
      },
    },
  };
  const suite = await runAiSuite({ model: mockModel });
  assert.equal(suite.results.length >= 2, true);
  assert.equal(typeof suite.precision, 'number');
  assert.equal(typeof suite.recall, 'number');
});
