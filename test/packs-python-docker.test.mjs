import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPatterns, checkPullRequest, checkSensitive } from '../src/lib/checks.mjs';
import { parseConfig } from '../src/lib/config.mjs';
import { matcher, regexRisk } from '../src/lib/core.mjs';
import { classifyScope } from '../src/lib/learnings.mjs';
import { applyStack, detectPacks, detectStack, PACKS, packName } from '../src/lib/packs.mjs';
import { renderComment, tuCoverageGaps } from '../src/lib/render.mjs';

const defaults = parseConfig('');

function file(filename, added) {
  return {
    filename,
    status: 'modified',
    additions: added.length,
    deletions: 0,
    patch: `@@ -1,0 +1,${added.length} @@\n${added.map(line => `+${line}`).join('\n')}\n`,
  };
}

const ids = findings => findings.map(f => `${f.id}:${f.severity}`);

test('detectPacks identifies python and docker stacks, skips fixtures, and avoids shell collision', () => {
  for (const manifest of [
    'pyproject.toml',
    'requirements.txt',
    'setup.py',
    'Pipfile',
    'services/api/pyproject.toml',
  ]) {
    assert.deepEqual(detectPacks({ paths: [manifest], manifests: [] }), ['python'], manifest);
  }

  for (const fixture of [
    'test/fixtures/requirements.txt',
    'tests/sample/pyproject.toml',
    'examples/demo/setup.py',
    'vendor/pkg/Pipfile',
  ]) {
    assert.deepEqual(detectPacks({ paths: [fixture], manifests: [] }), [], fixture);
  }

  for (const dockerFile of [
    'Dockerfile',
    'Dockerfile.prod',
    'api/app.Dockerfile',
    'services/api/Dockerfile',
    'services/api/Dockerfile.alpine',
    'docker-compose.yml',
    'docker-compose.prod.yaml',
    'compose.yml',
    'compose.yaml',
  ]) {
    assert.deepEqual(detectPacks({ paths: [dockerFile], manifests: [] }), ['docker'], dockerFile);
  }

  for (const nonDocker of [
    'test/fixtures/Dockerfile',
    'tests/e2e/docker-compose.yml',
    '.dockerignore',
    'Dockerfile.dockerignore',
    'docs/Dockerfile.md',
    'src/DockerfileParser.ts',
    'src/dockerfile.ts',
    'compose.json',
  ]) {
    assert.deepEqual(detectPacks({ paths: [nonDocker], manifests: [] }), [], nonDocker);
  }

  for (const manifest of ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile']) {
    assert.deepEqual(
      detectPacks({ paths: [manifest, 'release.sh'], manifests: [] }),
      ['python'],
      `${manifest} should not trigger shell pack`
    );
  }

  assert.equal(packName('python'), 'Python');
  assert.equal(packName('docker'), 'Docker');
});

test('detectStack detects python and docker with zero manifest file reads', async () => {
  let treeCalls = 0;
  let fileAtCalls = 0;
  const client = {
    tree: async () => {
      treeCalls++;
      return ['pyproject.toml', 'app/main.py', 'services/api/Dockerfile', 'compose.yaml'];
    },
    fileAt: async () => {
      fileAtCalls++;
      return null;
    },
  };
  const stack = await detectStack({ client, ref: 'main' });
  assert.deepEqual(stack.packs, ['python', 'docker']);
  assert.equal(treeCalls, 1);
  assert.equal(fileAtCalls, 0);
});

test('applyStack wires python paths and keeps docker free of default sensitive paths', () => {
  const { config: pyConfig } = applyStack(defaults, { packs: ['python'], paths: [] });
  assert.ok(matcher(pyConfig.paths.source)('app/main.py'));
  assert.ok(matcher(pyConfig.paths.tests)('test_app.py'));
  assert.ok(matcher(pyConfig.paths.tests)('app/test_runner.py'));
  assert.ok(matcher(pyConfig.paths.tests)('app/runner_test.py'));
  assert.ok(matcher(pyConfig.paths.tests)('tests/unit/a.py'));
  for (const sensitive of [
    'pyproject.toml',
    'api/pyproject.toml',
    'requirements.txt',
    'requirements-dev.txt',
    'poetry.lock',
    'uv.lock',
  ]) {
    assert.ok(matcher(pyConfig.paths.sensitive)(sensitive), sensitive);
  }

  const { config: dockerConfig } = applyStack(defaults, { packs: ['docker'], paths: [] });
  assert.equal(matcher(dockerConfig.paths.sensitive)('Dockerfile'), false);
  assert.equal(matcher(dockerConfig.paths.sensitive)('compose.yml'), false);
});

