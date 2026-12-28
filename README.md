# QQ Mail MCP

English | [简体中文](./README.zh-CN.md)

A standalone, single-account, **strictly read-only** self-hosted **QQ Mail / Foxmail MCP server** running directly on your own **Cloudflare Workers** with **OAuth 2.1 + PKCE**. Connect your personal QQ mailbox to **ChatGPT** (or any OAuth-capable remote MCP client) without any third-party mail aggregator, VPS, or stored email database.

> 独立、单账户、严格只读的自建 QQ 邮箱 MCP（Cloudflare Workers + OAuth 2.1 + PKCE），免费层可跑、零邮件落盘，支持直接接入 ChatGPT。完整中文文档请查看 [README.zh-CN.md](./README.zh-CN.md)。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/henrymeihao/qq-mail-mcp)
[![henrymeihao/qq-mail-mcp MCP server](https://glama.ai/mcp/servers/henrymeihao/qq-mail-mcp/badges/score.svg)](https://glama.ai/mcp/servers/henrymeihao/qq-mail-mcp)

> Personal open-source project ([MITNC-1.0](./LICENSE), provided as-is). Feel free to self-host or fork for personal use; no ongoing support or commercial warranty is promised.

---

## Why This Project

- **Zero third-party custody**: Your Worker connects directly to `imap.qq.com:993` over TLS. Your 16-char QQ IMAP authorization code stays in your own Cloudflare Worker Secrets.
- **Zero server cost & minimal footprint**: Stateless Cloudflare Worker + a single `OAUTH_KV` namespace. No VPS, no custom domain, no Durable Objects, no D1/R2, and no Cloudflare Zero Trust required.
- **Strictly read-only by construction**: Exposes only 6 read-only tools — no SMTP, send, delete, move, or flag mutation paths. Opens folders via IMAP `EXAMINE` and reads via `BODY.PEEK` so unread messages stay unread.
- **Built for real QQ Mail quirks**:
  - **Chinese / non-ASCII header search & `before` date filtering**: Automatically filters non-ASCII `keyword`/`subject`/`from`/`to` queries against decoded IMAP `ENVELOPE` headers and applies exclusive UTC `before` bounds client-side against `INTERNALDATE` in bounded batches (working around `imap.qq.com` ignoring `CHARSET UTF-8` search literals and returning empty results for combined `BEFORE` queries).
  - **Bank HTML e-statement extraction**: Safely strips scripts, styles, and hidden prompt-injection vectors with `parse5` while preserving `<form>`-wrapped and `font-size:0` email table layouts, and adds privacy-safe structural `body_diagnostics` if an HTML message contains only images.
  - **`scan_email_bodies`**: Works around QQ IMAP ignoring server-side full-text `BODY`/`TEXT` search by narrowing candidates with headers/dates and scanning up to 20 bodies in memory via `BODY.PEEK` (zero disk storage).
  - **Text, HTML, PDF & raster image attachments**: `read_text_attachment` extracts plain text/CSV/ICS/Markdown/JSON (≤256 KiB), sanitized **HTML attachments** (≤512 KiB), and unencrypted **PDF attachments** (≤2 MiB, up to 30 pages via `unpdf`); `read_image_attachment` returns magic-byte-verified **PNG/JPEG/GIF/WebP** attachments (≤1.5 MiB) as standard MCP `ImageContent` while blocking SVG and other binaries.
- **Verified end-to-end with ChatGPT**: Tested on live Cloudflare Workers with ChatGPT custom MCP (OAuth 2.1 + PKCE + DCR) against real `imap.qq.com:993` (including Chinese folder names, historical pagination, and unread preservation).

---

## Quick Deploy (3 Minutes)

### Before You Start

Prepare 3 things (keep them strictly private — never commit them to Git or paste them into AI chats):

1. **A free Cloudflare account** (Workers free tier is enough).
2. **QQ Mail IMAP Authorization Code** (not your QQ login password):
   - Open [QQ Mail Web](https://mail.qq.com) → **Settings (设置)** → **Account & Security (账号与安全)** → **Security Settings (安全设置)** → enable **IMAP/SMTP** and generate a dedicated 16-character authorization code.
3. **An Owner Login Secret** (≥32 characters):
   - Generate a random string with `openssl rand -hex 32` (or your password manager). You will enter this secret on your own Worker's OAuth approval page when connecting ChatGPT.

---

### Option 1: 1-Click Deploy to Cloudflare (Fastest, No CLI Required)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/henrymeihao/qq-mail-mcp)

1. **Click the button above** and follow the Cloudflare wizard to clone this repository into your GitHub/GitLab account and deploy it. Cloudflare automatically provisions the `OAUTH_KV` namespace for you.
2. **Configure your Worker URL & 3 Secrets**:
   - After deployment completes, note your live Worker URL (for example: `https://qq-mail-mcp.<your-subdomain>.workers.dev`).
   - Open **Cloudflare Dashboard → Workers & Pages → `qq-mail-mcp` → Settings → Variables and Secrets** and set:

   | Name | Type | Value |
   | --- | --- | --- |
   | `PUBLIC_ORIGIN` | Text (Variable) | Your exact Worker origin **without trailing slash or `/mcp`** (e.g. `https://qq-mail-mcp.<your-subdomain>.workers.dev`) |
   | `MAIL_ADDRESS` | Secret | Your full `@qq.com` or `@foxmail.com` address |
   | `MAIL_AUTH_CODE` | Secret | Your 16-char QQ Mail IMAP authorization code |
   | `OWNER_LOGIN_SECRET` | Secret | Your random ≥32-char secret (for the OAuth approval page, **not** your QQ auth code) |

   > Why must `PUBLIC_ORIGIN` match your Worker URL? The Worker strictly validates the request origin and refuses mismatched hosts (`503 Service not configured for this origin`) to prevent origin spoofing.

3. **Verify your deployment** by opening `https://qq-mail-mcp.<your-subdomain>.workers.dev/health` in your browser — you should see:
   ```json
   {"status":"ok","version":"0.3.0","mode":"read-only"}
   ```

---

### Option 2: Deploy via Wrangler CLI (Local Control)

Requires Node.js 24+ and npm.

1. **Install dependencies, log in to Cloudflare, and create a dedicated OAuth KV**:

   ```bash
   git clone https://github.com/henrymeihao/qq-mail-mcp.git
   cd qq-mail-mcp
   npm ci
   npx wrangler login
   npx wrangler kv namespace create qq-mail-mcp-oauth
   ```

2. **Create your git-ignored local deploy config**:

   ```bash
   cp wrangler.jsonc wrangler.local.jsonc
   ```

   Edit `wrangler.local.jsonc`:
   - Set `PUBLIC_ORIGIN` to your Worker origin (e.g. `https://qq-mail-mcp.<your-subdomain>.workers.dev`, no trailing slash or `/mcp`);
   - Set `OAUTH_KV.id` to the KV namespace ID printed in step 1.

3. **Deploy and upload the 3 Secrets** (interactive prompts; never pass secrets as command arguments):

   ```bash
   npm run deploy:local
   npx wrangler secret put MAIL_ADDRESS -c wrangler.local.jsonc
   npx wrangler secret put MAIL_AUTH_CODE -c wrangler.local.jsonc
   npx wrangler secret put OWNER_LOGIN_SECRET -c wrangler.local.jsonc
   ```

   > Future upgrades only require `git pull && npm run deploy:local` — your Cloudflare Secrets stay intact and `wrangler.local.jsonc` is never tracked by Git.

4. **Verify endpoints**:

   ```bash
   curl -i https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/health
   curl -i https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/.well-known/oauth-authorization-server
   curl -i -X POST https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/mcp \
     -H 'Content-Type: application/json' \
     -H 'Accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

   Expected: `/health` → `200`, OAuth discovery → `200`, unauthenticated `/mcp` → `401`.

---

## Connect to ChatGPT

1. Open **ChatGPT Web → Settings → Apps / Connectors (or Plugins / Developer Mode) → Add custom MCP server**:
   - **Name**: `QQ Mail MCP`
   - **URL**: `https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/mcp`
   - **Authentication**: `OAuth` (DCR — do **not** pick No Auth)
2. ChatGPT redirects you to your Worker's consent page:
   - Verify the callback URL belongs to `chatgpt.com` / `chat.openai.com`.
   - Enter your **`OWNER_LOGIN_SECRET`** (not your QQ auth code) and click **Approve read-only access (批准只读访问)**.
3. **Minimal read-only check**: In a new ChatGPT chat, ask it to call `list_mailboxes`, search recent inbox messages, and `read_email` on an unread message. Confirm in QQ Mail that the unread state remains unchanged.

### Connecting Other OAuth MCP Clients

Any client supporting **OAuth 2.1 + PKCE + Streamable HTTP** can share the same `/mcp` endpoint. By default only ChatGPT's HTTPS callback origins (`https://chatgpt.com,https://chat.openai.com`) are allowed. To allow another client, explicitly add its callback origin to `ALLOWED_REDIRECT_ORIGINS` (and `ALLOWED_MCP_ORIGINS` if browser-based) in your Worker variables / `wrangler.local.jsonc`, or set `ALLOW_LOOPBACK_REDIRECTS="true"` for local CLI/desktop loopback callbacks (`localhost` / `127.0.0.1` / `[::1]`). Never use wildcard origins.

---

## Architecture

```text
ChatGPT / OAuth-capable MCP client
         | HTTPS / Streamable HTTP / OAuth 2.1 + PKCE
         v
Your Cloudflare Worker: qq-mail-mcp
  OAuth  : Workers OAuth Provider + dedicated OAUTH_KV
  Tools  : official TypeScript MCP SDK (6 read-only tools)
  IMAP   : ImapFlow (EXAMINE, UID SEARCH, BODY.PEEK)
  MIME   : PostalMime + parse5 + unpdf (no remote resources)
         | implicit TLS (certificate verified, port 993)
         v
      imap.qq.com
```

- Stateless Worker: no cron jobs, no email cache, no database, no file storage.
- Only OAuth client/grant/consent state is stored in `OAUTH_KV`; mail credentials live exclusively in Worker Secrets.
- Each tool call opens a short-lived TLS IMAP session with `EXAMINE` (read-only) and identifies messages by `UID` + `UIDVALIDITY` to prevent stale UID mismatches.
- All returned email content is explicitly tagged as untrusted external data to help defend against prompt injection.

---

## Tools (v0.3.0)

| Tool | Purpose |
| --- | --- |
| `list_mailboxes` | List selectable IMAP folders (supports Chinese folder names). |
| `search_emails` | Search a folder (default `INBOX`, last 90 days; pass `since` for older history) by keyword (`Subject`/`From`/`To` headers), sender, recipient, subject, date range, and unread status. Pure-ASCII criteria run server-side; Chinese/non-ASCII header criteria and exclusive UTC `before` date bounds are matched client-side against decoded IMAP metadata (up to 2,500 dates / 1,000 envelopes per page with lossless `next_before_uid` pagination). |
| `scan_email_bodies` | Stateless on-demand body scan for terms that only appear in body text (working around QQ IMAP's lack of server-side full-text `BODY`/`TEXT` search). Narrow with date/sender/subject (including Chinese headers) first; scans up to 20 messages in memory via `BODY.PEEK` (skips >2 MiB) and returns matching snippets + `next_before_uid`. |
| `read_email` | Read a specific email by `folder` + `uid` + `uid_validity` as plain text with attachment metadata without marking it read. Includes privacy-safe `body_diagnostics` if an HTML body yields empty/sparse text (e.g., remote-image-only statements). |
| `read_text_attachment` | Read a small text/CSV/ICS/Markdown/JSON attachment (≤256 KiB), HTML attachment (≤512 KiB, safely stripped to plain text without scripts/styles/remote resources), or unencrypted PDF attachment (≤2 MiB, up to 30 pages, plain text extracted without scripts or remote resources) by index. |
| `read_image_attachment` | Read a PNG, JPEG, GIF, or WebP image attachment (≤1.5 MiB, magic-byte verified; SVG and executables blocked) by index and return metadata plus a standard MCP `ImageContent` block. |

**Bounds**: `search_emails` returns up to 25 items per page (scanning up to 1,000 decoded envelopes per page for non-ASCII header filters); `scan_email_bodies` scans up to 20 messages per batch (2 MiB/message, 10 MiB total budget); `read_email` accepts raw emails up to 5 MiB and caps output at 30,000 chars; `read_text_attachment` supports ≤256 KiB text, ≤512 KiB HTML, and ≤2 MiB / 30-page PDFs; `read_image_attachment` supports ≤1.5 MiB PNG/JPEG/GIF/WebP. Encrypted PDFs, SVG, archives, and Office binaries are intentionally not processed.

---

## Local Verification

```bash
npm ci
npm run verify
```

- `npm test`: 33 unit tests with synthetic fixtures / mock IMAP (covering `<form>` and `font-size:0` bank HTML e-statements, remote-image diagnostics, Chinese/non-ASCII client-side envelope search & pagination, client-side `before` date filtering & pagination, PDF text extraction, magic-byte-verified raster image reading & SVG blocking, prompt-injection sanitization, GB18030 fallback, JSON-RPC batch rejection, and IPv6 `/64` rate-limit normalization).
- `npm run check`: Wrangler dry-run bundle validation (touches no cloud resources).
- `npm run test:oauth`: 25 integration tests running the bundled Worker inside local Miniflare/workerd (OAuth discovery, RFC 9728 protected resource metadata, DCR pre-KV allowlist/size enforcement, PKCE, scope enforcement, consent handle consumption/anti-oracle checks, `AUTH_EPOCH` revocation on `/mcp` and refresh grants, and per-IP/IPv6-`/64`/global rate limits).

---

## Revocation & Security Operations

- **Pause mailbox access**: Revoke the dedicated authorization code in QQ Mail, or delete the `MAIL_AUTH_CODE` Worker Secret.
- **Revoke all existing MCP tokens immediately**: Increment `AUTH_EPOCH` (e.g. `"1"` → `"2"`) in Cloudflare Worker variables (or `wrangler.local.jsonc` + `npm run deploy:local`). Existing `/mcp` tokens immediately receive `401 Unauthorized` with a `WWW-Authenticate` challenge, and refresh exchanges revoke the grant (`invalid_grant`).
- **Owner secret compromised**: Rotate `OWNER_LOGIN_SECRET` and increment `AUTH_EPOCH`.
- **Rate limiting**: Built-in Cloudflare Workers Rate Limiting bindings (`OAUTH_REGISTER_LIMITER`, `OAUTH_AUTHORIZE_LIMITER`, `OAUTH_TOKEN_LIMITER`, `MCP_LIMITER` in `wrangler.jsonc`) enforce per-IP (IPv6 `/64` normalized) and global limits on `/oauth/register`, `/authorize`, `/oauth/token`, and `/mcp` out of the box; you can optionally layer Cloudflare Dashboard WAF rules on top.
- **Privacy**: `observability` is disabled by default and the Worker never logs email bodies, request payloads, or secrets. Keep raw request logging disabled in production.

---

## Glama MCP Directory

Listed on [Glama MCP Servers](https://glama.ai/mcp/servers/henrymeihao/qq-mail-mcp), where you can browse the server's tool definitions, check its quality score, or inspect MCP servers online with [Glama MCP Inspector](https://glama.ai/mcp/inspector).

## References

- Cloudflare TCP Sockets: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- Cloudflare Workers OAuth Provider: https://github.com/cloudflare/workers-oauth-provider
- Official MCP TypeScript SDK: https://github.com/modelcontextprotocol/typescript-sdk
- ImapFlow (Cloudflare Workers support): https://imapflow.com/docs/getting-started/installation/
- PostalMime: https://github.com/postalsys/postal-mime
- parse5: https://github.com/inikulin/parse5
- unpdf: https://github.com/unjs/unpdf
- OpenAI Custom MCP Guide: https://developers.openai.com/api/docs/guides/custom-mcp-server

## License

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) (`LicenseRef-MITNC-1.0`)
