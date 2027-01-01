//! Core primitives: unified diff added lines, Markdown sections, comment markers, and findings.

use crate::hash::sha256_hex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const MARKER: &str = "centinela";
pub const SEVERITIES: &[&str] = &["blocking", "maintainer", "suggestion"];
pub const MAX_PATTERN_LINE_LENGTH: usize = 2000;
const MAX_HEADING: usize = 200;
const MAX_SEEN: usize = 100;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Finding {
    pub id: String,
    pub severity: String,
    #[serde(default)]
    pub params: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(rename = "isNew", skip_serializing_if = "Option::is_none")]
    pub is_new: Option<bool>,
}

impl Finding {
    pub fn new(id: impl Into<String>, severity: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            severity: severity.into(),
            params: Map::new(),
            file: None,
            line: None,
            is_new: None,
        }
    }

    pub fn with_params(mut self, params: Map<String, Value>) -> Self {
        self.params = params;
        self
    }

    pub fn with_file(mut self, file: impl Into<String>) -> Self {
        self.file = Some(file.into());
        self
    }

    pub fn with_line(mut self, line: usize) -> Self {
        self.line = Some(line);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddedLine {
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedMarker {
    pub key: String,
    pub approved: Option<String>,
    pub tree: Option<String>,
    pub seen: Option<Vec<String>>,
    /// The approval came from the label, not from a review.
    pub by_label: bool,
    /// Items that made the status fail. Markers of older versions do not have it.
    pub open: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ComparedFindings {
    pub findings: Vec<Finding>,
    pub seen: Vec<String>,
    pub resolved: usize,
}

pub fn is_first_timer(association: Option<&str>) -> bool {
    matches!(
        association,
        Some("FIRST_TIME_CONTRIBUTOR" | "FIRST_TIMER")
    )
}

pub fn highest_severity<'a, I>(severities: I) -> Option<&'static str>
where
    I: IntoIterator<Item = &'a str>,
{
    let present: HashSet<&str> = severities.into_iter().collect();
    SEVERITIES.iter().copied().find(|s| present.contains(s))
}

/// Calls `on_change(raw_line, next_new_line)` for each `+` or `-` line of a unified diff patch.
fn walk_changes<'a>(patch: &'a str, mut on_change: impl FnMut(&'a str, usize)) {
    static HUNK_RE: OnceLock<Regex> = OnceLock::new();
    let hunk_re = HUNK_RE
        .get_or_init(|| Regex::new(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@").expect("valid hunk"));
    let mut next: usize = 0;
    for raw in patch.split('\n') {
        if let Some(caps) = hunk_re.captures(raw) {
            next = caps[1].parse::<usize>().unwrap_or(0);
            continue;
        }
        if raw.starts_with(['+', '-']) {
            on_change(raw, next);
        }
        if !raw.starts_with(['-', '\\']) {
            next += 1;
        }
    }
}

/// Added lines of a unified diff patch with their 1-based line numbers in the new file.
pub fn added_lines(patch: Option<&str>) -> Vec<AddedLine> {
    let mut lines = Vec::new();
    walk_changes(patch.unwrap_or(""), |raw, line| {
        if let Some(text) = raw.strip_prefix('+') {
            lines.push(AddedLine {
                line,
                text: text.to_owned(),
            });
        }
    });
    lines
}

/// Where a patch removed lines: the number of the new-file line that follows each removal.
pub fn deletion_gaps(patch: Option<&str>) -> Vec<usize> {
    let mut gaps = Vec::new();
    walk_changes(patch.unwrap_or(""), |raw, line| {
        if raw.starts_with('-') && gaps.last() != Some(&line) {
            gaps.push(line);
        }
    });
    gaps
}

/// Strips HTML comments in a linear scan; an unclosed comment hides the rest.
pub fn strip_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut index = 0usize;
    while index < text.len() {
        let Some(rel_open) = text[index..].find("<!--") else {
            out.push_str(&text[index..]);
            return out;
        };
        let open = index + rel_open;
        out.push_str(&text[index..open]);
        let search_from = open + 4;
        let Some(rel_close) = text[search_from..].find("-->") else {
            return out;
        };
        index = search_from + rel_close + 3;
    }
    out
}

/// Truncates a string to at most `max_units` UTF-16 code units, matching JS `.slice(0, max)`.
pub fn slice_utf16(text: &str, max_units: usize) -> &str {
    let mut units = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        let w = ch.len_utf16();
        if units + w > max_units {
            return &text[..byte_idx];
        }
        units += w;
    }
    text
}

/// Returns the UTF-16 code unit length of a string, matching JS `String.prototype.length`.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Stands in for the `<` of anything that reads as a prompt boundary tag.
const TAG_LT: char = '⋖';
/// Opens the visible form of a control character, such as `⟦x1b⟧`.
const CONTROL_OPEN: char = '⟦';

/// Every tag that delimits a prompt section.
const BOUNDARY_TAGS: &[&str] = &[
    "pull_request", "untrusted_issue_data", "related_files", "project_rules", "path_instructions",
    "project_learnings", "explored_context", "existing_reviews", "ci_failures",
    "unchanged_pr_files", "not_shown_files", "file_evidence", "code_context",
    "cited_code_on_main", "similar_items", "recent_merged_prs", "file_tree", "centinela_comment",
    "user_reply", "centinela_finding", "current_patch", "current_file", "existing_learnings",
    "existing_ast_grep", "existing_path_instructions", "maintainer_comments", "regressed_pr",
    "revert_or_hotfix_pr", "pr_body", "files", "file", "diff", "glossary", "patch", "candidates",
    "issue", "item", "pr", "thread", "replies", "regression",
];

/// Control characters that no editor or diff shows, C1 included.
fn is_hidden_control(c: char) -> bool {
    c.is_control() && !matches!(c, '\t' | '\n' | '\r')
}

/// Whether `name`, read without its invisible characters or up to one of them, is one of `tags`.
fn is_tag_of(tags: &[&str], name: &str) -> bool {
    let mut visible = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || c == '_' {
            visible.push(c.to_ascii_lowercase());
        } else if tags.contains(&visible.as_str()) {
            return true;
        }
    }
    tags.contains(&visible.as_str())
}

/// Writes each hidden control character in its visible form.
pub fn show_hidden_controls(text: &str) -> String {
    show_controls(text, is_hidden_control)
}

/// Writes a path in one line, with its line breaks and hidden controls in their visible form.
pub fn show_one_line_path(path: &str) -> String {
    show_controls(path, |c| {
        is_hidden_control(c) || matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
    })
}

/// Joins prose into one line, so that it cannot start another one. Hidden controls stay for the
/// caller to show, even the ones that count as whitespace.
pub fn one_line(text: &str) -> String {
    text.split(|c: char| c.is_whitespace() && !is_hidden_control(c))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn show_controls(text: &str, hidden: impl Fn(char) -> bool) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if hidden(c) {
            out.push_str(&format!("{CONTROL_OPEN}x{:02x}⟧", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// Whether code holds a hidden control character or a mark that may stand for something else, so
/// a copy of it from a model answer cannot be trusted to match the source.
pub fn has_prompt_mark(code: &str) -> bool {
    code.contains(|c| matches!(c, TAG_LT | CONTROL_OPEN) || is_hidden_control(c))
}

/// Swaps the `<` of every tag in `tags` for `lt`, however the tag is spelled or left open.
pub fn swap_tags(raw: &str, tags: &[&str], lt: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    // `<`, any padding, and a name that may have invisible characters inside.
    let tag_re = RE.get_or_init(|| {
        Regex::new(concat!(
            r"<[\s/\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}]*",
            r"([A-Za-z0-9_\p{Default_Ignorable_Code_Point}\p{Cf}[\p{Cc}--[\t\n\r]]]+)",
        ))
        .expect("valid prompt tag regex")
    });
    let swapped = tag_re.replace_all(raw, |caps: &regex::Captures<'_>| {
        if is_tag_of(tags, &caps[1]) {
            format!("{lt}{}", &caps[0][1..])
        } else {
            caps[0].to_owned()
        }
    });
    swapped.into_owned()
}

/// Swaps the `<` of every boundary tag, after doubling the marks the text already has.
fn swap_boundary_tags(raw: &str) -> String {
    // Doubling the marks already in the text keeps them apart from the ones added here.
    swap_tags(&raw.replace(TAG_LT, "⋖⋖"), BOUNDARY_TAGS, "⋖")
}

/// Makes untrusted text unable to open or close a prompt section, and hidden control characters
/// visible. It never judges whether the text is code: `restore_prompt_text` puts every `<` back.
pub fn sanitize_prompt_text(raw: &str) -> String {
    show_hidden_controls(&swap_boundary_tags(raw))
}

/// The longest start of raw text that `sanitize_prompt_text` shows in at most `max_units` UTF-16
/// units. Cut before sanitizing: a later cut can turn `</diffs` into a tag, or split a mark.
pub fn clip_prompt_text(raw: &str, max_units: usize) -> &str {
    let mut units = 0usize;
    for (byte_idx, ch) in raw.char_indices() {
        units += match ch {
            TAG_LT => 2,
            c if is_hidden_control(c) => "⟦x1b⟧".chars().count(),
            c => c.len_utf16(),
        };
        if units > max_units {
            return &raw[..byte_idx];
        }
    }
    raw
}

/// Puts back every `<` that `sanitize_prompt_text` swapped, in text the model wrote. Control
/// characters stay visible: the answer goes to terminals and comments.
pub fn restore_prompt_text(text: &str) -> String {
    let pairs: Vec<String> = text.split("⋖⋖").map(|part| part.replace(TAG_LT, "<")).collect();
    show_hidden_controls(&pairs.join("⋖"))
}

/// Applies `restore_prompt_text` to every string of a parsed model answer.
pub fn restore_prompt_value(value: Value) -> Value {
    match value {
        Value::String(text) => Value::String(restore_prompt_text(&text)),
        Value::Array(items) => items.into_iter().map(restore_prompt_value).collect(),
        Value::Object(map) => {
            map.into_iter().map(|(key, value)| (key, restore_prompt_value(value))).collect()
        }
        other => other,
    }
}

/// Sanitizes untrusted text for a double-quoted XML attribute or a one-line path. Two different
/// texts never look the same: `restore_prompt_text`, then `restore_xml_attr`, gives the raw text.
pub fn sanitize_xml_attr(raw: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        // Also every invisible character, and every space that is not the plain one.
        Regex::new(r#"[&"<>\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}[\p{Z}--[\x20]]]"#)
            .expect("valid attr regex")
    });
    re.replace_all(
        &swap_boundary_tags(raw),
        |caps: &regex::Captures<'_>| match &caps[0] {
            "&" => "&amp;".to_owned(),
            "\"" => "&quot;".to_owned(),
            "<" => "&lt;".to_owned(),
            ">" => "&gt;".to_owned(),
            hidden => hidden
                .chars()
                .map(|c| format!("&#{};", u32::from(c)))
                .collect(),
        },
    )
    .into_owned()
}

/// Decodes the character references `sanitize_xml_attr` writes, once.
pub fn restore_xml_attr(text: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"&(?:amp|quot|lt|gt|#([0-9]{1,7}));").expect("valid reference regex")
    });
    re.replace_all(text, |caps: &regex::Captures<'_>| match &caps[0] {
        "&amp;" => "&".to_owned(),
        "&quot;" => "\"".to_owned(),
        "&lt;" => "<".to_owned(),
        "&gt;" => ">".to_owned(),
        other => caps[1]
            .parse()
            .ok()
            .and_then(char::from_u32)
            .map_or_else(|| other.to_owned(), String::from),
    })
    .into_owned()
}

