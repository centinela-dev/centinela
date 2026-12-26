import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BINARIES,
  applyBinaryUpdates,
  compareSemver,
  downloadAndVerifyAsset,
  fetchEligibleRelease,
  parseActionBinaries,
  planBinaryUpdates,
  runCli,
} from '../scripts/update-binaries.mjs';
import { checkWorkflows, runLines } from '../src/lib/workflows.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NOW = Date.parse('2026-12-26T12:00:00Z');
const DAY_MS = 86_400_000;

const FIXTURE_ACTION_YML = `name: Fixture Action
runs:
  using: composite
  steps:
    - name: Install typos
      id: typos
      shell: bash
      env:
        TYPOS_VERSION: v1.51.1
      run: |
        case "\${os}/\${arch}" in
          Linux/x86_64)
            target="x86_64-unknown-linux-musl"
            expected="${'1'.repeat(64)}"
            ;;
          Linux/aarch64|Linux/arm64)
            target="aarch64-unknown-linux-musl"
            expected="${'2'.repeat(64)}"
            ;;
          Darwin/arm64|Darwin/aarch64)
            target="aarch64-apple-darwin"
            expected="${'3'.repeat(64)}"
            ;;
          Darwin/x86_64)
            target="x86_64-apple-darwin"
            expected="${'4'.repeat(64)}"
            ;;
        esac

    - name: Install ast-grep
      id: ast_grep
      shell: bash
      env:
        AST_GREP_VERSION: 0.51.3
      run: |
        case "\${os}/\${arch}" in
          Linux/x86_64)
            target="x86_64-unknown-linux-musl"
            expected="${'a'.repeat(64)}"
            ;;
          Linux/aarch64|Linux/arm64)
            target="aarch64-unknown-linux-musl"
            expected="${'b'.repeat(64)}"
            ;;
          Darwin/arm64|Darwin/aarch64)
            target="aarch64-apple-darwin"
            expected="${'c'.repeat(64)}"
            ;;
          Darwin/x86_64)
            target="x86_64-apple-darwin"
            expected="${'d'.repeat(64)}"
            ;;
        esac

    - name: Review
      shell: bash
      run: echo ok
`;

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GITHUB_') || key.startsWith('RUNNER_') || key === 'GH_TOKEN') continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function makeRelease(
  spec,
  tag,
  publishedAt,
  {
    draft = false,
    prerelease = false,
    omitTarget = null,
    includeDigest = true,
    badUrl = false,
    customUrl = null,
    badDigest = null,
    htmlUrl = null,
    assetCreatedAt = publishedAt,
    assetUpdatedAt = publishedAt,
  } = {}
) {
  const assets = [];
  const payloads = new Map();
  for (const target of spec.targets) {
    if (target === omitTarget) continue;
    const name = spec.assetName(tag, target);
    const bytes = Buffer.from(`archive:${spec.repo}:${tag}:${target}`);
    const digest = sha256Hex(bytes);
    const url = customUrl
      ? customUrl(name)
      : badUrl
        ? `https://evil.example.com/${name}`
        : `https://github.com/${spec.repo}/releases/download/${tag}/${name}`;
    payloads.set(url, { bytes, digest });
    const asset = {
      name,
      browser_download_url: url,
      digest: badDigest !== null ? badDigest : includeDigest ? `sha256:${digest}` : null,
    };
    if (assetCreatedAt !== null) asset.created_at = assetCreatedAt;
    if (assetUpdatedAt !== null) asset.updated_at = assetUpdatedAt;
    assets.push(asset);
  }
  return {
    release: {
      tag_name: tag,
      draft,
      prerelease,
      published_at: publishedAt,
      html_url: htmlUrl ?? `https://github.com/${spec.repo}/releases/tag/${tag}`,
      assets,
    },
    payloads,
  };
}

