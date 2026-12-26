import type { gmail_v1 } from "@googleapis/gmail";
import { senderAddress } from "../domain/account.ts";
import type { Attachment, Folder, FolderRole, Message, Tag } from "../domain/model.ts";
import type { Ref } from "../domain/references.ts";
import type { SharedFolderRole } from "../domain/scopes.ts";
import {
  type BeforeAppendMessage, type BeforeRemoveMessage, type BeforeSend, type CheckAppendFolder, type CheckAttachmentSources, type Destination, type Draft, type DraftAttachmentSource, type DraftSnapshot,
  type ClassificationChange, type DirectoryChange, type FolderQuery, type MailFlags, type MailImport, type MailMutation, type MailProvider, type MailQuery, type MailRead,
  type CheckReplacement, type MutationResult, type ProviderContext, type SendContent, type TagQuery, PartialMutation, catalogPage, native, relatedSource,
} from "../domain/provider.ts";
import { MailcpError, invalid, missing, preparationFailure, searchPageLimit, unsupported, upstreamError } from "../domain/errors.ts";
import { nativeCapability, requireMessageChanges, requireMessageQuery, requireTagType } from "./capabilities.ts";
import { gmailRoleLabels as roleLabels, gmailTrashLabel } from "./folder-roles.ts";
import { gmailClient, gmailMetadataBatch } from "./google.ts";
import { checkSize, draftBodyReview, draftCalendarText, fileIdentity, mapMimeFiles, maxBinary, maxMime, messageHeaders, mime, mimeAddresses, parseAddresses, parseMime,
  presentBody, quoteMessage, recipientCheck, relatedDraft, requireReplyHeader, reviewEditImages, storedEditMime } from "./mime.ts";
import { requireRecipients } from "../domain/recipient-policy.ts";
import type { SearchBudget } from "../storage/search-budget.ts";

const userId = "me";
const special = new Map(Object.entries(roleLabels).map(([role, label]) => [label, role as FolderRole]));
const virtual = new Set(["@archive", "@all", "STARRED", "UNREAD"]);
const protectedDestinations = new Set(["SENT", "DRAFT", "TRASH", ...virtual]);
const categoryIds = new Set(["CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS"]);
const metadataHeaders = messageHeaders.map(name => name.toLowerCase());
export const metadataBatchSize = 20;
export const gmailDraftPageLimit = 10;
// One synchronous batch or preview segment, one mailbox. Only the ID mapping is reusable.
export class GmailDraftIndex {
  readonly ids = new Map<string, string>();
  pages = 0;
  next?: string;
}
type GMessage = gmail_v1.Schema$Message;
type GLabel = gmail_v1.Schema$Label;
type Part = gmail_v1.Schema$MessagePart;

function phrase(value: string) {
  return `"${value}"`;
}

