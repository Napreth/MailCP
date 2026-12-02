import { getCookie, setCookie } from "hono/cookie";
import { adminOrigin, oauthPagePath } from "../env.ts";
import type { AuthContext, Session } from "../auth/browser.ts";
import type { ErrorCode } from "../domain/errors.ts";
import type { AccountStatus, ProviderKind } from "../domain/model.ts";
import type { AccountPermission, ClientPermission } from "../domain/scopes.ts";

const locales = ["en", "zh-CN"] as const;
export type Locale = typeof locales[number];
const languageLabels: Record<Locale, string> = { en: "English", "zh-CN": "简体中文" };
const localeCookie = "mailcp_locale";
const localeParameter = "ui_lang";

const english = {
  header: { language: "Language", account: "Cloudflare account", signOut: "Sign out" },
  auth: {
    signIn: "Sign in", continueCloudflare: "Sign in with Cloudflare",
    setup: "Sign-in setup required", setupPrefix: "Set ", setupSuffix: " in the Worker settings.",
    authorize: "Authorize MCP client", clientAccess: (client: string) => `Authorize ${client} to access your mail`,
    redirectHost: "Redirect host", connectAccount: "Add an account", reloadAfterConnect: ", then reload this page.",
    deny: "Deny", allow: "Allow", globalPermissions: "Global permissions", useGlobal: "Use global settings",
    allAccounts: "All accounts", futureAccounts: "Accounts you add later will also use the global permissions.",
  },
  account: {
    homeTitle: "Connections", empty: "No mail accounts",
    enabledPermissions: (count: number) => `${count} ${count === 1 ? "permission" : "permissions"} enabled`,
    authorizedClients: (count: number) => `${count} ${count === 1 ? "client" : "clients"} authorized`,
    aliasCount: (count: number) => `${count} ${count === 1 ? "alias" : "aliases"}`,
    list: "Accounts", add: "Add account", addProvider: (provider: string) => `Add ${provider}`,
    display: "Display name", sender: "Sender name", aliases: "Sending aliases",
    aliasAddress: "Alias email address", addAlias: "Add alias", removeAlias: "Remove alias",
    settings: "Account settings", profile: "Account details", connection: "Server settings", permissionSettings: "Permissions",
    settingsSaved: "Settings saved.", connectionSetup: "Connection setup", choosePermissions: "Permission selection", provider: "Mail provider",
    selectPermissions: "Permissions", email: "Email address", incoming: "Incoming (IMAP)", outgoing: "Outgoing (SMTP)",
    selectPermission: "Select at least one permission.",
    googleUnavailable: "Google OAuth is not configured.", microsoftUnavailable: "Microsoft OAuth is not configured.",
    host: "Server", port: "Port", username: "Username", encryption: "Encryption", password: "Password or access token",
    configureSmtp: "Configure outgoing mail",
    retainedSecret: "Leave blank to keep", authType: "Authentication", keepAuth: "Keep current",
    passwordAuth: "Password", tokenAuth: "OAuth2 access token",
    save: "Save", next: "Next", back: "Back", connect: "Connect", cancel: "Cancel", deleteAccount: "Delete account",
    deleteAccountDetail: (address: string) => `Remove ${address} from MailCP and revoke client access to this mailbox.`,
  },
  outlookDevice: { instructions: "Enter this code on Microsoft’s sign-in page, then return here.", open: "Open Microsoft", finish: "Finish connection",
    pending: "Microsoft is still waiting for approval. Try again after authorizing." },
  client: { list: "Clients", empty: "No authorized clients", noPermissions: "No active permissions",
    accountCount: (count: number) => `${count} ${count === 1 ? "account" : "accounts"}`,
    edit: "Edit permissions", saved: "Permissions saved.", noAccounts: "No connected accounts can grant permissions.",
    deleteAuthorization: "Delete authorization",
    deleteAuthorizationDetail: (client: string) => `${client} will lose mailbox access through this authorization.`,
    accountAccess: "Allow access to this account", basicAccess: "Basic access", basicDetails: "Email address, display name, and available folders and classifications.",
    accountLimit: "Account limit",
    allAccountAccess: "Allow access to all accounts",
    requireConfirmation: "Require confirmation", onlyRecipients: "Specific recipients only", onlySenders: "Specific senders and recipients only",
    recipientEntries: "Recipient addresses or domains", recipientPlaceholder: "One address or domain per line",
    partial: "Partial access", keep: "Keep partial access", enableGroup: "Allow", disableGroup: "Deny",
    onlyFolders: "Only selected folders", exceptFolders: "Except selected folders", chooseFolders: "Choose folders",
    removeFolder: "Remove", moreFolders: "Load more folders", loadingFolders: "Loading folders…",
    failedFolders: "Couldn't load folders.", searchFolders: "Search folders",
    noFolders: "No folders available", noFolderMatches: "No matching folders", retryFolders: "Try again",
    gmailFolders: { INBOX: "Inbox", DRAFT: "Drafts", SENT: "Sent", Archive: "Archive", SPAM: "Spam", TRASH: "Trash" },
    sharedFolders: { inbox: "Inbox", drafts: "Drafts", sent: "Sent", archive: "Archive", junk: "Spam", trash: "Trash" },
    standardFolders: "Standard folders", legacyFolders: "This rule still uses previously selected folders. Selecting a folder or entering a name replaces them.",
    clearLegacyFolders: "Clear previous selections",
    folderName: "Folder name", folderNameExample: "Folder name, e.g. favorites", addFolderName: "Add",
    folderNameLimit: "Add up to 100 folder names.",
    selectedFolders: (count: number | string) => `${count} selected`, mailPermissions: "Mail permissions", mailboxManagement: "Mailbox management",
    requiredAccess: "Required", unavailable: "Unavailable", savePermissions: "Save changes", unsaved: "Unsaved changes" },
  confirmation: {
    signIn: "Sign in to review this request", reload: ", then reload this page.",
    denied: "Request cancelled", expired: "Request expired", approved: "Approved",
    failed: "Job failed", partial: "Job partially failed",
  },
  error: { title: "Request failed", back: "Home", tooLarge: "Request is too large." },
  providers: { gmail: "Gmail", outlook: "Outlook", imap: "IMAP/SMTP" } satisfies Record<ProviderKind, string>,
  permissions: { read: "Read", write: "Write", send: "Send", delete: "Delete" } satisfies Record<AccountPermission, string>,
  permissionGroups: {
    read: { name: "Read mail", description: "Read messages and attachments." },
    write: { name: "Write mail", description: "Create drafts, insert mail, or create copies in a folder." },
    modify: { name: "Edit mail content", description: "Edit the subject, body, or other content of an existing draft." },
    state: { name: "Message status and classification", description: "Change read status, flags, labels, or categories on messages." },
    move: { name: "Move mail", description: "Move mail between folders, including Trash." },
    send: { name: "Send", description: "Send, reply to, or forward mail." },
    purge: { name: "Permanently delete", description: "Permanently delete mail or empty the trash." },
    folders: { name: "Manage folders", description: "Create, rename, move, or delete folders." },
    labels: { name: "Manage labels and categories", description: "Create, rename, or delete labels and categories." },
  } satisfies Record<ClientPermission, { name: string; description: string }>,
  statuses: { active: "Connected", reauth_required: "Reconnect", disabled: "Disconnected", error: "Error" } satisfies Record<AccountStatus, string>,
};

