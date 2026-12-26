import { addedLines, matcher } from './core.mjs';

export const isWorkflow = matcher(['.github/workflows/*.yml', '.github/workflows/*.yaml']);

// Fields of github.event that cannot carry shell syntax; every other event field is untrusted.
const SAFE_FIELDS = new Set(
  'number id node_id sha action state merged draft created deleted forced size login url html_url created_at updated_at run_id run_number run_attempt workflow_id conclusion status'.split(
    ' '
  )
);
const SAFE_ROOTS = /^(repository|inputs|installation|organization|enterprise)\b/;
const EXPRESSION = /\$\{\{((?:(?!\}\}).)*)\}\}/g;
export const PR_HEAD_REF =
  /\b(ref|repository)\s*:\s*\$\{\{.*(pull_request\.head\.(sha|ref|repo)|github\.head_ref|merge_commit_sha|workflow_run\.head_(sha|branch|repository|commit))|refs\/pull\/|\bgh\s+pr\s+checkout\b/;
const PRIVILEGED = /\b(pull_request_target|workflow_run)\b/;
const BLOCK_SCALAR = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?\s*(#.*)?$/;

/** Bracket access such as github['event']["issue"] read as github.event.issue. */
const normalize = expression => expression.replace(/\[\s*['"]([\w-]+)['"]\s*\]/g, '.$1');

/** Whether any `${{ }}` expression on the line reads text an author controls. */
export function untrusted(text) {
  return [...text.matchAll(EXPRESSION)].some(match => {
    const expression = normalize(match[1]);
    if (/\bgithub\.head_ref\b/.test(expression)) return true;
    return [...expression.matchAll(/\bgithub\.event\b((?:\.[\w-]+|\.\*)*)/g)].some(([, path]) => {
      const parts = path.split('.').filter(Boolean);
      if (SAFE_ROOTS.test(parts.join('.'))) return false;
      return !parts.length || !SAFE_FIELDS.has(parts.at(-1));
    });
  });
}

const ACTION_REF = /^([A-Za-z0-9][\w-]*)\/[\w./-]+@(.+)$/;
const BLOCK_USES_KEY = /^(\s*)(-\s+)?(?:uses\s*:(?=\s|$)|(["'])uses\3\s*:)(.*)$/;
const FLOW_START =
  /^\s*(?:-\s+)?(?:(?:([A-Za-z0-9_.-]+)|'([^']*)'|"([^"]*)")\s*:\s*)?([\[{])/;
const YAML_MAPPING_OR_SEQ =
  /^\s*(?:-(?:\s|$)|(?:[A-Za-z0-9_.][A-Za-z0-9_.-]*|'(?:[^']|'')*'|"(?:\\.|[^"\\])*")\s*:(?:\s|$))/;
const SKIP_FLOW_KEYS = new Set(['with', 'env', 'inputs', 'outputs', 'secrets', 'strategy']);
const indent = line => line.match(/^\s*/)[0].length;
const isSameOwner = (actionOwner, repoOwner) =>
  Boolean(repoOwner) && actionOwner.toLowerCase() === repoOwner.toLowerCase();
const stripExprAndComment = text =>
  text.replace(EXPRESSION, '').replace(/(?:^|\s)#.*$/, '');

function readQuoted(text, pos) {
  const quote = text[pos];
  let i = pos + 1;
  let value = '';
  if (quote === "'") {
    while (i < text.length) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          value += "'";
          i += 2;
          continue;
        }
        return { value, end: i + 1, closed: true };
      }
      value += text[i++];
    }
    return { value, end: i, closed: false };
  }
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      value += next === '"' || next === '\\' || next === '/' ? next : `\\${next}`;
      i += 2;
      continue;
    }
    if (text[i] === '"') return { value, end: i + 1, closed: true };
    value += text[i++];
  }
  return { value, end: i, closed: false };
}

function parseBlockScalar(trimmed) {
  if (trimmed[0] === "'" || trimmed[0] === '"') {
    const q = readQuoted(trimmed, 0);
    if (!q.closed) return trimmed;
    const tail = trimmed.slice(q.end);
    return /^(?:\s+#.*)?\s*$/.test(tail) ? q.value : `${q.value}${tail.trimEnd()}`;
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function scanFlowUses(text, start, initialSkip = false) {
  const found = [];
  const stack = [];
  let i = start;

  const pushContainer = (kind, skip) => {
    stack.push({ kind, state: kind === '{' ? 'key' : 'value', key: null, skip });
  };
  const skipWs = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i++;
  };

  pushContainer(text[i], initialSkip);
  i++;

  while (i < text.length && stack.length > 0) {
    const wsStart = i;
    skipWs();
    if (i >= text.length) break;
    const ch = text[i];

    if (ch === '#' && (i > wsStart || i === start + 1 || /[,:[\]{}]/.test(text[i - 1]))) break;

    const top = stack[stack.length - 1];

    if (ch === '}' || ch === ']') {
      stack.pop();
      i++;
      if (stack.length > 0) stack[stack.length - 1].state = 'after';
      continue;
    }

    if (ch === ',') {
      top.state = top.kind === '{' ? 'key' : 'value';
      top.key = null;
      i++;
      continue;
    }

    if (top.kind === '{' && top.state === 'key') {
      if (ch === '{' || ch === '[') {
        pushContainer(ch, true);
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const q = readQuoted(text, i);
        top.key = q.closed ? q.value : null;
        i = q.end;
        top.state = 'colon';
        continue;
      }
      const kStart = i;
      while (i < text.length && !/[:,}\]]/.test(text[i])) {
        if (text[i] === '#' && i > kStart && (text[i - 1] === ' ' || text[i - 1] === '\t')) break;
        i++;
      }
      top.key = text.slice(kStart, i).trim();
      top.state = 'colon';
      continue;
    }

    if (top.kind === '{' && top.state === 'colon') {
      if (ch === ':') top.state = 'value';
      i++;
      continue;
    }

    if (top.state === 'value') {
      if (ch === '{' || ch === '[') {
        const childSkip =
          top.kind === '{' && top.key === 'steps'
            ? false
            : top.skip || (top.kind === '{' && SKIP_FLOW_KEYS.has(top.key));
        pushContainer(ch, childSkip);
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const q = readQuoted(text, i);
        i = q.end;
        const afterQuote = i;
        skipWs();
        let val = q.value;
        const next = text[i];
        const validEnd =
          q.closed &&
          (i >= text.length ||
            next === ',' ||
            next === '}' ||
            next === ']' ||
            (next === '#' && i > afterQuote));
        if (!validEnd) {
          const gStart = afterQuote;
          while (i < text.length && !/[,}\]]/.test(text[i])) {
            if (text[i] === '#' && i > gStart && (text[i - 1] === ' ' || text[i - 1] === '\t')) {
              break;
            }
            i++;
          }
          val += text.slice(gStart, i).trimEnd();
        }
        if (!top.skip && top.kind === '{' && top.key === 'uses') found.push(val);
        top.state = 'after';
        continue;
      }
      const vStart = i;
      while (i < text.length && !/[,}\]]/.test(text[i])) {
        if (text.startsWith('${{', i)) {
          const close = text.indexOf('}}', i + 3);
          if (close >= 0) {
            i = close + 2;
            continue;
          }
        }
        if (text[i] === '#' && i > vStart && (text[i - 1] === ' ' || text[i - 1] === '\t')) break;
        i++;
      }
      const val = text.slice(vStart, i).trim();
      if (!top.skip && top.kind === '{' && top.key === 'uses') found.push(val);
      top.state = 'after';
      continue;
    }

    i++;
  }

  return found;
}

function extractUses(allLines, scripts) {
  const entries = [];
  for (let i = 0; i < allLines.length; i++) {
    const { line, text } = allLines[i];
    if (scripts.has(line)) continue;

    const block = text.match(BLOCK_USES_KEY);
    if (block) {
      const column = block[1].length + (block[2]?.length ?? 0);
      const trimmed = block[4].trim();
      const isBlockScalar = BLOCK_SCALAR.test(trimmed);
      if (isBlockScalar || !trimmed || trimmed.startsWith('#')) {
        const parts = [];
        const touched = [line];
        let valueLine = null;
        for (let j = i + 1; j < allLines.length; j++) {
          if (scripts.has(allLines[j].line)) break;
          const nextText = allLines[j].text;
          const nextTrimmed = nextText.trim();
          if (!nextTrimmed) continue;
          if (indent(nextText) <= column) break;
          if (!isBlockScalar && nextTrimmed.startsWith('#')) {
            if (parts.length) break;
            continue;
          }
          if (!isBlockScalar && !parts.length && YAML_MAPPING_OR_SEQ.test(nextText)) break;
          valueLine ??= allLines[j].line;
          touched.push(allLines[j].line);
          parts.push(nextTrimmed);
        }
        if (parts.length) {
          const raw = parts.join(' ');
          const value = isBlockScalar ? raw : parseBlockScalar(raw);
          entries.push({ line: valueLine, lines: touched, value });
        }
      } else {
        entries.push({ line, lines: [line], value: parseBlockScalar(trimmed) });
      }
      continue;
    }

    const flow = text.match(FLOW_START);
    if (flow) {
      const outerKey = flow[1] ?? flow[2] ?? flow[3] ?? null;
      const start = flow[0].length - 1;
      for (const value of scanFlowUses(text, start, SKIP_FLOW_KEYS.has(outerKey))) {
        entries.push({ line, lines: [line], value });
      }
    }
  }
  return entries;
}

/** Line numbers (1-based) inside `run:` scripts, where `${{ }}` lands in a shell. */
export function runLines(content) {
  const lines = content.split('\n');
  const inside = new Set();
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)(-\s+)?run:\s*(.*)$/);
    if (!match) continue;
    const column = match[1].length + (match[2]?.length ?? 0);
    const isBlock = BLOCK_SCALAR.test(match[3]);
    const rest = isBlock ? '' : match[3].replace(/(?:^|\s)#.*$/, '').trim();
    if (!isBlock && (rest.startsWith('{') || rest.startsWith('['))) continue;
    if (!isBlock && !rest) {
      // Skip `run:` mappings/sequences (such as a job named `run:`), keeping multiline scalar scripts.
      let firstChild = null;
      for (let j = i + 1; j < lines.length; j++) {
        const trimmed = lines[j].trim();
        if (!trimmed) continue;
        if (indent(lines[j]) <= column) break;
        if (trimmed.startsWith('#')) continue;
        firstChild = lines[j];
        break;
      }
      if (!firstChild || YAML_MAPPING_OR_SEQ.test(firstChild)) continue;
    }
    // Block scalars and multi-line plain or quoted scalars both continue on deeper lines.
    if (!isBlock && rest) inside.add(i + 1);
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() && indent(lines[j]) <= column) break;
      inside.add(j + 1);
    }
  }
  return inside;
}

