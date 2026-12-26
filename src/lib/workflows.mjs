import { addedLines, matcher } from './core.mjs';

export const isWorkflow = matcher(['.github/workflows/*.yml', '.github/workflows/*.yaml']);

// Fields of github.event that cannot carry shell syntax; every other event field is untrusted.
const SAFE_FIELDS = new Set(
  'number id node_id sha action state merged draft created deleted forced size login url html_url created_at updated_at run_id run_number run_attempt workflow_id conclusion status'.split(
    ' '
  )
);
const SAFE_ROOTS = /^(repository|inputs|installation|organization|enterprise)\b/;
export const PR_HEAD_REF =
  /\b(ref|repository)\s*:\s*\$\{\{.*(pull_request\.head\.(sha|ref|repo)|github\.head_ref|merge_commit_sha|workflow_run\.head_(sha|branch|repository|commit))|refs\/pull\/|\bgh\s+pr\s+checkout\b/;
const PRIVILEGED = /\b(pull_request_target|workflow_run)\b/;
const BLOCK_SCALAR_HEADER = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?$/;

function findExpressions(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('${{', i);
    if (open < 0) break;
    const close = text.indexOf('}}', open + 3);
    if (close < 0) break;
    out.push({ start: open, end: close + 2, body: text.slice(open + 3, close) });
    i = close + 2;
  }
  return out;
}

function stripExpressions(text) {
  const exprs = findExpressions(text);
  if (!exprs.length) return text;
  let out = '';
  let last = 0;
  for (const { start, end } of exprs) {
    out += text.slice(last, start);
    last = end;
  }
  return out + text.slice(last);
}

/** Bracket access such as github['event']["issue"] read as github.event.issue. */
const normalize = expression => expression.replace(/\[\s*['"]([\w-]+)['"]\s*\]/g, '.$1');

/** Whether any `${{ }}` expression on the line reads text an author controls. */
export function untrusted(text) {
  return findExpressions(text).some(({ body }) => {
    const expression = normalize(body);
    if (/\bgithub\.head_ref\b/.test(expression)) return true;
    return [...expression.matchAll(/\bgithub\.event\b((?:\.[\w-]+|\.\*)*)/g)].some(([, path]) => {
      const parts = path.split('.').filter(Boolean);
      if (SAFE_ROOTS.test(parts.join('.'))) return false;
      return !parts.length || !SAFE_FIELDS.has(parts.at(-1));
    });
  });
}

const ACTION_REF = /^([A-Za-z0-9][\w-]*)\/[\w./-]+@(.+)$/;
const YAML_MAPPING_OR_SEQ =
  /^\s*(?:-(?:\s|$)|(?:[A-Za-z0-9_.][A-Za-z0-9_.-]*|'(?:[^']|'')*'|"(?:\\.|[^"\\])*")\s*:(?:\s|$))/;
const SKIP_FLOW_KEYS = new Set(['with', 'env', 'inputs', 'outputs', 'secrets', 'strategy']);
const HEX_RE = /^[0-9a-fA-F]+$/;
const YAML_ESCAPES = {
  0: '\0',
  a: '\x07',
  b: '\b',
  t: '\t',
  '\t': '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\x1b',
  ' ': ' ',
  '"': '"',
  '/': '/',
  '\\': '\\',
  N: '\u0085',
  _: '\u00a0',
  L: '\u2028',
  P: '\u2029',
};

const isWs = ch => ch === ' ' || ch === '\t' || ch === '\r';
const isFlowEnd = ch => ch === ',' || ch === '}' || ch === ']';
const isFlowChar = ch => ch === ',' || ch === '{' || ch === '}' || ch === '[' || ch === ']';
const isFlowColon = (text, i) =>
  text[i] === ':' && (i + 1 >= text.length || isWs(text[i + 1]) || isFlowChar(text[i + 1]));
const isCommentAt = (text, i) =>
  text[i] === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t');
const stripCr = line => (line.endsWith('\r') ? line.slice(0, -1) : line);
const indent = line => line.match(/^\s*/)[0].length;
const isSameOwner = (actionOwner, repoOwner) =>
  Boolean(repoOwner) && actionOwner.toLowerCase() === repoOwner.toLowerCase();

function stripInlineComment(text) {
  for (let i = 0; i < text.length; i++) {
    if (isCommentAt(text, i)) return text.slice(0, i).trimEnd();
  }
  return text.trimEnd();
}

function isOnlyWsOrComment(text) {
  let i = 0;
  while (i < text.length && isWs(text[i])) i++;
  return i >= text.length || (text[i] === '#' && i > 0);
}

const stripExprAndComment = text => stripInlineComment(stripExpressions(text));
const isBlockScalarHeader = text => BLOCK_SCALAR_HEADER.test(stripInlineComment(text).trim());

function skipYamlNodePropsAt(text, pos) {
  let i = pos;
  while (i < text.length) {
    while (i < text.length && isWs(text[i])) i++;
    if (i >= text.length) break;
    const ch = text[i];
    if (ch === '&') {
      let j = i + 1;
      while (j < text.length && !isWs(text[j]) && !isFlowChar(text[j])) j++;
      if (j === i + 1) break;
      if (j < text.length && !isWs(text[j])) break;
      i = j;
      continue;
    }
    if (ch === '!') {
      let j = i + 1;
      if (j < text.length && text[j] === '<') {
        j++;
        while (j < text.length && text[j] !== '>' && !isWs(text[j])) j++;
        if (j >= text.length || text[j] !== '>') break;
        j++;
      } else {
        while (j < text.length && !isWs(text[j]) && !isFlowChar(text[j])) j++;
      }
      if (j < text.length && !isWs(text[j])) break;
      i = j;
      continue;
    }
    break;
  }
  while (i < text.length && isWs(text[i])) i++;
  return i;
}

const stripYamlNodeProps = text => text.slice(skipYamlNodePropsAt(text, 0));

function decodeHexEscape(text, start, len) {
  if (start + len > text.length) return null;
  const hex = text.slice(start, start + len);
  if (!HEX_RE.test(hex)) return null;
  const cp = parseInt(hex, 16);
  if (cp > 0x10ffff) return null;
  return String.fromCodePoint(cp);
}

function createQuoteState(quote) {
  return { quote, value: '', escapedBreak: false, blankLines: 0 };
}

function advanceQuote(text, pos, state, isContinuation) {
  let i = pos;
  if (isContinuation) {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i >= text.length) {
      if (state.escapedBreak) {
        state.escapedBreak = false;
        state.blankLines = 1;
      } else {
        state.blankLines++;
      }
      return { closed: false, end: i };
    }
    if (state.blankLines > 0) {
      state.value += '\n'.repeat(state.blankLines);
      state.blankLines = 0;
    } else if (!state.escapedBreak) {
      state.value += ' ';
    }
    state.escapedBreak = false;
  }

  if (state.quote === "'") {
    let lastNonWs = state.value.length;
    while (i < text.length) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          state.value += "'";
          lastNonWs = state.value.length;
          i += 2;
          continue;
        }
        return { closed: true, end: i + 1 };
      }
      const ch = text[i++];
      state.value += ch;
      if (ch !== ' ' && ch !== '\t') lastNonWs = state.value.length;
    }
    state.value = state.value.slice(0, lastNonWs);
    return { closed: false, end: i };
  }

  let lastProtected = state.value.length;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (i + 1 >= text.length) {
        state.escapedBreak = true;
        return { closed: false, end: text.length };
      }
      const next = text[i + 1];
      if (next === 'x' || next === 'u' || next === 'U') {
        const len = next === 'x' ? 2 : next === 'u' ? 4 : 8;
        const decoded = decodeHexEscape(text, i + 2, len);
        if (decoded !== null) {
          state.value += decoded;
          lastProtected = state.value.length;
          i += 2 + len;
          continue;
        }
      }
      if (Object.prototype.hasOwnProperty.call(YAML_ESCAPES, next)) {
        state.value += YAML_ESCAPES[next];
        lastProtected = state.value.length;
        i += 2;
        continue;
      }
      state.value += `\\${next}`;
      lastProtected = state.value.length;
      i += 2;
      continue;
    }
    if (ch === '"') return { closed: true, end: i + 1 };
    state.value += ch;
    if (ch !== ' ' && ch !== '\t') lastProtected = state.value.length;
    i++;
  }
  state.value = state.value.slice(0, lastProtected);
  return { closed: false, end: i };
}

