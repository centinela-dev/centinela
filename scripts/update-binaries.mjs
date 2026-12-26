import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_ASSET_BYTES = 100 * 1024 * 1024;
export const MAX_ASSET_REDIRECTS = 5;
const DAY_MS = 86_400_000;
const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_ASSET_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const UNSAFE_URL_RE = /(?:^|\/)\.\.?(?:\/|$)|%2e|%2f|%5c|[\\?#]/i;

export const BINARIES = {
  typos: {
    repo: 'crate-ci/typos',
    stepName: 'Install typos',
    envVar: 'TYPOS_VERSION',
    tagPattern: /^v\d+\.\d+\.\d+$/,
    targets: [
      'x86_64-unknown-linux-musl',
      'aarch64-unknown-linux-musl',
      'aarch64-apple-darwin',
      'x86_64-apple-darwin',
    ],
    assetName: (version, target) => `typos-${version}-${target}.tar.gz`,
  },
  'ast-grep': {
    repo: 'ast-grep/ast-grep',
    stepName: 'Install ast-grep',
    envVar: 'AST_GREP_VERSION',
    tagPattern: /^\d+\.\d+\.\d+$/,
    targets: [
      'x86_64-unknown-linux-musl',
      'aarch64-unknown-linux-musl',
      'aarch64-apple-darwin',
      'x86_64-apple-darwin',
    ],
    assetName: (_version, target) => `app-${target}.zip`,
  },
};

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseSemver(value) {
  if (typeof value !== 'string') throw new Error(`Invalid semver: ${String(value)}`);
  const match = value.match(SEMVER_RE);
  if (!match) throw new Error(`Invalid semver: ${value}`);
  return [Number.parseInt(match[1], 10), Number.parseInt(match[2], 10), Number.parseInt(match[3], 10)];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function findStepRange(lines, stepName) {
  const headerRe = new RegExp(`^(\\s*)-\\s+name:\\s*${escapeRegex(stepName)}\\s*$`);
  const matches = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(headerRe);
    if (m) matches.push({ start: i, indent: m[1].length });
  }
  if (matches.length !== 1) {
    throw new Error(`Expected exactly 1 step named "${stepName}", found ${matches.length}`);
  }
  const { start, indent } = matches[0];
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const leading = line.match(/^\s*/)[0].length;
    if (leading <= indent) {
      end = i;
      break;
    }
  }
  return { start, end };
}

export function parseActionBinaries(actionYml) {
  if (typeof actionYml !== 'string' || !actionYml.trim()) {
    throw new Error('action.yml content is empty (missing "Install typos" step)');
  }
  const lines = actionYml.split('\n');
  const parsed = {};

  for (const [tool, spec] of Object.entries(BINARIES)) {
    const { start, end } = findStepRange(lines, spec.stepName);
    const envRe = new RegExp(`^\\s*${escapeRegex(spec.envVar)}:\\s*([^\\s#]+)\\s*$`);
    const versionMatches = [];
    for (let i = start; i < end; i++) {
      const m = lines[i].match(envRe);
      if (m) versionMatches.push(m[1]);
    }
    if (versionMatches.length !== 1) {
      throw new Error(`Expected exactly 1 ${spec.envVar} in "${spec.stepName}", found ${versionMatches.length}`);
    }
    const version = versionMatches[0];
    if (!spec.tagPattern.test(version)) {
      throw new Error(`Invalid ${spec.envVar} value "${version}" in "${spec.stepName}"`);
    }

    const checksums = {};
    for (let i = start; i < end; i++) {
      const targetMatch = lines[i].match(/^\s*target="([^"]+)"\s*$/);
      if (!targetMatch) continue;
      const target = targetMatch[1];
      if (Object.hasOwn(checksums, target)) {
        throw new Error(`Duplicate target "${target}" in "${spec.stepName}"`);
      }
      const nextLine = lines[i + 1] ?? '';
      const expectedMatch = nextLine.match(/^\s*expected="([^"]*)"\s*$/);
      if (!expectedMatch || !SHA256_RE.test(expectedMatch[1])) {
        throw new Error(`Missing or invalid SHA256 checksum for target "${target}" in "${spec.stepName}"`);
      }
      checksums[target] = expectedMatch[1];
    }

    for (const target of spec.targets) {
      if (!Object.hasOwn(checksums, target)) {
        throw new Error(`Missing required target "${target}" in "${spec.stepName}"`);
      }
    }
    parsed[tool] = { version, checksums };
  }

  return parsed;
}

