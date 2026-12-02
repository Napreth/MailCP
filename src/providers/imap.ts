import { connect } from "cloudflare:sockets";
import { ImapFlow, createSocketsTransport } from "imapflow";
import type {
  FetchMessageObject, ListResponse, MailboxObject, MessageAddressObject, MessageStructureObject, SearchObject, StoreOptions,
} from "imapflow/lib/types";
import { senderAddress, type Credential, type Server } from "../domain/account.ts";
import type { Address, Attachment, Folder, FolderRole, Message, Tag } from "../domain/model.ts";
import type { Ref } from "../domain/references.ts";
import type { SharedFolderRole } from "../domain/scopes.ts";
import {
  type Destination, type Draft, type FolderQuery, type MailFlags, type MailImport, type MailMutation, type MailProvider, type MailQuery, type MailRead, type ProviderContext,
  type MutationResult,
  type TagQuery, native,
} from "../domain/provider.ts";
import { MailcpError, invalid, missing, unsupported, unsupportedFilter, upstreamError } from "../domain/errors.ts";
import { mailServer, publicDestination } from "../security/hosts.ts";
import { aiFrom, checkSize, maxMime, mime, parseMime, presentBody, quoteMessage, relatedDraft } from "./mime.ts";
import { sendSmtp, smtp } from "./smtp.ts";
import { requireRecipients } from "../domain/recipient-policy.ts";
import { imapFolderRoles, selectable } from "./imap-folders.ts";

const uid = { uid: true };
const summary = { uid: true, envelope: true, internalDate: true, flags: true, size: true, threadId: true };
const validKeyword = /^[A-Za-z0-9_$.-]{1,64}$/;
type ImapCredential = Credential & { kind: "imap" };
type ImapFolder = ListResponse & { role: FolderRole };

function dates(value?: Date | string) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}
function addresses(value?: MessageAddressObject[]): Address[] {
  return (value ?? []).flatMap(item => item.address ? [{ name: item.name, address: item.address }] : []);
}
function canExpunge(client: ImapFlow) {
  return client.capabilities.has("UIDPLUS") || client.enabled.has("IMAP4REV2")
    || (client.capabilities.has("IMAP4rev2") && !client.capabilities.has("IMAP4rev1"));
}

async function connectImap(server: Server, auth: ImapCredential) {
  const endpoint = mailServer(server);
  await publicDestination(endpoint.host);
  const client = new ImapFlow({
    host: endpoint.host, port: endpoint.port, secure: endpoint.security === "tls", doSTARTTLS: endpoint.security === "starttls",
    auth: auth.auth_type === "oauth2" ? { user: endpoint.user, accessToken: auth.imap } : { user: endpoint.user, pass: auth.imap },
    transport: createSocketsTransport((address, options) => connect(address, {
      secureTransport: options?.secureTransport ?? "off", allowHalfOpen: options?.allowHalfOpen ?? false,
    })), tls: { rejectUnauthorized: true }, disableAutoIdle: true,
    connectionTimeout: 15_000, greetingTimeout: 12_000, socketTimeout: 25_000, logger: false,
  });
  client.on("error", () => {});
  try {
    await client.connect();
    return client;
  } catch (error) {
    client.close();
    throw upstreamError(error);
  }
}

export async function probeImap(server: Server, smtpServer: Server | undefined, auth: ImapCredential) {
  const client = await connectImap(server, auth);
  try {
    const box = await client.mailboxOpen("INBOX", { readOnly: true });
    if (smtpServer) {
      const transport = await smtp(smtpServer, auth);
      try { await transport.verify(); }
      finally { transport.close(); }
    }
    return { extensions: [...client.capabilities.keys()], keywords: box.permanentFlags?.has("\\*") === true };
  } finally { client.close(); }
}

function whenAttachments(structure?: MessageStructureObject): MessageStructureObject[] {
  if (!structure) return [];
  if (structure.childNodes?.length) return structure.childNodes.flatMap(whenAttachments);
  return structure.part && (structure.disposition === "attachment" || structure.disposition === "inline" || structure.id || structure.parameters?.name)
    ? [structure] : [];
}

export class Imap implements MailProvider {
  private readonly ctx: ProviderContext;
  private readonly auth: ImapCredential;
  private permissionBoxes?: ImapFolder[];

  constructor(ctx: ProviderContext, auth: ImapCredential) {
    this.ctx = ctx;
    this.auth = auth;
  }

