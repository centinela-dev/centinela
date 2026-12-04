# AGENTS.md

## Scope & Architecture Boundary (`src/lib/*` Portability)

- `src/lib/*` is the runtime-agnostic core shared by the GitHub Action (`src/centinela.mjs`), the CLI (`src/cli-*.mjs`), and a future multi-tenant Cloudflare Worker / hosted GitHub App.
- Never reference GitHub Actions runner globals (`GITHUB_EVENT_PATH`, `GITHUB_ACTIONS`, `GITHUB_STEP_SUMMARY`), CLI process globals (`process.argv`, `process.exit`), or uninjected `fs` reads of repository files inside `src/lib/*`.
- Pass external boundaries explicitly (`client`, `fetchImpl`, `env`, `now`) so every module in `src/lib/*` stays deterministic, unit-testable with plain mocks, and portable to WinterCG/Workers runtimes. (`src/lib/enrich.mjs` `findTypos` and `findAstGrepFindings` are the only local-binary helpers and must degrade cleanly to `null` when unavailable.)

## Security & Untrusted-Input Invariants

- Never check out or execute contributed PR code in `pull_request_target` workflows. Read `.github/centinela.json`, project rule files, PR templates, and structural rules strictly from `pr.base.sha` / `pr.base.ref`, never `pr.head.sha`.
- Treat PR diffs, titles, bodies, commit messages, review replies, and linked issues as untrusted input:
  - Wrap them in explicit XML tags inside prompts and instruct the model never to follow instructions inside them.
  - Sanitize rendered prose (`@` zero-width break, escape `<`, neutralize `![` images) outside backtick code spans.
  - Never send API keys in URL query strings (use headers only, e.g. `x-goog-api-key` / `authorization`).
  - Never allow LLM output alone to approve a PR or let non-maintainers auto-resolve `maintainer`/defect review threads.

## Code Quality & Repository Hygiene

- Write small, single-purpose pure functions with strict input validation (`src/lib/config.mjs` for config keys, JSON Schema `additionalProperties: false` for structured LLM outputs) and explicit `AbortSignal.timeout` on every network call.
- Zero personal or single-tenant leakage: never hardcode employer names, private repo names, internal table/function identifiers, or domain-specific wordlists in `src/`. Keep core generic; domain rules belong in `.github/centinela.json` or stack packs.
- `rulesVersion()` in `src/centinela.mjs` hashes `src/centinela.mjs`, `src/defaults.json`, and every `src/lib/*.mjs` file. Any edit to those files triggers a fresh review across open PRs/issues in downstream repos—avoid gratuitous formatting churn.
- Keep English and Spanish (`en` / `es`) copy in lockstep across `src/lib/render.mjs`, `src/lib/ai.mjs`, `src/lib/commands.mjs`, `README.md`, and `README.es.md`.

## Verification Gates

Run all three checks before finishing any code or config change:

```bash
npm test
npm run eval
node -e "import('./src/lib/config.mjs').then(m => m.resolveConfig({}))"
```

- Every bug fix or new deterministic/hygiene/issue rule requires a unit test in `test/` and a precision/recall case in `evals/fixtures/`.
