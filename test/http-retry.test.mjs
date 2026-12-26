import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { main, makeOnRetry, triagePullRequest } from '../src/centinela.mjs';
import { runReviewCli } from '../src/cli-review.mjs';
import { actionsIdentityToken, createModel } from '../src/lib/ai.mjs';
import { cloudReporter } from '../src/lib/cloud.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { registryInfo } from '../src/lib/enrich.mjs';
import { createClient } from '../src/lib/github.mjs';
import {
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  DEFAULT_RETRIES,
  RETRYABLE_STATUSES,
  fetchWithRetry,
  formatRetryError,
  formatRetryNotice,
  isRetryableResponse,
  parseRetryAfterMs,
  retryDelayMs,
  sanitizeUrlForLog,
} from '../src/lib/http.mjs';
import { createFetchProvider } from '../src/lib/providers.mjs';

function makeRecorder(nowMs = 1_700_000_000_000) {
  const waits = [];
  const notices = [];
  return {
    waits,
    notices,
    retry: {
      sleep: async ms => {
        waits.push(ms);
      },
      now: () => nowMs,
      random: () => 1,
    },
    onRetry: info => notices.push(info),
  };
}

test('fetchWithRetry retries every transient status and network error until recovery', async () => {
  for (const status of [408, 429, 500, 502, 503, 504, 529]) {
    assert.ok(RETRYABLE_STATUSES.has(status), `expected ${status} in RETRYABLE_STATUSES`);
    const rec = makeRecorder();
    let calls = 0;
    const response = await fetchWithRetry(
      async () => {
        calls++;
        return calls === 1
          ? new Response('transient', { status })
          : Response.json({ ok: true, status });
      },
      'https://api.example.com/resource',
      { method: 'GET' },
      { ...rec.retry, onRetry: rec.onRetry }
    );
    assert.equal(calls, 2, `status ${status} should retry once and succeed`);
    assert.equal(response.status, 200);
    assert.equal(rec.waits.length, 1);
    assert.equal(rec.notices.length, 1);
    assert.equal(rec.notices[0].status, status);
    assert.equal(rec.notices[0].attempt, 1);
    assert.equal(rec.notices[0].maxRetries, DEFAULT_RETRIES);
  }

  // Network error recovery
  const rec = makeRecorder();
  let netCalls = 0;
  const response = await fetchWithRetry(
    async () => {
      netCalls++;
      if (netCalls === 1) {
        const err = new TypeError('fetch failed');
        err.cause = { code: 'ECONNRESET' };
        throw err;
      }
      return Response.json({ recovered: true });
    },
    'https://api.example.com/net',
    { method: 'GET' },
    { ...rec.retry, onRetry: rec.onRetry }
  );
  assert.equal(netCalls, 2);
  assert.equal(response.status, 200);
  assert.equal(rec.notices[0].status, null);
  assert.equal(rec.notices[0].error.name, 'TypeError');
});

test('fetchWithRetry does not retry non-retryable statuses or plain permission 403', async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    const rec = makeRecorder();
    let calls = 0;
    const response = await fetchWithRetry(
      async () => {
        calls++;
        return new Response('nope', { status });
      },
      'https://api.example.com/denied',
      { method: 'GET' },
      { ...rec.retry, onRetry: rec.onRetry }
    );
    assert.equal(calls, 1, `status ${status} should not be retried`);
    assert.equal(response.status, status);
    assert.deepEqual(rec.waits, []);
    assert.deepEqual(rec.notices, []);
  }
});

test('fetchWithRetry retries 403 when x-ratelimit-remaining is 0 or retry-after is present', async () => {
  for (const headers of [
    { 'x-ratelimit-remaining': '0' },
    { 'retry-after': '1' },
  ]) {
    const rec = makeRecorder();
    let calls = 0;
    const response = await fetchWithRetry(
      async () => {
        calls++;
        return calls === 1
          ? new Response('rate limited', { status: 403, headers })
          : Response.json({ ok: true });
      },
      'https://api.github.com/repos/o/r',
      { method: 'GET' },
      { ...rec.retry, onRetry: rec.onRetry }
    );
    assert.equal(calls, 2);
    assert.equal(response.status, 200);
    assert.equal(rec.waits.length, 1);
  }
});

test('fetchWithRetry backoff progression is 1-based [1000, 2000, 4000] with random=1', async () => {
  const rec = makeRecorder();
  let calls = 0;
  const response = await fetchWithRetry(
    async () => {
      calls++;
      return new Response('still down', { status: 503 });
    },
    'https://api.example.com/backoff',
    { method: 'GET' },
    { ...rec.retry, onRetry: rec.onRetry }
  );
  assert.equal(calls, 4);
  assert.equal(response.status, 503);
  assert.deepEqual(rec.waits, [1_000, 2_000, 4_000]);
  assert.deepEqual(
    rec.notices.map(n => n.attempt),
    [1, 2, 3]
  );
  assert.equal(await response.text(), 'still down');
});