function createMockFetch({ releasesByRepo, payloads, stream = true, onDownload = () => {} }) {
  return async (url, opts) => {
    assert.ok(opts?.signal, 'fetch call must pass AbortSignal');
    for (const [repo, releases] of Object.entries(releasesByRepo)) {
      if (url === `https://api.github.com/repos/${repo}/releases?per_page=100`) {
        return {
          ok: true,
          status: 200,
          url,
          json: async () => releases,
        };
      }
    }
    if (payloads.has(url)) {
      onDownload(url);
      const { bytes } = payloads.get(url);
      if (stream) {
        const body = new ReadableStream({
          start(controller) {
            const mid = Math.max(1, Math.floor(bytes.length / 2));
            controller.enqueue(bytes.subarray(0, mid));
            if (mid < bytes.length) controller.enqueue(bytes.subarray(mid));
            controller.close();
          },
        });
        return { ok: true, status: 200, url, body };
      }
      return {
        ok: true,
        status: 200,
        url,
        body: null,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    }
    return { ok: false, status: 404, url, text: async () => 'Not found' };
  };
}

test('compareSemver orders numeric segments and rejects invalid strings', () => {
  assert.equal(compareSemver('1.9.0', '1.10.0'), -1);
  assert.equal(compareSemver('v1.51.1', 'v1.53.0'), -1);
  assert.equal(compareSemver('0.51.4', '0.51.3'), 1);
  assert.equal(compareSemver('v1.51.1', '1.51.1'), 0);
  assert.throws(() => compareSemver('1.2', '1.2.0'), /invalid semver/i);
  assert.throws(() => compareSemver('v1.2.3-rc.1', 'v1.2.3'), /invalid semver/i);
});

test('parseActionBinaries parses real action.yml structurally and rejects malformed input', async () => {
  const realAction = await readFile(path.join(ROOT, 'action.yml'), 'utf8');
  const parsed = parseActionBinaries(realAction);

  for (const [name, spec] of Object.entries(BINARIES)) {
    assert.ok(parsed[name], `missing ${name}`);
    assert.match(parsed[name].version, spec.tagPattern, `${name} version matches tagPattern`);
    const digests = Object.values(parsed[name].checksums);
    assert.equal(digests.length, spec.targets.length);
    for (const target of spec.targets) {
      assert.match(parsed[name].checksums[target], /^[0-9a-f]{64}$/, `${name} ${target} checksum`);
    }
    assert.equal(new Set(digests).size, spec.targets.length, `${name} checksums are distinct`);
  }

  assert.throws(() => parseActionBinaries(''), /Install typos/);
  assert.throws(
    () => parseActionBinaries(FIXTURE_ACTION_YML.replace('Install ast-grep', 'Install something-else')),
    /Install ast-grep/
  );
  assert.throws(
    () => parseActionBinaries(FIXTURE_ACTION_YML.replace('target="x86_64-apple-darwin"', 'target="unknown"')),
    /x86_64-apple-darwin/
  );
  assert.throws(
    () => parseActionBinaries(FIXTURE_ACTION_YML.replace('1'.repeat(64), 'not-a-sha')),
    /x86_64-unknown-linux-musl/
  );
});

test('planBinaryUpdates selects highest eligible semver when newest release is in cooldown', async () => {
  const typosTooNew = makeRelease(BINARIES.typos, 'v1.54.0', new Date(NOW - 3 * DAY_MS).toISOString());
  const typosEligible = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 20 * DAY_MS).toISOString());
  const typosOlderEligible = makeRelease(BINARIES.typos, 'v1.52.0', new Date(NOW - 40 * DAY_MS).toISOString());
  const astTooNew = makeRelease(BINARIES['ast-grep'], '0.51.4', new Date(NOW - 5 * DAY_MS).toISOString());

  const payloads = new Map([...typosTooNew.payloads, ...typosEligible.payloads, ...typosOlderEligible.payloads, ...astTooNew.payloads]);
  const downloaded = [];
  const fetchImpl = createMockFetch({
    releasesByRepo: {
      'crate-ci/typos': [typosTooNew.release, typosEligible.release, typosOlderEligible.release],
      'ast-grep/ast-grep': [astTooNew.release],
    },
    payloads,
    onDownload: url => downloaded.push(url),
  });

  const result = await planBinaryUpdates({
    actionYml: FIXTURE_ACTION_YML,
    fetchImpl,
    minAgeDays: 14,
    now: NOW,
  });

  assert.equal(result.changed, true);
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].tool, 'typos');
  assert.equal(result.updates[0].from, 'v1.51.1');
  assert.equal(result.updates[0].to, 'v1.53.0');
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].tool, 'ast-grep');
  assert.equal(result.skipped[0].reason, 'cooldown');
  assert.equal(downloaded.length, 4);

  const reparsed = parseActionBinaries(result.nextActionYml);
  assert.equal(reparsed.typos.version, 'v1.53.0');
  assert.equal(reparsed['ast-grep'].version, '0.51.3');
  assert.match(result.title, /^chore\(deps\): update typos to v1\.53\.0$/);
  assert.match(result.body, /approve pending workflow runs/i);
});

test('planBinaryUpdates treats equal or lower semver releases as up-to-date with zero downloads', async () => {
  const typosSame = makeRelease(BINARIES.typos, 'v1.51.1', new Date(NOW - 30 * DAY_MS).toISOString());
  const typosLower = makeRelease(BINARIES.typos, 'v1.50.9', new Date(NOW - 60 * DAY_MS).toISOString());
  const astLower = makeRelease(BINARIES['ast-grep'], '0.50.0', new Date(NOW - 60 * DAY_MS).toISOString());

  const payloads = new Map([...typosSame.payloads, ...typosLower.payloads, ...astLower.payloads]);
  const downloaded = [];
  const fetchImpl = createMockFetch({
    releasesByRepo: {
      'crate-ci/typos': [typosSame.release, typosLower.release],
      'ast-grep/ast-grep': [astLower.release],
    },
    payloads,
    onDownload: url => downloaded.push(url),
  });

  const result = await planBinaryUpdates({
    actionYml: FIXTURE_ACTION_YML,
    fetchImpl,
    minAgeDays: 14,
    now: NOW,
  });

  assert.equal(result.changed, false);
  assert.equal(result.updates.length, 0);
  assert.equal(downloaded.length, 0);
  assert.equal(result.nextActionYml, FIXTURE_ACTION_YML);
});

