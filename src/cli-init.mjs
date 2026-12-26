#!/usr/bin/env node
/**
 * Onboarding CLI for adopting Centinela across repositories:
 *   centinela init [--dir .] [--mode external|team|all] [--provider auto|anthropic|openai|gemini|github-models|wif|none]
 *                  [--formality usted|tu] [--output auto|en|es] [--maintainer login] [--shared owner/centinela-memory@main]
 *                  [--extends owner/repo/base.json@main] [--schedule] [--write]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { EVENT_POLICY_DOCS } from './cli-doctor.mjs';
import { resolveConfig } from './lib/config.mjs';
import { detectPacks } from './lib/packs.mjs';

export const EVENT_POLICY_WARNING = `Public repositories: GitHub blocks pull_request_target unless an Actions policy allows it (Settings > Actions > Policies). Run \`centinela doctor\` after pushing the workflow. See ${EVENT_POLICY_DOCS}`;

export const SCHEMA_URL =
  'https://raw.githubusercontent.com/centinela-dev/centinela/v1/schema/centinela.schema.json';

const INIT_USAGE = `Usage:
  centinela init [--dir .] [--mode external|team|all] [--provider auto|anthropic|openai|gemini|github-models|wif|none]
                 [--formality usted|tu] [--output auto|en|es] [--maintainer <login>]
                 [--shared <owner/repo@ref>] [--extends <owner/repo/path.json@ref>] [--schedule] [--single-job] [--write]`;

const INIT_CLI_OPTIONS = {
  dir: { type: 'string' },
  mode: { type: 'string' },
  provider: { type: 'string' },
  formality: { type: 'string' },
  output: { type: 'string' },
  maintainer: { type: 'string' },
  shared: { type: 'string' },
  extends: { type: 'string' },
  schedule: { type: 'boolean', default: false },
  'single-job': { type: 'boolean', default: false },
  write: { type: 'boolean', default: false },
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

const VALID_MODES = new Set(['external', 'team', 'all']);
const VALID_PROVIDERS = new Set(['auto', 'anthropic', 'openai', 'gemini', 'github-models', 'wif', 'none']);
const VALID_FORMALITIES = new Set(['usted', 'tu']);
const VALID_OUTPUTS = new Set(['auto', 'en', 'es']);

function walkShallow(root, maxDepth = 3, prefix = '') {
  const out = [];
  if (maxDepth < 0 || !existsSync(root)) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    if (['node_modules', 'dist', 'build', '.git', 'vendor', 'target'].includes(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkShallow(path.join(root, entry.name), maxDepth - 1, rel));
    else out.push(rel);
  }
  return out;
}

const MARKDOWN_RULE_DETECTORS = [
  {
    match: /\.default\(\s*null\s*\)/i,
    rule: {
      id: 'drizzle-null-default',
      severity: 'blocking',
      paths: ['**/db/**'],
      pattern: '\\.default\\(null\\)',
      message: 'Avoid `.default(null)` on JSON text columns; omit the default.',
    },
  },
  {
    match: /\btenantId\b/i,
    rule: {
      id: 'tenant-scope',
      severity: 'suggestion',
      paths: ['**/routers/**', '**/application/**'],
      message: 'Confirm every query scopes by `tenantId`.',
    },
  },
  {
    match: /\b(console\.log|no console\.log)\b/i,
    rule: {
      id: 'no-console-log',
      severity: 'suggestion',
      paths: ['src/**', 'apps/*/src/**', 'packages/*/src/**'],
      pattern: '\\bconsole\\.log\\s*\\(',
      message: 'Use the structured logger instead of `console.log`.',
    },
  },
];

/** Extracts deterministic `rules.custom` suggestions from AGENTS.md / CLAUDE.md prose. */
export function suggestCustomRulesFromMarkdown(markdownText = '') {
  if (!markdownText) return [];
  const rules = [];
  for (const detector of MARKDOWN_RULE_DETECTORS) {
    if (detector.match.test(markdownText)) rules.push(detector.rule);
  }
  return rules;
}

