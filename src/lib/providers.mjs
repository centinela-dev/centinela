/**
 * Zero-dependency HTTP LLM providers (`anthropic`, `openai`, `gemini`, `github-models`) plus
 * per-provider capability profiles and token-cost estimation. Portable across Actions, CLI, and
 * Cloudflare Workers (no runner globals or uninjected I/O).
 */

import { sha256 } from './core.mjs';

const ANTHROPIC_API = 'https://api.anthropic.com/v1';
const OPENAI_API = 'https://api.openai.com/v1';
const GITHUB_MODELS_API = 'https://models.github.ai/inference';
const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';
const REQUEST_TIMEOUT_MS = 8 * 60_000;
const REASONING_OUTPUT_TOKEN_RESERVE = 25_000;
const OPENAI_RESPONSES_REASONING_MAX_OUTPUT_TOKENS = 65_536;
const SSE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const SSE_MAX_BUFFER_CHARS = 2 * 1024 * 1024;
const SSE_MAX_EVENTS = 20_000;
const SSE_READ_TIMEOUT_MS = 60_000;
const SSE_ERROR_EXCERPT_CHARS = 300;

export const OPENAI_APIS = ['auto', 'responses', 'chat-completions'];

export const PROVIDER_CAPABILITIES = {
  'anthropic-wif': {
    maxInputTokens: 180_000,
    supportsCaching: true,
    supportsEffort: true,
    supportsTools: true,
    cacheReadMultiplier: 0.1,
    defaultModel: 'claude-opus-5-5',
    defaultFastModel: 'claude-sonnet-5-5',
  },
  anthropic: {
    maxInputTokens: 180_000,
    supportsCaching: true,
    supportsEffort: true,
    supportsTools: true,
    cacheReadMultiplier: 0.1,
    defaultModel: 'claude-opus-5-5',
    defaultFastModel: 'claude-sonnet-5-5',
  },
  openai: {
    maxInputTokens: 120_000,
    maxOutputTokens: 16_384,
    supportsCaching: false,
    supportsEffort: false,
    supportsTools: true,
    cacheReadMultiplier: 0.5,
    defaultModel: 'gpt-5',
    defaultFastModel: 'gpt-4.1-mini',
  },
  gemini: {
    maxInputTokens: 180_000,
    maxOutputTokens: 65_536,
    supportsCaching: false,
    supportsEffort: false,
    supportsTools: true,
    cacheReadMultiplier: 0.25,
    defaultModel: 'gemini-2.5-pro',
    defaultFastModel: 'gemini-2.5-flash',
  },
  'github-models': {
    maxInputTokens: 7_000,
    maxOutputTokens: 16_384,
    supportsCaching: false,
    supportsEffort: false,
    supportsTools: false,
    cacheReadMultiplier: 0.5,
    defaultModel: 'openai/gpt-4.1-mini',
    defaultFastModel: 'openai/gpt-4.1-mini',
  },
};

/** USD per 1M tokens (input / output); used for operator telemetry and USD spending caps. */
const MODEL_PRICING = [
  [/(?:fable|mythos)-5[-.]2/i, { in: 8, out: 40, cacheRead: 0.025 }],
  [/(?:fable|mythos)-5[-.]1/i, { in: 10, out: 50, cacheRead: 0.025 }],
  [/(?:fable|mythos)-5/i, { in: 10, out: 50, cacheRead: 0.1 }],
  [/opus-5[-.][56]/i, { in: 4, out: 20, cacheRead: 0.05 }],
  [/opus-4(?:[-.]1|-0|-20\d{6}|[@:]|$)|3-opus/i, { in: 15, out: 75, cacheRead: 0.1 }],
  [/opus/i, { in: 5, out: 25, cacheRead: 0.1 }],
  [/sonnet-5[-.][56]/i, { in: 2, out: 10, cacheRead: 0.05 }],
  [/sonnet-5/i, { in: 2, out: 10, cacheRead: 0.1 }],
  [/sonnet/i, { in: 3, out: 15, cacheRead: 0.1 }],
  [
    /haiku-5[-.]5/i,
    { in: 0.1, out: 0.5, cacheRead: 0.1, long: { over: 100_000, in: 0.5, out: 2.5 } },
  ],
  [/haiku/i, { in: 1, out: 5, cacheRead: 0.1 }],
  [/gpt-4\.1-mini|gpt-4o-mini/i, { in: 0.4, out: 1.6, cacheRead: 0.5 }],
  [/gpt-5|gpt-4\.1|gpt-4o/i, { in: 2.5, out: 10, cacheRead: 0.5 }],
  [/gemini.*flash-lite/i, { in: 0.1, out: 0.4, cacheRead: 0.25 }],
  [/gemini.*flash/i, { in: 0.3, out: 2.5, cacheRead: 0.25 }],
  [/gemini.*pro/i, { in: 1.25, out: 10, cacheRead: 0.25 }],
];

