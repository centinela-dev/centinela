import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { addedLines, matcher } from './core.mjs';

const run = promisify(execFile);
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const DAY = 86_400_000;
const LOCKFILES = [
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/bun.lock',
  '**/go.sum',
  '**/Cargo.lock',
];

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function flatKeys(value, prefix = '', out = new Set()) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value))
      flatKeys(child, prefix ? `${prefix}.${key}` : key, out);
  } else if (prefix) {
    out.add(prefix);
  }
  return out;
}

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Keys a changed locale file has that the same file in another language lacks at the PR head.
 * `parity` is `{ dir, languages }`, for locale files laid out as `<dir>/<language>/<name>.json`.
 */
export async function localeGaps({ files, fileAt, headSha, parity, limit = 10 }) {
  if (!parity?.dir || !(parity.languages?.length > 1)) return [];
  const dir = parity.dir.replace(/\/+$/, '');
  const pattern = new RegExp(
    `^${escape(dir)}/(${parity.languages.map(escape).join('|')})(/.+\\.json)$`
  );
  const matched = [];
  const pathsToRead = new Set();
  for (const file of files) {
    const match = file.filename.match(pattern);
    if (!match || file.status === 'removed') continue;
    matched.push({ file, language: match[1], suffix: match[2] });
    pathsToRead.add(file.filename);
    for (const language of parity.languages) {
      if (language !== match[1]) pathsToRead.add(`${dir}/${language}${match[2]}`);
    }
  }
  if (!matched.length) return [];
  const keyCache = new Map(
    await Promise.all(
      [...pathsToRead].map(async filePath => [
        filePath,
        flatKeys(parseJson(await fileAt(filePath, headSha))),
      ])
    )
  );
  const gaps = [];
  for (const { file, language: mineLang, suffix } of matched) {
    const mineKeys = keyCache.get(file.filename) ?? new Set();
    for (const language of parity.languages) {
      if (language === mineLang) continue;
      const other = `${dir}/${language}${suffix}`;
      const theirKeys = keyCache.get(other) ?? new Set();
      for (const key of mineKeys) {
        if (!theirKeys.has(key)) gaps.push({ file: file.filename, missingIn: other, key });
        if (gaps.length >= limit) return gaps;
      }
    }
  }
  return gaps;
}

// Overrides and resolutions redirect what gets installed just like a direct dependency.
const OVERRIDE_FIELDS = [
  ['overrides', manifest => manifest?.overrides],
  ['pnpm.overrides', manifest => manifest?.pnpm?.overrides],
  ['resolutions', manifest => manifest?.resolutions],
];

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
  if (/^(workspace:|npm:|file:|link:|git|https?:|github:|catalog:)/.test(spec)) return null;
  return spec.match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0] ?? null;
}

export async function registryInfo(name, version, { fetchImpl = fetch, now = Date.now() } = {}) {
  const url = `https://registry.npmjs.org/${name.replace('/', '%2f')}`;
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return { license: null, ageDays: null };
    const doc = await response.json();
    const manifest = doc.versions?.[version];
    const license =
      typeof manifest?.license === 'string' ? manifest.license : (manifest?.license?.type ?? null);
    const published = doc.time?.[version];
    return { license, ageDays: published ? Math.floor((now - Date.parse(published)) / DAY) : null };
  } catch {
    return { license: null, ageDays: null };
  }
}

export async function dependencyChanges({
  files,
  fileAt,
  baseSha,
  headSha,
  lookup = registryInfo,
  limit = 10,
}) {
  const results = [];
  for (const file of files) {
    if (!(file.filename === 'package.json' || file.filename.endsWith('/package.json'))) continue;
    if (file.status === 'removed') continue;
    const [base, head] = await Promise.all([
      fileAt(file.filename, baseSha),
      fileAt(file.filename, headSha),
    ]);
    for (const change of changedDependencies(parseJson(base), parseJson(head))) {
      if (results.length >= limit) return results;
      const version = pinnedVersion(change.spec);
      const info = version ? await lookup(change.name, version) : { license: null, ageDays: null };
      results.push({ name: change.name, version: version ?? change.spec, ...info });
    }
  }
  return results;
}

const SPANISH_COMMON_TYPO_FP = new Set([
  'foto',
  'fotos',
  'numero',
  'fecha',
  'orden',
  'total',
  'cambio',
  'usuario',
]);

