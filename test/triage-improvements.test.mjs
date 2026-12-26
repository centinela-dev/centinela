import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildVerifierEvidence, exploreContext, verifyFindings } from '../src/lib/ai.mjs';
import { checkSensitive } from '../src/lib/checks.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { globToRegExp } from '../src/lib/core.mjs';
import { triageIssueWithAi } from '../src/lib/issues.mjs';
import { distillRegressionsWithAi, distillSignalsWithAi } from '../src/lib/learnings.mjs';
import { checkWorkflows } from '../src/lib/workflows.mjs';
import { runAiReview } from '../src/centinela.mjs';
import { createGitLocalSource, parseGitRemoteRepo, reviewLocalRepo } from '../src/cli-review.mjs';

const defaults = resolveConfig({});

test('exploreContext and verifyFindings preserve actual response.model alongside requestedModel', async () => {
  let exploreStep = 0;
  const explored = await exploreContext({
    model: {
      provider: 'anthropic',
      capabilities: { supportsCaching: false, supportsTools: true },
      messages: {
        create: async () => {
          exploreStep++;
          return {
            model: exploreStep === 1 ? 'claude-sonnet-5-5-20260901' : 'claude-haiku-5-5-20260901',
            stop_reason: exploreStep === 1 ? 'tool_use' : 'end_turn',
            content:
              exploreStep === 1
                ? [{ type: 'tool_use', id: 't1', name: 'list_dir', input: { path: 'src' } }]
                : [{ type: 'text', text: 'Cross-file summary.' }],
            usage: { input_tokens: 120, output_tokens: 20 },
          };
        },
      },
    },
    prompt: { user: 'diff' },
    client: { listDir: async () => [] },
    pr: { number: 1, base: { sha: 'a' }, head: { sha: 'b' } },
    config: defaults,
    tier: 'deep',
  });
  assert.equal(explored.requestedModel, 'claude-sonnet-5-5');
  assert.equal(explored.model, 'claude-haiku-5-5-20260901');
  assert.equal(explored.usages.length, 2);
  assert.equal(explored.usages[0].model, 'claude-sonnet-5-5-20260901');
  assert.equal(explored.usages[1].model, 'claude-haiku-5-5-20260901');

  const verified = await verifyFindings({
    model: {
      provider: 'anthropic',
      messages: {
        create: async () => ({
          model: 'claude-haiku-5-5-20260901',
          content: [{ type: 'text', text: '{"decisions":[{"index":0,"keep":true,"reason":"ok","severity":"maintainer"}]}' }],
          usage: { input_tokens: 80, output_tokens: 15 },
        }),
      },
    },
    prompt: { user: 'diff' },
    findings: [
      { file: 'src/a.js', line: 1, category: 'correctness', severity: 'maintainer', title: 'Bug', detail: 'Details' },
    ],
    files: [{ filename: 'src/a.js', patch: '@@ -1,0 +1,1 @@\n+const x = 1;' }],
    config: defaults,
  });
  assert.equal(verified.requestedModel, 'claude-sonnet-5-5');
  assert.equal(verified.model, 'claude-haiku-5-5-20260901');

  // runAiReview logs and reports actual response.model for explore and verify calls.
  const events = [];
  const logs = [];
  let createCalls = 0;
  await runAiReview({
    options: {
      client: {
        pull: async () => ({
          number: 7,
          state: 'open',
          title: 'feat(core): add helper',
          body: '',
          user: { login: 'dev' },
          author_association: 'CONTRIBUTOR',
          head: { sha: '1111111111111111111111111111111111111111', repo: { full_name: 'acme/repo' } },
          base: { sha: '2222222222222222222222222222222222222222', ref: 'main', repo: { full_name: 'acme/repo' } },
          labels: [],
        }),
        pullFiles: async () => [
          {
            filename: 'src/a.js',
            status: 'modified',
            sha: 'abcdef123456',
            additions: 1,
            deletions: 0,
            patch: '@@ -1,0 +1,1 @@\n+const x = 1;',
          },
        ],
        comments: async () => [],
        reviewComments: async () => [],
        checkRuns: async () => [],
        tree: async () => ['src/a.js'],
        fileAt: async () => null,
        upsertComment: async () => ({ id: 1 }),
        createReview: async () => ({}),
      },
      config: resolveConfig({ ai: { agentic: true, verify: true } }),
      number: 7,
      dryRun: false,
      repo: 'acme/repo',
      version: 'v1',
      botLogin: 'centinela[bot]',
      log: line => logs.push(line),
      onRunComplete: event => events.push(event),
    },
    model: {
      provider: 'anthropic',
      capabilities: { maxInputTokens: 180_000, supportsCaching: false, supportsTools: true },
      messages: {
        create: async () => {
          createCalls++;
          if (createCalls === 1) {
            return {
              model: 'claude-haiku-5-5-explore',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'Explored facts.' }],
              usage: { input_tokens: 100, output_tokens: 20 },
            };
          }
          return {
            model: 'claude-haiku-5-5-verify',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"decisions":[{"index":0,"keep":true,"reason":"real","severity":"maintainer"}]}' }],
            usage: { input_tokens: 90, output_tokens: 10 },
          };
        },
      },
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => ({
              model: 'claude-opus-5-5-review',
              stop_reason: 'end_turn',
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    summary: 'One finding.',
                    findings: [
                      {
                        file: 'src/a.js',
                        startLine: 0,
                        line: 1,
                        category: 'correctness',
                        severity: 'maintainer',
                        title: 'Bug',
                        detail: 'Details',
                        suggestion: '',
                      },
                    ],
                  }),
                },
              ],
              usage: { input_tokens: 200, output_tokens: 50 },
            }),
          }),
        },
      },
    },
    env: {},
  });
  assert.ok(logs.some(l => l.includes('usage (explore, claude-haiku-5-5-explore')));
  assert.ok(logs.some(l => l.includes('usage (verify, claude-haiku-5-5-verify')));
  assert.deepEqual(events[0].usage.models, [
    'claude-haiku-5-5-explore',
    'claude-haiku-5-5-verify',
    'claude-opus-5-5-review',
  ]);
});