export type Messages = typeof english;
const chinese: Messages = {
  header: { language: "语言", account: "Cloudflare 账号", signOut: "退出登录" },
  auth: {
    signIn: "登录", continueCloudflare: "使用 Cloudflare 登录",
    setup: "需要配置登录", setupPrefix: "请在 Worker 设置中配置 ", setupSuffix: "。",
    authorize: "授权 MCP 客户端", clientAccess: client => `授权 ${client} 访问你的邮箱`,
    redirectHost: "回调主机", connectAccount: "添加账号", reloadAfterConnect: "后重新加载此页。",
    deny: "拒绝", allow: "授权", globalPermissions: "全局权限", useGlobal: "使用全局设置",
    allAccounts: "所有账号", futureAccounts: "以后添加的账号也会使用全局权限。",
  },
  account: {
    homeTitle: "连接", empty: "暂无邮箱账号",
    enabledPermissions: count => `已开启 ${count} 项权限`, authorizedClients: count => `已授予 ${count} 个客户端`,
    aliasCount: count => `${count} 个别名`,
    list: "账号", add: "添加账号", addProvider: provider => `添加 ${provider} 账号`,
    display: "显示名称", sender: "发件名称", aliases: "发件别名",
    aliasAddress: "别名邮箱地址", addAlias: "添加别名", removeAlias: "删除别名",
    settings: "账号设置", profile: "账号资料", connection: "服务器设置", permissionSettings: "权限设置",
    settingsSaved: "设置已保存。", connectionSetup: "连接配置", choosePermissions: "权限选择", provider: "邮箱服务",
    selectPermissions: "权限", email: "邮箱地址", incoming: "收件（IMAP）", outgoing: "发件（SMTP）",
    selectPermission: "请至少选择一项权限。",
    googleUnavailable: "尚未配置 Google OAuth。", microsoftUnavailable: "尚未配置 Microsoft OAuth。",
    host: "服务器", port: "端口", username: "用户名", encryption: "加密方式", password: "密码或访问令牌",
    configureSmtp: "配置发件服务器",
    retainedSecret: "留空保留", authType: "认证方式", keepAuth: "保留当前方式",
    passwordAuth: "密码", tokenAuth: "OAuth2 访问令牌",
    save: "保存", next: "下一步", back: "上一步", connect: "连接", cancel: "取消", deleteAccount: "删除账号",
    deleteAccountDetail: address => `从 MailCP 移除 ${address} 并撤销客户端对该邮箱的访问权限。`,
  },
  outlookDevice: { instructions: "在微软登录页输入以下代码，授权后返回此页。", open: "打开微软登录页", finish: "完成连接",
    pending: "微软正在等待授权。授权后再试一次。" },
  client: { list: "客户端", empty: "暂无客户端", noPermissions: "无有效权限",
    accountCount: count => `${count} 个账号`,
    edit: "编辑权限", saved: "权限已保存。", noAccounts: "当前没有可授权的已连接账号。",
    deleteAuthorization: "删除授权",
    deleteAuthorizationDetail: (client: string) => `删除后，${client} 将无法通过此授权访问邮箱。`,
    accountAccess: "允许访问此账号", basicAccess: "基础访问", basicDetails: "邮箱地址、显示名，以及可用的文件夹和分类。",
    accountLimit: "账号限制",
    allAccountAccess: "允许访问所有账号",
    requireConfirmation: "需要确认", onlyRecipients: "仅限特定收件人", onlySenders: "仅限特定发件地址和收件人",
    recipientEntries: "收件地址或域名", recipientPlaceholder: "每行一个地址或域名",
    partial: "部分开启", keep: "保留部分权限", enableGroup: "允许", disableGroup: "拒绝",
    onlyFolders: "仅限指定目录", exceptFolders: "排除指定目录", chooseFolders: "选择目录",
    removeFolder: "移除", moreFolders: "加载更多目录", loadingFolders: "正在读取目录…",
    failedFolders: "无法加载目录。", searchFolders: "搜索目录",
    noFolders: "没有可选目录", noFolderMatches: "没有匹配的目录", retryFolders: "重试",
    gmailFolders: { INBOX: "收件箱", DRAFT: "草稿箱", SENT: "已发送", Archive: "归档", SPAM: "垃圾邮件", TRASH: "回收站" },
    sharedFolders: { inbox: "收件箱", drafts: "草稿箱", sent: "已发送", archive: "归档", junk: "垃圾邮件", trash: "回收站" },
    standardFolders: "通用目录", legacyFolders: "这条规则仍使用之前选定的目录。选择通用目录或输入目录名后会替换旧设置。",
    clearLegacyFolders: "清除原来的选择",
    folderName: "目录名", folderNameExample: "目录名，例如 favorites", addFolderName: "添加",
    folderNameLimit: "最多可添加 100 个目录名。",
    selectedFolders: count => `已选 ${count} 个`, mailPermissions: "邮件权限", mailboxManagement: "邮箱管理",
    requiredAccess: "必需", unavailable: "不可用", savePermissions: "保存更改", unsaved: "有未保存的更改" },
  confirmation: {
    signIn: "登录后审核请求", reload: "后重新加载此页。",
    denied: "请求已取消", expired: "请求已过期", approved: "批准成功",
    failed: "任务失败", partial: "任务部分失败",
  },
  error: { title: "请求失败", back: "返回首页", tooLarge: "请求过大。" },
  providers: { gmail: "Gmail", outlook: "Outlook", imap: "IMAP/SMTP" },
  permissions: { read: "读取", write: "写入", send: "发件", delete: "删除" },
  permissionGroups: {
    read: { name: "读取邮件", description: "读取邮件内容和附件。" },
    write: { name: "写入邮件", description: "在文件夹内新建草稿、插入邮件或创建邮件副本。" },
    modify: { name: "修改邮件", description: "编辑已有草稿的主题、正文等内容。" },
    state: { name: "邮件状态与分类", description: "修改邮件的已读状态、旗标，或加减标签和类别。" },
    move: { name: "移动邮件", description: "在目录间移动邮件，包括移入回收站。" },
    send: { name: "发送", description: "发送、回复或转发邮件。" },
    purge: { name: "永久删除", description: "永久删除邮件或清空回收站。" },
    folders: { name: "管理文件夹", description: "新建、重命名、移动或删除文件夹。" },
    labels: { name: "管理标签与类别", description: "新建、重命名或删除标签和类别。" },
  },
  statuses: { active: "已连接", reauth_required: "需要重连", disabled: "已断开", error: "错误" },
};