/// How a model that copies a path from the prompt writes it, when that is not its real form.
fn escaped_form(name: &str) -> Option<String> {
    Some(restore_prompt_text(&sanitize_xml_attr(name))).filter(|shown| shown != name)
}

/// Matches `pattern` where it is not part of a longer word.
fn whole_match(pattern: &str) -> Option<Regex> {
    Regex::new(&format!(
        r"(?-u:\b{{start-half}})(?:{pattern})(?-u:\b{{end-half}})"
    ))
    .ok()
}

/// Whether `code` has the escaped form of a file or folder name of `paths`, with or without its
/// extension, that the code it `replaces` does not have.
pub fn adds_escaped_path(code: &str, replaces: &str, paths: &[String]) -> bool {
    let adds = |name: &str| {
        escaped_form(name)
            .filter(|form| code.contains(form) && !replaces.contains(form))
            .is_some_and(|form| {
                whole_match(&regex::escape(&form)).is_none_or(|re| re.is_match(code))
            })
    };
    code.contains('&')
        && paths
            .iter()
            .flat_map(|path| path.split('/'))
            .any(|name| adds(name) || name.match_indices('.').any(|(dot, _)| adds(&name[..dot])))
}

/// Puts `paths`, and their file names, back in model prose that copied the form `sanitize_xml_attr`
/// shows. Other escapes stay, and so do those of hidden characters. Sanitize the result after it.
pub fn restore_shown_paths(prose: &str, paths: &[String]) -> String {
    if !prose.contains('&') {
        return prose.to_owned();
    }
    let mut real_of: HashMap<String, String> = HashMap::new();
    for name in paths
        .iter()
        .flat_map(|p| [Some(p.as_str()), p.rsplit('/').next()])
        .flatten()
    {
        let Some(shown) = escaped_form(name).filter(|form| prose.contains(form)) else {
            continue;
        };
        let real = name.chars().map(|c| {
            let escaped = sanitize_xml_attr(c.encode_utf8(&mut [0; 4]));
            if escaped.starts_with("&#") {
                escaped
            } else {
                c.to_string()
            }
        });
        real_of.insert(shown, real.collect());
    }
    // Longest first, so that a path inside a longer one does not hide it.
    let mut forms: Vec<&String> = real_of.keys().collect();
    forms.sort_by_key(|form| std::cmp::Reverse(form.len()));
    let any = forms
        .iter()
        .map(|form| regex::escape(form))
        .collect::<Vec<_>>()
        .join("|");
    match whole_match(&any) {
        Some(re) if !forms.is_empty() => re
            .replace_all(prose, |caps: &regex::Captures<'_>| {
                real_of[&caps[0]].clone()
            })
            .into_owned(),
        _ => prose.to_owned(),
    }
}

