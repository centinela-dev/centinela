/**
 * Multi-ecosystem dependency change extraction and registry metadata lookup
 * (npm, Go, Rust/Cargo, SwiftPM) using WinterCG/Worker-safe Web APIs only.
 */

const DAY = 86_400_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_DEADLINE_MS = 45_000;
const CRATES_IO_MIN_INTERVAL_MS = 1_000;
const CRATES_IO_USER_AGENT = 'centinela (https://github.com/centinela-dev/centinela)';
const GITHUB_API = 'https://api.github.com';
const GITHUB_API_HEADERS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'centinela',
};

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
// Overrides and resolutions redirect what gets installed just like a direct dependency.
const OVERRIDE_FIELDS = [
  ['overrides', manifest => manifest?.overrides],
  ['pnpm.overrides', manifest => manifest?.pnpm?.overrides],
  ['resolutions', manifest => manifest?.resolutions],
];

const CRATES_IO_SOURCES = new Set([
  'registry+https://github.com/rust-lang/crates.io-index',
  'sparse+https://index.crates.io/',
]);

class DeadlineError extends Error {
  constructor(message = 'dependency lookup deadline exceeded') {
    super(message);
    this.name = 'DeadlineError';
  }
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function dirOf(filePath) {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? '' : filePath.slice(0, idx);
}

function isAncestorOrSameDir(parentDir, childDir) {
  return parentDir === '' || childDir === parentDir || childDir.startsWith(`${parentDir}/`);
}

function remainingBudgetMs(lookupCtx) {
  if (!lookupCtx) return DEFAULT_REQUEST_TIMEOUT_MS;
  return lookupCtx.deadlineAt - lookupCtx.clock();
}

function requestTimeoutMs(lookupCtx) {
  const remaining = remainingBudgetMs(lookupCtx);
  if (remaining <= 0) throw new DeadlineError();
  return Math.max(1, Math.min(DEFAULT_REQUEST_TIMEOUT_MS, Math.floor(remaining)));
}

async function raceWithDeadline(promise, lookupCtx) {
  const remaining = remainingBudgetMs(lookupCtx);
  if (remaining <= 0) {
    promise.catch(() => {});
    throw new DeadlineError();
  }
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new DeadlineError()),
          Math.max(1, Math.floor(remaining))
        );
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    promise.catch(() => {});
  }
}

export function ageDaysFrom(timestamp, now = Date.now()) {
  if (typeof timestamp !== 'string' || !timestamp) return null;
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((now - ms) / DAY));
}

// ---------------------------------------------------------------------------
// Semver helpers (for Cargo & Swift lockfile reconciliation)
// ---------------------------------------------------------------------------

function parseSemver(raw, { allowV = false } = {}) {
  if (typeof raw !== 'string') return null;
  const pattern = allowV
    ? /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
    : /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
  const m = raw.trim().match(pattern);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

function comparePre(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) < Number(y) ? -1 : 1;
    if (xNum) return -1;
    if (yNum) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePre(a.pre, b.pre);
}

function isWildcard(part) {
  return part === '*' || part === 'x' || part === 'X';
}

function cargoComparatorSatisfies(locked, raw) {
  const part = raw.trim();
  if (!part) return false;
  if (isWildcard(part)) return locked.pre.length === 0;
  const m = part.match(
    /^(=|>=|<=|>|<|~|\^)?\s*(\d+|\*|x|X)(?:\.(\d+|\*|x|X))?(?:\.(\d+|\*|x|X))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  );
  if (!m) return false;
  const op = m[1] || '^';
  if (isWildcard(m[2])) return locked.pre.length === 0;
  const major = Number(m[2]);
  const hasMinor = m[3] !== undefined && !isWildcard(m[3]);
  const hasPatch = m[4] !== undefined && !isWildcard(m[4]);
  const minor = hasMinor ? Number(m[3]) : 0;
  const patch = hasPatch ? Number(m[4]) : 0;
  const pre = m[5] ? m[5].split('.') : [];
  const target = { major, minor, patch, pre };

  if (locked.pre.length > 0) {
    const sameBase = locked.major === major && locked.minor === minor && locked.patch === patch;
    if (!pre.length || !sameBase) return false;
  }

  const cmp = compareSemver(locked, target);
  if (op === '=') {
    if (hasPatch) return cmp === 0;
    if (hasMinor) return locked.major === major && locked.minor === minor;
    return locked.major === major;
  }
  if (op === '>=') return cmp >= 0;
  if (op === '>') {
    if (hasPatch) return cmp > 0;
    if (hasMinor) return compareSemver(locked, { major, minor: minor + 1, patch: 0, pre: [] }) >= 0;
    return compareSemver(locked, { major: major + 1, minor: 0, patch: 0, pre: [] }) >= 0;
  }
  if (op === '<') return cmp < 0;
  if (op === '<=') {
    if (hasPatch) return cmp <= 0;
    if (hasMinor) return compareSemver(locked, { major, minor: minor + 1, patch: 0, pre: [] }) < 0;
    return compareSemver(locked, { major: major + 1, minor: 0, patch: 0, pre: [] }) < 0;
  }
  if (op === '~') {
    if (cmp < 0) return false;
    const upper = hasMinor
      ? { major, minor: minor + 1, patch: 0, pre: [] }
      : { major: major + 1, minor: 0, patch: 0, pre: [] };
    return compareSemver(locked, upper) < 0;
  }
  // Default / caret (^) per Cargo semantics.
  if (cmp < 0) return false;
  let upper;
  if (!hasMinor) {
    upper = { major: major + 1, minor: 0, patch: 0, pre: [] };
  } else if (!hasPatch) {
    upper =
      major > 0
        ? { major: major + 1, minor: 0, patch: 0, pre: [] }
        : { major: 0, minor: minor + 1, patch: 0, pre: [] };
  } else if (major > 0) {
    upper = { major: major + 1, minor: 0, patch: 0, pre: [] };
  } else if (minor > 0) {
    upper = { major: 0, minor: minor + 1, patch: 0, pre: [] };
  } else {
    upper = { major: 0, minor: 0, patch: patch + 1, pre: [] };
  }
  return compareSemver(locked, upper) < 0;
}

export function cargoVersionSatisfies(lockedVersion, requirement) {
  const locked = parseSemver(lockedVersion);
  if (!locked || typeof requirement !== 'string' || !requirement.trim()) return false;
  const parts = requirement.split(',');
  return parts.length > 0 && parts.every(part => cargoComparatorSatisfies(locked, part));
}

// ---------------------------------------------------------------------------
// npm (package.json)
// ---------------------------------------------------------------------------

export function changedDependencies(base, head) {
  const changes = [];
  const fields = [
    ...DEP_FIELDS.map(field => [field, manifest => manifest?.[field]]),
    ...OVERRIDE_FIELDS,
  ];
  for (const [field, read] of fields) {
    const before = read(base) ?? {};
    for (const [name, value] of Object.entries(read(head) ?? {})) {
      const spec = typeof value === 'string' ? value : JSON.stringify(value);
      const previous =
        typeof before[name] === 'string' ? before[name] : JSON.stringify(before[name]);
      if (previous !== spec) changes.push({ name, spec, field });
    }
  }
  return changes;
}

export function pinnedVersion(spec) {
  if (typeof spec !== 'string' || !spec || spec.length > 128) return null;
  if (/^(workspace:|npm:|file:|link:|git|https?:|github:|catalog:)/.test(spec)) return null;
  return spec.match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0] ?? null;
}

function isValidNpmName(name) {
  if (typeof name !== 'string' || !name || name.length > 214) return false;
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) return false;
  const parts = name.split('/');
  if (parts.length === 2) {
    const scope = parts[0].slice(1);
    const pkg = parts[1];
    return scope !== '.' && scope !== '..' && pkg !== '.' && pkg !== '..';
  }
  return name !== '.' && name !== '..';
}

export async function registryInfo(
  name,
  version,
  { fetchImpl = fetch, now = Date.now(), lookupCtx = null } = {}
) {
  if (!isValidNpmName(name) || typeof version !== 'string' || !version) {
    return { license: null, ageDays: null };
  }
  const url = `https://registry.npmjs.org/${name.replace('/', '%2f')}`;
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(requestTimeoutMs(lookupCtx)) });
    if (!response.ok) return { license: null, ageDays: null };
    const doc = await response.json();
    const manifest = doc.versions?.[version];
    const license =
      typeof manifest?.license === 'string' ? manifest.license : (manifest?.license?.type ?? null);
    const published = doc.time?.[version];
    return { license, ageDays: ageDaysFrom(published, now) };
  } catch (error) {
    if (error instanceof DeadlineError) throw error;
    return { license: null, ageDays: null };
  }
}

