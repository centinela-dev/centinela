/**
 * Runtime-agnostic action plan recorder, validator, and two-phase publisher.
 * Keeps read-only analysis (`--emit`) strictly separated from write publishing (`--apply`).
 */
import {
  AI_COSTS_MARKER,
  AI_MARKER,
  AI_RUNS_MARKER,
  addAiCost,
  readAiCost,
  readAiRunTimestamps,
} from './ai.mjs';
import { isVerifiedMaintainer } from './commands.mjs';
import { parseRemoteRef } from './config.mjs';
import {
  isCentinelaThread,
  isMaintainerFindingBody,
  normalizeLogin,
  threadRootComment,
} from './conversation.mjs';
import { readMarker } from './core.mjs';
import { ISSUE_AI_MARKER } from './issues.mjs';
import { MAX_LEARN_PROPOSALS_BODY_CHARS, formatLearnCommandReply } from './learnings.mjs';
import {
  RUN_EVENT_KINDS,
  RUN_EVENT_OUTCOMES,
  RUN_EVENT_PHASES,
  RUN_EVENT_SCHEMA,
  RUN_EVENT_SEVERITIES,
  RUN_EVENT_STATUSES,
} from './run-event.mjs';

export const ACTION_PLAN_SCHEMA = 1;

export const DEFAULT_PLAN_LIMITS = Object.freeze({
  pr: Object.freeze({ maxActions: 300, maxRunEvents: 25, maxBytes: 1_048_576 }),
  issue: Object.freeze({ maxActions: 300, maxRunEvents: 25, maxBytes: 1_048_576 }),
  learn: Object.freeze({ maxActions: 300, maxRunEvents: 25, maxBytes: 1_048_576 }),
  lifecycle: Object.freeze({ maxActions: 2500, maxRunEvents: 50, maxBytes: 4_194_304 }),
});

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const HEX6_RE = /^[0-9a-fA-F]{6}$/;
const AREA_LABEL_RE = /^area:[a-z0-9-]+$/;
const LEARNING_BRANCH_RE = /^chore\/centinela-learnings(?:-[A-Za-z0-9._-]+)?$/;
const RUN_EVENT_SHA_RE = /^[a-f0-9]{7,64}$/;
const FINGERPRINT_RE = /^[a-f0-9]{8,64}$/;
const TARGET_KINDS = new Set(['pr', 'issue', 'lifecycle', 'learn']);
const MARKER_KINDS = new Set(['triage', 'ai', 'issue-ai']);
const REACT_CONTENTS = new Set(['eyes', '+1', 'confused']);
const STATUS_STATES = new Set(['success', 'failure', 'pending']);
const DIFF_SIDES = new Set(['LEFT', 'RIGHT']);
const MAX_RUN_TIMESTAMPS = 100;

export function planLimitsForKind(kind) {
  return DEFAULT_PLAN_LIMITS[kind] ?? DEFAULT_PLAN_LIMITS.pr;
}

/** Shared formatter for `/centinela resolve` replies in both single and apply modes. */
export function formatResolveThreadsMessage({
  language = 'en',
  formality = 'usted',
  totalTargets = 0,
  resolvedCount = 0,
}) {
  const failedCount = Math.max(0, totalTargets - resolvedCount);
  const checkPermissions = formality === 'tu' ? 'verifica' : 'verifique';
  if (language === 'es') {
    if (totalTargets === 0) return 'No se encontraron hilos abiertos de Centinela listos para resolver.';
    if (resolvedCount === 0) {
      return `No se pudo resolver ninguno de los ${totalTargets} hilos de Centinela (${checkPermissions} los permisos de la app o del token).`;
    }
    if (failedCount > 0) {
      return `Se resolvieron ${resolvedCount} de ${totalTargets} hilos de Centinela (${failedCount} fallaron).`;
    }
    return `${resolvedCount === 1 ? 'Se resolvió 1 hilo' : `Se resolvieron ${resolvedCount} hilos`} de Centinela.`;
  }
  if (totalTargets === 0) return 'No open Centinela review threads matched for resolution.';
  if (resolvedCount === 0) {
    return `Could not resolve any of the ${totalTargets} matching Centinela review threads (check token permissions).`;
  }
  if (failedCount > 0) {
    return `Resolved ${resolvedCount} of ${totalTargets} Centinela review threads (${failedCount} failed).`;
  }
  return `Resolved ${resolvedCount} Centinela review ${resolvedCount === 1 ? 'thread' : 'threads'}.`;
}

/**
 * Computes three-tier label allowlists strictly from trusted base-branch config and target.
 * Explicitly excludes override, opt-in, and trigger labels from `addable`.
 */
export function allowedLabelsForConfig(config = {}, target = null) {
  const labels = config.labels ?? {};
  const sizeLabels = Object.keys(labels.size ?? {}).map(name => `size/${name}`);
  const addable = new Set([
    ...sizeLabels,
    labels.waitingOnAuthor?.name,
    labels.needsMaintainer?.name,
    labels.readyForMaintainer?.name,
    labels.needsInfo?.name,
  ].filter(Boolean));

  const autoIssueEnabled = config.issues?.autoLabel !== false;
  if (autoIssueEnabled) {
    for (const name of ['bug', 'enhancement', 'question', 'duplicate', 'needs-info', config.issues?.bugLabel]) {
      if (name) addable.add(name);
    }
  }
  if (target?.command?.name === 'pause' && labels.paused?.name) {
    addable.add(labels.paused.name);
  }

  const forbiddenAdd = [
    config.overrideLabel,
    config.optInLabel,
    labels.aiReview?.name,
    labels.aiTriage?.name,
    labels.learn?.name,
  ].filter(Boolean);
  for (const name of forbiddenAdd) addable.delete(name);

  const removable = new Set([
    ...sizeLabels,
    labels.waitingOnAuthor?.name,
    labels.needsMaintainer?.name,
    labels.readyForMaintainer?.name,
    labels.needsInfo?.name,
    labels.paused?.name,
    labels.aiReview?.name,
    labels.aiTriage?.name,
    labels.learn?.name,
    config.overrideLabel,
  ].filter(Boolean));

  const ensurable = new Set(addable);
  if (target?.kind === 'lifecycle') {
    for (const key of ['aiReview', 'aiTriage', 'learn']) {
      if (labels[key]?.name) ensurable.add(labels[key].name);
    }
  }

  const isAreaAllowed = name => autoIssueEnabled && AREA_LABEL_RE.test(name) && !forbiddenAdd.includes(name);
  return {
    addable,
    removable,
    ensurable,
    isAddable: name => addable.has(name) || isAreaAllowed(name),
    isRemovable: name => removable.has(name),
    isEnsurable: name => ensurable.has(name) || isAreaAllowed(name),
  };
}

/** Records write actions and run events during `--emit` while enforcing per-kind bounds. */
export function createActionRecorder({ repo, target, limits = null } = {}) {
  const kind = target?.kind ?? 'pr';
  const bound = limits ?? planLimitsForKind(kind);
  const actions = [];
  const runEvents = [];
  const summaryTarget = {
    kind,
    number: Number.isInteger(target?.number) && target.number >= 1 ? target.number : null,
    action: typeof target?.action === 'string' ? target.action : null,
    eventName: typeof target?.eventName === 'string' ? target.eventName : null,
  };

  return {
    repo,
    target: summaryTarget,
    recordAction(action) {
      if (actions.length >= bound.maxActions) {
        throw new Error(`centinela: action plan exceeded limit of ${bound.maxActions} actions for ${kind}`);
      }
      actions.push(action);
    },
    recordRunEvent(event) {
      if (runEvents.length >= bound.maxRunEvents) {
        throw new Error(`centinela: action plan exceeded limit of ${bound.maxRunEvents} runEvents for ${kind}`);
      }
      runEvents.push(event);
    },
    toPlan() {
      return {
        schema: ACTION_PLAN_SCHEMA,
        repo,
        target: { ...summaryTarget },
        actions: [...actions],
        runEvents: [...runEvents],
      };
    },
  };
}

