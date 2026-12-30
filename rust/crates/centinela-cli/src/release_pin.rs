//! Fail-closed supply-chain pinner for Centinela release archives (`centinela pin-release`).

use regex::Regex;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy)]
pub struct TargetSpec {
    pub target: &'static str,
    pub ext: &'static str,
    pub env_key: &'static str,
}

pub const REQUIRED_TARGETS: &[TargetSpec] = &[
    TargetSpec {
        target: "x86_64-unknown-linux-musl",
        ext: "tar.gz",
        env_key: "SHA256_X86_64_UNKNOWN_LINUX_MUSL",
    },
    TargetSpec {
        target: "aarch64-unknown-linux-musl",
        ext: "tar.gz",
        env_key: "SHA256_AARCH64_UNKNOWN_LINUX_MUSL",
    },
    TargetSpec {
        target: "aarch64-apple-darwin",
        ext: "tar.gz",
        env_key: "SHA256_AARCH64_APPLE_DARWIN",
    },
    TargetSpec {
        target: "x86_64-apple-darwin",
        ext: "tar.gz",
        env_key: "SHA256_X86_64_APPLE_DARWIN",
    },
    TargetSpec {
        target: "x86_64-pc-windows-msvc",
        ext: "zip",
        env_key: "SHA256_X86_64_PC_WINDOWS_MSVC",
    },
];

const HOMEBREW_TARGETS: &[&str] = &[
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
    "aarch64-unknown-linux-musl",
    "x86_64-unknown-linux-musl",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedChecksums {
    pub version: String,
    pub checksums: BTreeMap<String, String>,
}

fn sha256_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-f0-9]{64}$").unwrap())
}

fn version_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$").unwrap())
}

fn line_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^([A-Fa-f0-9]+)\s+\*?(.+)$").unwrap())
}

fn archive_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        let targets = REQUIRED_TARGETS
            .iter()
            .map(|t| t.target)
            .collect::<Vec<_>>()
            .join("|");
        Regex::new(&format!(
            r"^centinela-(v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)-({targets})\.(tar\.gz|zip)$"
        ))
        .unwrap()
    })
}

/// Parses and validates `SHA256SUMS.txt`, failing closed on empty, incomplete, or mismatched inputs.
pub fn parse_sha256_sums(
    raw_text: &str,
    expected_version: Option<&str>,
) -> Result<ParsedChecksums, String> {
    if raw_text.trim().is_empty() {
        return Err("SHA256SUMS input is empty; refusing to pin checksums.".to_owned());
    }
    if let Some(v) = expected_version
        && !version_re().is_match(v)
    {
        return Err(format!(
            "Invalid release version \"{v}\"; expected semver tag like v2.0.0."
        ));
    }

    let mut by_target: BTreeMap<String, String> = BTreeMap::new();
    let mut detected_version: Option<String> = expected_version.map(str::to_owned);
    let mut parsed_entries = 0usize;

    for (idx, line) in raw_text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some(caps) = line_re().captures(trimmed) else {
            return Err(format!("Malformed SHA256SUMS line {}: \"{trimmed}\"", idx + 1));
        };
        let digest = caps[1].to_ascii_lowercase();
        let raw_file = caps[2].trim();
        let file_name = raw_file
            .strip_prefix("./")
            .unwrap_or(raw_file)
            .rsplit('/')
            .next()
            .unwrap_or(raw_file);
        if !sha256_re().is_match(&digest) {
            return Err(format!(
                "Invalid SHA-256 digest on line {} for \"{file_name}\": expected 64 hex chars.",
                idx + 1
            ));
        }
        let Some(am) = archive_re().captures(file_name) else {
            continue;
        };
        parsed_entries += 1;
        let version = &am[1];
        let target = &am[2];
        let ext = &am[3];
        let Some(spec) = REQUIRED_TARGETS.iter().find(|t| t.target == target) else {
            continue;
        };
        if spec.ext != ext {
            return Err(format!(
                "Unexpected archive extension for {target}: got .{ext}, expected .{}.",
                spec.ext
            ));
        }
        match &detected_version {
            None => detected_version = Some(version.to_owned()),
            Some(expected) if expected != version => {
                return Err(format!(
                    "Version mismatch in SHA256SUMS: expected {expected}, found {version} ({file_name})."
                ));
            }
            Some(_) => {}
        }
        if let Some(existing) = by_target.get(target) {
            if existing != &digest {
                return Err(format!("Conflicting SHA-256 digests for target {target}."));
            }
            continue;
        }
        by_target.insert(target.to_owned(), digest);
    }

    if parsed_entries == 0 {
        return Err("No centinela release archive entries found in SHA256SUMS input.".to_owned());
    }
    let missing: Vec<&str> = REQUIRED_TARGETS
        .iter()
        .filter(|spec| !by_target.contains_key(spec.target))
        .map(|spec| spec.target)
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "Missing required release targets in SHA256SUMS: {}.",
            missing.join(", ")
        ));
    }

    Ok(ParsedChecksums {
        version: detected_version.unwrap_or_default(),
        checksums: by_target,
    })
}