  private config() {
    const config = this.ctx.account.config;
    if (config.kind !== "imap") throw new Error("Invalid IMAP account configuration.");
    return config;
  }
  private id(kind: "message" | "folder" | "tag" | "attachment" | "thread", ...parts: string[]) {
    return this.ctx.refs.id(this.ctx.account.id, kind, ...parts);
  }
  private async use<T>(handler: (client: ImapFlow) => Promise<T>) {
    const client = await connectImap(this.config().imap, this.auth);
    try { return await handler(client); }
    finally { client.close(); }
  }
  private async boxes(client: ImapFlow) {
    const boxes = await client.list({ listOnly: true });
    if (boxes.length > 5000) throw new MailcpError("SEARCH_INCOMPLETE", "The mailbox folder list exceeds its scan limit.");
    const roles = imapFolderRoles(boxes);
    return boxes.map(box => ({ ...box, role: roles.get(box.path) ?? "custom" }));
  }
  private async resolve(client: ImapFlow, destination: Destination, boxes?: ImapFolder[]) {
    if (destination === "inbox") return "INBOX";
    if (typeof destination !== "string" && native(destination) === "INBOX") return "INBOX";
    const found = (boxes ?? await this.boxes(client)).find(box => typeof destination === "string" ? box.role === destination && destination !== "custom" : box.path === native(destination));
    if (!found) {
      if (typeof destination === "string") unsupported("This special-use folder is not configured.");
      missing();
    }
    if (!selectable(found)) unsupported("The mailbox is not selectable.");
    return found.path;
  }
  private mapFolder(item: ImapFolder, boxes: ImapFolder[]): Folder {
    return {
      id: this.id("folder", item.path), account_id: this.ctx.account.id, name: item.name, path: item.path,
      parent_id: item.parentPath && boxes.some(value => value.path === item.parentPath) ? this.id("folder", item.parentPath) : null,
      role: item.role, type: "physical", total_count: item.status?.messages, unread_count: item.status?.unseen,
      capabilities: { write: item.role === "custom" && selectable(item) ? "native" : "unsupported" },
    };
  }
  async listFolders(query: FolderQuery) {
    return this.use(async client => {
      const all = await this.boxes(client);
      const parent = query.parent ? all.find(box => box.path === native(query.parent!)) : undefined;
      if (query.parent && !parent) missing();
      const candidates = query.selectableOnly ? all.filter(selectable) : all;
      const mapped = candidates.map(item => this.mapFolder(item, all));
      const filtered = mapped.filter(item => query.recursive
        ? !parent || item.path?.startsWith(parent.path + parent.delimiter)
        : item.parent_id === (query.parent ? this.id("folder", native(query.parent)) : null));
      return this.page(filtered, query);
    });
  }
  async folder(ref: Destination) {
    return this.use(async client => {
      const all = await this.boxes(client);
      const path = await this.resolve(client, ref, all);
      const found = all.find(item => item.path === path);
      if (!found) missing();
      return this.mapFolder({ ...found, status: await client.status(path, { messages: true, unseen: true }) || undefined }, all);
    });
  }

  async folderIdsForRoles(roles: readonly SharedFolderRole[]) {
    const selected: ReadonlySet<FolderRole> = new Set(roles);
    return (await this.boxesForPermissions()).filter(box => selected.has(box.role)).map(box => this.id("folder", box.path));
  }

  async folderNames(refs: readonly Ref<"folder">[]) {
    const paths = new Set(refs.map(native));
    return new Map((await this.boxesForPermissions()).filter(box => paths.has(box.path))
      .map(box => [this.id("folder", box.path), box.name]));
  }

  private async boxesForPermissions() {
    this.permissionBoxes ??= await this.use(async client => (await this.boxes(client)).filter(selectable));
    return this.permissionBoxes;
  }
  private page<T>(items: T[], query: { cursor?: string; limit: number }) {
    const offset = Number(query.cursor ?? 0);
    return { items: items.slice(offset, offset + query.limit), cursor: offset + query.limit < items.length ? String(offset + query.limit) : undefined };
  }
  async listTags(query: TagQuery) {
    if (query.type === "category") return { items: [] };
    return this.use(async client => {
      const box = await client.mailboxOpen("INBOX", { readOnly: true });
      const values = [...new Set([...box.flags, ...(box.permanentFlags ?? [])])].filter(value => validKeyword.test(value)).sort();
      return this.page(values.map((value): Tag => ({
        id: this.id("tag", value), account_id: this.ctx.account.id, name: value, system: value.startsWith("$"), type: "label",
        capabilities: { definition: "unsupported", assign: value.startsWith("$") ? "unsupported" : "native" },
      })), query);
    });
  }

