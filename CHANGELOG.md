# Changelog

All notable changes to Centinela are documented in this file.

## [Unreleased]

### Security
- **The approval label needs a verified maintainer (`rust/crates/centinela-cli`, `rust/crates/centinela-core`):** `triage: approved` (`overrideLabel`) counts only when the person who added it is in `maintainers` or has write, maintain or admin access according to the GitHub API. **People with only triage access can no longer approve with the label.** When it does not count, Centinela removes it and says why in its comment, unless someone added it again or another run accepted it in the meantime. A failed lookup does not approve. The label no longer keeps an approval that came from a review: dismissing the review or requesting changes withdraws it. An approval saved before this change is checked again on the next run: it stays if a maintainer added the label and no review on that commit can have given it, and is withdrawn otherwise.
- **A run that stops halfway no longer leaves an old status (`rust/crates/centinela-cli`, `rust/crates/centinela-github`):** a failing status is now written before the comment and a passing one after it. A run that finds nothing new writes the status again when the commit does not have it. Before, a run that stopped between the comment and the status left the old status for good.
- **Forged lines inside a prompt section (`rust/crates/centinela-ai`):** each patch in the review prompt now sits inside its own `<file path="…" status="…">` tag, so a removed line such as `-- src/auth.ts (modified)` can no longer look like the header of another file. A reply in a review thread now takes one line, so it can no longer add a line that looks written by someone else. In the learning prompts, a file name stays on one line and can no longer pass for the words of a maintainer. A failed check takes one line in the review prompt.
- **Terminal output of `centinela review` (`rust/crates/centinela-cli`):** no format prints a raw DEL or C1 control character any more: `--format json` escapes them, with the same decoded values, and `--format prompt` shows them as `⟦x9b⟧`. In text output, a line break inside a path, title or detail can no longer overwrite or forge a line: it shows as `⟦x0a⟧` in paths and as a space in prose. Warnings and errors of `centinela review` and `centinela check-config`, and the text output of `centinela doctor`, follow the same rules and take one line each. `centinela doctor --json` escapes control characters too.
- **Agent prompt boundary (`rust/crates/centinela-core`):** text in a finding can no longer close the `<review_findings>` block of the "Prompt for AI Agents" with a spaced, unclosed or invisibly split tag, or start a line that looks like another finding. A tag now shows as `&lt;/review_findings>` instead of `[redacted-tag]`, so the rest of the text stays, and hidden control characters show as `⟦x1b⟧` instead of disappearing.
- **Approvals need a verified permission (`rust/crates/centinela-cli`):** an approving review counts only when its author is in `maintainers`, owns the repository, or has write, maintain or admin access according to the GitHub API. Before, any organization member or collaborator counted, so someone with read-only access could turn the status green. A failed lookup does not approve. `changes_requested` and dismissed reviews work as before.
- **Prompt-boundary XML tags (`rust/crates/centinela-core`, `rust/crates/centinela-ai`):** untrusted text in the review, explorer, critic verifier, issue triage, conversation reply, thread verification, and learning prompts can no longer close or open a prompt section, even with invisible characters inside the tag. `sanitize_prompt_text` swaps the `<` of every boundary tag for `⋖`, in code too, and shows hidden control characters as `⟦x1b⟧`. Every string of the model's JSON answer gets its `<` back, so findings, suggestions, and learned rules keep the real code, while control characters stay visible and never reach a comment or the terminal of `centinela review`. Code that holds a hidden control character or one of these marks gets no one-click suggestion and no learned rule, findings on files whose names contain a boundary tag are no longer dropped, and the names of files left out of the diff now sit inside their own untrusted section.
- **Prompt cuts and look-alike paths (`rust/crates/centinela-core`, `rust/crates/centinela-ai`):** a length limit can no longer turn harmless text such as `</repliesX` into a prompt tag, or split an escape mark: text is now cut before it is sanitized, and the limit counts the sanitized length. Prompts show every path with reversible XML escapes (`&quot;`, `&#10;`), so a finding on `a"b.ts` is no longer posted on `a'b.ts`. Comments and CLI output still name each file by its real path, and a suggestion that would write an escaped path into the code is not offered.
- **Tier 2 execute workflow hardening (`.github/workflows/reusable-centinela-execute.yml`):** bumped `anthropics/claude-code-action` from `v1.0.290` to `v1.0.298` (`bbf0250c9672175517039bce8e01e0ec1dfc7b23`), replaced the five `node -e` PR-payload calls with `jq`, and made the `head.sha` and `head.ref` checks match the whole value instead of any one line.
- **GitHub API origin pinning and same-origin redirects (`rust/crates/centinela-github`):** `GitHubClient` now validates `api_base`, pins `request()` and paginated `Link: rel="next"` URLs to `api_base`'s scheme and origin without embedded credentials, and restricts HTTP redirects to the same origin (up to 5 hops) so `Bearer` tokens are never sent off-origin or downgraded.