/// Replaces pinned release version and per-target SHA-256 digests inside `action.yml`.
pub fn update_action_checksums_content(
    action_yaml: &str,
    parsed: &ParsedChecksums,
) -> Result<String, String> {
    if action_yaml.trim().is_empty() {
        return Err("Action YAML content is empty.".to_owned());
    }
    if !version_re().is_match(&parsed.version) {
        return Err(format!("Invalid release version \"{}\".", parsed.version));
    }

    let version_pat =
        Regex::new(r"(CENTINELA_RELEASE_VERSION:\s*)([^\s#]+)(\s*#\s*pin:release-version)")
            .unwrap();
    if !version_pat.is_match(action_yaml) {
        return Err(
            "Action YAML is missing CENTINELA_RELEASE_VERSION # pin:release-version marker."
                .to_owned(),
        );
    }
    let mut next = version_pat
        .replace_all(action_yaml, format!("${{1}}{}${{3}}", parsed.version))
        .into_owned();

    for spec in REQUIRED_TARGETS {
        let Some(digest) = parsed.checksums.get(spec.target) else {
            return Err(format!("Missing SHA-256 digest for target {}.", spec.target));
        };
        if !sha256_re().is_match(digest) {
            return Err(format!("Invalid SHA-256 digest for target {}.", spec.target));
        }
        let marker = format!("pin:sha256:{}", spec.target);
        let pat = Regex::new(&format!(
            r"(CENTINELA_{}:\s*)([^\s#]+)(\s*#\s*{})",
            regex::escape(spec.env_key),
            regex::escape(&marker)
        ))
        .unwrap();
        if !pat.is_match(&next) {
            return Err(format!(
                "Action YAML is missing marker \"# {marker}\" for CENTINELA_{}.",
                spec.env_key
            ));
        }
        next = pat
            .replace_all(&next, format!("${{1}}{digest}${{3}}"))
            .into_owned();
    }

    Ok(next)
}

/// Renders the Homebrew formula template with concrete version and SHA-256 values.
pub fn render_homebrew_formula(
    template_text: &str,
    parsed: &ParsedChecksums,
) -> Result<String, String> {
    if template_text.trim().is_empty() {
        return Err("Homebrew template content is empty.".to_owned());
    }
    if !version_re().is_match(&parsed.version) {
        return Err(format!("Invalid release version \"{}\".", parsed.version));
    }

    let bare_version = parsed.version.strip_prefix('v').unwrap_or(&parsed.version);
    let mut out = template_text.replace("__VERSION__", bare_version);

    for target in HOMEBREW_TARGETS {
        let spec = REQUIRED_TARGETS
            .iter()
            .find(|t| t.target == *target)
            .ok_or_else(|| format!("Unknown Homebrew target {target}."))?;
        let Some(digest) = parsed.checksums.get(*target) else {
            return Err(format!("Missing SHA-256 digest for Homebrew target {target}."));
        };
        if !sha256_re().is_match(digest) {
            return Err(format!("Invalid SHA-256 digest for Homebrew target {target}."));
        }
        let token = format!("__{}__", spec.env_key);
        if !out.contains(&token) {
            return Err(format!("Homebrew template is missing placeholder {token}."));
        }
        out = out.replace(&token, digest);
    }

    let leftover_re = Regex::new(r"__[A-Z0-9_]+__").unwrap();
    let leftover: Vec<&str> = leftover_re.find_iter(&out).map(|m| m.as_str()).collect();
    if !leftover.is_empty() {
        return Err(format!(
            "Unresolved Homebrew template placeholders: {}.",
            leftover.join(", ")
        ));
    }

    Ok(out)
}

fn write_file_atomic(path: &Path, content: &str) -> Result<(), String> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("output");
    let tmp = parent.join(format!(".{file_name}.tmp-{}", std::process::id()));
    fs::write(&tmp, content).map_err(|e| format!("failed to write {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("failed to replace {}: {e}", path.display())
    })
}

fn require_option_value<'a>(args: &'a [String], idx: usize, flag: &str) -> Result<&'a str, String> {
    match args.get(idx + 1) {
        Some(val) if !val.starts_with('-') => Ok(val.as_str()),
        _ => Err(format!("Missing value for {flag}.")),
    }
}

