//! Model output and long or non-Latin input must never break a run or reach GitHub as live markup.

use centinela_ai::conversation::{
    OpenThread, ThreadReplyResult, answer_thread, render_thread_reply, verify_open_threads,
};
use centinela_ai::issues::{IssueTriageResult, render_issue_ai_comment, triage_issue_with_ai};
use centinela_ai::providers::{
    ModelAuth, ModelClient, ModelRequest, ProviderEnv, ProviderKind, parse_answer,
};
use centinela_ai::review::{
    BuildPromptInput, PrContext, RenderAiCommentInput, RuleDoc, ask_claude, build_prompt,
    load_file_contents, plan_inline, render_ai_comment, tier_model, valid_findings, verifier_model,
};
use centinela_core::checks::PrFile;
use centinela_core::config::resolve_config;
use centinela_core::core::{sanitize_prompt_text, utf16_len};
use centinela_github::client::GitHubClient;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{Read as _, Write as _};
use std::net::TcpListener;
use std::time::Duration;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn pr() -> PrContext {
    PrContext {
        number: 7,
        title: "fix: demo".to_owned(),
        body: String::new(),
        base_sha: "base1".to_owned(),
        base_ref: "main".to_owned(),
        head_sha: "abcdef12".to_owned(),
    }
}

fn changed(filename: &str) -> PrFile {
    PrFile {
        filename: filename.to_owned(),
        status: Some("modified".to_owned()),
        patch: Some("@@ -1,1 +1,2 @@\n a\n+b".to_owned()),
        ..Default::default()
    }
}

/// An OpenAI-compatible model that always answers `text`, and a GitHub client on the same server.
async fn model_answering(srv: &MockServer, text: &str) -> (ModelClient, GitHubClient) {
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "model": "m",
            "choices": [{ "finish_reason": "stop", "message": { "content": text } }]
        })))
        .mount(srv)
        .await;
    let auth = ModelAuth::ApiKey("k".to_owned());
    (
        ModelClient::new(ProviderKind::OpenAi, srv.uri(), auth),
        GitHubClient::with_base_url("t", "o/r", "centinela", srv.uri()).unwrap(),
    )
}

#[tokio::test]
async fn a_thread_past_the_end_of_a_shrunk_file_is_still_verified() {
    let srv = MockServer::start().await;
    let decisions = json!({ "decisions": [{
        "threadId": "T1", "status": "addressed", "reason": "`` ` ``![x](https://evil.example)`"
    }] });
    let (model, client) = model_answering(&srv, &decisions.to_string()).await;
    let lines: Vec<String> = (1..=150).map(|n| format!("line {n}")).collect();
    Mock::given(method("GET"))
        .and(path("/repos/o/r/contents/src/a.ts"))
        .respond_with(ResponseTemplate::new(200).set_body_string(lines.join("\n")))
        .mount(&srv)
        .await;
    let thread = OpenThread {
        id: "T1".to_owned(),
        path: "src/a.ts".to_owned(),
        line: Some(500),
        is_outdated: true,
        severity: "major".to_owned(),
        root_comment_id: Some(1),
        url: None,
        author: "bot".to_owned(),
        body: "Bug".to_owned(),
        replies: Vec::new(),
        pending_maintainer: false,
        reason: String::new(),
    };
    let cfg = resolve_config(&json!({})).unwrap();
    let files = [changed("src/a.ts")];
    let done = verify_open_threads(&model, &client, &pr(), &[thread], &files, "en", &cfg).await;
    assert_eq!(done.resolved.len(), 1, "{:?}", done.error);
    assert!(!done.resolved[0].reason.contains("!["));
}

