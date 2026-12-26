import { addedLines, matcher } from './core.mjs';

export const isWorkflow = matcher(['.github/workflows/*.yml', '.github/workflows/*.yaml']);
const isAction = matcher(['**/action.yml', '**/action.yaml']);

/** Files `checkWorkflows` reads in full: workflows, and actions, whose steps run in a caller's job. */
export const isWorkflowOrAction = file => isWorkflow(file) || isAction(file);

// Fields of github.event that cannot carry shell syntax; every other event field is untrusted.
const SAFE_FIELDS = new Set(
  'number id node_id sha action state merged draft created deleted forced size login url html_url created_at updated_at run_id run_number run_attempt workflow_id conclusion status'.split(
    ' '
  )
);
const SAFE_ROOTS = /^(repository|inputs|installation|organization|enterprise)\b/;
const EXPRESSION = /\$\{\{((?:(?!\}\}).)*)\}\}/g;
export const PR_HEAD_REF =
  /\b(ref|repository)\s*:\s*\$\{\{.*(pull_request\.head\.(sha|ref|repo)|github\.head_ref|merge_commit_sha|workflow_run\.head_(sha|branch|repository|commit))|refs\/pull\/|\bpull\/[^/\n]{1,80}\/(?:head|merge)\b|\bgh\s+pr\s+checkout\b/;
const PRIVILEGED = /\b(pull_request_target|workflow_run)\b/;
// A comment on a fork's pull request runs the base workflow with its secrets and write token.
const COMMENT_TRIGGER = /\bissue_comment\b/;
const COMMENT_HEAD_REF =
  /\brefs\/pull\/|\bpull\/[^/\n]{1,80}\/(?:head|merge)\b|\bgh\s+pr\s+checkout\b/;
// The comment event has no head ref, so such workflows usually look it up in an earlier step.
const COMPUTED_REF =
  /^\s*(?:-\s+)?(?:ref|repository)\s*:\s*['"]?\$\{\{[^}]*\b(?:steps|needs)\.[\w-]+\.outputs\b/;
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

const USES = /\buses:\s*['"]?([\w.-]+)\/[\w./-]+@([\w.-]+)/;
const indent = line => line.match(/^\s*/)[0].length;

/** Line numbers (1-based) inside `run:` scripts, where `${{ }}` lands in a shell. */
export function runLines(content) {
  const lines = content.split('\n');
  const inside = new Set();
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)(-\s+)?run:\s*(.*)$/);
    if (!match) continue;
    const column = match[1].length + (match[2]?.length ?? 0);
    // Block scalars and multi-line plain or quoted scalars both continue on deeper lines.
    if (!BLOCK_SCALAR.test(match[3])) inside.add(i + 1);
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() && indent(lines[j]) <= column) break;
      inside.add(j + 1);
    }
  }
  return inside;
}

const isWs = ch => ch === ' ' || ch === '\t';
const isFlow = ch => ch === ',' || ch === '[' || ch === ']' || ch === '{' || ch === '}';
const skipWs = (str, pos, limit = str.length) => {
  while (pos < limit && isWs(str[pos])) pos++;
  return pos;
};

/** Skips leading whitespace and YAML node properties (`&anchor`, `!tag`, `!!tag`, `!<verbatim>`). */
function skipYamlProperties(str, pos = 0, limit = str.length) {
  while (pos < limit) {
    pos = skipWs(str, pos, limit);
    if (pos >= limit) break;
    const ch = str[pos];
    if (ch === '&') {
      let end = pos + 1;
      while (end < limit && !isWs(str[end]) && !isFlow(str[end])) end++;
      if (end === pos + 1) break;
      pos = end;
      continue;
    }
    if (ch === '!') {
      if (pos + 1 < limit && str[pos + 1] === '<') {
        let end = pos + 2;
        while (end < limit) {
          const c = str[end];
          if (c === '>') break;
          if (isWs(c) || c === '<' || c === '{' || c === '}' || c === '"' || c === "'") return pos;
          end++;
        }
        if (end >= limit || str[end] !== '>') return pos;
        pos = end + 1;
        continue;
      }
      let end = pos + 1;
      while (end < limit && !isWs(str[end]) && !isFlow(str[end])) end++;
      pos = end;
      continue;
    }
    break;
  }
  return skipWs(str, pos, limit);
}

