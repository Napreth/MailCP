import { senderAddress } from "../domain/account.ts";
import type { Address, Attachment, Folder, FolderRole, Message, Tag } from "../domain/model.ts";
import type { Ref } from "../domain/references.ts";
import type { SharedFolderRole } from "../domain/scopes.ts";
import {
  type BeforeRemoveMessage, type BeforeSend, type Binary, type CheckAttachmentSources, type Destination, type Draft, type DraftAttachmentSource, type DraftSnapshot,
  type FolderCopy, type FolderDirectory, type FolderQuery, type ForwardSnapshot, type MailFlags, type MailMutation, type MailProvider, type MailQuery, type MailRead,
  type MutationResult, PartialMutation, type ProviderContext, type SendContent, type TagQuery, native, readConversationSource, relatedSource,
} from "../domain/provider.ts";
import { MailcpError, invalid, missing, unsupported, unsupportedFilter, upstreamError } from "../domain/errors.ts";
import { approvalHtml, checkSize, cleanHtml, fileIdentity, presentBody, quoteMessage, recipientCheck, relatedDraft, reviewBody, reviewForwardHtml } from "./mime.ts";
import { requireRecipients } from "../domain/recipient-policy.ts";
import type { OutlookDirectory, OutlookMailbox } from "../storage/outlook.ts";
import { freeWorkflowSubrequests } from "../env.ts";
import { Graph, type GraphPage, graphBatchSize, quote, segment } from "./graph.ts";
import { requireMessageChanges, requireMessageQuery, requireTagType } from "./capabilities.ts";
import { outlookRoleAlias, outlookRoleEntries as roleEntries } from "./folder-roles.ts";

const folders = "/me/mailFolders";
const messages = "/me/messages";
const categoryPath = "/me/outlook/masterCategories";
const maxVerifiedFolderTree = 500;
// Leave room for authorization, cooldown queries, OAuth renewal and saving the job result.
const graphRequestBudget = freeWorkflowSubrequests - 18;
export const maxOutlookAttachments = 2_500_000;
export const maxOutlookForwardBody = 4_000_000;
const messageFields = [
  "id", "parentFolderId", "subject", "from", "toRecipients", "ccRecipients", "bccRecipients", "replyTo",
  "receivedDateTime", "sentDateTime", "lastModifiedDateTime", "isRead", "flag", "isDraft", "hasAttachments",
  "importance", "conversationId", "internetMessageId", "bodyPreview", "categories",
].join(",");
const attachmentFields = "id,name,contentType,size,isInline";

function folderAlias(role: FolderRole) {
  return outlookRoleAlias(role) ?? unsupported("This Outlook folder role is unavailable.");
}

function physicalId(id: string) {
  if (id.startsWith("@")) unsupported("Select a physical destination folder.");
  return id;
}

export function requireOutlookPhysicalFolder(destination: Destination) {
  physicalId(typeof destination === "string" ? folderAlias(destination) : native(destination));
}

function requireRestoreFolder(id: string, trash: string) {
  if (id === trash) invalid("Specify a destination outside the deleted-items folder.");
}

export function requireCategoryUpdate(tag: Ref<"tag">, update: { name?: string; color?: string }) {
  if (update.name !== undefined && update.name !== native(tag)) unsupported("Graph category names are immutable.");
  if (update.color === undefined) invalid("Specify a category color.");
}