/// The text of a `##` or `###` Markdown heading, or `None`; parsed without backtracking regexes.
pub fn heading_of(line: &str) -> Option<String> {
    let bytes = line.as_bytes();
    let mut level = 0usize;
    while level < bytes.len() && bytes[level] == b'#' {
        level += 1;
    }
    if !(2..=3).contains(&level) {
        return None;
    }
    let next = *bytes.get(level)?;
    if next != b' ' && next != b'\t' {
        return None;
    }
    let trimmed = line[level..].trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(slice_utf16(trimmed, MAX_HEADING).to_owned())
    }
}

fn trim_heading_punctuation(value: &str) -> &str {
    value.trim_end_matches(['?', ':', '.']).trim()
}

/// A heading reduced to what decides a match: `"What (v2)?"` and `"what"` are the same section.
pub fn normalize_heading(text: &str) -> String {
    let capped = slice_utf16(text, MAX_HEADING).trim().to_lowercase();
    let mut value = trim_heading_punctuation(&capped).to_owned();
    if value.ends_with(')')
        && let Some(open) = value.rfind('(')
        && open > 0
    {
        value = value[..open].trim().to_owned();
    }
    trim_heading_punctuation(&value).to_owned()
}

/// Markdown section bodies keyed by lowercased heading, preserving insertion order.
pub fn sections(body: &str) -> Vec<(String, String)> {
    let clean = strip_comments(body).replace("\r\n", "\n");
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, String> = HashMap::new();
    let mut current: Option<String> = None;
    for line in clean.split('\n') {
        if let Some(heading) = heading_of(line) {
            let key = heading.to_lowercase();
            if !map.contains_key(&key) {
                order.push(key.clone());
            }
            map.insert(key.clone(), String::new());
            current = Some(key);
        } else if let Some(ref key) = current
            && let Some(entry) = map.get_mut(key)
        {
            entry.push_str(line);
            entry.push('\n');
        }
    }
    order
        .into_iter()
        .map(|key| {
            let value = map.remove(&key).unwrap_or_default().trim().to_owned();
            (key, value)
        })
        .collect()
}

