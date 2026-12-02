import { senderAddress } from "../domain/account.ts";
import type { Address, Attachment, Folder, FolderRole, Message, Tag } from "../domain/model.ts";
import type { Ref } from "../domain/references.ts";
import type { SharedFolderRole } from "../domain/scopes.ts";
import {
  type Destination, type Draft, type DraftSnapshot, type FolderQuery, type MailFlags, type MailMutation, type MailProvider, type MailQuery, type MailRead,
  type ProviderContext, type TagQuery, native,
} from "../domain/provider.ts";
import { MailcpError, invalid, missing, unsupported, unsupportedFilter } from "../domain/errors.ts";
import { checkSize, cleanHtml, presentBody, quoteMessage, recipientCheck, relatedDraft } from "./mime.ts";
import { requireRecipients } from "../domain/recipient-policy.ts";
import { Graph, type GraphPage, quote, segment } from "./graph.ts";

const folders = "/me/mailFolders";
const messages = "/me/messages";
const categoryPath = "/me/outlook/masterCategories";
const roleEntries = [
  ["inbox", "inbox"], ["sent", "sentitems"], ["drafts", "drafts"], ["archive", "archive"],
  ["junk", "junkemail"], ["trash", "deleteditems"], ["custom", "outbox"],
  ["custom", "clutter"], ["custom", "conversationhistory"], ["custom", "recoverableitemsdeletions"], ["custom", "searchfolders"],
] as const;
const messageFields = [
  "id", "parentFolderId", "subject", "from", "toRecipients", "ccRecipients", "bccRecipients", "replyTo",
  "receivedDateTime", "sentDateTime", "lastModifiedDateTime", "isRead", "flag", "isDraft", "hasAttachments",
  "importance", "conversationId", "internetMessageId", "bodyPreview", "categories",
].join(",");
const attachmentFields = "id,name,contentType,size,isInline";

interface GraphFolder {
  id: string; parentFolderId?: string; displayName: string; childFolderCount?: number;
  totalItemCount?: number; unreadItemCount?: number;
}
interface Recipient { emailAddress?: { name?: string; address?: string } }
interface GraphMessage {
  id: string; parentFolderId?: string; subject?: string; from?: Recipient;
  toRecipients?: Recipient[]; ccRecipients?: Recipient[]; bccRecipients?: Recipient[]; replyTo?: Recipient[];
  receivedDateTime?: string; sentDateTime?: string; lastModifiedDateTime?: string;
  isRead?: boolean; isDraft?: boolean; hasAttachments?: boolean; flag?: { flagStatus?: string };
  importance?: Message["importance"]; conversationId?: string; internetMessageId?: string;
  bodyPreview?: string; categories?: string[]; body?: { contentType?: string; content?: string };
  changeKey?: string;
  internetMessageHeaders?: { name: string; value: string }[];
}
interface GraphAttachment {
  id: string; name?: string; contentType?: string; size?: number; isInline?: boolean;
  contentId?: string; contentBytes?: string; "@odata.type"?: string;
}
interface GraphCategory { id: string; displayName: string; color?: string }

function address(item?: Recipient): Address | undefined {
  const email = item?.emailAddress;
  return email?.address ? { address: email.address, name: email.name } : undefined;
}
function addresses(items?: Recipient[]) { return (items ?? []).flatMap(item => { const value = address(item); return value ? [value] : []; }); }
function writeAddress(item: Address) { return { emailAddress: { name: item.name, address: item.address } }; }

export class Outlook implements MailProvider {
  private readonly ctx: ProviderContext;
  private readonly api: Graph;
  private wellKnown?: Map<string, FolderRole>;
  private root?: string;
  private readonly roleIds = new Map<FolderRole, string>();

  constructor(ctx: ProviderContext, api: Graph) {
    this.ctx = ctx;
    this.api = api;
  }

  private id(kind: "message" | "folder" | "tag" | "attachment" | "thread", ...values: string[]) {
    return this.ctx.refs.id(this.ctx.account.id, kind, ...values);
  }

  private folderPath(id: string) { return `${folders}/${segment(id)}`; }
  private messagePath(id: string) { return `${messages}/${segment(id)}`; }

  private async rootId() {
    this.root ??= (await this.api.data<GraphFolder>("get", this.folderPath("msgfolderroot"))).id;
    return this.root;
  }

