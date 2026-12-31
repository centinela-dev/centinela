//! Pure YAML comment stripping, workflow trigger parsing, and GitHub Actions event-policy matching.

use regex::Regex;
use serde_json::Value;
use std::sync::OnceLock;

/// Strips YAML `#` comments outside single/double quotes so checks never match commented lines.
pub fn strip_yaml_comments(text: &str) -> String {
    text.split('\n')
        .map(|raw| {
            let line = raw.strip_suffix('\r').unwrap_or(raw);
            let chars: Vec<char> = line.chars().collect();
            let mut in_single = false;
            let mut in_double = false;
            let mut byte_idx = 0usize;
            for (i, &ch) in chars.iter().enumerate() {
                if ch == '\'' && !in_double {
                    in_single = !in_single;
                } else if ch == '"' && !in_single && (i == 0 || chars[i - 1] != '\\') {
                    in_double = !in_double;
                } else if ch == '#'
                    && !in_single
                    && !in_double
                    && (i == 0 || chars[i - 1].is_whitespace())
                {
                    return &line[..byte_idx];
                }
                byte_idx += ch.len_utf8();
            }
            line
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn unquote(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('\'') && trimmed.ends_with('\''))
            || (trimmed.starts_with('"') && trimmed.ends_with('"')))
    {
        trimmed[1..trimmed.len() - 1].to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Lists trigger event names from a workflow's `on:` key (scalar, flow list/map, or block list/map).
pub fn workflow_events(text: &str) -> Vec<String> {
    static ON_KEY: OnceLock<Regex> = OnceLock::new();
    static ITEM_KEY: OnceLock<Regex> = OnceLock::new();
    let on_key = ON_KEY.get_or_init(|| Regex::new(r#"^['"]?on['"]?\s*:"#).unwrap());
    let item_key = ITEM_KEY.get_or_init(|| Regex::new(r"^(?:-\s*)?([^\s:]+)").unwrap());

    let stripped = strip_yaml_comments(text);
    let lines: Vec<&str> = stripped.split('\n').collect();
    let Some(idx) = lines.iter().position(|l| on_key.is_match(l)) else {
        return Vec::new();
    };
    let inline = on_key.replace(lines[idx], "");
    let inline_trimmed = inline.trim();
    if !inline_trimmed.is_empty() {
        let unwrapped = inline_trimmed
            .strip_prefix('[')
            .or_else(|| inline_trimmed.strip_prefix('{'))
            .unwrap_or(inline_trimmed);
        let unwrapped = unwrapped
            .strip_suffix(']')
            .or_else(|| unwrapped.strip_suffix('}'))
            .unwrap_or(unwrapped);
        return unwrapped
            .split(',')
            .map(|part| unquote(part.split(':').next().unwrap_or("")))
            .filter(|s| !s.is_empty())
            .collect();
    }

    let mut events = Vec::new();
    let mut indent: Option<usize> = None;
    let mut is_list: Option<bool> = None;
    for line in &lines[idx + 1..] {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lead = line.chars().take_while(|c| c.is_whitespace()).count();
        let item = trimmed.starts_with('-');
        if lead == 0 && !item {
            break;
        }
        let target_indent = *indent.get_or_insert(lead);
        let target_list = *is_list.get_or_insert(item);
        if lead == target_indent
            && item == target_list
            && let Some(caps) = item_key.captures(trimmed)
        {
            events.push(unquote(&caps[1]));
        }
    }
    events
}

fn split_top_level(input: &str, sep: char) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut depth = 0usize;
    let mut start = 0usize;
    for (idx, ch) in input.char_indices() {
        if in_double && escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' && in_double {
            escaped = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
        } else if ch == '"' && !in_single {
            in_double = !in_double;
        } else if !in_single && !in_double {
            if matches!(ch, '[' | '{') {
                depth += 1;
            } else if matches!(ch, ']' | '}') {
                depth = depth.saturating_sub(1);
            } else if ch == sep && depth == 0 {
                parts.push(&input[start..idx]);
                start = idx + ch.len_utf8();
            }
        }
    }
    parts.push(&input[start..]);
    parts
}

fn split_yaml_key_value(line: &str) -> Option<(String, &str)> {
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if in_double && escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' && in_double {
            escaped = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
        } else if ch == '"' && !in_single {
            in_double = !in_double;
        } else if ch == ':' && !in_single && !in_double {
            let after = &line[idx + 1..];
            if after.is_empty()
                || after.starts_with(char::is_whitespace)
                || after.starts_with(['[', '{'])
            {
                return Some((unquote(&line[..idx]), after.trim()));
            }
        }
    }
    None
}

fn collect_flow(first: &str, rest: &[&str], open: char, close: char) -> String {
    let mut buf = first.trim().to_owned();
    if buf.starts_with(open) && !buf.ends_with(close) {
        for line in rest {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            buf.push(' ');
            buf.push_str(trimmed);
            if trimmed.ends_with(close) {
                break;
            }
        }
    }
    buf
}

fn extract_flow_map_value<'a>(flow: &'a str, key: &str) -> Option<&'a str> {
    let inner = flow.trim().strip_prefix('{')?.strip_suffix('}')?.trim();
    for entry in split_top_level(inner, ',') {
        if let Some((k, v)) = split_yaml_key_value(entry.trim())
            && k == key
        {
            return Some(v);
        }
    }
    None
}

