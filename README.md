# MailCP

MailCP 是一个可自托管的远程 MCP 邮件服务。连接 Gmail、Outlook 或 IMAP/SMTP 后，可以在 ChatGPT 等 MCP 客户端里跨邮箱搜索、整理和收发邮件。邮箱所有者在管理页为每个客户端设置可访问的账号、目录、发件范围和审批规则。

## 连接 MCP 客户端

1. 登录 MailCP 管理页，点击 **添加账号**，配置邮箱连接并选择账号权限。
2. 在 ChatGPT 添加自定义远程 MCP 服务器。URL 填写实例的 `PUBLIC_ORIGIN/mcp`，身份验证选择 OAuth 和动态客户端注册（DCR）。
3. 打开 MailCP 授权页，选择允许客户端访问的邮箱和权限。勾选 **所有账号** 会包含以后添加的邮箱。访问权限可在管理页按客户端调整或撤销。

使用 DCR 时，在实例配置中启用 `ALLOW_DYNAMIC_CLIENTS`，并把客户端提供的完整 OAuth 回调地址加入 `MCP_REDIRECT_URIS`。 [ChatGPT 自定义 MCP 服务器](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

## 邮件与权限

- `message_list` 按时间列出邮件，可按目录、发件人和时间筛选。`message_search` 搜索主题和正文，默认覆盖所有获准读取的账号和目录。例如，`{"query":"发票","filter":{"folder_roles":["inbox"]}}` 会搜索各账号的收件箱。
- 账号权限限制所有客户端。客户端选择 **使用全局设置** 时，实际权限取账号权限和客户端全局权限的交集。读、写、修改、移动等操作可按目录限定。发件白名单支持精确邮箱和域名，也可按发件别名配置。
- 默认允许账号支持的操作，修改邮件内容仅限草稿箱，发件和永久删除需要确认。批准后任务自动执行。待审批任务保留 7 天，客户端通过 `job_get` 查看进度和结果。
- 普通附件和原始邮件导出自写入起保留 24 小时，任务文件最长保留 7 天。下载链接在文件留存期内有效，需要所有者登录并通过当前读取权限检查。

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

Cloudflare Pages 提供静态管理页和 OAuth 同意页。Worker 提供 MCP、OAuth API 和邮件操作，使用 D1、KV 和 Workflows，临时下载使用私有 R2。部署命令从 `mailcp.config.json` 生成实例配置，OAuth Client Secret 和加密密钥经 Wrangler 上传为 Worker Secrets。批量及长时间任务应使用 Workers Paid。 [实例配置示例](mailcp.config.example.json) · [真实环境验收](docs/IMPLEMENTATION.md#真实环境验收)

1. 为新实例创建 D1 和 KV。需要附件下载或原始邮件导出时，创建私有 R2 存储桶。

   ```sh
   npx wrangler d1 create mailcp
   npx wrangler kv namespace create mailcp-oauth
   npx wrangler r2 bucket create mailcp-temporary
   ```

2. 在 `mailcp.config.json` 填写 Cloudflare 账户 ID、D1 ID 和 OAuth KV ID。设置 `PUBLIC_ORIGIN` 为 Worker 的 HTTPS origin，`ADMIN_ORIGIN` 为 Pages 的 HTTPS origin。使用 R2 时填写 MailCP 的私有临时桶，分别给 `mailcp-downloads/` 和 `mailcp-job-downloads/` 设置 1 天和 7 天的过期规则。留空会停用相关下载和导出。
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