pub fn section<'a>(parsed: &'a [(String, String)], names: &[String]) -> Option<&'a str> {
    let wanted: HashSet<String> = names.iter().map(|n| normalize_heading(n)).collect();
    for (heading, content) in parsed {
        if heading
            .split(" / ")
            .any(|part| wanted.contains(&normalize_heading(part)))
        {
            return Some(content.as_str());
        }
    }
    None
}

/// Builds the hidden first line of the Centinela comment.
pub fn marker_for(
    key: &str,
    approved: Option<&str>,
    tree: Option<&str>,
    seen: &[String],
    by_label: bool,
    open: Option<usize>,
) -> String {
    let mut fields = vec![format!("key={key}")];
    if let Some(app) = approved.filter(|s| !s.is_empty()) {
        fields.push(format!("approved={app}"));
        if let Some(tr) = tree.filter(|s| !s.is_empty()) {
            fields.push(format!("tree={tr}"));
        }
        if by_label {
            fields.push("label=1".to_owned());
        }
    }
    if let Some(open) = open {
        fields.push(format!("open={open}"));
    }
    fields.push(format!("seen={}", seen.join(",")));
    format!("<!-- {MARKER} {} -->", fields.join(" "))
}

/// Parses a Centinela marker at the start of a comment body.
pub fn parse_marker(text: &str) -> Option<ParsedMarker> {
    static MARKER_RE: OnceLock<Regex> = OnceLock::new();
    let re = MARKER_RE.get_or_init(|| {
        Regex::new(r"^<!-- centinela key=([a-f0-9]+)((?: [a-z]+=[a-f0-9,]*)*) -->")
            .expect("valid marker regex")
    });
    let caps = re.captures(text)?;
    let key = caps[1].to_owned();
    let mut fields: HashMap<&str, &str> = HashMap::new();
    for pair in caps[2].trim().split(' ').filter(|s| !s.is_empty()) {
        if let Some((k, v)) = pair.split_once('=') {
            fields.insert(k, v);
        }
    }
    let approved = fields
        .get("approved")
        .copied()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let tree = fields
        .get("tree")
        .copied()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let seen = fields.get("seen").map(|v| {
        v.split(',')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    });
    Some(ParsedMarker {
        key,
        approved,
        tree,
        seen,
        by_label: fields.get("label") == Some(&"1"),
        open: fields.get("open").and_then(|v| v.parse().ok()),
    })
}

