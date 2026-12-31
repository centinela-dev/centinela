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

/// A checkout with the release steps' inputs and five fake builds.
#[cfg(unix)]
fn release_checkout() -> TempDir {
    let dir = TempDir::new("release");
    let root = repo_root();
    for file in [
        "action.yml",
        "LICENSE",
        "NOTICE",
        "packaging/homebrew/centinela.rb.tmpl",
        "scripts/package-release.sh",
        "scripts/pin-release.sh",
    ] {
        let to = dir.path().join(file);
        fs::create_dir_all(to.parent().unwrap()).unwrap();
        fs::copy(root.join(file), to).unwrap();
    }
    for (target, ext) in REQUIRED_TARGETS {
        let name = if *ext == "zip" { "centinela.exe" } else { "centinela" };
        let bin = dir.path().join(format!("dist/bin/binary-{target}/{name}"));
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        // A tampered build that vouches for itself: running it makes any check pass.
        fs::write(&bin, "#!/bin/sh\ntouch build-was-run\necho Verified\n").unwrap();
        let mode = std::os::unix::fs::PermissionsExt::from_mode(0o755);
        fs::set_permissions(&bin, mode).unwrap();
    }
    dir
}

#[cfg(unix)]
fn run_release_step(dir: &Path, name: &str) -> std::process::Output {
    let release_yml =
        fs::read_to_string(repo_root().join(".github/workflows/release.yml")).unwrap();
    Command::new("bash")
        .args(["-eo", "pipefail", "-c", &step_script(&release_yml, name)])
        .current_dir(dir)
        .env("VERSION", "v9.8.7-rc.1")
        .output()
        .unwrap()
}

#[cfg(unix)]
fn pin_release(dir: &Path, args: &[&str]) -> std::process::Output {
    Command::new("bash")
        .arg("scripts/pin-release.sh")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap()
}

#[cfg(unix)]
#[test]
fn the_release_digest_gate_never_runs_the_binaries_it_checks() {
    const GATE: &str = "Check the digests pinned in the Action";
    let dir = release_checkout();
    let at = |file: &str| dir.path().join(file);
    for step in ["Package release archives", "Generate SHA256SUMS.txt and Homebrew formula"] {
        let out = run_release_step(dir.path(), step);
        assert!(out.status.success(), "{step}: {}", String::from_utf8_lossy(&out.stderr));
    }
    let sums = fs::read_to_string(at("dist/release/SHA256SUMS.txt")).unwrap();
    let formula = fs::read_to_string(at("dist/release/centinela.rb")).unwrap();
    assert!(formula.contains("version \"9.8.7-rc.1\""), "{formula}");
    assert!(!formula.contains("__"), "{formula}");
    for line in sums.lines().filter(|line| !line.ends_with(".zip")) {
        assert!(formula.contains(&line[..64]), "{line}");
    }

    let gate = run_release_step(dir.path(), GATE);
    assert!(!gate.status.success(), "the Action pins other digests");
    let pinned = pin_release(
        dir.path(),
        &["--checksums", "dist/release/SHA256SUMS.txt", "--action", "action.yml"],
    );
    assert!(pinned.status.success(), "{}", String::from_utf8_lossy(&pinned.stderr));
    let gate = run_release_step(dir.path(), GATE);
    assert!(gate.status.success(), "{}", String::from_utf8_lossy(&gate.stderr));

    fs::write(at("dist/release/SHA256SUMS.txt"), sums.replacen(&sums[..8], "00000000", 1)).unwrap();
    assert!(!run_release_step(dir.path(), GATE).status.success(), "one other digest");
    fs::write(at("dist/release/SHA256SUMS.txt"), "").unwrap();
    assert!(!run_release_step(dir.path(), GATE).status.success(), "empty checksums");
    assert!(!at("build-was-run").exists(), "a release step ran a built binary");
}