#[tokio::test]
async fn answers_name_a_path_in_its_real_form() {
    let cfg = resolve_config(&json!({})).unwrap();
    let name = "src/r&d.ts";
    let said = "In `src/r&amp;d.ts:2` and r&amp;d.ts, Vec&lt;T&gt; and docs/R&amp;D.md";
    let real = "In `src/r&d.ts:2` and r&d.ts, Vec&lt;T&gt; and docs/R&D.md";
    let rules = [RuleDoc {
        file: "docs/R&D.md".to_owned(),
        text: "Rule.".to_owned(),
    }];

    let srv = MockServer::start().await;
    let review = json!({
        "summary": said,
        "findings": [{
            "file": "src/r&amp;d.ts", "line": 2, "category": "security", "severity": "maintainer",
            "title": said, "detail": said, "suggestion": "\"src/r&amp;d.ts\""
        }],
        "linkedIssues": [{ "number": 1, "status": "met", "note": said }]
    });
    let (model, _) = model_answering(&srv, &review.to_string()).await;
    let prompt = build_prompt(&BuildPromptInput {
        pr: &pr(),
        files: &[changed(name)],
        unchanged_files: &[],
        rules: &rules,
        path_instructions: &[],
        learnings: &[],
        glossary: &[],
        existing_reviews: &[],
        ci_failures: &[],
        linked_issues: &[],
        explored_context: "",
        contents: &BTreeMap::new(),
        related: &BTreeMap::new(),
        stack: &[],
        language: "en",
        max_input_tokens: None,
        config: &cfg,
    });
    let answer = ask_claude(&model, &prompt, &cfg, "fast")
        .await
        .unwrap()
        .result
        .unwrap();
    assert_eq!(answer["findings"][0]["file"], name);
    assert_eq!(answer["findings"][0]["suggestion"], "");
    for field in [
        "/summary",
        "/findings/0/title",
        "/findings/0/detail",
        "/linkedIssues/0/note",
    ] {
        assert_eq!(answer.pointer(field).unwrap(), real, "{field}");
    }

    let srv = MockServer::start().await;
    let reply = json!({ "reply": said, "outcome": "answered", "learningCandidate": said });
    let (model, _) = model_answering(&srv, &reply.to_string()).await;
    let (item, comment) = (json!({ "number": 7 }), json!({ "body": "Why?" }));
    let parent = json!({ "path": name, "line": 2, "body": "Bug" });
    let reply = answer_thread(
        &model,
        &item,
        &comment,
        Some(&parent),
        &rules,
        &[],
        "en",
        &cfg,
    )
    .await
    .unwrap()
    .result
    .unwrap();
    assert_eq!(
        (reply.reply.as_str(), reply.learning_candidate.as_str()),
        (real, real)
    );

    let srv = MockServer::start().await;
    let decisions = json!({ "decisions": [{
        "threadId": "T1", "status": "addressed", "reason": "Fixed in `src/r&amp;d.ts`"
    }] });
    let (model, client) = model_answering(&srv, &decisions.to_string()).await;
    let thread = OpenThread {
        id: "T1".to_owned(),
        path: name.to_owned(),
        line: Some(2),
        is_outdated: false,
        severity: "maintainer".to_owned(),
        root_comment_id: Some(1),
        url: None,
        author: "bot".to_owned(),
        body: "Bug".to_owned(),
        replies: Vec::new(),
        pending_maintainer: false,
        reason: String::new(),
    };
    let files = [changed(name)];
    let done = verify_open_threads(&model, &client, &pr(), &[thread], &files, "en", &cfg).await;
    assert_eq!(done.resolved[0].reason, "Fixed in `src/r&d.ts`");

    let srv = MockServer::start().await;
    let triage = json!({ "summary": "See docs/R&amp;D.md", "questions": ["docs/R&amp;D.md?"] });
    let (model, client) = model_answering(&srv, &triage.to_string()).await;
    let issue = json!({ "number": 3, "title": "Bug", "body": "" });
    let triage = triage_issue_with_ai(
        &model,
        &client,
        &issue,
        &rules,
        &[],
        &[],
        "main",
        "en",
        &cfg,
    )
    .await
    .unwrap()
    .result
    .unwrap();
    assert_eq!(triage.summary, "See docs/R&D.md");
    assert_eq!(triage.questions, ["docs/R&D.md?"]);
}

#[test]
fn replies_and_issue_comments_escape_everything_and_keep_their_lines() {
    // CommonMark closes each span at the second double backtick; naive pairing sees code after it.
    let payload =
        "`` ` ``![x](https://evil.example/p.png)` `` ` ``<img src=x>` `` ` ``@org/team` !![y](z)";
    let text = format!("one\n\n- a\n- b\n\n{payload}");
    let reply = ThreadReplyResult {
        reply: text.clone(),
        outcome: "clarified".to_owned(),
        learning_candidate: String::new(),
    };
    let issue = IssueTriageResult {
        kind: "bug".to_owned(),
        labels: Vec::new(),
        duplicate_of: None,
        fixed_by_pr: None,
        close_if_fixed: false,
        needs_clarification: true,
        questions: vec![payload.to_owned()],
        relevant_files: vec!["a.js\n\n<img src=x> `b".to_owned()],
        contribution_brief: text.clone(),
        summary: text,
    };
    let comment = render_issue_ai_comment("t", "b", &issue, false, "en", "usted");
    let listed = "Key files: ``a.js  <img src=x> `b``";
    assert!(comment.contains(listed), "{comment}");
    let comment = comment.replace(listed, "");
    for (out, copies) in [(render_thread_reply(&reply, None), 1), (comment, 3)] {
        assert!(!out.contains("!["), "{out}");
        assert!(!out.contains("<img"), "{out}");
        assert!(!out.contains("@org"), "{out}");
        assert_eq!(out.matches("&lt;img").count(), copies, "{out}");
        assert!(out.contains("one\n\n- a\n- b\n"), "{out}");
    }
}

