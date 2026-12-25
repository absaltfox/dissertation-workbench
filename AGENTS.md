---
description: Standing security review and engineering guardrails for dissertation-workbench.
---

# Repository Agent Rules

## Mandatory Pre-Commit Security Self-Review
Before committing, opening a PR, or presenting new code, scripts, Dockerfiles, Fly configs, API routes, frontend code, or database/auth changes as complete, run an adversarial security self-review and fix any High/Medium issues first:

1. **Fail-closed defaults:** Services, containers, and auth guards must refuse to start or refuse requests when required secrets, auth keys, or allowlists are missing. Never leave secondary ports (e.g. gRPC, admin APIs) exposed on org-shared networks unless explicitly required and authenticated.
2. **No secrets in CLI flags, logs, or VCS:**
   - Pass tokens, passwords, and encryption keys via environment variables or secret stores — never as `--token=` / `--password=` CLI arguments (which leak into `ps` and shell history).
   - For every newly introduced secret, key, config, or backup output path, verify `.gitignore` coverage directly with `git check-ignore -v <sample-path>` rather than assuming glob patterns match.
3. **Transport & redirect safety:** Reject plain `http://` for public hosts when sending credentials; allow `http://` only for loopback (`127.0.0.1`, `localhost`, `::1`) and Fly's WireGuard-encrypted `*.internal` network. Disable implicit redirects (`redirect: 'error'`) on authenticated dump/upload requests.
4. **At-rest permissions & integrity:** Create key and backup directories with `0700` and sensitive files with `0600`. Refuse silent overwrite of existing private keys unless `--force` is passed. Require client-side authenticated encryption (e.g. AES-256-GCM) for off-host DB backups, and verify integrity/checksums before executing restored SQL.
5. **Web, API & access boundaries:**
   - Verify every new or modified route enforces authentication, role/network gating (`ADMIN_ALLOWED_NETWORKS`, session/MFA checks), and CSRF protections on state-changing requests.
   - Ensure caches never mix privileged/unprivileged or access-restricted/embargoed data across keys, and bound cache memory and request payloads against DoS/OOM.
   - Prevent XSS in frontend rendering (escape untrusted metadata/abstracts/titles; avoid unsafe `innerHTML`), validate/bound all query and body inputs, and use parameterized SQL or properly quoted identifiers.
6. **Bounded credentials & tests:** Require bounded expiration on minted tokens (no immortal defaults), and add negative security regression tests proving every guardrail fails closed.
