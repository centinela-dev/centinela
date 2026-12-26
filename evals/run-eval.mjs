#!/usr/bin/env node
/**
 * Replay harness for Centinela's deterministic checks, hygiene detectors and issue triage against
 * real historical cases (precision, recall, false-positive rate).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askClaude, buildPrompt, createModel, validFindings, verifyFindings } from '../src/lib/ai.mjs';
import { checkIssue, checkPullRequest } from '../src/lib/checks.mjs';
import { merge, parseConfig, resolveConfig } from '../src/lib/config.mjs';
import { checkBranchState, checkCiFailures, checkMigrationCollisions, checkPrOverlap } from '../src/lib/hygiene.mjs';
import { applySuppressions, detectRegressionPulls, planLearningUpdates } from '../src/lib/learnings.mjs';
import { applyStack } from '../src/lib/packs.mjs';
import { AI_PROVIDERS, estimateCostUsd, resolveModelForProvider } from '../src/lib/providers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export function evaluateCase(entry) {
  const baseConfig = entry.config ? resolveConfig(entry.config) : parseConfig('');
  const { config, rules } = applyStack(baseConfig, {
    packs: entry.packs ?? [],
    paths: entry.basePaths ?? [],
  });

  let actual = [];
  if (entry.kind === 'regression-learn') {
    const detected =
      config.learnings?.harvestRegressions === false
        ? []
        : detectRegressionPulls(entry.pulls ?? [], {
            repo: entry.repo ?? 'owner/repo',
            now: Date.parse(entry.now ?? '2026-12-04T00:00:00Z'),
            lookbackDays: config.learnings?.regressionLookbackDays ?? 30,
          });
    const regressions = detected.map(r => ({
      kind: r.kind,
      reason: r.reason,
      mergedAt: r.mergedAt,
      revertedCommit: r.revertedCommit,
      fixPr: { number: r.pr, title: r.title, body: '', files: [], diff: '' },
      regressedPr: r.targetPr ? { number: r.targetPr, title: '', body: '', files: [], diff: '' } : null,
      paths: [],
    }));
    const foundIds = new Set(
      detected.map(r => (r.targetPr ? `${r.kind}:#${r.pr}->#${r.targetPr}` : `${r.kind}:#${r.pr}`))
    );
    if (entry.regressionCandidates) {
      const plan = planLearningUpdates({
        signals: { maintainerComments: [], feedback: [], regressions },
        regressionCandidates: entry.regressionCandidates,
        stacks: entry.stacks ?? [],
        repo: entry.repo ?? 'owner/repo',
        isPrivate: entry.isPrivate === true,
        config,
      });
      for (const item of plan.addedLocal) {
        foundIds.add(`learning-local:${item.id}`);
        if (item.pattern) foundIds.add(`learning-pattern:${item.id}`);
      }
      for (const item of plan.addedShared) {
        foundIds.add(`learning-shared:${item.entry.id}`);
        if (item.entry?.pattern) foundIds.add(`learning-pattern:${item.entry.id}`);
      }
      for (const item of plan.astGrepProposals) foundIds.add(`ast-grep:${item.rule.id}`);
      for (const item of plan.pathInstructionProposals) {
        foundIds.add(`path-instruction:${item.entry.paths.join(',')}`);
      }
    }
    const mustFind = entry.expect?.mustFind ?? [];
    const mustNotFind = entry.expect?.mustNotFind ?? [];
    const truePositives = mustFind.filter(id => foundIds.has(id));
    const falseNegatives = mustFind.filter(id => !foundIds.has(id));
    const falsePositives = mustNotFind.filter(id => foundIds.has(id));
    return {
      id: entry.id,
      passed: falseNegatives.length === 0 && falsePositives.length === 0,
      truePositives,
      falseNegatives,
      falsePositives,
      found: [...foundIds],
    };
  }
  if (entry.kind === 'issue') {
    actual = checkIssue({
      title: entry.title,
      body: entry.body,
      labels: entry.labels ?? [],
      config,
    });
  } else {
    const raw = [
      ...checkPullRequest({
        totals: entry.totals ?? { files: (entry.files ?? []).length, commits: (entry.commits ?? []).length },
        title: entry.title,
        body: entry.body ?? '',
        author: entry.author ?? 'contributor',
        files: entry.files ?? [],
        commits: entry.commits ?? [],
        config,
        rules,
        workflows: entry.workflows ?? [],
        repo: entry.repo ?? 'owner/repo',
        localeGaps: entry.localeGaps ?? [],
        dependencies: entry.dependencies ?? [],
        typos: entry.typos ?? [],
      }),
      ...checkBranchState({ pr: entry.pr ?? {}, behindBy: entry.behindBy ?? null, config }),
      ...checkMigrationCollisions({ files: entry.files ?? [], basePaths: entry.basePaths ?? [], config }),
      ...checkPrOverlap({
        number: entry.number ?? 1,
        commits: entry.commits ?? [],
        openPulls: entry.openPulls ?? [],
        config,
      }),
      ...checkCiFailures({ checkRuns: entry.checkRuns ?? [], config }),
    ];
    actual = applySuppressions(raw, entry.suppressions ?? []);
  }

  const foundIds = new Set(actual.map(f => f.id));
  const mustFind = entry.expect?.mustFind ?? [];
  const mustNotFind = entry.expect?.mustNotFind ?? [];

  const truePositives = mustFind.filter(id => foundIds.has(id));
  const falseNegatives = mustFind.filter(id => !foundIds.has(id));
  const falsePositives = mustNotFind.filter(id => foundIds.has(id));

  return {
    id: entry.id,
    passed: falseNegatives.length === 0 && falsePositives.length === 0,
    truePositives,
    falseNegatives,
    falsePositives,
    found: [...foundIds],
  };
}

const DEFAULT_FIXTURES = [
  path.join(here, 'fixtures/puntovivo-cases.json'),
  path.join(here, 'fixtures/regression-learning-cases.json'),
  path.join(here, 'fixtures/glob-cases.json'),
  path.join(here, 'fixtures/regex-safety-cases.json'),
];

export function runSuite(fixturePath = DEFAULT_FIXTURES) {
  const paths = Array.isArray(fixturePath) ? fixturePath : [fixturePath];
  const cases = paths.flatMap(file => JSON.parse(readFileSync(file, 'utf8')));
  const results = cases.map(evaluateCase);
  const tp = results.reduce((n, r) => n + r.truePositives.length, 0);
  const fn = results.reduce((n, r) => n + r.falseNegatives.length, 0);
  const fp = results.reduce((n, r) => n + r.falsePositives.length, 0);
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  return { results, tp, fn, fp, precision, recall, passed: results.every(r => r.passed) };
}

const CONCRETE_PROVIDERS = AI_PROVIDERS.filter(p => p !== 'auto');
const PROVIDER_CREDENTIAL_HINT = {
  anthropic: 'ANTHROPIC_API_KEY (or Anthropic WIF variables)',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  'github-models': 'GITHUB_MODELS_TOKEN',
};

export function matchesExpectation(finding, spec) {
  if (spec.file && finding.file !== spec.file) return false;
  if (spec.category && finding.category !== spec.category) return false;
  if (spec.severity && finding.severity !== spec.severity) return false;
  const hay = `${finding.title ?? ''} ${finding.detail ?? ''} ${finding.category ?? ''}`.toLowerCase();
  if (spec.keywords?.length && !spec.keywords.some(k => hay.includes(String(k).toLowerCase()))) {
    return false;
  }
  if (spec.allKeywords?.length) {
    for (const term of spec.allKeywords) {
      if (Array.isArray(term)) {
        if (!term.some(syn => hay.includes(String(syn).toLowerCase()))) return false;
      } else if (!hay.includes(String(term).toLowerCase())) {
        return false;
      }
    }
  }
  return true;
}

function hasTokens(usage) {
  if (!usage) return false;
  return (
    (usage.input ?? 0) > 0 ||
    (usage.output ?? 0) > 0 ||
    (usage.cacheRead ?? 0) > 0 ||
    (usage.cacheWrite ?? 0) > 0
  );
}

function combineCosts(calls) {
  let total = 0;
  for (const call of calls) {
    if (!hasTokens(call.usage)) continue;
    const est = estimateCostUsd(call);
    if (!est || est.usd === null) return null;
    total += est.usd;
  }
  return total;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Evaluates Centinela's AI review layer on a single fixture case using a live or mocked model. */
