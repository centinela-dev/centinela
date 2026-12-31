use centinela_github::GitHubError;
use centinela_github::client::{GitHubClient, RequestOptions, with_thread_comments};
use centinela_github::cloud::{CloudReporter, cloud_target, run_reporters};
use centinela_github::event_policy::check_event_policy;
use centinela_github::oidc::{OidcEnv, actions_identity_token};
use centinela_github::registry::{RegistryInfo, registry_info};
use reqwest::Method;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use wiremock::matchers::{header, method, path, query_param};
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

const REL: &str = ".github/workflows/centinela.yml";
const WORKFLOW: &str = "name: Centinela\non:\n  pull_request_target:\n    types: [opened]\n  issues:\n  schedule:\n    - cron: '23 9 * * *'\n";
const ALL_EVENTS: &[&str] = &["pull_request_target", "issues", "schedule"];

struct SeqResponder {
    responses: Mutex<Vec<ResponseTemplate>>,
    fallback: ResponseTemplate,
}

impl SeqResponder {
    fn new(mut responses: Vec<ResponseTemplate>, fallback: ResponseTemplate) -> Self {
        responses.reverse();
        Self {
            responses: Mutex::new(responses),
            fallback,
        }
    }
}

impl Respond for SeqResponder {
    fn respond(&self, _request: &Request) -> ResponseTemplate {
        let mut guard = self.responses.lock().unwrap();
        guard.pop().unwrap_or_else(|| self.fallback.clone())
    }
}

fn sample_policy(overrides: Value) -> Value {
    let mut base = json!({
        "id": 1,
        "name": "Allow Centinela events",
        "enforcement": "active",
        "conditions": { "workflow_path": { "include": [REL], "exclude": [] } },
        "rules": [{ "type": "restrict_action_events", "parameters": { "allowed_events": ALL_EVENTS } }],
    });
    if let (Some(b), Some(o)) = (base.as_object_mut(), overrides.as_object()) {
        for (k, v) in o {
            b.insert(k.clone(), v.clone());
        }
    }
    base
}

