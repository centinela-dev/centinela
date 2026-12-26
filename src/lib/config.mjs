import defaults from '../defaults.json' with { type: 'json' };
import { regexRisk } from './core.mjs';
import { AI_PROVIDERS, MAX_PRICING_RATE_USD } from './providers.mjs';

export const DEFAULTS = defaults;

// Always reviewed by a maintainer; a project config can add paths but never remove these.
export const SENSITIVE_FLOOR = [
  '.github/**',
  'CODEOWNERS',
  '**/CODEOWNERS',
  'LICENSE*',
  'SECURITY.md',
  '**/SECURITY.md',
  '.npmrc',
  '**/.npmrc',
  '.yarnrc*',
  'pnpm-workspace.yaml',
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/bun.lock',
  '**/bun.lockb',
];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertNoForbiddenKeys(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item, seen);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`centinela: forbidden config key "${key}"`);
    assertNoForbiddenKeys(value[key], seen);
  }
}

function mergeValidated(base, override) {
  if (!isObject(base) || !isObject(override)) return override === undefined ? base : override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const baseVal = Object.hasOwn(base, key) ? base[key] : undefined;
    out[key] = mergeValidated(baseVal, value);
  }
  return out;
}

/** Objects merge key by key; arrays and scalars from the project replace the defaults. */
export function merge(base, override) {
  assertNoForbiddenKeys(base);
  assertNoForbiddenKeys(override);
  return mergeValidated(base, override);
}

export function parseRemoteRef(spec) {
  if (typeof spec !== 'string' || !spec.trim()) return null;
  const [left, ref = 'main'] = spec.trim().split('@');
  const parts = left.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const repo = `${parts[0]}/${parts[1]}`;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
  return { repo, path: parts.slice(2).join('/'), ref: ref || 'main' };
}

const ALLOWED_TOP_LEVEL_KEYS = new Set(Object.keys(DEFAULTS));

