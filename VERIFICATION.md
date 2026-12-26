# Verification Log

## v0.1.1 — 2026-12-26

### Automated checks
- `npm test`: 10/10 passed (mock IMAP; synthetic messages only).
- `npm run check`: Wrangler 4.177.0 deployment dry-run passed (~3,845 KiB / ~866 KiB gzip).
- `npm run test:oauth`: 15/15 passed in local `workerd` / Miniflare (OAuth discovery, missing-token rejection, DCR, redirect allowlist, extra scope rejection, `Referrer-Policy: same-origin` and CSP `form-action` allowlist checks, cross-origin consent guard, invalid owner secret, PKCE, one-shot browser-bound consent, token exchange, authenticated MCP initialize, four read-only tools, cross-origin MCP rejection, missing mailbox credentials fail-closed).
- `npm audit --omit=dev`: 0 known vulnerabilities in production dependencies at time checked.

### Live end-to-end checks (sanitized)
- Real Cloudflare Workers deployment with dedicated OAuth KV and Worker Secrets: `/health` (200), `/.well-known/oauth-authorization-server` (200), unauthenticated `/mcp` (401).
- Fixed two real-Chrome OAuth consent issues discovered during live integration:
  1. Changed consent page `Referrer-Policy` from `no-referrer` to `same-origin` so Chrome sends the real `Origin` header instead of `null` on same-origin `<form method="post">`.
  2. Expanded consent page CSP `form-action` strictly to `'self'` plus allowlisted OAuth redirect origins so Chrome permits the `302` callback redirect to ChatGPT after approval.
- Live ChatGPT custom MCP (OAuth 2.1 + PKCE DCR) + live QQ IMAP (`imap.qq.com:993`, implicit TLS):
  - `list_mailboxes`: connected and decoded standard & Chinese folder names.
  - `search_emails`: returned recent `INBOX` messages with accurate unread flags.
  - `read_email`: returned full message body while keeping the original unread status unchanged in QQ Mail.

### Remaining scope / caveats
- Older historical pagination, Chinese keyword search behavior on QQ IMAP, and non-UTF-8 text attachment decoding depend on QQ IMAP server behavior and should be tested per mailbox as needed.
- No credentials, personal domains, KV IDs, or private mailbox data are committed to this repository.