const SIMPLE_ESCAPES = {
  0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\x0b', f: '\f', r: '\r',
  e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\u0085', _: '\u00a0', L: '\u2028', P: '\u2029',
};

function readHex(str, pos, count) {
  if (pos + count > str.length) return -1;
  let val = 0;
  for (let i = 0; i < count; i++) {
    const c = str.charCodeAt(pos + i);
    const d = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
    if (d < 0) return -1;
    val = val * 16 + d;
  }
  return val;
}

/** Counts consecutive line breaks starting at `raw[i] === '\n'` and returns `{ nextIndex, text }`. */
function foldLineBreak(raw, i) {
  let breaks = 1;
  while (i + 1 < raw.length) {
    if (isWs(raw[i + 1])) i++;
    else if (raw[i + 1] === '\n') {
      breaks++;
      i++;
    } else break;
  }
  return { nextIndex: i, text: breaks === 1 ? ' ' : '\n'.repeat(breaks - 1) };
}

/** Decodes YAML double-quoted escapes (`\xHH`, `\uHHHH`, `\UHHHHHHHH`, line continuations) and folds line breaks. */
function decodeDoubleQuoted(raw) {
  let out = '';
  let pendingWs = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\') {
      if (pendingWs) {
        out += pendingWs;
        pendingWs = '';
      }
      if (i + 1 >= raw.length) return null;
      const next = raw[++i];
      if (next === '\n') {
        while (i + 1 < raw.length && isWs(raw[i + 1])) i++;
        continue;
      }
      if (Object.hasOwn(SIMPLE_ESCAPES, next)) {
        out += SIMPLE_ESCAPES[next];
      } else if (next === 'x' || next === 'u' || next === 'U') {
        const digits = next === 'x' ? 2 : next === 'u' ? 4 : 8;
        const cp = readHex(raw, i + 1, digits);
        if (cp < 0 || cp > 0x10ffff) return null;
        out += String.fromCodePoint(cp);
        i += digits;
      } else {
        return null;
      }
      continue;
    }
    if (ch === '\n') {
      pendingWs = '';
      const folded = foldLineBreak(raw, i);
      out += folded.text;
      i = folded.nextIndex;
      continue;
    }
    if (isWs(ch)) {
      pendingWs += ch;
    } else {
      if (pendingWs) {
        out += pendingWs;
        pendingWs = '';
      }
      out += ch;
    }
  }
  return out + pendingWs;
}

/** Decodes YAML single-quoted `''` escapes and folds multiline breaks. */
function decodeSingleQuoted(raw) {
  if (!raw.includes('\n')) return raw.replace(/''/g, "'");
  let out = '';
  let pendingWs = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && raw[i + 1] === "'") {
      if (pendingWs) {
        out += pendingWs;
        pendingWs = '';
      }
      out += "'";
      i++;
      continue;
    }
    if (ch === '\n') {
      pendingWs = '';
      const folded = foldLineBreak(raw, i);
      out += folded.text;
      i = folded.nextIndex;
      continue;
    }
    if (isWs(ch)) {
      pendingWs += ch;
    } else {
      if (pendingWs) {
        out += pendingWs;
        pendingWs = '';
      }
      out += ch;
    }
  }
  return out + pendingWs;
}

function scanQuotedOnLine(str, pos, quote, limit = str.length) {
  if (quote === "'") {
    for (let i = pos; i < limit; i++) {
      if (str[i] !== "'") continue;
      if (i + 1 < limit && str[i + 1] === "'") {
        i++;
        continue;
      }
      return i;
    }
    return -1;
  }
  for (let i = pos; i < limit; i++) {
    if (str[i] === '\\') {
      i++;
      continue;
    }
    if (str[i] === '"') return i;
  }
  return -1;
}

/** Parses a single-line YAML scalar (plain, single- or double-quoted), stripping properties and `#` comments. */
function parseYamlScalar(raw) {
  if (!raw) return '';
  const start = skipYamlProperties(raw, 0);
  if (start >= raw.length || raw[start] === '#') return '';
  const quote = raw[start];
  if (quote === "'" || quote === '"') {
    const close = scanQuotedOnLine(raw, start + 1, quote);
    if (close < 0) return null;
    const rest = skipWs(raw, close + 1);
    if (rest < raw.length && raw[rest] !== '#') return null;
    const body = raw.slice(start + 1, close);
    return quote === "'" ? decodeSingleQuoted(body) : decodeDoubleQuoted(body);
  }
  for (let i = start; i < raw.length; i++) {
    if (raw[i] === '#' && (i === start || isWs(raw[i - 1]))) {
      return raw.slice(start, i).trimEnd();
    }
  }
  return raw.slice(start).trimEnd();
}