export const npmSource = {
  ecosystem: 'npm',
  pack: null,
  matches: filename => filename === 'package.json' || filename.endsWith('/package.json'),
  extract({ files, readFile, baseSha, headSha }) {
    const out = [];
    for (const file of files) {
      if (file.status === 'removed' || !this.matches(file.filename)) continue;
      const base = parseJson(readFile(file.previous_filename ?? file.filename, baseSha));
      const head = parseJson(readFile(file.filename, headSha));
      for (const change of changedDependencies(base, head)) {
        const version = pinnedVersion(change.spec);
        out.push({
          ecosystem: 'npm',
          name: change.name,
          version: version ?? change.spec,
          lookupVersion: version,
          direct: true,
          lookupable: version !== null,
        });
      }
    }
    return out;
  },
  lookup(change, { fetchImpl, now, lookupCtx }) {
    return registryInfo(change.name, change.lookupVersion ?? change.version, {
      fetchImpl,
      now,
      lookupCtx,
    });
  },
};

// ---------------------------------------------------------------------------
// Go (go.mod)
// ---------------------------------------------------------------------------

export function escapeGoProxyPath(value) {
  return String(value).replace(/[A-Z]/g, ch => `!${ch.toLowerCase()}`);
}

function isValidGoModulePath(modulePath) {
  if (typeof modulePath !== 'string' || !modulePath) return false;
  if (modulePath.startsWith('/') || modulePath.endsWith('/')) return false;
  const segments = modulePath.split('/');
  if (!segments[0].includes('.') || segments[0].startsWith('.') || segments[0].endsWith('.')) {
    return false;
  }
  return segments.every(
    seg => seg.length > 0 && seg !== '.' && seg !== '..' && /^[A-Za-z0-9._~+-]+$/.test(seg)
  );
}

function normalizeGoVersion(version) {
  if (typeof version !== 'string') return null;
  if (!/^[vV]\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) return null;
  return `v${version.slice(1)}`;
}

function stripGoComment(line) {
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inBacktick) {
      if (ch === '`') inBacktick = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '`') {
      inBacktick = true;
    } else if (ch === '/' && line[i + 1] === '/') {
      return { code: line.slice(0, i), comment: line.slice(i + 2) };
    }
  }
  return { code: line, comment: '' };
}

function tokenizeGoLine(code) {
  const tokens = [];
  let i = 0;
  while (i < code.length) {
    while (i < code.length && /\s/.test(code[i])) i += 1;
    if (i >= code.length) break;
    if (code[i] === '"') {
      let value = '';
      i += 1;
      while (i < code.length && code[i] !== '"') {
        if (code[i] === '\\' && i + 1 < code.length) {
          i += 1;
          value += code[i];
        } else {
          value += code[i];
        }
        i += 1;
      }
      if (code[i] === '"') i += 1;
      tokens.push(value);
    } else if (code[i] === '`') {
      const start = i + 1;
      const end = code.indexOf('`', start);
      if (end === -1) {
        tokens.push(code.slice(start));
        break;
      }
      tokens.push(code.slice(start, end));
      i = end + 1;
    } else if (code[i] === '=' && code[i + 1] === '>') {
      tokens.push('=>');
      i += 2;
    } else if (code[i] === '(' || code[i] === ')') {
      tokens.push(code[i]);
      i += 1;
    } else {
      const start = i;
      while (
        i < code.length &&
        !/[\s()"'`]/.test(code[i]) &&
        !(code[i] === '=' && code[i + 1] === '>')
      ) {
        i += 1;
      }
      tokens.push(code.slice(start, i));
    }
  }
  return tokens;
}

function isLocalGoReplace(target) {
  return target === '.' || target === '..' || /^(?:\.\.?[\\/]|\/|[A-Za-z]:[\\/])/.test(target);
}

export function parseGoMod(text) {
  if (typeof text !== 'string' || !text.trim()) return new Map();
  const requires = [];
  const replaceExact = new Map();
  const replaceAny = new Map();
  const remoteReplaces = [];
  let block = null;

  const recordRequire = (tokens, indirect) => {
    if (tokens.length >= 2) requires.push({ name: tokens[0], version: tokens[1], indirect });
  };

  const recordReplace = tokens => {
    const arrow = tokens.indexOf('=>');
    if (arrow < 1 || arrow >= tokens.length - 1) return;
    const left = tokens.slice(0, arrow);
    const right = tokens.slice(arrow + 1);
    const oldMod = left[0];
    const oldVer = left.length >= 2 ? left[1] : null;
    const target = right[0];
    const targetVer = right.length >= 2 ? right[1] : null;
    const local = isLocalGoReplace(target);
    const entry = { target, version: targetVer, local };
    if (oldVer) replaceExact.set(`${oldMod}\0${oldVer}`, entry);
    else replaceAny.set(oldMod, entry);
    if (!local && target && targetVer) {
      remoteReplaces.push({ name: target, version: targetVer });
    }
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const { code, comment } = stripGoComment(rawLine);
    const tokens = tokenizeGoLine(code);
    if (!tokens.length) continue;
    const indirect = /\bindirect\b/.test(comment);

    if (block) {
      if (tokens[0] === ')') {
        block = null;
        continue;
      }
      if (block === 'require') recordRequire(tokens, indirect);
      else if (block === 'replace') recordReplace(tokens);
      continue;
    }

    const directive = tokens[0];
    if (['require', 'replace', 'exclude', 'retract', 'tool'].includes(directive)) {
      if (tokens[1] === '(') {
        const close = tokens.indexOf(')', 2);
        if (close === -1) {
          block = directive;
        } else {
          const inner = tokens.slice(2, close);
          if (directive === 'require') recordRequire(inner, indirect);
          else if (directive === 'replace') recordReplace(inner);
        }
        continue;
      }
      const rest = tokens.slice(1);
      if (directive === 'require') recordRequire(rest, indirect);
      else if (directive === 'replace') recordReplace(rest);
    }
  }

  const resolved = new Map();
  // Standalone remote replaces apply to transitive modules even when omitted from `require`.
  for (const rep of remoteReplaces) {
    const key = `${rep.name}\0${rep.version}`;
    resolved.set(key, { name: rep.name, version: rep.version, direct: true });
  }
  for (const req of requires) {
    const rep = replaceExact.get(`${req.name}\0${req.version}`) ?? replaceAny.get(req.name);
    if (rep) continue;
    const key = `${req.name}\0${req.version}`;
    const existing = resolved.get(key);
    const direct = !req.indirect;
    resolved.set(key, {
      name: req.name,
      version: req.version,
      direct: existing ? existing.direct || direct : direct,
    });
  }
  return resolved;
}

export function changedGoDependencies(baseText, headText) {
  const before = parseGoMod(baseText);
  const after = parseGoMod(headText);
  const out = [];
  for (const [key, entry] of after) {
    if (!before.has(key)) {
      out.push({
        ecosystem: 'go',
        name: entry.name,
        version: entry.version,
        direct: entry.direct,
        lookupable: true,
      });
    }
  }
  return out;
}

export async function goProxyInfo(
  modulePath,
  version,
  { fetchImpl = fetch, now = Date.now(), repo = null, lookupCtx = null } = {}
) {
  if (typeof repo === 'string' && repo) {
    const selfPrefix = `github.com/${repo.toLowerCase()}`;
    const lower = String(modulePath ?? '').toLowerCase();
    if (lower === selfPrefix || lower.startsWith(`${selfPrefix}/`)) {
      return { license: null, ageDays: null };
    }
  }
  const normalizedVersion = normalizeGoVersion(version);
  if (!isValidGoModulePath(modulePath) || !normalizedVersion) {
    return { license: null, ageDays: null };
  }
  const url = `https://proxy.golang.org/${escapeGoProxyPath(modulePath)}/@v/${escapeGoProxyPath(normalizedVersion)}.info`;
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(requestTimeoutMs(lookupCtx)) });
    if (!response.ok) return { license: null, ageDays: null };
    const doc = await response.json();
    return { license: null, ageDays: ageDaysFrom(doc?.Time, now) };
  } catch (error) {
    if (error instanceof DeadlineError) throw error;
    return { license: null, ageDays: null };
  }
}

