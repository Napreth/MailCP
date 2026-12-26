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
- **按最小权限原则分组授权**，创建草稿、插入和复制归入写入权限组，软删除和恢复归入移动权限组。读取、发送和永久删除各有独立的权限组。邮件内容始终视为不可信数据。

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
    B --> R[R2: 文件上传、附件下载、原件导出与转发快照]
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
| 类型校验 | `zod` | MCP 输入和游标结构校验 |
| 凭据加密 | Web Crypto API | 使用版本化密钥进行 AES-GCM 加解密 |
| 引用和游标签名 | `node:crypto` | HMAC-SHA256 签名及校验 |
| 持久化与任务 | D1 / KV / Workflows | 元数据、授权状态、任务执行 |

依赖版本由 `package-lock.json` 锁定。Workers 运行验证范围见[实施清单](IMPLEMENTATION.md)。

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
  auth/                  # MCP OAuth、浏览器会话、上游授权
  admin/                 # 邮箱绑定、授权管理、审批与下载
  mcp/server.ts          # MCP 传输、工具注册和调用分派
  domain/                # 输入校验、统一模型、服务商契约和权限规则
  services/              # 读取、审批、写入、跨邮箱移动和任务提交
  providers/
    gmail.ts             # Gmail 邮件和标签操作
    outlook.ts           # Outlook 邮件和目录操作
    imap.ts              # IMAP 邮件和目录操作
    smtp.ts              # SMTP 投递
    mime.ts              # PostalMime 解析和 Nodemailer 构造
    mime-headers.ts      # 局部修改外层头和复用原始部件
  credentials/           # OAuth token / 应用密码、加密和刷新
  storage/               # D1 / OAuth 存储 / R2 / cursor
  workflows/             # 选择集构建、批量任务分片、协调
  security/hosts.ts      # 邮件服务器地址和端口检查
  entrypoints/           # MailCP Worker 与 Workflow 导出
pages/                   # 管理界面与静态资源
scripts/                 # 实例配置、数据库升级、构建和部署
schema.sql               # D1 表、索引和触发器
tests/
  unit/                  # 单元测试
  runtime/               # 本地 Worker 和模拟邮箱回归测试
  sdk/                   # Worker 中的邮件 SDK 与传输测试
  integration/           # 真实服务集成测试
  fixtures/              # 测试数据
```

`src/mcp/server.ts` 将工具调用分派给服务层。`src/domain/provider.ts` 定义统一的邮件操作接口。服务层通过该接口调用邮箱服务，也会直接使用各服务商的能力判断、参数校验和批量请求上限。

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
  headers?: Record<string, string>;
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

可选字段的缺失表示未知或后端不支持。草稿及部分服务商的邮件可能缺少 From。Gmail 的自定义标签可同时作为逻辑文件夹视图和 Tag，二者引用同一个原生对象。星标、未读和全部邮件等聚合视图不可重命名或删除。跨邮箱移入 Gmail 时可以选择星标或未读，写入时设置相应标签。全部邮件不能作为写入目标。IMAP 同名实体目录按普通目录处理。草稿是 `is_draft=true` 的普通邮件对象，草稿箱是具有 `drafts` 角色的文件夹。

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

下表用 `?` 标出可省略的顶层字段，`[]` 表示批量条目。部分操作还会按服务商或目标检查参数组合。

| 工具 | 主要输入 | 语义 | Scope |
|---|---|---|---|
| `account_list` | `cursor?, limit?` | 枚举已授权账户 | `account.read` |
| `account_get` | `account_id` | 账户详情、状态与能力 | `account.read` |
| `message_list` | `filter?, sort?, limit?, cursor?` | 按来源分页列出邮件，支持元数据与会话筛选 | `mail.read` |
| `message_search` | `query, filter?, limit?, cursor?` | 跨授权账号搜索主题和正文，返回摘要 | `mail.read` |
| `message_get` | `message_ids, format?, include_headers?, include_quoted_text?, include_attachment_metadata?, budget?, cursor?` | 批量查看指定邮件及正文分段 | `mail.read` |
| `message_create` | `items[], options?` | 创建草稿、发送新邮件、直接插入 | `mail.create` / `mail.send` / `mail.insert` |
| `message_update` | `selector, set?, labels?, categories?, content?, replace_received?, options?` | 批量修改状态和分类，编辑草稿或替换已收邮件 | 状态用 `mail.modify`，内容用 `mail.draft.edit`。替换已收邮件还需 `mail.read`、`mail.insert`、`mail.move` |
| `message_send` | `message_ids, content?, options?` | 发送已有草稿，可覆盖本次投递的正文、主题和地址 | `mail.send` |
| `message_reply` | `items[], options?` | 回复或回复全部，保存草稿或发送 | `mail.read`，另需 `mail.create` 或 `mail.send` |
| `message_forward` | `items[], options?` | 转发，保存草稿或发送 | `mail.read`，另需 `mail.create` 或 `mail.send` |
| `message_move` | `selector, destination, source_folder_ids?, options?` | 移动到同一邮箱或另一邮箱的目标目录 | 同邮箱 `mail.move`。跨邮箱源端 `mail.read`、`trash.purge`，目标端 `mail.insert` |
| `message_copy` | `selector, destination, options?` | 创建独立邮件副本 | `mail.copy`、`mail.read` |
| `message_delete` | `selector, options?` | 软删除到回收站 | `mail.move` |
| `folder_list` | `account_ids?, parent_id?, recursive?, cursor?, limit?` | 列出目录、层级、用途 | `folder.read` |
| `folder_get` | `folder_ids, cursor?` | 分页读取目录详情与可获取的计数 | `folder.read` |
| `folder_create` | `items[], options?` | 创建目录或子目录 | `folder.manage` |
| `folder_update` | `items[], options?` | 重命名目录 | `folder.manage` |
| `folder_move` | `items[], options?` | 移动文件夹及子层级 | `folder.manage` |
| `folder_copy` | `items[], options?` | 复制目录及其内容 | `folder.manage` + `mail.copy` + `mail.read` |
| `folder_delete` | `folder_ids, recursive?, options?` | 删除空目录。Gmail 和 Outlook 支持递归删除没有邮件的目录树 | `folder.manage` |
| `tag_list` | `account_ids?, type?, cursor?, limit?, prefer_cached?` | 列出标签、类别定义 | `folder.read` |
| `tag_create` | `items[], options?` | 创建标签或类别 | `tag.manage` |
| `tag_update` | `items[], options?` | 修改标签或类别定义 | `tag.manage` |
| `tag_delete` | `tag_ids, options?` | 删除分类定义，保留邮件。Gmail 只允许删除没有邮件的用户标签 | `tag.manage` |
| `trash_restore` | `selector, destination?, options?` | 恢复已删除邮件 | `trash.restore` |
| `trash_purge` | `selector, options?` | 永久删除指定回收站邮件 | `trash.purge` |
| `trash_empty` | `account_ids, folder_ids?, options?` | 异步清空回收站，使用 `options.dry_run` 预演 | `trash.purge` |
| `attachment_list` | `message_ids, cursor?, limit?` | 列出附件元数据 | `mail.read` |
| `attachment_get` | `items[], format?, budget?, cursor?` | 按页访问附件，每页应用 `budget`。续页保留原请求参数并传入 `next_cursor` | `mail.read` |
| `selection_create` | `selector, ttl?` | 固定目标邮件集合 | `mail.read` |
| `selection_get` | `selection_id, cursor?, limit?` | 获取数量、样本、成员或构建状态 | `mail.read` |
| `selection_delete` | `selection_ids` | 整批释放选择集。任一项不可用或有活动任务引用时整批保留，待审批的读取也算活动任务 | 所有者权限 |
| `job_list` | `status?, cursor?, limit?` | 查询本人可见任务 | 所有者及账户权限 |
| `job_get` | `job_id, status_only?, cursor?, limit?` | 进度、结果、分页错误详情。轮询可设 `status_only: true`，只取任务状态和计数 | 同上 |
| `job_cancel` | `job_ids` | 停止尚未执行部分 | 同上 |
| `job_retry` | `job_id, failed_only?, options?` | 重试可安全重试的失败项 | 原操作权限 |

共 36 个工具。可用操作由账号权限、客户端授权和服务商能力共同决定。

`tag_list` 的 IMAP 首屏默认实时发现标签。`prefer_cached: true` 允许复用最近 30 秒内的快照。返回的标签仍会按其来源目录的当前权限核对。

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
  dry_run?: true;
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
  filter?: Pick<MessageListFilter, 'account_ids' | 'folder_ids' | 'folder_roles' | 'thread_id'>;
  limit?: number;
  cursor?: string;
}
interface MessageGetRequest {
  message_ids: string[];
  format?: 'metadata' | 'text' | 'html' | 'raw' | 'mime';
  include_headers?: boolean;
  include_quoted_text?: boolean;
  include_attachment_metadata?: boolean;
  budget?: {
    max_chars_per_message?: number;
    max_total_chars?: number;
  };
  cursor?: string;
}
```