#[tokio::test]
async fn github_client_rest_pagination_graphql_and_comment_fallback() {
    let server = MockServer::start().await;
    let client = GitHubClient::with_base_url("gh-token", "o/r", "centinela", server.uri()).unwrap();

    // Paginated pull files with Link rel="next".
    let page2_url = format!("{}/repos/o/r/pulls/7/files?per_page=100&page=2", server.uri());
    Mock::given(method("GET"))
        .and(path("/repos/o/r/pulls/7/files"))
        .and(query_param("per_page", "100"))
        .and(header("authorization", "Bearer gh-token"))
        .and(header("x-github-api-version", "2022-11-28"))
        .and(header("user-agent", "centinela"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("link", format!("<{page2_url}>; rel=\"next\""))
                .set_body_json(json!([{ "filename": "a.rs" }])),
        )
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/pulls/7/files"))
        .and(query_param("page", "2"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([{ "filename": "b.rs" }])))
        .mount(&server)
        .await;

    let files = client.pull_files(7).await.unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files[0]["filename"], "a.rs");
    assert_eq!(files[1]["filename"], "b.rs");

    // Raw file read at base sha.
    Mock::given(method("GET"))
        .and(path("/repos/o/r/contents/.github/centinela.json"))
        .and(query_param("ref", "base-sha-1"))
        .and(header("accept", "application/vnd.github.raw+json"))
        .respond_with(ResponseTemplate::new(200).set_body_string("{\"mode\":\"team\"}"))
        .mount(&server)
        .await;
    let cfg = client.file_at(".github/centinela.json", "base-sha-1").await.unwrap();
    assert_eq!(cfg.as_deref(), Some("{\"mode\":\"team\"}"));

    // Upsert comment: PATCH returns 403 -> falls back to POST.
    Mock::given(method("PATCH"))
        .and(path("/repos/o/r/issues/comments/99"))
        .respond_with(ResponseTemplate::new(403))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/repos/o/r/issues/7/comments"))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({ "id": 100 })))
        .mount(&server)
        .await;
    let comment_res = client.upsert_comment(7, Some(99), "hello").await.unwrap();
    assert_eq!(comment_res.data["id"], 100);

    // GraphQL review_threads deduplicates root + recent and resolve_review_thread resolves it.
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(SeqResponder::new(
            vec![
                ResponseTemplate::new(200).set_body_json(json!({
                    "data": {
                        "repository": {
                            "pullRequest": {
                                "reviewThreads": {
                                    "nodes": [{
                                        "id": "T_1",
                                        "isResolved": false,
                                        "root": { "nodes": [{ "databaseId": 10, "body": "root" }] },
                                        "recent": { "nodes": [
                                            { "databaseId": 10, "body": "root" },
                                            { "databaseId": 11, "body": "reply" }
                                        ] }
                                    }]
                                }
                            }
                        }
                    }
                })),
                ResponseTemplate::new(200).set_body_json(json!({
                    "data": { "resolveReviewThread": { "thread": { "isResolved": true } } }
                })),
            ],
            ResponseTemplate::new(500),
        ))
        .mount(&server)
        .await;

    let resolved = client.resolve_review_thread_for_comment(7, 11).await.unwrap();
    assert!(resolved);

    // Standalone with_thread_comments deduplication check.
    let joined = with_thread_comments(json!({
        "id": "T_2",
        "root": { "nodes": [{ "databaseId": 1, "body": "a" }] },
        "recent": { "nodes": [{ "databaseId": 1, "body": "a" }, { "databaseId": 2, "body": "b" }] }
    }));
    assert_eq!(joined["comments"]["nodes"].as_array().unwrap().len(), 2);

    // Status description is truncated to 140 chars.
    Mock::given(method("POST"))
        .and(path("/repos/o/r/statuses/abc123"))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({ "state": "success" })))
        .mount(&server)
        .await;
    let long_desc = "x".repeat(200);
    client.set_status("abc123", "success", &long_desc).await.unwrap();
    let reqs = server.received_requests().await.unwrap();
    let status_req = reqs
        .iter()
        .find(|r| r.url.path() == "/repos/o/r/statuses/abc123")
        .unwrap();
    let status_body: Value = serde_json::from_slice(&status_req.body).unwrap();
    assert_eq!(status_body["description"].as_str().unwrap().len(), 140);
}

#[tokio::test]
async fn oidc_requests_token_with_audience_and_bearer_header() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/token"))
        .and(query_param("v", "1"))
        .and(query_param("audience", "https://api.anthropic.com"))
        .and(header("authorization", "Bearer req-tok"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "value": "jwt-123" })))
        .mount(&server)
        .await;

    let http = reqwest::Client::new();
    let env = OidcEnv::from_pairs(Some(&format!("{}/token?v=1", server.uri())), Some("req-tok"));
    let tok = actions_identity_token(&http, &env, "https://api.anthropic.com")
        .await
        .unwrap();
    assert_eq!(tok.as_deref(), Some("jwt-123"));
}