function inferMarkerKind(body = '') {
  const text = String(body ?? '');
  if (text.startsWith(AI_MARKER)) return 'ai';
  if (text.startsWith(ISSUE_AI_MARKER)) return 'issue-ai';
  return 'triage';
}

function filterRemovedLabels(item, removedSet) {
  if (!item || !removedSet?.size || !Array.isArray(item.labels)) return item;
  return {
    ...item,
    labels: item.labels.filter(label => {
      const name = typeof label === 'string' ? label : label?.name;
      return !removedSet.has(name);
    }),
  };
}

/**
 * Wraps a GitHub client so every read delegates to `baseClient` and every write records
 * a typed action into `recorder` without performing any mutating HTTP call.
 */
export function createEmittingClient(baseClient, recorder) {
  const removedLabelsByNumber = new Map();
  const markRemoved = (number, name) => {
    let set = removedLabelsByNumber.get(number);
    if (!set) {
      set = new Set();
      removedLabelsByNumber.set(number, set);
    }
    set.add(name);
  };

  const emitting = {
    ...baseClient,
    isEmitting: true,
    request: async (method, reqPath, opts) => {
      if (String(method ?? '').toUpperCase() !== 'GET') {
        throw new Error(`centinela: --emit cannot execute mutating request (${method} ${reqPath})`);
      }
      return baseClient.request(method, reqPath, opts);
    },
    pull: async number => {
      const pr = await baseClient.pull(number);
      return filterRemovedLabels(pr, removedLabelsByNumber.get(number));
    },
    issue: async number => {
      const issue = await baseClient.issue(number);
      return filterRemovedLabels(issue, removedLabelsByNumber.get(number));
    },
    ensureLabel: async ({ name, color }) => {
      recorder.recordAction({ type: 'ensureLabel', name, color });
      return { status: 201, data: { name, color } };
    },
    addLabels: async (number, labels, meta = null) => {
      const action = { type: 'addLabels', number, labels: [...labels] };
      if (meta?.expectedHeadSha) action.expectedHeadSha = meta.expectedHeadSha;
      recorder.recordAction(action);
      return { status: 200, data: labels };
    },
    removeLabel: async (number, name, meta = null) => {
      markRemoved(number, name);
      const action = { type: 'removeLabel', number, name };
      if (meta?.expectedHeadSha) action.expectedHeadSha = meta.expectedHeadSha;
      recorder.recordAction(action);
      return { status: 204, data: null };
    },
    upsertComment: async (number, existing, body, meta = null) => {
      const action = {
        type: 'upsertComment',
        number,
        markerKind: meta?.markerKind ?? inferMarkerKind(body),
        existingCommentId: existing?.id ?? null,
        body,
      };
      if (meta?.fallbackBody != null) action.fallbackBody = meta.fallbackBody;
      if (meta?.expectedHeadSha) action.expectedHeadSha = meta.expectedHeadSha;
      if (meta?.aiMeta) action.aiMeta = meta.aiMeta;
      recorder.recordAction(action);
      return { status: existing ? 200 : 201, data: existing ?? { id: null, body } };
    },
    comment: async (number, body, meta = null) => {
      const action = { type: 'comment', number, body };
      if (meta?.fallbackBody != null) action.fallbackBody = meta.fallbackBody;
      if (meta?.resolveSummary) action.resolveSummary = meta.resolveSummary;
      if (meta?.learnReply) action.learnReply = meta.learnReply;
      if (meta?.suppressOnRepoWriteFailure) action.suppressOnRepoWriteFailure = true;
      recorder.recordAction(action);
      return { status: 201, data: { id: null, body } };
    },
    createReview: async (number, review) => {
      recorder.recordAction({
        type: 'createReview',
        number,
        commitId: review.commit_id,
        event: review.event,
        body: review.body ?? '',
        comments: (review.comments ?? []).map(c => ({
          path: c.path,
          body: c.body,
          line: c.line,
          side: c.side,
          ...(c.start_line !== undefined ? { start_line: c.start_line } : {}),
          ...(c.start_side !== undefined ? { start_side: c.start_side } : {}),
        })),
      });
      return { status: 200, data: {} };
    },
    createReviewComment: async (number, payload) => {
      recorder.recordAction({
        type: 'createReviewComment',
        number,
        commitId: payload.commit_id,
        path: payload.path,
        subjectType: payload.subject_type,
        body: payload.body,
      });
      return { status: 201, data: {} };
    },
    replyToReviewComment: async (number, commentId, body) => {
      recorder.recordAction({ type: 'replyToReviewComment', number, commentId, body });
      return { status: 201, data: {} };
    },
    resolveReviewThread: async (threadId, number) => {
      recorder.recordAction({ type: 'resolveReviewThread', number, threadId });
      return true;
    },
    resolveReviewThreadForComment: async (number, commentId) => {
      recorder.recordAction({ type: 'resolveReviewThreadForComment', number, commentId });
      return true;
    },
    react: async (commentId, content, meta = null) => {
      const action = { type: 'react', commentId, content };
      if (meta?.fallbackContent) action.fallbackContent = meta.fallbackContent;
      recorder.recordAction(action);
      return { status: 201, data: {} };
    },
    setStatus: async (sha, state, description, number, meta = null) => {
      const action = {
        type: 'setStatus',
        number,
        sha,
        state,
        description: String(description ?? '').slice(0, 140),
        expectedHeadSha: meta?.expectedHeadSha ?? sha,
      };
      recorder.recordAction(action);
      return { status: 201, data: {} };
    },
    close: async (number, pull, reason = 'not_planned', meta = null) => {
      recorder.recordAction({
        type: 'close',
        number,
        pull: Boolean(pull),
        reason,
        fixedByPr: meta?.fixedByPr ?? null,
      });
      return { status: 200, data: {} };
    },
    ensureBranch: async ({ targetRepo, branch, from = 'main' }) => {
      recorder.recordAction({
        type: 'ensureBranch',
        targetRepo: targetRepo ?? recorder.repo,
        branch,
        from,
      });
      return { ref: `refs/heads/${branch}` };
    },
    upsertRepoFile: async ({ targetRepo, filePath, content, branch, message }) => {
      recorder.recordAction({
        type: 'upsertRepoFile',
        targetRepo: targetRepo ?? recorder.repo,
        filePath,
        content,
        branch,
        message,
      });
      return { status: 200, data: {} };
    },
    openOrUpdatePull: async ({ targetRepo, head, base = 'main', title, body }) => {
      recorder.recordAction({
        type: 'openOrUpdatePull',
        targetRepo: targetRepo ?? recorder.repo,
        head,
        base,
        title,
        body,
      });
      return { html_url: null };
    },
  };
  return emitting;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertKeys(obj, allowed, label) {
  if (!isPlainObject(obj)) throw new Error(`centinela: ${label} must be an object`);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`centinela: ${label} has unknown property "${key}"`);
  }
}

function assertPosInt(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`centinela: ${label} must be a positive integer`);
  }
}

function assertNonNegInt(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`centinela: ${label} must be a non-negative integer`);
  }
}

function assertStr(value, { min = 0, max = Infinity, re = null } = {}, label) {
  if (typeof value !== 'string') throw new Error(`centinela: ${label} must be a string`);
  if (value.length < min || value.length > max) {
    throw new Error(`centinela: ${label} length must be between ${min} and ${max}`);
  }
  if (re && !re.test(value)) throw new Error(`centinela: ${label} has invalid format`);
}

function assertOptionalHeadSha(value, label) {
  if (value === undefined || value === null) return;
  assertStr(value, { min: 40, max: 40, re: SHA40_RE }, label);
}