export function resolveConfig(project = {}, { warn = null } = {}) {
  if (!isObject(project)) throw new Error('centinela: the config must be a JSON object');
  assertNoForbiddenKeys(project);
  const { $schema: _schema, ...rest } = project;
  for (const key of Object.keys(rest)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`centinela: unknown config key "${key}"`);
    }
  }
  const config = merge(DEFAULTS, rest);
  if (!['external', 'team', 'all'].includes(config.mode)) {
    throw new Error('centinela: mode must be external, team or all');
  }
  if (!isObject(config.pullRequest)) {
    throw new Error('centinela: pullRequest must be an object');
  }
  if (!isObject(config.language)) {
    throw new Error('centinela: language must be an object');
  }
  config.paths.sensitive = [...new Set([...SENSITIVE_FLOOR, ...(config.paths.sensitive ?? [])])];
  validateStack(config.stack);
  const sections = config.pullRequest.sections;
  if (sections !== 'template' && !Array.isArray(sections))
    throw new Error('centinela: pullRequest.sections must be "template" or a list of sections');
  for (const key of ['singleLineTitle', 'requireScreenshots']) {
    if (!['blocking', 'suggestion', 'off'].includes(config.pullRequest[key])) {
      throw new Error(`centinela: pullRequest.${key} must be blocking, suggestion or off`);
    }
  }
  if (
    !['maintainer', 'suggestion', 'off'].includes(
      config.pullRequest.verifyMaintainerSignatures ?? 'maintainer'
    )
  ) {
    throw new Error(
      'centinela: pullRequest.verifyMaintainerSignatures must be maintainer, suggestion or off'
    );
  }
  if (typeof config.pullRequest.relaxForTeam !== 'boolean') {
    throw new Error('centinela: pullRequest.relaxForTeam must be a boolean');
  }
  if (typeof config.pullRequest.walkthrough !== 'boolean') {
    throw new Error('centinela: pullRequest.walkthrough must be a boolean');
  }
  if (!['auto', 'en', 'es'].includes(config.language.output)) {
    throw new Error('centinela: language.output must be auto, en or es');
  }
  if (!['usted', 'tu'].includes(config.language.formality)) {
    throw new Error('centinela: language.formality must be usted or tu');
  }
  if (
    config.language.reviewLanguage !== null &&
    config.language.reviewLanguage !== undefined &&
    (typeof config.language.reviewLanguage !== 'string' ||
      config.language.reviewLanguage.length > 60 ||
      !config.language.reviewLanguage.replace(/[\r\n<>]/g, ' ').trim())
  ) {
    throw new Error('centinela: language.reviewLanguage must be a short string or null');
  }
  config.rules.custom = (config.rules.custom ?? []).map((rule, index) =>
    validateRule(rule, index, warn)
  );
  if (config.rules.astGrep !== undefined) {
    if (!Array.isArray(config.rules.astGrep)) {
      throw new Error('centinela: rules.astGrep must be a list of structural rules');
    }
    config.rules.astGrep = config.rules.astGrep.map(validateAstGrepRule);
  }
  if (
    !AI_PROVIDERS.includes(config.ai.provider ?? 'auto')
  ) {
    throw new Error(`centinela: ai.provider must be ${AI_PROVIDERS.join(', ')}`);
  }
  for (const key of ['effort', 'fastEffort']) {
    if (config.ai[key] && !['low', 'medium', 'high', 'xhigh', 'max'].includes(config.ai[key]))
      throw new Error(`centinela: ai.${key} must be low, medium, high, xhigh or max`);
  }
  if (!['chill', 'assertive'].includes(config.ai.profile)) {
    throw new Error('centinela: ai.profile must be chill or assertive');
  }
  if (!['auto', 'always', 'off'].includes(config.ai.agentPrompt)) {
    throw new Error('centinela: ai.agentPrompt must be auto, always or off');
  }
  if (!['off', 'tiered', 'always'].includes(config.ai.autoReview))
    throw new Error('centinela: ai.autoReview must be off, tiered or always');
  if (!(Number.isInteger(config.ai.maxToolSteps) && config.ai.maxToolSteps >= 0))
    throw new Error('centinela: ai.maxToolSteps must be zero or a positive number');
  for (const key of ['maxAutoReviewsPerHour', 'maxAutoReviewsPerPr']) {
    if (
      config.ai[key] !== null &&
      !(Number.isInteger(config.ai[key]) && config.ai[key] >= 0)
    ) {
      throw new Error(`centinela: ai.${key} must be zero, a positive number or null`);
    }
  }
  for (const key of ['maxCostUsdPerReview', 'maxCostUsdPerMonth']) {
    const val = config.ai[key];
    if (val !== null && !(typeof val === 'number' && Number.isFinite(val) && val >= 0)) {
      throw new Error(`centinela: ai.${key} must be zero, a positive number or null`);
    }
  }
  if (typeof config.ai.showCost !== 'boolean') {
    throw new Error('centinela: ai.showCost must be a boolean');
  }
  validatePricing(config.ai.pricing);
  if (!(Number.isInteger(config.ai.maxInputTokens) && config.ai.maxInputTokens > 0))
    throw new Error('centinela: ai.maxInputTokens must be a positive number');
  for (const key of ['maxFileTokens', 'maxRelatedTokens']) {
    if (!(Number.isInteger(config.ai[key]) && config.ai[key] >= 0))
      throw new Error(`centinela: ai.${key} must be zero or a positive number`);
  }
  if (!Array.isArray(config.ai.rules) || !config.ai.rules.every(p => typeof p === 'string'))
    throw new Error('centinela: ai.rules must be a list of repository paths');
  if (config.ai.pathInstructions !== undefined) {
    if (!Array.isArray(config.ai.pathInstructions)) {
      throw new Error('centinela: ai.pathInstructions must be a list of { paths, instructions } entries');
    }
    config.ai.pathInstructions.forEach((entry, index) => {
      if (
        !isObject(entry) ||
        !Array.isArray(entry.paths) ||
        !entry.paths.length ||
        !entry.paths.every(p => typeof p === 'string' && p.trim().length > 0)
      ) {
        throw new Error(`centinela: ai.pathInstructions[${index}].paths must be a non-empty list of globs`);
      }
      if (
        typeof entry.instructions !== 'string' ||
        !entry.instructions.trim() ||
        entry.instructions.length > 4000
      ) {
        throw new Error(
          `centinela: ai.pathInstructions[${index}].instructions must be a non-empty string (<= 4000 chars)`
        );
      }
    });
  }
  if (!['public-only', 'all', 'off'].includes(config.learnings.shareScope))
    throw new Error('centinela: learnings.shareScope must be public-only, all or off');
  if (
    config.learnings.privatePatterns !== undefined &&
    (!Array.isArray(config.learnings.privatePatterns) ||
      !config.learnings.privatePatterns.every(p => typeof p === 'string' && p.trim().length > 0))
  ) {
    throw new Error('centinela: learnings.privatePatterns must be a list of non-empty strings');
  }
  if (typeof config.learnings.harvestRegressions !== 'boolean') {
    throw new Error('centinela: learnings.harvestRegressions must be a boolean');
  }
  if (
    !(
      Number.isInteger(config.learnings.regressionLookbackDays) &&
      config.learnings.regressionLookbackDays >= 1 &&
      config.learnings.regressionLookbackDays <= 180
    )
  ) {
    throw new Error('centinela: learnings.regressionLookbackDays must be an integer between 1 and 180');
  }
  if (
    config.conversation?.maxAuthorReplies !== undefined &&
    config.conversation.maxAuthorReplies !== null &&
    !(Number.isInteger(config.conversation.maxAuthorReplies) && config.conversation.maxAuthorReplies >= 0)
  ) {
    throw new Error('centinela: conversation.maxAuthorReplies must be zero, a positive number or null');
  }
  for (const key of ['maintainers', 'skipAuthors']) {
    if (!Array.isArray(config[key]) || !config[key].every(login => typeof login === 'string'))
      throw new Error(`centinela: ${key} must be a list of logins`);
  }
  if (config.learnings.shared && !parseRemoteRef(config.learnings.shared))
    throw new Error('centinela: learnings.shared must look like owner/repo[@ref]');
  if (config.extends && !parseRemoteRef(config.extends))
    throw new Error('centinela: extends must look like owner/repo/path.json[@ref]');
  for (const key of ['remindAfterDays', 'closeAfterDays']) {
    const days = config.lifecycle[key];
    if (days !== null && !(Number.isInteger(days) && days > 0))
      throw new Error(`centinela: lifecycle.${key} must be a positive number of days or null`);
  }
  const paused = config.labels.paused;
  if (!isObject(paused) || typeof paused.name !== 'string' || !paused.name.trim()) {
    throw new Error('centinela: labels.paused.name must be a non-empty label name');
  }
  const sizes = Object.keys(config.labels.size);
  if (!sizes.includes(config.size.justifyFrom)) {
    throw new Error(`centinela: size.justifyFrom must be one of ${sizes.join(', ')}`);
  }
  if (!sizes.includes(config.ai.deepFromSize)) {
    throw new Error(`centinela: ai.deepFromSize must be one of ${sizes.join(', ')}`);
  }
  return config;
}