### Fixed
- **Reviews of fork pull requests (`.github/workflows/reusable-centinela-reviews.yml`, `examples/centinela-reviews.yml`, `rust/crates/centinela-cli`):** GitHub gives those review runs a read-only token, so an approval given or withdrawn there never reached the status. The new `centinela-reviews.yml` reviews the pull request again after each review and once a day, in the same queue as `centinela.yml`. **Existing installations need to add this file;** `centinela init` writes it and `centinela doctor` warns when it is missing. A review run that stops with an error now sets a failing status instead of keeping the old one.
- **Withdrawn approvals on draft and paused pull requests (`rust/crates/centinela-cli`):** when a maintainer withdraws an approval while the pull request is a draft or paused, the status that approval turned green now goes back to `pending`. `ready_for_review` or `/centinela resume` decides it again. A pull request that is merged or closed during a review no longer gets a status or comment from it.
- **Review approval revocation triggers (`.github/workflows/reusable-centinela.yml`, `.github/workflows/centinela.yml`, `examples/centinela.yml`, `rust/crates/centinela-cli`):** `changes_requested` and `dismissed` maintainer reviews now re-run Centinela and revoke approval instead of leaving the commit status green, and `centinela doctor` warns on stale review triggers or job filters. Existing caller workflows should update `pull_request_review` to `types: [submitted, dismissed]`; standalone workflows copied from `examples/centinela.yml` should also copy its job `if:` condition and `cancel-in-progress` line: review runs now wait for a running job instead of cancelling it, and top-level inline comments, which never got an answer, no longer start a job that could replace a waiting review run. For fork pull requests, see `centinela-reviews.yml` above.
- **Learning runs without a readable tree (`rust/crates/centinela-cli`):** a learning run stops before any write when the repository tree cannot be read. Before, it went on with no stacks and did not read the hub rules of each stack.
- **Repeatable Intel macOS builds (`.github/workflows/release.yml`):** the `x86_64-apple-darwin` binary is now linked with the LLD of the pinned Rust toolchain. Apple's linker gave one of two digests at random, so a release could stop at the check of the digests pinned in `action.yml`.

## [2.1.0] - 2026-12-30

### Changed
- **Pure Rust repository & release pipeline (`rust/`, `action.yml`, `.github/workflows/`):** removed the legacy Node.js engine (`src/`, `test/`, `CENTINELA_ENGINE=node`, `centinela bridge`, `scripts/parity-bridge.mjs`, `scripts/pin-action-checksums.mjs`, root `package.json`, `package-lock.json`, `@anthropic-ai/sdk`, and `.nvmrc`). Moved `defaults.json` into `rust/crates/centinela-core/`, ported the `evals/fixtures` replay harness and the release supply-chain/license checks into Rust, replaced the release pinner with `scripts/pin-release.sh`, and kept `packages/contracts/` (`@centinela/contracts`) standalone with zero dependencies. The CLI now installs from the release archives or with `cargo install`; `npx github:centinela-dev/centinela` and `npm i -g` no longer work, and `CENTINELA_ENGINE` is ignored.

### Fixed
- **Learned rules without a shared hub (Rust engine):** with no `learnings.shared`, a learning run keeps every accepted rule in the repository's store, as `scope: repo`, and counts it as local. Before, a public repository's `global` and `stack` rules were counted as shared and saved nowhere.

## [2.0.2] - 2026-12-29

### Changed
- **Native learning runs and kill-switch-only Node setup (`rust/crates/centinela-cli`, `rust/crates/centinela-ai`, `action.yml`):** `--learn`, the weekly learning PR, `/centinela learn` and the `centinela: learn` label now run natively in the Rust binary. `action.yml` pins `v2.0.2` and skips `actions/setup-node` and `npm ci` on all default runs (including `schedule`, `workflow_dispatch`, `labeled`, and `/centinela learn`), running them only when `CENTINELA_ENGINE` explicitly requests `node`.

