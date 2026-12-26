import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  isTriageQueueEvent,
  main,
  ownComment,
  runAiReview,
  runBackfill,
  runCommand,
  runLabeledAiReview,
  triageIssue,
  triagePullRequest,
} from '../src/centinela.mjs';
import { scaffoldForRepo } from '../src/cli-init.mjs';
import * as ai from '../src/lib/ai.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { markerFor, parseMarker, readMarker } from '../src/lib/core.mjs';
import { createClient } from '../src/lib/github.mjs';
import { renderComment } from '../src/lib/render.mjs';

const REUSABLE_PATH = new URL('../.github/workflows/reusable-centinela.yml', import.meta.url);
const EXAMPLE_PATH = new URL('../examples/centinela.yml', import.meta.url);

// --- Deterministic GitHub Actions YAML field extractor + expression evaluator ---

function extractJobFields(yaml, jobName) {
  const lines = yaml.split(/\r?\n/);
  const jobIdx = lines.findIndex(line => line === `  ${jobName}:`);
  assert.notEqual(jobIdx, -1, `job ${jobName} not found`);
  let endIdx = lines.length;
  for (let i = jobIdx + 1; i < lines.length; i++) {
    if (/^  [a-zA-Z0-9_-]+:\s*$/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  const jobLines = lines.slice(jobIdx + 1, endIdx);

  function readScalar(slice, key, indent) {
    const prefix = ' '.repeat(indent) + `${key}:`;
    const idx = slice.findIndex(line => line.startsWith(prefix));
    assert.notEqual(idx, -1, `key ${key} at indent ${indent} not found in job ${jobName}`);
    const rest = slice[idx].slice(prefix.length).trim();
    if (rest === '>-' || rest === '>' || rest === '|-' || rest === '|') {
      const collected = [];
      for (let i = idx + 1; i < slice.length; i++) {
        const line = slice[i];
        if (!line.trim()) {
          collected.push('');
          continue;
        }
        const lead = line.match(/^ */)[0].length;
        if (lead <= indent) break;
        collected.push(line.trim());
      }
      return collected.join(' ');
    }
    if ((rest.startsWith('"') && rest.endsWith('"')) || (rest.startsWith("'") && rest.endsWith("'"))) {
      return rest.startsWith('"') ? JSON.parse(rest) : rest.slice(1, -1).replace(/''/g, "'");
    }
    return rest;
  }

  const concIdx = jobLines.findIndex(line => line === '    concurrency:');
  assert.notEqual(concIdx, -1, `concurrency block not found in job ${jobName}`);
  const concSlice = [];
  for (let i = concIdx + 1; i < jobLines.length; i++) {
    const line = jobLines[i];
    if (line.trim() && line.match(/^ */)[0].length <= 4) break;
    concSlice.push(line);
  }

  return {
    ifExpr: readScalar(jobLines, 'if', 4),
    group: readScalar(concSlice, 'group', 6),
    cancelInProgress: readScalar(concSlice, 'cancel-in-progress', 6),
  };
}

function tokenizeGha(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    if (/\s/.test(src[i])) {
      i++;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('!(),'.includes(src[i])) {
      tokens.push({ type: 'punc', value: src[i] });
      i++;
      continue;
    }
    if (src[i] === "'") {
      i++;
      let str = '';
      while (i < src.length) {
        if (src[i] === "'" && src[i + 1] === "'") {
          str += "'";
          i += 2;
        } else if (src[i] === "'") {
          i++;
          break;
        } else {
          str += src[i++];
        }
      }
      tokens.push({ type: 'str', value: str });
      continue;
    }
    if (/[0-9]/.test(src[i])) {
      let num = '';
      while (i < src.length && /[0-9.]/.test(src[i])) num += src[i++];
      tokens.push({ type: 'num', value: Number(num) });
      continue;
    }
    if (/[A-Za-z_]/.test(src[i])) {
      let id = '';
      while (i < src.length && /[A-Za-z0-9_.-]/.test(src[i])) id += src[i++];
      tokens.push({ type: 'id', value: id });
      continue;
    }
    throw new Error(`Unexpected token in GHA expression near: ${src.slice(i, i + 20)}`);
  }
  return tokens;
}

function ghaTruthy(val) {
  return Boolean(val);
}

function ghaEqual(a, b) {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  return false;
}

function evalGhaExpr(src, ctx) {
  const tokens = tokenizeGha(src);
  let pos = 0;
  const peek = () => tokens[pos];
  const eat = () => tokens[pos++];

  function lookup(path) {
    if (path === 'true') return true;
    if (path === 'false') return false;
    if (path === 'null') return null;
    const parts = path.split('.');
    let cur = ctx;
    for (const part of parts) {
      if (cur == null || typeof cur !== 'object') return null;
      cur = cur[part];
    }
    return cur ?? null;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'op' && peek().value === '||') {
      eat();
      const right = parseAnd();
      left = ghaTruthy(left) ? left : right;
    }
    return left;
  }

  function parseAnd() {
    let left = parseEq();
    while (peek()?.type === 'op' && peek().value === '&&') {
      eat();
      const right = parseEq();
      left = ghaTruthy(left) ? right : left;
    }
    return left;
  }

  function parseEq() {
    let left = parseUnary();
    while (peek()?.type === 'op' && (peek().value === '==' || peek().value === '!=')) {
      const op = eat().value;
      const right = parseUnary();
      left = op === '==' ? ghaEqual(left, right) : !ghaEqual(left, right);
    }
    return left;
  }

  function parseUnary() {
    if (peek()?.type === 'punc' && peek().value === '!') {
      eat();
      return !ghaTruthy(parseUnary());
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of GHA expression');
    if (tok.type === 'punc' && tok.value === '(') {
      eat();
      const val = parseOr();
      assert.equal(eat()?.value, ')', 'unclosed parenthesis in GHA expression');
      return val;
    }
    if (tok.type === 'str' || tok.type === 'num') {
      eat();
      return tok.value;
    }
    if (tok.type === 'id') {
      eat();
      if (peek()?.type === 'punc' && peek().value === '(') {
        eat();
        const args = [];
        if (!(peek()?.type === 'punc' && peek().value === ')')) {
          while (true) {
            args.push(parseOr());
            if (peek()?.type === 'punc' && peek().value === ',') {
              eat();
              continue;
            }
            break;
          }
        }
        assert.equal(eat()?.value, ')', `unclosed call to ${tok.value}`);
        const fn = tok.value.toLowerCase();
        if (fn === 'startswith') {
          return String(args[0] ?? '')
            .toLowerCase()
            .startsWith(String(args[1] ?? '').toLowerCase());
        }
        if (fn === 'contains') {
          if (Array.isArray(args[0])) {
            return args[0].some(item => ghaEqual(item, args[1]));
          }
          return String(args[0] ?? '')
            .toLowerCase()
            .includes(String(args[1] ?? '').toLowerCase());
        }
        if (fn === 'fromjson') {
          return JSON.parse(String(args[0]));
        }
        if (fn === 'format') {
          return String(args[0] ?? '').replace(/\{(\d+)\}/g, (_, idx) => String(args[Number(idx) + 1] ?? ''));
        }
        throw new Error(`Unsupported GHA function: ${tok.value}`);
      }
      return lookup(tok.value);
    }
    throw new Error(`Unexpected token: ${JSON.stringify(tok)}`);
  }

  const result = parseOr();
  assert.equal(pos, tokens.length, `trailing tokens in GHA expression: ${JSON.stringify(tokens.slice(pos))}`);
  return result;
}

function evalGhaTemplate(template, ctx) {
  const trimmed = template.trim();
  const full = trimmed.match(/^\$\{\{([\s\S]*)\}\}$/);
  if (full && !full[1].includes('${{')) {
    return evalGhaExpr(full[1], ctx);
  }
  return trimmed.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    const val = evalGhaExpr(expr, ctx);
    return val == null || val === false ? '' : String(val);
  });
}

function createQueueSimulator() {
  // Per concurrency group: at most one running job and one pending job.
  const groups = new Map();
  const events = [];
  return {
    enqueue(id, group, cancelInProgress) {
      const slot = groups.get(group) ?? { running: null, pending: null };
      if (cancelInProgress) {
        if (slot.pending) events.push({ id: slot.pending, state: 'cancelled', by: id, group });
        if (slot.running) events.push({ id: slot.running, state: 'cancelled', by: id, group });
        slot.pending = null;
        slot.running = id;
      } else if (!slot.running) {
        slot.running = id;
      } else {
        if (slot.pending) events.push({ id: slot.pending, state: 'cancelled', by: id, group });
        slot.pending = id;
      }
      groups.set(group, slot);
    },
    complete(group) {
      const slot = groups.get(group);
      if (!slot || !slot.running) return;
      events.push({ id: slot.running, state: 'completed', group });
      slot.running = slot.pending;
      slot.pending = null;
    },
    groups,
    events,
  };
}

// --- Workflow expression & queue simulation tests ---