function normalizeSearchText(value: string) {
  return value.toLowerCase().replace(/\s+/gu, " ");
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

function gmailIncludesSpamTrash(folder?: string) {
  return folder === undefined || folder === "TRASH" || folder === "SPAM";
}

function gmailLabelId(ref: Destination) {
  if (typeof ref !== "string") return native(ref);
  return roleLabels[ref] ?? unsupported("This Gmail folder role is unavailable.");
}

function customLabelName(label: GLabel) {
  if (label.type !== "user" || !label.name) unsupported("A system label cannot be changed.");
  return label.name;
}

export function gmailFolderName(name: string) {
  if (name.includes("/")) invalid("Specify the parent folder separately.");
  return name;
}

function renamedFolderPath(name: string, update?: string, parent?: string) {
  const slash = name.lastIndexOf("/");
  return update !== undefined ? name.slice(0, slash + 1) + gmailFolderName(update)
    : (parent ? parent + "/" : "") + name.slice(slash + 1);
}

function renameTargets(labels: GLabel[], oldPath: string, path: string) {
  if (path.startsWith(`${oldPath}/`)) invalid("A folder cannot be moved into itself.");
  const tree = labels.filter(item => item.id && item.type === "user" && (item.name === oldPath || item.name?.startsWith(`${oldPath}/`)));
  if (tree.length > 20) unsupported("This label tree exceeds the safe rename limit.");
  if (tree.some(item => labels.some(other => other.id !== item.id && other.name === path + item.name!.slice(oldPath.length)))) {
    throw new MailcpError("CONFLICT", "A destination label already exists.");
  }
  return tree;
}

export function gmailInsertLabel(destination?: Destination) {
  const label = gmailLabelId(destination ?? "inbox");
  if (label !== "@archive" && label !== gmailTrashLabel && protectedDestinations.has(label)) {
    unsupported("This folder cannot receive a direct insert.");
  }
  return label;
}

export function requireGmailRestore(destination?: Destination) {
  if (destination) unsupported("Gmail restores to its original labels.");
}

function requireClassification(change: ClassificationChange, allowed: ReadonlySet<string>) {
  for (const refs of [change.add, change.remove, change.replace]) {
    if (refs?.some(ref => !allowed.has(native(ref)))) {
      unsupported("The classification is immutable or belongs to another classification type.");
    }
  }
}

export function requireGmailCategories(change: ClassificationChange) {
  requireClassification(change, categoryIds);
}

export function gmailMoveLabels(destination: Destination, sources?: readonly Ref<"folder">[]) {
  const target = gmailLabelId(destination);
  const trash = target === gmailTrashLabel;
  if (!trash && target !== "@archive" && protectedDestinations.has(target)) unsupported("This folder cannot be a move destination.");
  const from = sources?.map(native) ?? [];
  if (!trash && (!from.length || from.some(value => protectedDestinations.has(value) && value !== "@archive"))) {
    invalid("Specify writable source labels for a Gmail move.");
  }
  return { target, trash, from, implicit: gmailImplicitRemovals(destination).filter(label => !from.includes(label)) };
}

export function requireGmailMoveSource(trash: boolean, from: readonly string[], hasLabel: (label: string) => boolean) {
  if (!trash && (hasLabel("TRASH") || hasLabel("DRAFT"))) unsupported("Use the dedicated trash or draft operation.");
  if (from.some(value => value === "@archive" ? !gmailFolderContains(value, hasLabel) : !hasLabel(value))) {
    throw new MailcpError("STALE_REFERENCE", "A source label is no longer on the message.");
  }
}

export function gmailImplicitRemovals(destination: Destination) {
  const target = gmailLabelId(destination);
  if (target === "SPAM" || target === "TRASH") return [];
  return target === "@archive" ? ["INBOX", "SPAM"] : ["SPAM"];
}

export function gmailFolderContains(folder: string | undefined, hasLabel: (label: string) => boolean) {
  if (!gmailIncludesSpamTrash(folder) && (hasLabel("SPAM") || hasLabel("TRASH"))) return false;
  if (folder === "@archive") return !hasLabel("INBOX") && !hasLabel("DRAFT");
  return folder === undefined || folder === "@all" || hasLabel(folder);
}

function labelFilter(query: MailQuery) {
  const { filter } = query;
  const folder = query.folder && native(query.folder);
  const required = [...(query.labels ?? []), ...(query.categories ?? [])].map(native);
  const matchesLabels = (labels: string[]) => {
    const has = (label: string) => labels.includes(label);
    return gmailFolderContains(folder, has) && required.every(has)
      && (filter.is_read === undefined || filter.is_read !== has("UNREAD"))
      && (filter.is_starred === undefined || filter.is_starred === has("STARRED"))
      && (filter.is_draft === undefined || filter.is_draft === has("DRAFT"));
  };
  return { folder, required, matchesLabels };
}

export class Gmail implements MailProvider {
  private readonly api;
  private readonly ctx: ProviderContext;
  private readonly token: string;
  private readonly fetchUpstream?: typeof fetch;
  private readonly draftIndex?: GmailDraftIndex;
  private readonly labelBudget?: Pick<SearchBudget, "fetch" | "require">;
  private labelCache?: GLabel[];

  constructor(ctx: ProviderContext, token: string, fetchUpstream?: typeof fetch, draftIndex?: GmailDraftIndex,
    labelBudget?: Pick<SearchBudget, "fetch" | "require">) {
    this.ctx = ctx;
    this.token = token;
    this.fetchUpstream = fetchUpstream;
    this.draftIndex = draftIndex;
    this.labelBudget = labelBudget;
    this.api = gmailClient(token, labelBudget?.fetch ?? fetchUpstream).users;
  }

  private id(kind: "message" | "folder" | "tag" | "attachment" | "thread", ...value: string[]) {
    return this.ctx.refs.id(this.ctx.account.id, kind, ...value);
  }

  private async labels(refresh = false) {
    if (refresh || !this.labelCache) this.labelCache = (await this.api.labels.list({ userId })).data.labels ?? [];
    return this.labelCache;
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
    return catalogPage(this.ctx.refs, folders, query);
  }

  async folder(ref: Destination): Promise<Folder> {
    const id = gmailLabelId(ref);
    if (id === "@all" || id === "@archive") return this.folderModel({ id, name: id === "@all" ? "All mail" : "Archive" }, []);
    const label = (await this.api.labels.get({ userId, id })).data;
    return this.folderModel(label, label.type === "user" ? await this.labels() : []);
  }

  async folderIdForRole(role: FolderRole) {
    return this.id("folder", gmailLabelId(role));
  }

  async folderIdsForRoles(roles: readonly SharedFolderRole[]) {
    return roles.map(role => this.id("folder", gmailLabelId(role)));
  }

  async folderPaths(refs: readonly Ref<"folder">[], refresh = false) {
    const labels = new Map((await this.labels(refresh)).map(label => [label.id, label]));
    const names = new Map<string, string>();
    for (const ref of refs) {
      const id = native(ref);
      const label = labels.get(id);
      const name = label?.name || (id === "@archive" ? "Archive" : special.has(id) ? id : undefined);
      if (name) names.set(this.id("folder", id), name);
    }
    return names;
  }

  async folderNames(refs: readonly Ref<"folder">[], refresh = false) {
    const paths = await this.folderPaths(refs, refresh);
    for (const [id, path] of paths) paths.set(id, path.slice(path.lastIndexOf("/") + 1));
    return paths;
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
    return catalogPage(this.ctx.refs, mapped, query);
  }

  async listMessages(query: MailQuery) {
    requireMessageQuery("gmail", query);
    const { filter } = query;
    const { folder, required, matchesLabels } = labelFilter(query);
    const includeSpamTrash = gmailIncludesSpamTrash(folder);
    const thread = query.thread ? native(query.thread) : query.related
      ? identifier((await this.get(native(query.related), "metadata")).threadId)
      : undefined;
    const after = filter.after ? Date.parse(filter.after) : undefined;
    const before = filter.before ? Date.parse(filter.before) : undefined;
    // Labels may change between messages.list and the metadata batch, or between pages.
    const matches = (item: GMessage) => {
      if (after !== undefined || before !== undefined) {
        const instant = Number(item.internalDate);
        if (item.internalDate == null || !Number.isFinite(instant)
          || (after !== undefined && instant < after) || (before !== undefined && instant >= before)) return false;
      }
      return matchesLabels(item.labelIds ?? []);
    };
    if (query.gmailCandidateIds) {
      const items = await this.messagesById(query.gmailCandidateIds,
        item => (!thread || item.threadId === thread) && matches(item));
      return { items };
    }
    if (thread) {
      const response = await this.api.threads.get({ userId, id: thread, format: "metadata", metadataHeaders });
      const matching = (response.data.messages ?? []).reverse().filter(matches);
      // The reader freezes only the permitted IDs still to examine. Offsets
      // into a new threads.get response would shift when messages change.
      return { items: matching.map(item => this.mapMessage(item)) };
    }
    const labelIds = folder && !folder.startsWith("@") ? [...required, folder] : required;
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
    if (after !== undefined) conditions.push(`after:${Math.floor(after / 1000) - 1}`);
    if (before !== undefined) conditions.push(`before:${Math.ceil(before / 1000) + 1}`);
    const response = (await this.api.messages.list({
      userId, maxResults: query.content === undefined ? query.limit : Math.min(query.limit, 20),
      pageToken: query.cursor, q: conditions.join(" ") || undefined,
      labelIds: [...new Set(labelIds)], includeSpamTrash,
    })).data;
    const ids = (response.messages ?? []).map(item => item.id).filter((id): id is string => Boolean(id));
    return { items: await this.messagesById(ids, matches), cursor: response.nextPageToken || undefined,
      estimatedTotal: response.resultSizeEstimate ?? undefined };
  }

  private async messagesById(ids: readonly string[], include: (item: GMessage) => boolean) {
    const items: Message[] = [];
    for (let offset = 0; offset < ids.length; offset += metadataBatchSize) {
      const group = await gmailMetadataBatch(this.token, ids.slice(offset, offset + metadataBatchSize), metadataHeaders, this.fetchUpstream);
      for (const item of group) if (item && include(item)) items.push(this.mapMessage(item));
    }
    return items;
  }

  private get(id: string, format: "metadata" | "full" | "raw") {
    return this.api.messages.get({ userId, id, format, metadataHeaders: format === "metadata" ? metadataHeaders : undefined })
      .then(({ data }) => {
        if (data.id != null && data.id !== id) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Gmail returned a different message.");
        return data;
      });
  }

  private async rawMessage(ref: Ref<"message">, max: number) {
    const { raw, labelIds } = await this.get(native(ref), "raw");
    if (!raw) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Gmail did not return the original message.");
    const data = Buffer.from(raw, "base64url");
    checkSize(data.byteLength, max);
    return { data, labelIds };
  }

  private async bodySource(ref: Ref<"message">) {
    const { data, labelIds } = await this.rawMessage(ref, maxMime);
    // An omitted label list cannot confirm membership from an earlier read.
    const labels = labelIds ?? (await this.get(native(ref), "metadata")).labelIds ?? [];
    return { data, labels };
  }

  async matchContent(message: Message, query: MailQuery & { content: string }, canRead: (current: Message) => Promise<boolean>) {
    // Gmail's index can also match sender names and attachments.
    const needle = normalizeSearchText(query.content);
    const matches = (value: string | undefined) => value !== undefined && normalizeSearchText(value).includes(needle);
    if (matches(message.subject) || matches(message.snippet)) return message;
    const ref = this.ctx.refs.parse(message.id, "message");
    try {
      const { data, labels } = await this.bodySource(ref);
      if (!labelFilter(query).matchesLabels(labels)) return;
      const current = { ...message, ...this.labelFields(labels) };
      if (!await canRead(current)) return;
      const parsed = await parseMime(data);
      // MIME alternatives can contain different text. Match each on its own
      // so a phrase cannot span the end of one and the start of the other.
      if (matches(parsed.subject) || matches(parsed.text)
        || (parsed.html !== undefined && matches(presentBody(undefined, parsed.html, "text").content))) return current;
    } catch (error) {
      if (upstreamError(error).code === "NOT_FOUND") return;
      throw error;
    }
  }

  private messageFolders(labels: string[]) {
    return labels.filter(name => (!virtual.has(name) && special.has(name)) || !special.has(name) && !name.startsWith("CATEGORY_") && name !== "IMPORTANT")
      .map(label => this.id("folder", label));
  }

  private labelFields(labels: string[]) {
    return {
      folder_ids: this.messageFolders(labels),
      label_ids: labels.filter(name => !name.startsWith("CATEGORY_")).map(label => this.id("tag", label)),
      category_ids: labels.filter(name => name.startsWith("CATEGORY_")).map(label => this.id("tag", label)),
      is_read: !labels.includes("UNREAD"), is_starred: labels.includes("STARRED"), is_draft: labels.includes("DRAFT"),
    };
  }

  private mapMessage(value: GMessage, includeHeaders = false): Message {
    const id = identifier(value.id);
    const meta = headers(value.payload);
    const sent = Date.parse(meta.date ?? "");
    return {
      id: this.id("message", id), account_id: this.ctx.account.id,
      ...this.labelFields(value.labelIds ?? []),
      subject: meta.subject || "", from: parseAddresses(meta.from)[0], to: parseAddresses(meta.to), cc: parseAddresses(meta.cc),
      bcc: parseAddresses(meta.bcc), reply_to: parseAddresses(meta["reply-to"]),
      sent_at: Number.isFinite(sent) ? new Date(sent).toISOString() : undefined,
      received_at: value.internalDate && Number.isFinite(Number(value.internalDate)) ? new Date(Number(value.internalDate)).toISOString() : undefined,
      thread_id: value.threadId ? this.id("thread", value.threadId) : undefined, snippet: value.snippet ?? undefined,
      internet_message_id: meta["message-id"], in_reply_to: meta["in-reply-to"], references: meta.references?.split(/\s+/),
      headers: includeHeaders ? meta : undefined,
    };
  }

  async message(ref: Ref<"message">, request: MailRead) {
    const value = await this.get(native(ref), request.attachments ? "full" : "metadata");
    let body: Message["body"];
    if (request.format !== "metadata") {
      checkSize(value.sizeEstimate, maxMime);
      const { data, labels } = await this.bodySource(ref);
      value.labelIds = labels;
      const parsed = await parseMime(data);
      body = presentBody(parsed.text, parsed.html, request.format);
    }
    const result = this.mapMessage(value, request.headers);
    if (body) result.body = body;
    if (request.attachments) {
      result.attachments = this.mapAttachments(value);
      result.has_attachments = result.attachments.length > 0;
    }
    return result;
  }

  async raw(ref: Ref<"message">, max: number) {
    checkSize((await this.get(native(ref), "metadata")).sizeEstimate, max);
    const { data } = await this.rawMessage(ref, max);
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
    const body = part.body?.attachmentId
      ? (await this.api.messages.attachments.get({ userId, messageId: id, id: part.body.attachmentId })).data
      : part.body;
    checkSize(body?.size, max);
    const data = Buffer.from(body?.data ?? "", "base64url");
    const sizes = [part.body?.size, body?.size].filter(size => size != null);
    if (sizes.some(size => size !== data.byteLength) || (!data.byteLength && !sizes.length && body?.data !== "")) {
      throw new MailcpError("UPSTREAM_UNAVAILABLE", "Gmail returned incomplete attachment data.");
    }
    checkSize(data.length, max);
    return data;
  }

  async attachment(message: Ref<"message">, ref: Ref<"attachment">, max: number) {
    const [file] = await this.draftAttachments([{ message, ref }], max);
    return file;
  }

  async draftAttachments(sources: readonly DraftAttachmentSource[], maximum: number, checkFolders?: CheckAttachmentSources) {
    let remaining = maximum;
    return this.readDraftParts(sources, checkFolders, async (id, part) => {
      const data = await this.partData(id, part, remaining);
      remaining -= data.byteLength;
      return { name: part.filename || "attachment", mimeType: part.mimeType || "application/octet-stream", data };
    });
  }

  async previewDraftInputs(sources: readonly DraftAttachmentSource[], checkFolders?: CheckAttachmentSources) {
    return this.readDraftParts(sources, checkFolders, async (id, part, source) => fileIdentity({
      name: part.filename || "attachment", mimeType: part.mimeType || "application/octet-stream", data: await this.partData(id, part, maxBinary),
    }, source.keepData));
  }

  async messageMemberships(refs: readonly Ref<"message">[], omitDenied = false, includeLabels = false) {
    const folders = [];
    for (let i = 0; i < refs.length; i += metadataBatchSize) {
      const group = refs.slice(i, i + metadataBatchSize).map(ref => native(ref));
      const messages = group.length === 1 ? [await this.get(group[0], "metadata").catch(error => {
        const code = upstreamError(error).code;
        if (code === "NOT_FOUND" || omitDenied && code === "PERMISSION_DENIED") return undefined;
        throw error;
      })] : await gmailMetadataBatch(this.token, group, metadataHeaders, this.fetchUpstream, omitDenied);
      for (const [index, id] of group.entries()) {
        const message = messages[index];
        if (message && message.id !== id) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Gmail returned a different message.");
        if (!message) {
          folders.push(undefined);
          continue;
        }
        const labels = message.labelIds ?? [];
        folders.push(includeLabels ? this.labelFields(labels) : { folder_ids: this.messageFolders(labels) });
      }
    }
    return folders;
  }

  private async readDraftParts<T>(sources: readonly DraftAttachmentSource[], checkFolders: CheckAttachmentSources | undefined,
    read: (id: string, part: Part, source: DraftAttachmentSource) => T | Promise<T>) {
    const groups = new Map<string, number[]>();
    for (const [index, { message, ref }] of sources.entries()) {
      const id = native(message);
      if (native(ref) !== id) missing();
      const indices = groups.get(id) ?? [];
      indices.push(index);
      groups.set(id, indices);
    }
    const verify = async () => {
      if (!checkFolders) return;
      const folders = await this.messageMemberships([...groups.values()].map(indices => sources[indices[0]].message));
      await checkFolders(folders.map(item => item ?? missing()));
    };
    await verify();
    const files = new Array<T>(sources.length);
    // Keep only one full message in memory and restore the requested attachment order.
    for (const [id, indices] of groups) {
      const original = await this.get(id, "full");
      const byPath = new Map(parts(original.payload));
      for (const index of indices) {
        const part = byPath.get(sources[index].ref.parts[1]);
        if (!part || !isAttachment(part)) missing();
        files[index] = await read(id, part, sources[index]);
      }
    }
    await verify();
    return files;
  }

  private async draftId(messageId: string, index = new GmailDraftIndex()) {
    while (!index.ids.has(messageId)) {
      if (index.pages && !index.next) throw new MailcpError("STALE_REFERENCE", "The draft reference is no longer current.");
      if (index.pages >= gmailDraftPageLimit) throw new MailcpError("SEARCH_INCOMPLETE", "The draft could not be located within the scan limit.");
      const page = (await this.api.drafts.list({ userId, pageToken: index.next, maxResults: 100 })).data;
      for (const draft of page.drafts ?? []) {
        if (draft.id && draft.message?.id) index.ids.set(draft.message.id, draft.id);
      }
      index.pages++;
      index.next = page.nextPageToken || undefined;
    }
    return index.ids.get(messageId)!;
  }

  private async readDraft(ref: Ref<"message">, expectedFolderIds?: readonly string[]) {
    // Only the lookup and validation are safe to retry. Never wrap the send or update call here.
    try {
      const id = native(ref);
      const metadata = await this.get(id, "metadata");
      if (!metadata.labelIds?.includes("DRAFT") || metadata.labelIds.includes("SENT")) invalid("Select an existing draft.");
      this.requireSourceFolders(metadata, expectedFolderIds);
      checkSize(metadata.sizeEstimate, maxMime);
      const draftId = await this.draftId(id, this.draftIndex);
      const source = (await this.api.drafts.get({ userId, id: draftId, format: "raw" })).data.message;
      if (source?.id !== id) throw new MailcpError("STALE_REFERENCE", "The Gmail draft changed.");
      const raw = identifier(source.raw);
      const data = Buffer.from(raw, "base64url");
      checkSize(data.length, maxMime);
      return { id, metadata, draftId, raw, parsed: await parseMime(data), threadId: source.threadId || metadata.threadId || undefined };
    } catch (error) { throw searchPageLimit(error) ?? upstreamError(error); }
  }

  async draftSnapshot(ref: Ref<"message">, _expectedSenderName?: string | null, content?: SendContent): Promise<DraftSnapshot> {
    const { id, metadata, draftId, raw, parsed, threadId } = await this.readDraft(ref);
    const addresses = (name: string) => mimeAddresses(parsed, name);
    const singleSender = (name: "from" | "sender") => {
      const headers = parsed.headers.filter(header => header.key === name);
      if (!headers.length) return undefined;
      const values = parseAddresses(headers[0].value);
      if (headers.length !== 1 || values.length !== 1) {
        throw new MailcpError("PERMISSION_DENIED", "The draft must have a single authorized sender.");
      }
      return values[0];
    };
    if (parsed.headers.some(header => header.key.startsWith("resent-"))) invalid("Resent headers require a new delivery envelope.");
    const senderHeader = content?.from ? undefined : singleSender("sender");
    if (senderHeader) senderAddress(this.ctx.account, senderHeader);
    const { body, htmlMarkup } = draftBodyReview(parsed, { override: content?.body, raw: !content?.body });
    const message = {
      ...this.mapMessage(metadata), subject: parsed.subject ?? "", from: content?.from ?? singleSender("from"),
      to: addresses("to"), cc: addresses("cc"), bcc: addresses("bcc"), reply_to: addresses("reply-to"),
      ...content, body,
      attachments: mapMimeFiles(parsed, (item, index) => ({
        id: this.id("attachment", id, String(index)), message_id: this.id("message", id),
        name: item.filename || "attachment", mime_type: item.mimeType, inline: item.disposition === "inline",
      })),
    };
    recipientCheck(message);
    requireRecipients(this.ctx.account, this.ctx.sendAllowlist, message);
    const revision = this.ctx.refs.hash("gmail-draft", [draftId, threadId, raw]);
    return { message, revision, htmlMarkup, calendarText: draftCalendarText(parsed), senderHeader, send: async beforeSend => {
      const outgoing = content ? (await storedEditMime(message, parsed, content, "delivery")).toString("base64url") : raw;
      await beforeSend?.();
      const sent = (await this.api.messages.send({ userId, requestBody: { raw: outgoing, threadId } })).data;
      return { ...this.changed("message", sent.id || undefined, id), accepted: true, retainsSource: true,
        warnings: [{ code: "DRAFT_RETAINED", message: "The Gmail draft remains in the mailbox." }] };
    } };
  }

  private async replaceDraft(ref: Ref<"message">, change: Draft, expectedFolderIds?: readonly string[], revision?: string) {
    const { id, draftId, metadata, parsed, threadId } = await this.readDraft(ref, expectedFolderIds);
    const current = this.mapMessage(metadata);
    const bytes = await storedEditMime(current, parsed, change, "draft", revision);
    const result = (await this.api.drafts.update({ userId, id: draftId, requestBody: { message: { raw: bytes.toString("base64url"), threadId } } })).data;
    const updated = result.message?.id;
    return this.changed("message", updated || undefined, id);
  }

  private async received(ref: Ref<"message">, check: CheckReplacement) {
    const id = native(ref);
    const source = await this.get(id, "metadata");
    const labels = source.labelIds;
    if (source.id !== id || !labels || labels.some(label => ["SENT", "DRAFT", "TRASH"].includes(label))) {
      invalid("Select a received Gmail message outside Sent, Drafts and Trash.");
    }
    checkSize(source.sizeEstimate, maxMime);
    const message = this.mapMessage(source);
    await check(this, message, this.id("folder", "TRASH"));
    return { id, labels, message };
  }

  async previewEdit(op: Extract<MailMutation, { action: "message_update" }>, html?: string) {
    if (html === undefined) {
      if (op.checkReplacement) await this.received(op.message, op.checkReplacement);
      return;
    }
    const { parsed } = op.checkReplacement ? await this.receivedSource(op.message, op.checkReplacement)
      : await this.readDraft(op.message, op.expectedFolderIds);
    return reviewEditImages(parsed, html);
  }

  private async receivedSource(ref: Ref<"message">, check: CheckReplacement) {
    const { id, labels, message } = await this.received(ref, check);
    const sameLabels = (other?: string[] | null) => other?.length === labels.length && labels.every(label => other.includes(label));
    const source = await this.rawMessage(ref, maxMime);
    if (source.labelIds && !sameLabels(source.labelIds)) throw new MailcpError("STALE_REFERENCE", "The source labels changed.");
    const parsed = await parseMime(source.data);
    return { id, labels, message, sameLabels, parsed };
  }

  private async prepareReplacement(ref: Ref<"message">, change: Draft, check: CheckReplacement, revision?: string) {
    const { id, labels, message, sameLabels, parsed } = await this.receivedSource(ref, check);
    const bytes = await storedEditMime(message, parsed, change, "received", revision);
    const requestBody = { labelIds: labels, raw: bytes.toString("base64url") };
    const current = await this.received(ref, check);
    if (!sameLabels(current.labels)) throw new MailcpError("STALE_REFERENCE", "The source labels changed.");
    return { id, requestBody, sameLabels };
  }

  private async replaceReceived(ref: Ref<"message">, change: Draft, check: CheckReplacement, revision?: string) {
    const { id, requestBody, sameLabels } = await this.prepareReplacement(ref, change, check, revision).catch(preparationFailure);
    const { data } = await this.api.messages.insert({ userId, internalDateSource: "dateHeader", requestBody });
    const next = data.id;
    if (!next || next === id) throw new PartialMutation("The replacement is unconfirmed. The original was not moved.",
      { previous_id: this.id("message", id), resulting_ref: "unresolved", retainsSource: true });
    const result = this.changed("message", next, id);
    // Never retry the insert if verification or moving the original fails.
    try {
      const stored = await this.get(next, "metadata");
      if (stored.id !== next || !sameLabels(stored.labelIds)) throw new Error("The replacement labels differ.");
      const current = await this.received(ref, check);
      if (!sameLabels(current.labels)) throw new Error("The original labels changed.");
      const moved = (await this.api.messages.trash({ userId, id })).data;
      if (moved.id !== id || !moved.labelIds?.includes("TRASH")) throw new Error("Trash was not confirmed.");
    } catch {
      throw new PartialMutation("Gmail created the replacement. Check both messages before continuing.", result);
    }
    return result;
  }

  private changed(kind: "message" | "folder" | "tag", id?: string, previous?: string) {
    return {
      id: id ? this.id(kind, id) : undefined, previous_id: previous ? this.id(kind, previous) : undefined,
      resulting_ref: id ? "resolved" as const : "unresolved" as const,
    };
  }

  private async trashMessage(id: string, labels: string[]) {
    if (labels.includes("DRAFT")) unsupported("A Gmail draft cannot be safely moved to trash.");
    if (!labels.includes("TRASH")) await this.api.messages.trash({ userId, id });
    return this.changed("message", id, id);
  }

  private requireSourceFolders(message: GMessage, expected?: readonly string[]) {
    if (!expected) return;
    const folders = this.messageFolders(message.labelIds ?? []);
    if (folders.length !== expected.length || folders.some(id => !expected.includes(id))) {
      throw new MailcpError("STALE_REFERENCE", "The source labels changed before the operation.");
    }
  }

  private async createMessage(mode: "draft" | "send" | "insert", draft: Draft, beforeSend?: BeforeSend,
    options: { destination?: Destination; isRead?: boolean; checkAppendFolder?: CheckAppendFolder; threadId?: string; source?: Message } = {}) {
    const { destination, isRead, threadId, source } = options;
    if (mode === "send") {
      recipientCheck(draft);
      requireRecipients(this.ctx.account, this.ctx.sendAllowlist, draft);
    }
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
      await beforeSend?.();
      const sent = (await this.api.messages.send({ userId, requestBody: { raw, threadId } })).data;
      return { ...this.changed("message", sent.id || undefined), accepted: true };
    }
    const label = gmailInsertLabel(destination);
    if (!["INBOX", "SPAM", "TRASH", "@archive"].includes(label)) await this.customLabel(label).catch(preparationFailure);
    await options.checkAppendFolder?.(this, this.id("folder", label)).catch(preparationFailure);
    const labelIds = [...(label !== "@archive" ? [label] : []), ...(isRead ? [] : ["UNREAD"])];
    const inserted = (await this.api.messages.insert({ userId, requestBody: { raw, labelIds } })).data;
    return this.changed("message", inserted.id || undefined);
  }

  async removeMovedMessage(ref: Ref<"message">, beforeRemove?: BeforeRemoveMessage) {
    if (beforeRemove) await beforeRemove();
    await this.api.messages.delete({ userId, id: native(ref) });
  }

  async appendMessage(folder: Ref<"folder">, message: MailImport, beforeAppend?: BeforeAppendMessage) {
    const label = native(folder);
    if (label === "@all") unsupported("Gmail All mail is a view.");
    const labelIds = label === "DRAFT" ? [label] : [...new Set([
      ...(label === "@archive" ? [] : [label]), ...(message.is_read === false ? ["UNREAD"] : []),
      ...(message.is_starred || message.is_flagged ? ["STARRED"] : []),
    ])];
    const raw = Buffer.from(message.data).toString("base64url");
    const name = special.has(label) ? undefined : await this.customLabel(label);
    if (beforeAppend) await beforeAppend(name === undefined ? undefined : this.folderModel({ id: label, name, type: "user" }, []));
    const { data } = await this.api.messages.insert({ userId, internalDateSource: "dateHeader",
      requestBody: { raw, labelIds } });
    if (typeof data.id !== "string" || !data.id) throw new MailcpError("UNKNOWN_OUTCOME", "Gmail did not confirm the imported message.");
    const confirmedLabels = data.labelIds;
    if (Array.isArray(confirmedLabels) && confirmedLabels.every(value => typeof value === "string")
      && nativeCapability(this.ctx.account, "mail.read") === "unsupported"
      && gmailFolderContains(label, value => confirmedLabels.includes(value))) {
      return { ...this.changed("message", data.id), accepted: true as const };
    }
    return this.changed("message", data.id);
  }

  async verifyMoveCopy(ref: Ref<"message">, folder: Ref<"folder">) {
    const id = native(ref);
    const label = native(folder);
    if (label === "@all") return false;
    const message = await this.get(id, "metadata");
    const labels = message.labelIds ?? [];
    return message.id === id && gmailFolderContains(label, value => labels.includes(value));
  }

  private async customLabel(id: string) {
    const label = (await this.api.labels.get({ userId, id })).data;
    return customLabelName(label);
  }

  async checkDirectoryChanges(operations: readonly DirectoryChange[]) {
    // Apply earlier renames to a private copy. Permission checks still use the live catalog.
    const catalog = (await this.labels(true)).map(label => ({ ...label }));
    const labels = new Map(catalog.map(label => [label.id, label]));
    const name = (ref: Ref<"folder"> | Ref<"tag">) => customLabelName(labels.get(native(ref)) ?? missing());
    let occupied: Set<string> | undefined;
    for (const op of operations) {
      if (op.action === "folder_create" || op.action === "tag_create") {
        const prefix = op.action === "folder_create" && op.parent ? name(op.parent) + "/" : "";
        const path = prefix + op.name;
        occupied ??= new Set(catalog.flatMap(label => label.name ? [label.name] : []));
        if (occupied.has(path)) throw new MailcpError("CONFLICT", "A destination label already exists.");
        occupied.add(path);
        continue;
      }
      const current = name(op.action === "tag_update" ? op.tag : op.folder);
      const path = op.action === "tag_update" ? op.name : op.action === "folder_update"
        ? renamedFolderPath(current, op.name) : renamedFolderPath(current, undefined, op.parent && name(op.parent));
      if (path === undefined || path === current) continue;
      for (const label of renameTargets(catalog, current, path)) {
        label.name = path + label.name!.slice(current.length);
      }
    }
  }

  async checkTagDeletion(ref: Ref<"tag">) {
    await this.requireEmptyFolder(native(ref));
  }

  async checkFolderDeletion(ref: Ref<"folder">, recursive: boolean) {
    await this.emptyLabelTree(native(ref), recursive);
  }

  private async emptyLabelTree(id: string, recursive: boolean) {
    const labels = await this.labels(true);
    const root = labels.find(item => item.id === id);
    if (!root) missing();
    const rootName = customLabelName(root);
    const children = labels.filter(item => item.id && item.name?.startsWith(`${rootName}/`))
      .sort((a, b) => b.name!.length - a.name!.length);
    if (!recursive && children.length) invalid("The folder is not empty.");
    if (children.length > 20) unsupported("This label tree exceeds the safe deletion limit.");
    const tree = [...children, root];
    // Check the entire tree before the first mutation. Never hand off halfway through a tree.
    this.labelBudget?.require(0, tree.length * 2);
    for (const label of tree) await this.requireEmptyFolder(label.id!, label.name!);
    return tree.map(label => label.id!);
  }

  private async renameTree(id: string, oldPath: string, path: string, expectedName?: string, color?: GLabel["color"]) {
    const oldName = oldPath.slice(oldPath.lastIndexOf("/") + 1).normalize("NFC");
    if (expectedName !== undefined && oldName !== expectedName) {
      throw new MailcpError("STALE_REFERENCE", "The label name changed before the update.");
    }
    if (path === oldPath) {
      if (color) await this.api.labels.patch({ userId, id, requestBody: { color } });
      return;
    }
    const labels = await this.labels(true);
    if (!labels.some(label => label.id === id && label.name === oldPath && label.type === "user")) {
      throw new MailcpError("STALE_REFERENCE", "The label changed before the update.");
    }
    const tree = renameTargets(labels, oldPath, path);
    this.labelBudget?.require(0, tree.length);
    for (let index = 0; index < tree.length; index++) {
      const item = tree[index];
      const requestBody = { name: path + item.name!.slice(oldPath.length), color: item.id === id ? color : undefined };
      try { await this.api.labels.patch({ userId, id: item.id!, requestBody }); }
      catch (error) {
        if (!index) throw error;
        throw new MailcpError("PARTIAL_FAILURE", "Only part of the label tree was renamed. Read the tree before continuing.");
      }
    }
    this.labelCache = undefined;
  }

  async checkLabelChanges(change: ClassificationChange) {
    const allowed = new Set((await this.labels()).flatMap(item => item.type === "user" && item.id ? [item.id] : []));
    requireClassification(change, allowed);
    return allowed;
  }

  private async updateMessage(op: Extract<MailMutation, { action: "message_update" }>) {
    const id = native(op.message);
    if (op.draft && op.checkReplacement) return this.replaceReceived(op.message, op.draft, op.checkReplacement, op.expectedEditRevision);
    if (op.draft) return this.replaceDraft(op.message, op.draft, op.expectedFolderIds, op.expectedEditRevision);
    const { add, remove } = this.flagLabels(op.flags);
    if (op.categories) requireGmailCategories(op.categories);
    const tagIds = op.labels ? await this.checkLabelChanges(op.labels) : new Set<string>();
    const current = op.expectedFolderIds || op.labels?.replace || op.categories?.replace ? await this.get(id, "metadata") : undefined;
    if (current) this.requireSourceFolders(current, op.expectedFolderIds);
    for (const [change, allowed] of [[op.labels, tagIds], [op.categories, categoryIds]] as const) {
      if (!change) continue;
      const wanted = new Set((change.replace ?? change.add ?? []).map(native));
      const drop = change.replace !== undefined
        ? (current?.labelIds ?? []).filter(name => allowed.has(name) && !wanted.has(name))
        : (change.remove ?? []).map(native);
      for (const name of wanted) add.add(name);
      for (const name of drop) remove.add(name);
    }
    if ([...add].some(name => remove.has(name))) invalid("A classification cannot be added and removed together.");
    if (add.size || remove.size) await this.api.messages.modify({ userId, id, requestBody: { addLabelIds: [...add], removeLabelIds: [...remove] } });
    return this.changed("message", id, id);
  }

  private flagLabels(flags?: MailFlags) {
    requireMessageChanges("gmail", flags);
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

  async write(op: MailMutation, beforeSend?: BeforeSend): Promise<MutationResult> {
    switch (op.action) {
      case "message_create": return this.createMessage(op.mode, op.draft, beforeSend, op);
      case "message_update": return this.updateMessage(op);
      case "message_send": return (await this.draftSnapshot(op.message, undefined, op.content)).send(beforeSend);
      case "message_reply":
      case "message_forward": {
        const source = await relatedSource(op, this, () => this.message(op.message, { format: "text" }));
        const reply = op.action === "message_reply";
        if (reply) requireReplyHeader(source);
        const thread = reply && source.thread_id ? native(this.ctx.refs.parse(source.thread_id, "thread")) : undefined;
        const draft = quoteMessage(relatedDraft(source, op.draft, reply, op.replyAll === true, this.ctx.account.address), source, reply);
        return this.createMessage(op.mode, draft, beforeSend, { threadId: thread, source: reply ? source : undefined });
      }
      case "message_copy": return unsupported("A Gmail label does not create an independent copy.");
      case "message_move": {
        const id = native(op.message);
        const { target, trash, from, implicit } = op.gmailLabels ?? gmailMoveLabels(op.destination, op.sources);
        const current = await this.get(id, "metadata");
        const labels = current.labelIds ?? [];
        this.requireSourceFolders(current, op.expectedFolderIds);
        const hasLabel = (value: string) => labels.includes(value);
        requireGmailMoveSource(trash, from, hasLabel);
        if (trash) return this.trashMessage(id, labels);
        const removed = from.filter(value => value !== "@archive" && value !== target);
        for (const label of implicit) {
          if (hasLabel(label) && !removed.includes(label)) removed.push(label);
        }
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
        const current = await this.get(id, "metadata");
        const labels = current.labelIds ?? [];
        this.requireSourceFolders(current, op.expectedFolderIds);
        if (op.action === "message_delete") {
          return this.trashMessage(id, labels);
        }
        if (!labels.includes("TRASH")) invalid("The message is not in trash.");
        if (op.action === "trash_purge") {
          await this.removeMovedMessage(op.message);
          return { previous_id: this.id("message", id), resulting_ref: "removed" as const };
        }
        requireGmailRestore(op.destination);
        await this.api.messages.untrash({ userId, id });
        return this.changed("message", id, id);
      }
      case "folder_create": {
        const prefix = op.parent ? `${await this.customLabel(native(op.parent))}/` : "";
        const value = (await this.api.labels.create({ userId, requestBody: { name: prefix + gmailFolderName(op.name) } })).data;
        return this.changed("folder", value.id || undefined);
      }
      case "folder_update":
      case "folder_move": {
        const id = native(op.folder);
        const name = await this.customLabel(id);
        const path = op.action === "folder_update" ? renamedFolderPath(name, op.name)
          : renamedFolderPath(name, undefined, op.parent && await this.customLabel(native(op.parent)));
        await this.renameTree(id, name, path, op.action === "folder_update" ? op.expectedName : undefined);
        return this.changed("folder", id, id);
      }
      case "folder_copy": return unsupported("Gmail cannot copy a folder as independent messages.");
      case "folder_delete": {
        const id = native(op.folder);
        const tree = await this.emptyLabelTree(id, op.recursive).catch(error => {
          throw searchPageLimit(error) ?? upstreamError(error);
        });
        for (const [index, label] of tree.entries()) {
          try { await this.api.labels.delete({ userId, id: label }); }
          catch (error) {
            if (!index) throw error;
            throw new MailcpError("PARTIAL_FAILURE", "Only part of the label tree was deleted. Read the tree before continuing.");
          }
        }
        this.labelCache = undefined;
        return { previous_id: this.id("folder", id), resulting_ref: "removed" as const };
      }
      case "tag_create":
      case "tag_update": {
        if (op.action === "tag_create") requireTagType("gmail", op.type);
        const color = op.color ? { backgroundColor: op.color, textColor: "#000000" } : undefined;
        const requestBody = { name: op.name, color };
        if (op.action === "tag_create") {
          const result = (await this.api.labels.create({ userId, requestBody })).data;
          return this.changed("tag", result.id || undefined);
        }
        const id = native(op.tag);
        const name = await this.customLabel(id);
        if (op.name !== undefined) {
          await this.renameTree(id, name, op.name, op.expectedName, color);
        } else if (color) await this.api.labels.patch({ userId, id, requestBody: { color } });
        return this.changed("tag", id, id);
      }
      case "tag_delete": {
        const id = native(op.tag);
        await this.requireEmptyFolder(id);
        await this.api.labels.delete({ userId, id });
        return { previous_id: this.id("tag", id), resulting_ref: "removed" as const };
      }
    }
  }

  private async requireEmptyFolder(id: string, expectedPath?: string) {
    const { data } = await this.api.labels.get({ userId, id });
    customLabelName(data);
    if (data.id !== id || expectedPath !== undefined && data.name !== expectedPath) {
      throw new MailcpError("STALE_REFERENCE", "The label changed before deletion.");
    }
    if (data.messagesTotal !== 0) invalid("Empty the folder before deleting it.");
  }
}
