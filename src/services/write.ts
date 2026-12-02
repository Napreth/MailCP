import { senderAddress, type AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid, missing, unsupported } from "../domain/errors.ts";
import type { BatchOptions, Input, Selector } from "../domain/input.ts";
import type { Message } from "../domain/model.ts";
import {
  type Binary, type ClassificationChange, type Destination, type Draft, type MailMutation, type MailProvider,
  type MutationResult,
} from "../domain/provider.ts";
import type { Ref } from "../domain/references.ts";
import { requireRecipients } from "../domain/recipient-policy.ts";
import { allowsFolders, clientPermissionGroups, clientPermissions, folderPermissions, type Scope } from "../domain/scopes.ts";
import { maxBinary, presentBody, quoteMessage, relatedDraft } from "../providers/mime.ts";
import { cut } from "./budgets.ts";
import type { Context } from "./context.ts";
import { mailboxMoveFolder, mailboxMoveSource, moveBetweenMailboxes, requireMailboxDestination, requireMailboxMoveSource, type MoveDestination } from "./mailbox-move.ts";

export const mutating = [
  "message_create", "message_update", "message_send", "message_reply", "message_forward", "message_move", "message_copy", "message_delete",
  "folder_create", "folder_update", "folder_move", "folder_copy", "folder_delete", "tag_create", "tag_update", "tag_delete",
  "trash_restore", "trash_purge", "trash_empty",
] as const;
export type WriteTool = typeof mutating[number];
type WithoutOptions<T> = T extends unknown ? Omit<T, "options"> : never;
export type Operation = { [K in WriteTool]: { tool: K; args: WithoutOptions<Input<K>> } }[WriteTool];
export interface Target {
  accountId: string;
  authVersion: number;
  index: number;
  ordinal: number;
  ref?: string;
}
export interface Plan {
  operation: Operation;
  accountVersions: Record<string, number>;
  selectionId?: string;
  selectionRevision?: number;
  snapshots?: Record<string, string>;
  permissionRevision?: number;
  moveDestination?: MoveDestination;
}

type AddressInput = NonNullable<Input<"message_create">["items"][number]["to"]>[number];
type AttachmentInput = NonNullable<Input<"message_create">["items"][number]["attachments"]>[number];
type DestinationInput = Input<"message_move">["destination"];
type ComposeInput = {
  from?: AddressInput;
  to?: AddressInput[];
  cc?: AddressInput[];
  bcc?: AddressInput[];
  subject?: string;
  body?: Draft["body"];
  attachments?: AttachmentInput[];
};
interface Effect {
  account: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body_preview?: string;
  body_truncated?: boolean;
  quote_preview?: string;
  quote_truncated?: boolean;
  attachments?: string[];
  original_attachments?: string[];
}

export function writeRequest<T extends WriteTool>(tool: T, input: Input<T>) {
  const { options, ...args } = input as { options?: BatchOptions };
  return { operation: { tool, args } as Operation, options: options ?? {} };
}

export function operationSelector(operation: Operation): Selector | undefined {
  return "selector" in operation.args ? operation.args.selector as Selector : undefined;
}

function supplied<T>(value: T) {
  if (!Object.keys(value ?? {}).length) invalid("Specify at least one field to change.");
  return value;
}

export function appScopes(op: Operation, index: number): Scope[] {
  switch (op.tool) {
    case "message_create": return [{ draft: "mail.create", send: "mail.send", insert: "mail.insert" }[op.args.items[index].action] as Scope];
    case "message_update": return op.args.content ? ["mail.draft.edit"] : ["mail.modify"];
    case "message_send": return ["mail.send"];
    case "message_reply":
    case "message_forward": return [op.args.items[index].action === "send" ? "mail.send" : "mail.create", "mail.read"];
    case "message_move":
    case "message_delete": return ["mail.move"];
    case "message_copy": return ["mail.copy", "mail.read"];
    case "folder_copy": return ["folder.manage", "mail.copy", "mail.read"];
    case "folder_create":
    case "folder_update":
    case "folder_move":
    case "folder_delete": return ["folder.manage"];
    case "tag_create":
    case "tag_update":
    case "tag_delete": return ["tag.manage"];
    case "trash_restore": return ["trash.restore"];
    case "trash_purge":
    case "trash_empty": return ["trash.purge"];
  }
}

