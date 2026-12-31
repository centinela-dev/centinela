//! Native replay harness for all `evals/fixtures/*.json` precision/recall cases and default config validation.

use centinela_core::checks::{
    DependencyInfo, GlossaryEntry, LocaleGap, PrCommit, PrFile, PrTotals, PullRequestCheckInput,
    TypoInfo, check_issue, check_pull_request_with_warn,
};
use centinela_core::config::{parse_config_with_warn, resolve_config_with_warn};
use centinela_core::core::{
    adds_escaped_path, restore_shown_paths, sanitize_prompt_text, sanitize_xml_attr,
    show_one_line_path,
};
use centinela_core::hygiene::{
    BranchPrInfo, CheckRunInfo, OpenPullInfo, check_branch_state, check_ci_failures,
    check_migration_collisions, check_pr_overlap,
};
use centinela_core::learnings::{
    apply_suppressions, detect_regression_pulls, escape_prose, inline_code, plan_learning_updates,
    sanitize_prose, sanitize_xml_text,
};
use centinela_core::packs::apply_stack;
use centinela_core::time_util::parse_iso8601_ms;
use centinela_core::walkthrough::{AgentPromptFinding, build_agent_prompt};
use centinela_core::workflows::WorkflowFile;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::PathBuf;

const FIXTURE_FILES: &[&str] = &[
    "puntovivo-cases.json",
    "regression-learning-cases.json",
    "glob-cases.json",
    "regex-safety-cases.json",
    "prose-cases.json",
];

fn str_vec_field(v: &Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default()
}

struct CaseOutcome {
    id: String,
    passed: bool,
    true_positives: usize,
    false_negatives: Vec<String>,
    false_positives: Vec<String>,
    found: Vec<String>,
}