test('planBinaryUpdates bypasses cooldown when minAgeDays is 0 and fails closed when asset.digest is absent', async () => {
  const typosNew = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 2 * DAY_MS).toISOString(), { includeDigest: true });
  const astNew = makeRelease(BINARIES['ast-grep'], '0.51.4', new Date(NOW - 1 * DAY_MS).toISOString(), { includeDigest: true });
  const payloads = new Map([...typosNew.payloads, ...astNew.payloads]);

  const fetchImpl = createMockFetch({
    releasesByRepo: {
      'crate-ci/typos': [typosNew.release],
      'ast-grep/ast-grep': [astNew.release],
    },
    payloads,
    stream: false,
  });

  const cooled = await planBinaryUpdates({
    actionYml: FIXTURE_ACTION_YML,
    fetchImpl,
    minAgeDays: 14,
    now: NOW,
  });
  assert.equal(cooled.changed, false);
  assert.deepEqual(
    cooled.skipped.map(s => s.reason),
    ['cooldown', 'cooldown']
  );

  const immediate = await planBinaryUpdates({
    actionYml: FIXTURE_ACTION_YML,
    fetchImpl,
    minAgeDays: 0,
    now: NOW,
  });
  assert.equal(immediate.changed, true);
  assert.equal(immediate.updates.length, 2);
  assert.equal(immediate.title, 'chore(deps): update typos and ast-grep');

  const reparsed = parseActionBinaries(immediate.nextActionYml);
  assert.equal(reparsed.typos.version, 'v1.53.0');
  assert.equal(reparsed['ast-grep'].version, '0.51.4');
  for (const target of BINARIES['ast-grep'].targets) {
    const url = `https://github.com/ast-grep/ast-grep/releases/download/0.51.4/app-${target}.zip`;
    assert.equal(reparsed['ast-grep'].checksums[target], payloads.get(url).digest);
  }

  // Fail closed when asset.digest is null/missing
  const astNoDigest = makeRelease(BINARIES['ast-grep'], '0.51.4', new Date(NOW - 20 * DAY_MS).toISOString(), {
    includeDigest: false,
  });
  await assert.rejects(
    planBinaryUpdates({
      actionYml: FIXTURE_ACTION_YML,
      fetchImpl: createMockFetch({
        releasesByRepo: {
          'crate-ci/typos': [],
          'ast-grep/ast-grep': [astNoDigest.release],
        },
        payloads: astNoDigest.payloads,
      }),
      minAgeDays: 14,
      now: NOW,
    }),
    /digest/i
  );
});