export function estimateCostUsd({ model = '', usage = null, provider = null } = {}) {
  if (!usage) return null;
  const input = Number(usage.input ?? usage.input_tokens ?? 0) || 0;
  const output = Number(usage.output ?? usage.output_tokens ?? 0) || 0;
  const cacheRead = Number(usage.cacheRead ?? usage.cache_read_input_tokens ?? 0) || 0;
  const cacheWrite = Number(usage.cacheWrite ?? usage.cache_creation_input_tokens ?? 0) || 0;
  if (provider === 'github-models') {
    return { usd: 0, input, output, cacheRead, cacheWrite };
  }
  const listed = MODEL_PRICING.find(([re]) => re.test(String(model)))?.[1] ?? null;
  if (!listed) return { usd: null, input, output, cacheRead, cacheWrite };
  const isLong = listed.long && input + cacheRead + cacheWrite > listed.long.over;
  const rates = isLong ? { ...listed, ...listed.long } : listed;
  const cacheReadMult =
    rates.cacheRead ?? (provider ? providerCapabilities(provider).cacheReadMultiplier : 0.1);
  const usd =
    (input * rates.in +
      cacheWrite * rates.in * 1.25 +
      cacheRead * rates.in * cacheReadMult +
      output * rates.out) /
    1_000_000;
  return { usd, input, output, cacheRead, cacheWrite };
}

export const AI_PROVIDERS = ['auto', 'anthropic', 'openai', 'gemini', 'github-models'];

const envProvider = env => String(env.CENTINELA_AI_PROVIDER ?? '').trim().toLowerCase();

/** The CENTINELA_AI_PROVIDER value when it is set but not a known provider, else null. */
export function invalidProviderSetting(env = {}) {
  const value = envProvider(env);
  return value && !AI_PROVIDERS.includes(value) ? env.CENTINELA_AI_PROVIDER : null;
}

export function resolveProvider(env = {}, config = {}) {
  const pinned = config?.ai?.provider && config.ai.provider !== 'auto' ? config.ai.provider : null;
  // An unknown pin resolves to null below, so diffs never reach a provider nobody chose.
  const configured = pinned ?? (envProvider(env) || 'auto');
  const hasWif = Boolean(
    env.ANTHROPIC_FEDERATION_RULE_ID &&
      env.ANTHROPIC_ORGANIZATION_ID &&
      (env.ACTIONS_ID_TOKEN_REQUEST_URL ||
        env.ANTHROPIC_IDENTITY_TOKEN ||
        env.ANTHROPIC_IDENTITY_TOKEN_FILE)
  );
  if (configured && configured !== 'auto') {
    if (configured === 'anthropic') {
      return hasWif ? 'anthropic-wif' : env.ANTHROPIC_API_KEY ? 'anthropic' : null;
    }
    if (configured === 'openai') return env.OPENAI_API_KEY ? 'openai' : null;
    if (configured === 'gemini') return env.GEMINI_API_KEY ? 'gemini' : null;
    if (configured === 'github-models') return env.GITHUB_MODELS_TOKEN ? 'github-models' : null;
    return null;
  }
  if (hasWif) return 'anthropic-wif';
  if (env.ANTHROPIC_API_KEY) return 'anthropic';
  if (env.GEMINI_API_KEY) return 'gemini';
  if (env.OPENAI_API_KEY) return 'openai';
  if (env.GITHUB_MODELS_TOKEN) return 'github-models';
  return null;
}

export function providerCapabilities(provider) {
  return PROVIDER_CAPABILITIES[provider] ?? PROVIDER_CAPABILITIES.anthropic;
}

function matchesProviderModel(name, provider) {
  if (!provider || provider === 'anthropic' || provider === 'anthropic-wif') {
    return /^claude-/i.test(name);
  }
  if (provider === 'gemini') return /^gemini-/i.test(name);
  if (provider === 'github-models') return /^[^/\s]+\/[^/\s]+$/.test(name);
  if (provider === 'openai') return !/^(?:claude-|gemini-)/i.test(name);
  return true;
}

/** Resolves a model name for the active provider, remapping foreign prefixes while preserving tier. */
export function resolveModelForProvider(requested, { provider, tier = null } = {}) {
  const caps = providerCapabilities(provider);
  const name = String(requested ?? '').trim();
  const inferredTier =
    tier ?? (/sonnet|haiku|mini|flash|nano|lite/i.test(name) ? 'fast' : 'deep');
  const fallback = inferredTier === 'fast' ? caps.defaultFastModel : caps.defaultModel;
  if (!name) return fallback;
  if (!provider) return name;
  return matchesProviderModel(name, provider) ? name : fallback;
}

function flattenText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n\n');
}

const GEMINI_SCHEMA_KEYS = new Set([
  'type',
  'format',
  'description',
  'nullable',
  'enum',
  'items',
  'properties',
  'required',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
]);

/** Sanitizes a JSON Schema to Gemini's OpenAPI Schema subset, rewriting nullable unions. */
export function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!GEMINI_SCHEMA_KEYS.has(key)) continue;
    if (key === 'type' && Array.isArray(value)) {
      const nonNull = value.filter(t => t !== 'null');
      out.type = nonNull[0] ?? 'string';
      if (value.includes('null')) out.nullable = true;
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, sanitizeGeminiSchema(v)])
      );
      continue;
    }
    out[key] = sanitizeGeminiSchema(value);
  }
  return out;
}