const SEVERITIES = ['blocking', 'maintainer', 'suggestion'];
const PRICING_ENTRY_KEYS = new Set(['in', 'out', 'cacheRead', 'cacheWrite']);
const PRICING_KEY_RE = /^\S(?:.*\S)?$/;

function validatePricing(pricing) {
  if (!isObject(pricing)) {
    throw new Error('centinela: ai.pricing must be an object mapping model IDs to USD rates');
  }
  const keys = Object.getOwnPropertyNames(pricing);
  if (keys.length > 100) {
    throw new Error('centinela: ai.pricing accepts at most 100 model entries');
  }
  for (const key of keys) {
    if (
      FORBIDDEN_KEYS.has(key) ||
      key.length > 120 ||
      !PRICING_KEY_RE.test(key)
    ) {
      throw new Error(`centinela: ai.pricing key "${key}" must be 1–120 chars with no leading/trailing spaces`);
    }
    const entry = pricing[key];
    if (!isObject(entry)) {
      throw new Error(`centinela: ai.pricing["${key}"] must be an object with { in, out }`);
    }
    for (const field of Object.getOwnPropertyNames(entry)) {
      if (!PRICING_ENTRY_KEYS.has(field)) {
        throw new Error(`centinela: ai.pricing["${key}"].${field} is not a known key`);
      }
    }
    const isValidRate = val =>
      typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= MAX_PRICING_RATE_USD;
    for (const field of ['in', 'out']) {
      const val = entry[field];
      if (!isValidRate(val)) {
        throw new Error(
          `centinela: ai.pricing["${key}"].${field} must be a number between 0 and ${MAX_PRICING_RATE_USD}`
        );
      }
    }
    for (const field of ['cacheRead', 'cacheWrite']) {
      const val = entry[field];
      if (val !== undefined && !isValidRate(val)) {
        throw new Error(
          `centinela: ai.pricing["${key}"].${field} must be a number between 0 and ${MAX_PRICING_RATE_USD}`
        );
      }
    }
  }
}