function moveFolder(ctx: Context, operation: Operation) {
  return operation.tool === "message_move" && "folder_id" in operation.args.destination
    ? ctx.parse(operation.args.destination.folder_id, "folder") : undefined;
}

function requiredScopes(op: Operation, index: number) {
  const required = appScopes(op, index);
  const selector = operationSelector(op);
  if (selector && selector.type !== "ids"
    || "items" in op.args && "attachments" in op.args.items[index] && op.args.items[index].attachments?.length
    || op.tool === "message_update" && op.args.content?.attachments?.length) {
    if (!required.includes("mail.read")) required.push("mail.read");
  }
  return required;
}

export async function requireOperation(ctx: Context, id: string, operation: Operation, index: number) {
  if (operation.tool !== "message_move" && operation.tool !== "message_delete" && operation.tool !== "trash_restore") return ctx.require(id, requiredScopes(operation, index));
  const folder = moveFolder(ctx, operation);
  if (folder && folder.account !== id) return requireMailboxMoveSource(ctx, id);
  const account = await ctx.require(id, ["mail.read"]);
  const moveScope = operation.tool === "trash_restore" ? "trash.restore" : "mail.move";
  const writeScope = account.provider === "gmail" ? "mail.insert" : "mail.copy";
  await ctx.require(id, [writeScope, moveScope]);
  return account;
}

function requiresConfirmation(op: Operation, count: number, confirmSend: boolean) {
  if (["trash_purge", "trash_empty"].includes(op.tool)) return true;
  if (op.tool === "message_delete") return count > 20;
  if (op.tool === "folder_delete") return op.args.recursive === true;
  const outgoing = outgoingCount(op, count);
  return outgoing > 0 && (confirmSend || outgoing > 1);
}

export function outgoingCount(op: Operation, count: number) {
  if (op.tool === "message_send") return count;
  if (op.tool === "message_create" || op.tool === "message_reply" || op.tool === "message_forward") {
    return op.args.items.filter(item => item.action === "send").length;
  }
  return 0;
}

export class Writer {
  private readonly context: Context;
  constructor(context: Context) { this.context = context; }

  async moveDestination(operation: Operation, sourceIds: string[]): Promise<MoveDestination | undefined> {
    const ctx = this.context;
    const folder = moveFolder(ctx, operation);
    if (!folder || !sourceIds.some(id => id !== folder.account)) return;
    const account = await requireMailboxDestination(ctx, folder.account);
    await mailboxMoveFolder(ctx, account, folder);
    return { accountId: account.id, authVersion: account.auth_version, sourceRemoval: "purge" };
  }

  async requiresConfirmation(op: Operation, count: number, accountIds: string[], targets: Target[], destination?: MoveDestination, readApproved = false) {
    const ctx = this.context;
    if (destination && ctx.needsConfirmation(destination.accountId, "write")) return true;
    const entries = targets.length ? targets : accountIds.map(accountId => ({ accountId, index: 0 }));
    if (entries.some(({ accountId, index }) => {
      const crossesMailboxes = destination && destination.accountId !== accountId;
      if (crossesMailboxes && !ctx.access.actionRules?.has(accountId)) return true;
      const required: Scope[] = crossesMailboxes ? ["mail.read", "trash.purge"] : requiredScopes(op, index);
      if (!crossesMailboxes && (op.tool === "message_move" || op.tool === "message_delete" || op.tool === "trash_restore")) {
        required.push("mail.read", "mail.insert");
      }
      return clientPermissions.some(group => !(readApproved && group === "read") && ctx.needsConfirmation(accountId, group)
        && clientPermissionGroups[group].some(scope => required.includes(scope)));
    })) return true;
    if (entries.every(({ accountId }) => ctx.access.actionRules?.has(accountId))) return false;
    if (op.tool === "message_move" && !destination && count > 20) {
      const destination = op.args.destination;
      if ("folder_role" in destination) return destination.folder_role === "trash";
      const folder = ctx.parse(destination.folder_id, "folder");
      const account = await ctx.require(folder.account, ["mail.move"]);
      return ctx.mail(account, provider => this.isTrashDestination(account, provider, folder));
    }
    return requiresConfirmation(op, count, ctx.env.SEND_CONFIRMATION !== "false");
  }