test('fetchEligibleRelease enforces cooldown on mutable release asset timestamps', async () => {
  // Old published_at (30d) but asset re-uploaded 1 minute ago -> cooldown
  const mutated = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 30 * DAY_MS).toISOString(), {
    assetCreatedAt: new Date(NOW - 30 * DAY_MS).toISOString(),
    assetUpdatedAt: new Date(NOW - 60_000).toISOString(),
  });
  const cooled = await fetchEligibleRelease({
    spec: BINARIES.typos,
    currentVersion: 'v1.51.1',
    fetchImpl: createMockFetch({
      releasesByRepo: { 'crate-ci/typos': [mutated.release] },
      payloads: mutated.payloads,
    }),
    minAgeDays: 14,
    now: NOW,
  });
  assert.equal(cooled.skipped, 'cooldown');
  assert.equal(cooled.version, 'v1.53.0');

  // Falls back to older release whose assets satisfy cooldown
  const stableOlder = makeRelease(BINARIES.typos, 'v1.52.0', new Date(NOW - 40 * DAY_MS).toISOString());
  const fallback = await fetchEligibleRelease({
    spec: BINARIES.typos,
    currentVersion: 'v1.51.1',
    fetchImpl: createMockFetch({
      releasesByRepo: { 'crate-ci/typos': [mutated.release, stableOlder.release] },
      payloads: new Map([...mutated.payloads, ...stableOlder.payloads]),
    }),
    minAgeDays: 14,
    now: NOW,
  });
  assert.equal(fallback.skipped, null);
  assert.equal(fallback.version, 'v1.52.0');

  // Missing updated_at falls back to created_at (too young -> cooldown, old enough -> eligible)
  const youngCreated = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 30 * DAY_MS).toISOString(), {
    assetCreatedAt: new Date(NOW - 60_000).toISOString(),
    assetUpdatedAt: null,
  });
  const youngCreatedRes = await fetchEligibleRelease({
    spec: BINARIES.typos,
    currentVersion: 'v1.51.1',
    fetchImpl: createMockFetch({
      releasesByRepo: { 'crate-ci/typos': [youngCreated.release] },
      payloads: youngCreated.payloads,
    }),
    minAgeDays: 14,
    now: NOW,
  });
  assert.equal(youngCreatedRes.skipped, 'cooldown');

  const oldCreatedOnly = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 30 * DAY_MS).toISOString(), {
    assetCreatedAt: new Date(NOW - 20 * DAY_MS).toISOString(),
    assetUpdatedAt: null,
  });
  const oldCreatedRes = await fetchEligibleRelease({
    spec: BINARIES.typos,
    currentVersion: 'v1.51.1',
    fetchImpl: createMockFetch({
      releasesByRepo: { 'crate-ci/typos': [oldCreatedOnly.release] },
      payloads: oldCreatedOnly.payloads,
    }),
    minAgeDays: 14,
    now: NOW,
  });
  assert.equal(oldCreatedRes.skipped, null);
  assert.equal(oldCreatedRes.version, 'v1.53.0');

  // Young created_at with older updated_at still triggers cooldown
  const youngCreatedOldUpdated = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 30 * DAY_MS).toISOString(), {
    assetCreatedAt: new Date(NOW - 60_000).toISOString(),
    assetUpdatedAt: new Date(NOW - 20 * DAY_MS).toISOString(),
  });
  const youngCreatedOldUpdatedRes = await fetchEligibleRelease({
    spec: BINARIES.typos,
    currentVersion: 'v1.51.1',
    fetchImpl: createMockFetch({
      releasesByRepo: { 'crate-ci/typos': [youngCreatedOldUpdated.release] },
      payloads: youngCreatedOldUpdated.payloads,
    }),
    minAgeDays: 14,
    now: NOW,
  });
  assert.equal(youngCreatedOldUpdatedRes.skipped, 'cooldown');

  // Both created_at and updated_at missing -> fail closed
  const noTimestamps = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 30 * DAY_MS).toISOString(), {
    assetCreatedAt: null,
    assetUpdatedAt: null,
  });
  await assert.rejects(
    fetchEligibleRelease({
      spec: BINARIES.typos,
      currentVersion: 'v1.51.1',
      fetchImpl: createMockFetch({
        releasesByRepo: { 'crate-ci/typos': [noTimestamps.release] },
        payloads: noTimestamps.payloads,
      }),
      minAgeDays: 14,
      now: NOW,
    }),
    /missing asset timestamps/i
  );

  // Invalid asset timestamp string -> fail closed
  const badTimestamp = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 30 * DAY_MS).toISOString(), {
    assetCreatedAt: new Date(NOW - 30 * DAY_MS).toISOString(),
    assetUpdatedAt: 'not-a-timestamp',
  });
  await assert.rejects(
    fetchEligibleRelease({
      spec: BINARIES.typos,
      currentVersion: 'v1.51.1',
      fetchImpl: createMockFetch({
        releasesByRepo: { 'crate-ci/typos': [badTimestamp.release] },
        payloads: badTimestamp.payloads,
      }),
      minAgeDays: 14,
      now: NOW,
    }),
    /invalid asset updated_at timestamp/i
  );
});

test('planBinaryUpdates ignores malicious html_url and constructs canonical GitHub release link', async () => {
  const typosMalicious = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 20 * DAY_MS).toISOString(), {
    htmlUrl: 'https://evil.example/x)[injected](https://evil.example',
  });
  const result = await planBinaryUpdates({
    actionYml: FIXTURE_ACTION_YML,
    fetchImpl: createMockFetch({
      releasesByRepo: {
        'crate-ci/typos': [typosMalicious.release],
        'ast-grep/ast-grep': [],
      },
      payloads: typosMalicious.payloads,
    }),
    minAgeDays: 14,
    now: NOW,
  });

  assert.equal(result.changed, true);
  assert.ok(result.body.includes('[crate-ci/typos@v1.53.0](https://github.com/crate-ci/typos/releases/tag/v1.53.0)'));
  assert.ok(!result.body.includes('evil.example'));
  assert.ok(!result.body.includes('injected'));
});

