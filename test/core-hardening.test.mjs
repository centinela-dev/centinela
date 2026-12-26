import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createClient } from '../src/lib/github.mjs';
import { findTypos, registryInfo } from '../src/lib/enrich.mjs';
import { merge, parseRemoteRef, resolveConfig } from '../src/lib/config.mjs';
import { checkIdentity, checkLanguage, sizeOf } from '../src/lib/checks.mjs';
import { actionsIdentityToken, exploreContext, resolveImport } from '../src/lib/ai.mjs';
import { createAnthropicFetchModel, createGeminiFetchModel, parseAnthropicSse } from '../src/lib/providers.mjs';
import { canRun } from '../src/lib/commands.mjs';
import { checkMigrationCollisions } from '../src/lib/hygiene.mjs';
import { classifyScope, parseLearningsDoc, planLearningUpdates } from '../src/lib/learnings.mjs';
import { renderIssueAiComment, triageIssueWithAi } from '../src/lib/issues.mjs';
import { detectStack } from '../src/lib/packs.mjs';
import { lastActivity, reminderAt } from '../src/lib/lifecycle.mjs';

test('github client pins Link pagination and absolute URLs to api.github.com and guards paths/refs', async () => {
  const seenUrls = [];
  const fetchImpl = async (url, init) => {
    seenUrls.push({ url, redirect: init.redirect });
    if (url.includes('/issues/1/comments')) {
      return new Response(JSON.stringify([{ id: 1 }]), {
        status: 200,
        headers: { link: '<https://evil.example/page2>; rel="next"' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const client = createClient({ token: 'ghs_secret', repo: 'owner/repo', fetchImpl });

  // Off-origin Link rel="next" must fail closed before fetchImpl is called with the evil origin.
  await assert.rejects(() => client.comments(1), /untrusted origin/);
  assert.equal(seenUrls.length, 1);
  assert.equal(seenUrls[0].redirect, 'manual');

  // Direct off-origin request is refused without calling fetchImpl.
  await assert.rejects(() => client.request('GET', 'https://evil.example/steal'), /untrusted origin/);
  assert.equal(seenUrls.length, 1);

  // Path traversal segments in repo file APIs are rejected before calling fetchImpl.
  await assert.rejects(() => client.fileAt('../../../user', 'main'), /unsafe repository path/);
  await assert.rejects(() => client.externalFileAt('owner/repo', 'a/../b', 'main'), /unsafe repository path/);
  await assert.rejects(() => client.listDir('../etc', 'main'), /unsafe repository path/);
  await assert.rejects(
    () => client.upsertRepoFile({ targetRepo: '../evil', filePath: 'a.txt', content: 'x', branch: 'b', message: 'm' }),
    /invalid repository/
  );
  assert.equal(seenUrls.length, 1);

  // Branch refs with special characters are URI-encoded in tree/fileAt/listDir.
  const refUrls = [];
  const refClient = createClient({
    token: 'ghs_secret',
    repo: 'owner/repo',
    fetchImpl: async url => {
      refUrls.push(url);
      if (url.includes('/git/trees/')) return new Response(JSON.stringify({ tree: [] }), { status: 200 });
      return new Response('content', { status: 200 });
    },
  });
  await refClient.tree('feat/a#1?b=2');
  await refClient.fileAt('src/app.js', 'feat/a#1?b=2');
  assert.match(refUrls[0], /\/git\/trees\/feat%2Fa%231%3Fb%3D2\?recursive=1$/);
  assert.match(refUrls[1], /\?ref=feat%2Fa%231%3Fb%3D2$/);
});

test('github paginate enforces limit and reviewThreads paginates via GraphQL cursor', async () => {
  let page = 0;
  const client = createClient({
    token: 'ghs_tok',
    repo: 'owner/repo',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/graphql')) {
        const body = JSON.parse(init.body);
        const after = body.variables.after;
        if (!after) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                      nodes: [{ id: 't1', isResolved: false, root: { nodes: [] }, recent: { nodes: [] } }],
                    },
                  },
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{ id: 't2', isResolved: false, root: { nodes: [] }, recent: { nodes: [] } }],
                  },
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      page++;
      const items = [{ id: page * 2 - 1 }, { id: page * 2 }];
      return new Response(JSON.stringify(items), {
        status: 200,
        headers: page === 1 ? { link: '<https://api.github.com/repos/owner/repo/pulls?page=2>; rel="next"' } : {},
      });
    },
  });

  const limited = await client.paginate('/{repo}/pulls', 3);
  assert.deepEqual(limited.map(x => x.id), [1, 2, 3]);

  const threads = await client.reviewThreads(42);
  assert.deepEqual(threads.map(t => t.id), ['t1', 't2']);
});