function validateRunEvent(ev, index) {
  const p = `runEvents[${index}]`;
  assertKeys(
    ev,
    new Set([
      'schema',
      'phase',
      'kind',
      'at',
      'durationMs',
      'repository',
      'number',
      'headSha',
      'defaultBranch',
      'engine',
      'author',
      'language',
      'mode',
      'profile',
      'state',
      'outcome',
      'approved',
      'status',
      'counts',
      'findings',
      'size',
      'usage',
    ]),
    p
  );
  if (ev.schema !== RUN_EVENT_SCHEMA) throw new Error(`centinela: ${p}.schema must be ${RUN_EVENT_SCHEMA}`);
  if (!RUN_EVENT_PHASES.includes(ev.phase)) throw new Error(`centinela: ${p}.phase is invalid`);
  if (!RUN_EVENT_KINDS.includes(ev.kind)) throw new Error(`centinela: ${p}.kind is invalid`);
  assertStr(ev.at, { min: 1, max: 64 }, `${p}.at`);
  if (Number.isNaN(Date.parse(ev.at))) throw new Error(`centinela: ${p}.at must be ISO date-time`);
  assertNonNegInt(ev.durationMs, `${p}.durationMs`);
  if (ev.repository !== null) {
    assertKeys(ev.repository, new Set(['id', 'ownerId']), `${p}.repository`);
    assertPosInt(ev.repository.id, `${p}.repository.id`);
    assertPosInt(ev.repository.ownerId, `${p}.repository.ownerId`);
  }
  assertPosInt(ev.number, `${p}.number`);
  if (ev.headSha !== null) assertStr(ev.headSha, { min: 7, max: 64, re: RUN_EVENT_SHA_RE }, `${p}.headSha`);
  if (ev.defaultBranch !== undefined && ev.defaultBranch !== null && typeof ev.defaultBranch !== 'boolean') {
    throw new Error(`centinela: ${p}.defaultBranch must be boolean or null`);
  }
  assertKeys(ev.engine, new Set(['version', 'rules']), `${p}.engine`);
  if (ev.engine.version !== null) assertStr(ev.engine.version, { max: 80 }, `${p}.engine.version`);
  if (ev.engine.rules !== null) assertStr(ev.engine.rules, { max: 80 }, `${p}.engine.rules`);
  assertKeys(ev.author, new Set(['firstTime', 'bot', 'maintainer']), `${p}.author`);
  for (const k of ['firstTime', 'bot', 'maintainer']) {
    if (typeof ev.author[k] !== 'boolean') throw new Error(`centinela: ${p}.author.${k} must be boolean`);
  }
  for (const k of ['language', 'mode', 'profile']) {
    if (ev[k] !== null) assertStr(ev[k], { max: 80 }, `${p}.${k}`);
  }
  if (ev.state !== null && !STATUS_STATES.has(ev.state)) throw new Error(`centinela: ${p}.state is invalid`);
  if (!RUN_EVENT_OUTCOMES.includes(ev.outcome)) throw new Error(`centinela: ${p}.outcome is invalid`);
  if (typeof ev.approved !== 'boolean') throw new Error(`centinela: ${p}.approved must be boolean`);
  if (!Array.isArray(ev.status)) throw new Error(`centinela: ${p}.status must be an array`);
  const seenStatus = new Set();
  for (const s of ev.status) {
    if (!RUN_EVENT_STATUSES.includes(s) || seenStatus.has(s)) {
      throw new Error(`centinela: ${p}.status has invalid or duplicate entry`);
    }
    seenStatus.add(s);
  }
  assertKeys(ev.counts, new Set(['blocking', 'maintainer', 'suggestion', 'new', 'resolved']), `${p}.counts`);
  for (const k of ['blocking', 'maintainer', 'suggestion', 'new', 'resolved']) {
    assertNonNegInt(ev.counts[k], `${p}.counts.${k}`);
  }
  if (!Array.isArray(ev.findings) || ev.findings.length > 200) {
    throw new Error(`centinela: ${p}.findings must be an array of at most 200 items`);
  }
  for (let i = 0; i < ev.findings.length; i++) {
    const f = ev.findings[i];
    assertKeys(f, new Set(['id', 'severity', 'fingerprint', 'new']), `${p}.findings[${i}]`);
    assertStr(f.id, { min: 1, max: 80 }, `${p}.findings[${i}].id`);
    if (!RUN_EVENT_SEVERITIES.includes(f.severity)) {
      throw new Error(`centinela: ${p}.findings[${i}].severity is invalid`);
    }
    assertStr(f.fingerprint, { min: 8, max: 64, re: FINGERPRINT_RE }, `${p}.findings[${i}].fingerprint`);
    if (typeof f.new !== 'boolean') throw new Error(`centinela: ${p}.findings[${i}].new must be boolean`);
  }
  if (ev.size !== null) {
    assertKeys(ev.size, new Set(['label', 'lines']), `${p}.size`);
    assertStr(ev.size.label, { max: 8 }, `${p}.size.label`);
    assertNonNegInt(ev.size.lines, `${p}.size.lines`);
  }
  if (ev.usage !== null) {
    assertKeys(
      ev.usage,
      new Set(['input', 'output', 'cacheRead', 'cacheWrite', 'usd', 'models', 'provider']),
      `${p}.usage`
    );
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) {
      assertNonNegInt(ev.usage[k], `${p}.usage.${k}`);
    }
    if (ev.usage.usd !== null && (typeof ev.usage.usd !== 'number' || !Number.isFinite(ev.usage.usd) || ev.usage.usd < 0)) {
      throw new Error(`centinela: ${p}.usage.usd must be a non-negative number or null`);
    }
    if (!Array.isArray(ev.usage.models)) throw new Error(`centinela: ${p}.usage.models must be an array`);
    for (const m of ev.usage.models) assertStr(m, { max: 80 }, `${p}.usage.models[]`);
    if (ev.usage.provider !== null) assertStr(ev.usage.provider, { max: 80 }, `${p}.usage.provider`);
  }
}

function validateLearnFilePath({ targetRepo, filePath, repo, config }) {
  if (filePath.startsWith('/') || filePath.includes('\\') || filePath.split('/').includes('..')) {
    throw new Error(`centinela: invalid learnings filePath "${filePath}"`);
  }
  if (targetRepo === repo) {
    const localPath = config.learnings?.localPath || '.github/centinela/learnings.json';
    if (filePath !== localPath) {
      throw new Error(`centinela: local learnings filePath "${filePath}" does not match "${localPath}"`);
    }
    return;
  }
  const sharedRef = parseRemoteRef(config.learnings?.shared);
  if (!sharedRef || sharedRef.repo !== targetRepo) {
    throw new Error(`centinela: targetRepo "${targetRepo}" is not allowed`);
  }
  const prefix = sharedRef.path ? `${sharedRef.path.replace(/\/+$/, '')}/` : 'learnings/';
  if (!filePath.startsWith(prefix)) {
    throw new Error(`centinela: shared learnings filePath "${filePath}" outside "${prefix}"`);
  }
  const rest = filePath.slice(prefix.length);
  if (!/^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.json$/.test(rest)) {
    throw new Error(`centinela: shared learnings filePath "${filePath}" is not a valid json path`);
  }
}

function assertRepoWriteAllowed({ label, allowRepoWrites, config, target }) {
  if (!allowRepoWrites) throw new Error(`centinela: ${label} requires allowRepoWrites`);
  if (config.learnings?.enabled === false) {
    throw new Error(`centinela: ${label} rejected because learnings.enabled is false`);
  }
  if (target.kind === 'learn') return;
  if (target.kind === 'lifecycle') {
    if (config.learnings?.weeklyPr !== true) {
      throw new Error(`centinela: ${label} rejected during lifecycle because learnings.weeklyPr is not enabled`);
    }
    return;
  }
  if (target.kind === 'pr' || target.kind === 'issue') {
    const learnLabel = config.labels?.learn?.name || 'centinela: learn';
    const isLearnCommand = target.eventName === 'issue_comment' && target.command?.name === 'learn';
    const isLearnLabel = target.action === 'labeled' && target.eventLabel === learnLabel;
    if (isLearnCommand || isLearnLabel) return;
  }
  throw new Error(`centinela: ${label} rejected because trigger is not an authorized learn trigger`);
}

/**
 * Validates an action plan against schema, per-kind bounds, trusted config allowlists,
 * target scoping, and privilege boundaries. Throws on any violation.
 */