#[tokio::test]
async fn cloud_reporter_full_contract_over_wiremock() {
    // 1. Off unless URL is set.
    assert!(CloudReporter::from_env(None, OidcEnv::default()).is_none());
    assert!(CloudReporter::from_env(Some("   "), OidcEnv::default()).is_none());

    // 2. Unsafe URLs and credentials rejected before any request, without echoing secret.
    for bad in ["http://cloud.test", "cloud.test", "ftp://cloud.test"] {
        let err = cloud_target(bad).unwrap_err().to_string();
        assert!(err.contains("https URL"), "{bad}: {err}");
    }
    let cred_err = cloud_target("https://user:s3cret@cloud.test")
        .unwrap_err()
        .to_string();
    assert!(!cred_err.contains("s3cret"));
    assert!(cred_err.contains("credentials"));

    // 3. Path preservation and origin audience.
    for base in ["https://cloud.test/centinela", "https://cloud.test/centinela/"] {
        let target = cloud_target(base).unwrap();
        assert_eq!(target.endpoint.as_str(), "https://cloud.test/centinela/v1/events");
        assert_eq!(target.audience, "https://cloud.test");
    }
    assert_eq!(
        cloud_target("http://localhost:8787/x").unwrap().audience,
        "http://localhost:8787"
    );

    // 4. Successful delivery with minted OIDC token for the Cloud origin.
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/oidc"))
        .and(query_param("v", "1"))
        .and(query_param("audience", server.uri()))
        .and(header("authorization", "Bearer req-tok"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "value": "signed-id" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/base/v1/events"))
        .and(header("authorization", "Bearer signed-id"))
        .and(header("content-type", "application/json"))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({ "status": "stored" })))
        .mount(&server)
        .await;

    let oidc = OidcEnv::from_pairs(Some(&format!("{}/oidc?v=1", server.uri())), Some("req-tok"));
    let reporter = CloudReporter::from_env(Some(&format!(" {}/base ", server.uri())), oidc.clone())
        .unwrap();
    reporter.report(&json!({ "schema": 1, "number": 9 })).await.unwrap();

    // Missing id-token permission is explained clearly.
    let no_oidc = CloudReporter::from_env(Some(&server.uri()), OidcEnv::default()).unwrap();
    let err = no_oidc.report(&json!({})).await.unwrap_err().to_string();
    assert!(err.contains("id-token"), "{err}");

    // 5. Refused delivery names safe reason without echoing arbitrary server text.
    let refuse_server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/oidc"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "value": "tok" })))
        .mount(&refuse_server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/events"))
        .respond_with(SeqResponder::new(
            vec![
                ResponseTemplate::new(403).set_body_json(json!({ "error": "owner-not-enrolled" })),
                ResponseTemplate::new(400).set_body_json(json!({ "error": "::error::x" })),
                ResponseTemplate::new(404).set_body_string("<html>"),
                ResponseTemplate::new(302).insert_header("location", "https://evil.example"),
            ],
            ResponseTemplate::new(201),
        ))
        .mount(&refuse_server)
        .await;
    let r_oidc = OidcEnv::from_pairs(Some(&format!("{}/oidc?v=1", refuse_server.uri())), Some("t"));
    let r = CloudReporter::from_env(Some(&refuse_server.uri()), r_oidc).unwrap();
    assert_eq!(
        r.report(&json!({})).await.unwrap_err().to_string(),
        "Centinela Cloud answered 403 (owner-not-enrolled)"
    );
    assert_eq!(
        r.report(&json!({})).await.unwrap_err().to_string(),
        "Centinela Cloud answered 400"
    );
    assert_eq!(
        r.report(&json!({})).await.unwrap_err().to_string(),
        "Centinela Cloud answered 404"
    );
    // Redirect is never followed and fails as a non-retryable answer.
    assert_eq!(
        r.report(&json!({})).await.unwrap_err().to_string(),
        "Centinela Cloud answered 302"
    );

    // 6. Retry-After seconds, HTTP-date, over-limit cap, and outage single-wait behavior.
    let retry_server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/oidc"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "value": "tok" })))
        .mount(&retry_server)
        .await;
    let future_date = httpdate::fmt_http_date(SystemTime::now() + Duration::from_secs(6));
    Mock::given(method("POST"))
        .and(path("/v1/events"))
        .respond_with(SeqResponder::new(
            vec![
                ResponseTemplate::new(503)
                    .insert_header("retry-after", "5")
                    .set_body_json(json!({ "error": "unavailable" })),
                ResponseTemplate::new(429).insert_header("retry-after", "10"),
                ResponseTemplate::new(201),
                // Next call: HTTP date Retry-After.
                ResponseTemplate::new(503).insert_header("retry-after", future_date),
                ResponseTemplate::new(201),
                // Next calls: over-limit retry-after (30s) marks down without waiting,
                // second event fails immediately without waiting, third recovers.
                ResponseTemplate::new(503)
                    .insert_header("retry-after", "30")
                    .set_body_json(json!({ "error": "unavailable" })),
                ResponseTemplate::new(503).set_body_json(json!({ "error": "unavailable" })),
                ResponseTemplate::new(201),
            ],
            ResponseTemplate::new(201),
        ))
        .mount(&retry_server)
        .await;

    let rt_oidc = OidcEnv::from_pairs(Some(&format!("{}/oidc?v=1", retry_server.uri())), Some("t"));
    let rt = CloudReporter::from_env(Some(&retry_server.uri()), rt_oidc).unwrap();

    let waits = Arc::new(Mutex::new(Vec::<u64>::new()));
    let w1 = waits.clone();
    rt.report_with(&json!({ "n": 1 }), || 0, move |ms| {
        w1.lock().unwrap().push(ms);
        async {}
    })
    .await
    .unwrap();
    assert_eq!(*waits.lock().unwrap(), vec![5_000, 10_000]);

    waits.lock().unwrap().clear();
    let now_ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let w2 = waits.clone();
    rt.report_with(&json!({ "n": 2 }), move || now_ms, move |ms| {
        w2.lock().unwrap().push(ms);
        async {}
    })
    .await
    .unwrap();
    {
        let recorded = waits.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert!(recorded[0] > 4_000 && recorded[0] <= 7_000, "{:?}", recorded);
    }

    waits.lock().unwrap().clear();
    let w3 = waits.clone();
    let e1 = rt
        .report_with(&json!({ "n": 3 }), || 0, move |ms| {
            w3.lock().unwrap().push(ms);
            async {}
        })
        .await
        .unwrap_err()
        .to_string();
    assert_eq!(e1, "Centinela Cloud answered 503 (unavailable)");
    let w4 = waits.clone();
    let e2 = rt
        .report_with(&json!({ "n": 4 }), || 0, move |ms| {
            w4.lock().unwrap().push(ms);
            async {}
        })
        .await
        .unwrap_err()
        .to_string();
    assert_eq!(e2, "Centinela Cloud answered 503 (unavailable)");
    assert!(waits.lock().unwrap().is_empty());
    rt.report_with(&json!({ "n": 5 }), || 0, |_| async {}).await.unwrap();

    // 7. Failing reporter does not skip other reporters.
    let seen = Arc::new(Mutex::new(Vec::<u64>::new()));
    let seen_clone = seen.clone();
    type BoxedReporter = Box<
        dyn FnOnce(Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>>>>,
    >;
    let reporters: Vec<BoxedReporter> = vec![
        Box::new(|_| Box::pin(async { Err("disk full".to_owned()) })),
        Box::new(move |ev| {
            let s = seen_clone.clone();
            Box::pin(async move {
                s.lock().unwrap().push(ev["number"].as_u64().unwrap());
                Ok(())
            })
        }),
    ];
    let err = run_reporters(reporters, &json!({ "number": 9 }))
        .await
        .unwrap_err();
    assert_eq!(err, "disk full");
    assert_eq!(*seen.lock().unwrap(), vec![9]);
}

#[tokio::test]
async fn event_policy_covers_all_wiremock_contracts() {
    // 1. Workflow without pull_request_target is skipped without API calls.
    let server = MockServer::start().await;
    let client = GitHubClient::with_base_url("tok", "o/r", "centinela", server.uri()).unwrap();
    assert!(check_event_policy(&client, REL, "on:\n  pull_request:\n").await.is_none());
    assert!(server.received_requests().await.unwrap().is_empty());

    // 2. Private repository passes with a single repo metadata call.
    Mock::given(method("GET"))
        .and(path("/repos/o/r"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "full_name": "o/r",
            "visibility": "private"
        })))
        .mount(&server)
        .await;
    let priv_res = check_event_policy(&client, REL, WORKFLOW).await.unwrap();
    assert_eq!(priv_res.status, "ok");

    // 3. Public repo: active policy without inline rules triggers detail fetch and passes.
    let s2 = MockServer::start().await;
    let c2 = GitHubClient::with_base_url("tok", "o/r", "centinela", s2.uri()).unwrap();
    Mock::given(method("GET"))
        .and(path("/repos/o/r"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "full_name": "o/r",
            "visibility": "public"
        })))
        .mount(&s2)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/actions/policies"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "total_count": 1,
            "policies": [{ "id": 1, "name": "Allow Centinela events", "enforcement": "active" }]
        })))
        .mount(&s2)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/actions/policies/1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(sample_policy(json!({}))))
        .mount(&s2)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/actions/workflows/centinela.yml/runs"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "workflow_runs": [
                { "status": "in_progress" },
                { "status": "completed", "conclusion": "startup_failure", "created_at": "2026-12-17T19:51:56Z" }
            ]
        })))
        .mount(&s2)
        .await;
    let ok_res = check_event_policy(&c2, REL, WORKFLOW).await.unwrap();
    assert_eq!(ok_res.status, "ok", "{}", ok_res.detail);
    assert!(ok_res.detail.contains("o/r is public and policy \"Allow Centinela events\" allows pull_request_target"));
    assert!(ok_res.detail.contains("ended in startup_failure; if GitHub blocked it"));
    assert!(ok_res.detail.ends_with("Organization policies were not checked."));

    // 4. Narrow policy missing `schedule` warns, and control characters in policy name are escaped.
    let s3 = MockServer::start().await;
    let c3 = GitHubClient::with_base_url("tok", "o/r", "centinela", s3.uri()).unwrap();
    Mock::given(method("GET"))
        .and(path("/repos/o/r"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "full_name": "o/r",
            "visibility": "public"
        })))
        .mount(&s3)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/actions/policies"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "total_count": 2,
            "policies": [
                sample_policy(json!({ "name": "x\n✔ ok\u{001b}[2K" })),
                sample_policy(json!({
                    "id": 2,
                    "name": "Org",
                    "conditions": {},
                    "rules": [{ "type": "restrict_action_events", "parameters": { "allowed_events": ["pull_request_target", "issues"] } }]
                }))
            ]
        })))
        .mount(&s3)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/actions/workflows/centinela.yml/runs"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&s3)
        .await;
    let warn_res = check_event_policy(&c3, REL, WORKFLOW).await.unwrap();
    assert_eq!(warn_res.status, "warn");
    assert!(warn_res.detail.contains("policy \"Org\" does not list `schedule`"));
    assert!(!warn_res.detail.contains('\n'));
    assert!(!warn_res.detail.contains('\u{001b}'));

    // 5. Fail-closed on 403 policies and 500 runs.
    let s4 = MockServer::start().await;
    let c4 = GitHubClient::with_base_url("tok", "o/r", "centinela", s4.uri()).unwrap();
    Mock::given(method("GET"))
        .and(path("/repos/o/r"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "full_name": "o/r",
            "visibility": "public"
        })))
        .mount(&s4)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/actions/policies"))
        .respond_with(ResponseTemplate::new(403))
        .mount(&s4)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/r/actions/workflows/centinela.yml/runs"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&s4)
        .await;
    let err_res = check_event_policy(&c4, REL, WORKFLOW).await.unwrap();
    assert_eq!(err_res.status, "warn");
    assert!(err_res.detail.contains("HTTP 403; reading them needs admin access"));
    assert!(err_res.detail.contains("Recent runs not checked (GitHub answered HTTP 500)"));
}