  private mapMessage(box: MailboxObject, item: FetchMessageObject): Message {
    const flags = item.flags;
    const envelope = item.envelope;
    const keywords = flags && [...flags].filter(value => validKeyword.test(value) && !value.startsWith("$"));
    return {
      id: this.id("message", box.path, String(box.uidValidity), String(item.uid)), account_id: this.ctx.account.id,
      folder_ids: [this.id("folder", box.path)], label_ids: keywords?.map(value => this.id("tag", value)),
      subject: envelope?.subject ?? "", from: addresses(envelope?.from)[0], to: addresses(envelope?.to), cc: addresses(envelope?.cc),
      bcc: addresses(envelope?.bcc), reply_to: addresses(envelope?.replyTo),
      sent_at: dates(envelope?.date), received_at: dates(item.internalDate),
      is_read: flags?.has("\\Seen"), is_flagged: flags?.has("\\Flagged"), is_starred: flags?.has("\\Flagged"),
      is_answered: flags?.has("\\Answered"), is_draft: flags?.has("\\Draft") === true,
      is_forwarded: box.permanentFlags?.has("$Forwarded") ? flags?.has("$Forwarded") : undefined,
      thread_id: item.threadId ? this.id("thread", item.threadId) : undefined,
      internet_message_id: envelope?.messageId, in_reply_to: envelope?.inReplyTo,
      has_attachments: item.bodyStructure ? whenAttachments(item.bodyStructure).length > 0 : undefined,
    };
  }

  async listMessages(query: MailQuery) {
    const filter = query.filter;
    if (query.sort) unsupportedFilter("explicit IMAP sorting");
    if (query.categories?.length) unsupportedFilter("categories");
    if (filter.is_starred !== undefined && filter.is_flagged !== undefined && filter.is_starred !== filter.is_flagged) {
      invalid("IMAP stars and flags refer to the same mailbox flag.");
    }
    if (query.related && filter.relation !== "thread" && filter.relation !== "reply") unsupportedFilter("forward relationships");
    return this.use(async client => {
      const search: SearchObject = {
        from: filter.from?.length === 1 ? filter.from[0] : undefined,
        to: filter.to?.length === 1 ? filter.to[0] : undefined, cc: filter.cc?.length === 1 ? filter.cc[0] : undefined,
        subject: filter.subject, text: filter.query, seen: filter.is_read, flagged: filter.is_flagged ?? filter.is_starred,
        draft: filter.is_draft, answered: filter.is_answered,
        since: filter.after ? new Date(Date.parse(filter.after) - 86_400_000) : undefined,
        before: filter.before ? new Date(Date.parse(filter.before) + 86_400_000) : undefined,
      };
      const and: SearchObject[] = [];
      if (query.content) and.push({ or: [{ subject: query.content }, { body: query.content }] });
      for (const field of ["from", "to", "cc"] as const) {
        const values = filter[field];
        if (values && values.length > 1) and.push({ or: values.map(value => ({ [field]: value })) });
      }
      for (const label of query.labels ?? []) {
        if (!validKeyword.test(native(label))) invalid("Invalid IMAP keyword.");
        and.push({ keyword: native(label) });
      }
      let thread = query.thread ? native(query.thread) : undefined;
      let replyId: string | undefined;
      if (query.related) {
        await this.open(client, query.related, true);
        const base = await client.fetchOne(query.related.parts[2], summary, uid);
        if (!base) missing();
        if (filter.relation === "reply") {
          replyId = base.envelope?.messageId;
          if (!replyId) unsupportedFilter("source Message-ID");
          search.header = { "In-Reply-To": replyId };
        } else {
          if (!base.threadId) unsupportedFilter("IMAP server threading");
          thread = base.threadId;
        }
      }
      if (thread) {
        if (!client.capabilities.has("OBJECTID") && !client.capabilities.has("X-GM-EXT-1")) unsupportedFilter("thread_id");
        search.threadId = thread;
      }
      const path = query.folder ? await this.resolve(client, query.folder) : "INBOX";
      const box = await client.mailboxOpen(path, { readOnly: true });
      if (filter.is_forwarded !== undefined) {
        if (!box.permanentFlags?.has("$Forwarded")) unsupportedFilter("is_forwarded");
        and.push(filter.is_forwarded ? { keyword: "$Forwarded" } : { unKeyword: "$Forwarded" });
      }
      if (and.length === 1) Object.assign(search, and[0]);
      else if (and.length) search.not = { or: and.map(condition => ({ not: condition })) };
      const boundary = query.cursor ? JSON.parse(query.cursor) as { version: string; high: number } : { version: String(box.uidValidity), high: box.uidNext - 1 };
      if (boundary.version !== String(box.uidValidity)) throw new MailcpError("STALE_REFERENCE", "The mailbox UIDVALIDITY changed.");
      if (!box.exists || boundary.high < 1) return { items: [] };
      const low = Math.max(1, boundary.high - 499);
      const found = await client.search({ ...search, uid: `${low}:${boundary.high}` }, uid);
      const matching = (found || []).sort((a, b) => b - a);
      const window = matching.slice(0, query.limit);
      const records = window.length ? await client.fetchAll(window, { ...summary, bodyStructure: filter.has_attachments !== undefined }, uid) : [];
      const output = records.sort((a, b) => b.uid - a.uid).map(item => this.mapMessage(box, item)).filter(item => {
        const date = Date.parse(item.received_at ?? "");
        return (!filter.after || date >= Date.parse(filter.after)) && (!filter.before || date < Date.parse(filter.before))
          && (filter.has_attachments === undefined || item.has_attachments === filter.has_attachments)
          && (!replyId || item.in_reply_to?.split(/\s+/).includes(replyId));
      });
      const high = matching.length > window.length ? window[window.length - 1] - 1 : low - 1;
      return { items: output, cursor: high > 0 ? JSON.stringify({ version: boundary.version, high }) : undefined,
        warnings: [{ code: "NATIVE_ORDER", message: "IMAP results are ordered by descending mailbox UID." }] };
    });
  }