/** Ensures OpenAI strict `json_schema` compatibility (additionalProperties: false, complete required). */
export function sanitizeOpenAiStrictSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeOpenAiStrictSchema);
  const out = { ...schema };
  if (out.type === 'object' && out.properties && typeof out.properties === 'object') {
    const reqSet = new Set(Array.isArray(out.required) ? out.required : []);
    const props = {};
    for (const [k, v] of Object.entries(out.properties)) {
      const child = sanitizeOpenAiStrictSchema(v);
      if (!reqSet.has(k) && child && typeof child === 'object' && typeof child.type === 'string') {
        props[k] = {
          ...child,
          type: [child.type, 'null'],
          ...(Array.isArray(child.enum) && !child.enum.includes(null)
            ? { enum: [...child.enum, null] }
            : {}),
        };
      } else {
        props[k] = child;
      }
    }
    out.properties = props;
    out.required = Object.keys(props);
    out.additionalProperties = false;
  } else if (out.items) {
    out.items = sanitizeOpenAiStrictSchema(out.items);
  }
  return out;
}

/** Parses an Anthropic SSE response stream into a final Anthropic message object. */
export async function parseAnthropicSse(response) {
  const reader = response.body?.getReader?.();
  if (!reader) return response.json();
  const decoder = new TextDecoder();
  let buffer = '';
  let model = '';
  let stop_reason = 'end_turn';
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const blocks = new Map();

  const handleEvent = raw => {
    const dataLines = raw
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart());
    if (!dataLines.length) return;
    const payload = dataLines.join('\n');
    if (payload === '[DONE]') return;
    let evt;
    try {
      evt = JSON.parse(payload);
    } catch {
      return;
    }
    if (evt.type === 'error') {
      throw new Error(`centinela: Anthropic stream error: ${evt.error?.message ?? payload}`);
    }
    if (evt.type === 'message_start' && evt.message) {
      model = evt.message.model ?? model;
      const u = evt.message.usage ?? {};
      usage.input_tokens = u.input_tokens ?? usage.input_tokens;
      usage.output_tokens = u.output_tokens ?? usage.output_tokens;
      usage.cache_read_input_tokens = u.cache_read_input_tokens ?? usage.cache_read_input_tokens;
      usage.cache_creation_input_tokens =
        u.cache_creation_input_tokens ?? usage.cache_creation_input_tokens;
    } else if (evt.type === 'content_block_start' && evt.content_block) {
      const b = { ...evt.content_block };
      if (b.type === 'tool_use') b._json = '';
      blocks.set(evt.index, b);
    } else if (evt.type === 'content_block_delta' && evt.delta) {
      const b = blocks.get(evt.index);
      if (!b) return;
      if (evt.delta.type === 'text_delta' && typeof evt.delta.text === 'string') {
        b.text = `${b.text ?? ''}${evt.delta.text}`;
      } else if (evt.delta.type === 'input_json_delta' && typeof evt.delta.partial_json === 'string') {
        b._json = `${b._json ?? ''}${evt.delta.partial_json}`;
      }
    } else if (evt.type === 'message_delta') {
      if (evt.delta?.stop_reason) stop_reason = evt.delta.stop_reason;
      if (evt.usage?.output_tokens !== undefined) usage.output_tokens = evt.usage.output_tokens;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: !done });
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = done ? '' : (parts.pop() ?? '');
    for (const part of parts) handleEvent(part);
    if (done) {
      if (buffer.trim()) handleEvent(buffer);
      break;
    }
  }

  const content = [...blocks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, b]) => {
      if (b.type === 'tool_use') {
        let input = b.input ?? {};
        if (b._json) {
          try {
            input = JSON.parse(b._json);
          } catch {
            input = {};
          }
        }
        return { type: 'tool_use', id: b.id, name: b.name, input };
      }
      return b;
    });
  return { model, stop_reason, content, usage };
}