export const goSource = {
  ecosystem: 'go',
  pack: 'go',
  matches: filename => filename === 'go.mod' || filename.endsWith('/go.mod'),
  extract({ files, readFile, baseSha, headSha }) {
    const out = [];
    for (const file of files) {
      if (file.status === 'removed' || !this.matches(file.filename)) continue;
      const base = readFile(file.previous_filename ?? file.filename, baseSha);
      const head = readFile(file.filename, headSha);
      out.push(...changedGoDependencies(base, head));
    }
    return out;
  },
  lookup(change, { fetchImpl, now, repo, lookupCtx }) {
    return goProxyInfo(change.name, change.version, { fetchImpl, now, repo, lookupCtx });
  },
};

// ---------------------------------------------------------------------------
// Rust / Cargo (Cargo.lock & Cargo.toml)
// ---------------------------------------------------------------------------

function stripTomlComment(line) {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlString(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function isCratesIoSource(source) {
  return typeof source === 'string' && CRATES_IO_SOURCES.has(source);
}

function normalizeCargoLockSource(source) {
  return isCratesIoSource(source) ? 'crates-io' : source;
}

/**
 * Parses Cargo.lock (v1–v4) into `{ packages, directNames }`, or `null` when malformed.
 */
export function parseCargoLock(text) {
  if (text == null || text === '') return { packages: [], directNames: new Set() };
  if (typeof text !== 'string') return null;
  if (!text.trim()) return { packages: [], directNames: new Set() };

  const packages = [];
  let section = null;
  let current = null;
  let inDepsArray = false;
  let inIgnoredArray = false;
  let sawValidStructure = false;

  const flushPackage = () => {
    if (!current) return true;
    if (!current.name || !current.version) return false;
    packages.push(current);
    current = null;
    return true;
  };

  const collectDepStrings = fragment => {
    const matches = fragment.matchAll(/"([^"]*)"|'([^']*)'/g);
    for (const m of matches) {
      const value = m[1] ?? m[2];
      if (value) current.dependencies.push(value);
    }
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (inDepsArray) {
      const closeIdx = line.indexOf(']');
      if (closeIdx !== -1) {
        collectDepStrings(line.slice(0, closeIdx));
        inDepsArray = false;
      } else {
        collectDepStrings(line);
      }
      continue;
    }

    if (inIgnoredArray) {
      if (line.includes(']')) inIgnoredArray = false;
      continue;
    }

    if (/^\[\[\s*package\s*\]\]$/.test(line) || /^\[\s*root\s*\]$/.test(line)) {
      if (!flushPackage()) return null;
      section = 'package';
      current = { name: null, version: null, source: null, dependencies: [] };
      sawValidStructure = true;
      continue;
    }

    if (/^\[[^[\]]+\]$/.test(line) || /^\[\[[^[\]]+\]\]$/.test(line)) {
      if (!flushPackage()) return null;
      section = 'other';
      sawValidStructure = true;
      continue;
    }

    if (line.startsWith('[')) return null;

    const eq = line.indexOf('=');
    if (eq === -1) return null;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (!key) return null;
    sawValidStructure = true;

    if (section !== 'package' || !current) {
      if (val.startsWith('[') && !val.includes(']')) inIgnoredArray = true;
      continue;
    }
    if (key === 'name' || key === 'version' || key === 'source') {
      const parsed = unquoteTomlString(val);
      if (parsed === null) return null;
      current[key] = parsed;
    } else if (key === 'dependencies') {
      if (!val.startsWith('[')) return null;
      const closeIdx = val.indexOf(']', 1);
      if (closeIdx !== -1) {
        collectDepStrings(val.slice(1, closeIdx));
      } else {
        collectDepStrings(val.slice(1));
        inDepsArray = true;
      }
    } else if (val.startsWith('[') && !val.includes(']')) {
      inIgnoredArray = true;
    }
  }

  if (inDepsArray || inIgnoredArray) return null;
  if (!flushPackage()) return null;
  if (!sawValidStructure) return null;

  const directNames = new Set();
  for (const pkg of packages) {
    if (!pkg.source) {
      for (const dep of pkg.dependencies) {
        const depName = dep.trim().split(/\s+/)[0];
        if (depName) directNames.add(depName);
      }
    }
  }
  return { packages, directNames };
}

function splitTomlPath(header) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < header.length) {
        i += 1;
        cur += header[i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur.trim());
  return parts.filter(Boolean);
}

function isCargoDepTableSegments(segs) {
  const depKinds = new Set(['dependencies', 'dev-dependencies', 'build-dependencies']);
  if (segs.length === 1 && depKinds.has(segs[0])) return true;
  if (segs.length === 2 && segs[0] === 'workspace' && segs[1] === 'dependencies') return true;
  if (segs.length === 2 && segs[0] === 'patch') return true;
  if (segs.length === 3 && segs[0] === 'target' && depKinds.has(segs[2])) return true;
  return false;
}

function parseTomlInlineTable(raw) {
  const body = raw.trim().slice(1, -1);
  const obj = {};
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i])) i += 1;
    if (i >= body.length) break;
    const eq = body.indexOf('=', i);
    if (eq === -1) break;
    const key = body.slice(i, eq).trim().replace(/^["']|["']$/g, '');
    i = eq + 1;
    while (i < body.length && /\s/.test(body[i])) i += 1;
    const valStart = i;
    let depth = 0;
    let quote = null;
    while (i < body.length) {
      const ch = body[i];
      if (quote) {
        if (quote === '"' && ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '[' || ch === '{') {
        depth += 1;
      } else if (ch === ']' || ch === '}') {
        depth -= 1;
      } else if (ch === ',' && depth === 0) {
        break;
      }
      i += 1;
    }
    const rawVal = body.slice(valStart, i).trim();
    const str = unquoteTomlString(rawVal);
    if (str !== null) obj[key] = str;
    else if (rawVal === 'true') obj[key] = true;
    else if (rawVal === 'false') obj[key] = false;
  }
  return obj;
}

function parseCargoTomlEntries(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const entries = new Map();
  let mode = null; // null | { kind: 'table', scope } | { kind: 'subtable', scope, key }

  const upsert = (scope, key) => {
    const id = `${scope}\0${key}`;
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        key,
        name: key,
        version: null,
        path: null,
        git: null,
        registry: null,
        workspace: false,
        rev: null,
        tag: null,
        branch: null,
      };
      entries.set(id, entry);
    }
    return entry;
  };

  const applyField = (entry, field, value) => {
    if (field === 'version' && typeof value === 'string') entry.version = value;
    else if (field === 'package' && typeof value === 'string') entry.name = value;
    else if (field === 'path' && typeof value === 'string') entry.path = value;
    else if (field === 'git' && typeof value === 'string') entry.git = value;
    else if (field === 'registry' && typeof value === 'string') entry.registry = value;
    else if (field === 'workspace' && typeof value === 'boolean') entry.workspace = value;
    else if (field === 'rev' && typeof value === 'string') entry.rev = value;
    else if (field === 'tag' && typeof value === 'string') entry.tag = value;
    else if (field === 'branch' && typeof value === 'string') entry.branch = value;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    const headerMatch = line.match(/^\[([^[\]]+)\]$/);
    if (headerMatch) {
      const segs = splitTomlPath(headerMatch[1]);
      if (isCargoDepTableSegments(segs)) {
        mode = { kind: 'table', scope: segs.join('.') };
      } else if (segs.length >= 2 && isCargoDepTableSegments(segs.slice(0, -1))) {
        mode = { kind: 'subtable', scope: segs.slice(0, -1).join('.'), key: segs.at(-1) };
        upsert(mode.scope, mode.key);
      } else {
        mode = null;
      }
      continue;
    }
    if (line.startsWith('[[')) {
      mode = null;
      continue;
    }
    if (!mode) continue;

    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const rawKey = line.slice(0, eq).trim();
    const rawVal = line.slice(eq + 1).trim();

    if (mode.kind === 'subtable') {
      const entry = upsert(mode.scope, mode.key);
      const field = unquoteTomlString(rawKey) ?? rawKey;
      const str = unquoteTomlString(rawVal);
      if (str !== null) applyField(entry, field, str);
      else if (rawVal === 'true') applyField(entry, field, true);
      else if (rawVal === 'false') applyField(entry, field, false);
      continue;
    }

    const keyParts = splitTomlPath(rawKey);
    if (!keyParts.length) continue;
    if (keyParts.length >= 2) {
      const entry = upsert(mode.scope, keyParts[0]);
      const str = unquoteTomlString(rawVal);
      if (str !== null) applyField(entry, keyParts[1], str);
      else if (rawVal === 'true') applyField(entry, keyParts[1], true);
      else if (rawVal === 'false') applyField(entry, keyParts[1], false);
      continue;
    }

    const depKey = keyParts[0];
    const str = unquoteTomlString(rawVal);
    if (str !== null) {
      const entry = upsert(mode.scope, depKey);
      entry.version = str;
    } else if (rawVal.startsWith('{') && rawVal.endsWith('}')) {
      const entry = upsert(mode.scope, depKey);
      for (const [k, v] of Object.entries(parseTomlInlineTable(rawVal))) {
        applyField(entry, k, v);
      }
    }
  }

  return [...entries.values()];
}