export function validateActionPlan(
  plan,
  { config = {}, repo, target, allowRepoWrites = false, limits = null } = {}
) {
  assertKeys(plan, new Set(['schema', 'repo', 'target', 'actions', 'runEvents']), 'plan');
  if (plan.schema !== ACTION_PLAN_SCHEMA) {
    throw new Error(`centinela: unsupported action plan schema ${plan.schema}`);
  }
  assertStr(plan.repo, { min: 3, max: 200, re: REPO_RE }, 'plan.repo');
  if (repo && plan.repo !== repo) {
    throw new Error(`centinela: action plan repo "${plan.repo}" does not match runtime repo "${repo}"`);
  }
  assertKeys(plan.target, new Set(['kind', 'number', 'action', 'eventName']), 'plan.target');
  if (!TARGET_KINDS.has(plan.target.kind)) {
    throw new Error(`centinela: invalid plan.target.kind "${plan.target.kind}"`);
  }
  if (plan.target.number !== null) assertPosInt(plan.target.number, 'plan.target.number');
  if (plan.target.action !== null) assertStr(plan.target.action, { max: 64 }, 'plan.target.action');
  if (plan.target.eventName !== null) assertStr(plan.target.eventName, { max: 64 }, 'plan.target.eventName');

  if (target?.kind && plan.target.kind !== target.kind) {
    throw new Error(`centinela: plan target kind "${plan.target.kind}" does not match runtime "${target.kind}"`);
  }
  if ((target?.kind === 'pr' || target?.kind === 'issue') && target.number && plan.target.number !== target.number) {
    throw new Error(`centinela: plan target number ${plan.target.number} does not match runtime #${target.number}`);
  }

  const effectiveTarget = target ?? plan.target;
  const bound = limits ?? planLimitsForKind(effectiveTarget.kind);
  if (!Array.isArray(plan.actions)) throw new Error('centinela: plan.actions must be an array');
  if (plan.actions.length > bound.maxActions) {
    throw new Error(`centinela: plan has too many actions (${plan.actions.length} > ${bound.maxActions})`);
  }
  if (!Array.isArray(plan.runEvents)) throw new Error('centinela: plan.runEvents must be an array');
  if (plan.runEvents.length > bound.maxRunEvents) {
    throw new Error(`centinela: plan has too many runEvents (${plan.runEvents.length} > ${bound.maxRunEvents})`);
  }

  const labelPolicy = allowedLabelsForConfig(config, effectiveTarget);
  const sharedRef = parseRemoteRef(config.learnings?.shared);
  const allowedTargetRepos = new Set([repo, sharedRef?.repo].filter(Boolean));
  const scopedNumber =
    effectiveTarget.kind === 'pr' || effectiveTarget.kind === 'issue' ? effectiveTarget.number : null;

  const checkScopedNumber = (num, label) => {
    assertPosInt(num, label);
    if (scopedNumber && num !== scopedNumber) {
      throw new Error(`centinela: ${label} #${num} does not match target #${scopedNumber}`);
    }
  };
  const checkRepoWriteAllowed = label =>
    assertRepoWriteAllowed({ label, allowRepoWrites, config, target: effectiveTarget });

  for (let i = 0; i < plan.actions.length; i++) {
    const a = plan.actions[i];
    if (!isPlainObject(a) || typeof a.type !== 'string') {
      throw new Error(`centinela: actions[${i}] must be an object with a string type`);
    }
    const p = `actions[${i}](${a.type})`;
    switch (a.type) {
      case 'ensureLabel':
        assertKeys(a, new Set(['type', 'name', 'color']), p);
        assertStr(a.name, { min: 1, max: 50 }, `${p}.name`);
        assertStr(a.color, { min: 6, max: 6, re: HEX6_RE }, `${p}.color`);
        if (!labelPolicy.isEnsurable(a.name)) {
          throw new Error(`centinela: ${p} label "${a.name}" is not allowed`);
        }
        break;

      case 'addLabels':
        assertKeys(a, new Set(['type', 'number', 'labels', 'expectedHeadSha']), p);
        checkScopedNumber(a.number, `${p}.number`);
        assertOptionalHeadSha(a.expectedHeadSha, `${p}.expectedHeadSha`);
        if (!Array.isArray(a.labels) || a.labels.length < 1 || a.labels.length > 10) {
          throw new Error(`centinela: ${p}.labels must contain 1..10 items`);
        }
        for (const name of a.labels) {
          assertStr(name, { min: 1, max: 50 }, `${p}.labels[]`);
          if (!labelPolicy.isAddable(name)) {
            throw new Error(`centinela: ${p} label "${name}" is not allowed to be added`);
          }
        }
        break;

      case 'removeLabel':
        assertKeys(a, new Set(['type', 'number', 'name', 'expectedHeadSha']), p);
        checkScopedNumber(a.number, `${p}.number`);
        assertStr(a.name, { min: 1, max: 50 }, `${p}.name`);
        assertOptionalHeadSha(a.expectedHeadSha, `${p}.expectedHeadSha`);
        if (!labelPolicy.isRemovable(a.name)) {
          throw new Error(`centinela: ${p} label "${a.name}" is not managed by Centinela`);
        }
        break;

      case 'upsertComment':
        assertKeys(
          a,
          new Set(['type', 'number', 'markerKind', 'existingCommentId', 'body', 'fallbackBody', 'expectedHeadSha', 'aiMeta']),
          p
        );
        checkScopedNumber(a.number, `${p}.number`);
        if (!MARKER_KINDS.has(a.markerKind)) throw new Error(`centinela: ${p}.markerKind is invalid`);
        if (a.existingCommentId !== null) assertPosInt(a.existingCommentId, `${p}.existingCommentId`);
        assertStr(a.body, { min: 1, max: 65000 }, `${p}.body`);
        if (!hasMatchingMarker(a.body, a.markerKind)) {
          throw new Error(`centinela: ${p}.body is missing required ${a.markerKind} marker`);
        }
        if (a.fallbackBody !== undefined && a.fallbackBody !== null) {
          assertStr(a.fallbackBody, { min: 1, max: 65000 }, `${p}.fallbackBody`);
          if (!hasMatchingMarker(a.fallbackBody, a.markerKind)) {
            throw new Error(`centinela: ${p}.fallbackBody is missing required ${a.markerKind} marker`);
          }
        }
        assertOptionalHeadSha(a.expectedHeadSha, `${p}.expectedHeadSha`);
        if (a.aiMeta !== undefined && a.aiMeta !== null) {
          assertKeys(a.aiMeta, new Set(['runCostUsd', 'finishedAt', 'automatic', 'hasModelCalls']), `${p}.aiMeta`);
          if (
            a.aiMeta.runCostUsd !== null &&
            (typeof a.aiMeta.runCostUsd !== 'number' || !Number.isFinite(a.aiMeta.runCostUsd) || a.aiMeta.runCostUsd < 0)
          ) {
            throw new Error(`centinela: ${p}.aiMeta.runCostUsd must be a non-negative number or null`);
          }
          assertPosInt(a.aiMeta.finishedAt, `${p}.aiMeta.finishedAt`);
          if (typeof a.aiMeta.automatic !== 'boolean') {
            throw new Error(`centinela: ${p}.aiMeta.automatic must be boolean`);
          }
          if (typeof a.aiMeta.hasModelCalls !== 'boolean') {
            throw new Error(`centinela: ${p}.aiMeta.hasModelCalls must be boolean`);
          }
        }
        break;

      case 'comment':
        assertKeys(
          a,
          new Set(['type', 'number', 'body', 'fallbackBody', 'resolveSummary', 'learnReply', 'suppressOnRepoWriteFailure']),
          p
        );
        checkScopedNumber(a.number, `${p}.number`);
        assertStr(a.body, { min: 1, max: 65000 }, `${p}.body`);
        if (a.fallbackBody !== undefined && a.fallbackBody !== null) {
          assertStr(a.fallbackBody, { min: 1, max: 65000 }, `${p}.fallbackBody`);
        }
        if (a.resolveSummary !== undefined && a.resolveSummary !== null) {
          assertKeys(a.resolveSummary, new Set(['language', 'formality', 'totalTargets']), `${p}.resolveSummary`);
          if (!['en', 'es'].includes(a.resolveSummary.language)) {
            throw new Error(`centinela: ${p}.resolveSummary.language is invalid`);
          }
          if (!['tu', 'usted'].includes(a.resolveSummary.formality)) {
            throw new Error(`centinela: ${p}.resolveSummary.formality is invalid`);
          }
          assertNonNegInt(a.resolveSummary.totalTargets, `${p}.resolveSummary.totalTargets`);
        }
        if (a.learnReply !== undefined && a.learnReply !== null) {
          assertKeys(
            a.learnReply,
            new Set(['language', 'formality', 'summary', 'localTarget', 'sharedTarget', 'proposalsBody']),
            `${p}.learnReply`
          );
          if (!['en', 'es'].includes(a.learnReply.language)) {
            throw new Error(`centinela: ${p}.learnReply.language is invalid`);
          }
          if (!['tu', 'usted'].includes(a.learnReply.formality)) {
            throw new Error(`centinela: ${p}.learnReply.formality is invalid`);
          }
          assertStr(a.learnReply.summary, { min: 1, max: 1000 }, `${p}.learnReply.summary`);
          for (const key of ['localTarget', 'sharedTarget']) {
            const ref = a.learnReply[key];
            if (ref !== null) {
              assertKeys(ref, new Set(['targetRepo', 'head']), `${p}.learnReply.${key}`);
              assertStr(ref.targetRepo, { min: 3, max: 200, re: REPO_RE }, `${p}.learnReply.${key}.targetRepo`);
              if (!allowedTargetRepos.has(ref.targetRepo)) {
                throw new Error(`centinela: ${p}.learnReply.${key}.targetRepo "${ref.targetRepo}" is not allowed`);
              }
              assertStr(ref.head, { min: 1, max: 255, re: LEARNING_BRANCH_RE }, `${p}.learnReply.${key}.head`);
            }
          }
          if (a.learnReply.proposalsBody !== null) {
            assertStr(
              a.learnReply.proposalsBody,
              { min: 0, max: MAX_LEARN_PROPOSALS_BODY_CHARS },
              `${p}.learnReply.proposalsBody`
            );
          }
        }
        if (a.suppressOnRepoWriteFailure !== undefined && typeof a.suppressOnRepoWriteFailure !== 'boolean') {
          throw new Error(`centinela: ${p}.suppressOnRepoWriteFailure must be boolean`);
        }
        break;

      case 'createReview':
        assertKeys(a, new Set(['type', 'number', 'commitId', 'event', 'body', 'comments']), p);
        checkScopedNumber(a.number, `${p}.number`);
        assertStr(a.commitId, { min: 40, max: 40, re: SHA40_RE }, `${p}.commitId`);
        if (a.event !== 'COMMENT') {
          throw new Error(`centinela: ${p}.event must be "COMMENT" (got "${a.event}")`);
        }
        assertStr(a.body, { min: 0, max: 65000 }, `${p}.body`);
        if (!Array.isArray(a.comments) || a.comments.length < 1 || a.comments.length > 30) {
          throw new Error(`centinela: ${p}.comments must contain 1..30 items`);
        }
        for (let j = 0; j < a.comments.length; j++) {
          const c = a.comments[j];
          assertKeys(c, new Set(['path', 'body', 'line', 'side', 'start_line', 'start_side']), `${p}.comments[${j}]`);
          assertStr(c.path, { min: 1, max: 1024 }, `${p}.comments[${j}].path`);
          assertStr(c.body, { min: 1, max: 65000 }, `${p}.comments[${j}].body`);
          assertPosInt(c.line, `${p}.comments[${j}].line`);
          if (!DIFF_SIDES.has(c.side)) throw new Error(`centinela: ${p}.comments[${j}].side is invalid`);
          if (c.start_line !== undefined) assertPosInt(c.start_line, `${p}.comments[${j}].start_line`);
          if (c.start_side !== undefined && !DIFF_SIDES.has(c.start_side)) {
            throw new Error(`centinela: ${p}.comments[${j}].start_side is invalid`);
          }
        }
        break;

      case 'createReviewComment':
        assertKeys(a, new Set(['type', 'number', 'commitId', 'path', 'subjectType', 'body']), p);
        checkScopedNumber(a.number, `${p}.number`);
        assertStr(a.commitId, { min: 40, max: 40, re: SHA40_RE }, `${p}.commitId`);
        assertStr(a.path, { min: 1, max: 1024 }, `${p}.path`);
        if (a.subjectType !== 'file') throw new Error(`centinela: ${p}.subjectType must be "file"`);
        assertStr(a.body, { min: 1, max: 65000 }, `${p}.body`);
        break;

      case 'replyToReviewComment':
        assertKeys(a, new Set(['type', 'number', 'commentId', 'body']), p);
        checkScopedNumber(a.number, `${p}.number`);
        assertPosInt(a.commentId, `${p}.commentId`);
        assertStr(a.body, { min: 1, max: 65000 }, `${p}.body`);
        break;

      case 'resolveReviewThread':
        assertKeys(a, new Set(['type', 'number', 'threadId']), p);
        checkScopedNumber(a.number, `${p}.number`);
        assertStr(a.threadId, { min: 1, max: 256 }, `${p}.threadId`);
        break;

      case 'resolveReviewThreadForComment':
        assertKeys(a, new Set(['type', 'number', 'commentId']), p);
        checkScopedNumber(a.number, `${p}.number`);
        assertPosInt(a.commentId, `${p}.commentId`);
        break;

      case 'react':
        assertKeys(a, new Set(['type', 'commentId', 'content', 'fallbackContent']), p);
        assertPosInt(a.commentId, `${p}.commentId`);
        if (!REACT_CONTENTS.has(a.content)) throw new Error(`centinela: ${p}.content "${a.content}" is not allowed`);
        if (a.fallbackContent !== undefined && a.fallbackContent !== null && a.fallbackContent !== 'confused') {
          throw new Error(`centinela: ${p}.fallbackContent must be "confused" or null`);
        }
        if (effectiveTarget.eventName !== 'issue_comment') {
          throw new Error(`centinela: ${p} is only allowed on issue_comment command triggers`);
        }
        if (!effectiveTarget.command?.commentId || a.commentId !== effectiveTarget.command.commentId) {
          throw new Error(`centinela: ${p}.commentId ${a.commentId} does not match triggering commentId`);
        }
        break;

      case 'setStatus':
        assertKeys(a, new Set(['type', 'number', 'sha', 'state', 'description', 'expectedHeadSha']), p);
        if (effectiveTarget.kind !== 'pr' && effectiveTarget.kind !== 'lifecycle') {
          throw new Error(`centinela: ${p} is only allowed for pr or lifecycle targets`);
        }
        checkScopedNumber(a.number, `${p}.number`);
        assertStr(a.sha, { min: 40, max: 40, re: SHA40_RE }, `${p}.sha`);
        if (!STATUS_STATES.has(a.state)) throw new Error(`centinela: ${p}.state is invalid`);
        assertStr(a.description, { min: 0, max: 140 }, `${p}.description`);
        assertStr(a.expectedHeadSha, { min: 40, max: 40, re: SHA40_RE }, `${p}.expectedHeadSha`);
        if (a.sha !== a.expectedHeadSha) {
          throw new Error(`centinela: ${p}.sha does not match expectedHeadSha`);
        }
        break;

      case 'close':
        assertKeys(a, new Set(['type', 'number', 'pull', 'reason', 'fixedByPr']), p);
        checkScopedNumber(a.number, `${p}.number`);
        if (typeof a.pull !== 'boolean') throw new Error(`centinela: ${p}.pull must be boolean`);
        if (a.reason === 'completed') {
          if (a.pull) throw new Error(`centinela: ${p} cannot close a pull request as completed`);
          if (effectiveTarget.kind === 'pr' || effectiveTarget.kind === 'learn') {
            throw new Error(`centinela: ${p} completed close is only allowed for issue or lifecycle targets`);
          }
          if (config.issues?.autoCloseFixed === false) {
            throw new Error(`centinela: ${p} rejected because issues.autoCloseFixed is disabled`);
          }
          if (a.fixedByPr === null) throw new Error(`centinela: ${p} requires fixedByPr for completed close`);
          assertPosInt(a.fixedByPr, `${p}.fixedByPr`);
        } else if (a.reason === 'not_planned') {
          if (effectiveTarget.kind !== 'lifecycle') {
            throw new Error(`centinela: ${p} not_planned close is only allowed during lifecycle`);
          }
          if (!config.lifecycle?.closeAfterDays) {
            throw new Error(`centinela: ${p} rejected because lifecycle.closeAfterDays is not enabled`);
          }
          if (a.fixedByPr !== null) throw new Error(`centinela: ${p}.fixedByPr must be null for not_planned`);
        } else {
          throw new Error(`centinela: ${p}.reason "${a.reason}" is invalid`);
        }
        break;

      case 'ensureBranch':
        assertKeys(a, new Set(['type', 'targetRepo', 'branch', 'from']), p);
        checkRepoWriteAllowed(p);
        assertStr(a.targetRepo, { min: 3, max: 200, re: REPO_RE }, `${p}.targetRepo`);
        if (!allowedTargetRepos.has(a.targetRepo)) {
          throw new Error(`centinela: ${p}.targetRepo "${a.targetRepo}" is not allowed`);
        }
        assertStr(a.branch, { min: 1, max: 255, re: LEARNING_BRANCH_RE }, `${p}.branch`);
        assertStr(a.from, { min: 1, max: 255 }, `${p}.from`);
        break;

      case 'upsertRepoFile':
        assertKeys(a, new Set(['type', 'targetRepo', 'filePath', 'content', 'branch', 'message']), p);
        checkRepoWriteAllowed(p);
        assertStr(a.targetRepo, { min: 3, max: 200, re: REPO_RE }, `${p}.targetRepo`);
        if (!allowedTargetRepos.has(a.targetRepo)) {
          throw new Error(`centinela: ${p}.targetRepo "${a.targetRepo}" is not allowed`);
        }
        assertStr(a.filePath, { min: 1, max: 512 }, `${p}.filePath`);
        validateLearnFilePath({ targetRepo: a.targetRepo, filePath: a.filePath, repo, config });
        assertStr(a.content, { min: 0, max: 500000 }, `${p}.content`);
        assertStr(a.branch, { min: 1, max: 255, re: LEARNING_BRANCH_RE }, `${p}.branch`);
        assertStr(a.message, { min: 1, max: 256 }, `${p}.message`);
        break;

      case 'openOrUpdatePull':
        assertKeys(a, new Set(['type', 'targetRepo', 'head', 'base', 'title', 'body']), p);
        checkRepoWriteAllowed(p);
        assertStr(a.targetRepo, { min: 3, max: 200, re: REPO_RE }, `${p}.targetRepo`);
        if (!allowedTargetRepos.has(a.targetRepo)) {
          throw new Error(`centinela: ${p}.targetRepo "${a.targetRepo}" is not allowed`);
        }
        assertStr(a.head, { min: 1, max: 255, re: LEARNING_BRANCH_RE }, `${p}.head`);
        assertStr(a.base, { min: 1, max: 255 }, `${p}.base`);
        assertStr(a.title, { min: 1, max: 256 }, `${p}.title`);
        assertStr(a.body, { min: 0, max: 65000 }, `${p}.body`);
        break;

      default:
        throw new Error(`centinela: unknown action type "${a.type}"`);
    }
  }

  for (let i = 0; i < plan.runEvents.length; i++) {
    validateRunEvent(plan.runEvents[i], i);
    if (scopedNumber && plan.runEvents[i].number !== scopedNumber) {
      throw new Error(
        `centinela: runEvents[${i}].number #${plan.runEvents[i].number} does not match target #${scopedNumber}`
      );
    }
  }
  return plan;
}