const workflowSources = [
  { name: 'reusable-centinela.yml', yaml: readFileSync(REUSABLE_PATH, 'utf8'), job: 'review', combinedLifecycle: false },
  { name: 'examples/centinela.yml', yaml: readFileSync(EXAMPLE_PATH, 'utf8'), job: 'review', combinedLifecycle: false },
  {
    name: 'cli-init (github-models)',
    yaml: scaffoldForRepo({ dir: '.', mode: 'team', provider: 'github-models', schedule: true }).workflow,
    job: 'centinela',
    combinedLifecycle: true,
  },
];

for (const src of workflowSources) {
  test(`workflow concurrency queues and filters: ${src.name}`, () => {
    const fields = extractJobFields(src.yaml, src.job);
    const prEvent = src.name === 'cli-init (github-models)' ? 'pull_request' : 'pull_request_target';

    const evaluate = ctx => {
      const ran = Boolean(evalGhaExpr(fields.ifExpr, ctx));
      const group = evalGhaTemplate(fields.group, ctx);
      const cancel = Boolean(evalGhaTemplate(fields.cancelInProgress, ctx));
      return { ran, group, cancel };
    };

    const baseRepo = 'owner/repo';

    // 1. PR triage event -> centinela-42, cancel-in-progress: true
    const prSync = evaluate({
      github: {
        repository: baseRepo,
        event_name: prEvent,
        run_id: 101,
        event: {
          action: 'synchronize',
          pull_request: { number: 42, head: { repo: { full_name: baseRepo } } },
        },
      },
    });
    assert.deepEqual(prSync, { ran: true, group: 'centinela-42', cancel: true });

    // 2. /centinela command (including mixed case) -> centinela-42-cmd-<run_id>, cancel: false
    for (const [body, runId] of [
      ['/centinela review', 201],
      ['/Centinela REVIEW --again', 202],
    ]) {
      const cmd = evaluate({
        github: {
          repository: baseRepo,
          event_name: 'issue_comment',
          run_id: runId,
          event: {
            action: 'created',
            issue: { number: 42 },
            comment: { user: { type: 'User' }, body },
          },
        },
      });
      assert.deepEqual(cmd, { ran: true, group: `centinela-42-cmd-${runId}`, cancel: false });
    }

    // 3. Request labels -> centinela-42-cmd-<run_id>, cancel: false
    for (const [labelName, runId] of [
      ['centinela: ai-review', 301],
      ['centinela: triage', 302],
      ['centinela: learn', 303],
    ]) {
      const req = evaluate({
        github: {
          repository: baseRepo,
          event_name: prEvent,
          run_id: runId,
          event: {
            action: 'labeled',
            label: { name: labelName },
            pull_request: { number: 42, head: { repo: { full_name: baseRepo } } },
          },
        },
      });
      assert.deepEqual(req, { ran: true, group: `centinela-42-cmd-${runId}`, cancel: false });
    }

    // 4. Non-request labels (triage, triage: approved, bug) -> triage queue, cancel: true
    for (const labelName of ['triage', 'triage: approved', 'bug']) {
      const nonReq = evaluate({
        github: {
          repository: baseRepo,
          event_name: 'issues',
          run_id: 350,
          event: {
            action: 'labeled',
            label: { name: labelName },
            issue: { number: 42 },
          },
        },
      });
      assert.deepEqual(nonReq, { ran: true, group: 'centinela-42', cancel: true });
    }

    // 5. unlabeled with centinela: ai-review -> rejected by if:
    const unlabeled = evaluate({
      github: {
        repository: baseRepo,
        event_name: prEvent,
        run_id: 360,
        event: {
          action: 'unlabeled',
          label: { name: 'centinela: ai-review' },
          pull_request: { number: 42, head: { repo: { full_name: baseRepo } } },
        },
      },
    });
    assert.equal(unlabeled.ran, false);

    // 6. @centinela mention (non-command) -> centinela-42-reply, cancel: false
    const mention = evaluate({
      github: {
        repository: baseRepo,
        event_name: 'issue_comment',
        run_id: 401,
        event: {
          action: 'created',
          issue: { number: 42 },
          comment: { user: { type: 'User' }, body: 'Hey @centinela why did you flag this?' },
        },
      },
    });
    assert.deepEqual(mention, { ran: true, group: 'centinela-42-reply', cancel: false });

    // 7. Top-level pull_request_review_comment (in_reply_to_id: null) -> rejected by if:
    const topLevelReviewComment = evaluate({
      github: {
        repository: baseRepo,
        event_name: 'pull_request_review_comment',
        run_id: 402,
        event: {
          action: 'created',
          pull_request: { number: 42 },
          comment: { user: { type: 'User' }, in_reply_to_id: null, body: 'Looks nice!' },
        },
      },
    });
    assert.equal(topLevelReviewComment.ran, false);

    // 8. Thread reply pull_request_review_comment (in_reply_to_id: 500) -> centinela-42-reply, cancel: false
    const threadReply = evaluate({
      github: {
        repository: baseRepo,
        event_name: 'pull_request_review_comment',
        run_id: 403,
        event: {
          action: 'created',
          pull_request: { number: 42 },
          comment: { user: { type: 'User' }, in_reply_to_id: 500, body: 'Good catch, fixed.' },
        },
      },
    });
    assert.deepEqual(threadReply, { ran: true, group: 'centinela-42-reply', cancel: false });

    // 9. Approved PR review -> triage queue, cancel: true
    const approvedReview = evaluate({
      github: {
        repository: baseRepo,
        event_name: 'pull_request_review',
        run_id: 450,
        event: {
          action: 'submitted',
          pull_request: { number: 42 },
          review: { state: 'approved', user: { type: 'User' } },
        },
      },
    });
    assert.deepEqual(approvedReview, { ran: true, group: 'centinela-42', cancel: true });

    // 10. Combined lifecycle events for github-models -> centinela-lifecycle, cancel: false
    if (src.combinedLifecycle) {
      for (const eventName of ['schedule', 'workflow_dispatch']) {
        const life = evaluate({
          github: { repository: baseRepo, event_name: eventName, run_id: 500, event: {} },
        });
        assert.deepEqual(life, { ran: true, group: 'centinela-lifecycle', cancel: false });
      }
    }

    // 11. Queue simulation: triage running; command, request label, line comment, thread reply, and push arrive
    const sim = createQueueSimulator();
    const arrivals = [
      ['triage-1', prSync],
      [
        'cmd-review',
        evaluate({
          github: {
            repository: baseRepo,
            event_name: 'issue_comment',
            run_id: 601,
            event: {
              action: 'created',
              issue: { number: 42 },
              comment: { user: { type: 'User' }, body: '/centinela review' },
            },
          },
        }),
      ],
      [
        'label-ai-review',
        evaluate({
          github: {
            repository: baseRepo,
            event_name: prEvent,
            run_id: 602,
            event: {
              action: 'labeled',
              label: { name: 'centinela: ai-review' },
              pull_request: { number: 42, head: { repo: { full_name: baseRepo } } },
            },
          },
        }),
      ],
      ['top-level-line-comment', topLevelReviewComment],
      ['thread-reply', threadReply],
      ['triage-2-push', prSync],
    ];
    for (const [id, ev] of arrivals) {
      if (ev.ran) sim.enqueue(id, ev.group, ev.cancel);
    }
    const cancelledIds = sim.events.filter(e => e.state === 'cancelled').map(e => e.id);
    assert.deepEqual(cancelledIds, ['triage-1'], 'only older triage should be cancelled by newer push');
    assert.equal(sim.groups.get('centinela-42-cmd-601')?.running, 'cmd-review');
    assert.equal(sim.groups.get('centinela-42-cmd-602')?.running, 'label-ai-review');
    assert.equal(sim.groups.get('centinela-42-reply')?.running, 'thread-reply');
  });
}

// --- Pure pending-marker & ledger-patch unit tests (src/lib/ai.mjs) ---