  private async open(client: ImapFlow, ref: Ref<"message">, readOnly = false) {
    const [path, version, uid] = ref.parts;
    if (!/^\d+$/.test(version) || !/^[1-9]\d*$/.test(uid)) invalid("Invalid IMAP message identity.");
    const box = await client.mailboxOpen(path, { readOnly });
    if (String(box.uidValidity) !== version) throw new MailcpError("STALE_REFERENCE", "The mailbox UIDVALIDITY changed.");
    if (!readOnly && box.readOnly) throw new MailcpError("PERMISSION_DENIED", "The IMAP folder is read-only.");
    return box;
  }
  private async openMessage(client: ImapFlow, ref: Ref<"message">, readOnly: boolean) {
    const box = await this.open(client, ref, readOnly);
    const item = await client.fetchOne(ref.parts[2], summary, uid);
    if (!item) missing();
    return { box, item, model: this.mapMessage(box, item) };
  }

  private async source(client: ImapFlow, ref: Ref<"message">, max: number, length?: number) {
    checkSize(length, max);
    const value = await client.fetchOne(ref.parts[2], { source: { start: 0, maxLength: max + 1 } }, uid);
    if (!value || !value.source) missing();
    checkSize(value.source.length, max);
    return value.source;
  }

  async message(ref: Ref<"message">, request: MailRead) {
    return this.use(async client => {
      const { item, model } = await this.openMessage(client, ref, true);
      if (request.format !== "metadata" || request.headers) {
        if (request.format !== "metadata") {
          const parsed = await parseMime(await this.source(client, ref, maxMime, item.size));
          model.body = presentBody(parsed.text, parsed.html, request.format);
          if (request.headers) model.headers = Object.fromEntries(parsed.headers.map(item => [item.key, item.value]));
          model.references = parsed.references?.split(/\s+/);
        } else {
          const meta = await client.fetchOne(ref.parts[2], { headers: ["Subject", "From", "To", "Cc", "Date", "Message-ID", "References", "In-Reply-To"] }, uid);
          if (meta && meta.headers) {
            const parsed = await parseMime(meta.headers);
            model.headers = Object.fromEntries(parsed.headers.map(item => [item.key, item.value]));
            model.references = parsed.references?.split(/\s+/);
          }
        }
      }
      if (request.attachments) model.attachments = await this.attachmentList(client, ref);
      return model;
    });
  }

  async raw(ref: Ref<"message">, max: number) {
    return this.use(async client => {
      const { item } = await this.openMessage(client, ref, true);
      return { name: "message.eml", mimeType: "message/rfc822", data: await this.source(client, ref, max, item.size) };
    });
  }