/** Parses a block-mapping `key: value` line starting at `startCol` (plain or quoted key). */
function parseBlockMappingEntry(line, startCol) {
  const pos = skipYamlProperties(line, startCol);
  if (pos >= line.length || line[pos] === '#') return null;
  const ch = line[pos];
  if (ch === "'" || ch === '"') {
    const close = scanQuotedOnLine(line, pos + 1, ch);
    if (close < 0) return null;
    const after = skipWs(line, close + 1);
    if (line[after] !== ':') return null;
    const body = line.slice(pos + 1, close);
    const key = ch === "'" ? decodeSingleQuoted(body) : decodeDoubleQuoted(body);
    if (key === null) return null;
    return { key, valueStart: skipWs(line, after + 1) };
  }
  if (isFlow(ch) || ch === '|' || ch === '>' || ch === '*') return null;
  if ((ch === '-' || ch === '?') && (pos + 1 === line.length || isWs(line[pos + 1]))) return null;
  for (let i = pos; i < line.length; i++) {
    if (line[i] === '#' && i > pos && isWs(line[i - 1])) return null;
    if (line[i] === ':' && (i + 1 === line.length || isWs(line[i + 1]))) {
      return { key: line.slice(pos, i).trimEnd(), valueStart: skipWs(line, i + 1) };
    }
  }
  return null;
}

/** Advances across a flow collection (`{...}` or `[...]`), tracking quotes and `#` comments in O(N). */
function scanFlowCollection(lines, startLine, startPos) {
  let depth = 0;
  let quote = null;
  for (let li = startLine; li < lines.length; li++) {
    const line = lines[li];
    const from = li === startLine ? startPos : 0;
    for (let j = from; j < line.length; j++) {
      const ch = line[j];
      if (quote === "'") {
        if (ch === "'") {
          if (line[j + 1] === "'") j++;
          else quote = null;
        }
        continue;
      }
      if (quote === '"') {
        if (ch === '\\') {
          j++;
          continue;
        }
        if (ch === '"') quote = null;
        continue;
      }
      if (ch === '#' && (j === 0 || isWs(line[j - 1]))) break;
      if (ch === '{' || ch === '[') {
        depth++;
      } else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) return { endLine: li, endPos: j + 1, closed: true };
      } else if (ch === "'" || ch === '"') {
        const prev = j > 0 ? line[j - 1] : ' ';
        if (isWs(prev) || isFlow(prev) || prev === ':') quote = ch;
      }
    }
  }
  return { endLine: lines.length - 1, endPos: lines[lines.length - 1].length, closed: false };
}

/** Consumes a YAML block scalar (`|` / `>`) and optionally collects its text lines. */
function scanBlockScalar(lines, startLine, parentCol, headerRest, collect) {
  const explicitMatch = headerRest.match(/^[|>][+-]?([1-9])/);
  let minCol = explicitMatch ? parentCol + Number(explicitMatch[1]) : null;
  let endLine = startLine;
  let firstContentLine = null;
  const collected = collect ? [] : null;
  for (let j = startLine + 1; j < lines.length; j++) {
    const line = lines[j];
    const trimmed = line.trim();
    if (!trimmed) {
      endLine = j;
      continue;
    }
    const col = indent(line);
    if (minCol === null) {
      if (col <= parentCol) break;
      minCol = col;
    } else if (col < minCol) {
      break;
    }
    endLine = j;
    if (firstContentLine === null) firstContentLine = j + 1;
    if (collected) collected.push(line.slice(minCol));
  }
  const value = collected ? collected.join(headerRest[0] === '>' ? ' ' : '\n').trim() : null;
  return { value, firstContentLine, endLine };
}

