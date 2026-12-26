import { matcher } from './core.mjs';

const MIGRATION_FILE = /^(.+\/migrations)\/(\d+)_[^/]+\.sql$/i;
const TRIVIAL_SUBJECT = /^(merge\b|wip\b|fixup!|squash!|revert\b)/i;
const INTEGRATION_BRANCH = /^(?:main|master|develop|development|staging|production|trunk)$/i;
const RELEASE_BRANCH = /^release\//i;
const MAX_STACK_ANCESTORS = 5;

export function isLongLivedBaseRef(ref, defaultBranch = null) {
  if (!ref || typeof ref !== 'string') return true;
  if (defaultBranch && ref.toLowerCase() === String(defaultBranch).toLowerCase()) return true;
  return INTEGRATION_BRANCH.test(ref) || RELEASE_BRANCH.test(ref);
}

export function sameRepository(headRepo, baseRepo, fallbackRepo = null) {
  // Fail closed: a deleted/missing fork repo must never match by branch name.
  if (!headRepo) return false;
  if (headRepo.id != null && baseRepo?.id != null) return headRepo.id === baseRepo.id;
  const headName = typeof headRepo.full_name === 'string' ? headRepo.full_name.trim() : '';
  const baseName =
    typeof baseRepo?.full_name === 'string' && baseRepo.full_name.trim()
      ? baseRepo.full_name.trim()
      : typeof fallbackRepo === 'string'
        ? fallbackRepo.trim()
        : '';
  return Boolean(headName && baseName && headName.toLowerCase() === baseName.toLowerCase());
}

/**
 * Detects whether a pull request is stacked on another open pull request, either by targeting the
 * parent's same-repo branch (`base-branch`) or by carrying the parent's head commit (`commit-ancestor`).
 */
export function detectStackedParent({ pr, commits = [], openPulls = [], repo = null }) {
  if (!pr || !openPulls.length) return null;
  const candidates = openPulls.filter(
    other =>
      other &&
      Number.isInteger(other.number) &&
      other.number !== pr.number &&
      (other.state ?? 'open') === 'open'
  );
  if (!candidates.length) return null;

  const findBaseBranchMatch = (targetPr, excludedNumbers) => {
    const baseRef = targetPr?.base?.ref;
    const defaultBranch = targetPr?.base?.repo?.default_branch ?? pr.base?.repo?.default_branch ?? null;
    if (isLongLivedBaseRef(baseRef, defaultBranch)) return null;
    const matches = candidates.filter(
      other =>
        !excludedNumbers.has(other.number) &&
        other.head?.ref === baseRef &&
        sameRepository(other.head?.repo, targetPr.base?.repo ?? pr.base?.repo, repo)
    );
    if (!matches.length) return null;
    matches.sort((a, b) => {
      const aExact = a.head?.sha && a.head.sha === targetPr.base?.sha ? 0 : 1;
      const bExact = b.head?.sha && b.head.sha === targetPr.base?.sha ? 0 : 1;
      return aExact - bExact || a.number - b.number;
    });
    return matches[0];
  };

  const commitIndex = new Map();
  commits.forEach((c, index) => {
    if (typeof c?.sha === 'string' && c.sha) commitIndex.set(c.sha, index);
  });
  const defaultBranch = pr.base?.repo?.default_branch ?? null;
  const commitMatches = candidates
    .filter(
      other =>
        typeof other.head?.sha === 'string' &&
        other.head.sha &&
        other.head.sha !== pr.head?.sha &&
        commitIndex.has(other.head.sha) &&
        !(
          sameRepository(other.head?.repo, pr.base?.repo, repo) &&
          isLongLivedBaseRef(other.head?.ref, other.base?.repo?.default_branch ?? defaultBranch)
        )
    )
    .sort((a, b) => commitIndex.get(b.head.sha) - commitIndex.get(a.head.sha) || a.number - b.number);

  const visited = new Set(Number.isInteger(pr.number) ? [pr.number] : []);
  const baseMatch = findBaseBranchMatch(pr, visited);
  let immediate = null;
  let kind = null;
  if (baseMatch) {
    immediate = baseMatch;
    kind = 'base-branch';
  } else if (commitMatches.length) {
    immediate = commitMatches[0];
    kind = 'commit-ancestor';
  } else {
    return null;
  }

  const ancestors = [immediate];
  visited.add(immediate.number);
  // Follow same-repo base-branch chain first, then include any remaining commit-ancestor matches.
  while (ancestors.length < MAX_STACK_ANCESTORS) {
    const next = findBaseBranchMatch(ancestors[ancestors.length - 1], visited);
    if (!next) break;
    ancestors.push(next);
    visited.add(next.number);
  }
  for (const other of commitMatches) {
    if (ancestors.length >= MAX_STACK_ANCESTORS) break;
    if (visited.has(other.number)) continue;
    ancestors.push(other);
    visited.add(other.number);
  }

  return { number: immediate.number, kind, parent: immediate, ancestors };
}