// Mirrors the review job filter and concurrency of reusable-centinela.yml.
function buildWorkflow({ mode = 'external', provider = 'auto', schedule = false, singleJob = false } = {}) {
  const prEvent = mode === 'team' ? 'pull_request' : 'pull_request_target';
  const scheduleBlock = schedule
    ? `  schedule:\n    - cron: '23 9 * * *'\n`
    : '';
  const policyComment =
    prEvent === 'pull_request_target'
      ? `\n# Public repositories need an Actions policy that allows pull_request_target:\n# ${EVENT_POLICY_DOCS}\n`
      : '';
  const triggerBlock = `name: Centinela
${policyComment}
on:
  ${prEvent}:
    types: [opened, reopened, synchronize, edited, ready_for_review, labeled, unlabeled]
  issues:
    types: [opened, reopened, edited, labeled, unlabeled]
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]
  pull_request_review:
    types: [submitted]
${scheduleBlock}  workflow_dispatch:

permissions: {}`;

  if (provider === 'github-models') {
    const prCondition =
      mode === 'team'
        ? `(github.event_name == 'pull_request' &&\n      github.event.pull_request.head.repo.full_name == github.repository)`
        : `github.event_name == 'pull_request_target'`;
    const eventFilter = `      github.event_name == 'schedule' ||
      github.event_name == 'workflow_dispatch' ||
      (github.event_name == 'issue_comment' &&
      github.event.comment.user.type != 'Bot' &&
      (startsWith(github.event.comment.body, '/centinela') ||
      contains(github.event.comment.body, '@centinela'))) ||
      (github.event_name == 'pull_request_review_comment' &&
      github.event.comment.user.type != 'Bot') ||
      (github.event_name == 'pull_request_review' &&
      github.event.review.state == 'approved' &&
      github.event.review.user.type != 'Bot') ||
      ((${prCondition} ||
      github.event_name == 'issues') &&
      ((github.event.action != 'labeled' && github.event.action != 'unlabeled') ||
      contains(fromJSON('["triage", "triage: approved", "bug"]'), github.event.label.name) ||
      (github.event.action == 'labeled' &&
      contains(fromJSON('["centinela: ai-review", "centinela: triage", "centinela: learn"]'), github.event.label.name))))`;
    const cancelExpr = `"\${{ github.event_name != 'issue_comment' && github.event_name != 'pull_request_review_comment' && !contains(fromJSON('[\\"centinela: ai-review\\", \\"centinela: triage\\", \\"centinela: learn\\"]'), github.event.label.name) }}"`;
    if (singleJob) {
      return `${triggerBlock}

jobs:
  centinela:
    if: >-
${eventFilter}
    concurrency:
      group: centinela-\${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: ${cancelExpr}
    runs-on: ubuntu-latest
    timeout-minutes: 12
    permissions:
      contents: write
      issues: write
      pull-requests: write
      statuses: write
      checks: read
      id-token: write
      models: read
    steps:
      - uses: centinela-dev/centinela@v1
        with:
          cloud-url: \${{ vars.CENTINELA_CLOUD_URL }}
          ai-provider: github-models
          github-models-token: \${{ secrets.GITHUB_TOKEN }}
`;
    }
    return `${triggerBlock}

jobs:
  analyze:
    name: Centinela analyze
    if: >-
${eventFilter}
    concurrency:
      group: centinela-analyze-\${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: ${cancelExpr}
    runs-on: ubuntu-latest
    timeout-minutes: 12
    permissions:
      contents: read
      issues: read
      pull-requests: read
      statuses: read
      checks: read
      models: read
    steps:
      - uses: centinela-dev/centinela@v1
        with:
          mode: emit
          plan-file: \${{ runner.temp }}/centinela-plan.json
          ai-provider: github-models
          github-models-token: \${{ secrets.GITHUB_TOKEN }}
      - name: Upload action plan
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: centinela-plan-\${{ github.run_id }}-\${{ github.run_attempt }}
          path: \${{ runner.temp }}/centinela-plan.json
          if-no-files-found: error
          retention-days: 1

  apply:
    name: Centinela publish
    needs: analyze
    if: needs.analyze.result == 'success'
    concurrency:
      group: centinela-apply-\${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: false
      queue: max
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: write
      issues: write
      pull-requests: write
      statuses: write
      checks: read
      id-token: write
    steps:
      - name: Download action plan
        uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: centinela-plan-\${{ github.run_id }}-\${{ github.run_attempt }}
          path: \${{ runner.temp }}/centinela-plan
      - uses: centinela-dev/centinela@v1
        with:
          mode: apply
          plan-file: \${{ runner.temp }}/centinela-plan/centinela-plan.json
          cloud-url: \${{ vars.CENTINELA_CLOUD_URL }}
          allow-learning-prs: "\${{ github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && (!github.event.inputs.mode || github.event.inputs.mode == 'lifecycle' || github.event.inputs.mode == 'learn')) || (github.event_name == 'issue_comment' && startsWith(github.event.comment.body, '/centinela learn')) || (github.event.action == 'labeled' && github.event.label.name == 'centinela: learn') }}"
`;
  }

  // Keep id-token: write aligned with reusable-centinela.yml job permissions so Actions accepts callers.
  const withBlock = singleJob ? '' : `\n    with:\n      split-jobs: true`;
  return `${triggerBlock}

jobs:
  centinela:
    permissions:
      contents: write
      issues: write
      pull-requests: write
      statuses: write
      checks: read
      id-token: write
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1${withBlock}
    secrets:
      CENTINELA_APP_PRIVATE_KEY: \${{ secrets.CENTINELA_APP_PRIVATE_KEY }}
      ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
      OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
      GEMINI_API_KEY: \${{ secrets.GEMINI_API_KEY }}
`;
}

