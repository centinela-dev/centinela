# Contributing to Centinela

Thank you for contributing to Centinela. This guide covers local setup, repository conventions, and the checks required before opening a pull request.

## Prerequisites

- **Node.js `>=26.13.1`** (see `engines.node` in `package.json`; the major line is pinned in `.nvmrc`).
- Install dependencies with scripts disabled:

```bash
npm ci --ignore-scripts
```

## Verification Checks

Run all three verification gates before opening or updating a pull request:

```bash
npm test
npm run eval
node -e "import('./src/lib/config.mjs').then(m => m.resolveConfig({}))"
```

## Architecture and Portability (`src/lib/*`)

- `src/lib/*` is the runtime-agnostic core shared by the GitHub Action (`src/centinela.mjs`), the CLI (`src/cli-*.mjs`), and hosted Worker runtimes.
- Do not read GitHub Actions globals (`GITHUB_EVENT_PATH`, `GITHUB_ACTIONS`, `GITHUB_STEP_SUMMARY`), CLI process globals (`process.argv`, `process.exit`), or uninjected `fs` repository paths inside `src/lib/*`. Pass external boundaries explicitly (`client`, `fetchImpl`, `env`, `now`).
- Keep `src/` free of gratuitous formatting changes: `rulesVersion()` in `src/centinela.mjs` hashes `src/centinela.mjs`, `src/defaults.json`, and `src/lib/*.mjs`, so editing them triggers fresh reviews across open contributions in downstream repositories.

## Bilingual Copy Parity (`en` / `es`)

Keep English and Spanish copy in lockstep across:

- `src/lib/render.mjs`
- `src/lib/ai.mjs`
- `src/lib/commands.mjs`
- `README.md` and `README.es.md`

Spanish copy defaults to formal `usted` unless scoped explicitly to the `tu` formality option.

## Tests and Evaluation Fixtures

- Every bug fix or new deterministic, hygiene, or issue check requires a unit test in `test/` and a precision/recall case in `evals/fixtures/`.
- Keep tests deterministic and isolated from live network calls.

## Release Metrics Refresh

On release pull requests, run `npm run eval` and update the version and evaluation metrics table in both `README.md` and `README.es.md`.

## Pull Requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) for pull request titles (for example, `fix(checks): handle empty form dropdown`).
- Complete the required sections in the pull request template (`What`, `Why`, and `How to test`).
- Keep pull requests focused so they are straightforward to review.

## Security

Do not report security vulnerabilities in public issues or pull requests. Follow [SECURITY.md](./SECURITY.md) instead.