function validateStack(stack) {
  if (stack === 'auto' || (Array.isArray(stack) && stack.every(id => typeof id === 'string')))
    return;
  throw new Error('centinela: stack must be "auto" or a list of pack ids');
}

/** A project rule needs an id, a severity, a message and a pattern or paths. */
function validateRule(rule, index, warn = null) {
  const where = `rules.custom[${index}]`;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(rule?.id ?? ''))
    throw new Error(`centinela: ${where}.id must be lowercase words joined by hyphens`);
  if (!SEVERITIES.includes(rule.severity))
    throw new Error(`centinela: ${where}.severity must be one of ${SEVERITIES.join(', ')}`);
  if (!rule.message) throw new Error(`centinela: ${where}.message is required`);
  if (!rule.pattern && !rule.paths?.length)
    throw new Error(`centinela: ${where} needs a pattern, paths or both`);
  for (const key of ['pattern', 'unless']) {
    if (!rule[key]) continue;
    const flags = key === 'pattern' ? (rule.flags ?? '').replace(/[gy]/g, '') : '';
    try {
      new RegExp(rule[key], flags);
    } catch (error) {
      throw new Error(
        `centinela: ${where}.${key} is not a valid regular expression: ${error.message}`
      );
    }
    const risk = regexRisk(rule[key], flags);
    if (risk && typeof warn === 'function') {
      warn(
        `centinela: warning: ${where}.${key} may stall the review on a crafted line: ${risk}`
      );
    }
  }
  return rule;
}

const SAFE_AST_LANG = /^[a-z][a-z0-9_+-]{0,29}$/i;
const AST_GREP_KEYS = new Set(['id', 'severity', 'language', 'pattern', 'message', 'paths', 'exclude']);

function isValidMessage(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (!isObject(value)) return false;
  const values = Object.values(value);
  return values.length > 0 && values.every(v => typeof v === 'string' && v.trim().length > 0);
}

function validateAstGrepRule(rule, index) {
  const where = `rules.astGrep[${index}]`;
  if (!isObject(rule)) throw new Error(`centinela: ${where} must be an object`);
  const unknown = Object.keys(rule).find(key => !AST_GREP_KEYS.has(key));
  if (unknown) throw new Error(`centinela: ${where}.${unknown} is not a known key`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(rule.id ?? ''))
    throw new Error(`centinela: ${where}.id must be lowercase words joined by hyphens`);
  if (!SEVERITIES.includes(rule.severity))
    throw new Error(`centinela: ${where}.severity must be one of ${SEVERITIES.join(', ')}`);
  if (typeof rule.language !== 'string' || !SAFE_AST_LANG.test(rule.language))
    throw new Error(`centinela: ${where}.language must be a valid ast-grep language name`);
  if (typeof rule.pattern !== 'string' || !rule.pattern.trim() || rule.pattern.length > 2000)
    throw new Error(`centinela: ${where}.pattern must be a non-empty string (<= 2000 chars)`);
  if (!isValidMessage(rule.message))
    throw new Error(`centinela: ${where}.message must be a non-empty string or language map`);
  for (const key of ['paths', 'exclude']) {
    if (
      rule[key] !== undefined &&
      (!Array.isArray(rule[key]) || !rule[key].every(p => typeof p === 'string' && p.trim().length > 0))
    ) {
      throw new Error(`centinela: ${where}.${key} must be a list of non-empty globs`);
    }
  }
  return rule;
}

export function parseConfig(text, { warn = null } = {}) {
  if (!text) return resolveConfig({}, { warn });
  try {
    return resolveConfig(JSON.parse(text), { warn });
  } catch (error) {
    throw new Error(`centinela: invalid config: ${error.message}`);
  }
}

/** A link from the config, which may be one path or one per language. */
export function linkFor(value, language) {
  if (!value) return null;
  return typeof value === 'string' ? value : (value[language] ?? value.en ?? null);
}