interface GraphFolder {
  id: string; parentFolderId?: string; displayName: string; childFolderCount?: number;
  totalItemCount?: number; unreadItemCount?: number; isHidden?: boolean;
}
interface FolderCopyEntry { id: string; parentId?: string; name: string; hidden?: boolean; messageIds: readonly string[] }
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
  private root?: string;
  private readonly roleIds = new Map<FolderRole, string>();
  private readonly mailbox?: OutlookMailbox;
  private readonly remainingDraftRequests?: () => number;
  private folderDirectory?: Promise<OutlookDirectory>;

  constructor(ctx: ProviderContext, api: Graph, mailbox?: OutlookMailbox, remainingDraftRequests?: () => number) {
    this.ctx = ctx;
    this.api = api;
    this.mailbox = mailbox;
    this.remainingDraftRequests = remainingDraftRequests;
  }

  private id(kind: "message" | "folder" | "tag" | "attachment" | "thread", ...values: string[]) {
    return this.ctx.refs.id(this.ctx.account.id, kind, ...values);
  }

  private folderPath(id: string) { return `${folders}/${segment(id)}`; }
  private messagePath(id: string, expectedFolders?: readonly string[]) {
    // An immutable message ID survives a move. Keep the checked folder in the mutation URL.
    if (!expectedFolders) return `${messages}/${segment(id)}`;
    if (expectedFolders.length !== 1) throw new MailcpError("STALE_REFERENCE", "The Outlook source folder is unavailable.");
    const folder = this.ctx.refs.parse(expectedFolders[0], "folder");
    if (folder.account !== this.ctx.account.id) invalid("The Outlook source folder belongs to another mailbox.");
    return `${this.folderPath(native(folder))}/messages/${segment(id)}`;
  }

  private checkSourceFolder(expected: readonly string[] | undefined, current: string | undefined) {
    if (expected && (!current || expected[0] !== current)) {
      throw new MailcpError("STALE_REFERENCE", "The Outlook source folder changed before the operation.");
    }
  }

  private async rootId() {
    this.root ??= (await this.api.data<GraphFolder>("get", this.folderPath("msgfolderroot"), { $select: "id" })).id;
    if (!this.root) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Outlook did not identify the mailbox root.");
    return this.root;
  }

  private async loadDirectory(): Promise<OutlookDirectory> {
    const directory: OutlookDirectory = { root: await this.rootId(), roles: [] };
    const concurrency = 3;
    for (let offset = 0; offset < roleEntries.length; offset += concurrency) {
      const group = await Promise.allSettled(roleEntries.slice(offset, offset + concurrency)
        .map(async ([role]): Promise<[string, FolderRole]> => [await this.resolve(role), role]));
      for (const entry of group) {
        if (entry.status === "fulfilled") directory.roles.push(entry.value);
        else if (!(entry.reason instanceof MailcpError) || entry.reason.code !== "NOT_FOUND") directory.incomplete = true;
      }
    }
    return directory;
  }

  private directoryForDisplay() {
    const load = () => this.loadDirectory();
    return this.folderDirectory ??= (this.mailbox ? this.mailbox.directory(load) : load()).catch((): OutlookDirectory => ({
      root: this.root, roles: [...this.roleIds].map(([role, id]) => [id, role]), incomplete: true,
    }));
  }

  private async resolve(destination: Destination): Promise<string> {
    if (typeof destination !== "string") return native(destination);
    const alias = folderAlias(destination);
    if (alias.startsWith("@")) return alias;
    const cached = this.roleIds.get(destination);
    if (cached) return cached;
    const { id } = await this.api.data<GraphFolder>("get", this.folderPath(alias), { $select: "id" });
    if (!id) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Outlook did not identify the requested folder.");
    this.roleIds.set(destination, id);
    return id;
  }

  private async physicalDestination(destination: Destination) {
    return physicalId(await this.resolve(destination));
  }

  private mapFolder(value: GraphFolder, system: Map<string, FolderRole>, root?: string): Folder {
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
    const { roles, root } = await this.directoryForDisplay();
    const system = new Map(roles);
    if (typeof ref === "string") system.set(id, ref);
    return this.mapFolder(value, system, root);
  }

  async folderIdsForRoles(roles: readonly SharedFolderRole[]) {
    const missing = [...new Set(roles)].filter(role => !this.roleIds.has(role));
    if (missing.length > 1) {
      const results = await this.api.batchGet<GraphFolder>(missing.map(role => this.folderPath(folderAlias(role)) + "?$select=id"));
      results.forEach((folder, index) => {
        if (folder === undefined) return; // A missing role leaves this rule unresolved.
        if (!folder.id) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Outlook did not identify the requested folder.");
        this.roleIds.set(missing[index], folder.id);
      });
    } else if (missing.length) {
      try { await this.resolve(missing[0]); }
      catch (error) {
        if (!(error instanceof MailcpError) || error.code !== "NOT_FOUND") throw error;
      }
    }
    return roles.flatMap(role => {
      const id = this.roleIds.get(role);
      return id ? [this.id("folder", id)] : [];
    });
  }

  async folderIdForRole(role: FolderRole) {
    return this.id("folder", await this.resolve(role));
  }

  async checkRestoreDestination(folder: Destination) {
    const id = await this.physicalDestination(folder);
    requireRestoreFolder(id, await this.resolve("trash"));
    return this.id("folder", id);
  }

  private async folderDetails(requested: string[], fields: string, allowPartial = false) {
    const details = new Map<string, GraphFolder>();
    for (let offset = 0; offset < requested.length; offset += graphBatchSize) {
      const ids = requested.slice(offset, offset + graphBatchSize);
      const locations = ids.map(id => this.folderPath(id));
      let found: (GraphFolder | undefined)[];
      if (locations.length === 1 && !allowPartial) {
        try { found = [await this.api.data<GraphFolder>("get", locations[0], { $select: fields })]; }
        catch (error) {
          if (!(error instanceof MailcpError) || error.code !== "NOT_FOUND") throw error;
          found = [];
        }
      } else {
        found = await this.api.batchGet<GraphFolder>(locations.map(path => `${path}?$select=${fields}`), { allowPartial });
      }
      found.forEach((folder, index) => {
        if (typeof folder?.displayName === "string") details.set(ids[index], folder);
      });
    }
    return details;
  }

  folderNames(refs: readonly Ref<"folder">[]) {
    return this.loadFolderNames(refs, false);
  }

  private async loadFolderNames(refs: readonly Ref<"folder">[], allowPartial: boolean) {
    const details = await this.folderDetails(refs.map(native), "displayName", allowPartial);
    return new Map([...details].map(([id, folder]) => [this.id("folder", id), folder.displayName]));
  }

  async folderPaths(refs: readonly Ref<"folder">[]) {
    const requested = [...new Set(refs.map(native))];
    const paths = new Map<string, string>();
    const tree = new Map<string, GraphFolder>();
    if (!requested.length || this.api.requestCount >= graphRequestBudget) return paths;
    const root = await this.rootId();
    const visited = new Set<string>([root]);
    let pending = requested.filter(id => !visited.has(id));
    // Share ancestors across the whole page. Charge Graph batches, including prior mailboxes.
    let remaining = graphRequestBudget - (this.api.requestCount ?? 0);
    while (pending.length && remaining > 0) {
      const ids = pending.slice(0, remaining * graphBatchSize);
      remaining -= Math.ceil(ids.length / graphBatchSize);
      for (const id of ids) visited.add(id);
      const level = await this.folderDetails(ids, "displayName,parentFolderId");
      for (const [id, folder] of level) tree.set(id, folder);
      pending = [...new Set([...level.values()].flatMap(({ parentFolderId: id }) =>
        id && !visited.has(id) ? [id] : []))];
    }
    for (const id of requested) {
      const parts: string[] = [];
      const seen = new Set<string>();
      let current: string | undefined = id;
      while (current && current !== root && !seen.has(current)) {
        seen.add(current);
        const folder = tree.get(current);
        if (!folder) break;
        parts.unshift(folder.displayName);
        current = folder.parentFolderId;
      }
      if (parts.length) {
        const path = parts.join("/");
        paths.set(this.id("folder", id), current && current !== root ? `…/${path} [${id}]` : path);
      }
    }
    return paths;
  }

  async listFolders(query: FolderQuery) {
    const parent = query.parent ? native(query.parent) : undefined;
    const initial = parent ? `${this.folderPath(parent)}/childFolders` : folders;
    const queue: string[] = query.cursor ? JSON.parse(query.cursor) : [initial];
    const path = queue.shift();
    if (!path) return { items: [] };
    let response: GraphPage<GraphFolder>;
    try {
      response = await this.api.data<GraphPage<GraphFolder>>("get", path, { $top: Math.min(query.limit, 25) });
    } catch (error) {
      // A descendant may disappear after its parent was listed. Never discard
      // the queued siblings or treat failure of the requested root as a partial read.
      const branch = path.split("?", 1)[0];
      const requestedParent = parent && branch.endsWith(`/mailFolders/${segment(parent)}/childFolders`);
      if (!query.recursive || !query.cursor || !branch.endsWith("/childFolders") || requestedParent
        || !(error instanceof MailcpError) || (error.code !== "NOT_FOUND" && error.code !== "PERMISSION_DENIED")) throw error;
      return { items: [], cursor: queue.length ? JSON.stringify(queue) : undefined,
        warnings: [{ code: error.code, message: "An Outlook subfolder could not be listed." }] };
    }
    const values = response.value ?? [];
    if (response["@odata.nextLink"]) queue.unshift(response["@odata.nextLink"]);
    if (query.recursive) {
      for (const item of values) if (item.childFolderCount) queue.push(`${this.folderPath(item.id)}/childFolders`);
    }
    if (queue.length > 75 || JSON.stringify(queue).length > 12_000) {
      throw new MailcpError("SEARCH_INCOMPLETE", "List a smaller folder subtree.");
    }
    const directory = values.length ? await this.directoryForDisplay() : undefined;
    const system = new Map(directory?.roles);
    const root = directory?.root ?? (path === folders ? values[0]?.parentFolderId : undefined);
    return {
      items: values.map(item => this.mapFolder(item, system, root)), cursor: queue.length ? JSON.stringify(queue) : undefined,
      warnings: directory?.incomplete ? [{ code: "FOLDER_ROLES_INCOMPLETE", message: "Some Outlook folder roles are unavailable." }] : undefined,
    };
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
    requireMessageQuery("outlook", query);
    const { filter } = query;
    const searchText = query.content ?? filter.query;
    const search = query.content
      ? JSON.stringify(`subject:"${query.content}" OR body:"${query.content}"`)
      : searchText ? JSON.stringify(searchText) : undefined;
    const folder = query.folder ? native(query.folder) : query.folderRole ? folderAlias(query.folderRole) : undefined;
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
    const related = query.related;
    const thread = query.thread ? native(query.thread) : related
      ? (await readConversationSource(() => this.api.data<GraphMessage>("get", this.messagePath(native(related)), { $select: "conversationId" }))).conversationId
      : undefined;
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

  async draftSenderNames(refs: readonly Ref<"message">[]) {
    const names = Array<string | null | undefined>(refs.length).fill(undefined);
    for (let offset = 0; offset < refs.length; offset += graphBatchSize) {
      const paths = refs.slice(offset, offset + graphBatchSize).map(ref => this.messagePath(native(ref)));
      try {
        const drafts = paths.length === 1
          ? [await this.api.data<GraphMessage>("get", paths[0], { $select: "from" })]
          : await this.api.batchGet<GraphMessage>(paths.map(path => `${path}?$select=from`), { allowPartial: true });
        drafts.forEach((draft, index) => {
          if (draft) names[offset + index] = address(draft.from)?.name ?? null;
        });
      } catch (error) {
        const { code } = upstreamError(error);
        if (code === "NOT_FOUND" || code === "PERMISSION_DENIED") continue;
        if (!offset) throw error;
        break;
      }
    }
    return names;
  }

  private async *snapshotFiles(path: string, attachments: Attachment[]) {
    checkSize(attachments.reduce((sum, item) => sum + (item.size ?? 0), 0), maxOutlookAttachments);
    // One Graph request per group plus the final changeKey check. A file without
    // contentBytes also needs a separate $value read.
    const batches = Math.ceil(attachments.length / graphBatchSize);
    this.mailbox?.requireReadBudget(batches + 1);
    for (let offset = 0; offset < attachments.length; offset += graphBatchSize) {
      const group = attachments.slice(offset, offset + graphBatchSize);
      const ids = group.map(item => this.ctx.refs.parse(item.id, "attachment").parts[1]);
      const paths = ids.map(id => `${path}/attachments/${segment(id)}`);
      const results = paths.length === 1
        ? [await this.api.data<GraphAttachment>("get", paths[0])]
        : await this.api.batchGet<GraphAttachment>(paths);
      const downloads = results.filter(file => file && typeof file.contentBytes !== "string").length;
      if (downloads) this.mailbox?.requireReadBudget(downloads + batches - offset / graphBatchSize);
      for (const [index, item] of group.entries()) {
        const file = results[index];
        if (!file || file.id !== undefined && file.id !== ids[index]) {
          throw new MailcpError("CONFLICT", "The Outlook attachments changed while reading them.");
        }
        yield { item, file, path: paths[index] };
      }
    }
  }

  private async draftFiles(path: string, attachments: Attachment[]) {
    const files = [];
    let bytes = 0;
    for await (const { item, file } of this.snapshotFiles(path, attachments)) {
      if (typeof file.contentBytes !== "string" || (file["@odata.type"] && file["@odata.type"] !== "#microsoft.graph.fileAttachment")) {
        unsupported("Outlook can only send a reviewed copy of drafts with file attachments.");
      }
      bytes += Buffer.byteLength(file.contentBytes, "base64");
      checkSize(bytes, maxOutlookAttachments);
      files.push({ "@odata.type": "#microsoft.graph.fileAttachment", name: item.name, contentType: item.mime_type,
        contentBytes: file.contentBytes, isInline: file.isInline, contentId: file.contentId });
    }
    return files;
  }

  async draftSnapshot(ref: Ref<"message">, expectedSenderName?: string | null, changes?: SendContent): Promise<DraftSnapshot> {
    const path = this.messagePath(native(ref));
    const draft = await this.api.data<GraphMessage>("get", path, { $select: `${messageFields},changeKey,body` }, undefined, {
      Prefer: 'IdType="ImmutableId", outlook.body-content-type="html"',
    });
    if (!draft.isDraft) invalid("Only a draft can be sent.");
    const revision = draft.changeKey;
    if (!revision) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Outlook did not return a draft version.");
    const message = { ...this.mapMessage(draft), ...changes };
    recipientCheck(message);
    requireRecipients(this.ctx.account, this.ctx.sendAllowlist, message);
    const draftSenderName = message.from?.name ?? null;
    const sender = changes?.from ?? senderAddress(this.ctx.account, message.from, expectedSenderName);
    const html = changes?.body ? changes.body.type === "html" : draft.body?.contentType?.toLowerCase() === "html";
    const content = changes?.body ? (html ? cleanHtml(changes.body.content) : changes.body.content) : draft.body?.content ?? "";
    message.body = { type: "text", content: reviewBody({ type: html ? "html" : "text", content }, { retainedImages: true }) };
    message.attachments = await this.attachments(ref);
    const files = await this.draftFiles(path, message.attachments);
    const current = await this.api.data<GraphMessage>("get", path, { $select: "changeKey,isDraft" });
    if (!current.isDraft || current.changeKey !== revision) {
      throw new MailcpError("CONFLICT", "The Outlook draft changed while reading its contents.");
    }
    const payload = { message: { subject: message.subject, from: writeAddress(sender), body: { contentType: html ? "html" : "text", content },
      toRecipients: message.to.map(writeAddress), ccRecipients: message.cc.map(writeAddress), bccRecipients: message.bcc?.map(writeAddress),
      replyTo: message.reply_to?.map(writeAddress), importance: message.importance, attachments: files.length ? files : undefined } };
    return { message, revision, htmlMarkup: html ? approvalHtml(content) : undefined, send: async beforeSend => {
      await this.api.data("post", "/me/sendMail", undefined, payload, undefined,
        beforeSend && (() => beforeSend(draftSenderName)));
      return { accepted: true, previous_id: message.id, resulting_ref: "unresolved", retainsSource: true,
        warnings: [{ code: "DRAFT_RETAINED", message: "The Outlook draft remains in the mailbox." }] };
    } };
  }

  async forwardSnapshot(ref: Ref<"message">): Promise<ForwardSnapshot> {
    const path = this.messagePath(native(ref));
    const source = await this.api.data<GraphMessage>("get", path, { $select: `${messageFields},changeKey,body` }, undefined, {
      Prefer: 'IdType="ImmutableId", outlook.body-content-type="html"',
    });
    const revision = source.changeKey;
    if (!revision) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Outlook did not return a source message version.");
    const message = this.mapMessage(source);
    const originalHtml = source.body?.contentType?.toLowerCase() === "html" ? source.body.content : undefined;
    const attachments = message.attachments = await this.attachments(ref);
    const files: Binary[] = [];
    let remaining = maxOutlookAttachments;
    for await (const { item, file, path: filePath } of this.snapshotFiles(path, attachments)) {
      const binary = await this.attachmentContent(filePath, file, remaining, item.inline && originalHtml !== undefined);
      remaining -= binary.data.byteLength;
      files.push(binary);
    }
    const current = await this.api.data<GraphMessage>("get", path, { $select: "changeKey" });
    if (current.changeKey !== revision) {
      throw new MailcpError("CONFLICT", "The Outlook source changed while reading its contents.");
    }
    if (source.body) message.body = originalHtml === undefined
      ? { type: "text", content: source.body.content ?? "" } : reviewForwardHtml(originalHtml, files);
    return { message, files, originalHtml };
  }

  async sendForwardSnapshot(ref: Ref<"message">, mimeBase64: string, beforeDispatch: BeforeSend): Promise<MutationResult> {
    checkSize(mimeBase64.length, maxOutlookForwardBody);
    await this.api.data("post", `${this.messagePath(native(ref))}/forward`, undefined, mimeBase64, { "Content-Type": "text/plain" }, beforeDispatch);
    return { accepted: true, resulting_ref: "unresolved" };
  }

  async raw(ref: Ref<"message">, maximum: number) {
    return { name: "message.eml", mimeType: "message/rfc822", data: await this.api.bytes(`${this.messagePath(native(ref))}/$value`, maximum) };
  }

  async removeMovedMessage(ref: Ref<"message">, beforeRemove: BeforeRemoveMessage) {
    await this.api.postAction(async () => {
      const source = await beforeRemove();
      return `${this.messagePath(native(ref), source.folder_ids)}/permanentDelete`;
    });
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

  async attachment(message: Ref<"message">, attachment: Ref<"attachment">, max: number, inline = false): Promise<Binary> {
    if (native(message) !== native(attachment)) missing();
    const path = `${this.messagePath(native(message))}/attachments/${segment(attachment.parts[1])}`;
    const item = await this.api.data<GraphAttachment>("get", path, inline ? undefined : { $select: attachmentFields });
    return this.attachmentContent(path, item, max, inline);
  }

  async draftAttachments(sources: readonly DraftAttachmentSource[], maximum: number, checkFolders?: CheckAttachmentSources) {
    let remaining = Math.min(maximum, maxOutlookAttachments);
    return this.readDraftFiles(sources, checkFolders, async (path, item) => {
      const file = await this.attachmentContent(path, item, remaining, false);
      remaining -= file.data.byteLength;
      return file;
    });
  }

  async previewDraftInputs(sources: readonly DraftAttachmentSource[], checkFolders?: CheckAttachmentSources) {
    return this.readDraftFiles(sources, checkFolders, async (path, item, source) =>
      fileIdentity(await this.attachmentContent(path, item, maxOutlookAttachments, false), source.keepData));
  }

  async reviewAttachments(sources: readonly DraftAttachmentSource[], includeSubject: boolean,
    allowed?: (ids: string[], directory: FolderDirectory) => Promise<ReadonlySet<string>>) {
    // Partial Graph responses are useful only in previews. A missing name is
    // unresolved for permission checks, never evidence that a folder is allowed.
    const directory: FolderDirectory = {
      folderIdsForRoles: roles => this.folderIdsForRoles(roles),
      folderNames: refs => this.loadFolderNames(refs, true),
    };
    const subjects = new Map<string, string>();
    const visible = async (files: readonly DraftAttachmentSource[], loadSubjects = false) => {
      if ((!allowed && !loadSubjects) || !files.length) return files;
      const ids = [...new Set(files.map(({ message }) => native(message)))];
      const parents = new Map<string, string>();
      const fields = loadSubjects ? "id,parentFolderId,subject" : "id,parentFolderId";
      for (let i = 0; i < ids.length; i += graphBatchSize) {
        const group = ids.slice(i, i + graphBatchSize);
        const rows = await this.api.batchGet<GraphMessage>(group.map(id => this.messagePath(id) + "?$select=" + fields), { allowPartial: true });
        rows.forEach((row, index) => {
          if (!row || row.id !== group[index]) return;
          if (row.parentFolderId) parents.set(row.id, this.id("folder", row.parentFolderId));
          if (loadSubjects) subjects.set(row.id, row.subject ?? "");
        });
      }
      const permitted = await allowed?.([...new Set(parents.values())], directory);
      return files.filter(({ message }) => {
        const id = native(message);
        const parent = parents.get(id);
        return (!loadSubjects || subjects.has(id)) && (!permitted || parent && permitted.has(parent));
      });
    };
    const readable = await visible(sources.filter(({ message, ref }) => native(message) === native(ref)), includeSubject);
    const names = new Map<DraftAttachmentSource, string>();
    for (let i = 0; i < readable.length; i += graphBatchSize) {
      const group = readable.slice(i, i + graphBatchSize);
      const paths = group.map(source => this.draftFilePath(source) + "?$select=id,name");
      const items = await this.api.batchGet<GraphAttachment>(paths, { allowPartial: true });
      items.forEach((item, index) => {
        if (item && item.id === group[index].ref.parts[1]) names.set(group[index], item.name ?? "attachment");
      });
    }
    // Re-read both membership and folder names after Graph has returned the files.
    const checked = new Set(await visible([...names.keys()]));
    return sources.map(source => checked.has(source)
      ? { subject: subjects.get(native(source.message)), name: names.get(source)! } : undefined);
  }

  async messageMemberships(refs: readonly Ref<"message">[], omitDenied = false) {
    const folders = [];
    for (let i = 0; i < refs.length; i += graphBatchSize) {
      const group = refs.slice(i, i + graphBatchSize).map(ref => native(ref));
      const messages = await this.api.batchGet<GraphMessage>(group.map(id => `${this.messagePath(id)}?$select=id,parentFolderId`), { omitDenied });
      for (const [index, id] of group.entries()) {
        const message = messages[index];
        if (!message) { folders.push(undefined); continue; }
        if (message.id !== id) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Graph returned a different message.");
        if (!message.parentFolderId) throw new MailcpError("PERMISSION_DENIED", "The source folder could not be verified.");
        folders.push({ folder_ids: [this.id("folder", message.parentFolderId)] });
      }
    }
    return folders;
  }

  private draftFilePath({ message, ref }: DraftAttachmentSource) {
    if (native(message) !== native(ref)) missing();
    return `${this.messagePath(native(message))}/attachments/${segment(ref.parts[1])}`;
  }

  private async readDraftFiles<T>(sources: readonly DraftAttachmentSource[], checkFolders: CheckAttachmentSources | undefined,
    read: (path: string, item: GraphAttachment, source: DraftAttachmentSource) => T | Promise<T>) {
    const paths = sources.map(source => this.draftFilePath(source));
    // Each source has exactly one parent. Verify every parent both before and after reading the files.
    const verify = async () => {
      if (!checkFolders) return;
      const messages = new Map(sources.map(({ message }) => [native(message), message]));
      const folders = await this.messageMemberships([...messages.values()]);
      await checkFolders(folders.map(item => item ?? missing()));
    };
    await verify();
    const files: T[] = [];
    for (let i = 0; i < paths.length; i += graphBatchSize) {
      const group = paths.slice(i, i + graphBatchSize);
      const items = await this.api.batchGet<GraphAttachment>(group);
      for (const [index, path] of group.entries()) {
        const item = items[index];
        if (!item || item.id !== sources[i + index].ref.parts[1]) missing();
        files.push(await read(path, item, sources[i + index]));
      }
    }
    await verify();
    return files;
  }

  private async attachmentContent(path: string, item: GraphAttachment, max: number, inline: boolean): Promise<Binary> {
    if (item["@odata.type"] === "#microsoft.graph.referenceAttachment") unsupported("Reference attachments remain in their original storage.");
    checkSize(item.size, max);
    const contentId = inline && item.isInline ? item.contentId : undefined;
    if (typeof item.contentBytes === "string") {
      checkSize(Buffer.byteLength(item.contentBytes, "base64"), max);
      return { name: item.name ?? "attachment", mimeType: item.contentType ?? "application/octet-stream",
        data: Buffer.from(item.contentBytes, "base64"), contentId };
    }
    return { name: item.name ?? "attachment", mimeType: item.contentType ?? "application/octet-stream",
      data: await this.api.bytes(`${path}/$value`, max), contentId };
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
    if (files) checkSize(files.reduce((bytes, item) => bytes + item.data.length, 0), maxOutlookAttachments);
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

  private async children(id: string, beforePage?: () => void) {
    let next: string | undefined = `${this.folderPath(id)}/childFolders`;
    const children: GraphFolder[] = [];
    for (let page = 0; next && page < 5; page++) {
      beforePage?.();
      const result: GraphPage<GraphFolder> = await this.api.data("get", next, {
        includeHiddenFolders: "true", $top: 100, $select: "id,displayName,parentFolderId,totalItemCount,childFolderCount,isHidden",
      });
      children.push(...result.value ?? []);
      next = result["@odata.nextLink"];
    }
    if (next) throw new MailcpError("SEARCH_INCOMPLETE", "Too many Outlook subfolders to verify this operation.");
    return children;
  }

  async checkFolderDeletion(ref: Ref<"folder">, recursive: boolean) {
    const id = await this.physicalDestination(ref);
    if (id === await this.rootId()) unsupported("The Outlook mailbox root cannot be deleted.");
    const current = await this.api.data<GraphFolder>("get", this.folderPath(id));
    const queue = [current];
    const seen = new Set<string>();
    for (let index = 0; index < queue.length; index++) {
      const folder = queue[index];
      if (folder.totalItemCount !== 0) throw new MailcpError("CONFLICT", "Empty the folder before deleting it.");
      if (seen.has(folder.id) || queue.length > maxVerifiedFolderTree) {
        throw new MailcpError("SEARCH_INCOMPLETE", "The Outlook folder tree could not be fully verified.");
      }
      seen.add(folder.id);
      if (folder.childFolderCount === 0) continue;
      const children = await this.children(folder.id);
      if (children.length && !recursive) unsupported("This folder has subfolders. Use recursive deletion.");
      queue.push(...children);
    }
  }

  async checkFolderMove(folder: Ref<"folder">, parent: Ref<"folder"> | undefined, parents: Map<string, string | null>) {
    // Change the simulated tree only after this move passes the complete ancestry check.
    const { id, destinationId } = await this.folderTransfer(folder, parent, undefined, parents);
    parents.set(id, destinationId);
  }

  private async folderTransfer(folder: Ref<"folder">, target?: Ref<"folder">, beforeRead?: () => void,
    parents?: Map<string, string | null>) {
    const id = await this.physicalDestination(folder);
    beforeRead?.();
    const root = await this.rootId();
    if (id === root) unsupported("The Outlook mailbox root cannot be moved or copied.");
    const destinationId = target ? await this.physicalDestination(target) : root;
    let parent = destinationId;
    for (let depth = 0; parent !== root && depth < 40; depth++) {
      if (parent === id) invalid("A folder cannot be copied or moved into itself.");
      const cached = parents?.get(parent);
      if (cached !== undefined) {
        parent = cached ?? root;
        continue;
      }
      beforeRead?.();
      const next = (await this.api.data<GraphFolder>("get", this.folderPath(parent))).parentFolderId ?? root;
      parents?.set(parent, next);
      parent = next;
    }
    if (parent !== root) unsupported("The folder path exceeds the safe traversal limit.");
    return { id, destinationId };
  }

  private async prepareFolderCopy(op: FolderCopy) {
    const checkBudget = (remaining = 1) => {
      if (this.api.requestCount + remaining > graphRequestBudget) {
        throw new MailcpError("SEARCH_INCOMPLETE", "The Outlook folder copy exceeds the request budget for one operation.");
      }
    };
    const scoped = Boolean(op.checkSource || op.checkCopyTargets);
    const { id, destinationId } = await this.folderTransfer(op.folder, op.parent, scoped ? checkBudget : undefined);
    const namedParent = await op.checkDestination?.(this, this.id("folder", destinationId));
    if (!scoped) return { id, destinationId };

    checkBudget();
    const source = await this.api.data<GraphFolder>("get", this.folderPath(id));
    const incomplete = () => new MailcpError("SEARCH_INCOMPLETE", "The Outlook source folder tree could not be fully verified.");
    if (source?.id !== id) throw incomplete();
    const queue: { folder: GraphFolder; parentId?: string }[] = [{ folder: source }];
    const seen = new Set<string>();
    for (const { folder } of queue) {
      if (!folder.id || seen.has(folder.id) || typeof folder.displayName !== "string" || queue.length > maxVerifiedFolderTree) throw incomplete();
      seen.add(folder.id);
      if (folder.childFolderCount === 0) continue;
      const children = await this.children(folder.id, checkBudget);
      if (children.length < (folder.childFolderCount ?? 0)
        || children.some(child => child.parentFolderId && child.parentFolderId !== folder.id)) throw incomplete();
      queue.push(...children.map(child => ({ folder: child, parentId: folder.id })));
    }
    const namedSources = await op.checkSource?.(this, queue.map(({ folder }) => ({ id: this.id("folder", folder.id), name: folder.displayName })));

    const plannedFolders = queue.map(({ folder, parentId }) => {
      const count = folder.totalItemCount;
      if (count === undefined || !Number.isSafeInteger(count) || count < 0) throw incomplete();
      return { id: folder.id, parentId, name: folder.displayName, hidden: folder.isHidden, count };
    });
    const occupied = plannedFolders.filter(({ count }) => count > 0);
    op.checkCopyTargets?.(occupied.map(folder => folder.name));
    const plannedWrites = plannedFolders.reduce((total, { count }) => total + 1 + Math.ceil(count / graphBatchSize), 0);
    let dispatchRequests = plannedWrites;
    if (op.recheckNames) {
      // The root creation checks the tree. Subsequent writes use the root, current source and parent.
      const firstCheckSize = (namedSources?.size ?? 0) + Number(Boolean(namedParent));
      dispatchRequests += Math.ceil(firstCheckSize / graphBatchSize);
      const common = namedParent || namedSources?.has(this.id("folder", id));
      for (const folder of plannedFolders) {
        const verifyName = common || namedSources?.has(this.id("folder", folder.id));
        if (folder.id !== id && verifyName) dispatchRequests++;
        // A new mail destination has no pre-authorized ID.
        if (verifyName || op.recheckNames.write) dispatchRequests += Math.ceil(folder.count / graphBatchSize);
      }
    }
    checkBudget(dispatchRequests + occupied.length);
    const snapshot: FolderCopyEntry[] = [];
    for (const { count, ...folder } of plannedFolders) {
      const messageIds = count > 0 ? await this.copySourceMessageIds(folder.id, count, () => checkBudget(dispatchRequests + 1)) : [];
      snapshot.push({ ...folder, messageIds });
    }
    return { id, destinationId, snapshot, dispatchRequests };
  }

  async checkFolderCopy(op: FolderCopy) {
    const { id, destinationId, snapshot } = await this.prepareFolderCopy(op);
    await this.folderCopyDispatchCheck(op, destinationId, snapshot?.map(entry => entry.id) ?? [id])?.();
  }

  private folderCopyDispatchCheck(op: FolderCopy, destinationId: string, sourceIds: readonly string[], copiedFolderId?: string) {
    const check = op.recheckNames;
    const copiedRef = copiedFolderId && this.id("folder", copiedFolderId);
    const checkDestination = copiedRef && op.checkDestination;
    if (!check && !checkDestination) return;
    const sourceRefs = check?.read ? sourceIds.map(id => this.id("folder", id)) : [];
    const destinations = [this.id("folder", destinationId)];
    if (copiedRef) destinations.push(copiedRef);
    return async () => {
      await check?.verify(this, sourceRefs, destinations);
      if (copiedRef && checkDestination && !check?.write) await checkDestination(this, copiedRef);
    };
  }

  private async copySourceMessageIds(folderId: string, count: number, beforePage: () => void) {
    // Default Graph message IDs change on move. The copy also addresses the original folder explicitly.
    let next: string | undefined = `${this.folderPath(folderId)}/messages`;
    const ids = new Set<string>();
    const changed = () => new MailcpError("CONFLICT", "The Outlook folder contents changed or contain items that cannot be copied as messages.");
    while (next) {
      beforePage();
      const page: GraphPage<Pick<GraphMessage, "id" | "parentFolderId">> = await this.api.listUsingDefaultIds(next, {
        $select: "id,parentFolderId", $top: Math.min(count, 100),
      });
      for (const item of page.value ?? []) {
        if (!item.id || item.parentFolderId !== folderId || ids.has(item.id)) throw changed();
        ids.add(item.id);
      }
      if (ids.size > count) throw changed();
      next = page["@odata.nextLink"];
    }
    if (ids.size !== count) throw changed();
    return [...ids];
  }

  private async copyFolderSnapshot(op: FolderCopy, snapshot: readonly FolderCopyEntry[], destinationId: string) {
    const copies = new Map<string, string>();
    const usedIds = new Set([destinationId, ...snapshot.map(entry => entry.id)]);
    const sourceId = snapshot[0].id;
    try {
      for (const entry of snapshot) {
        const parentId = entry.parentId ? copies.get(entry.parentId)! : destinationId;
        const sources = entry.id === sourceId ? [sourceId] : [sourceId, entry.id];
        const sourceTree = entry.id === sourceId && op.recheckNames?.read ? snapshot.map(folder => folder.id) : sources;
        const copy = await this.api.data<GraphFolder | undefined>("post", `${this.folderPath(parentId)}/childFolders`, undefined, {
          displayName: entry.name, isHidden: entry.hidden,
        }, undefined, this.folderCopyDispatchCheck(op, destinationId, sourceTree));
        if (!copy?.id || typeof copy.id !== "string" || usedIds.has(copy.id) || copy.parentFolderId && copy.parentFolderId !== parentId) {
          throw new MailcpError("UNKNOWN_OUTCOME", "Graph did not identify the newly created folder.");
        }
        copies.set(entry.id, copy.id);
        usedIds.add(copy.id);
        const path = `${this.folderPath(entry.id)}/messages`;
        const beforeCopy = this.folderCopyDispatchCheck(op, destinationId, sources, copy.id);
        for (let i = 0; i < entry.messageIds.length; i += graphBatchSize) {
          const paths = entry.messageIds.slice(i, i + graphBatchSize).map(id => `${path}/${segment(id)}/copy`);
          await this.api.copyMessages(paths, copy.id, beforeCopy);
        }
      }
    } catch (error) {
      const root = copies.get(sourceId);
      if (!root) throw error;
      throw new PartialMutation("The destination folder was created, but its contents were not fully copied.", {
        ...this.result("folder", root, sourceId), accepted: true,
      });
    }
    return { ...this.result("folder", copies.get(sourceId), sourceId), accepted: true };
  }

  private async update(op: Extract<MailMutation, { action: "message_update" }>) {
    const id = native(op.message);
    const path = this.messagePath(id, op.expectedFolderIds);
    requireMessageChanges("outlook", op.flags, op);
    if (op.draft) {
      if (op.checkReplacement || op.draft.raw) unsupported("Outlook can only update structured draft fields.");
      const current = await this.message(op.message, { format: "metadata" });
      this.checkSourceFolder(op.expectedFolderIds, current.folder_ids[0]);
      if (!current.is_draft) invalid("Only a draft's content can be edited.");
      const patch = this.encodeDraft(op.draft, true);
      const existing = op.draft.attachments ? await this.attachments(op.message) : [];
      const uploads = (patch.attachments ?? []).map(body => ({ path: `${path}/attachments`, body }));
      const deletes = existing.map(file => ({
        path: `${path}/attachments/${segment(this.ctx.refs.parse(file.id, "attachment").parts[1])}`,
      }));
      // Use the same ordered groups for preflight and dispatch. Keep originals until all uploads succeed.
      const changes: Array<() => Promise<void>> = [];
      for (const [method, steps] of [["POST", uploads], ["DELETE", deletes]] as const) {
        for (let i = 0; i < steps.length; i += graphBatchSize) {
          const group = steps.slice(i, i + graphBatchSize);
          changes.push(() => this.api.changeDraftAttachments(method, group));
        }
      }
      if (patch.attachments) {
        const requests = 1 + changes.length;
        this.mailbox?.requireWriteBudget(requests);
        if (this.remainingDraftRequests && requests > this.remainingDraftRequests()) {
          throw new MailcpError("SEARCH_INCOMPLETE", "The Outlook draft attachment replacement exceeds the request budget for one operation.");
        }
      }
      await this.api.data("patch", path, undefined, { ...patch, attachments: undefined });
      try {
        for (const change of changes) await change();
      } catch {
        throw new MailcpError("PARTIAL_FAILURE", "The draft changed. Read its attachments before continuing.");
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
    return {
      isRead: flags?.is_read, importance: flags?.importance,
      flag: flags?.is_flagged === undefined ? undefined : { flagStatus: flags.is_flagged ? "flagged" : "notFlagged" },
    };
  }

  async setFlags(refs: Ref<"message">[], flags: MailFlags) {
    if (refs.length > 20) invalid("A Graph batch supports at most 20 requests.");
    requireMessageChanges("outlook", flags);
    const ids = refs.map(native);
    const changes = await this.api.batchPatch(ids.map(id => this.messagePath(id)), this.flagPatch(flags));
    return ids.map((id, index) => changes[index] ?? this.result("message", id, id));
  }

  async write(op: MailMutation, beforeSend?: BeforeSend) {
    switch (op.action) {
      case "message_create": {
        if (op.mode === "insert") return unsupported("Outlook v1.0 does not support direct insertion.");
        if (op.draft.raw) {
          const content = op.draft.raw.toString("base64");
          checkSize(content.length, maxOutlookForwardBody);
          const headers = { "Content-Type": "text/plain" };
          if (op.mode === "send") {
            recipientCheck(op.draft);
            requireRecipients(this.ctx.account, this.ctx.sendAllowlist, op.draft);
            await this.api.data("post", "/me/sendMail", undefined, content, headers, beforeSend);
            return { accepted: true, resulting_ref: "unresolved" as const };
          }
          const draft = await this.api.data<GraphMessage>("post", messages, undefined, content, headers);
          return this.result("message", draft.id);
        }
        const message = this.encodeDraft(op.draft, true);
        if (op.mode === "send") {
          recipientCheck(op.draft);
          requireRecipients(this.ctx.account, this.ctx.sendAllowlist, op.draft);
          await this.api.data("post", "/me/sendMail", undefined, { message, saveToSentItems: true }, undefined, beforeSend);
          return { accepted: true, resulting_ref: "unresolved" as const };
        }
        const draft = await this.api.data<GraphMessage>("post", messages, undefined, message);
        return this.result("message", draft.id);
      }
      case "message_update": return this.update(op);
      case "message_send": return (await this.draftSnapshot(op.message, op.expectedSenderName, op.content)).send(beforeSend);
      case "message_forward":
      case "message_reply": {
        const reply = op.action === "message_reply";
        const path = this.messagePath(native(op.message));
        const html = op.draft.body?.type === "html";
        if (op.mode === "send") {
          const source = await relatedSource(op, this, () => this.message(op.message, { format: "text" }));
          const outgoing = relatedDraft(source, op.draft, reply, op.replyAll === true, this.ctx.account.address);
          recipientCheck(outgoing);
          requireRecipients(this.ctx.account, this.ctx.sendAllowlist, outgoing);
          const quoted = html || source.is_draft;
          const content = quoted ? quoteMessage(outgoing, source, reply) : { ...outgoing, body: undefined };
          const message = this.encodeDraft({ ...content, to: outgoing.to ?? [], cc: outgoing.cc ?? [], bcc: outgoing.bcc ?? [] }, true);
          // A native reply can take explicit recipients for both single and group replies.
          await this.api.data("post", `${path}/${reply ? "reply" : "forward"}`, undefined, {
            comment: quoted ? undefined : op.draft.body?.content, message,
          }, undefined, beforeSend);
          return { accepted: true, resulting_ref: "unresolved" as const };
        }
        const action = reply ? op.replyAll ? "createReplyAll" : "createReply" : "createForward";
        const original = html ? await relatedSource(op, this, () => this.message(op.message, { format: "text" })) : undefined;
        const content = original ? quoteMessage(op.draft, original, reply) : { ...op.draft, body: undefined };
        const draft = await this.api.data<GraphMessage>("post", `${path}/${action}`, undefined, {
          comment: html ? undefined : op.draft.body?.content, message: this.encodeDraft(content, true),
        });
        return this.result("message", draft.id);
      }
      case "message_move":
      case "message_copy": {
        const id = native(op.message);
        const path = this.messagePath(id, op.expectedFolderIds);
        const destinationId = await this.physicalDestination(op.destination);
        if (op.action === "message_move") {
          const original = await this.api.data<GraphMessage>("get", this.messagePath(id), { $select: "parentFolderId" });
          this.checkSourceFolder(op.expectedFolderIds, original.parentFolderId && this.id("folder", original.parentFolderId));
          if (original.parentFolderId === destinationId) return this.result("message", id, id);
        }
        const action = op.action === "message_move" ? "move" : "copy";
        const changed = await this.api.data<GraphMessage>("post", `${path}/${action}`, undefined, { destinationId });
        return this.result("message", changed.id, id);
      }
      case "message_delete":
      case "trash_restore":
      case "trash_purge": {
        const id = native(op.message);
        const path = this.messagePath(id, op.expectedFolderIds);
        const original = await this.api.data<GraphMessage>("get", this.messagePath(id), { $select: "parentFolderId" });
        this.checkSourceFolder(op.expectedFolderIds, original.parentFolderId && this.id("folder", original.parentFolderId));
        const trash = await this.resolve("trash");
        if (op.action === "trash_restore" || op.action === "trash_purge") {
          if (original.parentFolderId !== trash) invalid("The message is not in the deleted-items folder.");
          if (op.action === "trash_purge") {
            await this.api.postAction(`${this.messagePath(id, [this.id("folder", trash)])}/permanentDelete`);
            return this.result("message", undefined, id, true);
          }
          if (!op.destination) invalid("Specify a restore destination.");
          const destinationId = await this.physicalDestination(op.destination);
          requireRestoreFolder(destinationId, trash);
          const moved = await this.api.data<GraphMessage>("post", `${path}/move`, undefined, { destinationId });
          return this.result("message", moved.id, id);
        }
        if (original.parentFolderId === trash) return this.result("message", id, id);
        if (op.destination && native(op.destination) !== trash) throw new MailcpError("STALE_REFERENCE", "The trash destination changed before the move.");
        const moved = await this.api.data<GraphMessage>("post", `${path}/move`, undefined, { destinationId: trash });
        return this.result("message", moved.id, id);
      }
      case "folder_create": {
        const path = op.parent ? `${this.folderPath(await this.physicalDestination(op.parent))}/childFolders` : folders;
        const value = await this.api.data<GraphFolder>("post", path, undefined, { displayName: op.name });
        return this.result("folder", value.id);
      }
      case "folder_delete": {
        const id = native(op.folder);
        await this.checkFolderDeletion(op.folder, op.recursive);
        await this.api.data("delete", this.folderPath(id));
        return this.result("folder", undefined, id, true);
      }
      case "folder_update": {
        const id = await this.physicalDestination(op.folder);
        const value = await this.api.data<GraphFolder>("patch", this.folderPath(id), undefined, { displayName: op.name });
        return this.result("folder", value.id, id);
      }
      case "folder_copy": {
        const { id, destinationId, snapshot, dispatchRequests } = await this.prepareFolderCopy(op);
        if (snapshot) {
          this.mailbox?.requireWriteBudget(dispatchRequests);
          return this.copyFolderSnapshot(op, snapshot, destinationId);
        }
        const copied = await this.api.data<GraphFolder | undefined>("post", `${this.folderPath(id)}/copy`, undefined,
          { destinationId }, undefined, this.folderCopyDispatchCheck(op, destinationId, [id]));
        const copyId = typeof copied?.id === "string" && copied.id && copied.id !== id
          && (!copied.parentFolderId || copied.parentFolderId === destinationId) ? copied.id : undefined;
        return { ...this.result("folder", copyId, id), accepted: true };
      }
      case "folder_move": {
        const { id, destinationId } = await this.folderTransfer(op.folder, op.parent);
        const moved = await this.api.data<GraphFolder>("post", `${this.folderPath(id)}/move`, undefined, { destinationId });
        return this.result("folder", moved.id, id);
      }
      case "tag_create": {
        requireTagType("outlook", op.type);
        const tag = await this.api.data<GraphCategory>("post", categoryPath, undefined, { displayName: op.name, color: op.color ?? "none" });
        return this.result("tag", tag.displayName);
      }
      case "tag_update": {
        const name = native(op.tag);
        requireCategoryUpdate(op.tag, op);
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
