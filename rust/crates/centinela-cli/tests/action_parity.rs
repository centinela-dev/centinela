//! Behavior `centinela action` must keep on its less common paths.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use centinela_ai::budget::utc_month_key;
use centinela_ai::review::read_ai_run_timestamps;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use wiremock::matchers::{body_partial_json, method, path, query_param};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};

async fn route(srv: &MockServer, verb: &str, at: &str, status: u16, body: Value) {
    Mock::given(method(verb))
        .and(path(at))
        .respond_with(ResponseTemplate::new(status).set_body_json(body))
        .mount(srv)
        .await;
}

/// A repository on `trunk` with the given config, where every write succeeds.
async fn repo(config: Value) -> MockServer {
    let srv = MockServer::start().await;
    route(
        &srv,
        "GET",
        "/repos/o/r",
        200,
        json!({ "default_branch": "trunk" }),
    )
    .await;
    let config_path = "/repos/o/r/contents/.github/centinela.json";
    route(&srv, "GET", config_path, 200, config).await;
    for verb in ["POST", "PATCH", "DELETE"] {
        Mock::given(method(verb))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "id": 1 })))
            .with_priority(9)
            .mount(&srv)
            .await;
    }
    srv
}

fn action(srv: &MockServer, args: &[&str], envs: &[(&str, &str)]) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_centinela"));
    cmd.env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("GITHUB_TOKEN", "gh-tok")
        .env("GITHUB_REPOSITORY", "o/r")
        .env("GITHUB_API_URL", srv.uri())
        .env("CENTINELA_BOT_LOGIN", "bot[bot]")
        .arg("action")
        .args(args)
        .envs(envs.iter().copied());
    cmd.output().expect("run centinela action")
}

/// Runs one webhook event, writing its payload to a file named after the test.
fn event(
    srv: &MockServer,
    test: &str,
    name: &str,
    payload: Value,
    envs: &[(&str, &str)],
) -> Output {
    let file = std::env::temp_dir().join(format!("centinela-{test}-{}.json", std::process::id()));
    std::fs::write(&file, payload.to_string()).unwrap();
    let mut all = vec![
        ("GITHUB_EVENT_NAME", name),
        ("GITHUB_EVENT_PATH", file.to_str().unwrap()),
    ];
    all.extend_from_slice(envs);
    let out = action(srv, &[], &all);
    let _ = std::fs::remove_file(&file);
    out
}

fn text(out: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

async fn writes(srv: &MockServer) -> Vec<Request> {
    let mut all = srv.received_requests().await.unwrap();
    all.retain(|r| r.method.as_str() != "GET" && r.url.path() != "/graphql");
    all
}

fn command_event(body: &str, association: &str) -> Value {
    json!({
        "action": "created",
        "issue": { "number": 5, "pull_request": {}, "user": { "login": "contrib" } },
        "comment": {
            "id": 50,
            "body": body,
            "author_association": association,
            "user": { "login": "someone", "type": "User" }
        }
    })
}

#[tokio::test]
async fn native_learn_distills_comments_and_regressions_and_opens_local_and_shared_prs() {
    let srv = MockServer::start().await;
    route(
        &srv,
        "GET",
        "/repos/o/r",
        200,
        json!({ "default_branch": "trunk", "private": true }),
    )
    .await;
    route(
        &srv,
        "GET",
        "/repos/o/r/contents/.github/centinela.json",
        200,
        json!({
            "learnings": {
                "shared": "o/shared-memory/learnings@main",
                "shareScope": "all"
            },
            "ai": {
                "provider": "openai",
                "fastModel": "gpt-4.1-mini"
            }
        }),
    )
    .await;
    route(
        &srv,
        "GET",
        "/repos/o/r/contents/.github/centinela/learnings.json",
        404,
        json!({}),
    )
    .await;
    route(
        &srv,
        "GET",
        "/repos/o/r/git/trees/trunk",
        200,
        json!({ "tree": [{ "type": "blob", "path": "src/app.ts" }] }),
    )
    .await;
    route(
        &srv,
        "GET",
        "/repos/o/shared-memory/contents/learnings/global.json",
        404,
        json!({}),
    )
    .await;
    route(
        &srv,
        "GET",
        "/repos/o/shared-memory/contents/learnings/stacks/typescript.json",
        404,
        json!({}),
    )
    .await;
    route(&srv, "GET", "/repos/o/shared-memory/contents", 200, json!([])).await;
    route(&srv, "GET", "/repos/o/r/commits", 200, json!([])).await;
    let recent_iso = centinela_core::time_util::epoch_ms_to_iso8601(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            - 86_400_000,
    )
    .unwrap();
    // Closed PRs for regression harvesting, plus open-PR lookup (empty -> create new PR).
    Mock::given(method("GET"))
        .and(path("/repos/o/r/pulls"))
        .and(query_param("state", "closed"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([
            {
                "number": 20,
                "title": "Revert \"Add query cache\" (#19)",
                "body": "Reverts #19",
                "merged_at": recent_iso,
                "merge_commit_sha": "1111111111"
            },
            {
                "number": 19,
                "title": "Add query cache",
                "body": "Cache queries",
                "merged_at": recent_iso,
                "merge_commit_sha": "2222222222"
            }
        ])))
        .mount(&srv)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/pulls"))
        .and(query_param("state", "open"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
        .mount(&srv)
        .await;
    route(
        &srv,
        "GET",
        "/repos/o/r/pulls/20/files",
        200,
        json!([{ "filename": "src/cache.ts", "status": "modified", "patch": "@@ -1 +1 @@\n-bad\n+good" }]),
    )
    .await;
    route(
        &srv,
        "GET",
        "/repos/o/r/pulls/19/files",
        200,
        json!([{ "filename": "src/cache.ts", "status": "modified", "patch": "@@ -1 +1 @@\n+bad" }]),
    )
    .await;
    route(
        &srv,
        "GET",
        "/repos/o/r/pulls/comments",
        200,
        json!([
            {
                "id": 100,
                "pull_request_url": "https://api.github.com/repos/o/r/pulls/18",
                "path": "src/db.ts",
                "body": "Always scope queries by tenantId and never skip transaction guards here.",
                "author_association": "OWNER",
                "user": { "login": "alice", "type": "User" }
            },
            {
                "id": 101,
                "pull_request_url": "https://api.github.com/repos/o/r/pulls/18",
                "path": "src/ui.ts",
                "body": "Never use left accent bars in any component across the app.",
                "author_association": "OWNER",
                "user": { "login": "alice", "type": "User" }
            }
        ]),
    )
    .await;

    // Mock branch/file/PR creation for local and shared repos.
    route(&srv, "GET", "/repos/o/r/git/ref/heads/chore%2Fcentinela-learnings", 404, json!({})).await;
    route(
        &srv,
        "GET",
        "/repos/o/r/git/ref/heads/trunk",
        200,
        json!({ "object": { "sha": "base-sha-1" } }),
    )
    .await;
    route(&srv, "POST", "/repos/o/r/git/refs", 201, json!({ "ref": "refs/heads/chore/centinela-learnings" })).await;
    route(&srv, "PUT", "/repos/o/r/contents/.github/centinela/learnings.json", 201, json!({ "content": {} })).await;
    route(
        &srv,
        "POST",
        "/repos/o/r/pulls",
        201,
        json!({ "html_url": "https://github.com/o/r/pull/91" }),
    )
    .await;

    let private_hash = &centinela_core::hash::sha256_hex("o/r")[..8];
    let shared_branch_enc = format!("chore%2Fcentinela-learnings-private-{private_hash}");
    route(
        &srv,
        "GET",
        &format!("/repos/o/shared-memory/git/ref/heads/{shared_branch_enc}"),
        404,
        json!({}),
    )
    .await;
    route(
        &srv,
        "GET",
        "/repos/o/shared-memory/git/ref/heads/main",
        200,
        json!({ "object": { "sha": "shared-base-1" } }),
    )
    .await;
    route(&srv, "POST", "/repos/o/shared-memory/git/refs", 201, json!({})).await;
    route(
        &srv,
        "PUT",
        "/repos/o/shared-memory/contents/learnings/global.json",
        201,
        json!({}),
    )
    .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/shared-memory/pulls"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
        .mount(&srv)
        .await;
    route(
        &srv,
        "POST",
        "/repos/o/shared-memory/pulls",
        201,
        json!({ "html_url": "https://github.com/o/shared-memory/pull/12" }),
    )
    .await;

    // Mock AI distiller responses: first call distills maintainer comments, second distills regressions.
    let signal_reply = json!({
        "candidates": [
            {
                "id": "scope-tenant-queries",
                "scope": "repo",
                "stacks": [],
                "paths": ["src/**"],
                "category": "security",
                "severity": "maintainer",
                "rule": "Always scope queries by tenantId.",
                "pattern": "(a+)+$",
                "sourcePr": 18
            },
            {
                "id": "no-left-accent-bars",
                "scope": "global",
                "stacks": [],
                "paths": ["src/**"],
                "category": "convention",
                "severity": "maintainer",
                "rule": "Never use left accent bars in UI components.",
                "pattern": "",
                "sourcePr": 18
            }
        ]
    });
    let regression_reply = json!({
        "learnings": [],
        "astGrepCandidates": [
            {
                "id": "no-unbounded-cache",
                "severity": "maintainer",
                "language": "typescript",
                "pattern": "new Map()",
                "message": "Bound cache size before merging.",
                "paths": ["src/**"],
                "sourcePr": 20,
                "regressedPr": 19
            }
        ],
        "pathInstructionCandidates": []
    });
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "choices": [{ "message": { "content": signal_reply.to_string() }, "finish_reason": "stop" }],
            "usage": { "prompt_tokens": 110, "completion_tokens": 60 }
        })))
        .up_to_n_times(1)
        .mount(&srv)
        .await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "choices": [{ "message": { "content": regression_reply.to_string() }, "finish_reason": "stop" }],
            "usage": { "prompt_tokens": 140, "completion_tokens": 50 }
        })))
        .up_to_n_times(1)
        .mount(&srv)
        .await;

    let out = action(
        &srv,
        &["--learn"],
        &[
            ("OPENAI_API_KEY", "sk-test"),
            ("OPENAI_BASE_URL", &srv.uri()),
        ],
    );
    let output = text(&out);
    assert!(out.status.success(), "{output}");
    assert!(output.contains("learn distiller usage: 110 input, 60 output tokens"), "{output}");
    assert!(output.contains("regression distiller usage: 140 input, 50 output tokens"), "{output}");
    assert!(output.contains("learn: pattern of \"scope-tenant-queries\" not used:"), "{output}");
    assert!(
        output.contains("+1 local, +1 shared, -0 retired, 0 promotable, 1 ast-grep, 0 path-instruction"),
        "{output}"
    );
    assert_eq!(model_calls(&srv).await, 2);

    let all_writes = writes(&srv).await;
    let local_pr = all_writes
        .iter()
        .find(|r| r.method.as_str() == "POST" && r.url.path() == "/repos/o/r/pulls")
        .expect("local learnings PR created");
    let local_pr_body: Value = serde_json::from_slice(&local_pr.body).unwrap();
    assert_eq!(local_pr_body["head"], "chore/centinela-learnings");
    assert!(local_pr_body["body"].as_str().unwrap().contains("no-unbounded-cache"));

    let shared_pr = all_writes
        .iter()
        .find(|r| r.method.as_str() == "POST" && r.url.path() == "/repos/o/shared-memory/pulls")
        .expect("shared learnings PR created");
    let shared_pr_body: Value = serde_json::from_slice(&shared_pr.body).unwrap();
    assert_eq!(
        shared_pr_body["head"],
        format!("chore/centinela-learnings-private-{private_hash}")
    );
    assert!(
        shared_pr_body["body"]
            .as_str()
            .unwrap()
            .contains("private repository")
    );
}

const LOCAL_STORE: &str = "/repos/o/r/contents/.github/centinela/learnings.json";
const HUB_GLOBAL: &str = "/repos/o/hub/contents/learnings/global.json";
const HUB_ROOT: &str = "/repos/o/hub/contents";
const HUB_GO: &str = "/repos/o/hub/contents/learnings/stacks/go.json";

fn public_repo() -> Value {
    json!({ "default_branch": "trunk", "private": false })
}

/// The store committed by the write to `at`.
fn stored(all: &[Request], at: &str) -> Option<String> {
    let put = all.iter().find(|r| r.method.as_str() == "PUT" && r.url.path() == at)?;
    let body: Value = serde_json::from_slice(&put.body).unwrap();
    Some(String::from_utf8(BASE64.decode(body["content"].as_str().unwrap()).unwrap()).unwrap())
}

/// A TypeScript repository with a shared hub and one maintainer comment about a Go topic.
async fn learning_repo() -> MockServer {
    let srv = repo(json!({ "learnings": { "shared": "o/hub/learnings@main" } })).await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r"))
        .respond_with(ResponseTemplate::new(200).set_body_json(public_repo()))
        .with_priority(4)
        .mount(&srv)
        .await;
    let tree = json!({ "tree": [{ "type": "blob", "path": "src/app.ts" }] });
    route(&srv, "GET", "/repos/o/r/git/trees/trunk", 200, tree).await;
    route(&srv, "GET", "/repos/o/r/commits", 200, json!([])).await;
    route(&srv, "GET", "/repos/o/r/pulls", 200, json!([])).await;
    let comment = json!({
        "id": 1,
        "pull_request_url": "https://api.github.com/repos/o/r/pulls/18",
        "path": "worker.go",
        "body": "Always release the mutex before waiting on another worker.",
        "author_association": "OWNER",
        "user": { "login": "alice", "type": "User" }
    });
    route(&srv, "GET", "/repos/o/r/pulls/comments", 200, json!([comment])).await;
    let go_store = json!({ "version": 1, "learnings": [{
        "id": "close-channels", "scope": "stack", "stacks": ["go"], "rule": "Close channels.",
        "stats": { "byRepo": { "api": { "shown": 5, "accepted": 1, "dismissed": 0 } } }
    }] });
    route(&srv, "GET", HUB_GO, 200, go_store).await;
    route(&srv, "GET", HUB_ROOT, 200, json!([])).await;
    for at in [LOCAL_STORE, HUB_GLOBAL, "/repos/o/hub/contents/learnings/stacks/javascript.json",
        "/repos/o/hub/contents/learnings/stacks/typescript.json"] {
        route(&srv, "GET", at, 404, json!({})).await;
    }
    let branch = json!({ "object": { "sha": "base" } });
    route(&srv, "GET", "/repos/o/hub/git/ref/heads/chore%2Fcentinela-learnings-r", 200, branch).await;
    route(&srv, "GET", "/repos/o/hub/pulls", 200, json!([])).await;
    route(&srv, "PUT", HUB_GO, 200, json!({})).await;
    srv
}

