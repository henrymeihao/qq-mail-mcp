# Verification Log

## v0.3.0 — 2026-12-28

### Fixes & new capabilities
- **HTML e-statement body extraction & diagnostics**:
  - Removed `<form>` from `DROP_TAGS` (keeping interactive form controls `textarea`, `select`, `option`, `button` dropped) so bank HTML e-statements wrapped in `<form>` containers no longer extract as 0 characters.
  - Replaced blanket subtree pruning on inheritable CSS properties (`font-size:0`, `line-height:0`, `color:transparent`, `visibility:hidden`, `text-indent`) with CSS-cascade-aware per-node inheritance tracking (supporting inline style overrides, legacy `<font>` attributes, bounded linear `<style>` rule scanning, and HTML quirks-mode `<table>` resets) and fixed zero-dimension `overflow-x`/`overflow-y` axis matching, while keeping hidden CSS/DOM prompt-injection vectors blocked.
  - Added privacy-safe structural `body_diagnostics` (counts & static notes only, never raw HTML or URLs) to `read_email` when an HTML body yields empty or sparse text.
- **Chinese / non-ASCII header search & `before` date-filter fix**:
  - Detected non-ASCII terms in `keyword`, `subject`, `from`, and `to` for both `search_emails` and `scan_email_bodies` so non-ASCII `CHARSET UTF-8` literals are never sent to `imap.qq.com` (which silently ignores them and returns every message in the date range).
  - Moved exclusive UTC `before` date filtering client-side against lightweight IMAP `INTERNALDATE` batches (500/batch, up to 2,500 dates/page, `date_filter_mode: "client_before"`) because live QQ Mail IMAP testing showed combined `BEFORE` + `SINCE`/header queries returning 0 results.
  - Kept pure-ASCII criteria plus `SINCE`/`UNSEEN`/`UID` on server-side `UID SEARCH`, while matching non-ASCII criteria client-side in memory against decoded IMAP `ENVELOPE` headers in bounded batches (250/batch, up to 1,000 headers/page) with lossless `next_before_uid` pagination and explicit `header_filter_mode: "client_envelope"` metadata.
- **PDF text extraction & raster image attachment support**:
  - Extended `read_text_attachment` with serverless PDF text extraction via `unpdf@3.1.0` (`application/pdf` and magic-verified `.pdf` `application/octet-stream`, ≤2 MiB, ≤30 pages, `verbosity: 0`, `isEvalSupported: false`, `useWasm: false`, `disableFontFace: true`, sanitized text, scanned-PDF & password-protected PDF detection).
  - Added 6th strictly read-only tool `read_image_attachment` supporting magic-byte-verified `PNG`, `JPEG`, `GIF`, and `WebP` attachments (≤1.5 MiB) with parsed header dimensions and standard MCP `ImageContent` blocks, explicitly blocking `image/svg+xml` and MIME spoofing.

### Automated checks
- `npm test`: 33/33 passed.
- `npm run check`: Wrangler 4.177.0 deployment dry-run passed (~5,983 KiB / ~1,379 KiB gzip, well under Cloudflare Workers 3 MiB free-tier gzip cap).
- `npm run test:oauth`: 25/25 passed in local `workerd` / Miniflare (verifying `/health` v0.3.0 and 6 read-only tools exposed, plus all OAuth 2.1, revocation, and rate-limit checks).
- `workerd` Miniflare PDF smoke check: verified `unpdf` extracts text cleanly inside `workerd` with `nodejs_compat` + `global_fetch_strictly_public`.
- `npm audit --omit=dev --registry=https://registry.npmjs.org/`: 0 known vulnerabilities.

### Live end-to-end checks in ChatGPT (sanitized)
- Refreshed QQ Mail MCP connector tools in ChatGPT without re-authentication; all 6 read-only tools visible (`list_mailboxes`, `search_emails`, `scan_email_bodies`, `read_email`, `read_text_attachment`, `read_image_attachment`).
- Chinese `search_emails` (90-day INBOX, 322 candidates, `header_filter_mode: "client_envelope"`, `scan_complete: true`): distinct accurate counts per Chinese keyword instead of identical full-range counts.
- Bank HTML e-statement `read_email` (`text/html`): recovered from 0 chars in v0.2.0 to full structured statement text (3,378 chars, `body_truncated: false`).
- Raster image `read_image_attachment`: verified PNG dimensions (`300x50`) and confirmed ChatGPT Vision visually rendered the MCP `ImageContent` block.
- PDF `read_text_attachment`: verified real PDF receipt extraction (`extracted_from_pdf: true`, 1 page, 369 chars).
- Combined `keyword` + `since` + `before` date-filter live verification: confirmed client-side `before` filtering returns expected historical matches where QQ IMAP server-side `BEFORE` previously returned 0.

