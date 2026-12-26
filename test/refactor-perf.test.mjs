import test from 'node:test';
import assert from 'node:assert/strict';

import * as core from '../src/lib/core.mjs';
import * as walkthrough from '../src/lib/walkthrough.mjs';
import { createClient } from '../src/lib/github.mjs';
import { renderIssueAiComment } from '../src/lib/issues.mjs';
import { renderThreadReply, verifyOpenThreads } from '../src/lib/conversation.mjs';
import { localeGaps } from '../src/lib/enrich.mjs';
import { renderComment } from '../src/lib/render.mjs';
import { templateSections } from '../src/lib/template.mjs';
import { resolveConfig } from '../src/lib/config.mjs';

test('verified dead code exports (readApproval, countAddedLines, externalTree) are removed', () => {
  assert.equal('readApproval' in core, false);
  assert.equal('countAddedLines' in walkthrough, false);
  const client = createClient({ token: 'tok', repo: 'o/r', fetchImpl: async () => new Response('{}') });
  assert.equal('externalTree' in client, false);
});

test('shared sanitizeProse preserves inline code spans in issue triage and conversation replies', () => {
  const input = 'Use `Array<string>` and `@decorator` instead of @everyone <script> and ![img](x)';
  const out = core.sanitizeProse(input, 500);
  assert.match(out, /`Array<string>`/);
  assert.match(out, /`@decorator`/);
  assert.match(out, /@\u200beveryone/);
  assert.match(out, /&lt;script>/);
  assert.doesNotMatch(out, /!\[img\]/);

  const issueComment = renderIssueAiComment({
    issue: { title: 'Bug', body: 'x' },
    result: { summary: 'Check `Map<string, number>` and @alice <tag>' },
  });
  assert.match(issueComment, /`Map<string, number>`/);
  assert.match(issueComment, /@\u200balice &lt;tag>/);

  const threadReply = renderThreadReply({
    result: { outcome: 'answered', reply: 'Keep `Promise<void>` and avoid @bob <b>' },
  });
  assert.match(threadReply, /`Promise<void>`/);
  assert.match(threadReply, /@\u200bbob &lt;b>/);
});

test('localeGaps caches and deduplicates fileAt fetches across sibling locale files', async () => {
  const fetches = [];
  const files = [
    { filename: 'locales/en/common.json', status: 'modified' },
    { filename: 'locales/es/common.json', status: 'modified' },
    { filename: 'locales/fr/common.json', status: 'modified' },
  ];
  const data = {
    'locales/en/common.json': JSON.stringify({ a: '1', b: '2' }),
    'locales/es/common.json': JSON.stringify({ a: '1' }),
    'locales/fr/common.json': JSON.stringify({ a: '1', b: '2' }),
  };
  const gaps = await localeGaps({
    files,
    headSha: 'abc',
    parity: { dir: 'locales', languages: ['en', 'es', 'fr'] },
    fileAt: async file => {
      fetches.push(file);
      return data[file];
    },
  });
  // Previously 3 files * 3 reads = 9 sequential calls; now exactly 3 unique cached reads.
  assert.equal(fetches.length, 3);
  assert.equal(gaps.some(g => g.missingIn === 'locales/es/common.json' && g.key === 'b'), true);
});

test('verifyOpenThreads shares contentCache across batches without re-fetching the same file', async () => {
  const fetches = [];
  const threads = Array.from({ length: 18 }, (_, i) => ({
    id: `t-${i}`,
    path: 'src/shared.js',
    line: i + 1,
    isOutdated: false,
    body: 'Check this',
    replies: [],
  }));
  const res = await verifyOpenThreads({
    model: {
      provider: 'anthropic',
      messages: {
        create: async () => ({
          content: [{ type: 'text', text: JSON.stringify({ decisions: [] }) }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      },
    },
    pr: { number: 1, title: 't', body: '', head: { sha: '1234567' } },
    threads,
    files: [{ filename: 'src/shared.js', status: 'modified', patch: '@@ -1 +1 @@\n+x' }],
    fileAt: async file => {
      fetches.push(file);
      return 'const x = 1;\n'.repeat(30);
    },
    config: resolveConfig({}),
  });
  assert.equal(res.stillOpen.length, 18);
  assert.equal(fetches.length, 1);
});

test('Spanish singular outdated thread label and Spanish template heading preservation', () => {
  const comment = renderComment({
    kind: 'pr',
    repo: 'o/r',
    config: resolveConfig({}),
    author: 'dev',
    findings: [],
    language: 'es',
    key: 'k',
    rulesVersion: 'v1',
    approved: false,
    threadProgress: {
      resolvedNow: [],
      ownOpen: [],
      otherOpen: [{ id: '1', isOutdated: true }],
    },
  });
  assert.match(comment, /\(1 desactualizado\)/);
  assert.doesNotMatch(comment, /\(1 desactualizados\)/);

  const secs = templateSections('## Qué\n<!-- Describe el cambio -->\n');
  assert.equal(secs.length, 1);
  assert.equal(secs[0].label.es, 'Qué');
  assert.equal(secs[0].label.en, 'What');
});