- `message_list` 未指定目录、会话或关联邮件时，默认列出获准读取的收件箱邮件。跨账号和跨目录的结果按来源依次返回，IMAP 在每个目录内按 UID 降序排列。条件之间按 AND 匹配，发件人等字段的多个候选值按 OR 匹配，标签和类别须全部满足。时间统一为 UTC，`after` 包含下界，`before` 排除上界。
- `message_search` 接受用于匹配主题或正文的关键词或短语。默认搜索各授权账号可读的目录。`folder_roles` 按账户解析为相应目录，`folder_ids` 选中指定目录，两者择一。账号和客户端的读取规则取交集，按授权设置要求确认。
- 在同一邮箱指定多个目录时，`message_list` 和 `message_search` 会跳过已删除或拒绝访问的目标目录，并在 `warnings` 中提示。当前页可能为空，仍需按 `has_more` 和 `next_cursor` 继续。按查询构建写入目标时，目录读取失败会中止构建。
- IMAP 多目录读取遇到标有 `\Noselect` 或 `\NonExistent` 的目录时，会跳过该目录并给出 `UNSUPPORTED_OPERATION` 警告。单独指定该目录时，查询直接返回该错误。若打开目录只收到 `NO`，后续 `LIST` 确认目录不存在，则按 `NOT_FOUND` 处理。
- 同一邮箱内，Outlook 实体目录与 `all`、`unread` 视图、Gmail 的多个标签和 IMAP 指向同一目录的多个角色都可能返回相同邮件。列表和搜索按实际返回的邮件 ID 去重。目录在翻页途中失效时，已返回的邮件不会重复，尚未返回的邮件仍可从其他获准目录查到。Gmail 正文复核未通过的候选邮件也可在其他目录重新核验。
- 当一页上游结果因条数或响应大小限制被拆开时，续读按邮件 ID 识别已返回的部分，避免删除或重排前面的邮件后按旧下标跳过后续邮件。拆页记录独立于跨目录去重记录，读完当前上游页后即从后续游标中移除。后续上游分页仍遵循服务商的分页规则。
- Gmail 通过 `messages.list` 取得候选 ID，分批读取元数据和摘要。[4] 首次查询、续读候选和会话查询都按本次读取的元数据核对目录、标签、类别、已读、星标、草稿和时间条件。Graph 使用 SDK 的 `$select`、`$filter`、`$search` 和分页。IMAP 搜索 UID 并只 FETCH 当前页。
- `filter.thread_id` 用于限定会话。Gmail 的 `message_list` 和 `message_search` 都支持该参数。Outlook 仅在 `message_list` 中支持，全文搜索与会话筛选组合使用时返回 `UNSUPPORTED_FILTER`。IMAP 的两个接口都要求服务器声明 `OBJECTID` 或 `X-GM-EXT-1`，否则返回 `UNSUPPORTED_FILTER`。
- 只有 `message_list` 支持用 `filter.related_to` 和 `filter.relation` 指定来源邮件和关联方式。这种筛选方式与 `filter.thread_id` 互斥。
- Gmail 会话查询首次读取每个目录时会固定该目录内获准的候选邮件 ID。续页按 ID 重新核对当前归属和权限，跳过已删除或不再符合条件的邮件。要获取后来加入会话的新邮件，需重新发起查询。
- `message_list` 使用 `related_to` 且邮箱设有目录读取限制时，查询前后都要核对来源邮件的读取权限。来源邮件失效或失去读取权限时，停止该邮箱的关联查询。通过 `job_get` 取回已审批的结果时也会复核来源邮件。复核未通过时，不返回关联邮件及续页游标。某个目标目录不可读时，仍可继续查询其他获准目录。
- Gmail 搜索需要核对正文时，MailCP 先用原始邮件响应中的标签复核目录读取权限和查询条件。响应省略标签列表时，重新读取邮件元数据。权限按目录名称匹配时，复核会重新获取所需名称。只有符合条件的邮件才参与正文匹配，结果摘要采用同一组标签和状态。
- 全文搜索优先使用服务商的索引。Gmail 普通搜索只复核返回的候选邮件，会话搜索在选定会话内核对。主题或摘要未命中时分别检查原始主题、纯文本和由 HTML 提取的文本，任一命中即可，短语不会跨正文拼接。
- 本地复核使用小写转换、连续空白折叠和子串匹配。`10⁴`、`10^(4)`、`10^4`、`104` 是四种字符串。服务商摘要和 HTML 文本提取可能丢失样式，MailCP 不根据排版推断数值，也不解析表达式。
- `message_list` 和 `message_search` 取得候选邮件后，按当前目录名称和 IMAP 服务端声明的角色复核读取范围。显式选中的实体目录和邮件归属都要符合权限。即使 Gmail 邮件还有另一个获准标签，也不会从失去权限的目录返回该邮件。
- Gmail pageToken、Graph nextLink、IMAP UID 扫描边界封装为有签名的短期 cursor，绑定 user/grant、查询哈希、排序及账户状态；Graph nextLink 只能回送给可信 Graph SDK 目标，不可由模型输入任意 URL。
- 跨邮箱和目录的结果按来源顺序分页。去重无需重新查询已处理目录的名称或角色。多邮箱列表或搜索遇到需要重新授权的邮箱时，继续处理其他邮箱，并在 `warnings` 标明故障邮箱。显式排序限定单一来源和后端支持的字段，IMAP 默认按 UID 反向排序。动态邮箱需要固定对象时使用 Selection。后端不支持的查询条件显式返回错误。有界二次过滤报告截断和覆盖范围。
- IMAP 列表、搜索和按查询构建的选择集只发送明确指定的标志条件。省略条件时同时匹配两种状态，显式 `false` 才表示否定。`is_flagged` 优先于 `is_starred`，两者同时指定时须一致。选择已发送或草稿目录本身不增加标志条件。
- IMAP 按 UID 倒序扫描，每次最多跨 500 个 UID。空结果只表示当前窗口没有命中，仍可能有下一页。若 ImapFlow 返回 `false`（服务器拒绝）或 `undefined`（未选中邮箱），按 `UPSTREAM_UNAVAILABLE` 处理。单邮箱读取报错，多邮箱读取按现有规则隔离故障邮箱并返回警告。选择集构建保留上一页断点，在原窗口有限重试，耗尽后任务和选择集失败，不执行后续写入。SMTP 已接受后的副本查重仍可在搜索不可用时尝试追加，不会重发。
- Graph 搜索具有后端上限，无法穷尽时明确 `SEARCH_INCOMPLETE`，不可直接据此执行全量破坏性操作。
- `message_get` 使用显式 ID，默认不改变已读状态。IMAP 使用不会隐式设置 `\Seen` 的抓取方式。正文默认返回清理后的文本，折叠引用不会修改源邮件。客户端不执行脚本或加载远程图片。
- 读取 Gmail 或 IMAP 邮件时，若纯文本缺失、为空或只有空白及零宽空格等不可见标记，MailCP 会将可用的 HTML 清理后转为文本，保留标题中的大小写。回复和转发引用原文时也采用这一规则。Gmail 搜索会分别核对两种正文。请求 HTML 时，若 HTML 缺失或清理后没有可读文字，而纯文本有内容，则返回 `type: "text"` 的纯文本。回退只影响显示和引用，编辑和发送草稿仍保留未替换的空正文部件及正文中的字符。
- 正文读取和审批在生成引用前缀及列表序号前判断是否有可读文字。空引用块和空列表不会阻止回退，用户实际写入的 `>`、`*` 或 `1.` 仍按正文处理。
- Outlook 的附件元数据需要单独读取。设有目录读取限制时，`message_get` 和转发为草稿的预演、审批预览都会在获取附件清单前后检查原邮件的读取权限。复核失败时不展示原邮件内容或附件名。
- 批量获取邮件、附件和目录详情时，单页受请求次数和响应大小限制。`has_more` 为真时，保留原始参数并将 `next_cursor` 作为 `cursor` 传入，继续读取尚未返回的内容。
- Gmail 的目录和标签列表、IMAP 的目录列表按服务商返回的顺序分页。续读时会核对已读或剩余部分的 ID 顺序。删除已读目录后，若剩余部分未变，可从下一项继续。两部分都已变化、无法确定续读位置时，返回 `CURSOR_EXPIRED`，请移除游标重新查询。目录或标签的上游分页结果因响应大小再次拆分时，也采用这一检查。
- Outlook 递归列目录时，如果已排队的子目录消失或拒绝访问，`folder_list` 会在 `warnings` 中返回 `NOT_FOUND` 或 `PERMISSION_DENIED`。即使当前页为空，只要有 `next_cursor`，就可以继续读取其余分支。直接指定的父目录无法访问时仍会报错。
- 权限编辑页会提示 Outlook 目录列表不完整，并保留已加载的目录和已有选择。用户可以继续加载其他分支，后续页面成功加载时仍会保留此前的提示。若仅有特殊目录的用途无法确认，页面会单独说明。
- IMAP 的 `folder_get` 可返回标有 `\Noselect` 的父目录及其层级信息。这类目录不能直接列出邮件。可选目录的邮件计数由 `STATUS` 提供。若服务器返回无具体错误码的 `BAD` 或 `NO`、`NO [CANNOT]` 或 `NO [NOPERM]`，详情保留已取得的目录信息并省略计数。目录不存在、连接故障和认证失败仍返回错误。启用目录读取限制时，MailCP 隐藏计数并跳过 `STATUS`。
- IMAP 读写使用目录引用中的完整路径。如果服务器更改个人命名空间前缀，导致客户端会为原路径补上前缀，MailCP 会返回 `UNSUPPORTED_OPERATION`。请重新列出目录并使用当前引用。根收件箱 `INBOX` 不受前缀变化影响。
- IMAP 默认列出收件箱邮件。按 `inbox` 角色列出或搜索邮件时，也直接打开 `INBOX`。未指定目录的搜索仍会枚举可选目录。服务器拒绝扩展 `LIST` 时，目录名称可通过普通 `LIST` 核对。权限规则依赖服务端角色声明时，仍须取得并核对这些声明。
- `message_get` 的 `raw` 返回所有者登录后可用的临时下载，`mime` 返回服务商提供的完整原始邮件。两种格式每页最多从邮箱读取 10 MiB，单封超限时返回 `PAYLOAD_TOO_LARGE`。下一封超过剩余额度时，用 `next_cursor` 续读。
- `mime` 无需 R2。能无损往返 UTF-8 时返回 `mime.encoding: "utf8"`，否则为 `base64`。按同一邮件 ID 和 `body_offset` 拼接 `mime.content` 后解码。按邮件 ID、偏移和同页已返回内容的实际 JSON 字节数分配剩余空间，响应上限为 128 KiB。每页仍读取完整原件以判定编码和复核内容摘要，变化时该项返回 `CONFLICT`。不跨请求缓存原文。此格式包含所有邮件头和部件，不应用结构化正文的清理、引用折叠或元数据开关。把原始内容视为不可信数据。
- 启用目录读取规则时，`message_get` 逐封核对邮件所在目录。读取原始邮件、附件清单、附件元数据或附件内容时，MailCP 在读取前后都核对来源目录。目录改名或邮件移出允许范围导致复核失败时，该项不返回文件名或内容。
- 跨邮箱续页仍按完整请求校验游标和读取权限。读取确认只考虑续页可能访问的邮箱。`message_list` 和 `message_search` 从游标定位的邮箱继续，`message_get` 和 `attachment_list` 按去重后的邮件顺序继续，`attachment_get` 按附件请求项的原始顺序继续。已读完的邮箱不再触发确认。同一邮箱还有未读完的邮件正文、附件或其他待查目录时，其确认规则仍然生效。
- 创建审批任务前，`message_list` 和 `message_search` 会拒绝同时指定目录 ID 和目录角色的请求。`message_list` 还会拒绝空时间区间、互斥或缺少配对参数的关联条件，以及跨多个来源的显式排序。错误码均为 `INVALID_ARGUMENT`。查询选择集和按查询写入时也会提前校验筛选条件。
- `message_list` 先按未排序的查询确定来源，排除服务商明确不支持的筛选条件和目录角色，并去掉重复来源。账号是否需要重新授权不影响来源计数。只剩一个来源时，再检查服务商能否执行指定排序。若仍有多个来源，预检会拒绝显式排序，即使只有一家服务商支持该排序。
- 例如，Outlook 同时查询 `inbox` 和 `starred` 时只有收件箱可读，可以按收件时间升序排列。跨 Gmail 和 Outlook 按 `is_flagged` 筛选时只有 Outlook 可查。即使 Gmail 在等待审批或翻页时需要重新授权，Outlook 仍可按原顺序续读。
- 单邮箱读取会在创建审批前检查已知的服务商限制。例如，Outlook 全文搜索与会话筛选不能组合，IMAP 不支持显式排序，这些请求会返回 `UNSUPPORTED_FILTER`。IMAP 的星标与标记条件相互矛盾时返回 `INVALID_ARGUMENT`。多邮箱列表和搜索会保留其他可用来源的结果，并为不支持的来源返回警告。
- 目录角色以服务商支持的映射为准。三家服务商都不能用 `custom` 定位具体目录，查询自定义目录请传 `folder_ids`。Outlook 不支持 `starred` 角色，IMAP 不支持 `unread` 角色。单邮箱列表或搜索没有可解析的角色时，预检返回 `UNSUPPORTED_OPERATION`。
- 同一邮箱的查询混合了支持和不支持的角色时，列表和搜索只访问可能可用的目录。每个明确不支持的角色在首页返回一次 `UNSUPPORTED_OPERATION` 警告，不占用分页位置。例如，IMAP 查询 `unread` 和 `inbox` 时，无论角色顺序如何，都直接从收件箱开始读取。续页仍须保留原始查询参数。
- IMAP 同时查询 `archive` 和 `inbox` 时，MailCP 先向服务器查询归档角色。若该次扩展 `LIST` 收到不带具体错误码的 `BAD` 或 `NO`，且读取权限不依赖角色声明，MailCP 对归档目录返回 `UPSTREAM_UNAVAILABLE` 警告，继续读取收件箱。列表第一页可能只有警告，仍需按 `next_cursor` 续读。单独查询归档、按角色核对权限和构建选择集时，角色解析失败仍会报错。
- IMAP 列出或搜索邮件时，按角色定位目录无需通过 `STATUS` 获取邮件计数。解析角色后，MailCP 按原路径核对目录是否仍可打开。若此时扩展 `LIST` 收到上述拒绝，且权限不依赖角色声明，MailCP 可用普通 `LIST` 核对原路径。权限依赖角色声明时，仍须完成严格校验。
- 多邮箱列表和搜索仍校验所有参与邮箱的授权。若提交时就能确定某个服务商不支持筛选条件，或无法解析任何所选角色，该邮箱不触发读取确认，MailCP 也不会读取其凭据或向它发起请求。首页在 `warnings` 中标明邮箱，分别返回 `UNSUPPORTED_FILTER` 或 `UNSUPPORTED_OPERATION`。若该邮箱同时需要重新授权，则优先返回 `REAUTH_REQUIRED` 警告。筛选条件受支持且至少一个所选角色可能可用时，该邮箱的读取确认规则仍然生效。
- 按查询创建选择集或写入时，构建过程无法跳过不支持的来源。MailCP 先按目录、标签、会话等条件确定参与查询的邮箱，再逐个检查服务商是否支持筛选条件和每个指定角色。任一参与邮箱不支持时，在创建审批、选择集和后台任务前返回错误。服务商支持但需要服务器实际配置的角色，仍在执行时核对。
- 需要审批时，列表和搜索的审批页显示本页条数上限、排序方式及首页或续页标记。续页显示页码和游标短编号。页码按实际返回的页面递增，包含空页和受响应大小限制提前结束的页面。
- 同一用户绑定的多个账号使用相同邮箱地址时，审批页在该地址后附上账号 ID。即使本次只操作其中一个账号，或客户端只获准使用其中一个账号，也会显示该账号的 ID。跨邮箱查询按账号分组展示目录路径、标签、类别和排除的邮件。清空回收站时，显式指定的目录也按账号展示。
- 跨邮箱读取附件时，`attachment_get` 的审批明细逐项显示来源邮箱。即使某一页的附件都来自同一邮箱，也会保留该标识。
- 按查询批量写入时，读取审批与后续写入审批均以筛选后实际参与查询的账号为准。按会话或关联邮件筛选时，审批页同时标明来源邮箱。
- 筛选条件每页最多展示 5 个邮箱的明细，可与已选邮件分别翻页。已固定的选择集通常每页展示 10 封邮件。请求涉及超过 10 个账号且显式指定目录、标签或类别 ID 时，每页展示 5 封，给两组邮箱的令牌续期预留预算。批准范围覆盖审批单的所有页面，翻页不改变请求。
- 审批已保存的选择集时，按当前页涉及的邮箱批量读取账号和凭据。Outlook 把同一权限项中账号和客户端规则涉及的多个目录角色合并为一次 Graph 批量查询。两层规则分别判断，任一所需角色缺失时，该邮箱的这项权限不可用。
- 审批页查询 IMAP 邮件主题或附件名称时，同一批次、同一邮箱的邮件共用一条连接，按目录和 UIDVALIDITY 分组读取信封。预览附件名称时一并获取 MIME 结构。准备写入审批时还会读取所引用的附件内容并计算摘要。草稿编辑的附件来源与目标草稿分别复核。
- 审批 Outlook 附件读取或草稿编辑时，审批页通过 Graph 批量查询指定附件的 ID 和名称。读取审批同时显示来源邮件的主题。设有目录读取限制时，查询前后分别批量复核来源邮件的当前目录及所需的目录名称。某个目录不可读时，相关附件保留短编号，隐藏主题和文件名，其他已通过复核的条目仍可查看。
- 展示主题或附件名称前，按最新的目录角色和名称复核读取权限。按名称检查时，已不可选的来源目录无法通过复核。引用失效、邮件不存在或权限不允许时，隐藏对应的主题和文件名，其他可读邮件照常显示。
- 获取已审批的搜索结果时，当前目录权限可能隐藏部分或全部邮件。仍有读取权限且授权版本未变的邮箱会保留 `SEARCH_INCOMPLETE` 等邮箱级警告。即使返回的邮件列表为空，也应检查这些警告。
- `message_get` 和 `attachment_list` 的续页从已校验的游标位置展示剩余邮件。续读同一封邮件时，审批页标明正文起始字符或起始附件序号。文本和 HTML 正文显示本次总字符上限和每封邮件的字符上限。附件清单显示条数上限，读取附件内容时显示字节上限，提取文本时还显示字符上限。
- 如果读取来源邮件或会话本身失败，查询返回相应错误。Gmail、Outlook 和 IMAP 支持的关联方式不同。无法可靠识别转发关系时返回未知，仅凭主题相似无法确认关联。

MailCP 按以下预算控制读取和分页。

| 项目 | 默认 | 上限 |
|---|---:|---:|
| 列表页 | 20 封 | 100 封 |
| 每封摘要 | 200 字符 | 200 字符 |
| 邮件详情单次 ID | 必填 | 20 |
| 普通正文总字符 | 20,000 | 40,000 |
| 单封普通正文 | 8,000 字符 | 20,000 字符 |
| `mime` 每页总量和单封配额 | 各 120,000 字符 | 显式设置 `budget` 的字段沿用普通正文上限 |
| 工具序列化响应 | 128 KiB | 128 KiB |
| 批量结果明细页 | 20 项 | 100 项 |
| 游标有效期 | 15 分钟 | Workflow 生成的邮件列表、搜索、目录列表、标签列表和附件列表游标为 24 小时 |

账号、邮件、目录、标签和附件列表以及邮件搜索都会把分页游标和响应元数据计入字节预算。邮件详情同时统计成功项和错误项，空间不足时从下一条未返回的邮件继续。

- `message_get` 先为邮件头、附件元数据等预留空间，再按字符配额和剩余 JSON 字节数裁剪正文，保留完整的 Unicode 字符。截断时返回 `truncated` 和续读游标。如果仅元数据就超出预算，该项返回 `PAYLOAD_TOO_LARGE`，可减少请求的元数据后重试。续读同一封邮件时，MailCP 核对主题、正文类型和按请求处理后的完整正文。内容变化时该项返回 `CONFLICT`，需要从头读取这封邮件。单独改变已读或星标状态不影响续读。
- `attachment_list` 续读同一封邮件时，核对已返回的附件 ID 及顺序。已读部分变化会返回 `CURSOR_EXPIRED`，需要去掉游标重新列出附件。仅追加新附件时可沿用原游标。
- `attachment_get` 的文本模式按页应用字符和字节上限。前面文件用掉部分额度、剩余额度不足时，下一份文件从新页开始。单个文件的文本超过整页字符上限或响应空间时返回 `truncated: true`。游标按文件续页，要获取完整文件可使用 `resource` 格式。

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
  subject?: string;
  body?: MessageBody;
  mime?: MimeInput;
  attachments?: AttachmentInput[];
  is_read?: boolean;
  idempotency_key?: string;
}
type MimeInput = { content: string; encoding?: 'utf8' | 'base64' } | { file_id: string };
type AttachmentInput = { source: 'existing'; message_id: string; attachment_id: string }
  | { source: 'upload'; file_id: string };
