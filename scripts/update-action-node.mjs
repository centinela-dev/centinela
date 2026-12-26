import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

export const REQUIRED_NODE_FILES = ['linux-x64', 'linux-arm64', 'osx-arm64-tar', 'osx-x64-tar'];
export const NODE_INDEX_URL = 'https://nodejs.org/dist/index.json';
export const MAX_INDEX_BYTES = 10 * 1024 * 1024;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const INDEX_VERSION_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SETUP_NODE_STEP_RE = /^(\s*)-\s+name:\s*['"]?Setup Node\.js['"]?\s*(?:#.*)?$/;

function assertNoNewlines(label, value) {
  if (/[\r\n]/.test(value)) {
    throw new Error(`${label} must not contain newline characters`);
  }
}

export function parseMajorLine(text) {
  const trimmed = String(text ?? '').trim();
  if (!/^\d+$/.test(trimmed) || Number(trimmed) <= 0) {
    throw new Error(`Expected a positive major Node.js version in .nvmrc, got: ${JSON.stringify(trimmed)}`);
  }
  return Number(trimmed);
}

function locateSetupNodeStep(yml) {
  const rawLines = String(yml).split('\n');
  const lines = rawLines.map(line => line.replace(/\r$/, ''));

  const start = lines.findIndex(line => SETUP_NODE_STEP_RE.test(line));
  if (start < 0) {
    throw new Error('Could not find "- name: Setup Node.js" step in action.yml');
  }
  const stepIndent = lines[start].match(SETUP_NODE_STEP_RE)[1].length;

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent < stepIndent) {
      end = i;
      break;
    }
    if (indent === stepIndent && line.slice(indent).startsWith('- ')) {
      end = i;
      break;
    }
  }

  let versionLineIndex = -1;
  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^\s*node-version-file\s*:/.test(line)) {
      throw new Error('Setup Node.js step must not set node-version-file');
    }
    if (/^\s*check-latest\s*:/.test(line)) {
      throw new Error('Setup Node.js step must not set check-latest');
    }
    if (/^\s*node-version\s*:/.test(line)) {
      if (versionLineIndex >= 0) {
        throw new Error('Setup Node.js step declares node-version more than once');
      }
      versionLineIndex = i;
    }
  }

  if (versionLineIndex < 0) {
    throw new Error('Setup Node.js step is missing node-version');
  }

  const line = lines[versionLineIndex];
  const match = line.match(
    /^(\s*node-version:\s*)(?:(['"])([^'"]*)\2|([^\s#]+))(\s*(?:#.*)?)$/
  );
  if (!match) {
    throw new Error(`Invalid node-version value in Setup Node.js step: ${line.trim()}`);
  }
  const [, prefix, quote = '', quotedValue, unquotedValue, suffix] = match;
  const version = quote ? quotedValue : unquotedValue;
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Setup Node.js node-version must be an exact X.Y.Z version, got: ${version}`);
  }

  const hasCr = rawLines[versionLineIndex].endsWith('\r');
  return { rawLines, versionLineIndex, prefix, quote, version, suffix, hasCr };
}

export function parseActionNodePin(yml) {
  return locateSetupNodeStep(yml).version;
}

export function replaceActionNodePin(yml, nextVersion) {
  if (!SEMVER_RE.test(String(nextVersion ?? ''))) {
    throw new Error(`Replacement Node.js version must be exact X.Y.Z, got: ${nextVersion}`);
  }
  const { rawLines, versionLineIndex, prefix, quote, suffix, hasCr } = locateSetupNodeStep(yml);
  const updated = rawLines.slice();
  updated[versionLineIndex] = `${prefix}${quote}${nextVersion}${quote}${suffix}${hasCr ? '\r' : ''}`;
  return updated.join('\n');
}

export function compareSemver(a, b) {
  const ma = String(a).match(SEMVER_RE);
  const mb = String(b).match(SEMVER_RE);
  if (!ma || !mb) {
    throw new Error(`Invalid semver comparison: ${a} vs ${b}`);
  }
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function selectLatestForLine(index, major, current) {
  if (!Array.isArray(index) || index.length === 0) {
    throw new Error('Node.js release index must be a non-empty array');
  }
  if (!Number.isInteger(major) || major <= 0) {
    throw new Error(`Invalid Node.js major line: ${major}`);
  }
  if (!SEMVER_RE.test(String(current ?? ''))) {
    throw new Error(`Current Node.js pin must be exact X.Y.Z, got: ${current}`);
  }

  const currentMajor = Number(current.split('.')[0]);
  if (currentMajor !== major) {
    throw new Error(
      `action.yml pins Node.js ${current} (major ${currentMajor}), which does not match .nvmrc major line ${major}`
    );
  }

  const byVersion = new Map();
  for (const entry of index) {
    if (!entry || typeof entry.version !== 'string') continue;
    const match = entry.version.match(INDEX_VERSION_RE);
    if (!match || Number(match[1]) !== major) continue;
    const version = `${match[1]}.${match[2]}.${match[3]}`;
    const files = Array.isArray(entry.files) ? entry.files : [];
    const missingFiles = REQUIRED_NODE_FILES.filter(file => !files.includes(file));
    const parsed = {
      version,
      date: typeof entry.date === 'string' && ISO_DATE_RE.test(entry.date) ? entry.date : '',
      security: entry.security === true,
      complete: missingFiles.length === 0,
      missingFiles,
    };
    const existing = byVersion.get(version);
    if (!existing || (!existing.complete && parsed.complete)) {
      byVersion.set(version, parsed);
    }
  }

  const releases = [...byVersion.values()];
  const completeReleases = releases
    .filter(r => r.complete)
    .sort((a, b) => compareSemver(b.version, a.version));

  if (completeReleases.length === 0) {
    throw new Error(
      `No complete Node.js ${major}.x release with all required platforms (${REQUIRED_NODE_FILES.join(', ')}) found in index`
    );
  }

  const latestEntry = completeReleases[0];
  if (compareSemver(current, latestEntry.version) > 0) {
    throw new Error(
      `Current action.yml pin ${current} is ahead of latest complete Node.js ${major}.x release ${latestEntry.version} (downgrade refused)`
    );
  }

  const needsUpdate = compareSemver(latestEntry.version, current) > 0;
  const securityReleases = releases
    .filter(
      r =>
        r.security &&
        compareSemver(r.version, current) > 0 &&
        compareSemver(r.version, latestEntry.version) <= 0
    )
    .sort((a, b) => compareSemver(a.version, b.version))
    .map(r => r.version);

  const skippedIncomplete = releases
    .filter(r => !r.complete && compareSemver(r.version, latestEntry.version) > 0)
    .sort((a, b) => compareSemver(a.version, b.version))
    .map(({ version, date, security, missingFiles }) => ({
      version,
      date,
      security,
      missingFiles,
    }));

  return {
    major,
    current,
    latest: latestEntry.version,
    releaseDate: latestEntry.date,
    needsUpdate,
    isSecurity: securityReleases.length > 0,
    securityReleases,
    skippedIncomplete,
    hasSkippedSecurity: skippedIncomplete.some(r => r.security),
  };
}

export async function fetchNodeReleaseIndex({
  url = NODE_INDEX_URL,
  fetchImpl = fetch,
  timeoutMs = 15_000,
  maxBytes = MAX_INDEX_BYTES,
} = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`maxBytes must be a positive integer, got: ${maxBytes}`);
  }
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
    headers: { accept: 'application/json' },
  });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`Failed to fetch Node.js release index (${url}): HTTP ${response.status}`);
  }

  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== '') {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(
        `Node.js release index (${url}) Content-Length ${contentLength} exceeds ${maxBytes} bytes limit`
      );
    }
  }

  let rawText;
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel('Response exceeded maximum byte limit').catch(() => {});
          throw new Error(
            `Node.js release index (${url}) exceeded maximum size of ${maxBytes} bytes`
          );
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    rawText = Buffer.concat(chunks, totalBytes).toString('utf8');
  } else {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(
        `Node.js release index (${url}) exceeded maximum size of ${maxBytes} bytes`
      );
    }
    rawText = buf.toString('utf8');
  }

  const data = JSON.parse(rawText);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`Node.js release index (${url}) returned empty or non-array JSON`);
  }
  return data;
}

export function formatPrMetadata({
  current,
  latest,
  releaseDate = '',
  isSecurity = false,
  securityReleases = [],
}) {
  if (!SEMVER_RE.test(String(current ?? '')) || !SEMVER_RE.test(String(latest ?? ''))) {
    throw new Error(`formatPrMetadata requires exact X.Y.Z versions, got ${current} -> ${latest}`);
  }
  const normalizedDate = String(releaseDate ?? '');
  if (normalizedDate !== '' && !ISO_DATE_RE.test(normalizedDate)) {
    throw new Error(
      `formatPrMetadata requires empty or YYYY-MM-DD releaseDate, got: ${normalizedDate}`
    );
  }
  if (!Array.isArray(securityReleases)) {
    throw new Error('formatPrMetadata requires securityReleases to be an array');
  }
  for (const version of securityReleases) {
    if (!SEMVER_RE.test(String(version ?? ''))) {
      throw new Error(
        `formatPrMetadata requires exact X.Y.Z securityReleases entries, got: ${version}`
      );
    }
  }

  const commitMessage = isSecurity
    ? `fix(action): [security] pin Node.js to ${latest}`
    : `chore(action): pin Node.js to ${latest}`;
  const title = commitMessage;
  assertNoNewlines('PR title', title);
  assertNoNewlines('commit message', commitMessage);

  const lines = [];
  if (isSecurity) {
    const listed = securityReleases.length ? securityReleases.join(', ') : latest;
    lines.push(
      '> [!WARNING]',
      `> Includes Node.js security release(s): \`${listed}\`.`,
      '> Action consumers receive Node.js security updates once a new Centinela release is published and the `v1` tag moves.',
      ''
    );
  }

  const dateSuffix = normalizedDate ? ` (released ${normalizedDate})` : '';
  lines.push(
    `Updates the pinned Node.js runtime in \`action.yml\` (\`Setup Node.js\`) from \`${current}\` to \`${latest}\`${dateSuffix}.`,
    '',
    '- `.nvmrc` remains major-only for local development and CI.',
    `- Release notes: https://nodejs.org/en/blog/release/v${latest}`,
    `- GitHub release: https://github.com/nodejs/node/releases/tag/v${latest}`,
    '',
    '### CI note',
    '',
    '`ci.yml` runs automatically when this PR is opened with the Centinela GitHub App token. If opened with the `GITHUB_TOKEN` fallback, click **Approve workflows to run** in the merge box to trigger CI.',
    ''
  );

  return { title, commitMessage, body: lines.join('\n') };
}