/** Consumes a single- or multi-line quoted scalar starting at `(startLine, startPos)`. */
function readQuotedScalar(lines, startLine, startPos, collect) {
  const quote = lines[startLine][startPos];
  const firstClose = scanQuotedOnLine(lines[startLine], startPos + 1, quote);
  if (firstClose >= 0) {
    const rest = skipWs(lines[startLine], firstClose + 1);
    if (rest < lines[startLine].length && lines[startLine][rest] !== '#') {
      return { value: null, endLine: startLine };
    }
    if (!collect) return { value: null, endLine: startLine };
    const body = lines[startLine].slice(startPos + 1, firstClose);
    return { value: quote === "'" ? decodeSingleQuoted(body) : decodeDoubleQuoted(body), endLine: startLine };
  }
  const parts = collect ? [lines[startLine].slice(startPos + 1)] : null;
  for (let j = startLine + 1; j < lines.length; j++) {
    const close = scanQuotedOnLine(lines[j], 0, quote);
    if (close < 0) {
      if (parts) parts.push(lines[j]);
      continue;
    }
    const rest = skipWs(lines[j], close + 1);
    if (rest < lines[j].length && lines[j][rest] !== '#') return { value: null, endLine: j };
    if (!parts) return { value: null, endLine: j };
    parts.push(lines[j].slice(0, close));
    const body = parts.join('\n');
    return { value: quote === "'" ? decodeSingleQuoted(body) : decodeDoubleQuoted(body), endLine: j };
  }
  return { value: null, endLine: lines.length - 1 };
}

function consumePlainContinuation(lines, startLine, parentCol) {
  let endLine = startLine;
  for (let j = startLine + 1; j < lines.length; j++) {
    const trimmed = lines[j].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) break;
    if (indent(lines[j]) <= parentCol) break;
    endLine = j;
  }
  return endLine;
}

/** Advances past a multiline YAML value (block scalar, quoted scalar, flow collection, or plain scalar). */
function consumeYamlValue(lines, startLine, parentCol, valueStart) {
  const line = lines[startLine];
  const vPos = skipYamlProperties(line, valueStart);
  if (vPos >= line.length || line[vPos] === '#') {
    for (let j = startLine + 1; j < lines.length; j++) {
      const next = lines[j];
      const trimmed = next.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const nextCol = indent(next);
      if (nextCol <= parentCol) return j - 1;
      if (
        (next[nextCol] === '-' || next[nextCol] === '?') &&
        (nextCol + 1 === next.length || isWs(next[nextCol + 1]))
      ) {
        return j - 1;
      }
      if (parseBlockMappingEntry(next, nextCol)) return j - 1;
      const nextPos = skipYamlProperties(next, nextCol);
      if (nextPos >= next.length || next[nextPos] === '#') continue;
      const ch = next[nextPos];
      if (
        ch === '{' ||
        ch === '[' ||
        ch === '"' ||
        ch === "'" ||
        ch === '|' ||
        ch === '>' ||
        (ch === ':' && (nextPos + 1 === next.length || isWs(next[nextPos + 1])))
      ) {
        return j - 1;
      }
      return consumePlainContinuation(lines, j, parentCol);
    }
    return lines.length - 1;
  }
  const ch = line[vPos];
  if (BLOCK_SCALAR.test(line.slice(vPos))) {
    return scanBlockScalar(lines, startLine, parentCol, line.slice(vPos), false).endLine;
  }
  if (ch === '"' || ch === "'") return readQuotedScalar(lines, startLine, vPos, false).endLine;
  if (ch === '{' || ch === '[') return scanFlowCollection(lines, startLine, vPos).endLine;
  return consumePlainContinuation(lines, startLine, parentCol);
}