export function parseCargoToml(text) {
  return parseCargoTomlEntries(text).filter(e => e.path === null && !e.workspace);
}

function cargoEntryIdentity(entry) {
  return JSON.stringify({
    name: entry.name,
    version: entry.version,
    git: entry.git,
    registry: entry.registry,
    rev: entry.rev,
    tag: entry.tag,
    branch: entry.branch,
  });
}

export function changedCargoLockDependencies(baseText, headText, { directNames = new Set() } = {}) {
  const before = parseCargoLock(baseText);
  const after = parseCargoLock(headText);
  if (!after) return [];
  const prevKeys = new Set(
    (before?.packages ?? [])
      .filter(p => p.source)
      .map(p => `${p.name}\0${p.version}\0${normalizeCargoLockSource(p.source)}`)
  );
  const combinedDirect = new Set([...after.directNames, ...directNames]);
  const out = [];
  for (const pkg of after.packages) {
    if (!pkg.source) continue;
    const key = `${pkg.name}\0${pkg.version}\0${normalizeCargoLockSource(pkg.source)}`;
    if (prevKeys.has(key)) continue;
    out.push({
      ecosystem: 'cargo',
      name: pkg.name,
      version: pkg.version,
      source: pkg.source,
      direct: combinedDirect.has(pkg.name),
      lookupable: isCratesIoSource(pkg.source),
    });
  }
  return out;
}

export function changedCargoTomlDependencies(baseText, headText) {
  const before = new Set(parseCargoToml(baseText).map(cargoEntryIdentity));
  const out = [];
  for (const entry of parseCargoToml(headText)) {
    if (before.has(cargoEntryIdentity(entry))) continue;
    const isGitOrCustom = Boolean(entry.git || (entry.registry && entry.registry !== 'crates-io'));
    const pinned = !isGitOrCustom && entry.version ? pinnedVersion(entry.version) : null;
    const version = pinned ?? entry.version ?? entry.tag ?? entry.rev ?? entry.branch ?? 'unknown';
    out.push({
      ecosystem: 'cargo',
      name: entry.name,
      version,
      requirement: entry.version,
      git: entry.git,
      rev: entry.rev,
      registry: entry.registry,
      lookupVersion: pinned,
      direct: true,
      lookupable: !isGitOrCustom && pinned !== null,
    });
  }
  return out;
}

