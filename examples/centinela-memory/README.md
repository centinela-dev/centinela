# centinela-memory

Shared multi-project memory and base configuration for [Centinela](https://github.com/centinela-dev/centinela).

## Layout

- `base.json` — Fleet defaults inherited by project repos via `"extends": "johnny4young/centinela-memory/base.json@<sha-or-tag>"` (pin a tag or commit SHA rather than `@main` when possible).
- `learnings/global.json` — Engineering rules that apply across every repository regardless of stack.
- `learnings/stacks/<stack>.json` — Stack-specific rules loaded only when detected (`javascript`, `typescript`, `electron`, `react`, `node-server`, `swift`, `go`).

## How repositories connect

In any repository's `.github/centinela.json`:

```json
{
  "extends": "johnny4young/centinela-memory/base.json@v1",
  "extendsRequired": false
}
```

Ensure the Centinela GitHub App is installed on both the target repository and `centinela-memory`, and set the repository variable `CENTINELA_EXTENDS_REPO=centinela-memory` (or pass `extends-repo: centinela-memory`; set `CENTINELA_MEMORY_REPO=centinela-memory` as well if sharing learnings). Because the minted App token shares permissions across its scoped repositories (including `contents: write` on PR events), protect this repository's default branch with branch protection or rulesets. Set `"extendsRequired": true` if you want runs to fail instead of warning and falling back to local config when `base.json` cannot be read.