test('parseRetryAfterMs and fetchWithRetry honor retry-after seconds, HTTP-date, fail-fast cap, and malformed values', async () => {
  const nowMs = Date.UTC(2026, 9, 21, 7, 28, 0); // Wed, 21 Oct 2026 07:28:00 GMT
  assert.equal(parseRetryAfterMs('1', nowMs), 1_000);
  assert.equal(parseRetryAfterMs('0', nowMs), 0);
  assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:05 GMT', nowMs), 5_000);
  assert.equal(parseRetryAfterMs('', nowMs), null);
  assert.equal(parseRetryAfterMs('   ', nowMs), null);
  // Regression guard: V8 Date.parse('-1') returns a valid legacy date; must return null.
  assert.equal(parseRetryAfterMs('-1', nowMs), null);
  assert.equal(parseRetryAfterMs('bogus', nowMs), null);

  // Delta-seconds and HTTP-date retries
  for (const [header, expectedWait] of [
    ['1', 1_000],
    ['0', 0],
    ['Wed, 21 Oct 2026 07:28:05 GMT', 5_000],
  ]) {
    const rec = makeRecorder(nowMs);
    let calls = 0;
    const response = await fetchWithRetry(
      async () => {
        calls++;
        return calls === 1
          ? new Response('slow down', { status: 429, headers: { 'retry-after': header } })
          : Response.json({ ok: true });
      },
      'https://api.example.com/ra',
      { method: 'GET' },
      { ...rec.retry, onRetry: rec.onRetry }
    );
    assert.equal(calls, 2);
    assert.equal(response.status, 200);
    assert.deepEqual(rec.waits, [expectedWait]);
  }

  // Over-cap retry-after fails fast (1 call, 0 sleeps)
  const overCap = makeRecorder(nowMs);
  let overCalls = 0;
  const overRes = await fetchWithRetry(
    async () => {
      overCalls++;
      return new Response('come back later', { status: 429, headers: { 'retry-after': '120' } });
    },
    'https://api.example.com/over-cap',
    { method: 'GET' },
    { ...overCap.retry, maxDelayMs: DEFAULT_MAX_DELAY_MS, onRetry: overCap.onRetry }
  );
  assert.equal(overCalls, 1);
  assert.equal(overRes.status, 429);
  assert.deepEqual(overCap.waits, []);
  assert.deepEqual(overCap.notices, []);

  // Malformed headers fall back to exponential backoff
  for (const badHeader of ['', '-1', 'bogus']) {
    const rec = makeRecorder(nowMs);
    let calls = 0;
    await fetchWithRetry(
      async () => {
        calls++;
        return calls === 1
          ? new Response('bad header', { status: 429, headers: { 'retry-after': badHeader } })
          : Response.json({ ok: true });
      },
      'https://api.example.com/malformed',
      { method: 'GET' },
      { ...rec.retry, onRetry: rec.onRetry }
    );
    assert.equal(calls, 2);
    assert.deepEqual(rec.waits, [DEFAULT_BASE_DELAY_MS]);
  }
});

test('retryDelayMs scopes x-ratelimit-reset strictly and supports Unix seconds and milliseconds', async () => {
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1_000);

  // 429 without remaining header + Unix seconds 5s ahead
  assert.equal(
    retryDelayMs({
      attempt: 1,
      response: new Response('rl', {
        status: 429,
        headers: { 'x-ratelimit-reset': String(nowSec + 5) },
      }),
      now: () => nowMs,
      random: () => 1,
    }),
    5_000
  );

  // 429 with OpenRouter Unix milliseconds 5s ahead
  assert.equal(
    retryDelayMs({
      attempt: 1,
      response: new Response('rl', {
        status: 429,
        headers: { 'x-ratelimit-reset': String(nowMs + 5_000) },
      }),
      now: () => nowMs,
      random: () => 1,
    }),
    5_000
  );

  // 403 with remaining=0 + Unix seconds 4s ahead
  assert.equal(
    retryDelayMs({
      attempt: 1,
      response: new Response('rl', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(nowSec + 4) },
      }),
      now: () => nowMs,
      random: () => 1,
    }),
    4_000
  );

  // Over-cap x-ratelimit-reset returns null (fail fast)
  const overRec = makeRecorder(nowMs);
  let overCalls = 0;
  const overRes = await fetchWithRetry(
    async () => {
      overCalls++;
      return new Response('primary rl', {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(nowSec + 2400),
        },
      });
    },
    'https://api.github.com/repos/o/r',
    { method: 'GET' },
    { ...overRec.retry, onRetry: overRec.onRetry }
  );
  assert.equal(overCalls, 1);
  assert.equal(overRes.status, 403);
  assert.deepEqual(overRec.waits, []);

  // 502/503 with x-ratelimit-reset 40min ahead MUST ignore reset and use exponential backoff
  for (const status of [502, 503]) {
    assert.equal(
      retryDelayMs({
        attempt: 1,
        response: new Response('err', {
          status,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(nowSec + 2400),
          },
        }),
        now: () => nowMs,
        random: () => 1,
      }),
      1_000
    );
  }

  // 429 with positive x-ratelimit-remaining and no retry-after MUST ignore x-ratelimit-reset
  assert.equal(
    retryDelayMs({
      attempt: 1,
      response: new Response('secondary rl', {
        status: 429,
        headers: {
          'x-ratelimit-remaining': '50',
          'x-ratelimit-reset': String(nowSec + 2400),
        },
      }),
      now: () => nowMs,
      random: () => 1,
    }),
    1_000
  );

  // Delta-seconds (< 1e9): '5' -> 5000ms, '3600' -> 3600000ms (or null under default 60s cap)
  assert.equal(
    retryDelayMs({
      attempt: 1,
      response: new Response('rl', {
        status: 429,
        headers: { 'x-ratelimit-reset': '5' },
      }),
      now: () => nowMs,
      random: () => 1,
    }),
    5_000
  );
  assert.equal(
    retryDelayMs({
      attempt: 1,
      response: new Response('rl', {
        status: 429,
        headers: { 'x-ratelimit-reset': '3600' },
      }),
      maxDelayMs: 4_000_000,
      now: () => nowMs,
      random: () => 1,
    }),
    3_600_000
  );
  assert.equal(
    retryDelayMs({
      attempt: 1,
      response: new Response('rl', {
        status: 429,
        headers: { 'x-ratelimit-reset': '3600' },
      }),
      now: () => nowMs,
      random: () => 1,
    }),
    null
  );

  // Delta-seconds '3600' fails fast in fetchWithRetry (1 call, 0 sleeps)
  const deltaOverRec = makeRecorder(nowMs);
  let deltaOverCalls = 0;
  const deltaOverRes = await fetchWithRetry(
    async () => {
      deltaOverCalls++;
      return new Response('gateway rl', {
        status: 429,
        headers: { 'x-ratelimit-reset': '3600' },
      });
    },
    'https://api.example.com/delta-reset',
    { method: 'GET' },
    { ...deltaOverRec.retry, onRetry: deltaOverRec.onRetry }
  );
  assert.equal(deltaOverCalls, 1);
  assert.equal(deltaOverRes.status, 429);
  assert.deepEqual(deltaOverRec.waits, []);

  // Zero, past Unix epoch seconds/ms, and equal-to-now epochs fall back to exponential backoff (> 0ms)
  for (const staleReset of ['0', String(nowSec - 10), String(nowSec), String(nowMs - 5_000)]) {
    assert.equal(
      retryDelayMs({
        attempt: 1,
        response: new Response('rl', {
          status: 429,
          headers: { 'x-ratelimit-reset': staleReset },
        }),
        now: () => nowMs,
        random: () => 1,
      }),
      1_000,
      `x-ratelimit-reset=${staleReset} should fall back to exponential backoff`
    );
  }
});

