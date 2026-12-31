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
fn release_yml_and_action_yml_pass_workflow_security_checks() {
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
    for file in [".github/workflows/release.yml", "action.yml"] {
        let content = fs::read_to_string(repo_root().join(file)).unwrap();
        let findings = scan(file, &content);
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

#[test]
fn reusable_execute_workflow_is_pinned_and_uses_jq_without_node() {
    let file = ".github/workflows/reusable-centinela-execute.yml";
    let content = fs::read_to_string(repo_root().join(file)).unwrap();

    let scan = |text: &str| {
        let lines: Vec<String> = text.lines().map(|line| format!("+{line}")).collect();
        let patch = format!("@@ -0,0 +1,{} @@\n{}", lines.len(), lines.join("\n"));
        let changed = ChangedFileRef {
            filename: file.to_owned(),
            status: Some("added".to_owned()),
            patch: Some(patch),
        };
        let workflow = WorkflowFile {
            file: file.to_owned(),
            content: Some(text.to_owned()),
        };
        check_workflows(&[changed], &[workflow], Some("centinela-dev"))
    };

    let findings = scan(&content);
    assert!(
        !findings.iter().any(|f| f.severity == "blocking"),
        "unexpected blocking findings: {findings:?}"
    );
    for forbidden in [
        "workflow-unpinned-action",
        "workflow-injection",
        "workflow-write-all",
        "workflow-timeout",
    ] {
        assert!(
            !findings.iter().any(|f| f.id == forbidden),
            "unexpected {forbidden} finding: {findings:?}"
        );
    }

    let checkout_ref_line = content
        .lines()
        .position(|line| line.trim() == "ref: ${{ steps.guard.outputs.head_sha }}")
        .expect("guarded checkout ref line")
        + 1;
    assert_eq!(findings.len(), 1, "expected only the guarded computed-ref finding: {findings:?}");
    assert_eq!(findings[0].id, "workflow-pr-target-checkout");
    assert_eq!(findings[0].severity, "maintainer");
    assert_eq!(
        findings[0].params.get("via").and_then(|v| v.as_str()),
        Some("computed")
    );
    assert_eq!(findings[0].line, Some(checkout_ref_line));

    let bad = scan(&format!("{content}    - uses: someone/tool@main\n"));
    assert!(
        bad.iter().any(|f| f.id == "workflow-unpinned-action"),
        "{file} was not scanned"
    );

    let pinned =
        "anthropics/claude-code-action@bbf0250c9672175517039bce8e01e0ec1dfc7b23 # v1.0.298";
    assert_eq!(
        content.matches(pinned).count(),
        2,
        "expected both jobs to pin claude-code-action v1.0.298"
    );
    assert!(!content.contains("node -e"), "workflow must not depend on node -e");
    assert!(
        !content.contains("actions/setup-node"),
        "workflow must not use actions/setup-node"
    );
}

#[cfg(unix)]
#[test]
fn reusable_execute_guard_step_validates_pr_payload_with_jq() {
    let workflow = fs::read_to_string(
        repo_root().join(".github/workflows/reusable-centinela-execute.yml"),
    )
    .unwrap();
    let script = step_script(&workflow, "Verify same-repo PR and the reviewed head SHA");
    let sha = "0123456789abcdef0123456789abcdef01234567";
    let other_sha = "fedcba9876543210fedcba9876543210fedcba98";

    let run_guard = |pr_json: &str, comment_body: &str| {
        let dir = TempDir::new("exec-guard");
        let payload_path = dir.path().join("pr.json");
        let output_path = dir.path().join("github_output");
        let comments_path = dir.path().join("comments.log");
        fs::write(&payload_path, pr_json).unwrap();
        fs::write(&output_path, "").unwrap();
        fs::write(&comments_path, "").unwrap();

        let stub = r#"
gh() {
  if [ "$1" = "api" ]; then
    cat "$FAKE_PR_JSON_FILE"
    return 0
  fi
  if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
    printf '%s\n' "$*" >> "$FAKE_COMMENTS_FILE"
    return 0
  fi
  return 1
}
"#;
        let out = Command::new("bash")
            .args(["-e", "-c", &(stub.to_owned() + &script)])
            .current_dir(dir.path())
            .env("GITHUB_REPOSITORY", "centinela-dev/centinela")
            .env("GITHUB_OUTPUT", &output_path)
            .env("PR_NUMBER", "42")
            .env("COMMENT_BODY", comment_body)
            .env("FAKE_PR_JSON_FILE", &payload_path)
            .env("FAKE_COMMENTS_FILE", &comments_path)
            .output()
            .unwrap();
        let github_output = fs::read_to_string(&output_path).unwrap();
        let comments = fs::read_to_string(&comments_path).unwrap();
        (out.status.success(), github_output, comments, String::from_utf8_lossy(&out.stderr).into_owned())
    };

    let pr = |state: &str, head_repo: serde_json::Value, head_sha: &str, head_ref: &str| {
        serde_json::json!({
            "state": state,
            "head": { "repo": head_repo, "sha": head_sha, "ref": head_ref },
            "base": { "repo": { "id": 100 } }
        })
        .to_string()
    };

    // Valid open same-repo PR with matching SHA succeeds and emits exact outputs.
    let (ok, output, comments, stderr) = run_guard(
        &pr("open", serde_json::json!({ "id": 100 }), sha, "fix/nits-check"),
        &format!("/centinela fix-nits {}", sha.to_uppercase()),
    );
    assert!(ok, "stderr: {stderr}");
    assert_eq!(
        output,
        format!("allowed=true\nhead_sha={sha}\nhead_ref=fix/nits-check\n")
    );
    assert!(comments.is_empty(), "unexpected comments: {comments}");

    // Closed PR and empty JSON object are denied cleanly without shifting NUL-delimited fields.
    for payload in [
        pr("closed", serde_json::json!({ "id": 100 }), sha, "fix/nits-check"),
        "{}".to_owned(),
    ] {
        let (ok, output, _, stderr) = run_guard(&payload, &format!("/centinela fix-nits {sha}"));
        assert!(ok, "payload={payload} stderr: {stderr}");
        assert_eq!(output, "allowed=false\n", "payload={payload}");
    }

    // External fork and deleted-fork (head.repo: null) PRs are refused with fork comment.
    for head_repo in [serde_json::json!({ "id": 200 }), serde_json::Value::Null] {
        let (ok, output, comments, stderr) = run_guard(
            &pr("open", head_repo, sha, "fix/fork-pr"),
            &format!("/centinela fix-nits {sha}"),
        );
        assert!(ok, "stderr: {stderr}");
        assert_eq!(output, "allowed=false\n");
        assert!(
            comments.contains("refuses to check out or run tests on external fork branches"),
            "missing fork refusal comment: {comments}"
        );
    }

    // Mismatched or missing SHA in trigger comment is denied.
    for comment in [
        format!("/centinela fix-nits {other_sha}"),
        "/centinela fix-nits".to_owned(),
    ] {
        let (ok, output, _, stderr) = run_guard(
            &pr("open", serde_json::json!({ "id": 100 }), sha, "fix/nits-check"),
            &comment,
        );
        assert!(ok, "stderr: {stderr}");
        assert_eq!(output, "allowed=false\n");
    }

    // Unsafe head.ref values and multi-line head.sha fail safety validation.
    for bad_ref in [
        "fix/../escape",
        "fix/trailing/",
        "fix/branch.lock",
        "fix/good\nINJECTED=1",
        "fix/good\rINJECTED=1",
    ] {
        let (ok, output, comments, stderr) = run_guard(
            &pr("open", serde_json::json!({ "id": 100 }), sha, bad_ref),
            &format!("/centinela fix-nits {sha}"),
        );
        assert!(ok, "bad_ref={bad_ref:?} stderr: {stderr}");
        assert_eq!(output, "allowed=false\n", "bad_ref={bad_ref:?}");
        assert!(
            comments.contains("failed safety validation"),
            "bad_ref={bad_ref:?} comments: {comments}"
        );
    }
    for bad_sha in [format!("{sha}\nINJECTED=1"), format!("{sha}\rINJECTED=1")] {
        let (ok, output, comments, stderr) = run_guard(
            &pr("open", serde_json::json!({ "id": 100 }), &bad_sha, "fix/good"),
            &format!("/centinela fix-nits {sha}"),
        );
        assert!(ok, "bad_sha={bad_sha:?} stderr: {stderr}");
        assert_eq!(output, "allowed=false\n", "bad_sha={bad_sha:?}");
        assert!(
            comments.contains("failed safety validation"),
            "bad_sha={bad_sha:?} comments: {comments}"
        );
    }

    // Malformed JSON, non-object payloads, empty response, and trailing garbage fail closed.
    let trailing_garbage = format!(
        "{} {{\"bad",
        pr("open", serde_json::json!({ "id": 100 }), sha, "fix/good")
    );
    for bad_payload in ["{not json", "null", "[]", "", trailing_garbage.as_str()] {
        let (ok, output, _, _) = run_guard(bad_payload, &format!("/centinela fix-nits {sha}"));
        assert!(!ok, "expected failure for payload: {bad_payload:?}");
        assert!(
            !output.contains("allowed=true"),
            "allowed=true leaked for payload {bad_payload:?}: {output}"
        );
    }

    // Missing jq fails fast with an explicit error annotation before writing outputs.
    let dir = TempDir::new("exec-guard-no-jq");
    let output_path = dir.path().join("github_output");
    fs::write(&output_path, "").unwrap();
    let out = Command::new("/bin/bash")
        .args(["-e", "-c", &script])
        .current_dir(dir.path())
        .env("PATH", "")
        .env("GITHUB_OUTPUT", &output_path)
        .output()
        .unwrap();
    assert!(!out.status.success(), "expected failure when jq is absent");
    assert!(
        String::from_utf8_lossy(&out.stdout).contains("::error::jq is required"),
        "missing jq error annotation: {}",
        String::from_utf8_lossy(&out.stdout)
    );
    assert!(fs::read_to_string(&output_path).unwrap().is_empty());
}