export function parseExpectedDigest(digest) {
  if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) {
    return null;
  }
  return digest.slice('sha256:'.length);
}

function validateInitialAssetUrl({ url, expectedPrefix, expectedAssetName }) {
  if (
    typeof url !== 'string' ||
    typeof expectedPrefix !== 'string' ||
    !expectedPrefix.startsWith('https://github.com/') ||
    !expectedPrefix.endsWith('/') ||
    UNSAFE_URL_RE.test(url)
  ) {
    throw new Error(`Unexpected download URL: ${String(url)}`);
  }

  if (expectedAssetName !== undefined) {
    if (
      typeof expectedAssetName !== 'string' ||
      !expectedAssetName ||
      expectedAssetName.includes('/') ||
      UNSAFE_URL_RE.test(expectedAssetName) ||
      url !== `${expectedPrefix}${expectedAssetName}`
    ) {
      throw new Error(`Unexpected download URL: ${url}`);
    }
  } else {
    if (!url.startsWith(expectedPrefix)) {
      throw new Error(`Unexpected download URL: ${url}`);
    }
    const tail = url.slice(expectedPrefix.length);
    if (!tail || tail.includes('/')) {
      throw new Error(`Unexpected download URL: ${url}`);
    }
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Unexpected download URL: ${url}`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'github.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.href !== url
  ) {
    throw new Error(`Unexpected download URL: ${url}`);
  }
}

function validateAllowedAssetUrl(rawUrl, baseUrl) {
  let parsed;
  try {
    parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
  } catch {
    throw new Error(`Invalid redirect URL: ${String(rawUrl)}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS redirect URL: ${parsed.origin}${parsed.pathname}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`Refusing redirect URL with credentials: ${parsed.origin}${parsed.pathname}`);
  }
  if (parsed.port !== '') {
    throw new Error(`Refusing redirect URL with non-default port: ${parsed.origin}${parsed.pathname}`);
  }
  if (!ALLOWED_ASSET_HOSTS.has(parsed.hostname)) {
    throw new Error(`Refusing redirect to disallowed host "${parsed.hostname}": ${parsed.origin}${parsed.pathname}`);
  }
  return parsed.href;
}

function isAssetOldEnough(asset, { assetName, repo, tag, minAgeMs, now }) {
  const hasUpdatedAt = asset.updated_at !== undefined && asset.updated_at !== null;
  const hasCreatedAt = asset.created_at !== undefined && asset.created_at !== null;
  if (!hasUpdatedAt && !hasCreatedAt) {
    throw new Error(`Missing asset timestamps for "${assetName}" in ${repo}@${tag}`);
  }
  const timestamps = [];
  if (hasUpdatedAt) timestamps.push(['updated_at', asset.updated_at]);
  if (hasCreatedAt) timestamps.push(['created_at', asset.created_at]);
  for (const [field, ts] of timestamps) {
    if (typeof ts !== 'string' || !Number.isFinite(Date.parse(ts))) {
      throw new Error(`Invalid asset ${field} timestamp for "${assetName}" in ${repo}@${tag}: ${String(ts)}`);
    }
    if (now - Date.parse(ts) < minAgeMs) {
      return false;
    }
  }
  return true;
}