test('distillSignalsWithAi and distillRegressionsWithAi handle max_tokens truncation and reasoning_tokens', async () => {
  const truncatedModel = {
    messages: {
      create: async () => ({
        stop_reason: 'max_tokens',
        content: [{ type: 'text', text: '{"candidates":[' }],
        usage: { input_tokens: 300, output_tokens: 8192, reasoning_tokens: 4500 },
      }),
    },
  };
  const sigRes = await distillSignalsWithAi({
    model: truncatedModel,
    signals: { maintainerComments: [{ pr: 1, path: 'src/a.js', body: 'Always validate input before saving.' }] },
    config: defaults,
  });
  assert.equal(sigRes.error, 'truncated');
  assert.equal(sigRes.candidates, null);
  assert.equal(sigRes.usage.reasoning_tokens, 4500);

  const regRes = await distillRegressionsWithAi({
    model: truncatedModel,
    regressions: [
      {
        kind: 'revert',
        fixPr: { number: 20, title: 'Revert #10', body: '', files: ['src/a.js'], diff: '' },
        regressedPr: { number: 10, title: 'feat: x', body: '', files: ['src/a.js'], diff: '' },
      },
    ],
    config: defaults,
    repo: 'acme/repo',
  });
  assert.equal(regRes.error, 'truncated');
  assert.equal(regRes.learnings, null);
  assert.deepEqual(regRes.astGrepCandidates, []);
  assert.deepEqual(regRes.pathInstructionCandidates, []);
  assert.equal(regRes.usage.reasoning_tokens, 4500);

  const okModel = {
    messages: {
      create: async () => ({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"candidates":[]}' }],
        usage: { input_tokens: 100, output_tokens: 40, reasoning_tokens: 25 },
      }),
    },
  };
  const okRes = await distillSignalsWithAi({
    model: okModel,
    signals: { maintainerComments: [{ pr: 1, path: 'src/a.js', body: 'Always validate input before saving.' }] },
    config: defaults,
  });
  assert.equal(okRes.error, undefined);
  assert.deepEqual(okRes.candidates, []);
  assert.equal(okRes.usage.reasoning_tokens, 25);
});