function writeGithubOutput(outputPath, entries) {
  const lines = [];
  for (const [key, rawValue] of Object.entries(entries)) {
    const value = String(rawValue ?? '');
    assertNoNewlines(`GITHUB_OUTPUT key ${key}`, key);
    assertNoNewlines(`GITHUB_OUTPUT value for ${key}`, value);
    lines.push(`${key}=${value}\n`);
  }
  appendFileSync(outputPath, lines.join(''), 'utf8');
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      action: { type: 'string', default: 'action.yml' },
      nvmrc: { type: 'string', default: '.nvmrc' },
      'index-url': { type: 'string', default: NODE_INDEX_URL },
      write: { type: 'boolean', default: false },
      'expect-version': { type: 'string' },
      'pr-body-file': { type: 'string' },
      'github-output': { type: 'string' },
    },
  });

  if (values['github-output'] !== undefined && !values['github-output'].trim()) {
    throw new Error('--github-output requires a non-empty file path');
  }
  if (values['pr-body-file'] !== undefined && !values['pr-body-file'].trim()) {
    throw new Error('--pr-body-file requires a non-empty file path');
  }
  if (values['expect-version'] !== undefined && !SEMVER_RE.test(values['expect-version'])) {
    throw new Error(`--expect-version must be exact X.Y.Z, got: ${values['expect-version']}`);
  }

  const actionContent = readFileSync(values.action, 'utf8');
  const major = parseMajorLine(readFileSync(values.nvmrc, 'utf8'));
  const current = parseActionNodePin(actionContent);
  const index = await fetchNodeReleaseIndex({
    url: values['index-url'],
    fetchImpl: deps.fetchImpl ?? fetch,
  });

  const result = selectLatestForLine(index, major, current);

  for (const skipped of result.skippedIncomplete) {
    console.log(
      `::warning::Skipping incomplete Node.js ${skipped.version} release (missing platforms: ${skipped.missingFiles.join(', ')})`
    );
  }
  if (result.hasSkippedSecurity) {
    const secSkipped = result.skippedIncomplete
      .filter(r => r.security)
      .map(r => r.version)
      .join(', ');
    const message = `Newer Node.js security release(s) (${secSkipped}) are missing required platform tarballs; retrying on next run.`;
    console.log(`::error::${message}`);
    throw new Error(message);
  }

  if (values['expect-version'] && result.latest !== values['expect-version']) {
    throw new Error(
      `Expected Node.js ${values['expect-version']} but release index resolved ${result.latest}`
    );
  }

  const metadata = formatPrMetadata(result);

  if (values.write && result.needsUpdate) {
    const nextAction = replaceActionNodePin(actionContent, result.latest);
    writeFileSync(values.action, nextAction, 'utf8');
  }
  if (values['pr-body-file']) {
    writeFileSync(values['pr-body-file'], metadata.body, 'utf8');
  }
  if (values['github-output']) {
    writeGithubOutput(values['github-output'], {
      current: result.current,
      latest: result.latest,
      needs_update: result.needsUpdate,
      is_security: result.isSecurity,
      security_versions: result.securityReleases.join(','),
      release_date: result.releaseDate,
      pr_title: metadata.title,
      commit_message: metadata.commitMessage,
    });
  }

  console.log(
    JSON.stringify({
      major: result.major,
      current: result.current,
      latest: result.latest,
      releaseDate: result.releaseDate,
      needsUpdate: result.needsUpdate,
      isSecurity: result.isSecurity,
      securityReleases: result.securityReleases,
    })
  );
  return { ...result, metadata };
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