test('pending marker helpers preserve all header markers and enforce TTL, owner and bot checks', () => {
  assert.equal(typeof ai.aiPendingMarker, 'function');
  assert.equal(typeof ai.readAiPending, 'function');
  assert.equal(typeof ai.stripAiPending, 'function');
  assert.equal(typeof ai.withAiPending, 'function');
  assert.equal(typeof ai.isPendingActive, 'function');
  assert.equal(typeof ai.isAiReviewPending, 'function');
  assert.equal(typeof ai.patchAiLedger, 'function');

  const config = resolveConfig({});
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'abcdef1234567890';
  const blobs = ai.serializeBlobMap(
    [{ filename: 'src/a.js', sha: '1111111111111111', status: 'modified' }],
    { includedFiles: ['src/a.js'] }
  );
  const findingsMarker = ai.serializeFindings([
    { file: 'src/a.js', line: 5, category: 'bug', severity: 'maintainer', title: 'Bug', detail: 'Details' },
  ]);
  const aiBody = ai.renderAiComment({
    head,
    language: 'en',
    model: 'claude-sonnet',
    outcome: { result: { summary: 'Looks good', findings: [] } },
    files: ['src/a.js'],
    blobs,
    runTimestamps: [now - 5000],
    findingsMarker,
    cost: { month: '2026-12', usd: 0.042, partial: false },
  });

  const stampedAi = ai.withAiPending(aiBody, head, now, { src: 'cmd', run: 'run_42' });
  assert.equal(ai.readAiHead(stampedAi), head);
  assert.deepEqual(ai.readAiRunTimestamps(stampedAi), [now - 5000]);
  assert.deepEqual(ai.readAiCost(stampedAi), { month: '2026-12', usd: 0.042, partial: false });
  assert.deepEqual({ ...ai.readAiBlobs(stampedAi) }, { 'src/a.js': '111111111111' });
  assert.equal(ai.readAiFindings(stampedAi).length, 1);
  assert.deepEqual(ai.readAiPending(stampedAi), { head, at: now, src: 'cmd', run: 'run_42' });
  assert.equal(ai.stripAiPending(stampedAi), aiBody);

  // Also preserves triage summary marker (parseMarker / readMarker)
  const triageBody = renderComment({
    kind: 'pr',
    repo: 'owner/repo',
    config,
    author: 'dev',
    findings: [],
    language: 'en',
    key: 'deadbeef1234',
    rulesVersion: 'v1',
    approved: false,
    approvedSha: null,
  });
  const stampedTriage = ai.withAiPending(triageBody, head, now, { src: 'triage', run: '999' });
  assert.equal(readMarker(stampedTriage), 'deadbeef1234');
  assert.equal(parseMarker(stampedTriage)?.key, 'deadbeef1234');
  assert.deepEqual(ai.readAiPending(stampedTriage), { head, at: now, src: 'triage', run: '999' });
  assert.equal(ai.stripAiPending(stampedTriage), triageBody);

  // TTL, future skew, head matching, ignoreTriage
  const pendingTriage = ai.readAiPending(stampedTriage);
  assert.equal(ai.isPendingActive(pendingTriage, { head, now: now + 1000 }), true);
  assert.equal(ai.isPendingActive(pendingTriage, { head, now: now + 1000, ignoreTriage: true }), false);
  assert.equal(ai.isPendingActive(pendingTriage, { head: '99999999', now: now + 1000 }), false);
  assert.equal(ai.isPendingActive(pendingTriage, { head, now: now + ai.AI_PENDING_TTL_MS }), false);
  assert.equal(ai.isPendingActive(pendingTriage, { head, now: now - 60_000 }), false);
  assert.equal(ai.isPendingActive(pendingTriage, { head, now: now - 59_000 }), true);

  // Bot ownership & spoofed comments
  const forgedUser = {
    id: 1,
    user: { type: 'User', login: 'attacker' },
    body: stampedAi,
  };
  const forgedOtherBot = {
    id: 2,
    user: { type: 'Bot', login: 'other-bot[bot]' },
    body: stampedAi,
  };
  const botUnmarked = {
    id: 3,
    user: { type: 'Bot', login: 'centinela[bot]' },
    body: `random text\n${ai.aiPendingMarker(head, now, { src: 'cmd', run: '1' })}`,
  };
  const realBot = {
    id: 4,
    user: { type: 'Bot', login: 'centinela[bot]' },
    body: stampedTriage,
  };
  assert.equal(
    ai.isAiReviewPending([forgedUser, forgedOtherBot, botUnmarked], {
      head,
      botLogin: 'centinela[bot]',
      now: now + 1000,
    }),
    false
  );
  assert.equal(
    ai.isAiReviewPending([realBot], {
      head,
      botLogin: 'centinela[bot]',
      now: now + 1000,
    }),
    true
  );
  assert.equal(
    ai.isAiReviewPending([realBot], {
      head,
      botLogin: 'centinela[bot]',
      now: now + 1000,
      ignoreTriage: true,
    }),
    false
  );

  // patchAiLedger updates existing markers and inserts missing ones without touching blobs/findings/prose/pending
  const patchedExisting = ai.patchAiLedger(stampedAi, {
    runTimestamps: [now - 5000, now],
    cost: { month: '2026-12', usd: 0.123456, partial: true },
  });
  assert.equal(ai.readAiHead(patchedExisting), head);
  assert.deepEqual(ai.readAiRunTimestamps(patchedExisting), [now - 5000, now]);
  assert.deepEqual(ai.readAiCost(patchedExisting), { month: '2026-12', usd: 0.123456, partial: true });
  assert.deepEqual({ ...ai.readAiBlobs(patchedExisting) }, { 'src/a.js': '111111111111' });
  assert.equal(ai.readAiFindings(patchedExisting).length, 1);
  assert.deepEqual(ai.readAiPending(patchedExisting), { head, at: now, src: 'cmd', run: 'run_42' });
  assert.match(patchedExisting, /Looks good/);

  const bareAi = ai.renderAiComment({
    head,
    language: 'en',
    model: 'claude-sonnet',
    outcome: { result: { summary: 'Bare summary', findings: [] } },
    files: ['src/a.js'],
    blobs,
    findingsMarker,
  });
  const patchedBare = ai.patchAiLedger(bareAi, {
    runTimestamps: [now],
    cost: { month: '2026-12', usd: 0.05, partial: false },
  });
  assert.deepEqual(ai.readAiRunTimestamps(patchedBare), [now]);
  assert.deepEqual(ai.readAiCost(patchedBare), { month: '2026-12', usd: 0.05, partial: false });
  assert.deepEqual({ ...ai.readAiBlobs(patchedBare) }, { 'src/a.js': '111111111111' });
  assert.equal(ai.readAiFindings(patchedBare).length, 1);
  assert.match(patchedBare, /Bare summary/);
});

test('github client updateComment sends PATCH only and never POST', async () => {
  const calls = [];
  const client = createClient({
    token: 'tok',
    repo: 'owner/repo',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ id: 77, body: 'updated' }), { status: 200 });
    },
  });
  assert.equal(typeof client.updateComment, 'function');
  const res = await client.updateComment(77, 'updated');
  assert.equal(res.data.id, 77);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PATCH');
  assert.match(calls[0].url, /\/repos\/owner\/repo\/issues\/comments\/77$/);
});

// --- Shared stateful in-memory GitHub mock for runtime concurrency tests ---

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStatefulRepo({
  headSha = 'aaaa1111aaaa1111',
  prLabels = [],
  issueLabels = [],
  comments = [],
  files = [{ filename: 'src/app.js', status: 'modified', additions: 10, deletions: 2, sha: '1111222233334444', patch: '@@ -1,2 +1,4 @@\n+const x = 1;' }],
  botLogin = 'centinela[bot]',
  prAuthor = { login: 'contrib', association: 'FIRST_TIME_CONTRIBUTOR' },
  hooks = {},
} = {}) {
  const state = {
    headSha,
    prLabels: [...prLabels],
    issueLabels: [...issueLabels],
    comments: comments.map(c => ({ ...c })),
    nextCommentId: 100,
    statuses: [],
    reviewsPosted: [],
    reviewCommentsPosted: [],
    updateCommentCalls: [],
    upsertCommentCalls: [],
    addLabelsCalls: [],
    removeLabelCalls: [],
    reactions: [],
  };

  const client = {
    pull: async number => {
      if (hooks.pull) await hooks.pull(state);
      return {
        number,
        state: 'open',
        draft: false,
        title: 'feat: add helper',
        body: '## Summary\nAdds helper\n## Test plan\nRun tests',
        user: { login: prAuthor.login },
        author_association: prAuthor.association,
        labels: state.prLabels.map(name => ({ name })),
        head: { sha: state.headSha, ref: 'feat/x', repo: { full_name: 'contrib/repo' } },
        base: { sha: 'base0000base0000', ref: 'main', repo: { full_name: 'owner/repo' } },
      };
    },
    issue: async number => {
      if (hooks.issue) await hooks.issue(state);
      return {
        number,
        state: 'open',
        title: 'App crashes on start',
        body: 'It just crashes',
        user: { login: 'contrib' },
        author_association: 'NONE',
        labels: state.issueLabels.map(name => ({ name })),
      };
    },
    openItems: async () => [
      {
        number: 7,
        state: 'open',
        draft: false,
        pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/7' },
        title: 'feat: add helper',
        body: '## Summary\nAdds helper',
        user: { login: 'contrib' },
        author_association: 'FIRST_TIME_CONTRIBUTOR',
        labels: state.prLabels.map(name => ({ name })),
      },
    ],
    comments: async () => {
      if (hooks.comments) await hooks.comments(state);
      return state.comments.map(c => ({ ...c }));
    },
    pullFiles: async () => {
      if (hooks.pullFiles) await hooks.pullFiles(state);
      return files;
    },
    pullCommits: async () => [
      {
        sha: state.headSha,
        author: { login: 'contrib' },
        committer: { login: 'contrib' },
        commit: { message: 'feat: add helper', verification: { verified: true } },
      },
    ],
    fileAt: async () => {
      if (hooks.fileAt) await hooks.fileAt(state);
      return 'const x = 1;\n';
    },
    tree: async () => files.map(f => f.filename),
    repository: async () => ({ default_branch: 'main', private: false }),
    collaboratorPermission: async login => (login === 'maint' ? 'admin' : 'read'),
    reviews: async () => [],
    reviewComments: async () => [],
    reviewThreads: async () => [],
    checkRuns: async () => [],
    commitTree: async () => 'tree1234',
    repoIssueComments: async () => [],
    ensureLabel: async () => {},
    addLabels: async (_n, ls) => {
      if (hooks.addLabels) await hooks.addLabels(state, ls);
      state.addLabelsCalls.push([...ls]);
      for (const l of ls) {
        if (!state.prLabels.includes(l)) state.prLabels.push(l);
        if (!state.issueLabels.includes(l)) state.issueLabels.push(l);
      }
    },
    removeLabel: async (_n, name) => {
      if (hooks.removeLabel) await hooks.removeLabel(state, name);
      state.removeLabelCalls.push(name);
      state.prLabels = state.prLabels.filter(l => l !== name);
      state.issueLabels = state.issueLabels.filter(l => l !== name);
    },
    upsertComment: async (_n, existing, body) => {
      if (hooks.upsertComment) await hooks.upsertComment(state, existing, body);
      state.upsertCommentCalls.push({ existingId: existing?.id ?? null, body });
      if (existing) {
        const idx = state.comments.findIndex(c => c.id === existing.id);
        if (idx !== -1) {
          state.comments[idx] = { ...state.comments[idx], body };
          return { data: { ...state.comments[idx] } };
        }
      }
      const created = {
        id: state.nextCommentId++,
        user: { type: 'Bot', login: botLogin },
        body,
      };
      state.comments.push(created);
      return { data: { ...created } };
    },
    updateComment: async (commentId, body) => {
      if (hooks.updateComment) await hooks.updateComment(state, commentId, body);
      state.updateCommentCalls.push({ commentId, body });
      const idx = state.comments.findIndex(c => c.id === commentId);
      if (idx === -1) return { data: null };
      state.comments[idx] = { ...state.comments[idx], body };
      return { data: { ...state.comments[idx] } };
    },
    setStatus: async (sha, statusState, description) => {
      if (hooks.setStatus) await hooks.setStatus(state, sha, statusState, description);
      state.statuses.push({ sha, state: statusState, description });
    },
    createReview: async (_n, review) => {
      if (hooks.createReview) await hooks.createReview(state, review);
      state.reviewsPosted.push(review);
      return { data: { id: 1 } };
    },
    createReviewComment: async (_n, comment) => {
      state.reviewCommentsPosted.push(comment);
      return { data: { id: 1 } };
    },
    react: async (id, content) => state.reactions.push({ id, content }),
    comment: async (_n, body) => {
      const created = { id: state.nextCommentId++, user: { type: 'Bot', login: botLogin }, body };
      state.comments.push(created);
      return { data: created };
    },
  };
  return { state, client };
}