export async function fetchEligibleRelease({
  spec,
  currentVersion,
  token = '',
  fetchImpl = fetch,
  minAgeDays = 14,
  now = Date.now(),
}) {
  if (!Number.isFinite(minAgeDays) || minAgeDays < 0) {
    throw new Error(`Invalid minAgeDays: ${minAgeDays}`);
  }
  const url = `https://api.github.com/repos/${spec.repo}/releases?per_page=100`;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'centinela-binary-updater',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    throw new Error(`GitHub releases request failed for ${spec.repo}: HTTP ${res.status}`);
  }
  const releases = await res.json();
  if (!Array.isArray(releases)) {
    throw new Error(`Unexpected releases payload for ${spec.repo}: expected array`);
  }

  const newer = releases
    .filter(
      r =>
        r &&
        r.draft === false &&
        r.prerelease === false &&
        typeof r.tag_name === 'string' &&
        spec.tagPattern.test(r.tag_name) &&
        typeof r.published_at === 'string' &&
        Number.isFinite(Date.parse(r.published_at)) &&
        compareSemver(r.tag_name, currentVersion) > 0
    )
    .sort((a, b) => compareSemver(b.tag_name, a.tag_name));

  if (newer.length === 0) {
    return { skipped: 'up-to-date', version: currentVersion };
  }

  const minAgeMs = minAgeDays * DAY_MS;
  let chosen = null;
  let chosenAssets = null;
  for (const candidate of newer) {
    if (minAgeDays > 0 && now - Date.parse(candidate.published_at) < minAgeMs) {
      continue;
    }
    if (!Array.isArray(candidate.assets)) {
      throw new Error(`Release ${spec.repo}@${candidate.tag_name} has no assets list`);
    }
    const targetAssets = [];
    let assetsOldEnough = true;
    for (const target of spec.targets) {
      const assetName = spec.assetName(candidate.tag_name, target);
      const asset = candidate.assets.find(a => a && a.name === assetName);
      if (!asset) {
        throw new Error(`Missing asset "${assetName}" in ${spec.repo}@${candidate.tag_name}`);
      }
      if (
        minAgeDays > 0 &&
        !isAssetOldEnough(asset, { assetName, repo: spec.repo, tag: candidate.tag_name, minAgeMs, now })
      ) {
        assetsOldEnough = false;
        break;
      }
      targetAssets.push({ target, assetName, asset });
    }
    if (!assetsOldEnough) {
      continue;
    }
    chosen = candidate;
    chosenAssets = targetAssets;
    break;
  }

  if (!chosen) {
    return { skipped: 'cooldown', version: newer[0].tag_name, publishedAt: newer[0].published_at };
  }

  const expectedPrefix = `https://github.com/${spec.repo}/releases/download/${chosen.tag_name}/`;
  const assets = {};
  for (const { target, assetName, asset } of chosenAssets) {
    validateInitialAssetUrl({
      url: asset.browser_download_url,
      expectedPrefix,
      expectedAssetName: assetName,
    });
    if (!parseExpectedDigest(asset.digest)) {
      throw new Error(
        `Missing or invalid SHA256 digest for asset "${assetName}" in ${spec.repo}@${chosen.tag_name}: ${String(asset.digest)}`
      );
    }
    assets[target] = {
      name: assetName,
      url: asset.browser_download_url,
      digest: asset.digest,
    };
  }

  return {
    skipped: null,
    version: chosen.tag_name,
    publishedAt: chosen.published_at,
    htmlUrl: `https://github.com/${spec.repo}/releases/tag/${chosen.tag_name}`,
    expectedPrefix,
    assets,
  };
}

