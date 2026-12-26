import { connect } from "cloudflare:sockets";
import { createHash } from "node:crypto";
import { ImapFlow, createSocketsTransport, type ImapFlowError } from "imapflow";
import type {
  FetchMessageObject, ListResponse, MailboxObject, MessageAddressObject, MessageStructureObject, SearchObject,
} from "imapflow/lib/types";
import { senderAddress, type Credential, type Server } from "../domain/account.ts";
import type { Address, Attachment, Folder, FolderRole, Message, Tag } from "../domain/model.ts";
import type { Ref } from "../domain/references.ts";
import type { SharedFolderRole } from "../domain/scopes.ts";
import {
  type AppendPreview, type BeforeAppendMessage, type BeforeRemoveMessage, type BeforeSend, type CheckAppendFolder, type CheckAttachmentSources, type CheckReplacement,
  type Destination, type Draft, type DraftAttachmentSource, type DraftSenderName, type DirectoryChange, type FolderDirectory, type FolderQuery, type FolderRelocation,
  type MailFlags, type MailImport, type MailMutation, type MailProvider, type MailQuery, type MailRead, type ProviderContext,
  type ImapTagCatalog, type ImapTagFolder, type ImapTagPage, type ImapTagSources, type MutationResult,
  type TagQuery, PartialMutation, UnselectableFolderError, catalogPage, imapSearchVersion, native, readConversationSource, relatedSource,
} from "../domain/provider.ts";
import { MailcpError, invalid, missing, preparationFailure, unsupported, unsupportedFilter, upstreamError } from "../domain/errors.ts";
import { mailServer, publicDestination } from "../security/hosts.ts";
import { checkSize, draftBodyReview, draftCalendarText, fileIdentity, mapMimeFiles, maxBinary, maxMime, messageHeaders, mime, mimeFields, mimeFrom, parseMime, presentBody, quoteMessage,
  relatedDraft, replyAddresses, requireReplyHeader, reviewEditImages, storedEditMime } from "./mime.ts";
import { sendSmtp } from "./smtp.ts";
import { requireMessageChanges, requireMessageQuery } from "./capabilities.ts";
import { requireRecipients } from "../domain/recipient-policy.ts";
import {
  exists, forbidsChildren, imapFolderRoles, imapHierarchy, type ImapPathChange, imapPathDependencies, imapPermissionRoles,
  imapRenamePreservesPermissions, listImapFolders, materializeImapFolder, relocatedImapFolders, requireFreeMailbox, selectable,
} from "./imap-folders.ts";

const uid = { uid: true };
const summary = { uid: true, envelope: true, internalDate: true, flags: true, size: true, threadId: true };
const validKeyword = /^[A-Za-z0-9_$.-]{1,64}$/;
type ImapCredential = Credential & { kind: "imap" };
type ImapFolder = ListResponse & { role: FolderRole; roles: readonly FolderRole[]; unlistedChildren?: boolean };

async function searchUids(client: ImapFlow, criteria: SearchObject) {
  const found = await client.search(criteria, uid);
  // A refused SEARCH returns false, a lost mailbox returns undefined. Only [] is a successful miss.
  if (!Array.isArray(found)) throw new MailcpError("UPSTREAM_UNAVAILABLE", "The IMAP server did not complete SEARCH.");
  return found;
}

function requireRestoreFolder(folder: ImapFolder | undefined) {
  if (folder && !exists(folder)) missing();
  if (folder?.roles.includes("trash")) unsupported("Select a normal mailbox as destination.");
}

function hierarchyDelimiter(delimiter: string | null | undefined) {
  if (!delimiter) unsupported("The server did not report a mailbox hierarchy delimiter.");
  return delimiter;
}

function destinationDelimiter(client: ImapFlow, boxes: readonly ImapFolder[], parent?: string) {
  if (parent) {
    const folder = boxes.find(box => box.path === parent);
    if (folder) {
      // LIST distinguishes a container that cannot be opened from one that
      // cannot hold child mailboxes. Creating a child never SELECTs its parent.
      if (!exists(folder)) missing();
      if (forbidsChildren(folder)) unsupported("This mailbox cannot have children.");
      return hierarchyDelimiter(folder.delimiter);
    }
    if (parent !== "INBOX") missing();
  }
  // Only top-level operations can use the personal namespace's delimiter.
  if (client.namespace?.delimiter !== undefined) return hierarchyDelimiter(client.namespace.delimiter);
  const inbox = boxes.find(box => box.path.toUpperCase() === "INBOX");
  if (inbox) return hierarchyDelimiter(inbox.delimiter);
  const delimiters = new Set(boxes.map(box => box.delimiter));
  return hierarchyDelimiter(delimiters.size === 1 ? boxes[0].delimiter : undefined);
}

function requireExactPath(client: ImapFlow, path: string) {
  // ImapFlow prepends the personal namespace prefix to other unqualified paths.
  // A saved reference can outlive the prefix. Only INBOX is always absolute.
  const prefix = client.namespace?.prefix;
  if (prefix && !path.startsWith(prefix) && path.toUpperCase() !== "INBOX") {
    unsupported("The mailbox is outside the addressable namespace.");
  }
}

function folderName(name: string) {
  if (/^[*%]/.test(name)) invalid("Invalid folder name.");
  return name;
}

function targetPath(client: ImapFlow, parent: string | undefined, delimiter: string, name: string) {
  if (name.includes(delimiter)) invalid("The mailbox name contains the target hierarchy delimiter.");
  const path = parent ? parent + delimiter + name : name;
  if (path.toUpperCase() === "INBOX") invalid("The root INBOX name is reserved.");
  if (parent) requireExactPath(client, path);
  else if (client.namespace?.prefix && !path.startsWith(client.namespace.prefix)) return client.namespace.prefix + path;
  return path;
}

function relocationNeedsRoles(op: FolderRelocation) {
  return op.folderRules?.some(group => group.some(rule => rule.roles?.some(role => role !== "inbox")));
}

function managedFolder(boxes: readonly ImapFolder[], path: string) {
  const folder = boxes.find(item => item.path === path);
  if (!folder) missing();
  // IMAP RENAME INBOX transfers its contents and leaves INBOX in place.
  if (path.toUpperCase() === "INBOX" || !selectable(folder)) unsupported("This mailbox cannot be changed.");
  return folder;
}

function dates(value?: Date | string) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}
function addresses(value?: MessageAddressObject[]): Address[] {
  return (value ?? []).flatMap(item => item.address ? [{ name: item.name, address: item.address }] : []);
}
function protocolFlag(flags: ReadonlySet<string> | undefined, name: string) {
  if (!flags) return undefined;
  if (flags.has(name)) return name;
  const expected = name.toLowerCase();
  for (const flag of flags) if (flag.toLowerCase() === expected) return flag;
}

function matchesReplacementFlags(current: ReadonlySet<string> | undefined, expected: string[]) {
  if (!current) return false;
  const flags = new Set([...current].map(flag => flag.toLowerCase()));
  flags.delete("\\recent");
  return flags.size === expected.length && expected.every(flag => flags.has(flag.toLowerCase()));
}

function tagNames(box: MailboxObject) {
  const names = new Map<string, string>();
  for (const value of [...box.flags, ...(box.permanentFlags ?? [])]) {
    if (!validKeyword.test(value)) continue;
    const key = value.toLowerCase();
    const name = names.get(key);
    if (name === undefined || value < name) names.set(key, value);
  }
  return [...names.values()].sort();
}

function flagUpdates(flags?: MailFlags) {
  const changes = new Map<string, boolean>();
  if (flags?.is_read !== undefined) changes.set("\\Seen", flags.is_read);
  const flagged = flags?.is_flagged ?? flags?.is_starred;
  if (flagged !== undefined) changes.set("\\Flagged", flagged);
  return changes;
}

function missingFlagTarget() {
  return new MailcpError("NOT_FOUND", "The message is no longer present in its folder.");
}

function flagUpdateFailure(item: FetchMessageObject | undefined, changes: ReadonlyMap<string, boolean>, replacement?: ReadonlySet<string>) {
  if (!item) return missingFlagTarget();
  if (!item.flags) return new MailcpError("UNKNOWN_OUTCOME", "IMAP did not return the updated flags.");
  const actual = new Set([...item.flags].map(flag => flag.toLowerCase()));
  if ([...changes].some(([flag, enabled]) => actual.has(flag.toLowerCase()) !== enabled)
    || (replacement && [...actual].some(flag => validKeyword.test(flag) && !flag.startsWith("$") && !replacement.has(flag)))) {
    return new MailcpError("PARTIAL_FAILURE", "IMAP did not apply all requested flags or labels.");
  }
}

function imapResponseCode(response: ImapFlowError["response"]) {
  if (!response || typeof response !== "object") return;
  const attr = response.attributes?.[0] as { section?: { value?: unknown }[] } | undefined;
  const value = attr?.section?.[0]?.value;
  return typeof value === "string" ? value.toUpperCase() : undefined;
}

class PermanentFlags extends Set<string> {
  override has(name: string) {
    if (super.has(name)) return true;
    const expected = name.toLowerCase();
    for (const flag of this) if (flag.toLowerCase() === expected) return true;
    return false;
  }
}

