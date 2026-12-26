export const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
export const DEFAULT_RETRIES = 3;
export const DEFAULT_BASE_DELAY_MS = 1_000;
export const DEFAULT_MAX_DELAY_MS = 60_000;

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stripCrlf = value => String(value).replace(/[\r\n]+/g, '');

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value == null ? null : String(value);
  }
  return null;
}

function isTimeoutError(error, attemptSignal) {
  if (attemptSignal?.aborted) return true;
  const name = error?.name;
  const causeName = error?.cause?.name;
  const code = error?.cause?.code ?? error?.code;
  return (
    name === 'TimeoutError' ||
    name === 'HeadersTimeoutError' ||
    name === 'BodyTimeoutError' ||
    causeName === 'TimeoutError' ||
    causeName === 'HeadersTimeoutError' ||
    causeName === 'BodyTimeoutError' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  );
}

/**
 * Parses a `Retry-After` header value (delta-seconds or HTTP-date) into milliseconds.
 * Rejects empty, negative, or non-finite numbers before `Date.parse` so values like `"-1"`
 * never fall through to V8's legacy date parser.
 */
export function parseRetryAfterMs(value, now = Date.now()) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  if (trimmed === '') return null;
  const seconds = Number(trimmed);
  if (!Number.isNaN(seconds)) {
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1_000) : null;
  }
  const ts = Date.parse(trimmed);
  return Number.isNaN(ts) ? null : Math.max(0, Math.round(ts - now));
}

/** Returns true for transient HTTP failures and rate-limited 403 responses (never plain 403). */
export function isRetryableResponse(response) {
  if (!response || response.ok) return false;
  if (RETRYABLE_STATUSES.has(response.status)) return true;
  if (response.status === 403) {
    const remaining = getHeader(response.headers, 'x-ratelimit-remaining')?.trim();
    const retryAfter = getHeader(response.headers, 'retry-after')?.trim();
    return remaining === '0' || Boolean(retryAfter);
  }
  return false;
}

/**
 * Computes the wait before the 1-based `attempt` retry, or returns `null` when a rate-limit
 * header explicitly asks to wait longer than `maxDelayMs` (signaling callers to fail fast).
 */
export function retryDelayMs({
  attempt,
  response = null,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  now = () => Date.now(),
  random = Math.random,
} = {}) {
  const currentNow = typeof now === 'function' ? now() : now;
  if (response) {
    const retryAfterMs = parseRetryAfterMs(getHeader(response.headers, 'retry-after'), currentNow);
    if (retryAfterMs !== null) {
      return retryAfterMs > maxDelayMs ? null : retryAfterMs;
    }
    const remaining = getHeader(response.headers, 'x-ratelimit-remaining')?.trim() ?? null;
    const resetApplies =
      (response.status === 429 && (remaining === null || remaining === '' || remaining === '0')) ||
      (response.status === 403 && remaining === '0');
    if (resetApplies) {
      const rawReset = getHeader(response.headers, 'x-ratelimit-reset')?.trim();
      if (rawReset) {
        const resetVal = Number(rawReset);
        if (Number.isFinite(resetVal) && resetVal > 0) {
          // OpenRouter reports epoch milliseconds (>= 1e12); GitHub reports epoch seconds.
          const resetEpochMs = resetVal >= 1e12 ? resetVal : resetVal * 1_000;
          const resetMs = Math.max(0, Math.round(resetEpochMs - currentNow));
          return resetMs > maxDelayMs ? null : resetMs;
        }
      }
    }
  }
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(cap * (0.5 + random() * 0.5));
}

/** Strips userinfo, query parameters, fragments, and newlines from a URL or `Request` for safe logging. */
export function sanitizeUrlForLog(url) {
  const raw =
    typeof url === 'string' ? url : url instanceof URL ? url.href : (url?.url ?? String(url ?? ''));
  try {
    const parsed = new URL(raw);
    return stripCrlf(`${parsed.origin}${parsed.pathname}`);
  } catch {
    return stripCrlf(
      raw
        .split('#')[0]
        .split('?')[0]
        .replace(/\/\/[^/@]*@/, '//')
        .replace(/^[^/@\s]+@/, '')
    );
  }
}

