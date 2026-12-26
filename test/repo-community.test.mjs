import { strict as assert } from 'node:assert';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { welcomeFor } from '../src/centinela.mjs';
import { checkDescription, checkIssue } from '../src/lib/checks.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { renderComment } from '../src/lib/render.mjs';
import { findContributing, findTemplate, templateSections } from '../src/lib/template.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'centinela-dev/centinela';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const repoPath = rel => path.join(ROOT, rel);
const readRepoFile = rel => readFile(repoPath(rel), 'utf8');

async function loadRepoConfig() {
  return resolveConfig(JSON.parse(await readRepoFile('.github/centinela.json')));
}

async function listRepoFiles(dir = ROOT, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listRepoFiles(path.join(dir, entry.name), rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

/** Minimal parser for GitHub YAML Issue Forms (`title` + `body` items with type/label/required). */
function parseIssueForm(yamlText) {
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  let defaultTitle = null;
  const items = [];
  let inBody = false;
  let current = null;
  let section = null;

  const unquote = raw => raw.trim().replace(/^['"]|['"]$/g, '');

  for (const line of lines) {
    if (!inBody) {
      const titleMatch = line.match(/^title:\s*(.+)$/);
      if (titleMatch) defaultTitle = unquote(titleMatch[1]);
      if (/^body:\s*$/.test(line)) inBody = true;
      continue;
    }
    if (/^\S/.test(line)) break;
    const typeMatch = line.match(/^\s{2}-\s+type:\s*(\S+)/);
    if (typeMatch) {
      current = { type: unquote(typeMatch[1]), label: null, required: false };
      items.push(current);
      section = null;
      continue;
    }
    if (!current) continue;
    if (/^\s{4}attributes:\s*$/.test(line)) {
      section = 'attributes';
      continue;
    }
    if (/^\s{4}validations:\s*$/.test(line)) {
      section = 'validations';
      continue;
    }
    if (/^\s{4}\w+:/.test(line)) {
      section = null;
      continue;
    }
    if (section === 'attributes') {
      const labelMatch = line.match(/^\s{6}label:\s*(.+)$/);
      if (labelMatch) current.label = unquote(labelMatch[1]);
    } else if (section === 'validations') {
      const reqMatch = line.match(/^\s{6}required:\s*(true|false)\s*$/);
      if (reqMatch) current.required = reqMatch[1] === 'true';
    }
  }
  return { defaultTitle, items };
}

function renderIssueFormBody(items, answers) {
  return items
    .filter(item => item.type !== 'markdown' && item.label)
    .map(item => {
      const hasAnswer = Object.hasOwn(answers, item.label);
      const value = hasAnswer ? answers[item.label] : item.type === 'dropdown' ? 'None' : '_No response_';
      return `### ${item.label}\n\n${value}`;
    })
    .join('\n\n');
}

function parseEvalTable(markdown) {
  const match = markdown.match(
    /^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|\s*(\d+\/\d+)\s*\|\s*(\d+\.\d+%)\s*\|\s*(\d+\.\d+%)\s*\|$/m
  );
  if (!match) return null;
  const [, rawVersion, suite, cases, passed, precision, recall] = match;
  const tagMatch = rawVersion.match(/^`(v\d+\.\d+\.\d+)`$/);
  const mainMatch = rawVersion.match(
    /^`(main)` \(`([0-9a-f]{7,40})`, (?:after|tras) `(v\d+\.\d+\.\d+)`\)$/
  );
  if (!tagMatch && !mainMatch) return null;
  const ref = mainMatch ? mainMatch[1] : tagMatch[1];
  const commit = mainMatch ? mainMatch[2] : null;
  const version = mainMatch ? mainMatch[3] : tagMatch[1];
  return { ref, commit, version, suite, cases: Number(cases), passed, precision, recall };
}

test('required community files and sample review screenshot exist and are non-empty', async () => {
  const required = [
    'SECURITY.md',
    'CONTRIBUTING.md',
    '.github/pull_request_template.md',
    '.github/ISSUE_TEMPLATE/bug_report.yml',
    '.github/ISSUE_TEMPLATE/feature_request.yml',
    '.github/ISSUE_TEMPLATE/config.yml',
    'assets/sample-review.png',
  ];
  for (const rel of required) {
    const info = await stat(repoPath(rel));
    assert.ok(info.isFile() && info.size > 0, `expected non-empty file: ${rel}`);
  }
  const png = await readFile(repoPath('assets/sample-review.png'));
  assert.ok(
    png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE),
    'assets/sample-review.png must be a valid PNG'
  );
});

test('first-time contributor welcome links CONTRIBUTING.md', async () => {
  const config = await loadRepoConfig();
  const paths = await listRepoFiles();
  assert.equal(findContributing(paths), 'CONTRIBUTING.md');

  const welcome = await welcomeFor({
    association: 'FIRST_TIME_CONTRIBUTOR',
    config,
    paths: async () => paths,
  });
  assert.deepEqual(welcome, { link: 'CONTRIBUTING.md' });

  const comment = renderComment({
    kind: 'pr',
    repo: REPO,
    config,
    author: 'newcomer',
    findings: [],
    language: 'en',
    key: 'test-key',
    rulesVersion: 'test',
    approved: false,
    approvedSha: null,
    welcome,
  });
  assert.match(comment, /https:\/\/github\.com\/centinela-dev\/centinela\/blob\/HEAD\/CONTRIBUTING\.md/);
});

test('pull request template matches templateSections() and checkDescription()', async () => {
  const config = await loadRepoConfig();
  const paths = await listRepoFiles();
  const templatePath = findTemplate(paths);
  assert.equal(templatePath, '.github/pull_request_template.md');

  const templateText = await readRepoFile(templatePath);
  const parsed = templateSections(templateText);
  assert.deepEqual(
    parsed.map(section => section.id),
    ['what', 'why', 'howToTest']
  );

  const prConfig = {
    ...config,
    pullRequest: { ...config.pullRequest, sections: parsed },
  };

  const enBody = [
    '## What',
    'Add community health files and a sample review screenshot.',
    '## Why',
    'New contributors and security reporters need clear repository guides.',
    '## How to test',
    'Run `npm test` and `npm run eval`.',
  ].join('\n\n');
  assert.deepEqual(
    checkDescription({ title: 'docs: add community guides', body: enBody, config: prConfig }),
    []
  );

  const esBody = [
    '## Qué',
    'Agrega los archivos de comunidad y una captura de revisión.',
    '## Por qué',
    'Quienes contribuyen necesitan guías claras en el repositorio.',
    '## Cómo probar',
    'Ejecutar `npm test` y `npm run eval`.',
  ].join('\n\n');
  assert.deepEqual(
    checkDescription({ title: 'docs: add community guides', body: esBody, config: prConfig }),
    []
  );

  const rawFindings = checkDescription({
    title: 'docs: add community guides',
    body: templateText,
    config: prConfig,
  });
  const rawDesc = rawFindings.find(f => f.id === 'description');
  assert.ok(rawDesc, 'untouched template must trigger description finding');
  assert.equal(rawDesc.severity, 'blocking');
  assert.deepEqual(rawDesc.params.missing, ['what', 'why', 'howToTest']);

  const sectionsByCase = [
    ['what', '## What', 'Add community guides.'],
    ['why', '## Why', 'Give contributors clear docs.'],
    ['howToTest', '## How to test', 'Run `npm test`.'],
  ];
  for (const [missingId] of sectionsByCase) {
    const omittedBody = sectionsByCase
      .filter(([id]) => id !== missingId)
      .map(([, heading, content]) => `${heading}\n\n${content}`)
      .join('\n\n');
    const omittedFinding = checkDescription({
      title: 'docs: add community guides',
      body: omittedBody,
      config: prConfig,
    }).find(f => f.id === 'description');
    assert.deepEqual(omittedFinding?.params.missing, [missingId]);

    const emptyBody = sectionsByCase
      .map(([id, heading, content]) => (id === missingId ? `${heading}\n\n` : `${heading}\n\n${content}`))
      .join('\n\n');
    const emptyFinding = checkDescription({
      title: 'docs: add community guides',
      body: emptyBody,
      config: prConfig,
    }).find(f => f.id === 'description');
    assert.deepEqual(emptyFinding?.params.missing, [missingId]);
  }
});

test('bug_report.yml form fields satisfy checkIssue() without body-wide fallbacks', async () => {
  const config = await loadRepoConfig();
  const form = parseIssueForm(await readRepoFile('.github/ISSUE_TEMPLATE/bug_report.yml'));

  const requiredFields = [
    ['steps', 'Steps to reproduce'],
    ['expected', 'Expected behavior'],
    ['actual', 'Actual behavior'],
    ['version', 'Version'],
    ['platform', 'Operating system'],
  ];

  for (const [, label] of requiredFields) {
    const item = form.items.find(entry => entry.label === label);
    assert.ok(item, `bug_report.yml must define field "${label}"`);
    assert.equal(item.required, true, `field "${label}" must be required`);
  }

  // Non-fallback values: unnumbered prose for steps, `@v1` (no semver triple), and a non-OS platform.
  const fullAnswers = {
    'Steps to reproduce': 'Open a pull request with an untouched template and trigger the check.',
    'Expected behavior': 'Centinela reports the missing required sections.',
    'Actual behavior': 'The check skips the template and marks the pull request clean.',
    Version: '@v1',
    'Operating system': 'Self-hosted runner',
  };

  const fullBody = renderIssueFormBody(form.items, fullAnswers);
  const fullFindings = checkIssue({
    title: 'Bug: check skips empty section',
    body: fullBody,
    labels: ['bug'],
    config,
  });
  assert.equal(
    fullFindings.find(f => f.id === 'issue-incomplete'),
    undefined,
    'filled bug_report.yml body must not trigger issue-incomplete'
  );

  for (const [missingKey, label] of requiredFields) {
    const partialAnswers = { ...fullAnswers };
    delete partialAnswers[label];
    const findings = checkIssue({
      title: 'Bug: check skips empty section',
      body: renderIssueFormBody(form.items, partialAnswers),
      labels: ['bug'],
      config,
    });
    const incomplete = findings.find(f => f.id === 'issue-incomplete');
    assert.ok(incomplete, `blanking "${label}" must trigger issue-incomplete`);
    assert.deepEqual(incomplete.params.missing, [missingKey]);
  }

  const emptyFindings = checkIssue({
    title: 'Bug: check skips empty section',
    body: renderIssueFormBody(form.items, {}),
    labels: ['bug'],
    config,
  });
  const emptyIncomplete = emptyFindings.find(f => f.id === 'issue-incomplete');
  assert.ok(emptyIncomplete, 'all-empty bug_report.yml body must trigger issue-incomplete');
  assert.deepEqual(emptyIncomplete.params.missing, [
    'steps',
    'expected',
    'actual',
    'version',
    'platform',
  ]);
});

test('security policy and issue config guide vulnerability reporters to private reporting', async () => {
  const config = await loadRepoConfig();
  const findings = checkIssue({
    title: 'Possible vulnerability in workflow check',
    body: 'I think I found an injection vulnerability in how workflow expressions are parsed.',
    labels: [],
    config,
  });
  assert.ok(
    findings.some(f => f.id === 'security-report'),
    'vulnerability issue must trigger security-report'
  );

  const comment = renderComment({
    kind: 'issue',
    repo: REPO,
    config,
    author: 'reporter',
    findings,
    language: 'en',
    key: 'sec-key',
    rulesVersion: 'test',
    approved: false,
    approvedSha: null,
  });
  assert.match(comment, /https:\/\/github\.com\/centinela-dev\/centinela\/security\/policy/);

  const securityMd = await readRepoFile('SECURITY.md');
  assert.match(
    securityMd,
    /https:\/\/github\.com\/centinela-dev\/centinela\/security\/advisories\/new/
  );

  const issueConfig = await readRepoFile('.github/ISSUE_TEMPLATE/config.yml');
  assert.match(issueConfig, /^blank_issues_enabled:\s*true\s*$/m);
  assert.match(
    issueConfig,
    /https:\/\/github\.com\/centinela-dev\/centinela\/security\/advisories\/new/
  );
});

test('feature_request.yml does not trigger bug classification and passes checkIssue()', async () => {
  const config = await loadRepoConfig();
  const form = parseIssueForm(await readRepoFile('.github/ISSUE_TEMPLATE/feature_request.yml'));

  if (form.defaultTitle) {
    assert.doesNotMatch(
      form.defaultTitle,
      /\b(bug|error|crash|fail|fails|failing|broken|exception|panic)\b/i
    );
  }

  const body = renderIssueFormBody(form.items, {
    Problem: 'Maintainers want to preview a sample review before installing the action.',
    'Proposed solution': 'Show a screenshot and evaluation metrics near the top of the README.',
    'Alternatives considered': 'Describing the output in prose alone.',
  });
  const findings = checkIssue({
    title: `${form.defaultTitle ?? ''}Show sample review in documentation`.trim(),
    body,
    labels: ['enhancement'],
    config,
  });
  assert.deepEqual(
    findings.filter(f => f.severity === 'blocking'),
    []
  );
});

test('README.md and README.es.md embed sample-review.png and keep eval metrics in lockstep', async () => {
  const [en, es] = await Promise.all([readRepoFile('README.md'), readRepoFile('README.es.md')]);

  const enImg = en.match(/!\[([^\]]+)\]\(\.\/assets\/sample-review\.png\)/);
  const esImg = es.match(/!\[([^\]]+)\]\(\.\/assets\/sample-review\.png\)/);
  assert.ok(enImg && enImg[1].trim().length > 10, 'README.md must embed ./assets/sample-review.png with alt text');
  assert.ok(esImg && esImg[1].trim().length > 10, 'README.es.md must embed ./assets/sample-review.png with alt text');

  const enMetrics = parseEvalTable(en);
  const esMetrics = parseEvalTable(es);
  assert.ok(enMetrics, 'README.md must include the npm run eval metrics table');
  assert.ok(esMetrics, 'README.es.md must include the npm run eval metrics table');
  assert.equal(enMetrics.ref, esMetrics.ref);
  assert.equal(enMetrics.commit, esMetrics.commit);
  assert.equal(enMetrics.version, esMetrics.version);
  assert.equal(enMetrics.cases, esMetrics.cases);
  assert.equal(enMetrics.passed, esMetrics.passed);
  assert.equal(enMetrics.precision, esMetrics.precision);
  assert.equal(enMetrics.recall, esMetrics.recall);
  if (enMetrics.commit) {
    assert.ok(
      en.includes(`Measured on \`main\` (\`${enMetrics.commit}\`, after \`${enMetrics.version}\`)`),
      'README.md intro line must match the eval table commit and version'
    );
    assert.ok(
      es.includes(`Medido en \`main\` (\`${esMetrics.commit}\`, tras \`${esMetrics.version}\`)`),
      'README.es.md intro line must match the eval table commit and version'
    );
  }
});
