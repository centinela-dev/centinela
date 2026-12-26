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
  entry('claude-3-5-sonnet-latest', 'anthropic', '2025-10-28', 'claude-sonnet-5-5', ANTHROPIC_SOURCE),
  entry('claude-3-opus-20240229', 'anthropic', '2026-01-05', 'claude-opus-4-8', ANTHROPIC_SOURCE),
  entry('claude-3-5-haiku-20241022', 'anthropic', '2026-02-19', 'claude-haiku-4-5-20251001', ANTHROPIC_SOURCE),
  entry('claude-3-5-haiku-latest', 'anthropic', '2026-02-19', 'claude-haiku-4-5-20251001', ANTHROPIC_SOURCE),
  entry('claude-3-7-sonnet-20250219', 'anthropic', '2026-02-19', 'claude-sonnet-5-5', ANTHROPIC_SOURCE),
  entry('claude-3-7-sonnet-latest', 'anthropic', '2026-02-19', 'claude-sonnet-5-5', ANTHROPIC_SOURCE),
  entry('claude-3-haiku-20240307', 'anthropic', '2026-04-20', 'claude-haiku-4-5-20251001', ANTHROPIC_SOURCE),
  entry('claude-sonnet-4-0', 'anthropic', '2026-06-15', 'claude-sonnet-5-5', ANTHROPIC_SOURCE),
  entry('claude-sonnet-4-20250514', 'anthropic', '2026-06-15', 'claude-sonnet-5-5', ANTHROPIC_SOURCE),
  entry('claude-opus-4-0', 'anthropic', '2026-06-15', 'claude-opus-4-8', ANTHROPIC_SOURCE),
  entry('claude-opus-4-20250514', 'anthropic', '2026-06-15', 'claude-opus-4-8', ANTHROPIC_SOURCE),
  entry('claude-opus-4-1', 'anthropic', '2026-08-05', 'claude-opus-4-8', ANTHROPIC_SOURCE),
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
export const PROVIDER_PREFIXES = Object.freeze({
  openai: Object.freeze(['openai/', 'openai:']),
  anthropic: Object.freeze(['anthropic/', 'anthropic:']),
  google: Object.freeze(['google/', 'google:', 'gemini/', 'gemini:', 'models/']),
});
export const CONTEXT_REQUIRED_IDS = new Set(['o1', 'o3']);

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COMMENT_LINE = /^\s*(?:\/\/|\*(?:\s|$|\/)|#(?!\s*define\b|!?\[|#*\"))/;
const CONFIG_COMMENT_LINE = /^\s*(?:\/\/|\*(?:\s|$|\/)|#)/;
const MODEL_CONTEXT_RE =
  /(?:^|[^A-Za-z])(?:(?:models?|openai|openAI|openAi|llm|Models?|OpenAI|OpenAi|Llm)(?=$|[^a-z])|(?:MODELS?|OPENAI|LLM)(?=$|[^A-Za-z]|[A-Z][a-z]))|[A-Za-z](?:Models?|OpenAI|OpenAi|Llm)(?=$|[^a-z])|[a-z]LLM(?=$|[^a-z])/;
const PY_STRING_PREFIXES = new Set(['r', 'f', 'b', 'u', 'rf', 'fr', 'rb', 'br']);
const REGEX_PREFIX_CHARS = new Set([
  '=', '(', ',', ':', '[', '{', ';', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%',
]);
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'await', 'yield', 'new', 'else', 'do',
]);
const REGEX_FLAGS_RE = /^[dgimsuvy]*$/;
const REGEX_FOLLOW_KEYWORDS = new Set(['in', 'instanceof', 'of']);
const RUST_LIFETIME_PREV = new Set(['&', '<', ':', '+', ',']);
const RUST_LIFETIME_AFTER = new Set(['>', ')', ',', '+', ';', '{', '}', ']', '=']);
const RUST_LIFETIME_HEURISTIC_AFTER = new Set(['>', ')', '+']);
const RUST_LIFETIME_COMMON_RE = /^(?:static|_[0-9]*|[a-z])$/;
const REGEX_LITERAL_EXTENSIONS = [
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.vue',
  '.svelte',
  '.astro',
  '.rb',
  '.pl',
  '.pm',
  '.awk',
];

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