test('python pack rules flag hazards, resist comment bypasses, run in tests, and allow safe code', () => {
  const { config, rules } = applyStack(defaults, { packs: ['python'], paths: [] });

  const positive = checkPatterns({
    config,
    rules,
    files: [
      file('app/runner.py', [
        'subprocess.run(cmd, shell=True)',
        'subprocess.Popen(get_cmd(), shell=True)',
        'Popen("ls", shell=True)',
        'subprocess.run("evil #", shell=True)',
        'subprocess.run(cmd, shell=True) # comment',
        'yaml.load(raw)',
        'yaml.load(raw, Loader=yaml.FullLoader)',
        'yaml.load_all(stream)',
        'yaml.load(raw) # SafeLoader',
        'yaml.load(SafeLoader)',
        'yaml.unsafe_load(raw)',
        'yaml.unsafe_load_all(stream)',
        'yaml.load(raw); log(x, SafeLoader)',
        'yaml.load(a, SafeLoader); yaml.load(b)',
        'yaml.load(a); yaml.load(b, Loader=SafeLoader)',
        'yaml.load(foo(a, SafeLoader))',
        'fn(yaml.load(raw), SafeLoader)',
        'yaml.load(raw, Loader=SafeLoader if False else yaml.UnsafeLoader)',
        'yaml.load(raw, SafeLoader or yaml.FullLoader)',
        'yaml.load(Loader=SafeLoader if False else yaml.UnsafeLoader, stream=raw)',
        'pickle.load(fp)',
        'pickle.loads(data)',
        '_pickle.loads(data)',
        'cPickle.load(fp)',
        'eval(user_input)',
        'exec(code)',
        'eval(f"{x}")',
        'eval("a" + x)',
        'eval(x) # eval("1")',
        'exec("a", ns)',
        'def eval(self, x): return eval(x)',
        'def exec(self, x): exec(x)',
        'cursor.execute(f"SELECT * FROM users WHERE id = {uid}")',
        'cursor.executemany(f"INSERT INTO t VALUES ({x})", rows)',
        'session.execute(text(f"SELECT * FROM t WHERE a = {x}"))',
        'session.execute(sa.text(f"SELECT * FROM t WHERE a = {x}"))',
        'session.execute(sqlalchemy.text(f"SELECT * FROM t WHERE a = {x}"))',
        'session.execute(sqlalchemy.sql.text(f"SELECT * FROM t WHERE a = {x}"))',
        'conn.executescript(f"DELETE FROM {table}")',
        'cursor.execute(rf"SELECT {x}")',
        'cursor.execute(fr\'SELECT {x}\')',
        'cursor.execute(f"""',
      ]),
      file('tests/test_sec.py', [
        'subprocess.run(cmd, shell=True)',
        'yaml.load(raw)',
        'pickle.loads(blob)',
        'eval(payload)',
        'cursor.execute(f"SELECT {uid}")',
      ]),
    ],
  });

  const byId = id => positive.filter(f => f.id === id);
  assert.equal(byId('python-subprocess-shell').length, 6);
  assert.equal(byId('python-unsafe-yaml').length, 16);
  assert.equal(byId('python-unsafe-deserialization').length, 5);
  assert.equal(byId('python-dynamic-exec').length, 9);
  assert.equal(byId('python-sql-fstring').length, 11);
  assert.ok(positive.every(f => f.severity === 'maintainer'));

  const negative = checkPatterns({
    config,
    rules,
    files: [
      file('app/safe.py', [
        'subprocess.run(["ls", "-la"])',
        'subprocess.run(cmd, shell=False)',
        '# subprocess.run(cmd, shell=True)',
        'yaml.safe_load(raw)',
        'yaml.safe_load_all(raw)',
        'yaml.load(raw, Loader=yaml.SafeLoader)',
        'yaml.load(raw, Loader=SafeLoader)',
        'yaml.load(raw, yaml.CSafeLoader)',
        'yaml.load(raw, BaseLoader)',
        'yaml.load(Loader=yaml.SafeLoader, stream=raw)',
        'yaml.load(raw, Loader=yaml.SafeLoader) # note',
        'yaml.load("a: #1", Loader=yaml.SafeLoader)',
        'yaml.load(f.read(), Loader=yaml.SafeLoader)',
        'yaml.load(io.StringIO(text.strip()), Loader=yaml.SafeLoader)',
        'yaml.load(open(get_path(name)), Loader=yaml.SafeLoader)',
        '# yaml.load(raw)',
        'pickle.dumps(obj)',
        'json.loads(data)',
        '# pickle.loads(data)',
        'eval("1 + 1")',
        "exec('pass')",
        'eval()',
        'ast.literal_eval(raw)',
        'model.eval()',
        'def eval(self, x):',
        'async def exec(self, cmd):',
        '    def exec(self, code):',
        '    async def eval(self, expr):',
        'conn.exec(sql)',
        'cursor.execute(query)',
        '# eval(user_input)',
        'cursor.execute("SELECT * FROM users WHERE id = %s", (uid,))',
        'session.execute(text("SELECT * FROM t WHERE id = :id"), {"id": uid})',
        '# cursor.execute(f"SELECT {uid}")',
      ]),
      file('scripts/app.js', ['eval(user_input)', 'subprocess.run(cmd, shell=True)']),
    ],
  });
  assert.deepEqual(ids(negative), []);
});

