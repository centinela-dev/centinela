use std::path::PathBuf;
use std::process::Command;

fn bin_path() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_centinela"))
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("repo root")
}

#[test]
fn version_matches_workspace_version() {
    let out = Command::new(bin_path())
        .arg("--version")
        .current_dir(repo_root())
        .output()
        .expect("run --version");
    assert!(out.status.success());
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        env!("CARGO_PKG_VERSION")
    );
}

#[test]
fn native_check_config_handles_help_errors_and_valid_repo_config() {
    let help = Command::new(bin_path())
        .args(["check-config", "--help"])
        .current_dir(repo_root())
        .output()
        .expect("check-config --help");
    assert!(help.status.success());
    assert_eq!(
        String::from_utf8_lossy(&help.stdout).trim(),
        "Usage:\n  centinela check-config [path]   Validate .github/centinela.json (or a given file)"
    );

    let missing = Command::new(bin_path())
        .args(["check-config", "does-not-exist.json"])
        .current_dir(repo_root())
        .output()
        .expect("check-config missing");
    assert_eq!(missing.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&missing.stderr).trim(),
        "centinela: config file not found: does-not-exist.json"
    );

    let dir = Command::new(bin_path())
        .args(["check-config", "rust"])
        .current_dir(repo_root())
        .output()
        .expect("check-config dir");
    assert_eq!(dir.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&dir.stderr).trim(),
        "centinela: not a config file: rust"
    );

    let extra_arg = Command::new(bin_path())
        .args(["check-config", "a.json", "b.json"])
        .current_dir(repo_root())
        .output()
        .expect("check-config extra positional");
    assert_eq!(extra_arg.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&extra_arg.stderr).trim(),
        "centinela check-config: expected at most one config file path"
    );

    let unknown_flag = Command::new(bin_path())
        .args(["check-config", "--bogus"])
        .current_dir(repo_root())
        .output()
        .expect("check-config unknown flag");
    assert_eq!(unknown_flag.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&unknown_flag.stderr).contains("centinela check-config:"));

    let valid = Command::new(bin_path())
        .args(["check-config", ".github/centinela.json"])
        .current_dir(repo_root())
        .output()
        .expect("check-config valid repo config");
    assert!(
        valid.status.success(),
        "repo config failed: {}",
        String::from_utf8_lossy(&valid.stderr)
    );
    assert!(
        String::from_utf8_lossy(&valid.stdout).starts_with("OK .github/centinela.json (mode="),
        "stdout={}",
        String::from_utf8_lossy(&valid.stdout)
    );
}

#[test]
fn native_check_config_rejects_invalid_and_warns_on_redos() {
    let dir = std::env::temp_dir().join(format!("centinela-check-cfg-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);

    let bad_path = dir.join("bad.json");
    std::fs::write(&bad_path, r#"{"unknownKey": true}"#).unwrap();
    let bad = Command::new(bin_path())
        .args(["check-config", bad_path.to_str().unwrap()])
        .output()
        .expect("bad config");
    assert_eq!(bad.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&bad.stderr).contains(r#"unknown config key "unknownKey""#)
    );

    let warn_path = dir.join("warn.json");
    std::fs::write(
        &warn_path,
        r#"{"rules":{"custom":[{"id":"slow","severity":"suggestion","message":"avoid","pattern":"(a+)+$"}]}}"#,
    )
    .unwrap();
    let warned = Command::new(bin_path())
        .args(["check-config", warn_path.to_str().unwrap()])
        .output()
        .expect("warn config");
    assert!(warned.status.success());
    let stdout = String::from_utf8_lossy(&warned.stdout);
    assert!(stdout.contains("rules.custom[0].pattern may stall the review"));
    assert!(stdout.contains("OK "));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn native_ai_review_reports_missing_provider_credentials() {
    let dir = std::env::temp_dir().join(format!("centinela-ai-cred-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&dir)
            .output()
            .expect("git");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    };
    run_git(&["init", "-q", "-b", "main"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    std::fs::write(dir.join("app.js"), "export const a = 1;\n").unwrap();
    run_git(&["add", "app.js"]);
    run_git(&["commit", "-q", "-m", "init"]);
    std::fs::write(dir.join("app.js"), "export const a = 2;\n").unwrap();
    run_git(&["add", "app.js"]);

    let ai_rust = Command::new(bin_path())
        .args(["review", "--ai", "--staged", "--dir", dir.to_str().unwrap()])
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("GEMINI_API_KEY")
        .env_remove("OPENAI_API_KEY")
        .env_remove("GITHUB_MODELS_TOKEN")
        .env_remove("ANTHROPIC_FEDERATION_RULE_ID")
        .env_remove("ANTHROPIC_ORGANIZATION_ID")
        .output()
        .expect("review --ai native");
    assert!(!ai_rust.status.success());
    let stderr = String::from_utf8_lossy(&ai_rust.stderr);
    assert!(
        stderr.contains("centinela review --ai: no AI provider credentials configured"),
        "stderr={stderr}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