  private async expungeMessage(client: ImapFlow, ref: Ref<"message">) {
    if (!canExpunge(client)) unsupported("The server does not support UID-specific expunge.");
    if (!await client.messageDelete(ref.parts[2], uid)) throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm UID expunge.");
  }

  async removeMovedMessage(ref: Ref<"message">) {
    await this.use(async client => {
      await this.open(client, ref);
      await this.expungeMessage(client, ref);
    });
  }

  async appendMessage(folder: Ref<"folder">, message: MailImport) {
    return this.use(async client => {
      const boxes = await this.boxes(client);
      const path = await this.resolve(client, folder, boxes);
      const box = boxes.find(item => item.path === path);
      if (!box || ["trash", "drafts", "all", "starred", "unread"].includes(box.role)) {
        unsupported("This IMAP folder cannot receive a moved message.");
      }
      const flags = [
        ...(message.is_read ? ["\\Seen"] : []), ...(message.is_starred || message.is_flagged ? ["\\Flagged"] : []),
        ...(message.is_answered ? ["\\Answered"] : []),
      ];
      const date = message.received_at ? new Date(message.received_at) : undefined;
      const result = await client.append(path, Buffer.from(message.data), flags, date);
      if (!result) throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm APPEND.");
      const id = result.uid && result.uidValidity ? this.id("message", path, String(result.uidValidity), String(result.uid)) : undefined;
      return { id, resulting_ref: id ? "resolved" as const : "unresolved" as const };
    });
  }