/** Generates a tailored `.github/centinela.json` and risk-appropriate reusable workflow stub for a repo. */
export function scaffoldForRepo({
  dir,
  mode = 'external',
  provider = 'auto',
  formality = null,
  output = null,
  maintainer = null,
  shared = null,
  extendsRef = null,
  schedule = false,
  singleJob = false,
}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`centinela init: invalid --mode "${mode}" (expected external, team, or all)`);
  }
  if (!VALID_PROVIDERS.has(provider)) {
    throw new Error(
      `centinela init: invalid --provider "${provider}" (expected auto, anthropic, openai, gemini, github-models, wif, or none)`
    );
  }
  if (formality && !VALID_FORMALITIES.has(formality)) {
    throw new Error(`centinela init: invalid --formality "${formality}" (expected usted or tu)`);
  }
  if (output && !VALID_OUTPUTS.has(output)) {
    throw new Error(`centinela init: invalid --output "${output}" (expected auto, en, or es)`);
  }

  const paths = walkShallow(dir, 3);
  const manifests = paths
    .filter(p => p === 'package.json' || p.endsWith('/package.json'))
    .slice(0, 10)
    .map(file => {
      try {
        return JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const packs = detectPacks({ paths, manifests });
  const ruleFiles = ['AGENTS.md', 'CLAUDE.md', '.github/triage/REVIEW.md', 'CONTRIBUTING.md'].filter(
    f => paths.includes(f)
  );
  const prose = ruleFiles
    .map(file => {
      try {
        return readFileSync(path.join(dir, file), 'utf8');
      } catch {
        return '';
      }
    })
    .join('\n');
  const suggestedCustom = suggestCustomRulesFromMarkdown(prose);
  const security = ['SECURITY.md', 'docs/SECURITY.md'].find(f => paths.includes(f)) ?? null;

  const aiConfig = {
    ...(provider === 'none'
      ? { autoReview: 'off' }
      : {
          ...(provider !== 'auto' && provider !== 'wif' ? { provider } : {}),
          autoReview: 'tiered',
        }),
    ...(ruleFiles.length ? { rules: ruleFiles } : {}),
  };

  const languageConfig = {
    ...(output ? { output } : {}),
    ...(formality ? { formality } : {}),
  };

  const config = {
    $schema: SCHEMA_URL,
    ...(extendsRef ? { extends: extendsRef } : {}),
    ...(mode !== 'external' ? { mode } : {}),
    ...(maintainer ? { maintainers: [maintainer] } : {}),
    stack: 'auto',
    ...(Object.keys(languageConfig).length ? { language: languageConfig } : {}),
    rules: {
      ui: true,
      comments: true,
      ...(suggestedCustom.length ? { custom: suggestedCustom } : {}),
    },
    ai: aiConfig,
    ...(shared ? { learnings: { shared, shareScope: 'public-only', weeklyPr: true } } : {}),
    ...(security ? { links: { security } } : {}),
  };

  try {
    resolveConfig(config);
  } catch (error) {
    throw new Error(`centinela init: ${error.message.replace(/^centinela: /, '')}`);
  }
  const workflow = buildWorkflow({ mode, provider, schedule, singleJob });
  return { packs, config, workflow };
}

export function runInitCli(argv = process.argv.slice(2), log = console.log) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: INIT_CLI_OPTIONS,
    }));
  } catch (error) {
    throw new Error(`centinela init: ${error.message}`);
  }
  if (values.help) {
    log(INIT_USAGE);
    return null;
  }
  const dir = path.resolve(values.dir || '.');
  const write = Boolean(values.write);
  const singleJob = Boolean(values['single-job']);
  const plan = scaffoldForRepo({
    dir,
    mode: values.mode || 'external',
    provider: values.provider || 'auto',
    formality: values.formality ?? null,
    output: values.output ?? null,
    maintainer: values.maintainer ?? null,
    shared: values.shared ?? null,
    extendsRef: values.extends ?? null,
    schedule: Boolean(values.schedule),
    singleJob,
  });
  const policyWarning = /^\s+pull_request_target:/m.test(plan.workflow) ? `\n${EVENT_POLICY_WARNING}` : null;
  const splitNotes = [];
  if (!singleJob) {
    splitNotes.push(
      'Split jobs (read-only analyze + write publish):',
      '- If publishing via a GitHub App, set the bot login variable: `gh variable set CENTINELA_BOT_LOGIN --body "<app-slug>[bot]"`',
      '- Organization repos with non-OWNER maintainers should list maintainer logins under `maintainers` in `.github/centinela.json`.'
    );
    if (values.extends || values.shared) {
      splitNotes.push(
        '- Note: private `extends` or `shared-memory-repo` targets cannot be read by the read-only `analyze` token; use `--single-job` (`split-jobs: false`) if those repos are private.'
      );
    }
  }
  if (!write) {
    log(`Detected stack packs: ${plan.packs.join(', ') || 'none'}`);
    log('\n--- .github/centinela.json ---\n' + JSON.stringify(plan.config, null, 2));
    log('\n--- .github/workflows/centinela.yml ---\n' + plan.workflow);
    if (policyWarning) log(policyWarning);
    if (splitNotes.length) log(`\n${splitNotes.join('\n')}`);
    log('Pass --write to write these files.');
  } else {
    mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
    writeFileSync(
      path.join(dir, '.github/centinela.json'),
      `${JSON.stringify(plan.config, null, 2)}\n`
    );
    writeFileSync(path.join(dir, '.github/workflows/centinela.yml'), plan.workflow);
    log(`Wrote .github/centinela.json and .github/workflows/centinela.yml (${plan.packs.join(', ') || 'generic'})`);
    if (policyWarning) log(policyWarning);
    if (splitNotes.length) log(`\n${splitNotes.join('\n')}`);
  }
  return plan;
}

if (isDirectExecution(import.meta.url)) {
  try {
    runInitCli();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