#[tokio::test]
async fn enterprise_server_threads_use_the_graphql_endpoint_beside_rest() {
    let srv = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": {
                "repository": { "pullRequest": { "reviewThreads": { "nodes": [{
                    "id": "T1", "isResolved": false,
                    "root": { "nodes": [] }, "recent": { "nodes": [] }
                }] } } },
                "resolveReviewThread": { "thread": { "isResolved": true } }
            }
        })))
        .mount(&srv)
        .await;
    let base = format!("{}/api/v3", srv.uri());
    let client = GitHubClient::with_base_url("tok", "o/r", "centinela", base).unwrap();
    assert_eq!(client.review_threads(7).await.unwrap().len(), 1);
    assert!(client.resolve_review_thread("T1").await.unwrap());
}

#[tokio::test]
async fn paginate_rejects_off_origin_scheme_port_relative_and_userinfo_links() {
    let server = MockServer::start().await;
    let evil_server = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
        .mount(&evil_server)
        .await;

    let same_host_port = server.uri().trim_start_matches("http://").to_owned();
    let cases = [
        ("off-origin", "https://evil.example/page2".to_owned()),
        ("scheme-mismatch", format!("https://{same_host_port}/page2")),
        ("different-port", format!("{}/page2", evil_server.uri())),
        ("scheme-relative", "//evil.example/page2".to_owned()),
        (
            "userinfo",
            format!("http://{}:{}@{same_host_port}/page2", "user", "pass"),
        ),
    ];

    let client = GitHubClient::with_base_url("gh-secret", "o/r", "centinela", server.uri()).unwrap();

    for (idx, (label, bad_link)) in cases.iter().enumerate() {
        let endpoint = format!("/repos/o/r/issues/{}/comments", idx + 1);
        Mock::given(method("GET"))
            .and(path(endpoint.as_str()))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("link", format!("<{bad_link}>; rel=\"next\""))
                    .set_body_json(json!([{ "id": 1 }])),
            )
            .with_priority(1)
            .up_to_n_times(1)
            .mount(&server)
            .await;

        let err = client
            .paginate(&format!("/{{repo}}/issues/{}/comments", idx + 1), 100)
            .await
            .unwrap_err();
        match err {
            GitHubError::InvalidUrl(msg) => {
                assert!(!msg.contains("pass"), "{label}: leaked userinfo in {msg}");
            }
            other => panic!("{label}: expected InvalidUrl, got {other:?}"),
        }
    }

    assert!(
        evil_server.received_requests().await.unwrap().is_empty(),
        "evil_server must never receive any request"
    );
}