function normalizeGitUrl(url) {
  if (typeof url !== 'string') return '';
  return url
    .trim()
    .replace(/^git\+/, '')
    .split(/[?#]/)[0]
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
}

function cargoLockSatisfiesManifestEntry(lockPackages, entry) {
  for (const pkg of lockPackages) {
    if (pkg.name !== entry.name || !pkg.source) continue;
    if (entry.git) {
      if (!pkg.source.startsWith('git+')) continue;
      if (normalizeGitUrl(pkg.source) !== normalizeGitUrl(entry.git)) continue;
      if (entry.rev && !pkg.source.toLowerCase().includes(`#${entry.rev.toLowerCase()}`)) continue;
      if (entry.requirement && !cargoVersionSatisfies(pkg.version, entry.requirement)) continue;
      return true;
    }
    if (entry.registry && entry.registry !== 'crates-io') {
      if (isCratesIoSource(pkg.source) || pkg.source.startsWith('git+')) continue;
      if (entry.requirement && !cargoVersionSatisfies(pkg.version, entry.requirement)) continue;
      return true;
    }
    if (!isCratesIoSource(pkg.source)) continue;
    if (entry.requirement && cargoVersionSatisfies(pkg.version, entry.requirement)) return true;
  }
  return false;
}

export async function cratesIoInfo(
  name,
  version,
  { fetchImpl = fetch, now = Date.now(), sleep = defaultSleep, lookupCtx = null } = {}
) {
  if (
    typeof name !== 'string' ||
    !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)
  ) {
    return { license: null, ageDays: null };
  }
  if (lookupCtx && lookupCtx.lastCratesIoAt !== null) {
    const elapsed = lookupCtx.clock() - lookupCtx.lastCratesIoAt;
    const waitMs = CRATES_IO_MIN_INTERVAL_MS - elapsed;
    if (waitMs > 0) {
      if (remainingBudgetMs(lookupCtx) <= waitMs) throw new DeadlineError();
      await sleep(waitMs);
    }
  }
  if (lookupCtx) lookupCtx.lastCratesIoAt = lookupCtx.clock();

  const url = `https://crates.io/api/v1/crates/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  try {
    const response = await fetchImpl(url, {
      headers: {
        'user-agent': CRATES_IO_USER_AGENT,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(requestTimeoutMs(lookupCtx)),
    });
    if (!response.ok) return { license: null, ageDays: null };
    const doc = await response.json();
    const license =
      typeof doc?.version?.license === 'string' && doc.version.license ? doc.version.license : null;
    return { license, ageDays: ageDaysFrom(doc?.version?.created_at, now) };
  } catch (error) {
    if (error instanceof DeadlineError) throw error;
    return { license: null, ageDays: null };
  }
}

const isCargoLock = f => f === 'Cargo.lock' || f.endsWith('/Cargo.lock');
const isCargoToml = f => f === 'Cargo.toml' || f.endsWith('/Cargo.toml');

export const cargoSource = {
  ecosystem: 'cargo',
  pack: 'rust',
  matches: filename => isCargoLock(filename) || isCargoToml(filename),
  extract({ files, readFile, baseSha, headSha, onUnchecked = () => {} }) {
    const out = [];
    const validHeadLocks = [];

    for (const file of files) {
      if (file.status === 'removed' || !isCargoLock(file.filename)) continue;
      const baseText = readFile(file.previous_filename ?? file.filename, baseSha);
      const headText = readFile(file.filename, headSha);
      const parsedHead = parseCargoLock(headText);
      const lockDir = dirOf(file.filename);
      const directNames = new Set();
      const siblingTomlPath = lockDir ? `${lockDir}/Cargo.toml` : 'Cargo.toml';
      const siblingToml = readFile(siblingTomlPath, headSha);
      if (siblingToml) {
        for (const entry of parseCargoTomlEntries(siblingToml)) directNames.add(entry.name);
      }
      if (parsedHead) {
        validHeadLocks.push({ dir: lockDir, packages: parsedHead.packages });
        out.push(...changedCargoLockDependencies(baseText, headText, { directNames }));
      } else if (headText !== baseText) {
        onUnchecked(1);
      }
    }

    for (const file of files) {
      if (file.status === 'removed' || !isCargoToml(file.filename)) continue;
      const baseText = readFile(file.previous_filename ?? file.filename, baseSha);
      const headText = readFile(file.filename, headSha);
      const tomlDir = dirOf(file.filename);
      const coveringLocks = validHeadLocks.filter(lock => isAncestorOrSameDir(lock.dir, tomlDir));
      for (const change of changedCargoTomlDependencies(baseText, headText)) {
        const covered = coveringLocks.some(lock =>
          cargoLockSatisfiesManifestEntry(lock.packages, change)
        );
        if (!covered) out.push(change);
      }
    }

    return out;
  },
  lookup(change, { fetchImpl, now, sleep, lookupCtx }) {
    return cratesIoInfo(change.name, change.lookupVersion ?? change.version, {
      fetchImpl,
      now,
      sleep,
      lookupCtx,
    });
  },
};

// ---------------------------------------------------------------------------
// SwiftPM (Package.resolved & Package.swift)
// ---------------------------------------------------------------------------

function normalizeRepoUrl(url) {
  if (typeof url !== 'string') return '';
  return url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
}

function repoBasename(url) {
  const clean = normalizeRepoUrl(url);
  if (!clean) return '';
  const parts = clean.split(/[/:]/).filter(Boolean);
  return parts.at(-1) ?? '';
}

export function parseGitHubRepo(location) {
  if (typeof location !== 'string' || !location.trim()) return null;
  const trimmed = location.trim();
  const validSeg = s => /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..';

  const scp = trimmed.match(/^git@github\.com:([^/?#]+)\/([^/?#]+)\/*$/i);
  if (scp) {
    const owner = scp[1];
    const repo = scp[2].replace(/\.git$/i, '');
    return validSeg(owner) && validSeg(repo) ? { owner, repo } : null;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!['https:', 'http:', 'ssh:'].includes(parsed.protocol)) return null;
  if (parsed.hostname.toLowerCase() !== 'github.com') return null;
  if (parsed.search || parsed.hash) return null;

  const segments = parsed.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  if (segments.length !== 2) return null;
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!validSeg(owner) || !validSeg(repo)) return null;
  return { owner, repo };
}

export function parsePackageResolved(text) {
  if (text == null || text === '') return [];
  if (typeof text !== 'string') return null;
  if (!text.trim()) return [];
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object') return null;
  const rawPins = Array.isArray(doc.pins)
    ? doc.pins
    : Array.isArray(doc.object?.pins)
      ? doc.object.pins
      : null;
  if (!rawPins) return null;

  const pins = [];
  for (const pin of rawPins) {
    if (!pin || typeof pin !== 'object') continue;
    const identity = String(pin.identity ?? pin.package ?? '').trim();
    const location = String(pin.location ?? pin.repositoryURL ?? '').trim();
    const version =
      typeof pin.state?.version === 'string' && pin.state.version.trim()
        ? pin.state.version.trim()
        : null;
    const revision =
      typeof pin.state?.revision === 'string' && pin.state.revision.trim()
        ? pin.state.revision.trim()
        : null;
    const branch =
      typeof pin.state?.branch === 'string' && pin.state.branch.trim()
        ? pin.state.branch.trim()
        : null;
    const key = (identity || normalizeRepoUrl(location)).toLowerCase();
    if (!key) continue;
    pins.push({
      key,
      identity,
      name: identity || repoBasename(location) || location,
      location,
      version,
      revision,
      branch,
      displayVersion: version ?? (revision ? revision.slice(0, 7) : null) ?? branch ?? 'unknown',
      lookupable: parseGitHubRepo(location) !== null,
    });
  }
  return pins;
}

function normalizeSwiftMultilineValue(raw) {
  let text = raw.replace(/^\r?\n/, '');
  const trailing = text.match(/\r?\n([ \t]*)$/);
  if (!trailing) return text;
  const indent = trailing[1];
  text = text.slice(0, trailing.index);
  if (!indent) return text;
  return text
    .split(/\r?\n/)
    .map(line => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join('\n');
}

function scanSwiftStringAt(text, start) {
  let hashCount = 0;
  while (start + hashCount < text.length && text[start + hashCount] === '#') {
    hashCount += 1;
  }
  const openQuote = start + hashCount;
  if (text[openQuote] !== '"') {
    return hashCount > 0 ? { matched: false, end: openQuote } : null;
  }

  const afterTriple = openQuote + 3;
  const multiline =
    text.startsWith('"""', openQuote) &&
    (text[afterTriple] === '\n' ||
      (text[afterTriple] === '\r' && text[afterTriple + 1] === '\n'));
  const minQuotes = multiline ? 3 : 1;
  let i = openQuote + minQuotes;
  let chunkStart = i;
  const parts = [];

  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (hashCount === 0) {
        if (i + 1 < text.length) {
          parts.push(text.slice(chunkStart, i), text[i + 1]);
          i += 2;
          chunkStart = i;
        } else {
          i += 1;
        }
        continue;
      }
      let h = 0;
      while (i + 1 + h < text.length && text[i + 1 + h] === '#') h += 1;
      if (h === hashCount && i + 1 + h < text.length) {
        parts.push(text.slice(chunkStart, i), text[i + 1 + h]);
        i += h + 2;
        chunkStart = i;
      } else {
        i += 1 + h;
      }
      continue;
    }

    if (ch === '"') {
      if (hashCount === 0) {
        let q = 0;
        while (q < minQuotes && i + q < text.length && text[i + q] === '"') q += 1;
        if (q === minQuotes) {
          parts.push(text.slice(chunkStart, i));
          const raw = parts.join('');
          return {
            matched: true,
            value: multiline ? normalizeSwiftMultilineValue(raw) : raw,
            end: i + minQuotes,
          };
        }
        i += q;
        continue;
      }

      let q = 0;
      while (i + q < text.length && text[i + q] === '"') q += 1;
      if (q < minQuotes) {
        i += q;
        continue;
      }
      let h = 0;
      while (h < hashCount && i + q + h < text.length && text[i + q + h] === '#') h += 1;
      if (h === hashCount) {
        const closeStart = i + q - minQuotes;
        parts.push(text.slice(chunkStart, closeStart));
        const raw = parts.join('');
        return {
          matched: true,
          value: multiline ? normalizeSwiftMultilineValue(raw) : raw,
          end: i + q + hashCount,
        };
      }
      i += q + h;
      continue;
    }

    i += 1;
  }

  return { matched: false, end: text.length };
}

function matchSwiftStringAt(text, start) {
  const res = scanSwiftStringAt(text, start);
  return res?.matched ? { value: res.value, end: res.end } : null;
}

function stripSwiftComments(text) {
  let out = '';
  let i = 0;
  let blockDepth = 0;

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (blockDepth > 0) {
      if (ch === '/' && next === '*') {
        blockDepth += 1;
        i += 2;
      } else if (ch === '*' && next === '/') {
        blockDepth -= 1;
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
      continue;
    }

    if (ch === '"' || ch === '#') {
      const str = scanSwiftStringAt(text, i);
      if (str) {
        out += text.slice(i, str.end);
        i = str.end;
        continue;
      }
    }

    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      blockDepth = 1;
      i += 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function splitSwiftTopLevelArgs(args) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < args.length) {
    const ch = args[i];
    if (ch === '"' || ch === '#') {
      const str = scanSwiftStringAt(args, i);
      if (str) {
        i = str.end;
        continue;
      }
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      const slice = args.slice(start, i).trim();
      if (slice) parts.push(slice);
      start = i + 1;
    }
    i += 1;
  }
  const tail = args.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseSwiftArgLabel(arg) {
  const m = arg.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*/);
  if (!m) return null;
  return { label: m[1], rest: arg.slice(m[0].length) };
}

function extractSwiftMethodString(arg, methodName, innerLabel = null) {
  const prefix = arg.match(
    new RegExp(`^(?:(?:[A-Za-z_][A-Za-z0-9_]*\\s*\\.\\s*)+|\\.\\s*)${methodName}\\s*\\(\\s*`)
  );
  if (!prefix) return null;
  let rest = arg.slice(prefix[0].length);
  if (innerLabel) {
    const labelMatch = rest.match(new RegExp(`^${innerLabel}\\s*:\\s*`));
    if (!labelMatch) return null;
    rest = rest.slice(labelMatch[0].length);
  }
  const str = matchSwiftStringAt(rest, 0);
  if (!str) return null;
  return rest.slice(str.end).trim() === ')' ? str.value : null;
}

function parseSwiftRangeArg(arg) {
  const first = matchSwiftStringAt(arg, 0);
  if (!first) return null;
  const afterFirst = arg.slice(first.end).trimStart();
  let kind = null;
  let opLen = 0;
  if (afterFirst.startsWith('..<')) {
    kind = 'rangeOpen';
    opLen = 3;
  } else if (afterFirst.startsWith('...')) {
    kind = 'rangeClosed';
    opLen = 3;
  } else {
    return null;
  }
  const secondRest = afterFirst.slice(opLen).trimStart();
  const second = matchSwiftStringAt(secondRest, 0);
  if (!second || secondRest.slice(second.end).trim() !== '') return null;
  return { kind, min: first.value, max: second.value };
}

function parseSwiftRequirement(topArgs) {
  for (const arg of topArgs) {
    const labeled = parseSwiftArgLabel(arg);
    if (labeled) {
      const str = matchSwiftStringAt(labeled.rest, 0);
      if (str && labeled.rest.slice(str.end).trim() === '') {
        if (labeled.label === 'exact') return { kind: 'exact', version: str.value };
        if (labeled.label === 'from') return { kind: 'upToNextMajor', version: str.value };
        if (labeled.label === 'revision') return { kind: 'revision', revision: str.value };
        if (labeled.label === 'branch') return { kind: 'branch', branch: str.value };
      }
      continue;
    }

    const exact = extractSwiftMethodString(arg, 'exact');
    if (exact !== null) return { kind: 'exact', version: exact };

    const minor = extractSwiftMethodString(arg, 'upToNextMinor', 'from');
    if (minor !== null) return { kind: 'upToNextMinor', version: minor };

    const major = extractSwiftMethodString(arg, 'upToNextMajor', 'from');
    if (major !== null) return { kind: 'upToNextMajor', version: major };

    const rev = extractSwiftMethodString(arg, 'revision');
    if (rev !== null) return { kind: 'revision', revision: rev };

    const branch = extractSwiftMethodString(arg, 'branch');
    if (branch !== null) return { kind: 'branch', branch };

    const range = parseSwiftRangeArg(arg);
    if (range) return range;
  }

  return { kind: 'unknown' };
}

export function parsePackageSwift(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const cleaned = stripSwiftComments(text);
  const out = [];
  let i = 0;

  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === '"' || ch === '#') {
      const str = scanSwiftStringAt(cleaned, i);
      if (str) {
        i = str.end;
        continue;
      }
    }
    if (ch !== '.' || !cleaned.startsWith('.package', i)) {
      i += 1;
      continue;
    }
    let j = i + '.package'.length;
    while (j < cleaned.length && /\s/.test(cleaned[j])) j += 1;
    if (cleaned[j] !== '(') {
      i = j;
      continue;
    }

    let depth = 1;
    const start = j + 1;
    i = start;

    while (i < cleaned.length && depth > 0) {
      const c = cleaned[i];
      if (c === '"' || c === '#') {
        const str = scanSwiftStringAt(cleaned, i);
        if (str) {
          i = str.end;
          continue;
        }
      }
      if (c === '(') {
        depth += 1;
      } else if (c === ')') {
        depth -= 1;
      }
      i += 1;
    }
    if (depth !== 0) break;
    const args = cleaned.slice(start, i - 1);
    const topArgs = splitSwiftTopLevelArgs(args);

    let isLocalPath = false;
    let location = null;
    for (const arg of topArgs) {
      const labeled = parseSwiftArgLabel(arg);
      if (!labeled) continue;
      if (labeled.label === 'path') {
        isLocalPath = true;
        break;
      }
      if (labeled.label === 'url') {
        const str = matchSwiftStringAt(labeled.rest, 0);
        if (str && labeled.rest.slice(str.end).trim() === '') location = str.value.trim();
      }
    }
    if (isLocalPath || !location) continue;

    const name = repoBasename(location) || location;
    const requirement = parseSwiftRequirement(topArgs);
    const version =
      requirement.kind === 'exact' ||
      requirement.kind === 'upToNextMajor' ||
      requirement.kind === 'upToNextMinor'
        ? requirement.version
        : null;
    const revision = requirement.kind === 'revision' ? requirement.revision : null;
    const branch = requirement.kind === 'branch' ? requirement.branch : null;
    const displayVersion =
      version ??
      (revision ? revision.slice(0, 7) : null) ??
      branch ??
      (requirement.kind === 'rangeOpen'
        ? `${requirement.min}..<${requirement.max}`
        : requirement.kind === 'rangeClosed'
          ? `${requirement.min}...${requirement.max}`
          : 'unknown');

    out.push({
      name,
      location,
      requirement,
      version,
      revision,
      branch,
      displayVersion,
    });
  }
  return out;
}

function swiftPinMatchesRepo(pin, entry) {
  const targetUrl = normalizeRepoUrl(entry.location);
  const pinUrl = normalizeRepoUrl(pin.location);
  if (targetUrl || pinUrl) return Boolean(targetUrl && pinUrl && pinUrl === targetUrl);
  const targetName = String(entry.name ?? '').toLowerCase();
  return Boolean(targetName && pin.identity && pin.identity.toLowerCase() === targetName);
}

export function changedSwiftResolvedDependencies(baseText, headText, { directEntries = [] } = {}) {
  const before = parsePackageResolved(baseText);
  const after = parsePackageResolved(headText);
  if (!after) return [];
  const prevByKey = new Map((before ?? []).map(pin => [pin.key, pin]));
  const out = [];
  for (const pin of after) {
    const prev = prevByKey.get(pin.key);
    if (
      prev &&
      prev.version === pin.version &&
      prev.revision === pin.revision &&
      prev.branch === pin.branch &&
      normalizeRepoUrl(prev.location) === normalizeRepoUrl(pin.location)
    ) {
      continue;
    }
    out.push({
      ecosystem: 'swift',
      name: pin.name,
      version: pin.version,
      revision: pin.revision,
      branch: pin.branch,
      location: pin.location,
      displayVersion: pin.displayVersion,
      direct: directEntries.some(entry => swiftPinMatchesRepo(pin, entry)),
      lookupable: pin.lookupable,
    });
  }
  return out;
}

function swiftManifestIdentity(entry) {
  return JSON.stringify({
    location: normalizeRepoUrl(entry.location),
    requirement: entry.requirement,
  });
}

export function changedSwiftManifestDependencies(baseText, headText) {
  const before = new Set(parsePackageSwift(baseText).map(swiftManifestIdentity));
  const out = [];
  for (const entry of parsePackageSwift(headText)) {
    if (before.has(swiftManifestIdentity(entry))) continue;
    const hasConcreteTarget = Boolean(entry.version || entry.revision);
    out.push({
      ecosystem: 'swift',
      name: entry.name,
      version: entry.version,
      revision: entry.revision,
      branch: entry.branch,
      location: entry.location,
      requirement: entry.requirement,
      displayVersion: entry.displayVersion,
      direct: true,
      lookupable: hasConcreteTarget && parseGitHubRepo(entry.location) !== null,
    });
  }
  return out;
}

function isCoveringSwiftResolved(resolvedPath, manifestPath) {
  const mDir = dirOf(manifestPath);
  const rDir = dirOf(resolvedPath);
  if (rDir === mDir) return true;
  let rel = resolvedPath;
  if (mDir) {
    if (!resolvedPath.startsWith(`${mDir}/`)) return false;
    rel = resolvedPath.slice(mDir.length + 1);
  }
  return /^[^/]+\.(?:xcodeproj|xcworkspace)\/(?:project\.xcworkspace\/)?xcshareddata\/swiftpm\/Package\.resolved$/.test(
    rel
  );
}

export function swiftPinSatisfiesManifestEntry(pins, entry) {
  const req = entry.requirement;
  if (!req || req.kind === 'unknown') return false;

  const entryGitHubRepo = parseGitHubRepo(entry.location);

  for (const pin of pins) {
    if (!swiftPinMatchesRepo(pin, entry)) continue;
    const pinLookupable =
      typeof pin.lookupable === 'boolean' ? pin.lookupable : parseGitHubRepo(pin.location) !== null;
    if (entry.lookupable && !pinLookupable) continue;
    if (entryGitHubRepo) {
      const pinGitHubRepo = parseGitHubRepo(pin.location);
      if (
        !pinLookupable ||
        !pinGitHubRepo ||
        pinGitHubRepo.owner.toLowerCase() !== entryGitHubRepo.owner.toLowerCase() ||
        pinGitHubRepo.repo.toLowerCase() !== entryGitHubRepo.repo.toLowerCase()
      ) {
        continue;
      }
    }

    if (req.kind === 'revision') {
      if (pin.revision && pin.revision.toLowerCase() === req.revision.toLowerCase()) return true;
      continue;
    }
    if (req.kind === 'branch') {
      if (pin.branch && pin.branch === req.branch) return true;
      continue;
    }
    const pinned = parseSemver(pin.version, { allowV: true });
    if (!pinned) continue;

    if (req.kind === 'exact') {
      const target = parseSemver(req.version, { allowV: true });
      if (target && compareSemver(pinned, target) === 0) return true;
    } else if (req.kind === 'upToNextMajor') {
      const min = parseSemver(req.version, { allowV: true });
      if (!min) continue;
      if (pinned.pre.length && (!min.pre.length || pinned.major !== min.major || pinned.minor !== min.minor || pinned.patch !== min.patch)) {
        continue;
      }
      const max = { major: min.major + 1, minor: 0, patch: 0, pre: [] };
      if (compareSemver(pinned, min) >= 0 && compareSemver(pinned, max) < 0) return true;
    } else if (req.kind === 'upToNextMinor') {
      const min = parseSemver(req.version, { allowV: true });
      if (!min) continue;
      if (pinned.pre.length && (!min.pre.length || pinned.major !== min.major || pinned.minor !== min.minor || pinned.patch !== min.patch)) {
        continue;
      }
      const max = { major: min.major, minor: min.minor + 1, patch: 0, pre: [] };
      if (compareSemver(pinned, min) >= 0 && compareSemver(pinned, max) < 0) return true;
    } else if (req.kind === 'rangeOpen' || req.kind === 'rangeClosed') {
      const min = parseSemver(req.min, { allowV: true });
      const max = parseSemver(req.max, { allowV: true });
      if (!min || !max) continue;
      if (pinned.pre.length && !min.pre.length && !max.pre.length) continue;
      const aboveMin = compareSemver(pinned, min) >= 0;
      const belowMax =
        req.kind === 'rangeOpen' ? compareSemver(pinned, max) < 0 : compareSemver(pinned, max) <= 0;
      if (aboveMin && belowMax) return true;
    }
  }
  return false;
}

export async function swiftGitHubInfo(
  change,
  { fetchImpl = fetch, now = Date.now(), githubToken = null, githubClient = null, lookupCtx = null } = {}
) {
  const parsed = parseGitHubRepo(change?.location);
  if (!parsed) return { license: null, ageDays: null };
  const { owner, repo } = parsed;
  const repoBase = `/repos/${owner}/${repo}`;

  const authMode =
    typeof githubClient?.request === 'function'
      ? 'client'
      : typeof githubToken === 'string' && githubToken
        ? 'token'
        : 'anon';

  const ghGet = async (endpointPath, { useMode = 'anon' } = {}) => {
    const timeout = requestTimeoutMs(lookupCtx);
    const url = `${GITHUB_API}${endpointPath}`;
    if (useMode === 'client') {
      try {
        const req = Promise.resolve(
          githubClient.request('GET', url, { allow: [403, 404, 422], timeoutMs: timeout })
        );
        const res = lookupCtx ? await raceWithDeadline(req, lookupCtx) : await req;
        return { ok: res.status >= 200 && res.status < 300, status: res.status, data: res.data };
      } catch (error) {
        if (error instanceof DeadlineError) throw error;
        if (lookupCtx && remainingBudgetMs(lookupCtx) <= 0) throw new DeadlineError();
        return { ok: false, status: 0, data: null };
      }
    }
    const headers =
      useMode === 'token'
        ? { ...GITHUB_API_HEADERS, authorization: `Bearer ${githubToken}` }
        : GITHUB_API_HEADERS;
    try {
      const response = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) return { ok: false, status: response.status, data: null };
      return { ok: true, status: response.status, data: await response.json() };
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      if (lookupCtx && remainingBudgetMs(lookupCtx) <= 0) throw new DeadlineError();
      return { ok: false, status: 0, data: null };
    }
  };

  // Probe visibility unauthenticated first so contributor-controlled repos never receive
  // credentials unless unauthenticated GitHub API hits a rate limit (403/429).
  let mode = 'anon';
  let repoRes = await ghGet(repoBase, { useMode: 'anon' });
  if (!repoRes.ok && authMode !== 'anon' && (repoRes.status === 403 || repoRes.status === 429)) {
    const authRes = await ghGet(repoBase, { useMode: authMode });
    if (authRes.ok) {
      mode = authMode;
      repoRes = authRes;
    }
  }
  if (!repoRes.ok || repoRes.data?.private !== false) {
    return { license: null, ageDays: null };
  }

  const ghRead = async endpointPath => {
    const res = await ghGet(endpointPath, { useMode: mode });
    if (!res.ok && mode === 'anon' && authMode !== 'anon' && (res.status === 403 || res.status === 429)) {
      const authRes = await ghGet(endpointPath, { useMode: authMode });
      if (authRes.ok) mode = authMode;
      return authRes;
    }
    return res;
  };

  const spdx = repoRes.data?.license?.spdx_id;
  const license =
    typeof spdx === 'string' && spdx && spdx.toUpperCase() !== 'NOASSERTION' ? spdx : null;

  const rawRevision = typeof change.revision === 'string' && change.revision ? change.revision : null;
  if (rawRevision && !/^[0-9a-f]{7,40}$/i.test(rawRevision)) {
    return { license, ageDays: null };
  }

  const rawVersion = typeof change.version === 'string' && change.version ? change.version : null;
  if (rawVersion) {
    const validVersion =
      /^[A-Za-z0-9._+-]+$/.test(rawVersion) && rawVersion !== '.' && rawVersion !== '..';
    let matchedTag = null;
    let tagCommitSha = null;
    let taggerDate = null;

    if (validVersion) {
      const candidates = /^[vV]/.test(rawVersion) ? [rawVersion] : [rawVersion, `v${rawVersion}`];
      for (const candidate of candidates) {
        const refRes = await ghRead(`${repoBase}/git/ref/tags/${encodeURIComponent(candidate)}`);
        if (!refRes.ok || Array.isArray(refRes.data)) continue;
        if (refRes.data?.ref && refRes.data.ref !== `refs/tags/${candidate}`) continue;
        const obj = refRes.data?.object;
        if (!obj?.sha || !/^[0-9a-f]{40}$/i.test(obj.sha)) continue;
        matchedTag = candidate;
        if (obj.type === 'tag') {
          const tagRes = await ghRead(`${repoBase}/git/tags/${obj.sha}`);
          if (tagRes.ok && tagRes.data) {
            if (typeof tagRes.data.object?.sha === 'string') tagCommitSha = tagRes.data.object.sha;
            if (typeof tagRes.data.tagger?.date === 'string') taggerDate = tagRes.data.tagger.date;
          }
        } else if (obj.type === 'commit') {
          tagCommitSha = obj.sha;
        }
        break;
      }
    }

    // Verify revision matches the resolved tag commit; on mismatch or missing tag, check the
    // revision commit directly so a fresh commit cannot bypass dep-age behind an old tag.
    if (rawRevision) {
      if (!matchedTag || !tagCommitSha || tagCommitSha.toLowerCase() !== rawRevision.toLowerCase()) {
        const commitRes = await ghRead(`${repoBase}/commits/${encodeURIComponent(rawRevision)}`);
        const date = commitRes.ok
          ? (commitRes.data?.commit?.committer?.date ?? commitRes.data?.commit?.author?.date ?? null)
          : null;
        return {
          license,
          ageDays: ageDaysFrom(date, now),
          displayVersion: `${rawVersion} (${rawRevision.slice(0, 7)})`,
        };
      }
    }

    if (matchedTag) {
      const releaseRes = await ghRead(`${repoBase}/releases/tags/${encodeURIComponent(matchedTag)}`);
      if (releaseRes.ok && releaseRes.data?.published_at) {
        const releaseAge = ageDaysFrom(releaseRes.data.published_at, now);
        if (releaseAge !== null) return { license, ageDays: releaseAge };
      }
      if (taggerDate) {
        const tagAge = ageDaysFrom(taggerDate, now);
        if (tagAge !== null) return { license, ageDays: tagAge };
      }
      const commitRes = await ghRead(
        `${repoBase}/commits/${encodeURIComponent(tagCommitSha ?? matchedTag)}`
      );
      if (commitRes.ok && commitRes.data) {
        const date =
          commitRes.data?.commit?.committer?.date ?? commitRes.data?.commit?.author?.date ?? null;
        return { license, ageDays: ageDaysFrom(date, now) };
      }
    }
    return { license, ageDays: null };
  }

  if (rawRevision) {
    const commitRes = await ghRead(`${repoBase}/commits/${encodeURIComponent(rawRevision)}`);
    if (commitRes.ok && commitRes.data) {
      const date =
        commitRes.data?.commit?.committer?.date ?? commitRes.data?.commit?.author?.date ?? null;
      return { license, ageDays: ageDaysFrom(date, now) };
    }
  }

  return { license, ageDays: null };
}

const isPackageResolved = f => f === 'Package.resolved' || f.endsWith('/Package.resolved');
const isPackageSwift = f => f === 'Package.swift' || f.endsWith('/Package.swift');

function siblingPackageSwiftPath(resolvedPath) {
  const xcodeMatch = resolvedPath.match(
    /^(?:(.*)\/)?[^/]+\.(?:xcodeproj|xcworkspace)\/(?:project\.xcworkspace\/)?xcshareddata\/swiftpm\/Package\.resolved$/
  );
  if (xcodeMatch) {
    return xcodeMatch[1] ? `${xcodeMatch[1]}/Package.swift` : 'Package.swift';
  }
  const dir = dirOf(resolvedPath);
  return dir ? `${dir}/Package.swift` : 'Package.swift';
}

export const swiftSource = {
  ecosystem: 'swift',
  pack: 'swift',
  matches: filename => isPackageResolved(filename) || isPackageSwift(filename),
  extract({ files, readFile, baseSha, headSha, onUnchecked = () => {} }) {
    const out = [];
    const validHeadResolved = [];

    for (const file of files) {
      if (file.status === 'removed' || !isPackageResolved(file.filename)) continue;
      const baseText = readFile(file.previous_filename ?? file.filename, baseSha);
      const headText = readFile(file.filename, headSha);
      const parsedHead = parsePackageResolved(headText);
      const siblingSwift = readFile(siblingPackageSwiftPath(file.filename), headSha);
      const directEntries = siblingSwift ? parsePackageSwift(siblingSwift) : [];
      if (parsedHead) {
        validHeadResolved.push({ filename: file.filename, pins: parsedHead });
        out.push(...changedSwiftResolvedDependencies(baseText, headText, { directEntries }));
      } else if (headText !== baseText) {
        onUnchecked(1);
      }
    }

    for (const file of files) {
      if (file.status === 'removed' || !isPackageSwift(file.filename)) continue;
      const baseText = readFile(file.previous_filename ?? file.filename, baseSha);
      const headText = readFile(file.filename, headSha);
      const covering = validHeadResolved.filter(r =>
        isCoveringSwiftResolved(r.filename, file.filename)
      );
      for (const change of changedSwiftManifestDependencies(baseText, headText)) {
        const covered = covering.some(r => swiftPinSatisfiesManifestEntry(r.pins, change));
        if (!covered) out.push(change);
      }
    }

    return out;
  },
  lookup(change, { fetchImpl, now, githubToken, githubClient, lookupCtx }) {
    return swiftGitHubInfo(change, { fetchImpl, now, githubToken, githubClient, lookupCtx });
  },
};

// ---------------------------------------------------------------------------
// Registry & Orchestration
// ---------------------------------------------------------------------------

export const DEPENDENCY_SOURCES = [npmSource, goSource, cargoSource, swiftSource];

function enabledSources(packs, sources) {
  if (!Array.isArray(packs)) return sources;
  return sources.filter(source => source.pack === null || packs.includes(source.pack));
}

function dedupeAndOrder(changes) {
  const byKey = new Map();
  for (const change of changes) {
    const versionKey = change.displayVersion ?? change.version ?? '';
    const locationKey = change.location ? normalizeRepoUrl(change.location) : '';
    const sourceKey = change.source ? normalizeCargoLockSource(change.source) : '';
    const key = `${change.ecosystem}\0${change.name}\0${versionKey}\0${locationKey}\0${sourceKey}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, change);
    } else if (change.lookupable && !existing.lookupable) {
      byKey.set(key, { ...change, direct: Boolean(existing.direct || change.direct) });
    } else if (change.direct && !existing.direct) {
      byKey.set(key, { ...existing, direct: true });
    }
  }
  const list = [...byKey.values()];
  return [...list.filter(c => c.direct), ...list.filter(c => !c.direct)];
}