test('dynamic-code ignores method calls like model.eval() while catching bare eval(), global indirect eval(), and new Function()', () => {
  const safe = checkSensitive({
    config: defaults,
    files: [
      {
        filename: 'train.py',
        status: 'modified',
        patch: [
          '@@ -1,0 +1,5 @@',
          '+model.eval()',
          '+self.model.eval()',
          '+torch_net.eval(  )',
          '+obj.my_eval(x)',
          '+wrapper.window.eval(x)',
        ].join('\n'),
      },
    ],
  });
  assert.equal(
    safe.some(f => f.id === 'dynamic-code'),
    false,
    'method calls like model.eval() must not trigger dynamic-code'
  );

  const risky = checkSensitive({
    config: defaults,
    files: [
      {
        filename: 'src/run.js',
        status: 'modified',
        patch: [
          '@@ -1,0 +1,7 @@',
          '+eval(userInput)',
          '+const out = eval (code);',
          '+const fn = new Function("a", "return a");',
          '+return (eval(expr));',
          '+window.eval(code);',
          '+globalThis.eval(code);',
          '+global.eval(code);',
        ].join('\n'),
      },
    ],
  });
  const dyn = risky.filter(f => f.id === 'dynamic-code');
  assert.deepEqual(
    dyn.map(f => f.line),
    [1, 2, 3, 4, 5, 6, 7]
  );
});

test('triageIssueWithAi returns explicit refusal error when stop_reason is refusal', async () => {
  const res = await triageIssueWithAi({
    model: {
      messages: {
        create: async () => ({
          model: 'claude-sonnet-5-5',
          stop_reason: 'refusal',
          content: [],
          usage: { input_tokens: 250, output_tokens: 12 },
        }),
      },
    },
    client: {},
    issue: { number: 42, title: 'Bug', body: 'Details', user: { login: 'u' } },
    config: defaults,
  });
  assert.equal(res.error, 'refusal');
  assert.equal(res.model, 'claude-sonnet-5-5');
  assert.deepEqual(res.usage, { input: 250, output: 12 });
});

test('buildVerifierEvidence never clips closing XML tags when a file exceeds maxChars', () => {
  const longLine = 'const value = "' + 'x'.repeat(180) + '";';
  const longPatch = '@@ -1,0 +1,30 @@\n' + Array.from({ length: 30 }, () => `+${longLine}`).join('\n');
  const longFile = Array.from({ length: 60 }, (_, i) => `// line ${i + 1} ${longLine}`).join('\n');
  const findings = [
    { file: 'src/large.js', startLine: 10, line: 12, category: 'correctness', severity: 'maintainer', title: 'Bug', detail: 'Desc' },
  ];
  const evidence = buildVerifierEvidence({
    findings,
    files: [{ filename: 'src/large.js', patch: longPatch }],
    contents: new Map([['src/large.js', longFile]]),
    maxChars: 900,
  });
  assert.ok(evidence.includes('<file_evidence path="src/large.js">'));
  assert.ok(evidence.includes('</file_evidence>'), 'closing </file_evidence> must never be clipped');
  if (evidence.includes('<patch>')) {
    assert.ok(evidence.includes('</patch>'), 'closing </patch> must never be clipped');
  }
  if (evidence.includes('<code_context>')) {
    assert.ok(evidence.includes('</code_context>'), 'closing </code_context> must never be clipped');
  }
  assert.ok(evidence.length <= 900, `expected <= 900 chars, got ${evidence.length}`);
});