### Security
- **Private repositories in shared memory (Rust engine):** a learning run stops when it cannot read the repository, and unknown visibility counts as private. Rules shared from a private repository no longer carry its name in `stats.byRepo` or `id`, and a rule whose `pattern` names the repository stays local. Entries already in a shared store are not rewritten, so remove old names by hand.
- **Other spellings of private names (Rust engine):** a rule from a private repository also stays local when its text or paths still name the repository after redaction, such as `SecretBillingTable`, `SecretBilling2Client` or `src/secret_billing/**` for `secret-billing`. Rule text is read as written and with a quoted regex's class escapes, `[Ss]` pairs and `{n,m}` removed. A one-word name counts only as whole words; a longer name also counts inside other words and across them, so a generic one keeps more rules local. An `id` or `pattern` is also read as a regex: class escapes, `[Ss]` pairs, and `?`, `*`, `+` and `{n,m}` after a letter, with every optional letter kept or dropped together. Other regex constructs are not interpreted.
- **`learnings.privatePatterns` (Rust engine):** also checks a rule's `id` (except generated `learned-<hash>` ids) and `pattern`, including the pattern without its escapes. A private pattern that does not compile now keeps every rule local, instead of being searched as literal text; the log names only its position in the list.

### Fixed
- **Learning runs never write over rules they could not read (Rust engine):** an unreadable or invalid local or shared store, or unreadable review comments, now stops the run before any write. Rules routed to a stack the repository does not use are added to that stack's shared file instead of replacing it, and a stack rule stays in the repository when no stack is active.
- **Stores and hubs that would lose data (Rust engine):** a run stops before any write when a store has no `learnings` but has keys the store does not use, its `glossary` is not an object, or its `learnings` or `suppressions` is not a list or holds an entry that would be dropped. So does a missing shared file when the hub repository or ref cannot be read, which GitHub also reports as 404.
- **Runs that cannot share (Rust engine):** with `shareScope: off`, or a private repository with `public-only`, the hub is read only so its rules count as existing, and a failed or invalid read is a warning instead of stopping local learning.
- **One view of the hub (Rust engine):** a learning run compares new rules with the hub rules a review of the repository applies: active ones for its stacks, from `global.json` and its stacks' files, the last layer winning. A new rule is skipped when the one with the same `id` has the same text, pattern, paths and severity, or, for a rule held local for privacy, the same text. Otherwise a rule bound for the repository is kept as a local override, under the hub's `id` when the hub stored it hashed. The log gives only the number skipped.
- **No second copy in the hub (Rust engine):** a rule is not added to a hub file when any hub file the run read already has its `id` or its text. It is skipped when the hub already gives the same rule here, or retired or suppressed it; otherwise it stays in the repository. In runs that can share, the model is also told which hub rules were retired or suppressed, and not to propose them again for sharing.

## [2.0.1] - 2026-12-29

### Security
- **Upgraded bundled SQLite (`rusqlite 0.44.0` / `libsqlite3-sys 0.41.0`):** addresses `RUSTSEC-2026-0459` (`CVE-2026-119375`) in `centinela-server` with SQLite `>= 3.54.0`.
- **Confined MCP config reads and capped stdio frames (`rust/crates/centinela-cli/src/mcp.rs`):** `centinela_check_config` now rejects paths or symlinks escaping the containing git repository/workspace root and enforces a `256 KiB` file cap; `stdin` JSON-RPC line buffering is capped at `1 MiB` (returning `-32600` and draining cleanly through `\n`).
- **Config files in the MCP server (`rust/crates/centinela-cli`):** `centinela_review` and `centinela_doctor` now read their config, whether passed as `config` or the default `.github/centinela.json`, like `centinela_check_config`: it must be inside the git repository that contains `dir` and at most 256 KiB, and a relative `config` starts at `dir`. A config or link that leads outside the repository is now an error in these tools; `centinela review --config` and `centinela doctor --config` still accept any path. The repository root is now found from its `.git` entry, so repository config or `GIT_DIR` cannot widen it, and a repository located only through `GIT_DIR` and `GIT_WORK_TREE` may have its config refused, or ignored in favor of the defaults, by these three tools.