fn parse_types_inline(raw: &str) -> Option<Vec<String>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || matches!(trimmed, "null" | "~") {
        return None;
    }
    if let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let items = split_top_level(inner, ',')
            .into_iter()
            .map(unquote)
            .filter(|s| !s.is_empty())
            .collect();
        return Some(items);
    }
    Some(vec![unquote(trimmed)])
}

/// Returns the explicit `types:` list for `event` under `on:`, or `None` when absent or omitted.
pub fn workflow_event_types(text: &str, event: &str) -> Option<Vec<String>> {
    static ON_KEY: OnceLock<Regex> = OnceLock::new();
    let on_key = ON_KEY.get_or_init(|| Regex::new(r#"^['"]?on['"]?\s*:"#).unwrap());

    let stripped = strip_yaml_comments(text);
    let lines: Vec<&str> = stripped.split('\n').collect();
    let idx = lines.iter().position(|l| on_key.is_match(l))?;
    let inline = on_key.replace(lines[idx], "");
    let inline_trimmed = inline.trim();
    if !inline_trimmed.is_empty() {
        if inline_trimmed.starts_with('{') {
            let flow = collect_flow(inline_trimmed, &lines[idx + 1..], '{', '}');
            let ev_val = extract_flow_map_value(&flow, event)?;
            let types_val = extract_flow_map_value(ev_val, "types")?;
            return parse_types_inline(types_val);
        }
        return None;
    }

    let mut top_indent: Option<usize> = None;
    let mut i = idx + 1;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }
        let lead = line.chars().take_while(|c| c.is_whitespace()).count();
        if lead == 0 && !trimmed.starts_with('-') {
            break;
        }
        if trimmed.starts_with('-') && top_indent.is_none() {
            return None;
        }
        let event_indent = *top_indent.get_or_insert(lead);
        if lead < event_indent {
            break;
        }
        if lead == event_indent
            && let Some((key, rest)) = split_yaml_key_value(trimmed)
            && key == event
        {
            if !rest.is_empty() {
                if rest.starts_with('{') {
                    let flow = collect_flow(rest, &lines[i + 1..], '{', '}');
                    let types_val = extract_flow_map_value(&flow, "types")?;
                    return parse_types_inline(types_val);
                }
                return None;
            }
            let mut child_indent: Option<usize> = None;
            let mut j = i + 1;
            while j < lines.len() {
                let sub = lines[j];
                let sub_trimmed = sub.trim();
                if sub_trimmed.is_empty() {
                    j += 1;
                    continue;
                }
                let sub_lead = sub.chars().take_while(|c| c.is_whitespace()).count();
                if sub_lead <= event_indent {
                    break;
                }
                let target_child = *child_indent.get_or_insert(sub_lead);
                if sub_lead != target_child {
                    j += 1;
                    continue;
                }
                if let Some((sub_key, sub_rest)) = split_yaml_key_value(sub_trimmed)
                    && sub_key == "types"
                {
                    if !sub_rest.is_empty() {
                        let val = collect_flow(sub_rest, &lines[j + 1..], '[', ']');
                        return parse_types_inline(&val);
                    }
                    let mut items = Vec::new();
                    for item_line in &lines[j + 1..] {
                        let item_trimmed = item_line.trim();
                        if item_trimmed.is_empty() {
                            continue;
                        }
                        let item_lead = item_line.chars().take_while(|c| c.is_whitespace()).count();
                        if item_lead < target_child
                            || (item_lead == target_child && !item_trimmed.starts_with('-'))
                        {
                            break;
                        }
                        if let Some(after_dash) = item_trimmed.strip_prefix('-')
                            && (after_dash.is_empty()
                                || after_dash.starts_with(char::is_whitespace))
                        {
                            let val = unquote(after_dash);
                            if !val.is_empty() {
                                items.push(val);
                            }
                        } else {
                            break;
                        }
                    }
                    return (!items.is_empty()).then_some(items);
                }
                j += 1;
            }
            return None;
        }
        i += 1;
    }
    None
}