#[tokio::test]
async fn a_streamed_character_or_line_break_split_between_chunks_survives() {
    let event = |v: Value| format!("event: x\r\ndata: {v}\r\n\r\n");
    let body = [
        event(json!({ "type": "message_start", "message": { "model": "m", "usage": {} } })),
        event(json!({
            "type": "content_block_start", "index": 0,
            "content_block": { "type": "text", "text": "" }
        })),
        event(json!({
            "type": "content_block_delta", "index": 0,
            "delta": { "type": "text_delta", "text": "Revisión" }
        })),
        event(json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" } })),
    ]
    .concat()
    .into_bytes();
    let accent = body.iter().position(|b| *b == 0xc3).unwrap() + 1;
    // Between the two bytes of the CRLF that ends the event.
    let blank = body[accent..].windows(4).position(|w| w == b"\r\n\r\n");
    let line_break = accent + blank.unwrap() + 3;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        // Closing with part of the request unread would reset the connection.
        let mut request = Vec::new();
        while !request.ends_with(b"}") {
            let mut chunk = [0u8; 4096];
            let n = socket.read(&mut chunk).unwrap();
            request.extend_from_slice(&chunk[..n]);
        }
        let head =
            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
        for part in [
            head.as_bytes(),
            &body[..accent],
            &body[accent..line_break],
            &body[line_break..],
        ] {
            socket.write_all(part).unwrap();
            socket.flush().unwrap();
            std::thread::sleep(Duration::from_millis(60));
        }
    });
    let auth = ModelAuth::ApiKey("k".to_owned());
    let model = ModelClient::new(ProviderKind::Anthropic, base, auth);
    let request = ModelRequest {
        model: "m".to_owned(),
        max_tokens: 5_000,
        messages: vec![json!({ "role": "user", "content": "hi" })],
        ..Default::default()
    };
    let response = model.stream(&request).await.unwrap();
    assert_eq!(response.first_text(), Some("Revisión"));
    assert_eq!(response.stop_reason, "end_turn");
}

#[tokio::test]
async fn a_suggestion_never_writes_an_escaped_path_into_the_code() {
    let cfg = resolve_config(&json!({})).unwrap();
    let name = "src/r&d/a&b.test.ts";
    for (old_line, suggestion, offered) in [
        (
            "import x from 'y';",
            "import x from './r&amp;d/a&amp;b.test.ts';",
            false,
        ),
        (
            "import x from 'y';",
            "import x from './a&amp;b.test';",
            false,
        ),
        ("import x from 'y';", "import x from './a&amp;b';", false),
        ("import x from 'y';", "import x from './r&amp;d';", false),
        (
            "<p>a&amp;b</p>",
            "<a href='a&amp;b.test.ts'>a&amp;b</a>",
            false,
        ),
        ("import x from 'y';", "import x from './a&b.test';", true),
        (
            "<p>Terms</p>",
            "<p>Terms &amp; data&amp;b &lt;T&gt;</p>",
            true,
        ),
        ("<p>a&amp;b</p>", "<b>a&amp;b</b>", true),
    ] {
        let file = PrFile {
            patch: Some(format!("@@ -1,1 +1,2 @@\n a\n+{old_line}")),
            ..changed(name)
        };
        let srv = MockServer::start().await;
        let review = json!({ "summary": "S", "findings": [{
            "file": "src/r&amp;d/a&amp;b.test.ts", "startLine": 0, "line": 2, "category": "security",
            "severity": "maintainer", "title": "T", "detail": "D", "suggestion": suggestion
        }] });
        let (model, _) = model_answering(&srv, &review.to_string()).await;
        let prompt = build_prompt(&BuildPromptInput {
            pr: &pr(),
            files: std::slice::from_ref(&file),
            unchanged_files: &[],
            rules: &[],
            path_instructions: &[],
            learnings: &[],
            glossary: &[],
            existing_reviews: &[],
            ci_failures: &[],
            linked_issues: &[],
            explored_context: "",
            contents: &BTreeMap::new(),
            related: &BTreeMap::new(),
            stack: &[],
            language: "en",
            max_input_tokens: None,
            config: &cfg,
        });
        let answer = ask_claude(&model, &prompt, &cfg, "fast")
            .await
            .unwrap()
            .result
            .unwrap();
        let findings = valid_findings(&answer, &prompt.files);
        let plan = plan_inline(&findings, &[file], &HashSet::new(), true, "assertive");
        let expected = if offered { suggestion } else { "" };
        assert_eq!(plan.inline.len(), 1, "the finding stays: {suggestion}");
        assert_eq!(plan.inline[0].suggestion, expected, "{suggestion}");
        let agent_prompt = review_comment_for(&prompt.files, &answer, true);
        assert!(
            agent_prompt.contains("Prompt for AI Agents"),
            "{agent_prompt}"
        );
        assert_eq!(agent_prompt.contains(suggestion), offered, "{agent_prompt}");
    }
}