const chineseErrors = new Map(Object.entries({
  "Only the instance owner can sign in.": "只有实例所有者可以登录。",
  "Allow User Details Read in Cloudflare to sign in.": "请在 Cloudflare 授权页勾选 User Details Read 后重试。",
  "Cloudflare user details could not be verified. Start again.": "无法读取 Cloudflare 用户资料，请重新登录。",
  "The authorization session expired.": "授权已过期，请重新开始。",
  "The form could not be verified. Reload the page.": "表单已失效，请刷新页面。",
  "Choose account permissions.": "请选择账号权限。",
  "Select an authorization decision.": "请选择是否授权。",
  "Enter valid names and sending aliases.": "请检查名称和发件别名。",
  "The provider has not verified one or more sending aliases.": "发件别名须在邮箱服务商处验证。",
  "The provider did not grant the selected permissions.": "邮箱服务商未授予所选权限。",
  "Reconnect using the same mailbox.": "请使用原邮箱账号重新连接。",
  "Authorize the Outlook address you entered.": "请授权你填写的 Outlook 邮箱。",
  "Microsoft did not complete the device authorization. Start again.": "微软未完成设备授权，请重新开始。",
  "Mailbox authorization did not complete. Try again.": "邮箱授权未完成，请检查配置后重试。",
  "The account changed. Reload the page.": "账号设置已变更，请刷新页面。",
  "Permissions changed. Reload the page.": "授权权限已变更，请刷新页面。",
  "The client authorization is unavailable.": "该客户端授权已失效或不存在。",
  "The account cannot grant the selected permission.": "该账号无法授予所选权限。",
  "Choose fewer folders.": "请选择更少的目录。",
  "Invalid folder list.": "目录列表无效。",
  "Invalid folder name.": "目录名无效。",
  "Unknown standard folder.": "通用目录无效。",
  "Use standard folders in the global policy.": "请刷新页面，再为全局权限选择通用目录。",
  "Choose a folder from the selected account.": "请选择该账号下的目录。",
  "Enter a valid email address.": "请输入有效的邮箱地址。",
  "Enter credentials for the configured servers.": "请输入服务器凭据。",
  "Select an authentication method.": "请选择认证方式。",
  "Configure SMTP to enable sending.": "请先配置 SMTP 服务器。",
  "Use a public mail server hostname.": "请输入公网邮件服务器域名。",
  "The mail server did not resolve exclusively to public addresses.": "邮件服务器域名必须解析到公网 IP 地址。",
  "Select a TLS encryption method.": "请选择 TLS 或 STARTTLS。",
  "Enter a port between 1 and 65535.": "请输入 1 到 65535 之间的端口号。",
  "Cloudflare Workers cannot connect to port 25.": "Cloudflare Workers 无法连接 25 端口。",
  "Enter a valid username.": "请输入有效的用户名。",
  "This IMAP server does not support permanent deletion.": "此 IMAP 服务器不支持永久删除权限。",
  "Google OAuth is unavailable.": "尚未配置 Google OAuth。",
  "Microsoft OAuth is unavailable.": "尚未配置 Microsoft OAuth。",
  "The provider did not issue a renewable token.": "服务商未签发刷新令牌。",
  "The attachment link expired or is unavailable.": "附件链接已过期或不可用。",
  "This confirmation has expired or was already used.": "确认请求已过期或已使用。",
}));
const chineseErrorCodes: Partial<Record<ErrorCode, string>> = {
  INVALID_ARGUMENT: "请检查输入。",
  UNAUTHENTICATED: "请先登录。",
  PERMISSION_DENIED: "权限不足。",
  REAUTH_REQUIRED: "请重新连接账号。",
  NOT_FOUND: "找不到请求的内容。",
  RATE_LIMITED: "请求过于频繁，请稍后重试。",
  UPSTREAM_UNAVAILABLE: "邮箱服务暂时不可用。",
};