### Changed
- **Local git calls (Rust CLI, MCP server and Node CLI):** review, context graph and doctor now run git through one helper that ignores several repository-supplied settings and embedded bare repositories. A bare repository is used only when `GIT_DIR` names it, so a `--base` review started inside one now needs `GIT_DIR=.`. Textconv diff drivers are no longer applied to reviewed diffs, submodules are shown as commit changes whatever `diff.submodule` says, and a review no longer refreshes the Git index. On Windows, the Node CLI finds `git` and the other tools it runs through `PATH`.

### Fixed
- **Graceful `SIGTERM` shutdown (`rust/crates/centinela-server/src/main.rs`):** handles `SIGTERM` alongside `SIGINT` with bounded request draining so Docker, Kubernetes, and systemd shut down cleanly without cutting SQLite WAL checkpoints short.
- **MCP protocol negotiation & `doctor` deduplication (`rust/crates/centinela-cli/src/mcp.rs`, `rust/crates/centinela-cli/src/doctor.rs`):** negotiates `2025-11-25`, `2025-06-18`, and `2024-11-05` (omitting `structuredContent` for `2024-11-05` clients), reuses `centinela_ai::providers` in `doctor`, and fixes the stale Node requirement notice.
- **Conditional Node/SDK setup in `action.yml` and reusable workflow cleanup (`action.yml`, `.github/workflows/reusable-centinela.yml`):** skips `actions/setup-node` and `npm ci` on native Rust PR/issue/WIF runs (running them only for learning runs or `CENTINELA_ENGINE=node`), hides `GITHUB_MODELS_TOKEN` from delegated Node runs, and removes `github-models-token` forwarding from `reusable-centinela.yml`.

## [2.0.0] - 2026-12-29

### Added
- **Native Rust GitHub Action (`action.yml`, `rust/`):** Centinela now runs PR triage, issue triage, AI reviews, commands, and conversations on the compiled `centinela` binary (`CENTINELA_ENGINE=rust`), downloaded with fail-closed SHA-256 checksum verification against pinned release digests.
- **Native CLI, embedded `tree-sitter` context graph, and MCP server (`rust/crates/centinela-cli`, `rust/crates/centinela-context`):** single-binary `centinela init`, `doctor`, `check-config`, `review` (deterministic + `--ai`), and stdio JSON-RPC 2.0 `centinela mcp` server with symbol/caller context graphs.
- **Self-hostable `centinela-server` (`rust/crates/centinela-server`):** Axum + bundled SQLite metadata-only server exposing `/healthz`, `/v1/events`, `/v1/events/summary`, `/v1/check-config`, and constant-time HMAC-SHA256 `/webhooks/github`, plus GitHub Actions OIDC verification.
- **`@centinela/contracts` (`packages/contracts/`):** zero-dependency `Apache-2.0` package exporting `centinela.schema.json`, `run-event.schema.json`, TypeScript declarations, `buildRunEvent`, `summarizeUsage`, `estimateCostUsd`, and `validateRunEvent`.
- **Multi-target release pipeline and Homebrew formula (`.github/workflows/release.yml`, `packaging/homebrew/centinela.rb.tmpl`, `scripts/pin-action-checksums.mjs`):** reproducible builds for Linux (`x86_64`/`aarch64` musl), macOS (`arm64`/`x86_64`), and Windows (`x86_64`), with `SHA256SUMS.txt` and `actions/attest-build-provenance`.

### Breaking Changes
- **Retired `github-models` provider in v2:** `ai-provider: github-models` and `github-models-token` are retired in the native engine and leave AI off with a warning; use BYOK (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) or Anthropic Workload Identity Federation, or stay on `@v1` (`releases/v1`).
- **Fail-closed binary verification in `action.yml`:** `action.yml` verifies pinned SHA-256 digests before extracting or running the native binary and never falls back to unverified downloads.

## [1.16.4] - 2026-12-28

### Security
- **Images, HTML and mentions in comments (`src/lib/core.mjs`, `src/lib/ai.mjs`, `src/lib/conversation.mjs`, `src/lib/issues.mjs`, `src/lib/learnings.mjs`, `src/lib/render.mjs`):** fixed several ways in which text written by a model, or a file name, could still show an image, raw HTML or a mention in a comment. Code spans are now found the way GitHub finds them, a backtick without a pair or a link left open is escaped so it cannot affect the text after it, and a file name stays in one code span. The native engine gets the same fix.