test('centinela review parses remote owner/repo, applies local learnings suppressions, and names secret providers', async () => {
  assert.deepEqual(parseGitRemoteRepo('https://github.com/acme/widget.git'), {
    owner: 'acme',
    repo: 'acme/widget',
  });
  assert.deepEqual(parseGitRemoteRepo('git@github.com:acme/widget.git'), {
    owner: 'acme',
    repo: 'acme/widget',
  });
  assert.deepEqual(parseGitRemoteRepo('ssh://git@github.com/acme/widget'), {
    owner: 'acme',
    repo: 'acme/widget',
  });
  assert.deepEqual(parseGitRemoteRepo(''), { owner: '', repo: '' });

  const dir = mkdtempSync(path.join(os.tmpdir(), 'centinela-review-parity-'));
  try {
    const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'dev@example.com']);
    git(['config', 'user.name', 'Dev']);
    git(['remote', 'add', 'origin', 'git@github.com:acme/widget.git']);

    mkdirSync(path.join(dir, '.github/centinela'), { recursive: true });
    mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(
      path.join(dir, '.github/centinela/learnings.json'),
      JSON.stringify({
        version: 1,
        learnings: [],
        suppressions: [{ id: 'sup-1', ruleId: 'dynamic-code', paths: ['src/allowed.js'] }],
      })
    );
    writeFileSync(path.join(dir, 'src/allowed.js'), 'export const ok = 1;\n');
    git(['add', '.']);
    git(['commit', '-m', 'chore: init']);

    const src = createGitLocalSource({ dir });
    assert.equal(src.owner, 'acme');
    assert.equal(src.repo, 'acme/widget');

    // Modify files in worktree:
    // 1. Same-owner action in workflow -> should NOT flag workflow-unpinned-action.
    writeFileSync(
      path.join(dir, '.github/workflows/ci.yml'),
      'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - uses: acme/shared-action@v1\n'
    );
    // 2. Suppressed dynamic-code in src/allowed.js -> should be suppressed by learnings.json.
    writeFileSync(path.join(dir, 'src/allowed.js'), 'export const out = eval("1+1");\n');
    // 3. Secret with provider -> detail should include provider name.
    const fakeKey = 'ghp_' + 'aB3dE5gH7jK9mN1pQ2rS4tU6vW8xY0z12345';
    writeFileSync(path.join(dir, 'src/leak.js'), `export const token = "${fakeKey}";\n`);

    const result = await reviewLocalRepo({ dir, warn: () => {} });
    assert.equal(
      result.findings.some(f => f.id === 'workflow-unpinned-action'),
      false,
      'same-owner action should not be flagged when origin remote resolves owner'
    );
    assert.equal(
      result.findings.some(f => f.id === 'dynamic-code' && f.file === 'src/allowed.js'),
      false,
      'local learnings.json suppression should filter deterministic findings'
    );
    const secretFinding = result.findings.find(f => f.id === 'secret');
    assert.ok(secretFinding, 'secret finding expected');
    assert.match(secretFinding.detail, /GitHub/, 'secret detail should name the provider');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reusable-centinela.yml declares every referenced secret and passes checkWorkflows cleanly', () => {
  const file = '.github/workflows/reusable-centinela.yml';
  const content = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const secretsBlock = content.match(/^ {4}secrets:\n((?: {6,}.*\n)+)/m)?.[1] ?? '';
  const declared = new Set([...secretsBlock.matchAll(/^ {6}(\w+):$/gm)].map(m => m[1]));
  const referenced = new Set(
    [...content.matchAll(/\$\{\{\s*secrets\.(\w+)\s*\}\}/g)]
      .map(m => m[1])
      .filter(name => name !== 'GITHUB_TOKEN')
  );
  assert.ok(referenced.has('GITHUB_MODELS_TOKEN'));
  for (const name of referenced) {
    assert.ok(declared.has(name), `reusable-centinela.yml references secrets.${name} without declaring it`);
  }

  const lines = content.split('\n');
  const patch = `@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`;
  const workflowFindings = checkWorkflows({
    owner: 'centinela-dev',
    files: [{ filename: file, status: 'added', patch }],
    workflows: [{ file, content }],
  });
  assert.deepEqual(workflowFindings, []);
});

test('globToRegExp handles ** inside brace alternation before /', () => {
  const re = globToRegExp('src/{**,lib}/x');
  assert.equal(re.test('src/x'), true);
  assert.equal(re.test('src/a/x'), true);
  assert.equal(re.test('src/a/b/x'), true);
  assert.equal(re.test('src/lib/x'), true);
  assert.equal(re.test('src/ax'), false);
  assert.equal(re.test('src/libx'), false);
  assert.equal(re.test('other/x'), false);

  const rootAlt = globToRegExp('{**,lib}/x');
  assert.equal(rootAlt.test('x'), true);
  assert.equal(rootAlt.test('a/x'), true);
  assert.equal(rootAlt.test('lib/x'), true);
  assert.equal(rootAlt.test('ax'), false);

  const nested = globToRegExp('src/{a/{**,b},c}/x');
  assert.equal(nested.test('src/a/x'), true);
  assert.equal(nested.test('src/a/d/x'), true);
  assert.equal(nested.test('src/a/b/x'), true);
  assert.equal(nested.test('src/c/x'), true);
  assert.equal(nested.test('src/x'), false);

  const prefixed = globToRegExp('src/{a/**,lib}/x');
  assert.equal(prefixed.test('src/a/x'), true);
  assert.equal(prefixed.test('src/a/deep/x'), true);
  assert.equal(prefixed.test('src/lib/x'), true);
  assert.equal(prefixed.test('src/x'), false);

  // Existing empty-alternative semantics stay unchanged.
  assert.equal(globToRegExp('a/{b,}/c.js').test('a/c.js'), false);
  assert.equal(globToRegExp('a/{b,}/c.js').test('a/b/c.js'), true);
});