export interface BrowserView {
  locale: Locale;
  t: Messages;
  owner?: Pick<Session, "csrf" | "identity_display_name">;
  languages: { locale: Locale; label: string; href: string }[];
}

function localeValue(value: string | undefined) { return locales.find(locale => locale === value); }

function browserLocale(header: string | undefined) {
  const preferences = (header ?? "").split(",").map(value => {
    const [name, ...parameters] = value.trim().toLowerCase().split(";");
    const weight = parameters.find(parameter => parameter.trim().startsWith("q="));
    return { language: name.split("-")[0], quality: weight ? Number(weight.trim().slice(2)) : 1 };
  }).filter(item => item.quality > 0 && item.quality <= 1).sort((a, b) => b.quality - a.quality);
  return preferences.find(item => item.language === "en" || item.language === "zh")?.language === "zh" ? "zh-CN" : "en";
}

export function requestLocale(c: AuthContext): Locale {
  return localeValue(getCookie(c, localeCookie)) ?? browserLocale(c.req.header("accept-language"));
}

function languagePage(path: string) {
  return path === "/" || path === oauthPagePath
    || /^\/(?:confirm\/[^/]+|accounts\/(?:[^/]+|new\/(?:gmail|outlook|imap))|clients\/[^/]+\/permissions)$/.test(path);
}