/** Run typos over the added lines only, mapping results back to the PR's line numbers. */
export async function findTypos({
  files,
  exclude = [],
  ignoreWords = [],
  spanishEnabled = false,
  binary = process.env.TYPOS_BIN || 'typos',
  required = false,
}) {
  const skip = matcher([...LOCKFILES, '**/*.svg', ...exclude]);
  const ignored = new Set([
    ...ignoreWords.map(w => String(w).toLowerCase()),
    ...(spanishEnabled ? SPANISH_COMMON_TYPO_FP : []),
  ]);
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-typos-'));
  const map = new Map();
  try {
    for (const file of files) {
      if (skip(file.filename)) continue;
      const lines = addedLines(file.patch);
      if (!lines.length) continue;
      const target = path.resolve(dir, file.filename);
      if (!target.startsWith(`${dir}${path.sep}`)) continue;
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, lines.map(l => l.text).join('\n'));
      map.set(path.relative(dir, target).split(path.sep).join('/'), lines);
    }
    if (!map.size) return [];
    let stdout;
    try {
      ({ stdout } = await run(binary, ['--format', 'json', '.'], {
        cwd: dir,
        maxBuffer: 16 * 1024 * 1024,
      }));
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (required) throw new Error(`centinela: typos binary not found (${binary})`);
        return null;
      }
      stdout = error.stdout ?? '';
      if (!stdout) throw error;
    }
    return stdout
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
      .filter(entry => entry.type === 'typo' && !ignored.has(String(entry.typo).toLowerCase()))
      .map(entry => {
        const file = entry.path.replace(/^\.\//, '');
        const original = map.get(file)?.[entry.line_num - 1];
        return {
          file,
          line: original?.line ?? null,
          typo: entry.typo,
          corrections: entry.corrections ?? [],
        };
      });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const MAX_AST_GREP_BYTES = 500 * 1024;
const MAX_AST_GREP_FILES = 40;

function isSafeRelativeFile(filename = '') {
  if (!filename || typeof filename !== 'string') return false;
  if (filename.includes('\0') || filename.includes('\\') || filename.startsWith('/')) return false;
  const parts = filename.split(/[\\/]/);
  return parts.every(p => p !== '..' && p !== '.');
}

/** `rejected` marks a requested binary that exists but is not a working ast-grep, so its files stay visible. */
async function resolveAstGrepBinary({ requested, execImpl, timeoutMs, log = () => {} }) {
  if (requested) {
    // Scans run in a temp dir, so a relative path is pinned to where it was given.
    const bin = /[\\/]/.test(requested) ? path.resolve(requested) : requested;
    try {
      const { stdout, stderr } = await execImpl(bin, ['--version'], { timeout: Math.min(timeoutMs, 5000) });
      if (/ast-grep/i.test(`${stdout ?? ''}${stderr ?? ''}`)) return { binary: bin, rejected: false };
      log(`ast-grep: ${requested} does not identify as ast-grep`);
    } catch (error) {
      if (error?.code === 'ENOENT') return { binary: null, rejected: false };
      log(`ast-grep: ${requested} could not be run (${error?.code ?? error?.message})`);
    }
    return { binary: null, rejected: true };
  }
  // Prefer `ast-grep` over `sg` because Linux runners preinstall `/usr/bin/sg` (shadow-utils).
  try {
    await execImpl('ast-grep', ['--version'], { timeout: Math.min(timeoutMs, 5000) });
    return { binary: 'ast-grep', rejected: false };
  } catch (error) {
    if (error.code !== 'ENOENT') return { binary: 'ast-grep', rejected: false };
  }
  try {
    const { stdout } = await execImpl('sg', ['--version'], { timeout: Math.min(timeoutMs, 5000) });
    if (/ast-grep/i.test(String(stdout ?? ''))) return { binary: 'sg', rejected: false };
  } catch {
    // sg unavailable or not ast-grep.
  }
  return { binary: null, rejected: false };
}

/** The strongest severity among the rules that missed a file, capped at maintainer: a person decides. */
function uncheckedSeverity(rules) {
  return rules.some(rule => rule.severity !== 'suggestion') ? 'maintainer' : 'suggestion';
}

/**
 * Runs optional structural ast-grep rules defined in base-branch config against regular changed
 * files materialized inside an isolated temp directory (<=500 KB per file, no symlinks, 15s timeout).
 * Files a rule wanted but could not check come back as `ast-grep-unchecked` findings, never silently.
 * Returns `null` when no `ast-grep` binary is found so callers degrade cleanly; a requested binary that is not
 * ast-grep reports every wanted file as unchecked instead.
 */
export async function findAstGrepFindings({
  files = [],
  fileAt,
  headSha,
  rules = [],
  binary = process.env.AST_GREP_BIN || null,
  required = false,
  timeoutMs = 15_000,
  execImpl = run,
  log = () => {},
}) {
  if (!rules.length || !files.length || typeof fileAt !== 'function') return [];
  const candidateFiles = files.filter(f => typeof f?.filename === 'string' && f.filename && f.status !== 'removed');
  if (!candidateFiles.length) return [];

  // Match rule globs before applying the per-run file cap so unrelated files never crowd out targets.
  const matchedByRule = rules.map(rule => {
    const inPaths = rule.paths?.length ? matcher(rule.paths) : () => true;
    const excluded = matcher(rule.exclude ?? []);
    const matched = candidateFiles.filter(f => inPaths(f.filename) && !excluded(f.filename));
    return { rule, matched };
  });
  const wanted = [...new Set(matchedByRule.flatMap(m => m.matched))];
  if (!wanted.length) return [];

  // Each file a rule wanted but could not check, with the rules that missed it.
  const unchecked = new Map();
  const miss = (filename, missedRules) => {
    const set = unchecked.get(filename) ?? new Set();
    for (const rule of missedRules) set.add(rule);
    unchecked.set(filename, set);
  };
  const wantedBy = filename => matchedByRule.filter(m => m.matched.some(f => f.filename === filename)).map(m => m.rule);
  const uncheckedFindings = () =>
    [...unchecked].map(([filename, missedRules]) => ({
      id: 'ast-grep-unchecked',
      severity: uncheckedSeverity([...missedRules]),
      file: filename,
      params: {},
    }));

  const { binary: resolvedBinary, rejected } = await resolveAstGrepBinary({
    requested: binary,
    execImpl,
    timeoutMs,
    log,
  });
  if (!resolvedBinary) {
    if (required) throw new Error(`centinela: ast-grep binary not found (${binary ?? 'ast-grep'} is missing or is not ast-grep)`);
    if (!rejected) return null;
    for (const file of wanted) miss(file.filename, wantedBy(file.filename));
    return uncheckedFindings();
  }
  const checkable = [];
  for (const file of wanted) {
    // Unsafe names (traversal, backslashes) and a root sgconfig.yml, which ast-grep would read as its own
    // configuration, are never materialized.
    if (!isSafeRelativeFile(file.filename) || /^sgconfig\.ya?ml$/i.test(file.filename)) {
      miss(file.filename, wantedBy(file.filename));
      continue;
    }
    const added = new Set(addedLines(file.patch).map(l => l.line));
    if (added.size) checkable.push({ file, added });
    // GitHub drops the patch of very large diffs; binary and deletion-only files have nothing to check.
    else if (!file.patch && file.additions > 0) miss(file.filename, wantedBy(file.filename));
  }
  for (const { file } of checkable.slice(MAX_AST_GREP_FILES)) miss(file.filename, wantedBy(file.filename));

  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-sg-'));
  const addedByFile = new Map();
  const relByOriginal = new Map();
  const findings = [];
  try {
    const batch = checkable.slice(0, MAX_AST_GREP_FILES);
    const fetched = await Promise.all(
      batch.map(async entry => {
        const target = path.resolve(dir, entry.file.filename);
        if (!target.startsWith(`${dir}${path.sep}`)) return null;
        const content = await fileAt(entry.file.filename, headSha).catch(() => null);
        return { ...entry, target, content };
      })
    );
    for (const item of fetched) {
      if (!item) continue;
      const { file, added, target, content } = item;
      if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_AST_GREP_BYTES) {
        miss(file.filename, wantedBy(file.filename));
        continue;
      }
      try {
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content, 'utf8');
      } catch {
        // Names the local filesystem cannot hold (e.g. ENAMETOOLONG) are reported, never fatal.
        miss(file.filename, wantedBy(file.filename));
        continue;
      }
      const rel = path.relative(dir, target).split(path.sep).join('/');
      relByOriginal.set(file.filename, rel);
      addedByFile.set(rel, added);
    }

    for (const { rule, matched } of matchedByRule) {
      const targets = matched.filter(f => relByOriginal.has(f.filename));
      if (!targets.length) continue;
      let stdout = '';
      try {
        ({ stdout } = await execImpl(
          resolvedBinary,
          [
            'run',
            `--pattern=${rule.pattern}`,
            `--lang=${rule.language}`,
            '--json=stream',
            '--',
            ...targets.map(f => relByOriginal.get(f.filename)),
          ],
          { cwd: dir, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }
        ));
      } catch (error) {
        if (error.code === 'ENOENT') {
          if (required) throw new Error(`centinela: ast-grep binary not found (${resolvedBinary})`);
          return null;
        }
        // Exit 1 only means no match; anything else (bad pattern, timeout) left these files unchecked,
        // but matches streamed before the failure still count.
        if (error.code !== 1) {
          log(`ast-grep rule ${rule.id} failed (${error.code ?? (error.killed ? 'timeout' : 'error')}); its files are reported as unchecked`);
          for (const f of targets) miss(f.filename, [rule]);
        }
        stdout = error.stdout ?? '';
      }
      for (const rawLine of String(stdout).split(/\r?\n/).filter(Boolean)) {
        let match;
        try {
          match = JSON.parse(rawLine);
        } catch {
          continue;
        }
        const file = String(match.file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
        const line = (match.range?.start?.line ?? 0) + 1;
        const added = addedByFile.get(file);
        if (!added || !added.has(line)) continue;
        findings.push({
          id: rule.id,
          severity: rule.severity,
          file,
          line,
          params: { message: rule.message },
        });
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  findings.push(...uncheckedFindings());
  return findings;
}