#[tokio::test]
async fn learning_keeps_the_shared_rules_of_a_stack_the_repository_does_not_use() {
    let srv = learning_repo().await;
    let out = action(&srv, &["--learn"], &[]);
    assert!(out.status.success(), "{}", text(&out));
    let all = writes(&srv).await;
    let stored = stored(&all, HUB_GO).expect("hub file written");
    assert!(stored.contains("close-channels") && stored.contains("mutex"), "{stored}");
    assert!(stored.contains("\"shown\": 5,"), "{stored}");
    let requests = srv.received_requests().await.unwrap();
    let checks = requests.iter().filter(|r| r.url.path() == HUB_ROOT).count();
    assert_eq!(checks, 1, "several hub files are missing, the hub is checked once");
}

#[tokio::test]
async fn learning_keeps_rules_in_the_repository_only_when_there_is_no_hub() {
    let comment = |id: u64, path: &str, body: &str| {
        json!({
            "id": id, "path": path, "body": body, "author_association": "OWNER",
            "pull_request_url": "https://api.github.com/repos/o/r/pulls/18",
            "user": { "login": "alice", "type": "User" }
        })
    };
    // One rule for every repository and one for a stack this repository does not use.
    let comments = json!([
        comment(1, "src/app.ts", "Never merge a hollow test that cannot fail."),
        comment(2, "worker.go", "Always release the mutex before waiting on another worker."),
    ]);
    for config in [json!({}), json!({ "learnings": { "shared": "" } })] {
        let srv = learning_repo().await;
        let branch = json!({ "object": { "sha": "base" } });
        for (verb, at, body) in [
            ("GET", "/repos/o/r/contents/.github/centinela.json", config.clone()),
            ("GET", "/repos/o/r/pulls/comments", comments.clone()),
            ("GET", "/repos/o/r/git/ref/heads/chore%2Fcentinela-learnings", branch),
            ("PUT", LOCAL_STORE, json!({})),
        ] {
            Mock::given(method(verb))
                .and(path(at))
                .respond_with(ResponseTemplate::new(200).set_body_json(body))
                .with_priority(1)
                .mount(&srv)
                .await;
        }
        let out = action(&srv, &["--learn"], &[]);
        assert!(out.status.success(), "{config}: {}", text(&out));
        assert!(text(&out).contains("+2 local, +0 shared"), "{config}: {}", text(&out));
        let all = writes(&srv).await;
        let store = stored(&all, LOCAL_STORE).expect("local store written");
        let store: Value = serde_json::from_str(&store).unwrap();
        let rules: Vec<_> = store["learnings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["rule"].as_str().unwrap(), r["scope"].as_str().unwrap(), r["paths"].clone()))
            .collect();
        assert_eq!(
            rules,
            [
                ("Never merge a hollow test that cannot fail.", "repo", json!(["src/**"])),
                ("Always release the mutex before waiting on another worker.", "repo", json!(["worker.go"])),
            ],
            "{config}"
        );
        let pr = all
            .iter()
            .find(|r| r.method.as_str() == "POST" && r.url.path() == "/repos/o/r/pulls")
            .expect("learning PR opened");
        let pr = String::from_utf8_lossy(&pr.body);
        assert!(pr.contains("hollow test") && pr.contains("mutex"), "{pr}");
    }

    let srv = learning_repo().await;
    let out = action(&srv, &["--learn"], &[]);
    assert!(out.status.success(), "{}", text(&out));
    assert!(text(&out).contains("+0 local, +1 shared"), "{}", text(&out));
    let all = writes(&srv).await;
    assert!(stored(&all, HUB_GO).expect("hub file written").contains("mutex"));
    assert!(stored(&all, LOCAL_STORE).is_none());
}

#[tokio::test]
async fn learning_writes_nothing_when_its_inputs_cannot_be_read() {
    for (at, status, body) in [
        (LOCAL_STORE, 500, "{}"),
        (LOCAL_STORE, 200, "{ \"learnings\": ["),
        (HUB_GLOBAL, 403, "{}"),
        (HUB_GO, 500, "{}"),
        // A hidden hub or a missing ref answers 404 to the file and to the hub itself.
        (HUB_ROOT, 404, "{}"),
        (LOCAL_STORE, 200, "{ \"learnings\": { \"a\": { \"rule\": \"r\" } } }"),
        (LOCAL_STORE, 200, "{ \"learnings\": [{ \"rule\": \"no id\" }] }"),
        (LOCAL_STORE, 200, "{ \"suppressions\": [{ \"ruleId\": \"no-id\" }] }"),
        (HUB_GLOBAL, 200, "{ \"learnings\": null }"),
        (HUB_GO, 200, "{ \"learnings\": [{ \"id\": \"no-rule\" }] }"),
        (LOCAL_STORE, 200, "{ \"rules\": [{ \"id\": \"kept\" }] }"),
        (HUB_GLOBAL, 200, "{ \"learnings\": [], \"glossary\": [] }"),
        (LOCAL_STORE, 200, "{ \"lastHarvestAt\": \"2026-12-01T00:00:00Z\", \"learning\": [{ \"id\": \"kept\" }] }"),
        (HUB_GLOBAL, 200, "{ \"suppressions\": [], \"rules\": [{ \"id\": \"kept\" }] }"),
        ("/repos/o/r/pulls/comments", 500, "{}"),
    ] {
        let srv = learning_repo().await;
        Mock::given(method("GET"))
            .and(path(at))
            .respond_with(ResponseTemplate::new(status).set_body_string(body))
            .with_priority(1)
            .mount(&srv)
            .await;
        let out = action(&srv, &["--learn"], &[]);
        assert!(!out.status.success(), "{at} {status}: {}", text(&out));
        assert!(writes(&srv).await.is_empty(), "{at} {status} must stop before any write");
    }
}

#[tokio::test]
async fn learning_stops_when_the_repository_tree_cannot_be_read() {
    let srv = learning_repo().await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/git/trees/trunk"))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({ "message": "tree error" })))
        .with_priority(1)
        .mount(&srv)
        .await;
    let out = action(&srv, &["--learn"], &[]);
    assert!(!out.status.success(), "{}", text(&out));
    assert!(text(&out).contains("could not read the repository tree"), "{}", text(&out));
    assert!(writes(&srv).await.is_empty());
}

#[tokio::test]
async fn learning_shares_nothing_when_the_repository_may_be_private() {
    let unknown = json!({ "default_branch": "trunk" });
    for (status, body, args, expected) in [
        (500, json!({}), &["--learn"][..], "could not read the repository"),
        (200, unknown, &["--learn", "--dry-run"][..], "+1 local, +0 shared"),
    ] {
        let srv = learning_repo().await;
        // The config read gets the first answer, so only the learning pass sees the second one.
        for (status, body, priority, times) in [(200, public_repo(), 1, 1), (status, body, 2, 99)] {
            Mock::given(method("GET"))
                .and(path("/repos/o/r"))
                .respond_with(ResponseTemplate::new(status).set_body_json(body))
                .up_to_n_times(times)
                .with_priority(priority)
                .mount(&srv)
                .await;
        }
        let out = action(&srv, args, &[]);
        assert_eq!(out.status.success(), status == 200, "{}", text(&out));
        assert!(text(&out).contains(expected), "{}", text(&out));
        assert!(writes(&srv).await.is_empty(), "{}", text(&out));
    }
}

const PRIVATE_STORE: &str = "/repos/acme/secret-billing/contents/.github/centinela/learnings.json";

fn candidate(id: &str, rule: &str, pattern: &str) -> Value {
    json!({
        "id": id, "scope": "global", "stacks": [], "paths": ["src/**"], "category": "convention",
        "severity": "maintainer", "rule": rule, "pattern": pattern, "sourcePr": 18
    })
}

/// Runs `--learn` in the private repository `acme/secret-billing`, with the model answering
/// `reply` and the hub holding `hub`, and returns the log and every write.
async fn learn_in_private_repo(
    reply: &Value,
    private: Value,
    hub: Option<&Value>,
) -> (String, Vec<Request>) {
    learn_with_scope("all", reply, private, hub, &[]).await
}

/// `learn_in_private_repo` with a share scope and more hub files.
async fn learn_with_scope(
    share_scope: &str,
    reply: &Value,
    private: Value,
    hub: Option<&Value>,
    hub_files: &[(&str, Value)],
) -> (String, Vec<Request>) {
    const REPO: &str = "/repos/acme/secret-billing";
    let label = format!("private-{}", &centinela_core::hash::sha256_hex("acme/secret-billing")[..8]);
    let srv = MockServer::start().await;
    let config = json!({
        "learnings": { "shared": "o/hub/learnings@main", "shareScope": share_scope, "privatePatterns": private },
        "ai": { "provider": "openai", "fastModel": "gpt-4.1-mini" }
    });
    let comment = json!({
        "id": 1, "path": "src/a.ts", "author_association": "OWNER",
        "body": "Never use left accent bars in any part of the interface.",
        "user": { "login": "alice", "type": "User" }
    });
    let model = json!({
        "choices": [{ "message": { "content": reply.to_string() }, "finish_reason": "stop" }]
    });
    let hub_status = if hub.is_some() { 200 } else { 404 };
    let branch = json!({ "object": { "sha": "base" } });
    for (verb, at, status, body) in [
        ("GET", REPO.to_owned(), 200, json!({ "default_branch": "trunk", "private": true })),
        ("GET", format!("{REPO}/contents/.github/centinela.json"), 200, config),
        ("GET", PRIVATE_STORE.to_owned(), 404, json!({})),
        ("PUT", PRIVATE_STORE.to_owned(), 200, json!({})),
        ("GET", format!("{REPO}/git/trees/trunk"), 200, json!({ "tree": [] })),
        ("GET", format!("{REPO}/commits"), 200, json!([])),
        ("GET", format!("{REPO}/pulls"), 200, json!([])),
        ("POST", format!("{REPO}/pulls"), 200, json!({})),
        ("GET", format!("{REPO}/pulls/comments"), 200, json!([comment])),
        ("GET", format!("{REPO}/git/ref/heads/chore%2Fcentinela-learnings"), 200, branch.clone()),
        ("GET", HUB_ROOT.to_owned(), 200, json!([])),
        ("GET", HUB_GLOBAL.to_owned(), hub_status, hub.cloned().unwrap_or(json!({}))),
        ("PUT", HUB_GLOBAL.to_owned(), 200, json!({})),
        ("GET", format!("/repos/o/hub/git/ref/heads/chore%2Fcentinela-learnings-{label}"), 200, branch),
        ("GET", "/repos/o/hub/pulls".to_owned(), 200, json!([])),
        ("POST", "/repos/o/hub/pulls".to_owned(), 200, json!({})),
        ("POST", "/chat/completions".to_owned(), 200, model),
    ] {
        route(&srv, verb, &at, status, body).await;
    }
    for (at, body) in hub_files {
        route(&srv, "GET", at, 200, body.clone()).await;
        route(&srv, "PUT", at, 200, json!({})).await;
    }
    let uri = srv.uri();
    let envs = [
        ("GITHUB_REPOSITORY", "acme/secret-billing"),
        ("OPENAI_API_KEY", "sk-test"),
        ("OPENAI_BASE_URL", uri.as_str()),
    ];
    let out = action(&srv, &["--learn"], &envs);
    assert!(out.status.success(), "{}", text(&out));
    (text(&out), writes(&srv).await)
}

#[tokio::test]
async fn rules_that_name_private_things_in_other_ways_stay_in_the_repository() {
    let mut table = candidate("table-rows", "Lock rows of SecretBillingTable first.", "");
    table["paths"] = json!(["db/**"]);
    let mut folder = candidate("folder-rule", "Keep handlers thin.", "");
    folder["paths"] = json!(["src/secret_billing/**"]);
    let kept = [
        candidate("quantifier", "Name the client consistently.", "secret[-_]{0,1}billing"),
        table,
        folder,
        candidate("zebra-client", "Close every client.", ""),
        candidate("client-timeout", "Set a client timeout.", "Zebra\\.Internal\\("),
        candidate("word-boundary", "Batch the queries.", r"\bYak\b\.query\("),
        candidate("ranged-letter", "Keep one factory.", "secret-bil{1,2}ing"),
        candidate("optional-letter", "Keep one builder.", r"secrets?-billing\.build"),
        candidate("windows-path", r"Keep src\SecretBilling\Api thin.", ""),
        candidate("numbered-client", "Close every SecretBilling2Client.", ""),
        candidate("quoted-regex", r"Never match `[Ss]ecret\s[Bb]illing` in a log.", ""),
        candidate("escaped-backslash", "Keep the import order.", r"src\\Zebra\.Internal\("),
    ];
    let shared = [
        candidate("observer-cleanup", "Disconnect every observer on teardown.", ""),
        // A generated id is only a hash, whatever a ticket-shaped private pattern sees in it.
        candidate("learned-3a2d000000", "Never use left accent bars.", ""),
        candidate("list-guard", "Why retry? Check the list once.", r"items?\.length"),
        candidate("secret-billing-tests", "Never write a hollow test.", ""),
    ];
    let reply = json!({ "candidates": kept.iter().chain(&shared).collect::<Vec<_>>() });
    let private = json!(["zebra-client", r"zebra\.internal", r"\byak\b", r"\b[A-Z]{2,}-\d+"]);

    let (_, all) = learn_in_private_repo(&reply, private.clone(), None).await;
    let hub: Value = serde_json::from_str(&stored(&all, HUB_GLOBAL).expect("hub written")).unwrap();
    let ids: Vec<&str> = hub["learnings"].as_array().unwrap().iter().filter_map(|l| l["id"].as_str()).collect();
    let hashed = centinela_core::learnings::learning_id("secret-billing-tests");
    assert_eq!(ids, ["observer-cleanup", "learned-3a2d000000", "list-guard", hashed.as_str()], "{hub}");
    for request in all.iter().filter(|r| r.url.path().starts_with("/repos/o/hub/")) {
        let sent = format!("{} {}", request.url, String::from_utf8_lossy(&request.body));
        assert!(!sent.to_lowercase().contains("billing"), "{sent}");
    }
    assert!(!hub.to_string().to_lowercase().contains("billing"), "{hub}");
    let local = stored(&all, PRIVATE_STORE).expect("local store written");
    for rule in &kept {
        assert!(local.contains(rule["id"].as_str().unwrap()), "{rule} is not in {local}");
    }

    let (_, repeat) = learn_in_private_repo(&reply, private.clone(), Some(&hub)).await;
    assert!(stored(&repeat, HUB_GLOBAL).is_none(), "the hub already has every shared rule");

    // Rules the hub already holds are not copied into the repository once they must stay local.
    let (_, again) = learn_in_private_repo(&reply, private, Some(&json!({ "learnings": kept }))).await;
    let local = stored(&again, PRIVATE_STORE).unwrap_or_default();
    for rule in &kept {
        assert!(!local.contains(rule["id"].as_str().unwrap()), "{rule} was copied to {local}");
    }
}

#[tokio::test]
async fn a_private_pattern_that_does_not_compile_keeps_every_rule_local() {
    let reply = json!({ "candidates": [candidate("zebra-teardown", "Close every Zebra client.", "")] });
    let private = json!(["zebra(?!fish)"]);
    let (log, all) = learn_in_private_repo(&reply, private, None).await;
    // The pattern is private: the log names only its position.
    assert!(log.contains("learnings.privatePatterns[0] does not compile"), "{log}");
    assert!(!log.to_lowercase().contains("zebra"), "{log}");
    assert!(stored(&all, HUB_GLOBAL).is_none(), "{log}");
    let local = stored(&all, PRIVATE_STORE).expect("local store written");
    assert!(local.contains("zebra-teardown"), "{local}");
}

#[tokio::test]
async fn the_model_is_told_only_the_hub_rules_reviews_apply() {
    let mut held = json!([
        candidate("live-rule", "Close every client.", ""),
        candidate("retired-rule", "Set a client timeout.", ""),
        candidate("swift-rule", "Mark views as main actor.", ""),
    ]);
    held[1]["status"] = json!("retired");
    held[2]["scope"] = json!("stack");
    held[2]["stacks"] = json!(["swift"]);
    let reply = json!({ "candidates": [] });
    let hub = json!({ "learnings": held });
    let (log, all) = learn_in_private_repo(&reply, json!([]), Some(&hub)).await;
    let asked = all.iter().find(|r| r.url.path() == "/chat/completions").expect("model asked");
    let prompt = String::from_utf8_lossy(&asked.body);
    assert!(prompt.contains("live-rule"), "{log}");
    assert!(!prompt.contains("retired-rule") && !prompt.contains("swift-rule"), "{prompt}");
}

#[tokio::test]
async fn a_retired_hub_rule_is_named_to_the_model_only_when_the_run_can_share() {
    let mut retired = candidate("retired-rule", "Set a client timeout.", "");
    retired["status"] = json!("retired");
    let muted = candidate("muted-rule", "Sort every import.", "");
    let hub = json!({
        "learnings": [retired, muted], "suppressions": [{ "id": "s", "learningId": "muted-rule" }]
    });
    let new = candidate("retired-rule", "Set a client timeout.", "");
    let fresh = candidate("fresh-rule", "Close every client.", "");
    let reply = json!({ "candidates": [new, fresh] });
    for (scope, shares) in [("all", true), ("public-only", false)] {
        let (log, all) = learn_with_scope(scope, &reply, json!([]), Some(&hub), &[]).await;
        let asked = all.iter().find(|r| r.url.path() == "/chat/completions").expect("model asked");
        let prompt = String::from_utf8_lossy(&asked.body);
        for line in ["[global, retired] Set a client timeout.", "[global, suppressed] Sort every import."] {
            assert_eq!(prompt.contains(line), shares, "{scope}: {prompt}");
        }
        assert_eq!(prompt.contains("Do not propose them again"), shares, "{scope}: {prompt}");
        let hub = stored(&all, HUB_GLOBAL).unwrap_or_default();
        assert_eq!(hub.contains("fresh-rule"), shares, "{scope}: {log}");
        assert_eq!(hub.matches("Set a client timeout.").count(), usize::from(shares), "{hub}");
        let local = stored(&all, PRIVATE_STORE).unwrap_or_default();
        assert_eq!(local.contains("retired-rule"), !shares, "{scope}: {log}");
    }
}

#[tokio::test]
async fn a_hub_file_first_needed_after_a_second_plan_is_read_before_it_is_written() {
    const REACT: &str = "/repos/o/hub/contents/learnings/stacks/react.json";
    const SWIFT: &str = "/repos/o/hub/contents/learnings/stacks/swift.json";
    let retired = json!({ "id": "old-name", "status": "retired", "rule": "Memoize with useMemo." });
    let files = [
        (REACT, json!({ "learnings": [retired] })),
        (SWIFT, json!({ "learnings": [{ "id": "kept", "rule": "Keep views small." }] })),
    ];
    // The first rule is dropped once `react.json` is read, which frees its id for the second.
    let reply = json!({ "candidates": [
        candidate("shared-id", "Memoize with useMemo.", ""),
        candidate("shared-id", "Mark views with MainActor.", ""),
    ] });
    let (log, all) = learn_with_scope("all", &reply, json!([]), None, &files).await;
    assert!(stored(&all, REACT).is_none(), "{log}");
    let swift = stored(&all, SWIFT).expect("swift rules written");
    assert!(swift.contains("Keep views small.") && swift.contains("MainActor"), "{swift}");
}

/// `learning_repo` where the run cannot share: private with `public-only`, or `shareScope: off`.
async fn unshareable_repo(private: bool, share_scope: &str, local: Value) -> MockServer {
    let srv = learning_repo().await;
    let config = json!({ "learnings": { "shared": "o/hub/learnings@main", "shareScope": share_scope } });
    let branch = json!({ "object": { "sha": "base" } });
    for (verb, at, body) in [
        ("GET", "/repos/o/r", json!({ "default_branch": "trunk", "private": private })),
        ("GET", "/repos/o/r/contents/.github/centinela.json", config),
        ("GET", LOCAL_STORE, local),
        ("PUT", LOCAL_STORE, json!({})),
        ("GET", "/repos/o/r/git/ref/heads/chore%2Fcentinela-learnings", branch),
    ] {
        Mock::given(method(verb))
            .and(path(at))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .with_priority(1)
            .mount(&srv)
            .await;
    }
    srv
}

#[tokio::test]
async fn an_unreadable_hub_only_warns_a_run_that_cannot_share() {
    // A store may hold only suppressions, or nothing at all.
    let suppressions = json!({ "version": 1, "suppressions": [{ "id": "s1", "ruleId": "todo" }] });
    for (private, share_scope, local, broken, status) in [
        (true, "public-only", suppressions.clone(), "^/repos/o/hub", 404),
        (false, "off", json!({}), "^/repos/o/hub", 404),
        (true, "public-only", suppressions, "^/repos/o/hub/contents/learnings/global.json", 500),
    ] {
        let srv = unshareable_repo(private, share_scope, local).await;
        Mock::given(wiremock::matchers::path_regex(broken))
            .respond_with(ResponseTemplate::new(status))
            .with_priority(1)
            .mount(&srv)
            .await;
        let out = action(&srv, &["--learn"], &[]);
        assert!(out.status.success(), "{share_scope} {status}: {}", text(&out));
        assert!(text(&out).contains("learn: warning:"), "{}", text(&out));
        let all = writes(&srv).await;
        let local = stored(&all, LOCAL_STORE).expect("local store written");
        assert!(local.contains("mutex"), "{share_scope}: {local}");
        assert!(!all.iter().any(|r| r.url.path().starts_with("/repos/o/hub")));
    }
}

#[tokio::test]
async fn a_run_that_cannot_share_still_knows_the_hub_rules() {
    let body = "Always release the mutex before waiting on another worker.";
    let held = json!({ "learnings": [{
        "id": centinela_core::learnings::learning_id(&format!("worker.go:{body}")),
        "scope": "global", "severity": "maintainer", "rule": body, "paths": ["worker.go"]
    }] });
    // In the second case `global.json` is missing and the hub check fails; other files still count.
    for (file, root_status) in
        [(HUB_GLOBAL, 200), ("/repos/o/hub/contents/learnings/stacks/typescript.json", 500)]
    {
        let srv = unshareable_repo(true, "public-only", json!({})).await;
        for (at, status, body) in [(file, 200, &held), (HUB_ROOT, root_status, &json!([]))] {
            Mock::given(method("GET"))
                .and(path(at))
                .respond_with(ResponseTemplate::new(status).set_body_json(body))
                .with_priority(1)
                .mount(&srv)
                .await;
        }
        let out = action(&srv, &["--learn"], &[]);
        assert!(out.status.success(), "{}", text(&out));
        assert!(text(&out).contains("learn: skipped 1 rule(s)"), "{}", text(&out));
        assert!(writes(&srv).await.is_empty(), "{}", text(&out));
    }
}

#[tokio::test]
async fn learn_command_and_label_run_natively_without_node() {
    let srv = repo(json!({})).await;
    route(&srv, "GET", "/repos/o/r/contents/.github/centinela/learnings.json", 404, json!({})).await;
    route(&srv, "GET", "/repos/o/r/git/trees/trunk", 200, json!({ "tree": [] })).await;
    route(&srv, "GET", "/repos/o/r/commits", 200, json!([])).await;
    route(&srv, "GET", "/repos/o/r/pulls", 200, json!([])).await;
    route(&srv, "GET", "/repos/o/r/pulls/comments", 200, json!([])).await;

    // Deliberately point CENTINELA_NODE_BIN at `false` to prove Node is never spawned.
    let no_node = [("CENTINELA_NODE_BIN", "false")];
    let cmd_out = event(
        &srv,
        "learn-cmd",
        "issue_comment",
        command_event("/centinela learn", "OWNER"),
        &no_node,
    );
    assert!(cmd_out.status.success(), "{}", text(&cmd_out));
    assert!(text(&cmd_out).contains("learn: scanned 0 PRs"), "{}", text(&cmd_out));

    let all_writes = writes(&srv).await;
    assert!(
        all_writes.iter().any(|r| {
            r.method.as_str() == "POST"
                && r.url.path() == "/repos/o/r/issues/5/comments"
                && String::from_utf8_lossy(&r.body).contains("No new learnings")
        }),
        "expected /centinela learn reply comment"
    );
    assert!(
        all_writes.iter().any(|r| {
            r.method.as_str() == "POST"
                && r.url.path() == "/repos/o/r/issues/comments/50/reactions"
                && String::from_utf8_lossy(&r.body).contains("\"+1\"")
        }),
        "expected +1 reaction on /centinela learn"
    );

    // Label `centinela: learn` on an issue runs natively and removes the label.
    let label_payload = json!({
        "action": "labeled",
        "label": { "name": "centinela: learn" },
        "issue": { "number": 8, "user": { "login": "contrib" } }
    });
    let label_out = event(&srv, "learn-label", "issues", label_payload, &no_node);
    assert!(label_out.status.success(), "{}", text(&label_out));
    assert!(text(&label_out).contains("learn: scanned 0 PRs"), "{}", text(&label_out));
    let label_writes = writes(&srv).await;
    assert!(
        label_writes.iter().any(|r| {
            r.method.as_str() == "DELETE"
                && r.url.path().starts_with("/repos/o/r/issues/8/labels/")
        }),
        "expected centinela: learn label to be removed after running"
    );
}

#[tokio::test]
async fn a_failed_permission_lookup_never_grants_maintainer_commands() {
    let srv = repo(json!({})).await;
    route(
        &srv,
        "GET",
        "/repos/o/r/collaborators/someone/permission",
        500,
        json!({}),
    )
    .await;
    let comment = command_event("/centinela pause", "COLLABORATOR");
    let out = event(&srv, "perm", "issue_comment", comment, &[]);
    assert!(
        text(&out).contains("may not run Centinela commands"),
        "{}",
        text(&out)
    );
    assert!(writes(&srv).await.is_empty());
}

#[tokio::test]
async fn lifecycle_stops_when_the_timeline_is_unreadable_instead_of_reminding_again() {
    let srv = repo(json!({ "lifecycle": { "remindAfterDays": 7 } })).await;
    let waiting = json!([{
        "number": 21,
        "title": "fix: stale",
        "created_at": "2020-01-01T00:00:00Z",
        "author_association": "CONTRIBUTOR",
        "user": { "login": "contrib", "type": "User" },
        "labels": [{ "name": "status: waiting-on-author" }]
    }]);
    route(&srv, "GET", "/repos/o/r/issues", 200, waiting).await;
    route(&srv, "GET", "/repos/o/r/issues/21/timeline", 502, json!({})).await;
    let out = action(&srv, &["--lifecycle"], &[]);
    assert!(!out.status.success());
    assert!(
        !writes(&srv)
            .await
            .iter()
            .any(|r| r.url.path().contains("/comments"))
    );
}

#[tokio::test]
async fn the_daily_pass_reviews_items_opened_before_centinela() {
    let srv = repo(json!({})).await;
    let issue = json!({
        "number": 30,
        "state": "open",
        "title": "bug",
        "body": "",
        "author_association": "FIRST_TIMER",
        "user": { "login": "contrib", "type": "User" },
        "labels": [{ "name": "bug" }]
    });
    Mock::given(method("GET"))
        .and(path("/repos/o/r/issues"))
        .and(query_param("sort", "created"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([issue])))
        .mount(&srv)
        .await;
    route(&srv, "GET", "/repos/o/r/issues", 200, json!([])).await;
    route(&srv, "GET", "/repos/o/r/issues/30", 200, issue.clone()).await;
    route(&srv, "GET", "/repos/o/r/issues/30/comments", 200, json!([])).await;
    let tree = json!({ "tree": [{ "type": "blob", "path": "CONTRIBUTING.md" }] });
    route(&srv, "GET", "/repos/o/r/git/trees/trunk", 200, tree).await;

    let out = action(&srv, &["--lifecycle"], &[]);
    assert!(text(&out).contains("backfill: 1 item(s)"), "{}", text(&out));
    let sent = writes(&srv).await;
    let comment = sent
        .iter()
        .find(|r| r.url.path() == "/repos/o/r/issues/30/comments")
        .expect("review comment");
    assert!(String::from_utf8_lossy(&comment.body).contains("CONTRIBUTING.md"));
}

#[tokio::test]
async fn the_ai_triage_label_runs_ai_and_is_removed_even_when_the_model_fails() {
    let srv = repo(json!({})).await;
    let issue = json!({
        "number": 12,
        "state": "open",
        "title": "Crash on start",
        "body": "It crashes.",
        "author_association": "OWNER",
        "user": { "login": "maint", "type": "User" },
        "labels": [{ "name": "centinela: triage" }]
    });
    route(&srv, "GET", "/repos/o/r/issues/12", 200, issue).await;
    route(&srv, "GET", "/repos/o/r/issues/12/comments", 200, json!([])).await;
    route(&srv, "POST", "/chat/completions", 500, json!({})).await;
    let defaults: Value =
        serde_json::from_str(include_str!("../../centinela-core/defaults.json")).unwrap();
    let label = defaults["labels"]["aiTriage"]["name"].as_str().unwrap();
    let payload = json!({
        "action": "labeled",
        "issue": { "number": 12 },
        "label": { "name": label }
    });
    let envs = [("OPENAI_API_KEY", "k"), ("OPENAI_BASE_URL", &srv.uri())];
    let out = event(&srv, "label", "issues", payload, &envs);
    assert!(out.status.success(), "{}", text(&out));
    let sent = writes(&srv).await;
    assert!(
        sent.iter().any(|r| r.url.path() == "/chat/completions"),
        "{}",
        text(&out)
    );
    assert!(
        sent.iter().any(|r| r.method.as_str() == "DELETE"),
        "{}",
        text(&out)
    );
}

/// Pull request #7 with the given changed files and base tree, and nothing else on it.
fn pull_seven(labels: &[&str]) -> Value {
    let labels: Vec<Value> = labels.iter().map(|name| json!({ "name": name })).collect();
    json!({
        "number": 7,
        "state": "open",
        "title": "fix(core): guard null input",
        "body": "",
        "author_association": "CONTRIBUTOR",
        "user": { "login": "contrib", "type": "User" },
        "labels": labels,
        "changed_files": 1,
        "commits": 1,
        "base": { "sha": "base1", "ref": "trunk", "repo": { "full_name": "o/r" } },
        "head": { "sha": "head1", "repo": { "full_name": "contrib/r" } }
    })
}

async fn mount_pr(srv: &MockServer, files: Value, tree: Value) {
    let commits =
        json!([{ "sha": "head1", "commit": { "message": "fix(core): guard null input" } }]);
    for (at, body) in [
        ("pulls/7", pull_seven(&[])),
        (
            "collaborators/contrib/permission",
            json!({ "permission": "read" }),
        ),
        ("pulls/7/commits", commits),
        ("pulls/7/files", files),
        ("git/trees/base1", json!({ "tree": tree })),
        ("issues/7/comments", json!([])),
        ("pulls/7/reviews", json!([])),
        ("pulls", json!([])),
    ] {
        route(srv, "GET", &format!("/repos/o/r/{at}"), 200, body).await;
    }
}

fn changed(filename: &str, line: &str) -> Value {
    json!({
        "filename": filename,
        "status": "modified",
        "additions": 1,
        "deletions": 0,
        "patch": format!("@@ -1,1 +1,2 @@\n first\n+{line}")
    })
}

async fn comment_on(srv: &MockServer, out: &Output) -> String {
    let sent = writes(srv).await;
    let comment = sent
        .iter()
        .find(|r| r.url.path() == "/repos/o/r/issues/7/comments");
    let request = comment.unwrap_or_else(|| panic!("no comment: {}", text(out)));
    String::from_utf8_lossy(&request.body).into_owned()
}

/// Triages one small PR and returns its status, comment and labels payloads.
async fn triage_pr(ci: &str, thread_severity: &str) -> [String; 3] {
    let srv = repo(json!({ "learnings": { "shared": "o/shared" } })).await;
    let files = json!([changed("src/util.js", "export const y = 2;")]);
    mount_pr(&srv, files, json!([])).await;
    let shared = json!({
        "version": 1,
        "learnings": [],
        "suppressions": [{ "id": "s1", "ruleId": "tests", "reason": "covered elsewhere" }]
    });
    route(
        &srv,
        "GET",
        "/repos/o/shared/contents/learnings/global.json",
        200,
        shared,
    )
    .await;
    let checks = json!({ "check_runs": [{
        "id": 9, "name": "unit", "status": "completed", "conclusion": ci,
        "html_url": null, "output": { "title": "1 failure", "summary": null }
    }] });
    route(
        &srv,
        "GET",
        "/repos/o/r/commits/head1/check-runs",
        200,
        checks,
    )
    .await;
    let notes = json!([{
        "path": "src/util.js", "start_line": 4,
        "message": "expected 2 to be 3", "annotation_level": "failure"
    }]);
    route(
        &srv,
        "GET",
        "/repos/o/r/check-runs/9/annotations",
        200,
        notes,
    )
    .await;
    let finding = json!({
        "databaseId": 1,
        "body": format!("Bug <!-- centinela-ai-finding fp=abc123 sev={thread_severity} -->"),
        "author": { "login": "bot" }
    });
    let threads = json!({ "data": { "repository": { "pullRequest": { "reviewThreads": { "nodes": [{
        "id": "T1", "isResolved": false, "isOutdated": false, "path": "src/util.js", "line": 1,
        "root": { "nodes": [finding] }, "recent": { "nodes": [finding] }
    }] } } } } });
    route(&srv, "POST", "/graphql", 200, threads).await;

    let out = action(&srv, &["--pr", "7"], &[]);
    assert!(out.status.success(), "{}", text(&out));
    let sent = writes(&srv).await;
    ["statuses/head1", "issues/7/comments", "issues/7/labels"].map(|at| {
        let request = sent.iter().find(|r| r.url.path().ends_with(at));
        request.map_or_else(String::new, |r| {
            String::from_utf8_lossy(&r.body).into_owned()
        })
    })
}

#[tokio::test]
async fn pr_triage_uses_shared_learnings_and_ci_annotations() {
    let [status, comment, _] = triage_pr("failure", "suggestion").await;
    assert!(comment.contains("expected 2 to be 3"), "{comment}");
    assert!(
        !comment.contains("without touching tests"),
        "shared suppression ignored: {comment}"
    );
    assert!(status.contains("\"success\""), "{status}\n{comment}");
}

#[tokio::test]
async fn an_open_maintainer_thread_keeps_the_pr_waiting_on_its_author() {
    let [_, _, open] = triage_pr("success", "maintainer").await;
    assert!(open.contains("status: waiting-on-author"), "{open}");
    assert!(!open.contains("status: ready-for-maintainer"), "{open}");
    let [_, _, minor] = triage_pr("success", "suggestion").await;
    assert!(!minor.contains("status: waiting-on-author"), "{minor}");
    assert!(minor.contains("status: ready-for-maintainer"), "{minor}");
}

#[tokio::test]
async fn an_issue_conversation_reads_rules_from_the_default_branch() {
    let srv = repo(json!({})).await;
    let issue = json!({ "number": 5, "title": "Help", "user": { "login": "someone" } });
    route(&srv, "GET", "/repos/o/r/issues/5", 200, issue).await;
    let permission = json!({ "permission": "write" });
    route(
        &srv,
        "GET",
        "/repos/o/r/collaborators/someone/permission",
        200,
        permission,
    )
    .await;
    let mut comment = command_event("@centinela why is this needed?", "MEMBER");
    comment["issue"]
        .as_object_mut()
        .unwrap()
        .remove("pull_request");
    let reply = json!({ "reply": "Because.", "outcome": "clarified", "learningCandidate": "" });
    let completion = json!({ "model": "m", "choices": [{
        "finish_reason": "stop", "message": { "content": reply.to_string() }
    }] });
    route(&srv, "POST", "/chat/completions", 200, completion).await;
    let envs = [("OPENAI_API_KEY", "k"), ("OPENAI_BASE_URL", &srv.uri())];
    let out = event(&srv, "talk", "issue_comment", comment, &envs);
    assert!(out.status.success(), "{}", text(&out));
    let seen = srv.received_requests().await.unwrap();
    let learnings = seen
        .iter()
        .find(|r| r.url.path().ends_with("learnings.json"))
        .expect("learnings are read");
    assert_eq!(learnings.url.query(), Some("ref=trunk"));
}

#[tokio::test]
async fn locale_parity_reads_the_unchanged_sibling_before_reporting_a_gap() {
    let parity = json!({ "dir": "locales", "languages": ["en", "es"] });
    for (sibling_status, sibling) in [
        (200, json!({ "hello": "Hola", "bye": "Adiós" })),
        (200, json!({ "hello": "Hola" })),
        (502, json!({})),
    ] {
        let srv = repo(json!({ "language": { "localeParity": parity } })).await;
        let files = json!([changed("locales/en/app.json", "\"bye\": \"Bye\"")]);
        mount_pr(&srv, files, json!([])).await;
        let contents = "/repos/o/r/contents/locales";
        let english = json!({ "hello": "Hello", "bye": "Bye" });
        route(
            &srv,
            "GET",
            &format!("{contents}/en/app.json"),
            200,
            english,
        )
        .await;
        let complete = sibling.get("bye").is_some();
        let spanish = format!("{contents}/es/app.json");
        route(&srv, "GET", &spanish, sibling_status, sibling).await;
        let out = action(&srv, &["--pr", "7"], &[]);
        if sibling_status != 200 {
            assert!(!out.status.success(), "{}", text(&out));
            assert!(writes(&srv).await.is_empty());
            continue;
        }
        let comment = comment_on(&srv, &out).await;
        assert_eq!(!comment.contains("es/app.json"), complete, "{comment}");
    }
}

#[tokio::test]
async fn locale_parity_with_one_language_reads_nothing() {
    let parity = json!({ "dir": "locales", "languages": ["en"] });
    let srv = repo(json!({ "language": { "localeParity": parity } })).await;
    let file = "locales/en/app.json";
    mount_pr(&srv, json!([changed(file, "\"bye\": \"Bye\"")]), json!([])).await;
    let at = format!("/repos/o/r/contents/{file}");
    route(&srv, "GET", &at, 502, json!({})).await;
    let out = action(&srv, &["--pr", "7"], &[]);
    assert!(out.status.success(), "{}", text(&out));
}

#[tokio::test]
async fn an_unreadable_pr_template_fails_the_run_instead_of_requiring_nothing() {
    let srv = repo(json!({ "pullRequest": { "sections": "template" } })).await;
    let template = ".github/PULL_REQUEST_TEMPLATE.md";
    let tree = json!([{ "type": "blob", "path": template }]);
    mount_pr(&srv, json!([changed("src/util.js", "x();")]), tree).await;
    let at = format!("/repos/o/r/contents/{template}");
    route(&srv, "GET", &at, 502, json!({})).await;
    let out = action(&srv, &["--pr", "7"], &[]);
    assert!(!out.status.success(), "{}", text(&out));
    assert!(writes(&srv).await.is_empty());
}

#[tokio::test]
async fn an_unreadable_workflow_fails_the_run_and_a_missing_one_is_reported() {
    for (status, reported) in [(502, false), (404, true)] {
        let srv = repo(json!({})).await;
        let file = ".github/workflows/ci.yml";
        mount_pr(&srv, json!([changed(file, "on: push")]), json!([])).await;
        let at = format!("/repos/o/r/contents/{file}");
        route(&srv, "GET", &at, status, json!({})).await;
        let out = action(&srv, &["--pr", "7"], &[]);
        assert_eq!(out.status.success(), reported, "{}", text(&out));
        if reported {
            assert!(comment_on(&srv, &out).await.contains("ci.yml"));
        } else {
            assert!(writes(&srv).await.is_empty());
        }
    }
}

/// An issue #12 whose empty body makes it blocking.
async fn mount_empty_issue(srv: &MockServer, association: &str) {
    let issue = json!({
        "number": 12, "state": "open", "title": "Crash", "body": "",
        "author_association": association,
        "user": { "login": "contrib", "type": "User" },
        "labels": [{ "name": "bug" }]
    });
    route(srv, "GET", "/repos/o/r/issues/12", 200, issue).await;
    route(srv, "GET", "/repos/o/r/issues/12/comments", 200, json!([])).await;
}

async fn failing(verb: &str, at: &str, srv: &MockServer) {
    Mock::given(method(verb))
        .and(path(at))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({})))
        .with_priority(1)
        .mount(srv)
        .await;
}

