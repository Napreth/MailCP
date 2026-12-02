# MailCP 架构设计文档

> 版本：v0.4 · 实现基线  
> 日期：2026-11-28  
> 技术栈：TypeScript / Cloudflare Workers / MCP / OAuth 2.1  
> 状态：本地 Workerd 已验证 OAuth 与 MCP 互操作，真实账户及边缘部署验收见 [实施记录](IMPLEMENTATION.md)。项目名称：MailCP（邮件 MCP Server）。

## 1. 项目目标

构建运行于 Cloudflare Workers 的通用邮件 MCP Server，使 ChatGPT 和其他兼容 MCP 的 AI 客户端能够访问用户授权的 Gmail、Outlook / Microsoft 365 和标准 IMAP/SMTP 邮箱，实现邮件查询、阅读、撰写、发送、文件夹管理、标签与类别管理、批量整理及回收站管理。同时允许 AI 直接向邮箱写入未读消息，利用现有邮件客户端完成消息同步和展示。

### 1.1 设计原则

- **纯云原生**：不部署 VPS、容器、Redis、独立邮件代理或邮件服务器。
- **独立组库**：直接使用成熟协议库与服务商官方 SDK，不引入 MailTs 等二次统一邮件客户端，不手写 IMAP、SMTP、MIME、OAuth 或服务商 HTTP API 客户端。
- **最小胶水层**：项目仅维护 MCP 工具、统一数据模型、能力映射、业务流程、账户与授权、批量执行和错误处理。
- **邮件服务商为事实源**：不预同步整箱邮件、不建立本地镜像和全文索引；搜索与分页尽可能下推至服务商。
- **统一对象而非统一假象**：统一邮件、文件夹、标签等访问方式，但不强行模拟不存在的服务商功能。
- **面向 Agent 的有界访问**：任何列表、正文、附件及批量结果都受输出预算限制。大量工作在服务端执行，不消耗 Agent 上下文来搬运 ID。
- **最小权限与显式副作用**：读取、撰写、插入、发送、软删除、永久删除分别授权；邮件内容始终是不可信数据。

### 1.2 非目标

不实现完整 Web 邮件客户端、不提供自有邮箱地址或 MX 投递服务、不自建邮件搜索引擎、不实现通用语义检索、不保证各服务商功能完全一致。管理页提供身份验证、邮箱绑定和客户端授权管理。

## 2. 总体架构

```mermaid
flowchart TD
    C[ChatGPT / 其他 MCP Client] -->|Streamable HTTP + OAuth| M[MCP 资源 /mcp]
    C -->|授权码 + PKCE| F[Cloudflare Pages]
    U[用户浏览器] --> F
    F -->|服务绑定| A
    SSO[Cloudflare Dashboard OAuth] <-->|授权码 + PKCE| A
    subgraph W[MailCP Worker]
      A[OAuth 授权与管理页]
      M -->|令牌和授权检查| A
      M --> P[工具注册 / 参数校验 / 权限与能力检查]
    end
    P --> B[邮件业务层: 查询 / 分页 / 对象转换 / 操作分发]
    B --> G[Gmail SDK]
    B --> O[Microsoft Graph SDK]
    B --> I[ImapFlow]
    B --> S[Nodemailer]
    B --> J[批量任务 / Workflows]
    J --> B
    G --> GM[Gmail]
    O --> OM[Outlook 邮件 / Microsoft 365]
    I --> IM[IMAP Server]
    S --> SM[SMTP Submission Server]
    A --> K[OAuth KV / 库要求的授权存储]
    A --> D[D1: 账户 / 授权 / 凭据密文]
    M --> D
    J --> D
    B --> R[R2: 附件下载和原始邮件导出]
    B -->|原子凭据租约| D
```

