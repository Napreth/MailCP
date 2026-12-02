# MailCP 实施与验收

架构基线见 [ARCHITECTURE.md](ARCHITECTURE.md)。本页记录实现顺序、可重复的验收方式和接续开发所需状态。

## 实施清单

| 阶段 | 依赖 | 工作 | 验收 |
|---|---|---|---|
| P0 依赖与运行时 | 无 | 核对 npm 版本及许可证、公开接口、传输层和 Workers 限制，锁定依赖 | 单 Worker 打包并启动，真实环境完成 SDK 调用、TCP/TLS、OAuth 授权与刷新 |
| P1 认证与只读 | P0 接口核对 | 统一模型、Provider 契约、D1、账户绑定、Cloudflare 登录、MCP OAuth、scope、游标、邮件/文件夹/分类/附件读取 | Cloudflare PKCE 登录完成，工具授权隔离，游标绑定查询，读取保持未读，有界分页与附件读取 |
| P2 邮件写入 | P1 | 草稿、发送、回复、转发、插入、状态、移动、复制、文件夹、分类、回收站 | 各服务商支持项往返验证，不支持项明确拒绝，软删除和永久删除隔离 |
| P3 批量任务 | P1、P2 | Selection、Job、Workflows、用户确认、审计、幂等、取消、失败重试 | 测试 10,000 目标、断点、部分失败、未知结果、已撤销权限及成员引用变化 |
| P4 部署 | P0–P3 | 生产配置、密钥、迁移、清理、可观测性、真实验收脚本 | 35 个工具的输入校验、权限测试、单域名部署及真实服务验收记录 |

## 依赖核对

2026-11-28 已核对 npm 官方注册表的稳定发布及安装包公开类型。下表记录直接依赖和拟选依赖。锁文件固定安装结果。

