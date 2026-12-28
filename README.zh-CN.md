# QQ Mail MCP

[English](./README.md) | 简体中文

独立、单账户、**严格只读**的自建 **QQ 邮箱 / Foxmail MCP 服务**，直接部署在你自己的 **Cloudflare Workers** 上，原生支持 **OAuth 2.1 + PKCE**。不经过任何第三方邮箱聚合器、外部邮件中转或邮件数据库，无需自备 VPS，可直接接入 **ChatGPT** 网页版/移动端。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/henrymeihao/qq-mail-mcp)
[![henrymeihao/qq-mail-mcp MCP server](https://glama.ai/mcp/servers/henrymeihao/qq-mail-mcp/badges/score.svg)](https://glama.ai/mcp/servers/henrymeihao/qq-mail-mcp)

> 个人自用开源项目（[MITNC-1.0](./LICENSE)，provided as-is），欢迎自部署与按需修改，不承诺持续答疑或商业级支持。

---

## 核心特性（v0.3.0）

- **零第三方托管**：Worker 直接通过 TLS（`imap.qq.com:993`）连你的 QQ 邮箱，16 位授权码只存在你自己的 Cloudflare Worker Secrets 里。
- **免费层可跑、零运维**：纯无状态 Worker + 仅 1 个 `OAUTH_KV`；无需 VPS、无需购买自定义域名、无需 Durable Objects / D1 / R2、无需配置 Cloudflare Zero Trust。
- **架构级严格只读**：仅暴露 6 个只读工具，无 SMTP、无发信/删除/移动/标已读路径；每次以 IMAP `EXAMINE` 只读打开文件夹并用 `BODY.PEEK` 读取，**不改变未读状态**。
- **针对 QQ 邮箱实战痛点专门优化**：
  - **中文 / 非 ASCII 邮件头与 `before` 日期区间精准检索**：自动识别含中文/非 ASCII 字符的 `keyword`/`subject`/`from`/`to` 条件及 `before` 截止日期，在客户端基于已解码的 IMAP `INTERNALDATE` 与 `ENVELOPE` 元数据分批过滤（规避 `imap.qq.com` 静默忽略 `CHARSET UTF-8` 搜索字面量以及 `BEFORE` 组合查询返回 0 条的缺陷），支持无损翻页。
  - **银行 HTML 电子账单正文提取优化**：在保持隐藏 CSS/DOM 提示注入防护的同时，保留 `<form>` 包裹和 `font-size:0` 排版容器内显式恢复可见样式的账单表格正文；若 HTML 仅含图片等无可见文本，额外返回不含原文与外链的安全结构诊断（`body_diagnostics`）。
  - **`scan_email_bodies` 无状态按需正文扫描**：解决 QQ IMAP 忽略服务端全文 `TEXT`/`BODY` 检索的限制，先用日期/发件人/主题（含中文）缩圈，再在 Worker 内存中按需扫描最多 20 封邮件正文（严格只读、跳过 >2 MiB 大邮件、随用随丢不落盘）。
  - **文本 / HTML / PDF / 图片附件能力**：`read_text_attachment` 支持 TXT/CSV/ICS/Markdown/JSON（≤256 KiB）、安全清洗的 **HTML 附件**（≤512 KiB）及无密码 **PDF 文本提取**（≤2 MiB、最多 30 页，基于 `unpdf`）；新增 **`read_image_attachment`** 支持经魔数校验的 **PNG/JPEG/GIF/WebP** 图片附件（≤1.5 MiB，按标准 MCP `ImageContent` 返回，严格拦截 SVG 等主动内容）。
- **端到端实测通过**：已在真实 Cloudflare Workers + ChatGPT 自定义 MCP（OAuth 2.1 + PKCE DCR）+ 真实 QQ 邮箱 IMAP 跑通全链路验收；本地 33/33 单测 + 25/25 workerd OAuth 与限流集成测试 + 0 生产依赖已知漏洞。

---

## 3 分钟快速部署

### 准备工作

先准备 3 样东西（**切勿提交到 Git 或发到聊天中**）：

1. **Cloudflare 免费账号**（Workers 免费额度即可）。
2. **QQ 邮箱 16 位 IMAP 授权码**（不是 QQ 登录密码）：
   - 登录 [QQ 邮箱网页版](https://mail.qq.com) → **设置** → **账号与安全** → **安全设置** → 开启 **IMAP/SMTP 服务**，生成专用客户端授权码。
3. **所有者登录密钥（`OWNER_LOGIN_SECRET`）**：
   - 用本机终端 `openssl rand -hex 32` 或密码管理器生成一串 ≥32 位的随机字符并妥善保存。它仅用于在你的 Worker 授权页批准 ChatGPT 连接，与 QQ 授权码无关。

---

### 方式一：一键部署到 Cloudflare（最简单，免命令行）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/henrymeihao/qq-mail-mcp)

1. **点击上方按钮**，按 Cloudflare 向导将该仓库克隆到你自己的 GitHub/GitLab 账号并自动部署。Cloudflare 会自动创建并绑定所需的 `OAUTH_KV`。
2. **填写 Worker 域名与 3 个密钥**：
   - 首次部署完成后，复制你的 Worker 线上地址（例如 `https://qq-mail-mcp.<your-subdomain>.workers.dev`）。
   - 进入 **Cloudflare 控制台 → Workers & Pages → `qq-mail-mcp` → Settings（设置）→ Variables and Secrets（变量和机密）**，配置以下 4 项并保存部署：

   | 变量名 | 类型 | 填写内容 |
   | --- | --- | --- |
   | `PUBLIC_ORIGIN` | Text（纯文本变量） | 你的 Worker HTTPS 地址，**不带结尾斜杠或 `/mcp`**（如 `https://qq-mail-mcp.<your-subdomain>.workers.dev`） |
   | `MAIL_ADDRESS` | Secret（机密） | 完整的 `@qq.com` 或 `@foxmail.com` 邮箱地址 |
   | `MAIL_AUTH_CODE` | Secret（机密） | QQ 邮箱生成的 16 位 IMAP 授权码 |
   | `OWNER_LOGIN_SECRET` | Secret（机密） | 你自己生成的 ≥32 位随机密钥（**不是** QQ 授权码） |

   > 为什么必须填写 `PUBLIC_ORIGIN`？Worker 会严格校验请求来源域名，防止 Host 伪造；未配置匹配域名时会返回 `503 Service not configured for this origin`。

3. **验证上线**：浏览器直接访问 `https://qq-mail-mcp.<your-subdomain>.workers.dev/health`，返回如下内容即部署成功：
   ```json
   {"status":"ok","version":"0.3.0","mode":"read-only"}
   ```

---

### 方式二：本机 Wrangler CLI 部署（适合开发者二次定制）

需要 Node.js 24+ 和 npm：

1. 安装依赖、登录 Cloudflare 并创建专用 OAuth KV：

   ```bash
   git clone https://github.com/henrymeihao/qq-mail-mcp.git
   cd qq-mail-mcp
   npm ci
   npx wrangler login
   npx wrangler whoami
   npx wrangler kv namespace create qq-mail-mcp-oauth
   ```

2. 复制一份**本地部署配置**（`wrangler.local.jsonc` 已被 `.gitignore` 忽略，避免误提交你的私人 Workers 域名和 KV ID）：

   ```bash
   cp wrangler.jsonc wrangler.local.jsonc
   ```

   编辑 `wrangler.local.jsonc`：
   - 将 `PUBLIC_ORIGIN` 替换为你的 Workers HTTPS origin（不带结尾斜杠或 `/mcp`，例如 `https://qq-mail-mcp.<your-subdomain>.workers.dev`）；
   - 将 `OAUTH_KV.id` 替换为第 1 步创建的专用 KV namespace ID；
   - 保持 Worker `name` 和 KV 独立，不要与其他项目混用。

3. 部署 Worker 并写入三项 Secrets（命令行交互提示输入，切勿把值直接写在命令参数里）：

   ```bash
   npm run deploy:local
   npx wrangler secret put MAIL_ADDRESS -c wrangler.local.jsonc
   npx wrangler secret put MAIL_AUTH_CODE -c wrangler.local.jsonc
   npx wrangler secret put OWNER_LOGIN_SECRET -c wrangler.local.jsonc
   ```

   > 后续升级代码只需执行 `git pull && npm run deploy:local`，已写入 Cloudflare 的 3 个 Secrets 会自动保留，无需重新输入。

4. 验证公网端点（将示例域名替换为你的实际域名）：

   ```bash
   curl -i https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/health
   curl -i https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/.well-known/oauth-authorization-server
   curl -i -X POST https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/mcp \
     -H 'Content-Type: application/json' \
     -H 'Accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

   预期：`/health` 返回 `200`、OAuth discovery 返回 `200`、未认证 `/mcp` 返回 `401`。

---

## 接入 ChatGPT

1. 打开 **ChatGPT 网页 → Settings（设置）→ Apps / Connectors（或 Plugins / 开发者入口）→ Add custom MCP server**：
   - **Name**：`QQ Mail MCP`
   - **URL**：`https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/mcp`
   - **Authentication**：`OAuth`（DCR，**不要**选择无认证或混合认证）
2. 自动跳转到你自己的 Worker 授权页后：
   - 核对回调地址属于 `chatgpt.com` 或 `chat.openai.com`；
   - 输入你的 **`OWNER_LOGIN_SECRET`**（不是 QQ 授权码），点击 **批准只读访问**。
3. **最小只读验收**：在 ChatGPT 中调用 `list_mailboxes`、搜索最近几封邮件并调用 `read_email` 读取其中一封未读或测试邮件，随后回到 QQ 邮箱确认原有未读状态没有被改变。

### 接入其他 MCP 客户端

任何支持 OAuth 2.1 + PKCE + Streamable HTTP 的客户端都可共用同一个 `/mcp` 端点。默认仅允许 ChatGPT 的 HTTPS 回调域名；如需接入本地 CLI/桌面客户端，请确认其实际回调地址后在环境变量 / `wrangler.local.jsonc` 中显式配置 `ALLOWED_REDIRECT_ORIGINS`（或按需开启 `ALLOW_LOOPBACK_REDIRECTS="true"` 仅允许 `localhost`/`127.0.0.1`/`[::1]` 临时端口）。本地 loopback 回调存在同机进程风险，仅在本人主动发起授权时批准；不要配置通配符回调域。

---

## 架构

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

- 纯 Worker；无需常驻服务器、邮件缓存、Cron、D1 或 R2。
- 仅 OAuth grant/client/consent 数据写入专用 KV。邮箱地址、QQ 授权码和所有者密钥全部使用 Cloudflare Worker Secrets，不写进代码、KV、模型或返回值。
- 只有六个只读 MCP 工具，没有 SMTP、发信、删除、移动、标记已读等操作。
- 每次调用建立短连接，以 `EXAMINE` 只读模式打开文件夹；使用 `UID` 与 `UIDVALIDITY` 定位邮件，防止 UID 复用造成误读。
- 不记录 IMAP 原始日志，不返回上游异常详情，不加载邮件中的远程图片或链接，不解析主动内容。
- AI 仍会收到你主动请求读取的邮件内容，对应 AI 客户端的数据处理规则仍适用。邮件内容可能存在提示注入，返回值均显式标记为不可信外部数据。QQ 授权码本身可能具备高于只读的权限，请妥善保护你的 Cloudflare 账号及 Secrets。

---

## 工具一览

| 工具 | 用途 |
| --- | --- |
| `list_mailboxes` | 列出可选 IMAP 文件夹 |
| `search_emails` | 按关键词（匹配主题/发件人/收件人头）、发/收件人、主题、日期与未读状态筛选；纯 ASCII 条件由服务端检索，中文/非 ASCII 邮件头条件与 `before` UTC 截止日期自动在客户端基于已解码 IMAP 元数据分批精准匹配（单页最多扫 2,500 条日期 / 1,000 封头并支持 `next_before_uid` 无损翻页） |
| `scan_email_bodies` | 无状态按需正文扫描：先按日期/发件人/主题（支持中文头过滤）缩小候选范围，再在内存中只读扫描最多 20 封邮件正文并返回命中片段与 `next_before_uid` 翻批游标（零落盘、不改未读） |
| `read_email` | 按 `folder` + `uid` + `uid_validity` 读取纯文本正文与附件元数据（不标记已读）；若 HTML 正文提取为空或极短，附带脱敏的 `body_diagnostics` 结构诊断 |
| `read_text_attachment` | 按附件序号读取小型 TXT/CSV/ICS/Markdown/JSON（≤256 KiB）、HTML 附件（≤512 KiB，安全剥离脚本/样式/外链转纯文本）或无密码 PDF 附件（≤2 MiB、最多 30 页纯文本提取） |
| `read_image_attachment` | 按附件序号读取经魔数校验的 PNG/JPEG/GIF/WebP 位图附件（≤1.5 MiB，严格拦截 SVG 等主动内容），返回图片元信息与标准 MCP `ImageContent` 内容块 |

单次搜索最多返回 25 封邮件，按 `next_before_uid` 和 `uid_validity` 翻页；`scan_email_bodies` 单次最多扫描 20 封（单封上限 2 MiB、单批总字节预算 10 MiB，超限自动跳过并汇报）；原始单封邮件最大 5 MiB，正文最大 30,000 字符；加密 PDF、SVG、压缩包和 Office 二进制附件不会被本版解析。

---

## 本地验证

需要 Node.js 24+、npm 和可访问 npm registry 的网络：

```bash
npm ci
npm run verify
```

- `npm test`：纯合成邮件 fixture / mock IMAP 单元测试（33/33，涵盖 `<form>` 与 `font-size:0` 银行账单 HTML 解析、纯图片邮件安全诊断、中文/非 ASCII 邮件头与 `before` 截止日期客户端精准搜索与翻页、PDF 文本提取、位图附件魔数校验与 SVG 拦截、提示注入清洗、GB18030 回退、JSON-RPC 批处理拦截与 IPv6 `/64` 限流归一化）。
- `npm run check`：Wrangler dry-run 打包检查，不在账户创建任何资源。
- `npm run test:oauth`：在本地 Miniflare/workerd 上运行打包产物，验证 OAuth discovery、RFC 9728 资源元数据、DCR 写 KV 前白名单与长度校验、PKCE、scope、防密钥探测/单次消费授权句柄、`AUTH_EPOCH` 吊销（`/mcp` 401 + refresh 吊销 grant）、以及按 IP/IPv6 `/64`/全局限流（25/25，不接触任何真实邮箱或凭证）。

---

## 撤销与安全运维

- **暂停 QQ 邮箱访问**：在 QQ 邮箱撤销该专用授权码，或删除 Worker 的 `MAIL_AUTH_CODE` Secret。
- **立即吊销所有已有 MCP Token**：将环境变量（或 `wrangler.local.jsonc`）中的 `AUTH_EPOCH` 递增（例如 `"1"` → `"2"`）后重新部署。旧 token 访问 `/mcp` 会立即返回 `401 Unauthorized`（带 `WWW-Authenticate`），刷新 token 时会直接吊销对应 grant（`invalid_grant`）。
- **所有者密钥泄露**：重新生成并更新 `OWNER_LOGIN_SECRET`，同时递增 `AUTH_EPOCH` 并重新部署。
- **内置限流**：`wrangler.jsonc` 已内置 Workers Rate Limiting 绑定（`OAUTH_REGISTER_LIMITER`、`OAUTH_AUTHORIZE_LIMITER`、`OAUTH_TOKEN_LIMITER`、`MCP_LIMITER`），开箱即对 `/oauth/register`、`/authorize`、`/oauth/token` 和 `/mcp` 执行按 IP（IPv6 `/64` 归一化）与全局限流；可按需再叠加 Cloudflare Dashboard WAF 规则并关注 Worker/KV 用量。
- **日志与隐私**：`observability` 默认关闭，应用不打印邮件正文、请求体或凭证；不要在生产开启原始请求/响应采集。
- **免责边界**：本项目为个人最小实现，并非经第三方安全审计的商业产品；请勿未经授权用于企业邮箱或他人邮箱。

---

## 开源依赖与参考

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