export async function evaluateAiCase(
  entry,
  { model, config = parseConfig(''), tier = 'fast', verify = false, now = () => Date.now() } = {}
) {
  const baseConfig = entry.config ? resolveConfig(merge(config, entry.config)) : resolveConfig(config);
  const { config: effectiveConfig } = applyStack(baseConfig, {
    packs: entry.packs ?? [],
    paths: entry.basePaths ?? [],
  });

  const mustMatch = entry.expect?.mustMatch ?? [];
  const mustNotMatch = entry.expect?.mustNotMatch ?? [];
  const maxUnexpectedFindings = entry.expect?.maxUnexpectedFindings;
  const clean =
    entry.clean === true ||
    (mustMatch.length === 0 && (maxUnexpectedFindings != null || mustNotMatch.length > 0));

  const contents = new Map(Object.entries(entry.contents ?? {}));
  const related = new Map(Object.entries(entry.related ?? {}));
  const prompt = buildPrompt({
    pr: entry.pr,
    files: entry.files ?? [],
    contents,
    related,
    rules: entry.rules ?? [],
    pathInstructions: entry.pathInstructions ?? [],
    learnings: entry.learnings ?? [],
    glossary: entry.glossary ?? [],
    stack: entry.packs ?? [],
    language: entry.language ?? 'en',
    config: effectiveConfig,
  });

  const provider = model?.provider ?? null;
  const defaultModel = resolveModelForProvider(
    tier === 'fast'
      ? (effectiveConfig.ai.fastModel || effectiveConfig.ai.model)
      : effectiveConfig.ai.model,
    { provider, tier }
  );
  const startedAt = now();
  let outcome;
  let error = null;
  try {
    outcome = await askClaude({ model, prompt, config: effectiveConfig, tier });
    error = outcome.error ?? null;
  } catch (err) {
    return {
      id: entry.id,
      passed: false,
      clean,
      tp: 0,
      fn: mustMatch.length,
      fp: 0,
      cleanFp: 0,
      verifiedDropped: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: 0,
      durationMs: Math.max(0, now() - startedAt),
      provider,
      model: defaultModel,
      findingsCount: 0,
      error: err?.message ?? String(err),
    };
  }

  const usedModel = outcome.model ?? defaultModel;
  const reviewerUsage = {
    input: outcome.usage?.input ?? 0,
    output: outcome.usage?.output ?? 0,
    cacheRead: outcome.usage?.cacheRead ?? 0,
    cacheWrite: outcome.usage?.cacheWrite ?? 0,
  };
  let verifierUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let verifiedDropped = 0;

  let findings = outcome.result
    ? validFindings(outcome.result, (entry.files ?? []).map(f => f.filename))
    : [];

  if (verify && !error && findings.length > 0) {
    try {
      const verified = await verifyFindings({
        model,
        prompt,
        findings,
        files: entry.files ?? [],
        contents,
        rules: entry.rules ?? [],
        config: { ...effectiveConfig, ai: { ...effectiveConfig.ai, verify: true } },
      });
      findings = verified.findings;
      verifiedDropped = verified.dropped ?? 0;
      verifierUsage = {
        input: verified.usage?.input ?? 0,
        output: verified.usage?.output ?? 0,
        cacheRead: verified.usage?.cacheRead ?? 0,
        cacheWrite: verified.usage?.cacheWrite ?? 0,
      };
    } catch (err) {
      error = err?.message ?? String(err);
    }
  }

  const durationMs = Math.max(0, now() - startedAt);
  const usage = {
    input: reviewerUsage.input + verifierUsage.input,
    output: reviewerUsage.output + verifierUsage.output,
    cacheRead: reviewerUsage.cacheRead + verifierUsage.cacheRead,
    cacheWrite: reviewerUsage.cacheWrite + verifierUsage.cacheWrite,
  };
  const verifierModel = resolveModelForProvider(
    effectiveConfig.ai.verifierModel || effectiveConfig.ai.fastModel || effectiveConfig.ai.model,
    { provider, tier: 'fast' }
  );
  const costUsd = combineCosts([
    { model: usedModel, usage: reviewerUsage, provider },
    { model: verifierModel, usage: verifierUsage, provider },
  ]);

  const tp = mustMatch.filter(spec => findings.some(f => matchesExpectation(f, spec))).length;
  const fn = mustMatch.length - tp;
  const unexpected = findings.filter(f => !mustMatch.some(spec => matchesExpectation(f, spec)));
  const forbiddenSpecs = mustNotMatch.filter(spec =>
    findings.some(f => matchesExpectation(f, spec))
  ).length;
  const excessUnexpected =
    typeof maxUnexpectedFindings === 'number'
      ? Math.max(0, unexpected.length - maxUnexpectedFindings)
      : 0;
  const fp = Math.max(forbiddenSpecs, excessUnexpected);
  const cleanFp = clean ? unexpected.length : 0;

  return {
    id: entry.id,
    passed: fn === 0 && fp === 0 && !error,
    clean,
    tp,
    fn,
    fp,
    cleanFp,
    verifiedDropped,
    usage,
    costUsd,
    durationMs,
    provider,
    model: usedModel,
    findingsCount: findings.length,
    error,
  };
}