export async function downloadAndVerifyAsset({
  url,
  expectedDigest,
  expectedPrefix,
  expectedAssetName,
  fetchImpl = fetch,
  maxBytes = MAX_ASSET_BYTES,
  maxRedirects = MAX_ASSET_REDIRECTS,
}) {
  validateInitialAssetUrl({ url, expectedPrefix, expectedAssetName });
  const expected = parseExpectedDigest(expectedDigest);
  if (!expected) {
    throw new Error(`Missing or malformed expected digest: ${String(expectedDigest)}`);
  }

  let currentUrl = url;
  let res = null;
  for (let redirects = 0; ; redirects++) {
    res = await fetchImpl(currentUrl, {
      headers: { 'User-Agent': 'centinela-binary-updater' },
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000),
    });

    if (REDIRECT_STATUSES.has(res.status)) {
      await Promise.resolve(res.body?.cancel?.()).catch(() => {});
      if (redirects >= maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects}) while downloading ${url}`);
      }
      const location = res.headers?.get?.('location');
      if (!location || typeof location !== 'string') {
        throw new Error(`Redirect response (HTTP ${res.status}) missing Location header for ${currentUrl}`);
      }
      currentUrl = validateAllowedAssetUrl(location, currentUrl);
      continue;
    }
    break;
  }

  if (!res.ok) {
    await Promise.resolve(res.body?.cancel?.()).catch(() => {});
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  if (res.url) {
    try {
      validateAllowedAssetUrl(res.url);
    } catch (err) {
      await Promise.resolve(res.body?.cancel?.()).catch(() => {});
      throw err;
    }
  }

  const hash = createHash('sha256');
  let totalBytes = 0;

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new Error(`Asset size exceeds limit of ${maxBytes} bytes: ${url}`);
        }
        hash.update(chunk);
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    totalBytes = buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new Error(`Asset size exceeds limit of ${maxBytes} bytes: ${url}`);
    }
    hash.update(buf);
  }

  if (totalBytes === 0) {
    throw new Error(`Downloaded asset is empty: ${url}`);
  }

  const actual = hash.digest('hex');
  if (actual !== expected) {
    throw new Error(`SHA256 digest mismatch for ${url}: expected ${expected}, got ${actual}`);
  }
  return actual;
}

export function applyBinaryUpdates(actionYml, updates) {
  const lines = actionYml.split('\n');

  for (const [tool, update] of Object.entries(updates)) {
    const spec = BINARIES[tool];
    if (!spec) throw new Error(`Unknown binary tool: ${tool}`);
    if (typeof update?.version !== 'string' || !spec.tagPattern.test(update.version)) {
      throw new Error(`Invalid version "${update?.version}" for ${tool}`);
    }
    for (const target of spec.targets) {
      const digest = update.checksums?.[target];
      if (typeof digest !== 'string' || !SHA256_RE.test(digest)) {
        throw new Error(`Invalid SHA256 digest for ${tool}/${target}: ${String(digest)}`);
      }
    }

    const { start, end } = findStepRange(lines, spec.stepName);
    const envRe = new RegExp(`^(\\s*${escapeRegex(spec.envVar)}:\\s*)([^\\s#]+)(\\s*)$`);
    let envReplaced = 0;
    for (let i = start; i < end; i++) {
      const m = lines[i].match(envRe);
      if (m) {
        lines[i] = `${m[1]}${update.version}${m[3]}`;
        envReplaced++;
      }
    }
    if (envReplaced !== 1) {
      throw new Error(`Failed to update ${spec.envVar} in "${spec.stepName}" (matched ${envReplaced})`);
    }

    const replacedTargets = new Set();
    for (let i = start; i < end; i++) {
      const targetMatch = lines[i].match(/^\s*target="([^"]+)"\s*$/);
      if (!targetMatch) continue;
      const target = targetMatch[1];
      if (!Object.hasOwn(update.checksums, target)) continue;
      const nextLine = lines[i + 1] ?? '';
      const expectedMatch = nextLine.match(/^(\s*expected=")([^"]*)("\s*)$/);
      if (!expectedMatch) {
        throw new Error(`Missing expected= line after target="${target}" in "${spec.stepName}"`);
      }
      lines[i + 1] = `${expectedMatch[1]}${update.checksums[target]}${expectedMatch[3]}`;
      replacedTargets.add(target);
    }

    for (const target of spec.targets) {
      if (!replacedTargets.has(target)) {
        throw new Error(`Failed to update checksum for ${tool}/${target}`);
      }
    }
  }

  const next = lines.join('\n');
  const reparsed = parseActionBinaries(next);
  for (const [tool, update] of Object.entries(updates)) {
    if (reparsed[tool].version !== update.version) {
      throw new Error(`Round-trip verification failed for ${tool} version`);
    }
    for (const target of BINARIES[tool].targets) {
      if (reparsed[tool].checksums[target] !== update.checksums[target]) {
        throw new Error(`Round-trip verification failed for ${tool}/${target} checksum`);
      }
    }
  }
  return next;
}

function buildPrTitle(updates) {
  if (updates.length === 1) {
    return `chore(deps): update ${updates[0].tool} to ${updates[0].to}`;
  }
  return `chore(deps): update ${updates.map(u => u.tool).join(' and ')}`;
}

function buildPrBody(updates) {
  const rows = updates.map(u => {
    const publishedDate = new Date(Date.parse(u.publishedAt)).toISOString().slice(0, 10);
    return `| \`${u.tool}\` | \`${u.from}\` | \`${u.to}\` | ${publishedDate} | [${u.repo}@${u.to}](${u.htmlUrl}) |`;
  });
  return [
    'Automated update of SHA256-pinned binary downloads in `action.yml`.',
    '',
    '| Tool | Previous | New | Published | Release |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    'All four runner platform archives (`x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl`, `aarch64-apple-darwin`, `x86_64-apple-darwin`) were downloaded over HTTPS and verified by SHA256 digest.',
    '',
    '> [!NOTE]',
    '> Pull requests opened with `GITHUB_TOKEN` wait for workflow approval in the merge box before CI runs. Approve pending workflow runs before merging.',
    '',
  ].join('\n');
}

export async function planBinaryUpdates({
  actionYml,
  token = '',
  fetchImpl = fetch,
  minAgeDays = 14,
  now = Date.now(),
}) {
  const current = parseActionBinaries(actionYml);
  const updates = [];
  const updatesMap = {};
  const skipped = [];

  for (const [tool, spec] of Object.entries(BINARIES)) {
    const release = await fetchEligibleRelease({
      spec,
      currentVersion: current[tool].version,
      token,
      fetchImpl,
      minAgeDays,
      now,
    });
    if (release.skipped) {
      skipped.push({
        tool,
        reason: release.skipped,
        current: current[tool].version,
        latest: release.version,
        ...(release.publishedAt ? { publishedAt: release.publishedAt } : {}),
      });
      continue;
    }

    const entries = await Promise.all(
      spec.targets.map(async target => {
        const asset = release.assets[target];
        const sha256 = await downloadAndVerifyAsset({
          url: asset.url,
          expectedDigest: asset.digest,
          expectedPrefix: release.expectedPrefix,
          expectedAssetName: asset.name,
          fetchImpl,
        });
        return [target, sha256];
      })
    );
    const checksums = Object.fromEntries(entries);
    updatesMap[tool] = { version: release.version, checksums };
    updates.push({
      tool,
      repo: spec.repo,
      from: current[tool].version,
      to: release.version,
      publishedAt: release.publishedAt,
      htmlUrl: release.htmlUrl,
      checksums,
    });
  }

  if (updates.length === 0) {
    return { changed: false, updates: [], skipped, nextActionYml: actionYml, title: '', body: '' };
  }

  const nextActionYml = applyBinaryUpdates(actionYml, updatesMap);
  return {
    changed: true,
    updates,
    skipped,
    nextActionYml,
    title: buildPrTitle(updates),
    body: buildPrBody(updates),
  };
}

function parseCliArgs(argv) {
  const opts = {
    write: false,
    check: false,
    minAgeDays: 14,
    json: false,
    bodyFile: '',
    file: 'action.yml',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      opts.check = true;
    } else if (arg === '--write') {
      opts.write = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--min-age-days') {
      const next = argv[++i];
      if (next == null || !/^\d+$/.test(next)) {
        throw new Error(`Invalid --min-age-days value: ${String(next)}`);
      }
      opts.minAgeDays = Number.parseInt(next, 10);
    } else if (arg === '--body-file') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --body-file');
      opts.bodyFile = next;
    } else if (arg === '--file') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --file');
      opts.file = next;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  if (opts.check && opts.write) {
    throw new Error('Cannot combine --check and --write');
  }
  return opts;
}

