import type { gmail_v1 } from "@googleapis/gmail";
import { senderAddress } from "../domain/account.ts";
import type { Attachment, Folder, FolderRole, Message, Tag } from "../domain/model.ts";
import type { Ref } from "../domain/references.ts";
import type { SharedFolderRole } from "../domain/scopes.ts";
import {
  type Destination, type Draft, type DraftSnapshot, type FolderQuery, type MailFlags, type MailImport, type MailMutation, type MailProvider, type MailQuery, type MailRead,
  type ProviderContext, type TagQuery, native,
} from "../domain/provider.ts";
import { MailcpError, invalid, missing, unsupported, unsupportedFilter, upstreamError } from "../domain/errors.ts";
import { gmailClient } from "./google.ts";
import { aiFrom, checkSize, maxMime, mime, parseAddresses, parseMime, presentBody, quoteMessage, recipientCheck, relatedDraft } from "./mime.ts";
import { requireRecipients } from "../domain/recipient-policy.ts";

const userId = "me";
const roleLabels: Partial<Record<FolderRole, string>> = {
  inbox: "INBOX", sent: "SENT", drafts: "DRAFT", junk: "SPAM", trash: "TRASH",
  archive: "@archive", all: "@all", starred: "STARRED", unread: "UNREAD",
};
const special = new Map(Object.entries(roleLabels).map(([role, label]) => [label, role as FolderRole]));
const virtual = new Set(["@archive", "@all", "STARRED", "UNREAD"]);
const protectedDestinations = new Set(["SENT", "DRAFT", "TRASH", ...virtual]);
const metadataHeaders = ["subject", "from", "to", "cc", "bcc", "reply-to", "date", "message-id", "in-reply-to", "references"];
type GMessage = gmail_v1.Schema$Message;
type GLabel = gmail_v1.Schema$Label;
type Part = gmail_v1.Schema$MessagePart;