  private async systemFolders() {
    if (this.wellKnown) return this.wellKnown;
    const result = new Map<string, FolderRole>();
    for (let offset = 0; offset < roleEntries.length; offset += 5) {
      const group = await Promise.all(roleEntries.slice(offset, offset + 5).map(async ([role, alias]) => {
        try { return [await this.api.data<GraphFolder>("get", this.folderPath(alias), { $select: "id" }), role] as const; }
        catch (error) {
          if (error instanceof MailcpError && (error.code === "NOT_FOUND" || error.code === "PERMISSION_DENIED") && alias !== "deleteditems") return undefined;
          throw error;
        }
      }));
      for (const entry of group) if (entry) result.set(entry[0].id, entry[1]);
    }
    this.wellKnown = result;
    return result;
  }

  private async resolve(destination: Destination): Promise<string> {
    if (typeof destination !== "string") return native(destination);
    if (destination === "all" || destination === "unread") return `@${destination}`;
    const alias = roleEntries.find(([role]) => role === destination && role !== "custom")?.[1];
    if (!alias) unsupported("This Outlook folder role is unavailable.");
    const cached = this.roleIds.get(destination);
    if (cached) return cached;
    const { id } = await this.api.data<GraphFolder>("get", this.folderPath(alias), { $select: "id" });
    if (!id) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Outlook did not identify the requested folder.");
    this.roleIds.set(destination, id);
    return id;
  }

  private mapFolder(value: GraphFolder, system: Map<string, FolderRole>, root: string): Folder {
    return {
      id: this.id("folder", value.id), account_id: this.ctx.account.id,
      parent_id: value.parentFolderId && value.parentFolderId !== root ? this.id("folder", value.parentFolderId) : null,
      name: value.displayName, role: system.get(value.id) ?? "custom", type: "physical",
      total_count: value.totalItemCount, unread_count: value.unreadItemCount,
      capabilities: { write: system.has(value.id) ? "unsupported" : "native" },
    };
  }

  async folder(ref: Destination) {
    const id = await this.resolve(ref);
    if (id === "@all" || id === "@unread") {
      return { id: this.id("folder", id), account_id: this.ctx.account.id,
        parent_id: null, name: id === "@all" ? "All mail" : "Unread", role: id === "@all" ? "all" as const : "unread" as const,
        type: "virtual" as const, capabilities: { write: "unsupported" as const } };
    }
    const value = await this.api.data<GraphFolder>("get", this.folderPath(id));
    return this.mapFolder(value, await this.systemFolders(), await this.rootId());
  }

  async folderIdsForRoles(roles: readonly SharedFolderRole[]) {
    const resolved = await Promise.all(roles.map(async role => {
      try { return [this.id("folder", await this.resolve(role))]; }
      catch (error) {
        if (error instanceof MailcpError && error.code === "NOT_FOUND") return [];
        throw error;
      }
    }));
    return resolved.flat();
  }

  async folderNames(refs: readonly Ref<"folder">[]) {
    const names = new Map<string, string>();
    const fields = "displayName";
    for (let offset = 0; offset < refs.length; offset += 20) {
      const ids = refs.slice(offset, offset + 20).map(native);
      const locations = ids.map(id => this.folderPath(id));
      let found: (GraphFolder | undefined)[];
      if (locations.length === 1) {
        try { found = [await this.api.data<GraphFolder>("get", locations[0], { $select: fields })]; }
        catch (error) {
          if (!(error instanceof MailcpError) || error.code !== "NOT_FOUND") throw error;
          found = [];
        }
      } else {
        found = await this.api.batchGet<GraphFolder>(locations.map(path => `${path}?$select=${fields}`));
      }
      found.forEach((folder, index) => {
        if (typeof folder?.displayName === "string") names.set(this.id("folder", ids[index]), folder.displayName);
      });
    }
    return names;
  }