function isRegexLiteralFile(filename = '') {
  const base = basenameLower(filename);
  return REGEX_LITERAL_EXTENSIONS.some(ext => base.endsWith(ext));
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

function isIdentChar(ch) {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  );
}

function isSingleQuotePrefixBlocked(text, i) {
  if (i === 0) return false;
  const prev = text[i - 1];
  if (!/[A-Za-z0-9_&<]/.test(prev)) return false;
  if (prev === '&' || prev === '<' || /[0-9_]/.test(prev)) return true;
  // Allow standalone Python string prefixes (r'...', f'...', fr'...', etc.).
  let start = i;
  while (start > 0 && i - start < 3 && /[A-Za-z]/.test(text[start - 1])) start--;
  const len = i - start;
  if (len === 0 || len > 2) return true;
  if (start > 0 && /[A-Za-z0-9_&<]/.test(text[start - 1])) return true;
  return !PY_STRING_PREFIXES.has(text.slice(start, i).toLowerCase());
}

function rustLifetimeEnd(text, i, prevNonSpace, strictRust) {
  if (!RUST_LIFETIME_PREV.has(prevNonSpace)) return -1;
  const first = text[i + 1];
  if (!first || !/[A-Za-z_]/.test(first)) return -1;
  let end = i + 2;
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end++;
  const name = text.slice(i + 1, end);
  const allowAll = strictRust || prevNonSpace === '&' || prevNonSpace === '<';
  if (!allowAll && !RUST_LIFETIME_COMMON_RE.test(name)) return -1;
  const afterSet = allowAll ? RUST_LIFETIME_AFTER : RUST_LIFETIME_HEURISTIC_AFTER;
  const next = text[end];
  if (!next) return allowAll ? end : -1;
  if (afterSet.has(next)) return end;
  if (next === ' ' || next === '\t') {
    let k = end;
    while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
    if ((k >= text.length && allowAll) || afterSet.has(text[k])) return end;
  }
  return -1;
}

function tryScanRegexLiteral(text, i, prevNonSpace) {
  // Reject Python PEP 570 positional-only parameter separator: `def f(a, /, b)` or `def f(a, /)`.
  if (prevNonSpace === ',') {
    const next = text[i + 1];
    if ((next === ',' || next === ')') && text[i + 2] !== '/') {
      return { end: -1, scanned: 1, unclosed: false };
    }
    if (next === ' ' || next === '\t') {
      let k = i + 1;
      while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
      if (text[k] === ',' || text[k] === ')') {
        return { end: -1, scanned: k - i, unclosed: false };
      }
    }
  }
  let j = i + 1;
  let inClass = false;
  let closed = false;
  let sawHtmlTagBoundary = false;
  while (j < text.length) {
    const c = text[j];
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === ']' && inClass) inClass = false;
    else if (c === '>' && !inClass && text[j + 1] === '<') sawHtmlTagBoundary = true;
    else if (c === '/' && !inClass) {
      closed = true;
      break;
    }
    j++;
  }
  const scanned = j - i;
  if (!closed) return { end: -1, scanned, unclosed: true };
  if (sawHtmlTagBoundary || text[j + 1] === '>') {
    return { end: -1, scanned, unclosed: false };
  }
  let f = j + 1;
  while (f < text.length && isIdentChar(text[f])) f++;
  if (f > j + 1 && !REGEX_FLAGS_RE.test(text.slice(j + 1, f))) {
    return { end: -1, scanned: f - i, unclosed: false };
  }
  let after = f;
  while (after < text.length && (text[after] === ' ' || text[after] === '\t')) after++;
  if (text[j - 1] === '<' && text[after] === '>') {
    return { end: -1, scanned: after - i, unclosed: false };
  }
  if (after < text.length && /[0-9]/.test(text[after])) {
    return { end: -1, scanned: after - i, unclosed: false };
  }
  if (after < text.length && /[A-Za-z_$]/.test(text[after])) {
    let wEnd = after + 1;
    while (wEnd < text.length && isIdentChar(text[wEnd])) wEnd++;
    if (!REGEX_FOLLOW_KEYWORDS.has(text.slice(after, wEnd))) {
      return { end: -1, scanned: wEnd - i, unclosed: false };
    }
  }
  return { end: j, scanned, unclosed: false };
}