test('fetchWithRetry cancels intermediate response bodies and preserves final error body', async () => {
  const rec = makeRecorder();
  const canceled = [];
  let calls = 0;
  const response = await fetchWithRetry(
    async () => {
      calls++;
      const idx = calls;
      return {
        ok: false,
        status: 503,
        headers: new Headers(),
        body: {
          cancel: async () => {
            canceled.push(idx);
          },
        },
        text: async () => `body-${idx}`,
      };
    },
    'https://api.example.com/stream',
    { method: 'GET' },
    { ...rec.retry, retries: 2 }
  );
  assert.equal(calls, 3);
  assert.deepEqual(canceled, [1, 2]);
  assert.equal(await response.text(), 'body-3');
  assert.equal(isRetryableResponse({ ok: true }), false);
});

test('fetchWithRetry builds fresh per-attempt AbortSignal and respects retryOnTimeout and caller signal', async () => {
  // Per-attempt timeout retried when retryOnTimeout: true
  const recRetry = makeRecorder();
  const seenSignals = [];
  let calls = 0;
  const res = await fetchWithRetry(
    async (_url, init) => {
      calls++;
      seenSignals.push(init.signal);
      if (calls === 1) {
        const err = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        throw err;
      }
      return Response.json({ ok: true });
    },
    'https://api.example.com/timeout',
    { method: 'GET' },
    { ...recRetry.retry, timeoutMs: 5_000, retryOnTimeout: true, onRetry: recRetry.onRetry }
  );
  assert.equal(calls, 2);
  assert.equal(res.status, 200);
  assert.notEqual(seenSignals[0], seenSignals[1]);
  assert.equal(seenSignals[0].aborted, false);
  assert.equal(seenSignals[1].aborted, false);

  // Per-attempt timeout NOT retried when retryOnTimeout: false
  const recNoRetry = makeRecorder();
  let noRetryCalls = 0;
  await assert.rejects(
    () =>
      fetchWithRetry(
        async () => {
          noRetryCalls++;
          throw new DOMException('timed out', 'TimeoutError');
        },
        'https://api.example.com/slow',
        { method: 'POST' },
        { ...recNoRetry.retry, timeoutMs: 5_000, retryOnTimeout: false, onRetry: recNoRetry.onRetry }
      ),
    { name: 'TimeoutError' }
  );
  assert.equal(noRetryCalls, 1);
  assert.deepEqual(recNoRetry.waits, []);

  // External caller init.signal aborted stops retries immediately even when retryOnTimeout: true
  const ac = new AbortController();
  const recAbort = makeRecorder();
  let abortCalls = 0;
  await assert.rejects(
    () =>
      fetchWithRetry(
        async (_url, init) => {
          abortCalls++;
          ac.abort(new Error('caller cancelled'));
          assert.equal(init.signal.aborted, true);
          throw init.signal.reason;
        },
        'https://api.example.com/abort',
        { method: 'GET', signal: ac.signal },
        { ...recAbort.retry, timeoutMs: 5_000, retryOnTimeout: true, onRetry: recAbort.onRetry }
      ),
    /caller cancelled/
  );
  assert.equal(abortCalls, 1);
  assert.deepEqual(recAbort.waits, []);
});

test('fetchWithRetry aborts defaultSleep and custom sleep immediately without extra fetch calls', async () => {
  // 1. Mid-sleep abort with default sleep during a 5s Retry-After rejects in <200ms with 1 call
  const acMid = new AbortController();
  const notices = [];
  let midCalls = 0;
  const start = performance.now();
  setTimeout(() => acMid.abort(new Error('mid-sleep cancel')), 20);
  await assert.rejects(
    () =>
      fetchWithRetry(
        async () => {
          midCalls++;
          return new Response('slow down', { status: 429, headers: { 'retry-after': '5' } });
        },
        'https://api.example.com/mid-sleep',
        { method: 'GET', signal: acMid.signal },
        { onRetry: info => notices.push(info) }
      ),
    /mid-sleep cancel/
  );
  const elapsedMs = performance.now() - start;
  assert.equal(midCalls, 1);
  assert.equal(notices.length, 1);
  assert.ok(elapsedMs < 200, `expected abort in <200ms, took ${elapsedMs.toFixed(1)}ms`);

  // 2. Signal already aborted when retryable response returns rejects without onRetry or sleep
  const acAlready = new AbortController();
  let alreadyCalls = 0;
  let bodyCanceled = false;
  const alreadyNotices = [];
  await assert.rejects(
    () =>
      fetchWithRetry(
        async () => {
          alreadyCalls++;
          acAlready.abort(new Error('aborted during response'));
          return {
            ok: false,
            status: 503,
            headers: new Headers(),
            body: {
              cancel: async () => {
                bodyCanceled = true;
              },
            },
          };
        },
        'https://api.example.com/already-aborted',
        { method: 'GET', signal: acAlready.signal },
        { onRetry: info => alreadyNotices.push(info) }
      ),
    /aborted during response/
  );
  assert.equal(alreadyCalls, 1);
  assert.equal(bodyCanceled, true);
  assert.equal(alreadyNotices.length, 0);

  // 3. Signal aborted inside onRetry before defaultSleep rejects immediately without waiting
  const acOnRetry = new AbortController();
  let onRetryCalls = 0;
  const startPre = performance.now();
  await assert.rejects(
    () =>
      fetchWithRetry(
        async () => {
          onRetryCalls++;
          return new Response('slow down', { status: 429, headers: { 'retry-after': '5' } });
        },
        'https://api.example.com/pre-sleep-abort',
        { method: 'GET', signal: acOnRetry.signal },
        {
          onRetry: () => {
            acOnRetry.abort(new Error('aborted in onRetry'));
          },
        }
      ),
    /aborted in onRetry/
  );
  assert.equal(onRetryCalls, 1);
  assert.ok(performance.now() - startPre < 200);

  // 4. Custom sleep receives { signal } and aborting during custom sleep prevents a 2nd fetch
  for (const mode of ['http-503', 'network-error']) {
    const acCustom = new AbortController();
    let customCalls = 0;
    let receivedSignal = null;
    await assert.rejects(
      () =>
        fetchWithRetry(
          async () => {
            customCalls++;
            if (mode === 'network-error') throw new TypeError('fetch failed');
            return new Response('unavailable', { status: 503 });
          },
          `https://api.example.com/custom-${mode}`,
          { method: 'GET', signal: acCustom.signal },
          {
            sleep: async (_ms, opts) => {
              receivedSignal = opts?.signal ?? null;
              acCustom.abort(new Error(`custom abort ${mode}`));
            },
          }
        ),
      new RegExp(`custom abort ${mode}`)
    );
    assert.equal(customCalls, 1, `${mode} should not call fetch again after abort during sleep`);
    assert.equal(receivedSignal, acCustom.signal);
  }
});

