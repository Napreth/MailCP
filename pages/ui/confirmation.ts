import { html } from "hono/html";
import type { ConfirmationPreview, ReviewDetail, ReviewField } from "../../src/admin/confirmation-view.ts";
import type { BrowserView } from "../../src/admin/i18n.ts";
import { hasVisibleText } from "../../src/domain/text.ts";
import { hidden, layout } from "./layout.ts";

function previewDocument(markup: string) {
  return '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; base-uri &#39;none&#39;; form-action &#39;none&#39;">'
    + '<style>body{font:14px/1.5 system-ui;overflow-wrap:anywhere}table{border-collapse:collapse}th,td{padding:3px 6px;border:1px solid #ccc}</style>'
    + markup;
}

const titles: Record<string, readonly [string, string]> = {
  message_list: ["List mail", "列出邮件"], message_search: ["Search mail", "搜索邮件"], message_get: ["Read mail", "读取邮件"],
  message_create: ["Create mail", "创建邮件"], send: ["Send mail", "发送邮件"], draft: ["Create drafts", "新建草稿"],
  insert: ["Insert mail", "写入邮件"], message_update: ["Change mail", "更改邮件"], message_send: ["Send mail", "发送邮件"],
  message_reply: ["Reply to mail", "回复邮件"], message_forward: ["Forward mail", "转发邮件"], message_move: ["Move mail", "移动邮件"],
  message_copy: ["Copy mail", "复制邮件"], message_delete: ["Move mail to Trash", "移入回收站"],
  folder_create: ["Create folders", "新建文件夹"], folder_update: ["Rename folders", "重命名文件夹"],
  folder_move: ["Move folders", "移动文件夹"], folder_copy: ["Copy folders", "复制文件夹"], folder_delete: ["Delete folders", "删除文件夹"],
  tag_create: ["Create labels or categories", "新建标签或类别"], tag_update: ["Edit labels or categories", "修改标签或类别"],
  tag_delete: ["Delete labels or categories", "删除标签或类别"], trash_restore: ["Restore mail", "恢复邮件"],
  trash_purge: ["Permanently delete mail", "永久删除邮件"], trash_empty: ["Empty Trash", "清空回收站"],
  attachment_list: ["List attachments", "列出附件"], attachment_get: ["Read attachments", "读取附件"],
  selection_create: ["Select mail", "选取邮件"], selection_get: ["View selected mail", "查看已选邮件"],
};
const roles = {
  inbox: ["Inbox", "收件箱"], sent: ["Sent", "已发送"], drafts: ["Drafts", "草稿箱"], archive: ["Archive", "归档"],
  junk: ["Junk", "垃圾邮件"], trash: ["Trash", "回收站"], all: ["All mail", "所有邮件"], starred: ["Starred", "已加星标"],
  unread: ["Unread", "未读"], custom: ["Custom folder", "自定义文件夹"],
} as const;
const labels: Record<ReviewField["label"], readonly [string, string]> = {
  action: ["Action", "操作"], access: ["What will be read", "读取内容"], importance: ["Importance", "重要性"],
  account: ["Account", "账号"], from: ["From", "发件人"], to: ["To", "收件人"], cc: ["Cc", "抄送"], bcc: ["Bcc", "密送"],
  messageKey: ["Message reference", "邮件标识"], currentName: ["Current name", "当前名称"],
  senderHeader: ["Sender header", "代发地址（Sender）"], replyTo: ["Reply-To", "回复地址"],
  query: ["Search", "搜索词"], folder: ["Folders", "目录"], destination: ["Destination", "目标目录"],
  sourceMailbox: ["Source mailbox", "来源邮箱"], destinationMailbox: ["Destination mailbox", "目标邮箱"],
  before: ["Before", "早于"], after: ["From date", "起始时间"], name: ["Name", "名称"], color: ["Color", "颜色"],
  attachments: ["Attachments", "附件"], originalAttachments: ["Original attachments", "原邮件附件"],
  subject: ["Subject", "主题"], newSubject: ["New draft subject", "草稿新主题"], maxCount: ["Maximum messages", "邮件数量上限"],
  readPage: ["Requested page", "请求页"], pageLimit: ["Maximum items on this page", "本页条数上限"], sort: ["Order", "排序方式"],
  totalChars: ["Maximum characters in this request", "本次字符总上限"], charsPerMessage: ["Maximum characters per message", "每封正文字符上限"],
  totalBytes: ["Maximum attachment bytes", "附件总字节上限"],
  labels: ["Labels", "标签"], categories: ["Categories", "类别"], thread: ["Thread", "会话"],
  addLabels: ["Add labels", "添加标签"], removeLabels: ["Remove labels", "移除标签"], replaceLabels: ["Replace labels with", "将标签替换为"],
  addCategories: ["Add categories", "添加类别"], removeCategories: ["Remove categories", "移除类别"], replaceCategories: ["Replace categories with", "将类别替换为"],
  sourceFolders: ["Move from", "来源目录或标签"], selection: ["Selection ID", "选择集编号"], selectionSize: ["Messages in selection", "选择集邮件数"],
  selectionPositions: ["Member positions on this page", "本页成员序号"],
  selectionTtl: ["Requested selection lifetime (seconds)", "请求的选择集有效期（秒）"],
  sourceFolder: ["Source folder", "来源目录"], parentFolder: ["Destination parent", "目标父目录"],
  startMessage: ["Starting message number", "起始邮件序号"], startCharacter: ["Starting character", "正文起始字符位置"],
  startAttachment: ["Starting attachment number", "起始附件序号"],
  implicitRemovals: ["Also remove if present", "如存在则一并移除"],
  related: ["Related message", "关联邮件"], relation: ["Relationship", "关联类型"], excluded: ["Excluded messages", "排除的邮件"],
  read: ["Read", "已读"], starred: ["Starred", "星标"], flagged: ["Flagged", "旗标"], draft: ["Draft", "草稿"],
  answered: ["Answered", "已回复"], forwarded: ["Forwarded", "已转发"], hasAttachments: ["Has attachments", "有附件"],
};
const details: Record<ReviewDetail, readonly [string, string]> = {
  firstPage: ["First page", "首页"], continuation: ["Continuation", "续页"], defaultOrder: ["Default order", "默认顺序"],
  receivedAt: ["Received time", "收件时间"], sentAt: ["Sent time", "发件时间"],
  asc: ["Oldest first", "从早到晚"], desc: ["Newest first", "从晚到早"],
  draft: ["Save as draft", "保存为草稿"], send: ["Send", "直接发送"], insert: ["Insert into mailbox", "写入邮箱"],
  metadata: ["Metadata", "元数据"], text: ["Plain text body", "纯文本正文"], html: ["HTML body", "HTML 正文"],
  appendAttachments: ["Append files to MIME", "在原始 MIME 附件之外追加文件"],
  mimeWrite: ["Use complete MIME message", "使用完整 MIME 邮件（包含邮件头、正文和附件）"],
  mime: ["Full MIME content for the client", "向客户端提供完整 MIME 内容"],
  raw: ["Full original message (MIME)", "完整原始邮件（MIME）"], resource: ["Downloadable file", "可下载的附件文件"],
  attachmentText: ["Attachment text", "附件文本"], headers: ["Message headers", "邮件头"],
  attachmentMetadata: ["Attachment metadata", "附件元数据"], noQuotes: ["Hide quoted text", "隐藏引用原文"],
  markRead: ["Mark as read", "标为已读"], markUnread: ["Mark as unread", "标为未读"],
  star: ["Add star", "加星标"], unstar: ["Remove star", "取消星标"], flag: ["Flag", "添加旗标"], unflag: ["Unflag", "取消旗标"],
  low: ["Low", "低"], normal: ["Normal", "普通"], high: ["High", "高"],
  clearAttachments: ["Remove all attachments", "移除全部附件"], replaceAttachments: ["Replace attachments", "替换附件"],
  clearLabels: ["Remove all labels", "清空全部标签"], clearCategories: ["Remove all categories", "清空全部类别"],
  clear: ["Clear", "清空"], clearBody: ["Clear body", "清空正文"], clearSubject: ["Clear subject", "清空主题"],
  replaceBody: ["Replace body", "替换正文"], root: ["Mailbox root", "根目录"],
  replaceReceived: ["Save a new message, then move the original to Trash", "保存新版邮件，确认后将原件移到回收站"],
  moveWithinMailbox: ["Move within this mailbox", "同邮箱移动"],
  moveWithinImap: ["Move within this IMAP mailbox. The message ID may change. If the server omits the new ID, look up the message again.", "IMAP 同邮箱移动。邮件 ID 可能改变。服务器未返回新 ID 时，请重新查询。"],
  moveAcrossMailboxes: ["Copy to the destination mailbox, then permanently delete the original", "跨邮箱复制，确认写入后永久删除原件"],
};
const relations = { thread: ["Thread", "同一会话"], reply: ["Reply", "回复"], forward: ["Forward", "转发"] } as const;
function language({ locale }: BrowserView) { return locale === "zh-CN" ? 1 : 0; }

