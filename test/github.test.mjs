import test from 'node:test';
import assert from 'node:assert/strict';

import { createClient } from '../src/lib/github.mjs';

test('createClient validates token and repository format', () => {
  assert.throws(() => createClient({ token: '', repo: 'o/r' }), /token is required/);
  assert.throws(() => createClient({ token: 't', repo: 'badrepo' }), /invalid repository/);
  assert.throws(() => createClient({ token: 't', repo: '' }), /invalid repository/);
});

test('request handles JSON, raw text, 204 No Content, allowed status codes, and HTTP errors', async () => {
  const seen = [];
  const client = createClient({
    token: 'ghs_tok',
    repo: 'acme/app',
    statusContext: 'custom-ctx',
    fetchImpl: async (url, init) => {
      seen.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (url.endsWith('/204')) return new Response(null, { status: 204 });
      if (url.endsWith('/raw')) return new Response('plain-text', { status: 200 });
      if (url.endsWith('/notfound')) return new Response('missing', { status: 404 });
      if (url.endsWith('/fail')) return new Response('server boom', { status: 500 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const empty = await client.request('DELETE', '/{repo}/204');
  assert.equal(empty.status, 204);
  assert.equal(empty.data, null);

  const raw = await client.request('GET', '/{repo}/raw', { accept: 'application/vnd.github.raw+json' });
  assert.equal(raw.data, 'plain-text');

  const allowed = await client.request('GET', '/{repo}/notfound', { allow: [404] });
  assert.equal(allowed.status, 404);
  assert.equal(allowed.data, null);

  await assert.rejects(() => client.request('GET', '/{repo}/fail'), /failed with 500: server boom/);
  assert.equal(seen[0].headers.authorization, 'Bearer ghs_tok');
});

test('GraphQL reviewThreads, resolveReviewThread (success & error), and resolveReviewThreadForComment', async () => {
  let mode = 'ok';
  const client = createClient({
    token: 'ghs_tok',
    repo: 'acme/app',
    fetchImpl: async (_url, init) => {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes('reviewThreads(')) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [
                      {
                        id: 'T_1',
                        isResolved: false,
                        isOutdated: false,
                        path: 'src/a.js',
                        line: 10,
                        root: { nodes: [{ databaseId: 101, body: 'root' }] },
                        recent: { nodes: [{ databaseId: 101, body: 'root' }, { databaseId: 102, body: 'reply' }] },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      if (query.includes('resolveReviewThread')) {
        if (mode === 'error') {
          return new Response(JSON.stringify({ errors: [{ message: 'FORBIDDEN' }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: variables.threadId === 'T_1' } } } }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 200 });
    },
  });

  const threads = await client.reviewThreads(5);
  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0].comments.nodes.map(c => c.databaseId), [101, 102]);
  assert.equal(await client.resolveReviewThreadForComment(5, 102), true);
  assert.equal(await client.resolveReviewThreadForComment(5, 999), false);

  mode = 'error';
  await assert.rejects(() => client.resolveReviewThread('T_1'), /FORBIDDEN/);
});

test('upsertRepoFile, ensureBranch, openOrUpdatePull, search, listDir, setStatus, close, and removeLabel', async () => {
  const calls = [];
  let fileExists = false;
  let branchExists = false;
  let openPull = null;

  const client = createClient({
    token: 'ghs_tok',
    repo: 'acme/app',
    statusContext: 'my-ctx',
    fetchImpl: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ method: init.method, url, body });

      if (init.method === 'GET' && url.includes('/contents/docs/guide.md')) {
        return fileExists
          ? new Response(JSON.stringify({ sha: 'sha-old' }), { status: 200 })
          : new Response('not found', { status: 404 });
      }
      if (init.method === 'GET' && url.includes('/git/ref/heads/feat')) {
        return branchExists
          ? new Response(JSON.stringify({ ref: 'refs/heads/feat' }), { status: 200 })
          : new Response('not found', { status: 404 });
      }
      if (init.method === 'GET' && url.includes('/git/ref/heads/main')) {
        return new Response(JSON.stringify({ object: { sha: 'base-sha' } }), { status: 200 });
      }
      if (init.method === 'GET' && url.includes('/pulls?state=open')) {
        return new Response(JSON.stringify(openPull ? [openPull] : []), { status: 200 });
      }
      if (url.includes('/search/code')) {
        return new Response(JSON.stringify({ items: [{ path: 'src/x.js', sha: 'abc' }] }), { status: 200 });
      }
      if (url.includes('/search/issues')) {
        return new Response(
          JSON.stringify({
            items: [{ number: 3, title: 'Bug', state: 'open', html_url: 'https://g/3', body: 'hi' }],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/contents/src?ref=main')) {
        return new Response(JSON.stringify([{ name: 'a.js', path: 'src/a.js', type: 'file' }]), { status: 200 });
      }
      return new Response(JSON.stringify({ number: 7, ref: 'refs/heads/feat' }), { status: 200 });
    },
  });

  // Create file (no sha) vs update file (with sha).
  await client.upsertRepoFile({ filePath: 'docs/guide.md', content: 'hello', branch: 'feat', message: 'add' });
  const putCreate = calls.findLast(c => c.method === 'PUT');
  assert.equal(putCreate.body.sha, undefined);
  assert.equal(Buffer.from(putCreate.body.content, 'base64').toString('utf8'), 'hello');

  fileExists = true;
  await client.upsertRepoFile({ filePath: 'docs/guide.md', content: 'world', branch: 'feat', message: 'upd' });
  const putUpdate = calls.findLast(c => c.method === 'PUT');
  assert.equal(putUpdate.body.sha, 'sha-old');

  // ensureBranch creates when absent, reuses when present.
  await client.ensureBranch({ branch: 'feat', from: 'main' });
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(calls.at(-1).body.sha, 'base-sha');
  branchExists = true;
  const existing = await client.ensureBranch({ branch: 'feat', from: 'main' });
  assert.equal(existing.ref, 'refs/heads/feat');

  // openOrUpdatePull POST vs PATCH.
  await client.openOrUpdatePull({ head: 'feat', base: 'main', title: 'T', body: 'B' });
  assert.equal(calls.at(-1).method, 'POST');
  openPull = { number: 9 };
  await client.openOrUpdatePull({ head: 'feat', base: 'main', title: 'T2', body: 'B2' });
  assert.equal(calls.at(-1).method, 'PATCH');
  assert.match(calls.at(-1).url, /\/pulls\/9$/);

  // Search, listDir, externalFileAt guard, setStatus 140-char cap, close PR vs issue, removeLabel encoding.
  assert.deepEqual(await client.searchCode('needle'), [{ path: 'src/x.js', sha: 'abc' }]);
  assert.equal((await client.searchIssues('bug'))[0].number, 3);
  assert.deepEqual(await client.listDir('/src/', 'main'), [{ name: 'a.js', path: 'src/a.js', type: 'file' }]);
  assert.equal(await client.externalFileAt('not-a-repo', 'a.json'), null);

  await client.setStatus('sha1', 'failure', 'x'.repeat(200));
  assert.equal(calls.at(-1).body.description.length, 140);
  assert.equal(calls.at(-1).body.context, 'my-ctx');

  await client.close(11, true);
  assert.deepEqual(calls.at(-1).body, { state: 'closed' });
  await client.close(12, false, 'completed');
  assert.deepEqual(calls.at(-1).body, { state: 'closed', state_reason: 'completed' });

  await client.removeLabel(12, 'triage: approved');
  assert.match(calls.at(-1).url, /\/labels\/triage%3A%20approved$/);
});
