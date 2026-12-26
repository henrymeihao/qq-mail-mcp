# QQ Mail MCP

独立、单账户、严格只读的自建 QQ 邮箱 MCP，直接部署在你自己的 Cloudflare Workers 上。不经过任何第三方邮箱聚合器、外部邮件中转或邮件数据库。

> 个人自用开源项目（MITNC-1.0 License，provided as-is），欢迎自部署与按需修改，不承诺持续答疑或商业级支持。

## 当前状态（v0.2.0）

- 已完成本地单测（13/13）、Wrangler 构建校验、本地 Miniflare/workerd OAuth 2.1 + MCP 集成测试（15/15）与生产依赖漏洞扫描（0 已知漏洞）。
- 已完成真实 Cloudflare Workers + ChatGPT 自定义 MCP（OAuth 2.1 + PKCE DCR）+ 真实 QQ 邮箱 IMAP（`imap.qq.com:993` TLS）端到端只读验收：`list_mailboxes`（含中文文件夹名）、`search_emails`（历史日期范围、UID 分页、主题、发件人、关键词头检索、未读过滤）、`read_email`（含历史邮件正文，不改变未读状态）均已实测通过。
- **v0.2.0 新增（依然保持纯 Cloudflare Workers、零邮件存储、零新增依赖）**：
  1. **HTML 附件安全纯文本提取**：`read_text_attachment` 新增支持 `text/html` / `application/xhtml+xml` 附件（最高 512 KiB，自动识别常见中文/UTF-8 编码，复用 `parse5` 剥离脚本、样式与外链后输出纯文本），适用于银行 HTML 电子结单等场景。
  2. **小范围按需正文扫描（`scan_email_bodies`）**：针对 QQ IMAP 不支持服务端全文 `TEXT`/`BODY` 搜索的限制，允许先用日期/发件人/主题缩小范围，再在 Worker 内存中按需扫描最多 20 封邮件正文（严格只读 `BODY.PEEK`，自动跳过 >2 MiB 大邮件，支持 `next_before_uid` 翻批，随用随丢不落盘）。
- PDF、图片、压缩包等二进制附件及全量跨年正文全文索引不在本轻量版本范围内。

## 架构

~~~text
ChatGPT / OAuth-capable MCP client
         | HTTPS / Streamable HTTP / OAuth 2.1 + PKCE
         v
Your Cloudflare Worker: qq-mail-mcp
  OAuth  : Workers OAuth Provider + dedicated OAUTH_KV
  Tools  : official TypeScript MCP SDK
  IMAP   : ImapFlow (EXAMINE, UID SEARCH, BODY.PEEK)
  MIME   : PostalMime + parse5 (no remote resources)
         | implicit TLS (certificate verified, port 993)
         v
      imap.qq.com
~~~

- 纯 Worker；无需常驻服务器、邮件缓存、Cron、D1 或 R2。
- 仅 OAuth grant/client/consent 数据写入专用 KV。邮箱地址、QQ 授权码和所有者密钥全部使用 Cloudflare Worker Secrets，不写进代码、KV、模型或返回值。
- 只有五个只读 MCP 工具，没有 SMTP、发信、删除、移动、标记已读等操作。
- 每次调用建立短连接，以 `EXAMINE` 只读模式打开文件夹；使用 `UID` 与 `UIDVALIDITY` 定位邮件，防止 UID 复用造成误读。
- 不记录 IMAP 原始日志，不返回上游异常详情，不加载邮件中的远程图片或链接，不解析主动内容。
- 默认仅允许 ChatGPT 的 HTTPS 回调域名；所有者必须在自己的 Worker 授权页输入独立随机密钥并批准。Cloudflare OAuth Provider 负责 token、PKCE、DCR 和浏览器绑定的 consent 事务。
- AI 仍会收到你主动请求读取的邮件内容，对应 AI 客户端的数据处理规则仍适用。邮件内容可能存在提示注入，返回值均显式标记为不可信外部数据。QQ 授权码本身可能具备高于只读的权限，请妥善保护你的 Cloudflare 账号及 Secrets。

## 工具

