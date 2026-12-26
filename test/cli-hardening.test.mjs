import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  isForkPullRequest,
  parseTarget,
  runConversation,
  runLabeledAction,
  runLifecycle,
  triagePullRequest,
} from '../src/centinela.mjs';
import { runCli } from '../src/cli.mjs';
import { diagnoseRepo } from '../src/cli-doctor.mjs';
import { runInitCli } from '../src/cli-init.mjs';
import { formatReviewOutput, reviewLocalRepo } from '../src/cli-review.mjs';
import { resolveConfig } from '../src/lib/config.mjs';

test('centinela review does not emit false-positive incomplete-diff on clean local diffs and renders readable descriptions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-clean-review-'));
  try {
    const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git(['init', '-q']);
    git(['config', 'user.email', 'dev@example.com']);
    git(['config', 'user.name', 'Dev']);
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'src/ok.js'), 'export const answer = 42;\n');
    git(['add', 'src/ok.js']);
    git(['commit', '-q', '-m', 'init']);

    await writeFile(path.join(dir, 'src/ok.js'), 'export const answer = 43;\n');
    const clean = await reviewLocalRepo({ dir });
    assert.deepEqual(clean.findings, []);
    assert.match(formatReviewOutput(clean, 'text'), /OK: no findings\./);

    // Built-in finding produces a real localized description instead of generic "Deterministic rule matched."
    const fakeGhToken = ['ghp', '1'.repeat(36)].join('_');
    await writeFile(path.join(dir, 'src/ok.js'), `export const k = "${fakeGhToken}";\n`);
    const withSecret = await reviewLocalRepo({ dir });
    const secret = withSecret.findings.find(f => f.id === 'secret');
    assert.ok(secret);
    assert.doesNotMatch(secret.detail, /^Deterministic rule /);
    assert.match(secret.detail, /credential.*GitHub/i);

    // Rejects range syntax in --base.
    await assert.rejects(() => reviewLocalRepo({ dir, base: 'main..HEAD' }), /invalid --base/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('centinela doctor enforces Node >=26.15.1, names pinned provider env var, and notes --offline', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-doctor-floor-'));
  try {
    await mkdir(path.join(dir, '.github/workflows'), { recursive: true });
    await writeFile(
      path.join(dir, '.github/centinela.json'),
      JSON.stringify({ mode: 'team', ai: { provider: 'openai' } })
    );
    await writeFile(
      path.join(dir, '.github/workflows/centinela.yml'),
      'on: [pull_request_target]\njobs:\n  centinela:\n    permissions: { id-token: write, models: read }\n    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1\n'
    );
    const noopExec = () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const oldNode = diagnoseRepo({ dir, env: {}, nodeVersion: '26.15.0', execImpl: noopExec, offline: true });
    assert.equal(oldNode.checks.find(c => c.name === 'node').status, 'fail');
    assert.equal(oldNode.ok, false);

    const newNode = diagnoseRepo({ dir, env: {}, nodeVersion: '26.15.1', execImpl: noopExec, offline: true });
    assert.equal(newNode.checks.find(c => c.name === 'node').status, 'ok');
    assert.match(newNode.checks.find(c => c.name === 'ai-provider').detail, /OPENAI_API_KEY/);
    assert.match(newNode.checks.find(c => c.name === 'event-policy').detail, /skipped \(--offline\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('centinela init protects existing files without --force, supports multiple --maintainer flags, and help forwards subcommands', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-init-guard-'));
  try {
    const plan = runInitCli(
      ['--dir', dir, '--maintainer', 'alice', '--maintainer', 'bob', '--write'],
      () => {}
    );
    assert.deepEqual(plan.config.maintainers, ['alice', 'bob']);

    assert.throws(
      () => runInitCli(['--dir', dir, '--write'], () => {}),
      /refusing to overwrite/
    );
    assert.doesNotThrow(() => runInitCli(['--dir', dir, '--write', '--force'], () => {}));

    const helpLogs = [];
    assert.equal(await runCli(['help', 'review'], msg => helpLogs.push(msg)), 0);
    assert.match(helpLogs[0], /centinela review/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseTarget rejects invalid --pr and workflow_dispatch review without number', async () => {
  assert.throws(() => parseTarget(['--pr', 'abc'], {}), /positive integer/);
  assert.throws(() => parseTarget(['--pr', '-3'], {}), /positive integer/);
  assert.throws(() => parseTarget(['--config', '--dry-run'], {}), /requires a value/);

  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-dispatch-'));
  try {
    const eventPath = path.join(dir, 'event.json');
    await writeFile(eventPath, JSON.stringify({ inputs: { mode: 'review' } }));
    assert.throws(
      () => parseTarget([], { GITHUB_EVENT_PATH: eventPath, GITHUB_EVENT_NAME: 'workflow_dispatch' }),
      /inputs\.number must be a positive integer/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('security guards: triage collaborator cannot approve PR or trigger labeled actions, and closed/paused conversations are ignored', async () => {
  const config = resolveConfig({});
  assert.equal(isForkPullRequest({ head: {}, base: {} }), true);
  assert.equal(isForkPullRequest({ head: { repo: null }, base: {} }, { failClosed: false }), true);
  assert.equal(isForkPullRequest({ head: {}, base: {} }, { failClosed: false }), false);
  assert.equal(
    isForkPullRequest({ head: { repo: { full_name: 'a/b' } }, base: { repo: { full_name: 'a/b' } } }),
    false
  );

  // Labeled action by non-maintainer (triage collaborator with permission: 'read') is refused and label removed.
  let ran = false;
  const removed = [];
  const res = await runLabeledAction(
    {
      client: {
        collaboratorPermission: async () => 'read',
        removeLabel: async (_n, l) => removed.push(l),
      },
      config,
      number: 10,
      dryRun: false,
      eventSender: 'triage-user',
      log: () => {},
    },
    'centinela: ai-review',
    async () => {
      ran = true;
      return true;
    }
  );
  assert.equal(res, false);
  assert.equal(ran, false);
  assert.deepEqual(removed, ['centinela: ai-review']);

  // Triage COLLABORATOR approving a PR does NOT override blocking findings.
  const statuses = [];
  await triagePullRequest({
    client: {
      pull: async () => ({
        number: 5,
        state: 'open',
        draft: false,
        title: 'bad title',
        body: '',
        user: { login: 'contrib' },
        author_association: 'NONE',
        labels: [],
        head: { sha: 'abc1234', repo: { full_name: 'fork/repo' } },
        base: { sha: 'def5678', ref: 'main', repo: { full_name: 'owner/repo' } },
        changed_files: 1,
        commits: 1,
      }),
      comments: async () => [],
      reviews: async () => [
        { user: { login: 'triage-collab', type: 'User' }, author_association: 'COLLABORATOR', commit_id: 'abc1234', state: 'APPROVED' },
      ],
      collaboratorPermission: async () => 'read',
      pullFiles: async () => [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+hi' }],
      pullCommits: async () => [{ sha: 'abc1234', commit: { message: 'bad', verification: { verified: false } }, author: { login: 'contrib' }, committer: { login: 'contrib' } }],
      tree: async () => [],
      fileAt: async () => null,
      ensureLabel: async () => {},
      addLabels: async () => {},
      removeLabel: async () => {},
      upsertComment: async () => {},
      setStatus: async (_sha, state) => statuses.push(state),
    },
    config: resolveConfig({ language: { typos: false }, ai: { autoReview: 'off' } }),
    number: 5,
    dryRun: false,
    force: false,
    repo: 'owner/repo',
    version: 'v1',
    env: {},
    log: () => {},
  });
  assert.deepEqual(statuses, ['failure']);

  // Conversation on closed PR by non-maintainer author is ignored without calling model.
  let modelCalled = false;
  await runConversation({
    options: {
      client: {
        issue: async () => ({ number: 9, state: 'closed', user: { login: 'contrib' }, labels: [] }),
        collaboratorPermission: async () => 'none',
      },
      config,
      number: 9,
      dryRun: false,
      log: () => {},
    },
    conversation: {
      isReviewComment: false,
      comment: { id: 1, body: '@centinela why?', user: { login: 'contrib', type: 'User' }, author_association: 'NONE' },
      inReplyToId: null,
      language: 'en',
    },
    model: { messages: { create: async () => { modelCalled = true; } } },
    env: {},
  });
  assert.equal(modelCalled, false);
});

test('runLifecycle skips paused items, skips opted-in maintainers, and isolates per-item API errors', async () => {
  const config = resolveConfig({ maintainers: ['alice'], lifecycle: { remindAfterDays: 7 } });
  const commented = [];
  const items = [
    { number: 1, title: 'Paused', body: '', user: { login: 'ext1' }, author_association: 'NONE', labels: ['status: waiting-on-author', 'centinela: paused'], created_at: '2026-01-01T00:00:00Z' },
    { number: 2, title: 'Maintainer', body: '', user: { login: 'alice' }, author_association: 'OWNER', labels: ['status: waiting-on-author', 'triage'], created_at: '2026-01-01T00:00:00Z' },
    { number: 3, title: 'Broken timeline', body: '', user: { login: 'ext2' }, author_association: 'NONE', labels: ['status: waiting-on-author'], created_at: '2026-01-01T00:00:00Z' },
    { number: 4, title: 'Healthy', body: '', user: { login: 'ext3' }, author_association: 'NONE', labels: ['status: waiting-on-author'], created_at: '2026-01-01T00:00:00Z' },
  ];
  const actions = await runLifecycle({
    client: {
      ensureLabel: async () => {},
      waitingOn: async label => (label === 'status: waiting-on-author' ? items : []),
      timeline: async n => {
        if (n === 3) throw new Error('403 locked');
        return [];
      },
      comment: async n => commented.push(n),
      collaboratorPermission: async login => (login === 'alice' ? 'admin' : 'none'),
    },
    config,
    dryRun: false,
    botLogin: 'centinela[bot]',
    log: () => {},
    now: Date.parse('2026-01-20T00:00:00Z'),
  });
  assert.deepEqual(actions, [{ number: 4, action: 'remind' }]);
  assert.deepEqual(commented, [4]);
});

test('schema/centinela.schema.json covers every key of labels in src/defaults.json', async () => {
  const schema = JSON.parse(await readFile(new URL('../schema/centinela.schema.json', import.meta.url), 'utf8'));
  const defaults = JSON.parse(await readFile(new URL('../src/defaults.json', import.meta.url), 'utf8'));
  for (const key of Object.keys(defaults.labels)) {
    assert.ok(Object.hasOwn(schema.properties.labels.properties, key), `schema missing labels.${key}`);
  }
});
