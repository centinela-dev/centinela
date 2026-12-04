#!/usr/bin/env node
/**
 * Local environment and repository diagnostics CLI:
 *   centinela doctor [--dir .] [--config <path>] [--json]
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
  centinela doctor [--dir .] [--config <path>] [--json]`;

const DOCTOR_CLI_OPTIONS = {
  dir: { type: 'string' },
  config: { type: 'string' },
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
      return { name: 'workflow', status: 'fail', detail: `could not inspect ${name}: ${error.message}` };
    }
  }
  if (!wfPath) {
    return {
      name: 'workflow',
      status: 'warn',
      detail: 'No .github/workflows/centinela.yml found (run `centinela init --write` to scaffold one).',
    };
  }
  let rawText;
  try {
    rawText = readFileSync(wfPath, 'utf8');
  } catch (error) {
    return { name: 'workflow', status: 'fail', detail: `could not read workflow: ${error.message}` };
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
  if (errors.length) {
    return { name: 'workflow', status: 'fail', detail: `${rel}: ${[...errors, ...warnings].join('; ')}` };
  }
  if (warnings.length) {
    return { name: 'workflow', status: 'warn', detail: `${rel}: ${warnings.join('; ')}` };
  }
  return { name: 'workflow', status: 'ok', detail: `${rel} looks aligned with config.` };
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
        config = parseConfig(readFileSync(targetConfig, 'utf8'));
        const relCfg = path.relative(repoRoot, targetConfig) || path.basename(targetConfig);
        checks.push({
          name: 'config',
          status: 'ok',
          detail: `${relCfg} valid (mode=${config.mode}, ai.provider=${config.ai.provider}, ai.profile=${config.ai.profile}, astGrep=${config.rules.astGrep?.length ?? 0})`,
        });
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
  checks.push(checkWorkflowFile({ root: repoRoot, config }));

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
  const report = diagnoseRepo({
    dir: values.dir || '.',
    configFile: values.config ?? null,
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