| 工具 | 用途 |
| --- | --- |
| `list_mailboxes` | 列出可选 IMAP 文件夹 |
| `search_emails` | 按关键词（自动匹配主题/发件人/收件人头，因 QQ IMAP 忽略服务端全文 `TEXT`/`BODY` 检索）、发/收件人、主题、日期与未读状态筛选；最新邮件优先，默认最近 90 天，指定 `since` 查历史 |
| `scan_email_bodies` | 无状态按需正文扫描：先按日期/发件人/主题缩小候选范围，再在内存中只读扫描最多 20 封邮件正文并返回命中片段与 `next_before_uid` 翻批游标（零落盘、不改未读） |
| `read_email` | 按 `folder` + `uid` + `uid_validity` 读取纯文本正文与附件元数据（不标记已读） |
| `read_text_attachment` | 按附件序号读取小型 TXT/CSV/ICS/Markdown/JSON（≤256 KiB）或 HTML 附件（≤512 KiB，安全剥离脚本/样式/外链转纯文本） |

单次搜索最多返回 25 封邮件，按 `next_before_uid` 和 `uid_validity` 翻页；`scan_email_bodies` 单次最多扫描 20 封（单封上限 2 MiB、单批总字节预算 10 MiB，超限自动跳过并汇报）；原始单封邮件最大 5 MiB，正文最大 30,000 字符。PDF、图片、压缩包等二进制附件不会被本版解析。

## 本地验证

需要 Node.js 24+、npm 和可访问 npm registry 的网络：

~~~bash
npm ci
npm run verify
~~~

- `npm test`：纯合成邮件 fixture / mock IMAP 单元测试。
- `npm run check`：Wrangler dry-run 打包检查，不在账户创建任何资源。
- `npm run test:oauth`：在本地 Miniflare/workerd 上运行打包产物，验证 OAuth discovery、DCR、PKCE、scope、回调白名单、跨站校验、CSP 策略、所有者认证与 MCP 工具发现（不接触任何真实邮箱或凭证）。

## 部署到你自己的 Cloudflare

以下操作请全部在你自己的电脑上完成。**切勿把 QQ 授权码、Cloudflare token 或所有者密钥提交到 Git 或发到聊天中。**

1. 安装依赖、登录 Cloudflare 并创建专用 OAuth KV：

   ~~~bash
   npm ci
   npx wrangler login
   npx wrangler whoami
   npx wrangler kv namespace create qq-mail-mcp-oauth
   ~~~

2. 复制一份**本地部署配置**（`wrangler.local.jsonc` 已被 `.gitignore` 忽略，避免误提交你的私人 Workers 域名和 KV ID）：

   ~~~bash
   cp wrangler.jsonc wrangler.local.jsonc
   ~~~

   编辑 `wrangler.local.jsonc`：
   - 将 `PUBLIC_ORIGIN` 替换为你的 Workers HTTPS origin（不带结尾斜杠或 `/mcp`，例如 `https://qq-mail-mcp.<your-subdomain>.workers.dev`）；
   - 将 `OAUTH_KV.id` 替换为第 1 步创建的专用 KV namespace ID；
   - 保持 Worker `name` 和 KV 独立，不要与其他项目混用。

3. 部署 Worker 并写入三项 Secrets（命令行交互提示输入，切勿把值直接写在命令参数里）：

   ~~~bash
   npm run deploy:local
   npx wrangler secret put MAIL_ADDRESS -c wrangler.local.jsonc
   npx wrangler secret put MAIL_AUTH_CODE -c wrangler.local.jsonc
   npx wrangler secret put OWNER_LOGIN_SECRET -c wrangler.local.jsonc
   ~~~

   - `MAIL_ADDRESS`：完整的 QQ 或 Foxmail 邮箱地址。
   - `MAIL_AUTH_CODE`：在 QQ 邮箱网页「设置 → 账号与安全 → 安全设置」开启 IMAP/SMTP 并单独签发的专用客户端授权码（**不是** QQ 登录密码）。
   - `OWNER_LOGIN_SECRET`：用本机密码管理器或 `openssl rand -hex 32` 生成至少 32 位的高熵随机密钥并妥善保存。它仅用于在你的 Worker 授权页批准 OAuth 连接，与 QQ 授权码无关。

   > 后续升级代码时只需执行 `npm run deploy:local`，已写入 Cloudflare 的 3 个 Secrets 会自动保留，无需重新输入。