function finding(id, severity, params = {}, location = {}) {
  return { id, severity, params, ...location };
}

/**
 * Flags merge conflicts and optionally branches far behind the base branch.
 * GitHub returns `mergeable: null` while computing; only an explicit `false` or `dirty` counts.
 */
export function checkBranchState({ pr, behindBy = null, config }) {
  const results = [];
  if (
    config.hygiene?.checkConflicts !== false &&
    (pr.mergeable === false || pr.mergeable_state === 'dirty')
  ) {
    results.push(finding('merge-conflict', 'blocking', { base: pr.base?.ref ?? 'main' }));
  }
  const maxBehind = config.hygiene?.maxBehindCommits;
  if (
    Number.isInteger(maxBehind) &&
    maxBehind > 0 &&
    Number.isInteger(behindBy) &&
    behindBy > maxBehind
  ) {
    results.push(
      finding('branch-behind', 'suggestion', {
        behindBy,
        maxBehind,
        base: pr.base?.ref ?? 'main',
      })
    );
  }
  return results;
}

/**
 * Detects numbered SQL migration files added by a PR whose prefix collides with or predates the
 * latest migration already on the base branch.
 */
export function checkMigrationCollisions({ files, basePaths = [], config }) {
  if (config.hygiene?.migrations === false) return [];
  const customPattern =
    typeof config.hygiene?.migrations === 'string' && config.hygiene.migrations !== 'auto'
      ? matcher([config.hygiene.migrations])
      : null;

  const maxByDir = new Map();
  const widthByDir = new Map();
  for (const file of basePaths) {
    if (customPattern && !customPattern(file)) continue;
    const match = file.match(MIGRATION_FILE);
    if (!match) continue;
    const [, dir, digits] = match;
    const num = Number(digits);
    if (num > (maxByDir.get(dir) ?? -1)) {
      maxByDir.set(dir, num);
      widthByDir.set(dir, digits.length);
    }
  }
  if (!maxByDir.size) return [];

  const results = [];
  for (const file of files) {
    if (file.status !== 'added') continue;
    if (customPattern && !customPattern(file.filename)) continue;
    const match = file.filename.match(MIGRATION_FILE);
    if (!match) continue;
    const [, dir, digits] = match;
    const latest = maxByDir.get(dir);
    if (latest === undefined) continue;
    const num = Number(digits);
    if (num <= latest) {
      const width = widthByDir.get(dir) ?? digits.length;
      const pad = n => String(n).padStart(width, '0');
      results.push(
        finding(
          'migration-collision',
          'blocking',
          {
            prefix: digits,
            latest: pad(latest),
            next: pad(latest + 1),
          },
          { file: file.filename }
        )
      );
    }
  }
  return results;
}

const commitSubject = message =>
  String(message ?? '')
    .split('\n')[0]
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * Detects when a PR carries commits whose subject matches another open PR (common when branching
 * off an unmerged feature PR instead of main).
 */
export function checkPrOverlap({ number, commits = [], openPulls = [], config, excludeNumbers = [] }) {
  if (config.hygiene?.checkOverlap === false || !openPulls.length || !commits.length) return [];
  const excluded = new Set(excludeNumbers);
  const ownSubjects = new Map();
  for (const c of commits) {
    const subject = commitSubject(c.message);
    if (subject.length >= 16 && !TRIVIAL_SUBJECT.test(subject)) ownSubjects.set(subject, c);
  }
  if (!ownSubjects.size) return [];

  const overlaps = [];
  for (const other of openPulls) {
    if (other.number === number || other.draft || excluded.has(other.number)) continue;
    const otherTitle = commitSubject(other.title);
    const otherSubjects = new Set(
      [otherTitle, ...(other.commits ?? []).map(c => commitSubject(c.message))].filter(
        s => s.length >= 16 && !TRIVIAL_SUBJECT.test(s)
      )
    );
    const shared = [...ownSubjects.keys()].filter(subject => otherSubjects.has(subject));
    if (shared.length) {
      overlaps.push({ number: other.number, subject: shared[0] });
    }
  }
  return overlaps.slice(0, 3).map(overlap => finding('pr-overlap', 'maintainer', overlap));
}

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required']);