test('fetchEligibleRelease and downloadAndVerifyAsset reject unsafe releases, redirects, sizes, and digests', async () => {
  const draft = makeRelease(BINARIES.typos, 'v1.55.0', new Date(NOW - 30 * DAY_MS).toISOString(), { draft: true });
  const pre = makeRelease(BINARIES.typos, 'v1.54.0', new Date(NOW - 30 * DAY_MS).toISOString(), { prerelease: true });
  const badTag = makeRelease(BINARIES.typos, 'v1.53.0-rc1', new Date(NOW - 30 * DAY_MS).toISOString());

  const ignored = await fetchEligibleRelease({
    spec: BINARIES.typos,
    currentVersion: 'v1.51.1',
    fetchImpl: createMockFetch({
      releasesByRepo: { 'crate-ci/typos': [draft.release, pre.release, badTag.release] },
      payloads: new Map(),
    }),
    minAgeDays: 14,
    now: NOW,
  });
  assert.equal(ignored.skipped, 'up-to-date');

  const missingAsset = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 30 * DAY_MS).toISOString(), {
    omitTarget: 'x86_64-apple-darwin',
  });
  await assert.rejects(
    fetchEligibleRelease({
      spec: BINARIES.typos,
      currentVersion: 'v1.51.1',
      fetchImpl: createMockFetch({
        releasesByRepo: { 'crate-ci/typos': [missingAsset.release] },
        payloads: new Map(),
      }),
      minAgeDays: 14,
      now: NOW,
    }),
    /missing asset/i
  );

  const badHost = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 30 * DAY_MS).toISOString(), { badUrl: true });
  await assert.rejects(
    fetchEligibleRelease({
      spec: BINARIES.typos,
      currentVersion: 'v1.51.1',
      fetchImpl: createMockFetch({
        releasesByRepo: { 'crate-ci/typos': [badHost.release] },
        payloads: new Map(),
      }),
      minAgeDays: 14,
      now: NOW,
    }),
    /unexpected download url/i
  );

  const prefix = 'https://github.com/crate-ci/typos/releases/download/v1.53.0/';
  const validName = 'typos-v1.53.0-x86_64-unknown-linux-musl.tar.gz';
  const validUrl = `${prefix}${validName}`;
  const samplePayload = Buffer.from('archive-payload');
  const sampleDigest = `sha256:${sha256Hex(samplePayload)}`;

  // Path traversal via .. and %2e%2e rejected in fetchEligibleRelease and downloadAndVerifyAsset
  const traversalRelease = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 30 * DAY_MS).toISOString(), {
    customUrl: name => `${prefix}../../../../../evil/repo/releases/download/v1.0.0/${name}`,
  });
  await assert.rejects(
    fetchEligibleRelease({
      spec: BINARIES.typos,
      currentVersion: 'v1.51.1',
      fetchImpl: createMockFetch({
        releasesByRepo: { 'crate-ci/typos': [traversalRelease.release] },
        payloads: new Map(),
      }),
      minAgeDays: 14,
      now: NOW,
    }),
    /unexpected download url/i
  );

  await assert.rejects(
    downloadAndVerifyAsset({
      url: `${prefix}../../../../../evil/repo/releases/download/v1.0.0/${validName}`,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async () => {
        throw new Error('should not fetch traversal URL');
      },
    }),
    /unexpected download url/i
  );

  await assert.rejects(
    downloadAndVerifyAsset({
      url: `${prefix}%2e%2e/${validName}`,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async () => {
        throw new Error('should not fetch encoded traversal URL');
      },
    }),
    /unexpected download url/i
  );

  // Missing expectedDigest fails closed without fetching
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: null,
      fetchImpl: async () => {
        throw new Error('should not fetch without digest');
      },
    }),
    /missing or malformed expected digest/i
  );

  // Manual redirect allowlist: github.com -> 302 -> release-assets.githubusercontent.com succeeds and cancels redirect body
  let redirectBodyCanceled = false;
  const seenHops = [];
  const verified = await downloadAndVerifyAsset({
    url: validUrl,
    expectedPrefix: prefix,
    expectedAssetName: validName,
    expectedDigest: sampleDigest,
    fetchImpl: async (hopUrl, opts) => {
      assert.equal(opts.redirect, 'manual', 'asset downloads must use redirect: manual');
      assert.equal(opts.headers?.Authorization, undefined, 'asset downloads must never send Authorization');
      assert.equal(opts.headers?.authorization, undefined, 'asset downloads must never send authorization');
      seenHops.push(hopUrl);
      if (seenHops.length === 1) {
        return {
          ok: false,
          status: 302,
          url: hopUrl,
          headers: new Headers({
            location: 'https://release-assets.githubusercontent.com/github-production-release-asset/123?sig=ok',
          }),
          body: {
            cancel: async () => {
              redirectBodyCanceled = true;
            },
          },
        };
      }
      return {
        ok: true,
        status: 200,
        url: hopUrl,
        headers: new Headers(),
        body: null,
        arrayBuffer: async () => samplePayload.buffer.slice(samplePayload.byteOffset, samplePayload.byteOffset + samplePayload.byteLength),
      };
    },
  });
  assert.equal(verified, sha256Hex(samplePayload));
  assert.equal(seenHops.length, 2);
  assert.equal(redirectBodyCanceled, true, 'redirect response body must be canceled before next hop');

  // 301/303/307/308 redirects to objects.githubusercontent.com succeed
  for (const status of [301, 303, 307, 308]) {
    let hops = 0;
    const sha = await downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async hopUrl => {
        hops++;
        if (hops === 1) {
          return {
            ok: false,
            status,
            url: hopUrl,
            headers: new Headers({ location: 'https://objects.githubusercontent.com/assets/file.tar.gz?token=abc' }),
            body: { cancel: async () => {} },
          };
        }
        return {
          ok: true,
          status: 200,
          url: hopUrl,
          headers: new Headers(),
          body: null,
          arrayBuffer: async () => samplePayload.buffer.slice(samplePayload.byteOffset, samplePayload.byteOffset + samplePayload.byteLength),
        };
      },
    });
    assert.equal(sha, sha256Hex(samplePayload), `status ${status} redirect succeeds`);
  }

  // 302 -> http:// downgrade rejected
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async hopUrl => ({
        ok: false,
        status: 302,
        url: hopUrl,
        headers: new Headers({ location: 'http://release-assets.githubusercontent.com/archive.tar.gz' }),
        body: { cancel: async () => {} },
      }),
    }),
    /non-https/i
  );

  // 302 -> arbitrary HTTPS host rejected
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async hopUrl => ({
        ok: false,
        status: 302,
        url: hopUrl,
        headers: new Headers({ location: 'https://attacker.example/archive.tar.gz' }),
        body: { cancel: async () => {} },
      }),
    }),
    /disallowed host/i
  );

  // 302 -> credentials in redirect URL rejected
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async hopUrl => ({
        ok: false,
        status: 302,
        url: hopUrl,
        headers: new Headers({ location: 'https://user:secret@release-assets.githubusercontent.com/archive.tar.gz' }),
        body: { cancel: async () => {} },
      }),
    }),
    /credentials/i
  );

  // 302 -> port override in redirect URL rejected
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async hopUrl => ({
        ok: false,
        status: 302,
        url: hopUrl,
        headers: new Headers({ location: 'https://release-assets.githubusercontent.com:8443/archive.tar.gz' }),
        body: { cancel: async () => {} },
      }),
    }),
    /port/i
  );

  // Redirect loop (> max hops) rejected
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async hopUrl => ({
        ok: false,
        status: 302,
        url: hopUrl,
        headers: new Headers({ location: 'https://release-assets.githubusercontent.com/loop' }),
        body: { cancel: async () => {} },
      }),
    }),
    /too many redirects/i
  );

  // Non-HTTPS final res.url rejected (defense-in-depth)
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        url: 'http://insecure.example.com/archive.tar.gz',
        body: null,
        arrayBuffer: async () => Buffer.from('abc').buffer,
      }),
    }),
    /non-https/i
  );

  // Empty response rejected
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        url: validUrl,
        body: null,
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
    }),
    /empty/i
  );

  // Oversized response rejected
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: sampleDigest,
      maxBytes: 4,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        url: validUrl,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from('12345'));
            controller.close();
          },
        }),
      }),
    }),
    /exceeds/i
  );

  // Malformed expectedDigest rejected
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: 'md5:deadbeef',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        url: validUrl,
        body: null,
        arrayBuffer: async () => Buffer.from('payload').buffer,
      }),
    }),
    /malformed/i
  );

  // Mismatched expectedDigest rejected
  await assert.rejects(
    downloadAndVerifyAsset({
      url: validUrl,
      expectedPrefix: prefix,
      expectedAssetName: validName,
      expectedDigest: `sha256:${'0'.repeat(64)}`,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        url: validUrl,
        body: null,
        arrayBuffer: async () => Buffer.from('payload').buffer,
      }),
    }),
    /digest mismatch/i
  );
});