test('fetchWithRetry enforces cumulative maxTotalDelayMs retry-wait budget', async () => {
  // 1. Default maxTotalDelayMs (60s): consecutive 429 Retry-After: 60 stops after 1 sleep (60s, not 180s)
  const rec = makeRecorder();
  let calls = 0;
  const res = await fetchWithRetry(
    async () => {
      calls++;
      return new Response(`still rate limited #${calls}`, {
        status: 429,
        headers: { 'retry-after': '60' },
      });
    },
    'https://api.example.com/cumulative',
    { method: 'GET' },
    { ...rec.retry, onRetry: rec.onRetry }
  );
  assert.equal(calls, 2);
  assert.equal(res.status, 429);
  assert.equal(await res.text(), 'still rate limited #2');
  assert.deepEqual(rec.waits, [60_000]);
  assert.equal(rec.notices.length, 1);

  // 2. Explicit maxTotalDelayMs override allows larger cumulative waits
  const recLarge = makeRecorder();
  let largeCalls = 0;
  const largeRes = await fetchWithRetry(
    async () => {
      largeCalls++;
      return new Response('still rate limited', {
        status: 429,
        headers: { 'retry-after': '60' },
      });
    },
    'https://api.example.com/cumulative-large',
    { method: 'GET' },
    { ...recLarge.retry, maxTotalDelayMs: 120_000, onRetry: recLarge.onRetry }
  );
  assert.equal(largeCalls, 3);
  assert.equal(largeRes.status, 429);
  assert.deepEqual(recLarge.waits, [60_000, 60_000]);

  // 3. Network errors also respect maxTotalDelayMs
  const recNet = makeRecorder();
  let netCalls = 0;
  await assert.rejects(
    () =>
      fetchWithRetry(
        async () => {
          netCalls++;
          throw new TypeError('socket hang up');
        },
        'https://api.example.com/cumulative-net',
        { method: 'GET' },
        { ...recNet.retry, baseDelayMs: 1_000, maxTotalDelayMs: 2_500, onRetry: recNet.onRetry }
      ),
    TypeError
  );
  assert.equal(netCalls, 2);
  assert.deepEqual(recNet.waits, [1_000]);
});

test('sanitizeUrlForLog, formatRetryError, and formatRetryNotice strip secrets and prevent Actions command injection', () => {
  assert.equal(
    sanitizeUrlForLog(new Request('https://api.github.com/repos/o/r?access_token=ghp_secret#frag')),
    'https://api.github.com/repos/o/r'
  );
  assert.equal(
    sanitizeUrlForLog('https://user:supersecret@api.example.com/v1/items?key=123#sec'),
    'https://api.example.com/v1/items'
  );
  assert.equal(
    sanitizeUrlForLog('not a url://user:secret@host.local/path?token=xyz#hash\r\n::error::inject'),
    'not a url://host.local/path'
  );
  assert.equal(
    sanitizeUrlForLog('https://user:p@ss@host:badport/path?sig=secret'),
    'https://host:badport/path'
  );
  assert.equal(
    sanitizeUrlForLog('https://user:a@b@c@host:badport/@org/pkg?sig=secret'),
    'https://host:badport/@org/pkg'
  );
  assert.equal(
    sanitizeUrlForLog('user:p@ss@host:badport/path?sig=secret'),
    'host:badport/path'
  );
  assert.equal(
    sanitizeUrlForLog('//user:secret@host/proxy/https://target'),
    '//host/proxy/https://target'
  );
  assert.equal(
    sanitizeUrlForLog('user:secret@host/proxy/https://target'),
    'host/proxy/https://target'
  );
  assert.equal(
    sanitizeUrlForLog('user:secret@host:badport/proxy/https://target'),
    'host:badport/proxy/https://target'
  );
  assert.equal(
    sanitizeUrlForLog('https://user:p@ss@host:badport/proxy/https://target'),
    'https://host:badport/proxy/https://target'
  );
  const perfStart = performance.now();
  const repeatedSlashes = '//'.repeat(25_000);
  assert.equal(sanitizeUrlForLog(repeatedSlashes), repeatedSlashes);
  const perfMs = performance.now() - perfStart;
  assert.ok(perfMs < 50, `sanitizeUrlForLog should run in O(n), took ${perfMs.toFixed(1)}ms`);

  // Error message containing a secret token URL must NEVER leak into formatRetryError or formatRetryNotice
  const leakyErr = new TypeError(
    'fetch failed for https://token.actions.githubusercontent.com/?sig=SUPER_SECRET_SIG'
  );
  leakyErr.cause = { code: 'ECONNRESET' };
  assert.equal(formatRetryError(leakyErr), 'TypeError (ECONNRESET)');

  const plainNotice = formatRetryNotice({
    attempt: 1,
    maxRetries: 3,
    delayMs: 1000,
    status: null,
    error: leakyErr,
    method: 'GET',
    url: 'https://token.actions.githubusercontent.com/id?sig=SUPER_SECRET_SIG',
  });
  assert.doesNotMatch(plainNotice, /SUPER_SECRET_SIG/);
  assert.doesNotMatch(plainNotice, /^::notice::/);
  assert.match(plainNotice, /TypeError \(ECONNRESET\)/);
  assert.match(plainNotice, /attempt 1\/3/);

  // Actions mode escapes % -> %25, strips CR/LF, and prefixes ::notice::
  const actionsNotice = formatRetryNotice(
    {
      attempt: 2,
      maxRetries: 3,
      delayMs: 2000,
      status: 502,
      error: null,
      method: 'GET\r\n',
      url: 'https://api.github.com/repos/o/r/contents/a%0A::error::pwn?token=secret',
    },
    { actions: true }
  );
  assert.ok(actionsNotice.startsWith('::notice::'));
  assert.doesNotMatch(actionsNotice, /[\r\n]/);
  assert.doesNotMatch(actionsNotice, /token=secret/);
  assert.match(actionsNotice, /%250A/);
});