/** Linear-time scanner for quoted literals, skipping comments/regexes and recovering from lone quotes. */
function extractQuotedLiterals(
  text,
  { isConfig = false, isYaml = false, allowRegex = !isConfig && !isYaml, allowRustLifetime } = {}
) {
  const literals = [];
  const unclosed = new Set();
  const unclosedRaw = new Set();
  let unclosedRegex = false;
  let regexWastedChars = 0;
  let seenNonSpace = false;
  let prevNonSpace = '';
  let inWord = false;
  let lastWordStart = -1;
  let lastWordEnd = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) break;
      inWord = false;
      i = close + 1;
      continue;
    }

    if (ch === '<' && text[i + 1] === '!' && text[i + 2] === '-' && text[i + 3] === '-') {
      const close = text.indexOf('-->', i + 4);
      if (close < 0) break;
      inWord = false;
      i = close + 2;
      continue;
    }

    if (ch === '/' && text[i + 1] === '/') {
      if (i === 0 || text[i - 1] !== ':') break;
      inWord = false;
      lastWordStart = -1;
      prevNonSpace = '/';
      seenNonSpace = true;
      i++;
      continue;
    }

    if (ch === '/' && allowRegex && !unclosedRegex && regexWastedChars <= text.length) {
      const canStartRegex =
        prevNonSpace === '' ||
        REGEX_PREFIX_CHARS.has(prevNonSpace) ||
        (lastWordStart >= 0 && REGEX_PREFIX_KEYWORDS.has(text.slice(lastWordStart, lastWordEnd)));
      if (canStartRegex) {
        const probe = tryScanRegexLiteral(text, i, prevNonSpace);
        if (probe.end >= 0) {
          inWord = false;
          lastWordStart = -1;
          prevNonSpace = '/';
          seenNonSpace = true;
          i = probe.end;
          continue;
        }
        regexWastedChars += probe.scanned;
        if (probe.unclosed) unclosedRegex = true;
      }
    }

    if (ch === '#') {
      let k = i;
      while (k < text.length && text[k] === '#') k++;
      const hashes = k - i;
      if (!isConfig && !isYaml && text[k] === '"') {
        const delim = `"${'#'.repeat(hashes)}`;
        const close = hashes <= 4 && !unclosedRaw.has(hashes) ? text.indexOf(delim, k + 1) : -1;
        if (close >= 0) {
          seenNonSpace = true;
          inWord = false;
          lastWordStart = -1;
          literals.push(text.slice(k + 1, close));
          prevNonSpace = '#';
          i = close + hashes;
          continue;
        }
        // Unclosed #+" after whitespace or at line start is a # comment, not a Swift raw string.
        if (!seenNonSpace || /\s/.test(text[i - 1])) break;
        if (hashes <= 4) unclosedRaw.add(hashes);
        seenNonSpace = true;
        inWord = false;
        lastWordStart = -1;
        prevNonSpace = '"';
        i = k;
        continue;
      }
      if (isConfig || isYaml) {
        if (!seenNonSpace || /\s/.test(text[i - 1])) break;
      } else if (
        (seenNonSpace && /\s/.test(text[i - 1])) ||
        (!seenNonSpace && !/^(?:\s*define\b|!?\[)/.test(text.slice(i + 1, i + 16)))
      ) {
        break;
      }
      seenNonSpace = true;
      inWord = false;
      lastWordStart = -1;
      prevNonSpace = '#';
      i = k - 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      seenNonSpace = true;
      if (ch === "'") {
        if (isSingleQuotePrefixBlocked(text, i)) {
          inWord = false;
          lastWordStart = -1;
          prevNonSpace = ch;
          continue;
        }
        const lifetimeEnd =
          allowRustLifetime !== false && !isConfig && !isYaml
            ? rustLifetimeEnd(text, i, prevNonSpace, allowRustLifetime === true)
            : -1;
        if (lifetimeEnd > i) {
          inWord = false;
          lastWordStart = -1;
          prevNonSpace = text[lifetimeEnd - 1];
          i = lifetimeEnd - 1;
          continue;
        }
      }
      if (unclosed.has(ch)) {
        inWord = false;
        lastWordStart = -1;
        prevNonSpace = ch;
        continue;
      }
      const allowBackslashEscape = ch === '"' || (ch === "'" && !isConfig && !isYaml);
      let j = i + 1;
      let closed = false;
      let hasEscape = false;
      while (j < text.length) {
        const c = text[j];
        if (allowBackslashEscape && c === '\\') {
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
      inWord = false;
      lastWordStart = -1;
      prevNonSpace = ch;
      if (closed) {
        const raw = text.slice(i + 1, j);
        literals.push(hasEscape ? unescapeQuoted(raw) : raw);
        i = j;
      } else {
        unclosed.add(ch);
      }
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      inWord = false;
    } else {
      seenNonSpace = true;
      prevNonSpace = ch;
      if (isIdentChar(ch)) {
        if (!inWord) {
          inWord = true;
          lastWordStart = i;
        }
        lastWordEnd = i + 1;
      } else {
        inWord = false;
        lastWordStart = -1;
      }
    }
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

function resolveModelEntry(token, byId, getModelContext) {
  let item = byId.get(token);
  let hasProviderPrefix = false;
  if (!item) {
    const slash = token.indexOf('/');
    const colon = token.indexOf(':');
    const sep = slash >= 0 && colon >= 0 ? Math.min(slash, colon) : slash >= 0 ? slash : colon;
    if (sep > 0) {
      const prefixWithSep = token.slice(0, sep + 1);
      const rest = token.slice(sep + 1);
      if (!rest.includes('/') && !rest.includes(':')) {
        const candidate = byId.get(rest);
        if (candidate && PROVIDER_PREFIXES[candidate.provider]?.includes(prefixWithSep)) {
          item = candidate;
          hasProviderPrefix = true;
        }
      }
    }
  }
  if (!item) return null;
  if (CONTEXT_REQUIRED_IDS.has(item.id) && !hasProviderPrefix && !getModelContext()) {
    return null;
  }
  return item;
}

/** Finds unique retired or soon-to-retire catalog entries referenced on a single added line. */
export function findRetiredModelsOnLine(
  text,
  {
    isConfig = false,
    isYaml = false,
    allowRegex = !isConfig && !isYaml,
    allowRustLifetime,
    byId = MODEL_LIFECYCLE_BY_ID,
  } = {}
) {
  if (!text || (isConfig || isYaml ? CONFIG_COMMENT_LINE : COMMENT_LINE).test(text)) return [];
  const candidates = extractQuotedLiterals(text, {
    isConfig,
    isYaml,
    allowRegex,
    allowRustLifetime,
  });
  if (isConfig || isYaml) {
    candidates.push(...extractConfigTokens(text, isYaml));
  }
  let modelContext;
  const getModelContext = () => {
    if (modelContext === undefined) modelContext = MODEL_CONTEXT_RE.test(text);
    return modelContext;
  };
  const found = [];
  const seen = new Set();
  for (const token of candidates) {
    const matched = resolveModelEntry(token, byId, getModelContext);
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
    const allowRegex = !isConfig && !isYaml && isRegexLiteralFile(file.filename);
    const allowRustLifetime = basenameLower(file.filename).endsWith('.rs');
    for (const { line, text } of addedLines(file.patch)) {
      const matches = findRetiredModelsOnLine(text, {
        isConfig,
        isYaml,
        allowRegex,
        allowRustLifetime,
        byId,
      });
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