### Fixed
- **Retired OpenAI and Gemini default models (`src/lib/providers.mjs`, `src/lib/ai.mjs`, `src/centinela.mjs`):** the defaults are now `gpt-6.2-sol` (deep) and `gpt-6-luna` (fast) for OpenAI, and `gemini-3.8-flash` (deep) and `gemini-3.5-flash-lite` (fast) for Gemini. OpenAI shut down `gpt-5` on 2026-12-11 and retires `gpt-4.1-mini` on 2027-01-14; Google has routed `gemini-2.5-pro` and `gemini-2.5-flash` to the new defaults since 2026-12-01. Set `ai.model`, `ai.fastModel` and `ai.verifierModel` to keep fixed models. On OpenAI's own API, GPT-5.6 and later get 25,000 output tokens, because reasoning counts as output; compatible servers keep the previous limit. Verifier, triage and reply calls ask for `low` reasoning on the models that document it.
- **OpenAI and Gemini prices (`src/lib/providers.mjs`):** added the new models, added `gpt-6-sol`, `gpt-6.1-sol`, `gpt-6.1-terra` and `gpt-5.5-pro`, corrected `gpt-5.5` and `gpt-5.6-sol` ($5/$30), `gpt-4.1` ($2/$8), `gpt-4o-mini` ($0.15/$0.60) and the cached input of `gpt-4.1-mini`, and counted OpenAI cache writes in the recorded cost and in the `ai.maxCostUsdPerReview` estimate. The native engine gets the same prices.
- **Tool calls in the agentic explorer (`src/lib/ai.mjs`, `src/lib/providers.mjs`):** calls past the limit of 4 per step now get a "skipped" result, since a provider can reject a turn with unanswered calls, and Gemini tool results carry the id of their call. On OpenAI's API the explorer turns reasoning off for the models that allow it, and is skipped for those that cannot call tools over chat completions, such as `gpt-6.2-sol`.
- **AI reviews when a helper call fails (`src/lib/ai.mjs`, `src/centinela.mjs`, `src/cli-review.mjs`):** a failed explorer call no longer stops the review, which goes on without its context and keeps the cost already paid. The log now says when the verifier answer was truncated, empty or unreadable.
- **Learning runs (`src/lib/learnings.mjs`):** their recorded usage includes cache reads and writes.

## [1.16.3] - 2026-12-28

### Fixed
- **Pull request checkouts started by a comment (`src/lib/workflows.mjs`, `src/lib/render.mjs`):** `workflow-pr-target-checkout` now covers `issue_comment` workflows, which run with the base repository's token and secrets. Fetching `refs/pull/N`, `pull/N/head` or `gh pr checkout` blocks, and a `ref` computed in an earlier step needs a maintainer. Before, only `pull_request_target` and `workflow_run` were checked.
- **Actions in the workflow checks (`src/lib/workflows.mjs`, `src/centinela.mjs`, `src/cli-review.mjs`):** changed `action.yml` files get the script injection, pull request checkout and pinning checks. Before, moving a step from a workflow to a composite action hid it from them.
- **Canonical Apache-2.0 license detection (`LICENSE`, `NOTICE`, `package.json`):** restored the verbatim Apache-2.0 license text (including the `APPENDIX`) and moved the copyright notice to `NOTICE`, so GitHub and SPDX scanners recognize the repository as `Apache-2.0`.
- **Dated Gemini pricing (`src/lib/providers.mjs`, `src/lib/ai.mjs`, `src/lib/run-event.mjs`, `src/centinela.mjs`):** added explicit pricing for `gemini-3.8-flash` (`$0.75/$3.75` through `2026-12-31`, doubling to `$1.50/$7.50` with `0.1x` cache reads starting `2027-01-01T00:00:00Z`) and `gemini-4-helium` (`$1.50/$7.50`), threading injected timestamps into cost estimation so `ai.maxCostUsdPerMonth` and cost telemetry do not undercount Gemini spend.

## [1.16.2] - 2026-12-25

### Security
- **Explicit secrets instead of `secrets: inherit` (`.github/workflows/reusable-centinela.yml`, `src/cli-init.mjs`, `examples/centinela-execute.yml`):** the reusable workflow declares its four optional secrets, `centinela init` passes them by name, and the Tier 2 example passes none because it uses none. Callers that still use `secrets: inherit` keep working.
- **Strict federation rule (`README.md`, `README.es.md`):** documented a condition on `workflow_ref` and the `workspace:inference` scope, so another workflow in the same repository cannot use the Claude rule.