| 依赖 | npm 版本 | 许可证 | 公共接口与 Workers 验收 |
|---|---|---|---|
| Hono | 4.13.23 | MIT | `Hono.fetch`、HTML、Cookie。单 Worker 打包及路由通过。 [Hono Workers](https://hono.dev/docs/getting-started/cloudflare-workers) |
| MCP SDK | `server` / `client` 2.4.0，旧 `sdk` 1.32.2 | Apache-2.0，旧包 MIT | 采用 2.x 的 `createMcpHandler` 和 `McpServer`，客户端包用于集成测试。 [Web Standard](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/web-standard.md) |
| Workers OAuth Provider | 1.4.0 | MIT | `OAuthAuthorizationServer`、`OAuthResourceServer`、`getOAuthApi`、同 Worker `validateToken`。 [OAuth Provider](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/resource-servers.md) |
| OpenID Client | 6.9.1 | MIT | discovery、`None()`、PKCE、`authorizationCodeGrant`、`refreshTokenGrant` 和 JWS 验证，维护者列出 Workers 支持。 [OpenID Client](https://github.com/panva/openid-client) |
| Arctic | 3.7.0 | MIT | npm 已弃用且维护者停止支持，移出依赖。 [Arctic](https://github.com/pilcrowonpaper/arctic) |
| Gmail | 22.1.0 | Apache-2.0 | 使用 Gmail SDK 操作邮件、草稿、标签和线程，并通过 `users.settings.sendAs.list` 验证发件别名。 [官方 SDK](https://github.com/googleapis/google-api-nodejs-client) |
| Microsoft Graph | 3.1.0 | MIT | `Client.initWithMiddleware`、`AuthenticationHandler`、`HTTPMessageHandler`、`GraphRequest`，授权包打包通过，真实 API 待验收。 [Graph SDK](https://github.com/microsoftgraph/msgraph-sdk-javascript) |
| ImapFlow | 2.12.2 | MIT | `createSocketsTransport`、`search`、`fetchOne`、`append`、`messageMove`，真实 IMAP 993/143 及 TLS 待验收。 [ImapFlow API](https://imapflow.com/docs/api/imapflow-client/) |
| Nodemailer | 10.6.1 | MIT-0 | Stream Transport、SMTP `verify` 和 `sendMail`，真实 465/587 及 STARTTLS 待验收。 [Nodemailer](https://nodemailer.com/) |
| PostalMime | 4.2.1 | MIT-0 | `PostalMime.parse`、`addressParser`。 [PostalMime](https://github.com/postalsys/postal-mime) |
| Zod | 4.6.7 | MIT | 严格 MCP 输入 schema。 [Zod](https://zod.dev/) |
| sanitize-html、html-to-text、ipaddr.js | 2.18.2、10.0.1、2.5.0 | MIT | HTML 清理、文本转换及地址范围校验。 |
| TypeScript、Wrangler | 7.0.2、4.169.0 | Apache-2.0、MIT OR Apache-2.0 | `tsc --noEmit`、`wrangler types`、`wrangler deploy --dry-run`。本地 workerd 1.20261127.1。 |
| Node、sanitize-html、html-to-text 类型 | 26.6.11、2.16.2、9.0.4 | MIT | 编译期声明。运行验证使用 Node 24。 |
| Miniflare | 5.20261127.0-beta | MIT | 与 Wrangler 的传递版本一致，`Miniflare` 和 `convertV4MiniflareOptions` 用于本地 Worker 集成测试。 |

Cloudflare Node 兼容从 2026-08-04 起默认启用。配置日期为 2026-11-27，与锁定 Wrangler 所带 workerd 日期一致。Node TLS 提供客户端接口，SMTP 的 Socket 升级及目标邮件服务商策略仍需实测。[Workers Node 兼容](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) · [Workers TCP](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)

## 当前进度

- [x] 阅读架构、检查空工作区、确定阶段验收顺序。
- [x] 安装并锁定依赖，核对主要公开接口和许可证。
- [x] 实现公共模型、35 个输入 schema、数据库迁移、凭据加密、授权及管理端。
- [x] 实现 Gmail、Outlook 和 IMAP/SMTP。
- [x] 接通 MCP 读取、输出预算、选择集、确认和 Workflows 执行。
- [x] 完成单 Worker 打包、workerd 集成、真实 SDK 探测、可执行验收脚本和部署说明。
- [x] 生产切换到单一 `mailcp` Worker，管理端实现 Cloudflare PKCE 登录。
- [x] 注册私有的生产 Cloudflare OAuth 客户端并发布 Client ID。
- [x] 用真实 Cloudflare 所有者账户验收同意、登录回调、管理会话和登出。
- [ ] 在实际部署和测试账户上完成 P0、P4 实测项。

| 验证 | 结果 |
|---|---|
| `npm run check` | TypeScript 和 10 项单元测试通过，覆盖输入、账号权限、发件别名、迁移、密钥、MIME 和网络目标校验。 |
| `npm run build` | Wrangler dry run 通过，压缩包约 1,314 KiB。 |
| `npm run dev` | 本地管理页、OAuth 授权和资源发现返回 200，未授权 MCP 调用返回 401。 |
| `npm audit` | 最终依赖锁定版本未报告已知漏洞。 |
| `npm run test:runtime` | workerd 三项通过，覆盖账号编辑、旧表单拒绝、已有客户端权限收紧、按客户端撤销、Cloudflare 登录、选择集、Workflows 和操作确认。 |
| `MAILCP_SDK_NETWORK=1 npm run test:sdk` | Gmail 标签、Gmail SendAs 和 Graph 用户资料的 SDK 请求在 workerd 中收到真实服务预期的 401。Nodemailer 和 PostalMime 完成 MIME 往返。 |
| `MAILCP_SDK_TCP=1 npm run test:sdk` | 最终运行通过 IMAP 993、SMTP 465 和 SMTP 587 STARTTLS 的公开端点握手。465 在此前复验中出现连接超时，仍需在部署目标检查稳定性。 |
| `npm run test:live` | 线上首页和 Cloudflare PKCE 跳转通过。其余 14 项需要 MCP 测试授权或专用邮箱。 |

2026-11-28 用 Wrangler 部署 `mailcp`（版本 `85ea610b-439c-46ee-9dd9-c454e5c41744`）。沿用生产 D1、OAuth KV 和私有 R2 `mailcp-temporary`，将同一个 `mailcp-jobs` 工作流转到新 Worker。切换前 D1 中没有用户、凭据、会话、任务或附件记录，首次部署为新 Worker 生成加密和签名密钥。旧 `mailcp-auth` 与 `mailcp-resource` 的公开入口、预览 URL 和 Cron 已停用，保留部署记录。[管理端](https://mailcp.napreth.workers.dev/) · [MCP](https://mailcp.napreth.workers.dev/mcp)

所有者校验版本 `f027280e-343c-47df-ae2d-e05cf4e2bae2` 已用 Wrangler 发布。线上 `/healthz` 和 `/admin` 返回 200，未配置客户端时登录入口和回调返回 503，未授权 MCP 请求返回 401。版本 `fe525222-e350-42f0-be62-42becb917439` 按实际缺项显示登录设置，线上已核对管理页和登录入口只提示缺少 `LOGIN_CLIENT_ID`。

线上健康检查、管理页及两个 OAuth 发现端点返回 200，MCP 和附件拒绝未授权访问。R2 私有测试对象的 Wrangler 上传、下载、哈希比对及清理已通过。Cloudflare 注册 API 要求至少一个非协议 scope，单独登记 `openid` 的请求被拒绝。2026-11-29 在控制台注册了私有 PKCE 客户端，`User Details Read` 设为可选，并用 Wrangler 发布版本 `ae994101-02f1-4e6f-b37c-87df0fdcc0e4`。管理页已显示登录按钮。[Cloudflare OpenID 发现文档](https://dash.cloudflare.com/.well-known/openid-configuration)

旧版登录在 Brave 和 Firefox 提交 `POST /oauth/consent-form/api/consent` 时均收到 HTTP 500。Firefox DevTools MCP 核实，此时只请求 `openid`，同意提交包含一个账户和 `["openid"]`，Ray ID 为 `a61db987b81ccb25-HKG`（2026-11-29 09:09:04 UTC+8）。对照请求显示了可选的 `User Details Read`，取消勾选后提交仍只有 `openid`，再次返回 HTTP 500，Ray ID 为 `a61dbe7b7a3dcb25-HKG`（09:12:26 UTC+8）。两次响应均为 `Internal Server Error`。

同一客户端、回调和账户实际授予 `openid` 与 `user-details.read` 后，同意请求返回 HTTP 200，Ray ID 为 `a61e109a3d99069f-HKG`（10:08:30 UTC+8）。浏览器到达生产回调并带回授权码，`state` 与诊断请求一致。这次请求由诊断脚本发起，回调因缺少 Worker 登录状态而结束。测试授权已在 Cloudflare 控制台撤销，重新加载授权列表后确认 MailCP 条目已移除。

2026-11-29 用 Wrangler 发布 `99d43cba-aa94-45ad-9e83-52091db018b1`。正式登录同时校验签名的 ID Token 身份与 Cloudflare User Details 返回的用户 ID。首次真实登录后，Firefox 在采用 `no-referrer` 的管理页提交登出表单时收到 CSRF 403。浏览器会在该策略下为表单提交发送 `Origin: null`，因此管理表单页改用 `strict-origin`，并继续校验来源和 CSRF token。最终版本在 Firefox 中通过了真实所有者重新授权、登录、显示 **Connected accounts**、登出及重新加载后的登录要求。非所有者和资料 ID 不匹配的拒绝路径已由 workerd 测试覆盖，尚无第二个真实 Cloudflare 测试用户。[Fetch Standard](https://fetch.spec.whatwg.org/#origin-header)

版本 `72eab68b-d244-458c-92a0-97c0d686c656` 使用 `/` 作为管理页。日历工具、服务商和专用依赖已移除。旧记录留在数据库，当前版本只处理邮件账号、权限和任务。Firefox 验证了桌面和 360 CSS 像素视口下的列表与表单，并确认生产所有者会话可直达首页。

2026-11-29 发布版本 `64b7ee9f-1068-49a5-a18e-6e2a1e5f6bdc`。Firefox 验证了生产首页的服务商图标、三个添加页的邮箱输入框和 IMAP/SMTP 的服务器连接页。10 项单元测试和 3 项 workerd 集成测试通过，后者覆盖 Gmail、Outlook 授权 URL 的预设 scope、邮箱提示和 PKCE。线上 Cloudflare PKCE 检查通过，14 项真实邮箱及 MCP 测试因缺少凭据跳过。生产 Worker 尚未配置 Google 和 Microsoft OAuth 客户端密钥。

Worker 版本 `e964b36e-7946-4644-ba42-730ac27d1105` 配合 Pages 部署 `8e16fb79` 将管理页迁至 [mailcp.pages.dev](https://mailcp.pages.dev/)。旧管理入口跳转到 Pages，MCP 资源、签发方和令牌端点继续使用 Worker 域名。现有 Cloudflare OAuth 客户端已添加 Pages 回调，Firefox 实测所有者授权并进入首页。线上 OAuth 发现和未认证 MCP 检查通过。

Gmail 和 Outlook 添加页提供读取、写入和发件选择，默认只选读取。10 项单元测试及 3 项 workerd 集成测试通过，覆盖不同权限生成的授权 URL、Pages 同意页和 Worker 换码。Google Cloud 和 Microsoft Entra 控制台需要登录后才能注册 MailCP 的上游 OAuth 客户端。生产邮箱授权和 SDK 调用仍待验收。

2026-11-29 将实例配置归入 `mailcp.config.json`。部署命令生成 Wrangler 配置，现有 Worker 可继承留空的密钥。12 项单元测试、3 项 workerd 测试、Worker 试构建和 Pages Functions 编译通过。MailCP 的 Google Web OAuth 客户端已注册为外部测试应用，Gmail API 和数据访问权限已配置，并已加入一名测试用户。客户端凭据存入本地实例配置，真实 PKCE 请求已打开 Google 的账号选择页。线上换码、邮箱绑定和 SDK 调用仍待验收。

生产 Worker 版本 `ec26618e-ca62-4c02-b4fc-ae08b8ab226f` 启用了 Gmail Web OAuth 和 Outlook 设备授权。Outlook 使用 Entra 的公开客户端，支持个人账号与组织账号。12 项单元测试和 4 项 workerd 集成测试通过。Firefox 在生产管理页实测 Gmail 跳转到 Google 账号选择页，Outlook 发出微软设备码，提前提交时显示等待授权并保留原码。线上 Cloudflare PKCE 检查通过。邮箱绑定与真实 SDK 邮件操作仍需账户同意后验收。

2026-11-29 在 MailCP 的 Entra 应用注册中添加 Microsoft 内置回调 `https://login.microsoftonline.com/common/oauth2/nativeclient`。此前个人账号登录曾报缺少 `redirect_uri`。个人账号登录跳到微软的 `/common/wrongplace` 后，生产 MailCP 仍显示等待授权。Firefox 直接打开不带参数的内置回调也会跳到该页。用同一个客户端和相同的只读权限向 `/consumers` 发起独立测试时，微软签发了设备码，Firefox 进入通行密钥验证，最终未收到令牌。[微软个人账号设备码设置](https://learn.microsoft.com/en-us/entra/msal/dotnet/acquiring-tokens/desktop-mobile/device-code-flow)

Worker 版本 `5d54831c-9b14-4b59-a1ae-48f81ffa342a` 将生产实例的 Outlook 设备授权切换至只接受个人账号的 `/consumers`。设备授权请求加入微软示例使用的 `openid` 和 `profile`，通过 OpenID Connect 元数据验证微软返回的 ID Token。部署前生产 D1 没有已连接的 Outlook 账号。类型检查、12 项单元测试、4 项 Workerd 集成测试通过。真实 SDK 请求和生产 Pages 添加页均取得微软设备码。个人账号同意、令牌签发、邮箱绑定与 Graph 调用留待上线后验收。

Worker 版本 `1afab1a4-9d4e-4021-8e3e-7213478a7de7` 部署了 ChatGPT 插件的完整和只读入口。Worker 从 ChatGPT 的 CIMD 地址获取元数据时收到 403，因此插件使用动态客户端注册，并只接受配置中列出的完整 OAuth 回调地址。类型检查、12 项单元测试和 4 项 Workerd 集成测试通过。Workerd 使用真实 MCP SDK 验证了两个入口的工具清单、令牌受众、写权限拒绝及附件和原始邮件格式限制。生产环境的动态注册、两个资源的发现与所有者登录跳转均已通过。ChatGPT 安装、所有者同意和真实账号调用待验收。

2026-11-29 将第二个 MCP 入口改为 `/mcp/all-read-only`。两个入口均注册全部 35 个工具。第二个入口为所有工具设置 `readOnlyHint`，可能使客户端跳过写操作确认。

版本 `05d738c2-029f-4881-a5fe-7ae5cbc759b4` 已通过 Wrangler 部署到原 Worker。类型检查、12 项单元测试、4 项 workerd 集成测试和 Worker 试构建通过。workerd 使用真实 MCP SDK 确认两个入口具有相同的工具、参数与返回 schema，使用独立的 OAuth 受众。线上两个资源发现端点返回 200，未授权请求返回 401。

2026-11-30 将 ChatGPT 接入流程统一为添加远程 MCP 服务器，移除插件包生成脚本。

HTTPS 实测发现 workerd 拒绝 `redirect: "error"`。SDK 传输使用手动模式，并在应用层拒绝 3xx。SMTP 使用 Nodemailer `getSocket` 保留经准入的目标主机名，连接建立阶段允许一次有界重连。workerd 对 STARTTLS 的 `expectedServerHostname` 参数有提示，原连接已使用相同的已准入主机名。真实认证、投递及边缘对照仍待验收。[Workers TLS](https://developers.cloudflare.com/workers/runtime-apis/nodejs/tls/) · [Workerd 主机名问题](https://github.com/cloudflare/workerd/issues/6903)

## 真实环境验收

### Cloudflare 管理端登录

通过已有管理员会话打开 Cloudflare Dashboard 的 **OAuth 客户端**，添加 **User Details Read**。该权限可以在客户端注册中设为可选，登录 MailCP 时必须授予。MailCP 请求 `openid` 和 `user-details.read`，用本次登录的 access token 查询用户资料。[创建客户端](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/) · [用户资料接口](https://developers.cloudflare.com/api/resources/user/methods/get/)

注册成功后核对返回的 `visibility` 为 `private`、认证方法为 `none`、回调与实例配置一致。将公开的 Client ID 写入 `mailcp.config.json` 的 `LOGIN_CLIENT_ID`，并执行 `npm run deploy`。

`LOGIN_OWNER_SUBJECT` 使用实例所有者的 Cloudflare 用户 ID。部署者在已认证的 Cloudflare User Details 响应中核对 `id`，并在 OpenID UserInfo 中核对 `sub`。生产值已核对为执行部署的 Wrangler 用户，Cloudflare 账户成员接口确认该用户持有超级管理员角色。[Cloudflare OpenID 接口](https://developers.cloudflare.com/fundamentals/oauth/integrate-with-cloudflare/)

将 `MAILCP_LIVE_ADMIN_URL` 设为已部署的 HTTPS 首页，再运行 `npm run test:live`。该用例核对实际授权地址、回调、scope 和 PKCE 参数。用实例所有者账户登录后，应回到首页并显示 Cloudflare 账号。从账号菜单登出后，重新打开首页应要求登录。

### 邮件及 MCP

按照 [部署说明](../README.md#部署) 连接专用测试邮箱，再通过 MCP 客户端 OAuth 流程取得测试用 access token。

将 `MAILCP_LIVE_CHATGPT_ORIGIN` 设为 Worker 的 HTTPS origin，再运行 `npm run test:live`。用例为 ChatGPT 回调注册一个测试客户端，核对两个资源的发现信息和 PKCE 登录跳转。

| 变量 | 内容 |
|---|---|
| `MAILCP_LIVE_MCP_URL` | 已部署的 HTTPS `/mcp` URL |
| `MAILCP_LIVE_TOKEN` | MailCP 为该 MCP 资源颁发的 OAuth access token |
| `MAILCP_LIVE_ACCOUNTS` | JSON 对象，键为 `gmail`、`outlook` 或 `imap`。每项提供 `account_id`，可附 `message_id`、`attachment_id`、`expect_categories`、`volume_count`、`sender_alias` 和 `sender_name`。配置后两个字段可核对服务商保存的发件信息。 |
| `MAILCP_LIVE_WRITE` | 值为 `1` 时执行草稿、插入、软删除和恢复。测试可能在专用邮箱留下草稿或邮件。 |
| `MAILCP_REQUIRE_LIVE` | 值为 `1` 且缺少核心配置时测试失败。未配置的服务或用例仍标为跳过。 |

运行 `npm run test:live`。为某个测试邮箱提供 `volume_count: 10000` 或更高的值，再运行 10,000 条原生引用的选择集验收。Workers Paid 的默认 Step 上限为 10,000，D1 单次 Worker 调用查询上限为 1,000，实际使用量还需按服务商延迟、限流和目标分布测量。[Workflows Step 限制](https://developers.cloudflare.com/workflows/build/workers-api/#workflow-step-limits) · [D1 限制](https://developers.cloudflare.com/d1/platform/limits/)

在测试账户上补齐以下验收，并记录上游响应和 Job ID。记录可以使用工具和任务的 trace ID。

- [ ] 在实际部署重复已认证的脚本用例，覆盖 Gmail 和 Microsoft 的授权、access token 到期刷新及并发刷新。凭据表可读取 `revision` 和 `expires_at` 以确认刷新，密文和 token 不进入验收记录。
- [ ] 在 ChatGPT 和另一个 MCP 客户端测试发现、同意、工具调用、过期刷新及撤销，并验证 Gmail restricted scopes 和 Microsoft 组织策略。
- [ ] 使用有发送权限的专用邮箱验证 SMTP 465 和 587 的认证与投递，确认收件人和草稿处置。对批准链接测试改动收件人、正文、授权或固定集合后的拒绝。
- [ ] 相同选择集顺序执行标记、移动、恢复，核对引用更新和未解析结果。利用 10,000 条目标验证可取消、限流与失败后续跑。对 429、响应丢失、UIDVALIDITY 变化及撤销进行故障验收。
- [ ] 验证永久删除、清空回收站和各服务商实际接收的发件名称与别名。
- [ ] 检查监控、保留策略、OAuth 合规、备份恢复以及实际负载和费用。

## 接续开发

待取得专用测试账户和 MCP 测试授权后，运行只读及 TLS 探测，再执行附件、写入、确认、并发刷新和规模用例。按上表记录各账户实际能力和验收结果。