async fn failing_label(srv: &MockServer, name: &str) {
    Mock::given(method("POST"))
        .and(path("/repos/o/r/labels"))
        .and(body_partial_json(json!({ "name": name })))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({})))
        .with_priority(1)
        .mount(srv)
        .await;
}

#[tokio::test]
async fn a_label_that_cannot_be_created_fails_the_run_before_the_comment() {
    for (label, target) in [
        ("size/XS", ["--pr", "7"]),
        ("status: ready-for-maintainer", ["--pr", "7"]),
        ("needs-info", ["--issue", "12"]),
    ] {
        let srv = repo(json!({})).await;
        failing_label(&srv, label).await;
        mount_pr(&srv, json!([changed("src/util.js", "x();")]), json!([])).await;
        mount_empty_issue(&srv, "CONTRIBUTOR").await;
        let out = action(&srv, &target, &[]);
        assert!(!out.status.success(), "{label}: {}", text(&out));
        let sent = writes(&srv).await;
        assert!(!sent.is_empty(), "{label}: {}", text(&out));
        assert!(sent.iter().all(|r| r.url.path() == "/repos/o/r/labels"));
    }
}

#[tokio::test]
async fn an_ai_label_that_cannot_be_created_is_reported_and_not_added() {
    let srv = repo(json!({})).await;
    failing_label(&srv, "area:core").await;
    let issue = json!({
        "number": 12, "state": "open", "title": "Crash on start", "body": "It crashes.",
        "author_association": "OWNER", "user": { "login": "maint", "type": "User" }, "labels": []
    });
    route(&srv, "GET", "/repos/o/r/issues/12", 200, issue).await;
    route(&srv, "GET", "/repos/o/r/issues/12/comments", 200, json!([])).await;
    let answer = json!({
        "kind": "bug", "labels": ["area:core"], "duplicateOf": null, "fixedByPr": null,
        "closeIfFixed": false, "needsClarification": false, "questions": [], "relevantFiles": [],
        "contributionBrief": "", "summary": "Known."
    });
    let completion = json!({ "model": "m", "choices": [{
        "finish_reason": "stop", "message": { "content": answer.to_string() }
    }] });
    route(&srv, "POST", "/chat/completions", 200, completion).await;
    let payload = json!({
        "action": "labeled",
        "issue": { "number": 12 },
        "label": { "name": "centinela: triage" }
    });
    let envs = [("OPENAI_API_KEY", "k"), ("OPENAI_BASE_URL", &srv.uri())];
    let out = event(&srv, "ai-label", "issues", payload, &envs);
    assert!(text(&out).contains("labeled action"), "{}", text(&out));
    let sent = writes(&srv).await;
    let bodies: Vec<_> = sent
        .iter()
        .map(|r| String::from_utf8_lossy(&r.body))
        .collect();
    // The creation attempt, and no request adding it to the issue.
    assert_eq!(
        bodies.iter().filter(|b| b.contains("area:core")).count(),
        1,
        "{bodies:?}"
    );
}