function makeFakeModel({ onComplete = null, findings = [], summary = 'Clean PR', payload = null } = {}) {
  let calls = 0;
  const runCall = async req => {
    calls++;
    if (onComplete) await onComplete(calls, req);
    const body = payload ?? { summary, findings };
    return {
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify(body) }],
      usage: { input_tokens: 1000, output_tokens: 200 },
    };
  };
  const model = {
    provider: 'anthropic',
    capabilities: { maxInputTokens: 200_000, supportsCaching: false, supportsEffort: false, supportsTools: false },
    messages: { create: runCall },
    beta: {
      messages: {
        stream: req => ({ finalMessage: () => runCall(req) }),
      },
    },
  };
  return { model, getCalls: () => calls };
}

function baseConfig(overrides = {}) {
  const { ai: aiOverrides, issues: issueOverrides, ...rest } = overrides;
  return resolveConfig({
    pullRequest: { sections: [], requireConventionalTitle: false },
    ai: {
      provider: 'anthropic',
      agentic: false,
      autoReview: 'tiered',
      inline: false,
      showCost: false,
      ...aiOverrides,
    },
    issues: { aiTriage: false, ...issueOverrides },
    ...rest,
  });
}

const TEST_ENV = Object.freeze({ GITHUB_EVENT_NAME: 'pull_request_target' });

function awaitBeforeExit(signalPromise, runnerPromise, label) {
  return Promise.race([
    signalPromise,
    runnerPromise.then(
      () => {
        throw new Error(`${label} exited before signaling`);
      },
      err => {
        throw err;
      }
    ),
  ]);
}

// --- Concurrent overlap runtime tests ---

test('overlapping triagePullRequest and /centinela recheck on a fresh PR leaves 1 summary comment and syncs fresh labels', async () => {
  const gate = deferred();
  let pullFilesCount = 0;
  const { state, client } = makeStatefulRepo({
    prLabels: ['size/L'],
    hooks: {
      pullFiles: async () => {
        pullFilesCount++;
        if (pullFilesCount === 1) await gate.promise;
      },
    },
  });
  const config = baseConfig({ ai: { autoReview: 'off', agentic: false } });
  const logs = [];
  const opts = {
    client,
    config,
    number: 7,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    env: TEST_ENV,
    log: m => logs.push(m),
  };

  const p1 = triagePullRequest({ ...opts, triageQueue: true, runId: '100' });
  // Let p1 fetch initial comments (empty) and stall at pullFiles
  await new Promise(r => setTimeout(r, 10));
  const p2 = runCommand({
    command: { name: 'recheck', login: 'maint', association: 'OWNER', commentId: 1, language: 'en' },
    options: opts,
    kind: 'pr',
    env: TEST_ENV,
  });
  await p2;
  gate.resolve();
  await p1;

  const summaries = state.comments.filter(c => readMarker(c.body));
  assert.equal(summaries.length, 1, 'should only have one triage summary comment');
  // Second finisher saw fresh labels (size/L already removed by p2), so size/L was only removed once
  assert.equal(state.removeLabelCalls.filter(l => l === 'size/L').length, 1);
});

test('overlapping triageIssue runs on a fresh issue leave 1 summary comment, 1 AI triage comment, and sync fresh labels', async () => {
  const gate = deferred();
  let issueRead = 0;
  const { state, client } = makeStatefulRepo({
    issueLabels: [],
    hooks: {
      issue: async () => {
        issueRead++;
        if (issueRead === 1) await gate.promise;
      },
    },
  });
  const { model } = makeFakeModel({
    payload: {
      kind: 'user-bug',
      labels: ['needs-info', 'area:core'],
      duplicateOf: 0,
      fixedByPr: 0,
      closeIfFixed: false,
      needsClarification: true,
      questions: ['What version?'],
      relevantFiles: [],
      contributionBrief: '',
      summary: 'Missing repro steps.',
    },
  });
  const config = baseConfig({ issues: { aiTriage: true, autoLabel: true } });
  const opts = {
    client,
    config,
    number: 9,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    env: TEST_ENV,
    log: () => {},
  };

  const p1 = triageIssue({ ...opts, runAi: true });
  await new Promise(r => setTimeout(r, 10));
  const p2 = triageIssue({ ...opts, runAi: true });
  await p2;
  gate.resolve();
  await p1;

  const summaries = state.comments.filter(c => readMarker(c.body));
  const aiComments = state.comments.filter(c => c.body.startsWith('<!-- centinela-issue-ai'));
  assert.equal(summaries.length, 1, 'should leave 1 issue summary comment');
  assert.equal(aiComments.length, 1, 'should leave 1 AI issue triage comment');
  assert.equal(
    state.addLabelsCalls.flat().filter(l => l === 'area:core').length,
    1,
    'fresh labels should prevent duplicate auto-label addition'
  );
});

test('existing-summary /centinela recheck loading before pending stamp preserves active lease so subsequent /centinela review skips', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'bbbb2222bbbb2222';
  const config = baseConfig();
  const initialSummary = renderComment({
    kind: 'pr',
    repo: 'owner/repo',
    config,
    author: 'contrib',
    findings: [],
    language: 'en',
    key: 'abcd1234',
    rulesVersion: 'v1',
    approved: false,
    approvedSha: null,
  });

  const recheckPause = deferred();
  const llmStarted = deferred();
  const llmRelease = deferred();
  let pullFilesSeen = 0;

  const { state, client } = makeStatefulRepo({
    headSha: head,
    comments: [{ id: 10, user: { type: 'Bot', login: 'centinela[bot]' }, body: initialSummary }],
    hooks: {
      pullFiles: async () => {
        pullFilesSeen++;
        if (pullFilesSeen === 1) await recheckPause.promise;
      },
    },
  });

  const { model, getCalls } = makeFakeModel({
    onComplete: async () => {
      llmStarted.resolve();
      await llmRelease.promise;
    },
  });

  const opts = {
    client,
    config,
    number: 7,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    env: TEST_ENV,
    clock: () => now,
    log: () => {},
  };

  // Start recheck first: it reads existing comment #10 (no pending marker yet) and pauses in pullFiles
  const recheckRun = triagePullRequest({ ...opts, recheck: true, triageQueue: false, runId: 'recheck1' });
  await new Promise(r => setTimeout(r, 10));

  // Triage run starts, stamps pending lease on #10, and enters auto AI review (waiting in LLM)
  const triageRun = triagePullRequest({ ...opts, triageQueue: true, runId: 'triage1' });
  await awaitBeforeExit(llmStarted.promise, triageRun, 'triageRun');

  // Release recheck so it publishes AFTER triage stamped the pending marker on #10
  recheckPause.resolve();
  await recheckRun;

  // The pending marker stamped by triage must still be intact on #10
  assert.ok(ai.readAiPending(state.comments.find(c => c.id === 10).body), 'recheck must preserve active pending lease');

  // Now a concurrent /centinela review arrives while triage's auto AI review is still running
  await runCommand({
    command: { name: 'review', again: false, full: false, login: 'maint', association: 'OWNER', commentId: 2, language: 'en' },
    options: { ...opts, runId: 'cmd1' },
    kind: 'pr',
    env: TEST_ENV,
  });

  // Finish triage's auto AI review
  llmRelease.resolve();
  await triageRun;

  assert.equal(getCalls(), 1, 'LLM should only be called once');
  const aiComments = state.comments.filter(c => c.body.startsWith(ai.AI_MARKER));
  assert.equal(aiComments.length, 1, 'should only have 1 AI review comment');
  assert.equal(ai.readAiPending(state.comments.find(c => c.id === 10).body), null, 'pending lease cleared after finish');
});