  validate(operation: Operation) {
    const selector = operationSelector(operation);
    if (operation.tool === "message_update") {
      if (!operation.args.set && !operation.args.labels && !operation.args.categories && !operation.args.content) invalid("Specify a message change.");
      if (operation.args.content && (selector?.type !== "ids" || operation.args.set || operation.args.labels || operation.args.categories)) {
        invalid("Edit draft content separately using explicit draft IDs.");
      }
      if (operation.args.content) supplied(operation.args.content);
      if (operation.args.set) supplied(operation.args.set);
      if (operation.args.labels) supplied(operation.args.labels);
      if (operation.args.categories) supplied(operation.args.categories);
    }
    if (operation.tool === "message_create") {
      const keys = operation.args.items.map(item => item.idempotency_key).filter(Boolean);
      if (new Set(keys).size !== keys.length) invalid("Each item idempotency key must be unique in the batch.");
      for (const item of operation.args.items) {
        if (item.action === "insert") {
          if (item.from || item.to || item.cc || item.bcc) invalid("A direct insert has a system sender and destination account.");
        } else if (item.is_read !== undefined || item.destination) invalid("Direct-insert fields require the insert action.");
      }
    }
    if (operation.tool === "tag_update") for (const item of operation.args.items) if (item.name === undefined && item.color === undefined) invalid("Specify a name or color.");
  }

  async targets(operation: Operation) {
    const ctx = this.context;
    let targets: { accountId: string; index: number; ref?: string }[];
    const from = (ids: string[], kind: Ref["kind"]) => [...new Set(ids)].map((ref, index) => ({ accountId: ctx.parse(ref, kind).account, index, ref }));
    const items = <T>(values: T[], pick: (value: T) => { accountId: string; ref?: string }) => values.map((value, index) => ({ ...pick(value), index }));
    const item = (id: string, kind: Ref["kind"]) => ({ accountId: ctx.parse(id, kind).account, ref: id });
    const selector = operationSelector(operation);
    if (selector) {
      if (selector.type !== "ids") return [];
      targets = from(selector.message_ids, "message");
    } else {
      switch (operation.tool) {
        case "message_create":
        case "folder_create":
        case "tag_create": targets = operation.args.items.map((value, index) => ({ accountId: value.account_id, index })); break;
        case "message_send": targets = from(operation.args.message_ids, "message"); break;
        case "message_reply":
        case "message_forward": targets = items(operation.args.items, value => item(value.message_id, "message")); break;
        case "folder_update":
        case "folder_move":
        case "folder_copy": targets = items<{ folder_id: string }>(operation.args.items, value => item(value.folder_id, "folder")); break;
        case "folder_delete": targets = from(operation.args.folder_ids, "folder"); break;
        case "tag_update": targets = items(operation.args.items, value => item(value.tag_id, "tag")); break;
        case "tag_delete": targets = from(operation.args.tag_ids, "tag"); break;
        default: targets = [];
      }
    }
    const out: Target[] = [];
    const folder = moveFolder(ctx, operation);
    for (const value of targets) {
      const account = await requireOperation(ctx, value.accountId, operation, value.index);
      if (!folder || folder.account === account.id) {
        await this.translate(operation, account, { ...value, authVersion: account.auth_version, ordinal: out.length }, false);
      }
      out.push({ ...value, authVersion: account.auth_version, ordinal: out.length });
    }
    return out;
  }