/**
 * Synchronous multi-ecosystem extraction shared by `dependencyChanges()` and `evals/run-eval.mjs`.
 * Orders each ecosystem direct-before-transitive and allocates `limit` fairly round-robin.
 */
export function extractDependencyChanges({
  files = [],
  readFile,
  baseSha = 'base',
  headSha = 'head',
  packs = null,
  repo = null,
  limit = 10,
  sources = DEPENDENCY_SOURCES,
}) {
  const active = enabledSources(packs, sources);
  const buckets = [];
  let total = 0;
  let extraUnchecked = 0;
  const onUnchecked = (count = 1) => {
    extraUnchecked += count;
  };

  for (const source of active) {
    const raw = source.extract({ files, readFile, baseSha, headSha, repo, onUnchecked });
    const ordered = dedupeAndOrder(raw);
    if (ordered.length) {
      buckets.push({ source, items: ordered, index: 0 });
      total += ordered.length;
    }
  }

  const selected = [];
  const cap = Math.max(0, limit);
  let progressed = true;
  while (selected.length < cap && progressed) {
    progressed = false;
    for (const bucket of buckets) {
      if (selected.length >= cap) break;
      if (bucket.index < bucket.items.length) {
        selected.push(bucket.items[bucket.index]);
        bucket.index += 1;
        progressed = true;
      }
    }
  }

  return { selected, uncheckedCount: total - selected.length + extraUnchecked };
}