/** Reads a scalar value for `uses:` or `secrets:` (inline, multiline plain/quoted, or block scalar). */
function readJobScalar(lines, startLine, parentCol, valueStart) {
  const line = lines[startLine];
  const vPos = skipYamlProperties(line, valueStart);
  if (vPos >= line.length || line[vPos] === '#') {
    for (let j = startLine + 1; j < lines.length; j++) {
      const child = lines[j];
      const trimmed = child.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const childCol = indent(child);
      if (childCol <= parentCol) return { value: '', line: startLine + 1, endLine: startLine };
      const cPos = skipYamlProperties(child, childCol);
      if (child[cPos] === '{' || child[cPos] === '[') {
        return { value: null, line: j + 1, endLine: scanFlowCollection(lines, j, cPos).endLine };
      }
      if (
        parseBlockMappingEntry(child, childCol) ||
        (child[childCol] === '-' && (childCol + 1 === child.length || isWs(child[childCol + 1])))
      ) {
        return { value: null, line: startLine + 1, endLine: startLine };
      }
      if (cPos < child.length && (child[cPos] === '"' || child[cPos] === "'")) {
        const quoted = readQuotedScalar(lines, j, cPos, true);
        return { value: quoted.value, line: j + 1, endLine: quoted.endLine };
      }
      let combined = parseYamlScalar(child.slice(childCol));
      let lastLine = j;
      for (let k = j + 1; k < lines.length; k++) {
        const cont = lines[k];
        const ct = cont.trim();
        if (!ct || ct.startsWith('#')) continue;
        const contCol = indent(cont);
        if (contCol <= parentCol) break;
        if (parseBlockMappingEntry(cont, contCol)) return { value: null, line: startLine + 1, endLine: startLine };
        const part = parseYamlScalar(cont.slice(contCol));
        if (part) combined = combined ? `${combined} ${part}` : part;
        lastLine = k;
      }
      return { value: combined, line: j + 1, endLine: lastLine };
    }
    return { value: '', line: startLine + 1, endLine: startLine };
  }
  const rest = line.slice(vPos);
  if (BLOCK_SCALAR.test(rest)) {
    const block = scanBlockScalar(lines, startLine, parentCol, rest, true);
    return { value: block.value, line: block.firstContentLine ?? startLine + 1, endLine: block.endLine };
  }
  const ch = line[vPos];
  if (ch === '{' || ch === '[') {
    return { value: null, line: startLine + 1, endLine: scanFlowCollection(lines, startLine, vPos).endLine };
  }
  if (ch === '"' || ch === "'") {
    const quoted = readQuotedScalar(lines, startLine, vPos, true);
    return { value: quoted.value, line: quoted.endLine + 1, endLine: quoted.endLine };
  }
  let combined = parseYamlScalar(line.slice(valueStart));
  let lastLine = startLine;
  for (let k = startLine + 1; k < lines.length; k++) {
    const cont = lines[k];
    const ct = cont.trim();
    if (!ct || ct.startsWith('#')) continue;
    const contCol = indent(cont);
    if (contCol <= parentCol) break;
    if (parseBlockMappingEntry(cont, contCol)) break;
    const part = parseYamlScalar(cont.slice(contCol));
    if (part) combined = combined ? `${combined} ${part}` : part;
    lastLine = k;
  }
  return { value: combined, line: startLine + 1, endLine: lastLine };
}