/** Jobs as `{ name, line, runsOn, timeout }`, read by indentation under `jobs:`. */
export function jobs(content) {
  const lines = content.split('\n');
  const start = lines.findIndex(line => /^jobs:\s*$/.test(line));
  if (start < 0) return [];
  const result = [];
  let current = null;
  let jobIndent = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (indent(line) === 0) break;
    jobIndent ??= indent(line);
    if (indent(line) === jobIndent) {
      current = {
        name: line.trim().replace(/:.*$/, ''),
        line: i + 1,
        runsOn: null,
        timeout: false,
      };
      current.child = null;
      result.push(current);
    } else if (current) {
      // Only the job's own keys count; a step-level timeout does not bound the job.
      current.child ??= indent(line);
      if (indent(line) !== current.child) continue;
      if (/^\s*runs-on:/.test(line)) current.runsOn = i + 1;
      if (/^\s*timeout-minutes:/.test(line)) current.timeout = true;
    }
  }
  return result;
}

function finding(id, severity, file, line, params = {}) {
  return { id, severity, params, file, line };
}

/** Risky workflow changes; `workflows` holds each changed workflow's content at the head. */
export function checkWorkflows({ files, workflows = [], owner }) {
  const results = [];
  for (const { file, content } of workflows) {
    const changed = files.find(f => f.filename === file);
    if (!changed) continue;
    if (!content) {
      results.push(finding('workflow-unread', 'maintainer', file, null));
      continue;
    }
    const added = addedLines(changed.patch);
    const addedSet = new Set(added.map(l => l.line));
    const scripts = runLines(content);
    const privileged = PRIVILEGED.test(content);
    const allLines = content.split('\n').map((text, i) => ({ line: i + 1, text }));
    // A newly privileged workflow runs its existing steps with a write token: review all of it.
    const scanned = added.some(l => PRIVILEGED.test(l.text)) ? allLines : added;
    for (const { line, text } of scanned) {
      if (scripts.has(line) && untrusted(text)) {
        results.push(finding('workflow-injection', 'blocking', file, line));
      }
      if (privileged && PR_HEAD_REF.test(text)) {
        results.push(finding('workflow-pr-target-checkout', 'blocking', file, line));
      }
    }
    for (const { line, text } of added) {
      if (/\bpermissions:\s*write-all\b/.test(text)) {
        results.push(finding('workflow-write-all', 'maintainer', file, line));
      }
    }
    const newlyPrivileged = added.some(
      l =>
        !scripts.has(l.line) &&
        !/^\s*(?:-\s+)?if:/.test(l.text) &&
        PRIVILEGED.test(stripExprAndComment(l.text))
    );
    const flaggedUnpinned = new Set();
    for (const { line, lines: entryLines, value } of extractUses(allLines, scripts)) {
      if (!newlyPrivileged && !entryLines.some(n => addedSet.has(n))) continue;
      if (flaggedUnpinned.has(line)) continue;
      const match = value.match(ACTION_REF);
      if (!match) continue;
      const [, actionOwner, ref] = match;
      if (!isSameOwner(actionOwner, owner) && !/^[0-9a-f]{40}$/i.test(ref)) {
        flaggedUnpinned.add(line);
        results.push(finding('workflow-unpinned-action', 'suggestion', file, line));
      }
    }
    for (const job of jobs(content)) {
      const isNew = changed.status === 'added' || (job.runsOn && addedSet.has(job.runsOn));
      if (job.runsOn && !job.timeout && isNew) {
        results.push(finding('workflow-timeout', 'suggestion', file, job.line, { job: job.name }));
      }
    }
  }
  return results;
}
