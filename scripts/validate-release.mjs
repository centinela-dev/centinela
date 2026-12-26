#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG_RE =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const NPM_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const MIN_NPM_VERSION = [11, 5, 1];

function isDirectExecution(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(metaUrl);
  }
}

function isNpmVersionSupported(npmVersion) {
  if (typeof npmVersion !== 'string') return false;
  const match = NPM_SEMVER_RE.exec(npmVersion.trim());
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== MIN_NPM_VERSION[i]) return parts[i] > MIN_NPM_VERSION[i];
  }
  return !match[4];
}

export function validateRelease({ refName, pkg, lockfile, npmVersion }) {
  if (typeof refName !== 'string' || !TAG_RE.test(refName)) {
    throw new Error(`Invalid release tag "${refName}": expected SemVer vX.Y.Z or vX.Y.Z-prerelease`);
  }
  const match = TAG_RE.exec(refName);
  const version = refName.slice(1);
  const isPrerelease = Boolean(match[4]);

  if (!pkg || pkg.version !== version) {
    throw new Error(`Tag ${refName} does not match package.json version "${pkg?.version ?? ''}"`);
  }
  if (!lockfile || lockfile.version !== version) {
    throw new Error(`Tag ${refName} does not match package-lock.json version "${lockfile?.version ?? ''}"`);
  }
  const rootPkgVersion = lockfile.packages?.['']?.version;
  if (rootPkgVersion !== version) {
    throw new Error(
      `Tag ${refName} does not match package-lock.json packages[""].version "${rootPkgVersion ?? ''}"`
    );
  }
  if (!isNpmVersionSupported(npmVersion)) {
    throw new Error(`npm version "${npmVersion}" is unsupported: OIDC trusted publishing requires npm >= 11.5.1`);
  }

  return { version, isPrerelease };
}

export function readNpmVersion({
  platform = process.platform,
  env = process.env,
  execFileSyncImpl = execFileSync,
} = {}) {
  const options = {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  if (platform === 'win32') {
    const comSpec = env?.ComSpec || env?.COMSPEC || 'cmd.exe';
    return execFileSyncImpl(comSpec, ['/d', '/s', '/c', 'npm.cmd --version'], options).trim();
  }
  return execFileSyncImpl('npm', ['--version'], options).trim();
}

if (isDirectExecution(import.meta.url)) {
  try {
    const refName = process.env.REF_NAME ?? '';
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const lockfile = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
    const npmVersion = readNpmVersion();

    const result = validateRelease({ refName, pkg, lockfile, npmVersion });
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `is_prerelease=${result.isPrerelease}\n`);
    }
    console.log(`Validated release v${result.version} (prerelease=${result.isPrerelease}, npm=${npmVersion})`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