/** Zero-SDK Anthropic HTTP adapter using `x-api-key` header and real SSE streaming. */
export function createAnthropicFetchModel({ apiKey, baseUrl = ANTHROPIC_API, fetchImpl = fetch }) {
  const headers = (betas = []) => ({
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
    ...(betas.length ? { 'anthropic-beta': betas.join(',') } : {}),
  });

  async function post(endpoint, body, { betas = [], stream = false } = {}) {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}${endpoint}`, {
      method: 'POST',
      headers: headers(betas),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`centinela: Anthropic API ${endpoint} failed with ${response.status}: ${await response.text()}`);
    }
    return stream ? parseAnthropicSse(response) : response.json();
  }

  const create = async params => {
    const { betas = [], fallbacks: _fallbacks, cacheKey: _cacheKey, ...payload } = params;
    return post('/messages', payload, { betas, stream: false });
  };

  return {
    provider: 'anthropic',
    capabilities: providerCapabilities('anthropic'),
    messages: {
      create,
      countTokens: async params => {
        const { model, system, messages } = params;
        return post('/messages/count_tokens', { model, system, messages });
      },
    },
    beta: {
      messages: {
        stream: params => ({
          finalMessage: () => {
            const { betas = [], fallbacks: _fallbacks, cacheKey: _cacheKey, ...payload } = params;
            return post('/messages', { ...payload, stream: true }, { betas, stream: true });
          },
        }),
      },
    },
  };
}

/** Zero-SDK OpenAI-compatible HTTP adapter (OpenAI, OpenRouter, Ollama, GitHub Models). */
export function createOpenAiFetchModel({
  apiKey,
  baseUrl = OPENAI_API,
  provider = 'openai',
  fetchImpl = fetch,
}) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const caps = providerCapabilities(provider);

  function toOpenAiMessages(system, messages = []) {
    const out = [];
    const sysText = flattenText(system);
    if (sysText) out.push({ role: 'system', content: sysText });
    for (const msg of messages) {
      if (typeof msg.content === 'string') {
        out.push({ role: msg.role, content: msg.content });
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      if (msg.role === 'assistant') {
        const text = flattenText(msg.content) || null;
        const toolCalls = msg.content
          .filter(b => b.type === 'tool_use')
          .map(b => ({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          }));
        out.push({
          role: 'assistant',
          content: text,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        });
      } else {
        const toolResults = msg.content.filter(b => b.type === 'tool_result');
        if (toolResults.length) {
          for (const tr of toolResults) {
            out.push({
              role: 'tool',
              tool_call_id: tr.tool_use_id,
              content: typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content ?? ''),
            });
          }
        } else {
          out.push({ role: msg.role, content: flattenText(msg.content) });
        }
      }
    }
    return out;
  }

  async function create(params) {
    const model = resolveModelForProvider(params.model, { provider });
    const body = {
      model,
      messages: toOpenAiMessages(params.system, params.messages),
      max_completion_tokens: Math.min(params.max_tokens ?? 4096, caps.maxOutputTokens),
    };
    if (params.tools?.length && caps.supportsTools) {
      body.tools = params.tools.map(t => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.input_schema },
      }));
    }
    const schema = params.output_config?.format?.schema;
    if (schema) {
      body.response_format = {
        type: 'json_schema',
        json_schema: {
          name: 'centinela_output',
          strict: true,
          schema: sanitizeOpenAiStrictSchema(schema),
        },
      };
    }

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`centinela: ${provider} API failed with ${response.status}: ${await response.text()}`);
    }
    const data = await response.json();
    const choice = data.choices?.[0];
    const message = choice?.message ?? {};
    const content = [];
    if (typeof message.content === 'string' && message.content) {
      content.push({ type: 'text', text: message.content });
    }
    for (const tc of message.tool_calls ?? []) {
      let input = {};
      try {
        input = JSON.parse(tc.function?.arguments ?? '{}');
      } catch {
        input = {};
      }
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function?.name,
        input,
      });
    }
    const hasRefusal = typeof message.refusal === 'string' && message.refusal.length > 0;
    const stopMap = {
      tool_calls: 'tool_use',
      length: 'max_tokens',
      content_filter: 'refusal',
    };
    const promptTokens = data.usage?.prompt_tokens ?? 0;
    const cachedTokens = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    return {
      model: data.model ?? model,
      stop_reason: hasRefusal ? 'refusal' : (stopMap[choice?.finish_reason] ?? 'end_turn'),
      content,
      usage: {
        input_tokens: Math.max(0, promptTokens - cachedTokens),
        output_tokens: data.usage?.completion_tokens ?? 0,
        cache_read_input_tokens: cachedTokens,
        cache_creation_input_tokens: 0,
      },
    };
  }

  return {
    provider,
    capabilities: caps,
    messages: { create },
    beta: {
      messages: {
        stream: params => ({ finalMessage: () => create(params) }),
      },
    },
  };
}

const GEMINI_REFUSAL_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
]);

/** Zero-SDK Gemini REST adapter using `x-goog-api-key` header only (never URL query strings). */
export function createGeminiFetchModel({ apiKey, baseUrl = GEMINI_API, fetchImpl = fetch }) {
  const caps = providerCapabilities('gemini');

  function toGeminiContents(messages = []) {
    const toolNames = new Map();
    const contents = [];
    for (const msg of messages) {
      const role = msg.role === 'assistant' ? 'model' : 'user';
      if (typeof msg.content === 'string') {
        contents.push({ role, parts: [{ text: msg.content }] });
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      const parts = [];
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) parts.push({ text: block.text });
        else if (block.type === 'tool_use') {
          if (block.id && block.name) toolNames.set(block.id, block.name);
          parts.push({
            functionCall: { name: block.name, args: block.input ?? {} },
            ...(block.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
          });
        } else if (block.type === 'tool_result') {
          parts.push({
            functionResponse: {
              name: block.name || toolNames.get(block.tool_use_id) || 'tool',
              response: {
                output: typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''),
              },
            },
          });
        }
      }
      if (parts.length) contents.push({ role, parts });
    }
    return contents;
  }

  async function create(params) {
    const model = resolveModelForProvider(params.model, { provider: 'gemini' });
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(model)}:generateContent`;
    const sysText = flattenText(params.system);
    const generationConfig = {
      maxOutputTokens: Math.min(params.max_tokens ?? 8192, caps.maxOutputTokens),
    };
    const schema = params.output_config?.format?.schema;
    if (schema) {
      generationConfig.responseMimeType = 'application/json';
      generationConfig.responseSchema = sanitizeGeminiSchema(schema);
    }
    const body = {
      ...(sysText ? { systemInstruction: { parts: [{ text: sysText }] } } : {}),
      contents: toGeminiContents(params.messages),
      generationConfig,
    };
    if (params.tools?.length) {
      body.tools = [
        {
          functionDeclarations: params.tools.map(t => ({
            name: t.name,
            description: t.description,
            parameters: sanitizeGeminiSchema(t.input_schema),
          })),
        },
      ];
    }

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`centinela: Gemini API failed with ${response.status}: ${await response.text()}`);
    }
    const data = await response.json();
    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    const content = [];
    let toolIdx = 0;
    for (const part of parts) {
      if (part.thought === true) continue;
      if (typeof part.text === 'string' && part.text) {
        content.push({ type: 'text', text: part.text });
      } else if (part.functionCall) {
        content.push({
          type: 'tool_use',
          id: `gemini-call-${++toolIdx}`,
          name: part.functionCall.name,
          input: part.functionCall.args ?? {},
          ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
        });
      }
    }
    const hasTools = content.some(b => b.type === 'tool_use');
    const finish = candidate?.finishReason;
    const blocked = Boolean(data.promptFeedback?.blockReason) || GEMINI_REFUSAL_REASONS.has(finish);
    const stop_reason = hasTools
      ? 'tool_use'
      : blocked
        ? 'refusal'
        : finish === 'MAX_TOKENS'
          ? 'max_tokens'
          : 'end_turn';
    const promptTokens = data.usageMetadata?.promptTokenCount ?? 0;
    const cachedTokens = data.usageMetadata?.cachedContentTokenCount ?? 0;
    const thoughtsTokens = data.usageMetadata?.thoughtsTokenCount ?? 0;
    return {
      model,
      stop_reason,
      content,
      usage: {
        input_tokens: Math.max(0, promptTokens - cachedTokens),
        output_tokens: (data.usageMetadata?.candidatesTokenCount ?? 0) + thoughtsTokens,
        cache_read_input_tokens: cachedTokens,
        cache_creation_input_tokens: 0,
      },
    };
  }

  return {
    provider: 'gemini',
    capabilities: caps,
    messages: { create },
    beta: {
      messages: {
        stream: params => ({ finalMessage: () => create(params) }),
      },
    },
  };
}