/** Parses top-level entries of a YAML flow map `{ k: v, ... }` in a single O(N) forward pass. */
function parseFlowMapEntries(lines, span, onEntry) {
  let li = span.startLine;
  let pos = span.startPos + 1;
  const endLine = span.endLine;
  const endLimit = span.closed ? span.endPos - 1 : span.endPos;
  const lineLimit = idx => (idx === endLine ? endLimit : lines[idx].length);
  const atEnd = () => li > endLine || (li === endLine && pos >= endLimit);

  const skipSpace = () => {
    while (!atEnd()) {
      const line = lines[li];
      const limit = lineLimit(li);
      pos = skipWs(line, pos, limit);
      if (pos < limit && line[pos] === '#' && (pos === 0 || isWs(line[pos - 1]))) pos = limit;
      if (pos >= limit) {
        li++;
        pos = 0;
      } else {
        break;
      }
    }
  };

  const skipProps = () => {
    while (!atEnd()) {
      skipSpace();
      if (atEnd()) break;
      const limit = lineLimit(li);
      const next = skipYamlProperties(lines[li], pos, limit);
      if (next === pos) break;
      pos = next;
    }
  };

  const readQuoted = () => {
    const quote = lines[li][pos++];
    const parts = [];
    while (!atEnd()) {
      const limit = lineLimit(li);
      const close = scanQuotedOnLine(lines[li], pos, quote, limit);
      if (close >= 0) {
        parts.push(lines[li].slice(pos, close));
        pos = close + 1;
        const body = parts.join('\n');
        return quote === "'" ? decodeSingleQuoted(body) : decodeDoubleQuoted(body);
      }
      parts.push(lines[li].slice(pos, limit));
      li++;
      pos = 0;
    }
    return null;
  };

  const readPlain = stopOnColon => {
    const parts = [];
    while (!atEnd()) {
      const line = lines[li];
      const limit = lineLimit(li);
      let end = pos;
      let stopped = false;
      while (end < limit) {
        const c = line[end];
        if (isFlow(c)) {
          stopped = true;
          break;
        }
        if (c === '#' && (end === 0 || isWs(line[end - 1]))) {
          stopped = true;
          break;
        }
        if (stopOnColon && c === ':' && (end + 1 >= limit || isWs(line[end + 1]) || isFlow(line[end + 1]))) {
          stopped = true;
          break;
        }
        end++;
      }
      const chunk = line.slice(pos, end).trim();
      if (chunk) parts.push(chunk);
      pos = end;
      if (stopped) break;
      li++;
      pos = 0;
      skipSpace();
      if (atEnd() || isFlow(lines[li][pos])) break;
    }
    return parts.join(' ');
  };

  const skipToCommaOrEnd = () => {
    let depth = 0;
    while (!atEnd()) {
      const line = lines[li];
      const limit = lineLimit(li);
      while (pos < limit) {
        const c = line[pos];
        if (c === '#' && (pos === 0 || isWs(line[pos - 1]))) {
          pos = limit;
          break;
        }
        if (c === "'" || c === '"') {
          const prev = pos > 0 ? line[pos - 1] : ' ';
          if (isWs(prev) || isFlow(prev) || prev === ':') {
            readQuoted();
            break;
          }
        }
        if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') {
          if (depth > 0) depth--;
        } else if (c === ',' && depth === 0) {
          pos++;
          return;
        }
        pos++;
      }
      if (!atEnd() && pos >= lineLimit(li)) {
        li++;
        pos = 0;
      }
    }
  };

  while (!atEnd()) {
    skipSpace();
    if (atEnd()) break;
    if (lines[li][pos] === ',') {
      pos++;
      continue;
    }
    const prevLi = li;
    const prevPos = pos;
    skipProps();
    if (atEnd()) break;
    const keyLine = li + 1;
    const kc = lines[li][pos];
    let key = null;
    if (kc === "'" || kc === '"') {
      key = readQuoted();
    } else if (kc === '{' || kc === '[') {
      const nested = scanFlowCollection(lines, li, pos);
      li = nested.endLine;
      pos = nested.endPos;
    } else if (!isFlow(kc)) {
      key = readPlain(true);
    }
    skipSpace();
    if (atEnd() || lines[li][pos] !== ':') {
      skipToCommaOrEnd();
      if (li === prevLi && pos === prevPos) pos++;
      continue;
    }
    pos++;
    skipProps();
    const valLine = li + 1;
    let val = '';
    let nestedMap = null;
    if (!atEnd()) {
      const vc = lines[li][pos];
      if (vc === '{' || vc === '[') {
        const nested = scanFlowCollection(lines, li, pos);
        if (vc === '{') nestedMap = { startLine: li, startPos: pos, ...nested };
        li = nested.endLine;
        pos = nested.endPos;
        val = null;
      } else if (vc === "'" || vc === '"') {
        val = readQuoted();
        skipSpace();
        if (!atEnd() && lines[li][pos] !== ',') {
          val = null;
          skipToCommaOrEnd();
        }
      } else if (vc !== ',') {
        val = readPlain(false);
      }
    }
    if (key !== null) onEntry(key, val, keyLine, valLine, nestedMap);
    skipSpace();
    if (!atEnd() && lines[li][pos] === ',') pos++;
    else if (!atEnd()) skipToCommaOrEnd();
    if (li === prevLi && pos === prevPos) pos++;
  }
}

function applyFlowJobBody(lines, span, job) {
  parseFlowMapEntries(lines, span, (key, val, keyLine, valLine) => {
    if (key === 'runs-on') job.runsOn = keyLine;
    else if (key === 'timeout-minutes') job.timeout = true;
    else if (key === 'uses' && val) job.uses = val;
    else if (key === 'secrets' && val === 'inherit') job.secretsInherit = valLine;
  });
}

function parseFlowJobsMap(lines, span, result) {
  parseFlowMapEntries(lines, span, (name, _val, keyLine, _vl, body) => {
    const job = makeJob(name, keyLine);
    if (body) applyFlowJobBody(lines, body, job);
    result.push(job);
  });
}