test('github.mjs retries idempotent requests, skips mutations and search 403, and keeps upsertComment 403 fallback', async () => {
  // 1. GET (pull), paginate page 2, PUT (upsertRepoFile), DELETE (removeLabel), reviewThreads GraphQL, upsertComment PATCH
  const rec = makeRecorder();
  const counts = new Map();
  const hit = key => {
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return n;
  };
  const gh = createClient({
    token: 'ghs_test',
    repo: 'o/r',
    onRetry: rec.onRetry,
    retry: rec.retry,
    fetchImpl: async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const u = new URL(url);
      const key = `${method} ${u.pathname}${u.search}`;
      const n = hit(key);
      if (u.pathname === '/repos/o/r/pulls/7' && method === 'GET') {
        return n === 1 ? new Response('bad gw', { status: 502 }) : Response.json({ number: 7 });
      }
      if (u.pathname === '/repos/o/r/issues/7/comments' && method === 'GET') {
        if (!u.searchParams.has('page')) {
          return new Response(JSON.stringify([{ id: 1 }]), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              link: '<https://api.github.com/repos/o/r/issues/7/comments?per_page=100&page=2>; rel="next"',
            },
          });
        }
        return n === 1 ? new Response('rl', { status: 429 }) : Response.json([{ id: 2 }]);
      }
      if (u.pathname === '/repos/o/r/contents/a.txt' && method === 'GET') {
        return new Response('missing', { status: 404 });
      }
      if (u.pathname === '/repos/o/r/contents/a.txt' && method === 'PUT') {
        return n === 1 ? new Response('err', { status: 502 }) : Response.json({ content: { sha: '1' } });
      }
      if (u.pathname === '/repos/o/r/issues/7/labels/stale' && method === 'DELETE') {
        return n === 1 ? new Response('err', { status: 503 }) : new Response(null, { status: 204 });
      }
      if (u.pathname === '/graphql' && method === 'POST') {
        return n === 1
          ? new Response('err', { status: 502 })
          : Response.json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
      }
      if (u.pathname === '/repos/o/r/issues/comments/99' && method === 'PATCH') {
        return n === 1 ? new Response('err', { status: 502 }) : Response.json({ id: 99, body: 'updated' });
      }
      throw new Error(`unexpected request: ${key}`);
    },
  });

  assert.equal((await gh.pull(7)).number, 7);
  assert.deepEqual(
    (await gh.comments(7)).map(c => c.id),
    [1, 2]
  );
  await gh.upsertRepoFile({ filePath: 'a.txt', content: 'hi', branch: 'b', message: 'm' });
  await gh.removeLabel(7, 'stale');
  assert.deepEqual(await gh.reviewThreads(7), []);
  assert.equal((await gh.upsertComment(7, { id: 99 }, 'updated')).data.id, 99);
  assert.equal(rec.notices.length, 6);

  // 2. Non-idempotent mutations (POST + close PATCH) NEVER retry on 502 or network error
  for (const [label, invoke] of [
    ['comment', c => c.comment(1, 'hi')],
    ['createReview', c => c.createReview(1, { event: 'COMMENT', body: 'ok' })],
    ['replyToReviewComment', c => c.replyToReviewComment(1, 5, 'ok')],
    ['createReviewComment', c => c.createReviewComment(1, { body: 'ok' })],
    ['resolveReviewThread', c => c.resolveReviewThread('T_1')],
    ['setStatus', c => c.setStatus('sha1', 'success', 'ok')],
    ['close', c => c.close(1, true)],
  ]) {
    const mRec = makeRecorder();
    let calls = 0;
    const mc = createClient({
      token: 'ghs_test',
      repo: 'o/r',
      onRetry: mRec.onRetry,
      retry: mRec.retry,
      fetchImpl: async () => {
        calls++;
        return new Response('bad gw', { status: 502 });
      },
    });
    await assert.rejects(() => invoke(mc), /502/, `${label} should reject on 502 without retrying`);
    assert.equal(calls, 1, `${label} must only call fetch once`);
    assert.deepEqual(mRec.waits, []);

    let netCalls = 0;
    const mcNet = createClient({
      token: 'ghs_test',
      repo: 'o/r',
      onRetry: mRec.onRetry,
      retry: mRec.retry,
      fetchImpl: async () => {
        netCalls++;
        throw new TypeError('fetch failed');
      },
    });
    await assert.rejects(() => invoke(mcNet), TypeError, `${label} should not retry network errors`);
    assert.equal(netCalls, 1, `${label} must only call fetch once on network error`);
  }

  // 3. searchCode and searchIssues degrade immediately on 403 rate limit (1 call, 0 sleeps)
  const sRec = makeRecorder();
  let searchCalls = 0;
  const searchGh = createClient({
    token: 'ghs_test',
    repo: 'o/r',
    onRetry: sRec.onRetry,
    retry: sRec.retry,
    fetchImpl: async () => {
      searchCalls++;
      return new Response('search rl', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
      });
    },
  });
  assert.deepEqual(await searchGh.searchCode('foo'), []);
  assert.deepEqual(await searchGh.searchIssues('bar'), []);
  assert.equal(searchCalls, 2);
  assert.deepEqual(sRec.waits, []);

  // 4. Permission 403 on upsertComment PATCH falls back to POST without retrying PATCH
  const fbRec = makeRecorder();
  const methods = [];
  const fbGh = createClient({
    token: 'ghs_test',
    repo: 'o/r',
    onRetry: fbRec.onRetry,
    retry: fbRec.retry,
    fetchImpl: async (_url, init) => {
      methods.push(init.method);
      return init.method === 'PATCH'
        ? new Response('forbidden', { status: 403 })
        : Response.json({ id: 200 });
    },
  });
  const posted = await fbGh.upsertComment(5, { id: 10 }, 'hello');
  assert.equal(posted.data.id, 200);
  assert.deepEqual(methods, ['PATCH', 'POST']);
  assert.deepEqual(fbRec.waits, []);

  // 5. Passing retry: { idempotent: true } MUST NOT override the per-method write guard
  for (const [label, invoke] of [
    ['comment', c => c.comment(1, 'hi')],
    ['createReview', c => c.createReview(1, { body: 'ok', event: 'COMMENT' })],
    ['replyToReviewComment', c => c.replyToReviewComment(1, 2, 'ok')],
    ['setStatus', c => c.setStatus('abc123', 'success', 'ok')],
    ['close', c => c.close(1)],
  ]) {
    let overrideCalls = 0;
    const overrideGh = createClient({
      token: 'ghs_test',
      repo: 'o/r',
      retry: { idempotent: true, baseDelayMs: 1, sleep: async () => {} },
      fetchImpl: async () => {
        overrideCalls++;
        return new Response('bad gateway', { status: 502 });
      },
    });
    await assert.rejects(
      () => invoke(overrideGh),
      /502/,
      `${label} must not retry even when retry.idempotent=true`
    );
    assert.equal(overrideCalls, 1, `${label} must only call fetch once`);
  }
});