function phrase(value: string) {
  if (/["\\{}\r\n\u0000]/.test(value)) unsupportedFilter("quoted Gmail search text");
  return `"${value}"`;
}

function or(terms: string[]) { return terms.length === 1 ? terms[0] : `{${terms.join(" ")}}`; }

function parts(root: Part | null | undefined, path = "0"): [string, Part][] {
  if (!root) return [];
  if (!root.parts?.length) return [[path, root]];
  return root.parts.flatMap((part, index) => parts(part, `${path}.${index + 1}`));
}

function headers(value: Part | null | undefined) {
  return Object.fromEntries((value?.headers ?? []).filter(item => item.name && item.value !== null)
    .map(item => [item.name!.toLowerCase(), item.value ?? ""]));
}

function isAttachment(part: Part) {
  return Boolean(part.filename || /^(inline|attachment)(;|$)/i.test(headers(part)["content-disposition"] ?? "") || headers(part)["content-id"]);
}

function identifier(value?: string | null) { return value || missing(); }

export class Gmail implements MailProvider {
  private readonly api;
  private readonly ctx: ProviderContext;
  private labelCache?: GLabel[];

  constructor(ctx: ProviderContext, token: string) {
    this.ctx = ctx;
    this.api = gmailClient(token).users;
  }

  private id(kind: "message" | "folder" | "tag" | "attachment" | "thread", ...value: string[]) {
    return this.ctx.refs.id(this.ctx.account.id, kind, ...value);
  }

  private async labels() {
    this.labelCache ??= (await this.api.labels.list({ userId })).data.labels ?? [];
    return this.labelCache;
  }

  private labelId(ref: Destination) {
    if (typeof ref !== "string") return native(ref);
    return roleLabels[ref] ?? unsupported("This Gmail folder role is unavailable.");
  }

  private folderModel(label: GLabel, labels: GLabel[]): Folder {
    const id = identifier(label.id);
    const path = label.name || id;
    const index = label.type === "user" ? path.lastIndexOf("/") : -1;
    const parent = index < 0 ? undefined : labels.find(item => item.type === "user" && item.name === path.slice(0, index));
    return {
      id: this.id("folder", id), account_id: this.ctx.account.id, name: path.slice(index + 1), path,
      parent_id: parent?.id ? this.id("folder", parent.id) : null, role: special.get(id) ?? "custom",
      type: virtual.has(id) ? "virtual" : "label",
      total_count: label.messagesTotal ?? undefined, unread_count: label.messagesUnread ?? undefined,
      capabilities: { write: label.type === "user" ? "mapped" : "unsupported" },
    };
  }

  async listFolders(query: FolderQuery) {
    const labels = await this.labels();
    const parentId = query.parent && native(query.parent);
    const parent = parentId ? labels.find(item => item.id === parentId && item.type === "user") : undefined;
    if (parentId && !parent) unsupported("Only a user label can contain folders.");
    const all = [
      ...labels.filter(item => item.type === "user" || (item.id && special.has(item.id))),
      { id: "@all", name: "All mail", type: "system" }, { id: "@archive", name: "Archive", type: "system" },
    ].filter(item => item.id && item.name);
    const parentPath = parent?.name ? `${parent.name}/` : undefined;
    const folders = all.map(item => this.folderModel(item, all)).filter(item => query.recursive
      ? !parentPath || Boolean(item.path?.startsWith(parentPath))
      : query.parent ? item.parent_id === this.id("folder", native(query.parent)) : item.parent_id === null);
    return this.page(folders, query);
  }

  async folder(ref: Destination): Promise<Folder> {
    const id = this.labelId(ref);
    if (id === "@all" || id === "@archive") return this.folderModel({ id, name: id === "@all" ? "All mail" : "Archive" }, []);
    const label = (await this.api.labels.get({ userId, id })).data;
    return this.folderModel(label, label.type === "user" ? await this.labels() : []);
  }

  async folderIdsForRoles(roles: readonly SharedFolderRole[]) {
    return roles.map(role => this.id("folder", this.labelId(role)));
  }

  async folderNames(refs: readonly Ref<"folder">[]) {
    const labels = new Map((await this.labels()).map(label => [label.id, label]));
    const names = new Map<string, string>();
    for (const ref of refs) {
      const id = native(ref);
      const label = labels.get(id);
      const name = label?.name || (id === "@archive" ? "Archive" : special.has(id) ? id : undefined);
      if (name) names.set(this.id("folder", id), label?.type === "user" ? name.slice(name.lastIndexOf("/") + 1) : name);
    }
    return names;
  }

  private tagModel(label: GLabel): Tag {
    const id = identifier(label.id);
    return {
      id: this.id("tag", id), account_id: this.ctx.account.id, type: id.startsWith("CATEGORY_") ? "category" : "label",
      name: label.name || id, color: label.color?.backgroundColor ?? undefined, system: label.type !== "user",
      capabilities: { write: label.type === "user" ? "native" : "unsupported" },
    };
  }

  async listTags(query: TagQuery) {
    const mapped = (await this.labels()).filter(item => item.id).map(item => this.tagModel(item)).filter(item => !query.type || item.type === query.type);
    return this.page(mapped, query);
  }

  private page<T>(items: T[], query: { cursor?: string; limit: number }) {
    const offset = Number(query.cursor ?? 0);
    return { items: items.slice(offset, offset + query.limit), cursor: offset + query.limit < items.length ? String(offset + query.limit) : undefined };
  }

  async listMessages(query: MailQuery) {
    const { filter } = query;
    if (query.sort && (query.sort.field !== "received_at" || query.sort.order !== "desc")) unsupportedFilter("sort");
    if (filter.is_flagged !== undefined || filter.is_forwarded !== undefined || filter.is_answered !== undefined) unsupportedFilter("message flags");
    const folder = query.folder ? native(query.folder) : undefined;
    const required = [...(query.labels ?? []), ...(query.categories ?? [])].map(native);
    const thread = query.thread ? native(query.thread) : query.related
      ? identifier((await this.get(native(query.related), "metadata")).threadId)
      : undefined;
    if (query.related && filter.relation !== "thread") unsupportedFilter("reply or forward relationship");
    if (thread) {
      if (Object.keys(filter).some(key => key !== "relation") || folder === "@archive") unsupportedFilter("additional search fields in a thread");
      const response = await this.api.threads.get({ userId, id: thread, format: "metadata", metadataHeaders });
      const matching = (response.data.messages ?? []).reverse().filter(item => {
        const labels = item.labelIds ?? [];
        return required.every(id => labels.includes(id)) && (!folder || folder === "@all" || labels.includes(folder));
      });
      const page = this.page(matching, query);
      return { ...page, items: page.items.map(item => this.mapMessage(item)) };
    }
    if (folder && !folder.startsWith("@")) required.push(folder);
    const conditions: string[] = [];
    if (folder === "@archive") conditions.push('in:archive');
    const searchText = query.content ?? filter.query;
    if (searchText) conditions.push(phrase(searchText));
    if (filter.subject) conditions.push(`subject:${phrase(filter.subject)}`);
    for (const field of ["from", "to", "cc"] as const) {
      if (filter[field]) conditions.push(or(filter[field].map(value => `${field}:${phrase(value)}`)));
    }
    const flags = { is_read: "unread", is_starred: "starred", is_draft: "draft", has_attachments: "attachment" } as const;
    for (const [key, name] of Object.entries(flags) as [keyof typeof flags, string][]) {
      if (filter[key] === undefined) continue;
      const positive = key === "is_read" ? !filter.is_read : filter[key];
      conditions.push(`${positive ? "" : "-"}${key === "has_attachments" ? "has" : "is"}:${name}`);
    }
    if (filter.after) conditions.push(`after:${Math.floor(Date.parse(filter.after) / 1000) - 1}`);
    if (filter.before) conditions.push(`before:${Math.ceil(Date.parse(filter.before) / 1000) + 1}`);
    const response = (await this.api.messages.list({
      userId, maxResults: query.content === undefined ? query.limit : Math.min(query.limit, 20),
      pageToken: query.cursor, q: conditions.join(" ") || undefined,
      labelIds: [...new Set(required)], includeSpamTrash: !folder || ["TRASH", "SPAM"].includes(folder),
    })).data;
    const items: Message[] = [];
    const ids = (response.messages ?? []).map(item => item.id).filter((id): id is string => Boolean(id));
    for (let offset = 0; offset < ids.length; offset += 5) {
      const group = await Promise.all(ids.slice(offset, offset + 5).map(async id => {
        try { return await this.get(id, "metadata"); }
        catch (error) {
          if ((error as { status?: number })?.status === 404) return undefined;
          throw error;
        }
      }));
      for (const item of group) {
        if (!item) continue;
        const instant = Number(item.internalDate);
        if ((filter.after && instant < Date.parse(filter.after)) || (filter.before && instant >= Date.parse(filter.before))) continue;
        items.push(this.mapMessage(item));
      }
    }
    return { items, cursor: response.nextPageToken || undefined, estimatedTotal: response.resultSizeEstimate ?? undefined };
  }

  private get(id: string, format: "metadata" | "full" | "raw") {
    return this.api.messages.get({ userId, id, format, metadataHeaders: format === "metadata" ? metadataHeaders : undefined })
      .then(response => response.data);
  }

  async matchesContent(message: Message, query: string) {
    // Gmail's index can also match sender names and attachments.
    const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
    const needle = normalize(query);
    const matches = (value: string | undefined) => value !== undefined && normalize(value).includes(needle);
    if (matches(message.subject) || matches(message.snippet)) return true;
    const ref = this.ctx.refs.parse(message.id, "message");
    try {
      const raw = identifier((await this.get(native(ref), "raw")).raw);
      const parsed = await parseMime(Buffer.from(raw, "base64url"));
      return matches(parsed.subject) || matches(presentBody(parsed.text, parsed.html, "text").content);
    } catch (error) {
      if (upstreamError(error).code === "NOT_FOUND") return false;
      throw error;
    }
  }

  private mapMessage(value: GMessage, includeHeaders = false): Message {
    const id = identifier(value.id);
    const labels = value.labelIds ?? [];
    const meta = headers(value.payload);
    const sent = Date.parse(meta.date ?? "");
    return {
      id: this.id("message", id), account_id: this.ctx.account.id,
      folder_ids: labels.filter(name => (!virtual.has(name) && special.has(name)) || !special.has(name) && !name.startsWith("CATEGORY_") && name !== "IMPORTANT")
        .map(label => this.id("folder", label)),
      label_ids: labels.filter(name => !name.startsWith("CATEGORY_")).map(label => this.id("tag", label)),
      category_ids: labels.filter(name => name.startsWith("CATEGORY_")).map(label => this.id("tag", label)),
      subject: meta.subject || "", from: parseAddresses(meta.from)[0], to: parseAddresses(meta.to), cc: parseAddresses(meta.cc),
      bcc: parseAddresses(meta.bcc), reply_to: parseAddresses(meta["reply-to"]),
      sent_at: Number.isFinite(sent) ? new Date(sent).toISOString() : undefined,
      received_at: value.internalDate && Number.isFinite(Number(value.internalDate)) ? new Date(Number(value.internalDate)).toISOString() : undefined,
      is_read: !labels.includes("UNREAD"), is_starred: labels.includes("STARRED"), is_draft: labels.includes("DRAFT"),
      thread_id: value.threadId ? this.id("thread", value.threadId) : undefined, snippet: value.snippet ?? undefined,
      internet_message_id: meta["message-id"], in_reply_to: meta["in-reply-to"], references: meta.references?.split(/\s+/),
      headers: includeHeaders ? meta : undefined,
    };
  }

  async message(ref: Ref<"message">, request: MailRead) {
    const value = await this.get(native(ref), request.attachments ? "full" : "metadata");
    const result = this.mapMessage(value, request.headers);
    if (request.attachments) {
      result.attachments = this.mapAttachments(value);
      result.has_attachments = result.attachments.length > 0;
    }
    if (request.format !== "metadata") {
      checkSize(value.sizeEstimate, maxMime);
      const raw = (await this.get(native(ref), "raw")).raw;
      const parsed = await parseMime(Buffer.from(raw ?? "", "base64url"));
      result.body = presentBody(parsed.text, parsed.html, request.format);
    }
    return result;
  }

  async raw(ref: Ref<"message">, max: number) {
    checkSize((await this.get(native(ref), "metadata")).sizeEstimate, max);
    const data = Buffer.from(identifier((await this.get(native(ref), "raw")).raw), "base64url");
    checkSize(data.length, max);
    return { name: "message.eml", mimeType: "message/rfc822", data };
  }

  private mapAttachments(value: GMessage): Attachment[] {
    const messageId = identifier(value.id);
    return parts(value.payload).filter(([, part]) => isAttachment(part)).map(([path, part]) => ({
      id: this.id("attachment", messageId, path), message_id: this.id("message", messageId),
      name: part.filename || "attachment", mime_type: part.mimeType || "application/octet-stream",
      size: part.body?.size ?? undefined, inline: /^inline/i.test(headers(part)["content-disposition"] ?? "") || Boolean(headers(part)["content-id"]),
      content_id: headers(part)["content-id"],
    }));
  }

  async attachments(ref: Ref<"message">) { return this.mapAttachments(await this.get(native(ref), "full")); }

  private async partData(id: string, part: Part, max: number) {
    checkSize(part.body?.size, max);
    const payload = part.body?.attachmentId
      ? (await this.api.messages.attachments.get({ userId, messageId: id, id: part.body.attachmentId })).data.data
      : part.body?.data;
    const data = Buffer.from(payload ?? "", "base64url");
    checkSize(data.length, max);
    return data;
  }

  async attachment(message: Ref<"message">, ref: Ref<"attachment">, max: number) {
    const id = native(message);
    if (native(ref) !== id) missing();
    const original = await this.get(id, "full");
    const part = parts(original.payload).find(([path, item]) => path === ref.parts[1] && isAttachment(item))?.[1];
    if (!part) missing();
    return { name: part.filename || "attachment", mimeType: part.mimeType || "application/octet-stream", data: await this.partData(id, part, max) };
  }

  private async draftId(messageId: string) {
    let pageToken: string | undefined;
    for (let index = 0; index < 10; index++) {
      const page: gmail_v1.Schema$ListDraftsResponse = (await this.api.drafts.list({ userId, pageToken, maxResults: 100 })).data;
      const match = page.drafts?.find(item => item.message?.id === messageId);
      if (match?.id) return match.id;
      pageToken = page.nextPageToken || undefined;
      if (!pageToken) throw new MailcpError("STALE_REFERENCE", "The draft reference is no longer current.");
    }
    throw new MailcpError("SEARCH_INCOMPLETE", "The draft could not be located within the scan limit.");
  }

  async draftSnapshot(ref: Ref<"message">): Promise<DraftSnapshot> {
    const id = native(ref);
    const metadata = await this.get(id, "metadata");
    if (!metadata.labelIds?.includes("DRAFT")) invalid("Only a draft can be sent.");
    checkSize(metadata.sizeEstimate, maxMime);
    const draftId = await this.draftId(id);
    const source = (await this.api.drafts.get({ userId, id: draftId, format: "raw" })).data.message;
    if (source?.id !== id) throw new MailcpError("STALE_REFERENCE", "The Gmail draft changed.");
    const raw = identifier(source.raw);
    const parsed = await parseMime(Buffer.from(raw, "base64url"));
    const addresses = (name: string) => parseAddresses(parsed.headers.filter(header => header.key === name).map(header => header.value).join(", "));
    const message = {
      ...this.mapMessage(metadata), subject: parsed.subject ?? "", from: addresses("from")[0],
      to: addresses("to"), cc: addresses("cc"), bcc: addresses("bcc"),
      body: presentBody(parsed.text, parsed.html, "text"),
      attachments: parsed.attachments.map((item, index) => ({
        id: this.id("attachment", id, String(index)), message_id: this.id("message", id),
        name: item.filename || "attachment", mime_type: item.mimeType, inline: item.disposition === "inline",
      })),
    };
    senderAddress(this.ctx.account, message.from);
    recipientCheck(message);
    requireRecipients(this.ctx.account, this.ctx.sendAllowlist, message);
    const threadId = source.threadId || metadata.threadId || undefined;
    const revision = this.ctx.refs.hash("gmail-draft", [draftId, threadId, raw]);
    return { message, revision, send: async () => {
      const sent = (await this.api.messages.send({ userId, requestBody: { raw, threadId } })).data;
      return { ...this.changed("message", sent.id || undefined, id), accepted: true, retainsSource: true,
        warnings: [{ code: "DRAFT_RETAINED", message: "The Gmail draft remains in the mailbox." }] };
    } };
  }

  private async replaceDraft(ref: Ref<"message">, change: Draft) {
    const id = native(ref);
    const draftId = await this.draftId(id);
    const current = await this.message(ref, { format: "metadata" });
    const old = await parseMime((await this.raw(ref, maxMime)).data);
    const full: Draft = {
      subject: current.subject, from: current.from, to: current.to, cc: current.cc, bcc: current.bcc,
      body: old.html ? { type: "html", content: old.html } : { type: "text", content: old.text ?? "" },
      attachments: old.attachments.map(item => ({
        name: item.filename || "attachment", mimeType: item.mimeType, data: new Uint8Array(item.content as ArrayBuffer),
      })), ...change,
    };
    const bytes = await mime(full, { inReplyTo: current.in_reply_to, references: current.references });
    const threadId = current.thread_id ? native(this.ctx.refs.parse(current.thread_id, "thread")) : undefined;
    const result = (await this.api.drafts.update({ userId, id: draftId, requestBody: { message: { raw: bytes.toString("base64url"), threadId } } })).data;
    const updated = result.message?.id;
    return this.changed("message", updated || undefined, id);
  }

  private changed(kind: "message" | "folder" | "tag", id?: string, previous?: string) {
    return {
      id: id ? this.id(kind, id) : undefined, previous_id: previous ? this.id(kind, previous) : undefined,
      resulting_ref: id ? "resolved" as const : "unresolved" as const,
    };
  }

  private async createMessage(mode: "draft" | "send" | "insert", draft: Draft, destination?: Destination, isRead?: boolean, threadId?: string, source?: Message) {
    if (mode === "send") {
      recipientCheck(draft);
      requireRecipients(this.ctx.account, this.ctx.sendAllowlist, draft);
    }
    const label = mode === "insert" ? this.labelId(destination ?? "inbox") : undefined;
    if (label && label !== "@archive" && protectedDestinations.has(label)) unsupported("This folder cannot receive a direct insert.");
    if (label && !["INBOX", "@archive"].includes(label)) await this.customLabel(label);
    if (mode === "insert") draft = { ...draft, from: aiFrom, to: [{ address: this.ctx.account.address }], cc: undefined, bcc: undefined };
    const bytes = await mime(draft, {
      inReplyTo: source?.internet_message_id,
      references: source?.internet_message_id ? [...(source.references ?? []), source.internet_message_id] : source?.references,
      inserted: mode === "insert",
    });
    const raw = bytes.toString("base64url");
    if (mode === "draft") {
      const draft = (await this.api.drafts.create({ userId, requestBody: { message: { raw, threadId } } })).data;
      return this.changed("message", draft.message?.id || undefined);
    }
    if (mode === "send") {
      const sent = (await this.api.messages.send({ userId, requestBody: { raw, threadId } })).data;
      return { ...this.changed("message", sent.id || undefined), accepted: true };
    }
    const labelIds = [...(label && label !== "@archive" ? [label] : []), ...(isRead ? [] : ["UNREAD"])];
    const inserted = (await this.api.messages.insert({ userId, requestBody: { raw, labelIds } })).data;
    return this.changed("message", inserted.id || undefined);
  }

  async removeMovedMessage(ref: Ref<"message">) {
    await this.api.messages.delete({ userId, id: native(ref) });
  }

  async appendMessage(folder: Ref<"folder">, message: MailImport) {
    const label = native(folder);
    if (label !== "@archive" && (protectedDestinations.has(label) || label === "SPAM")) unsupported("This Gmail folder cannot receive a moved message.");
    if (label !== "@archive" && label !== "INBOX") await this.customLabel(label);
    const labelIds = [
      ...(label === "@archive" ? [] : [label]), ...(message.is_read === false ? ["UNREAD"] : []),
      ...(message.is_starred || message.is_flagged ? ["STARRED"] : []),
    ];
    const { data } = await this.api.messages.insert({ userId, internalDateSource: "dateHeader",
      requestBody: { raw: Buffer.from(message.data).toString("base64url"), labelIds } });
    if (!data.id) throw new MailcpError("UNKNOWN_OUTCOME", "Gmail did not confirm the imported message.");
    return this.changed("message", data.id);
  }

  private async customLabel(id: string) {
    const label = (await this.api.labels.get({ userId, id })).data;
    if (label.type !== "user" || !label.name) unsupported("A system label cannot be changed.");
    return label.name;
  }

  private simpleName(name: string) {
    if (name.includes("/")) invalid("Specify the parent folder separately.");
    return name;
  }

  private async renameTree(id: string, path: string) {
    const oldPath = await this.customLabel(id);
    if (path === oldPath) return;
    if (path.startsWith(`${oldPath}/`)) invalid("A folder cannot be moved into itself.");
    const labels = await this.labels();
    const tree = labels.filter(item => item.id && item.type === "user" && (item.name === oldPath || item.name?.startsWith(`${oldPath}/`)));
    if (tree.length > 20) unsupported("This label tree exceeds the safe rename limit.");
    if (tree.some(item => labels.some(other => other.id !== item.id && other.name === path + item.name!.slice(oldPath.length)))) {
      throw new MailcpError("CONFLICT", "A destination label already exists.");
    }
    for (let index = 0; index < tree.length; index++) {
      const item = tree[index];
      try { await this.api.labels.patch({ userId, id: item.id!, requestBody: { name: path + item.name!.slice(oldPath.length) } }); }
      catch (error) {
        if (!index) throw error;
        throw new MailcpError("PARTIAL_FAILURE", "Only part of the label tree was renamed. Read the tree before continuing.");
      }
    }
    this.labelCache = undefined;
  }

  private async updateMessage(op: Extract<MailMutation, { action: "message_update" }>) {
    const id = native(op.message);
    if (op.draft) return this.replaceDraft(op.message, op.draft);
    const { add, remove } = this.flagLabels(op.flags);
    const current = op.labels?.replace || op.categories?.replace ? await this.get(id, "metadata") : undefined;
    const tagIds = op.labels ? (await this.labels()).filter(item => item.type === "user").map(item => item.id) : [];
    const categoryIds = new Set(["CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS"]);
    for (const [change, allowed] of [[op.labels, new Set(tagIds)], [op.categories, categoryIds]] as const) {
      if (!change) continue;
      const wanted = new Set((change.replace ?? change.add ?? []).map(native));
      const drop = change.replace !== undefined
        ? (current?.labelIds ?? []).filter(name => allowed.has(name) && !wanted.has(name))
        : (change.remove ?? []).map(native);
      for (const name of [...wanted, ...drop]) if (!allowed.has(name)) unsupported("The classification is immutable or belongs to another classification type.");
      for (const name of wanted) add.add(name);
      for (const name of drop) remove.add(name);
    }
    if ([...add].some(name => remove.has(name))) invalid("A classification cannot be added and removed together.");
    if (add.size || remove.size) await this.api.messages.modify({ userId, id, requestBody: { addLabelIds: [...add], removeLabelIds: [...remove] } });
    return this.changed("message", id, id);
  }

  private flagLabels(flags?: MailFlags) {
    if (flags?.is_flagged !== undefined || flags?.importance === "low") unsupported("Gmail has no equivalent independent flag or low importance.");
    const add = new Set<string>();
    const remove = new Set<string>();
    for (const [label, value] of [
      ["UNREAD", flags?.is_read === undefined ? undefined : !flags.is_read],
      ["STARRED", flags?.is_starred],
      ["IMPORTANT", flags?.importance === undefined ? undefined : flags.importance === "high"],
    ] as const) {
      if (value !== undefined) (value ? add : remove).add(label);
    }
    return { add, remove };
  }

  async setFlags(refs: Ref<"message">[], flags: MailFlags) {
    const { add, remove } = this.flagLabels(flags);
    const ids = refs.map(native);
    if (ids.length > 1000) invalid("The Gmail batch exceeds 1,000 messages.");
    await this.api.messages.batchModify({ userId, requestBody: { ids, addLabelIds: [...add], removeLabelIds: [...remove] } });
    const items = [];
    for (let offset = 0; offset < ids.length; offset += 5) {
      items.push(...await Promise.all(ids.slice(offset, offset + 5).map(async id => {
        try {
          const value = (await this.api.messages.get({ userId, id, format: "minimal", fields: "id,labelIds" })).data;
          const labels = new Set(value.labelIds ?? []);
          if ([...add].some(name => !labels.has(name)) || [...remove].some(name => labels.has(name))) {
            return new MailcpError("UNKNOWN_OUTCOME", "Gmail did not confirm the requested flags.");
          }
          return this.changed("message", id, id);
        } catch (error) {
          const issue = upstreamError(error);
          return issue.code === "NOT_FOUND" ? issue : new MailcpError("UNKNOWN_OUTCOME", "Gmail accepted the batch but its result could not be read.");
        }
      })));
    }
    return items;
  }

  async write(op: MailMutation) {
    switch (op.action) {
      case "message_create": return this.createMessage(op.mode, op.draft, op.destination, op.isRead);
      case "message_update": return this.updateMessage(op);
      case "message_send": return (await this.draftSnapshot(op.message)).send();
      case "message_reply":
      case "message_forward": {
        const source = await this.message(op.message, { format: "text" });
        const reply = op.action === "message_reply";
        if (reply && !source.internet_message_id) unsupported("The source has no Internet Message-ID for threading.");
        const thread = reply && source.thread_id ? native(this.ctx.refs.parse(source.thread_id, "thread")) : undefined;
        const draft = quoteMessage(relatedDraft(source, op.draft, reply, op.replyAll === true, this.ctx.account.address), source, reply);
        return this.createMessage(op.mode, draft, undefined, undefined, thread, reply ? source : undefined);
      }
      case "message_copy": return unsupported("A Gmail label does not create an independent copy.");
      case "message_move": {
        const id = native(op.message);
        const target = this.labelId(op.destination);
        if (target !== "@archive" && protectedDestinations.has(target)) unsupported("This folder cannot be a move destination.");
        const from = op.sources?.map(native);
        if (!from?.length || from.some(value => protectedDestinations.has(value) && value !== "@archive")) invalid("Specify writable source labels for a Gmail move.");
        const labels = (await this.get(id, "metadata")).labelIds ?? [];
        if (labels.includes("TRASH") || labels.includes("DRAFT")) unsupported("Use the dedicated trash or draft operation.");
        const removed = from.filter(value => value !== "@archive" && value !== target);
        if (removed.some(value => !labels.includes(value))) throw new MailcpError("STALE_REFERENCE", "A source label is no longer on the message.");
        const user = await this.labels();
        for (const location of [...removed, target]) {
          if (!["INBOX", "SPAM", "@archive"].includes(location) && !user.some(label => label.id === location && label.type === "user")) {
            unsupported("Only supported folders and user labels can be used for moves.");
          }
        }
        await this.api.messages.modify({ userId, id, requestBody: { addLabelIds: target === "@archive" ? [] : [target], removeLabelIds: removed } });
        return this.changed("message", id, id);
      }
      case "message_delete":
      case "trash_restore":
      case "trash_purge": {
        const id = native(op.message);
        const labels = (await this.get(id, "metadata")).labelIds ?? [];
        if (op.action === "message_delete") {
          if (labels.includes("DRAFT")) unsupported("A Gmail draft cannot be safely moved to trash.");
          if (!labels.includes("TRASH")) await this.api.messages.trash({ userId, id });
          return this.changed("message", id, id);
        }
        if (!labels.includes("TRASH")) invalid("The message is not in trash.");
        if (op.action === "trash_purge") {
          await this.removeMovedMessage(op.message);
          return { previous_id: this.id("message", id), resulting_ref: "removed" as const };
        }
        if (op.destination) unsupported("Gmail restores to its original labels.");
        await this.api.messages.untrash({ userId, id });
        return this.changed("message", id, id);
      }
      case "folder_create": {
        const prefix = op.parent ? `${await this.customLabel(native(op.parent))}/` : "";
        const value = (await this.api.labels.create({ userId, requestBody: { name: prefix + this.simpleName(op.name) } })).data;
        return this.changed("folder", value.id || undefined);
      }
      case "folder_update":
      case "folder_move": {
        const id = native(op.folder);
        const name = await this.customLabel(id);
        const slash = name.lastIndexOf("/");
        const path = op.action === "folder_update" ? name.slice(0, slash + 1) + this.simpleName(op.name)
          : (op.parent ? `${await this.customLabel(native(op.parent))}/` : "") + name.slice(slash + 1);
        await this.renameTree(id, path);
        return this.changed("folder", id, id);
      }
      case "folder_copy": return unsupported("Gmail cannot copy a folder as independent messages.");
      case "folder_delete": {
        const id = native(op.folder);
        const path = await this.customLabel(id);
        const labels = (await this.labels()).filter(item => item.id && item.name?.startsWith(`${path}/`)).sort((a, b) => b.name!.length - a.name!.length);
        if (!op.recursive && labels.length) invalid("The folder is not empty.");
        if (labels.length > 20) unsupported("This label tree exceeds the safe deletion limit.");
        const tree = [...labels.map(item => item.id!), id];
        for (const label of tree) await this.requireEmptyFolder(label);
        for (const label of tree) await this.api.labels.delete({ userId, id: label });
        return { previous_id: this.id("folder", id), resulting_ref: "removed" as const };
      }
      case "tag_create":
      case "tag_update": {
        if (op.action === "tag_create" && op.type !== "label") unsupported("Gmail categories are system classifications.");
        const color = op.color ? { backgroundColor: op.color, textColor: "#000000" } : undefined;
        const requestBody = { name: op.name, color };
        if (op.action === "tag_create") {
          const result = (await this.api.labels.create({ userId, requestBody })).data;
          return this.changed("tag", result.id || undefined);
        }
        const id = native(op.tag);
        await this.customLabel(id);
        if (op.name !== undefined) {
          await this.renameTree(id, op.name);
          if (color) await this.api.labels.patch({ userId, id, requestBody: { color } });
        } else if (color) await this.api.labels.patch({ userId, id, requestBody: { color } });
        return this.changed("tag", id, id);
      }
      case "tag_delete": {
        const id = native(op.tag);
        await this.customLabel(id);
        await this.requireEmptyFolder(id);
        await this.api.labels.delete({ userId, id });
        return { previous_id: this.id("tag", id), resulting_ref: "removed" as const };
      }
    }
  }

  private async requireEmptyFolder(id: string) {
    const { data } = await this.api.labels.get({ userId, id });
    if (data.messagesTotal !== 0) invalid("Empty the folder before deleting it.");
  }
}