#[tokio::test]
async fn commands_fail_when_their_answer_or_reaction_cannot_be_posted() {
    let reply = "/repos/o/r/issues/5/comments";
    let reaction = "/repos/o/r/issues/comments/50/reactions";
    for (command, broken) in [
        ("help", reply),
        ("help", reaction),
        ("pause", reply),
        ("resolve", reply),
    ] {
        let srv = repo(json!({})).await;
        failing("POST", broken, &srv).await;
        let body = command_event(&format!("/centinela {command}"), "OWNER");
        let out = event(&srv, "answer", "issue_comment", body, &[]);
        assert!(!out.status.success(), "{command} {broken}: {}", text(&out));
        assert!(text(&out).contains(broken), "{command}: {}", text(&out));
    }
}

#[tokio::test]
async fn an_unknown_default_branch_fails_first_time_issue_triage() {
    let srv = repo(json!({})).await;
    failing("GET", "/repos/o/r", &srv).await;
    mount_empty_issue(&srv, "FIRST_TIMER").await;
    let file = std::env::temp_dir().join(format!("centinela-config-{}.json", std::process::id()));
    std::fs::write(&file, "{}").unwrap();
    let out = action(
        &srv,
        &["--issue", "12", "--config", file.to_str().unwrap()],
        &[],
    );
    let _ = std::fs::remove_file(&file);
    assert!(!out.status.success(), "{}", text(&out));
    assert!(writes(&srv).await.is_empty());
}

