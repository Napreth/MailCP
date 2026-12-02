import { html } from "hono/html";
import type { ConfirmationPreview, ReviewField } from "../../src/admin/confirmation-view.ts";
import type { BrowserView } from "../../src/admin/i18n.ts";
import { hidden, layout } from "./layout.ts";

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
  account: ["Account", "账号"], from: ["From", "发件人"], to: ["To", "收件人"], cc: ["Cc", "抄送"], bcc: ["Bcc", "密送"],
  query: ["Search", "搜索词"], folder: ["Folders", "目录"], destination: ["Destination", "目标目录"],
  before: ["Before", "早于"], after: ["From date", "起始时间"], name: ["Name", "名称"], color: ["Color", "颜色"],
  attachments: ["Attachments", "附件"], originalAttachments: ["Original attachments", "原邮件附件"],
  subject: ["Subject", "主题"], maxCount: ["Maximum messages", "邮件数量上限"],
  labels: ["Labels", "标签"], categories: ["Categories", "类别"], thread: ["Thread", "会话"],
  related: ["Related message", "关联邮件"], relation: ["Relationship", "关联类型"], excluded: ["Excluded messages", "排除的邮件"],
  read: ["Read", "已读"], starred: ["Starred", "星标"], flagged: ["Flagged", "旗标"], draft: ["Draft", "草稿"],
  answered: ["Answered", "已回复"], forwarded: ["Forwarded", "已转发"], hasAttachments: ["Has attachments", "有附件"],
};
const relations = { thread: ["Thread", "同一会话"], reply: ["Reply", "回复"], forward: ["Forward", "转发"] } as const;
function language({ locale }: BrowserView) { return locale === "zh-CN" ? 1 : 0; }

export function confirmationPage(view: BrowserView, preview: ConfirmationPreview, client?: string, reviewKey?: string) {
  const lang = language(view);
  const action = (titles[preview.action] ?? ["Review request", "审核请求"])[lang];
  const tr = (en: string, zh: string) => lang ? zh : en;
  const title = preview.queryApproval ? tr("Search mail", "搜索邮件") : preview.dryRun ? tr(`Preview · ${action}`, `预演 · ${action}`) : action;
  const renderFields = (fields: ReviewField[]) => fields.length ? html`<dl class="approval-fields">${fields.map(field => html`
    <div><dt>${labels[field.label][lang]}</dt><dd>${field.values.map(value => html`<span>${typeof value === "string" ? value
      : "role" in value ? roles[value.role][lang] : "relation" in value ? relations[value.relation][lang]
        : value.checked ? tr("Yes", "是") : tr("No", "否")}</span>`)}</dd></div>
  `)}</dl>` : "";
  const sender = preview.entries.length === 1 ? preview.entries[0].fields.find(field => field.label === "from") : undefined;
  const showAccounts = preview.accounts.some(account => !sender?.values.includes(account));
  const fields: ReviewField[] = showAccounts ? [{ label: "account", values: preview.accounts }, ...preview.fields] : preview.fields;
  const hasScope = fields.length || preview.destructive || preview.recursive || preview.attachments;
  const more = (preview.count ?? 0) - preview.entries.length;
  const targets = preview.targetPage;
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
          ${preview.recursive ? html`<p>${tr("Includes subfolders.", "包含子文件夹。")}</p>` : ""}
          ${preview.attachments ? html`<p>${tr("Includes attachment contents.", "包含附件内容。")}</p>` : ""}
          ${preview.destructive && !preview.dryRun ? html`<p class="approval-warning">${tr("These messages will be permanently removed from the source mailbox.", "邮件将从原邮箱永久移除。")}</p>` : ""}
        </div>` : ""}
        ${preview.entries.length ? html`<ul class="approval-entries">${preview.entries.map(entry => html`
          <li class="approval-entry">
            ${entry.title !== undefined || entry.unavailable ? html`<h2 class="approval-subject">${entry.unavailable
              ? tr("Message unavailable", "邮件不可用") : entry.title || tr("(No subject)", "（无主题）")}</h2>` : ""}
            ${renderFields(entry.fields)}
            ${entry.body ? html`<p class="approval-mail-body">${entry.body}${entry.bodyTruncated ? "…" : ""}</p>` : ""}
            ${entry.quote ? html`<details class="approval-quote"><summary>${tr("Quoted original", "引用原文")}</summary>
              <p class="approval-mail-body">${entry.quote}${entry.quoteTruncated ? "…" : ""}</p>
            </details>` : ""}
          </li>`)}
        </ul>` : ""}
        ${targets && targets.pages > 1 ? html`<nav class="approval-pagination" aria-label="${tr("Messages", "目标邮件")}">
          ${targets.page > 1 ? html`<a href="?page=${targets.page - 1}">${tr("Previous", "上一页")}</a>` : ""}
          <span>${tr(`${targets.page} of ${targets.pages}`, `第 ${targets.page} / ${targets.pages} 页`)}</span>
          ${targets.page < targets.pages ? html`<a href="?page=${targets.page + 1}">${tr("Next", "下一页")}</a>` : ""}
        </nav>` : !targets && more > 0 && preview.entries.length
          ? html`<p class="approval-more">${tr(`And ${more} more`, `另有 ${more} 项`)}</p>` : ""}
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