export function switchLanguage(c: AuthContext) {
  const desired = localeValue(c.req.query(localeParameter));
  if (!desired || c.req.method !== "GET" || !languagePage(c.req.path)) return;
  const url = new URL(c.req.url);
  url.searchParams.delete(localeParameter);
  setCookie(c, localeCookie, desired, { httpOnly: true, secure: url.protocol === "https:", sameSite: "Lax", path: "/", maxAge: 365 * 24 * 3600 });
  return c.redirect(url.pathname + url.search, 303);
}

export function browserView(c: AuthContext, owner?: Session): BrowserView {
  const locale = requestLocale(c);
  return pageView(locale, new URL(c.req.method === "GET" ? c.req.url : "/", adminOrigin(c.env)), owner);
}

export function pageView(locale: Locale, address: URL, owner?: BrowserView["owner"]): BrowserView {
  const target = new URL(languagePage(address.pathname) ? address.href : "/", address);
  return {
    locale, t: locale === "zh-CN" ? chinese : english, owner,
    languages: locales.map(value => {
      target.searchParams.set(localeParameter, value);
      return { locale: value, label: languageLabels[value], href: target.pathname + target.search };
    }),
  };
}

export function localizedError(view: BrowserView, error: { code: ErrorCode; message: string }) {
  return view.locale === "en" ? error.message : chineseErrors.get(error.message) ?? chineseErrorCodes[error.code] ?? view.t.error.title;
}
