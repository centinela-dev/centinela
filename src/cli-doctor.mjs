#!/usr/bin/env node
/**
 * Local environment and repository diagnostics CLI:
 *   centinela doctor [--dir .] [--config <path>] [--repo owner/name] [--offline] [--json]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseConfig, resolveConfig } from './lib/config.mjs';
import { invalidProviderSetting, resolveProvider } from './lib/providers.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const DOCTOR_USAGE = `Usage:
  centinela doctor [--dir .] [--config <path>] [--repo owner/name] [--offline] [--json]`;

export const EVENT_POLICY_DOCS =
  'https://github.com/centinela-dev/centinela#public-repositories-allow-pull_request_target';
const GH_TIMEOUT_MS = 10000;

const DOCTOR_CLI_OPTIONS = {
  dir: { type: 'string' },
  config: { type: 'string' },
  repo: { type: 'string' },
  offline: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
};

function isDirectExecution(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(metaUrl);
  }
}

function parseSemver(raw = '') {
  const m = String(raw).match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
}

function semverGte(current, minimum) {
  const a = parseSemver(current);
  const b = parseSemver(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

function defaultExec(bin, args, opts = {}) {
  return execFileSync(bin, args, {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  });
}

function probeBinary(bin, args, execImpl) {
  try {
    const out = execImpl(bin, args);
    return { ok: true, output: String(out ?? '').trim().split(/\r?\n/)[0] ?? '' };
  } catch (error) {
    return { ok: false, code: error?.code ?? null, output: String(error?.stdout ?? '').trim() };
  }
}

/** Strips YAML `#` comments outside single/double quotes so regex checks never match commented lines. */
function stripYamlComments(text = '') {
  return String(text)
    .split(/\r?\n/)
    .map(line => {
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
        else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

function checkWorkflowFile({ root, config }) {
  const wfDir = path.join(root, '.github/workflows');
  const candidateNames = ['centinela.yml', 'centinela.yaml'];
  let wfPath = null;
  for (const name of candidateNames) {
    const candidate = path.join(wfDir, name);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        wfPath = candidate;
        break;
      }
    } catch (error) {
      return { check: { name: 'workflow', status: 'fail', detail: `could not inspect ${name}: ${error.message}` } };
    }
  }
  if (!wfPath) {
    return {
      check: {
        name: 'workflow',
        status: 'warn',
        detail: 'No .github/workflows/centinela.yml found (run `centinela init --write` to scaffold one).',
      },
    };
  }
  let rawText;
  try {
    rawText = readFileSync(wfPath, 'utf8');
  } catch (error) {
    return { check: { name: 'workflow', status: 'fail', detail: `could not read workflow: ${error.message}` } };
  }
  const text = stripYamlComments(rawText);
  const rel = path.relative(root, wfPath).split(path.sep).join('/');
  const warnings = [];
  const errors = [];

  const usesReusable = /(?:^|\s)uses\s*:\s*\S*reusable-centinela\.yml\b/.test(text);
  const grantsIdToken =
    /(?:^|[\s,{])id-token\s*:\s*write(?=[\s,}]|$)/m.test(text) || /(?:^|\s)permissions\s*:\s*write-all(?=\s|$)/m.test(text);
  if (usesReusable && !grantsIdToken) {
    errors.push('calls reusable-centinela.yml without `id-token: write` permission (Actions will reject startup)');
  }
  if (config?.mode === 'team' && /\bpull_request_target\b/.test(text)) {
    warnings.push('uses `pull_request_target` with `mode: "team"`; prefer standard `pull_request` for internal repos');
  }
  if (config?.ai?.provider === 'github-models' && !/(?:^|\s)models\s*:\s*read(?=\s|$)/.test(text)) {
    warnings.push('`ai.provider` is `github-models` but workflow is missing `models: read` permission');
  }
  if ((config?.rules?.astGrep?.length ?? 0) > 0) {
    const hasQuotedTrue = /(?:^|\s)ast-grep\s*:\s*['"]true['"](?=\s|$)/i.test(text);
    const hasUnquotedTrue = /(?:^|\s)ast-grep\s*:\s*true(?=\s|$)/i.test(text);
    if (usesReusable && !hasQuotedTrue) {
      warnings.push(
        hasUnquotedTrue
          ? '`rules.astGrep` is configured, but `reusable-centinela.yml` requires string `ast-grep: \'true\'` (quoted)'
          : '`rules.astGrep` is configured but workflow does not pass `ast-grep: \'true\'`'
      );
    } else if (!usesReusable && !hasQuotedTrue && !hasUnquotedTrue) {
      warnings.push('`rules.astGrep` is configured but workflow does not pass `ast-grep: \'true\'`');
    }
  }
  const reviewTypes = workflowEventTypes(text, 'pull_request_review');
  if (reviewTypes && !reviewTypes.includes('dismissed')) {
    warnings.push(
      '`pull_request_review` trigger is missing `dismissed` in `types`; use `types: [submitted, dismissed]` so dismissing a maintainer approval re-runs the status check'
    );
  }
  if (!usesReusable && workflowEvents(text).includes('pull_request_review')) {
    const jobsText = text.match(/^['"]?jobs['"]?\s*:[^\n]*(?:\n(?:[ \t]+[^\n]*|[ \t]*))*/m)?.[0] ?? '';
    if (
      /\bgithub\.event\.review\.state\b/.test(jobsText) &&
      !/(?:github\.event\.review\.state\s*!=\s*['"]commented['"]|['"]commented['"]\s*!=\s*github\.event\.review\.state)/i.test(jobsText)
    ) {
      const missingStates = ['changes_requested', 'dismissed'].filter(
        state => !new RegExp(`['"]${state}['"]`, 'i').test(jobsText)
      );
      if (missingStates.length) {
        warnings.push(
          `workflow filters \`github.event.review.state\` without ${missingStates.map(s => `\`${s}\``).join(' and ')}; requesting changes or dismissing an approval will leave the status green`
        );
      }
    }
  }
  const workflow = { rel, text };
  if (errors.length) {
    return { workflow, check: { name: 'workflow', status: 'fail', detail: `${rel}: ${[...errors, ...warnings].join('; ')}` } };
  }
  if (warnings.length) {
    return { workflow, check: { name: 'workflow', status: 'warn', detail: `${rel}: ${warnings.join('; ')}` } };
  }
  return { workflow, check: { name: 'workflow', status: 'ok', detail: `${rel} looks aligned with config.` } };
}

const ON_KEY = /^['"]?on['"]?\s*:/;

/** Lists the trigger events of a workflow's `on:` key: a scalar, a one-line flow list or map, or a block map or list. */
export function workflowEvents(text = '') {
  const lines = stripYamlComments(text).split(/\r?\n/);
  const idx = lines.findIndex(line => ON_KEY.test(line));
  if (idx === -1) return [];
  const unquote = value => value.trim().replace(/^['"]|['"]$/g, '');
  const inline = lines[idx].replace(ON_KEY, '').trim();
  if (inline) {
    return inline.replace(/^[[{]|[\]}]$/g, '').split(',').map(part => unquote(part.split(':')[0])).filter(Boolean);
  }
  const events = [];
  let indent = null;
  let list = null;
  for (const line of lines.slice(idx + 1)) {
    if (!line.trim()) continue;
    const lead = line.search(/\S/);
    const item = line.trim().startsWith('-');
    if (lead === 0 && !item) break;
    indent ??= lead;
    list ??= item;
    // In a block map, a `- ` line at the keys' indent belongs to the event above it.
    const match = lead === indent && item === list && line.trim().match(/^(?:-\s*)?([^\s:]+)/);
    if (match) events.push(unquote(match[1]));
  }
  return events;
}

const unquoteYaml = value => value.trim().replace(/^['"]|['"]$/g, '');

function parseFlowMapEntries(flowText) {
  const inner = flowText.trim();
  if (!inner.startsWith('{') || !inner.endsWith('}')) return [];
  const body = inner.slice(1, -1);
  const parts = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && body[i - 1] !== '\\') inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
      else if (ch === ',' && depth === 0) {
        parts.push(body.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(body.slice(start));
  const entries = [];
  for (const part of parts) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const key = unquoteYaml(part.slice(0, colon));
    const value = part.slice(colon + 1).trim();
    if (key) entries.push([key, value]);
  }
  return entries;
}

function collectBalancedFlow(firstChunk, restLines, openChar, closeChar) {
  const chunks = [firstChunk];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  const scan = chunk => {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle && chunk[i - 1] !== '\\') inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (ch === openChar) depth++;
        else if (ch === closeChar) depth--;
      }
    }
  };
  scan(firstChunk);
  for (const line of restLines) {
    if (depth <= 0) break;
    chunks.push(line);
    scan(line);
  }
  return chunks.join(' ').trim();
}

function parseFlowListOrScalar(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.lastIndexOf(']');
    const inner = end === -1 ? trimmed.slice(1) : trimmed.slice(1, end);
    return inner.split(',').map(unquoteYaml).filter(Boolean);
  }
  return [unquoteYaml(trimmed)];
}

function extractTypesFromFlowMap(flowMapText) {
  const entry = parseFlowMapEntries(flowMapText).find(([key]) => key === 'types');
  if (!entry) return null;
  return parseFlowListOrScalar(entry[1]);
}

/**
 * Lists the `types:` configured for a trigger event under `on:`, or `null` when the event is absent
 * or has no `types:` filter (meaning GitHub subscribes to every activity type).
 */
export function workflowEventTypes(text = '', eventName = '') {
  if (!eventName) return null;
  const lines = stripYamlComments(text).split(/\r?\n/);
  const idx = lines.findIndex(line => ON_KEY.test(line));
  if (idx === -1) return null;
  const inline = lines[idx].replace(ON_KEY, '').trim();
  if (inline) {
    if (!inline.startsWith('{')) return null;
    const flowOn = collectBalancedFlow(inline, lines.slice(idx + 1), '{', '}');
    const eventEntry = parseFlowMapEntries(flowOn).find(([key]) => key === eventName);
    if (!eventEntry || !eventEntry[1].startsWith('{')) return null;
    return extractTypesFromFlowMap(eventEntry[1]);
  }

  let eventIndent = null;
  let isList = null;
  for (let i = idx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const lead = line.search(/\S/);
    const trimmed = line.trim();
    const item = trimmed.startsWith('-');
    if (lead === 0 && !item) break;
    eventIndent ??= lead;
    isList ??= item;
    if (isList) return null;
    if (lead !== eventIndent || item) continue;

    const match = trimmed.match(/^(['"]?)([^\s:'"]+)\1\s*:(.*)$/);
    if (!match || match[2] !== eventName) continue;

    const rest = match[3].trim();
    if (rest) {
      if (!rest.startsWith('{')) return null;
      const flowEvent = collectBalancedFlow(rest, lines.slice(i + 1), '{', '}');
      return extractTypesFromFlowMap(flowEvent);
    }

    let childIndent = null;
    for (let j = i + 1; j < lines.length; j++) {
      const child = lines[j];
      if (!child.trim()) continue;
      const childLead = child.search(/\S/);
      if (childLead <= eventIndent) break;
      childIndent ??= childLead;
      if (childLead !== childIndent) continue;

      const typeMatch = child.trim().match(/^['"]?types['"]?\s*:(.*)$/);
      if (!typeMatch) continue;
      const val = typeMatch[1].trim();
      if (val) {
        if (val.startsWith('[')) {
          const flowList = collectBalancedFlow(val, lines.slice(j + 1), '[', ']');
          return parseFlowListOrScalar(flowList);
        }
        return parseFlowListOrScalar(val);
      }
      const items = [];
      for (let k = j + 1; k < lines.length; k++) {
        const entryLine = lines[k];
        if (!entryLine.trim()) continue;
        const entryLead = entryLine.search(/\S/);
        const entryTrimmed = entryLine.trim();
        if (entryLead < childIndent) break;
        if (entryLead === childIndent && !entryTrimmed.startsWith('-')) break;
        if (!entryTrimmed.startsWith('-')) break;
        const itemVal = unquoteYaml(entryTrimmed.replace(/^-\s*/, ''));
        if (itemVal) items.push(itemVal);
      }
      return items;
    }
    return null;
  }
  return null;
}

const REPO_PATTERN = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

/** True when a policy's `workflow_path` condition applies to the workflow file (empty include means every workflow). */
export function policyCoversWorkflow(policy, rel) {
  const condition = policy?.conditions?.workflow_path;
  if (!condition) return true;
  const matches = glob => glob === '~ALL' || path.posix.matchesGlob(rel, String(glob));
  const exclude = Array.isArray(condition.exclude) ? condition.exclude : [];
  const include = Array.isArray(condition.include) ? condition.include : [];
  if (exclude.some(matches)) return false;
  return include.length === 0 || include.some(matches);
}

function ghFailure(error) {
  if (error?.code === 'ENOENT') return '`gh` is not installed';
  if (error?.code === 'ETIMEDOUT') return '`gh api` timed out';
  const stderr = String(error?.stderr ?? '');
  const http = stderr.match(/HTTP (\d{3})/);
  if (http) return `GitHub answered HTTP ${http[1]}`;
  if (/auth login|not logged/i.test(stderr)) return '`gh` is not signed in';
  return '`gh api` failed';
}

/**
 * Public repositories block `pull_request_target` unless an Actions policy allows it; a blocked run ends in
 * `startup_failure` with no logs. `gh` answers API paths whose `{owner}/{repo}` it fills in. Never reports a
 * pass it could not verify.
 */
export function checkEventPolicy({ workflow, gh }) {
  const name = 'event-policy';
  const events = workflowEvents(workflow?.text);
  if (!events.includes('pull_request_target')) return null;
  const see = `See ${EVENT_POLICY_DOCS}`;
  let meta;
  try {
    meta = gh('repos/{owner}/{repo}');
  } catch (error) {
    return {
      name,
      status: 'warn',
      detail: `could not read the repository (${ghFailure(error)}; pass --repo owner/name), so whether GitHub blocks pull_request_target is unknown. ${see}`,
    };
  }
  const repo = meta?.full_name ?? 'the repository';
  if (meta?.visibility !== 'public') {
    return meta?.visibility
      ? { name, status: 'ok', detail: `${repo} is ${meta.visibility}; GitHub blocks pull_request_target by default only in public repositories.` }
      : { name, status: 'warn', detail: `could not determine the visibility of ${repo}, so whether GitHub blocks pull_request_target is unknown. ${see}` };
  }

  const problems = [];
  const allowedBy = [];
  // JSON quoting keeps API-supplied names on one line, without terminal escapes.
  const label = policy => JSON.stringify(String(policy.name ?? policy.id));
  let list = null;
  try {
    list = gh('repos/{owner}/{repo}/actions/policies?per_page=100');
  } catch (error) {
    problems.push(
      `could not read the Actions policies of ${repo} (${ghFailure(error)}; reading them needs admin access), so whether pull_request_target is allowed is unknown`
    );
  }
  if (list && !Array.isArray(list.policies)) {
    problems.push(`unexpected Actions policies response from ${repo}, so whether pull_request_target is allowed is unknown`);
  } else if (list) {
    if (list.total_count > list.policies.length) {
      problems.push(`read ${list.policies.length} of ${list.total_count} Actions policies, so whether another one restricts ${workflow.rel} is unknown`);
    }
    const unreadable = [];
    for (const summary of list.policies.filter(p => p?.enforcement === 'active')) {
      let policy = summary;
      // The list endpoint leaves out `rules`.
      if (!Array.isArray(policy.rules)) {
        try {
          policy = gh(`repos/{owner}/{repo}/actions/policies/${encodeURIComponent(String(summary.id))}`);
        } catch (error) {
          unreadable.push(`${label(summary)} (${ghFailure(error)})`);
          continue;
        }
        if (!policy || typeof policy !== 'object') {
          unreadable.push(`${label(summary)} (unexpected response)`);
          continue;
        }
      }
      if (!policyCoversWorkflow(policy, workflow.rel)) continue;
      const allowLists = (Array.isArray(policy.rules) ? policy.rules : [])
        .filter(rule => rule?.type === 'restrict_action_events')
        .map(rule => rule.parameters?.allowed_events)
        .filter(Array.isArray);
      if (!allowLists.length) continue;
      if (allowLists.every(allowed => allowed.includes('pull_request_target'))) allowedBy.push(label(policy));
      const missing = events.filter(event => allowLists.some(allowed => !allowed.includes(event)));
      if (missing.length) {
        problems.push(
          `policy ${label(policy)} does not list ${missing.map(event => `\`${event}\``).join(', ')}, so those runs of ${workflow.rel} are blocked too (it must list every event the workflow uses)`
        );
      }
    }
    if (unreadable.length) problems.push(`could not read policy ${unreadable.join(', ')}`);
    else if (!allowedBy.length) {
      problems.push(`${repo} is public and no active Actions policy allows pull_request_target for ${workflow.rel}, so GitHub blocks pull request reviews`);
    }
  }

  let runsNote = '';
  try {
    const file = encodeURIComponent(path.posix.basename(workflow.rel));
    const runs = gh(`repos/{owner}/{repo}/actions/workflows/${file}/runs?event=pull_request_target&per_page=20`)?.workflow_runs ?? [];
    const latest = runs.find(run => run?.status === 'completed');
    if (latest?.conclusion === 'startup_failure') {
      const when = `latest pull_request_target run (${String(latest.created_at ?? '').slice(0, 10)}) ended in startup_failure`;
      // Once a policy allows the event, only a new run shows whether the old failure was the block.
      if (problems.length) problems.push(`the ${when}, which may mean GitHub blocked it`);
      else runsNote = ` The ${when}; if GitHub blocked it, edit the pull request description to start a new run.`;
    }
  } catch (error) {
    // 404 means the workflow is not on the default branch yet, so there are no runs to read.
    if (!/HTTP 404/.test(String(error?.stderr ?? ''))) runsNote = ` Recent runs not checked (${ghFailure(error)}).`;
  }

  if (problems.length) return { name, status: 'warn', detail: `${problems.join('; ')}.${runsNote} ${see}` };
  return {
    name,
    status: 'ok',
    detail: `${repo} is public and policy ${allowedBy.join(', ')} allows pull_request_target for ${workflow.rel}.${runsNote} Organization policies were not checked.`,
  };
}

/**
 * Runs deterministic diagnostics for a repository and local environment without reading or printing secrets.
 */
export function diagnoseRepo({
  dir = '.',
  configFile = null,
  env = process.env,
  nodeVersion = process.versions.node,
  execImpl = defaultExec,
  repo = null,
  offline = false,
} = {}) {
  const checks = [];
  const runExec = (bin, args, opts = {}) => execImpl(bin, args, { env, ...opts });

  // 1. Node.js version against package.json engines floor.
  const floor = pkg.engines?.node ?? '>=26.13.1';
  const nodeOk = semverGte(nodeVersion, floor);
  checks.push({
    name: 'node',
    status: nodeOk ? 'ok' : 'fail',
    detail: nodeOk
      ? `v${nodeVersion} satisfies ${floor}`
      : `v${nodeVersion} does not satisfy required ${floor}`,
  });

  // Validate target directory upfront so nonexistent or non-directory paths fail cleanly.
  const targetDir = path.resolve(dir);
  let resolvedDir = null;
  try {
    if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
      checks.push({ name: 'dir', status: 'fail', detail: `not a directory: ${dir}` });
    } else {
      resolvedDir = realpathSync(targetDir);
    }
  } catch (error) {
    checks.push({ name: 'dir', status: 'fail', detail: `cannot inspect directory "${dir}": ${error.message}` });
  }
  if (!resolvedDir) {
    return { version: pkg.version, ok: false, checks };
  }

  // 2. Git repository detection.
  let repoRoot = resolvedDir;
  const gitCheck = probeBinary('git', ['rev-parse', '--show-toplevel'], (bin, args) =>
    runExec(bin, args, { cwd: resolvedDir })
  );
  if (gitCheck.ok && gitCheck.output) {
    try {
      repoRoot = realpathSync(gitCheck.output);
    } catch {
      repoRoot = gitCheck.output;
    }
    checks.push({ name: 'git', status: 'ok', detail: `repository root ${repoRoot}` });
  } else {
    checks.push({
      name: 'git',
      status: 'warn',
      detail: 'not inside a git repository (`centinela review` requires git).',
    });
  }

  // 3. Centinela config validation.
  let config = resolveConfig({});
  const explicitConfig = configFile !== null && configFile !== undefined;
  if (explicitConfig && String(configFile).trim() === '') {
    checks.push({ name: 'config', status: 'fail', detail: 'config file path is empty' });
  } else {
    const targetConfig = explicitConfig
      ? path.resolve(configFile)
      : path.join(repoRoot, '.github/centinela.json');
    try {
      if (existsSync(targetConfig) && statSync(targetConfig).isFile()) {
        const configWarnings = [];
        config = parseConfig(readFileSync(targetConfig, 'utf8'), {
          warn: msg => configWarnings.push(msg),
        });
        const relCfg = path.relative(repoRoot, targetConfig) || path.basename(targetConfig);
        checks.push({
          name: 'config',
          status: 'ok',
          detail: `${relCfg} valid (mode=${config.mode}, ai.provider=${config.ai.provider}, ai.profile=${config.ai.profile}, astGrep=${config.rules.astGrep?.length ?? 0})`,
        });
        for (const msg of configWarnings) {
          checks.push({ name: 'config-regex', status: 'warn', detail: msg });
        }
      } else if (explicitConfig) {
        checks.push({ name: 'config', status: 'fail', detail: `config file not found: ${configFile}` });
      } else {
        checks.push({
          name: 'config',
          status: 'warn',
          detail: 'No .github/centinela.json found (using built-in defaults).',
        });
      }
    } catch (error) {
      checks.push({ name: 'config', status: 'fail', detail: error.message });
    }
  }

  // 4. AI provider resolution (never echoes secret values).
  const badEnv = invalidProviderSetting(env);
  const resolvedProvider = resolveProvider(env, config);
  if (badEnv && (!config.ai?.provider || config.ai.provider === 'auto')) {
    checks.push({
      name: 'ai-provider',
      status: 'fail',
      detail: `invalid CENTINELA_AI_PROVIDER "${badEnv}" (expected auto, anthropic, openai, gemini, or github-models)`,
    });
  } else if (resolvedProvider) {
    checks.push({
      name: 'ai-provider',
      status: 'ok',
      detail: `active provider: ${resolvedProvider}`,
    });
  } else if (config.ai?.autoReview === 'off') {
    checks.push({
      name: 'ai-provider',
      status: 'ok',
      detail: 'AI auto-review is off (deterministic checks only).',
    });
  } else {
    checks.push({
      name: 'ai-provider',
      status: 'warn',
      detail: 'no local BYOK credentials in env (set ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, or GITHUB_MODELS_TOKEN for `centinela review --ai`; CI uses GitHub secrets).',
    });
  }

  // 5. Optional local `typos` binary.
  const typosBin = env.TYPOS_BIN || 'typos';
  const typosProbe = probeBinary(typosBin, ['--version'], runExec);
  if (typosProbe.ok) {
    checks.push({ name: 'typos', status: 'ok', detail: typosProbe.output || typosBin });
  } else if (env.TYPOS_BIN) {
    checks.push({
      name: 'typos',
      status: config.language?.typos === false ? 'warn' : 'fail',
      detail: `TYPOS_BIN "${env.TYPOS_BIN}" could not be executed.`,
    });
  } else {
    checks.push({
      name: 'typos',
      status: config.language?.typos === false ? 'ok' : 'warn',
      detail:
        config.language?.typos === false
          ? 'disabled in config'
          : `binary "${typosBin}" not found on PATH (local typo checks will be skipped).`,
    });
  }

  // 6. Optional local `ast-grep` binary (guarding against Linux shadow-utils `/usr/bin/sg`).
  const astNeeded = (config.rules?.astGrep?.length ?? 0) > 0;
  const astBin = env.AST_GREP_BIN || 'ast-grep';
  const astProbe = probeBinary(astBin, ['--version'], runExec);
  if (astProbe.ok && /ast-grep/i.test(astProbe.output)) {
    checks.push({ name: 'ast-grep', status: 'ok', detail: astProbe.output });
  } else if (!env.AST_GREP_BIN) {
    const sgProbe = probeBinary('sg', ['--version'], runExec);
    if (sgProbe.ok && /ast-grep/i.test(sgProbe.output)) {
      checks.push({ name: 'ast-grep', status: 'ok', detail: sgProbe.output });
    } else {
      checks.push({
        name: 'ast-grep',
        status: astNeeded ? 'warn' : 'ok',
        detail: astNeeded
          ? 'ast-grep not found on PATH (rules.astGrep configured; install ast-grep or set AST_GREP_BIN).'
          : 'not installed (optional; no rules.astGrep configured).',
      });
    }
  } else {
    checks.push({
      name: 'ast-grep',
      status: astNeeded ? 'fail' : 'warn',
      detail: astProbe.ok
        ? `AST_GREP_BIN "${env.AST_GREP_BIN}" did not identify as ast-grep.`
        : `AST_GREP_BIN "${env.AST_GREP_BIN}" could not be executed.`,
    });
  }

  // 7. Workflow alignment check.
  const { check: workflowCheck, workflow } = checkWorkflowFile({ root: repoRoot, config });
  checks.push(workflowCheck);

  // 8. Event policy for pull_request_target: read-only `gh api` calls, with the repository from the git remotes or --repo.
  if (workflow && !offline) {
    const ghEnv = repo ? { ...env, GH_REPO: repo } : env;
    const gh = apiPath => JSON.parse(runExec('gh', ['api', apiPath], { cwd: repoRoot, env: ghEnv, timeout: GH_TIMEOUT_MS }));
    const policyCheck = checkEventPolicy({ workflow, gh });
    if (policyCheck) checks.push(policyCheck);
  }

  const ok = checks.every(c => c.status !== 'fail');
  return { version: pkg.version, ok, checks };
}

export function formatDoctorReport(report, asJson = false) {
  if (asJson) return JSON.stringify(report, null, 2);
  const icons = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL' };
  const lines = [`centinela doctor v${report.version}`];
  for (const c of report.checks) {
    lines.push(`[${icons[c.status] ?? c.status}] ${c.name}: ${c.detail}`);
  }
  const fails = report.checks.filter(c => c.status === 'fail').length;
  const warns = report.checks.filter(c => c.status === 'warn').length;
  lines.push(
    '',
    fails
      ? `Result: ${fails} failure(s), ${warns} warning(s).`
      : warns
        ? `Result: ready with ${warns} warning(s).`
        : 'Result: all checks passed.'
  );
  return lines.join('\n');
}

export function runDoctorCli(argv = process.argv.slice(2), log = console.log, extra = {}) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: DOCTOR_CLI_OPTIONS,
    }));
  } catch (error) {
    throw new Error(`centinela doctor: ${error.message}`);
  }
  if (values.help) {
    log(DOCTOR_USAGE);
    return 0;
  }
  if (values.repo !== undefined && !REPO_PATTERN.test(values.repo)) {
    throw new Error(`centinela doctor: invalid --repo "${values.repo}" (expected owner/name)`);
  }
  const report = diagnoseRepo({
    dir: values.dir || '.',
    configFile: values.config ?? null,
    repo: values.repo ?? null,
    offline: Boolean(values.offline),
    ...extra,
  });
  log(formatDoctorReport(report, Boolean(values.json)));
  return report.ok ? 0 : 1;
}

if (isDirectExecution(import.meta.url)) {
  try {
    process.exit(runDoctorCli());
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