export async function runAiSuite({
  model,
  fixturePath = path.join(here, 'fixtures/ai-cases.json'),
  config = parseConfig(''),
  tier = 'fast',
  verify = false,
  now = () => Date.now(),
} = {}) {
  const paths = Array.isArray(fixturePath) ? fixturePath : [fixturePath];
  const cases = paths.flatMap(file => JSON.parse(readFileSync(file, 'utf8')));
  const results = [];
  for (const entry of cases) {
    results.push(await evaluateAiCase(entry, { model, config, tier, verify, now }));
  }
  const tp = results.reduce((n, r) => n + r.tp, 0);
  const fn = results.reduce((n, r) => n + r.fn, 0);
  const fp = results.reduce((n, r) => n + r.fp, 0);
  const cleanCases = results.filter(r => r.clean).length;
  const cleanFp = results.reduce((n, r) => n + (r.cleanFp ?? 0), 0);
  const cleanFailedCases = results.filter(r => r.clean && (r.cleanFp ?? 0) > 0).length;
  const verifiedDropped = results.reduce((n, r) => n + (r.verifiedDropped ?? 0), 0);
  const inputTokens = results.reduce((n, r) => n + (r.usage?.input ?? 0), 0);
  const outputTokens = results.reduce((n, r) => n + (r.usage?.output ?? 0), 0);
  const costUsd = results.some(r => r.costUsd === null)
    ? null
    : results.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  const medianLatencyMs = median(results.map(r => r.durationMs ?? 0));
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const baseConfig = resolveConfig(config);
  const provider = model?.provider ?? results.find(r => r.provider)?.provider ?? null;
  const resolvedModel =
    results.find(r => r.model)?.model ??
    resolveModelForProvider(
      tier === 'fast' ? (baseConfig.ai.fastModel || baseConfig.ai.model) : baseConfig.ai.model,
      { provider, tier }
    );
  return {
    results,
    tp,
    fn,
    fp,
    precision,
    recall,
    f1,
    cleanCases,
    cleanFp,
    cleanFailedCases,
    verifiedDropped,
    inputTokens,
    outputTokens,
    costUsd,
    medianLatencyMs,
    provider,
    model: resolvedModel,
    tier,
    verify: Boolean(verify),
    passed: results.every(r => r.passed),
  };
}