test('runAiReview pre-claim re-fetch preserves newer comment body and aborts if head moved or another run claimed/completed it', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'cccc3333cccc3333';
  const config = baseConfig();

  // Case A: summary comment body updated between initial read and pre-LLM claim -> stamp onto newer body
  {
    let fileAtCalls = 0;
    const { state, client } = makeStatefulRepo({
      headSha: head,
      comments: [
        {
          id: 20,
          user: { type: 'Bot', login: 'centinela[bot]' },
          body: '<!-- centinela key=1111aaaa seen= -->\nOLD BODY',
        },
      ],
      hooks: {
        fileAt: async st => {
          fileAtCalls++;
          if (fileAtCalls === 1) {
            st.comments[0].body = '<!-- centinela key=2222bbbb seen= -->\nNEWER SUMMARY BODY';
          }
        },
      },
    });
    let bodyDuringLlm = null;
    const { model, getCalls } = makeFakeModel({
      onComplete: async () => {
        bodyDuringLlm = state.comments[0].body;
      },
    });
    await runAiReview({
      options: {
        client,
        config,
        number: 7,
        dryRun: false,
        repo: 'owner/repo',
        version: 'v1',
        botLogin: 'centinela[bot]',
        runId: 'r1',
        clock: () => now,
        log: () => {},
      },
      env: TEST_ENV,
      model,
    });
    assert.equal(getCalls(), 1);
    assert.match(bodyDuringLlm, /NEWER SUMMARY BODY/, 'claim PATCH must not revert newer summary body');
    assert.ok(ai.readAiPending(bodyDuringLlm), 'lease should be stamped during LLM call');
    assert.equal(ai.readAiPending(state.comments[0].body), null, 'lease should be cleared after completion');
    assert.match(state.comments[0].body, /NEWER SUMMARY BODY/);
  }

  // Case B: head moved between initial read and pre-LLM claim -> skip without calling LLM
  {
    const { state, client } = makeStatefulRepo({
      headSha: head,
      hooks: {
        fileAt: async st => {
          st.headSha = 'dddd4444dddd4444';
        },
      },
    });
    const { model, getCalls } = makeFakeModel();
    await runAiReview({
      options: {
        client,
        config,
        number: 7,
        dryRun: false,
        repo: 'owner/repo',
        version: 'v1',
        botLogin: 'centinela[bot]',
        runId: 'r2',
        clock: () => now,
        log: () => {},
      },
      env: TEST_ENV,
      model,
    });
    assert.equal(getCalls(), 0, 'should abort before LLM when head moved');
    assert.equal(state.updateCommentCalls.length, 0);
  }

  // Case C: another run stamped a lease between initial read and pre-LLM claim -> skip without calling LLM
  {
    const { client } = makeStatefulRepo({
      headSha: head,
      comments: [
        {
          id: 21,
          user: { type: 'Bot', login: 'centinela[bot]' },
          body: '<!-- centinela key=3333cccc seen= -->\nSummary',
        },
      ],
      hooks: {
        fileAt: async st => {
          st.comments[0].body = ai.withAiPending(st.comments[0].body, head, now, { src: 'cmd', run: 'other' });
        },
      },
    });
    const { model, getCalls } = makeFakeModel();
    await runAiReview({
      options: {
        client,
        config,
        number: 7,
        dryRun: false,
        repo: 'owner/repo',
        version: 'v1',
        botLogin: 'centinela[bot]',
        runId: 'r3',
        clock: () => now + 1000,
        log: () => {},
      },
      env: TEST_ENV,
      model,
    });
    assert.equal(getCalls(), 0, 'should abort before LLM when another run claimed lease');
  }
});

test('replacement triageQueue run supersedes a dead src=triage lease even when review key is unchanged', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'eeee5555eeee5555';
  const config = baseConfig();

  // First run to compute the exact unchanged summary comment, then simulate an abandoned src=triage lease
  const { state, client } = makeStatefulRepo({ headSha: head });
  await triagePullRequest({
    client,
    config: baseConfig({ ai: { autoReview: 'off', agentic: false } }),
    number: 7,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    triageQueue: true,
    runId: 'dead-run',
    env: TEST_ENV,
    clock: () => now,
    log: () => {},
  });
  // Stamp an abandoned src=triage pending marker (simulating SIGKILL before finally)
  state.comments[0].body = ai.withAiPending(state.comments[0].body, head, now, {
    src: 'triage',
    run: 'dead-run',
  });

  const { model, getCalls } = makeFakeModel();
  await triagePullRequest({
    client,
    config,
    number: 7,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    triageQueue: true,
    runId: 'replacement-run',
    env: TEST_ENV,
    clock: () => now + 2000,
    log: () => {},
  });
  assert.equal(getCalls(), 1, 'replacement triageQueue run should supersede dead src=triage lease and run AI review');
  assert.equal(ai.readAiPending(state.comments[0].body), null);
});

test('runBackfill (triageQueue: false) tags src=cmd and respects active src=triage leases; triage honors backfill src=cmd leases', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'ffff6666ffff6666';
  const config = baseConfig();

  // Part 1: triageQueue run is active with src=triage -> backfill skips auto AI review
  {
    const llmStarted = deferred();
    const llmRelease = deferred();
    const { state, client } = makeStatefulRepo({ headSha: head });
    // Expose no summary comment to runBackfill's ownComment check until after triage starts?
    // Test directly by calling triagePullRequest({ triageQueue: false }) simulating runBackfill's call
    const { model, getCalls } = makeFakeModel({
      onComplete: async () => {
        llmStarted.resolve();
        await llmRelease.promise;
      },
    });
    const opts = {
      client,
      config,
      number: 7,
      dryRun: false,
      force: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      model,
      env: TEST_ENV,
      clock: () => now,
      log: () => {},
    };
    const triageRun = triagePullRequest({ ...opts, triageQueue: true, runId: 't1' });
    await awaitBeforeExit(llmStarted.promise, triageRun, 'triageRun');
    await triagePullRequest({ ...opts, triageQueue: false, recheck: true, runId: 'bf1' });
    llmRelease.resolve();
    await triageRun;
    assert.equal(getCalls(), 1, 'non-triageQueue caller must honor active src=triage lease');
    assert.equal(state.comments.filter(c => c.body.startsWith(ai.AI_MARKER)).length, 1);
  }

  // Part 2: runBackfill starts first -> stamps src=cmd -> triageQueue: true run honors active src=cmd lease
  {
    const llmStarted = deferred();
    const llmRelease = deferred();
    const { state, client } = makeStatefulRepo({ headSha: head });
    let stampedSrc = null;
    const { model, getCalls } = makeFakeModel({
      onComplete: async () => {
        stampedSrc = ai.readAiPending(state.comments[0]?.body)?.src ?? null;
        llmStarted.resolve();
        await llmRelease.promise;
      },
    });
    const opts = {
      client,
      config,
      number: 7,
      dryRun: false,
      force: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      model,
      env: TEST_ENV,
      clock: () => now,
      log: () => {},
    };
    const bfRun = runBackfill({ ...opts, runId: 'bf2' });
    await awaitBeforeExit(llmStarted.promise, bfRun, 'bfRun');
    assert.equal(stampedSrc, 'cmd', 'runBackfill must tag its lease src=cmd');

    await triagePullRequest({ ...opts, triageQueue: true, force: true, runId: 't2' });
    llmRelease.resolve();
    await bfRun;
    assert.equal(getCalls(), 1, 'triageQueue run must honor active backfill src=cmd lease');
  }
});

test('centinela: ai-review label skips while active, but repeats once completed', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = '1234567812345678';
  const config = baseConfig();
  const llmStarted = deferred();
  const llmRelease = deferred();
  const { state, client } = makeStatefulRepo({ headSha: head, prLabels: ['centinela: ai-review'] });
  const { model, getCalls } = makeFakeModel({
    onComplete: async callNum => {
      if (callNum === 1) {
        llmStarted.resolve();
        await llmRelease.promise;
      }
    },
  });
  const opts = {
    client,
    config,
    number: 7,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    env: TEST_ENV,
    clock: () => now,
    log: () => {},
  };

  const triageRun = triagePullRequest({ ...opts, triageQueue: true, runId: 't1' });
  await awaitBeforeExit(llmStarted.promise, triageRun, 'triageRun');

  // Arriving while auto AI review is active: must skip duplicate LLM call
  await runLabeledAiReview({ ...opts, runId: 'lbl1' });
  assert.equal(getCalls(), 1);

  llmRelease.resolve();
  await triageRun;

  // Arriving after auto AI review completed: must re-run (again: true)
  await runLabeledAiReview({ ...opts, runId: 'lbl2' });
  assert.equal(getCalls(), 2, 'centinela: ai-review label should repeat a completed review');
  assert.equal(state.comments.filter(c => c.body.startsWith(ai.AI_MARKER)).length, 1);
});