function readQuoted(text, pos) {
  const state = createQuoteState(text[pos]);
  const res = advanceQuote(text, pos + 1, state, false);
  return { value: state.value, end: res.end, closed: res.closed, state };
}

function parseBlockScalar(trimmed) {
  if (trimmed[0] === "'" || trimmed[0] === '"') {
    const q = readQuoted(trimmed, 0);
    if (!q.closed) return trimmed;
    const tail = trimmed.slice(q.end);
    return isOnlyWsOrComment(tail) ? q.value : `${q.value}${tail.trimEnd()}`;
  }
  return stripInlineComment(trimmed).trim();
}

function readMultilineQuoted(allLines, startIdx, body, valueLine, touched) {
  const q = readQuoted(body, 0);
  if (q.closed) {
    const tail = body.slice(q.end);
    const value = isOnlyWsOrComment(tail) ? q.value : `${q.value}${tail.trimEnd()}`;
    return { entry: { line: valueLine, lines: touched, value }, endIdx: startIdx };
  }
  const lines = [...touched];
  for (let j = startIdx + 1; j < allLines.length; j++) {
    const nextText = allLines[j].text;
    lines.push(allLines[j].line);
    const res = advanceQuote(nextText, 0, q.state, true);
    if (res.closed) {
      const tail = nextText.slice(res.end);
      const value = isOnlyWsOrComment(tail) ? q.state.value : `${q.state.value}${tail.trimEnd()}`;
      return { entry: { line: valueLine, lines, value }, endIdx: j };
    }
  }
  return {
    entry: { line: valueLine, lines: touched, value: body.trim() },
    endIdx: allLines.length - 1,
  };
}