export async function dependencyChanges({
  files = [],
  fileAt,
  baseSha,
  headSha,
  packs = null,
  repo = null,
  lookup,
  fetchImpl = fetch,
  now = Date.now(),
  clock = Date.now,
  githubToken = null,
  githubClient = null,
  limit = 10,
  deadlineMs = DEFAULT_DEADLINE_MS,
  sleep = defaultSleep,
  sources = DEPENDENCY_SOURCES,
}) {
  const active = enabledSources(packs, sources);
  const matchedFiles = files.filter(
    file => file.status !== 'removed' && active.some(source => source.matches(file.filename))
  );
  if (!matchedFiles.length) return [];

  const fetchRequests = new Map();
  const queueFetch = (filePath, ref) => {
    const key = `${ref}\0${filePath}`;
    if (!fetchRequests.has(key)) fetchRequests.set(key, [filePath, ref]);
  };

  for (const file of matchedFiles) {
    queueFetch(file.previous_filename ?? file.filename, baseSha);
    queueFetch(file.filename, headSha);
    if (isCargoLock(file.filename)) {
      const dir = dirOf(file.filename);
      queueFetch(dir ? `${dir}/Cargo.toml` : 'Cargo.toml', headSha);
    } else if (isPackageResolved(file.filename)) {
      queueFetch(siblingPackageSwiftPath(file.filename), headSha);
    }
  }

  const cache = new Map();
  await Promise.all(
    [...fetchRequests.entries()].map(async ([key, [filePath, ref]]) => {
      try {
        cache.set(key, (await fileAt(filePath, ref)) ?? null);
      } catch {
        cache.set(key, null);
      }
    })
  );

  const readFile = (filePath, ref) => cache.get(`${ref}\0${filePath}`) ?? null;
  const { selected, uncheckedCount: overflowCount } = extractDependencyChanges({
    files: matchedFiles,
    readFile,
    baseSha,
    headSha,
    packs,
    repo,
    limit,
    sources: active,
  });

  const sourceByEcosystem = new Map(active.map(s => [s.ecosystem, s]));
  const lookupCtx = { deadlineAt: clock() + deadlineMs, clock, lastCratesIoAt: null };
  const results = [];
  let uncheckedCount = overflowCount;

  for (let i = 0; i < selected.length; i += 1) {
    const change = selected[i];
    const baseVersion = change.displayVersion ?? change.version;

    if (typeof lookup !== 'function' && change.lookupable === false) {
      results.push({ name: change.name, version: baseVersion, license: null, ageDays: null });
      continue;
    }

    if (remainingBudgetMs(lookupCtx) <= 0) {
      uncheckedCount += selected.length - i;
      break;
    }

    try {
      let info;
      if (typeof lookup === 'function') {
        info =
          change.lookupable === false
            ? { license: null, ageDays: null }
            : await raceWithDeadline(
                Promise.resolve(lookup(change.name, change.lookupVersion ?? baseVersion, change)),
                lookupCtx
              );
      } else {
        const source = sourceByEcosystem.get(change.ecosystem);
        info = await raceWithDeadline(
          source.lookup(change, { fetchImpl, now, githubToken, githubClient, repo, sleep, lookupCtx }),
          lookupCtx
        );
      }
      results.push({
        name: change.name,
        version: info?.displayVersion ?? baseVersion,
        license: info?.license ?? null,
        ageDays: info?.ageDays ?? null,
      });
    } catch (error) {
      if (error instanceof DeadlineError) {
        uncheckedCount += 1;
        if (remainingBudgetMs(lookupCtx) <= 0) {
          uncheckedCount += selected.length - i - 1;
          break;
        }
      } else {
        results.push({ name: change.name, version: baseVersion, license: null, ageDays: null });
      }
    }
  }

  if (uncheckedCount > 0) results.push({ unchecked: true, count: uncheckedCount });
  return results;
}
