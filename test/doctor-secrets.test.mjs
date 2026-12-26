import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { diagnoseRepo, REUSABLE_WORKFLOW_SECRETS, reusableCallerJobs, runDoctorCli } from '../src/cli-doctor.mjs';
import { scaffoldForRepo } from '../src/cli-init.mjs';

async function checkWorkflow(yml) {
  const dir = await mkdtemp(path.join(tmpdir(), 'centinela-doctor-secrets-'));
  try {
    await mkdir(path.join(dir, '.github/workflows'), { recursive: true });
    await writeFile(path.join(dir, '.github/workflows/centinela.yml'), yml);
    const execImpl = bin => {
      if (bin === 'git') return `${dir}\n`;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const report = diagnoseRepo({
      dir,
      env: {},
      nodeVersion: '26.14.0',
      offline: true,
      execImpl,
    });
    const logs = [];
    const exitCode = runDoctorCli(['--dir', dir, '--offline'], line => logs.push(line), {
      env: {},
      nodeVersion: '26.14.0',
      execImpl,
    });
    return {
      report,
      exitCode,
      workflow: report.checks.find(c => c.name === 'workflow'),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const HEADER = `on:
  pull_request:
jobs:
  centinela:
    permissions:
      id-token: write
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
`;

test('doctor warns when a reusable-centinela.yml caller omits or empties secrets', async () => {
  const cases = [
    ['omitted', HEADER],
    ['commented-out inherit', `${HEADER}    # secrets: inherit\n`],
    [
      'all secret entries commented out',
      `${HEADER}    secrets:\n      # ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}\n`,
    ],
    ['empty flow map', `${HEADER}    secrets: {}\n`],
    ['null scalar', `${HEADER}    secrets: null\n`],
    ['tilde null scalar', `${HEADER}    secrets: ~\n`],
  ];

  for (const [label, yml] of cases) {
    const { report, exitCode, workflow } = await checkWorkflow(yml);
    assert.equal(report.ok, true, `${label}: warning must not fail doctor`);
    assert.equal(exitCode, 0, `${label}: CLI exit code must stay 0`);
    assert.equal(workflow.status, 'warn', `${label}: expected warn, got ${workflow.status} (${workflow.detail})`);
    assert.match(workflow.detail, /without passing `secrets`/i, `${label}: explains missing secrets`);
    assert.match(workflow.detail, /App identity/i, `${label}: mentions GitHub App identity`);
    assert.match(workflow.detail, /AI review/i, `${label}: mentions AI review`);
  }
});

test('doctor accepts secrets: inherit and valid declared secret maps (block and flow)', async () => {
  const scaffolded = scaffoldForRepo({ dir: '.', mode: 'external', provider: 'anthropic' }).workflow;
  const cases = [
    ['secrets: inherit', `${HEADER}    secrets: inherit\n`],
    ['secrets: inherit with comment', `${HEADER}    secrets: inherit # pass repo secrets\n`],
    ['single declared secret', `${HEADER}    secrets:\n      ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}\n`],
    [
      'subset of declared secrets',
      `${HEADER}    secrets:\n      CENTINELA_APP_PRIVATE_KEY: \${{ secrets.CENTINELA_APP_PRIVATE_KEY }}\n      GEMINI_API_KEY: \${{ secrets.GEMINI_API_KEY }}\n`,
    ],
    ['scaffolded workflow from centinela init', scaffolded],
    [
      'single-line flow map',
      `${HEADER}    secrets: { ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }} }\n`,
    ],
    [
      'multi-line flow map with quoted keys, trailing comma, and commas in expression',
      `${HEADER}    secrets: {\n      "ANTHROPIC_API_KEY": \${{ format('{0},{1}', secrets.A, secrets.B) }},\n      'OPENAI_API_KEY': \${{ secrets.OPENAI_API_KEY }},\n    }\n`,
    ],
    [
      'secrets declared before uses',
      `on: [pull_request]\njobs:\n  centinela:\n    permissions:\n      id-token: write\n    secrets:\n      GEMINI_API_KEY: \${{ secrets.GEMINI_API_KEY }}\n    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1\n`,
    ],
  ];

  for (const [label, yml] of cases) {
    const { workflow } = await checkWorkflow(yml);
    assert.equal(workflow.status, 'ok', `${label}: expected ok, got ${workflow.status} (${workflow.detail})`);
  }
});

test('doctor warns on unknown or invalid secrets in a reusable-centinela.yml caller', async () => {
  const mixed = await checkWorkflow(
    `${HEADER}    secrets:\n      ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}\n      CLAUDE_API_KEY: \${{ secrets.CLAUDE_API_KEY }}\n`
  );
  assert.equal(mixed.workflow.status, 'warn');
  assert.equal(mixed.exitCode, 0);
  assert.match(mixed.workflow.detail, /`CLAUDE_API_KEY`/);
  assert.doesNotMatch(mixed.workflow.detail, /not read.*`ANTHROPIC_API_KEY`.*supported/);

  const ghModels = await checkWorkflow(
    `${HEADER}    secrets:\n      GITHUB_MODELS_TOKEN: \${{ secrets.GITHUB_MODELS_TOKEN }}\n`
  );
  assert.equal(ghModels.workflow.status, 'warn');
  assert.match(ghModels.workflow.detail, /`GITHUB_MODELS_TOKEN`/);
  assert.doesNotMatch(ghModels.workflow.detail, /without passing `secrets`/);

  const wrongCase = await checkWorkflow(
    `${HEADER}    secrets:\n      anthropic_api_key: \${{ secrets.ANTHROPIC_API_KEY }}\n`
  );
  assert.equal(wrongCase.workflow.status, 'warn');
  assert.match(wrongCase.workflow.detail, /`anthropic_api_key`/);

  const invalidScalar = await checkWorkflow(`${HEADER}    secrets: all\n`);
  assert.equal(invalidScalar.workflow.status, 'warn');
  assert.match(invalidScalar.workflow.detail, /invalid `secrets`/i);
  assert.match(invalidScalar.workflow.detail, /`all`/);

  const weirdKey = await checkWorkflow(
    `${HEADER}    secrets:\n      "BAD\\u001b[31mKEY\\nLINE": \${{ secrets.BAD }}\n`
  );
  assert.equal(weirdKey.workflow.status, 'warn');
  assert.ok(!weirdKey.workflow.detail.includes('\n'), 'warning detail stays single-line');
  assert.ok(!weirdKey.workflow.detail.includes('\u001b'), 'warning detail escapes control characters');
});

test('doctor scopes secrets checks per job and ignores direct actions and reusable-centinela-execute.yml', async () => {
  const siblingInherit = await checkWorkflow(`on: [pull_request]
jobs:
  other:
    uses: org/repo/.github/workflows/other.yml@v1
    secrets: inherit
  centinela:
    permissions:
      id-token: write
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
`);
  assert.equal(siblingInherit.workflow.status, 'warn');
  assert.match(siblingInherit.workflow.detail, /without passing `secrets`/i);

  const siblingUnknown = await checkWorkflow(`on: [pull_request]
jobs:
  other:
    uses: org/repo/.github/workflows/other.yml@v1
    secrets:
      OTHER_TOKEN: \${{ secrets.OTHER_TOKEN }}
  centinela:
    permissions:
      id-token: write
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets:
      OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
`);
  assert.equal(siblingUnknown.workflow.status, 'ok', siblingUnknown.workflow.detail);

  const twoReusableJobs = await checkWorkflow(`on: [pull_request]
jobs:
  review-a:
    permissions:
      id-token: write
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets: inherit
  review-b:
    permissions:
      id-token: write
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
`);
  assert.equal(twoReusableJobs.workflow.status, 'warn');
  assert.match(twoReusableJobs.workflow.detail, /job `review-b`/);

  const directExample = await readFile(new URL('../examples/centinela.yml', import.meta.url), 'utf8');
  const directRes = await checkWorkflow(directExample);
  assert.equal(directRes.workflow.status, 'ok', directRes.workflow.detail);

  const executeReusable = await checkWorkflow(`on: [issue_comment]
jobs:
  execute:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela-execute.yml@v1
`);
  assert.equal(executeReusable.workflow.status, 'ok', executeReusable.workflow.detail);
});

test('doctor handles quoted uses, relative paths, pinned SHAs, CRLF, and preserves warnings with errors', async () => {
  const variants = [
    ['quoted uses', "    uses: 'centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1'\n"],
    ['relative path', '    uses: ./.github/workflows/reusable-centinela.yml\n'],
    ['pinned SHA', '    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@0123456789abcdef0123456789abcdef01234567\n'],
  ];
  for (const [label, usesLine] of variants) {
    const yml = `on:\r\n  pull_request:\r\njobs:\r\n  centinela:\r\n    permissions:\r\n      id-token: write\r\n${usesLine.replace(/\n/g, '\r\n')}`;
    const res = await checkWorkflow(yml);
    assert.equal(res.workflow.status, 'warn', `${label}: ${res.workflow.detail}`);
    assert.match(res.workflow.detail, /without passing `secrets`/i, label);
  }

  const missingBoth = await checkWorkflow(`on: [pull_request]
jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
`);
  assert.equal(missingBoth.workflow.status, 'fail');
  assert.equal(missingBoth.exitCode, 1);
  assert.match(missingBoth.workflow.detail, /id-token: write/);
  assert.match(missingBoth.workflow.detail, /without passing `secrets`/i);
});

test('reusableCallerJobs parses block/flow secrets, multi-line conditions, and malformed values', () => {
  assert.ok(Object.isFrozen(REUSABLE_WORKFLOW_SECRETS));
  assert.deepEqual(reusableCallerJobs('on: push\njobs: {}\n'), []);

  const parsed = reusableCallerJobs(`on: [pull_request]
jobs:
  'review-job':
    if: >-
      github.event_name == 'pull_request'
      secrets: not-a-child-key
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets:
      ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
      OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
    with:
      typos: 'true'
`);
  assert.deepEqual(parsed, [
    { name: 'review-job', secrets: { mode: 'map', keys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'] } },
  ]);

  const unclosedFlow = reusableCallerJobs(`jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets: { ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
  second:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
`);
  assert.equal(unclosedFlow.length, 2);
  assert.equal(unclosedFlow[0].secrets.mode, 'invalid');
  assert.equal(unclosedFlow[1].secrets, null);

  const trailingFlow = reusableCallerJobs(`jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets: { ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }} } extra
`);
  assert.equal(trailingFlow[0].secrets.mode, 'invalid');

  const listSecrets = reusableCallerJobs(`jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets:
      - ANTHROPIC_API_KEY
`);
  assert.equal(listSecrets[0].secrets.mode, 'invalid');
});

test('reusableCallerJobs parses multi-line flow values and next-line flow maps or inherit', () => {
  const multilineUnquoted = reusableCallerJobs(`jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets: {
      ANTHROPIC_API_KEY: \${{
        secrets.ANTHROPIC_API_KEY
      }}
    }
`);
  assert.deepEqual(multilineUnquoted, [
    { name: 'centinela', secrets: { mode: 'map', keys: ['ANTHROPIC_API_KEY'] } },
  ]);

  const multilineQuoted = reusableCallerJobs(`jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets: {
      "ANTHROPIC_API_KEY": \${{
        secrets.ANTHROPIC_API_KEY
      }},
      'OPENAI_API_KEY': \${{
        secrets.OPENAI_API_KEY
      }},
    }
`);
  assert.deepEqual(multilineQuoted, [
    { name: 'centinela', secrets: { mode: 'map', keys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'] } },
  ]);

  const nextLineSingleFlow = reusableCallerJobs(`jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets:
      { ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }} }
`);
  assert.deepEqual(nextLineSingleFlow, [
    { name: 'centinela', secrets: { mode: 'map', keys: ['ANTHROPIC_API_KEY'] } },
  ]);

  const nextLineMultiFlow = reusableCallerJobs(`jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets:
      {
        ANTHROPIC_API_KEY: \${{
          secrets.ANTHROPIC_API_KEY
        }},
        "GEMINI_API_KEY": \${{ secrets.GEMINI_API_KEY }},
      }
`);
  assert.deepEqual(nextLineMultiFlow, [
    { name: 'centinela', secrets: { mode: 'map', keys: ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY'] } },
  ]);

  for (const scalar of ['inherit', "'inherit'", '"inherit"']) {
    const nextLineInherit = reusableCallerJobs(`jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets:
      # comment before value
      ${scalar}
`);
    assert.deepEqual(nextLineInherit, [{ name: 'centinela', secrets: { mode: 'inherit' } }], scalar);
  }

  const trailingAfterNextLineInherit = reusableCallerJobs(`jobs:
  centinela:
    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1
    secrets:
      inherit
      extra
`);
  assert.equal(trailingAfterNextLineInherit[0].secrets.mode, 'invalid');
});

test('reusableCallerJobs parses colon-less long lines and unclosed flow maps in linear time', () => {
  reusableCallerJobs('jobs:\n  w:\n    uses: reusable-centinela.yml\n    secrets: inherit\n');

  const longLine = `a${' '.repeat(30_000)}b`;
  const colonlessYml = `jobs:\n  centinela:\n    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1\n    secrets:\n      ${longLine}\n`;
  const t0 = performance.now();
  const colonlessRes = reusableCallerJobs(colonlessYml);
  const colonlessMs = performance.now() - t0;
  assert.equal(colonlessRes[0].secrets.mode, 'invalid');
  assert.ok(colonlessMs < 50, `expected linear scan (<50ms), took ${colonlessMs.toFixed(1)}ms`);

  const unclosedYml = `jobs:\n  centinela:\n    uses: centinela-dev/centinela/.github/workflows/reusable-centinela.yml@v1\n    secrets: {\n${'      a: b,\n'.repeat(5_000)}`;
  const t1 = performance.now();
  const unclosedRes = reusableCallerJobs(unclosedYml);
  const unclosedMs = performance.now() - t1;
  assert.equal(unclosedRes[0].secrets.mode, 'invalid');
  assert.ok(unclosedMs < 100, `expected linear flow scan (<100ms), took ${unclosedMs.toFixed(1)}ms`);
});