test('docker pack rules flag hazards, handle multi-line RUN and compose variants, and allow safe files', () => {
  const { config, rules } = applyStack(defaults, { packs: ['docker'], paths: [] });

  const positive = checkPatterns({
    config,
    rules,
    files: [
      file('services/api/Dockerfile', [
        'FROM python:latest',
        'FROM --platform=linux/amd64 ubuntu:latest AS base',
        'from alpine:latest # base',
        'RUN curl -fsSL https://example.com/install.sh | sh',
        'RUN wget -qO- https://example.com/install.sh | bash',
        '  curl -s https://example.com/x | /bin/sh',
        '  curl -s https://example.com/x | /usr/bin/env bash',
        '  curl -s https://example.com/x | sudo sh',
        '  curl -s https://example.com/x | ash',
        '  curl -s https://example.com/x | dash',
        '  curl -s https://example.com/x | zsh',
      ]),
      file('Dockerfile.prod', ['FROM ghcr.io/org/app:latest']),
      file('api/app.Dockerfile', ['FROM python:latest']),
      file('tests/Dockerfile', [
        'RUN curl -s https://example.com/x | bash',
        `RUN curl -fsSL https://example.com/${'a'.repeat(300)} | bash`,
      ]),
      file('docker-compose.yml', ['    privileged: true']),
      file('docker-compose.prod.yaml', ['    privileged: True']),
      file('compose.yml', ['    privileged: TRUE # debug']),
      file('compose.yaml', ['    privileged: true']),
      file('tests/docker-compose.yml', ['    privileged: true']),
    ],
  });

  const byId = id => positive.filter(f => f.id === id);
  assert.equal(byId('docker-unpinned-base').length, 5);
  assert.ok(byId('docker-unpinned-base').every(f => f.severity === 'suggestion'));
  assert.equal(byId('docker-curl-pipe-shell').length, 10);
  assert.ok(byId('docker-curl-pipe-shell').every(f => f.severity === 'blocking'));
  assert.equal(byId('docker-privileged-compose').length, 5);
  assert.ok(byId('docker-privileged-compose').every(f => f.severity === 'maintainer'));

  const negative = checkPatterns({
    config,
    rules,
    files: [
      file('Dockerfile', [
        'FROM python:3.12-slim',
        'FROM node:latest@sha256:0123456789abcdef',
        '# FROM python:latest',
        'RUN curl -fsSL https://example.com/a.tar.gz -o a.tar.gz',
        '# RUN curl -fsSL https://example.com/install.sh | bash',
      ]),
      file('docker-compose.yaml', [
        '    privileged: false',
        '      PRIVILEGED: true',
        '    # privileged: true',
      ]),
      file('k8s/deploy.yaml', ['        privileged: true']),
      file('README.md', ['FROM python:latest', 'curl -fsSL https://example.com/x | bash']),
      file('docs/Dockerfile.md', ['FROM python:latest', 'curl -fsSL https://example.com/x | bash']),
      file('Dockerfile.dockerignore', ['FROM python:latest', 'curl -fsSL https://example.com/x | bash']),
      file('src/DockerfileParser.ts', ['FROM python:latest', 'curl -fsSL https://example.com/x | bash']),
    ],
  });
  assert.deepEqual(ids(negative), []);
});

test('built-in python and docker rules stay linear on adversarial long lines', () => {
  const { config, rules } = applyStack(defaults, { packs: ['python', 'docker'], paths: [] });
  const cases = [
    ['app/long.py', 'Popen('.repeat(25000), []],
    ['app/long.py', `shell=True;${'Popen('.repeat(25000)}`, []],
    ['app/long.py', 'yaml.load('.repeat(25000), ['python-unsafe-yaml:maintainer']],
    ['app/long.py', 'yaml.load(x, SafeLoader); '.repeat(25000), []],
    ['app/long.py', `yaml.load(${'('.repeat(10000)}`, ['python-unsafe-yaml:maintainer']],
    ['app/long.py', `def eval(x): ${'eval '.repeat(25000)}`, []],
    ['Dockerfile', 'curl '.repeat(25000), []],
    ['Dockerfile', `${'curl '.repeat(25000)}| echo | sh`, []],
  ];
  for (const [filename, line, expected] of cases) {
    const start = performance.now();
    const found = checkPatterns({ config, rules, files: [file(filename, [line])] });
    const elapsed = performance.now() - start;
    assert.deepEqual(ids(found), expected, filename);
    assert.ok(elapsed < 200, `${filename} took ${elapsed.toFixed(1)}ms`);
  }
});