#[cfg(unix)]
#[test]
fn pin_release_rejects_bad_input_without_writing() {
    let dir = release_checkout();
    let write = |file: &str, text: &str| fs::write(dir.path().join(file), text).unwrap();
    let action = fs::read_to_string(dir.path().join("action.yml")).unwrap();
    let template = "packaging/homebrew/centinela.rb.tmpl";
    let formula = fs::read_to_string(dir.path().join(template)).unwrap();
    let good = format!("{}\n", sample_checksums("v2.1.0"));
    let first = good.lines().next().unwrap();
    let all = [
        "--checksums", "sums", "--version", "v2.1.0", "--action", "action.yml",
        "--homebrew-template", template, "--homebrew-out", "out.rb",
    ];
    let rejects = |args: &[&str], message: &str| {
        let before = fs::read_to_string(dir.path().join("action.yml")).unwrap();
        let out = pin_release(dir.path(), args);
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success() && err.contains(message), "{message}: {err}");
        assert_eq!(fs::read_to_string(dir.path().join("action.yml")).unwrap(), before);
        assert!(!dir.path().join("out.rb").exists(), "{message}");
    };

    for (sums, message) in [
        (String::new(), "empty"),
        ("\n".to_owned(), "unexpected line"),
        (good.replace(first, ""), "unexpected line"),
        (good.replace(&format!("{first}\n"), ""), "no digest for x86_64-unknown-linux-musl"),
        (format!("{good}{first}\n"), "duplicate"),
        (good.replacen('1', "g", 1), "unexpected line"),
        (good.replacen('1', "", 1), "unexpected line"),
        (good.replace("msvc.zip", "msvc.tar.gz"), "unexpected line"),
        (good.replacen("v2.1.0", "v2.0.9", 1), "expected version v2.1.0"),
    ] {
        write("sums", &sums);
        rejects(&all, message);
    }

    write("sums", &good);
    rejects(&["--checksums", "sums", "--version", "--check"], "missing value for --version");
    rejects(&["--checksums", "sums", "--check"], "nothing to pin");
    let pair = "--homebrew-template and --homebrew-out go together";
    for option in [["--homebrew-template", template], ["--homebrew-out", "out.rb"]] {
        let args = [&all[..6], &option[..]].concat();
        rejects(&args, pair);
        rejects(&[&args[..], &["--check"]].concat(), pair);
    }
    for option in all.iter().filter(|arg| arg.starts_with("--")) {
        rejects(&[option], &format!("missing value for {option}"));
        rejects(&[option, ""], &format!("missing value for {option}"));
        rejects(&[option, "--check"], &format!("missing value for {option}"));
    }
    write("action.yml", &action.replace(" # pin:sha256:x86_64-apple-darwin", ""));
    rejects(&all, "pin:sha256:x86_64-apple-darwin");
    write("action.yml", &action.replace(" # pin:release-version", ""));
    rejects(&all, "pin:release-version");
    write("action.yml", &action);
    write(template, &formula.replace("__SHA256_X86_64_APPLE_DARWIN__", "x"));
    rejects(&all, "has no __SHA256_X86_64_APPLE_DARWIN__");
    write(template, &format!("{formula}__OTHER__\n"));
    rejects(&all, "placeholders without a value");
    write(template, &formula);

    assert!(pin_release(dir.path(), &all).status.success());
    let check = [&all[..], &["--check"]].concat();
    assert!(pin_release(dir.path(), &check).status.success());
    let pinned = fs::read_to_string(dir.path().join("out.rb")).unwrap();
    write("out.rb", &pinned.replace("2.1.0", "2.0.9"));
    assert!(!pin_release(dir.path(), &check).status.success(), "another formula");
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
    assert!(!action.contains("CENTINELA_ENGINE"));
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
fn shipped_workflows_and_action_pass_security_checks() {
    let scan = |file: &str, content: &str| {
        let lines: Vec<String> = content.lines().map(|line| format!("+{line}")).collect();
        let patch = format!("@@ -0,0 +1,{} @@\n{}", lines.len(), lines.join("\n"));
        let changed = ChangedFileRef {
            filename: file.to_owned(),
            status: Some("added".to_owned()),
            patch: Some(patch),
        };
        let workflow = WorkflowFile { file: file.to_owned(), content: Some(content.to_owned()) };
        check_workflows(&[changed], &[workflow], Some("centinela-dev"))
    };
    for file in [
        ".github/workflows/release.yml",
        ".github/workflows/reusable-centinela-execute.yml",
        ".github/workflows/rust-advisories.yml",
        "action.yml",
    ] {
        let content = fs::read_to_string(repo_root().join(file)).unwrap();
        let mut findings = scan(file, &content);
        // fix-nits checks out the SHA its guard verified, which the scanner cannot prove.
        findings.retain(|f| {
            !(file.ends_with("execute.yml")
                && f.id == "workflow-pr-target-checkout"
                && f.params.get("via").and_then(|v| v.as_str()) == Some("computed"))
        });
        assert!(findings.is_empty(), "{file}: {findings:?}");
        let bad = scan(file, &format!("{content}    - uses: someone/tool@main\n"));
        assert!(bad.iter().any(|f| f.id == "workflow-unpinned-action"), "{file} was not scanned");
    }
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
    assert!(release_yml.contains("CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS: -C link-arg=-Brepro"));
    assert!(release_yml.contains("CARGO_TARGET_X86_64_APPLE_DARWIN_RUSTFLAGS=\"-C link-arg=--ld-path=$lld\""));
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

#[cfg(unix)]
#[test]
fn reusable_execute_guard_parses_the_pr_payload_without_node() {
    let workflow =
        fs::read_to_string(repo_root().join(".github/workflows/reusable-centinela-execute.yml"))
            .unwrap();
    let script = step_script(&workflow, "Verify same-repo PR and the reviewed head SHA");
    let stub = r#"
gh() { if [ "$1" = "api" ]; then printf '%s' "$PR_JSON"; fi; }
node() { return 127; }
"#;
    let sha = "0123456789abcdef0123456789abcdef01234567";
    let reviewed = format!("/centinela fix-nits {sha}");
    let run_guard = |comment: &str, payload: &str| {
        let dir = TempDir::new("exec-guard");
        let output_path = dir.path().join("github_output");
        fs::write(&output_path, "").unwrap();
        let out = Command::new("bash")
            .args(["-e", "-c", &format!("{stub}{script}")])
            .env("GITHUB_REPOSITORY", "centinela-dev/centinela")
            .env("GITHUB_OUTPUT", &output_path)
            .env("PR_NUMBER", "42")
            .env("COMMENT_BODY", comment)
            .env("PR_JSON", payload)
            .output()
            .unwrap();
        (
            out.status.success(),
            fs::read_to_string(&output_path).unwrap(),
        )
    };
    let pr = |state: &str, head_repo: &str, head_sha: &str, head_ref: &str| {
        serde_json::json!({
            "state": state,
            "head": { "repo": { "id": head_repo }, "sha": head_sha, "ref": head_ref },
            "base": { "repo": { "id": "base" } }
        })
        .to_string()
    };

    let valid = pr("open", "base", sha, "fix/nits");
    assert_eq!(
        run_guard(&reviewed, &valid),
        (
            true,
            format!("allowed=true\nhead_sha={sha}\nhead_ref=fix/nits\n")
        )
    );

    let deleted_fork = serde_json::json!({
        "state": "open",
        "head": { "repo": null, "sha": sha, "ref": "fix/nits" },
        "base": { "repo": { "id": "base" } }
    });
    let denied_output = (true, "allowed=false\n".to_owned());
    assert_eq!(run_guard("/centinela fix-nits", &valid), denied_output);
    let pushed_after_review = "f".repeat(40);
    for denied in [
        pr("open", "base", &pushed_after_review, "fix/nits"),
        pr("closed", "base", sha, "fix/nits"),
        pr("open", "fork", sha, "fix/nits"),
        deleted_fork.to_string(),
        pr("open", "base", &format!("{sha}\ninjected=1"), "fix/nits"),
        pr("open", "base", sha, "fix/nits\ninjected=1"),
    ] {
        assert_eq!(run_guard(&reviewed, &denied), denied_output, "{denied}");
    }

    for broken in [
        "{not json".to_owned(),
        "[]".to_owned(),
        format!("{valid} {{"),
    ] {
        let result = run_guard(&reviewed, &broken);
        assert_eq!(result, (false, String::new()), "{broken}");
    }
}

fn validate_deny_ignore_entries(toml: &str) -> Result<(), String> {
    let stripped: String = toml
        .lines()
        .map(|line| {
            let mut in_quotes = false;
            let mut escaped = false;
            for (idx, ch) in line.char_indices() {
                if escaped {
                    escaped = false;
                    continue;
                }
                match ch {
                    '\\' if in_quotes => escaped = true,
                    '"' => in_quotes = !in_quotes,
                    '#' if !in_quotes => return &line[..idx],
                    _ => {}
                }
            }
            line
        })
        .collect::<Vec<_>>()
        .join("\n");

    if Regex::new(r"(?m)^\s*\[\[advisories\.ignore\]\]")
        .unwrap()
        .is_match(&stripped)
    {
        return Err("use inline ignore = [{ id = ..., reason = ... }] entries".to_owned());
    }

    let start_re = Regex::new(r"\bignore\s*=\s*\[").unwrap();
    let Some(m) = start_re.find(&stripped) else {
        return Ok(());
    };
    let rest = &stripped[m.end()..];
    let mut in_quotes = false;
    let mut escaped = false;
    let mut depth = 1usize;
    let mut close_idx = None;
    for (idx, ch) in rest.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_quotes => escaped = true,
            '"' => in_quotes = !in_quotes,
            '[' if !in_quotes => depth += 1,
            ']' if !in_quotes => {
                depth -= 1;
                if depth == 0 {
                    close_idx = Some(idx);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(end) = close_idx else {
        return Err("unterminated ignore array".to_owned());
    };
    let body = rest[..end].trim();
    if body.is_empty() {
        return Ok(());
    }

    // Require every ignore entry to be an inline table carrying both id and a non-empty reason.
    let entry_re = Regex::new(r"(?s)\{([^}]*)\}").unwrap();
    let id_re = Regex::new(r#"\bid\s*=\s*"([^"]+)""#).unwrap();
    let reason_re = Regex::new(r#"\breason\s*=\s*"([^"]+)""#).unwrap();
    let mut remainder = body.to_owned();
    let mut count = 0usize;
    for entry in entry_re.captures_iter(body) {
        count += 1;
        let inner = &entry[1];
        let id = id_re
            .captures(inner)
            .and_then(|c| c.get(1))
            .map_or("", |m| m.as_str().trim());
        let reason = reason_re
            .captures(inner)
            .and_then(|c| c.get(1))
            .map_or("", |m| m.as_str().trim());
        if id.is_empty() || reason.is_empty() {
            return Err(format!("ignore entry missing id or non-empty reason: {{{inner}}}"));
        }
        remainder = remainder.replacen(&entry[0], "", 1);
    }
    let leftover = remainder.replace([',', ' ', '\n', '\r', '\t'], "");
    if count == 0 || !leftover.is_empty() {
        return Err(format!("bare or malformed ignore entry without reason: {body}"));
    }
    Ok(())
}

#[test]
fn rust_advisories_workflow_and_deny_config_enforce_invariants() {
    let root = repo_root();
    let workflow = fs::read_to_string(root.join(".github/workflows/rust-advisories.yml")).unwrap();
    let deny = fs::read_to_string(root.join("rust/deny.toml")).unwrap();

    assert!(
        Regex::new(r"(?m)^\s+CARGO_DENY_VERSION:\s+[0-9]+\.[0-9]+\.[0-9]+\s*$")
            .unwrap()
            .is_match(&workflow),
        "rust-advisories.yml must pin CARGO_DENY_VERSION"
    );
    assert!(
        Regex::new(r"(?m)^\s+CARGO_DENY_SHA256:\s+[0-9a-f]{64}\s*$")
            .unwrap()
            .is_match(&workflow),
        "rust-advisories.yml must pin a 64-hex CARGO_DENY_SHA256"
    );

    let install_script = step_script(&workflow, "Install cargo-deny");
    assert!(install_script.contains("sha256sum --check --strict"));
    assert!(install_script.contains("--strip-components=1"));

    let check_script = step_script(&workflow, "Check RustSec advisories");
    assert!(check_script.contains("--manifest-path rust/Cargo.toml"));
    assert!(check_script.contains("--config rust/deny.toml"));
    assert!(check_script.contains("--locked check advisories"));

    let on_section = workflow
        .split("\npermissions:")
        .next()
        .expect("on section before permissions");
    let (_, after_push) = on_section
        .split_once("\n  push:\n")
        .expect("push trigger");
    let (push_block, pr_and_rest) = after_push
        .split_once("\n  pull_request:\n")
        .expect("pull_request trigger");
    let (pr_block, _) = pr_and_rest
        .split_once("\n  schedule:\n")
        .expect("schedule trigger");

    for path in [
        "rust/Cargo.toml",
        "rust/crates/*/Cargo.toml",
        "rust/Cargo.lock",
        "rust/deny.toml",
        ".github/workflows/rust-advisories.yml",
    ] {
        assert!(push_block.contains(path), "push trigger must include path {path}");
        assert!(pr_block.contains(path), "pull_request trigger must include path {path}");
    }
    assert!(
        Regex::new(r"(?m)^  schedule:\n    - cron:\s+'[^']+'")
            .unwrap()
            .is_match(on_section),
        "rust-advisories.yml must include a schedule cron trigger"
    );
    assert!(on_section.contains("workflow_dispatch:"));
    assert!(workflow.contains("contents: read"));

    assert!(deny.contains("[advisories]"));
    assert!(
        !Regex::new(r"(?m)^\s*version\s*=").unwrap().is_match(&deny),
        "rust/deny.toml must not set deprecated version = 2"
    );
    assert!(
        Regex::new(r#"(?m)^\s*yanked\s*=\s*"(warn|deny)""#)
            .unwrap()
            .is_match(&deny)
    );
    assert!(
        Regex::new(r#"(?m)^\s*unmaintained\s*=\s*"(workspace|all)""#)
            .unwrap()
            .is_match(&deny)
    );
    assert!(
        Regex::new(r#"(?m)^\s*unsound\s*=\s*"all""#)
            .unwrap()
            .is_match(&deny)
    );
    assert_eq!(validate_deny_ignore_entries(&deny), Ok(()));

    // Confirm the ignore-reason validator rejects bare IDs and blank reasons.
    assert!(
        validate_deny_ignore_entries("ignore = [\"RUSTSEC-2026-0001\"]").is_err(),
        "bare ignore ID must be rejected"
    );
    assert!(
        validate_deny_ignore_entries(
            "ignore = [{ id = \"RUSTSEC-2026-0001\", reason = \"   \" }]"
        )
        .is_err(),
        "blank ignore reason must be rejected"
    );
    assert!(
        validate_deny_ignore_entries(
            "ignore = [{ id = \"RUSTSEC-2026-0001\", reason = \"mitigated [upstream]\" }]"
        )
        .is_ok()
    );
}