#[tokio::test]
async fn an_empty_config_file_means_defaults() {
    let srv = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/contents/.github/centinela.json"))
        .respond_with(ResponseTemplate::new(200).set_body_string(""))
        .mount(&srv)
        .await;
    route(
        &srv,
        "GET",
        "/repos/o/r",
        200,
        json!({ "default_branch": "trunk" }),
    )
    .await;
    route(&srv, "GET", "/repos/o/r/issues", 200, json!([])).await;
    let out = action(&srv, &["--lifecycle", "--dry-run"], &[]);
    assert!(out.status.success(), "{}", text(&out));
}

#[tokio::test]
async fn a_push_while_labels_are_created_discards_the_stale_result() {
    let srv = repo(json!({})).await;
    let pushed = Arc::new(AtomicBool::new(false));
    let on_label = pushed.clone();
    Mock::given(method("POST"))
        .and(path("/repos/o/r/labels"))
        .respond_with(move |_: &Request| {
            on_label.store(true, Ordering::SeqCst);
            ResponseTemplate::new(201).set_body_json(json!({}))
        })
        .with_priority(1)
        .mount(&srv)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/pulls/7"))
        .respond_with(move |_: &Request| {
            let head = if pushed.load(Ordering::SeqCst) {
                "head2"
            } else {
                "head1"
            };
            ResponseTemplate::new(200).set_body_json(json!({
                "number": 7, "state": "open", "title": "fix(core): guard null input", "body": "",
                "author_association": "CONTRIBUTOR", "labels": [], "changed_files": 1, "commits": 1,
                "user": { "login": "contrib", "type": "User" },
                "base": { "sha": "base1", "ref": "trunk" },
                "head": { "sha": head, "repo": { "full_name": "contrib/r" } }
            }))
        })
        .with_priority(1)
        .mount(&srv)
        .await;
    mount_pr(&srv, json!([changed("src/util.js", "x();")]), json!([])).await;
    let out = action(&srv, &["--pr", "7"], &[]);
    assert!(text(&out).contains("moved to a new head"), "{}", text(&out));
    let sent = writes(&srv).await;
    assert!(sent.iter().all(|r| r.url.path() == "/repos/o/r/labels"));
}

#[cfg(unix)]
mod unix {
    use super::*;
    use std::os::unix::ffi::OsStringExt as _;
    use std::os::unix::fs::PermissionsExt as _;

    fn script(name: &str, body: &str) -> PathBuf {
        let at = std::env::temp_dir().join(format!("centinela-{name}-{}", std::process::id()));
        std::fs::write(&at, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o755)).unwrap();
        at
    }

    #[tokio::test]
    async fn spanish_repositories_ignore_common_spanish_words_as_typos() {
        let typos = script(
            "typos",
            r#"echo '{"type":"typo","path":"./src/util.js","line_num":1,"typo":"numero","corrections":["number"]}'
echo '{"type":"typo","path":"./src/util.js","line_num":1,"typo":"teh","corrections":["the"]}'; exit 2"#,
        );
        let register = json!({ "register": "usted", "paths": ["locales/**"] });
        let srv = repo(json!({ "language": { "typos": true, "spanishRegister": register } })).await;
        let files = json!([changed("src/util.js", "// teh numero")]);
        mount_pr(&srv, files, json!([])).await;
        let out = action(
            &srv,
            &["--pr", "7"],
            &[("TYPOS_BIN", typos.to_str().unwrap())],
        );
        let _ = std::fs::remove_file(&typos);
        let comment = comment_on(&srv, &out).await;
        assert!(comment.contains("`teh`"), "{comment}");
        assert!(!comment.contains("`numero`"), "{comment}");
    }

    #[tokio::test]
    async fn an_ast_grep_rule_downloads_only_the_files_it_can_scan() {
        let sg = script("sg", r#"[ "$1" = --version ] && echo ast-grep 1; exit 0"#);
        let rule = json!({
            "id": "no-foo", "language": "ts", "pattern": "foo()",
            "message": "no foo", "severity": "suggestion", "paths": ["src/**"]
        });
        let files = json!([changed("src/a.ts", "foo();")]);
        let srv = repo(json!({ "rules": { "astGrep": [rule.clone()] } })).await;
        mount_pr(&srv, files, json!([])).await;
        let missing = [("AST_GREP_BIN", "/centinela-no-such-binary")];
        let out = action(&srv, &["--pr", "7"], &missing);
        assert!(out.status.success(), "{}", text(&out));
        let seen = srv.received_requests().await.unwrap();
        let wasted = seen.iter().any(|r| r.url.path().ends_with("src/a.ts"));
        assert!(!wasted, "nothing can scan the file without a binary");

        let srv = repo(json!({ "rules": { "astGrep": [rule] } })).await;
        let mut files: Vec<Value> = (0..45)
            .map(|i| changed(&format!("src/f{i}.ts"), "foo();"))
            .collect();
        files.extend((0..5).map(|i| changed(&format!("docs/d{i}.md"), "text")));
        mount_pr(&srv, json!(files), json!([])).await;
        let out = action(
            &srv,
            &["--pr", "7"],
            &[("AST_GREP_BIN", sg.to_str().unwrap())],
        );
        let _ = std::fs::remove_file(&sg);
        comment_on(&srv, &out).await;
        let seen = srv.received_requests().await.unwrap();
        let reads = |dir: &str| {
            let prefix = format!("/repos/o/r/contents/{dir}/");
            seen.iter()
                .filter(|r| r.url.path().starts_with(&prefix))
                .count()
        };
        assert_eq!((reads("src"), reads("docs")), (40, 0));
    }

    #[tokio::test]
    async fn an_unrelated_non_unicode_variable_does_not_stop_the_run() {
        let srv = repo(json!({})).await;
        route(&srv, "GET", "/repos/o/r/issues", 200, json!([])).await;
        let out = Command::new(env!("CARGO_BIN_EXE_centinela"))
            .args(["action", "--lifecycle", "--dry-run"])
            .env("GITHUB_TOKEN", "gh-tok")
            .env("GITHUB_REPOSITORY", "o/r")
            .env("GITHUB_API_URL", srv.uri())
            .env("UNRELATED", std::ffi::OsString::from_vec(vec![0x66, 0xff]))
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", text(&out));
    }
}

const MODELS_TOKEN: (&str, &str) = ("GITHUB_MODELS_TOKEN", "models-secret");

/// Requests that reached a model API; tests point `OPENAI_BASE_URL` at the same server.
async fn model_calls(srv: &MockServer) -> usize {
    let all = srv.received_requests().await.unwrap();
    let to_model = |r: &&Request| {
        let at = r.url.path();
        at.ends_with("/chat/completions") || at.ends_with("/responses")
    };
    all.iter().filter(to_model).count()
}

#[tokio::test]
async fn the_retired_github_models_provider_turns_ai_off_and_keeps_deterministic_triage() {
    let by_config = json!({ "ai": { "provider": "github-models" } });
    let by_input = ("CENTINELA_AI_PROVIDER", "github-models");
    let other = ("OPENAI_API_KEY", "k");
    for (config, envs) in [
        (json!({}), &[MODELS_TOKEN][..]),
        (json!({}), &[by_input, MODELS_TOKEN]),
        (by_config.clone(), &[MODELS_TOKEN]),
        (json!({}), &[by_input, MODELS_TOKEN, other]),
        (by_config, &[MODELS_TOKEN, other]),
    ] {
        let srv = repo(config.clone()).await;
        let files = json!([changed("src/util.js", "export const y = 2;")]);
        mount_pr(&srv, files, json!([])).await;
        let uri = srv.uri();
        let mut envs = envs.to_vec();
        envs.push(("OPENAI_BASE_URL", &uri));

        let out = action(&srv, &["--pr", "7"], &envs);
        let log = text(&out);
        let case = format!("{config} {envs:?}: {log}");
        assert!(out.status.success(), "{case}");
        assert_eq!(log.matches("::warning::").count(), 1, "{case}");
        assert!(log.contains("GitHub Models was retired"), "{case}");
        assert!(log.contains("anthropic, openai or gemini"), "{case}");
        assert!(!log.contains("is not one of"), "{case}");
        assert!(!log.contains("models-secret"), "{case}");

        assert!(comment_on(&srv, &out).await.contains("<!-- centinela"), "{case}");
        let sent = writes(&srv).await;
        let status = sent.iter().find(|r| r.url.path() == "/repos/o/r/statuses/head1");
        let status: Value = status.expect("commit status").body_json().unwrap();
        assert_eq!(status["state"], "success", "{case}");
        assert_eq!(model_calls(&srv).await, 0, "{case}");
    }
}

#[tokio::test]
async fn another_provider_key_is_used_when_github_models_was_not_selected() {
    let srv = repo(json!({})).await;
    let files = json!([changed("src/util.js", "export const y = 2;")]);
    mount_pr(&srv, files, json!([])).await;
    let uri = srv.uri();
    let envs = [MODELS_TOKEN, ("OPENAI_API_KEY", "k"), ("OPENAI_BASE_URL", &uri)];
    let out = action(&srv, &["--pr", "7"], &envs);
    assert!(out.status.success(), "{}", text(&out));
    assert!(!text(&out).contains("GitHub Models"), "{}", text(&out));
    assert!(model_calls(&srv).await > 0, "{}", text(&out));
}

#[tokio::test]
async fn ai_requests_answer_as_without_a_key_when_github_models_is_retired() {
    let review = command_event("/centinela review", "OWNER");
    let mention = command_event("@centinela why?", "OWNER");
    let no_key = "no AI provider is configured";
    for (payload, answer) in [(review, no_key), (mention, "not configured for replies")] {
        let srv = repo(json!({ "language": { "output": "es" } })).await;
        route(&srv, "GET", "/repos/o/r/collaborators/someone/permission", 200, json!({ "permission": "admin" })).await;
        let files = json!([changed("src/util.js", "export const y = 2;")]);
        mount_pr(&srv, files, json!([])).await;
        let pr = json!({
            "number": 5, "state": "open", "title": "fix(core): guard", "body": "",
            "user": { "login": "contrib" }, "labels": [],
            "base": { "sha": "base1", "ref": "trunk" }, "head": { "sha": "head1" }
        });
        route(&srv, "GET", "/repos/o/r/pulls/5", 200, pr).await;
        for list in ["pulls/5/commits", "pulls/5/files", "pulls/5/reviews", "issues/5/comments"] {
            route(&srv, "GET", &format!("/repos/o/r/{list}"), 200, json!([])).await;
        }
        let out = event(&srv, "retired-ask", "issue_comment", payload, &[MODELS_TOKEN]);
        assert!(out.status.success(), "{}", text(&out));
        assert!(text(&out).contains(answer), "{}", text(&out));
        assert!(text(&out).contains("La IA queda apagada"), "{}", text(&out));
    }
}

