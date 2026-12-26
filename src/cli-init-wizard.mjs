/**
 * Interactive guided setup wizard for `centinela init` on a TTY.
 * Uses only Node.js built-ins (`node:readline/promises`, `node:fs`, `node:path`).
 */
import { existsSync, lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { EVENT_POLICY_DOCS } from './cli-doctor.mjs';
import { resolveConfig } from './lib/config.mjs';
import { PACKS } from './lib/packs.mjs';

export const EVENT_POLICY_WARNING = `Public repositories: GitHub blocks pull_request_target unless an Actions policy allows it (Settings > Actions > Policies). Run \`centinela doctor\` after pushing the workflow. See ${EVENT_POLICY_DOCS}`;

const KNOWN_PACK_IDS = Object.keys(PACKS);

const MODE_CHOICES = [
  { key: '1', value: 'external', label: 'external  - outside contributors / OSS (default)' },
  { key: '2', value: 'team', label: 'team      - private/internal team (uses pull_request)' },
  { key: '3', value: 'all', label: 'all       - both external and team contributors' },
];

const PROVIDER_CHOICES = [
  { key: '1', value: 'none', label: 'none       - deterministic-only ($0, no API key) (default)' },
  { key: '2', value: 'anthropic', label: 'anthropic  - Anthropic BYOK (ANTHROPIC_API_KEY)' },
  { key: '3', value: 'openai', label: 'openai     - OpenAI / OpenRouter BYOK (OPENAI_API_KEY)' },
  { key: '4', value: 'gemini', label: 'gemini     - Gemini BYOK (GEMINI_API_KEY)' },
  { key: '5', value: 'wif', label: 'wif        - Anthropic Workload Identity Federation (secretless)' },
];

const LANGUAGE_CHOICES = [
  { key: '1', value: 'auto', label: 'auto  - match each PR/issue author (default)' },
  { key: '2', value: 'en', label: 'en    - English' },
  { key: '3', value: 'es', label: 'es    - Spanish' },
];

const FORMALITY_CHOICES = [
  { key: '1', value: 'usted', label: 'usted  - formal (default)' },
  { key: '2', value: 'tu', label: 'tu     - informal' },
];

/** Returns true when running in CI (excluding explicit CI=false / CI=0). */
export function isCiEnv(env = process.env) {
  if (!env) return false;
  if (String(env.GITHUB_ACTIONS ?? '').trim().toLowerCase() === 'true') return true;
  const ci = String(env.CI ?? '').trim().toLowerCase();
  return Boolean(ci && ci !== '0' && ci !== 'false');
}

/** Launches the interactive wizard only when invoked with no flags on a non-CI TTY. */
export function shouldRunInitWizard(argv = [], io = {}) {
  if (!Array.isArray(argv) || argv.length > 0) return false;
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const env = io.env ?? process.env;
  if (isCiEnv(env)) return false;
  return Boolean(input?.isTTY && output?.isTTY);
}

function formatShellArg(value) {
  return /^[A-Za-z0-9_./:@-]+$/.test(value)
    ? value
    : JSON.stringify(value).replace(/[$`]/g, '\\$&');
}

function pathEntryExists(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
}

/** Formats tailored post-write setup commands for the chosen provider, mode, and directory. */
export function formatNextSteps({ provider = 'none', mode = 'external', dir, cwd = process.cwd() } = {}) {
  const resolvedCwd = path.resolve(cwd);
  const resolvedDir = dir ? path.resolve(resolvedCwd, dir) : resolvedCwd;
  const relDir = path.relative(resolvedCwd, resolvedDir);
  const doctorCmd =
    relDir && relDir !== '.' ? `centinela doctor --dir ${formatShellArg(relDir)}` : 'centinela doctor';

  const lines = ['Next steps:'];
  let step = 1;

  if (provider === 'anthropic') {
    lines.push(`${step++}. Set your Anthropic API key secret:`);
    lines.push('     gh secret set ANTHROPIC_API_KEY');
  } else if (provider === 'openai') {
    lines.push(`${step++}. Set your OpenAI (or OpenRouter) credentials:`);
    lines.push('     gh secret set OPENAI_API_KEY');
    lines.push('     # Optional, for OpenRouter or another OpenAI-compatible endpoint:');
    lines.push('     gh variable set OPENAI_BASE_URL --body https://openrouter.ai/api/v1');
  } else if (provider === 'gemini') {
    lines.push(`${step++}. Set your Gemini API key secret:`);
    lines.push('     gh secret set GEMINI_API_KEY');
  } else if (provider === 'wif') {
    lines.push(`${step++}. Set your Anthropic Workload Identity Federation variables:`);
    lines.push('     gh variable set ANTHROPIC_FEDERATION_RULE_ID --body fdrl_...');
    lines.push('     gh variable set ANTHROPIC_ORGANIZATION_ID --body <organization-id>');
    lines.push('     gh variable set ANTHROPIC_SERVICE_ACCOUNT_ID --body svac_...');
    lines.push('     gh variable set ANTHROPIC_WORKSPACE_ID --body wrkspc_...');
  } else if (provider === 'auto') {
    lines.push(`${step++}. Set an AI provider API key secret (e.g. Anthropic):`);
    lines.push('     gh secret set ANTHROPIC_API_KEY');
  }

  lines.push(`${step++}. Commit and push .github/centinela.json and .github/workflows/centinela.yml.`);
  lines.push(`${step++}. Verify your setup:`);
  lines.push(`     ${doctorCmd}`);

  if (mode !== 'team') {
    lines.push('');
    lines.push(EVENT_POLICY_WARNING);
  }
  return lines.join('\n');
}

function makeAbortError() {
  return Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' });
}

function isAbortError(error) {
  return Boolean(
    error &&
      (error.code === 'ABORT_ERR' ||
        error.code === 'ERR_USE_AFTER_CLOSE' ||
        error.name === 'AbortError')
  );
}

function createLineAsker(input, output) {
  // Enable terminal mode only on real TTYs so mock PassThrough streams stay line-oriented.
  const hasRealTty = Boolean(
    input?.isTTY && output?.isTTY && typeof input?.setRawMode === 'function'
  );
  const rl = createInterface({ input, output, terminal: hasRealTty });
  const iter = rl[Symbol.asyncIterator]();
  let closed = false;
  let aborted = false;

  rl.once('close', () => {
    closed = true;
  });
  rl.once('SIGINT', () => {
    aborted = true;
    if (hasRealTty) output.write('\n');
    rl.close();
  });

  return {
    async ask(prompt) {
      if (aborted) throw makeAbortError();
      if (hasRealTty && !closed) {
        rl.setPrompt(prompt);
        rl.prompt();
      } else {
        output?.write?.(prompt);
      }
      const { value, done } = await iter.next();
      if (done || aborted) throw makeAbortError();
      return value;
    },
    close() {
      rl.close();
      if (hasRealTty && input.isRaw) {
        try {
          input.setRawMode(false);
        } catch {
          // Stream may already be closed or destroyed.
        }
      }
    },
  };
}

async function askDirectory(asker, cwd, log) {
  while (true) {
    const raw = (await asker.ask('Repository directory [.]: ')).trim();
    const target = path.resolve(cwd, raw || '.');
    if (!existsSync(target)) {
      log(`Directory not found: ${raw || '.'}`);
      continue;
    }
    try {
      if (!statSync(target).isDirectory()) {
        log(`Not a directory: ${raw || '.'}`);
        continue;
      }
    } catch {
      log(`Cannot access directory: ${raw || '.'}`);
      continue;
    }
    return target;
  }
}

async function askStack(asker, log) {
  const knownSet = new Set(KNOWN_PACK_IDS);
  while (true) {
    const raw = (
      await asker.ask(
        `Stack packs (auto, none, or comma-separated: ${KNOWN_PACK_IDS.join(', ')}) [auto]: `
      )
    ).trim();
    if (!raw || raw.toLowerCase() === 'auto') return 'auto';
    if (raw.toLowerCase() === 'none') return [];
    const ids = [...new Set(raw.split(',').map(part => part.trim().toLowerCase()).filter(Boolean))];
    if (ids.length === 0) {
      log(`Enter "auto", "none", or comma-separated pack IDs: ${KNOWN_PACK_IDS.join(', ')}`);
      continue;
    }
    const unknown = ids.filter(id => !knownSet.has(id));
    if (unknown.length > 0) {
      log(`Unknown stack pack(s): ${unknown.join(', ')}. Valid: ${KNOWN_PACK_IDS.join(', ')}`);
      continue;
    }
    return ids;
  }
}

async function askChoice(asker, heading, promptLabel, choices, defaultValue, log) {
  log(`\n${heading}`);
  for (const choice of choices) log(`  ${choice.key}) ${choice.label}`);
  const defaultChoice = choices.find(c => c.value === defaultValue) ?? choices[0];

  while (true) {
    const raw = (await asker.ask(`${promptLabel} [${defaultChoice.key}]: `)).trim().toLowerCase();
    if (!raw) return defaultChoice.value;
    const match = choices.find(c => c.key === raw || c.value === raw);
    if (match) return match.value;
    const valid = choices.map(c => `${c.key}/${c.value}`).join(', ');
    log(`Invalid choice "${raw}". Enter one of: ${valid}`);
  }
}

async function askYesNo(asker, question, defaultValue, log) {
  const hint = defaultValue ? '[Y/n]' : '[y/N]';
  while (true) {
    const raw = (await asker.ask(`${question} ${hint}: `)).trim().toLowerCase();
    if (!raw) return defaultValue;
    if (raw === 'y' || raw === 'yes') return true;
    if (raw === 'n' || raw === 'no') return false;
    log('Please answer y or n.');
  }
}

/** Runs the interactive TTY setup wizard and writes files only after preview + confirmation. */
export async function runInitWizard({
  input = process.stdin,
  output = process.stdout,
  log = console.log,
  cwd = process.cwd(),
  detectRepoPacks,
  scaffoldForRepo,
  writeInitFiles,
} = {}) {
  const asker = createLineAsker(input, output);
  try {
    log('Centinela setup wizard (press Enter for defaults, Ctrl+C to cancel)\n');

    const dir = await askDirectory(asker, cwd, log);
    const detected = detectRepoPacks(dir);
    log(`Detected stack packs: ${detected.join(', ') || 'none'}`);
    const stack = await askStack(asker, log);

    const mode = await askChoice(asker, 'Review mode:', 'Mode', MODE_CHOICES, 'external', log);
    const provider = await askChoice(
      asker,
      'AI review setup:',
      'AI setup',
      PROVIDER_CHOICES,
      'none',
      log
    );
    const language = await askChoice(
      asker,
      'Comment language:',
      'Language',
      LANGUAGE_CHOICES,
      'auto',
      log
    );
    const formality =
      language === 'en'
        ? null
        : await askChoice(
            asker,
            'Spanish formality:',
            'Formality',
            FORMALITY_CHOICES,
            'usted',
            log
          );

    log('');
    const schedule = await askYesNo(
      asker,
      'Enable daily lifecycle schedule (stale reminders & backfill)?',
      false,
      log
    );

    const plan = scaffoldForRepo({
      dir,
      stack,
      mode,
      provider,
      output: language === 'auto' ? null : language,
      formality: formality === 'usted' ? null : formality,
      schedule,
    });

    log('\n--- .github/centinela.json ---\n' + JSON.stringify(plan.config, null, 2));
    log('\n--- .github/workflows/centinela.yml ---\n' + plan.workflow);
    if (/^\s+pull_request_target:/m.test(plan.workflow)) {
      log(`\n${EVENT_POLICY_WARNING}`);
    }

    const existing = [
      '.github/centinela.json',
      '.github/workflows/centinela.yml',
    ].filter(rel => pathEntryExists(path.join(dir, rel)));

    let confirmWrite;
    if (existing.length > 0) {
      log(`\nWarning: will overwrite existing file(s): ${existing.join(', ')}`);
      confirmWrite = await askYesNo(asker, 'Overwrite existing files?', false, log);
    } else {
      log('');
      confirmWrite = await askYesNo(
        asker,
        'Write .github/centinela.json and .github/workflows/centinela.yml?',
        true,
        log
      );
    }

    if (!confirmWrite) {
      log('Aborted. No files were written.');
      return { ...plan, written: false, aborted: false };
    }

    resolveConfig(plan.config);
    writeInitFiles(dir, plan);
    const displayedPacks = Array.isArray(plan.config.stack) ? plan.config.stack : plan.packs;
    log(
      `Wrote .github/centinela.json and .github/workflows/centinela.yml (${displayedPacks.join(', ') || 'generic'})`
    );
    log(`\n${formatNextSteps({ provider, mode, dir, cwd })}`);
    return { ...plan, written: true, aborted: false };
  } catch (error) {
    if (isAbortError(error)) {
      log('Aborted. No files were written.');
      return { written: false, aborted: true };
    }
    throw error;
  } finally {
    asker.close();
  }
}