function replacementFlags(box: MailboxObject, item: FetchMessageObject, phase: "preview" | "write") {
  if (!item.flags || protocolFlag(item.flags, "\\Deleted")) invalid("The message is missing flags or is marked for deletion.");
  const flags = [...item.flags].filter(flag => !/^\\Recent$/i.test(flag));
  const permanent = box.permanentFlags;
  // EXAMINE can report no writable flags even when SELECT permits them.
  if (phase === "preview" && permanent?.size === 0) return flags;
  if (permanent && flags.some(flag => !protocolFlag(permanent, flag) && (flag.startsWith("\\") || !permanent.has("\\*")))) {
    unsupported("This mailbox cannot preserve all flags on the replacement.");
  }
  return flags;
}

function rev2Active(client: ImapFlow) {
  return client.enabled?.has("IMAP4REV2")
    || (client.capabilities.has("IMAP4rev2") && !client.capabilities.has("IMAP4rev1"));
}

function canExpunge(client: ImapFlow) {
  return client.capabilities.has("UIDPLUS") || rev2Active(client);
}

async function connectImap(server: Server, auth: ImapCredential, spendExternal?: (calls: number) => void) {
  const endpoint = mailServer(server);
  spendExternal?.(3); // Reserve for the A and AAAA lookups and the mailbox connection.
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

export async function probeImap(server: Server, auth: ImapCredential) {
  const client = await connectImap(server, auth);
  try {
    const box = await client.mailboxOpen("INBOX", { readOnly: true });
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
  private readonly spendExternal?: (calls: number) => void;
  private permissionBoxes?: ImapFolder[];

  constructor(ctx: ProviderContext, auth: ImapCredential, spendExternal?: (calls: number) => void) {
    this.ctx = ctx;
    this.auth = auth;
    this.spendExternal = spendExternal;
  }

  private config() {
    const config = this.ctx.account.config;
    if (config.kind !== "imap") throw new Error("Invalid IMAP account configuration.");
    return config;
  }

  private smtpServer() {
    const config = this.config();
    if (!config.smtp) unsupported("SMTP is not configured.");
    if (config.smtpVersion == null || config.smtpVersion !== this.auth.smtpVersion) {
      throw new MailcpError("PERMISSION_DENIED", "The SMTP authorization changed. Submit the operation again.");
    }
    return config.smtp;
  }
  private id(kind: "message" | "folder" | "tag" | "attachment" | "thread", ...parts: string[]) {
    return this.ctx.refs.id(this.ctx.account.id, kind, ...parts);
  }
  private async use<T>(handler: (client: ImapFlow) => Promise<T>) {
    const client = await connectImap(this.config().imap, this.auth, this.spendExternal);
    try { return await handler(client); }
    finally { client.close(); }
  }
  private async boxes(client: ImapFlow, { forAppend = false, allowPlainFallback = false } = {}) {
    const boxes = await listImapFolders(client, { allowPlainFallback });
    if (boxes.length > 5000) throw new MailcpError("SEARCH_INCOMPLETE", "The mailbox folder list exceeds its scan limit.");
    const roles = imapFolderRoles(boxes, { forAppend });
    return boxes.map(box => {
      const assigned = roles.get(box.path) ?? [];
      return { ...box, role: assigned[0] ?? "custom", roles: assigned };
    });
  }
  private async resolve(client: ImapFlow, destination: Destination,
    { boxes, allowPlainFallback = false, forAppend = false }: { boxes?: ImapFolder[]; allowPlainFallback?: boolean; forAppend?: boolean } = {}) {
    if (destination === "inbox") return "INBOX";
    if (typeof destination !== "string" && native(destination) === "INBOX") return "INBOX";
    const available = boxes ?? await this.boxes(client, { allowPlainFallback, forAppend });
    const byRole = (boxes: ImapFolder[], role: FolderRole) =>
      boxes.find(box => box.role === role) ?? boxes.find(box => box.roles.includes(role));
    // Prefer the same role target as a read, even if LIST returned a drop box first.
    let found: ImapFolder | undefined;
    if (typeof destination !== "string") found = available.find(box => box.path === native(destination));
    else if (destination !== "custom") {
      found = byRole(available, destination);
      if (forAppend && found && !selectable(found)) found = byRole(available.filter(selectable), destination) ?? found;
    }
    if (!found) {
      if (typeof destination === "string") unsupported("This special-use folder is not configured.");
      missing();
    }
    if (!forAppend && !selectable(found)) throw new UnselectableFolderError();
    return found.path;
  }
  private mapFolder(item: ImapFolder, boxes: ImapFolder[]): Folder {
    return {
      id: this.id("folder", item.path), account_id: this.ctx.account.id, name: item.name, path: item.path,
      parent_id: item.parentPath && boxes.some(value => value.path === item.parentPath) ? this.id("folder", item.parentPath) : null,
      role: item.role, type: "physical", total_count: item.status?.messages, unread_count: item.status?.unseen,
      capabilities: { write: item.path.toUpperCase() !== "INBOX" && selectable(item) ? "native" : "unsupported" },
    };
  }
  async listFolders(query: FolderQuery) {
    return this.use(async client => {
      const all = await this.boxes(client, { allowPlainFallback: !query.requireRoles });
      const parent = query.parent ? all.find(box => box.path === native(query.parent!)) : undefined;
      if (query.parent && !parent) missing();
      const candidates = query.selectableOnly ? all.filter(selectable) : all;
      const mapped = candidates.map(item => this.mapFolder(item, all));
      const filtered = mapped.filter(item => query.recursive
        ? !parent || item.path?.startsWith(parent.path + parent.delimiter)
        : item.parent_id === (query.parent ? this.id("folder", native(query.parent)) : null));
    return catalogPage(this.ctx.refs, filtered, query);
    });
  }
  async folder(ref: Destination, options?: { forAppend?: boolean; allowPlainFallback?: boolean; includeCounts?: boolean }) {
    return this.use(async client => {
      const forAppend = options?.forAppend;
      const allowPlainFallback = (ref === "inbox" || typeof ref !== "string") && options?.allowPlainFallback;
      const all = await this.boxes(client, { forAppend, allowPlainFallback });
      // A listed hierarchy node can have children without being a selectable mailbox.
      const path = typeof ref !== "string" ? native(ref) : await this.resolve(client, ref, { boxes: all, forAppend });
      const found = all.find(item => item.path === path);
      if (!found || !exists(found)) missing();
      if (forAppend) {
        requireExactPath(client, path);
        if (!allowPlainFallback) this.permissionBoxes = all;
        return this.mapFolder(found, all);
      }
      if (!selectable(found) || options?.includeCounts === false) return this.mapFolder(found, all);
      requireExactPath(client, path);
      try {
        return this.mapFolder({ ...found, status: await client.status(path, { messages: true, unseen: true }) || undefined }, all);
      } catch (error) {
        const reply = error as ImapFlowError | null;
        // LIST already supplied the folder. A refusal of optional STATUS
        // does not invalidate it, but connection and mailbox failures still do.
        const code = reply?.serverResponseCode?.toUpperCase();
        if (reply && !reply.authenticationFailed && !reply.code && !reply.mailboxMissing
          && (code === "NOPERM" || reply.responseStatus === "NO" && (!code || code === "CANNOT")
            || reply.responseStatus === "BAD" && !code)) {
          return this.mapFolder(found, all);
        }
        throw error;
      }
    });
  }

  async checkRestoreDestination(folder: Destination) {
    // Match transfer() even for append-only mailboxes and secondary roles.
    return this.use(async client => {
      const boxes = await this.boxes(client, { forAppend: true });
      const path = await this.resolve(client, folder, { boxes, forAppend: true });
      requireRestoreFolder(boxes.find(box => box.path === path));
      requireExactPath(client, path);
      this.permissionBoxes = boxes;
      return this.id("folder", path);
    });
  }

  async folderIdsForRoles(roles: readonly SharedFolderRole[], refresh = false) {
    if (refresh) this.permissionBoxes = undefined;
    const boxes = (await this.boxesForPermissions()).filter(selectable);
    const { confirmed } = imapPermissionRoles(boxes, roles);
    const primary: ReadonlySet<FolderRole> = new Set(roles);
    return boxes.filter(box => confirmed.has(box.path))
      .sort((first, second) => Number(primary.has(second.role)) - Number(primary.has(first.role)))
      .map(box => this.id("folder", box.path));
  }

  async resolveRoleFolders(roles: readonly SharedFolderRole[], refresh = false) {
    if (refresh) this.permissionBoxes = undefined;
    return this.permissionRoles(roles, await this.boxesForPermissions());
  }

  private permissionRoles(roles: readonly SharedFolderRole[], boxes: readonly ImapFolder[]) {
    const { confirmed, complete, known } = imapPermissionRoles(boxes, roles);
    return { confirmed: new Set([...confirmed].map(path => this.id("folder", path))), complete, isKnown: (id: string) => {
      try {
        const ref = this.ctx.refs.parse(id, "folder");
        return ref.account === this.ctx.account.id && ref.parts.length === 1 && known.has(native(ref));
      } catch { return false; }
    } };
  }

  private matchFolderRoles(roles: readonly SharedFolderRole[], boxes: readonly ImapFolder[]) {
    const selected: ReadonlySet<FolderRole> = new Set(roles);
    return boxes.filter(box => box.roles.some(role => selected.has(role))).map(box => this.id("folder", box.path));
  }

  async folderPaths(refs: readonly Ref<"folder">[]) {
    return new Map(refs.map(ref => [this.id("folder", native(ref)), native(ref)]));
  }

  async folderNames(refs: readonly Ref<"folder">[], refresh = false) {
    if (refresh) this.permissionBoxes = undefined;
    // Plain LIST supplies folder names. These results must never populate the role cache.
    const boxes = this.permissionBoxes ?? await this.use(async client =>
      (await this.boxes(client, { allowPlainFallback: true })).filter(selectable));
    return this.matchFolderNames(refs, boxes);
  }

  private matchFolderNames(refs: readonly Ref<"folder">[], boxes: readonly ImapFolder[]) {
    const paths = new Set(refs.map(native));
    return new Map(boxes.filter(box => paths.has(box.path)).map(box => [this.id("folder", box.path), box.name]));
  }

  private async boxesForPermissions() {
    this.permissionBoxes ??= await this.use(client => this.boxes(client));
    return this.permissionBoxes;
  }

  // One fresh directory per authorization check, shared by all rules on the open connection.
  private directory(client: ImapFlow, { forAppend = false, boxes }: { forAppend?: boolean; boxes?: ImapFolder[] } = {}): FolderDirectory {
    let current = boxes && Promise.resolve(boxes);
    const folders = () => current ??= this.boxes(client, { forAppend });
    return {
      folderIdsForRoles: async roles => this.matchFolderRoles(roles, await folders()),
      resolveRoleFolders: async roles => this.permissionRoles(roles, await folders()),
      folderNames: async refs => {
        // APPEND targets need not be selectable. Keep the full destination listing for name rules too.
        const boxes = await (current ?? this.boxes(client, { forAppend, allowPlainFallback: true }));
        return this.matchFolderNames(refs, boxes.filter(forAppend ? exists : selectable));
      },
    };
  }

  private async tagFolders(client: ImapFlow, filter: TagQuery["folderFilter"]) {
    const directory = await this.boxes(client, { allowPlainFallback: !filter?.requireRoles });
    const folders = directory.filter(selectable);
    if (!filter) return folders;
    const candidates = folders.map(folder => [this.id("folder", folder.path), folder] as const);
    const allowed = await filter.allowed(candidates.map(([id]) => id), {
      folderIdsForRoles: async roles => this.matchFolderRoles(roles, folders),
      resolveRoleFolders: async roles => this.permissionRoles(roles, directory),
      folderNames: async refs => this.matchFolderNames(refs, folders),
    });
    return candidates.filter(([id]) => allowed.has(id)).map(([, folder]) => folder);
  }

  private async openTagFolder(client: ImapFlow, path: string) {
    requireExactPath(client, path);
    try {
      const box = await client.mailboxOpen(path, { readOnly: true });
      if (!box) throw new MailcpError("UPSTREAM_UNAVAILABLE", "The IMAP folder could not be opened.");
      return box;
    } catch (error) {
      const reply = error as ImapFlowError | null;
      if (reply && !reply.code && !reply.authenticationFailed) {
        const { mailboxMissing, responseStatus, serverResponseCode } = reply;
        // EXAMINE can reject an inaccessible mailbox with an unqualified NO.
        if (serverResponseCode === "NOPERM" || serverResponseCode === "NONEXISTENT"
          || (!serverResponseCode && (mailboxMissing || responseStatus === "NO"))) return;
      }
      throw error;
    }
  }

  private tag(name: string): Tag {
    const key = name.toLowerCase();
    const system = key.startsWith("$");
    return { id: this.id("tag", key), account_id: this.ctx.account.id, name, system, type: "label",
      capabilities: { definition: "unsupported", assign: system ? "unsupported" : "native" } };
  }

  private tagFolderKey(path: string) {
    return /^[\x20-\x21\x23-\x5b\x5d-\x7e]{1,64}$/.test(path) ? `p:${path}` : `h:${this.ctx.refs.hash("imap-tag-folder", path)}`;
  }

  private tagFolderValidity(box: MailboxObject) {
    const validity = String(box.uidValidity);
    return /^\d{1,10}$/.test(validity) ? validity : this.ctx.refs.hash("imap-tag-uid-validity", validity);
  }

  private async verifiedTags(page: ImapTagPage, listed: ReadonlyMap<string, string>,
    open: (path: string) => Promise<MailboxObject | undefined>, checkCurrentNames = false) {
    const checked = new Map<number, boolean>();
    const items: Tag[] = [];
    for (const sources of page.items) {
      for (const [name, groups] of sources) {
        let readable = false;
        for (const group of groups) {
          let allowed = checked.get(group);
          if (allowed === undefined) {
            const [fingerprint, folders] = page.groups[group];
            allowed = false;
            for (const [key, validity] of folders) {
              const path = listed.get(key);
              if (path === undefined) continue;
              const box = await open(path);
              if (!box || this.tagFolderValidity(box) !== validity) continue;
              if (checkCurrentNames && this.ctx.refs.hash("imap-tag-flags", tagNames(box)) !== fingerprint) return;
              allowed = true;
              break;
            }
            if (checkCurrentNames && !allowed) return;
            checked.set(group, allowed);
          }
          if (allowed) { readable = true; break; }
        }
        if (!readable) continue;
        items.push(this.tag(name));
        break;
      }
    }
    return { items, cursor: page.cursor };
  }

  private async scanTags(listed: ReadonlyMap<string, string>, open: (path: string) => Promise<MailboxObject | undefined>): Promise<ImapTagCatalog> {
    const groups = new Map<string, { names: string[]; folders: ImapTagFolder[] }>();
    for (const [pathKey, path] of listed) {
      const box = await open(path);
      if (!box) continue;
      const names = tagNames(box);
      if (!names.length) continue;
      const key = JSON.stringify(names);
      const proof: ImapTagFolder = [pathKey, this.tagFolderValidity(box)];
      const group = groups.get(key);
      if (group) group.folders.push(proof);
      else groups.set(key, { names, folders: [proof] });
    }
    const proofs: ImapTagCatalog["groups"] = [];
    const keywords = new Map<string, Map<string, number[]>>();
    // Folders with the same tag spellings share a source group.
    for (const key of [...groups.keys()].sort()) {
      const group = groups.get(key)!;
      const index = proofs.length;
      proofs.push([this.ctx.refs.hash("imap-tag-flags", group.names), group.folders.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]);
      for (const name of group.names) {
        const keyword = name.toLowerCase();
        let variants = keywords.get(keyword);
        if (!variants) {
          variants = new Map();
          keywords.set(keyword, variants);
        }
        const sources = variants.get(name);
        if (sources) sources.push(index);
        else variants.set(name, [index]);
      }
    }
    const items = [...keywords.keys()].sort().map((key): ImapTagSources => {
      const variants = keywords.get(key)!;
      return [...variants.keys()].sort().map(name => [name, variants.get(name)!]);
    });
    return { groups: proofs, items };
  }

  async listTags(query: TagQuery) {
    if (query.type === "category") return { items: [] };
    const snapshot = query.imapSnapshot;
    const continuation = snapshot && query.cursor ? await snapshot.read(query.cursor) : undefined;
    const result = await this.use(async client => {
      // LIST checks lookup rights. EXAMINE checks current read access before serving cached tags.
      const listed = new Map((await this.tagFolders(client, query.folderFilter)).map(({ path }) => [this.tagFolderKey(path), path]));
      const open = (path: string) => this.openTagFolder(client, path);
      if (continuation) return { page: (await this.verifiedTags(continuation, listed, open))! };
      const recent = query.preferCached ? await snapshot?.recent(listed.keys()) : undefined;
      const examined = new Map<string, MailboxObject | undefined>();
      if (recent) {
        const page = await this.verifiedTags(recent, listed, async path => {
          const box = await open(path);
          examined.set(path, box);
          return box;
        }, true);
        if (page) return { page };
      }

      const catalog = await this.scanTags(listed, async path => {
        if (!examined.has(path)) return open(path);
        const box = examined.get(path);
        examined.delete(path);
        return box;
      });
      const tag = ([[name]]: ImapTagSources) => this.tag(name);
      if (!snapshot) return { page: catalogPage(this.ctx.refs, catalog.items.map(tag), query) };
      const items = catalog.items.slice(0, query.limit).map(tag);
      return { page: { items }, catalog, folderKeys: [...listed.keys()] };
    });
    if (snapshot && result.catalog && (result.catalog.items.length > query.limit || query.preferCached)) {
      const cursor = await snapshot.save(result.catalog, result.folderKeys, query.limit);
      return { ...result.page, cursor };
    }
    return result.page;
  }

  private mapMessage(box: MailboxObject, item: FetchMessageObject): Message {
    const flags = item.flags;
    const envelope = item.envelope;
    const keywords = flags && new Set([...flags].filter(value => validKeyword.test(value) && !value.startsWith("$"))
      .map(value => value.toLowerCase()));
    const starred = flags && Boolean(protocolFlag(flags, "\\Flagged"));
    return {
      id: this.id("message", box.path, String(box.uidValidity), String(item.uid)), account_id: this.ctx.account.id,
      folder_ids: [this.id("folder", box.path)], label_ids: keywords && [...keywords].map(value => this.id("tag", value)),
      subject: envelope?.subject ?? "", from: addresses(envelope?.from)[0], to: addresses(envelope?.to), cc: addresses(envelope?.cc),
      bcc: addresses(envelope?.bcc), reply_to: addresses(envelope?.replyTo),
      sent_at: dates(envelope?.date), received_at: dates(item.internalDate),
      is_read: flags && Boolean(protocolFlag(flags, "\\Seen")), is_flagged: starred, is_starred: starred,
      is_answered: flags && Boolean(protocolFlag(flags, "\\Answered")), is_draft: Boolean(protocolFlag(flags, "\\Draft")),
      is_forwarded: protocolFlag(box.permanentFlags, "$Forwarded") && flags ? Boolean(protocolFlag(flags, "$Forwarded")) : undefined,
      thread_id: item.threadId ? this.id("thread", item.threadId) : undefined,
      internet_message_id: envelope?.messageId, in_reply_to: envelope?.inReplyTo,
      has_attachments: item.bodyStructure ? whenAttachments(item.bodyStructure).length > 0 : undefined,
    };
  }

  async listMessages(query: MailQuery) {
    requireMessageQuery("imap", query);
    const filter = query.filter;
    return this.use(async client => {
      const search: SearchObject = {};
      // ImapFlow compiles a present boolean key with value undefined as UN<flag>.
      const flagged = filter.is_flagged ?? filter.is_starred;
      if (filter.is_read !== undefined) search.seen = filter.is_read;
      if (flagged !== undefined) search.flagged = flagged;
      if (filter.is_draft !== undefined) search.draft = filter.is_draft;
      if (filter.is_answered !== undefined) search.answered = filter.is_answered;
      if (filter.subject !== undefined) search.subject = filter.subject;
      if (filter.query !== undefined) search.text = filter.query;
      if (filter.after) search.since = new Date(Date.parse(filter.after) - 86_400_000);
      if (filter.before) search.before = new Date(Date.parse(filter.before) + 86_400_000);
      const and: SearchObject[] = [];
      if (query.content) and.push({ or: [{ subject: query.content }, { body: query.content }] });
      for (const field of ["from", "to", "cc"] as const) {
        const values = filter[field];
        if (values?.length === 1) search[field] = values[0];
        else if (values?.length) and.push({ or: values.map(value => ({ [field]: value })) });
      }
      for (const label of query.labels ?? []) {
        if (!validKeyword.test(native(label))) invalid("Invalid IMAP keyword.");
        and.push({ keyword: native(label) });
      }
      let thread = query.thread ? native(query.thread) : undefined;
      let replyId: string | undefined;
      const related = query.related;
      if (related) {
        const base = await readConversationSource(async () => {
          await this.open(client, related, true);
          return await client.fetchOne(related.parts[2], summary, uid) || missing();
        });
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
      const path = query.trashOnly ? await this.requireDeclaredTrash(client, query.folder && native(query.folder))
        : query.folder ? await this.resolve(client, query.folder, { allowPlainFallback: query.allowPlainFolderFallback }) : "INBOX";
      requireExactPath(client, path);
      let box: MailboxObject;
      try {
        box = await client.mailboxOpen(path, { readOnly: true });
      } catch (error) {
        const reply = error as ImapFlowError | null;
        if (query.content === undefined || reply?.responseStatus !== "NO" || reply.serverResponseCode || reply.code || reply.authenticationFailed) {
          throw error;
        }
        return { items: [], warnings: [{ code: reply.mailboxMissing ? "NOT_FOUND" : "SEARCH_INCOMPLETE",
          message: "The IMAP folder could not be opened." }] };
      }
      if (filter.is_forwarded !== undefined) {
        const forwarded = protocolFlag(box.permanentFlags, "$Forwarded");
        if (!forwarded) unsupportedFilter("is_forwarded");
        and.push(filter.is_forwarded ? { keyword: forwarded } : { unKeyword: forwarded });
      }
      if (and.length === 1) Object.assign(search, and[0]);
      else if (and.length) search.not = { or: and.map(condition => ({ not: condition })) };
      const boundary = query.cursor ? JSON.parse(query.cursor) as { version: string; high: number; search: number }
        : { version: String(box.uidValidity), high: box.uidNext - 1, search: imapSearchVersion };
      if (boundary.search !== imapSearchVersion) throw new MailcpError("CURSOR_EXPIRED", "Start the IMAP query again.");
      if (boundary.version !== String(box.uidValidity)) throw new MailcpError("STALE_REFERENCE", "The mailbox UIDVALIDITY changed.");
      if (!box.exists || boundary.high < 1) return { items: [] };
      const low = Math.max(1, boundary.high - 499);
      const found = await searchUids(client, { ...search, uid: `${low}:${boundary.high}` });
      const matching = found.sort((a, b) => b - a);
      const window = matching.slice(0, query.limit);
      const records = window.length ? await client.fetchAll(window, { ...summary, bodyStructure: filter.has_attachments !== undefined }, uid) : [];
      const output = records.sort((a, b) => b.uid - a.uid).map(item => this.mapMessage(box, item)).filter(item => {
        const date = Date.parse(item.received_at ?? "");
        return (!filter.after || date >= Date.parse(filter.after)) && (!filter.before || date < Date.parse(filter.before))
          && (filter.has_attachments === undefined || item.has_attachments === filter.has_attachments)
          && (!replyId || item.in_reply_to?.split(/\s+/).includes(replyId));
      });
      const high = matching.length > window.length ? window[window.length - 1] - 1 : low - 1;
      return { items: output, cursor: high > 0 ? JSON.stringify({ ...boundary, high }) : undefined,
        warnings: [{ code: "NATIVE_ORDER", message: "IMAP results are ordered by descending mailbox UID." }] };
    });
  }

  private async open(client: ImapFlow, ref: Ref<"message">, readOnly = false) {
    const [path, version, uid] = ref.parts;
    if (!/^\d+$/.test(version) || !/^[1-9]\d*$/.test(uid)) invalid("Invalid IMAP message identity.");
    requireExactPath(client, path);
    const box = await client.mailboxOpen(path, { readOnly });
    if (String(box.uidValidity) !== version) throw new MailcpError("STALE_REFERENCE", "The mailbox UIDVALIDITY changed.");
    if (!readOnly && box.readOnly) throw new MailcpError("PERMISSION_DENIED", "The IMAP folder is read-only.");
    // ImapFlow uses exact PERMANENTFLAGS membership after formatting the flags for STORE.
    if (!readOnly && box.permanentFlags) box.permanentFlags = new PermanentFlags(box.permanentFlags);
    return box;
  }
  private async openMessage(client: ImapFlow, ref: Ref<"message">, readOnly: boolean) {
    const box = await this.open(client, ref, readOnly);
    const item = await this.fetchMessage(client, ref);
    return { box, item, model: this.mapMessage(box, item) };
  }

  private async fetchMessage(client: ImapFlow, ref: Ref<"message">) {
    const item = await client.fetchOne(ref.parts[2], summary, uid);
    if (!item) missing();
    return item;
  }

  private async source(client: ImapFlow, ref: Ref<"message">, max: number, length?: number) {
    checkSize(length, max);
    const value = await client.fetchOne(ref.parts[2], { source: { start: 0, maxLength: max + 1 } }, uid);
    if (!value || !value.source) missing();
    checkSize(value.source.length, max);
    // A partial FETCH can still parse as a valid message with missing MIME parts.
    if (length !== undefined && value.source.length !== length) {
      throw new MailcpError("UPSTREAM_UNAVAILABLE", "IMAP returned a different message size than advertised.");
    }
    return value.source;
  }

  async messageMemberships(refs: readonly Ref<"message">[], omitDenied = false) {
    return this.use(async client => {
      const found = new Map<Ref<"message">, Pick<Message, "folder_ids">>();
      for (const group of Map.groupBy(refs, ref => JSON.stringify(ref.parts.slice(0, 2))).values()) {
        try {
          await this.open(client, group[0], true);
          const requested = new Map(group.map(ref => [Number(ref.parts[2]), ref]));
          const rows = await client.fetchAll([...requested.keys()], { uid: true }, uid);
          for (const row of rows) {
            const ref = requested.get(row.uid);
            if (ref) found.set(ref, { folder_ids: [this.id("folder", native(ref))] });
          }
        } catch (error) {
          if (!omitDenied || !["NOT_FOUND", "STALE_REFERENCE", "PERMISSION_DENIED"].includes(upstreamError(error).code)) throw error;
        }
      }
      return refs.map(ref => found.get(ref));
    });
  }

  private async fetchByFolder<T>(client: ImapFlow, refs: readonly Ref<"message">[], fetch: (ids: number[]) => Promise<Map<number, T>>) {
    const groups = Map.groupBy(refs, ref => JSON.stringify(ref.parts.slice(0, 2)));
    const found = new Map<Ref<"message">, T>();
    for (const group of groups.values()) {
      try {
        await this.open(client, group[0], true);
        const requested = Map.groupBy(group, ref => Number(ref.parts[2]));
        const rows = await fetch([...requested.keys()]);
        for (const [id, value] of rows) {
          for (const ref of requested.get(id) ?? []) found.set(ref, value);
        }
      } catch (error) {
        // A failed EXAMINE or FETCH must not discard other folders' results.
        if (client.usable === false || upstreamError(error).code === "REAUTH_REQUIRED") break;
      }
    }
    return refs.map(ref => found.get(ref));
  }

  async draftSenderNames(refs: readonly Ref<"message">[]) {
    const fromHeader = async (row: FetchMessageObject) => {
      if (!row.headers?.length) return;
      try {
        return mimeFrom(await parseMime(row.headers));
      } catch {
        return undefined;
      }
    };
    return this.use(client => this.fetchByFolder(client, refs, async ids => {
      const names = new Map<number, DraftSenderName>();
      const unresolved = new Set<number>();
      const rows = await client.fetchAll(ids, { uid: true, envelope: true, headers: ["From"] }, uid);
      const requested = new Set(ids);
      for (const row of rows) {
        if (!requested.has(row.uid)) continue;
        const from = await fromHeader(row);
        if (from) names.set(row.uid, from.name ?? null);
        else {
          const envelope = addresses(row.envelope?.from)[0];
          if (envelope) names.set(row.uid, envelope.name || { envelope: null });
          unresolved.add(row.uid);
        }
      }
      // An ENVELOPE name can differ from the actual From. Retry missing header
      // fields in one read-only batch while this folder is still selected.
      if (unresolved.size && client.usable !== false) {
        const missing = ids.filter(id => unresolved.has(id));
        const headers = await client.fetchAll(missing, { uid: true, headers: true }, uid).catch(() => []);
        for (const row of headers) {
          if (!unresolved.has(row.uid)) continue;
          const from = await fromHeader(row);
          if (from) names.set(row.uid, from.name ?? null);
        }
      }
      return names;
    }));
  }

  async reviewMessages(refs: readonly Ref<"message">[], attachments: boolean,
    allowed: (ids: string[], directory: FolderDirectory) => Promise<ReadonlySet<string>>) {
    return this.use(async client => {
      const rows = await this.fetchByFolder(client, refs, async ids => {
        const query = { uid: true, envelope: true, ...attachments ? { bodyStructure: true } : {} };
        const records = await client.fetchAll(ids, query, uid);
        return new Map(records.map(row => [row.uid, row]));
      });
      const folders = refs.map(ref => this.id("folder", native(ref)));
      // Verify the current directory after fetching, before exposing subjects or filenames.
      const visible = await allowed([...new Set(folders)], this.directory(client));
      return rows.map((row, index) => {
        if (!row || !visible.has(folders[index])) return;
        return { subject: row.envelope?.subject ?? "",
          attachments: attachments ? this.mapAttachments(refs[index], row.bodyStructure) : undefined };
      });
    });
  }

  async message(ref: Ref<"message">, request: MailRead) {
    return this.use(client => this.readMessage(client, ref, request));
  }

  private async readMessage(client: ImapFlow, ref: Ref<"message">, request: MailRead) {
    const { item, model } = await this.openMessage(client, ref, true);
    if (request.format !== "metadata" || request.headers) {
      if (request.format !== "metadata") {
        const raw = await this.source(client, ref, maxMime, item.size);
        const parsed = await parseMime(raw);
        if (model.is_draft) {
          Object.assign(model, mimeFields(model, parsed));
          model.reply_to = replyAddresses(parsed);
        }
        if (model.is_draft && request.draftReview) {
          const override = request.draftReview.body;
          const preview = draftBodyReview(parsed, { override, raw: !override });
          // Keep the original body in the source revision even when it is replaced.
          model.body = override ? draftBodyReview(parsed, { raw: true }).body : preview.body;
          request.draftReview.capture({
            ...preview,
            hasHtml: parsed.html !== undefined, calendarText: draftCalendarText(parsed),
            revision: createHash("sha256").update(raw).digest("hex"),
            files: mapMimeFiles(parsed, (file, id) => ({ name: file.filename || "attachment", id })),
          });
        } else model.body = presentBody(parsed.text, parsed.html, request.format);
        if (request.headers) model.headers = Object.fromEntries(parsed.headers.map(item => [item.key, item.value]));
        model.references = parsed.references?.split(/\s+/);
      } else {
        const meta = await client.fetchOne(ref.parts[2], { headers: messageHeaders }, uid);
        if (meta && meta.headers) {
          const parsed = await parseMime(meta.headers);
          model.headers = Object.fromEntries(parsed.headers.map(item => [item.key, item.value]));
          model.references = parsed.references?.split(/\s+/);
        }
      }
    }
    if (request.attachments) model.attachments = await this.attachmentList(client, ref);
    return model;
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

  private async requireDeclaredTrash(client: ImapFlow, path: string | undefined) {
    const folder = (await this.boxes(client)).find(box => box.path === path);
    if (!folder || !selectable(folder) || !imapPermissionRoles([folder], ["trash"]).complete) {
      invalid("The IMAP server has not declared this folder as trash.");
    }
    return folder.path;
  }

  async verifyMoveCopy(ref: Ref<"message">, folder: Ref<"folder">, beforeRead?: () => Promise<void>) {
    const [path, , messageUid] = ref.parts;
    if (path !== native(folder)) return false;
    return this.use(async client => {
      let box: MailboxObject;
      try {
        box = await this.open(client, ref, true);
      } catch (error) {
        const reply = error as ImapFlowError | null;
        if (reply?.serverResponseCode === "NOPERM"
          || (reply?.responseStatus === "NO" && !reply.serverResponseCode && !reply.mailboxMissing && !reply.code && !reply.authenticationFailed)) {
          return "unreadable" as const;
        }
        if (reply?.mailboxMissing || reply?.serverResponseCode === "NONEXISTENT") return false;
        throw error;
      }
      if (box.path !== path) return false;
      await beforeRead?.();
      const item = await client.fetchOne(messageUid, { uid: true, flags: true }, uid).catch((error: ImapFlowError) => {
        if (error.serverResponseCode === "NOPERM") return "unreadable" as const;
        throw error;
      });
      if (item === "unreadable") return item;
      if (!item || String(item.uid) !== messageUid || !item.flags) return false;
      return !protocolFlag(item.flags, "\\Deleted");
    });
  }

  async removeMovedMessage(ref: Ref<"message">, beforeRemove?: BeforeRemoveMessage) {
    await this.use(async client => {
      const box = await this.open(client, ref).catch(preparationFailure);
      if (beforeRemove) {
        await beforeRemove({
          readMessage: async () => this.mapMessage(box, await this.fetchMessage(client, ref)),
          ...this.directory(client),
        }).catch(preparationFailure);
      }
      await this.expungeMessage(client, ref);
    });
  }

  async appendMessage(folder: Ref<"folder">, message: MailImport, beforeAppend?: BeforeAppendMessage, lookup?: "names" | "roles") {
    return this.use(async client => {
      const path = native(folder);
      requireExactPath(client, path);
      const flags = [
        ...(message.is_read ? ["\\Seen"] : []), ...(message.is_starred || message.is_flagged ? ["\\Flagged"] : []),
        ...(message.is_answered ? ["\\Answered"] : []),
      ];
      const date = message.received_at ? new Date(message.received_at) : undefined;
      const raw = Buffer.from(message.data);
      if (lookup) {
        const boxes = await this.boxes(client, { forAppend: true, allowPlainFallback: lookup === "names" }).catch(preparationFailure);
        const box = boxes.find(item => item.path === path);
        if (!box) missing();
        this.permissionBoxes = boxes;
        await beforeAppend?.(this.mapFolder(box, boxes));
      } else {
        await beforeAppend?.();
      }
      const result = await client.append(path, raw, flags, date);
      if (!result) throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm APPEND.");
      const id = result.uid && result.uidValidity ? this.id("message", path, String(result.uidValidity), String(result.uid)) : undefined;
      return { id, accepted: true, resulting_ref: id ? "resolved" as const : "unresolved" as const };
    });
  }

  private mapAttachments(ref: Ref<"message">, structure?: MessageStructureObject): Attachment[] {
    return whenAttachments(structure).map(item => ({
      id: this.id("attachment", ...ref.parts, item.part!), message_id: this.id("message", ...ref.parts),
      name: item.dispositionParameters?.filename || item.parameters?.name || "attachment",
      mime_type: item.type, inline: item.disposition === "inline" || Boolean(item.id), content_id: item.id,
    }));
  }

  private async attachmentList(client: ImapFlow, ref: Ref<"message">): Promise<Attachment[]> {
    const record = await client.fetchOne(ref.parts[2], { bodyStructure: true }, uid);
    if (!record) missing();
    return this.mapAttachments(ref, record.bodyStructure);
  }

  async previewDraftInputs(sources: readonly DraftAttachmentSource[], checkFolders?: CheckAttachmentSources, append?: AppendPreview) {
    return this.readDraftParts(sources, checkFolders, async (client, source, file) =>
      fileIdentity(await this.downloadPart(client, source.message, source.ref, file, maxBinary), source.keepData), append);
  }

  async draftAttachments(sources: readonly DraftAttachmentSource[], maximum: number, checkFolders?: CheckAttachmentSources) {
    let remaining = maximum;
    return this.readDraftParts(sources, checkFolders, async (client, source, file) => {
      const binary = await this.downloadPart(client, source.message, source.ref, file, remaining);
      remaining -= binary.data.byteLength;
      return binary;
    });
  }

  private async readDraftParts<T>(sources: readonly DraftAttachmentSource[], checkFolders: CheckAttachmentSources | undefined,
    read: (client: ImapFlow, source: DraftAttachmentSource, file: Attachment) => T | Promise<T>, append?: AppendPreview) {
    const groups = Map.groupBy([...sources.entries()], ([, { message }]) => JSON.stringify(message.parts.slice(0, 2)));
    const folders = [...groups.values()].map(group => ({ folder_ids: [this.id("folder", native(group[0][1].message))] }));
    for (const { message, ref } of sources) {
      if (message.parts.length !== 3 || !/^[1-9]\d*$/.test(message.parts[2]) || ref.parts.length !== 4
        || message.parts.some((part, i) => part !== ref.parts[i])) missing();
    }
    return this.use(async client => {
      if (append) {
        const boxes = await this.boxes(client, { forAppend: true });
        for (const role of append.roles) await this.appendRole(client, role, boxes, append.check);
      }
      if (!sources.length) return [];
      await checkFolders?.(folders, this.directory(client));
      const results = new Array<T>(sources.length);
      for (const group of groups.values()) {
        await this.open(client, group[0][1].message, true);
        const catalog = new Map<string, Attachment>();
        const messages = new Map(group.map(([, { message }]) => [Number(message.parts[2]), message]));
        const ids = [...messages.keys()];
        for (let offset = 0; offset < ids.length; offset += 100) {
          const records = await client.fetchAll(ids.slice(offset, offset + 100), { uid: true, bodyStructure: true }, uid);
          for (const record of records) {
            const message = messages.get(record.uid);
            if (!message) continue;
            for (const file of this.mapAttachments(message, record.bodyStructure)) catalog.set(file.id, file);
          }
        }
        for (const [index, source] of group) {
          const file = catalog.get(this.id("attachment", ...source.ref.parts)) ?? missing("The attachment is unavailable.");
          results[index] = await read(client, source, file);
        }
      }
      await checkFolders?.(folders, this.directory(client));
      return results;
    });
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
      return this.downloadPart(client, ref, attach, metadata, max);
    });
  }

  private async downloadPart(client: ImapFlow, ref: Ref<"message">, attach: Ref<"attachment">, metadata: Attachment, max: number) {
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
  }

  private async appendRole(client: ImapFlow, role: FolderRole, boxes?: ImapFolder[], check?: CheckAppendFolder) {
    boxes ??= await this.boxes(client, { forAppend: true });
    const path = await this.resolve(client, role, { boxes, forAppend: true });
    requireExactPath(client, path);
    await check?.(this.directory(client, { forAppend: true, boxes }), this.id("folder", path));
    return path;
  }

  private async deliver(client: ImapFlow, server: Server, draft: Draft,
    extra: { inReplyTo?: string; references?: string[]; beforeSend?: BeforeSend }, check?: CheckAppendFolder) {
    requireRecipients(this.ctx.account, this.ctx.sendAllowlist, draft);
    const { warnings, sent } = await sendSmtp(server, this.auth, draft, extra);
    // After acceptance no IMAP failure may turn this into a retryable send.
    try {
      const boxes = await this.boxes(client, { forAppend: true, allowPlainFallback: !check });
      const path = await this.appendRole(client, "sent", boxes, check);
      if (boxes.some(box => box.path === path && selectable(box))) {
        try {
          // Some submission servers already file the message. EXAMINE/SEARCH
          // may be denied even when APPEND is permitted.
          await client.mailboxOpen(path, { readOnly: true });
          const found = await searchUids(client, { deleted: false, header: { "Message-ID": sent.messageId } });
          if (found.length) return { saved: true, warnings };
        } catch { /* Try APPEND on the same connection. */ }
      }
      // Stream transport keeps Bcc for the sender's copy. The SMTP transport omits it.
      const bytes = await mime(draft, { ...extra, sent });
      if (await client.append(path, bytes, ["\\Seen"])) return { saved: true, warnings };
    } catch { /* A lost APPEND response is also unconfirmed. */ }
    return { saved: false, warnings: [...warnings ?? [], {
      code: "SENT_COPY_UNCONFIRMED", message: "SMTP accepted the message. MailCP could not confirm a copy in Sent. Do not resend.",
    }] };
  }

  private async compose(client: ImapFlow, op: { mode: "draft" | "send" | "insert"; draft: Draft; destination?: Destination;
    isRead?: boolean; checkAppendFolder?: CheckAppendFolder },
    beforeSend?: BeforeSend, source?: Message) {
    const extra = { inReplyTo: source?.internet_message_id, references: source?.internet_message_id ? [...source.references ?? [], source.internet_message_id] : undefined };
    if (op.mode === "send") {
      const { warnings } = await this.deliver(client, this.smtpServer(), op.draft, { ...extra, beforeSend }, op.checkAppendFolder);
      return { accepted: true, resulting_ref: "unresolved" as const, warnings };
    }
    const bytes = await mime(op.draft, { ...extra, inserted: op.mode === "insert" });
    const destination = op.mode === "draft" ? "drafts" : op.destination ?? "inbox";
    let target: string;
    if (typeof destination === "string" && destination !== "inbox") {
      target = await this.appendRole(client, destination, undefined, op.checkAppendFolder).catch(preparationFailure);
    } else {
      target = destination === "inbox" ? "INBOX" : native(destination);
      requireExactPath(client, target);
      await op.checkAppendFolder?.(this.directory(client, { forAppend: true }), this.id("folder", target)).catch(preparationFailure);
    }
    const result = await client.append(target, bytes, op.mode === "draft" ? ["\\Draft"] : op.isRead ? ["\\Seen"] : []);
    if (!result) throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm APPEND.");
    const id = result.uid && result.uidValidity ? this.id("message", target, String(result.uidValidity), String(result.uid)) : undefined;
    return { id, resulting_ref: id ? "resolved" as const : "unresolved" as const };
  }

  private async replacementTrash(client: ImapFlow, path: string, model: Message, check: CheckReplacement) {
    const boxes = await this.boxes(client, { forAppend: true });
    const source = boxes.find(box => box.path === path);
    if (!source || !selectable(source) || model.is_draft || source.roles.some(role => ["sent", "drafts", "trash"].includes(role))) {
      invalid("Select a received IMAP message outside Sent, Drafts and Trash.");
    }
    if (!canExpunge(client) && !client.capabilities.has("MOVE")) unsupported("Moving the original requires MOVE or UIDPLUS.");
    const trash = await this.appendRole(client, "trash", boxes);
    await check(this.directory(client, { forAppend: true, boxes }), model, this.id("folder", trash));
    return trash;
  }

  async previewEdit(op: Extract<MailMutation, { action: "message_update" }>, html?: string) {
    return this.use(async client => {
      const { box, item, model } = await this.openMessage(client, op.message, true);
      checkSize(item.size, maxMime);
      if (op.checkReplacement) await this.replacementTrash(client, box.path, model, op.checkReplacement);
      else if (!model.is_draft || !canExpunge(client)) unsupported("Draft replacement requires a draft and UID-specific expunge.");
      replacementFlags(box, item, "preview");
      if (html === undefined) return;
      const mail = await parseMime(await this.source(client, op.message, maxMime, item.size));
      return reviewEditImages(mail, html);
    });
  }

  private async update(client: ImapFlow, op: Extract<MailMutation, { action: "message_update" }>) {
    const ref = op.message;
    const { box, item, model } = await this.openMessage(client, ref, false).catch(preparationFailure);
    const old = this.id("message", ...ref.parts);
    if (op.draft) {
      const trash = op.checkReplacement
        ? await this.replacementTrash(client, box.path, model, op.checkReplacement).catch(preparationFailure) : undefined;
      if (!op.checkReplacement && (!model.is_draft || !canExpunge(client))) unsupported("Draft replacement requires a draft and UID-specific expunge.");
      const flags = replacementFlags(box, item, "write");
      const value = await parseMime(await this.source(client, ref, maxMime, item.size).catch(preparationFailure));
      const bytes = await storedEditMime(model, value, op.draft, op.checkReplacement ? "received" : "draft", op.expectedEditRevision);
      if (op.checkReplacement && await this.replacementTrash(client, box.path, model, op.checkReplacement).catch(preparationFailure) !== trash) {
        throw new MailcpError("STALE_REFERENCE", "The trash destination changed before the replacement.");
      }
      const appended = await client.append(box.path, bytes, flags, op.checkReplacement ? item.internalDate : undefined);
      if (!appended) throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm APPEND.");
      const sameMailboxVersion = String(appended.uidValidity) === ref.parts[1];
      if (!appended.uid || !appended.uidValidity || (sameMailboxVersion && String(appended.uid) === ref.parts[2])) {
        throw new PartialMutation("The replacement has no confirmed ID. The original was not removed.",
          { previous_id: old, resulting_ref: "unresolved" });
      }
      const id = this.id("message", box.path, String(appended.uidValidity), String(appended.uid));
      const result = { id, previous_id: old, resulting_ref: "resolved" as const };
      if (!sameMailboxVersion) {
        throw new PartialMutation("The replacement was saved, but the original UID is no longer valid.", result);
      }
      try {
        // Draft edits also replace the stored message. Check both UIDs before
        // expunging a draft or moving a received message to Trash.
        const copy = await client.fetchOne(String(appended.uid), { uid: true, flags: true, size: true }, uid);
        if (!copy || copy.uid !== appended.uid || !matchesReplacementFlags(copy.flags, flags)
          || copy.size !== undefined && copy.size < bytes.length) {
          throw new Error("The replacement could not be verified.");
        }
        const current = await this.fetchMessage(client, ref);
        if (current.uid !== item.uid || current.modseq !== item.modseq || !matchesReplacementFlags(current.flags, flags)) {
          throw new Error("The source changed.");
        }
        if (op.checkReplacement) {
          if (trash === undefined || await this.replacementTrash(client, box.path, this.mapMessage(box, current), op.checkReplacement) !== trash) {
            throw new Error("The trash destination changed.");
          }
          await this.transferSelected(client, ref, trash, true);
        } else await this.expungeMessage(client, ref);
      } catch {
        throw new PartialMutation("The replacement was saved, but removal of the original could not be confirmed.", result);
      }
      return result;
    }
    requireMessageChanges("imap", op.flags, op);
    const flags = new Set(item.flags ?? []);
    const updates = flagUpdates(op.flags);
    for (const [flag, desired] of updates) {
      if (desired) {
        if (!protocolFlag(flags, flag)) flags.add(flag);
      } else if (desired === false) {
        const name = flag.toLowerCase();
        for (const current of flags) if (current.toLowerCase() === name) flags.delete(current);
      }
    }
    let replacement: ReadonlySet<string> | undefined;
    if (op.labels) {
      const permitted = (value: string) => validKeyword.test(value) && !value.startsWith("$") &&
        (box.permanentFlags?.has(value) || box.permanentFlags?.has("\\*") || protocolFlag(flags, value) !== undefined);
      const add = (op.labels.replace ?? op.labels.add ?? []).map(native);
      const remove = (op.labels.remove ?? []).map(native);
      if ([...add, ...remove].some(value => !permitted(value))) unsupported("The mailbox does not permit this keyword.");
      const additions = new Set(add.map(value => value.toLowerCase()));
      const removals = new Set(remove.map(value => value.toLowerCase()));
      if ([...additions].some(value => removals.has(value))) invalid("A keyword cannot be added and removed together.");
      if (op.labels.replace) replacement = additions;
      for (const name of additions) updates.set(name, true);
      for (const name of removals) updates.set(name, false);
      for (const flag of flags) {
        const key = flag.toLowerCase();
        if (removals.has(key) || (op.labels.replace && !additions.has(key) && permitted(flag))) flags.delete(flag);
      }
      for (const flag of add) if (!protocolFlag(flags, flag)) flags.add(flag);
    }
    const result = { id: old, previous_id: old, resulting_ref: "resolved" as const };
    if (item.modseq && !box.noModseq && client.enabled.has("CONDSTORE")) {
      if (!await this.conditionalStore(client, ref.parts[2], [...flags].filter(value => value.toLowerCase() !== "\\recent"), item.modseq)) {
        throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the flag update.");
      }
    } else {
      const add = [...flags].filter(value => !item.flags?.has(value));
      const remove = [...item.flags ?? []].filter(value => !flags.has(value));
      if (!add.length && !remove.length) return result;
      await this.changeFlags(client, ref.parts[2], add, remove);
    }
    const messageUid = Number(ref.parts[2]);
    const confirmed = await this.confirmFlagUpdates(client, [messageUid]);
    const failure = flagUpdateFailure(confirmed.find(value => value.uid === messageUid), updates, replacement);
    if (failure) throw failure;
    return result;
  }

  private async changeFlags(client: ImapFlow, targets: string | number[], add: string[], remove: string[]) {
    if (add.length && !await client.messageFlagsAdd(targets, add, uid)) {
      throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the flag update.");
    }
    if (!remove.length) return;
    // A rejected second STORE cannot undo the first one.
    try {
      if (!await client.messageFlagsRemove(targets, remove, uid)) {
        throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the flag update.");
      }
    } catch (error) {
      if (!add.length) throw error;
      throw new MailcpError("PARTIAL_FAILURE", "IMAP accepted the first flag change but did not confirm the second.");
    }
  }

  private async confirmFlagUpdates(client: ImapFlow, targets: number[]) {
    // STORE can acknowledge a missing UID or a change to only some requested flags.
    try {
      return await client.fetchAll(targets, { uid: true, flags: true }, uid);
    } catch {
      throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the flag update.");
    }
  }

  private async conditionalStore(client: ImapFlow, id: string, flags: string[], unchangedSince: bigint) {
    type StoreReply = { response?: ImapFlowError["response"] };
    const wire = client as unknown as { exec(command: string, args: unknown[], options?: unknown): Promise<StoreReply> };
    const exec = wire.exec;
    let modified = false;
    // ImapFlow reduces both tagged OK and NO to booleans and drops the response code.
    wire.exec = async (command, args, options) => {
      if (command !== "UID STORE") return exec.call(wire, command, args, options);
      try {
        const reply = await exec.call(wire, command, args, options);
        modified = imapResponseCode(reply.response) === "MODIFIED";
        return reply;
      } catch (error) {
        const reply = error as ImapFlowError | null;
        modified = reply?.serverResponseCode?.toUpperCase() === "MODIFIED" || imapResponseCode(reply?.response) === "MODIFIED";
        throw error;
      }
    };
    try {
      const stored = await client.messageFlagsSet(id, flags, { uid: true, unchangedSince });
      if (modified) throw new MailcpError("CONFLICT", "The IMAP flags changed. Read the message again.");
      return stored;
    } finally {
      wire.exec = exec;
    }
  }

  private async transfer(client: ImapFlow, op: Extract<MailMutation, { action: "message_move" | "message_copy" | "message_delete" | "trash_restore" | "trash_purge" }>) {
    const ref = op.message;
    const ordinary = op.action === "message_move" || op.action === "message_copy";
    const { box } = await this.openMessage(client, ref, op.action === "message_copy").catch(preparationFailure);
    const before = this.id("message", ...ref.parts);
    if (op.action === "trash_purge") {
      await this.requireDeclaredTrash(client, box.path).catch(preparationFailure);
      await this.expungeMessage(client, ref);
      return { previous_id: before, resulting_ref: "removed" as const };
    }
    const boxes = ordinary ? undefined : await this.boxes(client, { forAppend: true }).catch(preparationFailure);
    const inTrash = boxes?.find(item => item.path === box.path)?.roles.includes("trash");
    if (op.action === "trash_restore" && !inTrash) invalid("The message is not in the configured trash folder.");
    if (op.action === "message_delete" && inTrash) return { id: before, previous_id: before, resulting_ref: "resolved" as const };
    const dest = op.action === "message_delete" ? "trash" : op.destination;
    if (!dest) invalid("Specify a restore destination.");
    const path = ordinary && typeof dest === "object" ? native(dest)
      : await this.resolve(client, dest, { boxes, forAppend: true }).catch(preparationFailure);
    requireExactPath(client, path);
    if (op.action === "message_delete" && op.destination && path !== native(op.destination)) {
      throw new MailcpError("STALE_REFERENCE", "The trash destination changed before the move.");
    }
    if (op.action === "trash_restore") requireRestoreFolder(boxes?.find(item => item.path === path));
    if (op.action !== "message_copy" && path === box.path) return { id: before, previous_id: before, resulting_ref: "resolved" as const };
    return this.transferSelected(client, ref, path, op.action !== "message_copy");
  }

  private async transferSelected(client: ImapFlow, ref: Ref<"message">, path: string, move: boolean) {
    const before = this.id("message", ...ref.parts);
    const nativeMove = move && (client.capabilities.has("MOVE") || rev2Active(client));
    if (move && !nativeMove && !canExpunge(client)) {
      unsupported("IMAP MOVE or safe UIDPLUS fallback is required.");
    }
    // ImapFlow's emulated MOVE drops the COPYUID receipt if source cleanup fails.
    const result = nativeMove
      ? await client.messageMove(ref.parts[2], path, uid)
      : await client.messageCopy(ref.parts[2], path, uid);
    if (!result) throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the transfer.");
    const moved = result.uidMap?.get(Number(ref.parts[2]));
    const id = moved && result.uidValidity ? this.id("message", path, String(result.uidValidity), String(moved)) : undefined;
    const receipt = { id, previous_id: before, resulting_ref: id ? "resolved" as const : "unresolved" as const };
    if (move && !nativeMove) {
      try {
        await this.expungeMessage(client, ref);
      } catch {
        throw new PartialMutation("IMAP confirmed the copy, but removal of the original could not be confirmed.", receipt);
      }
    }
    return receipt;
  }

  async setFlags(refs: Ref<"message">[], flags: MailFlags) {
    requireMessageChanges("imap", flags);
    const desired = flagUpdates(flags);
    const add = [...desired].filter(([, value]) => value).map(([flag]) => flag);
    const remove = [...desired].filter(([, value]) => !value).map(([flag]) => flag);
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
        let dispatched = false;
        try {
          await this.open(client, refs[group[0]], false);
          const wanted = group.map(index => Number(refs[index].parts[2]));
          const records = await client.fetchAll(wanted, { uid: true }, uid);
          const existing = new Set(records.map(item => item.uid));
          const targets: number[] = [];
          for (const [index, value] of wanted.entries()) {
            if (existing.has(value)) targets.push(value);
            else results[group[index]] = missingFlagTarget();
          }
          let confirmed: Map<number, FetchMessageObject> | undefined;
          if (targets.length && desired.size) {
            dispatched = true;
            await this.changeFlags(client, targets, add, remove);
            confirmed = new Map((await this.confirmFlagUpdates(client, targets)).map(item => [item.uid, item]));
          }
          for (const index of group) {
            if (results[index]) continue;
            const ref = refs[index];
            const id = this.id("message", ...ref.parts);
            const messageUid = Number(ref.parts[2]);
            const failure = confirmed && flagUpdateFailure(confirmed.get(messageUid), desired);
            results[index] = failure ?? { id, previous_id: id, resulting_ref: "resolved" };
          }
        } catch (error) {
          for (const index of group) results[index] ??= upstreamError(error, dispatched);
        }
      }
      return results;
    });
  }

  private async prepareFolderRelocation(client: ImapFlow, op: FolderRelocation, preview?: ImapFolder[]) {
    const rules = op.folderRules ?? [];
    const boxes: ImapFolder[] = preview ?? await this.boxes(client, { allowPlainFallback: !relocationNeedsRoles(op) });
    const path = native(op.folder);
    const folder = managedFolder(boxes, path);
    requireExactPath(client, path);
    const sourceDelimiter = hierarchyDelimiter(folder.delimiter);
    const parent = op.action === "folder_update" ? folder.parentPath : op.parent ? native(op.parent) : "";
    if (parent === path || parent.startsWith(path + sourceDelimiter)) invalid("The mailbox cannot move below itself.");
    const delimiter = op.action === "folder_update" ? sourceDelimiter : destinationDelimiter(client, boxes, parent);
    if (delimiter !== sourceDelimiter && (folder.unlistedChildren ?? protocolFlag(folder.flags, "\\HasChildren"))) {
      unsupported("Cannot determine descendant paths across different mailbox delimiters.");
    }
    const name = op.action === "folder_update" ? folderName(op.name) : folder.name;
    const target = targetPath(client, parent, delimiter, name);
    if (target === path) return { path, target, sourceDelimiter, delimiter, after: boxes };
    const relocation = relocatedImapFolders(boxes, folder, target, delimiter);
    if (rules.length && !imapRenamePreservesPermissions(boxes, relocation, rules, id => {
      try {
        const ref = this.ctx.refs.parse(id, "folder");
        if (ref.account === this.ctx.account.id && ref.parts.length === 1 && this.id("folder", native(ref)) === id) return native(ref);
      } catch { /* A nonmatching reference cannot affect this mailbox. */ }
    })) {
      throw new MailcpError("PERMISSION_DENIED", "The folder change would alter the permitted mail scope.");
    }
    return { path, target, sourceDelimiter, delimiter: relocation.targetDelimiter, after: relocation.after };
  }

  private prepareFolderCreation(client: ImapFlow, op: Extract<DirectoryChange, { action: "folder_create" }>, boxes: ImapFolder[],
    occupied = new Set(boxes.filter(selectable).map(box => box.path))) {
    const parent = op.parent ? native(op.parent) : undefined;
    const delimiter = destinationDelimiter(client, boxes, parent);
    const path = targetPath(client, parent, delimiter, folderName(op.name));
    requireFreeMailbox(occupied, path);
    const prior = boxes.find(box => box.path === path);
    const mailbox = materializeImapFolder<ImapFolder>({ ...imapHierarchy(path, delimiter), pathAsListed: path,
      flags: new Set(), listed: true, subscribed: false, role: "custom", roles: [] }, prior);
    // Materializing an existing container does not grant new child rights.
    return { mailbox, parent, suppliesParent: !prior || !exists(prior) };
  }

  async checkDirectoryChanges(operations: readonly DirectoryChange[]) {
    // Only this read-only preview shares a LIST. A write always opens a fresh directory.
    return this.use(async client => {
      const needsRoles = operations.some(op => (op.action === "folder_move" || op.action === "folder_update") && relocationNeedsRoles(op));
      let boxes: ImapFolder[] = await this.boxes(client, { allowPlainFallback: !needsRoles });
      if (operations.length > 1 && (operations[0].action === "folder_move" || operations[0].action === "folder_update")) {
        // Moves and renames can both replace containers. Track unlisted
        // children separately so they survive a merge, while listed children
        // follow their simulated paths in relocatedImapFolders.
        const parents = new Set(boxes.filter(exists).map(box => box.parentPath));
        for (const box of boxes) {
          box.unlistedChildren = !parents.has(box.path) && !!protocolFlag(box.flags, "\\HasChildren");
        }
      }
      let occupied: Set<string> | undefined;
      const changes: ImapPathChange[] = [];
      for (const op of operations) {
        if (op.action === "folder_create") {
          occupied ??= new Set(boxes.filter(selectable).map(box => box.path));
          const { mailbox, parent, suppliesParent } = this.prepareFolderCreation(client, op, boxes, occupied);
          const { path, delimiter } = mailbox;
          occupied.add(path);
          changes.push([{ path, delimiter, parent, suppliesParent }]);
          boxes = boxes.filter(box => box.path !== path);
          boxes.push(mailbox);
        } else if (op.action === "tag_update" || op.action === "tag_create") unsupported("IMAP keywords have no independent definitions.");
        else {
          // A later item must resolve its original paths in the tree left by prior items.
          const { path, target, sourceDelimiter, delimiter, after } = await this.prepareFolderRelocation(client, op, boxes);
          changes.push([{ path, delimiter: sourceDelimiter }, { path: target, delimiter }]);
          boxes = after;
        }
      }
      return imapPathDependencies(changes);
    });
  }

  private async emptyFolder(client: ImapFlow, ref: Ref<"folder">, boxes: ImapFolder[]) {
    const path = native(ref);
    const folder = managedFolder(boxes, path);
    const delimiter = hierarchyDelimiter(folder.delimiter);
    requireExactPath(client, path);
    if (protocolFlag(folder.flags, "\\HasChildren") || boxes.some(item => item.path.startsWith(path + delimiter))) {
      unsupported("Only an empty IMAP folder can be deleted safely.");
    }
    const status = await client.status(path, { messages: true });
    if (!status || status.messages !== 0) {
      unsupported("Only an empty IMAP folder can be deleted safely.");
    }
    return path;
  }

  async checkFolderDeletionBatch(refs: readonly Ref<"folder">[]) {
    await this.use(async client => {
      const boxes = await this.boxes(client, { allowPlainFallback: true });
      for (const ref of refs) await this.emptyFolder(client, ref, boxes);
    });
  }

  async write(op: MailMutation, beforeSend?: BeforeSend) {
    return this.use(async client => {
      switch (op.action) {
        case "message_create": return this.compose(client, op, beforeSend);
        case "message_update": return this.update(client, op);
        case "message_reply":
        case "message_forward": {
          const model = await relatedSource(op, this.directory(client), () => this.readMessage(client, op.message, { format: "text" }));
          const reply = op.action === "message_reply";
          if (reply) requireReplyHeader(model);
          const draft = quoteMessage(relatedDraft(model, op.draft, reply, op.replyAll === true, this.ctx.account.address), model, reply);
          return this.compose(client, { ...op, draft }, beforeSend, reply ? model : undefined);
        }
        case "message_send": {
          const server = this.smtpServer();
          const { model, item } = await this.openMessage(client, op.message, true).catch(preparationFailure);
          if (!model.is_draft) invalid("Only a draft can be sent.");
          const raw = await this.source(client, op.message, maxMime, item.size).catch(preparationFailure);
          if (op.expectedDraftRevision && createHash("sha256").update(raw).digest("hex") !== op.expectedDraftRevision) {
            throw new MailcpError("CONFLICT", "The approved source changed. Request a new preview.");
          }
          const parsed = await parseMime(raw);
          const fields = mimeFields(model, parsed);
          const draftSenderName = (op.content?.from ?? fields.from)?.name ?? null;
          const expectedName = op.expectUnnamedEnvelope && !mimeFrom(parsed) ? null : op.expectedSenderName;
          const from = op.content?.from ?? senderAddress(this.ctx.account, fields.from, expectedName);
          const changes = { ...op.content, from };
          const sendDraft = { ...fields, ...changes, raw: await storedEditMime(model, parsed, changes, "delivery") };
          const { warnings, saved } = await this.deliver(client, server, sendDraft, {
            beforeSend: beforeSend && (() => beforeSend(draftSenderName)) }, op.checkAppendFolder);
          let cleanup = { code: "DRAFT_RETAINED", message: "SMTP accepted the message. MailCP left the original draft in place." };
          if (saved && canExpunge(client)) {
            try {
              const current = await this.openMessage(client, op.message, false);
              if (current.model.is_draft && current.item.size === item.size && current.item.modseq === item.modseq
                && Buffer.compare(await this.source(client, op.message, maxMime, current.item.size), raw) === 0) {
                await this.expungeMessage(client, op.message);
                return { previous_id: model.id, accepted: true, resulting_ref: "removed" as const, warnings };
              }
            } catch {
              cleanup = { code: "DRAFT_CLEANUP_UNCONFIRMED", message: "SMTP accepted the message. Removal of the original draft could not be confirmed." };
            }
          }
          return { previous_id: model.id, accepted: true, resulting_ref: "unresolved" as const, retainsSource: true,
            warnings: [...warnings ?? [], cleanup] };
        }
        case "message_move":
        case "message_copy":
        case "message_delete":
        case "trash_restore":
        case "trash_purge": return this.transfer(client, op);
        case "folder_copy": return unsupported("IMAP does not have atomic folder copying.");
        case "folder_update":
        case "folder_move": {
          const { path, target } = await this.prepareFolderRelocation(client, op).catch(preparationFailure);
          if (target !== path) {
            const renamed = await client.mailboxRename(path, target);
            if (renamed?.path !== path || renamed.newPath !== target) {
              throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the requested RENAME.");
            }
            this.permissionBoxes = undefined;
          }
          return { id: this.id("folder", target), previous_id: this.id("folder", path), resulting_ref: "resolved" as const };
        }
        case "folder_create": {
          const boxes = await this.boxes(client, { allowPlainFallback: true }).catch(preparationFailure);
          const { path } = this.prepareFolderCreation(client, op, boxes).mailbox;
          const value = await client.mailboxCreate(path);
          if (value?.created === false) throw new MailcpError("CONFLICT", "The mailbox already exists.");
          if (value?.path !== path || value.created !== true) {
            throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the requested CREATE.");
          }
          return { id: this.id("folder", value.path), resulting_ref: "resolved" as const };
        }
        case "folder_delete": {
          const boxes = await this.boxes(client, { allowPlainFallback: true }).catch(preparationFailure);
          const path = await this.emptyFolder(client, op.folder, boxes).catch(preparationFailure);
          const deleted = await client.mailboxDelete(path);
          if (deleted?.path !== path) throw new MailcpError("UNKNOWN_OUTCOME", "IMAP did not confirm the requested DELETE.");
          return { previous_id: this.id("folder", path), resulting_ref: "removed" as const };
        }
        case "tag_create":
        case "tag_update":
        case "tag_delete": return unsupported("IMAP keywords have no independent definitions.");
      }
    });
  }
}