export async function runCli(
  argv,
  {
    fetchImpl = fetch,
    env = process.env,
    now = Date.now(),
    writeStdout = s => process.stdout.write(s),
  } = {}
) {
  const opts = parseCliArgs(argv);
  const actionYml = await readFile(opts.file, 'utf8');
  const token = env.GH_TOKEN || env.GITHUB_TOKEN || '';
  const plan = await planBinaryUpdates({
    actionYml,
    token,
    fetchImpl,
    minAgeDays: opts.minAgeDays,
    now,
  });

  if (opts.write && plan.changed) {
    await writeFile(opts.file, plan.nextActionYml, 'utf8');
  }
  if (opts.bodyFile) {
    await writeFile(opts.bodyFile, plan.body, 'utf8');
  }

  if (opts.json) {
    writeStdout(
      `${JSON.stringify({ changed: plan.changed, title: plan.title, updates: plan.updates, skipped: plan.skipped }, null, 2)}\n`
    );
  } else if (plan.changed) {
    for (const u of plan.updates) {
      writeStdout(`${opts.write ? 'Updated' : 'Update available'}: ${u.tool} ${u.from} -> ${u.to}\n`);
    }
  } else {
    const notes = plan.skipped.map(s => `${s.tool} (${s.reason}${s.latest ? `: ${s.latest}` : ''})`).join(', ');
    writeStdout(`No eligible binary updates: ${notes}\n`);
  }

  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    err => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = 1;
    }
  );
}