pub fn run_pin_release(args: &[String]) -> ExitCode {
    match execute_pin_release(args) {
        Ok(msg) => {
            println!("{msg}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("pin-release: {err}");
            ExitCode::from(1)
        }
    }
}

fn execute_pin_release(args: &[String]) -> Result<String, String> {
    let mut checksums_path: Option<PathBuf> = None;
    let mut version: Option<String> = None;
    let mut action_path: Option<PathBuf> = None;
    let mut homebrew_template: Option<PathBuf> = None;
    let mut homebrew_out: Option<PathBuf> = None;
    let mut check_only = false;

    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--checksums" => {
                checksums_path = Some(PathBuf::from(require_option_value(args, i, "--checksums")?));
                i += 2;
            }
            "--version" => {
                version = Some(require_option_value(args, i, "--version")?.to_owned());
                i += 2;
            }
            "--action" => {
                action_path = Some(PathBuf::from(require_option_value(args, i, "--action")?));
                i += 2;
            }
            "--homebrew-template" => {
                homebrew_template = Some(PathBuf::from(require_option_value(
                    args,
                    i,
                    "--homebrew-template",
                )?));
                i += 2;
            }
            "--homebrew-out" => {
                homebrew_out = Some(PathBuf::from(require_option_value(
                    args,
                    i,
                    "--homebrew-out",
                )?));
                i += 2;
            }
            "--check" => {
                check_only = true;
                i += 1;
            }
            "-h" | "--help" => {
                return Ok(
                    "Usage: centinela pin-release --checksums <SHA256SUMS.txt> [--version vX.Y.Z] [--action action.yml] [--homebrew-template packaging/homebrew/centinela.rb.tmpl --homebrew-out centinela.rb] [--check]".to_owned(),
                );
            }
            other => return Err(format!("Unknown argument: {other}")),
        }
    }

    let Some(checksums_path) = checksums_path else {
        return Err("Missing required --checksums <path> argument.".to_owned());
    };
    if action_path.is_none() && homebrew_out.is_none() && !check_only {
        return Err(
            "Specify at least one output target (--action, --homebrew-out, or --check).".to_owned(),
        );
    }
    if homebrew_template.is_some() != homebrew_out.is_some() {
        return Err("--homebrew-template and --homebrew-out must be provided together.".to_owned());
    }

    let raw = fs::read_to_string(&checksums_path)
        .map_err(|e| format!("failed to read {}: {e}", checksums_path.display()))?;
    let parsed = parse_sha256_sums(&raw, version.as_deref())?;

    if let Some(ref action_path) = action_path {
        let current = fs::read_to_string(action_path)
            .map_err(|e| format!("failed to read {}: {e}", action_path.display()))?;
        let updated = update_action_checksums_content(&current, &parsed)?;
        if check_only {
            if updated != current {
                return Err(format!(
                    "{} checksums do not match {}.",
                    action_path.display(),
                    checksums_path.display()
                ));
            }
        } else {
            write_file_atomic(action_path, &updated)?;
        }
    }

    if let (Some(tpl_path), Some(out_path)) = (&homebrew_template, &homebrew_out) {
        let tpl = fs::read_to_string(tpl_path)
            .map_err(|e| format!("failed to read {}: {e}", tpl_path.display()))?;
        let rendered = render_homebrew_formula(&tpl, &parsed)?;
        if check_only {
            let current = fs::read_to_string(out_path)
                .map_err(|e| format!("failed to read {}: {e}", out_path.display()))?;
            if rendered != current {
                return Err(format!(
                    "{} Homebrew formula does not match {}.",
                    out_path.display(),
                    checksums_path.display()
                ));
            }
        } else {
            write_file_atomic(out_path, &rendered)?;
        }
    }

    Ok(format!(
        "Verified {} release targets for {}.",
        REQUIRED_TARGETS.len(),
        parsed.version
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_sums(version: &str) -> String {
        REQUIRED_TARGETS
            .iter()
            .enumerate()
            .map(|(i, spec)| {
                let hex = (i + 1).to_string().repeat(64);
                format!("{hex}  centinela-{version}-{}.{}", spec.target, spec.ext)
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn parse_sha256_sums_fails_closed_on_invalid_inputs() {
        assert!(parse_sha256_sums("", None).unwrap_err().to_lowercase().contains("empty"));
        assert!(parse_sha256_sums("   \n# comment\n", None).unwrap_err().contains("No centinela release archive"));

        let partial = sample_sums("v2.0.0")
            .lines()
            .take(REQUIRED_TARGETS.len() - 1)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(parse_sha256_sums(&partial, None).unwrap_err().contains("Missing required release targets"));

        let bad_digest = sample_sums("v2.0.0").replace(&"1".repeat(64), "deadbeef");
        assert!(parse_sha256_sums(&bad_digest, None).unwrap_err().contains("Invalid SHA-256 digest"));

        let mixed = sample_sums("v2.0.0")
            .replace("v2.0.0-aarch64-apple-darwin", "v2.0.1-aarch64-apple-darwin");
        assert!(parse_sha256_sums(&mixed, None).unwrap_err().contains("Version mismatch"));
    }

    #[test]
    fn render_and_update_reject_missing_markers() {
        let parsed = parse_sha256_sums(&sample_sums("v2.1.0"), None).unwrap();
        assert!(
            render_homebrew_formula("class Centinela < Formula\nend", &parsed)
                .unwrap_err()
                .contains("missing placeholder")
        );
        assert!(
            update_action_checksums_content("name: broken\n", &parsed)
                .unwrap_err()
                .contains("missing CENTINELA_RELEASE_VERSION")
        );
    }
}