test('applyBinaryUpdates scopes replacements to each tool block and rejects invalid hashes', () => {
  const next = applyBinaryUpdates(FIXTURE_ACTION_YML, {
    typos: {
      version: 'v1.53.0',
      checksums: {
        'x86_64-unknown-linux-musl': '5'.repeat(64),
        'aarch64-unknown-linux-musl': '6'.repeat(64),
        'aarch64-apple-darwin': '7'.repeat(64),
        'x86_64-apple-darwin': '8'.repeat(64),
      },
    },
  });
  const parsed = parseActionBinaries(next);
  assert.equal(parsed.typos.version, 'v1.53.0');
  assert.equal(parsed.typos.checksums['x86_64-unknown-linux-musl'], '5'.repeat(64));
  assert.equal(parsed['ast-grep'].version, '0.51.3');
  assert.equal(parsed['ast-grep'].checksums['x86_64-unknown-linux-musl'], 'a'.repeat(64));

  assert.throws(
    () =>
      applyBinaryUpdates(FIXTURE_ACTION_YML, {
        typos: {
          version: 'v1.53.0',
          checksums: {
            'x86_64-unknown-linux-musl': 'bad',
            'aarch64-unknown-linux-musl': '6'.repeat(64),
            'aarch64-apple-darwin': '7'.repeat(64),
            'x86_64-apple-darwin': '8'.repeat(64),
          },
        },
      }),
    /invalid sha256/i
  );
});