test('findTypos skips malformed non-JSON lines without crashing and registryInfo encodes package names', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-fake-typos-'));
  try {
    const fakeBin = path.join(dir, 'typos');
    await writeFile(
      fakeBin,
      [
        '#!/bin/sh',
        'printf "%s\\n" "warning: ignoring binary file"',
        `printf '%s\\n' '{"type":"typo","path":"./src\\\\app.js","line_num":1,"typo":"teh","corrections":["the"]}'`,
        'printf "%s\\n" "not-json-at-all"',
        'exit 2',
        '',
      ].join('\n')
    );
    await chmod(fakeBin, 0o755);
    const warnings = [];
    const results = await findTypos({
      files: [{ filename: 'src/app.js', patch: '@@ -0,0 +1,1 @@\n+teh value' }],
      binary: fakeBin,
      log: msg => warnings.push(msg),
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].file, 'src/app.js');
    assert.equal(results[0].line, 1);
    assert.equal(results[0].typo, 'teh');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /2 non-JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  let requestedUrl = '';
  await registryInfo('@scope/pkg?foo#bar', '1.0.0', {
    fetchImpl: async url => {
      requestedUrl = url;
      return new Response(JSON.stringify({ versions: { '1.0.0': { license: 'MIT' } }, time: {} }), {
        status: 200,
      });
    },
  });
  assert.equal(requestedUrl, 'https://registry.npmjs.org/%40scope%2Fpkg%3Ffoo%23bar');
});

test('config merge blocks prototype manipulation and validates nested sections, extends path, and custom rules', () => {
  const polluted = merge({}, JSON.parse('{"__proto__":{"isAdmin":true}}'));
  assert.equal(polluted.isAdmin, undefined);
  const cfg = resolveConfig(JSON.parse('{"ai":{"__proto__":{"polluted":true}}}'));
  assert.equal(cfg.ai.polluted, undefined);

  assert.throws(() => resolveConfig({ ai: null }), /ai must be an object/);
  assert.throws(() => resolveConfig({ paths: null }), /paths must be an object/);
  assert.throws(() => resolveConfig({ extends: 'owner/repo' }), /extends must look like/);
  assert.equal(parseRemoteRef('owner/repo/../../secret@main'), null);
  assert.throws(
    () =>
      resolveConfig({
        rules: { custom: [{ id: 'bad-msg', severity: 'blocking', message: {}, pattern: 'foo' }] },
      }),
    /message is required/
  );
  assert.throws(
    () =>
      resolveConfig({
        rules: { custom: [{ id: 'bad-paths', severity: 'blocking', message: 'hi', paths: 'src/**' }] },
      }),
    /paths must be a list/
  );
});

test('sizeOf handles omitted additions/deletions and bounded size buckets without NaN or crashing', () => {
  const config = resolveConfig({});
  assert.deepEqual(sizeOf([{ filename: 'src/a.js' }], config), { lines: 0, label: 'XS', files: 1 });

  const bounded = {
    size: { ignore: [] },
    labels: {
      size: {
        S: { max: 10, color: '000000' },
        M: { max: 50, color: '111111' },
      },
    },
  };
  assert.equal(sizeOf([{ filename: 'src/a.js', additions: 200, deletions: 0 }], bounded).label, 'M');
});