  async preview(operation: Operation, targets: Target[], count: number, moveDestination?: MoveDestination) {
    const ctx = this.context;
    const recipients: Effect[] = [];
    const snapshots: Record<string, string> = {};
    const accounts = new Set<string>();
    const folder = moveFolder(ctx, operation);
    for (const target of targets) {
      const account = await requireOperation(ctx, target.accountId, operation, target.index);
      accounts.add(account.address);
      if (operation.tool === "message_move" && folder && folder.account !== account.id) {
        await mailboxMoveSource(ctx, account, ctx.parse(target.ref!, "message", account.id), operation.args.source_folder_ids);
        continue;
      }
      const mutation = await this.authorizeFolders(account, await this.translate(operation, account, target, false));
      if (mutation.action === "folder_delete") {
        await ctx.mail(account, async provider => provider.checkFolderDeletion?.(mutation.folder, mutation.recursive));
      }
      const { data, hash } = await this.snapshot(operation, account, target);
      if (data) recipients.push(data);
      if (hash) snapshots[target.ordinal] = hash;
    }
    return { snapshots, preview: { operation: operation.tool, targets: count, accounts: [...accounts],
      sample: targets.slice(0, 5).map(item => item.ref ?? item.accountId),
      destination: operation.tool === "message_move" ? operation.args.destination : undefined,
      source_removal: moveDestination ? "permanent_delete" : undefined, effects: recipients } };
  }

  private async snapshot(op: Operation, account: AccountRecord, target: Target): Promise<{ data?: Effect; hash?: string; source?: Message }> {
    const ctx = this.context;
    const action = op.tool;
    const result = (data: Effect, extra?: unknown) =>
      ({ data, hash: extra === undefined ? undefined : ctx.refs.hash("preview", extra) });
    const policy = ctx.sendPolicy(account);
    const view = (input: Pick<ComposeInput, "from" | "to" | "cc" | "bcc" | "subject" | "body">, attachments?: string[]) => {
      const body = input.body && presentBody(input.body.type === "text" ? input.body.content : undefined,
        input.body.type === "html" ? input.body.content : undefined, "text").content;
      return {
        account: input.from?.address ?? account.address, to: input.to?.map(person => person.address),
        cc: input.cc?.map(person => person.address), bcc: input.bcc?.map(person => person.address),
        subject: input.subject, body_preview: body?.slice(0, 1000), body_truncated: body !== undefined && body.length > 1000, attachments,
      };
    };
    if (op.tool === "message_create") {
      const item = op.args.items[target.index];
      if (item.action === "send") requireRecipients(account, policy, item);
      return { data: view(item, await this.attachmentNames(account, item.attachments)), hash: undefined };
    }
    if (op.tool === "message_send" || op.tool === "message_reply" || op.tool === "message_forward") {
      const ref = ctx.parse(target.ref!, "message", account.id);
      if (op.tool === "message_send" && account.provider !== "imap") {
        return ctx.mail(account, async provider => {
          if (!provider.draftSnapshot) unsupported("The provider cannot take a consistent draft snapshot.");
          const draft = await provider.draftSnapshot(ref);
          return result(view(draft.message, draft.message.attachments?.map(item => item.name)), draft.revision);
        });
      }
      const nativeSend = account.provider === "outlook" && op.tool !== "message_send" && op.args.items[target.index].action === "send";
      const forwardsAttachments = account.provider === "outlook" && op.tool === "message_forward";
      const read = await ctx.mail(account, async provider => {
        const value = await provider.message(ref, {
          format: "text", attachments: op.tool === "message_send" || forwardsAttachments,
        });
        if (op.tool !== "message_send") {
          const folders = ctx.folderIds(account, value, true);
          ctx.requireFolders(await ctx.resolvedFolderRule(account, "read", provider, folders), folders, false);
        }
        return value;
      });
      const raw = [read.id, read.modified_at, read.internet_message_id, read.from, read.body, read.attachments, read.subject, read.to, read.cc, read.bcc, read.reply_to];
      if (op.tool === "message_send") {
        if (!read.is_draft) invalid("Only drafts can be sent.");
        requireRecipients(account, policy, read);
        return result(view(read, read.attachments?.map(item => item.name)), raw);
      }
      const item = op.args.items[target.index];
      const reply = action === "message_reply";
      const draft = relatedDraft(read, { ...item, attachments: undefined }, reply,
        "mode" in item && item.mode === "all", account.address);
      if (item.action === "send") requireRecipients(account, policy, draft);
      const quote = draft.body && quoteMessage({ body: { type: draft.body.type, content: "" } }, read, reply).body;
      const excerpt = quote?.content ? cut(presentBody(quote.type === "text" ? quote.content : undefined,
        quote.type === "html" ? quote.content : undefined, "text").content.trim(), 1600) : undefined;
      return { ...result({ ...view(draft, await this.attachmentNames(account, item.attachments)),
        quote_preview: excerpt?.content, quote_truncated: excerpt?.truncated,
        original_attachments: forwardsAttachments ? read.attachments?.map(file => file.name) : undefined,
      }, raw), source: nativeSend ? read : undefined };
    }
    return { data: undefined, hash: undefined };
  }