  async listFolders(query: FolderQuery) {
    const parent = query.parent ? native(query.parent) : undefined;
    const initial = parent ? `${this.folderPath(parent)}/childFolders` : folders;
    const queue: string[] = query.cursor ? JSON.parse(query.cursor) : [initial];
    const system = await this.systemFolders();
    const root = await this.rootId();
    const path = queue.shift();
    if (!path) return { items: [] };
    const response = await this.api.data<GraphPage<GraphFolder>>("get", path, { $top: Math.min(query.limit, 25) });
    const values = response.value ?? [];
    if (response["@odata.nextLink"]) queue.unshift(response["@odata.nextLink"]);
    if (query.recursive) {
      for (const item of values) if (item.childFolderCount) queue.push(`${this.folderPath(item.id)}/childFolders`);
    }
    if (queue.length > 75 || JSON.stringify(queue).length > 12_000) {
      throw new MailcpError("SEARCH_INCOMPLETE", "List a smaller folder subtree.");
    }
    return { items: values.map(item => this.mapFolder(item, system, root)), cursor: queue.length ? JSON.stringify(queue) : undefined };
  }

  private mapMessage(value: GraphMessage): Message {
    const headers = value.internetMessageHeaders ? Object.fromEntries(value.internetMessageHeaders.map(item => [item.name.toLowerCase(), item.value])) : undefined;
    return {
      id: this.id("message", value.id), account_id: this.ctx.account.id, folder_ids: value.parentFolderId ? [this.id("folder", value.parentFolderId)] : [],
      subject: value.subject ?? "", from: address(value.from), to: addresses(value.toRecipients), cc: addresses(value.ccRecipients),
      bcc: addresses(value.bccRecipients), reply_to: addresses(value.replyTo), received_at: value.receivedDateTime,
      sent_at: value.sentDateTime, modified_at: value.lastModifiedDateTime, is_read: value.isRead,
      is_flagged: value.flag?.flagStatus ? value.flag.flagStatus === "flagged" : undefined, is_draft: value.isDraft === true,
      has_attachments: value.hasAttachments, importance: value.importance, thread_id: value.conversationId ? this.id("thread", value.conversationId) : undefined,
      internet_message_id: value.internetMessageId, snippet: value.bodyPreview, category_ids: value.categories?.map(name => this.id("tag", name)),
      headers, in_reply_to: headers?.["in-reply-to"], references: headers?.references?.split(/\s+/),
    };
  }