function hasMatchingMarker(body, markerKind) {
  const text = String(body ?? '');
  if (markerKind === 'triage') return Boolean(readMarker(text));
  if (markerKind === 'ai') return text.startsWith(AI_MARKER);
  if (markerKind === 'issue-ai') return text.startsWith(ISSUE_AI_MARKER);
  return false;
}

function matchesMarkerComment(comment, markerKind, botLogin) {
  if (!comment || comment.user?.type !== 'Bot') return false;
  if (botLogin && normalizeLogin(comment.user?.login) !== normalizeLogin(botLogin)) return false;
  return hasMatchingMarker(comment.body, markerKind);
}

/**
 * Rewrites the `centinela-ai-runs` and `centinela-ai-costs` headers on an AI comment body
 * against the live comment on GitHub so interleaved runs never lose quota or monthly spend.
 */
function mergeAiCommentHeaders(body, liveBody, { aiMeta, deduplicated }) {
  const headerMatch = String(body).match(
    /^(<!-- centinela-ai [^\n]*-->)(\r?\n<!-- centinela-ai-runs [0-9,]* -->)?(\r?\n<!-- centinela-ai-costs \d{4}-(?:0[1-9]|1[0-2]):\d+(?:\.\d+)?\+? -->)?/
  );
  if (!headerMatch) return body;

  const liveRuns = readAiRunTimestamps(liveBody);
  const liveCost = readAiCost(liveBody);

  let mergedRuns;
  let mergedCost;
  if (aiMeta) {
    mergedRuns = aiMeta.automatic
      ? [...new Set([...liveRuns, aiMeta.finishedAt])].sort((a, b) => a - b).slice(-MAX_RUN_TIMESTAMPS)
      : liveRuns;
    mergedCost = aiMeta.hasModelCalls
      ? addAiCost(liveCost, { now: aiMeta.finishedAt, usd: aiMeta.runCostUsd })
      : liveCost;
  } else if (deduplicated) {
    mergedRuns = liveRuns;
    mergedCost = liveCost;
  } else {
    return body;
  }

  const lines = [headerMatch[1]];
  if (mergedRuns.length) lines.push(`${AI_RUNS_MARKER}${mergedRuns.join(',')} -->`);
  if (mergedCost) {
    lines.push(
      `${AI_COSTS_MARKER}${mergedCost.month}:${mergedCost.usd.toFixed(6)}${mergedCost.partial ? '+' : ''} -->`
    );
  }
  return `${lines.join('\n')}${body.slice(headerMatch[0].length)}`;
}