#[derive(Debug, Clone)]
enum PosixToken {
    Lit(char),
    Any,
    Star,
    Deep,
    Dirs,
    Class { negated: bool, items: Vec<ClassElem> },
    Alt(Vec<Vec<PosixToken>>),
}

#[derive(Debug, Clone)]
enum ClassElem {
    Char(char),
    Range(char, char),
}

fn parse_posix_glob(chars: &[char]) -> Vec<PosixToken> {
    let mut tokens = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        // `**` crosses directories only as a whole segment; elsewhere it acts like `*`.
        let segment_start = i == 0 || chars[i - 1] == '/';
        if segment_start && chars[i..].starts_with(&['*', '*', '/']) {
            tokens.push(PosixToken::Dirs);
            i += 3;
        } else if ch == '*' && i + 1 < chars.len() && chars[i + 1] == '*' {
            tokens.push(if segment_start && i + 2 == chars.len() {
                PosixToken::Deep
            } else {
                PosixToken::Star
            });
            i += 2;
        } else if ch == '*' {
            tokens.push(PosixToken::Star);
            i += 1;
        } else if ch == '?' {
            tokens.push(PosixToken::Any);
            i += 1;
        } else if ch == '\\' && i + 1 < chars.len() {
            tokens.push(PosixToken::Lit(chars[i + 1]));
            i += 2;
        } else if ch == '[' {
            if let Some((tok, next)) = parse_bracket_class(chars, i) {
                tokens.push(tok);
                i = next;
            } else {
                tokens.push(PosixToken::Lit('['));
                i += 1;
            }
        } else if ch == '{' {
            if let Some((opts, end)) = parse_braces(chars, i) {
                tokens.push(PosixToken::Alt(opts.into_iter().map(parse_posix_glob).collect()));
                i = end + 1;
            } else {
                tokens.push(PosixToken::Lit('{'));
                i += 1;
            }
        } else {
            tokens.push(PosixToken::Lit(ch));
            i += 1;
        }
    }
    tokens
}

fn parse_bracket_class(chars: &[char], start: usize) -> Option<(PosixToken, usize)> {
    let mut i = start + 1;
    if i >= chars.len() {
        return None;
    }
    let negated = if matches!(chars[i], '!' | '^') {
        i += 1;
        true
    } else {
        false
    };
    let mut items = Vec::new();
    let first_idx = i;
    while i < chars.len() {
        if chars[i] == ']' && i > first_idx {
            // `[.]` is a literal, so unlike other classes it can match a leading dot.
            if let ([ClassElem::Char(c)], false) = (items.as_slice(), negated) {
                return Some((PosixToken::Lit(*c), i + 1));
            }
            return Some((PosixToken::Class { negated, items }, i + 1));
        }
        let c = chars[i];
        if i + 2 < chars.len() && chars[i + 1] == '-' && chars[i + 2] != ']' {
            items.push(ClassElem::Range(c, chars[i + 2]));
            i += 3;
        } else {
            items.push(ClassElem::Char(c));
            i += 1;
        }
    }
    None
}