  private async attachmentList(client: ImapFlow, ref: Ref<"message">): Promise<Attachment[]> {
    const record = await client.fetchOne(ref.parts[2], { bodyStructure: true }, uid);
    if (!record) missing();
    return whenAttachments(record.bodyStructure).map(item => ({
      id: this.id("attachment", ...ref.parts, item.part!), message_id: this.id("message", ...ref.parts),
      name: item.dispositionParameters?.filename || item.parameters?.name || "attachment",
      mime_type: item.type, inline: item.disposition === "inline" || Boolean(item.id), content_id: item.id,
    }));
  }
  async attachments(ref: Ref<"message">) {
    return this.use(async client => {
      await this.open(client, ref, true);
      return this.attachmentList(client, ref);
    });
  }
  async attachment(ref: Ref<"message">, attach: Ref<"attachment">, max: number) {
    if (ref.parts.some((part, index) => attach.parts[index] !== part)) missing();
    return this.use(async client => {
      await this.open(client, ref, true);
      const id = this.id("attachment", ...attach.parts);
      const metadata = (await this.attachmentList(client, ref)).find(item => item.id === id);
      if (!metadata) missing();
      const data = await client.download(ref.parts[2], attach.parts[3], { uid: true, maxBytes: max + 1, decodeText: false });
      if (!data.content) missing();
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of data.content) {
        const item = Buffer.from(part);
        size += item.length;
        checkSize(size, max);
        parts.push(item);
      }
      return { name: metadata.name, mimeType: metadata.mime_type, data: Buffer.concat(parts, size) };
    });
  }

  private async compose(client: ImapFlow, op: { mode: "draft" | "send" | "insert"; draft: Draft; destination?: Destination; isRead?: boolean }, source?: Message) {
    const config = this.config();
    const extra = { inReplyTo: source?.internet_message_id, references: source?.internet_message_id ? [...source.references ?? [], source.internet_message_id] : undefined };
    if (op.mode === "send") {
      if (!config.smtp) unsupported("SMTP is not configured.");
      requireRecipients(this.ctx.account, this.ctx.sendAllowlist, op.draft);
      const warnings = await sendSmtp(config.smtp, this.auth, op.draft, extra);
      return { accepted: true, resulting_ref: "unresolved" as const, warnings };
    }
    const target = await this.resolve(client, op.destination ?? (op.mode === "draft" ? "drafts" : "inbox"));
    const boxes = await this.boxes(client);
    const role = boxes.find(box => box.path === target);
    if (op.mode === "insert" && (!role || ["trash", "drafts", "sent", "all", "starred"].includes(role.role))) unsupported("This mailbox cannot receive a direct insert.");
    const draft = op.mode === "insert" ? { ...op.draft, from: aiFrom, to: [{ address: this.ctx.account.address }], cc: undefined, bcc: undefined } : op.draft;
    const bytes = await mime(draft, { ...extra, inserted: op.mode === "insert" });
    const result = await client.append(target, bytes, op.mode === "draft" ? ["\\Draft"] : op.isRead ? ["\\Seen"] : []);
    if (!result) throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm APPEND.");
    const id = result.uid && result.uidValidity ? this.id("message", target, String(result.uidValidity), String(result.uid)) : undefined;
    return { id, resulting_ref: id ? "resolved" as const : "unresolved" as const };
  }

  private async update(client: ImapFlow, op: Extract<MailMutation, { action: "message_update" }>) {
    const ref = op.message;
    const { box, item, model } = await this.openMessage(client, ref, false);
    const old = this.id("message", ...ref.parts);
    if (op.draft) {
      if (!model.is_draft || !canExpunge(client)) unsupported("Draft replacement requires a draft and UID-specific expunge.");
      const value = await parseMime(await this.source(client, ref, maxMime, item.size));
      const draft: Draft = {
        subject: model.subject, from: model.from, to: model.to, cc: model.cc, bcc: model.bcc,
        body: value.html ? { type: "html", content: value.html } : { type: "text", content: value.text ?? "" },
        attachments: value.attachments.map(file => ({ name: file.filename ?? "attachment", mimeType: file.mimeType, data: new Uint8Array(file.content as ArrayBuffer) })),
        ...op.draft,
      };
      const appended = await client.append(box.path, await mime(draft, { inReplyTo: model.in_reply_to, references: value.references?.split(/\s+/) }), ["\\Draft"]);
      if (!appended || !appended.uid || !appended.uidValidity || !await client.messageDelete(ref.parts[2], uid)) {
        throw new MailcpError("PARTIAL_FAILURE", "Draft replacement could not be confirmed. Inspect the draft folder.");
      }
      return { id: this.id("message", box.path, String(appended.uidValidity), String(appended.uid)), previous_id: old, resulting_ref: "resolved" as const };
    }
    if (op.categories || op.flags?.importance !== undefined) unsupported("IMAP has no native categories or importance mutation.");
    const flags = new Set(item.flags ?? []);
    const updates = new Map([["\\Seen", op.flags?.is_read], ["\\Flagged", op.flags?.is_flagged ?? op.flags?.is_starred]]);
    if (op.flags?.is_starred !== undefined && op.flags?.is_flagged !== undefined && op.flags.is_starred !== op.flags.is_flagged) {
      invalid("IMAP stars and flags refer to the same mailbox flag.");
    }
    for (const [flag, desired] of updates) {
      if (desired !== undefined) (desired ? flags.add(flag) : flags.delete(flag));
    }
    if (op.labels) {
      const permitted = (value: string) => validKeyword.test(value) && !value.startsWith("$") &&
        (box.permanentFlags?.has(value) || box.permanentFlags?.has("\\*") || flags.has(value));
      const add = (op.labels.replace ?? op.labels.add ?? []).map(native);
      const remove = (op.labels.remove ?? []).map(native);
      if ([...add, ...remove].some(value => !permitted(value))) unsupported("The mailbox does not permit this keyword.");
      if (add.some(value => remove.includes(value))) invalid("A keyword cannot be added and removed together.");
      if (op.labels.replace) for (const flag of flags) if (permitted(flag)) flags.delete(flag);
      for (const flag of remove) flags.delete(flag);
      for (const flag of add) flags.add(flag);
    }
    const options: StoreOptions = { uid: true, unchangedSince: item.modseq };
    if (item.modseq !== undefined) {
      if (!await client.messageFlagsSet(ref.parts[2], [...flags].filter(value => value !== "\\Recent"), options)) {
        throw new MailcpError("CONFLICT", "The IMAP flags changed. Read the message again.");
      }
    } else {
      const add = [...flags].filter(value => !item.flags?.has(value));
      const remove = [...item.flags ?? []].filter(value => !flags.has(value));
      if ((add.length && !await client.messageFlagsAdd(ref.parts[2], add, uid)) ||
          (remove.length && !await client.messageFlagsRemove(ref.parts[2], remove, uid))) {
        throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the flag update.");
      }
    }
    return { id: old, previous_id: old, resulting_ref: "resolved" as const };
  }

  private async transfer(client: ImapFlow, op: Extract<MailMutation, { action: "message_move" | "message_copy" | "message_delete" | "trash_restore" | "trash_purge" }>) {
    const ref = op.message;
    const { box, model } = await this.openMessage(client, ref, false);
    const before = this.id("message", ...ref.parts);
    const boxes = await this.boxes(client);
    const source = boxes.find(item => item.path === box.path);
    const inTrash = source?.role === "trash";
    if ((op.action === "trash_restore" || op.action === "trash_purge") && !inTrash) invalid("The message is not in the configured trash folder.");
    if (op.action === "trash_purge") {
      await this.expungeMessage(client, ref);
      return { previous_id: before, resulting_ref: "removed" as const };
    }
    if (op.action === "message_delete" && inTrash) return { id: before, previous_id: before, resulting_ref: "resolved" as const };
    if ((op.action === "message_move" || op.action === "message_copy") && (inTrash || model.is_draft)) unsupported("Use the dedicated trash or draft operation.");
    const dest = op.action === "message_delete" ? "trash" : op.destination ?? "inbox";
    const path = await this.resolve(client, dest, boxes);
    const target = boxes.find(item => item.path === path);
    if (op.action !== "message_delete" && target && ["trash", "drafts", "all", "starred"].includes(target.role)) unsupported("Select a normal mailbox as destination.");
    if (op.action !== "message_copy" && path === box.path) return { id: before, previous_id: before, resulting_ref: "resolved" as const };
    if (op.action !== "message_copy" && !client.capabilities.has("MOVE") && !client.capabilities.has("IMAP4REV2") && !canExpunge(client)) {
      unsupported("IMAP MOVE or safe UIDPLUS fallback is required.");
    }
    const result = op.action === "message_copy"
      ? await client.messageCopy(ref.parts[2], path, uid)
      : await client.messageMove(ref.parts[2], path, uid);
    if (!result) throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the transfer.");
    const moved = result.uidMap?.get(Number(ref.parts[2]));
    const id = moved && result.uidValidity ? this.id("message", path, String(result.uidValidity), String(moved)) : undefined;
    return { id, previous_id: before, resulting_ref: id ? "resolved" as const : "unresolved" as const };
  }

  async setFlags(refs: Ref<"message">[], flags: MailFlags) {
    if (flags.importance !== undefined) unsupported("IMAP has no importance flag.");
    if (flags.is_starred !== undefined && flags.is_flagged !== undefined && flags.is_starred !== flags.is_flagged) {
      invalid("IMAP stars and flags refer to the same mailbox flag.");
    }
    const desired = [["\\Seen", flags.is_read], ["\\Flagged", flags.is_starred ?? flags.is_flagged]] as const;
    const add = desired.filter(([, value]) => value === true).map(([flag]) => flag);
    const remove = desired.filter(([, value]) => value === false).map(([flag]) => flag);
    const groups = new Map<string, number[]>();
    for (let index = 0; index < refs.length; index++) {
      const key = JSON.stringify(refs[index].parts.slice(0, 2));
      const group = groups.get(key) ?? [];
      group.push(index);
      groups.set(key, group);
    }
    return this.use(async client => {
      const results: (MutationResult | MailcpError)[] = [];
      for (const group of groups.values()) {
        try {
          await this.open(client, refs[group[0]], false);
          const wanted = group.map(index => Number(refs[index].parts[2]));
          const records = await client.fetchAll(wanted, { uid: true }, uid);
          const existing = new Set(records.map(item => item.uid));
          const targets = wanted.filter(value => existing.has(value));
          if (targets.length && ((add.length && !await client.messageFlagsAdd(targets, add, uid)) ||
            (remove.length && !await client.messageFlagsRemove(targets, remove, uid)))) {
            throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the flag update.");
          }
          for (const index of group) {
            const ref = refs[index];
            const id = this.id("message", ...ref.parts);
            results[index] = existing.has(Number(ref.parts[2])) ? { id, previous_id: id, resulting_ref: "resolved" }
              : new MailcpError("NOT_FOUND", "The message is no longer present in its folder.");
          }
        } catch (error) {
          for (const index of group) results[index] = upstreamError(error, true);
        }
      }
      return results;
    });
  }

  async write(op: MailMutation) {
    return this.use(async client => {
      switch (op.action) {
        case "message_create": return this.compose(client, op);
        case "message_update": return this.update(client, op);
        case "message_reply":
        case "message_forward": {
          const { model, item } = await this.openMessage(client, op.message, true);
          const reply = op.action === "message_reply";
          if (reply && !model.internet_message_id) unsupported("The source has no Internet Message-ID for threading.");
          const parsed = await parseMime(await this.source(client, op.message, maxMime, item.size));
          model.references = parsed.references?.split(/\s+/);
          model.body = presentBody(parsed.text, parsed.html, "text");
          const draft = quoteMessage(relatedDraft(model, op.draft, reply, op.replyAll === true, this.ctx.account.address), model, reply);
          return this.compose(client, { ...op, draft }, reply ? model : undefined);
        }
        case "message_send": {
          const config = this.config();
          if (!config.smtp) unsupported("SMTP is not configured.");
          const { model, item } = await this.openMessage(client, op.message, true);
          if (!model.is_draft) invalid("Only a draft can be sent.");
          const from = senderAddress(this.ctx.account, model.from);
          const raw = await this.source(client, op.message, maxMime, item.size);
          const parsed = await parseMime(raw);
          const sendDraft: Draft = { from, to: model.to, cc: model.cc, bcc: model.bcc, subject: model.subject,
            body: parsed.html ? { type: "html", content: parsed.html } : { type: "text", content: parsed.text ?? "" },
            attachments: parsed.attachments.map(file => ({ name: file.filename ?? "attachment", mimeType: file.mimeType, data: new Uint8Array(file.content as ArrayBuffer) })) };
          requireRecipients(this.ctx.account, this.ctx.sendAllowlist, sendDraft);
          const warnings = await sendSmtp(config.smtp, this.auth, sendDraft, { inReplyTo: model.in_reply_to, references: parsed.references?.split(/\s+/) });
          if (canExpunge(client)) {
            try {
              const current = await this.openMessage(client, op.message, false);
              if (current.model.is_draft && current.item.size === item.size && current.item.modseq === item.modseq
                && Buffer.compare(await this.source(client, op.message, maxMime, current.item.size), raw) === 0
                && await client.messageDelete(op.message.parts[2], uid)) {
                return { previous_id: model.id, accepted: true, resulting_ref: "removed" as const, warnings };
              }
            } catch { /* a delivered message is never sent again to recover draft cleanup */ }
          }
          return { previous_id: model.id, accepted: true, resulting_ref: "unresolved" as const, retainsSource: true,
            warnings: [...warnings ?? [], { code: "DRAFT_RETAINED", message: "SMTP sent the message. The source draft remains in the mailbox." }] };
        }
        case "message_move":
        case "message_copy":
        case "message_delete":
        case "trash_restore":
        case "trash_purge": return this.transfer(client, op);
        case "folder_copy": return unsupported("IMAP does not have atomic folder copying.");
        case "folder_create":
        case "folder_update":
        case "folder_move":
        case "folder_delete": {
          const boxes = await this.boxes(client);
          const delimiter = boxes.find(box => box.path.toUpperCase() === "INBOX")?.delimiter ?? boxes[0]?.delimiter;
          if (!delimiter) unsupported("The server did not report a mailbox hierarchy delimiter.");
          const name = (value: string) => {
            if (value.includes(delimiter) || /^[*%]/.test(value) || /^inbox$/i.test(value)) invalid("Invalid folder name.");
            return value;
          };
          if (op.action === "folder_create") {
            const parent = op.parent ? await this.resolve(client, op.parent, boxes) : undefined;
            const path = (parent ? parent + delimiter : "") + name(op.name);
            const value = await client.mailboxCreate(path);
            if (!value.created) throw new MailcpError("CONFLICT", "The mailbox already exists.");
            return { id: this.id("folder", value.path), resulting_ref: "resolved" as const };
          }
          const path = native(op.folder);
          const folder = boxes.find(item => item.path === path);
          if (!folder) missing();
          if (folder.role !== "custom" || !selectable(folder)) unsupported("This mailbox cannot be changed.");
          const previous_id = this.id("folder", path);
          if (op.action === "folder_delete") {
            const status = await client.status(path, { messages: true });
            if (!status || status.messages !== 0 || boxes.some(item => item.path.startsWith(path + delimiter))) unsupported("Only an empty IMAP folder can be deleted safely.");
            await client.mailboxDelete(path);
            return { previous_id, resulting_ref: "removed" as const };
          }
          const parent = op.action === "folder_update" ? folder.parentPath : op.parent ? await this.resolve(client, op.parent, boxes) : "";
          if (parent === path || parent.startsWith(path + delimiter)) invalid("The mailbox cannot move below itself.");
          const target = (parent ? parent + delimiter : "") + (op.action === "folder_update" ? name(op.name) : folder.name);
          if (target !== path) await client.mailboxRename(path, target);
          return { id: this.id("folder", target), previous_id, resulting_ref: "resolved" as const };
        }
        case "tag_create":
        case "tag_update":
        case "tag_delete": return unsupported("IMAP keywords have no independent definitions.");
      }
    });
  }
}