fn evaluate_case(entry: &Value) -> CaseOutcome {
    let base_config = match entry.get("config") {
        Some(cfg) if !cfg.is_null() => {
            resolve_config_with_warn(cfg, &mut |_| {}).expect("valid fixture config")
        }
        _ => parse_config_with_warn("", &mut |_| {}).expect("default config"),
    };
    let packs = str_vec_field(entry, "packs");
    let base_paths = str_vec_field(entry, "basePaths");
    let applied = apply_stack(&base_config, &packs, &base_paths);
    let config = applied.config;
    let rules = applied.rules;

    let id = entry.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
    let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("pr");
    let must_find: Vec<String> = entry
        .pointer("/expect/mustFind")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    let must_not_find: Vec<String> = entry
        .pointer("/expect/mustNotFind")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();

    let mut found_order = Vec::new();
    let mut found_set = HashSet::new();
    let mut add_found = |item: String| {
        if found_set.insert(item.clone()) {
            found_order.push(item);
        }
    };

    if kind == "regression-learn" {
        let harvest = config
            .pointer("/learnings/harvestRegressions")
            .and_then(Value::as_bool)
            != Some(false);
        let pulls: Vec<Value> = entry
            .get("pulls")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let repo = entry.get("repo").and_then(Value::as_str).unwrap_or("owner/repo");
        let now_str = entry
            .get("now")
            .and_then(Value::as_str)
            .unwrap_or("2026-12-04T00:00:00Z");
        let now_ms = parse_iso8601_ms(now_str).unwrap_or(0);
        let lookback = config
            .pointer("/learnings/regressionLookbackDays")
            .and_then(Value::as_i64)
            .unwrap_or(30);
        let detected = if harvest {
            detect_regression_pulls(&pulls, repo, now_ms, lookback, 60, 8)
        } else {
            Vec::new()
        };
        let regressions: Vec<Value> = detected
            .iter()
            .map(|r| {
                let regressed_pr = r.target_pr.map(|num| {
                    json!({
                        "number": num,
                        "title": "",
                        "body": "",
                        "files": [],
                        "diff": ""
                    })
                });
                json!({
                    "kind": r.kind,
                    "reason": r.reason,
                    "mergedAt": r.merged_at,
                    "revertedCommit": r.reverted_commit,
                    "fixPr": { "number": r.pr, "title": r.title, "body": "", "files": [], "diff": "" },
                    "regressedPr": regressed_pr,
                    "paths": []
                })
            })
            .collect();
        for r in &detected {
            let label = match r.target_pr {
                Some(t) => format!("{}:#{}->#{t}", r.kind, r.pr),
                None => format!("{}:#{}", r.kind, r.pr),
            };
            add_found(label);
        }
        if let Some(rc) = entry.get("regressionCandidates")
            && !rc.is_null()
        {
            let plan = plan_learning_updates(&json!({
                "signals": { "maintainerComments": [], "feedback": [], "regressions": regressions },
                "regressionCandidates": rc,
                "stacks": entry.get("stacks").cloned().unwrap_or_else(|| json!([])),
                "repo": repo,
                "isPrivate": entry.get("isPrivate").and_then(Value::as_bool) == Some(true),
                "config": config,
            }));
            for item in plan["addedLocal"].as_array().into_iter().flatten() {
                if let Some(lid) = item.get("id").and_then(Value::as_str) {
                    add_found(format!("learning-local:{lid}"));
                    if item.get("pattern").and_then(Value::as_str).is_some_and(|p| !p.is_empty()) {
                        add_found(format!("learning-pattern:{lid}"));
                    }
                }
            }
            for item in plan["addedShared"].as_array().into_iter().flatten() {
                if let Some(lid) = item.pointer("/entry/id").and_then(Value::as_str) {
                    add_found(format!("learning-shared:{lid}"));
                    if item
                        .pointer("/entry/pattern")
                        .and_then(Value::as_str)
                        .is_some_and(|p| !p.is_empty())
                    {
                        add_found(format!("learning-pattern:{lid}"));
                    }
                }
            }
            for item in plan["astGrepProposals"].as_array().into_iter().flatten() {
                if let Some(rid) = item.pointer("/rule/id").and_then(Value::as_str) {
                    add_found(format!("ast-grep:{rid}"));
                }
            }
            for item in plan["pathInstructionProposals"].as_array().into_iter().flatten() {
                if let Some(paths) = item.pointer("/entry/paths").and_then(Value::as_array) {
                    let joined = paths
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(",");
                    add_found(format!("path-instruction:{joined}"));
                }
            }
        }
    } else if kind == "issue" {
        let title = entry.get("title").and_then(Value::as_str).unwrap_or("");
        let body = entry.get("body").and_then(Value::as_str).unwrap_or("");
        let labels = str_vec_field(entry, "labels");
        for f in check_issue(title, body, &labels, &config) {
            add_found(f.id);
        }
    } else if kind == "prose" {
        let text = entry.get("text").and_then(Value::as_str).unwrap_or("");
        add_found(format!("line:{}", sanitize_prose(text, 700)));
        add_found(format!("comment:{}", escape_prose(text, 700)));
        add_found(format!("code:{}", inline_code(text, 200)));
        add_found(format!("prompt:{}", sanitize_prompt_text(text)));
        add_found(format!("prompt-20:{}", sanitize_xml_text(text, 20)));
        add_found(format!("path:{}", sanitize_xml_attr(text)));
        add_found(format!("shown-path:{}", show_one_line_path(text)));
        let finding = AgentPromptFinding { title: Some(text.to_owned()), ..Default::default() };
        let agent = build_agent_prompt(&[finding], 1);
        let item = agent.split("\n<review_findings>\n").nth(1).unwrap_or("");
        add_found(format!("agent-prompt:{}", item.trim_end_matches("\n</review_findings>")));
        let severity = AgentPromptFinding { severity: Some(text.to_owned()), ..Default::default() };
        let detail = AgentPromptFinding { detail: Some(text.to_owned()), ..Default::default() };
        for (field, finding) in [("severity", severity), ("detail", detail)] {
            let agent = build_agent_prompt(&[finding], 1);
            let item = agent.split("\n<review_findings>\n").nth(1).unwrap_or("");
            let item = item.trim_end_matches("\n</review_findings>");
            add_found(format!("agent-{field}:{item}"));
        }
        let paths = str_vec_field(entry, "paths");
        add_found(format!("answer:{}", restore_shown_paths(text, &paths)));
        let replaces = entry.get("replaces").and_then(Value::as_str).unwrap_or("");
        add_found(format!(
            "suggestion-dropped:{}",
            adds_escaped_path(text, replaces, &paths)
        ));
    } else {
        let files: Vec<PrFile> = entry
            .get("files")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let commits: Vec<PrCommit> = entry
            .get("commits")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let totals: PrTotals = entry
            .get("totals")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or(PrTotals {
                files: Some(files.len()),
                commits: Some(commits.len()),
            });
        let workflows: Vec<WorkflowFile> = entry
            .get("workflows")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let locale_gaps: Vec<LocaleGap> = entry
            .get("localeGaps")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let dependencies: Vec<DependencyInfo> = entry
            .get("dependencies")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let typos: Vec<TypoInfo> = entry
            .get("typos")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let glossary: BTreeMap<String, Vec<GlossaryEntry>> = BTreeMap::new();

        let pr_input = PullRequestCheckInput {
            title: entry.get("title").and_then(Value::as_str).unwrap_or(""),
            body: entry.get("body").and_then(Value::as_str).unwrap_or(""),
            author: entry
                .get("author")
                .and_then(Value::as_str)
                .unwrap_or("contributor"),
            repo: Some(entry.get("repo").and_then(Value::as_str).unwrap_or("owner/repo")),
            files: &files,
            commits: &commits,
            totals: Some(&totals),
            config: &config,
            rules: &rules,
            workflows: &workflows,
            locale_gaps: &locale_gaps,
            dependencies: &dependencies,
            typos: &typos,
            glossary: &glossary,
        };
        let mut raw = check_pull_request_with_warn(&pr_input, &mut |_| {});

        let pr_info: BranchPrInfo = entry
            .get("pr")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let behind_by = entry.get("behindBy").and_then(Value::as_i64);
        raw.extend(check_branch_state(&pr_info, behind_by, &config));
        raw.extend(check_migration_collisions(&files, &base_paths, &config));

        let open_pulls: Vec<OpenPullInfo> = entry
            .get("openPulls")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let number = entry.get("number").and_then(Value::as_u64).unwrap_or(1);
        raw.extend(check_pr_overlap(number, &commits, &open_pulls, &config));

        let check_runs: Vec<CheckRunInfo> = entry
            .get("checkRuns")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        raw.extend(check_ci_failures(&check_runs, &config));

        let suppressions: Vec<Value> = entry
            .get("suppressions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for f in apply_suppressions(&raw, &suppressions) {
            add_found(f.id);
        }
    }

    let true_positives = must_find.iter().filter(|id| found_set.contains(*id)).count();
    let false_negatives: Vec<String> = must_find
        .iter()
        .filter(|id| !found_set.contains(*id))
        .cloned()
        .collect();
    let false_positives: Vec<String> = must_not_find
        .iter()
        .filter(|id| found_set.contains(*id))
        .cloned()
        .collect();
    let passed = false_negatives.is_empty() && false_positives.is_empty();

    CaseOutcome {
        id,
        passed,
        true_positives,
        false_negatives,
        false_positives,
        found: found_order,
    }
}