test('manual review honors active lease by default and bypasses it with --again or --full', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = '2345678923456789';
  const config = baseConfig();
  const { state, client } = makeStatefulRepo({
    headSha: head,
    comments: [
      {
        id: 30,
        user: { type: 'Bot', login: 'centinela[bot]' },
        body: ai.withAiPending('<!-- centinela key=4444dddd seen= -->\nSummary', head, now, {
          src: 'triage',
          run: 'active1',
        }),
      },
    ],
  });
  const { model, getCalls } = makeFakeModel();
  const opts = {
    client,
    config,
    number: 7,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    env: TEST_ENV,
    clock: () => now + 1000,
    log: () => {},
  };

  // Plain manual review -> honors active lease (skips)
  await runCommand({
    command: { manual: true, name: 'review', again: false, full: false },
    options: opts,
    kind: 'pr',
    env: TEST_ENV,
  });
  assert.equal(getCalls(), 0, 'plain manual review must honor active lease');

  // Manual review with --again -> bypasses active lease
  await runCommand({
    command: { manual: true, name: 'review', again: true, full: false },
    options: opts,
    kind: 'pr',
    env: TEST_ENV,
  });
  assert.equal(getCalls(), 1, 'manual review --again must bypass active lease');

  // Re-stamp active lease on summary and test --full
  state.comments[0].body = ai.withAiPending('<!-- centinela key=4444dddd seen= -->\nSummary', head, now, {
    src: 'triage',
    run: 'active2',
  });
  await runCommand({
    command: { manual: true, name: 'review', again: false, full: true },
    options: opts,
    kind: 'pr',
    env: TEST_ENV,
  });
  assert.equal(getCalls(), 2, 'manual review --full must bypass active lease');
});

test('push during /centinela review skips stale publish, keeps newer summary, and preserves paid cost in ledger and run event', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head1 = 'aaaa0000aaaa0001';
  const head2 = 'bbbb0000bbbb0002';
  const config = baseConfig();
  const newerAiBody = ai.renderAiComment({
    head: head2,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: 'Newer head2 summary', findings: [] } },
    files: ['src/app.js'],
    runTimestamps: [now],
    cost: { month: '2026-12', usd: 0.01, partial: false },
  });

  const { state, client } = makeStatefulRepo({
    headSha: head1,
    comments: [
      { id: 40, user: { type: 'Bot', login: 'centinela[bot]' }, body: '<!-- centinela key=5555eeee seen= -->\nSummary' },
    ],
  });

  const { model } = makeFakeModel({
    summary: 'Stale head1 summary',
    onComplete: async () => {
      // Simulate push to head2 + head2 review publishing while head1 LLM call was in flight
      state.headSha = head2;
      state.comments.push({
        id: 41,
        user: { type: 'Bot', login: 'centinela[bot]' },
        body: newerAiBody,
      });
    },
  });

  const reported = [];
  await runAiReview({
    options: {
      client,
      config,
      number: 7,
      dryRun: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      runId: 'stale1',
      clock: () => now + 5000,
      onRunComplete: ev => reported.push(ev),
      log: () => {},
    },
    env: TEST_ENV,
    model,
    automatic: false,
  });

  const aiComment = state.comments.find(c => c.id === 41);
  assert.equal(ai.readAiHead(aiComment.body), head2, 'must not overwrite newer head2 AI summary');
  assert.match(aiComment.body, /Newer head2 summary/);
  assert.doesNotMatch(aiComment.body, /Stale head1 summary/);
  const recordedCost = ai.readAiCost(aiComment.body);
  assert.ok(recordedCost && recordedCost.usd > 0.01, 'paid cost from stale run must be merged into ledger');
  assert.equal(reported.length, 1, 'reportRun must still execute when publish is skipped');
  assert.equal(reported[0].phase, 'ai-review');
  assert.equal(ai.readAiPending(state.comments.find(c => c.id === 40).body), null, 'lease cleared in finally');
});

test('overlapping publishes merge latestExisting ledger and duplicate publish skip preserves cost & calls reportRun', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'cccc0000cccc0003';
  const config = baseConfig();
  const winnerBody = ai.renderAiComment({
    head,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: 'Winner summary', findings: [] } },
    files: ['src/app.js'],
    runTimestamps: [now + 1000],
    cost: { month: '2026-12', usd: 0.02, partial: false },
  });

  const { state, client } = makeStatefulRepo({ headSha: head });
  const { model } = makeFakeModel({
    summary: 'Loser duplicate summary',
    onComplete: async () => {
      // Another run published for the same head while this run was in flight
      state.comments.push({
        id: 50,
        user: { type: 'Bot', login: 'centinela[bot]' },
        body: winnerBody,
      });
    },
  });

  const reported = [];
  await runAiReview({
    options: {
      client,
      config,
      number: 7,
      dryRun: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      runId: 'dup1',
      clock: () => now + 2000,
      onRunComplete: ev => reported.push(ev),
      log: () => {},
    },
    env: TEST_ENV,
    model,
    automatic: true,
  });

  const aiComments = state.comments.filter(c => c.body.startsWith(ai.AI_MARKER));
  assert.equal(aiComments.length, 1, 'duplicate publish must be skipped');
  assert.match(aiComments[0].body, /Winner summary/);
  assert.deepEqual(ai.readAiRunTimestamps(aiComments[0].body), [now + 1000, now + 2000]);
  assert.ok(ai.readAiCost(aiComments[0].body).usd > 0.02, 'both runs costs must survive in ledger');
  assert.equal(reported.length, 1);
  assert.equal(reported[0].phase, 'ai-review');
});

test('error in setStatus after stamping pending marker clears the marker in finally', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'dddd0000dddd0004';
  const config = baseConfig();
  const { state, client } = makeStatefulRepo({
    headSha: head,
    hooks: {
      setStatus: async () => {
        throw new Error('GitHub status API 500');
      },
    },
  });
  const { model, getCalls } = makeFakeModel();

  await assert.rejects(
    triagePullRequest({
      client,
      config,
      number: 7,
      dryRun: false,
      force: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      model,
      triageQueue: true,
      runId: 'err1',
      env: TEST_ENV,
      clock: () => now,
      log: () => {},
    }),
    /GitHub status API 500/
  );

  assert.equal(getCalls(), 0);
  const summary = ownComment(state.comments, 'centinela[bot]');
  assert.ok(summary);
  assert.equal(ai.readAiPending(summary.body), null, 'pending marker must be cleared on setStatus error');
});

test('triagePullRequest respects concurrent /centinela pause and skips auto AI review', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'eeee0000eeee0005';
  const config = baseConfig();
  let pullCount = 0;
  const { state, client } = makeStatefulRepo({
    headSha: head,
    prLabels: [],
    hooks: {
      pull: async st => {
        pullCount++;
        // On second pull() (the pre-publish re-fetch), centinela: paused was added concurrently
        if (pullCount === 2) st.prLabels.push('centinela: paused');
      },
    },
  });
  const { model, getCalls } = makeFakeModel();

  await triagePullRequest({
    client,
    config,
    number: 7,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    triageQueue: true,
    runId: 'pause1',
    env: TEST_ENV,
    clock: () => now,
    log: () => {},
  });

  assert.equal(getCalls(), 0, 'must skip auto AI review when centinela: paused was added concurrently');
  const summary = ownComment(state.comments, 'centinela[bot]');
  assert.equal(ai.readAiPending(summary.body), null);
});

