/**
 * SARIF 2.1.0 formatter for Centinela review findings.
 * Runtime-agnostic (zero Node built-ins) so it runs in both the CLI and WinterCG/Workers.
 */

export const SARIF_SCHEMA_URI = 'https://json.schemastore.org/sarif-2.1.0.json';
export const SARIF_VERSION = '2.1.0';
export const DEFAULT_TOOL_NAME = 'Centinela';
export const DEFAULT_INFORMATION_URI = 'https://github.com/centinela-dev/centinela';
export const DEFAULT_FALLBACK_URI = '.github/centinela.json';

const DEPENDENCY_RULE_IDS = new Set(['dependency', 'dep-license', 'dep-age']);

export const SEVERITY_TO_SARIF_LEVEL = Object.freeze({
  blocking: 'error',
  maintainer: 'warning',
  suggestion: 'note',
});

const LEVEL_RANK = Object.freeze({
  note: 0,
  warning: 1,
  error: 2,
});

const isPositiveInt = value => Number.isSafeInteger(value) && value > 0;

/**
 * Validates and normalizes a repo-relative file path to an RFC 3986 relative URI for SARIF 2.1.0.
 * Rejects traversal (`..`), absolute paths, backslashes, URI schemes/drive prefixes, and control chars.
 */
export function normalizeSarifUri(file) {
  if (typeof file !== 'string') return null;
  if (/[\u0000-\u001f\u007f]/.test(file)) return null;
  const trimmed = file.trim();
  if (!trimmed || trimmed === 'general') return null;
  if (trimmed.includes('\\') || trimmed.startsWith('/')) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return null;

  const segments = [];
  for (const segment of trimmed.split('/')) {
    if (segment === '..') return null;
    if (!segment || segment === '.') continue;
    try {
      segments.push(encodeURIComponent(segment));
    } catch {
      return null;
    }
  }
  return segments.length ? segments.join('/') : null;
}

function buildRegion(finding) {
  const hasStart = isPositiveInt(finding.startLine);
  const hasLine = isPositiveInt(finding.line);
  if (hasStart && hasLine) {
    if (finding.startLine < finding.line) {
      return { startLine: finding.startLine, endLine: finding.line };
    }
    return { startLine: finding.line };
  }
  if (hasLine) return { startLine: finding.line };
  if (hasStart) return { startLine: finding.startLine };
  return null;
}

function resolveRuleId(finding) {
  if (typeof finding.id === 'string' && finding.id.trim()) return finding.id.trim();
  const category = typeof finding.category === 'string' ? finding.category.trim() : '';
  if (finding.source === 'ai') return category ? `ai/${category}` : 'ai/finding';
  return category || 'centinela/finding';
}

function resolveRuleShortDescription(finding, ruleId) {
  if (finding.source === 'ai' && ruleId.startsWith('ai/')) {
    const category =
      typeof finding.category === 'string' && finding.category.trim()
        ? finding.category.trim()
        : ruleId.slice(3);
    return `Centinela AI review (${category})`;
  }
  const title = typeof finding.title === 'string' ? finding.title.trim() : '';
  if (title && title !== ruleId) return title;
  return `Centinela rule: ${ruleId}`;
}

function resolveResultMessage(finding, ruleId) {
  const title = typeof finding.title === 'string' ? finding.title.trim() : '';
  const detail = typeof finding.detail === 'string' ? finding.detail.trim() : '';
  if (title && detail && detail !== title && title !== ruleId) {
    return `${title}: ${detail}`;
  }
  if (detail) return detail;
  if (title) return title;
  return ruleId;
}

function resolveLevel(severity) {
  return Object.hasOwn(SEVERITY_TO_SARIF_LEVEL, severity)
    ? SEVERITY_TO_SARIF_LEVEL[severity]
    : 'note';
}

function buildProperties(finding, locationFallback = false) {
  const props = {};
  if (typeof finding.source === 'string' && finding.source.trim()) {
    props.source = finding.source.trim();
  }
  if (typeof finding.category === 'string' && finding.category.trim()) {
    props.category = finding.category.trim();
  }
  if (typeof finding.severity === 'string' && finding.severity.trim()) {
    props.severity = finding.severity.trim();
  }
  if (locationFallback) {
    props.locationFallback = true;
  }
  return Object.keys(props).length ? props : null;
}

function isRemovedFile(entry) {
  return Boolean(entry && typeof entry === 'object' && entry.status === 'removed');
}

function extractFilePath(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && typeof entry.filename === 'string') {
    return entry.filename;
  }
  return null;
}

function collectNormalizedUris(entries) {
  if (!Array.isArray(entries)) return [];
  const uris = [];
  const seen = new Set();
  for (const entry of entries) {
    if (isRemovedFile(entry)) continue;
    const uri = normalizeSarifUri(extractFilePath(entry));
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    uris.push(uri);
  }
  return uris;
}