function isOfficialOpenAiBaseUrl(baseUrl) {
  try {
    const url = new URL(String(baseUrl ?? '').trim());
    return (
      url.protocol === 'https:' &&
      url.hostname.toLowerCase() === 'api.openai.com' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function isOpenAiReasoningModel(model) {
  const id = String(model ?? '')
    .trim()
    .replace(/^openai\//i, '');
  if (!id) return false;
  if (/-chat(?:-|$)/i.test(id)) return false;
  if (/^o1-(?:mini|preview)(?:$|-)/i.test(id)) return false;
  if (/-search-api(?:$|-)/i.test(id)) return false;
  return /^(?:o[1-9](?:$|[-.])|gpt-[5-9](?:$|[-.])|codex(?:$|[-.]))/i.test(id);
}

export function mapOpenAiReasoningEffort(effort, model = '') {
  const id = String(model ?? '')
    .trim()
    .replace(/^openai\//i, '');
  if (/^gpt-5-pro(?:$|-)/i.test(id)) return 'high';
  const normalized = String(effort ?? '').trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'low') return 'low';
  if (normalized === 'medium') return 'medium';
  if (normalized === 'high' || normalized === 'xhigh' || normalized === 'max') return 'high';
  return null;
}

export function hasOpenAiCacheWriteSurcharge(model) {
  return /^(?:openai\/)?(?:gpt-5\.[6-9]|gpt-[6-9])(?:$|-|\.)/i.test(String(model ?? '').trim());
}

/**
 * Reserves output headroom for hidden reasoning tokens on OpenAI Responses reasoning models so
 * small visible output caps do not starve the answer before text or tool calls are emitted.
 */
export function resolveOpenAiResponsesMaxOutputTokens({
  maxTokens = 4096,
  model = '',
  caps = providerCapabilities('openai'),
} = {}) {
  const requested = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 4096;
  if (!isOpenAiReasoningModel(model)) {
    return Math.min(requested, caps?.maxOutputTokens ?? 16_384);
  }
  return Math.min(
    OPENAI_RESPONSES_REASONING_MAX_OUTPUT_TOKENS,
    requested + REASONING_OUTPUT_TOKEN_RESERVE
  );
}

/** Hashes repo (and optional PR number) into a <=64-char opaque prompt_cache_key. */
export function buildPromptCacheKey({ repo = null, prNumber = null } = {}) {
  const cleanRepo = String(repo ?? '').trim().toLowerCase();
  if (!cleanRepo) return null;
  const suffix = prNumber != null && prNumber !== '' ? `#${prNumber}` : '';
  return `centinela:${sha256(`${cleanRepo}${suffix}`).slice(0, 32)}`;
}

function normalizePromptCacheKey(key) {
  if (typeof key !== 'string') return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  return trimmed.length <= 64 ? trimmed : `centinela:${sha256(trimmed).slice(0, 32)}`;
}

/** Parses an OpenAI Responses API JSON payload into Centinela's normalized message shape. */
export function parseOpenAiResponsesPayload(data, { fallbackModel = '' } = {}) {
  if (data?.status !== 'completed' && data?.status !== 'incomplete') {
    throw new Error(
      `centinela: openai API returned status ${data?.status ?? 'unknown'}: ${data?.error?.message ?? 'no details'}`
    );
  }
  const output = Array.isArray(data.output) ? data.output : [];
  const hasFinalAnswer = output.some(
    item => item?.type === 'message' && item.phase === 'final_answer'
  );
  const content = [];
  let hasRefusal = false;

  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'reasoning') {
      const encrypted =
        typeof item.encrypted_content === 'string' && item.encrypted_content
          ? item.encrypted_content
          : null;
      content.push({
        type: 'reasoning',
        ...(item.id ? { id: item.id } : {}),
        summary: Array.isArray(item.summary) ? item.summary : [],
        encrypted_content: encrypted,
        ...(encrypted ? { rawItem: item } : {}),
      });
      continue;
    }
    if (item.type === 'function_call') {
      if (typeof item.call_id !== 'string' || !item.call_id) {
        throw new Error('centinela: openai API returned function_call without call_id');
      }
      let input = {};
      try {
        const parsed = JSON.parse(item.arguments ?? '{}');
        input = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        input = {};
      }
      content.push({
        type: 'tool_use',
        id: item.call_id,
        ...(item.id ? { itemId: item.id } : {}),
        name: item.name,
        input,
        ...(typeof item.arguments === 'string' ? { rawArguments: item.arguments } : {}),
      });
      continue;
    }
    if (item.type === 'message') {
      const outputParts = [];
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'refusal') hasRefusal = true;
        else if (part.type === 'output_text' && typeof part.text === 'string') {
          outputParts.push(part.text);
        }
      }
      const joined = outputParts.join('');
      if (hasFinalAnswer && item.phase !== 'final_answer') {
        content.push({ type: 'responses_item', rawItem: item });
      } else if (joined) {
        content.push({ type: 'text', text: joined, rawItem: item });
      }
    }
  }

  if (
    !content.some(b => b.type === 'text') &&
    typeof data.output_text === 'string' &&
    data.output_text
  ) {
    content.push({ type: 'text', text: data.output_text });
  }

  const stop_reason =
    hasRefusal || data.incomplete_details?.reason === 'content_filter'
      ? 'refusal'
      : data.status === 'incomplete'
        ? 'max_tokens'
        : content.some(b => b.type === 'tool_use')
          ? 'tool_use'
          : 'end_turn';

  const inputTokens = data.usage?.input_tokens ?? 0;
  const cachedTokens = data.usage?.input_tokens_details?.cached_tokens ?? 0;
  const cacheWriteTokens = data.usage?.input_tokens_details?.cache_write_tokens ?? 0;

  return {
    model: data.model ?? fallbackModel,
    stop_reason,
    content,
    usage: {
      input_tokens: Math.max(0, inputTokens - cachedTokens - cacheWriteTokens),
      output_tokens: data.usage?.output_tokens ?? 0,
      cache_read_input_tokens: cachedTokens,
      cache_creation_input_tokens: cacheWriteTokens,
    },
  };
}