#[tokio::test]
async fn request_rejects_off_origin_and_downgrade_urls_before_io() {
    let server = MockServer::start().await;
    let evil_server = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&evil_server)
        .await;

    let client = GitHubClient::with_base_url("gh-secret", "o/r", "centinela", server.uri()).unwrap();
    for bad in [
        format!("{}/steal", evil_server.uri()),
        "//evil.example/steal".to_owned(),
        "@evil.example/steal".to_owned(),
    ] {
        let err = client
            .request(Method::GET, &bad, RequestOptions::default())
            .await
            .unwrap_err();
        assert!(
            matches!(err, GitHubError::InvalidUrl(_)),
            "expected InvalidUrl for {bad}, got {err:?}"
        );
    }
    assert!(evil_server.received_requests().await.unwrap().is_empty());

    let prod = GitHubClient::new("gh-secret", "o/r", "centinela").unwrap();
    let downgrade = prod
        .request(
            Method::GET,
            "http://api.github.com/repos/o/r",
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(downgrade, GitHubError::InvalidUrl(_)),
        "expected InvalidUrl for HTTPS->HTTP downgrade, got {downgrade:?}"
    );
}

#[tokio::test]
async fn request_follows_same_origin_redirects_and_stops_off_origin_or_loops() {
    let server = MockServer::start().await;
    let evil_server = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "stolen": true })))
        .mount(&evil_server)
        .await;

    // 1. Same-origin 301 redirect succeeds.
    Mock::given(method("GET"))
        .and(path("/repos/o/old"))
        .respond_with(ResponseTemplate::new(301).insert_header("location", "/repos/o/new"))
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/o/new"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "renamed": true })))
        .with_priority(1)
        .mount(&server)
        .await;

    // 2. Off-origin 302 redirect stops with 0 requests to evil_server.
    Mock::given(method("GET"))
        .and(path("/repos/o/evil-redirect"))
        .respond_with(
            ResponseTemplate::new(302)
                .insert_header("location", format!("{}/steal", evil_server.uri())),
        )
        .with_priority(1)
        .mount(&server)
        .await;

    // 3. Same-origin 302 redirect carrying userinfo stops with 0 requests to target.
    let same_host_port = server.uri().trim_start_matches("http://").to_owned();
    Mock::given(method("GET"))
        .and(path("/repos/o/userinfo-redirect"))
        .respond_with(ResponseTemplate::new(302).insert_header(
            "location",
            format!("http://{}:{}@{same_host_port}/after", "user", "pass"),
        ))
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/after"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "reached": true })))
        .with_priority(1)
        .mount(&server)
        .await;

    // 4. Same-origin redirect loop stops after 5 redirects (6 total requests).
    Mock::given(method("GET"))
        .and(path("/repos/o/loop"))
        .respond_with(ResponseTemplate::new(302).insert_header("location", "/repos/o/loop"))
        .with_priority(1)
        .mount(&server)
        .await;

    let client = GitHubClient::with_base_url("gh-secret", "o/r", "centinela", server.uri()).unwrap();

    let ok = client
        .request(Method::GET, "/repos/o/old", RequestOptions::default())
        .await
        .unwrap();
    assert_eq!(ok.data["renamed"], true);

    let off_origin = client
        .request(
            Method::GET,
            "/repos/o/evil-redirect",
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(off_origin, GitHubError::Http { status: 302, .. }),
        "expected 302 Http error, got {off_origin:?}"
    );
    assert!(evil_server.received_requests().await.unwrap().is_empty());

    let userinfo = client
        .request(
            Method::GET,
            "/repos/o/userinfo-redirect",
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(userinfo, GitHubError::Http { status: 302, .. }),
        "expected 302 Http error for userinfo redirect, got {userinfo:?}"
    );

    let loop_err = client
        .request(Method::GET, "/repos/o/loop", RequestOptions::default())
        .await
        .unwrap_err();
    assert!(
        matches!(loop_err, GitHubError::Http { status: 302, .. }),
        "expected 302 Http error on redirect loop, got {loop_err:?}"
    );

    let server_reqs = server.received_requests().await.unwrap();
    assert!(
        server_reqs.iter().all(|r| r.url.path() != "/after"),
        "userinfo redirect target must not be requested"
    );
    let loop_hits = server_reqs
        .iter()
        .filter(|r| r.url.path() == "/repos/o/loop")
        .count();
    assert_eq!(loop_hits, 6, "expected 1 initial + 5 redirect attempts");
}