function partitionFileUris(entries) {
  if (!Array.isArray(entries)) return { activeUris: [], removedUris: new Set() };
  const activeUris = [];
  const activeSet = new Set();
  const rawRemoved = [];
  for (const entry of entries) {
    const uri = normalizeSarifUri(extractFilePath(entry));
    if (!uri) continue;
    if (isRemovedFile(entry)) {
      rawRemoved.push(uri);
    } else if (!activeSet.has(uri)) {
      activeSet.add(uri);
      activeUris.push(uri);
    }
  }
  const removedUris = new Set();
  for (const uri of rawRemoved) {
    if (!activeSet.has(uri)) removedUris.add(uri);
  }
  return { activeUris, removedUris };
}

function resolveAnchorUri(finding, ruleId, activeUris, removedUris, safeFallbackUri) {
  const findingUris = collectNormalizedUris([
    ...(Array.isArray(finding.files) ? finding.files : []),
    ...(Array.isArray(finding.params?.files) ? finding.params.files : []),
    ...(Array.isArray(finding.params?.unread) ? finding.params.unread : []),
  ]).filter(uri => !removedUris.has(uri));
  if (findingUris.length) return findingUris[0];

  if (DEPENDENCY_RULE_IDS.has(ruleId) && activeUris.length) {
    const rootManifest = activeUris.find(uri => uri === 'package.json');
    if (rootManifest) return rootManifest;
    const nestedManifest = activeUris.find(uri => uri.endsWith('/package.json'));
    if (nestedManifest) return nestedManifest;
  }

  if (activeUris.length) return activeUris[0];
  return safeFallbackUri;
}

/**
 * Formats Centinela review results (or a findings array) as a SARIF 2.1.0 log object.
 * Every emitted result includes a Code-Scanning-compatible artifactLocation.uri by anchoring
 * repo-level or unlocated findings to a relevant non-removed changed/manifest file or safe fallback URI.
 */
export function formatSarif(
  result,
  {
    toolName = DEFAULT_TOOL_NAME,
    toolVersion = null,
    informationUri = DEFAULT_INFORMATION_URI,
    fallbackUri = DEFAULT_FALLBACK_URI,
    files = null,
  } = {}
) {
  const findings = Array.isArray(result)
    ? result
    : Array.isArray(result?.findings)
      ? result.findings
      : [];
  const fileEntries = Array.isArray(files)
    ? files
    : Array.isArray(result?.files)
      ? result.files
      : [];
  const { activeUris, removedUris } = partitionFileUris(fileEntries);
  const safeFallbackUri = normalizeSarifUri(fallbackUri) ?? DEFAULT_FALLBACK_URI;

  const rules = [];
  const ruleIndexById = new Map();
  const results = [];

  for (const finding of findings) {
    if (!finding || typeof finding !== 'object') continue;
    const ruleId = resolveRuleId(finding);
    const level = resolveLevel(finding.severity);

    let ruleIndex = ruleIndexById.get(ruleId);
    if (ruleIndex === undefined) {
      ruleIndex = rules.length;
      ruleIndexById.set(ruleId, ruleIndex);
      rules.push({
        id: ruleId,
        shortDescription: { text: resolveRuleShortDescription(finding, ruleId) },
        defaultConfiguration: { level },
      });
    } else if (LEVEL_RANK[level] > LEVEL_RANK[rules[ruleIndex].defaultConfiguration.level]) {
      rules[ruleIndex].defaultConfiguration.level = level;
    }

    const directUri = normalizeSarifUri(finding.file);
    const uri =
      directUri ?? resolveAnchorUri(finding, ruleId, activeUris, removedUris, safeFallbackUri);
    const region = directUri ? buildRegion(finding) : null;
    const properties = buildProperties(finding, !directUri);

    results.push({
      ruleId,
      ruleIndex,
      level,
      message: { text: resolveResultMessage(finding, ruleId) },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri },
            ...(region ? { region } : {}),
          },
        },
      ],
      ...(properties ? { properties } : {}),
    });
  }

  const name = typeof toolName === 'string' && toolName.trim() ? toolName.trim() : DEFAULT_TOOL_NAME;
  const infoUri =
    typeof informationUri === 'string' && informationUri.trim()
      ? informationUri.trim()
      : DEFAULT_INFORMATION_URI;
  const version =
    typeof toolVersion === 'string' && toolVersion.trim() ? toolVersion.trim() : null;

  return {
    $schema: SARIF_SCHEMA_URI,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name,
            ...(version ? { version } : {}),
            informationUri: infoUri,
            rules,
          },
        },
        results,
      },
    ],
  };
}