#[tokio::test]
async fn an_issue_triage_command_without_a_provider_is_not_reported_as_done() {
    let mut command = command_event("/centinela triage", "OWNER");
    command["issue"] = json!({ "number": 12, "user": { "login": "contrib" } });
    let opened = json!({ "action": "opened", "issue": { "number": 12 } });
    let no_key = "no AI provider is configured";
    for envs in [&[][..], &[MODELS_TOKEN]] {
        let srv = repo(json!({})).await;
        mount_empty_issue(&srv, "CONTRIBUTOR").await;
        let admin = json!({ "permission": "admin" });
        route(&srv, "GET", "/repos/o/r/collaborators/someone/permission", 200, admin).await;

        let out = event(&srv, "triage-event", "issues", opened.clone(), envs);
        assert!(out.status.success(), "{}", text(&out));
        assert!(!text(&out).contains(no_key), "{}", text(&out));
        let sent = writes(&srv).await;
        let comment = "/repos/o/r/issues/12/comments";
        assert!(sent.iter().any(|r| r.url.path() == comment), "{}", text(&out));

        let out = event(&srv, "triage-command", "issue_comment", command.clone(), envs);
        assert!(out.status.success(), "{}", text(&out));
        let sent = writes(&srv).await;
        let reactions: Vec<Value> = sent
            .iter()
            .filter(|r| r.url.path().ends_with("/reactions"))
            .map(|r| r.body_json::<Value>().unwrap()["content"].clone())
            .collect();
        assert_eq!(reactions, ["eyes", "confused"], "{}", text(&out));
        assert!(text(&out).contains(no_key), "{}", text(&out));
    }
}

fn now_ms() -> i64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    since.unwrap().as_millis() as i64
}

/// A chat completion that costs $0.00015 on `gpt-6-luna`.
fn completion(finish: &str, message: Value) -> Value {
    json!({
        "model": "gpt-6-luna",
        "choices": [{ "finish_reason": finish, "message": message }],
        "usage": { "prompt_tokens": 1000, "completion_tokens": 100 }
    })
}

/// Answers one explorer call (`tools`) or one structured call, in mounting order.
async fn model_answers(srv: &MockServer, tools: bool, status: u16, body: Value) {
    let matcher = if tools {
        json!({ "reasoning_effort": "none" })
    } else {
        json!({ "response_format": { "json_schema": { "name": "centinela_output" } } })
    };
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .and(body_partial_json(matcher))
        .respond_with(ResponseTemplate::new(status).set_body_json(body))
        .up_to_n_times(1)
        .mount(srv)
        .await;
}

/// PR #7 whose explorer pays for one step and then fails.
async fn pr_with_a_failing_explorer(comments: Value) -> MockServer {
    let srv = repo(json!({})).await;
    route(&srv, "GET", "/repos/o/r/issues/7/comments", 200, comments).await;
    let files = json!([changed("src/util.js", "export const y = 2;")]);
    mount_pr(&srv, files, json!([])).await;
    let call = json!({ "id": "c1", "function": { "name": "nope", "arguments": "{}" } });
    model_answers(&srv, true, 200, completion("tool_calls", json!({ "tool_calls": [call] }))).await;
    model_answers(&srv, true, 500, json!({})).await;
    srv
}

/// Runs the action on PR #7 and returns its log and the AI comment it wrote.
async fn ai_review(srv: &MockServer) -> (String, String) {
    let envs = [("OPENAI_API_KEY", "k"), ("OPENAI_BASE_URL", &srv.uri())];
    let out = action(srv, &["--pr", "7"], &envs);
    let log = text(&out);
    assert!(out.status.success(), "{log}");
    let sent = writes(srv).await;
    let comment = sent
        .iter()
        .filter_map(|r| r.body_json::<Value>().ok())
        .filter_map(|b| b["body"].as_str().map(ToOwned::to_owned))
        .find(|b| b.starts_with("<!-- centinela-ai "))
        .unwrap_or_else(|| panic!("no AI comment: {log}"));
    (log, comment)
}

#[tokio::test]
async fn a_failed_explorer_still_leaves_a_review_and_its_cost() {
    let srv = pr_with_a_failing_explorer(json!([])).await;
    let finding = json!({
        "file": "src/util.js", "startLine": 0, "line": 2, "category": "correctness",
        "severity": "suggestion", "title": "Unused export", "detail": "Nothing reads y.",
        "suggestion": ""
    });
    let review = json!({ "summary": "Adds y.", "findings": [finding], "linkedIssues": [] });
    let answer = json!({ "content": review.to_string() });
    model_answers(&srv, false, 200, completion("stop", answer)).await;
    // A verifier answer cut off by its output limit.
    let cut = json!({ "content": "{\"decisions\":" });
    model_answers(&srv, false, 200, completion("length", cut)).await;

    let (log, comment) = ai_review(&srv).await;
    assert!(log.contains("explorer stopped early, reviewing without its context"), "{log}");
    assert!(log.contains("usage (explore, gpt-6-luna)"), "{log}");
    assert!(log.contains("verifier answer was unusable (truncated)"), "{log}");
    assert!(comment.contains("Unused export"), "{comment}");
    assert!(comment.contains(":0.000450 -->"), "{comment}");
}

#[tokio::test]
async fn a_failed_review_still_records_its_run_and_what_the_explorer_cost() {
    let srv = pr_with_a_failing_explorer(json!([])).await;
    model_answers(&srv, false, 500, json!({})).await;
    let (log, comment) = ai_review(&srv).await;
    assert!(log.contains("auto AI review (fast) failed"), "{log}");
    assert!(comment.contains(":0.000150 -->"), "{comment}");
    assert_eq!(read_ai_run_timestamps(&comment).len(), 1, "{comment}");
    assert!(comment.contains("failed before the review finished"), "{comment}");
    // The commit was not reviewed, so the next run may still review it.
    assert!(comment.starts_with("<!-- centinela-ai head= -->\n"), "{comment}");
}

#[tokio::test]
async fn a_failed_review_keeps_the_previous_one_in_the_comment() {
    let month = utc_month_key(now_ms());
    let review = "**AI review** · gpt-6-luna · commit `abc1234`\n\nEarlier finding.";
    let old = format!(
        "<!-- centinela-ai head=abc1234 -->\n<!-- centinela-ai-runs 1000 -->\n\
         <!-- centinela-ai-costs {month}:0.250000 -->\n{review}"
    );
    let bot = json!({ "type": "Bot", "login": "bot[bot]" });
    let srv = pr_with_a_failing_explorer(json!([{ "id": 77, "user": bot, "body": old }])).await;
    model_answers(&srv, false, 500, json!({})).await;
    let (_, comment) = ai_review(&srv).await;
    let runs = read_ai_run_timestamps(&comment);
    assert_eq!((runs.len(), runs[0]), (2, 1000), "{comment}");
    let expected = format!(
        "<!-- centinela-ai head=abc1234 -->\n<!-- centinela-ai-runs 1000,{} -->\n\
         <!-- centinela-ai-costs {month}:0.250150 -->\n{review}",
        runs[1]
    );
    assert_eq!(comment, expected);
}

#[tokio::test]
async fn revoking_a_maintainer_review_withdraws_its_approval() {
    let review = |state: &str| {
        json!({
            "user": { "login": "maint", "type": "User" },
            "author_association": "OWNER",
            "state": state,
            "commit_id": "head1"
        })
    };
    let (approved, changes) = (review("APPROVED"), review("CHANGES_REQUESTED"));
    for (action, state, reviews, expected) in [
        ("submitted", "approved", json!([approved]), "success"),
        ("submitted", "changes_requested", json!([approved, changes]), "failure"),
        ("dismissed", "dismissed", json!([review("DISMISSED")]), "failure"),
    ] {
        // The custom rule blocks this diff, so only the approval makes it pass.
        let rule = json!({
            "id": "no-export", "pattern": "export", "message": "No exports.", "severity": "blocking"
        });
        let srv = repo(json!({ "rules": { "custom": [rule] } })).await;
        // The first route mounted wins over the empty review list of `mount_pr`.
        route(&srv, "GET", "/repos/o/r/pulls/7/reviews", 200, reviews).await;
        let commit = json!({ "tree": { "sha": "tree1" } });
        route(&srv, "GET", "/repos/o/r/git/commits/head1", 200, commit).await;
        let files = json!([changed("src/util.js", "export const y = 2;")]);
        mount_pr(&srv, files, json!([])).await;
        let payload = json!({
            "action": action,
            "review": { "state": state, "user": { "login": "maint", "type": "User" } },
            "pull_request": {
                "number": 7,
                "base": { "sha": "base1", "ref": "trunk" },
                "head": { "sha": "head1" }
            }
        });
        let out = event(&srv, state, "pull_request_review", payload, &[]);
        let sent = writes(&srv).await;
        let status = sent
            .iter()
            .find(|r| r.url.path() == "/repos/o/r/statuses/head1")
            .unwrap_or_else(|| panic!("{state}: no status: {}", text(&out)));
        let body: Value = status.body_json().unwrap();
        assert_eq!(body["state"], expected, "{state}: {body}");
    }
}

/// Runs a `pull_request_review` event on PR #7, whose diff only an approval makes pass. Returns
/// the status it set and how many times it asked for each reviewer's permission.
async fn status_after_reviews(
    test: &str,
    config: Value,
    reviews: Value,
    permissions: &[(&str, u16, &str)],
) -> (String, Vec<usize>) {
    let mut config = config;
    config["rules"] = json!({ "custom": [{
        "id": "no-export", "pattern": "export", "message": "No exports.", "severity": "blocking"
    }] });
    let srv = repo(config).await;
    route(&srv, "GET", "/repos/o/r/pulls/7/reviews", 200, reviews).await;
    let commit = json!({ "tree": { "sha": "tree1" } });
    route(&srv, "GET", "/repos/o/r/git/commits/head1", 200, commit).await;
    let lookup = |login: &str| format!("/repos/o/r/collaborators/{login}/permission");
    for (login, status, permission) in permissions {
        let body = json!({ "permission": permission });
        route(&srv, "GET", &lookup(login), *status, body).await;
    }
    let files = json!([changed("src/util.js", "export const y = 2;")]);
    mount_pr(&srv, files, json!([])).await;
    let payload = json!({
        "action": "submitted",
        "review": { "state": "approved", "user": { "login": "rev", "type": "User" } },
        "pull_request": {
            "number": 7,
            "base": { "sha": "base1", "ref": "trunk" },
            "head": { "sha": "head1" }
        }
    });
    let out = event(&srv, test, "pull_request_review", payload, &[]);
    let all = srv.received_requests().await.unwrap();
    let status = all
        .iter()
        .find(|r| r.url.path() == "/repos/o/r/statuses/head1")
        .unwrap_or_else(|| panic!("no status: {}", text(&out)));
    let state = status.body_json::<Value>().unwrap()["state"].as_str().unwrap().to_owned();
    let asked = permissions
        .iter()
        .map(|(login, ..)| all.iter().filter(|r| r.url.path() == lookup(login)).count())
        .collect();
    (state, asked)
}

fn head_review(login: &str, association: &str, state: &str) -> Value {
    json!({
        "user": { "login": login, "type": "User" },
        "author_association": association,
        "state": state,
        "commit_id": "head1"
    })
}

#[tokio::test]
async fn an_approval_counts_only_with_a_verified_permission() {
    for (association, status, permission, expected) in [
        ("MEMBER", 200, "read", "failure"),
        ("COLLABORATOR", 200, "read", "failure"),
        ("MEMBER", 200, "none", "failure"),
        ("COLLABORATOR", 403, "write", "failure"),
        ("COLLABORATOR", 500, "write", "failure"),
        ("COLLABORATOR", 200, "write", "success"),
        ("MEMBER", 200, "admin", "success"),
    ] {
        let twice = json!([
            head_review("rev", association, "APPROVED"),
            head_review("rev", association, "APPROVED"),
        ]);
        let permissions = [("rev", status, permission)];
        let (state, asked) =
            status_after_reviews("verified", json!({}), twice, &permissions).await;
        assert_eq!(state, expected, "{association} {status} {permission}");
        assert_eq!(asked, [1], "{association} {status} {permission}");
    }
}

#[tokio::test]
async fn a_reviewer_is_looked_up_only_when_it_can_change_the_result() {
    let approved = |login: &str| head_review(login, "MEMBER", "APPROVED");
    let changes = head_review("other", "MEMBER", "CHANGES_REQUESTED");
    let old = json!({
        "user": { "login": "rev", "type": "User" }, "author_association": "MEMBER",
        "state": "APPROVED", "commit_id": "older"
    });
    let listed = json!({ "maintainers": ["Zoe"] });
    for (config, reviews, expected, lookups) in [
        (json!({}), json!([approved("rev"), changes]), "failure", [0, 0]),
        (json!({}), json!([head_review("rev", "MEMBER", "DISMISSED")]), "failure", [0, 0]),
        (json!({}), json!([old]), "failure", [0, 0]),
        (json!({}), json!([head_review("rev", "NONE", "APPROVED")]), "failure", [0, 0]),
        (listed, json!([approved("rev"), head_review("zoe", "NONE", "APPROVED")]), "success", [0, 0]),
        (json!({}), json!([approved("rev"), head_review("zoe", "OWNER", "APPROVED")]), "success", [0, 0]),
        (json!({}), json!([approved("rev"), approved("zoe")]), "success", [1, 1]),
    ] {
        let permissions = [("rev", 200, "read"), ("zoe", 200, "write")];
        let (state, asked) =
            status_after_reviews("lookups", config, reviews.clone(), &permissions).await;
        assert_eq!((state.as_str(), asked), (expected, lookups.to_vec()), "{reviews}");
    }
}

const APPROVED: &str = "triage: approved";

