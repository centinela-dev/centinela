# Security Policy

## Supported Versions

Security fixes are released on the active `v1` line and the floating `v1` tag is updated after each patch release.

| Version | Supported |
| --- | --- |
| `v1` / `1.16.x` (latest) | Yes |
| `< 1.16` | No |

## Reporting a Vulnerability

Please report security vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/centinela-dev/centinela/security/advisories/new).

Do **not** open a public issue or pull request containing exploit details, proof-of-concept payloads, or sensitive configuration snippets.

If the private advisory form is unavailable, open a minimal public issue asking for a private contact channel without including technical or exploit details.

### What to Include

- The affected Centinela version, tag (`@v1`), or commit SHA.
- Relevant workflow or `.github/centinela.json` context with all tokens, keys, and private details removed.
- Clear steps to reproduce the issue.
- The security impact (for example, unauthorized write action, secret exposure, or rule bypass).

## Response Timeline

- **Initial acknowledgment:** within 3 business days.
- **Triage and status update:** within 7 days.
- **Disclosure:** coordinated disclosure after a fix is released (and the `v1` tag is updated when applicable).

## Security Model

Centinela is designed to run on `pull_request_target` without checking out or executing contributed pull request code, reading configuration and rules strictly from the base branch and treating pull request and issue content as untrusted data. See [How it stays safe](./README.md#how-it-stays-safe) for an overview of the security boundaries.