  private async attachmentNames(account: AccountRecord, attachments?: AttachmentInput[]) {
    if (!attachments?.length) return;
    const ctx = this.context;
    return ctx.mail(account, async provider => {
      const catalogs = new Map<string, Map<string, string>>();
      const names: string[] = [];
      for (const item of attachments) {
        let catalog = catalogs.get(item.message_id);
        if (!catalog) {
          const message = ctx.parse(item.message_id, "message", account.id);
          await ctx.checkMessage(account, provider, message);
          catalog = new Map((await provider.attachments(message)).map(file => [file.id, file.name]));
          catalogs.set(item.message_id, catalog);
        }
        const name = catalog.get(item.attachment_id);
        if (name === undefined) missing("The attachment is unavailable.");
        names.push(name);
      }
      return names;
    });
  }

  private destination(input: DestinationInput | undefined, account: string): Destination | undefined {
    return input && ("folder_id" in input ? this.context.parse(input.folder_id, "folder", account) : input.folder_role);
  }

  private async draft(input: ComposeInput, account: AccountRecord, read: boolean) {
    const ctx = this.context;
    let remaining = maxBinary;
    const { attachments, from, ...fields } = input;
    const files: Binary[] = [];
    for (const attachment of attachments ?? []) {
      if (attachment.source !== "existing") invalid("Select an attachment from an existing message.");
      const message = ctx.parse(attachment.message_id, "message", account.id);
      const ref = ctx.parse(attachment.attachment_id, "attachment", account.id);
      await ctx.require(account.id, ["mail.read"]);
      if (read) {
        const binary = await ctx.mail(account, async provider => {
          await ctx.checkMessage(account, provider, message);
          const file = await provider.attachment(message, ref, remaining);
          await ctx.checkMessage(account, provider, message);
          return file;
        });
        files.push(binary);
        remaining -= binary.data.byteLength;
      }
    }
    for (const file of files) {
      file.name = file.name.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 250) || "attachment";
      if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(file.mimeType)) file.mimeType = "application/octet-stream";
    }
    return { ...fields, ...(from ? { from: senderAddress(account, from) } : {}), attachments: attachments ? files : undefined } satisfies Draft;
  }

  private classifications(value: Input<"message_update">["labels"], account: string): ClassificationChange | undefined {
    const refs = (values?: string[]) => values?.map(id => this.context.parse(id, "tag", account));
    return value ? { add: refs(value.add), remove: refs(value.remove), replace: refs(value.replace) } : undefined;
  }

  private async translate(operation: Operation, account: AccountRecord, entry: Target, execute: boolean): Promise<MailMutation> {
    const ctx = this.context;
    const index = entry.index;
    const same = <K extends Ref["kind"]>(id: string, kind: K) => ctx.parse(id, kind, account.id);
    const target = <K extends Ref["kind"]>(kind: K) => same(entry.ref!, kind);
    const dest = (value?: DestinationInput) => this.destination(value, account.id);
    switch (operation.tool) {
      case "message_create": {
        const item = operation.args.items[index];
        const draft = await this.draft(item, account, execute);
        return { action: operation.tool, mode: item.action, draft: { ...draft,
          from: draft.from ?? senderAddress(account), subject: item.subject, body: item.body }, destination: dest(item.destination), isRead: item.is_read };
      }
      case "message_update": return {
        action: operation.tool, message: target("message"), flags: operation.args.set,
        labels: this.classifications(operation.args.labels, account.id), categories: this.classifications(operation.args.categories, account.id),
        draft: operation.args.content ? await this.draft(operation.args.content, account, execute) : undefined,
      };
      case "message_send": return { action: operation.tool, message: target("message") };
      case "message_reply":
      case "message_forward": {
        const item = operation.args.items[index];
        const { subject, from, to, cc, bcc, body, attachments } = item;
        const draft = await this.draft({ subject, from, to, cc, bcc, body, attachments }, account, execute);
        return { action: operation.tool, message: target("message"), mode: item.action, replyAll: "mode" in item && item.mode === "all",
          draft: { ...draft, from: draft.from ?? senderAddress(account) } };
      }
      case "message_move":
      case "message_copy": return { action: operation.tool, message: target("message"), destination: dest(operation.args.destination)!,
        sources: "source_folder_ids" in operation.args ? operation.args.source_folder_ids?.map(id => same(id, "folder")) : undefined };
      case "message_delete": return { action: operation.tool, message: target("message") };
      case "trash_purge":
      case "trash_empty": return { action: "trash_purge", message: target("message") };
      case "trash_restore": return { action: operation.tool, message: target("message"), destination: dest(operation.args.destination) };
      case "folder_create": {
        const item = operation.args.items[index];
        return { action: operation.tool, name: item.name, parent: item.parent_id ? same(item.parent_id, "folder") : undefined };
      }
      case "folder_update": return { action: operation.tool, folder: target("folder"), name: operation.args.items[index].name };
      case "folder_move":
      case "folder_copy": {
        const item = operation.args.items[index];
        return { action: operation.tool, folder: target("folder"), parent: item.parent_id ? same(item.parent_id, "folder") : undefined };
      }
      case "folder_delete": return { action: operation.tool, folder: target("folder"), recursive: operation.args.recursive === true };
      case "tag_create": return { action: operation.tool, ...operation.args.items[index] };
      case "tag_update": return { action: operation.tool, tag: target("tag"), name: operation.args.items[index].name, color: operation.args.items[index].color };
      case "tag_delete": return { action: operation.tool, tag: target("tag") };
    }
  }

  async apply(plan: Plan, entry: Target, jobId: string): Promise<MutationResult> {
    const { operation } = plan;
    const ctx = this.context;
    const version = plan.accountVersions[entry.accountId];
    const account = await requireOperation(ctx, entry.accountId, operation, entry.index);
    if (account.auth_version !== version) throw new MailcpError("PERMISSION_DENIED", "The account authorization changed.");
    const folder = moveFolder(ctx, operation);
    if (operation.tool === "message_move" && folder && folder.account !== account.id) {
      if (plan.moveDestination?.sourceRemoval !== "purge" || plan.moveDestination.accountId !== folder.account) {
        throw new MailcpError("PERMISSION_DENIED", "Submit a new cross-mailbox move for this destination.");
      }
      return moveBetweenMailboxes(ctx, { source: account, message: ctx.parse(entry.ref!, "message", account.id),
        sourceFolders: operation.args.source_folder_ids, destination: plan.moveDestination, folder,
        permissionRevision: plan.permissionRevision, jobId, ordinal: entry.ordinal });
    }
    const snapshot = plan.snapshots?.[entry.ordinal];
    if (snapshot && operation.tool === "message_send" && account.provider !== "imap") {
      const ref = ctx.parse(entry.ref!, "message", account.id);
      return ctx.mail(account, async provider => {
        if (!provider.draftSnapshot) unsupported("The provider cannot take a consistent draft snapshot.");
        const draft = await provider.draftSnapshot(ref);
        if (ctx.refs.hash("preview", draft.revision) !== snapshot) {
          throw new MailcpError("CONFLICT", "The approved source changed. Request a new preview.");
        }
        return draft.send();
      }, true);
    }
    const verified = snapshot ? await this.snapshot(operation, account, entry) : undefined;
    if (snapshot && verified?.hash !== snapshot) {
      throw new MailcpError("CONFLICT", "The approved source changed. Request a new preview.");
    }
    const mail = await this.translate(operation, account, entry, true);
    const checked = await this.authorizeFolders(account, mail);
    if (verified?.source && (checked.action === "message_reply" || checked.action === "message_forward")) checked.source = verified.source;
    if (checked.action === "message_create" && checked.mode === "insert" && checked.destination === "trash") unsupported("Direct insertion into trash is unavailable.");
    return ctx.mail(account, provider => provider.write(checked), true);
  }

  private async authorizeFolders(account: AccountRecord, op: MailMutation): Promise<MailMutation> {
    const ctx = this.context;
    const rule = (permission: typeof folderPermissions[number]) => {
      const rules = ctx.folderRules(account, permission);
      return rules.length ? rules : undefined;
    };
    const names = new Set(folderPermissions.flatMap(permission => rule(permission)?.flatMap(item => item.names ?? []) ?? []));
    if (op.action === "folder_copy" && (rule("read") || rule("write"))
      || account.provider === "imap" && (op.action === "folder_update" || op.action === "folder_move") && folderPermissions.some(rule)
      || account.provider === "gmail" && (op.action === "folder_delete" || op.action === "tag_delete")
        && (rule("read") || rule("state") || names.size)) {
      unsupported("This provider cannot enforce mail folder restrictions on that collection operation.");
    }
    const rename = op.action === "folder_update" ? { folder: op.folder, name: op.name }
      : account.provider === "gmail" && op.action === "tag_update" && op.name !== undefined
        ? { folder: { ...op.tag, kind: "folder" as const }, name: op.name } : undefined;
    if (names.size && rename) {
      await ctx.mail(account, async provider => {
        const id = ctx.refs.id(account.id, "folder", ...rename.folder.parts);
        const current = (await provider.folderNames([rename.folder])).get(id)?.normalize("NFC");
        const newName = (account.provider === "gmail" ? rename.name.slice(rename.name.lastIndexOf("/") + 1) : rename.name).normalize("NFC");
        if (current === undefined || current !== newName && (names.has(current) || names.has(newName))) ctx.folderDenied();
      });
    }
    if (op.action === "message_move" || op.action === "message_delete" || op.action === "trash_restore" || op.action === "message_copy") {
      const restrictedSource = op.action !== "message_copy" && rule("move");
      const target = op.action === "message_delete" ? "trash"
        : op.action === "trash_restore" && account.provider !== "gmail" ? op.destination ?? "inbox" : op.destination;
      const sources = op.action === "message_move" ? op.sources?.map(ref => ctx.refs.id(account.id, "folder", ...ref.parts)) : undefined;
      const checkSource = Boolean(restrictedSource || rule("read") || sources && account.provider !== "gmail");
      const explicitMove = op.action === "message_move" && typeof target === "object";
      if (!checkSource && !rule("write") && !explicitMove) {
        return op.action === "message_move" && target === "trash" ? { action: "message_delete", message: op.message } : op;
      }
      return ctx.mail(account, async provider => {
        const destination = await this.writeDestination(account, provider, target);
        const trash = op.action === "message_delete" || op.action === "message_move" && await this.isTrashDestination(account, provider, op.destination);
        if (checkSource) {
          const source = await provider.message(op.message, { format: "metadata" });
          const readIds = ctx.folderIds(account, source, true);
          ctx.requireFolders(await ctx.resolvedFolderRule(account, "read", provider, readIds), readIds, false);
          if (sources?.some(id => !readIds.includes(id))) invalid("The source folder no longer matches.");
          const affected = !trash && account.provider === "gmail" && sources?.length ? sources
            : ctx.folderIds(account, source, !!restrictedSource && restrictedSource.some(item => item.mode === "except"));
          if (restrictedSource) ctx.requireFolders(await ctx.resolvedFolderRule(account, "move", provider, affected), affected);
        }
        return trash ? { action: "message_delete", message: op.message } : destination ? { ...op, destination } : op;
      });
    }
    if (op.action === "message_create" && op.mode !== "send" && rule("write")) {
      const fallback = op.mode === "draft" ? "drafts" : "inbox";
      const destination = await ctx.mail(account, provider => this.writeDestination(account, provider, op.destination ?? fallback));
      return op.mode === "insert" ? { ...op, destination } : op;
    }
    if (op.action === "message_update") {
      const permission = op.draft ? "modify" : "state";
      if (rule(permission) || account.provider === "gmail" && op.labels && rule("read")) await ctx.mail(account, async provider => {
        const source = await provider.message(op.message, { format: "metadata" });
        const folders = ctx.folderIds(account, source, rule(permission)?.some(item => item.mode === "except"));
        ctx.requireFolders(await ctx.resolvedFolderRule(account, permission, provider, folders), folders);
        if (account.provider === "gmail" && op.labels && rule("read")) {
          const before = ctx.folderIds(account, source, true);
          const ids = (refs?: Ref<"tag">[]) => refs?.map(ref => ctx.refs.id(account.id, "folder", ...ref.parts)) ?? [];
          const remove = op.labels.replace ? ids((source.label_ids ?? []).map(id => ctx.parse(id, "tag", account.id))
            .filter(ref => !["INBOX", "DRAFT", "SENT", "TRASH", "SPAM", "STARRED", "UNREAD", "IMPORTANT", "CHAT"].includes(ref.parts[0])))
            : ids(op.labels.remove);
          const next = ctx.folderIds(account, { folder_ids: [...source.folder_ids.filter(id => !remove.includes(id)), ...ids(op.labels.replace ?? op.labels.add)] }, true);
          const readRule = await ctx.resolvedFolderRule(account, "read", provider, [...before, ...next]);
          if (!allowsFolders(readRule, before) && allowsFolders(readRule, next)) ctx.folderDenied();
        }
      });
    }
    if (op.action === "trash_purge" && rule("purge")) {
      await ctx.mail(account, provider => ctx.checkMessage(account, provider, op.message, "purge"));
    }
    if ((op.action === "message_reply" || op.action === "message_forward") && (rule("read") || op.mode === "draft" && rule("write"))) {
      await ctx.mail(account, async provider => {
        await ctx.checkMessage(account, provider, op.message);
        if (op.mode === "draft") await this.writeDestination(account, provider, "drafts");
      });
    }
    return op;
  }

  private async writeDestination(account: AccountRecord, provider: MailProvider, destination?: Destination) {
    const ctx = this.context;
    if (!ctx.folderRules(account, "write").length) return destination;
    if (!destination) unsupported("The provider does not expose a restore destination to check.");
    const folder = await provider.folder(destination);
    ctx.rememberFolderName(folder);
    ctx.requireFolders(await ctx.resolvedFolderRule(account, "write", provider, [folder.id]), [folder.id]);
    return ctx.parse(folder.id, "folder", account.id);
  }

  private async isTrashDestination(account: AccountRecord, provider: MailProvider, destination: Destination) {
    if (typeof destination === "string") return destination === "trash";
    const id = this.context.refs.id(account.id, "folder", ...destination.parts);
    return (await provider.folderIdsForRoles(["trash"])).includes(id);
  }
}