const escapeCell = value =>
  String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');

/** Renders one or more AI benchmark runs as a deterministic Markdown scorecard table. */
export function formatAiMarkdownScorecard(runs) {
  const list = Array.isArray(runs) ? runs : [runs];
  const header =
    '| Provider | Model | Tier | Verify | Passed | Precision | Recall | F1 | Clean FP | Dropped | Median Latency | Tokens (in/out) | Cost (USD) |';
  const divider =
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |';
  const rows = list.map(run => {
    const total = (run.results ?? []).length;
    const passed = (run.results ?? []).filter(r => r.passed).length;
    const cost =
      run.costUsd === null || run.costUsd === undefined ? 'n/a' : `$${run.costUsd.toFixed(4)}`;
    const tokens = `${(run.inputTokens ?? 0).toLocaleString('en-US')} / ${(run.outputTokens ?? 0).toLocaleString('en-US')}`;
    const cleanCases = run.cleanCases ?? 0;
    const cleanFp = run.cleanFp ?? 0;
    const cleanFailed =
      run.cleanFailedCases ??
      (Array.isArray(run.results) && run.results.some(r => 'clean' in r)
        ? run.results.filter(r => r.clean && (r.cleanFp ?? 0) > 0).length
        : Math.min(cleanFp, cleanCases));
    const cleanCell = `${cleanFp} (${cleanFailed}/${cleanCases} PRs)`;
    return `| ${escapeCell(run.provider ?? 'unknown')} | ${escapeCell(run.model ?? 'unknown')} | ${escapeCell(run.tier ?? 'fast')} | ${run.verify ? 'on' : 'off'} | ${passed}/${total} | ${(run.precision * 100).toFixed(1)}% | ${(run.recall * 100).toFixed(1)}% | ${(run.f1 * 100).toFixed(1)}% | ${cleanCell} | ${run.verifiedDropped ?? 0} | ${Math.round(run.medianLatencyMs ?? 0)} ms | ${tokens} | ${cost} |`;
  });
  return [header, divider, ...rows].join('\n');
}