/// What a run on PR #7 did. Only an approval makes its diff pass.
#[derive(Debug, Clone, Default, PartialEq)]
struct LabelRun {
    state: Option<String>,
    comment: Option<String>,
    label_removed: bool,
    timeline_reads: usize,
}

impl LabelRun {
    fn explains(&self) -> bool {
        self.comment.as_deref().is_some_and(|c| c.contains("did not count as an approval"))
    }
}

/// Runs `action` by `sender` on PR #7. `saved` is the body of the comment Centinela already has.
async fn label_run(
    action: &str,
    sender: &str,
    labels: &[&str],
    saved: Option<&str>,
    timeline: (u16, Value),
) -> LabelRun {
    label_run_with(&[], action, sender, labels, saved, timeline).await
}

/// `label_run` where each route of `first` wins over the usual one. A `LATER` route answers the
/// comments from the second read on, as if another run had written one.
async fn label_run_with(
    first: &[(&str, &str, u16, Value)],
    action: &str,
    sender: &str,
    labels: &[&str],
    saved: Option<&str>,
    timeline: (u16, Value),
) -> LabelRun {
    // Dropping a mock server blocks forever once a test has used its tokio budget without a pause.
    tokio::task::yield_now().await;
    let rule = json!({
        "id": "no-export", "pattern": "export", "message": "No exports.", "severity": "blocking"
    });
    let srv = repo(json!({ "maintainers": ["Listed"], "rules": { "custom": [rule] } })).await;
    for (verb, at, status, body) in first.iter().filter(|route| route.0 != "LATER") {
        route(&srv, verb, &format!("/repos/o/r/{at}"), *status, body.clone()).await;
    }
    // The saved approval is read back only when it is a hexadecimal SHA.
    let mut pull = pull_seven(labels);
    pull["head"]["sha"] = json!("abc1");
    route(&srv, "GET", "/repos/o/r/pulls/7", 200, pull).await;
    let own = |body: &str| {
        json!([{ "id": 70, "user": { "login": "bot[bot]", "type": "Bot" }, "body": body }])
    };
    // The run replaces the comment it read, so only the first read finds it.
    let comments = saved.map_or_else(|| json!([]), own);
    Mock::given(method("GET"))
        .and(path("/repos/o/r/issues/7/comments"))
        .respond_with(ResponseTemplate::new(200).set_body_json(comments))
        .up_to_n_times(1)
        .mount(&srv)
        .await;
    for (_, at, status, body) in first.iter().filter(|route| route.0 == "LATER") {
        let body = own(body.as_str().unwrap());
        route(&srv, "GET", &format!("/repos/o/r/{at}"), *status, body).await;
    }
    route(&srv, "GET", "/repos/o/r/issues/7/timeline", timeline.0, timeline.1).await;
    let commit = json!({ "tree": { "sha": "7ee1" } });
    route(&srv, "GET", "/repos/o/r/git/commits/abc1", 200, commit).await;
    for (login, status, permission) in
        [("triager", 200, "read"), ("writer", 200, "write"), ("unknown", 500, "write")]
    {
        let at = format!("/repos/o/r/collaborators/{login}/permission");
        route(&srv, "GET", &at, status, json!({ "permission": permission })).await;
    }
    let files = json!([changed("src/util.js", "export const y = 2;")]);
    mount_pr(&srv, files, json!([])).await;
    let mut payload = json!({
        "action": action,
        "sender": { "login": sender },
        "pull_request": {
            "number": 7,
            "base": { "sha": "base1", "ref": "trunk" },
            "head": { "sha": "abc1" }
        }
    });
    if action.ends_with("labeled") {
        payload["label"] = json!({ "name": APPROVED });
    }
    let mut kind = "pull_request_target";
    if action.starts_with("/centinela") {
        kind = "issue_comment";
        payload = command_event(action, "CONTRIBUTOR");
        payload["issue"]["number"] = json!(7);
        payload["comment"]["user"]["login"] = json!(sender);
    }
    // Several tests run this at once, and each payload file needs its own name.
    let name = format!("label-run-{}", srv.address().port());
    event(&srv, &name, kind, payload, &[]);
    let all = srv.received_requests().await.unwrap();
    let mut run = LabelRun::default();
    for r in &all {
        let sent = |key: &str| Some(r.body_json::<Value>().ok()?[key].as_str()?.to_owned());
        match (r.method.as_str(), r.url.path()) {
            ("POST", "/repos/o/r/statuses/abc1") => run.state = sent("state"),
            ("POST", "/repos/o/r/issues/7/comments")
            | ("PATCH", "/repos/o/r/issues/comments/70") => run.comment = sent("body"),
            ("DELETE", at) if at.ends_with("approved") => run.label_removed = true,
            ("GET", "/repos/o/r/issues/7/timeline") => run.timeline_reads += 1,
            _ => {}
        }
    }
    run
}

fn labeled_by(logins: &[&str]) -> (u16, Value) {
    let events = logins.iter().map(|login| {
        json!({ "event": "labeled", "label": { "name": APPROVED }, "actor": { "login": login } })
    });
    (200, events.collect())
}

#[tokio::test]
async fn the_approval_label_counts_only_from_a_verified_maintainer() {
    for (sender, expected) in [
        ("triager", "failure"),
        ("unknown", "failure"),
        ("", "failure"),
        ("writer", "success"),
        ("listed", "success"),
    ] {
        // The timeline names a maintainer: the event that adds the label must not ask it.
        let run = label_run("labeled", sender, &[APPROVED], None, labeled_by(&["writer"])).await;
        let rejected = expected == "failure";
        assert_eq!(run.state.as_deref(), Some(expected), "{sender}: {run:?}");
        assert_eq!((run.explains(), run.label_removed), (rejected, rejected), "{sender}: {run:?}");
        // Only a removal asks it, to see that nobody added the label again.
        assert_eq!(run.timeline_reads, usize::from(rejected), "{sender}");
    }
}

#[tokio::test]
async fn a_saved_approval_lasts_while_a_maintainer_added_the_label() {
    let first = label_run("labeled", "writer", &[APPROVED], None, labeled_by(&[])).await;
    let body = first.comment.unwrap();
    // Another key, as after an edited title, so the run does not stop at "unchanged".
    let key = centinela_core::core::read_marker(&body).unwrap();
    let saved = body.replacen(&key, &"0".repeat(32), 1);
    // The same content on a new commit.
    let carried = saved.replacen("approved=abc1", "approved=abc0", 1);
    assert_ne!(saved, carried);
    let mut long = labeled_by(&["writer"]);
    long.1.as_array_mut().unwrap().resize(1000, json!({ "event": "commented" }));
    for (timeline, expected) in [
        (labeled_by(&["triager", "writer"]), "success"),
        (labeled_by(&["writer", "triager"]), "failure"),
        (labeled_by(&["unknown"]), "failure"),
        (labeled_by(&[]), "failure"),
        (long, "success"),
        ((500, json!({})), "failure"),
    ] {
        for body in [&saved, &carried] {
            let run =
                label_run("edited", "contrib", &[APPROVED], Some(body), timeline.clone()).await;
            let rejected = expected == "failure";
            assert_eq!(run.state.as_deref(), Some(expected), "{run:?}");
            assert_eq!((run.explains(), run.label_removed), (rejected, rejected), "{run:?}");
        }
    }
    // Without a saved approval the label was added for other content, whoever added it.
    let stale = label_run("edited", "contrib", &[APPROVED], None, labeled_by(&["writer"])).await;
    assert_eq!(stale.state.as_deref(), Some("failure"));
    assert!(stale.label_removed && !stale.explains(), "{stale:?}");
}

#[tokio::test]
async fn the_comment_keeps_saying_why_the_label_did_not_count() {
    let first = label_run("labeled", "triager", &[APPROVED], None, labeled_by(&[])).await;
    let body = first.comment.unwrap();
    // Removing the label starts another run when Centinela uses an App.
    let unchanged = LabelRun { state: Some("failure".to_owned()), ..LabelRun::default() };
    let after = label_run("unlabeled", "app[bot]", &[], Some(&body), labeled_by(&[])).await;
    assert_eq!(after, unchanged);
    // The author may ask for another review, which writes the comment again.
    let recheck =
        label_run("/centinela recheck", "contrib", &[], Some(&body), labeled_by(&[])).await;
    assert!(recheck.explains(), "{recheck:?}");
    // Added again, or still there because the first run was cancelled before removing it.
    for (action, sender) in [("labeled", "triager"), ("edited", "contrib")] {
        let again = label_run(action, sender, &[APPROVED], Some(&body), labeled_by(&[])).await;
        let removed = LabelRun { label_removed: true, timeline_reads: 1, ..unchanged.clone() };
        assert_eq!(again, removed, "{action}");
    }
    let approved = label_run("labeled", "writer", &[APPROVED], Some(&body), labeled_by(&[])).await;
    assert_eq!(approved.state.as_deref(), Some("success"));
    assert!(!approved.explains() && !approved.label_removed, "{approved:?}");
}

#[tokio::test]
async fn a_status_that_could_not_be_written_is_written_by_the_next_run() {
    let refused = [("POST", "statuses/abc1", 422, json!({}))];
    let none = || labeled_by(&[]);
    let first = label_run("labeled", "writer", &[APPROVED], None, none()).await;
    let approved = first.comment.unwrap();
    // A failing status goes first: the comment must not say the work is done without it.
    let broken =
        label_run_with(&refused, "labeled", "triager", &[APPROVED], Some(&approved), none()).await;
    assert_eq!((broken.state.as_deref(), &broken.comment), (Some("failure"), &None));
    let next =
        label_run("edited", "contrib", &[APPROVED], Some(&approved), labeled_by(&["triager"])).await;
    assert_eq!(next.state.as_deref(), Some("failure"), "{next:?}");
    assert!(next.explains() && next.label_removed, "{next:?}");

    // A passing one goes after the comment, and the next run writes it although nothing changed.
    let broken = label_run_with(&refused, "labeled", "writer", &[APPROVED], None, none()).await;
    let body = broken.comment.unwrap();
    let writer = || labeled_by(&["writer"]);
    for (live, written) in [
        (json!([]), true),
        (json!([{ "context": "centinela", "state": "failure" }]), true),
        (json!([{ "context": "ci", "state": "success" }]), true),
        (json!([{ "context": "centinela", "state": "success" }]), false),
    ] {
        let statuses = [("GET", "commits/abc1/statuses", 200, live.clone())];
        let next =
            label_run_with(&statuses, "edited", "contrib", &[APPROVED], Some(&body), writer()).await;
        assert_eq!(next.state.as_deref(), written.then_some("success"), "{live}");
        assert_eq!(next.comment, None, "{live}");
    }
}

/// A run on PR #7 with the label of a maintainer on it, whoever gave the saved approval.
async fn review_run(reviews: (u16, Value), action: &str, saved: Option<&str>) -> LabelRun {
    let reviews = [("GET", "pulls/7/reviews", reviews.0, reviews.1)];
    let timeline = labeled_by(&["writer"]);
    label_run_with(&reviews, action, "writer", &[APPROVED], saved, timeline).await
}

#[tokio::test]
async fn the_label_does_not_keep_an_approval_that_came_from_a_review() {
    let review = |state: &str| {
        let mut review = head_review("writer", "MEMBER", state);
        review["commit_id"] = json!("abc1");
        review
    };
    let approved = (200, json!([review("APPROVED")]));
    let dismissed = (200, json!([review("DISMISSED")]));
    let changes = (200, json!([review("APPROVED"), review("CHANGES_REQUESTED")]));
    let first = review_run(approved.clone(), "edited", None).await;
    assert_eq!(first.state.as_deref(), Some("success"));
    let by_review = first.comment.unwrap();
    // Adding the label on the same content makes the approval its own.
    let labeled = review_run(approved, "labeled", Some(&by_review)).await;
    let by_label = labeled.comment.unwrap();
    for reviews in [&dismissed, &changes] {
        // The label was there since before the review, for example since the draft.
        let after = review_run(reviews.clone(), "edited", Some(&by_review)).await;
        assert_eq!(after.state.as_deref(), Some("failure"), "{reviews:?}");
        assert!(after.label_removed && !after.explains(), "{after:?}");
        let after = review_run(reviews.clone(), "edited", Some(&by_label)).await;
        assert_eq!(after.state.as_deref(), Some("success"), "{reviews:?}");
    }
}

#[tokio::test]
async fn an_older_marker_keeps_its_approval_only_when_no_review_can_have_given_it() {
    let first = label_run("labeled", "writer", &[APPROVED], None, labeled_by(&[])).await;
    let marker = first.comment.unwrap().replacen(" label=1 open=0", "", 1);
    assert!(marker.contains("approved=abc1 tree=7ee1 seen="), "{marker}");
    for (status, state, expected) in [
        (200, "COMMENTED", "success"),
        (200, "DISMISSED", "failure"),
        (500, "COMMENTED", "failure"),
    ] {
        let mut review = head_review("writer", "MEMBER", state);
        review["commit_id"] = json!("abc1");
        let after = review_run((status, json!([review])), "edited", Some(&marker)).await;
        assert_eq!(after.state.as_deref(), Some(expected), "{status} {state}");
    }
}

#[tokio::test]
async fn a_label_accepted_or_added_again_during_the_run_stays() {
    let first = label_run("labeled", "writer", &[APPROVED], None, labeled_by(&[])).await;
    let by_label = json!(first.comment.unwrap());
    let by_review = json!(by_label.as_str().unwrap().replacen(" label=1", "", 1));
    let added = |at: &str| {
        let (status, mut events) = labeled_by(&["writer"]);
        events[0]["created_at"] = json!(at);
        (status, events)
    };
    let (before, during) = (|| added("2020-01-01T00:00:00Z"), || added("2999-01-01T00:00:00Z"));
    // The label is old at the start, so the run means to remove it.
    for (later, timeline, removed) in [
        (None, before(), true),
        (Some(by_review), before(), true),
        (Some(by_label), before(), false),
        (None, during(), false),
    ] {
        let routes: Vec<_> =
            later.iter().map(|body| ("LATER", "issues/7/comments", 200, body.clone())).collect();
        let run = label_run_with(&routes, "edited", "contrib", &[APPROVED], None, timeline).await;
        assert_eq!(run.label_removed, removed, "{later:?}: {run:?}");
    }
}