4. 验证公网端点（将示例域名替换为你的实际域名）：

   ~~~bash
   curl -i https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/health
   curl -i https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/.well-known/oauth-authorization-server
   curl -i -X POST https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/mcp \
     -H 'Content-Type: application/json' \
     -H 'Accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ~~~

   预期：`/health` 返回 `200`、OAuth discovery 返回 `200`、未认证 `/mcp` 返回 `401`。

5. 接入 ChatGPT（网页 → Settings → Plugins / Connectors → Add custom MCP server，具体入口名可能随版本微调）：

   - **Name**：`QQ Mail MCP`
   - **URL**：`https://qq-mail-mcp.YOUR_SUBDOMAIN.workers.dev/mcp`
   - **Authentication**：`OAuth`（DCR）
   - 跳转到你自己的 Worker 授权页后，核对回调地址属于 ChatGPT，输入 `OWNER_LOGIN_SECRET` 并点击「批准只读访问」。
   - **不要**选择无认证或混合认证。

6. 最小只读验收：在 ChatGPT 中调用 `list_mailboxes`、搜索最近几封邮件并调用 `read_email` 读取其中一封未读或测试邮件，随后回到 QQ 邮箱确认原有未读状态没有被改变。

### 接入其他 MCP 客户端

任何支持 OAuth 2.1 + PKCE + Streamable HTTP 的客户端都可共用同一个 `/mcp` 端点。默认仅允许 ChatGPT 的 HTTPS 回调域名；如需接入本地 CLI/桌面客户端，请确认其实际回调地址后在 `wrangler.local.jsonc` 中显式配置 `ALLOWED_REDIRECT_ORIGINS`（或按需开启 `ALLOW_LOOPBACK_REDIRECTS="true"` 仅允许 `localhost`/`127.0.0.1`/`[::1]` 临时端口）。本地 loopback 回调存在同机进程风险，仅在本人主动发起授权时批准；不要配置通配符回调域。

### 撤销与安全运维

- **暂停 QQ 邮箱访问**：在 QQ 邮箱撤销该专用授权码，或删除 Worker 的 `MAIL_AUTH_CODE` Secret。
- **立即吊销所有已有 MCP Token**：将 `wrangler.local.jsonc` 中的 `AUTH_EPOCH` 递增（例如 `"1"` → `"2"`）后重新执行 `npm run deploy:local`。
- **所有者密钥泄露**：重新生成并更新 `OWNER_LOGIN_SECRET`，同时递增 `AUTH_EPOCH` 并重新部署。
- **限流建议**：`/oauth/register` 为公开 DCR 端点，建议在 Cloudflare Dashboard 为 `/authorize`（POST）和 `/oauth/register` 配置免费 IP Rate Limiting 规则，并关注 Worker/KV 用量。
- **日志与隐私**：`observability` 默认关闭，应用不打印邮件正文、请求体或凭证；不要在生产开启原始请求/响应采集。
- **免责边界**：本项目为个人最小实现，并非经第三方安全审计的商业产品；请勿未经授权用于企业邮箱或他人邮箱。

## 开源依赖与参考

本项目复用已发布的开源协议库与官方 SDK，未复制任何第三方托管邮箱服务：

- Cloudflare TCP Sockets: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- Cloudflare Workers OAuth Provider: https://github.com/cloudflare/workers-oauth-provider
- Official MCP TypeScript SDK: https://github.com/modelcontextprotocol/typescript-sdk
- ImapFlow (Cloudflare Workers support): https://imapflow.com/docs/getting-started/installation/
- PostalMime: https://github.com/postalsys/postal-mime
- parse5: https://github.com/inikulin/parse5
- OpenAI Custom MCP Guide: https://developers.openai.com/api/docs/guides/custom-mcp-server

## License

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) (`LicenseRef-MITNC-1.0`)