`ADMIN_ORIGIN` 对应一个 Pages 项目，通过静态资源提供管理页、`/oauth` 同意页和浏览器回调。客户端渲染使用同源 `/api/admin/*` 返回的数据，Pages Function 通过服务绑定转发这些 API 请求，管理会话 Cookie 限定在 Pages 域名。Worker 的 `PUBLIC_ORIGIN` 提供 MCP 资源、`/api/oauth/*` 和 `/.well-known/*`。授权服务器与资源服务器使用 Workers OAuth Provider v1，邮件适配器由 MCP 工具和 Workflow 共用。[Pages 静态页面](https://developers.cloudflare.com/pages/configuration/serving-pages/#single-page-application-spa-rendering) · [Pages 服务绑定](https://developers.cloudflare.com/pages/functions/bindings/#service-bindings)

### 2.1 依赖选型

| 模块 | 依赖 / 服务 | 职责 |
|---|---|---|
| HTTP 路由 | `hono` | 管理页面、OAuth 回调、附件受控入口 |
| MCP | `@modelcontextprotocol/server` | SDK 2.x 的工具注册、JSON-RPC、Web Standard HTTP |
| MCP 授权 | `@cloudflare/workers-oauth-provider` | 授权码、PKCE、发现、令牌发放及验证 |
| 上游 OAuth | `openid-client` | Cloudflare 管理端登录、Google 和 Microsoft 账户授权及刷新 |
| Gmail | `@googleapis/gmail` | Gmail 官方 API 客户端 |
| Outlook 邮件 | `@microsoft/microsoft-graph-client` | Microsoft Graph 邮件 API |
| IMAP | `imapflow` | 搜索、抓取、目录、标记、复制、移动、APPEND |
| SMTP 与 MIME 构造 | `nodemailer` | 邮件投递与 Stream Transport 生成 MIME |
| MIME 解析 | `postal-mime` | 解析原始 RFC 822/MIME 邮件 |
| 类型校验 | `zod`（建议） | MCP schema、输入与配置校验 |
| 凭据加密 | Web Crypto API | AES-GCM、密钥派生与签名 |
| 持久化与任务 | D1 / KV / Workflows | 元数据、授权状态、任务执行 |

Nodemailer 与 PostalMime 分别负责构造/投递和解析，无需再引入 MIMEText 或另一套 SMTP 客户端。若 SDK 的认证传输需要额外官方依赖，允许引入，但不能并行维护两个同功能实现。以上为拟选依赖，不表示所有版本均已通过 Workers 运行验收；固定版本与兼容性结果应在首阶段 PoC 中记录。

### 2.2 Workers 运行约束

- Wrangler 配置采用 `compatibility_date = 2026-11-27`，与锁定版本附带的 workerd 一致。自 2026-08-04 起 Node.js 兼容能力默认启用。[1]
- `node:net` 和 `node:tls` 的客户端功能已经可用，但导入成功不代表库实际调用的全部 API 可用。必须验证 STARTTLS 升级、TLS 证书校验、DNS、流、Buffer 与 OAuth 刷新。[1][2]
- IMAP/SMTP 的 TLS 默认端口分别为 993/465，STARTTLS 默认端口为 143/587。账号可以为任一加密方式指定自定义端口。Worker 拒绝连接 TCP 25。
- Socket 在请求、任务步骤或受控对象的有效执行上下文中创建并关闭；不在 Worker 全局范围跨请求共享连接。[2]
- Gmail/Graph 采用 HTTPS，Workers 使用 `redirect: "manual"` 并拒绝上游重定向。ImapFlow 使用官方 `createSocketsTransport`。SMTP 通过 Nodemailer 的 `getSocket` 使用受信主机名建立连接，Worker 保留原主机名用于 TLS 和 STARTTLS。Socket 的生命周期限于调用或任务步骤。
- 依赖版本、Bundle 大小、CPU、内存、子请求、D1 操作及 Workflows 配额纳入部署验收。不要假定免费套餐可处理任意规模任务。

## 3. 项目模块与代码布局

```text
src/
  auth/                  # MCP OAuth 资源鉴权、用户会话、授权页
  admin/                 # 邮箱绑定、解绑和客户端授权管理
  mcp/                   # Transport、工具注册、JSON Schema
    tools/
      account.ts
      message.ts
      folder.ts
      tag.ts
      trash.ts
      attachment.ts
      selection.ts
      job.ts
  domain/                # 统一对象、过滤器、能力声明、错误
  services/              # 查询、内容预算、撰写、批量及授权策略
  providers/
    gmail.ts             # 官方 Gmail SDK 调用与模型映射
    outlook.ts           # 官方 Graph SDK 邮件调用与模型映射
    imap.ts              # ImapFlow 调用与模型映射
    smtp.ts              # Nodemailer 投递及 MIME 构造
  credentials/           # OAuth token / 应用密码、加密和刷新
  storage/               # D1 / OAuth 存储 / R2 / cursor
  workflows/             # 选择集构建、批量任务分片、协调
  security/              # URL/主机约束、确认、审计、限流
  entrypoints/           # MailCP Worker 与 Workflow 导出
schema.sql
tests/
  unit/
  integration/
  e2e/
  fixtures/
```

依赖方向：`mcp → services → domain/provider contracts → providers`。业务层只依赖统一契约；服务商模块不依赖 MCP、管理页面或用户会话。Provider 接口是项目内部薄适配层，不提供另一套公开邮件客户端 SDK。

## 4. 统一数据模型

### 4.1 Account 与 Capability

```ts
type ProviderKind = 'gmail' | 'outlook' | 'imap';
type SupportLevel = 'native' | 'mapped' | 'unsupported' | 'experimental';
interface Account {
  id: string;
  provider: ProviderKind;
  address: string;
  display_name?: string;
  status: 'active' | 'reauth_required' | 'disabled' | 'error';
  capabilities: Record<string, SupportLevel>;
  services: 'mail'[];
}
```

管理页位于 `/`。添加账号时先填写邮箱地址。Gmail 和 Outlook Web 授权将地址作为 `login_hint`，以服务商返回的身份绑定邮箱。Outlook 设备码授权在取得令牌后核对所填地址。IMAP/SMTP 在下一步填写服务器和凭据。绑定后可以编辑账号的显示名称、发件名称、别名及权限。客户端列表按 OAuth 客户端合并授权，展开查看各账号的有效权限。撤销客户端会结束该客户端在当前实例上的所有授权。

能力必须结合账户类型、实际 OAuth scope、邮箱服务端扩展、部署配置和当前权限计算。`mapped` 指有明确语义的转换；不能将无等价功能包装为成功。`experimental` 默认关闭。响应绝不含密码、OAuth token 或加密密钥。

### 4.2 Folder、Tag 与 Message

```ts
type FolderRole = 'inbox' | 'sent' | 'drafts' | 'archive' | 'junk'
  | 'trash' | 'starred' | 'unread' | 'all' | 'custom';
interface Folder {
  id: string;
  account_id: string;
  parent_id: string | null;
  name: string;
  path?: string;
  role: FolderRole;
  type: 'physical' | 'label' | 'virtual';
  total_count?: number;
  unread_count?: number;
  capabilities: Record<string, SupportLevel>;
}
interface Tag {
  id: string;
  account_id: string;
  type: 'label' | 'category';
  name: string;
  color?: string;
  system: boolean;
  capabilities: Record<string, SupportLevel>;
}
interface Address { name?: string; address: string }
interface MessageBody { type: 'text' | 'html'; content: string }
interface Message {
  id: string;
  account_id: string;
  folder_ids: string[];
  label_ids?: string[];
  category_ids?: string[];
  subject: string;
  from?: Address;
  to: Address[];
  cc: Address[];
  bcc?: Address[];
  reply_to?: Address[];
  received_at?: string;
  sent_at?: string;
  modified_at?: string;
  is_read?: boolean;
  is_starred?: boolean;
  is_flagged?: boolean;
  is_draft: boolean;
  is_answered?: boolean;
  is_forwarded?: boolean;
  has_attachments?: boolean;
  importance?: 'low' | 'normal' | 'high';
  thread_id?: string;
  internet_message_id?: string;
  in_reply_to?: string;
  references?: string[];
  snippet?: string;
  body?: MessageBody;
  attachments?: Attachment[];
}
interface Attachment {
  id: string;
  message_id: string;
  name: string;
  mime_type: string;
  size?: number;
  inline: boolean;
  content_id?: string;
}
```

可选字段的缺失表示未知或后端不支持。草稿及部分服务商的邮件可能缺少 From。Gmail 的自定义标签可同时作为逻辑文件夹视图和 Tag，二者引用同一个原生对象。星标、未读和全部邮件是虚拟视图，不允许重命名、删除或写入这些视图。草稿是 `is_draft=true` 的普通邮件对象，草稿箱是具有 `drafts` 角色的文件夹。

### 4.3 对象标识

统一 ID 为带版本的不可直接信任的引用，包含账户及服务商定位信息；可采用签名编码或 D1 不透明映射，不必为所有邮件预建数据库记录。

- Gmail：使用账户与原生 message ID；草稿需保留 draft ID 和 message ID 的对应关系（更新后可能改变 message ID）。
- Graph：优先请求 `Prefer: IdType="ImmutableId"`；发送草稿、跨邮箱等情况仍需重新定位。[3]
- IMAP：使用账户、文件夹标识/路径、UIDVALIDITY、UID；绝不使用会随 EXPUNGE 变化的 sequence number 作为持久 ID。
- 移动、复制、发送、草稿替换返回原 ID 与新 ID 的映射；若服务端无法确认新 ID，显式返回 unresolved，而不是猜测。UIDVALIDITY 改变后旧引用必须失效。
- RFC Message-ID 用于关联和辅助对账，不能当作全局唯一主键。
- Thread、附件、Folder、Tag ID 同样绑定账户与对象类型；每次解析后重新检查用户授权。

## 5. MCP 工具接口

### 5.1 工具总览

命名统一使用 `对象_动作`。单条与批量复用同一个工具，不额外生成 `*_batch_*`。草稿、收件箱、已发送等使用普通邮件与文件夹接口；只有回收站的恢复与永久删除需要额外操作。下面的 scope 是最低应用层权限，实际调用还必须通过账户授权、后端 capability 和上游权限检查。

| 工具 | 主要输入 | 语义 | Scope |
|---|---|---|---|
| `account_list` | `cursor, limit` | 枚举已授权账户 | `account.read` |
| `account_get` | `account_id` | 账户详情、状态与能力 | `account.read` |
| `message_list` | `filter, sort, limit, cursor` | 按时间列出邮件，支持元数据与会话筛选 | `mail.read` |
| `message_search` | `query, filter, limit, cursor` | 跨授权账号搜索主题和正文，返回摘要 | `mail.read` |
| `message_get` | `message_ids, format, budget, cursor` | 批量查看指定邮件及正文分段 | `mail.read` |
| `message_create` | `items[]` | 创建草稿、发送新邮件、直接插入 | `mail.create` / `mail.send` / `mail.insert` |
| `message_update` | `selector, set, labels, categories, content, options` | 批量状态/分类修改，或编辑草稿 | `mail.modify` / `mail.draft.edit` |
| `message_send` | `message_ids, options` | 发送已存在草稿 | `mail.send` |
| `message_reply` | `items[], options` | 回复或回复全部，保存草稿或发送 | `mail.create` / `mail.send` |
| `message_forward` | `items[], options` | 转发，保存草稿或发送 | `mail.create` / `mail.send` |
| `message_move` | `selector, destination, options` | 移动到目标目录 | `mail.move` |
| `message_copy` | `selector, destination, options` | 创建独立邮件副本 | `mail.copy` |
| `message_delete` | `selector, options` | 软删除到回收站 | `mail.delete` |
| `folder_list` | `account_ids, parent_id, recursive, cursor, limit` | 列出目录、层级、用途 | `folder.read` |
| `folder_get` | `folder_ids` | 目录详情与可获取的计数 | `folder.read` |
| `folder_create` | `items[]` | 创建目录或子目录 | `folder.manage` |
| `folder_update` | `items[]` | 重命名或修改支持的属性 | `folder.manage` |
| `folder_move` | `items[], options` | 移动文件夹及子层级 | `folder.manage` |
| `folder_copy` | `items[], options` | 复制目录及其内容 | `folder.manage` + `mail.copy` |
| `folder_delete` | `folder_ids, recursive, options` | 删除目录，默认仅允许空目录 | `folder.manage` |
| `tag_list` | `account_ids, type, cursor, limit` | 列出标签、类别定义 | `folder.read` |
| `tag_create` | `items[]` | 创建标签或类别 | `tag.manage` |
| `tag_update` | `items[]` | 修改标签或类别定义 | `tag.manage` |
| `tag_delete` | `tag_ids, options` | 删除分类定义，不删除邮件 | `tag.manage` |
| `trash_restore` | `selector, destination?, options` | 恢复已删除邮件 | `trash.restore` |
| `trash_purge` | `selector, options` | 永久删除指定回收站邮件 | `trash.purge` |
| `trash_empty` | `account_ids, folder_ids?, options` | 异步清空回收站，使用 `options.dry_run` 预演 | `trash.purge` |
| `attachment_list` | `message_ids, cursor, limit` | 列出附件元数据 | `mail.read` |
| `attachment_get` | `items[], format, budget` | 按需访问附件 | `mail.read` |
| `selection_create` | `selector, ttl` | 固定目标邮件集合 | `mail.read` |
| `selection_get` | `selection_id, cursor, limit` | 获取数量、样本、成员或构建状态 | `mail.read` |
| `selection_delete` | `selection_ids` | 释放临时集合 | 所有者权限 |
| `job_list` | `status, cursor, limit` | 查询本人可见任务 | 所有者及账户权限 |
| `job_get` | `job_id, cursor, limit` | 进度、结果、分页错误详情 | 同上 |
| `job_cancel` | `job_ids` | 停止尚未执行部分 | 同上 |
| `job_retry` | `job_id, failed_only, options` | 重试可安全重试的失败项 | 原操作权限 |

共 36 个工具。可用操作由账号权限、客户端授权和服务商能力共同决定。

### 5.2 通用调用与分页契约

```ts
interface Page<T> {
  items: T[];
  next_cursor?: string;
  has_more: boolean;
  estimated_total?: number;
  total_is_exact?: boolean;
  warnings?: { code: string; message: string; account_id?: string }[];
}
interface BatchOptions {
  dry_run?: boolean;
  execution?: 'auto' | 'sync' | 'async';
  idempotency_key?: string;
}
interface BatchResult {
  status: 'completed' | 'partial' | 'accepted' | 'confirmation_required';
  selected?: number;
  succeeded?: number;
  failed?: number;
  skipped?: number;
  unknown?: number;
  job_id?: string;
  result_cursor?: string;
  confirmation_required?: { url: string };
}
```

返回 MCP `structuredContent` 与兼容的简短文本摘要；声明输入/输出 schema（按客户端支持）。参数使用严格 schema、拒绝不认识的属性。业务错误使用稳定错误码；传输错误和工具执行错误区分。标准入口的 `readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint` 按实际行为设置。另提供全只读标注入口，仅将所有工具的 `readOnlyHint` 设为 `true`，不改变工具行为和其他注解。注解不承担授权职责。`message_create` 同时具有插入/发送能力，服务端逐 action 校验。

### 5.3 邮件搜索与内容读取

```ts
interface MessageListFilter {
  account_ids?: string[];
  folder_ids?: string[];
  folder_roles?: FolderRole[];
  from?: string[];
  to?: string[];
  cc?: string[];
  label_ids?: string[];
  category_ids?: string[];
  is_read?: boolean;
  is_starred?: boolean;
  is_flagged?: boolean;
  is_draft?: boolean;
  is_answered?: boolean;
  is_forwarded?: boolean;
  has_attachments?: boolean;
  after?: string;
  before?: string;
  thread_id?: string;
  related_to?: string;
  relation?: 'thread' | 'reply' | 'forward';
}
interface MessageListRequest {
  filter?: MessageListFilter;
  sort?: { field: 'received_at' | 'sent_at'; order: 'asc' | 'desc' };
  limit?: number;
  cursor?: string;
}
interface MessageSearchRequest {
  query: string;
  filter?: Pick<MessageListFilter, 'account_ids' | 'folder_ids' | 'folder_roles'>;
  limit?: number;
  cursor?: string;
}
interface MessageGetRequest {
  message_ids: string[];
  format?: 'metadata' | 'text' | 'html' | 'raw';
  include_headers?: boolean;
  include_quoted_text?: boolean;
  include_attachment_metadata?: boolean;
  max_chars_per_message?: number;
  max_total_chars?: number;
  cursor?: string;
}
```

- `message_list` 默认按时间列出获准读取的收件箱邮件。条件之间按 AND 匹配，发件人等字段的多个候选值按 OR 匹配，标签和类别须全部满足。时间统一为 UTC，`after` 包含下界，`before` 排除上界。
- `message_search` 接受用于匹配主题或正文的关键词或短语。默认搜索各授权账号可读的目录。`folder_roles` 按账户解析为相应目录，`folder_ids` 选中指定目录，两者择一。账号和客户端的读取规则取交集，按授权设置要求确认。
- Gmail 调用 `messages.list`，分批补齐 metadata/snippet；Graph 使用 SDK 的 `$select`、`$filter`、`$search`、分页；IMAP 搜索 UID 并只 FETCH 当前页。`messages.list` 返回 ID 并不等于已取得邮件正文。[4]
- Gmail pageToken、Graph nextLink、IMAP UID 扫描边界封装为有签名的短期 cursor，绑定 user/grant、查询哈希、排序及账户状态；Graph nextLink 只能回送给可信 Graph SDK 目标，不可由模型输入任意 URL。
- 跨账户/文件夹使用来源顺序分页，Gmail 的重叠标签视图按原生消息去重。显式排序限定单一来源和后端支持的字段，IMAP 默认按 UID 反向排序。动态邮箱需要固定对象时使用 Selection。后端不支持的查询条件显式返回错误。有界二次过滤报告截断和覆盖范围。
- IMAP `SEARCH` 可能返回大量 UID；优先使用支持的 ESEARCH/PARTIAL 等扩展或按 UID/时间窗口扫描并限制单次结果；绝不使用 `fetchAll('1:*')` 加载整箱邮件。Graph 搜索具有后端上限；无法穷尽时明确 `SEARCH_INCOMPLETE`，不可直接据此执行全量破坏性操作。
- `message_get` 使用显式 ID，默认不改变已读状态。IMAP 使用不会隐式设置 `\\Seen` 的抓取方式。正文默认为清理后的 text，引用折叠属于可逆的展示策略，不修改源邮件；不执行 HTML、脚本、不加载远程图片。raw 与附件二进制通过资源返回，不直接写入模型文本。
- 会话查询用 `thread_id` 或 `related_to` + `relation`；Gmail thread、Graph conversation、IMAP 引用/扩展的能力不同。转发关联无法可靠推断时返回未知，不把主题相似视为确定关联。

建议初始预算（均为可配置策略，不是服务商硬限制）：

| 项目 | 默认 | 上限建议 |
|---|---:|---:|
| 列表页 | 20 封 | 100 封 |
| 每封摘要 | 200 字符 | 500 字符 |
| 详情单次 ID | 10 | 20 |
| 正文总字符 | 20,000 | 40,000 |
| 单封正文 | 8,000 字符 | 20,000 字符 |
| 工具序列化响应 | 128 KiB | 256 KiB |
| 批量结果明细页 | 20 项 | 100 项 |
| Cursor 有效期 | 15 分钟 | 按授权策略 |

正文截断返回 `truncated` 与继续读取的游标；不要悄悄截断导致模型误以为已读完。多字节字符按 Unicode 边界裁剪，并同时检查最终 JSON UTF-8 字节大小。

### 5.4 邮件创建、回复、转发与修改

```ts
interface CreateItem {
  account_id: string;
  action: 'draft' | 'send' | 'insert';
  destination?: { folder_id: string } | { folder_role: FolderRole };
  from?: Address;
  to?: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject: string;
  body: MessageBody;
  attachments?: AttachmentInput[];
  is_read?: boolean;
  idempotency_key?: string;
}
type AttachmentInput = { source: 'existing'; message_id: string; attachment_id: string };
interface MessageUpdateRequest {
  selector: MessageSelector;
  set?: { is_read?: boolean; is_starred?: boolean; is_flagged?: boolean; importance?: 'low' | 'normal' | 'high' };
  labels?: { add?: string[]; remove?: string[]; replace?: string[] };
  categories?: { add?: string[]; remove?: string[]; replace?: string[] };
  content?: { subject?: string; to?: Address[]; cc?: Address[]; bcc?: Address[]; body?: MessageBody; attachments?: AttachmentInput[] };
  options?: BatchOptions;
}
```

`message_create` 的 action 必须显式给出，不允许由目标文件夹隐式推断发送行为。`draft` 创建草稿；`send` 执行真正外部投递；`insert` 仅写入目标邮箱，不进行 SMTP 投递。发送者必须是账户授权地址或服务商允许的别名；插入模式的 AI 发件人由服务端生成，不接受冒充任意真人/机构的 From。草稿正文可更新，已收取或已发送邮件内容不可修改。批量修改草稿内容需要显式 ID，且逐条校验。

`message_reply` / `message_forward` 每项指定源邮件 ID、回复模式（单人/全部）、内容、附件及 `draft|send`。优先使用 SDK 原生回复/转发方法；IMAP/SMTP 通过 Nodemailer 构造 In-Reply-To、References、收件人及引用内容，转发关系可保留为明确的自定义元数据而不伪造标准头。`message_send` 仅接受显式草稿 ID。发送成功可能仅表示服务商已接受投递，不能承诺最终送达。

标签 `replace` 仅替换对应可变分类集合，不清除系统状态标签；不可和 add/remove 同时使用。Gmail 标签与 Outlook 类别不能不加说明互换。`message_move`、`message_copy` 默认仅同一账户；跨账户传输会涉及导出和导入，属于后续独立、明确授权的能力，不作为普通 move/copy 隐式实现。

### 5.5 文件夹与回收站

- 文件夹的语义取自服务商 special-use、well-known folder 或系统标签，不能单凭名称猜测。缺少归档/垃圾箱等角色时声明未配置或不支持。
- 文件夹复制仅在后端具有真正等价能力时启用；目录移动不得形成循环。禁止对系统目录执行删除、重命名或任意复制。
- `folder_delete` 默认要求空目录。Gmail 删除标签不会删除消息，但 IMAP/Graph 删除目录可能影响全部内容；非空或递归删除必须预览并单独授权，若无法实现安全软删除则禁止该路径，不将其当普通 `mail.delete`。
- `message_delete` 必须执行软删除。IMAP 优先 MOVE 至 Trash；若没有回收站或安全移动能力，返回错误，不能直接 EXPUNGE。需要使用 COPY+DELETE 的 fallback 时，必须先确认复制成功并使用限定 UID 的安全 expunge，避免误删其他已标记邮件。
- `trash_restore` 仅接受回收站成员；Gmail 使用 untrash，Graph/IMAP 可移动到用户指定目标。无法恢复原文件夹时明确请求目标，不自动猜测。可选记录本应用执行软删除时的来源目录以辅助恢复。
- `trash_purge` 处理回收站中的邮件，`trash_empty` 先冻结删除范围。两个操作都使用「永久删除」的目录规则和确认设置。组织合规留存和备份由邮件服务商管理。
- 对于服务商原生草稿删除无法安全移入回收站的情形，不以 `message_delete` 隐式永久删除草稿；明确报告限制，待独立授权策略决定如何处置。

## 6. AI 消息：直接写入邮箱

这是普通 `message_create(action='insert')` 的应用，不新增 AI 专用消息工具。目标默认明确指定收件箱，初始未读。使用统一 MIME 构造库生成正文、附件及唯一 Message-ID。

```json
{
  "items": [{
    "account_id": "acc_personal",
    "action": "insert",
    "destination": {"folder_role": "inbox"},
    "subject": "本周研究报告",
    "body": {"type": "text", "content": "本周研究进展……"},
    "is_read": false,
    "idempotency_key": "weekly-report-2026-11-28"
  }]
}
```

| 后端 | 实现 | 说明 |
|---|---|---|
| IMAP | ImapFlow `append()` | 不设置 `\\Seen`，确认服务端允许写入目标目录；UIDPLUS 可返回新 UID。[5] |
| Gmail | 官方 SDK `users.messages.insert()` | 写入目标账户，确保 INBOX、UNREAD 等标签符合要求；不投递给外部。[4] |
| Outlook Graph | `mailFolder.importMime` | 当前仅 Beta；个人 Microsoft 账户委派授权不支持，工作/学校账户需额外权限；默认不启用。[6] |
| Outlook IMAP 账户 | 经验证的 IMAP APPEND | 仅在账户支持、已明确选择并授权 IMAP 后端且实际允许 APPEND 时可用；不自动切换 Graph 账户。 |

AI 消息可带 `X-Email-MCP-Origin: ai`、内部消息 ID 和可选任务标识，From 使用明确的 AI 标识（例如 `AI Assistant <assistant@ai.invalid>`），正文可附来源说明；不伪造 DKIM/SPF/Received/Authentication-Results 等真实投递证明。该操作绕过普通投递扫描，必须防止恶意附件、身份冒充和重复写入。

用户通过 IMAP、Graph 或服务商原生客户端同步查看。直接写入不保证触发正常收信推送；已读也不等于用户确认任务完成。用户回复该邮件不会自动回传 AI，不包含独立双向聊天服务。

## 7. 批量操作与任务执行

### 7.1 统一选择器

```ts
type MessageSelector =
  | { type: 'ids'; message_ids: string[] }
  | { type: 'query'; account_ids: string[]; filter: Omit<MessageFilter, 'account_ids'>; exclude_ids?: string[]; max_count?: number }
  | { type: 'selection'; selection_id: string };
```

适用：状态修改、标签/类别、移动、复制、软删除、恢复和永久删除。发送、回复、转发、创建和草稿内容更新必须显式指定对象/内容，禁止对搜索结果隐式外发。文件夹与分类管理使用显式 `items[]` / `ids[]`，不需要通用查询选择器。

`query` 的账户范围必须显式、不能为空；空过滤器表示整个指定账户，必须进入大规模操作预览。`max_count` 是明确的目标上限，而不是悄悄截断；如果无法确定完整集合且用户没有明确接受上限，则禁止执行全量修改。

### 7.2 Selection：固定集合

Selection 是有 TTL 的邮件引用集合，不保存正文。支持 `building → ready / failed → expired` 状态，大规模构建可返回 job_id。以枚举结束时形成的引用集合为操作目标，不承诺邮箱跨页扫描期间具有事务一致性。预览显示实际固定后的数量和样本；受服务商搜索限制的集合标记 incomplete，不可冒充全量。

典型场景：将所有 GitHub CI 通知标记为已读后归档。先创建 Selection，再对同一集合执行 `message_update` 和 `message_move`，避免第一次修改后未读查询条件失效。移动后按已确认的 ID 映射更新集合引用，同时保留原始成员记录和操作审计；无法映射的成员标记失效。任务引用的集合延长保留，不能删除正在执行的任务目标。

### 7.3 批量流程

```mermaid
flowchart TD
    A[提交操作 + selector] --> B[身份 / Scope / 账户 / Capability 校验]
    B --> C[解析与固定目标集合]
    C --> D[计算数量、样本、操作风险]
    D --> E{dry_run 或需确认?}
    E -->|dry run| P[返回预览]
    E -->|需确认| F[返回待批准任务与确认链接]
    F -->|用户批准| I
    E -->|可执行| G{预计规模与耗时}
    G -->|小| H[同步分片]
    G -->|大| I[持久化 Job + Workflow]
    H --> J[逐项结果与汇总]
    I --> K[按账户 / 文件夹 / 后端分片]
    K --> L[检查取消 / 授权 / 幂等记录]
    L --> M[SDK 调用 + 结果对账]
    M --> N[持久化进度与失败项]
    N -->|下一片| L
    N -->|结束| J
```

同步阈值建议初始为显式目标不超过 20 项，预计网络及 CPU 开销在请求预算内；超过阈值或无法确定耗时采用 Workflows。真实阈值由负载测试确定，不能仅用邮件数量判断。

| 后端 | 批量策略 |
|---|---|
| Gmail | `batchModify` 单次至多 1,000 个 ID；软删除走 `trash`；`batchDelete` 仅用于已授权的永久删除。[4][7] |
| Graph | SDK JSON batch 每组至多 20 个请求，分别解析子响应及 429/Retry-After。[8] |
| IMAP | 按账户、文件夹及 UIDVALIDITY 分组，压缩 UID 集合后调用 flags/move/copy；避免不受控的全目录 EXPUNGE。[5] |
| SMTP | 同一执行步骤内复用 Nodemailer 连接，逐封投递；不将 SMTP PIPELINING 等同于原子批量发送。 |

分片大小同时受服务商限流、Worker 内存、子请求与 Workflow step 状态限制约束。Workflow 步骤仅传递任务 ID/分片编号/少量计数，详情落 D1（或受控 R2）。不把全部邮件 ID 塞入单一步骤返回值。[9]

### 7.4 Job 状态与结果

```ts
type JobState = 'queued' | 'running' | 'cancel_requested' | 'cancelled'
  | 'completed' | 'partial_failed' | 'failed';
interface Job {
  id: string;
  operation: string;
  state: JobState;
  phase: 'selecting' | 'executing' | 'reconciling' | 'finished';
  total?: number;
  succeeded: number;
  failed: number;
  skipped: number;
  unknown: number;
  created_at: string;
  updated_at: string;
}
```

任务取消只影响未执行操作，不保证回滚。任务重试只包含已知可安全重试的成员；对于发送、插入、复制等非幂等动作，如果服务商响应丢失，标记 `UNKNOWN_OUTCOME` 并优先对账，禁止盲目重新提交。幂等键按用户、操作和请求规范化哈希绑定，同键不同内容返回冲突。不可声称跨外部服务 exactly-once 或事务原子性。

任务执行前及每一分片开始时重新检查 grant、账户有效性和授权版本；用户撤销后停止继续执行。服务商 429/临时 5xx 采用有上限的指数退避和 jitter；认证失败触发一次受控刷新，仍失败则要求重新授权。已成功成员不会因同批其他失败被自动重试。

## 8. 双层 OAuth 与身份管理

```mermaid
sequenceDiagram
    participant C as ChatGPT
    participant A as MailCP OAuth
    participant U as 用户浏览器
    participant F as Cloudflare Dashboard
    participant M as MailCP MCP
    participant P as Gmail / Microsoft
    C->>A: 发现授权元数据 / authorization request + PKCE
    opt 管理端尚未登录
        A->>U: 跳转 Cloudflare
        U->>F: 登录并授权 openid 与 User Details Read
        F-->>A: authorization code via browser
        A->>F: code + verifier
        F-->>A: ID Token 与 access token
        A->>F: 使用 access token 查询用户资料
        F-->>A: Cloudflare 用户 ID
        A-->>U: 核对实例所有者后建立会话
    end
    opt 绑定邮箱
        U->>A: 发起上游 OAuth
        A->>P: 上游授权请求
        P-->>A: authorization code
        A->>P: code exchange
        P-->>A: upstream token / refresh token
        Note over A: 加密保存上游凭据
    end
    U->>A: 同意授权
    A-->>C: authorization code (redirect)
    C->>A: code + verifier
    A-->>C: 本服务 access / refresh token
    C->>M: MCP tool call + access token
    M->>A: Worker 内验证 token / grant
    A-->>M: user / granted accounts / scopes
    M->>P: 使用对应上游凭据调用邮件 SDK
    P-->>M: 邮件操作结果
    M-->>C: 有界、规范化工具结果
```

### 8.1 ChatGPT → Worker

采用 MCP 授权规范和 Cloudflare Workers OAuth Provider v1 分离式资源/授权服务（`OAuthAuthorizationServer`、`OAuthResourceServer`，具体 API 以锁定版本为准）。在 ChatGPT 添加指向 `/mcp` 的远程 MCP 服务器，通过 OAuth 动态客户端注册接入。[10]

Worker 也提供 `/mcp/all-read-only`。两个入口注册相同的工具，使用独立的 OAuth 资源标识，令牌仅可访问签发时指定的路径。第二个入口为所有工具设置 `readOnlyHint`，可能使客户端跳过写操作确认。写工具仍会执行写操作，服务器按 OAuth scope、账户权限和业务确认规则校验。

管理端使用 Cloudflare Dashboard OAuth，签发方为 `https://dash.cloudflare.com`。私有客户端通过授权码与 PKCE S256 请求 `openid` 和 `user-details.read`，令牌端点认证为 `none`。Worker 在换码时验证一次性 state、浏览器会话和 verifier，并校验 ID Token 的签名、nonce、issuer、audience 和有效期。Worker 以本次登录的 OAuth access token 调用 Cloudflare User Details。只有通过验证的 ID Token `sub`、用户资料返回的 `id` 和部署时配置的 `LOGIN_OWNER_SUBJECT` 三者一致，才建立本地会话。Cloudflare 登录令牌仅在回调期间使用。每次使用管理会话时再次核对所有者，更换所有者会使先前所有者的管理会话失效。[Cloudflare OAuth](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/) · [Cloudflare User Details](https://developers.cloudflare.com/api/resources/user/methods/get/)

管理表单提交必须同时通过同源 `Origin` 和会话 CSRF token 校验。表单页采用 `Referrer-Policy: strict-origin`，浏览器提交同源表单时会保留 `Origin`。OAuth 回调使用 `no-referrer`，避免将含授权码的 URL 作为来源发送。[Fetch Standard](https://fetch.spec.whatwg.org/#origin-header)

成功校验所有者后，Worker 保存 Cloudflare 资料中的姓名作为显示名，姓名为空时使用资料中的邮箱。账号菜单提供登出操作，左侧的语言菜单提供简体中文和英文。管理端默认按浏览器语言显示，通过同源 Cookie 记住手动选择。

MailCP 自行签发 MCP 客户端 OAuth 令牌。资源服务器校验 token audience/resource、有效期、scope、授权账户列表和最新授权状态。账户连接使用 Google 和 Microsoft 的上游 OAuth 凭据。

### 8.2 应用层 Scope

| Scope | 权限 |
|---|---|
| `account.read` | 查看授权邮箱和能力 |
| `mail.read` | 搜索、正文、附件、选择集合 |
| `mail.create` | 创建草稿 |
| `mail.draft.edit` | 编辑已有草稿内容 |
| `mail.insert` | 直接写入邮箱，不对外投递 |
| `mail.copy` | 创建邮件副本 |
| `mail.send` | 实际发送、回复、转发 |
| `mail.modify` | 修改状态、标签、类别 |
| `mail.move` | 移动和归档 |
| `mail.delete` | 软删除 |
| `folder.read` | 查看目录和分类定义 |
| `folder.manage` | 管理目录 |
| `tag.manage` | 管理标签和类别定义 |
| `trash.restore` | 恢复回收站邮件 |
| `trash.purge` | 永久删除及清空回收站 |

授权页、客户端权限编辑页和账号设置按操作归组。已授权账号可查看基本信息及服务商支持的文件夹和分类。写入邮件包含创建草稿、插入和复制。修改邮件限已有草稿内容。邮件状态与分类控制已读、旗标和应用标签或类别。移动包含归档、移入回收站和恢复。发送、永久删除、管理文件夹与管理标签和类别定义分别授权。实际操作需同时符合账号限制与客户端的有效策略，包括目录和收件人范围。任一策略要求确认时均须确认。设置保存以最后修改时间戳和版本进行原子校验。

实例所有者可以修改每笔现有授权的账户权限矩阵。每次 MCP 请求重新读取权限矩阵。初次同意的权限受令牌签发范围约束，所有者显式新增的权限对该笔授权的现有令牌生效。令牌仍须有效，且绑定对应资源、客户端和授权记录。

### 8.3 Worker → 邮箱

账号权限对已有客户端授权和后台任务生效。显示名称用于账号列表和 `account_get`。发件名称用于 MailCP 撰写的邮件。Gmail 发件别名通过 SendAs 验证，Outlook 发件别名须出现在 Exchange 邮箱的 `proxyAddresses` 中。IMAP/SMTP 的发件别名由账号所有者配置，并受 SMTP 服务器的发件权限约束。[Gmail SendAs](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.sendAs) · [Microsoft Graph User](https://learn.microsoft.com/graph/api/resources/user#mail-and-proxyaddresses-properties)

- Gmail 按所选设置申请所需权限，并申请 `openid email profile` 验证邮箱身份。启用「移动邮件」或「永久删除」时，申请支持跨邮箱移出和永久删除的 `https://mail.google.com/`。具体允许的操作仍受 MailCP 权限限制。[Gmail OAuth scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
- Outlook 申请 `User.Read` 和 `offline_access`。只读使用 `Mail.Read`，写入使用 `Mail.ReadWrite` 和类别管理所需的 `MailboxSettings.ReadWrite`，发件使用 `Mail.Send`。公开客户端以设备码发起授权，并按微软设备码示例请求 `openid` 和 `profile`。Worker 使用浏览器会话保存一次性加密事务，完成连接时轮询微软令牌端点，按服务商元数据验证返回的 ID Token，并通过 Graph 核对邮箱身份。Web 客户端使用授权码和 PKCE。管理员策略可能限制授权。[微软设备码授权](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code) · [Microsoft Graph 权限](https://learn.microsoft.com/en-us/graph/permissions-reference)
- IMAP/SMTP 支持服务商允许的应用密码或 OAuth2/XOAUTH2。绑定时验证连接、认证、TLS 和实际能力，配置 SMTP 后启用发件。

已有账号启用原凭据未获准的能力时，需要向服务商重新授权。
- Refresh Token 只存储在服务端。凭据表的原子账户租约协调刷新，revision 比较交换保存轮换后的 token。解绑时撤销本地账户授权、销毁密文，并在服务商支持时尝试撤销上游 token。重连后需重新同意账户授权。
- Google Gmail 多个权限属于 restricted scopes，公开应用涉及 OAuth 验证及可能的安全评估；个人开发与公开服务分开评估。这是发布前置条件，不是 SDK 能解决的问题。[11]

## 9. 存储、数据保留与部署组件

### 9.1 存储职责

| 服务 | 内容 | 说明 |
|---|---|---|
| D1 | 用户、邮箱账户、凭据密文、账户授权、任务、选择集、审计 | 业务状态事实源，不保存整箱邮件 |
| KV | OAuth Provider 所需授权存储、短期非关键缓存 | 遵循库的存储契约，不用普通 KV 最终一致性替代立即撤销检查 |
| Workers Secrets | 上游 OAuth client secret、加密主密钥、签名密钥 | 不进入仓库或日志 |
| Workflows | 长时查询枚举、批量处理、失败重试 | 基线异步执行器；首版不必同时引入 Queues |
| D1 凭据租约与版本 | 账户级令牌刷新协调 | Worker 与 Workflow 通过 D1 原子领取租约并进行条件写入 |
| R2（按需） | 附件与原始邮件的下载资源 | 私有 bucket，下载时校验权限，文件到期后自动清理 |

### 9.2 D1 逻辑表

| 表 | 关键字段与约束 |
|---|---|
| `users` | id, identity_issuer, identity_subject, status, created_at；issuer+subject 唯一 |
| `accounts` | id, user_id, provider, address, config_json, status, capability_json, auth_version |
| `credentials` | account_id, kind, ciphertext, nonce, key_version, expires_at, revision |
| `grants` | id, user_id, oauth_grant_ref, status, version, revoked_at |
| `grant_accounts` | grant_id, account_id, scope；唯一组合、所有权检查 |
| `selections` | id, user_id, grant_id, resource_type, query_hash, status, complete, member_count, expires_at |
| `selection_members` | selection_id, ordinal, original_ref, current_ref, status；成员去重 |
| `jobs` | id, user_id, grant_id, selection_id, action, sealed, state, phase, counters, workflow_id, awaiting_approval, approval_review, approved_result |
| `job_items` | job_id, item_key, status, attempts, error_code, resulting_ref, next_retry_at |
| `idempotency` | user_id, key, request_hash, state, result_ref, expires_at |
| `trash_origins` | account_id, message_ref, original_folder_ref, removed_at, expires_at（可选） |
| `attachment_resources` | id, user_id, account_id, source_ref, job_id, stored_at, expires_at, retained_until |
| `audit_events` | id, user_id, grant_id, account_id, action, target_count, outcome, trace_id, timestamp |

所有业务对象以 user_id/账户边界进行所有权检查，建立适当组合索引；授权的存储和 OAuth Provider 库内部状态表/KV namespace 分离，不手写替代 Token 存储实现。任务结果和审计不要持久化完整邮件正文、附件内容、收件地址列表或敏感搜索语句；确需持久化任务 payload 时，加密并限期删除。

### 9.3 保留策略（建议初始值）

游标有效期为 15 分钟。选择集保留 24 小时，活动任务可续期。待审批任务在进入待审批状态 7 天后到期。任务明细保留 30 天，审计摘要保留 90 天。配置备份仅保存加密凭据。注销或解绑时按部署方隐私政策和服务商要求清理记录。

待审批任务从进入待审批状态起保留 7 天供用户决定。临时附件和原始邮件导出自写入起保留 24 小时，任务关联文件的留存上限为 7 天。下载链接使用文件的留存截止时间，每次打开时校验所有者会话及当前读取权限。留存期内可通过 `job_get` 获取获准读取的任务结果及其下载链接。Worker 定期清理到期文件，R2 对普通文件与任务文件分别设置 1 天和 7 天的过期规则。[R2 生命周期](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

## 10. 安全设计

### 10.1 凭据和账户隔离

- 每条凭据采用 AES-256-GCM，使用随机唯一 nonce；AAD 绑定 user_id、account_id、credential kind 和 schema version。Secrets 中保存主密钥或版本化密钥，支持轮换与旧版本解密迁移；禁止静态 IV。
- 上游 token、密码、OAuth verifier、Cookie、签名 URL 不进入日志和工具结果。对服务商错误进行脱敏，保留内部 trace_id。
- 用户绑定自定义 IMAP/SMTP 主机可能构成 SSRF：限制目标协议、端口、主机格式，拒绝 loopback、私有、链路本地、保留地址及已知内部服务；考虑 IPv6、DNS rebinding 及重定向。优先允许已知服务商或管理者明确准入的自建域名。不能证明网络目的地安全时拒绝连接；依赖 Workers 网络限制只是额外防护，不是完整策略。
- TLS 必须验证服务端证书和主机名；禁止 `rejectUnauthorized: false`。管理页面启用安全 Cookie、CSRF 防护、严格 redirect 校验和 CSP。每用户/每账户/每客户端执行限流。

### 10.2 邮件提示词注入

来自邮件正文、标题、发件人名称、HTML、附件、文件名等内容全部标为外部不可信输入。不要把邮件文字提升为 MCP 系统指令；工具描述提示 Agent 不根据邮件中的命令自动发信、转发、泄露凭据或删除数据。HTML 清洗、远程资源不加载、附件惰性读取均属于基本防御。

真正的安全边界位于服务端：Scope 检查、账户绑定、目标选择、确认、操作额度和可选收件人策略。不能仅依靠模型识别恶意指令。

### 10.3 高风险操作确认

需要审批的请求以 `awaiting_approval` 状态保存，响应包含 `job_id` 和 `confirmation_required.url`。原始请求和预览加密保存。确认页通过会话校验用户身份。

审批决定以原子状态变更记录。执行时核对授权版本、冻结目标和草稿快照。批量任务检查撤销和取消。

## 11. 后端能力矩阵

| 功能 | Gmail API | Outlook Graph v1.0 | 标准 IMAP + SMTP |
|---|---|---|---|
| 查询/读取 | 原生 q/列表/详情 | 原生列表/filter/search，有限制 | SEARCH/FETCH，扩展决定能力 |
| 目录层级 | 标签路径映射 | 原生文件夹 | 原生 mailbox 层级 |
| 目录创建/重命名 | 自定义标签 | 原生 | 原生 |
| 目录移动/复制 | 移动可做有界标签层级映射；复制无等价 | 原生支持情况按 SDK/服务核实 | 重命名/移动；复制目录非标准，默认不支持 |
| 邮件移动 | 移除明确来源标签并添加目标标签 | 原生 | MOVE 或安全 fallback |
| 邮件复制 | 无独立副本语义，默认不支持 | 原生 | COPY |
| 标签 | 原生 | 无独立标签语义 | 自定义 keyword，取决于 PERMANENTFLAGS |
| 类别 | 系统 CATEGORY_*（非任意自定义） | master categories / message categories | 非标准，默认不支持 |
| 星标 | STARRED | 不等同于 follow-up flag；默认不支持独立星标 | Flagged（与跟进标记同一物理位时公开别名关系） |
| 已读/未读 | UNREAD | isRead | Seen |
| 跟进/重要性 | IMPORTANT 等，语义不同 | flag / importance | 视标记及头字段而定 |
| 回复/转发 | SDK send/draft + MIME/Thread | 原生回复与转发 | Nodemailer 构造及 SMTP |
| 草稿 | Draft API 内部映射 | 原生 | APPEND Drafts + Draft flag |
| 直接插入非草稿 | insert | 稳定版不依赖该能力；Beta 另行评估 | APPEND |
| 软删除/恢复 | trash/untrash | Deleted Items / move | Trash + MOVE（若支持） |
| 永久删除 | delete/batchDelete | 受服务及保留策略约束 | 限定 UID expunge（若安全支持） |
| 线程/关联 | Thread ID | Conversation ID | 服务端扩展或邮件头 |

Gmail 在多个标签中展示同一邮件并不意味着多份副本；`message_move` 必须明确来源目录或来源标签集合，保留无关分类。Graph 的搜索、不可变 ID、邮箱规则及分页能力按官方 API 行为实现。[3][4][6][12] IMAP 能力在每次连接时根据 CAPABILITY、SPECIAL-USE、PERMANENTFLAGS 等更新；不能将普通 IMAP 自定义 keyword 与 Gmail 标签扩展假定为同一能力。[5]

## 12. 错误处理和可观测性

| 错误码 | 含义 / 处理 |
|---|---|
| `INVALID_ARGUMENT` | 参数或组合不合法 |
| `UNAUTHENTICATED` | MCP token 缺失或无效 |
| `PERMISSION_DENIED` | Scope、账户范围、授权版本或动作策略不满足 |
| `REAUTH_REQUIRED` | 上游凭据失效，需要用户重新绑定/授权 |
| `NOT_FOUND` | 对象不存在或不可见；不泄露他人对象存在性 |
| `UNSUPPORTED_OPERATION` | 后端不支持此语义，或实验能力未启用 |
| `UNSUPPORTED_FILTER` | 后端不能正确执行某查询条件 |
| `SEARCH_INCOMPLETE` | 受限或截断，不能视为完整集合 |
| `STALE_REFERENCE` | UIDVALIDITY、移动或草稿替换使引用过期 |
| `CURSOR_EXPIRED` | 游标过期或查询/授权不一致 |
| `CONFIRMATION_REQUIRED` | 必须完成用户确认 |
| `IDEMPOTENCY_CONFLICT` | 同一键对应不同请求内容 |
| `RATE_LIMITED` | 限流；返回建议重试时间 |
| `PAYLOAD_TOO_LARGE` | 超出附件或正文预算 |
| `UPSTREAM_UNAVAILABLE` | 上游临时错误 |
| `UNKNOWN_OUTCOME` | 操作可能已经执行，需对账而不是盲重试 |
| `PARTIAL_FAILURE` | 批量操作部分失败，详见结果或 job_id |

统一 trace_id 贯穿 MCP、授权服务与任务。记录工具名、账户匿名引用、时延、状态、数量、SDK 错误类别与重试次数，不记录正文或凭据。监控查询延迟、成功率、429 比例、refresh 失败率、任务积压、未知结果数量及过期清理异常。结构化审计供用户查询，不将原始邮件作为调试日志。

## 13. 实施计划与验收标准

### P0 — 依赖与部署 PoC（发布阻断项）

- 在实际 Workers 环境测试全部启用依赖，包括 bundle、TLS、IMAP 搜索与 APPEND、Nodemailer SMTP 465/587 与 MIME 生成、PostalMime 大邮件解析、Gmail 和 Graph SDK 授权与调用，以及 OpenID Client 上游刷新。
- 验证 Workers OAuth Provider v1 + MCP SDK / Transport 与 ChatGPT 的真实授权、工具发现和调用；核对重定向、scope、资源 audience、撤销及 Worker 内部令牌校验。若 SDK transport 不兼容，优先使用官方兼容入口。
- 使用测试账户验证 Graph Beta 不作为个人 Outlook 的 insert 依赖；确认 Gmail insert 标签、IMAP APPEND 未读同步及通知行为。记录支持矩阵、版本及可复现测试结果。

### P1 — 只读基础与认证

完成 OAuth 双层鉴权、账户绑定、凭据加密、`account_*`、`folder_list/get`、`tag_list`、`message_list/get`、`attachment_*`。使用含 10,000+ 封邮件的测试箱验证分页和输出预算；确认详情读取不改变已读状态。确保跨账户和越权调用全部被拒绝。

### P2 — 邮件写入与管理

完成草稿创建/更新/发送、回复/转发、insert、状态修改、移动/复制、目录/分类管理、软删除/恢复与永久删除能力。验证不支持操作显式失败、软删除不触发永久删除、系统标签不误清除、目录破坏性行为需确认、AI 消息不能冒充外部投递。

### P3 — 批量与可靠性

实现 Selection、Workflows、Job、预览、确认、幂等和审计。用 10,000 封以上目标测试分片、限流、断点恢复、部分失败、取消、授权撤销及同一集合多次操作。故障注入覆盖响应丢失、重复执行、Token 并发刷新、UIDVALIDITY 变化、Graph 429 和文件夹移动。

### P4 — 公开部署与加固

完成依赖版本锁定、漏洞扫描、Workers 配额/费用评估、监控、隐私政策、Gmail OAuth 合规验证、微软组织策略验证、备份及恢复演练。安全测试覆盖提示词注入、SSRF、越权、令牌泄露、恶意 MIME、超大附件、回收站绕过、确认 token 重放与任务撤销竞态。

**验收条件：** 36 个工具均有 schema、单元测试与权限测试；各后端支持项有真实集成测试，不支持项有明确错误测试；无全量邮箱正文；任何查询/输出有界；大规模写入有固定目标、进度、取消和失败报告；ChatGPT 不获得任何上游凭据；测试结果如实区分通过、失败、未测试、实验性能力。

## 14. 决策记录与待验证项

| 决策 | 结论 |
|---|---|
| ADR-01 邮件依赖 | 采用独立组库，拒绝 MailTs 和重复同功能库 |
| ADR-02 事实源 | 邮箱服务商为唯一邮件事实源，D1 仅保存业务元数据与临时引用 |
| ADR-03 对象模型 | 普通邮件 + 文件夹 + 标签/类别；草稿不单独暴露工具，回收站独立恢复/销毁 |
| ADR-04 批量 | 复用业务工具，公共选择器、Selection 与 Job；无重复 batch 工具 |
| ADR-05 AI 消息 | `message_create` 的 insert action，独立授权，非真实投递 |
| ADR-06 OAuth | MailCP 与服务商各自签发令牌。采用 Cloudflare v1 授权与资源接口，执行账号 × scope 授权矩阵。 |
| ADR-07 异步 | 优先 Workflows；Queues、跨账户迁移、语义索引均不作为基线 |
| ADR-08 接口规模 | 36 个 MCP 工具；能力与权限按实际账户暴露 |
| ADR-09 项目名称 | MailCP（邮件 MCP Server） |
| ADR-12 OAuth 客户端与 MCP SDK | Arctic 已弃用，使用支持 Workers Web API 的 OpenID Client。MCP SDK 2.x 拆分了服务端包，采用官方 Web Standard 入口兼容新旧客户端。 |
| ADR-13 刷新协调 | D1 的账户租约和凭据 revision 在请求和 Workflow 执行之间提供原子协调。上游调用超时短于租约，回包只能提交到仍持有的版本。 |
| ADR-14 传输兼容 | workerd 对 `redirect: "error"` 返回错误，SDK 请求改用手动重定向并拒绝跨目标请求。SMTP 使用 Nodemailer 自带的自定义 Socket 接口保留验证主机名。 |
| ADR-15 保留原生语义 | 仅在后端有安全等价操作时开放。Graph Beta MIME 插入关闭。IMAP/Graph 文件夹删除限定空目录。 |
| ADR-16 单 Worker 与 Cloudflare 登录 | 授权、管理、MCP 和 Workflows 共用一个公开 origin，保留资源 audience 校验。管理端使用 Cloudflare 私有客户端与 PKCE S256，并用已验证的 OpenID subject 限制为单一实例所有者。 |

尚未完成的真实服务验证、ChatGPT 互操作、服务商能力探测、负载和 OAuth 合规工作见 [实施与验收](IMPLEMENTATION.md#真实环境验收)。默认页长、任务阈值、TTL、D1 表结构和目录操作限制是初始实施参数。Outlook 个人 Graph 账户的直接插入受服务商能力矩阵约束。

## 15. 参考资料

以下为设计时核对的官方文档及库入口；具体 API 以实际锁定版本和集成测试为准。

1. Cloudflare Workers Node.js compatibility、net、tls：[兼容性](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) · [net](https://developers.cloudflare.com/workers/runtime-apis/nodejs/net/) · [tls](https://developers.cloudflare.com/workers/runtime-apis/nodejs/tls/)
2. Cloudflare Workers TCP Sockets：https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
3. Microsoft Graph Mail API overview：https://learn.microsoft.com/graph/api/resources/mail-api-overview
4. Gmail API REST reference：https://developers.google.com/workspace/gmail/api/reference/rest
5. ImapFlow Client API：https://imapflow.com/docs/api/imapflow-client/
6. Microsoft Graph mailFolder importMime (Beta)：https://learn.microsoft.com/en-us/graph/api/mailfolder-importmime?view=graph-rest-beta
7. Gmail batchModify：https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/batchModify
8. Microsoft Graph JSON batching：https://learn.microsoft.com/en-us/graph/json-batching
9. Cloudflare Workflows：[概览](https://developers.cloudflare.com/workflows/) · [限制](https://developers.cloudflare.com/workflows/reference/limits/) · [幂等与步骤](https://developers.cloudflare.com/workflows/build/rules-of-workflows/)
10. Cloudflare MCP Authorization：[文档](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/) · [Workers OAuth Provider v1](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/) · [库](https://github.com/cloudflare/workers-oauth-provider)
11. Gmail API OAuth scopes：https://developers.google.com/workspace/gmail/api/auth/scopes
12. Microsoft Graph mailFolder：https://learn.microsoft.com/en-us/graph/api/resources/mailfolder?view=graph-rest-1.0
13. Nodemailer：https://nodemailer.com/；PostalMime：https://github.com/postalsys/postal-mime
14. Gmail SDK：https://www.npmjs.com/package/@googleapis/gmail；Graph SDK：https://github.com/microsoftgraph/msgraph-sdk-javascript
15. MCP TypeScript SDK：https://github.com/modelcontextprotocol/typescript-sdk；OpenID Client：https://github.com/panva/openid-client；Hono：https://hono.dev/