test('providers.mjs retries transient errors, skips timeouts, and never retries mid-stream Anthropic SSE cuts or errors', async () => {
  // Anthropic messages.create, countTokens, and beta.messages.stream retry before headers
  const aRec = makeRecorder();
  const seen = { create: 0, count: 0, stream: 0 };
  const anthropic = createFetchProvider({
    provider: 'anthropic',
    env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    onRetry: aRec.onRetry,
    retry: aRec.retry,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith('/messages/count_tokens')) {
        seen.count++;
        return seen.count === 1
          ? new Response('overloaded', { status: 529 })
          : Response.json({ input_tokens: 42 });
      }
      if (body.stream) {
        seen.stream++;
        if (seen.stream === 1) return new Response('rate limit', { status: 429 });
        const sse = [
          'event: message_start',
          'data: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":5}}}',
          '',
          'event: content_block_start',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          '',
          'event: content_block_delta',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
          '',
          'event: message_delta',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      seen.create++;
      return seen.create === 1
        ? new Response('bad gw', { status: 502 })
        : Response.json({ content: [{ type: 'text', text: 'ok' }], usage: {} });
    },
  });
  await anthropic.messages.create({ model: 'claude-sonnet-5-5', messages: [] });
  assert.equal((await anthropic.messages.countTokens({ model: 'claude-sonnet-5-5', messages: [] })).input_tokens, 42);
  const streamed = await anthropic.beta.messages.stream({ model: 'claude-sonnet-5-5', messages: [] }).finalMessage();
  assert.equal(streamed.content[0].text, 'hi');
  assert.deepEqual(seen, { create: 2, count: 2, stream: 2 });
  assert.equal(aRec.notices.length, 3);

  // OpenAI, GitHub Models, and Gemini retry on transient errors / network errors
  for (const [provider, env, okPayload] of [
    ['openai', { OPENAI_API_KEY: 'sk-test' }, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} }],
    ['github-models', { GITHUB_MODELS_TOKEN: 'ghp-test' }, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} }],
    ['gemini', { GEMINI_API_KEY: 'gm-test' }, { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: {} }],
  ]) {
    const pRec = makeRecorder();
    let calls = 0;
    const model = createFetchProvider({
      provider,
      env,
      onRetry: pRec.onRetry,
      retry: pRec.retry,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) throw new TypeError('fetch failed');
        return Response.json(okPayload);
      },
    });
    const res = await model.messages.create({ model: 'default', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.content[0].text, 'ok');
    assert.equal(calls, 2, `${provider} should retry transient network failure`);
  }

  // Provider TimeoutError makes 1 call (retryOnTimeout: false)
  const tRec = makeRecorder();
  let tCalls = 0;
  const timedOutModel = createFetchProvider({
    provider: 'openai',
    env: { OPENAI_API_KEY: 'sk-test' },
    onRetry: tRec.onRetry,
    retry: tRec.retry,
    fetchImpl: async () => {
      tCalls++;
      throw new DOMException('timed out', 'TimeoutError');
    },
  });
  await assert.rejects(() => timedOutModel.messages.create({ model: 'gpt-5', messages: [] }), {
    name: 'TimeoutError',
  });
  assert.equal(tCalls, 1);
  assert.deepEqual(tRec.waits, []);

  // Anthropic SSE mid-stream reader cut does NOT retry (1 call)
  let cutCalls = 0;
  const cutModel = createFetchProvider({
    provider: 'anthropic',
    env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    retry: makeRecorder().retry,
    fetchImpl: async () => {
      cutCalls++;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"message_start","message":{}}\n\n'));
        },
        pull(controller) {
          controller.error(new Error('stream reset mid-body'));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await assert.rejects(
    () => cutModel.beta.messages.stream({ model: 'claude-sonnet-5-5', messages: [] }).finalMessage(),
    /stream reset mid-body/
  );
  assert.equal(cutCalls, 1);

  // Anthropic SSE { type: 'error' } event after HTTP 200 does NOT retry (1 call)
  let sseErrCalls = 0;
  const sseErrModel = createFetchProvider({
    provider: 'anthropic',
    env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    retry: makeRecorder().retry,
    fetchImpl: async () => {
      sseErrCalls++;
      const sse = 'data: {"type":"error","error":{"message":"overloaded mid-stream"}}\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await assert.rejects(
    () => sseErrModel.beta.messages.stream({ model: 'claude-sonnet-5-5', messages: [] }).finalMessage(),
    /overloaded mid-stream/
  );
  assert.equal(sseErrCalls, 1);
});

test('Anthropic WIF SDK uses maxRetries=0 and routes retries, fail-fast cap, and timeouts through fetchWithRetry', async () => {
  const keys = [
    'ANTHROPIC_ORGANIZATION_ID',
    'ANTHROPIC_FEDERATION_RULE_ID',
    'ANTHROPIC_IDENTITY_TOKEN',
    'ANTHROPIC_IDENTITY_TOKEN_FILE',
    'ANTHROPIC_API_KEY',
  ];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  try {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_IDENTITY_TOKEN_FILE;
    process.env.ANTHROPIC_ORGANIZATION_ID = 'org_test';
    process.env.ANTHROPIC_FEDERATION_RULE_ID = 'rule_test';
    delete process.env.ANTHROPIC_IDENTITY_TOKEN;

    const env = {
      ANTHROPIC_ORGANIZATION_ID: 'org_test',
      ANTHROPIC_FEDERATION_RULE_ID: 'rule_test',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/id?sig=secret',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-bearer',
    };

    const rec = makeRecorder();
    let msgCalls = 0;
    let oauthCalls = 0;
    let mode = 'recover-529';
    const stubFetch = async (url, init) => {
      const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (u.startsWith('https://token.actions.githubusercontent.com/')) {
        return Response.json({ value: 'jwt-oidc-token' });
      }
      if (u.endsWith('/v1/oauth/token')) {
        oauthCalls++;
        return Response.json({ access_token: 'ant-access', token_type: 'Bearer', expires_in: 3600 });
      }
      if (u.endsWith('/v1/messages')) {
        msgCalls++;
        if (mode === 'recover-529') {
          if (msgCalls === 1) return new Response('overloaded', { status: 529 });
          return Response.json({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'wif-ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          });
        }
        if (mode === 'over-cap') {
          return new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
        }
        if (mode === 'unauthorized-401') {
          return new Response('unauthorized', { status: 401 });
        }
        if (mode === 'timeout') {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
          });
        }
      }
      throw new Error(`unexpected WIF url: ${u}`);
    };

    const model = await createModel(env, stubFetch, {}, { onRetry: rec.onRetry, retry: rec.retry });
    // Mirror env mutation onto process.env where @anthropic-ai/sdk reads ANTHROPIC_IDENTITY_TOKEN
    process.env.ANTHROPIC_IDENTITY_TOKEN = env.ANTHROPIC_IDENTITY_TOKEN;
    assert.equal(model.maxRetries, 0);

    // 1. 529 then 200 -> 2 /v1/messages calls and 1 onRetry call
    const res = await model.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res.content[0].text, 'wif-ok');
    assert.equal(msgCalls, 2);
    assert.equal(rec.notices.length, 1);
    assert.equal(rec.notices[0].status, 529);

    // 2. Over-cap retry-after fails fast (1 call)
    mode = 'over-cap';
    msgCalls = 0;
    const beforeNotices = rec.notices.length;
    await assert.rejects(() =>
      model.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'hi' }],
      })
    );
    assert.equal(msgCalls, 1);
    assert.equal(rec.notices.length, beforeNotices);

    // 3. SDK timeout fails fast (1 /v1/messages call)
    mode = 'timeout';
    msgCalls = 0;
    await assert.rejects(() =>
      model.messages.create(
        {
          model: 'claude-sonnet-5-5',
          max_tokens: 32,
          messages: [{ role: 'user', content: 'hi' }],
        },
        { timeout: 25 }
      )
    );
    assert.equal(msgCalls, 1);

    // 4. WIF 401 fails fast (1 /v1/messages call, no retry or second OAuth exchange)
    mode = 'unauthorized-401';
    msgCalls = 0;
    const oauthBefore401 = oauthCalls;
    const noticesBefore401 = rec.notices.length;
    await assert.rejects(() =>
      model.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'hi' }],
      })
    );
    assert.equal(msgCalls, 1);
    assert.equal(oauthCalls, oauthBefore401);
    assert.equal(rec.notices.length, noticesBefore401);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('actionsIdentityToken defaults to 0 retries for cloudReporter and retries when opted in by createModel', async () => {
  // cloudReporter with 503 OIDC mint makes 1 call per event and 0 waits
  const waits = [];
  let oidcCalls = 0;
  const report = cloudReporter(
    {
      CENTINELA_CLOUD_URL: 'https://cloud.example.com',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/id?sig=secret',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-bearer',
    },
    async () => {
      oidcCalls++;
      return new Response('unavailable', { status: 503 });
    },
    async ms => waits.push(ms)
  );
  await assert.rejects(() => report({ kind: 'pr' }), /OIDC token request failed with 503/);
  assert.equal(oidcCalls, 1);
  assert.deepEqual(waits, []);

  // Opt-in retries (as createModel uses) retries 503 and returns JWT
  const rec = makeRecorder();
  let optCalls = 0;
  const jwt = await actionsIdentityToken(
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/id?sig=secret',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-bearer',
    },
    async () => {
      optCalls++;
      return optCalls === 1
        ? new Response('unavailable', { status: 503 })
        : Response.json({ value: 'minted-jwt' });
    },
    'https://api.anthropic.com',
    { onRetry: rec.onRetry, retry: { retries: 3, ...rec.retry } }
  );
  assert.equal(jwt, 'minted-jwt');
  assert.equal(optCalls, 2);
  assert.equal(rec.notices.length, 1);
});