fn parse_braces(chars: &[char], open: usize) -> Option<(Vec<&[char]>, usize)> {
    let mut depth = 0usize;
    let mut i = open;
    let mut end = None;
    while i < chars.len() {
        if chars[i] == '\\' && i + 1 < chars.len() {
            i += 2;
            continue;
        }
        if chars[i] == '{' {
            depth += 1;
        } else if chars[i] == '}' {
            depth -= 1;
            if depth == 0 {
                end = Some(i);
                break;
            }
        }
        i += 1;
    }
    let close = end?;
    let body = &chars[open + 1..close];
    let mut parts = Vec::new();
    let mut d = 0usize;
    let mut from = 0usize;
    let mut j = 0usize;
    while j < body.len() {
        if body[j] == '\\' && j + 1 < body.len() {
            j += 2;
            continue;
        }
        if body[j] == '{' {
            d += 1;
        } else if body[j] == '}' {
            d = d.saturating_sub(1);
        } else if body[j] == ',' && d == 0 {
            parts.push(&body[from..j]);
            from = j + 1;
        }
        j += 1;
    }
    parts.push(&body[from..]);
    if parts.len() > 1 {
        Some((parts, close))
    } else {
        None
    }
}

/// Positions reachable after `tokens`. As in Node, wildcards never match a segment's leading dot.
fn advance_posix(tokens: &[PosixToken], text: &[char], from: Vec<u8>) -> Vec<u8> {
    let n = text.len();
    let hidden = |j: usize| text[j] == '.' && (j == 0 || text[j - 1] == '/');
    let mut at = from;
    for tok in tokens {
        let mut out = vec![0u8; n + 1];
        match tok {
            PosixToken::Alt(opts) => {
                for opt in opts {
                    let reached = advance_posix(opt, text, at.clone());
                    for j in 0..=n {
                        out[j] |= reached[j];
                    }
                }
            }
            PosixToken::Star => {
                for j in 0..=n {
                    out[j] = u8::from(at[j] != 0 || (j > 0 && out[j - 1] != 0 && text[j - 1] != '/'));
                    if j < n && hidden(j) {
                        out[j] = 0;
                    }
                }
            }
            PosixToken::Deep => {
                for j in 0..=n {
                    out[j] = u8::from(at[j] != 0 || (j > 0 && out[j - 1] != 0 && !hidden(j - 1)));
                }
            }
            PosixToken::Dirs => {
                let mut seen = 0u8;
                for j in 0..=n {
                    out[j] = u8::from(at[j] != 0 || (j > 0 && text[j - 1] == '/' && seen != 0));
                    seen |= at[j];
                    if j < n && hidden(j) {
                        seen = 0;
                    }
                }
            }
            PosixToken::Any => {
                for j in 0..n {
                    if at[j] != 0 && text[j] != '/' && !hidden(j) {
                        out[j + 1] = 1;
                    }
                }
            }
            PosixToken::Lit(expected) => {
                for j in 0..n {
                    if at[j] != 0 && text[j] == *expected {
                        out[j + 1] = 1;
                    }
                }
            }
            PosixToken::Class { negated, items } => {
                for j in 0..n {
                    if at[j] != 0 && text[j] != '/' && !hidden(j) {
                        let ch = text[j];
                        let matched = items.iter().any(|el| match el {
                            ClassElem::Char(c) => ch == *c,
                            ClassElem::Range(lo, hi) => ch >= *lo && ch <= *hi,
                        });
                        if matched != *negated {
                            out[j + 1] = 1;
                        }
                    }
                }
            }
        }
        at = out;
    }
    at
}

pub fn posix_matches_glob(rel: &str, pattern: &str) -> bool {
    let pat_chars: Vec<char> = pattern.chars().collect();
    let tokens = parse_posix_glob(&pat_chars);
    let text_chars: Vec<char> = rel.chars().collect();
    let mut start = vec![0u8; text_chars.len() + 1];
    start[0] = 1;
    advance_posix(&tokens, &text_chars, start)[text_chars.len()] == 1
}