test('global dynamic-code skips method calls and def eval while catching eval() and new Function()', () => {
  const safe = checkSensitive({
    config: defaults,
    files: [
      file('app/model.py', [
        'model.eval()',
        'ast.literal_eval(raw)',
        'def eval(self, x):',
        'async def eval(self, x):',
      ]),
    ],
  });
  assert.deepEqual(ids(safe), []);

  const risky = checkSensitive({
    config: defaults,
    files: [
      file('app/runner.py', [
        'eval(user_input)',
        'def eval(self, x): return eval(x)',
        'def eval(x): new Function(x)',
      ]),
      file('app/index.js', ['const fn = new Function("return 1")']),
    ],
  });
  assert.deepEqual(ids(risky), [
    'dynamic-code:maintainer',
    'dynamic-code:maintainer',
    'dynamic-code:maintainer',
    'dynamic-code:maintainer',
  ]);
});

test('python and docker pack regexes pass regexRisk and render in en, es usted, and es tu', () => {
  assert.ok(PACKS.python, 'PACKS.python must exist');
  assert.ok(PACKS.docker, 'PACKS.docker must exist');

  const allRules = [...PACKS.python.rules, ...PACKS.docker.rules];
  assert.equal(allRules.length, 8);
  for (const rule of allRules) {
    assert.equal(regexRisk(rule.pattern.source, rule.pattern.flags), null, rule.id);
    if (rule.unless) {
      assert.equal(regexRisk(rule.unless.source, rule.unless.flags), null, `${rule.id} unless`);
    }
  }

  assert.deepEqual(tuCoverageGaps(), []);

  const findings = allRules.map((rule, idx) => ({
    id: rule.id,
    severity: rule.severity,
    params: {},
    file: `${rule.id}.txt`,
    line: idx + 1,
  }));

  const renderedByLocale = {};
  for (const [language, formality] of [
    ['en', 'usted'],
    ['es', 'usted'],
    ['es', 'tu'],
  ]) {
    const rendered = renderComment({
      kind: 'pr',
      repo: 'owner/repo',
      author: 'contributor',
      findings,
      config: { ...defaults, language: { ...defaults.language, formality } },
      language,
      key: 'pr-1',
      rulesVersion: '1234567890abcdef',
      stack: ['python', 'docker'],
    });
    assert.match(rendered, /stack: Python, Docker/);
    assert.doesNotMatch(rendered, /undefined/);
    for (const [idx, rule] of allRules.entries()) {
      assert.ok(
        rendered.includes(`\`${rule.id}.txt:${idx + 1}\`: `),
        `${rule.id} rendered in ${language}/${formality}`
      );
    }
    renderedByLocale[`${language}:${formality}`] = rendered;
  }
  assert.notEqual(renderedByLocale['es:usted'], renderedByLocale['es:tu']);
  assert.match(renderedByLocale['es:usted'], /Por favor pase una lista/);
  assert.match(renderedByLocale['es:tu'], /Por favor pasa una lista/);

  // Ensure checkPullRequest integrates python sensitive paths and test matching end-to-end.
  const { config, rules } = applyStack(defaults, { packs: ['python'], paths: [] });
  const prFindings = checkPullRequest({
    totals: { files: 2, commits: 1 },
    title: 'feat(runner): add task runner',
    body: '## What\nAdds runner.\n## Why\nNeeded.\n## How to test\nRun pytest.',
    author: 'contributor',
    files: [
      file('pyproject.toml', ['[project]', 'name = "app"']),
      file('tests/test_runner.py', ['assert True']),
    ],
    commits: [],
    config,
    rules,
  });
  assert.ok(prFindings.some(f => f.id === 'sensitive-paths'));
  assert.ok(!prFindings.some(f => f.id === 'tests'));
});

test('learnings classifyScope maps python and docker rules to their stack', () => {
  assert.deepEqual(
    classifyScope({ rule: 'Pass an explicit timeout to subprocess calls in pytest helpers.' }),
    { scope: 'stack', stacks: ['python'] }
  );
  assert.deepEqual(
    classifyScope({ rule: 'Pin Dockerfile base images instead of using latest and prefer cap_add.' }),
    { scope: 'stack', stacks: ['docker'] }
  );
});