/** Builds a safe error label from structured fields only (never `error.message`). */
export function formatRetryError(error) {
  const name = typeof error?.name === 'string' && error.name.trim() ? error.name.trim() : 'Error';
  const rawCode = error?.cause?.code ?? error?.code ?? error?.cause?.name ?? null;
  const code =
    typeof rawCode === 'string' && rawCode.trim() && rawCode.trim() !== name ? rawCode.trim() : null;
  return stripCrlf(code ? `${name} (${code})` : name);
}

/** Formats a single-line retry log message, escaping GitHub Actions workflow commands when enabled. */
export function formatRetryNotice(
  { attempt, maxRetries, delayMs, status = null, error = null, method = 'GET', url = '' },
  { actions = false } = {}
) {
  const verb = stripCrlf(String(method || 'GET').toUpperCase());
  const target = sanitizeUrlForLog(url);
  const reason = status ? `HTTP ${status}` : formatRetryError(error);
  const message = stripCrlf(
    `centinela: retrying ${verb} ${target} after ${reason} (attempt ${attempt}/${maxRetries}, waiting ${delayMs}ms)`
  );
  if (!actions) return message;
  return `::notice::${message.replace(/%/g, '%25')}`;
}

/**
 * Wraps `fetchImpl` with bounded retries, per-attempt timeout signals, rate-limit header handling,
 * body cleanup on intermediate failures, and sanitized retry hooks.
 */
export async function fetchWithRetry(fetchImpl, url, init = {}, options = {}) {
  const {
    retries = DEFAULT_RETRIES,
    idempotent = true,
    timeoutMs = null,
    retryOnTimeout = true,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    sleep = defaultSleep,
    now = () => Date.now(),
    random = Math.random,
    onRetry = null,
  } = options;

  const maxRetries = idempotent ? Math.max(0, retries) : 0;
  const method = String(
    init?.method || (typeof url === 'object' && url && 'method' in url ? url.method : null) || 'GET'
  ).toUpperCase();

  for (let attempt = 0; ; attempt++) {
    const attemptSignal = timeoutMs != null ? AbortSignal.timeout(timeoutMs) : null;
    const signal =
      init?.signal && attemptSignal
        ? AbortSignal.any([init.signal, attemptSignal])
        : (attemptSignal ?? init?.signal);
    const requestInit = signal ? { ...init, signal } : init;

    let response;
    try {
      response = await fetchImpl(url, requestInit);
    } catch (error) {
      if (
        attempt >= maxRetries ||
        init?.signal?.aborted ||
        (!retryOnTimeout && isTimeoutError(error, attemptSignal))
      ) {
        throw error;
      }
      const retryNumber = attempt + 1;
      const delayMs = retryDelayMs({ attempt: retryNumber, baseDelayMs, maxDelayMs, now, random });
      onRetry?.({
        attempt: retryNumber,
        maxRetries,
        delayMs,
        status: null,
        error,
        method,
        url,
      });
      await sleep(delayMs);
      continue;
    }

    if (attempt >= maxRetries || !isRetryableResponse(response)) {
      return response;
    }

    const retryNumber = attempt + 1;
    const delayMs = retryDelayMs({
      attempt: retryNumber,
      response,
      baseDelayMs,
      maxDelayMs,
      now,
      random,
    });
    if (delayMs === null) {
      return response;
    }

    await response.body?.cancel?.().catch(() => {});
    onRetry?.({
      attempt: retryNumber,
      maxRetries,
      delayMs,
      status: response.status,
      error: null,
      method,
      url,
    });
    await sleep(delayMs);
  }
}
