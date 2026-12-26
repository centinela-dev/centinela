import { MAX_AUTO_APPROVE_PATHS, SENSITIVE_FLOOR } from './config.mjs';
import { escapeGlob, isOverlyBroadGlob, matcher } from './core.mjs';
import { estimateEffort } from './walkthrough.mjs';

export const AUTO_APPROVE_MARKER = '<!-- centinela-auto-approve -->';
const AUTO_APPROVE_META_RE =
  /^<!-- centinela-auto-approve -->\r?\n<!-- centinela-auto-approve-meta base=([^\s>]+) -->(?:\r?\n|$)/;

export const MAX_AUTO_APPROVE_LINES = 250;
export const MAX_AUTO_APPROVE_LAYERS = 2;
export const PR_HEAD_EVENTS = new Set([
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
]);

/** Reads the base branch recorded in an automatic approval review body, or null. */
export function readAutoApproveBase(body = '') {
  const match = String(body ?? '').match(AUTO_APPROVE_META_RE);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** Whether a GitHub review is an automatic approval posted by Centinela. */
export function isCentinelaAutoApproveReview(review, botLogin = null) {
  if (!review || typeof review !== 'object') return false;
  const login = review.user?.login;
  if (botLogin) {
    if (login !== botLogin) return false;
  } else if (review.user?.type !== 'Bot') {
    return false;
  }
  return String(review.body ?? '').startsWith(AUTO_APPROVE_MARKER);
}

/** All currently active (`APPROVED`) Centinela auto-approval reviews. */
export function activeAutoApprovals(reviews = [], botLogin = null) {
  return (reviews ?? []).filter(
    r => r?.state === 'APPROVED' && isCentinelaAutoApproveReview(r, botLogin)
  );
}

/** Whether a Centinela auto-approval for this `(headSha, baseRef)` was already dismissed. */
export function hasDismissedAutoApproval(reviews = [], { botLogin = null, headSha, baseRef } = {}) {
  if (!headSha) return false;
  return (reviews ?? []).some(
    r =>
      r?.state === 'DISMISSED' &&
      isCentinelaAutoApproveReview(r, botLogin) &&
      r.commit_id === headSha &&
      readAutoApproveBase(r.body) === (baseRef ?? null)
  );
}

/**
 * Whether any non-bot reviewer currently has an active `CHANGES_REQUESTED` review.
 * Tracks the latest of `APPROVED | CHANGES_REQUESTED | DISMISSED` per reviewer; deleted-user
 * reviews with no login are keyed by review id so they never collide.
 */
export function hasActiveChangesRequested(reviews = []) {
  const latestByReviewer = new Map();
  for (let i = 0; i < (reviews ?? []).length; i++) {
    const r = reviews[i];
    if (!r || r.user?.type === 'Bot') continue;
    if (r.state !== 'APPROVED' && r.state !== 'CHANGES_REQUESTED' && r.state !== 'DISMISSED') {
      continue;
    }
    const key = r.user?.login ? r.user.login.toLowerCase() : `__id:${r.id ?? i}`;
    latestByReviewer.set(key, r.state);
  }
  for (const state of latestByReviewer.values()) {
    if (state === 'CHANGES_REQUESTED') return true;
  }
  return false;
}

function rawFileChangedLines(file) {
  if (Number.isFinite(file?.additions) || Number.isFinite(file?.deletions)) {
    return Math.max(0, file.additions ?? 0) + Math.max(0, file.deletions ?? 0);
  }
  if (!file?.patch) return 0;
  let count = 0;
  let inHunk = false;
  for (const line of String(file.patch).split(/\r?\n/)) {
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+') || line.startsWith('-')) count++;
  }
  return count;
}

/**
 * Fail-closed deterministic gate for optional low-risk automatic approval.
 * Always requires explicit opt-in, scoped globs, default-branch base, zero findings,
 * verified API reads, no sensitive/rule file overlap, and low deterministic effort.
 */
export function evaluateAutoApprove({
  config,
  files = [],
  totals = null,
  commits = [],
  findings = [],
  aiStatus = 'not-required',
  reviews = [],
  reviewsLoaded = false,
  openThreads = 0,
  threadsLoaded = false,
  incompleteChecks = false,
  defaultBranch = null,
  baseRef = null,
  repoDefaultBranch = null,
  eventName = null,
  authorIsMaintainer = false,
  paused = false,
  draft = false,
  state = 'open',
} = {}) {
  const autoApprove = config?.autoApprove;
  if (!autoApprove || autoApprove.enabled !== true) {
    return { eligible: false, reason: 'disabled', effort: null };
  }
  if (
    !Array.isArray(autoApprove.paths) ||
    autoApprove.paths.length === 0 ||
    autoApprove.paths.length > MAX_AUTO_APPROVE_PATHS ||
    autoApprove.paths.some(isOverlyBroadGlob)
  ) {
    return { eligible: false, reason: 'invalid-paths', effort: null };
  }
  if (state !== 'open') return { eligible: false, reason: 'not-open', effort: null };
  if (draft) return { eligible: false, reason: 'draft', effort: null };
  if (paused) return { eligible: false, reason: 'paused', effort: null };

  const onDefaultBranch = repoDefaultBranch
    ? Boolean(baseRef && baseRef === repoDefaultBranch && defaultBranch !== false)
    : defaultBranch === true;
  if (!onDefaultBranch) {
    return { eligible: false, reason: 'non-default-branch', effort: null };
  }
  if (reviewsLoaded !== true) {
    return { eligible: false, reason: 'reviews-unavailable', effort: null };
  }
  if (threadsLoaded !== true) {
    return { eligible: false, reason: 'threads-unavailable', effort: null };
  }
  if (incompleteChecks === true) {
    return { eligible: false, reason: 'incomplete-checks', effort: null };
  }
  if ((findings ?? []).length > 0) {
    return { eligible: false, reason: 'findings', effort: null };
  }
  if (aiStatus === 'findings') {
    return { eligible: false, reason: 'ai-findings', effort: null };
  }
  if (aiStatus !== 'not-required' && aiStatus !== 'clean') {
    return { eligible: false, reason: 'ai-unavailable', effort: null };
  }
  if ((openThreads ?? 0) > 0) {
    return { eligible: false, reason: 'open-threads', effort: null };
  }
  if (hasActiveChangesRequested(reviews)) {
    return { eligible: false, reason: 'changes-requested', effort: null };
  }
  if (!Array.isArray(files) || files.length === 0) {
    return { eligible: false, reason: 'no-files', effort: null };
  }
  if (
    (totals?.files !== undefined && totals.files > files.length) ||
    (totals?.commits !== undefined && totals.commits > (commits ?? []).length)
  ) {
    return { eligible: false, reason: 'truncated', effort: null };
  }
  if (files.some(f => !f?.filename || f.binary === true || (!f.patch && f.status !== 'removed'))) {
    return { eligible: false, reason: 'unread-or-binary-file', effort: null };
  }

  const allowed = matcher(autoApprove.paths);
  const rulePaths = (config?.ai?.rules ?? [])
    .filter(p => typeof p === 'string' && p.length > 0)
    .map(escapeGlob);
  const learningsPath =
    typeof config?.learnings?.localPath === 'string' && config.learnings.localPath.length > 0
      ? [escapeGlob(config.learnings.localPath)]
      : [];
  const blocked = matcher([
    ...SENSITIVE_FLOOR,
    ...(config?.paths?.sensitive ?? []),
    ...rulePaths,
    ...learningsPath,
  ]);

  for (const file of files) {
    const names = file.previous_filename ? [file.filename, file.previous_filename] : [file.filename];
    for (const name of names) {
      if (blocked(name)) return { eligible: false, reason: 'sensitive-path', effort: null };
      if (!allowed(name)) return { eligible: false, reason: 'path-not-allowed', effort: null };
    }
  }

  const effort = estimateEffort({ files, config });
  const rawLines = files.reduce((sum, file) => sum + rawFileChangedLines(file), 0);
  if (
    effort.score > 2 ||
    effort.sensitiveCount > 0 ||
    effort.layers.length > MAX_AUTO_APPROVE_LAYERS ||
    effort.exportedChanges > 0 ||
    rawLines >= MAX_AUTO_APPROVE_LINES
  ) {
    return { eligible: false, reason: 'high-effort', effort };
  }
  // Checked last so real disqualifiers still trigger dismissal on PR-head events while
  // untrusted-event only prevents granting a new approval.
  if (eventName && PR_HEAD_EVENTS.has(eventName) && authorIsMaintainer !== true) {
    return { eligible: false, reason: 'untrusted-event', effort };
  }
  return { eligible: true, reason: 'eligible', effort };
}

/** Plans which active Centinela auto-approvals to dismiss and whether to post a new APPROVE. */
export function planAutoApproveActions({
  reviews = [],
  botLogin = null,
  headSha,
  baseRef = null,
  eligible = false,
  reason = null,
  recheckByMaintainer = false,
} = {}) {
  const active = activeAutoApprovals(reviews, botLogin);
  if (!eligible) {
    if (reason === 'untrusted-event') {
      return {
        dismiss: active.filter(
          r => r.commit_id !== headSha || readAutoApproveBase(r.body) !== (baseRef ?? null)
        ),
        approve: false,
      };
    }
    return { dismiss: active, approve: false };
  }
  const dismiss = [];
  let hasMatchingActive = false;
  for (const review of active) {
    if (review.commit_id === headSha && readAutoApproveBase(review.body) === (baseRef ?? null)) {
      hasMatchingActive = true;
    } else {
      dismiss.push(review);
    }
  }
  const blockedByManualDismissal =
    !recheckByMaintainer && hasDismissedAutoApproval(reviews, { botLogin, headSha, baseRef });
  return {
    dismiss,
    approve: Boolean(headSha) && !hasMatchingActive && !blockedByManualDismissal,
  };
}

export function renderAutoApproveBody({
  language = 'en',
  formality = 'usted',
  sha = '',
  baseRef = '',
} = {}) {
  const shortSha = String(sha ?? '').slice(0, 7);
  const metaLine = baseRef
    ? `<!-- centinela-auto-approve-meta base=${encodeURIComponent(baseRef)} -->`
    : null;
  let prose;
  if (language === 'es') {
    const forSha = shortSha ? ` para \`${shortSha}\`` : '';
    prose =
      formality === 'tu'
        ? `Aprobado automáticamente por Centinela${forSha}: todos los archivos modificados coinciden con \`autoApprove.paths\`, el riesgo es bajo y no se encontraron problemas. Si lo prefieres, puedes descartar esta aprobación.`
        : `Aprobado automáticamente por Centinela${forSha}: todos los archivos modificados coinciden con \`autoApprove.paths\`, el riesgo es bajo y no se encontraron problemas. Si lo prefiere, puede descartar esta aprobación.`;
  } else {
    const forSha = shortSha ? ` for \`${shortSha}\`` : '';
    prose = `Auto-approved by Centinela${forSha}: all changed files match \`autoApprove.paths\`, risk is low, and no issues were found.`;
  }
  return [AUTO_APPROVE_MARKER, ...(metaLine ? [metaLine] : []), prose].join('\n');
}

export function renderAutoApproveDismissMessage({
  language = 'en',
  formality = 'usted',
  reason = 'stale',
} = {}) {
  if (language === 'es') {
    const tu = formality === 'tu';
    switch (reason) {
      case 'stale':
        return 'Centinela descartó su aprobación automática porque cambió el commit principal o la rama base de la pull request.';
      case 'paused':
        return 'Centinela descartó su aprobación automática porque se pausaron las revisiones automáticas en esta pull request.';
      case 'draft':
        return 'Centinela descartó su aprobación automática porque esta pull request está en borrador.';
      case 'disabled':
        return 'Centinela descartó su aprobación automática porque la aprobación automática está desactivada en la configuración de la rama base.';
      case 'ai-findings':
        return 'Centinela descartó su aprobación automática porque la revisión con IA reportó hallazgos o no pudo completarse.';
      default:
        return tu
          ? 'Centinela descartó su aprobación automática porque esta pull request ya no cumple con los criterios de autoApprove; revisa los cambios antes de hacer merge.'
          : 'Centinela descartó su aprobación automática porque esta pull request ya no cumple con los criterios de autoApprove; revise los cambios antes de hacer merge.';
    }
  }
  switch (reason) {
    case 'stale':
      return 'Centinela dismissed its automatic approval because the pull request head or base branch changed.';
    case 'paused':
      return 'Centinela dismissed its automatic approval because automated reviews were paused on this pull request.';
    case 'draft':
      return 'Centinela dismissed its automatic approval because this pull request is a draft.';
    case 'disabled':
      return 'Centinela dismissed its automatic approval because automatic approval is disabled in the base branch configuration.';
    case 'ai-findings':
      return 'Centinela dismissed its automatic approval because the AI review reported findings or could not complete.';
    default:
      return 'Centinela dismissed its automatic approval because this pull request no longer meets the autoApprove criteria.';
  }
}