#[tokio::test]
async fn registry_info_with_github_http_client_does_not_follow_redirects() {
    let api_server = MockServer::start().await;
    let registry_server = MockServer::start().await;
    let target_server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path("/demo-pkg"))
        .respond_with(
            ResponseTemplate::new(302)
                .insert_header("location", format!("{}/demo-pkg", target_server.uri())),
        )
        .with_priority(1)
        .mount(&registry_server)
        .await;
    Mock::given(method("GET"))
        .and(path("/demo-pkg"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "versions": { "1.0.0": { "license": "MIT" } },
            "time": { "1.0.0": "2026-01-01T00:00:00Z" }
        })))
        .mount(&target_server)
        .await;

    let client =
        GitHubClient::with_base_url("gh-secret", "o/r", "centinela", api_server.uri()).unwrap();
    let info = registry_info(
        client.http(),
        &registry_server.uri(),
        "demo-pkg",
        "1.0.0",
        1_767_312_000_000,
    )
    .await;
    assert_eq!(info, RegistryInfo::default());
    assert!(target_server.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn ghes_base_url_paginates_and_queries_graphql_cleanly() {
    let srv = MockServer::start().await;
    let page2 = format!("{}/api/v3/repos/o/r/pulls/7/files?per_page=100&page=2", srv.uri());

    Mock::given(method("GET"))
        .and(path("/api/v3/repos/o/r/pulls/7/files"))
        .and(query_param("per_page", "100"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("link", format!("<{page2}>; rel=\"next\""))
                .set_body_json(json!([{ "filename": "one.rs" }])),
        )
        .with_priority(1)
        .up_to_n_times(1)
        .mount(&srv)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/v3/repos/o/r/pulls/7/files"))
        .and(query_param("page", "2"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([{ "filename": "two.rs" }])))
        .mount(&srv)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": {
                "repository": { "pullRequest": { "reviewThreads": { "nodes": [{
                    "id": "T1", "isResolved": false,
                    "root": { "nodes": [] }, "recent": { "nodes": [] }
                }] } } }
            }
        })))
        .mount(&srv)
        .await;

    let client =
        GitHubClient::with_base_url("tok", "o/r", "centinela", format!("{}/api/v3", srv.uri()))
            .unwrap();
    let files = client.pull_files(7).await.unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files[0]["filename"], "one.rs");
    assert_eq!(files[1]["filename"], "two.rs");
    assert_eq!(client.review_threads(7).await.unwrap().len(), 1);
}
