# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| 0.3.x | Yes |
| 0.2.x | Yes |
| < 0.2.0 | No |

## Security Architecture

- **Strictly read-only**: Only 6 read-only MCP tools are exposed. All IMAP folders are opened with `EXAMINE` (`readOnly: true`) and messages are fetched via `BODY.PEEK[]` without altering `\Seen` flags or storing emails.
- **OAuth 2.1 + PKCE**: Protected by `@cloudflare/workers-oauth-provider` with strict redirect URI allowlisting (enforced prior to KV writes in `clientRegistrationCallback`), browser-bound single-use consent handles consumed before secret comparison, IPv6 `/64` + global Workers Rate Limiting, and epoch-based grant/token revocation (`AUTH_EPOCH`).
- **Prompt injection & MIME defenses**: All email headers, folder names, snippets, bodies, and text/HTML/PDF attachments are sanitized against ANSI escapes, Unicode Tag characters, BiDi overrides, zero-width characters, and control characters; HTML is parsed with `parse5` (no script execution or remote resource loading) with hidden DOM/CSS prompt-injection vectors stripped; PDFs are parsed with `unpdf` (`isEvalSupported: false`, `useWasm: false`, ≤2 MiB, ≤30 pages, encrypted PDFs refused); raster image attachments (PNG/JPEG/GIF/WebP ≤1.5 MiB) are verified by magic bytes with SVG explicitly blocked; all tool outputs are framed as untrusted external data.
- **Zero logging of secrets or mail**: `observability` is disabled by default, `onError` is silent, and upstream IMAP errors are never forwarded.

## Reporting a Vulnerability

Please **do not** open public GitHub issues for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories:
- https://github.com/henrymeihao/qq-mail-mcp/security/advisories/new

Include reproduction steps, affected files/versions, and impact. As this is a personal open-source project maintained on a best-effort basis, please allow reasonable time for triage and remediation.

## Emergency Revocation (Self-Hosted Operators)

- **Revoke all MCP access & refresh tokens immediately**: Increment `AUTH_EPOCH` (e.g. `"1"` -> `"2"`) and redeploy. Existing `/mcp` tokens receive `401 Unauthorized` with a `WWW-Authenticate` challenge, and refresh exchanges revoke the grant (`invalid_grant`).
- **Owner secret compromised**: Rotate `OWNER_LOGIN_SECRET` and increment `AUTH_EPOCH`.
- **Pause mailbox access**: Revoke the 16-char IMAP authorization code in QQ Mail Settings or delete the `MAIL_AUTH_CODE` Worker Secret.