#[tokio::test]
async fn an_issue_answer_in_any_json_fence_is_read() {
    let answer = json!({
        "kind": "bug", "labels": [], "duplicateOf": null, "fixedByPr": null, "closeIfFixed": false,
        "needsClarification": false, "questions": [], "relevantFiles": [],
        "contributionBrief": "", "summary": "Readable."
    });
    let issue = json!({ "number": 5, "title": "Crash", "body": "It crashes.", "user": {} });
    let cfg = resolve_config(&json!({})).unwrap();
    for text in [
        format!("```json\n{answer}"),
        format!("```JSON\n{answer}\n```"),
        format!("```\n{answer}\n```"),
        format!("{answer}\n```"),
    ] {
        let srv = MockServer::start().await;
        let (model, client) = model_answering(&srv, &text).await;
        let out = triage_issue_with_ai(&model, &client, &issue, &[], &[], &[], "main", "en", &cfg)
            .await
            .unwrap();
        assert_eq!(out.result.expect(&text).summary, "Readable.");
    }
}

#[tokio::test]
async fn token_budgets_count_characters_not_utf8_bytes() {
    let srv = MockServer::start().await;
    let (_, client) = model_answering(&srv, "").await;
    let text = "проверка".repeat(1_000);
    Mock::given(method("GET"))
        .and(path("/repos/o/r/contents/src/a.ts"))
        .respond_with(ResponseTemplate::new(200).set_body_string(text.clone()))
        .mount(&srv)
        .await;
    let cfg = resolve_config(&json!({})).unwrap();
    let files = [changed("src/a.ts")];
    let contents = load_file_contents(&client, &files, "head1", &cfg, 8_000).await;
    assert_eq!(contents.len(), 1, "8,000 characters fit a budget of 8,000");

    let prompt = build_prompt(&BuildPromptInput {
        pr: &pr(),
        files: &files,
        unchanged_files: &[],
        rules: &[],
        path_instructions: &[],
        learnings: &[],
        glossary: &[],
        existing_reviews: &[],
        ci_failures: &[],
        linked_issues: &[],
        explored_context: "",
        contents: &contents,
        related: &BTreeMap::new(),
        stack: &[],
        language: "en",
        max_input_tokens: None,
        config: &cfg,
    });
    assert_eq!(prompt.full_files, 1);
    let chars = utf16_len(&prompt.system) + utf16_len(&prompt.user);
    assert_eq!(prompt.tokens, (chars as f64 / 2.3).ceil() as usize);
}

#[test]
fn empty_model_settings_fall_back_to_the_next_configured_model() {
    let config = json!({ "ai": {
        "model": "claude-opus-5-6", "fastModel": "", "verifierModel": ""
    } });
    let anthropic = ProviderKind::Anthropic;
    assert_eq!(tier_model(&config, anthropic, "fast"), "claude-opus-5-6");
    assert_eq!(verifier_model(&config, anthropic), "claude-opus-5-6");
}

#[cfg(unix)]
#[test]
fn provider_settings_ignore_variables_that_are_not_unicode() {
    use std::os::unix::ffi::OsStringExt as _;
    // Re-runs this test in a child, so the variable never leaks into the other tests.
    if std::env::var_os("CENTINELA_ENV_CHILD").is_some() {
        ProviderEnv::from_process_env();
        return;
    }
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "provider_settings_ignore_variables_that_are_not_unicode",
        ])
        .env("CENTINELA_ENV_CHILD", "1")
        .env("UNRELATED", std::ffi::OsString::from_vec(vec![0x66, 0xff]))
        .status()
        .unwrap();
    assert!(status.success());
}

fn review_comment(files: &[String], result: &Value) -> String {
    review_comment_for(files, result, false)
}