/** Parses and validates CLI flags for `evals/run-eval.mjs`. */
export function parseEvalArgs(argv = []) {
  const opts = {
    ai: false,
    verify: false,
    markdown: false,
    tier: 'fast',
    providers: [],
    fixture: null,
    help: false,
  };
  let tierExplicit = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ai') {
      opts.ai = true;
    } else if (arg === '--verify') {
      opts.verify = true;
    } else if (arg === '--markdown') {
      opts.markdown = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--tier' || arg.startsWith('--tier=')) {
      const value = arg.includes('=') ? arg.slice('--tier='.length) : argv[++i];
      if (!value || !['fast', 'deep'].includes(value)) {
        throw new Error(`Invalid --tier value "${value ?? ''}"; expected fast or deep`);
      }
      opts.tier = value;
      tierExplicit = true;
    } else if (arg === '--providers' || arg.startsWith('--providers=')) {
      const raw = arg.includes('=') ? arg.slice('--providers='.length) : argv[++i];
      const parsed = String(raw ?? '')
        .split(',')
        .map(p => p.trim().toLowerCase())
        .filter(Boolean);
      if (!parsed.length) {
        throw new Error(`--providers requires one or more of: ${CONCRETE_PROVIDERS.join(', ')}`);
      }
      const invalid = parsed.filter(p => !CONCRETE_PROVIDERS.includes(p));
      if (invalid.length) {
        throw new Error(
          `Invalid --providers value "${invalid.join(', ')}"; expected: ${CONCRETE_PROVIDERS.join(', ')}`
        );
      }
      opts.providers = [...new Set([...opts.providers, ...parsed])];
    } else if (arg === '--fixture' || arg.startsWith('--fixture=')) {
      const value = arg.includes('=') ? arg.slice('--fixture='.length) : argv[++i];
      if (!value || value.startsWith('--')) {
        throw new Error('--fixture requires a file path');
      }
      opts.fixture = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!opts.help && !opts.ai) {
    const aiOnly = [];
    if (opts.verify) aiOnly.push('--verify');
    if (opts.markdown) aiOnly.push('--markdown');
    if (opts.providers.length) aiOnly.push('--providers');
    if (tierExplicit) aiOnly.push('--tier');
    if (aiOnly.length) {
      throw new Error(`${aiOnly.join(', ')} require${aiOnly.length === 1 ? 's' : ''} --ai`);
    }
  }
  return opts;
}