function cleanDigestLine(text) {
  return String(text ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[`<>]/g, '')
    .trim()
    .slice(0, 140);
}

/** Summarizes failed CI check runs and their concrete error annotations, ignoring Centinela. */
export function checkCiFailures({ checkRuns = [], config }) {
  if (config.hygiene?.checkCi === false || !checkRuns.length) return [];
  const own = (config.statusContext ?? 'centinela').toLowerCase();
  const failed = checkRuns
    .filter(
      run =>
        run.status === 'completed' &&
        FAILING_CONCLUSIONS.has(run.conclusion) &&
        !String(run.name ?? '')
          .toLowerCase()
          .includes(own)
    )
    .map(run => {
      const annotations = (run.annotations ?? [])
        .filter(a => a?.message && a.annotation_level !== 'notice')
        .slice(0, 2)
        .map(a => {
          const loc = a.path && a.start_line ? `${a.path}:${a.start_line} ` : '';
          return cleanDigestLine(`${loc}${a.message}`);
        })
        .filter(Boolean);
      const fallback = cleanDigestLine(run.output?.title || run.output?.summary);
      return {
        name: run.name,
        conclusion: run.conclusion,
        url: run.html_url ?? null,
        summary: annotations[0] || fallback || null,
        annotations,
      };
    });
  if (!failed.length) return [];
  const highlights = failed
    .filter(f => f.summary)
    .slice(0, 3)
    .map(f => `${f.name}: ${f.summary}`);
  return [
    finding('ci-failure', 'suggestion', {
      checks: failed.slice(0, 6).map(f => f.name),
      total: failed.length,
      details: failed.slice(0, 6),
      highlights,
    }),
  ];
}

/** Runs all enabled PR hygiene lookups through the GitHub API, failing soft on unavailable endpoints. */
export async function collectHygiene({ client, pr, files, commits, basePaths, config, repo = null }) {
  const hygiene = config.hygiene ?? {};
  const needsBehind = Number.isInteger(hygiene.maxBehindCommits) && hygiene.maxBehindCommits > 0;
  const hasAddedMigration =
    hygiene.migrations !== false &&
    files.some(f => f.status === 'added' && MIGRATION_FILE.test(f.filename));
  let openPullsOk = false;
  const [comparison, openPulls, checkRuns, tipPaths] = await Promise.all([
    needsBehind && client.compare && pr.base?.ref && pr.head?.sha
      ? client.compare(pr.base.ref, pr.head.sha).catch(() => null)
      : null,
    client.openPulls
      ? client.openPulls(30).then(
          list => {
            openPullsOk = true;
            return Array.isArray(list) ? list : [];
          },
          () => []
        )
      : [],
    hygiene.checkCi !== false && client.checkRuns && pr.head?.sha
      ? client.checkRuns(pr.head.sha).catch(() => [])
      : [],
    // Compare added migrations against the current tip of the base branch, not the stale pr.base.sha.
    hasAddedMigration && client.tree && pr.base?.ref
      ? client.tree(pr.base.ref).catch(() => basePaths)
      : basePaths,
  ]);
  const own = (config.statusContext ?? 'centinela').toLowerCase();
  const failedWithIds = (checkRuns ?? []).filter(
    run =>
      run.id &&
      run.status === 'completed' &&
      FAILING_CONCLUSIONS.has(run.conclusion) &&
      !String(run.name ?? '')
        .toLowerCase()
        .includes(own)
  );
  if (client.checkRunAnnotations && failedWithIds.length) {
    await Promise.all(
      failedWithIds.slice(0, 3).map(async run => {
        run.annotations = await client.checkRunAnnotations(run.id, 10).catch(() => []);
      })
    );
  }
  const stack = detectStackedParent({ pr, commits, openPulls, repo });
  const excludeNumbers = stack ? stack.ancestors.map(a => a.number) : [];
  const findings = [
    ...checkBranchState({ pr, behindBy: comparison?.behind_by ?? null, config }),
    ...checkMigrationCollisions({ files, basePaths: tipPaths ?? basePaths, config }),
    ...checkPrOverlap({ number: pr.number, commits, openPulls, config, excludeNumbers }),
    ...checkCiFailures({ checkRuns, config }),
  ];
  return { findings, checkRuns, openPulls, openPullsOk, stack };
}