test('main() passes triageQueue: false for centinela: triage label on a PR and honors active src=triage lease', async () => {
  const now = Date.now();
  const head = 'f1110000f1110001';
  const dir = mkdtempSync(path.join(tmpdir(), 'centinela-pr-triage-label-'));
  const eventFile = path.join(dir, 'event.json');
  const pr = {
    number: 7,
    state: 'open',
    draft: false,
    title: 'feat: add helper',
    body: '## Summary\nAdds helper\n## Test plan\nRun tests',
    user: { login: 'contrib', type: 'User' },
    author_association: 'FIRST_TIME_CONTRIBUTOR',
    labels: [{ name: 'centinela: triage' }],
    head: { sha: head, ref: 'feat/x', repo: { full_name: 'contrib/repo' } },
    base: { sha: 'base0000base0000', ref: 'main', repo: { full_name: 'owner/repo' } },
  };
  writeFileSync(
    eventFile,
    JSON.stringify({
      action: 'labeled',
      label: { name: 'centinela: triage' },
      pull_request: pr,
      repository: { default_branch: 'main' },
    })
  );

  const cfgJson = JSON.stringify({
    pullRequest: { sections: [], requireConventionalTitle: false },
    ai: { provider: 'anthropic', agentic: false, autoReview: 'tiered', inline: false },
  });
  const seedSummary = ai.withAiPending(
    '<!-- centinela key=0000000000000000 seen= -->\nExisting summary',
    head,
    now,
    { src: 'triage', run: 'active-triage-1' }
  );
  const comments = [{ id: 11, user: { type: 'Bot', login: 'centinela[bot]' }, body: seedSummary }];
  let llmCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    if (u.hostname === 'api.anthropic.com') {
      llmCalls++;
      return Response.json({
        model: 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ summary: 'Duplicate', findings: [] }) }],
        usage: { input_tokens: 100, output_tokens: 50 },
      });
    }
    if (u.pathname.endsWith('/contents/.github/centinela.json')) {
      return new Response(cfgJson, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname.includes('/contents/src/app.js')) {
      return new Response('const x = 1;\n', { status: 200 });
    }
    if (u.pathname === '/repos/owner/repo/pulls/7' && method === 'GET') return Response.json(pr);
    if (u.pathname === '/repos/owner/repo/issues/7/comments' && method === 'GET') return Response.json(comments);
    if (u.pathname === '/repos/owner/repo/issues/comments/11' && method === 'PATCH') {
      const { body } = JSON.parse(init.body);
      comments[0] = { ...comments[0], body };
      return Response.json(comments[0]);
    }
    if (u.pathname === '/repos/owner/repo/pulls/7/files') {
      return Response.json([
        {
          filename: 'src/app.js',
          status: 'modified',
          additions: 10,
          deletions: 2,
          sha: '1111222233334444',
          patch: '@@ -1,2 +1,4 @@\n+const x = 1;',
        },
      ]);
    }
    if (u.pathname === '/repos/owner/repo/pulls/7/commits') {
      return Response.json([
        {
          sha: head,
          author: { login: 'contrib' },
          committer: { login: 'contrib' },
          commit: { message: 'feat: add helper', verification: { verified: true } },
        },
      ]);
    }
    if (u.pathname === '/repos/owner/repo/pulls/7/reviews') return Response.json([]);
    if (u.pathname === '/repos/owner/repo/pulls/7/comments') return Response.json([]);
    if (u.pathname === '/repos/owner/repo/commits/' + head) {
      return Response.json({ commit: { tree: { sha: 'tree1234' } } });
    }
    if (u.pathname === '/repos/owner/repo') return Response.json({ default_branch: 'main', private: false });
    if (u.pathname.includes('/git/trees/')) return Response.json({ tree: [{ path: 'src/app.js', type: 'blob' }] });
    if (method !== 'GET') return Response.json({});
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };

  const logs = [];
  try {
    await main(
      [],
      {
        GITHUB_EVENT_NAME: 'pull_request_target',
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_RUN_ID: 'cmd-triage-label-1',
        CENTINELA_BOT_LOGIN: 'centinela[bot]',
        ANTHROPIC_API_KEY: 'sk-ant-test',
      },
      msg => logs.push(msg)
    );
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }

  assert.equal(
    isTriageQueueEvent({ action: 'labeled', eventLabel: 'centinela: triage' }, baseConfig()),
    false,
    'centinela: triage label must not be treated as triageQueue'
  );
  assert.equal(
    isTriageQueueEvent({ action: 'labeled', eventLabel: 'centinela: ai-review' }, baseConfig()),
    false
  );
  assert.equal(
    isTriageQueueEvent({ action: 'labeled', eventLabel: 'triage' }, baseConfig()),
    true
  );
  assert.equal(llmCalls, 0, 'centinela: triage on PR runs in -cmd- queue and must not launch duplicate LLM call');
  const lease = ai.readAiPending(comments[0].body);
  assert.equal(lease?.src, 'triage', 'active src=triage lease must remain intact');
  assert.equal(lease?.run, 'active-triage-1');
  assert.ok(
    logs.some(m => m.includes('auto AI review skipped')),
    'should log that auto AI review was skipped due to active lease'
  );
});

test('stale-head handoff aborts before LLM when head moves during setStatus or pullFiles', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head1 = 'f2220000f2220001';
  const head2 = 'f2220000f2220002';
  const config = baseConfig();

  // Case A: head moves to H2 during setStatus on /centinela recheck while an active H2 lease exists
  {
    const { state, client } = makeStatefulRepo({
      headSha: head1,
      hooks: {
        setStatus: async st => {
          st.headSha = head2;
          const summary = ownComment(st.comments, 'centinela[bot]');
          if (summary) {
            summary.body = ai.withAiPending(summary.body, head2, now + 500, {
              src: 'triage',
              run: 'h2-active',
            });
          }
        },
      },
    });
    const { model, getCalls } = makeFakeModel();

    await triagePullRequest({
      client,
      config,
      number: 7,
      dryRun: false,
      force: false,
      recheck: true,
      triageQueue: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      model,
      runId: 'recheck-h1',
      env: TEST_ENV,
      clock: () => now,
      log: () => {},
    });

    assert.equal(getCalls(), 0, 'must abort stale-head handoff when head moved during setStatus');
    const summary = ownComment(state.comments, 'centinela[bot]');
    assert.equal(ai.readAiPending(summary.body)?.head, head2, 'active H2 lease must not be clobbered');
    assert.equal(ai.readAiPending(summary.body)?.run, 'h2-active');
  }

  // Case B: head moves to H2 during pullFiles inside executeAiReview when pendingClaimed is true
  {
    let pullFilesCalls = 0;
    const { state, client } = makeStatefulRepo({
      headSha: head1,
      hooks: {
        pullFiles: async st => {
          pullFilesCalls++;
          // Call 1 is triagePullRequest; call 2 is inside executeAiReview with pendingClaimed: true
          if (pullFilesCalls === 2) st.headSha = head2;
        },
      },
    });
    const { model, getCalls } = makeFakeModel();

    await triagePullRequest({
      client,
      config,
      number: 7,
      dryRun: false,
      force: false,
      triageQueue: true,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      model,
      runId: 'triage-h1',
      env: TEST_ENV,
      clock: () => now,
      log: () => {},
    });

    assert.equal(getCalls(), 0, 'must run preClaimPr head-moved check even when pendingClaimed is true');
    const summary = ownComment(state.comments, 'centinela[bot]');
    assert.equal(ai.readAiPending(summary.body), null, 'stale H1 lease must be cleared in finally');
  }
});

test('skipped or paused triageQueue replacement clears dead src=triage lease so subsequent labeled AI review runs', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'f3330000f3330001';
  const config = baseConfig({ mode: 'external' });

  // Maintainer PR without opt-in label exits early at shouldSkip
  const deadLeaseBody = ai.withAiPending(
    '<!-- centinela key=abc123 seen= -->\nSummary',
    head,
    now - 10_000,
    { src: 'triage', run: 'dead-triage-1' }
  );
  const { state, client } = makeStatefulRepo({
    headSha: head,
    prAuthor: { login: 'maint', association: 'OWNER' },
    prLabels: [],
    comments: [{ id: 21, user: { type: 'Bot', login: 'centinela[bot]' }, body: deadLeaseBody }],
  });
  const { model, getCalls } = makeFakeModel();

  await triagePullRequest({
    client,
    config,
    number: 7,
    dryRun: false,
    force: false,
    action: 'unlabeled',
    eventLabel: 'triage',
    triageQueue: true,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    runId: 'skip-replacement',
    env: TEST_ENV,
    clock: () => now,
    log: () => {},
  });

  assert.equal(ai.readAiPending(state.comments[0].body), null, 'dead src=triage lease must be cleared on early skip');

  await runLabeledAiReview({
    client,
    config,
    number: 7,
    dryRun: false,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    runId: 'manual-label-1',
    env: TEST_ENV,
    clock: () => now + 1000,
    log: () => {},
  });

  assert.equal(getCalls(), 1, 'runLabeledAiReview must execute once dead src=triage lease is cleared');

  // Verify paused triageQueue run also clears dead src=triage lease, but preserves active src=cmd lease
  const cmdLeaseBody = ai.withAiPending(
    '<!-- centinela key=abc123 seen= -->\nSummary',
    head,
    now - 5_000,
    { src: 'cmd', run: 'active-cmd-1' }
  );
  const { state: pausedState, client: pausedClient } = makeStatefulRepo({
    headSha: head,
    prLabels: ['centinela: paused'],
    comments: [
      { id: 22, user: { type: 'Bot', login: 'centinela[bot]' }, body: deadLeaseBody },
    ],
  });
  await triagePullRequest({
    client: pausedClient,
    config,
    number: 7,
    dryRun: false,
    force: false,
    triageQueue: true,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    runId: 'paused-replacement',
    env: TEST_ENV,
    clock: () => now,
    log: () => {},
  });
  assert.equal(ai.readAiPending(pausedState.comments[0].body), null, 'dead src=triage lease cleared on paused return');

  const { state: cmdState, client: cmdClient } = makeStatefulRepo({
    headSha: head,
    prAuthor: { login: 'maint', association: 'OWNER' },
    comments: [{ id: 23, user: { type: 'Bot', login: 'centinela[bot]' }, body: cmdLeaseBody }],
  });
  await triagePullRequest({
    client: cmdClient,
    config,
    number: 7,
    dryRun: false,
    force: false,
    triageQueue: true,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    runId: 'skip-keeps-cmd',
    env: TEST_ENV,
    clock: () => now,
    log: () => {},
  });
  assert.equal(ai.readAiPending(cmdState.comments[0].body)?.src, 'cmd', 'skipped triageQueue run must never clear src=cmd lease');
});

