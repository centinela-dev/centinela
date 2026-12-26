import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');

test('reusable-centinela.yml only references declared workflow_call secrets', async () => {
  const reusable = await read('.github/workflows/reusable-centinela.yml');
  const block = reusable.match(/^ {4}secrets:\n((?: {6,}.*\n)+)/m)?.[1] ?? '';
  const declared = new Set([...block.matchAll(/^ {6}(\w+):$/gm)].map(m => m[1]));
  const referenced = [...reusable.matchAll(/\$\{\{\s*secrets\.(\w+)\s*\}\}/g)].map(m => m[1]);
  const undeclared = referenced.filter(name => name !== 'GITHUB_TOKEN' && !declared.has(name));
  assert.deepEqual(undeclared, []);
});

test('ci.yml skips unnecessary npm ci, protects main from cancellation, and validates repo configs', async () => {
  const ci = await read('.github/workflows/ci.yml');
  assert.doesNotMatch(ci, /\bnpm ci\b/);
  assert.match(ci, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
  assert.match(ci, /^\s*workflow_dispatch:/m);
  assert.match(ci, /check-config \.github\/centinela\.json/);
  assert.match(ci, /check-config examples\/centinela\.json/);
  assert.match(ci, /check-config examples\/centinela-memory\/base\.json/);
});

test('action.yml adds curl retries/timeouts, cleans downloaded archives, and guards app token minting', async () => {
  const action = await read('action.yml');
  const curls = action.match(/curl -fsSL[^\n]+/g) ?? [];
  assert.equal(curls.length, 2);
  for (const line of curls) {
    assert.match(line, /--connect-timeout \d+/);
    assert.match(line, /--max-time \d+/);
    assert.match(line, /--retry \d+/);
  }
  assert.equal((action.match(/rm -f "\$archive"/g) ?? []).length, 2);
  assert.equal((action.match(/sha256sum --check --strict/g) ?? []).length, 2);
  assert.match(action, /id: app\n\s+if: \$\{\{ inputs\.app-client-id != '' && inputs\.app-private-key != '' \}\}/);
});

test('reusable-centinela-execute.yml guards concurrency and checks out fix-nits only once', async () => {
  const execYml = await read('.github/workflows/reusable-centinela-execute.yml');
  assert.match(execYml, /group: centinela-execute-draft-pr-/);
  assert.match(execYml, /group: centinela-execute-fix-nits-/);
  const fixNits = execYml.slice(execYml.indexOf('  fix-nits:'));
  assert.equal((fixNits.match(/uses: actions\/checkout@/g) ?? []).length, 1);
  assert.equal((fixNits.match(/node -e /g) ?? []).length, 1);
  assert.doesNotMatch(fixNits, /gh pr comment "\$PR_NUMBER"/);
});