## v0.2.0 (Security & MCP Hardening) — 2026-12-26

### Hardening highlights
- **OAuth 2.1 & `/mcp` transport**: Eliminated `POST /authorize` handle-less secret-guessing oracle by consuming browser-bound consent handles before secret verification and clearing `__Host-` consent cookies on failed attempts; added `clientRegistrationCallback` (≤4 KiB payload, 1–5 allowlisted redirect URIs, ≤120 char `client_name`) to block untrusted DCR writes before KV; added IPv6 `/64` + global rate limits across `/oauth/register`, `/authorize`, `/oauth/token`, and `/mcp`; implemented full `AUTH_EPOCH` revocation (`401` + `WWW-Authenticate` on `/mcp` and `invalid_grant` revocation via `tokenExchangeCallback`); rejected JSON-RPC batch arrays (`400`) and enforced `NO_STORE` headers on all `/mcp` responses; added `global_fetch_strictly_public` compatibility flag and cached `OAuthProvider` per isolate.
- **Prompt injection & IMAP/MIME**: Added centralized `sanitizeText` (ANSI escapes, Unicode Tag block, BiDi overrides, zero-width formatters, C0/C1 controls) across all fields; hardened `safeHtmlText` against hidden HTML/CSS subtrees and whitespace-padding DoS; fixed `multipart/alternative` whitespace-only `text/plain` fallback; added `trust` framing to all 5 tools; added bounded graceful `client.logout()` before `client.close()`; added UTF-8 fatal + GB18030 fallback for plain-text attachments; rejected `*`, `%`, and C1 controls in folder names; separated vanished messages into `missing_uids`; added `.describe()` to all Zod parameters plus `glama.json`, `SECURITY.md`, and CI workflow.

### Automated checks
- `npm test`: 24/24 passed.
- `npm run check`: Wrangler 4.177.0 deployment dry-run passed (~3,874 KiB / ~873 KiB gzip).
- `npm run test:oauth`: 25/25 passed in local `workerd` / Miniflare (OAuth discovery, RFC 9728 protected resource metadata, pre-KV DCR validation, anti-oracle & handle consumption, consent deny, PKCE, batch rejection, `AUTH_EPOCH` revocation on `/mcp` + refresh grant deletion, IPv6 `/64` + global + token + MCP rate limits).

## v0.2.0 — 2026-12-26

### New capabilities (zero storage, zero new dependencies)
- Added safe HTML attachment plain-text extraction to `read_text_attachment` (`text/html` & `application/xhtml+xml`, up to 512 KiB, charset detection for UTF-8 / GB18030 / GBK / Big5 / Latin-1, parsed via `parse5` with scripts/styles/remote resources dropped and table cells space-separated).
- Added stateless bounded read-only `scan_email_bodies` tool to search body-only terms within a narrowed date/header candidate batch (up to 20 emails per call, 2 MiB per email, 10 MiB batch budget, `BODY.PEEK[]` only, returns snippets + `next_before_uid` cursor without storing email data).

### Automated checks
- `npm test`: 13/13 passed (including HTML attachment sanitization, PDF rejection, bounded body scan, Chinese substring match, oversized skip, and UIDVALIDITY pagination guards).
- `npm run check`: Wrangler 4.177.0 deployment dry-run passed.
- `npm run test:oauth`: 15/15 passed in local `workerd` / Miniflare (verifying all 5 read-only tools exposed).
- `npm audit --omit=dev`: 0 known vulnerabilities.

## v0.1.2 — 2026-12-26

### Fixes for live QQ Mail IMAP behavior
- Replaced IMAP `TEXT` search (silently ignored by `imap.qq.com`) in `search_emails(keyword=...)` with separate `SUBJECT`, `FROM`, and `TO` UID searches unioned and deduplicated under the same read-only `EXAMINE` lock, with explicit `keyword_scope: "headers_only"` disclosure.
- Relaxed the exact `msg.source.byteLength === metadata.size` equality check in `fetchParsed` (keeping strict pre-fetch and post-fetch 5 MiB caps plus non-empty validation) so minor QQ Mail `RFC822.SIZE` vs `BODY.PEEK[]` drift no longer causes false fetch errors.

### Automated checks
- `npm test`: 11/11 passed (including `keyword` header-union deduplication and `RFC822.SIZE` drift tolerance).
- `npm run check`: Wrangler 4.177.0 deployment dry-run passed.
- `npm run test:oauth`: 15/15 passed in local `workerd` / Miniflare.
- `npm audit --omit=dev`: 0 known vulnerabilities.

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