test('first-review stale-head skip persists monthly spend and quota onto summary comment without double-counting later', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head1 = 'f4440000f4440001';
  const head2 = 'f4440000f4440002';
  const config = baseConfig();
  const seedSummary = '<!-- centinela key=0000000000000000 seen= -->\nExisting triage summary';
  const { state, client } = makeStatefulRepo({
    headSha: head1,
    comments: [{ id: 31, user: { type: 'Bot', login: 'centinela[bot]' }, body: seedSummary }],
  });
  const { model } = makeFakeModel({
    summary: 'Stale H1 review',
    onComplete: async () => {
      state.headSha = head2;
    },
  });

  await runAiReview({
    options: {
      client,
      config,
      number: 7,
      dryRun: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      runId: 'first-stale-1',
      clock: () => now,
      log: () => {},
    },
    env: TEST_ENV,
    model,
    automatic: true,
  });

  const aiCommentsAfterSkip = state.comments.filter(c => c.body.startsWith(ai.AI_MARKER));
  assert.equal(aiCommentsAfterSkip.length, 0, 'must not post a brand-new stale AI comment');

  const spendAfterSkip = ai.sumMonthlyCostUsd({
    comments: state.comments,
    botLogin: 'centinela[bot]',
    now,
  });
  assert.ok(spendAfterSkip > 0, `sumMonthlyCostUsd must include paid skipped review cost, got ${spendAfterSkip}`);
  assert.deepEqual(ai.readAiRunTimestamps(state.comments[0].body), [now]);

  // Next triage on H2 updates summary comment and publishes the first AI comment: spend must sum cleanly without loss or double-count
  const { model: model2 } = makeFakeModel({ summary: 'Fresh H2 review' });
  await triagePullRequest({
    client,
    config,
    number: 7,
    dryRun: false,
    force: false,
    triageQueue: true,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model: model2,
    runId: 'h2-triage-1',
    env: TEST_ENV,
    clock: () => now + 5000,
    log: () => {},
  });

  const aiCommentsAfterH2 = state.comments.filter(c => c.body.startsWith(ai.AI_MARKER));
  assert.equal(aiCommentsAfterH2.length, 1);
  const spendAfterH2 = ai.sumMonthlyCostUsd({
    comments: state.comments,
    botLogin: 'centinela[bot]',
    now: now + 5000,
  });
  assert.equal(
    spendAfterH2,
    Number((spendAfterSkip * 2).toFixed(6)),
    'monthly spend must equal H1 skipped cost + H2 published cost with no loss or double-counting'
  );
});

test('post-inline publish re-fetches comments on unchanged head so concurrent ledger cost/timestamps are preserved', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'f5550000f5550001';
  const config = baseConfig({ ai: { inline: true, profile: 'assertive' } });
  const concurrentBody = ai.renderAiComment({
    head,
    language: 'en',
    model: 'claude-sonnet-4-6',
    outcome: { result: { summary: 'Concurrent H1 review', findings: [] } },
    files: ['src/app.js'],
    runTimestamps: [now + 1000],
    cost: { month: '2026-12', usd: 0.02, partial: false },
  });

  const { state, client } = makeStatefulRepo({
    headSha: head,
    hooks: {
      createReview: async st => {
        // Another run publishes a paid H1 AI comment while createReview is in flight (head unchanged)
        st.comments.push({
          id: 55,
          user: { type: 'Bot', login: 'centinela[bot]' },
          body: concurrentBody,
        });
      },
    },
  });
  const { model } = makeFakeModel({
    summary: 'Inline H1 review',
    findings: [
      {
        severity: 'maintainer',
        category: 'correctness',
        file: 'src/app.js',
        line: 1,
        title: 'Unused constant',
        detail: 'x is never used',
      },
    ],
  });

  await runAiReview({
    options: {
      client,
      config,
      number: 7,
      dryRun: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      runId: 'inline-race-1',
      clock: () => now + 2000,
      log: () => {},
    },
    again: true,
    env: TEST_ENV,
    model,
    automatic: true,
  });

  assert.equal(state.reviewsPosted.length, 1, 'inline review should have been posted');
  const aiComments = state.comments.filter(c => c.body.startsWith(ai.AI_MARKER));
  assert.equal(aiComments.length, 1, 'must update concurrent AI comment in place instead of duplicating');
  assert.deepEqual(
    ai.readAiRunTimestamps(aiComments[0].body),
    [now + 1000, now + 2000],
    'concurrent run timestamp must survive post-inline publish'
  );
  assert.ok(
    ai.readAiCost(aiComments[0].body).usd > 0.02,
    `concurrent run cost must survive post-inline publish, got ${ai.readAiCost(aiComments[0].body)?.usd}`
  );
});

test('transient comments() failure in triagePullRequest falls back to initial comments so active src=cmd lease is honored', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head = 'f6660000f6660001';
  const config = baseConfig();
  const cmdLeaseBody = ai.withAiPending(
    '<!-- centinela key=0000000000000000 seen= -->\nExisting summary',
    head,
    now - 5000,
    { src: 'cmd', run: 'active-cmd-lease' }
  );

  let commentsCalls = 0;
  const { state, client } = makeStatefulRepo({
    headSha: head,
    comments: [{ id: 61, user: { type: 'Bot', login: 'centinela[bot]' }, body: cmdLeaseBody }],
    hooks: {
      comments: async () => {
        commentsCalls++;
        if (commentsCalls === 2) throw new Error('GitHub API 503');
      },
    },
  });
  const { model, getCalls } = makeFakeModel();

  await triagePullRequest({
    client,
    config,
    number: 7,
    dryRun: false,
    force: false,
    triageQueue: true,
    repo: 'owner/repo',
    version: 'v1',
    botLogin: 'centinela[bot]',
    model,
    runId: 'transient-fetch-1',
    env: TEST_ENV,
    clock: () => now,
    log: () => {},
  });

  assert.equal(getCalls(), 0, 'must fall back to initial comments and honor active src=cmd lease');
  const summary = ownComment(state.comments, 'centinela[bot]');
  assert.equal(ai.readAiPending(summary.body)?.src, 'cmd', 'active src=cmd lease must stay preserved');
  assert.equal(ai.readAiPending(summary.body)?.run, 'active-cmd-lease');
});

test('readAiRunTimestamps and patchAiLedger preserve timestamps beneath >1000-char summary markers', () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const seen = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(8, '0'));
  const line1 = markerFor('a'.repeat(32), {
    approved: 'b'.repeat(40),
    tree: 'c'.repeat(40),
    seen,
  });
  assert.ok(line1.length > 1000, `expected >1000-char header line, got ${line1.length}`);

  const summary = `${line1}\nSummary body`;
  const patched = ai.patchAiLedger(summary, {
    runTimestamps: [now - 5000, now],
    cost: { month: '2026-12', usd: 0.05, partial: false },
  });
  assert.deepEqual(ai.readAiRunTimestamps(patched), [now - 5000, now]);
  assert.deepEqual(ai.readAiCost(patched), { month: '2026-12', usd: 0.05, partial: false });

  // Updating cost alone must not drop centinela-ai-runs beneath a long summary marker.
  const repatched = ai.patchAiLedger(patched, {
    cost: { month: '2026-12', usd: 0.08, partial: false },
  });
  assert.deepEqual(ai.readAiRunTimestamps(repatched), [now - 5000, now]);
  assert.deepEqual(ai.readAiCost(repatched), { month: '2026-12', usd: 0.08, partial: false });
});

test('stale-head skip does not overwrite newer summary or active lease when post-LLM comments() fails', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const head1 = 'f7770000f7770001';
  const head2 = 'f7770000f7770002';
  const config = baseConfig();
  const h1Summary = '<!-- centinela key=1111111111111111 seen= -->\nHead 1 summary';
  const h2Summary = ai.withAiPending(
    '<!-- centinela key=2222222222222222 seen= -->\nHead 2 summary',
    head2,
    now + 1000,
    { src: 'triage', run: 'h2-active' }
  );

  let postLlm = false;
  const { state, client } = makeStatefulRepo({
    headSha: head1,
    comments: [{ id: 71, user: { type: 'Bot', login: 'centinela[bot]' }, body: h1Summary }],
    hooks: {
      comments: async () => {
        if (postLlm) throw new Error('GitHub API 503');
      },
    },
  });
  const { model } = makeFakeModel({
    summary: 'Stale H1 review',
    onComplete: async () => {
      postLlm = true;
      state.headSha = head2;
      state.comments[0] = { ...state.comments[0], body: h2Summary };
    },
  });

  await runAiReview({
    options: {
      client,
      config,
      number: 7,
      dryRun: false,
      repo: 'owner/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      runId: 'stale-503-1',
      clock: () => now,
      log: () => {},
    },
    env: TEST_ENV,
    model,
    automatic: true,
  });

  assert.equal(state.comments.length, 1, 'must not create a duplicate comment');
  assert.equal(state.comments[0].body, h2Summary, 'must not clobber Head 2 summary or active src=triage lease');
  assert.deepEqual(ai.readAiPending(state.comments[0].body), {
    head: head2,
    at: now + 1000,
    src: 'triage',
    run: 'h2-active',
  });
});