test('CLI supports --check, --write, --body-file, --json and fails non-zero on empty/invalid inputs', async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'centinela-update-bins-'));
  try {
    const actionFile = path.join(tmpDir, 'action.yml');
    const bodyFile = path.join(tmpDir, 'body.md');
    await writeFile(actionFile, FIXTURE_ACTION_YML, 'utf8');

    const typosNew = makeRelease(BINARIES.typos, 'v1.53.0', new Date(NOW - 20 * DAY_MS).toISOString());
    const astSame = makeRelease(BINARIES['ast-grep'], '0.51.3', new Date(NOW - 20 * DAY_MS).toISOString());
    const fetchImpl = createMockFetch({
      releasesByRepo: {
        'crate-ci/typos': [typosNew.release],
        'ast-grep/ast-grep': [astSame.release],
      },
      payloads: typosNew.payloads,
    });

    let stdout = '';
    const checkCode = await runCli(
      ['--file', actionFile, '--check', '--json', '--body-file', bodyFile],
      { fetchImpl, env: {}, now: NOW, writeStdout: s => { stdout += s; } }
    );
    assert.equal(checkCode, 0);
    const json = JSON.parse(stdout);
    assert.equal(json.changed, true);
    assert.equal(json.title, 'chore(deps): update typos to v1.53.0');
    assert.equal(await readFile(actionFile, 'utf8'), FIXTURE_ACTION_YML, '--check does not modify file');
    const bodyText = await readFile(bodyFile, 'utf8');
    assert.match(bodyText, /\| `typos` \| `v1\.51\.1` \| `v1\.53\.0` \|/);

    let writeStdout = '';
    const writeCode = await runCli(
      ['--file', actionFile, '--write', '--json'],
      { fetchImpl, env: {}, now: NOW, writeStdout: s => { writeStdout += s; } }
    );
    assert.equal(writeCode, 0);
    assert.equal(JSON.parse(writeStdout).changed, true);
    assert.equal(parseActionBinaries(await readFile(actionFile, 'utf8')).typos.version, 'v1.53.0');

    // Subprocess smoke: /dev/null and invalid flags exit non-zero cleanly without network
    assert.throws(
      () =>
        execFileSync(process.execPath, [path.join(ROOT, 'scripts/update-binaries.mjs'), '--file', '/dev/null', '--check'], {
          env: cleanEnv(),
          stdio: 'pipe',
        }),
      err => err.status !== 0
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, [path.join(ROOT, 'scripts/update-binaries.mjs'), '--min-age-days', '-1'], {
          env: cleanEnv(),
          stdio: 'pipe',
        }),
      err => err.status !== 0
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('git CAS push and fetch workflow logic works on shallow clones and prevents blind overwrites', async () => {
  const workflowText = await readFile(path.join(ROOT, '.github/workflows/update-binaries.yml'), 'utf8');
  assert.match(workflowText, /\bshell:\s*bash\b/);
  assert.ok(
    workflowText.includes('--force-with-lease="refs/heads/${HEAD_BRANCH}:${remote_sha}"'),
    'workflow must use exact CAS --force-with-lease'
  );
  assert.ok(
    workflowText.includes('isCrossRepository == false'),
    'workflow must filter out cross-repository fork PRs'
  );
  const maskIdx = workflowText.indexOf("::add-mask::");
  const configValueIdx = workflowText.indexOf('GIT_CONFIG_VALUE_0=');
  assert.ok(maskIdx !== -1, 'workflow must mask encoded git auth header with ::add-mask::');
  assert.ok(workflowText.includes('GIT_CONFIG_COUNT=1'), 'workflow must pass git auth via GIT_CONFIG_COUNT');
  assert.ok(
    workflowText.includes('GIT_CONFIG_KEY_0="http.https://github.com/.extraheader"'),
    'workflow must pass git auth key via GIT_CONFIG_KEY_0'
  );
  assert.ok(configValueIdx !== -1, 'workflow must pass git auth value via GIT_CONFIG_VALUE_0');
  assert.ok(maskIdx < configValueIdx, '::add-mask:: must occur before GIT_CONFIG_VALUE_0 uses the header');
  assert.doesNotMatch(
    workflowText,
    /git\s+-c\b[^\n]*extraheader/,
    'workflow must not pass auth header via git -c CLI argv'
  );

  const tmpDir = await mkdtemp(path.join(tmpdir(), 'centinela-git-cas-'));
  try {
    const bare = path.join(tmpDir, 'origin.git');
    const seed = path.join(tmpDir, 'seed');
    const work = path.join(tmpDir, 'work');
    const git = (cwd, args) =>
      execFileSync('git', args, { cwd, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

    git(tmpDir, ['init', '--bare', '-b', 'main', bare]);
    git(tmpDir, ['clone', `file://${bare}`, seed]);
    await writeFile(path.join(seed, 'action.yml'), 'v1\n', 'utf8');
    git(seed, ['add', 'action.yml']);
    git(seed, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);
    git(seed, ['push', 'origin', 'main']);

    git(tmpDir, ['clone', '--depth=1', `file://${bare}`, work]);
    assert.equal(git(work, ['rev-parse', '--is-shallow-repository']), 'true');

    const headBranch = 'chore/update-binaries';
    const remoteSha1 = git(work, ['ls-remote', 'origin', `refs/heads/${headBranch}`]).split(/\s+/)[0] || '';
    assert.equal(remoteSha1, '');

    await writeFile(path.join(work, 'action.yml'), 'v2\n', 'utf8');
    git(work, ['checkout', '-B', headBranch]);
    git(work, ['add', 'action.yml']);
    git(work, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'update 1']);
    git(work, ['push', `--force-with-lease=refs/heads/${headBranch}:${remoteSha1}`, 'origin', `HEAD:refs/heads/${headBranch}`]);

    // Subsequent update: fetch advertised ref and refresh remote_sha
    git(work, ['fetch', '--depth=1', 'origin', `refs/heads/${headBranch}`]);
    const remoteSha2 = git(work, ['rev-parse', 'FETCH_HEAD']);
    assert.match(remoteSha2, /^[0-9a-f]{40}$/);

    await writeFile(path.join(work, 'action.yml'), 'v3\n', 'utf8');
    git(work, ['add', 'action.yml']);
    git(work, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'update 2']);
    git(work, ['push', `--force-with-lease=refs/heads/${headBranch}:${remoteSha2}`, 'origin', `HEAD:refs/heads/${headBranch}`]);

    // Stale remote_sha fails CAS push
    await writeFile(path.join(work, 'action.yml'), 'v4\n', 'utf8');
    git(work, ['add', 'action.yml']);
    git(work, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'update 3']);
    assert.throws(() =>
      git(work, ['push', `--force-with-lease=refs/heads/${headBranch}:${remoteSha2}`, 'origin', `HEAD:refs/heads/${headBranch}`])
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('repository supply-chain hygiene: SHA pins, checkWorkflows, no run expressions, and dependabot config', async () => {
  const workflowDir = path.join(ROOT, '.github/workflows');
  const workflowFiles = (await readdir(workflowDir)).filter(f => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
  assert.ok(workflowFiles.includes('update-binaries.yml'), 'update-binaries.yml exists');

  // 1. Every third-party uses: across action.yml and .github/workflows/*.yml has a 40-char SHA + # v... comment
  const filesToInspect = ['action.yml', ...workflowFiles.map(f => `.github/workflows/${f}`)];
  for (const rel of filesToInspect) {
    const content = await readFile(path.join(ROOT, rel), 'utf8');
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*(?:-\s*)?uses:\s*([^\s#]+)(.*)$/);
      if (!m) continue;
      const [, ref, trailing] = m;
      if (ref.startsWith('centinela-dev/centinela')) continue;
      assert.match(
        ref,
        /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/,
        `${rel}:${i + 1} third-party action must be pinned to a 40-char lowercase SHA: ${ref}`
      );
      assert.match(
        trailing,
        /^\s+#\s+v\d+/,
        `${rel}:${i + 1} third-party action must include a # v... version comment: ${lines[i]}`
      );
    }
  }

  // 2. Every workflow passes checkWorkflows with zero findings when evaluated as added
  const syntheticFiles = [];
  const workflowInputs = [];
  for (const wf of workflowFiles) {
    const rel = `.github/workflows/${wf}`;
    const content = await readFile(path.join(ROOT, rel), 'utf8');
    const lines = content.split('\n');
    const patch = `@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`;
    syntheticFiles.push({ filename: rel, status: 'added', patch });
    workflowInputs.push({ file: rel, content });
  }
  assert.deepEqual(
    checkWorkflows({ files: syntheticFiles, workflows: workflowInputs, owner: 'centinela-dev' }),
    []
  );

  // Negative control: checkWorkflows catches unpinned action and missing timeout
  const badWf = 'name: Bad\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: thirdparty/action@v1\n';
  const badLines = badWf.split('\n');
  const badFindings = checkWorkflows({
    files: [{ filename: '.github/workflows/bad.yml', status: 'added', patch: `@@ -0,0 +1,${badLines.length} @@\n${badLines.map(l => `+${l}`).join('\n')}` }],
    workflows: [{ file: '.github/workflows/bad.yml', content: badWf }],
    owner: 'centinela-dev',
  });
  const badIds = new Set(badFindings.map(f => f.id));
  assert.ok(badIds.has('workflow-unpinned-action'), 'negative control detects unpinned action');
  assert.ok(badIds.has('workflow-timeout'), 'negative control detects missing timeout');

  // 3. update-binaries.yml has zero ${{ }} inside run: blocks
  const updateWf = await readFile(path.join(workflowDir, 'update-binaries.yml'), 'utf8');
  const updateLines = updateWf.split('\n');
  const scriptLines = runLines(updateWf);
  assert.ok(scriptLines.size > 0, 'update-binaries.yml has run: scripts');
  for (const lineNum of scriptLines) {
    assert.ok(
      !updateLines[lineNum - 1].includes('${{'),
      `update-binaries.yml:${lineNum} must not interpolate \${{ }} inside run: scripts`
    );
  }

  // 4. .github/dependabot.yml declares github-actions (with self-ignores) and npm with weekly, groups, cooldown
  const dependabot = await readFile(path.join(ROOT, '.github/dependabot.yml'), 'utf8');
  assert.match(dependabot, /package-ecosystem:\s*github-actions/);
  assert.match(dependabot, /package-ecosystem:\s*npm/);
  assert.match(dependabot, /directory:\s*\//);
  assert.match(dependabot, /interval:\s*weekly/);
  assert.match(dependabot, /cooldown:\s*\n\s+default-days:\s*14/);
  assert.match(dependabot, /dependency-name:\s*centinela-dev\/centinela\s*\n/);
  assert.match(dependabot, /dependency-name:\s*centinela-dev\/centinela\/\*/);
  assert.match(dependabot, /groups:\s*\n\s+github-actions:/);
  assert.match(dependabot, /groups:\s*\n\s+npm:/);
});