function makeJob(name, line) {
  return { name, line, runsOn: null, timeout: false, uses: null, secretsInherit: null };
}

/** Jobs as `{ name, line, runsOn, timeout, uses, secretsInherit }`, read in a single O(N) pass. */
export function jobs(content) {
  const lines = content.split(/\r?\n/);
  const result = [];
  let inJobs = false;
  let sawRootKey = false;
  let current = null;
  let jobIndent = null;
  let childIndent = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const col = indent(line);

    if (!inJobs) {
      if (col === 0 && (trimmed === '...' || /^\.\.\.[ \t]/.test(line))) continue;
      if (!sawRootKey && col === 0 && line[0] === '%') continue;
      let startCol = col;
      if (col === 0 && (trimmed === '---' || /^---[ \t]/.test(line))) {
        startCol = skipWs(line, 3);
        if (startCol >= line.length || line[startCol] === '#') continue;
      }
      if (!sawRootKey) {
        const rootPos = skipYamlProperties(line, startCol);
        if (rootPos >= line.length || line[rootPos] === '#') continue;
        if (line[rootPos] === '{') {
          const span = scanFlowCollection(lines, i, rootPos);
          parseFlowMapEntries(lines, { startLine: i, startPos: rootPos, ...span }, (key, _val, _kl, _vl, nestedMap) => {
            if (key === 'jobs' && nestedMap) parseFlowJobsMap(lines, nestedMap, result);
          });
          break;
        }
        sawRootKey = true;
      }
      let p = startCol;
      let lastDashCol = -1;
      while (line[p] === '-' && (p + 1 === line.length || isWs(line[p + 1]))) {
        lastDashCol = p;
        p = skipWs(line, p + 1);
      }
      const entry = parseBlockMappingEntry(line, p);
      if (col === 0 && entry && entry.key === 'jobs') {
        const vPos = skipYamlProperties(line, entry.valueStart);
        if (vPos >= line.length || line[vPos] === '#') {
          inJobs = true;
          continue;
        }
        if (line[vPos] === '{') {
          const span = scanFlowCollection(lines, i, vPos);
          parseFlowJobsMap(lines, { startLine: i, startPos: vPos, ...span }, result);
          break;
        }
        i = consumeYamlValue(lines, i, 0, entry.valueStart);
        continue;
      }
      i = entry
        ? consumeYamlValue(lines, i, p, entry.valueStart)
        : consumeYamlValue(lines, i, lastDashCol >= 0 ? lastDashCol : col > 0 ? col - 1 : 0, p);
      continue;
    }

    if (col === 0) break;
    if (jobIndent === null) {
      const vPos = skipYamlProperties(line, col);
      if (vPos >= line.length || line[vPos] === '#') continue;
      if (line[vPos] === '{') {
        const span = scanFlowCollection(lines, i, vPos);
        parseFlowJobsMap(lines, { startLine: i, startPos: vPos, ...span }, result);
        break;
      }
      jobIndent = col;
    }
    if (col < jobIndent) break;

    if (col === jobIndent) {
      const entry = parseBlockMappingEntry(line, col);
      if (!entry) {
        i = consumeYamlValue(lines, i, col, col);
        continue;
      }
      current = makeJob(entry.key, i + 1);
      childIndent = null;
      result.push(current);
      const valPos = skipYamlProperties(line, entry.valueStart);
      if (valPos < line.length && line[valPos] === '{') {
        const span = scanFlowCollection(lines, i, valPos);
        applyFlowJobBody(lines, { startLine: i, startPos: valPos, ...span }, current);
        i = span.endLine;
        current = null;
      } else if (valPos < line.length && line[valPos] !== '#') {
        i = consumeYamlValue(lines, i, col, entry.valueStart);
        current = null;
      }
      continue;
    }

    if (!current) continue;
    if (childIndent === null) {
      const vPos = skipYamlProperties(line, col);
      if (vPos >= line.length || line[vPos] === '#') continue;
      if (line[vPos] === '{') {
        const span = scanFlowCollection(lines, i, vPos);
        applyFlowJobBody(lines, { startLine: i, startPos: vPos, ...span }, current);
        i = span.endLine;
        current = null;
        continue;
      }
      childIndent = col;
    }
    if (col === childIndent) {
      const entry = parseBlockMappingEntry(line, col);
      if (!entry) {
        i = consumeYamlValue(lines, i, col, col);
        continue;
      }
      if (entry.key === 'runs-on') {
        current.runsOn = i + 1;
        i = consumeYamlValue(lines, i, col, entry.valueStart);
      } else if (entry.key === 'timeout-minutes') {
        current.timeout = true;
        i = consumeYamlValue(lines, i, col, entry.valueStart);
      } else if (entry.key === 'uses' || entry.key === 'secrets') {
        const parsed = readJobScalar(lines, i, col, entry.valueStart);
        i = parsed.endLine;
        if (entry.key === 'uses' && parsed.value) current.uses = parsed.value;
        else if (entry.key === 'secrets' && parsed.value === 'inherit') current.secretsInherit = parsed.line;
      } else {
        i = consumeYamlValue(lines, i, col, entry.valueStart);
      }
      continue;
    }

    let p = col;
    let lastDashCol = -1;
    while (line[p] === '-' && (p + 1 === line.length || isWs(line[p + 1]))) {
      lastDashCol = p;
      p = skipWs(line, p + 1);
    }
    const entry = parseBlockMappingEntry(line, p);
    i = entry
      ? consumeYamlValue(lines, i, p, entry.valueStart)
      : consumeYamlValue(lines, i, lastDashCol >= 0 ? lastDashCol : col > 0 ? col - 1 : 0, p);
  }
  return result;
}