function truncateSseExcerpt(value, maxChars = SSE_ERROR_EXCERPT_CHARS) {
  const str = String(value ?? '');
  return str.length > maxChars ? `${str.slice(0, maxChars - 1)}…` : str;
}

async function readWithTimeout(reader, timeoutMs) {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) {
    return reader.read();
  }
  const readPromise = reader.read();
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`centinela: openai stream idle timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer?.unref?.();
  });
  try {
    return await Promise.race([readPromise, timeoutPromise]);
  } catch (error) {
    // Suppress late rejections when an abandoned read settles after timeout or cancel.
    readPromise.catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Parses an OpenAI Responses API SSE stream into a normalized message via its terminal event. */
export async function parseOpenAiResponsesSse(
  response,
  {
    fallbackModel = '',
    maxTotalBytes = SSE_MAX_TOTAL_BYTES,
    maxBufferChars = SSE_MAX_BUFFER_CHARS,
    maxEvents = SSE_MAX_EVENTS,
    readTimeoutMs = SSE_READ_TIMEOUT_MS,
  } = {}
) {
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!response.body?.getReader || contentType.toLowerCase().includes('application/json')) {
    return parseOpenAiResponsesPayload(await response.json(), { fallbackModel });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let eventCount = 0;
  let pendingChunks = [];
  let pendingChars = 0;
  let pendingCr = false;
  let terminalResponse = null;
  let streamTerminated = false;
  let streamDone = false;

  const handleEvent = raw => {
    eventCount++;
    if (eventCount > maxEvents) {
      throw new Error(`centinela: openai stream exceeded max event limit (${maxEvents})`);
    }
    const dataLines = raw
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart());
    if (!dataLines.length) return;
    const payload = dataLines.join('\n');
    if (payload === '[DONE]') {
      streamTerminated = true;
      return;
    }
    let evt;
    try {
      evt = JSON.parse(payload);
    } catch {
      return;
    }
    if (!evt || typeof evt !== 'object') return;
    if (evt.type === 'error') {
      const msg = truncateSseExcerpt(evt.error?.message ?? evt.message ?? payload);
      throw new Error(`centinela: openai stream error: ${msg}`);
    }
    if (evt.type === 'response.failed' || evt.type === 'response.cancelled') {
      const status = evt.response?.status ?? evt.type.replace(/^response\./, '');
      const msg = truncateSseExcerpt(
        evt.response?.error?.message ?? evt.error?.message ?? 'no details'
      );
      throw new Error(`centinela: openai API returned status ${status}: ${msg}`);
    }
    if ((evt.type === 'response.completed' || evt.type === 'response.incomplete') && evt.response) {
      terminalResponse = evt.response;
      streamTerminated = true;
    }
  };

  const flushEvent = tail => {
    if (pendingChars + tail.length > maxBufferChars) {
      throw new Error(`centinela: openai stream event exceeded max buffer (${maxBufferChars} chars)`);
    }
    const raw = pendingChunks.length ? `${pendingChunks.join('')}${tail}` : tail;
    pendingChunks = [];
    pendingChars = 0;
    handleEvent(raw);
  };

  const feedText = text => {
    if (!text) return;
    let pos = 0;
    if (
      pendingChars > 0 &&
      pendingChunks[pendingChunks.length - 1].endsWith('\n') &&
      text.startsWith('\n')
    ) {
      const lastIdx = pendingChunks.length - 1;
      pendingChunks[lastIdx] = pendingChunks[lastIdx].slice(0, -1);
      pendingChars -= 1;
      pos = 1;
      flushEvent('');
      if (streamTerminated) return;
    }
    while (pos < text.length) {
      const delimIdx = text.indexOf('\n\n', pos);
      if (delimIdx === -1) {
        const rem = pos === 0 ? text : text.slice(pos);
        if (pendingChars + rem.length > maxBufferChars) {
          throw new Error(
            `centinela: openai stream event exceeded max buffer (${maxBufferChars} chars)`
          );
        }
        pendingChunks.push(rem);
        pendingChars += rem.length;
        return;
      }
      flushEvent(text.slice(pos, delimIdx));
      if (streamTerminated) return;
      pos = delimIdx + 2;
    }
  };

  try {
    while (true) {
      const { value, done } = await readWithTimeout(reader, readTimeoutMs);
      if (done) streamDone = true;
      if (value) {
        const chunkBytes = value.byteLength ?? (typeof value === 'string' ? value.length : 0);
        totalBytes += chunkBytes;
        if (totalBytes > maxTotalBytes) {
          throw new Error(`centinela: openai stream exceeded max byte limit (${maxTotalBytes})`);
        }
        let text = typeof value === 'string' ? value : decoder.decode(value, { stream: true });
        if (pendingCr) {
          text = `\r${text}`;
          pendingCr = false;
        }
        if (text.endsWith('\r')) {
          text = text.slice(0, -1);
          pendingCr = true;
        }
        if (text.includes('\r')) {
          text = text.replace(/\r\n/g, '\n');
        }
        feedText(text);
        if (streamTerminated) break;
      }
      if (done) {
        let tail = decoder.decode();
        if (pendingCr) {
          tail = `\r${tail}`;
          pendingCr = false;
        }
        if (tail.includes('\r')) {
          tail = tail.replace(/\r\n/g, '\n');
        }
        if (tail) feedText(tail);
        if (!streamTerminated && pendingChars > 0) {
          const remaining = pendingChunks.join('');
          pendingChunks = [];
          pendingChars = 0;
          if (remaining.trim()) handleEvent(remaining);
        }
        break;
      }
    }
  } finally {
    if (!streamDone) {
      await reader.cancel?.().catch(() => {});
    }
    try {
      reader.releaseLock?.();
    } catch {
      // Ignore if runtime still treats a cancelled read as pending.
    }
  }

  if (!terminalResponse) {
    throw new Error('centinela: openai stream ended without a terminal response event');
  }
  return parseOpenAiResponsesPayload(terminalResponse, { fallbackModel });
}

/** Zero-SDK OpenAI Responses API adapter (`store: false`, prompt caching, encrypted reasoning). */
export function createOpenAiResponsesModel({
  apiKey,
  baseUrl = OPENAI_API,
  fetchImpl = fetch,
  sseReadTimeoutMs = SSE_READ_TIMEOUT_MS,
  reasoningReadTimeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const cleanBaseUrl = String(baseUrl ?? '').trim() || OPENAI_API;
  const endpoint = `${cleanBaseUrl.replace(/\/+$/, '')}/responses`;
  const caps = {
    ...providerCapabilities('openai'),
    supportsCaching: true,
    supportsEffort: true,
    supportsPromptCacheKey: true,
  };

  function replayRawItem(rawItem, stripId) {
    if (!stripId || !rawItem || typeof rawItem !== 'object' || !('id' in rawItem)) return rawItem;
    const { id: _omitted, ...rest } = rawItem;
    return rest;
  }

  function toResponsesInput(messages = [], { includeReasoning = false } = {}) {
    const out = [];
    for (const msg of messages) {
      if (!msg) continue;
      if (typeof msg.content === 'string') {
        out.push({ role: msg.role, content: msg.content });
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      if (msg.role === 'assistant') {
        let droppedReasoning = false;
        for (const b of msg.content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'reasoning') {
            if (includeReasoning && typeof b.encrypted_content === 'string' && b.encrypted_content) {
              out.push(
                b.rawItem ?? {
                  ...(b.id ? { id: b.id } : {}),
                  type: 'reasoning',
                  summary: Array.isArray(b.summary) ? b.summary : [],
                  encrypted_content: b.encrypted_content,
                }
              );
            } else {
              droppedReasoning = true;
            }
            continue;
          }
          if (b.type === 'responses_item') {
            if (b.rawItem) out.push(replayRawItem(b.rawItem, droppedReasoning));
            continue;
          }
          if (b.type === 'text') {
            if (b.rawItem) {
              out.push(replayRawItem(b.rawItem, droppedReasoning));
            } else if (typeof b.text === 'string' && b.text) {
              out.push({
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: b.text }],
              });
            }
            continue;
          }
          if (b.type === 'tool_use') {
            out.push({
              ...(!droppedReasoning && b.itemId ? { id: b.itemId } : {}),
              type: 'function_call',
              call_id: b.id,
              name: b.name,
              arguments:
                typeof b.rawArguments === 'string' ? b.rawArguments : JSON.stringify(b.input ?? {}),
            });
          }
        }
      } else {
        for (const b of msg.content) {
          if (b?.type === 'tool_result') {
            out.push({
              type: 'function_call_output',
              call_id: b.tool_use_id,
              output: typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? ''),
            });
          }
        }
        const text = flattenText(msg.content);
        if (text) out.push({ role: msg.role, content: text });
      }
    }
    return out;
  }

  function buildBody(params, { stream = false } = {}) {
    const model = resolveModelForProvider(params.model, { provider: 'openai' });
    const reasoningModel = isOpenAiReasoningModel(model);
    const instructions = flattenText(params.system);
    const body = {
      model,
      ...(instructions ? { instructions } : {}),
      input: toResponsesInput(params.messages, { includeReasoning: reasoningModel }),
      max_output_tokens: resolveOpenAiResponsesMaxOutputTokens({
        maxTokens: params.max_tokens,
        model,
        caps,
      }),
      store: false,
      ...(stream ? { stream: true } : {}),
    };
    if (reasoningModel) {
      if (params.tools?.length) body.include = ['reasoning.encrypted_content'];
      const effort = mapOpenAiReasoningEffort(
        params.output_config?.effort ?? (params.tools?.length ? 'low' : null),
        model
      );
      if (effort) body.reasoning = { effort };
    }
    const cacheKey = normalizePromptCacheKey(params.cacheKey);
    if (cacheKey) body.prompt_cache_key = cacheKey;
    if (params.tools?.length && caps.supportsTools) {
      body.tools = params.tools.map(t => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.input_schema,
        strict: false,
      }));
    }
    const schema = params.output_config?.format?.schema;
    if (schema) {
      body.text = {
        format: {
          type: 'json_schema',
          name: 'centinela_output',
          strict: true,
          schema: sanitizeOpenAiStrictSchema(schema),
        },
      };
    }
    return body;
  }

  async function post(params, { stream = false } = {}) {
    const body = buildBody(params, { stream });
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        ...(stream ? { accept: 'text/event-stream' } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`centinela: openai API failed with ${response.status}: ${await response.text()}`);
    }
    if (!stream) {
      return parseOpenAiResponsesPayload(await response.json(), { fallbackModel: body.model });
    }
    const readTimeoutMs = isOpenAiReasoningModel(body.model)
      ? reasoningReadTimeoutMs
      : sseReadTimeoutMs;
    return parseOpenAiResponsesSse(response, { fallbackModel: body.model, readTimeoutMs });
  }

  const create = params => post(params, { stream: false });

  return {
    provider: 'openai',
    capabilities: caps,
    messages: { create },
    beta: {
      messages: {
        stream: params => ({ finalMessage: () => post(params, { stream: true }) }),
      },
    },
  };
}

/** Instantiates a zero-SDK HTTP provider model (`anthropic`, `openai`, `gemini`, or `github-models`). */
export function createFetchProvider({ provider, env = {}, fetchImpl = fetch, config = {} }) {
  if (provider === 'anthropic') {
    return createAnthropicFetchModel({
      apiKey: env.ANTHROPIC_API_KEY,
      baseUrl: env.ANTHROPIC_BASE_URL || ANTHROPIC_API,
      fetchImpl,
    });
  }
  if (provider === 'openai') {
    const baseUrl = String(env.OPENAI_BASE_URL ?? '').trim() || OPENAI_API;
    const apiMode = config?.ai?.openaiApi ?? 'auto';
    const useResponses =
      apiMode === 'responses' || (apiMode === 'auto' && isOfficialOpenAiBaseUrl(baseUrl));
    return useResponses
      ? createOpenAiResponsesModel({ apiKey: env.OPENAI_API_KEY, baseUrl, fetchImpl })
      : createOpenAiFetchModel({
          apiKey: env.OPENAI_API_KEY,
          baseUrl,
          provider: 'openai',
          fetchImpl,
        });
  }
  if (provider === 'github-models') {
    return createOpenAiFetchModel({
      apiKey: env.GITHUB_MODELS_TOKEN,
      baseUrl: env.GITHUB_MODELS_BASE_URL || GITHUB_MODELS_API,
      provider: 'github-models',
      fetchImpl,
    });
  }
  if (provider === 'gemini') {
    return createGeminiFetchModel({
      apiKey: env.GEMINI_API_KEY,
      baseUrl: env.GEMINI_BASE_URL || GEMINI_API,
      fetchImpl,
    });
  }
  throw new Error(`centinela: unsupported AI provider "${provider}"`);
}