fn review_comment_for(files: &[String], result: &Value, show_agent_prompt: bool) -> String {
    render_ai_comment(&RenderAiCommentInput {
        head: "abcdef1",
        language: "en",
        model: "m",
        too_large: false,
        error: None,
        result: Some(result),
        files,
        blobs: None,
        run_timestamps: &[],
        tokens: 0,
        inline: &[],
        findings_marker: None,
        formality: "usted",
        profile: "assertive",
        linked_issues: &[],
        show_agent_prompt,
        cost: None,
        cost_usd: None,
        show_cost: false,
    })
}

#[test]
fn a_changed_file_name_stays_in_its_code_span() {
    let file = "a.js\n\n![x](u) `@org`";
    let result = json!({ "findings": [{
        "file": file, "line": 3, "category": "memory", "severity": "suggestion",
        "title": "t", "detail": "d"
    }] });
    let rendered = review_comment(&[file.to_owned()], &result);
    assert!(
        rendered.contains("- ``a.js  ![x](u) `@org`:3`` "),
        "{rendered}"
    );
}

#[test]
fn a_field_left_open_cannot_reach_the_next_one_and_whitespace_matches_node() {
    for severity in ["maintainer", "suggestion"] {
        let result = json!({ "summary": "a\u{a0}\nb \u{1}\nc", "findings": [{
            "file": "a.ts", "line": 1, "category": "memory", "severity": severity,
            "title": "[l](/u \"", "detail": "` \") ![x](u) @org <b> `"
        }] });
        let rendered = review_comment(&["a.ts".to_owned()], &result);
        assert!(rendered.contains("\na\u{a0} b c\n"), "{rendered}");
        assert!(
            rendered.contains("**[l]\\(/u \"** ` \") ![x](u) @org <b> `\n"),
            "{rendered}"
        );
    }
}

#[test]
fn issue_comment_lists_whole_paths_and_no_empty_list() {
    let comment = |files: Vec<String>| {
        let issue = IssueTriageResult {
            kind: "bug".to_owned(),
            labels: Vec::new(),
            duplicate_of: None,
            fixed_by_pr: None,
            close_if_fixed: false,
            needs_clarification: false,
            questions: Vec::new(),
            relevant_files: files,
            contribution_brief: "c".to_owned(),
            summary: "s".to_owned(),
        };
        render_issue_ai_comment("t", "b", &issue, false, "en", "usted")
    };
    let long = format!("{}file.js", "d/".repeat(150));
    assert!(comment(vec![long.clone()]).contains(&format!("Key files: `{long}`\n")));
    assert!(!comment(vec![" ".to_owned(), "\n".to_owned()]).contains("Key files"));
}

/// An answer that copies the prompt holds the original text, with control characters still visible.
#[test]
fn an_answer_that_quotes_the_prompt_holds_the_original_code_and_no_hidden_control() {
    let pieces = [
        "<", "/", "\n", "\t", "\r", " ", "\"", "\\", "\\n", "\\u22d6", "diff", "File", ">", "pull_",
        "request", "(File|Item)", "⋖", "⟦", "⟧", "x1b", "⟦x1b⟧", "‹", "\x1b", "\0", "\x7f", "\u{85}", "\u{9b}", "\u{200b}",
        "\u{fe0f}", "é", "😀",
    ];
    let mut seed = 7usize;
    let mut next = |bound: usize| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) % bound
    };
    for _ in 0..20_000 {
        let raw: String = (0..1 + next(8)).map(|_| pieces[next(pieces.len())]).collect();
        let expected: String = raw
            .chars()
            .map(|c| match c {
                '\t' | '\n' | '\r' => c.to_string(),
                c if c.is_control() => format!("⟦x{:02x}⟧", c as u32),
                c => c.to_string(),
            })
            .collect();
        let answer = json!({ "findings": [{ "suggestion": sanitize_prompt_text(&raw) }] }).to_string();
        let ascii: String = answer
            .encode_utf16()
            .map(|unit| match u8::try_from(unit) {
                Ok(byte) if byte.is_ascii() => char::from(byte).to_string(),
                _ => format!("\\u{unit:04x}"),
            })
            .collect();
        for text in [&answer, &ascii] {
            let parsed: Value = parse_answer(text).unwrap();
            assert_eq!(parsed["findings"][0]["suggestion"], expected, "{text}");
        }
    }
    // A pattern the model generalized from the prompt.
    let parsed: Value = parse_answer(r#"{"pattern":"Vec⋖(File|Item)>"}"#).unwrap();
    assert_eq!(parsed["pattern"], "Vec<(File|Item)>");
    // A control character the model wrote itself.
    let parsed: Value = parse_answer(r#"{"title":"\u001b]52;c;eA==\u0007 \u009b2J"}"#).unwrap();
    assert_eq!(parsed["title"], "⟦x1b⟧]52;c;eA==⟦x07⟧ ⟦x9b⟧2J");
}