function parseBlockLine(text) {
  let i = 0;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  const lineIndent = i;
  let hasSeq = false;
  while (
    i < text.length &&
    text[i] === '-' &&
    (i + 1 >= text.length || text[i + 1] === ' ' || text[i + 1] === '\t')
  ) {
    hasSeq = true;
    i++;
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  }
  const column = i;
  if (i >= text.length || text[i] === '#') return null;

  if (text[i] === ':' && (i + 1 >= text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) {
    return { kind: 'explicit_value', lineIndent, column, hasSeq, restStart: i + 1 };
  }

  let isExplicitKey = false;
  if (text[i] === '?' && (i + 1 >= text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) {
    isExplicitKey = true;
    i++;
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i >= text.length || text[i] === '#') return null;
  }

  const start = skipYamlNodePropsAt(text, i);
  if (start >= text.length || text[start] === '#') return null;

  if (text[start] === '{' || text[start] === '[') {
    return {
      kind: 'flow',
      lineIndent,
      column,
      hasSeq,
      key: null,
      flowPos: start,
      skip: isExplicitKey,
    };
  }

  if (isBlockScalarHeader(text.slice(start))) {
    return { kind: 'block_scalar', lineIndent, column, hasSeq };
  }

  if (text[start] === "'" || text[start] === '"') {
    const q = readQuoted(text, start);
    if (!q.closed) {
      return { kind: 'open_quote', lineIndent, column, hasSeq, quoteState: q.state };
    }
    let j = q.end;
    while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
    if (j < text.length && text[j] === ':') {
      return { kind: 'key', lineIndent, column, hasSeq, key: q.value, restStart: j + 1 };
    }
    if (isExplicitKey && isOnlyWsOrComment(text.slice(q.end))) {
      return { kind: 'explicit_key', lineIndent, column, hasSeq, key: q.value };
    }
    return null;
  }

  let j = start;
  while (j < text.length) {
    const ch = text[j];
    if (isCommentAt(text, j) || ch === '"' || ch === "'" || isFlowChar(ch)) {
      if (isExplicitKey && isCommentAt(text, j)) break;
      return null;
    }
    if (ch === ':' && (j + 1 >= text.length || text[j + 1] === ' ' || text[j + 1] === '\t')) {
      const key = text.slice(start, j).trim();
      if (!key) return null;
      return { kind: 'key', lineIndent, column, hasSeq, key, restStart: j + 1 };
    }
    j++;
  }
  if (isExplicitKey) {
    const key = text.slice(start, j).trim();
    if (key) return { kind: 'explicit_key', lineIndent, column, hasSeq, key };
  }
  return null;
}

function finishQuotedFlowValue(text, afterQuote, value) {
  let i = afterQuote;
  while (i < text.length && isWs(text[i])) i++;
  const next = text[i];
  const validEnd = i >= text.length || isFlowEnd(next) || (next === '#' && i > afterQuote);
  if (validEnd) return { value, end: i };
  const gStart = afterQuote;
  while (i < text.length && !isFlowEnd(text[i])) {
    if (isCommentAt(text, i)) break;
    i++;
  }
  return { value: value + text.slice(gStart, i).trimEnd(), end: i };
}

function flushFlowPending(top, entries) {
  if (!top.pending) return;
  const { parts, line, lines } = top.pending;
  top.pending = null;
  if (!top.skip && top.kind === '{' && top.key === 'uses') {
    entries.push({ line, lines, value: parts.join(' ') });
  }
}

function pushFlowContainer(flow, kind, skip, isJobsMap, asKey = false) {
  flow.stack.push({
    kind,
    state: kind === '{' ? 'key' : 'value',
    key: null,
    keyLine: null,
    plainKey: false,
    skip,
    isJobsMap,
    asKey,
    pending: null,
  });
}

function scanFlowLine(flow, text, start, line, entries) {
  let i = start;
  let noCloseExpr = false;

  if (flow.openQuote) {
    const oq = flow.openQuote;
    const res = advanceQuote(text, i, oq.state, true);
    oq.lines.push(line);
    if (!res.closed) return;
    flow.openQuote = null;
    i = res.end;
    const top = flow.stack[flow.stack.length - 1];
    if (oq.role === 'key') {
      top.key = oq.state.value;
      top.keyLine = oq.startLine;
      top.plainKey = false;
      top.state = 'colon';
    } else {
      const val = finishQuotedFlowValue(text, i, oq.state.value);
      i = val.end;
      if (!top.skip && top.kind === '{' && top.key === 'uses') {
        entries.push({ line: oq.startLine, lines: oq.lines, value: val.value });
      }
      top.state = 'after';
    }
  }

  while (i < text.length && flow.stack.length > 0) {
    while (i < text.length && isWs(text[i])) i++;
    if (i >= text.length || isCommentAt(text, i)) break;

    const ch = text[i];
    const top = flow.stack[flow.stack.length - 1];

    if (ch === '}' || ch === ']') {
      flushFlowPending(top, entries);
      const popped = flow.stack.pop();
      i++;
      if (flow.stack.length > 0) {
        const parent = flow.stack[flow.stack.length - 1];
        if (popped.asKey) {
          parent.key = '';
          parent.keyLine = null;
          parent.plainKey = false;
          parent.state = 'colon';
        } else {
          parent.state = 'after';
        }
      }
      continue;
    }

    if (ch === ',') {
      flushFlowPending(top, entries);
      top.state = top.kind === '{' ? 'key' : 'value';
      top.key = null;
      top.keyLine = null;
      top.plainKey = false;
      i++;
      continue;
    }

    if (top.state === 'plain_value') {
      const vStart = i;
      while (i < text.length && !isFlowEnd(text[i])) {
        if (!noCloseExpr && text.startsWith('${{', i)) {
          const close = text.indexOf('}}', i + 3);
          if (close >= 0) {
            i = close + 2;
            continue;
          }
          noCloseExpr = true;
        }
        if (isCommentAt(text, i)) break;
        i++;
      }
      const piece = text.slice(vStart, i).trim();
      if (piece) {
        top.pending.parts.push(piece);
        if (!top.pending.lines.includes(line)) top.pending.lines.push(line);
      }
      if (i < text.length && isFlowEnd(text[i])) {
        flushFlowPending(top, entries);
        top.state = 'after';
      }
      continue;
    }

    if (top.kind === '{' && top.state === 'key') {
      if (ch === '?' && (i + 1 >= text.length || isWs(text[i + 1]))) {
        i++;
        continue;
      }
      const propEnd = skipYamlNodePropsAt(text, i);
      if (propEnd > i) {
        i = propEnd;
        continue;
      }
      if (ch === '{' || ch === '[') {
        top.key = null;
        top.keyLine = null;
        pushFlowContainer(flow, ch, true, false, true);
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const q = readQuoted(text, i);
        i = q.end;
        if (!q.closed) {
          flow.openQuote = { role: 'key', state: q.state, startLine: line, lines: [line] };
          break;
        }
        top.key = q.value;
        top.keyLine = line;
        top.plainKey = false;
        top.state = 'colon';
        continue;
      }
      const kStart = i;
      while (i < text.length && !isFlowColon(text, i) && !isFlowChar(text[i])) {
        if (isCommentAt(text, i)) break;
        i++;
      }
      top.key = text.slice(kStart, i).trim();
      top.keyLine = line;
      top.plainKey = true;
      top.state = 'colon';
      continue;
    }

    if (top.kind === '{' && top.state === 'colon') {
      if (ch === ':' && (!top.plainKey || isFlowColon(text, i))) top.state = 'value';
      i++;
      continue;
    }

    if (top.state === 'value') {
      const propEnd = skipYamlNodePropsAt(text, i);
      if (propEnd > i) {
        i = propEnd;
        continue;
      }
      if (ch === '{' || ch === '[') {
        const childSkip = top.skip
          ? true
          : top.isJobsMap
            ? false
            : top.kind === '{' && SKIP_FLOW_KEYS.has(top.key);
        const childIsJobsMap = !childSkip && top.kind === '{' && top.key === 'jobs';
        pushFlowContainer(flow, ch, childSkip, childIsJobsMap);
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const q = readQuoted(text, i);
        i = q.end;
        const lines = top.keyLine && top.keyLine !== line ? [top.keyLine, line] : [line];
        if (!q.closed) {
          flow.openQuote = { role: 'value', state: q.state, startLine: line, lines };
          break;
        }
        const val = finishQuotedFlowValue(text, i, q.value);
        i = val.end;
        if (!top.skip && top.kind === '{' && top.key === 'uses') {
          entries.push({ line, lines, value: val.value });
        }
        top.state = 'after';
        continue;
      }
      const vStart = i;
      while (i < text.length && !isFlowEnd(text[i])) {
        if (!noCloseExpr && text.startsWith('${{', i)) {
          const close = text.indexOf('}}', i + 3);
          if (close >= 0) {
            i = close + 2;
            continue;
          }
          noCloseExpr = true;
        }
        if (isCommentAt(text, i)) break;
        i++;
      }
      const val = text.slice(vStart, i).trim();
      const lines = top.keyLine && top.keyLine !== line ? [top.keyLine, line] : [line];
      if (i < text.length && isFlowEnd(text[i])) {
        if (!top.skip && top.kind === '{' && top.key === 'uses') {
          entries.push({ line, lines, value: val });
        }
        top.state = 'after';
      } else if (val) {
        top.pending = { parts: [val], line, lines };
        top.state = 'plain_value';
      }
      continue;
    }

    i++;
  }
}

function extractUses(allLines, scripts) {
  const entries = [];
  const flow = { stack: [], openQuote: null };
  let inJobsBlock = false;
  let jobsIndent = 0;
  let jobsChildIndent = null;
  let jobsPendingFlow = false;
  let skipBlockIndent = null;
  let blockScalarIndent = null;
  let openBlockQuote = null;
  let pendingExplicitKey = null;

  for (let i = 0; i < allLines.length; i++) {
    const { line, text } = allLines[i];

    if (flow.stack.length > 0) {
      scanFlowLine(flow, text, 0, line, entries);
      continue;
    }

    if (openBlockQuote !== null) {
      const res = advanceQuote(text, 0, openBlockQuote, true);
      if (res.closed) openBlockQuote = null;
      continue;
    }

    const trimmedLine = text.trim();
    if (blockScalarIndent !== null) {
      if (!trimmedLine) continue;
      if (indent(text) > blockScalarIndent) continue;
      blockScalarIndent = null;
    }

    if (!trimmedLine || trimmedLine.startsWith('#')) continue;

    const curIndent = indent(text);
    if (skipBlockIndent !== null) {
      if (curIndent <= skipBlockIndent) skipBlockIndent = null;
      else continue;
    }
    if (pendingExplicitKey && curIndent < pendingExplicitKey.column) {
      pendingExplicitKey = null;
    }
    if (inJobsBlock && curIndent <= jobsIndent) {
      inJobsBlock = false;
      jobsChildIndent = null;
      jobsPendingFlow = false;
    }

    if (scripts.has(line)) continue;

    let parsed = parseBlockLine(text);
    if (!parsed) {
      if (pendingExplicitKey && curIndent <= pendingExplicitKey.column) {
        pendingExplicitKey = null;
      }
      continue;
    }

    if (parsed.kind === 'block_scalar') {
      pendingExplicitKey = null;
      jobsPendingFlow = false;
      blockScalarIndent = parsed.hasSeq ? parsed.lineIndent : parsed.column;
      continue;
    }

    if (parsed.kind === 'open_quote') {
      pendingExplicitKey = null;
      jobsPendingFlow = false;
      openBlockQuote = parsed.quoteState;
      continue;
    }

    if (parsed.kind === 'explicit_key') {
      if (inJobsBlock && jobsChildIndent === null) {
        jobsChildIndent = curIndent;
        jobsPendingFlow = false;
      }
      pendingExplicitKey = {
        key: parsed.key,
        column: parsed.column,
        lineIndent: parsed.lineIndent,
        hasSeq: parsed.hasSeq,
        line,
      };
      continue;
    }

    let extraLines = null;
    if (parsed.kind === 'explicit_value') {
      if (!pendingExplicitKey || parsed.column !== pendingExplicitKey.column) {
        pendingExplicitKey = null;
        continue;
      }
      extraLines = [pendingExplicitKey.line];
      parsed = {
        kind: 'key',
        lineIndent: pendingExplicitKey.lineIndent,
        column: parsed.column,
        hasSeq: pendingExplicitKey.hasSeq,
        key: pendingExplicitKey.key,
        restStart: parsed.restStart,
      };
      pendingExplicitKey = null;
    } else {
      pendingExplicitKey = null;
    }

    if (parsed.kind === 'flow') {
      const isJobsFlow = jobsPendingFlow && !parsed.hasSeq && text[parsed.flowPos] === '{';
      if (isJobsFlow) {
        inJobsBlock = false;
        jobsChildIndent = null;
        jobsPendingFlow = false;
      }
      pushFlowContainer(flow, text[parsed.flowPos], Boolean(parsed.skip), isJobsFlow);
      scanFlowLine(flow, text, parsed.flowPos + 1, line, entries);
      continue;
    }

    if (inJobsBlock && jobsChildIndent === null) {
      jobsChildIndent = curIndent;
      jobsPendingFlow = false;
    }

    const isJobEntry = inJobsBlock && !parsed.hasSeq && parsed.lineIndent === jobsChildIndent;

    const valueStart = skipYamlNodePropsAt(text, parsed.restStart);
    if (valueStart < text.length && (text[valueStart] === '{' || text[valueStart] === '[')) {
      const isJobsMap =
        !inJobsBlock && parsed.lineIndent === 0 && !parsed.hasSeq && parsed.key === 'jobs';
      const initialSkip = !isJobEntry && SKIP_FLOW_KEYS.has(parsed.key);
      pushFlowContainer(flow, text[valueStart], initialSkip, isJobsMap);
      scanFlowLine(flow, text, valueStart + 1, line, entries);
      continue;
    }

    const body = text.slice(valueStart);
    const trimmed = body.trim();
    const isEmptyRest = !trimmed || trimmed.startsWith('#');

    if (parsed.key === 'jobs' && !parsed.hasSeq && parsed.lineIndent === 0 && isEmptyRest) {
      inJobsBlock = true;
      jobsIndent = parsed.lineIndent;
      jobsChildIndent = null;
      jobsPendingFlow = true;
      continue;
    }

    if (!isJobEntry && SKIP_FLOW_KEYS.has(parsed.key) && isEmptyRest) {
      skipBlockIndent = parsed.column;
      continue;
    }

    if (parsed.key !== 'uses') {
      if (isBlockScalarHeader(body)) {
        blockScalarIndent = parsed.column;
      } else if (body[0] === "'" || body[0] === '"') {
        const q = readQuoted(body, 0);
        if (!q.closed) openBlockQuote = q.state;
      } else if (!isEmptyRest) {
        blockScalarIndent = parsed.column;
      }
      continue;
    }

    const baseTouched = extraLines ? [...extraLines, line] : [line];
    const isBlockScalar = isBlockScalarHeader(body);
    if (isBlockScalar || isEmptyRest) {
      const parts = [];
      const touched = [...baseTouched];
      let valueLine = null;
      let handledQuoted = false;
      let lastConsumedIdx = i;
      for (let j = i + 1; j < allLines.length; j++) {
        if (!isBlockScalar && scripts.has(allLines[j].line)) break;
        const nextText = allLines[j].text;
        const nextTrimmed = nextText.trim();
        if (!nextTrimmed) continue;
        if (indent(nextText) <= parsed.column) break;
        if (!isBlockScalar && nextTrimmed.startsWith('#')) {
          if (parts.length) break;
          continue;
        }
        if (!isBlockScalar && !parts.length && YAML_MAPPING_OR_SEQ.test(nextText)) break;
        if (!isBlockScalar && !parts.length) {
          const firstBody = stripYamlNodeProps(nextText);
          if (firstBody[0] === "'" || firstBody[0] === '"') {
            const qRes = readMultilineQuoted(
              allLines,
              j,
              firstBody,
              allLines[j].line,
              [...baseTouched, allLines[j].line]
            );
            entries.push(qRes.entry);
            i = qRes.endIdx;
            handledQuoted = true;
            break;
          }
        }
        valueLine ??= allLines[j].line;
        touched.push(allLines[j].line);
        parts.push(nextTrimmed);
        lastConsumedIdx = j;
      }
      if (!handledQuoted) {
        if (lastConsumedIdx > i) i = lastConsumedIdx;
        if (parts.length) {
          const raw = parts.join(' ');
          const value = isBlockScalar ? raw : parseBlockScalar(raw);
          entries.push({ line: valueLine, lines: touched, value });
        }
      }
    } else if (body[0] === "'" || body[0] === '"') {
      const qRes = readMultilineQuoted(allLines, i, body, line, baseTouched);
      entries.push(qRes.entry);
      i = qRes.endIdx;
    } else {
      entries.push({ line, lines: baseTouched, value: parseBlockScalar(trimmed) });
    }
  }

  for (const frame of flow.stack) flushFlowPending(frame, entries);
  return entries;
}

/** Line numbers (1-based) inside `run:` scripts, where `${{ }}` lands in a shell. */
export function runLines(content) {
  const lines = content.split('\n').map(stripCr);
  const inside = new Set();
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)(-\s+)?run:\s*(.*)$/);
    if (!match) continue;
    const column = match[1].length + (match[2]?.length ?? 0);
    const body = stripYamlNodeProps(match[3]);
    const isBlock = isBlockScalarHeader(body);
    const rest = isBlock ? '' : stripInlineComment(body).trim();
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
    const allLines = content.split('\n').map((text, i) => ({ line: i + 1, text: stripCr(text) }));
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