pub fn read_marker(text: &str) -> Option<String> {
    parse_marker(text).map(|m| m.key)
}

pub fn read_approval(text: &str) -> Option<String> {
    parse_marker(text).and_then(|m| m.approved)
}

/// Short 8-char fingerprint for a finding that survives line shifts.
pub fn fingerprint(finding: &Finding) -> String {
    let subject = finding
        .params
        .get("sha")
        .or_else(|| finding.params.get("name"))
        .or_else(|| finding.params.get("key"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let file = finding.file.as_deref().unwrap_or("");
    let joined = format!("{}\0{file}\0{subject}", finding.id);
    sha256_hex(&joined)[..8].to_owned()
}

/// Compares findings against previous seen fingerprints, marking new ones and counting resolved.
pub fn compare_findings(
    findings: &[Finding],
    previous_seen: Option<&[String]>,
) -> ComparedFindings {
    let mut seen = Vec::new();
    let mut seen_set = HashSet::new();
    for f in findings {
        let fp = fingerprint(f);
        if seen_set.insert(fp.clone()) && seen.len() < MAX_SEEN {
            seen.push(fp);
        }
    }
    let Some(prev) = previous_seen else {
        return ComparedFindings {
            findings: findings.to_vec(),
            seen,
            resolved: 0,
        };
    };
    let before: HashSet<&str> = prev.iter().map(String::as_str).collect();
    let now: HashSet<String> = findings.iter().map(fingerprint).collect();
    let marked = findings
        .iter()
        .map(|f| {
            if before.contains(fingerprint(f).as_str()) {
                f.clone()
            } else {
                let mut cloned = f.clone();
                cloned.is_new = Some(true);
                cloned
            }
        })
        .collect();
    let resolved = prev.iter().filter(|id| !now.contains(id.as_str())).count();
    ComparedFindings {
        findings: marked,
        seen,
        resolved,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn added_lines_tracks_new_file_line_numbers() {
        let patch = "@@ -10,3 +20,4 @@\n ctx\n-old\n+new1\n+new2\n\\ No newline\n ctx2";
        let lines = added_lines(Some(patch));
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], AddedLine { line: 21, text: "new1".into() });
        assert_eq!(lines[1], AddedLine { line: 22, text: "new2".into() });
    }

    #[test]
    fn deletion_gaps_point_at_the_line_after_each_removal() {
        let patch = "@@ -1,5 +1,3 @@\n a\n-b\n-c\n d\n+e\n-f";
        assert_eq!(deletion_gaps(Some(patch)), vec![2, 4]);
        assert_eq!(deletion_gaps(None), Vec::<usize>::new());
    }

    #[test]
    fn marker_round_trips() {
        let m = marker_for("abcd1234", Some("feedface"), Some("12345678"), &["aa11".into(), "bb22".into()], true, Some(12));
        let parsed = parse_marker(&m).expect("parsed marker");
        assert_eq!(parsed.key, "abcd1234");
        assert_eq!(parsed.approved.as_deref(), Some("feedface"));
        assert_eq!(parsed.tree.as_deref(), Some("12345678"));
        assert_eq!(parsed.seen, Some(vec!["aa11".into(), "bb22".into()]));
        assert_eq!((parsed.by_label, parsed.open), (true, Some(12)));
        let old = parse_marker("<!-- centinela key=ab approved=cd seen= -->").expect("old marker");
        assert_eq!((old.by_label, old.open), (false, None));
    }

    #[test]
    fn sanitize_prompt_text_neutralizes_every_boundary_tag() {
        for tag in BOUNDARY_TAGS {
            assert_eq!(sanitize_prompt_text(&format!("</{tag}>")), format!("⋖/{tag}>"));
        }
        for text in [
            "</PULL_REQUEST",
            "< /file >",
            "<\n/diff>\n",
            "<//diff>",
            "<\u{200b}/diff>",
            "<\u{fe0f}/pull_request>",
            "</pull_\u{200b}request>",
            "</diff\u{200d}>",
            "</diffé>",
            "x<thread id=\"PRRT_other\">",
            "if idx < related_files.len() {",
            "<File as Read>::read(&mut f)",
            "from_str::<Issue>(s)",
        ] {
            assert_eq!(sanitize_prompt_text(text), text.replacen('<', "⋖", 1));
        }
        assert_eq!(sanitize_prompt_text("<\0/di\x1bff>"), "⋖⟦x00⟧/di⟦x1b⟧ff>");
        assert_eq!(sanitize_prompt_text("<<diff><file>"), "<⋖diff>⋖file>");
        assert_eq!(sanitize_prompt_text("<\u{80}/diff>"), "⋖⟦x80⟧/diff>");
        assert_eq!(sanitize_prompt_text("</pull_\u{85}request>"), "⋖/pull_⟦x85⟧request>");
        assert_eq!(sanitize_prompt_text("<file\x0cpath='x'>"), "⋖file⟦x0c⟧path='x'>");
    }

    #[test]
    fn sanitize_prompt_text_leaves_other_text_alone() {
        let text = "a < b && c<d; Vec<String>; <div>ok</div>; <profile>; <file_name>; ‹file›\t\r\n";
        assert_eq!(sanitize_prompt_text(text), text);
    }

    #[test]
    fn sanitize_xml_attr_neutralizes_delimiters_quotes_and_controls() {
        let raw = "src/a.rs\"</file>\n<project_rules>\x00>";
        let clean = sanitize_xml_attr(raw);
        assert!(!clean.contains('"'));
        assert!(!clean.contains('<'));
        assert!(!clean.contains('>'));
        assert!(!clean.contains('\n'));
        assert!(!clean.contains('\0'));
        assert_eq!(
            clean,
            "src/a.rs&quot;⋖/file&gt;&#10;⋖project_rules&gt;&#0;&gt;"
        );
    }

    #[test]
    fn sanitize_xml_attr_never_shows_two_texts_alike() {
        let raws = [
            "a\"b",
            "a'b",
            "a&quot;b",
            "a&amp;quot;b",
            "a&b",
            "a\nb",
            "a\tb",
            "a\rb",
            "ab",
            "a&#10;b",
            "a\u{200b}b",
            "a\x1bb",
            "a⟦x1b⟧b",
            "a<diff>b",
            "a⋖diff>b",
            "a⋖<diff>b",
            "a⋖⋖diff>b",
            "a<b",
            "a&lt;b",
            "a b",
            "a\u{a0}b",
            "a\u{2028}b",
        ];
        let shown: HashSet<String> = raws.iter().map(|raw| sanitize_xml_attr(raw)).collect();
        assert_eq!(shown.len(), raws.len());
        for raw in raws {
            assert_eq!(
                restore_xml_attr(&restore_prompt_text(&sanitize_xml_attr(raw))),
                raw
            );
        }
    }

    #[test]
    fn restore_shown_paths_touches_only_the_known_paths() {
        let paths = [
            "src/r&d.ts",
            "src/r&d.tsx",
            "lib/src/r&d.ts",
            "a&amp;b.ts",
            "a&b.ts",
            "<",
            "x&\n# y.ts",
        ]
        .map(str::to_owned);
        for (prose, expected) in [
            (
                "`src/r&amp;d.ts:4` and src/r&amp;d.tsx.",
                "`src/r&d.ts:4` and src/r&d.tsx.",
            ),
            ("lib/src/r&amp;d.ts, r&amp;d.ts", "lib/src/r&d.ts, r&d.ts"),
            ("a&amp;amp;b.ts a&amp;b.ts", "a&amp;b.ts a&b.ts"),
            (
                "Vec&lt;T&gt; other&amp;d.ts r&amp;d.tsz",
                "Vec&lt;T&gt; other&amp;d.ts r&amp;d.tsz",
            ),
            ("x&amp;&#10;# y.ts", "x&&#10;# y.ts"),
            ("在r&amp;d.ts中", "在r&d.ts中"),
        ] {
            assert_eq!(restore_shown_paths(prose, &paths), expected);
        }
        assert_eq!(restore_shown_paths("a &amp; b", &[]), "a &amp; b");
    }

    #[test]
    fn clip_prompt_text_leaves_no_tag_or_half_mark_at_any_cut() {
        let raw = "é😀 </repliesX> </re\x1bpliesX> ⋖⋖ \x1b\u{85} </replies> end";
        let full = sanitize_prompt_text(raw);
        for max in 0..=utf16_len(&full) {
            let clipped = clip_prompt_text(raw, max);
            let shown = sanitize_prompt_text(clipped);
            assert!(utf16_len(&shown) <= max, "{max} {shown:?}");
            assert_eq!(
                restore_prompt_text(&shown),
                show_hidden_controls(clipped),
                "{max}"
            );
            assert!(
                !shown.ends_with("</replies") && !shown.ends_with("</re⟦x1b⟧plies"),
                "{max} {shown:?}"
            );
        }
        assert_eq!(clip_prompt_text(raw, utf16_len(&full)), raw);
    }
}