/// A `dismissed` review on PR #7, which is a draft or paused and whose saved comment has an
/// approval. Returns the status it wrote.
async fn idle_run(
    idle: &str,
    saved: &str,
    labels: &[&str],
    reviews: Value,
    live: Value,
) -> Option<String> {
    let mut pull = pull_seven(labels);
    pull["head"]["sha"] = json!("abc1");
    if idle == "draft" {
        pull["draft"] = json!(true);
    } else {
        let paused = json!({ "name": "centinela: paused" });
        pull["labels"].as_array_mut().unwrap().push(paused);
    }
    let first = [
        ("GET", "pulls/7", 200, pull),
        ("GET", "pulls/7/reviews", 200, reviews),
        ("GET", "commits/abc1/statuses", if live.is_null() { 403 } else { 200 }, live),
    ];
    let run =
        label_run_with(&first, "edited", "writer", labels, Some(saved), labeled_by(&["writer"]))
            .await;
    assert_eq!(run.comment, None, "{idle}");
    run.state
}

#[tokio::test]
async fn a_draft_or_paused_pull_request_loses_the_status_of_a_withdrawn_approval() {
    let review = |state: &str| {
        let mut review = head_review("writer", "MEMBER", state);
        review["commit_id"] = json!("abc1");
        review
    };
    let (approved, dismissed) = (json!([review("APPROVED")]), json!([review("DISMISSED")]));
    let by_review = review_run((200, approved.clone()), "edited", None).await.comment.unwrap();
    let by_label = label_run("labeled", "writer", &[APPROVED], None, labeled_by(&[])).await;
    let by_label = by_label.comment.unwrap();
    let plain = label_run("edited", "contrib", &[], None, labeled_by(&[])).await.comment.unwrap();
    // The label was given to another commit, with other content or with the same.
    let moved = by_label.replacen("approved=abc1", "approved=abc0", 1);
    let other = moved.replacen("tree=7ee1", "tree=7ee2", 1);
    assert!(other != moved && moved != by_label);
    let status = |state: &str, text: &str| {
        json!([
            { "context": "ci", "state": "success", "description": "Approved by a maintainer" },
            { "context": "centinela", "state": state, "description": text },
            { "context": "centinela", "state": "success", "description": "Approved by a maintainer" },
        ])
    };
    let green = status("success", "Approved by a maintainer");
    let passed = status("success", "Automated checks passed");
    let failed = status("failure", "1 item(s) to resolve before review");
    let unread = Value::Null;
    let label: &[&str] = &[APPROVED];
    for idle in ["draft", "paused"] {
        for (saved, labels, reviews, live, expected) in [
            (&by_review, &[][..], &dismissed, &green, Some("pending")),
            (&by_review, label, &dismissed, &green, Some("pending")),
            (&by_label, &[][..], &dismissed, &green, Some("pending")),
            (&by_review, &[][..], &approved, &green, None),
            (&by_label, label, &dismissed, &green, None),
            (&by_review, &[][..], &dismissed, &failed, None),
            // The last review was of another commit, so its comment says nothing about this one.
            (&plain, &[][..], &dismissed, &green, Some("pending")),
            (&plain, &[][..], &approved, &green, None),
            (&other, label, &dismissed, &green, Some("pending")),
            (&moved, label, &dismissed, &green, None),
            // No approval gave this green status.
            (&by_review, &[][..], &dismissed, &passed, None),
            (&by_review, &[][..], &dismissed, &unread, Some("pending")),
            (&plain, &[][..], &dismissed, &unread, None),
        ] {
            let state = idle_run(idle, saved, labels, reviews.clone(), live.clone()).await;
            assert_eq!(state.as_deref(), expected, "{idle} {labels:?} {reviews} {live}");
        }
    }
}

#[tokio::test]
async fn a_pull_request_merged_during_the_review_gets_no_status() {
    let srv = repo(json!({})).await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/pulls/7"))
        .respond_with(ResponseTemplate::new(200).set_body_json(pull_seven(&[])))
        .up_to_n_times(1)
        .mount(&srv)
        .await;
    let mut merged = pull_seven(&[]);
    merged["state"] = json!("closed");
    route(&srv, "GET", "/repos/o/r/pulls/7", 200, merged).await;
    mount_pr(&srv, json!([changed("src/util.js", "export const y = 2;")]), json!([])).await;
    let payload = json!({
        "action": "edited",
        "pull_request": {
            "number": 7,
            "base": { "sha": "base1", "ref": "trunk" },
            "head": { "sha": "head1" }
        }
    });
    let out = event(&srv, "merged", "pull_request_target", payload, &[]);
    assert!(out.status.success() && text(&out).contains("closed during the review"), "{}", text(&out));
    let sent = writes(&srv).await;
    let wrote = |at: &str| sent.iter().any(|r| r.url.path().ends_with(at));
    assert!(!wrote("statuses/head1") && !wrote("issues/7/comments"), "{sent:?}");
}

/// A repository with PR #7 from a fork, whose diff only an approval makes pass. `first` routes win.
async fn fork_pr(reviews: Value, first: &[(&str, &str, u16, Value)]) -> MockServer {
    // As in `label_run_with`: several servers in one test need a pause to be dropped.
    tokio::task::yield_now().await;
    let rule = json!({
        "id": "no-export", "pattern": "export", "message": "No exports.", "severity": "blocking"
    });
    let srv = repo(json!({ "rules": { "custom": [rule] } })).await;
    for (verb, at, status, body) in first {
        route(&srv, verb, &format!("/repos/o/r/{at}"), *status, body.clone()).await;
    }
    route(&srv, "GET", "/repos/o/r/pulls/7/reviews", 200, reviews).await;
    let commit = json!({ "tree": { "sha": "tree1" } });
    route(&srv, "GET", "/repos/o/r/git/commits/head1", 200, commit).await;
    mount_pr(&srv, json!([changed("src/util.js", "export const y = 2;")]), json!([])).await;
    srv
}

fn states(sent: &[Request]) -> Vec<String> {
    sent.iter()
        .filter(|r| r.url.path() == "/repos/o/r/statuses/head1")
        .map(|r| r.body_json::<Value>().unwrap()["state"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn the_follow_up_reviews_the_pull_request_with_the_config_of_its_base_branch() {
    for (state, expected) in [("APPROVED", "success"), ("DISMISSED", "failure")] {
        // The first read of the pull request fails, and its branch name needs encoding.
        let mut pull = pull_seven(&[]);
        pull["base"]["ref"] = json!("release/1#1");
        let first = [("GET", "pulls/7", 200, pull)];
        let srv = fork_pr(json!([head_review("maint", "OWNER", state)]), &first).await;
        Mock::given(method("GET"))
            .and(path("/repos/o/r/pulls/7"))
            .respond_with(ResponseTemplate::new(502))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&srv)
            .await;
        let number = [("CENTINELA_PULL_REQUEST", "7")];
        let out = event(&srv, &format!("follow-{state}"), "workflow_run", json!({}), &number);
        assert!(out.status.success(), "{}", text(&out));
        let sent = writes(&srv).await;
        assert_eq!(states(&sent), [expected]);
        assert!(sent.iter().any(|r| r.url.path() == "/repos/o/r/issues/7/comments"));
        let all = srv.received_requests().await.unwrap();
        let config =
            all.iter().find(|r| r.url.path().ends_with(".github/centinela.json")).unwrap();
        assert_eq!(config.url.query(), Some("ref=release%2F1%231"));
    }
    for bad in ["0", "7x", "-1"] {
        let srv = fork_pr(json!([]), &[]).await;
        let out =
            event(&srv, "follow-bad", "workflow_run", json!({}), &[("CENTINELA_PULL_REQUEST", bad)]);
        assert!(!out.status.success() && text(&out).contains("invalid pull-request"), "{bad}");
        assert!(writes(&srv).await.is_empty(), "{bad}");
    }
}

fn review_event(head_repo: Value) -> Value {
    json!({
        "action": "dismissed",
        "review": { "state": "dismissed", "user": { "login": "maint", "type": "User" } },
        "pull_request": {
            "number": 7,
            "base": { "sha": "base1", "ref": "trunk", "repo": { "full_name": "o/r" } },
            "head": { "sha": "head1", "repo": head_repo }
        }
    })
}

#[tokio::test]
async fn a_fork_review_is_left_to_the_follow_up_only_when_it_exists() {
    let at = "contents/.github/workflows/centinela-reviews.yml";
    let follows = "on:\n  workflow_run:\n    workflows: [Centinela]\n";
    let other = "on:\n  push:\n";
    let refused = json!({ "message": "Resource not accessible by integration" });
    let fork = json!({ "full_name": "contrib/r" });
    let own = json!({ "full_name": "O/r" });
    let active = json!({ "state": "active" });
    let disabled = json!({ "state": "disabled_inactivity" });
    for (case, head_repo, file, state, left) in [
        ("fork", &fork, Some(follows), (200, &active), true),
        ("deleted-fork", &Value::Null, Some(follows), (200, &active), true),
        ("no-file", &fork, None, (404, &refused), false),
        ("other-trigger", &fork, Some(other), (200, &active), false),
        ("disabled", &fork, Some(follows), (200, &disabled), false),
        ("unread-state", &fork, Some(follows), (403, &refused), true),
        ("same-repo", &own, Some(follows), (200, &active), false),
    ] {
        let first = [
            ("POST", "statuses/head1", 403, refused.clone()),
            ("GET", "actions/workflows/centinela-reviews.yml", state.0, state.1.clone()),
        ];
        let srv = fork_pr(json!([head_review("maint", "OWNER", "DISMISSED")]), &first).await;
        Mock::given(method("GET"))
            .and(path(format!("/repos/o/r/{at}")))
            .respond_with(match file {
                Some(text) => ResponseTemplate::new(200).set_body_string(text),
                None => ResponseTemplate::new(404),
            })
            .mount(&srv)
            .await;
        let payload = review_event(head_repo.clone());
        let out = event(&srv, &format!("left-{case}"), "pull_request_review", payload, &[]);
        assert_eq!(out.status.success(), left, "{case}: {}", text(&out));
        assert_eq!(writes(&srv).await.is_empty(), left, "{case}");
        let names_it = text(&out).contains("Add or enable .github/workflows/centinela-reviews.yml");
        assert_eq!(names_it, !left && case != "same-repo", "{case}: {}", text(&out));
    }
}

#[tokio::test]
async fn a_review_run_that_cannot_finish_does_not_keep_the_old_status() {
    let mut closed = pull_seven(&[]);
    closed["state"] = json!("closed");
    let mut moved = pull_seven(&[]);
    moved["head"]["sha"] = json!("head2");
    let number = [("CENTINELA_PULL_REQUEST", "7")];
    for (case, kind, later, envs, expected) in [
        ("review", "pull_request_review", None, &[][..], &["failure"][..]),
        ("follow-up", "workflow_run", None, &number, &["failure"]),
        ("daily", "schedule", None, &number, &[]),
        ("edit", "pull_request_target", None, &[], &[]),
        ("closed", "pull_request_review", Some(closed), &[], &[]),
        ("moved", "pull_request_review", Some(moved), &[], &[]),
    ] {
        let broken = [("GET", "pulls/7/files", 422, json!({}))];
        let srv = fork_pr(json!([head_review("maint", "OWNER", "DISMISSED")]), &broken).await;
        if let Some(later) = later {
            Mock::given(method("GET"))
                .and(path("/repos/o/r/pulls/7"))
                .respond_with(ResponseTemplate::new(200).set_body_json(pull_seven(&[])))
                .up_to_n_times(1)
                .with_priority(1)
                .mount(&srv)
                .await;
            Mock::given(method("GET"))
                .and(path("/repos/o/r/pulls/7"))
                .respond_with(ResponseTemplate::new(200).set_body_json(later))
                .with_priority(2)
                .mount(&srv)
                .await;
        }
        let payload = review_event(json!({ "full_name": "o/r" }));
        let out = event(&srv, &format!("stop-{case}"), kind, payload, envs);
        assert!(!out.status.success(), "{case}: {}", text(&out));
        assert_eq!(states(&writes(&srv).await), expected, "{case}: {}", text(&out));
    }
}

#[tokio::test]
async fn the_status_is_found_behind_many_from_other_tools() {
    let srv = MockServer::start().await;
    let at = "/repos/o/r/commits/abc1/statuses";
    let others = vec![json!({ "context": "ci", "state": "success" }); 100];
    let next = format!("<{}{at}?page=2>; rel=\"next\"", srv.uri());
    Mock::given(method("GET"))
        .and(path(at))
        .respond_with(ResponseTemplate::new(200).set_body_json(others).insert_header("link", next))
        .up_to_n_times(1)
        .mount(&srv)
        .await;
    let own = json!([{ "context": "centinela", "state": "success", "description": "Passed" }]);
    route(&srv, "GET", at, 200, own).await;
    let client =
        centinela_github::client::GitHubClient::with_base_url("t", "o/r", "centinela", srv.uri())
            .unwrap();
    let found = client.own_status("abc1").await.unwrap();
    assert_eq!(found, Some(("success".to_owned(), "Passed".to_owned())));
}

#[tokio::test]
async fn a_label_that_cannot_be_removed_does_not_change_the_status() {
    let mut pull = pull_seven(&[APPROVED]);
    pull["head"]["repo"]["full_name"] = json!("o/r");
    let first = [
        ("GET", "pulls/7", 200, pull),
        ("DELETE", "issues/7/labels/triage%3A%20approved", 500, json!({})),
    ];
    let srv = fork_pr(json!([head_review("maint", "OWNER", "DISMISSED")]), &first).await;
    let payload = review_event(json!({ "full_name": "o/r" }));
    let out = event(&srv, "label-stays", "pull_request_review", payload, &[]);
    assert!(text(&out).contains("could not remove the label"), "{}", text(&out));
    assert!(out.status.success(), "{}", text(&out));
    assert_eq!(states(&writes(&srv).await), ["failure"], "the status is written once");
}