function finding(id, severity, file, line, params = {}) {
  return { id, severity, params, file, line };
}

/** How a line brings pull request code into a job that may hold a write token, or null. */
function headCheckout(text, { action, privileged, commented }) {
  if ((privileged || action) && PR_HEAD_REF.test(text)) {
    // An action does not name its triggers, so a maintainer has to check who calls it.
    return action ? { severity: 'maintainer', via: 'action' } : { severity: 'blocking' };
  }
  if (!commented) return null;
  // `pull_request` fields are empty on a comment: only another trigger of the file can use them.
  const otherTrigger =
    /\bpull_request\.number\b/.test(text) && !/\bissue\.number\b/.test(text);
  if (COMMENT_HEAD_REF.test(text) && !otherTrigger) return { severity: 'blocking' };
  return COMPUTED_REF.test(text) ? { severity: 'maintainer', via: 'computed' } : null;
}

/** Risky workflow and action changes; `workflows` holds each changed file's content at the head. */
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
    const context = {
      action: !isWorkflow(file),
      privileged: PRIVILEGED.test(content),
      commented: COMMENT_TRIGGER.test(content),
    };
    // A newly privileged workflow runs its existing steps with a write token: review all of it.
    const scanned = added.some(l => PRIVILEGED.test(l.text) || COMMENT_TRIGGER.test(l.text))
      ? content.split('\n').map((text, i) => ({ line: i + 1, text }))
      : added;
    for (const { line, text } of scanned) {
      if (scripts.has(line) && untrusted(text)) {
        results.push(finding('workflow-injection', 'blocking', file, line));
      }
      const checkout = headCheckout(text, context);
      if (checkout) {
        const params = checkout.via ? { via: checkout.via } : {};
        results.push(
          finding('workflow-pr-target-checkout', checkout.severity, file, line, params)
        );
      }
    }
    for (const { line, text } of added) {
      if (/\bpermissions:\s*write-all\b/.test(text)) {
        results.push(finding('workflow-write-all', 'maintainer', file, line));
      }
      const uses = text.match(USES);
      if (
        uses &&
        !['actions', 'github', owner].includes(uses[1]) &&
        !/^[0-9a-f]{40}$/.test(uses[2])
      ) {
        results.push(finding('workflow-unpinned-action', 'suggestion', file, line));
      }
    }
    for (const job of jobs(content)) {
      const isNew = changed.status === 'added' || (job.runsOn && addedSet.has(job.runsOn));
      if (job.runsOn && !job.timeout && isNew) {
        results.push(finding('workflow-timeout', 'suggestion', file, job.line, { job: job.name }));
      }
      if (isWorkflow(file) && job.secretsInherit && addedSet.has(job.secretsInherit)) {
        results.push(finding('workflow-secrets-inherit', 'suggestion', file, job.secretsInherit));
      }
    }
  }
  return results;
}