  async listMessages(query: MailQuery) {
    const { filter } = query;
    const searchText = query.content ?? filter.query;
    if (query.labels?.length || filter.is_starred !== undefined || filter.is_answered !== undefined || filter.is_forwarded !== undefined || filter.to || filter.cc) {
      unsupportedFilter("independent labels, stars, reply/forward flags or recipient collections");
    }
    if (query.related && filter.relation !== "thread") unsupportedFilter("non-thread relationship");
    if (searchText && (Object.keys(filter).some(field => field !== "query" && field !== "is_read") || query.thread || query.related || query.categories?.length)) {
      unsupportedFilter("combined full-text search and Graph filters");
    }
    if (searchText && (/["\\:\r\n\u0000]/.test(searchText) || query.sort)) unsupportedFilter("Graph full-text phrase or sorting");
    const search = query.content
      ? JSON.stringify(`subject:"${query.content}" OR body:"${query.content}"`)
      : searchText ? JSON.stringify(searchText) : undefined;
    const folder = query.folder ? native(query.folder) : undefined;
    const path = folder && !folder.startsWith("@") ? `${this.folderPath(folder)}/messages` : messages;
    const terms: string[] = [];
    const sort = query.sort ?? { field: "received_at", order: "desc" };
    const orderField = sort.field === "received_at" ? "receivedDateTime" : "sentDateTime";
    if (orderField === "receivedDateTime") terms.push(`receivedDateTime ge ${filter.after ? new Date(filter.after).toISOString() : "1900-01-01T00:00:00Z"}`);
    if (orderField === "sentDateTime") terms.push("sentDateTime ge 1900-01-01T00:00:00Z");
    if (filter.after && orderField !== "receivedDateTime") terms.push(`receivedDateTime ge ${new Date(filter.after).toISOString()}`);
    if (filter.before) terms.push(`receivedDateTime lt ${new Date(filter.before).toISOString()}`);
    if (filter.subject) terms.push(`contains(subject,${quote(filter.subject)})`);
    if (filter.from) terms.push(`(${filter.from.map(email => `from/emailAddress/address eq ${quote(email)}`).join(" or ")})`);
    if (folder === "@unread" && filter.is_read) return { items: [] };
    const isRead = folder === "@unread" ? false : filter.is_read;
    if (isRead !== undefined) terms.push(`isRead eq ${isRead}`);
    if (filter.is_draft !== undefined) terms.push(`isDraft eq ${filter.is_draft}`);
    if (filter.has_attachments !== undefined) terms.push(`hasAttachments eq ${filter.has_attachments}`);
    if (filter.is_flagged !== undefined) terms.push(`flag/flagStatus ${filter.is_flagged ? "eq" : "ne"} 'flagged'`);
    for (const category of query.categories ?? []) terms.push(`categories/any(c:c eq ${quote(native(category))})`);
    const thread = query.thread ? native(query.thread) : query.related
      ? (await this.api.data<GraphMessage>("get", this.messagePath(native(query.related)), { $select: "conversationId" })).conversationId : undefined;
    if (query.related && !thread) unsupportedFilter("the source message's conversation");
    if (thread) terms.push(`conversationId eq ${quote(thread)}`);
    const result = await this.api.data<GraphPage<GraphMessage>>("get", query.cursor ?? path, {
      $top: query.limit, $select: messageFields, ...(search ? { $search: search } : {
        $filter: terms.join(" and "), $orderby: `${orderField} ${sort.order}`,
      }),
    });
    return {
      items: (result.value ?? []).filter(item => (isRead === undefined || item.isRead === isRead) && (!thread || item.conversationId === thread))
        .map(item => this.mapMessage(item)), cursor: result["@odata.nextLink"],
      warnings: search ? [{ code: "SEARCH_INCOMPLETE", message: "Graph full-text search has a service result cap." }] : undefined,
    };
  }

  async message(ref: Ref<"message">, request: MailRead) {
    const id = native(ref);
    const fields = messageFields + (request.format === "metadata" ? "" : ",body") + (request.headers ? ",internetMessageHeaders" : "");
    const value = await this.api.data<GraphMessage>("get", this.messagePath(id), { $select: fields }, undefined, {
      Prefer: `IdType="ImmutableId", outlook.body-content-type="${request.format === "html" ? "html" : "text"}"`,
    });
    const model = this.mapMessage(value);
    if (request.attachments) model.attachments = await this.attachments(ref);
    if (request.format !== "metadata" && value.body) {
      model.body = value.body.contentType?.toLowerCase() === "html"
        ? presentBody(undefined, value.body.content, request.format) : presentBody(value.body.content, undefined, request.format);
    }
    return model;
  }

  async draftSnapshot(ref: Ref<"message">): Promise<DraftSnapshot> {
    const path = this.messagePath(native(ref));
    const draft = await this.api.data<GraphMessage>("get", path, { $select: `${messageFields},changeKey,body` }, undefined, {
      Prefer: 'IdType="ImmutableId", outlook.body-content-type="html"',
    });
    if (!draft.isDraft) invalid("Only a draft can be sent.");
    const revision = draft.changeKey;
    if (!revision) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Outlook did not return a draft version.");
    const message = this.mapMessage(draft);
    recipientCheck(message);
    requireRecipients(this.ctx.account, this.ctx.sendAllowlist, message);
    const sender = senderAddress(this.ctx.account, message.from);
    const content = draft.body?.content ?? "";
    const html = draft.body?.contentType?.toLowerCase() === "html";
    message.body = html ? presentBody(undefined, content, "text") : { type: "text", content };
    message.attachments = await this.attachments(ref);
    const files = [];
    let bytes = 0;
    checkSize(message.attachments.reduce((sum, item) => sum + (item.size ?? 0), 0), 2_500_000);
    for (const item of message.attachments) {
      const attachment = this.ctx.refs.parse(item.id, "attachment");
      const file = await this.api.data<GraphAttachment>("get", `${path}/attachments/${segment(attachment.parts[1])}`);
      if (typeof file.contentBytes !== "string" || (file["@odata.type"] && file["@odata.type"] !== "#microsoft.graph.fileAttachment")) {
        unsupported("Outlook can only send a reviewed copy of drafts with file attachments.");
      }
      bytes += Buffer.byteLength(file.contentBytes, "base64");
      checkSize(bytes, 2_500_000);
      files.push({ "@odata.type": "#microsoft.graph.fileAttachment", name: item.name, contentType: item.mime_type,
        contentBytes: file.contentBytes, isInline: file.isInline, contentId: file.contentId });
    }
    const current = await this.api.data<GraphMessage>("get", path, { $select: "changeKey,isDraft" });
    if (!current.isDraft || current.changeKey !== revision) {
      throw new MailcpError("CONFLICT", "The Outlook draft changed while reading its contents.");
    }
    const payload = { message: { subject: draft.subject, from: writeAddress(sender), body: { contentType: html ? "html" : "text", content },
      toRecipients: message.to.map(writeAddress), ccRecipients: message.cc.map(writeAddress), bccRecipients: message.bcc?.map(writeAddress),
      replyTo: message.reply_to?.map(writeAddress), importance: message.importance, attachments: files.length ? files : undefined } };
    return { message, revision, send: async () => {
      await this.api.data("post", "/me/sendMail", undefined, payload);
      return { accepted: true, previous_id: message.id, resulting_ref: "unresolved", retainsSource: true,
        warnings: [{ code: "DRAFT_RETAINED", message: "The Outlook draft remains in the mailbox." }] };
    } };
  }

  async raw(ref: Ref<"message">, maximum: number) {
    return { name: "message.eml", mimeType: "message/rfc822", data: await this.api.bytes(`${this.messagePath(native(ref))}/$value`, maximum) };
  }

  async removeMovedMessage(ref: Ref<"message">) {
    await this.api.data("post", `${this.messagePath(native(ref))}/permanentDelete`);
  }

  async attachments(ref: Ref<"message">): Promise<Attachment[]> {
    const id = native(ref);
    const values: GraphAttachment[] = [];
    let path: string | undefined = `${this.messagePath(id)}/attachments`;
    for (let page = 0; path && page < 10; page++) {
      const response: GraphPage<GraphAttachment> = await this.api.data("get", path, { $select: attachmentFields, $top: 50 });
      values.push(...(response.value ?? []));
      path = response["@odata.nextLink"];
    }
    if (path) throw new MailcpError("SEARCH_INCOMPLETE", "Attachment metadata exceeded the scan limit.");
    return values.map(item => ({
      id: this.id("attachment", id, item.id), message_id: this.id("message", id), name: item.name ?? "attachment",
      mime_type: item.contentType ?? "application/octet-stream", size: item.size, inline: item.isInline === true,
    }));
  }

  async attachment(message: Ref<"message">, attachment: Ref<"attachment">, max: number) {
    if (native(message) !== native(attachment)) missing();
    const path = `${this.messagePath(native(message))}/attachments/${segment(attachment.parts[1])}`;
    const item = await this.api.data<GraphAttachment>("get", path, { $select: attachmentFields });
    if (item["@odata.type"] === "#microsoft.graph.referenceAttachment") unsupported("Reference attachments remain in their original storage.");
    checkSize(item.size, max);
    return { name: item.name ?? "attachment", mimeType: item.contentType ?? "application/octet-stream", data: await this.api.bytes(`${path}/$value`, max) };
  }

  async listTags(query: TagQuery) {
    if (query.type === "label") return { items: [] };
    const values = await this.api.data<GraphPage<GraphCategory>>("get", query.cursor ?? categoryPath, { $top: query.limit });
    const items: Tag[] = (values.value ?? []).map(item => ({
      id: this.id("tag", item.displayName), account_id: this.ctx.account.id,
      name: item.displayName, color: item.color, system: false, type: "category", capabilities: { write: "native" },
    }));
    return { items, cursor: values["@odata.nextLink"] };
  }

  private async categoryId(name: string) {
    let path: string | undefined = categoryPath;
    for (let page = 0; path && page < 10; page++) {
      const result: GraphPage<GraphCategory> = await this.api.data("get", path, { $top: 100 });
      const found = result.value?.find(item => item.displayName === name);
      if (found) return found.id;
      path = result["@odata.nextLink"];
    }
    if (path) throw new MailcpError("SEARCH_INCOMPLETE", "Category definitions exceeded the scan limit.");
    return missing();
  }

  private encodeDraft(draft: Draft, attachments: boolean) {
    const files = draft.attachments;
    if (files) checkSize(files.reduce((bytes, item) => bytes + item.data.length, 0), 2_500_000);
    return {
      subject: draft.subject,
      from: draft.from ? writeAddress(draft.from) : undefined,
      toRecipients: draft.to?.map(writeAddress), ccRecipients: draft.cc?.map(writeAddress), bccRecipients: draft.bcc?.map(writeAddress),
      body: draft.body ? { contentType: draft.body.type, content: draft.body.type === "html" ? cleanHtml(draft.body.content) : draft.body.content } : undefined,
      attachments: attachments ? files?.map(file => ({
        "@odata.type": "#microsoft.graph.fileAttachment", name: file.name, contentType: file.mimeType,
        contentBytes: Buffer.from(file.data).toString("base64"),
      })) : undefined,
    };
  }

  private result(kind: "message" | "folder" | "tag", id?: string, previous?: string, removed = false) {
    return {
      id: id ? this.id(kind, id) : undefined, previous_id: previous ? this.id(kind, previous) : undefined,
      resulting_ref: removed ? "removed" as const : id ? "resolved" as const : "unresolved" as const,
    };
  }

  private async ordinaryFolder(id: string) {
    if (id.startsWith("@") || id === await this.rootId() || (await this.systemFolders()).has(id)) {
      unsupported("Outlook system folders cannot be changed.");
    }
    return this.api.data<GraphFolder>("get", this.folderPath(id));
  }

  private async children(id: string) {
    let next: string | undefined = `${this.folderPath(id)}/childFolders`;
    const children: GraphFolder[] = [];
    for (let page = 0; next && page < 5; page++) {
      const result: GraphPage<GraphFolder> = await this.api.data("get", next, {
        includeHiddenFolders: "true", $top: 100, $select: "id,displayName,parentFolderId,totalItemCount,childFolderCount",
      });
      children.push(...result.value ?? []);
      next = result["@odata.nextLink"];
    }
    if (next) throw new MailcpError("SEARCH_INCOMPLETE", "Too many Outlook subfolders to verify this operation.");
    return children;
  }

  async checkFolderDeletion(ref: Ref<"folder">, recursive: boolean) {
    const current = await this.ordinaryFolder(native(ref));
    const protectedFolders = await this.systemFolders();
    const queue = [current];
    const seen = new Set<string>();
    for (let index = 0; index < queue.length; index++) {
      const folder = queue[index];
      if (protectedFolders.has(folder.id)) unsupported("Outlook system folders cannot be deleted.");
      if (folder.totalItemCount !== 0) throw new MailcpError("CONFLICT", "Empty the folder before deleting it.");
      if (seen.has(folder.id) || queue.length > 500) {
        throw new MailcpError("SEARCH_INCOMPLETE", "The Outlook folder tree could not be fully verified.");
      }
      seen.add(folder.id);
      if (folder.childFolderCount === 0) continue;
      const children = await this.children(folder.id);
      if (children.length && !recursive) unsupported("This folder has subfolders. Use recursive deletion.");
      queue.push(...children);
    }
  }

  private async copyFolder(current: GraphFolder, destinationId: string) {
    const id = current.id;
    const matching = async () => (await this.children(destinationId)).filter(folder => folder.displayName === current.displayName);
    const existing = new Set((await matching()).map(folder => folder.id));
    try {
      const copied = await this.api.data<GraphFolder | undefined>("post", `${this.folderPath(id)}/copy`, undefined, { destinationId });
      if (copied?.id) return { ...this.result("folder", copied.id, id), accepted: true };
    } catch (error) {
      if (!(error instanceof MailcpError) || error.code !== "UNKNOWN_OUTCOME") throw error;
    }
    // Graph may accept the copy without returning the new folder. Reconcile by reading the destination.
    for (const delay of [0, 500, 1500]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const added = await matching().catch(() => []);
      const candidates = added.filter(folder => !existing.has(folder.id));
      const only = candidates.length === 1 ? candidates[0] : undefined;
      if (only && only.totalItemCount === current.totalItemCount && only.childFolderCount === current.childFolderCount) {
        return { ...this.result("folder", only.id, id), accepted: true };
      }
    }
    throw new MailcpError("UNKNOWN_OUTCOME", "Outlook did not identify the copied folder. Check the destination before retrying.");
  }

  private async target(destination: Destination, restore = false) {
    const id = await this.resolve(destination);
    const role = (await this.systemFolders()).get(id);
    if (id.startsWith("@") || role === "trash" || role === "drafts" || id === await this.rootId()) {
      unsupported(restore ? "Select a writable restore folder." : "Select a normal folder as the destination.");
    }
    return id;
  }

  private async update(op: Extract<MailMutation, { action: "message_update" }>) {
    const id = native(op.message);
    const path = this.messagePath(id);
    if (op.labels || op.flags?.is_starred !== undefined) unsupported("Outlook has no independent labels or stars.");
    if (op.draft) {
      const current = await this.message(op.message, { format: "metadata" });
      if (!current.is_draft) invalid("Only a draft's content can be edited.");
      const patch = this.encodeDraft(op.draft, true);
      const existing = op.draft.attachments ? await this.attachments(op.message) : [];
      await this.api.data("patch", path, undefined, { ...patch, attachments: undefined });
      if (patch.attachments) {
        try {
          for (const file of patch.attachments) await this.api.data("post", `${path}/attachments`, undefined, file);
          for (const file of existing) await this.api.data("delete", `${path}/attachments/${segment(this.ctx.refs.parse(file.id, "attachment").parts[1])}`);
        } catch {
          throw new MailcpError("PARTIAL_FAILURE", "The draft changed. Read its attachments before continuing.");
        }
      }
      return this.result("message", id, id);
    }
    let categories: string[] | undefined;
    if (op.categories) {
      const existing = (await this.api.data<GraphMessage>("get", path, { $select: "categories" })).categories ?? [];
      const drop = new Set(op.categories.remove?.map(native));
      if (op.categories.add?.some(item => drop.has(native(item)))) invalid("A category cannot be added and removed together.");
      const add = (op.categories.replace ?? op.categories.add ?? []).map(native);
      categories = [...new Set(op.categories.replace ? add : [...existing.filter(value => !drop.has(value)), ...add])];
    }
    await this.api.data("patch", path, undefined, { ...this.flagPatch(op.flags), categories });
    return this.result("message", id, id);
  }

  private flagPatch(flags?: MailFlags) {
    if (flags?.is_starred !== undefined) unsupported("Outlook has no independent star flag.");
    return {
      isRead: flags?.is_read, importance: flags?.importance,
      flag: flags?.is_flagged === undefined ? undefined : { flagStatus: flags.is_flagged ? "flagged" : "notFlagged" },
    };
  }

  async setFlags(refs: Ref<"message">[], flags: MailFlags) {
    if (refs.length > 20) invalid("A Graph batch supports at most 20 requests.");
    const ids = refs.map(native);
    const changes = await this.api.batchPatch(ids.map(id => this.messagePath(id)), this.flagPatch(flags));
    return ids.map((id, index) => changes[index] ?? this.result("message", id, id));
  }

  async write(op: MailMutation) {
    switch (op.action) {
      case "message_create": {
        if (op.mode === "insert") return unsupported("Outlook v1.0 does not support direct insertion.");
        const message = this.encodeDraft(op.draft, true);
        if (op.mode === "send") {
          recipientCheck(op.draft);
          requireRecipients(this.ctx.account, this.ctx.sendAllowlist, op.draft);
          await this.api.data("post", "/me/sendMail", undefined, { message, saveToSentItems: true });
          return { accepted: true, resulting_ref: "unresolved" as const };
        }
        const draft = await this.api.data<GraphMessage>("post", messages, undefined, message);
        return this.result("message", draft.id);
      }
      case "message_update": return this.update(op);
      case "message_send": return (await this.draftSnapshot(op.message)).send();
      case "message_forward":
      case "message_reply": {
        const reply = op.action === "message_reply";
        const path = this.messagePath(native(op.message));
        const html = op.draft.body?.type === "html";
        if (op.mode === "send") {
          const source = op.source ?? await this.message(op.message, { format: "text" });
          const outgoing = relatedDraft(source, op.draft, reply, op.replyAll === true, this.ctx.account.address);
          recipientCheck(outgoing);
          requireRecipients(this.ctx.account, this.ctx.sendAllowlist, outgoing);
          const quoted = html || source.is_draft;
          const content = quoted ? quoteMessage(outgoing, source, reply) : { ...outgoing, body: undefined };
          const message = this.encodeDraft({ ...content, to: outgoing.to ?? [], cc: outgoing.cc ?? [], bcc: outgoing.bcc ?? [] }, true);
          // A native reply can take explicit recipients for both single and group replies.
          await this.api.data("post", `${path}/${reply ? "reply" : "forward"}`, undefined, {
            comment: quoted ? undefined : op.draft.body?.content, message,
          });
          return { accepted: true, resulting_ref: "unresolved" as const };
        }
        const action = reply ? op.replyAll ? "createReplyAll" : "createReply" : "createForward";
        const original = html ? await this.message(op.message, { format: "text" }) : undefined;
        const content = original ? quoteMessage(op.draft, original, reply) : { ...op.draft, body: undefined };
        const draft = await this.api.data<GraphMessage>("post", `${path}/${action}`, undefined, {
          comment: html ? undefined : op.draft.body?.content, message: this.encodeDraft(content, true),
        });
        return this.result("message", draft.id);
      }
      case "message_move":
      case "message_copy":
      case "message_delete":
      case "trash_restore":
      case "trash_purge": {
        const id = native(op.message);
        const path = this.messagePath(id);
        const original = await this.api.data<GraphMessage>("get", path, { $select: "id,parentFolderId,isDraft" });
        const trash = await this.resolve("trash");
        if (op.action === "trash_restore" || op.action === "trash_purge") {
          if (original.parentFolderId !== trash) invalid("The message is not in the deleted-items folder.");
          if (op.action === "trash_purge") {
            await this.removeMovedMessage(op.message);
            return this.result("message", undefined, id, true);
          }
          if (!op.destination) invalid("Specify a restore destination.");
          const moved = await this.api.data<GraphMessage>("post", `${path}/move`, undefined, { destinationId: await this.target(op.destination, true) });
          return this.result("message", moved.id, id);
        }
        if (op.action === "message_delete") {
          if (original.parentFolderId === trash) return this.result("message", id, id);
          const moved = await this.api.data<GraphMessage>("post", `${path}/move`, undefined, { destinationId: trash });
          return this.result("message", moved.id, id);
        }
        if (original.parentFolderId === trash || original.isDraft) unsupported("Use the dedicated trash or draft operation.");
        const destinationId = await this.target(op.destination);
        if (op.action === "message_move" && original.parentFolderId === destinationId) return this.result("message", id, id);
        const changed = await this.api.data<GraphMessage>("post", `${path}/${op.action === "message_move" ? "move" : "copy"}`, undefined, { destinationId });
        return this.result("message", changed.id, id);
      }
      case "folder_create": {
        const path = op.parent ? `${this.folderPath(await this.target(op.parent))}/childFolders` : folders;
        const value = await this.api.data<GraphFolder>("post", path, undefined, { displayName: op.name });
        return this.result("folder", value.id);
      }
      case "folder_update":
      case "folder_move":
      case "folder_copy":
      case "folder_delete": {
        const id = native(op.folder);
        const path = this.folderPath(id);
        if (op.action === "folder_delete") {
          await this.checkFolderDeletion(op.folder, op.recursive);
          await this.api.data("delete", path);
          return this.result("folder", undefined, id, true);
        }
        const current = await this.ordinaryFolder(id);
        if (op.action === "folder_update") {
          const value = await this.api.data<GraphFolder>("patch", path, undefined, { displayName: op.name });
          return this.result("folder", value.id, id);
        }
        const root = await this.rootId();
        const destinationId = op.parent ? await this.target(op.parent) : root;
        let parent = destinationId;
        for (let depth = 0; parent !== root && depth < 40; depth++) {
          if (parent === id) invalid("A folder cannot be copied or moved into itself.");
          parent = (await this.api.data<GraphFolder>("get", this.folderPath(parent))).parentFolderId ?? root;
        }
        if (parent !== root) unsupported("The folder path exceeds the safe traversal limit.");
        if (op.action === "folder_copy") return this.copyFolder(current, destinationId);
        const moved = await this.api.data<GraphFolder>("post", `${path}/move`, undefined, { destinationId });
        return this.result("folder", moved.id, id);
      }
      case "tag_create": {
        if (op.type !== "category") unsupported("Outlook supports categories.");
        const tag = await this.api.data<GraphCategory>("post", categoryPath, undefined, { displayName: op.name, color: op.color ?? "none" });
        return this.result("tag", tag.displayName);
      }
      case "tag_update": {
        const name = native(op.tag);
        if (op.name !== undefined && op.name !== name) unsupported("Graph category names are immutable.");
        if (op.color === undefined) invalid("Specify a category color.");
        const tag = await this.api.data<GraphCategory>("patch", `${categoryPath}/${segment(await this.categoryId(name))}`, undefined, { color: op.color });
        return this.result("tag", tag.displayName, name);
      }
      case "tag_delete": {
        const name = native(op.tag);
        await this.api.data("delete", `${categoryPath}/${segment(await this.categoryId(name))}`);
        return this.result("tag", undefined, name, true);
      }
    }
  }
}