const USAGE = `Usage: node evals/run-eval.mjs [options]

Options:
  --ai                   Run AI review benchmark (requires BYOK provider credentials)
  --verify               Run critic verifier pass (verifyFindings) during --ai benchmark
  --markdown             Print Markdown scorecard table only (for --ai runs)
  --tier <fast|deep>     Review tier for --ai runs (default: fast)
  --providers <list>     Comma-separated providers: ${CONCRETE_PROVIDERS.join(', ')}
  --fixture <path>       Custom JSON fixture path
  -h, --help             Show this help message`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try {
    opts = parseEvalArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (opts.ai) {
    const models = [];
    if (opts.providers.length) {
      for (const provider of opts.providers) {
        try {
          models.push(await createModel({ ...process.env, CENTINELA_AI_PROVIDER: provider }));
        } catch (err) {
          console.error(
            err?.message?.includes('no AI provider credentials')
              ? `Provider "${provider}" is not configured (set ${PROVIDER_CREDENTIAL_HINT[provider]}).`
              : `Failed to initialize provider "${provider}": ${err?.message ?? err}`
          );
          process.exit(1);
        }
      }
    } else {
      models.push(await createModel(process.env));
    }

    const runs = [];
    for (const model of models) {
      runs.push(
        await runAiSuite({
          model,
          fixturePath: opts.fixture ?? undefined,
          tier: opts.tier,
          verify: opts.verify,
        })
      );
    }

    if (opts.markdown) {
      console.log(formatAiMarkdownScorecard(runs));
    } else {
      for (const ai of runs) {
        if (runs.length > 1) {
          console.log(`\n=== ${ai.provider ?? 'unknown'} (${ai.model}) ===`);
        }
        for (const r of ai.results) {
          console.log(
            `${r.passed ? 'PASS' : 'FAIL'} ${r.id} (findings=${r.findingsCount}, cleanFp=${r.cleanFp}, dropped=${r.verifiedDropped}, latency=${Math.round(r.durationMs)}ms, tokens=${r.usage.input}in/${r.usage.output}out${r.error ? `, error=${r.error}` : ''})`
          );
        }
        const costText = ai.costUsd === null ? 'n/a' : `$${ai.costUsd.toFixed(4)}`;
        console.log(
          `\nAI Summary (${ai.provider ?? 'unknown'}/${ai.model}, tier=${ai.tier}, verify=${ai.verify ? 'on' : 'off'}): ${ai.results.filter(r => r.passed).length}/${ai.results.length} passed · precision=${(ai.precision * 100).toFixed(1)}% · recall=${(ai.recall * 100).toFixed(1)}% · F1=${(ai.f1 * 100).toFixed(1)}% · cleanFP=${ai.cleanFp} (${ai.cleanFailedCases}/${ai.cleanCases} PRs) · dropped=${ai.verifiedDropped} · median=${Math.round(ai.medianLatencyMs)}ms · tokens=${ai.inputTokens}in/${ai.outputTokens}out · cost=${costText}`
        );
      }
    }
    if (runs.some(r => !r.passed)) process.exit(1);
  } else {
    const summary = runSuite(opts.fixture ?? DEFAULT_FIXTURES);
    for (const r of summary.results) {
      const icon = r.passed ? 'PASS' : 'FAIL';
      console.log(
        `${icon} ${r.id} (found: ${r.found.join(', ') || 'none'}${r.falseNegatives.length ? ` | missed: ${r.falseNegatives.join(', ')}` : ''}${r.falsePositives.length ? ` | fp: ${r.falsePositives.join(', ')}` : ''})`
      );
    }
    console.log(
      `\nSummary: ${summary.results.filter(r => r.passed).length}/${summary.results.length} passed · precision=${(summary.precision * 100).toFixed(1)}% · recall=${(summary.recall * 100).toFixed(1)}%`
    );
    if (!summary.passed) process.exit(1);
  }
}