test('registryInfo retries once on 503/429 honoring numeric now and skips TimeoutError', async () => {
  const nowMs = Date.UTC(2026, 9, 21, 7, 28, 0);
  const waits = [];
  const notices = [];
  let calls = 0;
  const info = await registryInfo('demo-pkg', '1.0.0', {
    now: nowMs,
    onRetry: n => notices.push(n),
    retry: { sleep: async ms => waits.push(ms), random: () => 1 },
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return new Response('rate limit', {
          status: 429,
          headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:01 GMT' },
        });
      }
      return Response.json({
        versions: { '1.0.0': { license: 'MIT' } },
        time: { '1.0.0': new Date(nowMs - 10 * 86_400_000).toISOString() },
      });
    },
  });
  assert.deepEqual(info, { license: 'MIT', ageDays: 10 });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1_000]);
  assert.equal(notices.length, 1);

  // TimeoutError makes 1 call and degrades cleanly
  let timeoutCalls = 0;
  const timedOut = await registryInfo('demo-pkg', '1.0.0', {
    now: nowMs,
    retry: { sleep: async () => {} },
    fetchImpl: async () => {
      timeoutCalls++;
      throw new DOMException('timed out', 'TimeoutError');
    },
  });
  assert.deepEqual(timedOut, { license: null, ageDays: null });
  assert.equal(timeoutCalls, 1);
});

