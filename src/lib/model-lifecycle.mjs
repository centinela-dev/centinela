import { addedLines, matcher } from './core.mjs';

/**
 * Curated catalog of commonly used first-party provider API text, reasoning, and TTS model IDs
 * (aliases and dated snapshots) with an official announced retirement or auto-routing date.
 * Not exhaustive. Dates reflect each provider's own API, not Bedrock, Vertex AI, or Azure OpenAI.
 */
export const MODEL_LIFECYCLE_CHECKED_AT = '2026-12-26';

const OPENAI_SOURCE = 'https://developers.openai.com/api/docs/deprecations';
const ANTHROPIC_SOURCE = 'https://platform.claude.com/docs/en/about-claude/model-deprecations';
const GOOGLE_SOURCE = 'https://aistudio.google.com/docs/deprecations';

const entry = (id, provider, retiresOn, replacement, source) =>
  Object.freeze({ id, provider, retiresOn, replacement, source });

export const MODEL_LIFECYCLE = Object.freeze([
  // OpenAI
  entry('gpt-5-codex', 'openai', '2026-07-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-5-chat-latest', 'openai', '2026-07-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-5.1-codex', 'openai', '2026-07-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-5.2-codex', 'openai', '2026-07-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-4.1-nano', 'openai', '2026-10-23', 'gpt-5.6-luna', OPENAI_SOURCE),
  entry('gpt-4.1-nano-2025-04-14', 'openai', '2026-10-23', 'gpt-5.6-luna', OPENAI_SOURCE),
  entry('gpt-4o-2024-05-13', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-4', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-4-0613', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-4-1106-preview', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-4-turbo', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-4-turbo-2024-04-09', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('gpt-3.5-turbo', 'openai', '2026-10-23', 'gpt-5.6-terra', OPENAI_SOURCE),
  entry('gpt-3.5-turbo-0125', 'openai', '2026-10-23', 'gpt-5.6-terra', OPENAI_SOURCE),
  entry('o1', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('o1-2024-12-17', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('o1-pro', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('o1-pro-2025-03-19', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('o3-mini', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('o3-mini-2025-01-31', 'openai', '2026-10-23', 'gpt-5.6-sol', OPENAI_SOURCE),
  entry('o4-mini', 'openai', '2026-10-23', 'gpt-5.6-terra', OPENAI_SOURCE),
  entry('o4-mini-2025-04-16', 'openai', '2026-10-23', 'gpt-5.6-terra', OPENAI_SOURCE),
  entry('gpt-5', 'openai', '2026-12-11', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('gpt-5-2025-08-07', 'openai', '2026-12-11', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('gpt-5-mini', 'openai', '2026-12-11', 'gpt-6.1-terra', OPENAI_SOURCE),
  entry('gpt-5-mini-2025-08-07', 'openai', '2026-12-11', 'gpt-6.1-terra', OPENAI_SOURCE),
  entry('gpt-5-nano', 'openai', '2026-12-11', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-5-nano-2025-08-07', 'openai', '2026-12-11', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-5-pro', 'openai', '2026-12-11', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('gpt-5-pro-2025-10-06', 'openai', '2026-12-11', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('o3', 'openai', '2026-12-11', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('o3-2025-04-16', 'openai', '2026-12-11', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('o3-pro', 'openai', '2026-12-11', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('o3-pro-2025-06-10', 'openai', '2026-12-11', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('gpt-4o-mini-tts', 'openai', '2027-01-06', 'gpt-realtime-2.1-mini', OPENAI_SOURCE),
  entry('gpt-4.1', 'openai', '2027-01-14', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-4.1-2025-04-14', 'openai', '2027-01-14', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-4.1-mini', 'openai', '2027-01-14', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-4.1-mini-2025-04-14', 'openai', '2027-01-14', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-4o', 'openai', '2027-01-14', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-4o-2024-08-06', 'openai', '2027-01-14', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-4o-2024-11-20', 'openai', '2027-01-14', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-4o-mini', 'openai', '2027-01-14', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-4o-mini-2024-07-18', 'openai', '2027-01-14', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-5.1', 'openai', '2027-04-01', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('gpt-5.1-2025-11-13', 'openai', '2027-04-01', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('gpt-5.3-codex', 'openai', '2027-04-01', 'gpt-6.2-sol', OPENAI_SOURCE),
  entry('gpt-5.4-nano', 'openai', '2027-04-01', 'gpt-6-luna', OPENAI_SOURCE),
  entry('gpt-5.4-nano-2026-03-17', 'openai', '2027-04-01', 'gpt-6-luna', OPENAI_SOURCE),

  // Anthropic
  entry('claude-3-5-sonnet-20240620', 'anthropic', '2025-10-28', 'claude-sonnet-5-5', ANTHROPIC_SOURCE),
  entry('claude-3-5-sonnet-20241022', 'anthropic', '2025-10-28', 'claude-sonnet-5-5', ANTHROPIC_SOURCE),
  entry('claude-3-opus-20240229', 'anthropic', '2026-01-05', 'claude-opus-4-8', ANTHROPIC_SOURCE),
  entry('claude-3-5-haiku-20241022', 'anthropic', '2026-02-19', 'claude-haiku-4-5-20251001', ANTHROPIC_SOURCE),
  entry('claude-3-7-sonnet-20250219', 'anthropic', '2026-02-19', 'claude-sonnet-5-5', ANTHROPIC_SOURCE),
  entry('claude-3-haiku-20240307', 'anthropic', '2026-04-20', 'claude-haiku-4-5-20251001', ANTHROPIC_SOURCE),
  entry('claude-sonnet-4-20250514', 'anthropic', '2026-06-15', 'claude-sonnet-5-5', ANTHROPIC_SOURCE),
  entry('claude-opus-4-20250514', 'anthropic', '2026-06-15', 'claude-opus-4-8', ANTHROPIC_SOURCE),
  entry('claude-opus-4-1-20250805', 'anthropic', '2026-08-05', 'claude-opus-4-8', ANTHROPIC_SOURCE),
  entry('claude-sonnet-4-5', 'anthropic', '2026-11-30', 'claude-sonnet-5-6', ANTHROPIC_SOURCE),
  entry('claude-sonnet-4-5-20250929', 'anthropic', '2026-11-30', 'claude-sonnet-5-6', ANTHROPIC_SOURCE),
  entry('claude-opus-4-5', 'anthropic', '2027-01-22', 'claude-opus-5-5', ANTHROPIC_SOURCE),
  entry('claude-opus-4-5-20251101', 'anthropic', '2027-01-22', 'claude-opus-5-5', ANTHROPIC_SOURCE),

  // Google Gemini
  entry('gemini-2.0-flash', 'google', '2026-06-01', 'gemini-3.6-flash', GOOGLE_SOURCE),
  entry('gemini-2.0-flash-001', 'google', '2026-06-01', 'gemini-3.6-flash', GOOGLE_SOURCE),
  entry('gemini-2.0-flash-lite', 'google', '2026-06-01', 'gemini-3.1-flash-lite', GOOGLE_SOURCE),
  entry('gemini-2.0-flash-lite-001', 'google', '2026-06-01', 'gemini-3.1-flash-lite', GOOGLE_SOURCE),
  entry('gemini-2.5-pro', 'google', '2026-12-01', 'gemini-3.8-flash', GOOGLE_SOURCE),
  entry('gemini-2.5-flash', 'google', '2026-12-01', 'gemini-3.5-flash-lite', GOOGLE_SOURCE),
  entry('gemini-2.5-pro-preview-tts', 'google', '2027-01-30', 'gemini-3.8-flash-tts', GOOGLE_SOURCE),
  entry('gemini-2.5-flash-preview-tts', 'google', '2027-01-30', 'gemini-3.8-flash-tts', GOOGLE_SOURCE),
]);

export const MODEL_LIFECYCLE_BY_ID = new Map(MODEL_LIFECYCLE.map(item => [item.id, item]));
export const PROVIDER_PREFIXES = new Set(['openai', 'anthropic', 'google', 'gemini', 'models']);
export const CONTEXT_REQUIRED_IDS = new Set(['o1', 'o3']);

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|<!--|#(?!\s*define\b))/;
const MODEL_CONTEXT_RE = /\b(?:models?|openai|llm)\b/i;

const CONFIG_EXTENSIONS = [
  '.yml',
  '.yaml',
  '.properties',
  '.ini',
  '.cfg',
  '.conf',
  '.toml',
  '.sh',
  '.bash',
  '.zsh',
  '.dockerfile',
];
const DOC_EXT_RE = /\.(?:md|mdx|markdown)$/i;
const CHANGELOG_BASE_RE =
  /^(?:changelog|changes|history|release[_-]notes)(?:$|[-_][^.]*$|\.(?:txt|rst|adoc|asciidoc|org|md|mdx|markdown)$|[-_][^.]*\.(?:txt|rst|adoc|asciidoc|org|md|mdx|markdown)$)/i;

const CONFIG_ASSIGN =
  /^\s*(?:(?:export|ENV)\s+)?[\w.-]+\s*[:=]\s*([^\s"'`#;,})[\]]+)\s*(?:(?:#|\/\/).*)?$/;
const YAML_ASSIGN = /^\s*(?:-\s+)?[\w.-]+\s*:\s*([^\s"'`#;,})[\]]+)\s*(?:#.*)?$/;
const YAML_LIST_ITEM = /^\s*-\s+([^\s"'`#[\]]+)\s*(?:#.*)?$/;
const YAML_FLOW_SEQ = /^\s*(?:-\s+|(?:-\s+)?[\w.-]+\s*:\s*)\[([^\]]*)\]\s*(?:#.*)?$/;

function basenameLower(filename = '') {
  const parts = String(filename).split(/[\\/]/);
  return (parts.at(-1) ?? '').toLowerCase();
}

function isYamlFile(filename = '') {
  const base = basenameLower(filename);
  return base.endsWith('.yml') || base.endsWith('.yaml');
}

export function isConfigFile(filename = '') {
  const base = basenameLower(filename);
  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    base === 'dockerfile' ||
    base.startsWith('dockerfile.')
  ) {
    return true;
  }
  return CONFIG_EXTENSIONS.some(ext => base.endsWith(ext));
}

export function isSkippedDocPath(filename = '') {
  const base = basenameLower(filename);
  return DOC_EXT_RE.test(base) || CHANGELOG_BASE_RE.test(base);
}

function normalizeNow(now) {
  let ms;
  if (typeof now === 'number') ms = now;
  else if (now instanceof Date) ms = now.getTime();
  else if (typeof now === 'string') ms = Date.parse(now);
  else ms = Number.NaN;
  if (!Number.isFinite(ms)) throw new Error('centinela: invalid now timestamp');
  return ms;
}

function parseIsoDateUtc(retiresOn) {
  if (typeof retiresOn !== 'string') {
    throw new Error(`centinela: invalid retiresOn date "${retiresOn}"`);
  }
  const match = retiresOn.match(ISO_DATE_RE);
  if (!match) throw new Error(`centinela: invalid retiresOn date "${retiresOn}"`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  if (
    !Number.isFinite(ms) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`centinela: invalid retiresOn date "${retiresOn}"`);
  }
  return ms;
}

/** Severity and UTC calendar days remaining until a model's official retirement date. */
export function modelRetirementSeverity(retiresOn, now = Date.now()) {
  const retireMs = parseIsoDateUtc(retiresOn);
  const nowMs = normalizeNow(now);
  const todayUtcMs = Math.floor(nowMs / MS_PER_DAY) * MS_PER_DAY;
  const daysUntil = Math.round((retireMs - todayUtcMs) / MS_PER_DAY);
  const severity = daysUntil <= 0 ? 'blocking' : daysUntil <= 60 ? 'maintainer' : 'suggestion';
  return { severity, daysUntil };
}

function unescapeQuoted(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length) out += text[++i];
    else out += text[i];
  }
  return out;
}

/** Linear-time scanner for quoted literals, skipping inline comments and recovering from lone quotes. */
function extractQuotedLiterals(text) {
  const literals = [];
  const unclosed = new Set();
  let seenNonSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/' && (i === 0 || text[i - 1] !== ':')) break;
    if (ch === '#' && seenNonSpace && /\s/.test(text[i - 1])) break;
    if (ch === "'" || ch === '"' || ch === '`') {
      seenNonSpace = true;
      if (unclosed.has(ch)) continue;
      let j = i + 1;
      let closed = false;
      let hasEscape = false;
      while (j < text.length) {
        const c = text[j];
        if (c === '\\') {
          hasEscape = true;
          j += 2;
          continue;
        }
        if (c === ch) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        const raw = text.slice(i + 1, j);
        literals.push(hasEscape ? unescapeQuoted(raw) : raw);
        i = j;
      } else {
        unclosed.add(ch);
      }
      continue;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') seenNonSpace = true;
  }
  return literals;
}

function extractConfigTokens(text, isYaml) {
  const tokens = [];
  if (isYaml) {
    const flow = text.match(YAML_FLOW_SEQ);
    if (flow) {
      for (const part of flow[1].split(',')) {
        const trimmed = part.trim();
        if (trimmed) tokens.push(trimmed);
      }
      return tokens;
    }
    const yamlAssign = text.match(YAML_ASSIGN);
    if (yamlAssign) {
      tokens.push(yamlAssign[1]);
      return tokens;
    }
    const listItem = text.match(YAML_LIST_ITEM);
    if (listItem) {
      tokens.push(listItem[1]);
      return tokens;
    }
  }
  const assign = text.match(CONFIG_ASSIGN);
  if (assign) tokens.push(assign[1]);
  return tokens;
}

function resolveModelEntry(token, byId, lineText) {
  let item = byId.get(token);
  let hasProviderPrefix = false;
  if (!item) {
    const slash = token.indexOf('/');
    const sep = slash >= 0 ? slash : token.indexOf(':');
    if (sep > 0) {
      const prefix = token.slice(0, sep);
      const rest = token.slice(sep + 1);
      if (PROVIDER_PREFIXES.has(prefix) && !rest.includes('/') && !rest.includes(':')) {
        item = byId.get(rest);
        if (item) hasProviderPrefix = true;
      }
    }
  }
  if (!item) return null;
  if (CONTEXT_REQUIRED_IDS.has(item.id) && !hasProviderPrefix && !MODEL_CONTEXT_RE.test(lineText)) {
    return null;
  }
  return item;
}

/** Finds unique retired or soon-to-retire catalog entries referenced on a single added line. */
export function findRetiredModelsOnLine(
  text,
  { isConfig = false, isYaml = false, byId = MODEL_LIFECYCLE_BY_ID } = {}
) {
  if (!text || COMMENT_LINE.test(text)) return [];
  const candidates = extractQuotedLiterals(text);
  if (isConfig || isYaml) {
    candidates.push(...extractConfigTokens(text, isYaml));
  }
  const found = [];
  const seen = new Set();
  for (const token of candidates) {
    const matched = resolveModelEntry(token, byId, text);
    if (!matched || seen.has(matched.id)) continue;
    seen.add(matched.id);
    found.push(matched);
  }
  return found;
}

/** Deterministic check flagging added lines that reference retired or soon-to-retire AI models. */
export function checkRetiredModels({
  files = [],
  config,
  now = Date.now(),
  catalog = MODEL_LIFECYCLE,
} = {}) {
  const nowMs = normalizeNow(now);
  const byId =
    catalog === MODEL_LIFECYCLE
      ? MODEL_LIFECYCLE_BY_ID
      : new Map(catalog.map(item => [item.id, item]));
  const isTest = matcher(config?.paths?.tests ?? []);
  const results = [];

  for (const file of files) {
    if (!file || file.status === 'removed' || !file.patch) continue;
    if (isTest(file.filename) || isSkippedDocPath(file.filename)) continue;
    const isConfig = isConfigFile(file.filename);
    const isYaml = isYamlFile(file.filename);
    for (const { line, text } of addedLines(file.patch)) {
      const matches = findRetiredModelsOnLine(text, { isConfig, isYaml, byId });
      for (const matched of matches) {
        const { severity, daysUntil } = modelRetirementSeverity(matched.retiresOn, nowMs);
        results.push({
          id: 'model-retired',
          severity,
          params: {
            model: matched.id,
            provider: matched.provider,
            retiresOn: matched.retiresOn,
            replacement: matched.replacement,
            source: matched.source,
            checkedAt: MODEL_LIFECYCLE_CHECKED_AT,
            daysUntil,
          },
          file: file.filename,
          line,
        });
      }
    }
  }
  return results;
}
