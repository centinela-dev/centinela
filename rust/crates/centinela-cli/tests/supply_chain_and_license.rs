//! Release supply-chain, action/workflow security, schema parity, and license verification tests.

use centinela_core::hash::sha256_hex;
use centinela_core::workflows::{ChangedFileRef, WorkflowFile, check_workflows};
use regex::Regex;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

static SEQ: AtomicU64 = AtomicU64::new(0);

const CANONICAL_APACHE_2_SHA256: &str =
    "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4";
const CANONICAL_APACHE_2_PRE_END_SHA256: &str =
    "09ae9bf1886f530f7338889ef805f37b288ec6adedd1e1e32058921acf05a782";
const END_OF_TERMS: &str = "END OF TERMS AND CONDITIONS";
const APPENDIX_HEADER: &str = "APPENDIX: How to apply the Apache License to your work.";

const REQUIRED_TARGETS: &[(&str, &str)] = &[
    ("x86_64-unknown-linux-musl", "tar.gz"),
    ("aarch64-unknown-linux-musl", "tar.gz"),
    ("aarch64-apple-darwin", "tar.gz"),
    ("x86_64-apple-darwin", "tar.gz"),
    ("x86_64-pc-windows-msvc", "zip"),
];

fn bin_path() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_centinela"))
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("repo root")
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "centinela-sc-{label}-{}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn sample_checksums(version: &str) -> String {
    REQUIRED_TARGETS
        .iter()
        .enumerate()
        .map(|(i, (target, ext))| {
            let hex = (i + 1).to_string().repeat(64);
            format!("{hex}  centinela-{version}-{target}.{ext}")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn step_script(yaml: &str, name: &str) -> String {
    let marker = format!("- name: {name}\n");
    let start = yaml
        .find(&marker)
        .unwrap_or_else(|| panic!("missing step \"{name}\""));
    let rest = &yaml[start + marker.len()..];
    let end = Regex::new(r"(?m)^ +- (?:name: |uses: )")
        .unwrap()
        .find(rest)
        .map(|m| m.start())
        .unwrap_or(rest.len());
    let step = &rest[..end];
    let run_re = Regex::new(r"(?m)^( +)run: \|\n([\s\S]*)$").unwrap();
    let caps = run_re
        .captures(step)
        .unwrap_or_else(|| panic!("no run script in step \"{name}\""));
    let indent = format!("{}  ", &caps[1]);
    caps[2]
        .lines()
        .map(|line| line.strip_prefix(&indent).unwrap_or(line))
        .collect::<Vec<_>>()
        .join("\n")
}

fn extract_input_names(action_yaml: &str) -> Vec<String> {
    let before_runs = action_yaml.split("\nruns:").next().unwrap_or("");
    let inputs = before_runs.split("inputs:\n").nth(1).unwrap_or("");
    let re = Regex::new(r"(?m)^  ([a-z0-9-]+):").unwrap();
    let mut names: Vec<String> = re.captures_iter(inputs).map(|c| c[1].to_owned()).collect();
    names.sort();
    names
}

#[test]
fn license_and_notice_match_canonical_apache_2() {
    let root = repo_root();
    let license = fs::read_to_string(root.join("LICENSE")).unwrap();
    assert!(!license.contains('\r'), "LICENSE must use LF line endings");
    assert!(license.contains(END_OF_TERMS));
    assert!(license.contains(APPENDIX_HEADER));

    let end_idx = license.find(END_OF_TERMS).unwrap();
    let normalized_pre_end = license[..end_idx]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    assert_eq!(sha256_hex(&normalized_pre_end), CANONICAL_APACHE_2_PRE_END_SHA256);
    assert_eq!(sha256_hex(&license), CANONICAL_APACHE_2_SHA256);

    let notice = fs::read_to_string(root.join("NOTICE")).unwrap();
    assert!(!notice.contains('\r'), "NOTICE must use LF line endings");
    assert!(notice.contains("Copyright 2026 Johnny IV Young Ospino"));

    let cargo = fs::read_to_string(root.join("rust/Cargo.toml")).unwrap();
    assert!(cargo.contains("license = \"Apache-2.0\""));
}

#[test]
fn schemas_stay_byte_identical_between_root_and_contracts_package() {
    let root = repo_root();
    for name in ["centinela.schema.json", "run-event.schema.json"] {
        let a = fs::read_to_string(root.join("schema").join(name)).unwrap();
        let b = fs::read_to_string(root.join("packages/contracts/schema").join(name)).unwrap();
        assert_eq!(a, b, "{name} drifted between schema/ and packages/contracts/schema/");
    }
}

#[test]
fn pin_release_cli_fails_closed_on_empty_input_and_verifies_updates() {
    let dir = TempDir::new("pin-cli");
    let sums = dir.path().join("SHA256SUMS.txt");
    let action_copy = dir.path().join("action.yml");
    let formula_out = dir.path().join("centinela.rb");
    let original = fs::read_to_string(repo_root().join("action.yml")).unwrap();
    let template = repo_root().join("packaging/homebrew/centinela.rb.tmpl");

    fs::write(&sums, "").unwrap();
    fs::write(&action_copy, &original).unwrap();
    let empty_out = Command::new(bin_path())
        .args([
            "pin-release",
            "--checksums",
            sums.to_str().unwrap(),
            "--action",
            action_copy.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!empty_out.status.success());
    assert!(String::from_utf8_lossy(&empty_out.stderr).to_lowercase().contains("empty"));
    assert_eq!(fs::read_to_string(&action_copy).unwrap(), original);

    fs::write(&sums, format!("{}\n", sample_checksums("v2.1.0-rc.1"))).unwrap();
    let ok = Command::new(bin_path())
        .args([
            "pin-release",
            "--checksums",
            sums.to_str().unwrap(),
            "--version",
            "v2.1.0-rc.1",
            "--action",
            action_copy.to_str().unwrap(),
            "--homebrew-template",
            template.to_str().unwrap(),
            "--homebrew-out",
            formula_out.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(ok.status.success(), "{}", String::from_utf8_lossy(&ok.stderr));

    let updated = fs::read_to_string(&action_copy).unwrap();
    assert!(updated.contains("CENTINELA_RELEASE_VERSION: v2.1.0-rc.1 # pin:release-version"));
    let formula = fs::read_to_string(&formula_out).unwrap();
    assert!(formula.contains("version \"2.1.0-rc.1\""));
    assert!(formula.contains("license \"Apache-2.0\""));
    assert!(!Regex::new(r"__[A-Z0-9_]+__").unwrap().is_match(&formula));

    let check_ok = Command::new(bin_path())
        .args([
            "pin-release",
            "--checksums",
            sums.to_str().unwrap(),
            "--action",
            action_copy.to_str().unwrap(),
            "--homebrew-template",
            template.to_str().unwrap(),
            "--homebrew-out",
            formula_out.to_str().unwrap(),
            "--check",
        ])
        .output()
        .unwrap();
    assert!(check_ok.status.success(), "{}", String::from_utf8_lossy(&check_ok.stderr));

    // Tampered action.yml breaks --check.
    fs::write(&action_copy, updated.replace(&"1".repeat(64), &"f".repeat(64))).unwrap();
    let check_bad = Command::new(bin_path())
        .args([
            "pin-release",
            "--checksums",
            sums.to_str().unwrap(),
            "--action",
            action_copy.to_str().unwrap(),
            "--check",
        ])
        .output()
        .unwrap();
    assert!(!check_bad.status.success());

    // Tampered Homebrew formula breaks --check.
    fs::write(&formula_out, formula.replace(&"1".repeat(64), &"e".repeat(64))).unwrap();
    let formula_bad = Command::new(bin_path())
        .args([
            "pin-release",
            "--checksums",
            sums.to_str().unwrap(),
            "--homebrew-template",
            template.to_str().unwrap(),
            "--homebrew-out",
            formula_out.to_str().unwrap(),
            "--check",
        ])
        .output()
        .unwrap();
    assert!(!formula_bad.status.success());

    // Missing value for --version fails cleanly instead of consuming --check.
    let missing_val = Command::new(bin_path())
        .args([
            "pin-release",
            "--checksums",
            sums.to_str().unwrap(),
            "--version",
            "--check",
        ])
        .output()
        .unwrap();
    assert!(!missing_val.status.success());
    assert!(String::from_utf8_lossy(&missing_val.stderr).contains("Missing value"));
}

#[test]
fn action_yml_exposes_expected_inputs_and_runs_pure_rust_binary() {
    let root = repo_root();
    let action = fs::read_to_string(root.join("action.yml")).unwrap();
    let expected_inputs = vec![
        "ai-provider",
        "allow-learning-prs",
        "anthropic-api-key",
        "anthropic-federation-rule-id",
        "anthropic-organization-id",
        "anthropic-service-account-id",
        "anthropic-workspace-id",
        "app-client-id",
        "app-private-key",
        "ast-grep",
        "cloud-url",
        "gemini-api-key",
        "github-models-token",
        "github-token",
        "openai-api-key",
        "openai-base-url",
        "run-events-file",
        "shared-memory-repo",
        "typos",
    ];
    assert_eq!(extract_input_names(&action), expected_inputs);

    // Pure Rust v2 action must not install Node.js, run npm ci, or reference src/cli.mjs.
    assert!(!action.contains("actions/setup-node"));
    assert!(!action.contains("npm ci"));
    assert!(!action.contains("CENTINELA_NODE_CLI"));
    assert!(!action.contains("src/cli.mjs"));
    assert!(action.contains("\"$CENTINELA_BIN\" action"));
    assert!(action.contains("sha256sum --check --strict"));
    assert!(action.contains("CENTINELA_RUN_EVENTS_FILE_INPUT"));
    assert!(action.contains("CENTINELA_CLOUD_URL_INPUT"));

    // GitHub Models stays retired and is never forwarded by reusable-centinela.yml.
    assert!(Regex::new(r"github-models-token:\n\s+description: Retired in v2.*leaves AI off").unwrap().is_match(&action));
    assert!(action.contains("github-models is retired in v2 and turns AI off"));
    let reusable = fs::read_to_string(root.join(".github/workflows/reusable-centinela.yml")).unwrap();
    assert!(!reusable.contains("github-models-token"));
}

#[test]
fn release_yml_and_action_yml_pass_workflow_security_checks() {
    let root = repo_root();
    let release_yml = fs::read_to_string(root.join(".github/workflows/release.yml")).unwrap();
    let action_yml = fs::read_to_string(root.join("action.yml")).unwrap();
    let files = [
        ChangedFileRef {
            filename: ".github/workflows/release.yml".to_owned(),
            status: Some("modified".to_owned()),
            patch: None,
        },
        ChangedFileRef {
            filename: "action.yml".to_owned(),
            status: Some("modified".to_owned()),
            patch: None,
        },
    ];
    let workflows = [
        WorkflowFile {
            file: ".github/workflows/release.yml".to_owned(),
            content: Some(release_yml),
        },
        WorkflowFile {
            file: "action.yml".to_owned(),
            content: Some(action_yml),
        },
    ];
    let findings = check_workflows(&files, &workflows, Some("centinela-dev"));
    assert!(findings.is_empty(), "workflow findings: {findings:?}");
}

#[test]
fn release_yml_enforces_supply_chain_invariants_without_node() {
    let root = repo_root();
    let release_yml = fs::read_to_string(root.join(".github/workflows/release.yml")).unwrap();
    let action_yml = fs::read_to_string(root.join("action.yml")).unwrap();

    let expected_regex = r"^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$";
    assert!(release_yml.contains(expected_regex));
    assert!(action_yml.contains(expected_regex));
    assert!(!release_yml.contains("actions/setup-node"), "release.yml should run purely in Rust");
    assert!(!release_yml.contains("--clobber"));
    assert!(release_yml.contains("rust/Cargo.toml"));
    assert!(
        Regex::new(r"tags:\n\s+- 'v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+\*'\n")
            .unwrap()
            .is_match(&release_yml)
    );
    assert!(
        Regex::new(r"name:\s*Attest build provenance\s*\n\s*if:\s*\$\{\{\s*github\.event_name == 'push' \|\| inputs\.publish == true\s*\}\}")
            .unwrap()
            .is_match(&release_yml)
    );
    let check_idx = release_yml
        .find("- name: Check the digests pinned in the Action")
        .expect("digest check step");
    let attest_idx = release_yml
        .find("- name: Attest build provenance")
        .expect("attest step");
    assert!(check_idx < attest_idx);
    let script = step_script(&release_yml, "Check the digests pinned in the Action");
    assert!(script.contains("pin-release"));
    assert!(script.contains("--action action.yml"));
    assert!(script.contains("--check"));
}

#[cfg(unix)]
#[test]
fn package_release_script_is_reproducible_and_fails_closed_on_empty_binary() {
    let dir = TempDir::new("pack");
    let script = repo_root().join("scripts/package-release.sh");
    let pack = |bin: &Path, archive: &Path| {
        Command::new("bash")
            .arg(&script)
            .arg(bin)
            .arg(archive)
            .output()
            .unwrap()
    };
    let pack_both = |run: &str| {
        let sub = dir.path().join(run);
        fs::create_dir_all(&sub).unwrap();
        let mut out = Vec::new();
        for (bin_name, ext) in [("centinela", "tar.gz"), ("centinela.exe", "zip")] {
            let bin = sub.join(bin_name);
            let archive = sub.join(format!("centinela.{ext}"));
            fs::write(&bin, b"binary").unwrap();
            let res = pack(&bin, &archive);
            assert!(res.status.success(), "{}", String::from_utf8_lossy(&res.stderr));
            out.push(fs::read(&archive).unwrap());
        }
        out
    };
    let first = pack_both("first");
    std::thread::sleep(std::time::Duration::from_millis(2_100));
    assert_eq!(pack_both("second"), first);

    let empty = dir.path().join("empty");
    let empty_archive = dir.path().join("empty.tar.gz");
    fs::write(&empty, b"").unwrap();
    assert!(!pack(&empty, &empty_archive).status.success());
    assert!(!empty_archive.exists());
}

#[cfg(unix)]
#[test]
fn release_workflow_steps_publish_only_from_matching_tag_and_flag_prereleases() {
    let root = repo_root();
    let release_yml = fs::read_to_string(root.join(".github/workflows/release.yml")).unwrap();
    let cargo = fs::read_to_string(root.join("rust/Cargo.toml")).unwrap();
    let ver = Regex::new(r#"(?m)^version = "([^"]+)""#)
        .unwrap()
        .captures(&cargo)
        .unwrap()[1]
        .to_owned();
    let tag = format!("v{ver}");
    let resolve_script = step_script(&release_yml, "Resolve release version");
    let run_resolve = |git_ref: &str, publish: &str| {
        Command::new("bash")
            .args(["-eo", "pipefail", "-c", &resolve_script])
            .current_dir(&root)
            .env("GITHUB_OUTPUT", "/dev/null")
            .env("INPUT_TAG", &tag)
            .env("INPUT_PUBLISH", publish)
            .env("REF_NAME", git_ref.rsplit('/').next().unwrap())
            .env("GITHUB_REF", git_ref)
            .env("EVENT_NAME", "workflow_dispatch")
            .output()
            .unwrap()
    };
    assert!(run_resolve("refs/heads/main", "false").status.success());
    assert!(run_resolve(&format!("refs/tags/{tag}"), "true").status.success());
    for bad_ref in ["refs/heads/main", &format!("refs/heads/{tag}"), "refs/tags/v0.0.1"] {
        let out = run_resolve(bad_ref, "true");
        assert!(!out.status.success(), "{bad_ref}");
        assert!(String::from_utf8_lossy(&out.stdout).contains("run this workflow from that tag"));
    }

    let publish_script = step_script(&release_yml, "Publish GitHub Release assets");
    let run_publish = |version: &str, exists: bool| {
        let stub = format!(
            "gh() {{ if [ \"$2\" = view ]; then return {}; fi; printf \"%s\\n\" \"$@\"; }}\n",
            if exists { 0 } else { 1 }
        );
        let out = Command::new("bash")
            .args(["-eo", "pipefail", "-c", &(stub + &publish_script)])
            .current_dir(&root)
            .env("VERSION", version)
            .output()
            .unwrap();
        assert!(out.status.success());
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let stable = run_publish("v2.0.2", false);
    assert!(stable.iter().any(|s| s == "--verify-tag"));
    assert!(!stable.iter().any(|s| s == "--prerelease"));
    assert!(run_publish("v2.0.2-rc.1", false).iter().any(|s| s == "--prerelease"));
    assert!(!run_publish("v2.0.2", true).iter().any(|s| s == "edit"));
    let rc_existing = run_publish("v2.0.2-rc.1", true);
    let edit_pos = rc_existing.iter().position(|s| s == "edit").unwrap();
    let upload_pos = rc_existing.iter().position(|s| s == "upload").unwrap();
    assert!(edit_pos < upload_pos);
}