interface MessageUpdateRequest {
  selector: MessageSelector;
  set?: { is_read?: boolean; is_starred?: boolean; is_flagged?: boolean; importance?: 'low' | 'normal' | 'high' };
  labels?: { add?: string[]; remove?: string[]; replace?: string[] };
  categories?: { add?: string[]; remove?: string[]; replace?: string[] };
  content?: { subject?: string; from?: Address; to?: Address[]; cc?: Address[]; bcc?: Address[]; body?: MessageBody; mime?: MimeInput; attachments?: AttachmentInput[] };
  replace_received?: boolean;
  options?: BatchOptions;
}
```

`message_create` 必须显式指定 `action`。结构化新建要求同时提供 `subject` 和 `body`。创建、回复、转发和编辑时可指定发件人、收件人、抄送、密送、主题和正文。`insert` 只向目标账号写入。结构化插入省略 `from` 时使用 `AI Assistant <assistant@ai.invalid>`，省略 `to` 时填入目标邮箱地址。地址数组可传 `[]` 清空。

也可用 `mime` 提交完整邮件，包含邮件头、空行分隔符和正文。与结构化正文和地址字段互斥，完整替换时以提交的 MIME 为准。内联内容默认 UTF-8，二进制可用标准 Base64。MCP 请求体最多 700,000 字节。外部文件可通过下述二进制入口提供，免去客户端生成长 Base64。原始和结构化请求使用同一套作用域、目录权限、审批和投递前复核。

| 后端 | 完整邮件写入 |
|---|---|
| Gmail | [创建和替换草稿](https://developers.google.com/workspace/gmail/api/guides/drafts)、插入和[发送](https://developers.google.com/workspace/gmail/api/guides/sending)使用 Base64URL 编码的 MIME。 |
| Outlook | Graph [创建草稿](https://learn.microsoft.com/en-us/graph/api/user-post-messages?view=graph-rest-1.0)和[直接发送](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0)使用 `text/plain` 和 Base64，MailCP 将编码后的请求体限制在 4,000,000 字节。预演、审批准备和执行都会按追加文件后的完整 MIME 计算 Base64 长度。分段预览中任何一封超限，整个批次都不会进入审批。已有草稿使用结构化 PATCH，拒绝完整替换。 |
| IMAP/SMTP | IMAP 使用 APPEND。SMTP 使用校验后的信封，投递前重新生成日期和 Message-ID，删除投递正文中的 Bcc，保留副本中的 Bcc。 |

仅结构化回复和转发会按来源邮件执行关联操作。自行提交带 `In-Reply-To` 或 `References` 的完整邮件按新建处理，是否归入同一会话取决于服务商。服务商可能重写发件身份、邮件头和正文编码。MailCP 对解析和生成的完整邮件设有 16 MiB 上限。

**文件引用**

- `source: "existing"` 使用同一账号的邮件和附件引用。需要来源邮件读取权限，执行时复核所在目录。结构化和完整 MIME 写入按引用顺序把文件名、类型和完整内容摘要绑定到审批快照。执行时用实际组装邮件的文件复核。回复和转发还会复核引用的原信。新旧文件身份不符、引用的原信变化或旧审批缺少所需附件摘要时，返回 `CONFLICT`，需重新提交审批。Outlook 直接转发使用审批时固定的完整 MIME，执行时复核授权。
- 支持 HTTP 二进制上传的客户端可向 OAuth 所用 MCP 资源追加 `/files?account_id=…&name=…` 后发起 POST，使用同一 Bearer 令牌，文件名按 URL 编码，并发送文件的 Content-Type 和原始字节。需要已连接的授权、目标账号的创建、发件、插入或草稿编辑权限之一，以及私有 `TEMP` 存储桶。返回 `file_id`、文件名、类型、大小、SHA-256 和到期时间。文件仅限对应用户、授权版本、账号和账号授权版本，24 小时到期。使用时重新核对文件内容。审批或重试期间过期、被更换或已不可用时，写入前停止。
- 完整 .eml 使用 `mime.file_id`。附件使用 `source: "upload"` 和 `file_id`。每份上传最多 10 MiB，每封最多引用 10 个附件，引用文件合计最多 10 MiB。文件 ID 不接受本地路径、外部网址、其他产品的文件 ID 或所有者下载的 `resource_id`。
- 提交时用一次 D1 查询取得全部上传登记，逐项核对账号、授权、到期和大小。每个预览段按账号和文件 ID 复用附件摘要及 .eml 解析结果。同一 .eml 兼作原件和附件时共用一次读取。需要分段时，后台继续读取文件并完成预检。免审批写入最迟在执行时解析上传原文并校验发件身份和收件人。写入时重新读取上传文件的操作会再次核对登记及内容摘要。已保存完整转发快照的 Outlook 任务直接发送快照，无需再次读取上传文件。
- 完整 MIME 中的附件随邮件保留。另给非空附件列表时，Nodemailer 将原实体和追加文件包装为 multipart/mixed，空数组会被拒绝。审批显示追加操作和文件的 SHA-256 前 16 个十六进制字符。内联原文随任务密封保存，外部文件由登记记录和完整摘要绑定。

`message_update.content` 使用显式邮件 ID，默认编辑草稿。对 Gmail 或 IMAP 的已收邮件，指定 `replace_received: true`，并确保目标目录同时允许读取、修改、写入和移动，回收站允许写入。MailCP 在原目录生成带有来源标记和新 ID 的邮件，保留未指定的地址、正文和附件，核对写入结果和原件后把原件移到回收站。替换操作不接受草稿、已发送或回收站邮件。[Outlook Graph 的正文和收件人编辑仅适用于草稿](https://learn.microsoft.com/en-us/graph/api/message-update?view=graph-rest-1.0)，发件地址也受上游邮箱约束。

Gmail 和 IMAP 只修改主题或地址时，MailCP 用 Nodemailer 生成要修改的头，保留其他普通头、原始 MIME 正文字节和分段。修改时移除旧的投递和认证证明头，例如 DKIM 签名。插入和已收邮件替换会生成新的 Message-ID 并写入来源标记，原件仍保留在回收站。修改内容可能使原有签名失效。

只换附件时，若无需过滤内嵌资源且能识别原始正文实体，直接沿用它的 HTML、样式和日历部分。在已经定位的 MIME 子部件中，空行可以直接引出无头字段的正文，合法头字段后也可以直接结束部件。后一种情况的正文字节数为零，适用于正文和二进制附件。添加或替换附件时保留原始正文部件，清空附件并将它提升为顶层正文时补齐分隔行。`multipart/mixed` 的正文部件缺少内容类型时使用默认的 `Content-Type: text/plain`。内联或上传的完整邮件仍须提供有效的邮件头和头部结束空行。

只换正文时，用新正文替代原来的纯文本和 HTML，尽可能直接复用未指定的原始附件部件，包括自定义头与传输编码。追加文件或复用原始部件时，MailCP 不对整个输出统一换行，以免改变二进制附件的字节。空正文仍保留相应部件。独立的 .ics 文件属于附件，作为正文备选的日历邀请保留其方法，清空附件不会删除该邀请。

对明确使用 `Content-Transfer-Encoding: binary` 的附件，审批摘要、正文编辑和追加附件都以原始部件的正文字节为准。顶层附件变为子部件时只带入 `Content-*` 头，发件人等邮件头仍留在外层。MailCP 沿 PostalMime 已解析的树定位嵌套部件，按 [RFC 2046 §5.1.1](https://www.rfc-editor.org/rfc/rfc2046.html#section-5.1.1) 接受普通和结束分隔行尾的空格、制表符。分隔行前的一个 CRLF 属于分隔符。兼容仅用 LF 的原件时，按该部件起始分隔行的换行方式移除一个换行，保留附件末尾的回车。

原始部件复用要求分隔行与解析出的子部件数量一致，且能将二进制部件与具体附件对应。缺失结束分隔行、在同一层混用 LF 和 CRLF 且末尾回车归属不明、库已转换内容的日历或内嵌邮件，都无法保证按原始字节复用。PostalMime 将日历列为附件，MailCP 用同一棵 MIME 树识别备选正文。只换附件时直接沿用正文实体限于能明确定位正文的常见 `multipart/mixed` 或 `multipart/related`。其他复杂结构交给 Nodemailer 按解析结果重建，边界、编码、样式或部件头可能改变。需要精确控制时，先读取完整 MIME 再提交完整替换。

局部编辑省略 `content.from` 时保留全部 `From` 作者和独立的 `Sender`。显式修改发件人时移除旧 `Sender`。邮件摘要的 `from` 只显示首位作者，完整邮件头可通过 `format: "mime"` 获取。

投递用的发件地址限于当前账号或其已配置的别名，显式指定的发件名称优先。直接发送完整 MIME 需要唯一的 `From`，可选的 `Sender` 也必须获准，不接受 `Resent-*`。收件人白名单覆盖 To、Cc 和 Bcc。发送 Gmail 草稿时，若未覆盖发件人，也核对独立的 `Sender` 并在审批页列出。发送 IMAP 草稿时按校验过的发件人构造邮件头。

MailCP 在读取正文前、写入新版前、移动原件前分别复核源目录和回收站的权限，刷新所需的目录名称与角色。IMAP 预演和执行都会拒绝缺失标志或已标记删除的原件。只读预演时，若 `EXAMINE` 返回空的 `PERMANENTFLAGS`，MailCP 会把标志保留能力的判断留到执行时。若声明非空，预演会据此提前检查。执行时按可写会话的声明复核，无法保留原标志时在 `APPEND` 前停止。

Gmail 首次写入前读取失败并返回 503 时，任务项标记为 `UPSTREAM_UNAVAILABLE`，可通过 `job_retry` 重试。插入请求的结果不明时返回 `UNKNOWN_OUTCOME`，插入后无法核验或移动原件时返回 `PARTIAL_FAILURE`。后两种情况不会重放写入，请先检查原件和新版。

`message_send.content` 可在本次投递时覆盖 `subject`、`body`、`from`、`to`、`cc` 和 `bcc`。未指定的字段和附件沿用草稿。审批和实际发送均校验合并后的地址。未指定 `from` 且草稿发件地址不属于该账号时，发送会被拒绝。

`message_reply` 和 `message_forward` 的每一项都指定源邮件 ID、正文和 `action`（`draft` 或 `send`），可附带附件。只有 `message_reply` 接受 `mode`。默认的 `single` 使用原邮件的回复地址，`all` 也包含原邮件的收件人和抄送人。`message_forward` 通过收件人字段指定转发对象。IMAP/SMTP 通过 Nodemailer 构造回复关联头、收件人和引用内容。`message_send` 仅接受显式草稿 ID。发送成功表示服务商已接受投递，最终送达取决于邮件服务商。

回复和转发受来源邮件的读取范围约束。MailCP 自行生成引文时，会在读到正文后核对邮件所属目录及其当前权限。需要审批时，执行阶段直接使用通过审批摘要校验的那次读取结果生成引文。来源内容与预览不符时返回 `CONFLICT`，来源不再可读时停止写入。Outlook 原生接口在服务端生成的引文由 Graph 处理。

新建邮件、回复或转发并保存为 IMAP 草稿时，预演和审批准备均检查草稿箱，即使没有设置目录写入规则。每段预检按邮箱查询一次草稿箱，和附件清单共用连接，跳过 `STATUS`。无法定位实体草稿箱时返回 `UNSUPPORTED_OPERATION`，不会进入待审批状态。执行时，MailCP 重新请求 `LIST`，用同一份目录清单定位草稿箱并核对实际写入路径的权限。目录不符合当前写入规则时，不执行 `APPEND`。若写入规则指定了目录角色，服务器必须声明该角色，仅有同名目录不能满足授权条件。

同一角色对应多个 IMAP 目录时，按角色写入优先选择读取时定位的可选目录。没有可选目录时才采用带有 `\Noselect` 标记的实体目录。显式指定的目录 ID 不受该优先级影响。写入草稿前仍可按名称、目录 ID 和服务端声明的角色核对权限。通过检查后，MailCP 直接请求 `APPEND`，由服务器决定是否接受写入。标有 `\NonExistent` 的占位目录不能作为草稿箱。

IMAP 预演和审批准备时，按角色指定的插入目标和同批草稿箱共用一份目录清单，各自核对写入权限。目标角色无法定位时，预演和审批准备会拒绝请求。执行时在实际执行 `APPEND` 的连接上解析目标并核对权限。指定 `folder_id` 或写入 `INBOX` 时，无需为定位角色额外查询目录。若权限规则需要目录名称或角色，仍会核实。Gmail 也会在插入前重新核对目标标签及权限所需的名称。

审批正文预览、转发引文中的主题、引用正文以及下载或重新附加的文件名按 UTF-16 长度截断。若长度上限落在同一字符的两个代理码元之间，MailCP 在该字符前截断，避免出现乱码。

Outlook 转发并直接发送需要审批时，MailCP 在生成审批预览时构造完整 MIME，并将收件人、正文和附件随任务加密保存。审批页展示同一份内容的预览。批准后复查原邮件和所有引用附件的来源邮件，再向原邮件的 Graph `/forward` 提交该 MIME。原邮件有有效的 `Message-ID` 时，用它填写 `In-Reply-To` 和 `References`，否则省略这两个头。提交时检查最终编码请求体的 4 MB 上限。副本最多保留 7 天，其到期前 5 分钟停止接受新批准，为任务执行留出时间。

结构化编辑时，省略 `content.attachments` 会保留已有附件，传入空数组清空附件，非空数组替换附件。Gmail 与 IMAP 编辑草稿时保留 `Reply-To`。IMAP 替换草稿时保留可写的邮件状态和自定义关键字，发送时保留内嵌图片的 `Content-ID`。

审批页逐封标明直接发送、保存草稿或写入邮箱。直接插入邮件时单独显示目标邮箱和目录，并列出实际写入的发件人、收件人、抄送和密送地址。修改标签和类别时分别显示添加、移除、替换或清空操作。编辑草稿时，新主题和替换正文的操作单独列出。通过 `message_update.content` 或 `message_send.content` 清空收件人、抄送、密送、主题或正文时，审批页会标明清空的字段。读取、替换和发送附件时，文件名旁的短编号用于区分同名附件的来源。

按邮件 ID 提交批量修改、永久删除或创建选择集时，审批页按请求顺序去重，每页列出 5 封邮件。每封邮件都有短编号，便于区分同名邮件。实时查询的主题和附件名只在当前读取权限允许时显示。Outlook 按目录限制读取时，列出附件前后都会核对来源邮件所在的目录。批量管理标签和类别时，审批人可以翻页核对每项操作所属的账号、原名称及变更。

`message_create` 批次中有插入操作通过目录 ID 指定目标时，审批页按提交顺序每页展示 5 项，仅解析当前页的目录路径。同一邮箱的目录共用一次查询，混合批次中的草稿、发送和插入操作保留各自的收件人和内容。批准一次覆盖整个批次。

审批页逐项显示收件人、抄送和密送的名称与邮箱地址。没有名称时只显示地址。编辑草稿时，如果请求明确清空某一组收件人，审批页会标明清空该组。

编辑邮件或发送已有草稿时，如果指定了 `content.body`，审批页按每封邮件最终的正文预览标注操作。图片被过滤且未留下文字或其他可见内容时显示「清空正文」。保留了内嵌图片、替代文字或其他正文时显示「替换正文」。省略 `content.body` 时不标注正文变更。

编辑 Gmail 或 IMAP 草稿、替换已收邮件时，如果新 HTML 正文含图片且未指定 `attachments`，审批页按每封原信实际保留的内嵌附件过滤图片，再生成文本预览。保留的图片显示替代文字，无可读替代文字时显示 `[inline image]`。没有内嵌附件时，普通 HTML 清理会把图片替换为其替代文字。批量编辑仍只需批准一次。

分段准备逐封审批时，已保存的预览数量必须与已检查的目标数量一致。旧任务缺少前一段的图片预览时，任务以 `CONFLICT` 结束，须重新提交。这样可避免将后续邮件的预览错配给先前的目标。预演不保存审批内容，不受此检查影响。

写入前，MailCP 用本次重建邮件的原始 MIME 复核审批时过滤后的 HTML 和其中引用的图片。引用失效、图片内容改变或旧审批缺少所需快照时，返回 `CONFLICT`，须重新提交。未被引用的附件发生变化且不影响过滤结果时，沿用当前附件。免审批编辑无需快照。

审批页将清理后的 HTML 放入无权限的 `sandbox` iframe，由浏览器排版。预览文档的 CSP 禁止外部资源、脚本、表单和基址修改，不渲染图片，允许的链接目标以不可点击的文字列出。纯文本正文或文本摘要最多 1,000 个 UTF-16 代码单元，HTML 源码预览最多 4,000 个，截断会提示。预览只供核对，投递内容取自原件或本次请求，绝不从预览反向生成。

`sanitize-html` 负责 HTML 允许列表和内嵌图片引用过滤。`html-to-text` 仅用于请求纯文本、回退、摘要、搜索和引文。列表编号、表格、代码缩进和上下标等格式由浏览器按保留的 HTML 属性和行内样式显示，纯文本提取不保证还原版式。旧审批保存的文本预览仍按转义后的文本显示。

需要审批的 Outlook 直接转发以清理后的正文决定是否引用原信。若原信只含空段落、空白或没有匹配附件的图片，审批页、纯文本和 HTML 均省略引文及其原发件人、时间和主题。是否引用原信不影响转发邮件自身的主题和关联邮件头。

原信含 HTML 时，转发人新增的纯文本说明会经过 HTML 转义，并在 HTML 正文中用 `white-space:pre-wrap` 和显式换行保留缩进与行边界。新增的 HTML 说明按普通 HTML 清理规则处理。

转发引文中的内嵌图片须匹配原信附件。审批页和生成的纯文本用图片的替代文字表示该图片，若缺少可读的替代文字，则显示 `[inline image]`。只有这类图片的原信也会保留引文，HTML 正文继续使用对应的 `cid:` 引用。

草稿包含作为正文的日历邀请时，即使指定了 `content.body`，审批页仍单独显示日历方法和经过转义的日历文本预览，合计最多 1,000 个 UTF-16 代码单元，截断时显示省略号。日历正文不会再列为附件。独立的 `.ics` 文件即使与日历正文同名，仍会列入附件清单。发送草稿和提交完整 MIME 时使用这份日历预览。

Gmail 的审批快照核对完整原稿。IMAP 的审批附件列表来自实际用于组装邮件的 MIME 部件。草稿包含附件、日历邀请或本次发送要保留的 HTML 正文时，IMAP 将原始 MIME 摘要计入审批快照。同名等长附件的内容、预览范围外的日历内容或预览文本相同的 HTML 格式发生变化，投递前都会返回 `CONFLICT`。无附件和日历邀请且本次发送会替换正文时，原稿的 HTML 格式不会单独触发这项检查。旧版审批若缺少所需摘要，需要重新提交。执行已审批的 IMAP 草稿发送时，MailCP 还会核对最终读取的原稿与本次审批复核读取的原稿是否一致。

发送 IMAP 草稿时，审批和 SMTP 投递使用相同的规则解析原稿与覆盖字段。即使 IMAP 信封摘要省略了部分收件人，原稿中保留的收件人、抄送和密送也会显示在审批页，并参与最终的白名单校验。

新建、回复和转发邮件时，审批页显示实际使用的发件地址和名称。显式指定的发件名优先于账号默认名称。发件地址与账号地址不同时，每封邮件的审批明细都会列出所属账号，便于区分共用发件别名的邮箱。发送已有草稿时，审批页还会列出草稿指定的回复地址（`Reply-To`）及其显示名称。省略 `content.from` 时，Outlook 和 IMAP 优先使用账号配置的发件名，否则沿用草稿中的发件名。Gmail 保留草稿的发件人。

新建、回复和转发保存为草稿且需要审批时，若省略 `from`，任务在预览前记录提交时的账号地址和默认发件名。账号当时未设置默认名，草稿就只保存地址。请求显式提供 `from` 时沿用指定的地址和名称，只提供地址也不会补上默认名。分段预览、批准后执行及失败重试都沿用同一发件人。旧审批若未保存草稿发件人，无法确认审批时的名称，须重新提交。对外投递仍要校验发件地址和发件权限。

任务按邮箱单独保存审批使用的默认发件人，`message_create.items[].idempotency_key` 仍按客户端提交的字段判断请求是否相同。在幂等记录有效期内，同一授权下原样重提已成功的草稿，即使账号默认名已变，也会复用已有结果。把省略的 `from` 改为显式指定，即使与先前的默认值相同，也属于不同请求，沿用同一键会返回 `IDEMPOTENCY_CONFLICT`。

新版新建、回复、转发任务在计划中记录 `senderNamePriority: "request"`。旧计划缺少该标记时，若原账号发件名与显式请求的名称不同，审批、执行或重试会返回 `CONFLICT`，需重新提交。名称一致的旧任务仍可继续。

兼容判断保留到所有旧版提交入口都停止生成旧计划，并确认没有仍能执行的旧任务为止。核对范围包括分段预览、待审批、已批准排队、执行中以及仍可重试的失败任务。待审批最长 7 天，进入可重试的失败状态后，重试窗口从任务最后更新时间起算 24 小时。再次执行后若仍有可重试的失败项，按新的更新时间计算。不能仅按升级日期推算清理时间。已清除执行载荷的历史记录无需等待删除。

发送已有草稿前，MailCP 会检查服务商授权能否读取并发送原稿。客户端只需 `mail.send`，无需另授 `mail.read`。可通过 `account_get` 或 `account_list` 的 `capabilities.message_send` 判断是否支持。服务商授权仅支持发送新邮件时，仍可将 `message_create` 的 `items[].action` 设为 `send`，提交 `message_send` 则返回 `UNSUPPORTED_OPERATION`。

- Gmail 需要[读取邮件元数据](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get)、[列出草稿](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/list)、[取得原稿](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/get)和[发送邮件](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send)的权限。常见组合包括 `gmail.readonly` 加 `gmail.send`、`gmail.modify` 或完整邮箱授权。
- Outlook 除了[发送邮件](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0)所需的 `Mail.Send`，还需 `Mail.Read` 或 `Mail.ReadWrite` 来读取正文和[附件清单](https://learn.microsoft.com/en-us/graph/api/message-list-attachments?view=graph-rest-1.0)。`Mail.ReadBasic` 无法满足这一要求。

发送 Outlook 和 IMAP 草稿时，MailCP 先检查整批请求的本地授权。若未指定 `content.from`，需要审批时从审批快照取得草稿发件名，免审批时在创建任务前按邮箱批量查询草稿发件名。Outlook 按请求顺序保留各批次中查询成功的结果。单封草稿或单个邮箱的上游查询失败不影响其他查询成功的草稿。

IMAP 按目录只读查询，在同一次请求中获取信封摘要和 `From` 头。预查询和投递都优先解析原信的 `From`。取得发件地址但没有显示名时，记录为已确认无名。服务器返回了草稿记录但未提供有效的 `From` 时，即使信封中有名称，也会在同一连接和目录中对这些草稿批量补查一次完整邮件头，不下载正文。补查仍未取得有效的 `From` 时，才使用信封中的发件名。

补查后仍只有无名的信封地址时，MailCP 单独记录信封无名，原信显示名仍为未知。投递时若原信有 `From`，使用原信信息。若原信也缺少 `From` 且没有账号默认名称，信封从无名变为有名会触发 `CONFLICT`。两次都未取得原信发件人头时，无法比较原信显示名的变化。实际发件地址始终受账号地址及已配置别名限制。

使用账号默认发件名投递 Outlook 或 IMAP 草稿前，MailCP 逐封比较提交时和投递时的有效发件名。若在排队或读取草稿期间清除了默认发件名，且请求未覆盖发件人，投递前按本次读取的草稿原始发件名复核。有效名称改变时，该项返回 `CONFLICT`。同步发送转入后台、自动重试和手动重试都沿用提交时的基准。草稿没有显示名也属于确定的结果。若提交时未能读取草稿发件名，执行和重试时要求账号默认发件名保持不变。

Outlook 发送已有草稿时，先读取附件清单，再按每组最多 20 个附件向 Graph 请求内容，按清单顺序组装邮件并保留内嵌图片的 `Content-ID`。所有附件都读取成功、总大小符合限制且草稿版本一致时才提交投递。

调用 Gmail、Graph 或 SMTP 发件接口前，MailCP 逐封复核客户端授权、邮箱与发件配置、任务归属和取消状态。准备草稿或附件期间已经生效的取消会阻止投递。已经交给服务商的发送请求无法通过取消任务撤回。

SMTP 接受新邮件、回复、转发或已有草稿后，MailCP 在原 IMAP 连接上定位「已发送」，优先使用服务器声明的 `\Sent`，否则按常见目录名匹配。核对写入目录规则后，若服务器允许搜索，会先按本次投递的 `Message-ID` 查找服务商已保存且未标记 `\Deleted` 的副本。找到后直接复用，保留其已读或未读状态。查不到或无法搜索时，用 `APPEND` 写入带 `\Seen` 的副本，保留投递时的消息 ID、日期、关联头和附件。密送地址保留在 MailCP 追加的副本中，SMTP 投递的邮件头不含密送地址。服务商延迟归档、改写消息 ID 或不允许搜索时仍可能出现重复副本。

找不到目标目录、目录规则禁止写入或无法确认保存时，结果保留 `accepted: true` 并附上 `SENT_COPY_UNCONFIRMED`，任务不会因此再次投递。发送已有草稿时，只有确认副本存在、IMAP 支持按 UID 清除且原稿内容未变，MailCP 才会删除原稿。主动保留原稿时返回 `DRAFT_RETAINED`。复核原稿失败或删除未获确认时返回 `DRAFT_CLEANUP_UNCONFIRMED`。

有发送权限但无法读取原稿时，`job_get` 会在已接受投递的任务项中保留上述三类提示和部分收件人被拒绝的 `PARTIAL_FAILURE` 提示。受限视图只显示操作结果和已知的拒收人数，隐藏邮件引用、地址及服务商原始说明。

发送时，`to`、`cc` 和 `bcc` 中至少要有一个收件人。可以只填写密送地址。回复时先按回复模式和源邮件确定默认收件人，再检查最终的收件人列表。保存草稿时可以留空。Gmail 和 IMAP 的回复需要源邮件的 `Message-ID`，转发不要求这个头。Outlook 通过源邮件的 Graph ID 发起回复。

标签 `replace` 仅替换对应可变分类集合，不清除系统状态标签，且不能与 `add` 或 `remove` 同时使用。Gmail 允许新建标签，系统类别只能分配给邮件。Outlook 允许新建类别和更新颜色，不能重命名已有类别。`message_copy` 在同一邮箱内创建独立副本。

修改 Gmail 邮件时，`labels` 只接受用户标签，`categories` 只接受可分配的系统类别。要修改星标，请使用 `set.is_starred`。预演和写入审批准备按邮箱核对标签清单。仅修改类别时，MailCP 在本地校验类别 ID。执行时再次校验。

按邮件 ID 批量替换或清空 Gmail 标签时，如果设置了目录读取限制，预检会从批量元数据中取得每封邮件的原有标签，比较替换前后的可读范围。如果移除标签会让客户端读到原本不可读的邮件，预检会拒绝该操作。执行时仍逐封复核当前标签。

Gmail 在目录权限检查后，按已核对的来源目录执行同邮箱移动、软删除、恢复、永久删除和邮件更新。如果写入前读取的目录集合与授权检查时不一致，该项返回 `STALE_REFERENCE`。已读、星标等状态变化不算目录变化。

跨邮箱移动用 `destination.folder_id` 指定 Gmail 或 IMAP 目标目录。MailCP 检查源端的读取和永久删除权限，以及目标端的写入权限，并遵循各自的目录范围和审批规则。先写入目标并记录成功回执，再清理源邮件。仅有插入权限的 Gmail 目标使用回执中的标签核对落点。无法确认写入结果时保留原件。查询和选择集形态的移动还需读取候选邮件。

使用 `destination.folder_id` 的移动进入写入审批时，审批页显示目标邮箱地址及目录路径。逐封明细列出来源邮箱，标明同邮箱移动或跨邮箱复制。只有跨邮箱移动的条目会提示确认写入后永久删除原件。

用显式邮件 ID 提交 `message_move` 时，MailCP 先按原请求核对幂等键，再按首次出现的顺序去重。每批的 `movePlan` 保存共用目标、来源目录和各来源邮箱的移动方式。每封邮件沿用原任务项的引用、序号和进度。预演、审批、执行和重试都按该项的来源邮箱取得移动效果及对应权限。同邮箱移动需要 `mail.move`，跨邮箱移动需要源端的 `mail.read` 和 `trash.purge`，以及目标端的 `mail.insert`。同一批可以同时包含两类操作。

预演返回结果或生成审批时，MailCP 核对客户端授权修订和涉及的邮箱授权版本，包括只接收副本的目标邮箱。按角色指定的目标仍在各邮箱内解析，执行时继续复核目录权限和邮件归属。Gmail 审批列出存在时才会移除的额外标签，实际移除取决于写入前的标签。IMAP 同邮箱移动以服务器回执为准。确认移动成功却未取得新引用时，旧选择集中的对应成员会失效，需要重新查询。跨邮箱移动在写入副本后记录回执，清理原件若遇到可重试的错误，会先复核该副本再继续清理。

查询、选择集和缺少 `movePlan` 的在途旧任务继续使用已保存的目标和目录参数。旧审批凭据、目标副本回执及已完成项保持原样。停用所有旧提交入口并确认旧任务均无法继续预演、审批、执行或重试后，才可要求所有显式 ID 移动都带有 `movePlan`。查询和选择集仍须保留按实际命中账号判断移动方式的逻辑。

### 5.5 文件夹与回收站

目录审批每页展示 5 项操作。移动和复制逐项列出来源路径和目标父目录，移到顶层时显示“根目录”。同一页内，Outlook 按邮箱合并目录查询，共享父目录的查询结果。无法取得完整路径时，页面保留目录 ID 和可确认的路径部分。

- IMAP 按角色授权以服务端声明为准，Outlook 按 Graph 返回的特殊目录 ID 授权。任一选定角色缺少声明或对应目录不存在时，该邮箱的对应权限项关闭，白名单和黑名单均适用。可单独编辑该邮箱的权限，改选明确的目录 ID。[IMAP 特殊用途目录规范](https://www.rfc-editor.org/rfc/rfc6154.html#section-2)
- IMAP 定位目录时优先使用已声明的角色。缺少声明时，目录列表和按角色定位的操作可以从顶层或 `INBOX` 下的常用名称中选取唯一符合条件的目录。名称匹配不能用于按角色授权，也不能证明永久删除所需的回收站归属。
- Outlook 复制目录时检查源目录树的读取权限、目标父目录的写入权限，以及每个接收邮件的副本目录的写入权限。每项都必须提供 `parent_id`，复制到邮箱根目录时显式传入 `parent_id: null`。启用相关目录规则时，执行前会固定获准的目录和邮件清单。按名称授权时，写入前会用 Graph 返回的当前名称复核。名称查询和按 ID 写入各用一次 Graph 请求。审批使用提交的目录清单，各项在执行前单独核验。批量 `dry_run` 默认逐项在后台预演，使用 `job_get` 查看检查结果。超出单次预算时会在创建副本前拒绝。副本已创建、后续复制失败时返回 `PARTIAL_FAILURE`。副本 ID 以 Graph 响应为准。[Graph 目录复制](https://learn.microsoft.com/en-us/graph/api/mailfolder-copy?view=graph-rest-1.0) · [Graph 邮件复制](https://learn.microsoft.com/en-us/graph/api/message-copy?view=graph-rest-1.0)
- 普通目录操作按权限规则和服务商能力执行。IMAP 可以向实体目录执行 `APPEND`，也可重命名能打开的特殊用途目录。`INBOX` 按协议保留。目录移动不得形成循环，文件夹复制要求后端提供等价操作。[IMAP RENAME](https://www.rfc-editor.org/rfc/rfc9051.html#section-6.3.6) · [IMAP APPEND](https://www.rfc-editor.org/rfc/rfc9051.html#section-6.3.12)
- `folder_delete` 在删除前检查目录是否为空。IMAP 只删除没有子目录的空目录。Outlook 和 Gmail 递归删除时，整棵目录树都不能有邮件。Gmail 递归删除最多处理一个根标签和 20 个子孙标签。执行时先核对整棵树的标签 ID、路径和邮件数，再由深到浅删除。若部分标签已删除、后续删除失败，返回 `PARTIAL_FAILURE`，调用方应重新列出目录核对结果。
- 目录删除的审批要求由目录管理权限决定。批量预演或审批准备超过单次请求预算时，`auto` 和 `async` 返回 `accepted`，调用方可用 `job_get` 查看后续进度。预演不删除任何目录。批量同步执行时，若剩余预算不足以处理下一棵 Gmail 标签树，任务会在修改这棵树前转入后台。
- `message_delete` 必须执行软删除。IMAP 没有可定位的回收站时返回错误。普通移动、软删除和恢复优先使用原生 `MOVE`。没有原生移动能力时，必须支持 `UIDPLUS` 才能执行。MailCP 先请求 `UID COPY`，收到确认后才标记源邮件并按 UID 清除。复制未获确认时停止操作，返回 `UNKNOWN_OUTCOME`。复制确认后若源邮件清理未获确认，返回 `PARTIAL_FAILURE`，并保留 `COPYUID` 中的目标引用。没有映射时目标引用标为 `unresolved`。这两种情况均不会重放复制。
- `trash_restore` 仅接受回收站中的邮件。Gmail 调用原生 `untrash`，须省略 `destination`。Outlook 和 IMAP 必须指定回收站以外的目标目录。用 `folder_id` 恢复时，预演和写入审批准备会按邮箱核对目标是否为回收站。IMAP 按角色指定目标时也会检查解析出的目录，包括同一目录具有多个角色的情况。普通移动和复制不做这项检查。Outlook 的“全部邮件”和“未读”是虚拟视图，不能作为移动、复制或恢复的目标。
- 同邮箱移动、软删除以及 Outlook 和 IMAP 的恢复使用相同的读取范围判断。满足操作和目录权限时，可以移动在源目录和目标目录均不可读的邮件。
- Outlook 同邮箱移动、复制、软删除、恢复、修改状态或编辑草稿时，如需核对来源目录，写入请求的 Graph 路径也包含核准的目录 ID。写入前若再次读取邮件并发现来源目录已变，操作会返回 `STALE_REFERENCE`。永久删除请求使用核实的回收站 ID，跨邮箱移动清理原件时使用删除前最后核实的源目录 ID。
- `trash_purge` 处理回收站中的邮件，`trash_empty` 先冻结删除范围。两个操作都使用「永久删除」的目录规则和确认设置。IMAP 的回收站资格以服务器对可选目录声明的 `\Trash` 为准。组织合规留存和备份由邮件服务商管理。
- `trash_empty` 指定 `folder_ids` 时，每个选定邮箱都要提供回收站目录。Gmail 直接核对该邮箱的固定 `TRASH` 标签，Outlook 和 IMAP 按邮箱核验。提交时预算不足的核验由后台任务分段完成。预演和实际执行都会先确认全部目录合格，再开始列出邮件。
- 对于服务商原生草稿删除无法安全移入回收站的情形，不以 `message_delete` 隐式永久删除草稿；明确报告限制，待独立授权策略决定如何处置。

## 6. AI 消息：直接写入邮箱

这是普通 `message_create(action='insert')` 的应用，不新增 AI 专用消息工具。目标默认明确指定收件箱，初始未读。使用统一 MIME 构造库生成正文、附件及唯一 Message-ID。

```json
{
  "items": [{
    "account_id": "9d403d33-4522-418f-95b0-05428aa9bc3c",
    "action": "insert",
    "destination": {"folder_role": "inbox"},
    "from": {"name": "研究助手", "address": "research@example.org"},
    "to": [{"address": "team@example.org"}],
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

直接插入的邮件和替换已收邮件生成的新版均带有 `X-Email-MCP-Origin: ai` 和独立的 `Message-ID`。调用 `message_get` 时指定 `format: "metadata"` 和 `include_headers: true`，即可在 Gmail 或 IMAP 返回的 `headers` 中查看服务商保留的 `x-email-mcp-origin`。该标记和自定义地址均不能证明消息来源。MailCP 不生成 DKIM、SPF、Received 或 Authentication-Results 等投递证明。

用户通过 IMAP、Graph 或服务商原生客户端同步查看。直接写入不保证触发正常收信推送；已读也不等于用户确认任务完成。用户回复该邮件不会自动回传 AI，不包含独立双向聊天服务。

## 7. 批量操作与任务执行

### 7.1 统一选择器

```ts
type MessageSelector =
  | { type: 'ids'; message_ids: string[] }
  | { type: 'query'; account_ids: string[]; filter: Omit<MessageFilter, 'account_ids'>; exclude_ids?: string[]; max_count?: number }
  | { type: 'selection'; selection_id: string };
```

通用选择器适用于状态修改、标签/类别、移动、复制、软删除、恢复和永久删除。发送、回复、转发、创建和邮件内容更新必须显式指定对象/内容，禁止对搜索结果隐式外发。文件夹与分类管理使用显式 `items[]` / `ids[]`，不需要通用查询选择器。

`query` 必须指定至少一个账号。`exclude_ids` 只接受所选账号的有效邮件引用，在创建选择集或审批任务前校验。搜索阶段检查读取权限，固定目标后再检查实际命中的源账号和实际使用的目标账号的操作权限，并按有效策略判断是否需要写入审批。空过滤器会在选定的账号内查询全部邮件，固定目标后可通过 `job_get` 查看预览。`max_count` 设置目标数量上限。无法确定完整集合时，只有显式设置上限的查询才能继续执行。

按查询或选择集提交写入时，先校验目录、标签和类别的引用类型。同一标签或类别不能同时添加和移除。实际命中的每封邮件仍需逐项核对引用所属账号。

Workflow 构建选择集时每页请求 12 封，最多扫描 16,667 页，最多选中 20,000 封不同的邮件。重叠目录、过滤后为空的页和服务商返回的短页都占用扫描页数。每页只按候选 ID 查询选择集成员的原始引用和当前引用，移动前后的同一封邮件只计一次。构建过程中不需要维护交互式列表的跨目录去重历史。

未指定 `max_count` 时，选满 20,000 封后仍会核对余下的结果。只有重复项时可返回完整集合。发现额外的不同邮件、达到扫描上限仍有下一页，或上游未能完成查询时，选择集标为 `complete: false`，使用它执行全量写入会返回 `SEARCH_INCOMPLETE`。显式指定 `max_count` 时，达到设定数量即可停止，截断的选择集标为 `capped: true`。

### 7.2 Selection：固定集合

Selection 是有 TTL 的邮件引用集合，不保存正文。支持 `building → ready / failed → expired` 状态，大规模构建可返回 job_id。以枚举结束时形成的引用集合为操作目标，不承诺邮箱跨页扫描期间具有事务一致性。预览显示实际固定后的数量和样本；受服务商搜索限制的集合标记 incomplete，不可冒充全量。

含 IMAP 来源的列表和搜索游标绑定查询版本。构建选择集时，工作流在每页断点中保存同一版本，完成构建时将版本写入 `query_hash`。尚未扫描的任务可从第一页开始。旧版已扫描的断点即使没有下一页游标，也会以 `CURSOR_EXPIRED` 结束，需重新创建选择集。

旧版 `ready` 查询选择集只保留查询摘要，无法还原当时省略了哪些筛选项。新版按来源账号识别这些集合，含 IMAP 的混合查询、零命中和限量查询也需要重建。显式 ID 集合和没有 IMAP 来源的查询集合仍可使用。关联旧集合的任务不能继续审批、写入或重试。对失效的待审批任务，按原幂等键重提和两种 `job_get` 查询均返回 `CURSOR_EXPIRED`，可用 `job_cancel` 取消。已有写入结果仍可查询，系统不会自动重放。升级前的处置见 [升级已有实例](../README.md#升级已有实例)。

手动删除和定时清理在解除任务关联前，将旧 IMAP 查询版本记入关联任务的 `result_scope`。独立建集、按查询写入和预演产生的选择集都适用。即使创建任务先过期，`job_get` 也不会重新给出这些集合的完成摘要和已审批成员页。若集合在升级前已被删除，新版可凭同一授权下保留的 `selection_create` 任务、来源账号和结果中的集合 ID 识别旧结果。若连建集记录也已清除，或旧写任务未保存集合 ID，则无法从孤立的历史页可靠判断来源。

按邮件 ID 创建选择集时，MailCP 按邮箱批量核对受目录规则限制的邮件。只有全部通过才能创建。请求预算不足时返回 `SEARCH_INCOMPLETE`，调用方可减少单次提交的 ID 数量。读取成员和取回已审批的结果时，按当前权限复核原始引用和当前引用。Gmail 和 Outlook 每组最多核对 20 封，IMAP 按目录和 UIDVALIDITY 分组。

`selection_get` 的首页和续页都按本页候选成员的原始引用和当前引用判断读取确认。`selection_create` 引用已有选择集时遵循相同的首页规则。审批页显示选择集总数和本页候选成员的序号，序号从 1 开始，跳号时分段展示。用于判断是否还有下一页的额外记录不参与审批。页面没有成员时，按选择集的邮箱范围判断是否允许读取整体状态。

MailCP 在同一笔 D1 事务中读取选择集的成员总数、构建状态和本页成员。需要审批时，审批预览和批准后返回的本页内容都以提交时的这份快照为准。等待审批期间追加的成员留给续页，续页按其涉及的邮箱判断是否需要确认。提交时为空的页面仅返回当时的选择集状态，调用方可重新请求首页查看构建进度。

审批期间移动邮件使已审成员的引用发生变化时，首页的成员校验会返回 `CONFLICT`。续页先校验游标，选择集版本已变化时返回 `CURSOR_EXPIRED`。此时需从首页重新读取。

`selection_get` 按成员顺序返回已完成权限复核的记录。启用目录读取限制时，如果上游确认邮件已删除或无权读取，隐藏对应引用。上游服务暂时不可用时返回错误。取回有效审批结果时，如果授权范围和账号版本未变，`job_get` 保留已审批的选择集摘要和分页信息。即使本页所有引用都已不可见，调用方仍会收到摘要和空的 `items` 数组。选择集删除后仍可查看获准的历史页，此时 `has_more` 为 `false`，不再提供续页游标。

`selection_get` 和 `job_get` 的 `limit` 是每页条数上限。权限复核达到请求预算，或再放入一条记录会使响应超过 128 KiB 时，本页提前结束。需要审批的读取还会为任务信息预留空间。若 `has_more` 为 `true`，保持原请求的 `limit`，将 `next_cursor` 作为 `cursor` 传入，从最后一条已返回记录之后继续。

要将所有 GitHub CI 通知标记为已读后归档，可以先创建选择集，再依次执行 `message_update` 和 `message_move`。这样即使未读状态改变，归档仍会处理同一批邮件。操作成功后，按上游确认的 ID 映射更新当前引用，保留原始成员记录。确认原件已移除且无法继续使用原邮箱的引用时，成员标为失效。操作失败时保留原引用，因为 `NOT_FOUND` 或 `STALE_REFERENCE` 也可能指来源标签、目标目录或附件。

同一授权下，`building` 和 `ready` 选择集都会跟踪已收录邮件的引用变化。当前引用改变或失效时，选择集版本递增。构建器在计算剩余名额前，按原始引用和当前引用去重。例如，收件箱里的邮件被移到尚未扫描的归档目录后，扫描归档时不会按新 ID 再收录一次。

查询构建任务在同一笔事务中提交分页进度、成员和总数。只有当前 Workflow 实例可以从最新进度继续追加。如果读取本页后、提交前选择集版本发生变化，构建器保留原进度，下一步重新读取该页。任务交接后，旧实例迟到的结果不会写入选择集。构建前的读取审批被拒绝、取消或过期时，选择集从 `building` 转为 `failed`。单独拒绝读取该选择集的请求不会中止构建。

活动任务引用的选择集会延长保留时间，任务结束前不能删除。待审批的读取也受此保护。读取与写入可以同时提交，同一选择集一次只接受一个活动写任务。新建和重试写任务共用这一限制。已有写任务时，重试返回 `CONFLICT`。选择集被删除或过期后，可重试项数为 0。

`job_retry` 只重试仍指向原目标的有效成员。若候选成员在权限复核期间失效或更换了引用，入队时整批返回 `CONFLICT`，原任务保留失败记录。其他成员的引用变化不影响本次重试。

### 7.3 批量流程

```mermaid
flowchart TD
    A[提交批量操作] --> B[身份 / Scope / 账户 / Capability 校验]
    B --> C[解析选择器或显式目标]
    C --> D{请求预演?}
    D -->|是| P{预演执行方式}
    P -->|同步| S[直接返回预演]
    P -->|异步| Q{查询预演需要读取审批?}
    Q -->|是| R[返回待批准任务与确认链接]
    R -->|用户批准| W
    R -->|拒绝或过期| X[结束预演]
    Q -->|否| T[返回 job_id 和 dry_run]
    T --> W[Workflow 执行只读检查]
    W --> V[通过 job_get 查看预演结果]
    D -->|否| U[固定目标集合并计算数量和样本]
    U --> E{需要写入审批?}
    E -->|需确认| A1{邮件预览需要分段?}
    A1 -->|否| F[返回待批准任务与确认链接]
    A1 -->|是| A2[返回 job_id，Workflow 分段准备预览]
    A2 -->|全部检查通过| A3[通过 job_get 获取确认链接]
    A3 -->|用户批准| I
    F -->|用户批准| I
    E -->|可执行| G{检查执行模式、选择器和预算}
    G -->|允许同步| H[保存任务并同步执行]
    G -->|后台执行| I[持久化 Job + Workflow]
    G -->|显式同步且无法开始| Y[返回 INVALID_ARGUMENT]
    H -->|需要延期或续跑| I
    H -->|执行结束| J[逐项结果与汇总]
    I --> K[按账户 / 文件夹 / 后端分片]
    K --> L[检查取消 / 授权 / 幂等记录]
    L --> M[SDK 调用 + 结果对账]
    M --> N[持久化进度与失败项]
    N -->|下一片| L
    N -->|结束| J
```

Outlook 批量目录复制默认在后台逐项预演，查询型预演也在后台执行。任务列表、状态轮询和取消结果都以 `dry_run: true` 标记预演任务。取消时保留已记录的检查结果，尚无结果的项目标为跳过。

指定多个邮件 ID 修改状态、同邮箱移动或复制邮件、永久删除回收站邮件时，预演和审批准备按邮箱批量查询所需的来源目录。Outlook 合并目录名称查询。IMAP 用同一份目录清单匹配本段中的来源名称。多封邮件共用目标目录时，每个邮箱在本段内只需定位一次目标目录，仍逐封判断移动后的可读范围。写入前重新复核当前目录权限，永久删除时还要核对回收站归属。

同邮箱移动、复制、软删除和恢复邮件时，预演和写入审批准备按相同规则核对目标目录的写入权限。无论使用邮件 ID、已保存的选择集还是查询条件，都按实际命中的邮箱核对。按角色指定目标时，各邮箱分别解析自己的目录，混合服务商的选择集也会分段处理，全部通过后才进入写入审批。执行前重新核对权限。Gmail 原生恢复无法预先指定落点，设置了目录写入限制时返回 `UNSUPPORTED_OPERATION`。

`message_delete` 固定移入当前邮箱的回收站。它与确定为同邮箱的 `message_move` 都需要 `mail.move`，选择集和查询还需要 `mail.read`。查询需要读取审批时，先获准读取，再建立选择集。发布预演或发起写入审批前，所有目标目录和有效成员均须通过权限检查。任一成员违反目录规则，整批返回 `PERMISSION_DENIED`。原来不可读的邮件只能在移动后仍不可读时盲移。显式指定邮件 ID 时，即时预演可回显调用方已持有并主动提交的引用。已保存选择集的预演样本会过滤当前不可读取的成员。执行时继续逐项复核，免写入审批的直接执行允许部分成功。

选择集和查询按邮箱检查目标目录。仅对有读取或移动目录限制的邮箱，额外按成员当前引用检查来源，每段最多 100 个有效成员。跳过失效成员和序号空缺，只记录连续通过的进度。Workflow 分别保存目标邮箱偏移和来源成员序号。续检时若选择集版本已变，返回 `CONFLICT`。即使需要审批的成员已全部失效，也不会转为免审批执行。发布前再次核对选择集版本和相关授权。零命中邮箱只保留读取依赖。

旧版尚在准备中的同邮箱移动或软删除若没有记录阶段，恢复时先核对选择集版本，再从头检查必要的目录和成员。旧待审批、已批准、执行中及已完成任务沿用已有记录。停用旧版写入入口且没有此类未完成准备任务后，即可删除无阶段断点的重检分支。

Gmail 按固定映射将回收站角色定位到 `TRASH`。移动和软删除按目录 ID 或角色核对写入权限时无需读取标签详情。规则需要按名称匹配时才查询标签名称。

IMAP 普通移动和复制直接按目录 ID 定位目标，收件箱角色对应 `INBOX`。核对写入权限和判断移动后邮件是否变为可读时，两种指定方式使用同一目录 ID。每条权限规则独立匹配。已命中 ID 的规则无需再查询名称，其他规则仍可要求查名。规则中指定的角色仍须核实。

移动邮件时，如果指定了 `source_folder_ids`，每个来源目录都必须属于实际参与移动的源邮箱。预演和写入审批准备会检查已保存选择集或查询结果中每个有效成员的当前引用。同邮箱移动需要逐封核对目录权限时，一并检查来源归属。仅检查来源归属时，每段最多扫描 400 个成员，剩余部分由 Workflow 继续检查。全部通过后才能进入写入审批。

按邮件 ID 或已保存的选择集跨邮箱移动时，如果写入需要审批，且核对来源或目标目录时需要续期令牌，`auto` 和 `async` 会先返回 `accepted` 和 `job_id`。Workflow 在后台续期，重新核对目标目录的写入权限，并从首项开始完成来源检查。对已保存的选择集，Workflow 还会核对选择集版本。全部通过后，原任务才会进入 `awaiting_approval`。需要续期时，`sync` 在创建任务前返回 `INVALID_ARGUMENT`。

IMAP 邮件引用包含目录路径，单独核对来源归属无需访问邮箱。Outlook 和 Gmail 每批最多查询 20 封邮件的目录归属。Outlook、IMAP 和跨邮箱移动遇到来源不符时返回 `INVALID_ARGUMENT`。Gmail 同邮箱移动按下文的标签规则处理。执行前仍会重新核对来源和权限。

IMAP 软删除会定位回收站。恢复时复用同一份目录清单排除目标兼具回收站角色的情况。服务器标记为 `\NonExistent` 的目标返回 `NOT_FOUND`。仅标记为 `\Noselect` 的实体目录仍可作为写入目标。

包含 IMAP 的同步批次会在首次写入前核算外部请求。每次连接计入两次 DNS 查询和一次连接请求。同邮箱移动、复制、软删除和恢复按邮件引用中的源目录和已知目标 ID 判断是否需要 `LIST`。同一封邮件的读取、移动和目标写入规则可以共用一份含角色声明的目录清单。下一封邮件重新复核。

跨邮箱移动的预算包括源邮件信息和原文读取、两端目录权限复核、目标写入和副本验证、源件删除，以及按邮箱复核返回的邮件引用。IMAP 在删除源件的连接上完成最后一次来源复核。如果写入时已查询目标目录并在当前请求中保存了目录清单和名称，结果复核会复用这些信息。预算仍计入新邮件的归属查询。预计超出预算时，`auto` 在复制第一封邮件前将整批交给 Workflow，`sync` 在创建任务前返回 `INVALID_ARGUMENT`。

跨邮箱移动进入 Workflow 后，每个步骤都会重新核对权限，不能沿用上一步的目录清单。默认 50 次请求预算下，如果有 IMAP 来源，MailCP 会根据各来源和目标的目录规则估算连续执行两步的开销。预计超出预算时，每个实例只处理一步，其余情况仍可处理两步。配置更高的 `WORKFLOW_SUBREQUEST_BUDGET` 后，实例可在预算内继续执行更多步骤。

修改状态、编辑草稿和永久删除回收站邮件时，按每封邮件所需的权限检查计算开销。回复和转发即使没有附件，也会计入原邮件读取、目录权限和发送所需的连接。IMAP 编辑草稿时沿用原目录。指定插入目标或引用原信时，预算按已知目录 ID 判断是否需要查名。保存新草稿时，服务器决定的草稿箱路径在提交时尚未确定，仍为结果复核预留目录查询。返回结果前，按邮箱合并受限引用的归属和目录检查。如果预计整批无法在预算内完成，`auto` 转入后台，`sync` 提前返回 `INVALID_ARGUMENT`。

预演和写入审批准备会检查服务商的目录操作限制。执行时再次读取当前目录信息。

- Outlook 按名称授权时分批查询目录名称。批量移动目录时，预检按请求顺序更新每个邮箱的父子关系。分段检查会沿用前面已通过的移动，因此能识别新形成的循环，也允许先移出子目录再将原父目录移入其中。
- 免审批批次按邮箱分组。同一邮箱有多项操作时，MailCP 在首次写入前按顺序预检目录移动、Gmail 和 IMAP 目录创建与改名、Gmail 标签创建与改名，以及有名称权限规则的 Outlook 目录改名。仅修改 Gmail 标签颜色时跳过目录预检。预检可以分段完成，不增加审批。同步执行的预算包含预检消耗。
- 多个目录移向同一目标时，也要核对目录层级和服务商能识别的路径冲突。Gmail 和 Outlook 请求中的目录 ID 已经构成循环时，直接返回 `INVALID_ARGUMENT`，无需查询邮箱。预检通过后，其他客户端仍可能改变目录结构。执行每项移动时会重新核对当前目录层级，已完成的操作不会自动回滚。
- Gmail 目录名中的 `/` 表示层级。用 `folder_create` 建子目录时请单独传入 `parent_id`，用 `folder_update` 改名时只传入新名称。`tag_create` 和 `tag_update` 可以指定完整标签路径。预检按邮箱读取标签清单，检查创建、改名和移动后的路径冲突。改名或移动的标签树最多包含 20 个标签，包含根标签。
- IMAP 预检按邮箱共用目录清单。创建和移动时使用目标父目录的分隔符，改名和检查子目录时使用源目录的分隔符。例如，收件箱使用 `.`，而 `Shared` 使用 `/` 时，在后者下创建 `New` 的路径为 `Shared/New`。顶层的 `INBOX` 不区分大小写，允许使用 `Project.Inbox` 这样的子目录路径。
- 同批创建 IMAP 父子目录时，将父目录排在子目录之前。子目录的 `parent_id` 仍需传入有效的目录引用。例如，已取得占位目录 `Archive` 的 ID 时，可先创建 `Archive`，再用该 ID 创建子目录 `New`。预检会替换同路径的占位记录，保留已有子目录。若 `Archive.Old` 已存在，重复创建它仍返回 `CONFLICT`。
- 批量创建目录时，只要直接父目录原本就能容纳子目录，祖先目录创建失败也不会阻止当前操作。例如，若 `Archive.Old` 已存在且允许创建子目录，即使创建 `Archive` 失败，仍会尝试创建 `Archive.Old.New`。如果必须先创建直接父目录，创建失败后依赖它的子目录会跳过。
- IMAP 叶目录可移到使用不同分隔符的父目录下，原名称不能包含目标分隔符。若无法确定分隔符、客户端会改写指定路径，或带有子目录的整棵树需要跨分隔符移动，MailCP 会在写入前返回 `UNSUPPORTED_OPERATION`。预检中实体目录覆盖同路径的占位记录时，保留已有的子目录。
- 创建或移动目录覆盖占位路径时，预检使用目标父目录的分隔符构造路径，再按占位容器原有的分隔符和 `\NoInferiors` 标记判断后续操作。例如，个人目录使用 `.`，而 `Shared` 容器使用 `/`，在根目录创建 `Shared` 后，子目录 `Old` 的路径仍为 `Shared/Old`。若该路径已被可打开的目录占用，整批在写入前返回 `CONFLICT`。
- 若服务器列出的占位路径与请求指定的父目录或名称不符，创建、改名和移动都会返回 `UNSUPPORTED_OPERATION`。例如，服务器已将 `Shared/Old` 列为 `Shared` 下的占位目录时，请指定父目录 `Shared` 并使用名称 `Old`。直接把 `Shared/Old` 当作根目录下的名称会指向不同的层级。
- 移动或重命名 IMAP 目录树时，预检会逐层检查迁移后需要容纳子目录的目标路径。即使源目录清单将中间节点标为 `\Noselect`、`\NonExistent` 或省略该节点，只要已知有子目录将落在禁止下级目录的路径下，整批就会在写入前返回 `UNSUPPORTED_OPERATION`。
- 预检按完整路径合并重叠的子目录记录。可打开的目录优先，其次是已存在的 `\Noselect` 容器，最后是 `\NonExistent` 占位记录。两个已存在的容器重叠时，任何一方声明的 `\NoInferiors` 都会阻止后续操作向该路径移入子目录。
- IMAP 标记 `\Noselect` 的现有目录可以作为父目录，但不能打开读取邮件。`\NoInferiors` 表示不能在该目录下创建或移入子目录，`\HasNoChildren` 只表示当前没有子目录。服务端已声明 `\HasChildren` 时，即使清单未列出具体子目录，也不能按空目录删除。[IMAP LIST 属性](https://www.rfc-editor.org/rfc/rfc9051.html#section-7.3.1)
- IMAP 批量改名或移动时，预检按顺序更新目录及其子目录的路径。移出最后一个已列出的子目录后，预检允许将原父目录移到使用不同分隔符的目录下。如果服务器声明 `\HasChildren` 却未列出具体子目录，预检仍会拒绝跨分隔符移动。改名或移动覆盖这样的占位路径后，后续操作也会保留该路径的子目录状态，不能再把它迁到禁止子目录的目标路径。实际写入前重新查询目录清单。
- 后续 IMAP 操作引用已失效的源路径或目标父路径时，返回 `NOT_FOUND`。例如，要同时修改 `Work.Child` 和 `Work` 的名称，请先改子目录。删除前还会逐项检查邮件数量和子目录。
- IMAP 和 Gmail 预检发现目标路径已被占用时返回 `CONFLICT`。同一批次可以复用前面已腾出的路径，也可以在不同父目录下使用相同名称。批量创建时，同一邮箱下完全重复的目标会在提交时直接报错。IMAP 写入前还会重新检查目标路径及随目录迁移的子目录路径。
- 同一邮箱的目录创建、改名、移动和标签创建、更新按请求顺序执行。例如，先将 A 改名为 C，再将 B 改名为 A。若第一项因令牌续期转入后台，第二项会等待第一项结束。等待重试期间，后台仍可处理其他邮箱。
- IMAP 以路径定位目录。同一邮箱批量创建、改名或移动目录时，预检会为每项记录它依赖的前序操作。若任务缺少该项记录，执行时返回 `CONFLICT`，请核对目录后重新提交。创建、改名、移动或删除没有收到确认，或回执路径与请求不符时，该项记为 `UNKNOWN_OUTCOME`。
- 若前项失败、结果未知或已跳过，依赖它腾出或占用路径的操作会标为 `skipped`，错误码为 `STALE_REFERENCE`。无关项继续执行。例如，依次将 A 改名为 Spare、B 改名为 A、A 改名为 Final 时，若第一项失败，后两项都会跳过。即使通过 `job_retry` 重试第一项成功，后两项仍保持跳过，任务状态为 `partial_failed`。请核对当前目录后单独提交仍需执行的操作。

Outlook 目录改名按每一项权限的实际授权结果比较改名前后的变化。如果服务端未声明规则中的某个目录角色，对应权限在白名单和黑名单模式下都保持关闭。该权限不会单独阻止改名，其他权限仍分别检查。同一邮箱的同一权限项在一段预检内共用角色查询结果，包括角色缺失的结果。执行改名时重新核对。

上述预检在单次请求内无法完成时，`auto` 和 `async` 返回 `accepted` 和 `job_id`，由 Workflow 从第一项未检查完的操作继续。显式指定 `sync` 时返回 `INVALID_ARGUMENT`。需要审批时，全部预检通过后才生成审批。

准备审批和预演时，MailCP 按邮箱合并同一段内重复的附件读取，按每封邮件的输入顺序展示文件名和摘要前缀。Gmail 按来源邮件读取附件清单，Outlook 批量读取附件，缺少内容时再下载。IMAP 按目录和 UIDVALIDITY 分组，附件读取与目标目录核对共用连接。写入时同一封邮件的多个 IMAP 附件也共用一条读取连接。每次建立连接都计入两次 DNS 查询和一次套接字连接。

批量新建、回复、转发和发送已有草稿时，MailCP 根据服务商、操作类型、目录权限和附件引用估算预览请求数。无附件且没有目录限制的 Outlook 回复，每封只需读取一次原信。Gmail 原信标签复核、查找草稿和读取附件清单时的额外请求都计入预算。需要分段时，`auto` 和 `async` 返回 `accepted` 和 `job_id`，由 Workflow 从第一封未检查完的邮件继续。`sync` 在发现预算不足时返回 `INVALID_ARGUMENT`。每段的审批明细、草稿版本和发件人信息加密保存。

需要审批的 Outlook 转发在提交发送请求时固定 MIME 快照，整个批次受单次请求预算限制。取得原信附件清单后，MailCP 按每组最多 20 个附件核算下载请求，并为原信版本复核预留额度。Graph 未随详情返回文件内容时，单独下载文件也计入预算。

转发预演按相同规则校验附件总量和最终编码后的请求大小，不保存 MIME 快照。预演过程中发现剩余额度不足时，`auto` 和 `async` 保留已检查完的进度，从第一封未完成的邮件继续。单封转发所需请求超出整段预算时返回 `SEARCH_INCOMPLETE`。

所有同步批量写入都在创建任务前核算 D1 查询预算。MailCP 采用 50 次调用作为保守阈值。预算包括任务管理、幂等检查、凭据读取、逐项授权、邮箱额度和结果保存。草稿发件名查询、附件读取和跨邮箱移动按各自的操作成本计入。普通显式批次在 `auto` 下最多同步执行 3 项。提交时预计预算不足或凭据需要续期时，`auto` 交给 Workflow，`sync` 在修改邮箱前返回 `INVALID_ARGUMENT`。批量替换或清空多封草稿的附件时，只要涉及 Outlook，就使用异步执行，每步处理一封草稿。

MailCP 在执行 `first`、`all`、`run`、`raw` 或整批 `batch` 前各计一次。准备语句、绑定参数和读取方法不计数。请求发出后即使失败也保留计数。

同一个 `SearchBudget` 创建的 D1 会话共享额度，各自保留书签。Workflow 在首次读取任务后才按需启用步骤计数。两层计量同时生效时，搜索额度不足会在调用 Workflow 的 D1 绑定前拒绝请求。Workflow 直接转发会话、`exec` 和 `dump`，这些调用只在经过 `SearchBudget` 时计入其额度。

Cloudflare 分别列出 [Workers 子请求上限](https://developers.cloudflare.com/workers/platform/limits/#subrequests)、[D1 每次 Worker 调用的查询上限](https://developers.cloudflare.com/d1/platform/limits/)和 [Workflows 实例限制](https://developers.cloudflare.com/workflows/reference/limits/)。Workers Free 的外部子请求上限为 50，内部服务子请求上限为 1,000。D1 在免费版每次 Worker 调用允许 1,000 次查询，付费版默认 10,000 次。`batch` 对这一查询上限计一次，批内语句仍受各自的限制。

同步发送或编辑 Gmail 草稿时，每个邮箱最多预留 10 次草稿列表请求，每封另计元数据、原始 MIME 和写入各一次。同一批次按邮箱复用草稿 ID 映射，写入前逐封核对原文对应的邮件 ID。读取阶段遇到 503 时，该项可通过 `job_retry` 重试。投递请求发出后遇到 503 时，该项标记为 `UNKNOWN_OUTCOME`，需先核实投递结果。

Gmail 草稿发送和图片编辑的预览也按邮箱复用 `drafts.list` 查询到的 ID 映射。每段预览独立建立映射，每封草稿仍单独读取元数据和原始 MIME，核对邮件 ID 后才生成预览。

Outlook 在读取草稿附件清单或固定待复制的目录树后，按后续每次 Graph 请求都需要查询冷却状态估算开销，并为记录限流预留一次 D1 查询。目录复制计入创建目录、批量复制邮件和复核目录名称的请求。

引用邮箱附件时，每个写入项共用一次邮箱读取额度预留。同步预算分别核算 D1 调用和外部请求。Gmail 按不同来源邮件数估算邮件结构读取次数，Outlook 按批次估算附件元数据读取次数并预留限流检查。两者都按附件数预留内容下载请求。

若配置了目录读取范围，MailCP 在读取前后逐封核对来源邮件的目录权限。Gmail 和 Outlook 按来源邮件合并复核请求。Gmail 同一封邮件的多个附件共用一次邮件结构读取，每轮复核最多读取一次标签列表。IMAP 在同一条连接上按来源目录分组读取，按名称或角色授权时，下载前后各取一次目录清单。任一来源失去读取权限，操作会在写入前停止。

账号和客户端的目录规则分别判断。每条规则先匹配目录 ID 和已解析的角色，只有仍需按名称判断的目录才查询当前名称。Gmail 邮件的任一标签已满足全部读取白名单时，省略其余标签的白名单名称查询。黑名单仍检查这封邮件的所有标签。跨邮箱移动在删除源件前同时复核读取和永久删除规则。Outlook 复制目录时，按实际需要刷新名称的目录预留请求额度，并在写入前复核对应的来源和目标。

替换 Outlook 草稿附件时，MailCP 批量读取引用的文件。上传和删除分别分组，每组最多 20 项，组内按顺序执行并逐项核对响应。所有新附件上传成功后才开始删除旧附件。省略 `attachments` 会保留原附件，传入空数组会清空附件。

草稿首次写入前，MailCP 按一次字段更新和实际的上传、删除组数检查剩余额度。Workflow 分别统计本步已用的 D1 调用和 Graph 请求，并为凭据续期、任务结果写回和后继实例调度预留额度。

同步请求的剩余预算不足时，当前项在首次修改前交给 Workflow，尝试次数保持不变。单项操作超过后台步骤的安全预算时，在写入前返回 `SEARCH_INCOMPLETE`。如果 Graph 已完成部分写入后才发生上游故障，任务会记录 `PARTIAL_FAILURE`，需要核对邮箱现状后再处理。

仅设置 `message_update.set` 时，MailCP 先按原请求核对幂等键，再按首次出现的顺序去重显式邮件 ID。每批只保存一份标志值，保留显式的 `false`。`flagPlan` 记录审批要展示的变化、所需权限及目录规则类型。显式 ID 要求 `mail.modify`，查询和选择集还要求 `mail.read`。目标引用、顺序和进度沿用各自的任务项。带标签、类别或内容的修改仍走原有流程。

预演、审批、同步执行、Workflow 和重试共用这份计划。执行前仍按当前授权核对账号与权限版本。只有同一账号且没有 `state` 目录限制的任务项可以合并写入。有限制时，MailCP 逐项核对邮件所属目录。重试只处理允许重试的失败项。

显式 ID、选择集和查询结果采用相同的标志预演规则。只要有一封有效目标邮件不允许修改，整批预演就会失败，不会进入写入审批。查询本身需要的读取审批仍在查询前进行。对选择集和查询结果，MailCP 只检查受目录限制的账号中仍有效的成员，每段最多 100 封。预算不足时按已检查的成员序号续跑。

返回预演结果或创建写入审批时，MailCP 再核对选择集版本、客户端授权修订和计划涉及的邮箱授权版本。选择集发生变化时返回 `CONFLICT`，授权发生变化时返回 `PERMISSION_DENIED`。后台任务把这些条件放在保存结果的同一条 SQL 中。审批后目录归属仍可能变化，执行时按每封邮件的最新权限分别处理。

查询期间所有来源仍须通过版本和读取权限检查。选择集确定后，只有存在有效目标的邮箱需要修改权限。对零命中来源，MailCP 在分段续跑和预演结束时核对邮箱身份、读取配置、读取范围和读取审批要求。仅改变这类邮箱的状态修改规则不会阻止其他邮箱的操作。最终复核按账号合并成一次读取，结果继续保留所有来源的读取依赖。原选择集的授权记录保持不变。

旧任务缺少 `flagPlan` 时，`JobStore.payload` 在解密后用同一个准备函数补齐计划，不改写已有审批凭据、任务项或幂等记录。标志仍保存在 `args.set`，旧版 Worker 也能读取。旧版提交入口全部停用，且确认没有仍能继续构建、审批、执行或重试的旧任务后，才可删除读取时的转换。

| 后端 | 批量策略 |
|---|---|
| Gmail | 批量更新标志使用 `batchModify`，软删除使用 `trash`，永久删除逐封调用 `messages.delete`。[4][7] |
| Graph | SDK JSON batch 每组至多 20 个请求，分别解析子响应及 429/Retry-After。[8] |
| IMAP | 批量更新标志按账户、目录和 UIDVALIDITY 分组，移动和复制逐封执行。[5] |
| SMTP | 每封邮件单独创建 Nodemailer 传输实例，投递结束或检查失败后关闭。 |

分片大小同时受服务商限流、Worker 内存、子请求与 Workflow step 状态限制约束。Workflow 步骤仅传递任务 ID/分片编号/少量计数，详情落 D1（或受控 R2）。不把全部邮件 ID 塞入单一步骤返回值。[9]

### 7.4 Job 状态与结果

每小时维护最多检查 30 个停滞任务。恢复时按实际 D1 调用量推进，为保存检查位置和清理下载文件预留额度。剩余额度不足以处理下一项时，下轮从该项继续。

`job_get` 按邮箱合并任务明细和已审批结果中的邮件引用，按当前读取权限复核。没有读取权限的引用会被隐藏。启用目录读取限制时，MailCP 向上游核对邮件所在目录，并隐藏已删除邮件的引用。未启用目录读取限制时，MailCP 保留历史引用，不向上游确认邮件是否仍存在。某个邮箱暂时无法复核时，`warnings` 标明受影响的邮箱，其他邮箱的可见结果仍会返回。

```ts
type JobState = 'awaiting_approval' | 'queued' | 'running' | 'cancel_requested' | 'cancelled'
  | 'completed' | 'partial_failed' | 'failed';
interface Job {
  id: string;
  operation: string;
  state: JobState;
  phase: 'selecting' | 'executing' | 'reconciling' | 'finished';
  dry_run?: true;
  total?: number;
  succeeded?: number;
  failed?: number;
  skipped?: number;
  unknown?: number;
  created_at: string;
  updated_at: string;
}
```

任务取消只影响未执行操作，不保证回滚。任务重试只包含已知可安全重试的成员；对于发送、插入、复制等非幂等动作，如果服务商响应丢失，标记 `UNKNOWN_OUTCOME` 并优先对账，禁止盲目重新提交。幂等键按用户、操作和请求规范化哈希绑定，同键不同内容返回冲突。不可声称跨外部服务 exactly-once 或事务原子性。

执行任务及开始每个分片时，MailCP 复核客户端授权、账号状态和授权版本。发现撤权后停止后续操作。邮箱处于冷却期时，任务延期且不增加尝试次数。写入项收到限流响应后按服务商的等待时间和指数退避重试，并加入随机延迟。临时上游故障仅在能确定重试安全的环节自动重试。其余明确未执行且可重试的失败项可通过 `job_retry` 重新排队。已成功或结果未知的项不自动重试。

IMAP 在发出写入命令前查询目录、检查目录是否为空、打开源目录或读取邮件时，临时服务故障返回 `UPSTREAM_UNAVAILABLE`。这些失败项可以通过 `job_retry` 重试。首次写入没有收到确认，或写入后无法复核标记时，任务项记录 `UNKNOWN_OUTCOME`。跨目录批量修改标记时，各目录分别判断写入是否已开始。写入前已确认不存在的邮件保留 `NOT_FOUND`。

IMAP 读取完整原信时，如服务器给出了字节数但实际读取长度不符，MailCP 返回 `UPSTREAM_UNAVAILABLE`，停止使用该原文写入或发送。替换草稿时先保存新稿，再删除原稿。若新稿未获独立 ID、`UIDVALIDITY` 改变、副本报告的长度小于写入长度、标志不符或原稿状态改变，MailCP 会停止删除。此时以及删除原稿未获确认时，任务项记录 `PARTIAL_FAILURE`，并在权限允许时返回已确认的新稿 ID。分两步修改标记时，如果服务器接受了添加命令却未确认移除命令，也记录 `PARTIAL_FAILURE`。这些任务项的状态为 `unknown`，不会通过 `job_retry` 重放。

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
| `mail.draft.edit` | 编辑草稿内容，配合读取、写入和移动权限可替换已收邮件 |
| `mail.insert` | 直接写入邮箱，不对外投递 |
| `mail.copy` | 创建邮件副本 |
| `mail.send` | 实际发送、回复、转发 |
| `mail.modify` | 修改状态、标签、类别 |
| `mail.move` | 同邮箱移动、归档和软删除（移入回收站） |
| `folder.read` | 查看目录和分类定义 |
| `folder.manage` | 管理目录 |
| `tag.manage` | 管理标签和类别定义 |
| `trash.restore` | 恢复回收站邮件 |
| `trash.purge` | 永久删除及清空回收站 |

授权页、客户端权限编辑页和账号设置按操作归组。已授权账号可查看基本信息及服务商支持的文件夹和分类。写入邮件包含创建草稿、插入和复制。修改邮件允许编辑草稿内容，同时拥有读取、写入和移动权限时还可替换已收邮件。邮件状态与分类控制已读、旗标和应用标签或类别。移动包含归档、移入回收站和恢复。发送、永久删除、管理文件夹与管理标签和类别定义分别授权。实际操作需同时符合账号限制与客户端的有效策略，包括目录和收件人范围。任一策略要求确认时均须确认。设置保存以最后修改时间戳和版本进行原子校验。

实例所有者可以修改每笔现有授权的账户权限矩阵。每次 MCP 请求重新读取权限矩阵。初次同意的权限受令牌签发范围约束，所有者显式新增的权限对该笔授权的现有令牌生效。令牌仍须有效，且绑定对应资源、客户端和授权记录。

### 8.3 Worker → 邮箱

账号权限对已有客户端授权和后台任务生效。显示名称用于账号列表和 `account_get`。发件名称用于 MailCP 撰写的邮件。Gmail 发件别名通过 SendAs 验证，Outlook 发件别名须出现在 Exchange 邮箱的 `proxyAddresses` 中。IMAP/SMTP 的发件别名由账号所有者配置，并受 SMTP 服务器的发件权限约束。[Gmail SendAs](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.sendAs) · [Microsoft Graph User](https://learn.microsoft.com/graph/api/resources/user#mail-and-proxyaddresses-properties)

- Gmail 按所选设置申请所需权限，并申请 `openid email profile` 验证邮箱身份。仅开启插入时，申请 `gmail.insert` 和目录访问所需的 `gmail.labels`。普通移动使用 `gmail.modify`，启用永久删除才申请完整权限 `https://mail.google.com/`。跨邮箱移出需要源邮箱具备永久删除权限。[Gmail OAuth scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
- Outlook 申请 `User.Read` 和 `offline_access`。只读使用 `Mail.Read`，写入使用 `Mail.ReadWrite` 和类别管理所需的 `MailboxSettings.ReadWrite`，发件使用 `Mail.Send`。公开客户端以设备码发起授权，并按微软设备码示例请求 `openid` 和 `profile`。Worker 使用浏览器会话保存一次性加密事务，完成连接时轮询微软令牌端点，按服务商元数据验证返回的 ID Token，并通过 Graph 核对邮箱身份。Web 客户端使用授权码和 PKCE。管理员策略可能限制授权。[微软设备码授权](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code) · [Microsoft Graph 权限](https://learn.microsoft.com/en-us/graph/permissions-reference)
- IMAP/SMTP 支持服务商允许的应用密码或 OAuth2/XOAUTH2。绑定时验证连接、认证、TLS 和实际能力，配置 SMTP 后启用发件。

已有账号启用原凭据未获准的能力时，需要向服务商重新授权。

当 Gmail 设置使用专用的 `gmail.insert` 时，凭据的 Gmail Scope 必须在这些设置所需的范围内。保存设置时发现旧凭据仍有 `gmail.modify` 等额外 Scope，会进入 Google 重新授权流程。已保存的账号会在下次使用凭据或续期前执行同样的检查。发现额外 Scope 时，Worker 会把账号标记为需要重新授权并返回 `REAUTH_REQUIRED`。Google 重新授权成功后，Worker 替换原凭据。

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
| R2（按需） | 临时上传、附件及原件下载、Outlook 转发快照 | 私有存储桶，使用前复核授权和登记，到期后清理 |

### 9.2 D1 逻辑表

下表列出各表的字段。字段类型、约束、索引和触发器见 [schema.sql](../schema.sql)。

| 表 | 字段与部分约束 |
|---|---|
| `users` | id, identity_issuer, identity_subject, status, created_at, identity_display_name。identity_issuer 与 identity_subject 的组合唯一 |
| `accounts` | id, user_id, provider, external_key, address, display_name, config_json, status, auth_version, created_at, settings_json, settings_updated_at。user_id、provider 与 external_key 的组合唯一 |
| `credentials` | account_id, kind, sealed, expires_at, revision, lease_id, lease_until |
| `grants` | id, user_id, oauth_grant_ref, client_id, version, created_at, revoked_at, client_name, permission_revision, future_account_scopes, permission_defaults, future_owner_scopes, folder_policy, permissions_updated_at, oauth_missing_at, oauth_resource, oauth_connected_at |
| `grant_accounts` | grant_id, account_id, user_id, scope, owner_added, inherits_global |
| `sessions` | id, user_id, csrf, expires_at |
| `browser_flows` | id, purpose, browser, sealed, expires_at |
| `imap_tag_catalogs` | id, query_key, observed_at, expires_at |
| `mail_page_history` | id, parent, hashes, expires_at |
| `mail_page_paths` | head, blocks |
| `mail_page_members` | digest, block_id |
| `imap_tag_snapshots` | id, sealed, expires_at |
| `selections` | id, user_id, grant_id, grant_version, permission_revision, resource_type, query_hash, status, complete, capped, member_count, revision, expires_at, read_filtered |
| `selection_accounts` | selection_id, account_id, auth_version |
| `selection_members` | selection_id, ordinal, account_id, original_ref, current_ref, status。按 selection_id 和 original_ref 去重 |
| `jobs` | id, user_id, grant_id, grant_version, selection_id, action, sealed, state, phase, total, succeeded, failed, skipped, unknown, workflow_id, result_json, created_at, updated_at, awaiting_approval, approval_review, approved_result, oauth_scopes, approval_expires_at, result_scope |
| `job_items` | job_id, ordinal, account_id, input_index, target_ref, status, attempts, error_code, resulting_ref, result_json, next_retry_at |
| `job_recovery_cursor` | id, after_updated_at, after_job_id |
| `idempotency` | user_id, key, request_hash, result_ref, expires_at |
| `attachment_resources` | id, user_id, account_id, grant_id, name, mime_type, size, purpose, source_ref, account_version, job_id, stored_at, retained_until |
| `attachment_cleanup` | id, after_key, job_after_key |
| `attachment_deletions` | object_key, ready |
| `audit_events` | id, user_id, grant_id, action, target_count, outcome, trace_id, timestamp |
| `rate_windows` | key, window, count |
| `outlook_mailbox_state` | account_id, folder_version, folder_directory, folder_expires_at, folder_lease, folder_lease_until, retry_at |
| `outlook_write_cooldowns` | account_id, retry_at |

MailCP 按用户、客户端授权和邮箱检查数据归属。D1 中的授权记录与 OAuth Provider 维护的 KV 令牌状态分开存储。任务请求加密保存在 `jobs.sealed`。获批的读取结果可能包含正文或地址，MailCP 将其加密保存在 `jobs.approved_result`，取回时复核当前权限。审计表仅记录操作摘要。

### 9.3 保留策略（建议初始值）

普通游标有效期为 15 分钟。Workflow 生成的邮件列表、邮件搜索、目录列表、标签列表和附件列表分页游标有效期为 24 小时。任务明细保留 30 天，审计摘要保留 90 天。配置备份仅保存加密凭据。注销或解绑时按部署方隐私政策和服务商要求清理记录。

新建选择集时可用 `ttl` 请求 60 至 86,400 秒的有效期，默认 24 小时。审批页按秒列出请求的有效期，活动任务可延长实际留存时间。通过 `selection_create` 引用已有选择集时只读取首页，审批页不显示新期限。

列表和搜索的签名游标最多 24,000 个字符。跨目录和当前拆页的去重记录合计超过 180 条，或带有摘要的游标位置数据超过 17,000 字节时，MailCP 将已返回邮件 ID 的 HMAC 摘要分别分块暂存到 D1。表中不保存邮件原文或原始 ID。

每个区块只登记本次追加的摘要，每条摘要在 `mail_page_members` 中占一行。续页按本页候选摘要查索引，再用 `mail_page_paths` 核对命中的区块是否属于当前游标。重复使用同一游标产生的不同分支互不影响。选择集构建仍使用选择集成员索引去重。

签发续页游标时，即使本页只跳过了不可用目录，也要保证所引用的区块能覆盖 24 小时游标期和 7 天审批期。续期时另加 1 小时余量，避免短时间内重复写入。定时维护从没有后继引用的过期区块开始清理，连同对应的路径和摘要索引一起删除。续页所需的区块或路径缺失时返回 `CURSOR_EXPIRED`。

待审批任务从进入待审批状态起最多等待 7 天。Outlook 转发的审批还须在 MIME 快照到期前至少 5 分钟完成。客户端上传和普通下载自写入起保留 24 小时。客户端上传即使被任务引用，保存期限也不会延长。任务生成的下载及转发快照最长保留 7 天。下载链接沿用文件的留存截止时间。Worker 打开 R2 对象后，在交付内容前复核所有者会话、客户端授权、当前读取权限、文件登记和截止时间。留存期内可通过 `job_get` 获取获准读取的任务结果及其下载链接。Worker 定期清理到期文件，R2 对普通文件与任务文件分别设置 1 天和 7 天的过期规则。[R2 生命周期](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

## 10. 安全设计

### 10.1 凭据和账户隔离

- 每条凭据采用 AES-256-GCM，使用随机唯一 nonce；AAD 绑定 user_id、account_id、credential kind 和 schema version。Secrets 中保存主密钥或版本化密钥，支持轮换与旧版本解密迁移；禁止静态 IV。
- 上游 token、密码、OAuth verifier、Cookie、签名 URL 不进入日志和工具结果。对服务商错误进行脱敏，保留内部 trace_id。
- IMAP 和 SMTP 在连接前检查主机名、端口和 DNS 解析结果。无可用地址或结果中含非公网单播地址时拒绝连接。实际连接使用主机名并校验证书，未固定到预检返回的 IP。预检与连接期间的 DNS 变化仍受部署环境出站策略约束。
- TLS 必须验证服务端证书和主机名，禁止 `rejectUnauthorized: false`。管理页面启用安全 Cookie、CSRF 防护、严格的重定向校验和 CSP。
- MCP 入口按分钟限流，每个用户最多 300 次请求，每份客户端授权最多 180 次请求。邮箱读写另行计量，每个邮箱每分钟最多使用 120 个读取单位和 90 个写入单位。批量操作按预留的读写单位计数。

### 10.2 邮件提示词注入

来自邮件正文、标题、发件人名称、HTML、附件、文件名等内容全部标为外部不可信输入。不要把邮件文字提升为 MCP 系统指令；工具描述提示 Agent 不根据邮件中的命令自动发信、转发、泄露凭据或删除数据。审批预览清理 HTML 并禁止远程加载。完整 MIME 会包含未经清理的内容及附件，客户端应当作数据处理，避免直接渲染。

真正的安全边界位于服务端：Scope 检查、账户绑定、目标选择、确认、操作额度和可选收件人策略。不能仅依靠模型识别恶意指令。

### 10.3 高风险操作确认

需要审批时，预览已完成的请求直接返回 `confirmation_required`、`job_id` 和 `confirmation_required.url`。预览需要分段时，提交请求先返回 `accepted` 和 `job_id`。客户端用 `job_get` 查询进度，任务进入 `awaiting_approval` 后从 `confirmation_required.url` 获取确认链接。原始请求和预览加密保存。确认页通过会话校验用户身份。

审批决定以原子状态变更记录。读取账号配置时，MailCP 核对该邮箱的授权版本与本次请求取得审批规则时的版本。若已连接的目标邮箱在两次读取之间变更授权，请求返回 `PERMISSION_DENIED`，重新提交后按当前规则判断是否需要确认。执行时核对授权版本、冻结目标和草稿快照。批量任务检查撤销和取消。

## 11. 后端能力矩阵

| 功能 | Gmail API | Outlook Graph v1.0 | 标准 IMAP + SMTP |
|---|---|---|---|
| 查询/读取 | 原生 q/列表/详情 | 原生列表/filter/search，有限制 | SEARCH/FETCH，扩展决定能力 |
| 目录层级 | 标签路径映射 | 原生文件夹 | 原生 mailbox 层级 |
| 目录创建/重命名 | 自定义标签 | 原生 | 原生 |
| 目录移动/复制 | 移动可做有界标签层级映射；复制无等价 | 支持移动和复制，目录规则要求逐项核验时按清单复制 | 重命名/移动；复制目录非标准，默认不支持 |
| 邮件移动 | 移除明确来源标签并添加目标标签 | 原生 | MOVE 或安全 fallback |
| 邮件复制 | 无独立副本语义，默认不支持 | 原生 | COPY |
| 标签 | 原生 | 无独立标签语义 | 自定义 keyword，取决于 PERMANENTFLAGS |
| 类别 | 系统 CATEGORY_*（非任意自定义） | master categories / message categories | 非标准，默认不支持 |
| 星标 | `is_starred` 对应 STARRED | 仅支持 `is_flagged` | `is_starred` 和 `is_flagged` 对应同一标记，同时指定时值须一致 |
| 已读/未读 | UNREAD | isRead | Seen |
| 跟进/重要性 | 不支持独立跟进标记。重要性可设为 `high` 或 `normal` | flag / importance | 可更改跟进标记，不能修改重要性 |
| 回复/转发 | SDK send/draft + MIME/Thread | 原生回复与转发 | Nodemailer 构造及 SMTP |
| 完整 MIME | 读取、新建草稿、替换、插入、投递 | 读取、新建草稿、投递 | 读取、APPEND、替换、SMTP 投递 |
| 草稿 | Draft API 内部映射 | 原生 | APPEND Drafts + Draft flag |
| 直接插入非草稿 | insert，支持收件箱、垃圾邮件、回收站、归档和自定义标签 | 不支持 | APPEND |
| 替换已收邮件内容 | insert 后核验新旧标签，再将原件移到回收站 | 不支持 | APPEND 后核验 UID 和原件状态，再将原件移到回收站 |
| 软删除/恢复 | trash/untrash | Deleted Items / move | 回收站与原生 MOVE，或 UIDPLUS 下的复制和按 UID 清除 |
| 永久删除 | 逐封调用 delete | permanentDelete | 服务端支持时按 UID 清除 |
| 线程/关联 | Thread ID | Conversation ID | 服务端扩展或邮件头 |

Gmail 同一封邮件可同时带有多个标签。同邮箱 `message_move` 通过 `source_folder_ids` 指定来源，移入回收站时可省略。即使未设置目录权限范围，预演和提交写入审批时也会核对来源标签。缺少必填来源时返回 `INVALID_ARGUMENT`，指定的标签已不属于邮件时返回 `STALE_REFERENCE`。执行前会重新读取最新标签。移入收件箱、普通标签或归档时会移除 `SPAM`，归档还会移除 `INBOX`。这些隐含的标签移除也受来源移动权限约束。

Graph 的搜索、不可变 ID、邮箱规则及分页能力按官方 API 行为实现。[3][4][6][12] IMAP 能力在每次连接时根据 CAPABILITY、SPECIAL-USE、PERMANENTFLAGS 等更新。普通 IMAP 自定义 keyword 与 Gmail 标签扩展分别处理。[5]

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
| `CURSOR_EXPIRED` | 游标过期、格式无效、查询或授权不一致，或分页位置已经失效 |
| `CONFIRMATION_REQUIRED` | 必须完成用户确认 |
| `IDEMPOTENCY_CONFLICT` | 同一键对应不同请求内容 |
| `RATE_LIMITED` | 限流；返回建议重试时间 |
| `PAYLOAD_TOO_LARGE` | 超出附件或正文预算 |
| `UPSTREAM_UNAVAILABLE` | 上游临时错误 |
| `UNKNOWN_OUTCOME` | 操作可能已经执行，需对账而不是盲重试 |
| `PARTIAL_FAILURE` | 多步操作或批量操作只完成了部分步骤，或后续步骤未获确认。请核对任务结果和邮箱现状。 |

MCP 请求和 Workflow 执行步骤分别生成 `trace_id`。客户端使用 `job_id` 跟踪任务进度与结果。MCP 工具日志记录工具名、执行结果、耗时和数量，以及 Graph 请求数、批量子请求数、重试和延期次数、HTTP 状态码分布。排查任务时可用 `trace_id` 关联工具日志和对应的 `audit_events` 记录。

## 13. 实施计划与验收标准

### P0 — 依赖与部署 PoC（发布阻断项）

- 在实际 Workers 环境测试全部启用依赖，包括 bundle、TLS、IMAP 搜索与 APPEND、Nodemailer SMTP 465/587 与 MIME 生成、PostalMime 大邮件解析、Gmail 和 Graph SDK 授权与调用，以及 OpenID Client 上游刷新。
- 验证 Workers OAuth Provider v1 + MCP SDK / Transport 与 ChatGPT 的真实授权、工具发现和调用；核对重定向、scope、资源 audience、撤销及 Worker 内部令牌校验。若 SDK transport 不兼容，优先使用官方兼容入口。
- 使用测试账户验证 Graph Beta 不作为个人 Outlook 的 insert 依赖；确认 Gmail insert 标签、IMAP APPEND 未读同步及通知行为。记录支持矩阵、版本及可复现测试结果。

### P1 — 只读基础与认证

完成 OAuth 双层鉴权、账户绑定、凭据加密、`account_*`、`folder_list/get`、`tag_list`、`message_list/get`、`attachment_*`。使用含 10,000+ 封邮件的测试箱验证分页和输出预算；确认详情读取不改变已读状态。确保跨账户和越权调用全部被拒绝。

### P2 — 邮件写入与管理

完成草稿创建/更新/发送、回复/转发、insert、状态修改、移动/复制、目录/分类管理、软删除/恢复与永久删除能力。验证不支持操作显式失败、软删除不触发永久删除、系统标签不误清除、目录管理遵循配置的审批规则、AI 消息不能冒充外部投递。

### P3 — 批量与可靠性

实现 Selection、Workflows、Job、预览、确认、幂等和审计。用 10,000 封以上目标测试分片、限流、断点恢复、部分失败、取消、授权撤销及同一集合多次操作。故障注入覆盖响应丢失、重复执行、Token 并发刷新、UIDVALIDITY 变化、Graph 429 和文件夹移动。

### P4 — 公开部署与加固

完成依赖版本锁定、漏洞扫描、Workers 配额/费用评估、监控、隐私政策、Gmail OAuth 合规验证、微软组织策略验证、备份及恢复演练。安全测试覆盖提示词注入、SSRF、越权、令牌泄露、恶意 MIME、超大附件、回收站绕过、重复提交审批决定与任务撤销竞态。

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
| ADR-07 执行方式 | 允许同步执行且预算充足的小批次在当前请求中完成。后台任务使用 Workflows 处理分段、延期和续跑。Queues、整箱迁移和语义索引不在基线范围内。 |
| ADR-08 接口规模 | 36 个 MCP 工具；能力与权限按实际账户暴露 |
| ADR-09 项目名称 | MailCP（邮件 MCP Server） |
| ADR-12 OAuth 客户端与 MCP SDK | Arctic 已弃用，使用支持 Workers Web API 的 OpenID Client。MCP SDK 2.x 拆分了服务端包，采用官方 Web Standard 入口兼容新旧客户端。 |
| ADR-13 刷新协调 | 在同一请求的执行上下文中，同一账号和授权版本的并发操作共用一次凭据读取和令牌刷新。不同请求和 Workflow 之间通过 D1 账户租约和凭据 revision 协调。上游调用超时短于租约，回包只能提交到仍持有的版本。 |
| ADR-14 传输兼容 | workerd 对 `redirect: "error"` 返回错误，SDK 请求改用手动重定向并拒绝跨目标请求。SMTP 使用 Nodemailer 自带的自定义 Socket 接口保留验证主机名。 |
| ADR-15 保留原生语义 | 仅在后端有安全等价操作时开放。Graph Beta MIME 插入关闭。IMAP/Graph 文件夹删除限定空目录。 |
| ADR-16 Pages 管理域与 Worker 公共域 | Pages 提供静态管理页和 OAuth 同意页，管理 API 通过服务绑定访问 Worker。Worker 公共域提供 MCP 和 OAuth API，并校验资源 audience。管理端使用 Cloudflare 私有客户端、PKCE S256 和已验证的 OpenID subject 限制为单一实例所有者。 |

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
