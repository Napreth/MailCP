# MailCP

MailCP 是一个可自托管的远程 MCP 邮件服务。连接 Gmail、Outlook 或 IMAP/SMTP 后，可以在 ChatGPT 等 MCP 客户端里跨邮箱搜索、整理和收发邮件。邮箱所有者在管理页为每个客户端设置可访问的账号、目录、发件范围和审批规则。

## 连接 MCP 客户端

1. 登录 MailCP 管理页，点击 **添加账号**，配置邮箱连接并选择账号权限。
2. 在 ChatGPT 添加自定义远程 MCP 服务器。URL 填写实例的 `PUBLIC_ORIGIN/mcp`，身份验证选择 OAuth 和动态客户端注册（DCR）。
3. 打开 MailCP 授权页，选择允许客户端访问的邮箱和权限。勾选 **所有账号** 会包含以后添加的邮箱。访问权限可在管理页按客户端调整或撤销。

使用 DCR 时，在实例配置中启用 `ALLOW_DYNAMIC_CLIENTS`，并把客户端提供的完整 OAuth 回调地址加入 `MCP_REDIRECT_URIS`。 [ChatGPT 自定义 MCP 服务器](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

## 邮件与权限

- 用 `message_create` 的 `insert` 操作把邮件写入 Gmail 或 IMAP 邮箱。`account_id` 和 `destination` 决定存放位置，`from`、`to`、`cc`、`bcc` 只设置邮件头，不会触发投递。使用结构化参数时，省略 `from` 会使用 `AI Assistant <assistant@ai.invalid>`，省略 `to` 会使用目标邮箱，传入 `to: []` 可留空。
- 用 `message_update.content` 修改草稿的主题、正文、发件人、收件人、抄送、密送和附件。修改 Gmail 或 IMAP 已收邮件时，需指定邮件 ID 和 `replace_received: true`，并授权读取、修改、写入和移动。「修改邮件」默认仅限草稿箱，需将目标目录加入授权范围。MailCP 在原目录保存新邮件，确认新 ID 和原件状态后将原件移到回收站。后续操作请使用新 ID。Outlook Graph 只支持编辑草稿内容。
- 新建、回复、转发和发送已有草稿时，可以指定发件名称和收件人。实际发送的 `from.address` 必须属于该账号或其已配置的别名。用 `message_send.content` 可在发送时覆盖草稿的主题、正文和上述地址字段，未指定的字段及附件沿用草稿。账号和客户端的收件人白名单与审批规则仍然生效。
- IMAP/SMTP 账号发送邮件后，MailCP 会在「已发送」中查找服务商保存的副本。找到有效副本时直接复用，保留其已读或未读状态。未找到或无法搜索时，MailCP 会尝试追加一份标为已读的副本。若返回 `SENT_COPY_UNCONFIRMED`，SMTP 已接受邮件，但副本未能确认。请先检查邮箱，避免重复发送。从已有草稿发送时，副本未确认会保留草稿。
- `message_list` 可按目录、发件人和时间筛选邮件。多个账号或目录按来源依次返回，IMAP 在每个目录内按 UID 降序排列。`message_search` 搜索主题和正文，默认覆盖所有获准读取的账号和目录。例如，`{"query":"发票","filter":{"folder_roles":["inbox"]}}` 会搜索各账号的收件箱。
- 账号权限限制所有客户端。客户端选择 **使用全局设置** 时，实际权限取账号权限和客户端全局权限的交集。读、写、修改、移动等操作可按目录限定。发件白名单支持精确邮箱和域名，也可按发件别名配置。
- 添加账号时默认只开启基础访问和邮件读取。发件、永久删除等操作是否需要确认，以账号和客户端保存的权限设置为准。批准后任务自动执行。待审批任务最多等待 7 天。Outlook 转发并直接发送时，审批还须在 MIME 快照到期前至少 5 分钟完成。
- 批量操作可能分段生成预览。收到 `accepted` 后，用 `job_get` 查看进度、审批链接和最终结果。`dry_run` 只做预演，不修改邮箱。
- 普通附件和原始邮件导出自写入起保留 24 小时，任务文件最长保留 7 天。下载链接在文件留存期内有效，需要所有者登录并通过当前读取权限检查。

## 原始邮件与文件引用

需要 HTML 源码时，使用 `message_get` 的 `format: "html"` 读取清理后的 HTML。需要查看全部邮件头、原始样式、MIME 分段或附件字节时，使用 `format: "mime"`。按游标拼接同一封邮件各页的 `mime.content`，再根据 `mime.encoding` 按 UTF-8 或 Base64 解码。单封最多 10 MiB。默认每页最多返回 120,000 个字符，整个响应仍受 128 KiB 限制。每次翻页都会重读原件并检查版本。原有 `format: "raw"` 仍返回需要所有者登录的下载链接。

只改主题、地址等字段时，直接提交 `message_update.content` 中要改的字段。Gmail 和 IMAP 会沿用原有 MIME 正文字节。需要完全控制邮件结构时，在 `message_create.items[]` 或 `message_update.content` 中传 `mime`，与结构化邮件头和正文二选一。以下示例保存一封带自定义头的草稿。

```json
{
  "items": [{
    "account_id": "<账号 UUID>",
    "action": "draft",
    "mime": { "content": "From: team@example.org\r\nTo: reader@example.org\r\nSubject: Example\r\nX-Project: Atlas\r\n\r\nHello" }
  }]
}
```

也可传 `mime: { "encoding": "base64", "content": "..." }`。MCP 请求体上限为 700,000 字节。大文件可由支持二进制上传的客户端发送到当前 MCP 地址下的 `/files?account_id=<账号 UUID>&name=<文件名>`，使用同一 OAuth 令牌、`POST`、文件的 `Content-Type` 和原始字节。此功能需要私有 `TEMP` 存储桶，每个文件最多 10 MiB。返回的 `file_id` 仅限同一授权和邮箱，24 小时到期，等待审批不会延长有效期。

| 文件来源 | 使用方式 |
|---|---|
| 已上传的完整 .eml | `"mime": { "file_id": "<上传 ID>" }` |
| 已上传的附件 | `"attachments": [{ "source": "upload", "file_id": "<上传 ID>" }]` |
| 同一邮箱的附件 | `"attachments": [{ "source": "existing", "message_id": "...", "attachment_id": "..." }]`，需要来源邮件读取权限 |

审批页会在引用文件名旁显示 SHA-256 摘要的前 16 位。若执行时重新读取的文件与审批记录不符，任务会在写入前停止。Outlook 直接转发使用审批时固定的邮件副本。

使用完整 MIME 时，省略附件参数会保留其中的全部部件。非空附件列表会追加文件，空数组会被拒绝。结构化编辑中，省略附件参数会保留原附件，传入列表会替换附件，传入空数组会清空附件。下载链接、第三方文件 ID、本地路径和任意 URL 都不能直接作为文件引用。仅支持标准 MCP 工具调用的客户端仍能使用内联 MIME 和邮箱附件。

三种后端都支持新建 MIME 草稿和发送完整 MIME，适用原有审批、发件地址和收件范围检查。Outlook 不支持直接插入或整封替换已有邮件，草稿可按字段编辑。回复和转发沿用结构化参数。服务商可能重写邮件头或重新编码，详见[处理规则与限制](docs/ARCHITECTURE.md#54-邮件创建回复转发与修改)。

## 本地运行

需要 Node.js 24 或更新版本。在项目根目录安装依赖、复制实例配置并用 [schema.sql](schema.sql) 初始化本地 D1。

```sh
npm ci
cp mailcp.config.example.json mailcp.config.json
npm run db:local
```

本地登录需要填写 `SIGNING_KEY`、`DATA_KEYS`、`LOGIN_CLIENT_ID` 和 `LOGIN_OWNER_SUBJECT`，并在 Cloudflare OAuth 客户端登记 `http://localhost:8787/auth/login/callback`。测试 Gmail 或 Outlook 的 Web 授权时，在对应服务商登记 `http://localhost:8787/auth/provider/callback`。

```sh
npm run dev
```

打开 `http://localhost:8787/` 访问管理页。MCP 地址为 `http://localhost:8787/mcp`。

## 部署

Cloudflare Pages 提供静态管理页和 OAuth 同意页。Worker 提供 MCP、OAuth API 和邮件操作，使用 D1、KV 和 Workflows，临时下载使用私有 R2。部署命令从 `mailcp.config.json` 生成实例配置，OAuth Client Secret 和加密密钥经 Wrangler 上传为 Worker Secrets。批量任务通过多个短 Workflow 实例续跑，使用同一个任务 ID。免费版的单步 CPU 和每日配额仍适用。 [实例配置示例](mailcp.config.example.json) · [真实环境验收](docs/IMPLEMENTATION.md#真实环境验收) · [Workflows 限制](https://developers.cloudflare.com/workflows/reference/limits/)

免费部署可以省略 `WORKFLOW_SUBREQUEST_BUDGET` 或设为 `50`。Workers Paid 可以在 `mailcp.config.json` 中设置更高的整数，例如 `500`，让单个 Workflow 实例在预算内处理更多查询页或写入步骤。超过 `10000` 时，部署脚本会同时设置 Wrangler 的子请求上限。该设置控制 MailCP 的分段预算，每日额度和邮件服务商的限流仍按各自规则执行。 [Cloudflare Workflows 子请求限制](https://developers.cloudflare.com/workflows/reference/limits/#increasing-workflow-subrequest-limits)

同步写入预检另用 50 次 D1 调用作为保守阈值，调整 Workflow 预算不会改变它。[Cloudflare D1 查询限制](https://developers.cloudflare.com/d1/platform/limits/)

1. 为新实例创建 D1 和 KV。需要文件上传、附件下载、原始邮件导出或审批后直接发送 Outlook 转发邮件时，创建私有 R2 存储桶。

   ```sh
   npx wrangler d1 create mailcp
   npx wrangler kv namespace create mailcp-oauth
   npx wrangler r2 bucket create mailcp-temporary
   ```

2. 在 `mailcp.config.json` 填写 Cloudflare 账户 ID、D1 ID 和 OAuth KV ID。设置 `PUBLIC_ORIGIN` 为 Worker 的 HTTPS origin，`ADMIN_ORIGIN` 为 Pages 的 HTTPS origin。使用 R2 时填写 MailCP 的私有临时桶，分别给 `mailcp-downloads/` 和 `mailcp-job-downloads/` 设置 1 天和 7 天的过期规则。
3. 首次部署为签名和加密分别生成一个随机的 32 字节无填充 Base64URL 密钥。将签名密钥填入 `SIGNING_KEY`，加密密钥填入 `DATA_KEYS["1"]`，并使用 `DATA_KEY_VERSION` 为 `"1"`。已有实例应沿用原密钥及版本，文件中留空的密钥由 Wrangler 从现有 Worker 继承。
   - Gmail 启用 Gmail API，注册 **Web** OAuth 客户端，回调填写 `ADMIN_ORIGIN/auth/provider/callback`。将 Client ID 和 Client Secret 填入实例配置。[Google Web OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)
   - Outlook 在 Microsoft Entra 注册应用。选择支持个人 Microsoft 账号的账户类型，打开 **Allow public client flows**，在 **移动和桌面应用程序** 下登记 `https://login.microsoftonline.com/common/oauth2/nativeclient`。填写 `MICROSOFT_CLIENT_ID`，保留 `MICROSOFT_AUTH_MODE` 为 `"device"`，将 `MICROSOFT_CLIENT_SECRET` 留空。`MICROSOFT_TENANT` 设为 `"consumers"` 时只接受个人 Microsoft 账号，设为 `"common"` 时也接受工作或学校账号。已有的 Outlook Web 客户端可使用 `"web"` 模式、Client Secret 和上面的 Web 回调。[微软设备码设置](https://learn.microsoft.com/en-us/entra/msal/dotnet/acquiring-tokens/desktop-mobile/device-code-flow)
4. 在 Cloudflare Dashboard 的 **OAuth 客户端**注册私有客户端，选择 **Code**、**ID Token**、**Authorization Code** 和 **None (PKCE)**。添加 **User Details Read**，精确注册回调 `ADMIN_ORIGIN/auth/login/callback`。将公开的 Client ID 设置为 `LOGIN_CLIENT_ID`，将实例所有者经 Cloudflare 验证的用户 ID 设置为 `LOGIN_OWNER_SUBJECT`。[注册与验收步骤](docs/IMPLEMENTATION.md#cloudflare-管理端登录)
5. 选择 MCP 客户端注册方式。DCR 使用 `ALLOW_DYNAMIC_CLIENTS` 和 `MCP_REDIRECT_URIS` 中的完整回调地址。支持 Client ID Metadata Documents 的客户端使用 `ALLOW_CLIENT_METADATA`。MCP 浏览器来源也在同一文件配置。
6. 用 Wrangler 登录 Cloudflare，在目标账户创建与 `PAGES_PROJECT_NAME` 和 `PAGES_BRANCH` 对应的 Pages 项目。首次部署时用 `db:remote` 初始化新建的 D1 数据库，再部署 Worker 和 Pages。Wrangler 4.169 首次创建时用 `wrangler pages project create <项目名> --production-branch <分支名> --force` 选择 `pages.dev` 直传。

   ```sh
   npm run db:remote
   npm run deploy
   npm run deploy:pages
   ```

部署完成后，打开 `ADMIN_ORIGIN/`，用配置的 Cloudflare 所有者账户登录。IMAP/SMTP 使用公网域名，加密方式和端口可独立配置。

### 升级已有实例

如果 `mailcp.config.json` 中还有 `SEND_CONFIRMATION` 或 `GOOGLE_ALLOW_PURGE`，请在升级前移除。新版按账号和客户端保存的权限控制发送确认和永久删除。升级时请在管理页核对这两项权限。

从存在 IMAP 默认筛选问题的版本升级时，旧查询可能漏掉已读、星标、草稿或已回复的邮件。切换前请暂停这类查询的批量提交，取消仍在等待或执行的相关任务，核对已执行和结果未知的项目，确认旧 Worker 不再处理这些任务。新版会拒绝旧 IMAP 列表和搜索游标，以及含 IMAP 来源的旧查询选择集。遇到 `CURSOR_EXPIRED` 时从首页重新查询或新建选择集。对已有写入的任务，先核对剩余目标，避免重做已完成的操作。按显式邮件 ID 创建的选择集和仅涉及 Gmail、Outlook 的查询不受此次变更影响。

失效的 IMAP 查询任务仍可用 `job_cancel` 取消。对仍在等待审批的此类任务，`job_get` 和按原幂等键重提会返回重建提示。若升级前已删除选择集且任务也已失去来源记录，请勿将旧审批页当作完整查询结果。详见[选择集升级说明](docs/ARCHITECTURE.md#72-selection固定集合)。

其他旧格式任务可在发布前用旧版完成，也可以取消后核对已执行的结果。切换时保留原幂等键，同一个请求重试会返回已有任务。同一键的旧记录若保存了不同请求，冲突检查会持续到两条记录的有效期都结束。

先执行 `npm run db:remote`，再发布同一版本的 Worker 和 Pages。已有 `mail_page_history` 表的实例也要执行此步骤，补齐长查询使用的 `mail_page_paths`、`mail_page_members` 和清理触发器。准备阶段允许两版 Worker 同时登记附件，并为新版登记的附件填写旧版下载所需的授权修订号。

```sh
npm run db:remote
npm run deploy
npm run deploy:pages
```

准备脚本会根据已完成的读取审批记录补正可核实的附件修订号。切换期间完成的读取审批也会自动补正。回退前，早期准备脚本期间生成、且被错误登记为修订号 `1` 的普通下载链接需用新版 Worker 重新生成，才能在旧版下载。

切换后，检查以下三项。

- **SMTP 发件**。缺少 `smtpVersion` 的账号需要重新验证 SMTP。打开账号的「服务器设置」，核对发信服务器和认证方式，按需重新输入凭据并保存。验证通过前，发件能力不可用，IMAP 收信不受影响。
- **选择集**。用 `selection_create` 重新创建旧格式选择集。按查询重新选取时，先用 `selection_get` 核对邮件范围，再把新的 `selection_id` 用于批量操作。
- **分段读取**。升级后请重新开始尚未读完的邮件列表和搜索（包括多目录查询和 Gmail 会话），以及标签列表、Gmail 和 IMAP 目录列表。邮件列表和搜索的续页游标必须包含页码。正文续读和同一封邮件内的附件列表也可能遇到旧游标失效。遇到 `CURSOR_EXPIRED` 时，去掉 `cursor` 重新请求。正文续读返回 `CONFLICT` 时，从头读取该封邮件，避免拼接两个版本的正文。

确认新版已接管流量且旧版请求和 Workflow 已结束后，执行 `npm run db:remote -- --finalize`。这一步移除旧审批表、附件表和客户端授权表的旧列，保留有存储时间的转发快照，以及同时有存储时间和源邮件引用的下载记录。 [Workers 版本与部署](https://developers.cloudflare.com/workers/versions-and-deployments/)

收尾命令会按升级时收集的 D1 登记删除 R2 中以裸 UUID 为键的旧对象。删除失败的记录会保留，重跑 `npm run db:remote -- --finalize` 即可继续清理。已丢失登记的对象需要凭原有清单核对。

## 测试

```sh
npm run check
npm run build
npm run build:pages
npm run test:runtime
npm run test:sdk
```

`test:runtime` 使用本地 workerd 验证 MCP 授权、批量任务和管理端登录。`test:live` 使用真实部署和授权邮箱。执行前请按验收文档配置测试账号和环境变量。修改 Workers 运行时绑定后，用 `npm run types` 重新生成类型。

## 参考

- [架构、MCP 工具和后端能力](docs/ARCHITECTURE.md)
- [部署验证和真实环境测试](docs/IMPLEMENTATION.md#真实环境验收)

## 许可证

MailCP 使用 MIT 许可证。 [LICENSE](LICENSE)