test('glossary check matches every line (no /g lastIndex skip) and escapes regex metacharacters', () => {
  const config = resolveConfig({});
  const findings = checkLanguage({
    config,
    files: [
      {
        filename: 'src/docs.md',
        patch: '@@ -0,0 +1,3 @@\n+Use C++ here\n+And C++ again\n+Third C++ mention',
      },
    ],
    glossary: { en: [{ avoid: 'C++', prefer: 'Rust' }] },
  });
  assert.equal(findings.filter(f => f.id === 'glossary').length, 3);

  // checkIdentity does not crash when author is missing.
  assert.deepEqual(checkIdentity({ config, author: null, commits: [] }), []);
});

test('exploreContext pairs excess tool_use blocks with skipped tool_result entries so next turn succeeds', async () => {
  const calls = [];
  const model = {
    provider: 'anthropic',
    capabilities: { supportsTools: true, supportsCaching: false },
    messages: {
      async create(req) {
        calls.push(structuredClone(req.messages));
        if (calls.length === 1) {
          return {
            stop_reason: 'tool_use',
            usage: { input_tokens: 10, output_tokens: 10 },
            content: [1, 2, 3, 4, 5].map(i => ({
              type: 'tool_use',
              id: `tool_${i}`,
              name: 'list_dir',
              input: { path: '' },
            })),
          };
        }
        return {
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [{ type: 'text', text: 'Done exploring.' }],
        };
      },
    },
  };
  const out = await exploreContext({
    model,
    prompt: { user: 'PR diff' },
    client: { listDir: async () => [] },
    pr: { base: { sha: 'abc' } },
    tracked: [],
    config: resolveConfig({}),
    tier: 'deep',
  });
  assert.equal(out.steps, 4);
  assert.equal(out.context, 'Done exploring.');
  // Second request must contain 5 tool_results matching all 5 tool_use IDs.
  const secondTurnToolResults = calls[1].at(-1).content;
  assert.deepEqual(
    secondTurnToolResults.map(r => r.tool_use_id),
    ['tool_1', 'tool_2', 'tool_3', 'tool_4', 'tool_5']
  );
  assert.match(secondTurnToolResults[4].content, /Skipped/);
});

test('resolveImport works without node:path and actionsIdentityToken handles URLs with or without query string', async () => {
  const tracked = new Set(['src/lib/core.mjs', 'src/utils/index.ts']);
  assert.equal(resolveImport('src/lib/ai.mjs', './core', tracked), 'src/lib/core.mjs');
  assert.equal(resolveImport('src/lib/ai.mjs', '../utils', tracked), 'src/utils/index.ts');

  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push({ url, redirect: init.redirect });
    return new Response(JSON.stringify({ value: 'jwt' }), { status: 200 });
  };
  await actionsIdentityToken(
    { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't' },
    fetchImpl,
    'https://api.anthropic.com'
  );
  await actionsIdentityToken(
    { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token?api-version=2', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't' },
    fetchImpl,
    'https://api.anthropic.com'
  );
  assert.equal(urls[0].url, 'https://oidc.example/token?audience=https%3A%2F%2Fapi.anthropic.com');
  assert.equal(urls[0].redirect, 'manual');
  assert.equal(
    urls[1].url,
    'https://oidc.example/token?api-version=2&audience=https%3A%2F%2Fapi.anthropic.com'
  );
});

test('providers: Anthropic fetch resolves foreign models, SSE cancels reader on error, Gemini tool IDs stay monotonic', async () => {
  const bodies = [];
  const model = createAnthropicFetchModel({
    apiKey: 'sk-ant',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [], usage: {} }),
        { status: 200 }
      );
    },
  });
  await model.messages.create({ model: 'gpt-5', max_tokens: 100, messages: [] });
  assert.match(bodies[0].model, /^claude-/);

  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"error","error":{"message":"boom"}}\n\n'));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(() => parseAnthropicSse({ body: stream }), /boom/);
  assert.equal(cancelled, true);

  const gemini = createGeminiFetchModel({
    apiKey: 'gem-key',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ functionCall: { name: 'list_dir', args: {} } }] },
            },
          ],
        }),
        { status: 200 }
      ),
  });
  const first = await gemini.messages.create({ model: 'gemini-2.5-flash', messages: [] });
  const second = await gemini.messages.create({ model: 'gemini-2.5-flash', messages: [] });
  assert.notEqual(first.content[0].id, second.content[0].id);
});