### Fixed
- **Complete bug reports flagged as incomplete (`src/lib/checks.mjs`):** the bug report check now accepts GitHub's default "What happened?" field as the expected and the actual result, longer field names such as "Actual behavior and output", and fields titled in bold. Before, a fully answered form with any of those got `needs-info` for data the form never asked for.
- **Empty form fields counted as answers (`src/lib/checks.mjs`):** `_No response_`, which GitHub writes for an empty issue form field, and `None` no longer satisfy the bug report check.
- **Secret formats (`src/lib/secrets.mjs`, `src/lib/checks.mjs`, `src/lib/render.mjs`):** the `secret` rule now also recognizes OpenAI and Gemini keys, fine-grained GitHub tokens, npm, Slack, Stripe (live), GitLab and Hugging Face tokens, and Slack and Discord webhook URLs. It knew only AWS, classic GitHub, Anthropic and private keys, so a key for two of the providers Centinela supports left the check green. The finding names the issuer and never the value, keeps the `secret` id so existing suppressions still apply, and skips placeholders such as `sk-proj-xxxx` in the new formats.

## [1.16.1] - 2026-12-24

### Fixed
- **Run event for an opted-in issue (`src/centinela.mjs`):** adding the opt-in label to a clean issue that was skipped without it now reports its run: a maintainer's issue in the default mode, an outside contributor's in `team` mode. Before, neither run reported, so a repository that connected with a maintainer's test issue never showed its first run in Centinela Cloud. A clean issue keeps no record of what was sent, so adding the label again, adding it after `/centinela triage`, or opening an issue with it already set can send the event more than once.

## [1.16.0] - 2026-12-23

### Added
- **Cloud server as a reusable workflow input (`.github/workflows/reusable-centinela.yml`):** callers can pass `cloud-url` under `with:`; when it is empty, both jobs use the `CENTINELA_CLOUD_URL` variable as before.
- **USD spending caps for AI review (`src/lib/ai.mjs`, `src/lib/config.mjs`, `src/lib/github.mjs`, `src/lib/render.mjs`, `src/centinela.mjs`):** added `ai.maxCostUsdPerReview` (worst-case downgrade threshold from `deep` to `fast` and disabling exploration, never hard-aborting), `ai.maxCostUsdPerMonth` (monthly cap on the recorded cost of PR reviews, kept in a `<!-- centinela-ai-costs YYYY-MM:<usd> -->` marker; automatic reviews pause with a status notice when it is reached, when the history cannot be read or when the model has no listed price, and manual `/centinela review` stays available), and `ai.showCost` to display estimated cost in the AI review footer.
- **Static regex safety checks (`src/lib/core.mjs`, `src/lib/learnings.mjs`, `src/lib/config.mjs`, `src/lib/checks.mjs`):** added `regexRisk`, which never runs the pattern and flags repeated groups that can match the same text in several ways (`(a+)+`, `(\d|\w){28}`), quantifiers that would take cubic time or more on a 2,000-character line (`.*.*x`), backreferences, and any syntax it does not model (inline flags, `\q{...}`, quantified lookbehinds). Learned rule validation, promotion, and direct candidate insertion now drop risky patterns, and the learn run logs each dropped pattern with its reason; `rules.custom` logs non-blocking warnings via injected `warn` callbacks (keeping `centinela doctor --json` and `centinela review --format json` stdout clean). `checkPatterns` skips lines over 2,000 characters for `rules.custom` and built-in `suggestion` rules, with one warning per file. When custom rules skip lines, the file gets one `pattern-line-too-long` finding that names them, takes their highest severity, and follows their suppressions. Built-in `blocking` and `maintainer` rules stay active on every line.

### Changed
- **Model pricing & cacheRead precedence (`src/lib/providers.mjs`):** updated the Claude rates to Anthropic's published prices (Opus and Sonnet 5.5 were overestimated and Haiku underestimated), added Fable and Mythos, and ensured per-model `cacheRead` takes precedence over generic provider multipliers.
- **Neutral BYOK copy (`README.md`, `README.es.md`):** replaced third-party per-seat SaaS pricing references with neutral BYOK copy and documented the USD spending cap options and caveats.