/// True when a GitHub Actions policy's `workflow_path` condition applies to `rel`.
pub fn policy_covers_workflow(policy: &Value, rel: &str) -> bool {
    let Some(condition) = policy.pointer("/conditions/workflow_path") else {
        return true;
    };
    if condition.is_null() {
        return true;
    }
    let matches_val = |v: &Value| -> bool {
        let s = match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        s == "~ALL" || posix_matches_glob(rel, &s)
    };
    if let Some(exclude) = condition.get("exclude").and_then(Value::as_array)
        && exclude.iter().any(matches_val)
    {
        return false;
    }
    match condition.get("include").and_then(Value::as_array) {
        None => true,
        Some(inc) if inc.is_empty() => true,
        Some(inc) => inc.iter().any(matches_val),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn workflow_events_handles_block_flow_scalar_and_comments() {
        assert_eq!(
            workflow_events("on:\n- pull_request_target\n- issues\njobs: {}\n"),
            vec!["pull_request_target", "issues"]
        );
        assert_eq!(
            workflow_events("on: [pull_request_target, issues]\n"),
            vec!["pull_request_target", "issues"]
        );
        assert_eq!(workflow_events("\"on\": pull_request\n"), vec!["pull_request"]);
        assert_eq!(
            workflow_events("on:\n  # pull_request_target:\n  pull_request:\n"),
            vec!["pull_request"]
        );
        assert_eq!(
            workflow_events("on:\n  schedule:\n  - cron: '0 9 * * *'\n  issues:\n"),
            vec!["schedule", "issues"]
        );
    }

    #[test]
    fn workflow_event_types_parses_flow_block_scalar_comments_and_boundaries() {
        assert_eq!(
            workflow_event_types(
                "on:\n  pull_request_review:\n    types: [submitted]\n",
                "pull_request_review"
            ),
            Some(vec!["submitted".into()])
        );
        assert_eq!(
            workflow_event_types(
                "on:\n  pull_request_review:\n    types: ['submitted', \"dismissed\"]\n",
                "pull_request_review"
            ),
            Some(vec!["submitted".into(), "dismissed".into()])
        );
        assert_eq!(
            workflow_event_types(
                "on:\n  pull_request_review:\n    types:\n      - submitted\n      # - dismissed\n",
                "pull_request_review"
            ),
            Some(vec!["submitted".into()])
        );
        assert_eq!(
            workflow_event_types(
                "on:\n  pull_request_review:\n    types:\n    - 'submitted'\n    - \"dismissed\"\n",
                "pull_request_review"
            ),
            Some(vec!["submitted".into(), "dismissed".into()])
        );
        assert_eq!(
            workflow_event_types(
                "on:\n  pull_request_review: { types: [submitted] }\n",
                "pull_request_review"
            ),
            Some(vec!["submitted".into()])
        );
        assert_eq!(
            workflow_event_types(
                "on: { pull_request_review: { types: ['submitted', \"dismissed\"] } }\n",
                "pull_request_review"
            ),
            Some(vec!["submitted".into(), "dismissed".into()])
        );
        assert_eq!(
            workflow_event_types(
                "on:\n  pull_request_review:\n    types: submitted # dismissed\n",
                "pull_request_review"
            ),
            Some(vec!["submitted".into()])
        );
        assert_eq!(
            workflow_event_types("on:\n  pull_request_review:\n", "pull_request_review"),
            None
        );
        assert_eq!(
            workflow_event_types("on:\n  pull_request_review: {}\n", "pull_request_review"),
            None
        );
        assert_eq!(
            workflow_event_types(
                "on:\n  pull_request_review_comment:\n    types: [created]\n",
                "pull_request_review"
            ),
            None
        );
        // Indentation boundary: sibling event's `types:` must never bleed into `pull_request_review`.
        assert_eq!(
            workflow_event_types(
                "on:\n  pull_request_review:\n  issues:\n    types: [opened]\n",
                "pull_request_review"
            ),
            None
        );
        assert_eq!(
            workflow_event_types(
                "on:\n  pull_request_review:\n    issues:\n      types: [opened]\n",
                "pull_request_review"
            ),
            None
        );
    }

    #[test]
    fn policy_covers_workflow_supports_globs_braces_brackets_and_all() {
        let rel = ".github/workflows/centinela.yml";
        assert!(policy_covers_workflow(&json!({ "conditions": { "workflow_path": { "include": [] } } }), rel));
        assert!(policy_covers_workflow(&json!({ "conditions": { "workflow_path": { "include": ["~ALL"] } } }), rel));
        assert!(policy_covers_workflow(&json!({ "conditions": { "workflow_path": { "include": [".github/workflows/{centinela,other}.yml"] } } }), rel));
        assert!(policy_covers_workflow(&json!({ "conditions": { "workflow_path": { "include": [".github/workflows/[cx]entinela.yml"] } } }), rel));
        assert!(!policy_covers_workflow(&json!({ "conditions": { "workflow_path": { "include": [], "exclude": [rel] } } }), rel));
    }
}