/**
 * Validates and applies a recorded action plan in two phases:
 * 1. Read-only preflight over all actions (zero writes if any integrity/auth check fails).
 * 2. Sequential execution with parity fallbacks and post-write run-event dispatch.
 */
export async function applyActionPlan({
  plan,
  client,
  config,
  repo,
  target,
  botLogin = null,
  allowRepoWrites = false,
  log = () => {},
  onRunComplete = null,
}) {
  validateActionPlan(plan, { config, repo, target, allowRepoWrites });

  const effectiveTarget = target ?? plan.target;
  const effectiveEventName = effectiveTarget.eventName ?? plan.target.eventName ?? null;

  // Read-only caches populated during preflight and reused during execution.
  const pullCache = new Map();
  const issueCache = new Map();
  const commentsCache = new Map();
  const reviewCommentsCache = new Map();
  const reviewThreadsCache = new Map();
  let actorMaintainerPromise = null;

  const getPull = async number => {
    if (!pullCache.has(number)) pullCache.set(number, await client.pull(number).catch(() => null));
    return pullCache.get(number);
  };
  const getIssue = async number => {
    if (!issueCache.has(number)) issueCache.set(number, await client.issue(number).catch(() => null));
    return issueCache.get(number);
  };
  const getComments = async number => {
    if (!commentsCache.has(number)) {
      commentsCache.set(number, [...(await client.comments(number))]);
    }
    return commentsCache.get(number);
  };
  const getReviewComments = async number => {
    if (!reviewCommentsCache.has(number)) {
      reviewCommentsCache.set(number, [...(await client.reviewComments(number))]);
    }
    return reviewCommentsCache.get(number);
  };
  const getReviewThreads = async number => {
    if (!reviewThreadsCache.has(number)) {
      const threads = client.reviewThreads ? await client.reviewThreads(number).catch(() => []) : [];
      reviewThreadsCache.set(number, [...threads]);
    }
    return reviewThreadsCache.get(number);
  };
  const checkActorMaintainer = async () => {
    if (!actorMaintainerPromise) {
      const actor =
        effectiveTarget.actor ??
        (effectiveTarget.command
          ? { login: effectiveTarget.command.login, association: effectiveTarget.command.association }
          : effectiveTarget.conversation?.comment
            ? {
                login: effectiveTarget.conversation.comment.user?.login,
                association: effectiveTarget.conversation.comment.author_association,
              }
            : null);
      actorMaintainerPromise = actor?.login
        ? isVerifiedMaintainer({
            client,
            login: actor.login,
            association: actor.association ?? null,
            config,
          })
        : Promise.resolve(false);
    }
    return actorMaintainerPromise;
  };

  // Phase 1: Read-only preflight across every action (zero writes on any rejection).
  const verifiedExistingComment = new Map();
  const skippedResolves = new Set();
  const staleHeadPairs = new Set();

  for (let i = 0; i < plan.actions.length; i++) {
    const a = plan.actions[i];

    if (a.expectedHeadSha) {
      const pr = await getPull(a.number);
      if (!pr || pr.head?.sha !== a.expectedHeadSha) {
        staleHeadPairs.add(`${a.number}:${a.expectedHeadSha}`);
      }
    }

    if (a.type === 'upsertComment') {
      const list = await getComments(a.number);
      if (a.existingCommentId !== null) {
        const found = list.find(c => c.id === a.existingCommentId);
        if (!found) {
          throw new Error(
            `centinela: upsertComment existingCommentId ${a.existingCommentId} not found on #${a.number}`
          );
        }
        if (!matchesMarkerComment(found, a.markerKind, botLogin)) {
          throw new Error(
            `centinela: upsertComment existingCommentId ${a.existingCommentId} failed ownership/marker verification`
          );
        }
        verifiedExistingComment.set(i, found);
      }
    } else if (a.type === 'addLabels') {
      const pausedName = config.labels?.paused?.name;
      if (pausedName && a.labels.includes(pausedName)) {
        if (!(await checkActorMaintainer())) {
          throw new Error('centinela: adding paused label requires a verified maintainer');
        }
      }
    } else if (a.type === 'replyToReviewComment') {
      const comments = await getReviewComments(a.number);
      const targetComment = comments.find(c => c.id === a.commentId);
      if (!targetComment) {
        throw new Error(
          `centinela: replyToReviewComment commentId ${a.commentId} not found on #${a.number}`
        );
      }
      const root = threadRootComment(comments, targetComment) ?? targetComment;
      const isBotRoot =
        root.user?.type === 'Bot' &&
        (!botLogin || normalizeLogin(root.user?.login) === normalizeLogin(botLogin));
      let isTriggeringThread = false;
      if (effectiveEventName === 'pull_request_review_comment' && effectiveTarget.conversation?.comment) {
        const triggerRoot =
          threadRootComment(comments, effectiveTarget.conversation.comment) ??
          effectiveTarget.conversation.comment;
        isTriggeringThread = triggerRoot?.id === root.id;
      }
      if (!isBotRoot && !isTriggeringThread) {
        throw new Error(
          `centinela: replyToReviewComment target thread (root ${root.id}) is not owned by Centinela`
        );
      }
    } else if (a.type === 'resolveReviewThread' || a.type === 'resolveReviewThreadForComment') {
      const threads = await getReviewThreads(a.number);
      const thread =
        a.type === 'resolveReviewThread'
          ? threads.find(t => t.id === a.threadId)
          : threads.find(
              t => !t.isResolved && t.comments?.nodes?.some(c => c.databaseId === a.commentId)
            );
      if (!thread) {
        skippedResolves.add(i);
        continue;
      }
      const root = thread.comments?.nodes?.[0] ?? null;
      const rootLogin = root?.author?.login ?? '';
      const rootLower = rootLogin.toLowerCase();
      const isGraphqlBotType = !root?.author?.__typename || root.author.__typename === 'Bot';
      const authenticBot =
        Boolean(root) &&
        isCentinelaThread(thread, botLogin) &&
        isGraphqlBotType &&
        (botLogin
          ? rootLower === botLogin.replace(/\[bot\]$/i, '').toLowerCase() ||
            rootLower === botLogin.toLowerCase()
          : root?.author?.__typename === 'Bot' || rootLower.endsWith('[bot]'));
      if (!authenticBot) {
        throw new Error(
          `centinela: ${a.type} refused because thread ${thread.id} failed bot ownership verification`
        );
      }
      if (isMaintainerFindingBody(root.body ?? '')) {
        let authorized = false;
        if (effectiveEventName === 'issue_comment') {
          authorized = effectiveTarget.command?.name === 'resolve';
        } else if (effectiveEventName === 'pull_request_review_comment') {
          const triggerComment = effectiveTarget.conversation?.comment ?? null;
          const triggerCommentId = triggerComment?.id ?? null;
          const triggerInReplyToId =
            effectiveTarget.conversation?.inReplyToId ?? triggerComment?.in_reply_to_id ?? null;
          const nodes = thread.comments?.nodes ?? [];
          if (triggerCommentId || triggerInReplyToId) {
            authorized = nodes.some(
              c =>
                (triggerCommentId !== null && c.databaseId === triggerCommentId) ||
                (triggerInReplyToId !== null && c.databaseId === triggerInReplyToId)
            );
            if (!authorized && triggerComment && client.reviewComments) {
              const comments = await getReviewComments(a.number).catch(() => []);
              const triggerRoot = threadRootComment(comments, triggerComment);
              if (triggerRoot?.id && root?.databaseId === triggerRoot.id) {
                authorized = true;
              }
            }
          }
        }
        if (!authorized || !(await checkActorMaintainer())) {
          throw new Error(
            `centinela: resolving maintainer-severity thread ${thread.id} requires a verified maintainer via /centinela resolve or a reply on that thread`
          );
        }
      }
    } else if (a.type === 'close') {
      if (!a.pull) {
        const item = await getIssue(a.number);
        if (!item || item.pull_request) {
          throw new Error(
            `centinela: refusing to close #${a.number} as an issue because it is a pull request or unavailable`
          );
        }
      }
      if (a.reason === 'completed') {
        const fixingPr = await getPull(a.fixedByPr);
        if (!fixingPr?.merged && !fixingPr?.merged_at) {
          throw new Error(
            `centinela: refusing to close #${a.number} because PR #${a.fixedByPr} is not merged`
          );
        }
      }
    } else if (
      a.type === 'ensureBranch' ||
      a.type === 'upsertRepoFile' ||
      a.type === 'openOrUpdatePull'
    ) {
      assertRepoWriteAllowed({ label: a.type, allowRepoWrites, config, target: effectiveTarget });
      if (effectiveTarget.kind === 'pr' || effectiveTarget.kind === 'issue') {
        if (!(await checkActorMaintainer())) {
          throw new Error(`centinela: ${a.type} from a PR/issue trigger requires a verified maintainer`);
        }
      }
    }
  }

  // Phase 2: Sequential execution of verified actions.
  const inlineFailedByPr = new Set();
  const resolveStatsByPr = new Map();
  const resolveTargetsByPr = new Map();
  const attemptedTargetRepos = new Set();
  const failedTargetRepos = new Set();
  const openedPrUrls = new Map();
  const staleTriageNumbers = new Set();
  let executed = 0;

  const bumpResolve = (number, ok) => {
    const stat = resolveStatsByPr.get(number) ?? { resolvedCount: 0, failedCount: 0 };
    if (ok) stat.resolvedCount++;
    else stat.failedCount++;
    resolveStatsByPr.set(number, stat);
  };

  for (let i = 0; i < plan.actions.length; i++) {
    const a = plan.actions[i];
    if (a.expectedHeadSha && staleHeadPairs.has(`${a.number}:${a.expectedHeadSha}`)) {
      staleTriageNumbers.add(a.number);
      log(`#${a.number} head moved since analysis; skipping stale ${a.type}`);
      continue;
    }

    switch (a.type) {
      case 'ensureLabel':
        await client.ensureLabel({ name: a.name, color: a.color });
        executed++;
        break;

      case 'addLabels':
        await client.addLabels(a.number, a.labels);
        executed++;
        break;

      case 'removeLabel':
        await client.removeLabel(a.number, a.name);
        executed++;
        break;

      case 'upsertComment': {
        let body = a.body;
        if (a.markerKind === 'ai' && a.fallbackBody && inlineFailedByPr.has(a.number)) {
          body = a.fallbackBody;
        } else if (
          a.markerKind === 'triage' &&
          a.fallbackBody &&
          (resolveStatsByPr.get(a.number)?.failedCount ?? 0) > 0
        ) {
          body = a.fallbackBody;
        }
        const list = await getComments(a.number);
        const existing =
          a.existingCommentId !== null
            ? verifiedExistingComment.get(i)
            : list.findLast(c => matchesMarkerComment(c, a.markerKind, botLogin)) ?? null;
        if (a.markerKind === 'ai' && existing) {
          body = mergeAiCommentHeaders(body, existing.body, {
            aiMeta: a.aiMeta ?? null,
            deduplicated: a.existingCommentId === null,
          });
        }
        const res = await client.upsertComment(a.number, existing, body);
        if (existing) {
          const idx = list.findIndex(c => c.id === existing.id);
          if (idx >= 0) list[idx] = { ...list[idx], body };
        } else if (res?.data?.id) {
          list.push(res.data);
        }
        executed++;
        break;
      }

      case 'comment': {
        if (
          a.suppressOnRepoWriteFailure &&
          attemptedTargetRepos.size > 0 &&
          failedTargetRepos.size === attemptedTargetRepos.size
        ) {
          log(`#${a.number} skipping learn reply because all repo writes failed`);
          break;
        }
        let body = a.body;
        if (a.resolveSummary) {
          resolveTargetsByPr.set(a.number, a.resolveSummary.totalTargets);
          body = formatResolveThreadsMessage({
            ...a.resolveSummary,
            resolvedCount: resolveStatsByPr.get(a.number)?.resolvedCount ?? 0,
          });
        } else if (a.learnReply) {
          const localPrUrl = a.learnReply.localTarget
            ? openedPrUrls.get(`${a.learnReply.localTarget.targetRepo}:${a.learnReply.localTarget.head}`) ?? null
            : null;
          const sharedPrUrl = a.learnReply.sharedTarget
            ? openedPrUrls.get(`${a.learnReply.sharedTarget.targetRepo}:${a.learnReply.sharedTarget.head}`) ?? null
            : null;
          body = formatLearnCommandReply({
            summary: a.learnReply.summary,
            language: a.learnReply.language,
            formality: a.learnReply.formality,
            localPrUrl,
            sharedPrUrl,
            proposalsBody: a.learnReply.proposalsBody ?? null,
          });
        }
        await client.comment(a.number, body);
        executed++;
        break;
      }

      case 'createReview':
        try {
          await client.createReview(a.number, {
            commit_id: a.commitId,
            event: a.event,
            body: a.body,
            comments: a.comments,
          });
          executed++;
        } catch (error) {
          inlineFailedByPr.add(a.number);
          log(`inline review failed, using summary fallback: ${error.message}`);
        }
        break;

      case 'createReviewComment':
        try {
          await client.createReviewComment(a.number, {
            commit_id: a.commitId,
            path: a.path,
            subject_type: a.subjectType,
            body: a.body,
          });
          executed++;
        } catch (error) {
          inlineFailedByPr.add(a.number);
          log(`file-level review comment failed (${a.path}), using summary fallback: ${error.message}`);
        }
        break;

      case 'replyToReviewComment':
        await client.replyToReviewComment(a.number, a.commentId, a.body);
        executed++;
        break;

      case 'resolveReviewThread':
        if (skippedResolves.has(i)) {
          bumpResolve(a.number, false);
          log(`#${a.number} skipping resolveReviewThread(${a.threadId}): thread missing or inaccessible`);
          break;
        }
        try {
          const ok = await client.resolveReviewThread(a.threadId);
          bumpResolve(a.number, ok === true);
          if (ok === true) executed++;
          else log(`#${a.number} resolveReviewThread(${a.threadId}) returned false`);
        } catch (error) {
          bumpResolve(a.number, false);
          log(`#${a.number} resolveReviewThread(${a.threadId}) failed: ${error.message}`);
        }
        break;

      case 'resolveReviewThreadForComment':
        if (skippedResolves.has(i)) {
          bumpResolve(a.number, false);
          log(
            `#${a.number} skipping resolveReviewThreadForComment(${a.commentId}): thread missing or inaccessible`
          );
          break;
        }
        try {
          const ok = await client.resolveReviewThreadForComment(a.number, a.commentId);
          bumpResolve(a.number, ok === true);
          if (ok === true) executed++;
        } catch (error) {
          bumpResolve(a.number, false);
          log(`#${a.number} resolveReviewThreadForComment(${a.commentId}) failed: ${error.message}`);
        }
        break;

      case 'react': {
        let content = a.content;
        if (a.fallbackContent) {
          const allRepoWritesFailed =
            attemptedTargetRepos.size > 0 && failedTargetRepos.size === attemptedTargetRepos.size;
          const prNum = effectiveTarget.number;
          const resolveTargets = prNum ? resolveTargetsByPr.get(prNum) ?? 0 : 0;
          const resolveFailedAll =
            resolveTargets > 0 && (resolveStatsByPr.get(prNum)?.resolvedCount ?? 0) === 0;
          if (allRepoWritesFailed || resolveFailedAll) content = a.fallbackContent;
        }
        await client.react(a.commentId, content);
        executed++;
        break;
      }

      case 'setStatus':
        await client.setStatus(a.sha, a.state, a.description);
        executed++;
        break;

      case 'close':
        await client.close(a.number, a.pull, a.reason);
        executed++;
        break;

      case 'ensureBranch':
      case 'upsertRepoFile':
      case 'openOrUpdatePull': {
        attemptedTargetRepos.add(a.targetRepo);
        if (failedTargetRepos.has(a.targetRepo)) {
          log(`skipping ${a.type} for ${a.targetRepo} after earlier repo write failure`);
          break;
        }
        try {
          if (a.type === 'ensureBranch') {
            await client.ensureBranch({ targetRepo: a.targetRepo, branch: a.branch, from: a.from });
          } else if (a.type === 'upsertRepoFile') {
            await client.upsertRepoFile({
              targetRepo: a.targetRepo,
              filePath: a.filePath,
              content: a.content,
              branch: a.branch,
              message: a.message,
            });
          } else {
            const opened = await client.openOrUpdatePull({
              targetRepo: a.targetRepo,
              head: a.head,
              base: a.base,
              title: a.title,
              body: a.body,
            });
            if (opened?.html_url) {
              openedPrUrls.set(`${a.targetRepo}:${a.head}`, opened.html_url);
            }
          }
          executed++;
        } catch (error) {
          failedTargetRepos.add(a.targetRepo);
          log(`${a.type} failed for ${a.targetRepo}: ${error.message}`);
        }
        break;
      }
    }
  }

  // Dispatch non-stale run events only after writes succeed.
  let reported = 0;
  if (onRunComplete) {
    for (const ev of plan.runEvents) {
      if (ev.phase === 'triage' && ev.kind === 'pr' && staleTriageNumbers.has(ev.number)) continue;
      try {
        await onRunComplete(ev);
        reported++;
      } catch (error) {
        log(`run event reporter failed: ${error.message}`);
      }
    }
  }

  return { executed, reported, skippedStale: staleTriageNumbers.size };
}