### Fixed
- **Glob budget fails closed (`src/lib/core.mjs`):** a glob over the `*` budget no longer turns its `*` and `?` into literal text, which silently stopped a broad `paths.sensitive` glob from matching and skipped the maintainer gate. Such a glob now uses a linear matcher with its wildcards, brace alternation and escapes intact, so it stays correct and cannot backtrack. Stars are counted per brace alternative (the largest one) instead of summed, so `{a*,b*,c*,d*}` stays on the RegExp path.
- **Glob matching (`src/lib/core.mjs`):** `{a,b}` alternation (nested too) now matches in every configured path glob (`paths.*`, `size.ignore`, rule `paths` / `exclude`, `ai.pathInstructions`); it was treated as literal text, so such a glob never matched a file. `[` / `]` stay literal so route paths like `app/[id]/page.tsx` still match, and an unclosed `{` or a single-option `{a}` stays literal. A backslash makes the next character literal, and review comment paths harvested into learnings are escaped with `escapeGlob`, so a file name with `*`, `?`, `{`, `}` or `\` matches only itself.
- **Glob matching cannot stall or fail open (`src/lib/core.mjs`):** every glob runs on a linear matcher instead of a backtracking RegExp, so no glob (many `*`, repeated `**/` segments, many brace groups) can stall a run, and no star or brace budget can turn wildcards or `{a,b}` into literal text, which would stop a broad `paths.sensitive` glob from matching and skip the maintainer gate. `*`, `**` and `?` also span newlines in file names, so `secrets/**` cannot be bypassed with one. `globToRegExp` now returns an object with `test(file)` instead of a RegExp.

## [1.15.0] - 2026-12-18

### Added
- **Default branch in run events (`src/lib/run-event.mjs`):** the optional `defaultBranch` field says whether the project config came from the repository's default branch, so a consumer can tell a run on a release branch apart. It never names the branch.
- **Event policy for public repositories (`src/cli-doctor.mjs`, `src/cli-init.mjs`, READMEs):** GitHub blocks `pull_request_target` in public repositories unless an Actions policy allows it, and a blocked run ends in `startup_failure` with no logs. Both READMEs explain how to allow it for the Centinela workflow only, with a ready-to-run `gh api` command. `centinela init` and `examples/centinela.yml` point to that section. `centinela doctor` adds an `event-policy` check that, through read-only `gh api` calls, warns when a public repository has no active policy allowing the event, when a policy leaves out an event the workflow uses, or when the latest run ended in `startup_failure`; it warns instead of passing when it cannot read the policies. New `--repo owner/name` and `--offline` flags.

### Fixed
- **Run event delivery (`src/lib/cloud.mjs`):** an event the server could not take (no answer, `408`, `429`, `502`, `503` or `504`) is sent up to three times, waiting what the server asks for, and not retrying when it asks for more than 10 seconds. During an outage only the first event of a run waits between tries; the rest get one attempt each until the server answers.
- **Authorship false positive (`src/lib/checks.mjs`):** `"author"`, `"contributors"` and `"maintainers"` keys raise the `authorship` finding only in `package.json`, `manifest.json`, `plugin.json` and `marketplace.json`, so a JSON Schema property or an API payload no longer asks for a maintainer review. Copyright lines are still flagged in any file.

## [1.14.0] - 2026-12-17

### Added
- **Run events (`src/lib/run-event.mjs`, `schema/run-event.schema.json`):** every published run (deterministic triage, AI review, AI issue triage), and every AI issue triage whose model call fails, can report a metadata-only event through an injectable `onRunComplete(event)` reporter. The `run-events-file` Action input / `CENTINELA_RUN_EVENTS_FILE` appends each event as one JSON line. Events carry outcome, counts, rule ids, repository-scoped finding fingerprints, status, engine version, tokens and estimated cost, and never code, prose, file paths or logins.
- **Run events in the reusable workflow (`.github/workflows/reusable-centinela.yml`):** a `run-events-file` input passes the path to both Centinela steps and uploads the file as the `centinela-run-events` artifact.
- **Run events over HTTP (`src/lib/cloud.mjs`):** the `cloud-url` Action input / `CENTINELA_CLOUD_URL` sends each event to a Centinela Cloud server, authenticated with the job's GitHub Actions OIDC token. Off by default; a failed delivery is logged and never fails the review. The reusable workflow, `examples/centinela.yml` and the GitHub Models workflow from `centinela init` read it from the `CENTINELA_CLOUD_URL` variable.
- **Run events for clean issues (`src/centinela.mjs`):** an issue that passes the checks without a comment or label change reports its event, so a consumer can list it as ready. Label events for the opt-in, override and AI triage labels do not, because they cannot change the review; the daily backfill does not either, because it cannot tell which clean issues it already reported.

## [1.13.1] - 2026-12-04

### Changed
- **GitHub Marketplace metadata (`action.yml`):** set unique Action name `Centinela AI Code Review` and updated the Marketplace description for multi-audience BYOK teams.

## [1.13.0] - 2026-12-04

### Changed
- **Package and repository rename:** the repository moved to `centinela-dev/centinela` and the npm package is now `centinela-dev` (the `centinela` and `centinela-init` commands remain, plus a `centinela-dev` command). Update `uses:` references to `centinela-dev/centinela@v1`.

### Added
- **Zero-SDK BYOK multi-provider support (`src/lib/providers.mjs`):** native `fetch` adapters for Anthropic (`ANTHROPIC_API_KEY`), OpenAI & OpenAI-compatible endpoints (`OPENAI_API_KEY` + `OPENAI_BASE_URL`), Google Gemini (`GEMINI_API_KEY` via `x-goog-api-key` header only), and GitHub Models (`GITHUB_MODELS_TOKEN` with `models: read`), alongside secretless Anthropic Workload Identity Federation (WIF).
- **Incremental reviews & cost controls:** per-file `blobSha` tracking immune to `git merge main` and rebases, immutable auto-review quotas (`maxAutoReviewsPerHour`, `maxAutoReviewsPerPr`, exempting manual maintainer reviews), deterministic thread pre-filter, intra-model prompt caching, slim hunk-based `verifyFindings`, and estimated USD usage telemetry in `GITHUB_STEP_SUMMARY`.
- **Audience modes & role-based relaxation:** `mode: "external" | "team" | "all"` (backwards-compatible default `"external"`) and `pullRequest.relaxForTeam` to downgrade template/screenshot blockers to suggestions for verified `write+` team members.
- **Path-scoped instructions & i18n:** `ai.pathInstructions`, `language.output` (`auto | en | es`), full Latin American Spanish `tú` copy (`language.formality: "tu"`), and `language.reviewLanguage` for AI review prose in any language.
- **Unified CLI & JSON Schema:** `centinela init`, `centinela review` (`--staged` reading strictly from git index, `--base <ref>`, `--format text|json|prompt`, optional `--ai`), `centinela doctor`, `centinela check-config`, and Draft 2020-12 `schema/centinela.schema.json`.
- **Walkthrough, linked issues, noise profiles, commands, and structural AST rules:**
  - Collapsible layer-ordered `<details>` walkthrough inside Centinela's sticky comment (never mutating `pr.body`) with deterministic `1–5` effort score, exported symbol changes, validated Mermaid diagram, and `55,000`-char comment budget.
  - Deterministic **Prompt for AI Agents** (`buildAgentPrompt`) gated by `ai.agentPrompt`.
  - Same-repo linked issue verification (`Closes/Fixes/Resolves #N`) with `Met | Partial | Unmet` assessments.
  - `ai.profile: "chill" | "assertive"` (default `chill` posts inline comments only for `maintainer` defects, with standalone file-level comment fallback, and collapses `suggestion` findings).
  - Maintainer commands `/centinela pause`, `/centinela resume`, and `/centinela resolve [--all]`.
  - Optional structural `rules.astGrep` with fail-closed `ast-grep-unchecked` coverage reporting and opt-in SHA256-verified 4-platform `ast-grep` (`0.51.3`) + `typos` (`v1.51.1`) installers in `action.yml`.
- **Public runtime-agnostic core exports:** `src/lib/index.mjs` and `package.json` `exports` enabling external/Worker reuse without pulling Actions or CLI globals. The `exports` map also closes deep imports such as `centinela/src/centinela.mjs`; use the listed subpaths.

### Security
- Restricted `@centinela` conversations to verified `write+` maintainers and PR authors (with reply caps), and prohibited non-maintainers from auto-resolving `maintainer`-severity threads.
- Hardened Tier 2 execution (`reusable-centinela-execute.yml`) against TOCTOU head movement and untrusted fork PRs.
- Always reads `.github/centinela.json` from `pr.base.sha` on both `pull_request` and `pull_request_target`, guards fork PRs on `pull_request`, and fails closed on missing fork metadata for `agentPrompt`.
- Switched license to **Apache-2.0**.

## [1.12.1] - 2026-12-03

- Verified oversized heuristic prompts with `countTokens` before skipping and raised default input limit to 180k tokens.
