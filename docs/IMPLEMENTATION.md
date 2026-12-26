# MailCP 实施与验收

架构基线见 [ARCHITECTURE.md](ARCHITECTURE.md)。本页记录实现顺序、可重复的验收方式和接续开发所需状态。

## 实施清单

| 阶段 | 依赖 | 工作 | 验收 |
|---|---|---|---|
| P0 依赖与运行时 | 无 | 核对 npm 版本及许可证、公开接口、传输层和 Workers 限制，锁定依赖 | 单 Worker 打包并启动，真实环境完成 SDK 调用、TCP/TLS、OAuth 授权与刷新 |
| P1 认证与只读 | P0 接口核对 | 统一模型、Provider 契约、D1、账户绑定、Cloudflare 登录、MCP OAuth、scope、游标、邮件/文件夹/分类/附件读取 | Cloudflare PKCE 登录完成，工具授权隔离，游标绑定查询，读取保持未读，有界分页与附件读取 |
| P2 邮件写入 | P1 | 草稿、发送、回复、转发、插入、状态、移动、复制、文件夹、分类、回收站 | 各服务商支持项往返验证，不支持项明确拒绝，软删除和永久删除隔离 |
| P3 批量任务 | P1、P2 | Selection、Job、Workflows、用户确认、审计、幂等、取消、失败重试 | 测试 10,000 目标、断点、部分失败、未知结果、已撤销权限及成员引用变化 |
| P4 部署 | P0–P3 | 生产配置、密钥、迁移、清理、可观测性、真实验收脚本 | 36 个工具的输入校验、权限测试、Pages 管理域与 Worker 公共域部署及真实服务验收记录 |

## 依赖核对

下表列出主要依赖及其验证范围，完整版本见 `package-lock.json`。