export function confirmationPage(view: BrowserView, preview: ConfirmationPreview, client?: string, reviewKey?: string) {
  const lang = language(view);
  const action = (titles[preview.action] ?? ["Review request", "审核请求"])[lang];
  const tr = (en: string, zh: string) => lang ? zh : en;
  const bodyPreview = (text = "", truncated = false) =>
    truncated ? text + "…" : hasVisibleText(text) ? text : tr("(Empty)", "（空）");
  const title = preview.queryApproval ? tr("Search mail", "搜索邮件") : preview.dryRun ? tr(`Preview · ${action}`, `预演 · ${action}`) : action;
  const renderFields = (fields: ReviewField[]) => fields.length ? html`<dl class="approval-fields">${fields.map(field => html`
    <div><dt>${labels[field.label][lang]}</dt><dd>${field.values.map(value => html`<span>${typeof value === "string" ? value
      : "file" in value ? html`${value.name || tr("File name unavailable", "无法获取文件名")} <small>#${value.file}</small>`
      : "detail" in value ? details[value.detail][lang] : "role" in value ? roles[value.role][lang] : "relation" in value ? relations[value.relation][lang]
        : value.checked ? tr("Yes", "是") : tr("No", "否")}</span>`)}</dd></div>
  `)}</dl>` : "";
  const sender = preview.entries.length === 1 ? preview.entries[0].fields.find(field => field.label === "from") : undefined;
  const showAccounts = preview.accounts.some(account => !sender?.values.includes(account));
  const fields: ReviewField[] = showAccounts ? [{ label: "account", values: preview.accounts }, ...preview.fields] : preview.fields;
  const groups = preview.mailboxGroups;
  const hasScope = fields.length || groups || preview.destructive || preview.recursive || preview.attachments;
  const more = (preview.count ?? 0) - preview.entries.length;
  const targets = preview.targetPage;
  function pagination(key: "page" | "mailboxes", { page, pages }: { page: number; pages: number }) {
    const other = key === "page" ? groups && groups.page > 1 ? "&mailboxes=" + groups.page : ""
      : targets && targets.page > 1 ? "&page=" + targets.page : "";
    const label = key === "page" ? tr("Items", "操作对象") : tr("Mailbox filters", "邮箱筛选条件");
    return html`<nav class="approval-pagination" aria-label="${label}">
      ${page > 1 ? html`<a href="?${key}=${page - 1}${other}">${tr("Previous", "上一页")}</a>` : ""}
      <span>${label} · ${tr(`${page} of ${pages}`, `第 ${page} / ${pages} 页`)}</span>
      ${page < pages ? html`<a href="?${key}=${page + 1}${other}">${tr("Next", "下一页")}</a>` : ""}
    </nav>`;
  }
  const count = preview.count !== undefined && (preview.count !== 1 || !preview.entries.length)
    ? tr(`${preview.count} ${preview.count === 1 ? "item" : "items"}`, `共 ${preview.count} 项`) : undefined;
  return layout(view, title, html`
    <section class="approval-review">
      <header class="approval-heading">
        <div>
          <h1>${title}</h1>
          ${client ? html`<p>${tr("Requested by ", "请求来自 ")}${client}</p>` : ""}
        </div>
        ${count ? html`<p class="approval-count">${count}</p>` : ""}
      </header>
      ${hasScope || preview.entries.length ? html`<div class="approval-sheet">
        ${hasScope ? html`<div class="approval-scope">
          ${renderFields(fields)}
          ${preview.action === "message_get" && (preview.count ?? 0) > 1
            ? html`<p>${tr("Messages are read in order until this request reaches its limit.", "按下列顺序读取邮件，达到本次请求的额度上限时停止。")}</p>` : ""}
          ${preview.recursive ? html`<p>${tr("Includes subfolders.", "包含子文件夹。")}</p>` : ""}
          ${preview.attachments ? html`<p>${tr("Includes attachment contents.", "包含附件内容。")}</p>` : ""}
          ${preview.destructive && !preview.dryRun ? html`<p class="approval-warning">${preview.action === "message_move"
            ? tr("Only messages moving between mailboxes will be permanently removed from their source mailbox.", "仅跨邮箱移动的邮件将从原邮箱永久移除。")
            : tr("These messages will be permanently removed from the source mailbox.", "邮件将从原邮箱永久移除。")}</p>` : ""}
        </div>` : ""}
        ${groups ? html`<ul class="approval-entries">${groups.fields.map(group => html`
          <li class="approval-entry">${renderFields(group)}</li>`)}</ul>
          ${groups.pages > 1 ? pagination("mailboxes", groups) : ""}` : ""}
        ${preview.entries.length ? html`<ul class="approval-entries">${preview.entries.map(entry => html`
          <li class="approval-entry">
            ${entry.title !== undefined || entry.unavailable ? html`<h2 class="approval-subject">${entry.unavailable
              ? tr("Message unavailable", "邮件不可用") : entry.title || tr("(No subject)", "（无主题）")}</h2>` : ""}
            ${renderFields(entry.fields)}
            ${entry.htmlMarkup !== undefined ? html`<p class="approval-mail-body"><strong>${tr("Text preview", "纯文本正文或文本预览")}</strong><br>${bodyPreview(entry.body, entry.bodyTruncated)}</p>` : entry.htmlText !== undefined ? html`
              <p class="approval-mail-body"><strong>${tr("Plain text", "纯文本正文")}</strong><br>${bodyPreview(entry.body, entry.bodyTruncated)}</p>
              <p class="approval-mail-body"><strong>${tr("HTML as text", "HTML 正文（文本预览）")}</strong><br>${bodyPreview(entry.htmlText, entry.htmlTruncated)}</p>`
              : entry.body ? html`<p class="approval-mail-body">${entry.body}${entry.bodyTruncated ? "…" : ""}</p>` : ""}
            ${entry.htmlMarkup !== undefined ? html`<p><strong>${tr("HTML preview", "HTML 正文预览")}</strong></p>
              ${entry.htmlMarkup ? html`<iframe class="approval-html" sandbox="" referrerpolicy="no-referrer"
                title="${tr("HTML preview", "HTML 正文预览")}" srcdoc="${previewDocument(entry.htmlMarkup)}"></iframe>` : bodyPreview("")}
              ${entry.htmlTruncated ? tr("Preview truncated", "预览已截断") : ""}` : ""}
            ${entry.calendarText ? html`<p class="approval-mail-body"><strong>${tr("Calendar invitation", "日历邀请（文本预览）")}</strong><br>${entry.calendarText}</p>` : ""}
            ${entry.quote ? html`<details class="approval-quote"><summary>${tr("Quoted original", "引用原文")}</summary>
              <p class="approval-mail-body">${entry.quote}${entry.quoteTruncated ? "…" : ""}</p>
            </details>` : ""}
          </li>`)}
        </ul>` : ""}
        ${targets && targets.pages > 1 ? pagination("page", targets) : !targets && more > 0 && preview.entries.length
          ? html`<p class="approval-more">${tr(`And ${more} more`, `另有 ${more} 项`)}</p>` : ""}
        ${(groups && groups.pages > 1) || (targets && targets.pages > 1)
          ? html`<p class="approval-more">${tr("Approval covers all pages.", "批准范围包括所有页面。")}</p>` : ""}
      </div>` : ""}
      <form class="approval-actions" method="post">${hidden("csrf", view.owner!.csrf)}${reviewKey ? hidden("review", reviewKey) : ""}
        <button class="approval-deny" name="decision" value="deny">${view.t.auth.deny}</button>
        <button class="${preview.destructive && !preview.dryRun ? "button--danger" : "button--primary"}" name="decision" value="approve">
          ${tr("Approve", "批准")}
        </button>
      </form>
    </section>
  `, "approval");
}

export function approvalSuccessPage(view: BrowserView) {
  const title = view.t.confirmation.approved;
  return layout(view, title, html`
    <section class="approval-success">
      <span class="approval-success-mark" aria-hidden="true"></span>
      <h1>${title}</h1>
    </section>`, "approval");
}