#[test]
fn embedded_defaults_resolve_cleanly() {
    let resolved = resolve_config_with_warn(&json!({}), &mut |_| {}).expect("resolve default config");
    assert!(resolved.is_object());
    assert!(resolved["ai"].is_object());
    assert!(resolved["learnings"].is_object());
}

#[test]
fn all_eval_fixtures_pass_with_full_precision_and_recall() {
    let fixtures_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../evals/fixtures");
    let mut total_cases = 0usize;
    let mut total_tp = 0usize;
    let mut total_fn = 0usize;
    let mut total_fp = 0usize;
    let mut failures = Vec::new();

    for name in FIXTURE_FILES {
        let raw = fs::read_to_string(fixtures_dir.join(name))
            .unwrap_or_else(|e| panic!("failed to read fixture {name}: {e}"));
        let cases: Vec<Value> = serde_json::from_str(&raw)
            .unwrap_or_else(|e| panic!("invalid JSON in fixture {name}: {e}"));
        for case in &cases {
            total_cases += 1;
            let outcome = evaluate_case(case);
            total_tp += outcome.true_positives;
            total_fn += outcome.false_negatives.len();
            total_fp += outcome.false_positives.len();
            if !outcome.passed {
                failures.push(format!(
                    "{}: fn={:?}, fp={:?}, found={:?}",
                    outcome.id, outcome.false_negatives, outcome.false_positives, outcome.found
                ));
            }
        }
    }

    assert!(total_cases >= 35, "expected at least 35 eval cases, got {total_cases}");
    assert!(total_tp > 0);
    assert_eq!(total_fn, 0, "eval false negatives:\n{}", failures.join("\n"));
    assert_eq!(total_fp, 0, "eval false positives:\n{}", failures.join("\n"));
    assert!(failures.is_empty(), "eval failures:\n{}", failures.join("\n"));
}