| 依赖 | npm 版本 | 许可证 | 公共接口与 Workers 验收 |
|---|---|---|---|
| Hono | 4.13.23 | MIT | `Hono.fetch`、HTML、Cookie。单 Worker 打包及路由通过。 [Hono Workers](https://hono.dev/docs/getting-started/cloudflare-workers) |
| MCP SDK | `server` / `client` 2.4.0 | Apache-2.0 | 采用 `createMcpHandler` 和 `McpServer`，客户端包用于集成测试。 [Web Standard](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/web-standard.md) |
| Workers OAuth Provider | 1.4.0 | MIT | `OAuthAuthorizationServer`、`OAuthResourceServer`、`getOAuthApi`、同 Worker `validateToken`。 [OAuth Provider](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/resource-servers.md) |
| OpenID Client | 6.9.1 | MIT | discovery、`None()`、PKCE、`authorizationCodeGrant`、`refreshTokenGrant` 和 JWS 验证，维护者列出 Workers 支持。 [OpenID Client](https://github.com/panva/openid-client) |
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
- [x] 实现公共模型、36 个输入 schema、数据库初始化、凭据加密、授权及管理端。
- [x] 实现 Gmail、Outlook 和 IMAP/SMTP。
- [x] 接通 MCP 读取、输出预算、选择集、确认和 Workflows 执行。
- [x] 完成单 Worker 打包、workerd 集成、真实 SDK 探测、可执行验收脚本和部署说明。
- [x] 生产切换到单一 `mailcp` Worker，管理端实现 Cloudflare PKCE 登录。
- [x] 注册私有的生产 Cloudflare OAuth 客户端并发布 Client ID。
- [x] 用真实 Cloudflare 所有者账户验收同意、登录回调、管理会话和登出。
- [ ] 在实际部署和测试账户上完成 P0、P4 实测项。

| 验证 | 结果 |
|---|---|
| `npm run check` | TypeScript 和 59 项单元测试通过。覆盖工具参数、权限、数据库、分页、服务商适配、HTML 清理、空 MIME 部件和局部编辑时未修改部件的字节保留。 |
| Gmail 搜索 | 普通和会话搜索均核对主题、摘要和两种正文，以及当前目录权限。按文本区分 `10⁴`、`10^(4)`、`10^4` 和 `104`。 |
| 完整 MIME | `message_get` 分页往返 UTF-8 和二进制原文，版本变更返回 `CONFLICT`。直接读取和审批后读取同一封 1 MiB UTF-8 测试邮件，默认配额下均读取原件 9 次，拼接后与输入逐字节一致。另用超过 8,100 个字符的合法邮件 ID 验证中英文、表情、JSON 转义和 Base64 的续页偏移及响应大小。另模拟 Gmail 与 IMAP 草稿、插入和已收邮件替换，核对 Graph 新建与发送的 Base64 请求以及 SMTP 副本。 |
| 文件引用和审批 | 使用本地 OAuth 客户端上传 .eml 和附件，提交 MCP 请求并批准，核对模拟 Gmail 投递。覆盖同名等长的上传文件、MIME 内附文件、邮箱附件，以及发件别名、密送范围和完整 MIME 的空附件数组。结构化发送、存草稿、插入、编辑、回复和转发都检查引用的实际字节。替换附件内容或更改回复、转发来源后，写入前返回 `CONFLICT`。 |
| 有头字段的空部件 | 18 组组合交叉检查正文和空附件的头字段结尾、LF 和 CRLF。模拟 Gmail 与 IMAP 清空、替换和再次添加附件。通过 MCP 内联和上传 .eml 两种方式核对空附件的审批摘要、投递原件及缺少顶层分隔行时的拒绝结果。 |
| 无头字段的正文部件 | 80 组附件编辑组合覆盖空部件、无头的纯文本、形似邮件头的正文、空行、尾随空白、两种换行和带填充的分隔行。通过 Gmail 草稿更新与 IMAP APPEND 模拟验证替换、清空及清空后再次添加附件，对照实际写入的正文、文件名和文件内容。完整邮件入口继续拒绝无头输入。 |
| 二进制部件 | 126 组样本覆盖顶层附件、单层及双层分段、CRLF 与 LF、分隔行尾空格和制表符、无换行及不同二进制结尾。对照原件、只改正文和追加附件的原始部件与解析字节。反向用例检查近似分隔行、无效后缀及部件数量不符。通过 Gmail 和 IMAP 编辑入口核对只改主题和替换正文，通过本地 MCP 上传或内联提交、审批、模拟 Gmail 投递核对 SHA-256 摘要和实际字节。 |
| Outlook MIME 大小 | 追加 2,100,000 字节与 2,200,000 字节的文件，覆盖预演、审批提交和分段任务。使用邮箱已有附件构造编码后恰好 4,000,000 字节的请求，再给原文增加 1 字节，检查两侧的提交结果。 |
| 上传批次 | 51 封草稿复用一份 .eml、6 封草稿轮换引用同一组 10 个附件以及 6 封草稿引用 60 个不同附件，提交阶段分别读取 R2 1、10 和 0 次，三组各用 5 次 D1 调用。第三组由后台分段读取 60 个文件。7 封草稿混用 11 个文件，同一份 .eml 兼作原件和附件，提交阶段共用 5 次 D1 调用和 11 次 R2 读取。另检查同一上传跨账号使用和执行前文件过期。 |
| HTML 审批 | 检查清理后的 HTML、沙箱 iframe、资源限制和不可点击的链接目标。对照模拟 Graph 请求和生成的 MIME，覆盖双格式正文、格式属性、有效及无效图片引用和空引文。 |
| 局部编辑 | 对照原件与结果，验证只改主题保留原始 MIME 正文和自定义头，只改附件保留常规 HTML 与日历，替换正文保留原附件部件及自定义头。 |
| 保存草稿时的发件人 | 新建、回复、转发分别验证 Gmail、Outlook 和 IMAP。在提交后或分段审批预览期间清除、更改或增加账号默认名，核对审批记录与保存时的 MIME 和 Graph 请求。另验证显式发件名、只指定发件地址、写入前失败后的重试，以及旧审批缺少发件人的处理。新建草稿用同一单项幂等键重提时，原样请求复用结果，改为显式指定原默认发件人则返回冲突。 |
| 过滤图片后的正文标注 | 对照三种服务商编辑和发送草稿的审批页及实际生成的 MIME 或 Graph 请求。覆盖无效图片、有效内嵌图片、替代文字以及 Gmail 和 IMAP 替换已收邮件时清空附件的情况。 |
| Gmail 批量图片审批 | 模拟草稿均在列表第 10 页。同一邮箱的 6 封草稿共用 10 次列表请求，逐封读取元数据和 MIME，共 22 次请求。24 封草稿分两段预览，核对顺序、快照及审批翻页。没有邮件读取权限时隐藏原主题和附件名。缺失前段预览的旧任务在下一次读取前返回 `CONFLICT`。 |
| 编辑图片和标题搜索 | 逐封核对 Gmail 与 IMAP 草稿、已收邮件的审批页及生成的 MIME，覆盖有效与无效图片、清空附件、同 ID 换图、无关附件改动及批量翻页。Gmail 普通搜索和会话搜索均核对段落及各级标题中的 `Straße` 与 `Strasse`。 |
| 临时附件到期 | 旧测试曾在到期时收到一次 200，单独复跑通过。150 次本地时钟对照未复现，原因未确定。现用固定时钟验证到期前 1 毫秒可读、到期当刻返回 404、打开 R2 后到期会关闭数据流。workerd 集成测试使用测试开始时间作为已经过去的截止点，避免依赖两个进程的当前毫秒一致。普通附件和任务文件分别验证 24 小时及 7 天的留存期，并核对清理程序在到期前 1 毫秒保留对象、到期时删除对象。 |
| 空正文回归 | 模拟 Gmail 和 IMAP 读取与转发。首选格式没有可读内容时回退另一种正文，保留原始空部件和审批预览。 |
| 邮件替换及投递回归 | 模拟 Gmail 和 IMAP 清空普通正文后再修改主题，核对审批页、投递 MIME 和 IMAP 已发送副本。保留空纯文本或 HTML，日历邀请与同名的独立 `.ics` 文件各出现一次。日历预览范围外的变化和同名等长附件的内容变化都会触发审批冲突。模拟 IMAP 省略 `From` 头或信封名称与原信不一致，核对批量只读补查、同步和异步免审批发送、确认无名与查询结果未知的区分、实际发件名变更拦截。另覆盖目录权限、联合发件人、独立 `Sender`、收件人白名单、失败重试、已发送副本查重、草稿清理和仅发送权限的警告展示。 |
| `npm run build` | Wrangler 部署预检通过。 |
| `npm run build:pages` | 管理站点构建通过。 |
| `npm run dev`（历史记录） | 本地管理页、OAuth 授权和资源发现返回 200，未授权 MCP 调用返回 401。 |
| `npm audit`（历史记录） | 当时的依赖锁定版本未报告已知漏洞，本轮仅运行本地验证。 |
| 运行时回归 | [运行时测试](../tests/runtime/worker.test.ts) 使用原生 Miniflare、隔离的 D1 和 R2、workerd 及模拟邮件服务。同邮箱来源预检修正后的同一构建一次通过 299/299。按名称核对，保留 D1 计量阶段的 294 项并新增 5 项，无遗漏、重复、跳过或取消。 |
| 软删除回归 | 通过 MCP 对照显式 ID、选择集和查询的预演、审批、执行及结果可见性。核对 Gmail 的回收站和草稿处理、Outlook 的移动回执与失败重试、IMAP 的目标 UID 及后台交接。另用改动前创建的本地任务核对审批、续跑和历史查询。 |
| 同邮箱移动和软删除预检 | 三家服务商均对照显式 ID、选择集、查询的全允许、混合拒绝、全拒绝及免审批直接执行。覆盖盲移、样本脱敏、读取审批、Gmail 多标签和 IMAP 角色目录。21 个 IMAP 邮箱分段核对目标和来源，最终只产生一次写入审批。对照第 101 个受限有效成员被拒、旧进度重检、成员变更、相关授权变化和零命中来源。分段期间若需审批的成员全部失效，仅剩免审批成员，新旧断点均返回 `CONFLICT`，不生成写入项。 |
| D1 计量 | 按执行次数核对单条语句、混合批次、失败回滚、会话书签和嵌套计量。用独立的 workerd 夹具检查 MailCP 的 50 次 D1 调用保守阈值。改动前后全量回归的 97 条 D1、分段及 IMAP 调用记录一致。这些测试只验证本地调度，生产环境中跨步骤的子请求计数仍需单独核验。 |
| 纯标志修改回归 | 通过 MCP 对照 Gmail、Outlook、IMAP 的预演、审批、逐项写入和批量请求。显式 ID、选择集和查询均覆盖允许、拒绝和混合范围。另验证旧审批恢复、权限撤销、取消、幂等重提和只重试失败项。 |
| 显式 ID 移动回归 | 通过 MCP 核对 Gmail 条件性移除标签、Outlook 部分失败后的单项重试、IMAP 新引用和缺少新 UID 时的处理。混合批次覆盖同邮箱和跨邮箱审批、幂等重提、副本写入后清理限流及恢复。另验证目标授权变更、来源目录拒绝和旧审批继续执行。 |
| 标志预演与授权变更 | 205 个成员的选择集分段检查 203 个受限的有效目标，最后一项被拒、选择集变更或目标账号收紧权限时均不生成写入审批。两邮箱对照覆盖零命中来源仅改变写入规则、同时收紧读取规则，以及审批后收紧读取权限时隐藏历史结果。 |
| IMAP 查询和升级回归 | 用内存连接核对 ImapFlow 实际发出的 UID SEARCH，区分未指定标志、显式布尔值、空命中和服务器拒绝。模拟已发送、回收站和草稿查询，核对分页、选择集重试及后续批量写入。旧游标和已扫描的旧断点要求重建。覆盖审批、幂等重提、取消和历史结果。独立建集、查询写入及预演都验证了手动删除和定时清理后旧成员页保持失效，已完成的写入不会自动重做。 |
| IMAP 批量目录回归 | 移动和改名均覆盖审批与免审批路径。测试验证不可选的中间目录不会使预检漏掉目标路径的 `\NoInferiors` 限制，连续改名也会保留占位目录声明的子目录状态。另覆盖混合分隔符、直接父目录依赖、路径复用、分段预检、回执异常与重试。 |
| 查询预检回归 | 全量测试覆盖单邮箱过滤条件、目录角色和混合服务商查询。按查询创建选择集或写入时，在创建任务前检查每个参与邮箱。多邮箱、多目录读取保留可用来源的结果和其他来源的警告，测试同时核对续页结果。 |
| 收件箱和多邮箱审批回归 | 模拟 IMAP 拒绝扩展 `LIST` 时的默认查询、目录 ID 和收件箱角色查询。多邮箱测试覆盖服务商不支持目录角色、状态筛选或全文搜索条件的情况，核对两种邮箱顺序下的审批范围、授权、凭据读取、首页警告和续页结果。 |
| 混合目录角色回归 | 模拟 IMAP 拒绝扩展 `LIST`，核对审批和免审批查询的收件箱结果、角色警告、分页及实时权限检查。混合查询归档和收件箱时，不带具体错误码的 `BAD` 或 `NO` 只影响需要查询角色的目录。另验证了带 `UNAVAILABLE` 错误码的故障、按角色授权和严格构建选择集时仍会报错。 |
| 目录路径复核与排序回归 | IMAP 解析角色后，第二次扩展 `LIST` 失败时仍按原路径复核，涉及角色授权时保持严格校验。排序测试覆盖排除不支持的角色或筛选条件后只剩一个来源的情况，同时验证排序不能排除原本可查询的邮箱。 |
| 重新授权与 IMAP 目录计数回归 | 模拟 Gmail 在查询前、等待审批时或翻页间需要重新授权，验证按 `is_flagged` 筛选时 Outlook 仍按收件时间升序返回两页。IMAP 列表和搜索按目录 ID、归档角色或归档与收件箱组合读取时均不请求计数。`folder_get` 在服务器拒绝计数时保留目录信息，仍报告目录不存在、服务不可用和认证失败。 |
| IMAP 草稿目录回归 | 新建、回复和转发草稿覆盖可选与只写目录的两种排列、仅有 `\Noselect` 实体目录、只有 `\NonExistent` 占位目录、目标变化和未声明角色时的白名单与黑名单。20 封同邮箱草稿预演与审批准备各查询一次草稿箱，附件清单复用该连接，均跳过 `STATUS`。 |
| IMAP 移动回归 | 在本地模拟服务器上用 ImapFlow 验证普通移动、软删除和恢复。分别模拟复制、标记删除、按 UID 清除失败，检查目标引用和重试范围。另覆盖缺少 `COPYUID`、单纯复制、缺少安全移动能力、原生 `MOVE` 和 IMAP4rev2。 |
| 目标目录预检 | Gmail、Outlook 和 IMAP 的本地模拟对比邮件 ID、已保存选择集和查询型操作的目标写入限制，另覆盖 IMAP 与 Outlook 混合选择集。21 个 IMAP 邮箱按 ID 和选择集分段预检，每段外部请求不超过 50 次。最后一个邮箱的目标无效或不允许写入时，任务不会进入写入审批。 |
| 移动来源预检 | 对照邮件 ID、已保存选择集和查询三种入口，覆盖 IMAP 当前引用变化、失效成员、Outlook 同邮箱移动及 Outlook 和 Gmail 跨邮箱移动。41 封邮件的来源检查分别使用 3 次 Graph 或 Gmail 批量请求。三个服务商的第 401 封邮件来源不符时，Workflow 续检均返回 `INVALID_ARGUMENT`，任务未进入写入审批。 |
| 跨邮箱移动审批续期 | 按邮件 ID 和已保存的选择集分别模拟来源、目标及两端令牌过期，以及上游返回 401。`auto` 和 `async` 由 Workflow 续期并核对目录后再请求审批，`sync` 在创建任务前拒绝。来源不符、目标禁止写入、选择集变化或授权失效时，任务在写入审批前失败。选择集未指定来源目录且目标无需续期时，仍可直接进入审批。 |
| IMAP 同步移动预算 | 同时使用名称和角色规则时，同一邮箱自动移动 3 封、显式同步移动 4 封分别使用 33、42 次模拟外部请求，所有目标引用都能返回。源和目标都命中读取白名单的目录 ID 时，额外配置无关名称不改变 4 封邮件的 27 次请求。模拟 `LIST` 不可用时，收件箱角色和 ID 均能按明确的目录授权完成移动和复制。 |
| IMAP 跨邮箱移动预算 | 模拟两端按名称限制目录，移动 1 封用了 36 次外部请求。移动 2 封时，显式同步在创建任务前拒绝，自动模式在写入前转入后台，分步完成 2 次复制和 2 次源件删除。仅来源按名称限制时，2 封用 48 次请求同步完成。仅目标按名称限制写入时，读取规则按 ID 或名称匹配均使用 48 次外部请求和 38 次 D1 调用。读取权限要求的角色缺失时，结果隐藏目标引用。 |
| IMAP 跨邮箱 Workflow 分组 | 通过完整 Workflow 入口模拟移动 2 封邮件。两端都按名称限制时，默认预算下分为两个实例，每个实例使用 27 次外部请求和 22 次 D1 调用。预算设为 500 时，同一实例用 54 次外部请求完成。不限目录时，默认预算下同一实例用 36 次外部请求完成。 |
| IMAP 草稿和插入预算 | 4 个邮箱各处理 1 封，核对目录 ID 白名单以及增加无关名称后的结果。编辑草稿、回复存草稿、转发存草稿每批均用 36 次模拟外部请求。按 ID 或收件箱角色插入共用 24 次，无需查询目录。 |
| IMAP 多邮箱同步写入 | 模拟 3 个邮箱各标记 1 封邮件为已读，共 45 次外部请求。同一邮箱标记 4 封共 42 次，均返回全部引用。另覆盖修改状态、编辑草稿、永久删除、无附件回复和转发的超预算场景，核对首次写入前的拒绝和自动转后台行为。 |
| 目录角色和恢复目标 | Gmail 按 ID 或角色定位回收站和软删除无需请求标签详情，按名称授权时查询标签清单。IMAP 恢复在预演、审批准备和执行时拒绝标有 `\NonExistent` 的目标，并允许恢复到仅标有 `\Noselect` 的实体目录。 |
| IMAP 写入与重试回归 | 模拟写入前的目录查询、打开目录和读取邮件失败，核对任务项状态及 `job_retry` 恢复后的实际写入次数。另模拟写入回执丢失、标记写入后复核失败和同批不同目录出现不同结果，核对重试范围。 |
| IMAP 多步写入回归 | 替换草稿时模拟原稿删除失败、新稿 ID 缺失或重复、`UIDVALIDITY` 变化，核对删除命令和新稿引用。单封和批量标记测试覆盖第二条命令被拒绝、未获确认和批内邮件已不存在的情况，确认部分写入不会重试。 |
| `npm run test:sdk` | 关闭外部网络和 TCP 探测后，Nodemailer 与 PostalMime 的本地 MIME 往返测试通过。公网端点测试另列如下。 |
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

2026-11-29 将第二个 MCP 入口改为 `/mcp/all-read-only`。两个入口注册同一套工具。第二个入口为所有工具设置 `readOnlyHint`，可能使客户端跳过写操作确认。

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

运行 `npm run test:live`。为某个测试邮箱提供 `volume_count: 10000` 或更高的值，再运行 10,000 条原生引用的选择集验收。Workers Paid 默认每个 Workflow 最多 10,000 步。D1 每次 Worker 调用的查询上限在 Workers Free 为 1,000 次，在 Workers Paid 默认为 10,000 次。实际使用量还需按服务商延迟、限流和目标分布测量。[Workflows 限制](https://developers.cloudflare.com/workflows/reference/limits/) · [D1 限制](https://developers.cloudflare.com/d1/platform/limits/)

在测试账户上补齐以下验收，并记录上游响应和 Job ID。记录可以使用工具和任务的 trace ID。

- [ ] 在实际部署重复已认证的脚本用例，覆盖 Gmail 和 Microsoft 的授权、access token 到期刷新及并发刷新。凭据表可读取 `revision` 和 `expires_at` 以确认刷新，密文和 token 不进入验收记录。
- [ ] 在 ChatGPT 和另一个 MCP 客户端测试发现、同意、工具调用、过期刷新及撤销，并验证 Gmail restricted scopes 和 Microsoft 组织策略。
- [ ] 使用有发送权限的专用邮箱验证 SMTP 465 和 587 的认证与投递，确认收件人和草稿处置。对批准链接测试改动收件人、正文、授权或固定集合后的拒绝。
- [ ] 相同选择集顺序执行标记、移动、恢复，核对引用更新和未解析结果。利用 10,000 条目标验证可取消、限流与失败后续跑。对 429、响应丢失、UIDVALIDITY 变化及撤销进行故障验收。
- [ ] 验证永久删除、清空回收站和各服务商实际接收的发件名称与别名。
- [ ] 检查监控、保留策略、OAuth 合规、备份恢复以及实际负载和费用。

## 接续开发

待取得专用测试账户和 MCP 测试授权后，运行只读及 TLS 探测，再执行附件、写入、确认、并发刷新和规模用例。按上表记录各账户实际能力和验收结果。