test('centinela.mjs dry-run logs ::notice:: via raw log and never writes notices to GITHUB_STEP_SUMMARY', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'centinela-retry-main-'));
  const eventFile = path.join(dir, 'event.json');
  const summaryFile = path.join(dir, 'summary.md');
  writeFileSync(
    eventFile,
    JSON.stringify({
      action: 'opened',
      issue: { number: 12 },
    })
  );
  writeFileSync(summaryFile, '');
  const realFetch = globalThis.fetch;
  let issueHits = 0;
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET' && pathname === '/repos/o/r/issues/12') {
      issueHits++;
      if (issueHits === 1) {
        return new Response('bad gw', { status: 502, headers: { 'retry-after': '0' } });
      }
      return Response.json({
        number: 12,
        state: 'open',
        title: 'Bug report',
        body: 'Steps to reproduce:\n1. Run\nExpected: works\nActual: crashes',
        labels: [],
        user: { login: 'contrib' },
        author_association: 'NONE',
      });
    }
    if (method === 'GET' && pathname === '/repos/o/r/issues/12/comments') return Response.json([]);
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
  const logs = [];
  try {
    await main(
      ['--dry-run'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'issues',
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: 'abc123',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_STEP_SUMMARY: summaryFile,
      },
      line => logs.push(line)
    );
    assert.equal(issueHits, 2);
    assert.ok(
      logs.some(line => line.startsWith('::notice::centinela: retrying GET https://api.github.com/repos/o/r/issues/12')),
      `expected ::notice:: retry line in raw logs, got: ${JSON.stringify(logs)}`
    );
    const summary = readFileSync(summaryFile, 'utf8');
    assert.doesNotMatch(summary, /::notice::/);
    assert.doesNotMatch(summary, /retrying GET/);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('triagePullRequest propagates onRetry into automatic runAiReview', async () => {
  const realFetch = globalThis.fetch;
  let aiHits = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/messages/count_tokens')) {
      return Response.json({ input_tokens: 10 });
    }
    if (u.endsWith('/v1/messages')) {
      aiHits++;
      if (aiHits === 1) {
        return new Response('overloaded', { status: 529, headers: { 'retry-after': '0' } });
      }
      const body = JSON.parse(init.body);
      if (body.stream) {
        const payload = JSON.stringify({
          summary: 'Looks good.',
          findings: [],
        });
        const sse = [
          'data: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":10}}}',
          '',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          '',
          `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: payload } })}`,
          '',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}',
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({
        model: 'claude-sonnet-5-5',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ summary: 'Looks good.', findings: [] }) }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    }
    throw new Error(`unexpected fetch in triagePullRequest auto AI test: ${u}`);
  };
  const notices = [];
  const config = resolveConfig({
    mode: 'external',
    ai: { provider: 'anthropic', autoReview: 'always', agentic: false },
  });
  const pr = {
    number: 42,
    state: 'open',
    draft: false,
    title: 'fix(core): handle edge case',
    body: '## What\nHandles edge case.\n\n## Why\nPrevents crash.\n\n## How to test\nnpm test',
    labels: [],
    user: { login: 'contrib' },
    author_association: 'CONTRIBUTOR',
    changed_files: 1,
    commits: 1,
    base: { sha: 'base1', ref: 'main', repo: { full_name: 'o/r' } },
    head: { sha: 'head1', ref: 'feat', repo: { full_name: 'o/r' } },
  };
  const files = [
    {
      filename: 'src/app.js',
      sha: 'blob1',
      status: 'modified',
      additions: 2,
      deletions: 0,
      patch: '@@ -1,1 +1,3 @@\n export const a = 1;\n+export const b = 2;\n+export const c = 3;',
    },
  ];
  const client = {
    pull: async () => pr,
    pullFiles: async () => files,
    pullCommits: async () => [
      {
        sha: 'c1',
        commit: {
          message: 'fix(core): handle edge case',
          author: { name: 'Dev', email: 'dev@example.com' },
          verification: { verified: true },
        },
      },
    ],
    comments: async () => [],
    reviewComments: async () => [],
    reviews: async () => [],
    reviewThreads: async () => [],
    checkRuns: async () => [],
    openPulls: async () => [],
    compare: async () => null,
    repository: async () => ({ default_branch: 'main', private: false }),
    tree: async () => ['src/app.js'],
    fileAt: async file => (file === 'src/app.js' ? 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n' : null),
    collaboratorPermission: async () => 'read',
    upsertComment: async () => ({ data: { id: 1 } }),
    createReview: async () => ({}),
    setStatus: async () => ({}),
    addLabels: async () => ({}),
    removeLabel: async () => ({}),
    ensureLabel: async () => ({}),
    commitTree: async () => 'tree1',
  };
  try {
    await triagePullRequest({
      client,
      config,
      number: 42,
      dryRun: false,
      force: false,
      repo: 'o/r',
      version: 'v1',
      botLogin: 'github-actions[bot]',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      log: () => {},
      onRetry: info => notices.push(info),
    });
    assert.equal(aiHits, 2);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].status, 529);
    assert.ok(typeof makeOnRetry(() => {}, {}) === 'function');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('cli-review.mjs routes retry notices to warn and keeps --format json stdout strictly valid JSON', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'centinela-retry-cli-'));
  const realFetch = globalThis.fetch;
  let npmHits = 0;
  globalThis.fetch = async url => {
    const u = String(url);
    if (u.startsWith('https://registry.npmjs.org/')) {
      npmHits++;
      if (npmHits === 1) {
        return new Response('unavailable', { status: 503, headers: { 'retry-after': '0' } });
      }
      return Response.json({
        versions: { '1.0.0': { license: 'MIT' } },
        time: { '1.0.0': '2024-01-01T00:00:00.000Z' },
      });
    }
    throw new Error(`unexpected fetch in cli-review test: ${u}`);
  };
  const stdout = [];
  const warnings = [];
  try {
    const exitCode = await runReviewCli(['--dir', dir, '--format', 'json'], line => stdout.push(line), {
      warn: line => warnings.push(line),
      env: {},
      source: {
        root: dir,
        mode: 'working-tree',
        pullFiles: async () => [
          {
            filename: 'package.json',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: '@@ -1,2 +1,3 @@\n {\n+  "dependencies": { "demo-pkg": "1.0.0" }\n }',
          },
        ],
        tree: async () => ['package.json'],
        fileAt: async (file, ref) =>
          file === 'package.json'
            ? ref === 'base'
              ? '{}'
              : JSON.stringify({ dependencies: { 'demo-pkg': '1.0.0' } })
            : null,
        repository: async () => ({ default_branch: 'main' }),
      },
    });
    assert.equal(exitCode, 0);
    assert.equal(npmHits, 2);
    assert.ok(
      warnings.some(line => line.includes('centinela: retrying GET https://registry.npmjs.org/demo-pkg after HTTP 503')),
      `expected retry notice on warn, got: ${JSON.stringify(warnings)}`
    );
    const parsed = JSON.parse(stdout.join('\n'));
    assert.equal(parsed.mode, 'working-tree');
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