test('commands, hygiene, learnings, issues, packs, and lifecycle edge-case regressions', async () => {
  const config = resolveConfig({});

  // canRun: undefined === undefined must not authorize; login comparison is case-insensitive.
  assert.equal(canRun({ name: 'recheck', login: undefined, association: 'NONE', itemAuthor: undefined, config }), false);
  assert.equal(canRun({ name: 'recheck', login: 'Alice', association: 'NONE', itemAuthor: 'alice', config }), true);

  // checkMigrationCollisions matches root-level migrations/ directory.
  const migFindings = checkMigrationCollisions({
    files: [{ filename: 'migrations/0001_add_users.sql', status: 'added' }],
    basePaths: ['migrations/0002_seed.sql'],
    config,
  });
  assert.equal(migFindings.length, 1);
  assert.equal(migFindings[0].id, 'migration-collision');

  // learnings: stack scope with empty stacks falls back to repo instead of stacks/undefined.json.
  assert.deepEqual(
    classifyScope({ scope: 'stack', rule: 'Always close cursors' }, { stacks: [], shareScope: 'all' }),
    { scope: 'repo', stacks: [] }
  );
  const plan = planLearningUpdates({
    localDoc: parseLearningsDoc(JSON.stringify({ glossary: ['bad-array'] })),
    candidates: [{ id: 'close-cursors', scope: 'stack', rule: 'Always close cursors' }],
    stacks: [],
    repo: 'owner/repo',
    config: resolveConfig({ learnings: { shareScope: 'all' } }),
  });
  assert.equal(plan.sharedUpdates.has('stacks/undefined.json'), false);
  assert.equal(plan.addedLocal.length, 1);
  assert.deepEqual(plan.nextLocal.glossary, {});

  // issues: Spanish tú register in renderIssueAiComment + refusal stop_reason.
  const tuComment = renderIssueAiComment({
    issue: { title: 'Bug', body: 'Broken' },
    result: { summary: 'Resumen', contributionBrief: 'Revisa src/a.js', relevantFiles: ['src/a.js'] },
    language: 'es',
    formality: 'tu',
  });
  assert.match(tuComment, /si deseas abrir una PR/);
  assert.match(tuComment, /Responde aquí.*menciona/);
  assert.doesNotMatch(tuComment, /desea |Responda|mencione/);

  const refusal = await triageIssueWithAi({
    model: {
      provider: 'anthropic',
      messages: { create: async () => ({ stop_reason: 'refusal', content: [], usage: {} }) },
    },
    client: {},
    issue: { number: 1, title: 'x', body: 'y' },
    config,
  });
  assert.equal(refusal.error, 'refusal');

  // packs: detectStack does not mutate caller config.stack array.
  const callerStacks = ['react'];
  await detectStack({
    client: { tree: async () => [], fileAt: async () => null },
    ref: 'main',
    setting: callerStacks,
    legacy: { electron: true },
  });
  assert.deepEqual(callerStacks, ['react']);

  // lifecycle: NaN dates and case-insensitive author matching.
  const latest = lastActivity({
    created: 'invalid-date',
    author: 'Alice',
    timeline: [{ event: 'commented', actor: { login: 'alice' }, created_at: '2026-01-10T00:00:00Z' }],
  });
  assert.equal(latest, Date.parse('2026-01-10T00:00:00Z'));
  const rem = reminderAt(
    [
      { event: 'commented', actor: { login: 'bot' }, body: '<!-- centinela-reminder -->\nhi', created_at: 'not-a-date' },
      { event: 'commented', actor: { login: 'bot' }, body: '<!-- centinela-reminder -->\nhi', created_at: '2026-01-12T00:00:00Z' },
    ],
    'bot'
  );
  assert.equal(rem, Date.parse('2026-01-12T00:00:00Z'));
});
