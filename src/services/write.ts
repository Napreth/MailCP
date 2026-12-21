import { activeGrant } from "../auth/grants.ts";
import { displayAddress, effectiveSenderName, senderAddress, type AccountRecord } from "../domain/account.ts";
import { DispatchCancelled, DispatchCheckUnavailable, MailcpError, invalid, missing, searchPageLimit, unsupported } from "../domain/errors.ts";
import type { BatchOptions, Input, Selector } from "../domain/input.ts";
import type { FolderRole, Message } from "../domain/model.ts";
import {
  type Binary, type CheckAttachmentSources, type CheckDraftFolder, type ClassificationChange, type Destination, type DirectoryChange, type Draft, type MailMutation, type MailProvider,
  type MutationResult, native,
} from "../domain/provider.ts";
import type { Ref } from "../domain/references.ts";
import { requireRecipients } from "../domain/recipient-policy.ts";
import { freeWorkflowSubrequests } from "../env.ts";
import { allowsFolders, clientPermissionGroups, clientPermissions, folderPermissions, type FolderRule, type Scope } from "../domain/scopes.ts";
import { cut, shorten } from "../domain/text.ts";
import { nativeCapability, requireMessageChanges, requireTagType, requireUpstreamScopes } from "../providers/capabilities.ts";
import { imapFolderLookup, supportsQueryRole } from "../providers/folder-roles.ts";
import { gmailFolderName, gmailInsertLabel, gmailMoveLabels, requireGmailCategories, requireGmailMoveSource, requireGmailRestore } from "../providers/gmail.ts";
import { aiFrom, checkSize, maxBinary, mime, presentBody, quoteMessage, recipientCheck, relatedDraft, requireReplyHeader } from "../providers/mime.ts";
import { maxOutlookAttachments, maxOutlookForwardBody, requireCategoryUpdate, requireOutlookPhysicalFolder } from "../providers/outlook.ts";
import { loadForwardMime, storeForwardMime, temporaryBucket, type ForwardResource } from "../storage/resources.ts";
import type { Context } from "./context.ts";
import { mailboxMoveSource, mailboxMoveSourceScopes, moveBetweenMailboxes, requireMailboxDestination,
  requireMailboxMoveSource, requireMailboxMoveSourceSupport, requireMoveFolders, type MoveDestination } from "./mailbox-move.ts";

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
  senderName?: string | null;
  smtpVersion?: number;
  index: number;
  ordinal: number;
  ref?: string;
}
export interface Plan {
  operation: Operation;
  accountVersions: Record<string, number>;
  permissionRevision: number;
  senderNames?: Record<string, string | null>;
  draftSenderNames?: Record<number, string | null>;
  smtpVersions?: Record<number, number>;
  selectionId?: string;
  snapshots?: Record<string, string>;
  directoryDependencies?: Record<number, number[]>;
  forwardFiles?: Record<number, ForwardResource>;
  moveDestination?: MoveDestination;
}

export function requirePermissionRevision(plan: Plan, revision: number) {
  if (plan.permissionRevision !== revision) {
    throw new MailcpError("PERMISSION_DENIED", "The client permissions changed. Submit the operation again.");
  }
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
export interface Effect {
  account: string;
  senderMailbox?: string;
  senderName?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string[];
  subject?: string;
  body_preview?: string;
  body_truncated?: boolean;
  quote_preview?: string;
  quote_truncated?: boolean;
  attachments?: string[];
  original_attachments?: string[];
  draftFiles?: string[];
  originalFiles?: string[];
}

export function writeRequest<T extends WriteTool>(tool: T, input: Input<T>) {
  const { options, ...args } = input as { options?: BatchOptions };
  return { operation: { tool, args } as Operation, options: options ?? {} };
}

export function operationSelector(operation: Operation): Selector | undefined {
  return "selector" in operation.args ? operation.args.selector as Selector : undefined;
}

export function isOutlookForwardSend(operation: Operation, index: number, account: AccountRecord) {
  return operation.tool === "message_forward" && account.provider === "outlook" && operation.args.items[index].action === "send";
}

export function requireSmtpVersion(plan: Plan, index: number, ordinal: number, version?: number | null) {
  if (appScopes(plan.operation, index).includes("mail.send") && (version == null || plan.smtpVersions?.[ordinal] !== version)) {
    throw new MailcpError("PERMISSION_DENIED", "The SMTP authorization changed. Submit the operation again.");
  }
}

function usesDefaultSenderName(operation: Operation, index: number, provider: AccountRecord["provider"]) {
  // Gmail sends the stored draft MIME with its original From header.
  return !(operation.tool === "message_send" && provider === "gmail") && appScopes(operation, index).includes("mail.send");
}

export function requireSendingName(plan: Plan, index: number, accountId: string, provider: AccountRecord["provider"],
  name?: string | null, dispatch?: { draftSenderName?: string | null }) {
  const op = plan.operation;
  if (!usesDefaultSenderName(op, index, provider)) return;
  const submittedDraft = op.tool === "message_send" ? plan.draftSenderNames?.[index] : undefined;
  const requested = op.tool === "message_create" || op.tool === "message_reply" || op.tool === "message_forward"
    ? op.args.items[index].from?.name : submittedDraft ?? undefined;
  const original = plan.senderNames?.[accountId];
  let current = requested;
  if (submittedDraft !== undefined) {
    if (dispatch) {
      if (dispatch.draftSenderName === undefined) throw new MailcpError("CONFLICT", "The draft sender could not be verified.");
      current = dispatch.draftSenderName ?? undefined;
    } else if (original != null && name == null && !plan.snapshots) {
      // Defer the preflight decision until the provider reads the draft used for delivery.
      return;
    }
  }
  if (original === undefined || effectiveSenderName(original, requested) !== effectiveSenderName(name, current)) {
    throw new MailcpError("CONFLICT", "The sending name changed. Submit the operation again.");
  }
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

export function isDirectoryChange(operation: Operation) {
  return operation.tool === "folder_create" || operation.tool === "folder_update" || operation.tool === "folder_move"
    || operation.tool === "tag_create" || operation.tool === "tag_update";
}

export function messagePreviewPermission(operation: Operation) {
  if (operationSelector(operation)?.type !== "ids") return;
  switch (operation.tool) {
    case "message_update": return operation.args.content ? "modify" : "state";
    case "message_copy": return "read";
    case "trash_purge": return "purge";
    case "message_move":
    case "message_delete":
    case "trash_restore": return "move";
  }
}

type PreviewPermission = NonNullable<ReturnType<typeof messagePreviewPermission>>;
type PreviewSource = Pick<Message, "folder_ids" | "label_ids">;
interface FolderPreview {
  source?: PreviewSource;
  names?: ReadonlyMap<string, string>;
  // A single explicit message operation has one destination per mailbox.
  destinations?: Map<string, Destination>;
}

// Explicit IDs and INBOX can be addressed directly. Other roles need a live LIST.
export function imapAppendRole(item: { action: string; destination?: DestinationInput }) {
  if (item.action === "draft") return "drafts";
  if (item.action === "insert" && item.destination && "folder_role" in item.destination
    && item.destination.folder_role !== "inbox") return item.destination.folder_role;
}

export function transferRole(operation: Operation) {
  if (operation.tool === "message_delete") return "trash";
  if (operation.tool !== "message_move" && operation.tool !== "message_copy" && operation.tool !== "trash_restore") return;
  const dest = operation.args.destination;
  if (dest && "folder_role" in dest) return dest.folder_role;
}

function imapTransferRole(operation: Operation) {
  const role = transferRole(operation);
  // A restore also has to rule out a secondary trash role on the destination.
  if (role !== "inbox" || operation.tool === "trash_restore") return role;
}

function requireImapRole(role: FolderRole) {
  if (!supportsQueryRole("imap", role)) unsupported("IMAP cannot resolve this folder role. Use a folder ID instead.");
}

function requireRestoreDestination(account: AccountRecord, destination?: Destination) {
  if (account.provider === "gmail") return requireGmailRestore(destination);
  if (!destination) invalid("Specify a restore destination.");
  if (destination === "trash") {
    if (account.provider === "outlook") invalid("Specify a destination outside the deleted-items folder.");
    unsupported("Select a normal mailbox as destination.");
  }
}

export function folderCopyChecksNewFolders(rules: readonly FolderRule[]) {
  return rules.some(rule => rule.mode === "only" || rule.names?.length);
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

function requireDraftAccess(account: AccountRecord, operation: Operation) {
  if (operation.tool === "message_send" && nativeCapability(account, "message_send") === "unsupported") {
    unsupported("Sending an existing draft requires upstream permission to read the draft and send mail.");
  }
}

export async function requireOperation(ctx: Context, id: string, operation: Operation, index: number) {
  const folder = moveFolder(ctx, operation);
  if (folder && folder.account !== id) return requireMailboxMoveSource(ctx, id);
  const account = await ctx.require(id, requiredScopes(operation, index));
  requireDraftAccess(account, operation);
  return account;
}

export class Writer {
  private readonly context: Context;
  private readonly submissionChecks = new WeakMap<Operation, Map<string, AccountRecord>>();
  constructor(context: Context) { this.context = context; }

  async submissionAccounts(operation: Operation, targets: readonly Pick<Target, "accountId" | "index">[]) {
    const ctx = this.context;
    let accounts = this.submissionChecks.get(operation);
    if (!accounts) {
      accounts = new Map();
      this.submissionChecks.set(operation, accounts);
    }
    const folder = moveFolder(ctx, operation);
    const checks = targets.map(({ accountId, index }) => {
      const crossMailbox = folder !== undefined && folder.account !== accountId;
      const scopes = crossMailbox ? mailboxMoveSourceScopes : requiredScopes(operation, index);
      return { accountId, scopes, crossMailbox, key: JSON.stringify([accountId, [...scopes].sort()]) };
    });
    const pending = new Map(checks.filter(check => !accounts.has(check.key)).map(check => [check.key, check]));
    const required = [...pending.values()];
    const validated = await ctx.accounts.requireMany(ctx.access, required);
    required.forEach(({ key, crossMailbox, scopes }, index) => {
      const account = validated[index];
      if (crossMailbox) {
        requireMailboxMoveSourceSupport(account);
        if (operation.tool === "message_move") {
          for (const id of operation.args.source_folder_ids ?? []) ctx.parse(id, "folder", account.id);
        }
      } else requireUpstreamScopes(account, scopes);
      requireDraftAccess(account, operation);
      if (!crossMailbox) this.validateLocalOperation(operation, account, account.id);
      accounts.set(key, account);
    });
    return checks.map(({ key }) => accounts.get(key)!);
  }

  validateQueryOperation(operation: Operation, accounts: AccountRecord[]) {
    if (!accounts.length) return;
    const folder = moveFolder(this.context, operation);
    // Mixed queries can match only transfers or only one provider. Wait for
    // the actual targets unless the same validation applies to every match.
    const first = accounts[0];
    if (accounts.every(account => account.provider === first.provider && (!folder || folder.account === account.id))) {
      this.validateLocalOperation(operation, first, accounts.length === 1 ? first.id : undefined);
    }
  }

  private validateLocalOperation(operation: Operation, account: AccountRecord, accountId?: string) {
    if (operation.tool === "message_update") {
      if (account.provider === "gmail" && operation.args.categories) {
        requireGmailCategories(this.classifications(operation.args.categories, accountId)!);
      }
      return requireMessageChanges(account.provider, operation.args.set, operation.args);
    }
    if (operation.tool === "folder_copy" && account.provider !== "outlook") unsupported("This provider cannot copy folders.");
    if (operation.tool !== "message_move" && operation.tool !== "message_copy" && operation.tool !== "trash_restore") return;
    if (operation.tool === "message_move" && account.provider === "gmail") {
      this.gmailMove(operation, accountId);
      return;
    }
    // A selection may defer translation until dispatch. A folder ID still
    // has to belong to every same-mailbox source that would use it.
    if (operation.tool === "message_move" && accountId) {
      for (const id of operation.args.source_folder_ids ?? []) this.context.parse(id, "folder", accountId);
    }
    const destination = this.destination(operation.args.destination, accountId);
    if (account.provider === "imap" && typeof destination === "string") requireImapRole(destination);
    if (operation.tool === "trash_restore") requireRestoreDestination(account, destination);
    if (account.provider === "outlook" && destination) requireOutlookPhysicalFolder(destination);
  }

  // These references are shared by every message in a mailbox, including saved selections.
  needsRolePreview(operation: Operation, account: AccountRecord) {
    return account.provider === "imap" && !!imapTransferRole(operation) || this.context.folderRules(account, "write").length > 0;
  }

  async checkMailboxPreview(operation: Operation, account: AccountRecord) {
    const ctx = this.context;
    if (operation.tool === "trash_restore" && operation.args.destination
      && (account.provider === "imap" || "folder_id" in operation.args.destination)) {
      const folder = this.destination(operation.args.destination, account.id)!;
      return ctx.mail(account, async provider => {
        const id = await (provider.checkRestoreDestination?.(folder) ?? unsupported());
        // IMAP keeps the same directory listing for name and role authorization.
        return this.writeDestination(account, provider, ctx.parse(id, "folder", account.id));
      });
    }
    if (account.provider === "imap") {
      const role = imapTransferRole(operation);
      if (role) return ctx.mail(account, provider => this.listedDestination(account, provider, role, { forAppend: true }));
    }
    if ((operation.tool === "message_move" || operation.tool === "message_copy"
      || operation.tool === "message_delete" || operation.tool === "trash_restore") && ctx.folderRules(account, "write").length) {
      const folder = operation.tool === "message_delete" ? "trash" : this.destination(operation.args.destination, account.id);
      return ctx.mail(account, provider => this.writeDestination(account, provider, folder, account.provider === "imap"));
    }
    if (operation.tool === "message_update" && account.provider === "gmail" && operation.args.labels) {
      const labels = this.classifications(operation.args.labels, account.id)!;
      if (labels.replace?.length === 0) return;
      await ctx.mail(account, provider => provider.checkLabelChanges?.(labels) ?? unsupported());
    }
  }

  private gmailMove(operation: Extract<Operation, { tool: "message_move" }>, accountId?: string) {
    return gmailMoveLabels(this.destination(operation.args.destination, accountId)!,
      operation.args.source_folder_ids?.map(id => this.context.parse(id, "folder", accountId)));
  }

  private checkGmailSource(account: AccountRecord, move: ReturnType<typeof gmailMoveLabels>, source: PreviewSource) {
    const refs = this.context.refs;
    requireGmailMoveSource(move.trash, move.from, label => source.folder_ids.includes(refs.id(account.id, "folder", label))
      || source.label_ids?.includes(refs.id(account.id, "tag", label)) === true);
  }

  async checkSelectedMoveSources(operation: Extract<Operation, { tool: "message_move" }>, account: AccountRecord, ids: string[]) {
    const ctx = this.context;
    const sources = operation.args.source_folder_ids;
    if (!sources?.length) return;
    const refs = ids.map(id => ctx.parse(id, "message", account.id));
    if (account.provider === "imap") {
      // Only IMAP signs the current folder path into each message reference.
      const [path] = ctx.parse(sources[0], "folder", account.id).parts;
      if (sources.some(id => id !== sources[0]) || refs.some(ref => ref.parts[0] !== path)) {
        invalid("The source folder no longer matches.");
      }
      return;
    }
    const folder = moveFolder(ctx, operation);
    const localGmail = account.provider === "gmail" && (!folder || folder.account === account.id)
      ? this.gmailMove(operation, account.id) : undefined;
    const rows = await ctx.mail(account, provider => provider.messageMemberships(refs, false, localGmail?.trash));
    for (let i = 0; i < refs.length; i++) {
      const row = rows[i] ?? missing();
      if (localGmail) this.checkGmailSource(account, localGmail, row);
      else requireMoveFolders(sources, ctx.folderIds(account, row, true));
    }
  }

  async moveDestination(operation: Operation, sourceIds: string[]) {
    const ctx = this.context;
    const folder = moveFolder(ctx, operation);
    if (!folder || !sourceIds.some(id => id !== folder.account)) return;
    const account = await requireMailboxDestination(ctx, folder.account);
    const move: MoveDestination = { accountId: account.id, authVersion: account.auth_version, sourceRemoval: "purge" };
    return { account, folder, move };
  }

  requiresConfirmation(op: Operation, targets: readonly Pick<Target, "accountId" | "index">[], destination?: MoveDestination, readApproved = false) {
    const ctx = this.context;
    if (destination && ctx.needsConfirmation(destination.accountId, "write")
      && targets.some(({ accountId }) => accountId !== destination.accountId)) return true;
    return targets.some(({ accountId, index }) => {
      const crossesMailboxes = destination && destination.accountId !== accountId;
      const required: Scope[] = crossesMailboxes ? ["mail.read", "trash.purge"] : requiredScopes(op, index);
      return clientPermissions.some(group => !(readApproved && group === "read") && ctx.needsConfirmation(accountId, group)
        && clientPermissionGroups[group].some(scope => required.includes(scope)));
    });
  }

  validate(operation: Operation) {
    const selector = operationSelector(operation);
    // Deferred targets skip translate() at submission. Validate reference types now,
    // then check account ownership for each actual target when it is known.
    const deferred = selector && selector.type !== "ids";
    if (deferred && "destination" in operation.args) this.destination(operation.args.destination);
    if (operation.tool === "message_move") {
      for (const id of operation.args.source_folder_ids ?? []) this.context.parse(id, "folder");
    }
    if (operation.tool === "message_update") {
      if (!operation.args.set && !operation.args.labels && !operation.args.categories && !operation.args.content) invalid("Specify a message change.");
      if (operation.args.content && (selector?.type !== "ids" || operation.args.set || operation.args.labels || operation.args.categories)) {
        invalid("Edit draft content separately using explicit draft IDs.");
      }
      if (operation.args.content) supplied(operation.args.content);
      if (operation.args.set) supplied(operation.args.set);
      for (const change of [operation.args.labels, operation.args.categories]) {
        if (!change) continue;
        supplied(change);
        if (change.add?.some(id => change.remove?.includes(id))) invalid("A classification cannot be added and removed together.");
        if (deferred) this.classifications(change);
      }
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
    const accounts = await this.submissionAccounts(operation, targets);
    // Identical create requests can be rejected locally, including when no
    // approval preview will run. A leaf name may repeat under different parents.
    if (targets.length > 1 && (operation.tool === "folder_create" || operation.tool === "tag_create")) {
      const seen = new Set<string>();
      for (const [index, item] of operation.args.items.entries()) {
        if (accounts[index].provider === "outlook") continue;
        const key = JSON.stringify([item.account_id, "parent_id" in item ? item.parent_id : null, item.name]);
        if (seen.has(key)) throw new MailcpError("CONFLICT", "The batch would create the same path twice.");
        seen.add(key);
      }
    }
    for (const [index, value] of targets.entries()) {
      const account = accounts[index];
      const target: Target = { ...value, authVersion: account.auth_version, ordinal: out.length };
      if (usesDefaultSenderName(operation, value.index, account.provider)) target.senderName = account.settings.senderName ?? null;
      if (account.config.kind === "imap" && appScopes(operation, value.index).includes("mail.send")) {
        target.smtpVersion = account.config.smtpVersion;
      }
      if (!folder || folder.account === account.id) await this.translate(operation, account, target, false);
      out.push(target);
    }
    return out;
  }

  async collectDraftSenderNames(operation: Operation, targets: Target[], d1Limit: number) {
    const ctx = this.context;
    const names: Record<number, string | null> = {};
    // Gmail transmits the original MIME and never applies a default sender name.
    const groups = Map.groupBy(targets.filter(target => target.senderName !== undefined), target => target.accountId);
    if (!groups.size) return;
    const accounts = await this.submissionAccounts(operation, [...groups.values()].map(group => group[0]));
    if (groups.size > 1) await ctx.prepareSearchCredentials(accounts, d1Limit);
    try {
      for (const account of accounts) {
        const group = groups.get(account.id)!;
        const refs = group.map(item => ctx.parse(item.ref!, "message", account.id));
        let senders: (string | null | undefined)[];
        try {
          senders = await ctx.mail(account, async provider => provider.draftSenderNames?.(refs) ?? []);
        } catch (error) {
          // Local grants and references were checked above. An unavailable upstream
          // lookup leaves this mailbox subject to the stricter default-name check.
          if (searchPageLimit(error)) break;
          continue;
        }
        senders.forEach((name, index) => {
          if (name !== undefined) names[group[index].index] = name;
        });
      }
    } finally {
      if (groups.size > 1) await ctx.finishSearch();
    }
    return Object.keys(names).length ? names : undefined;
  }

  private needsPreviewSource(operation: Operation, permission: PreviewPermission, account: AccountRecord) {
    const ctx = this.context;
    if (ctx.folderRules(account, permission).length) return true;
    if (operation.tool === "message_move" && operation.args.source_folder_ids) return true;
    const labels = operation.tool === "message_update" && account.provider === "gmail" && operation.args.labels;
    return Boolean(permission === "move" || labels) && ctx.folderRules(account, "read").length > 0;
  }

  private async previewSources(operation: Operation, permission: PreviewPermission, account: AccountRecord,
    group: Target[], sources: Map<Target, PreviewSource>) {
    const ctx = this.context;
    if (!this.needsPreviewSource(operation, permission, account)) return;
    // Trash moves can name STARRED or UNREAD as a source. These labels are absent
    // from folder_ids. Replacements also need the labels that would be removed.
    const includeLabels = account.provider === "gmail" && (
      operation.tool === "message_move" && !!operation.args.source_folder_ids && this.gmailMove(operation, account.id).trash
      || operation.tool === "message_update" && operation.args.labels?.replace !== undefined && ctx.folderRules(account, "read").length > 0
    );
    const refs = group.map(target => ctx.parse(target.ref!, "message", account.id));
    await ctx.mail(account, async provider => {
      const rows = await provider.messageMemberships(refs, false, includeLabels);
      const folders = group.map((target, i) => {
        const row = rows[i] ?? missing();
        sources.set(target, row);
        return row.folder_ids;
      });
      // Graph batches folder names and IMAP can match every source in one LIST.
      // Both have exactly one source folder per message. Gmail also has virtual labels.
      if (account.provider === "outlook" || account.provider === "imap") {
        const read = { permission: "read" as const, memberships: folders };
        const source = { permission, ids: folders.flat() };
        await ctx.resolveFolderChecks(account, provider, permission === "move" ? [source, read] : permission === "read" ? [read] : [source]);
      }
    });
  }

  private directoryRules(account: AccountRecord) {
    return folderPermissions.map(permission => this.context.folderRules(account, permission)).filter(rules => rules.length);
  }

  needsDirectoryPreview(operation: Operation, account: AccountRecord) {
    if (account.provider === "imap") return operation.tool !== "tag_update" && operation.tool !== "tag_create";
    if (account.provider === "gmail") return true;
    return operation.tool === "folder_move"
      || operation.tool === "folder_update" && this.directoryRules(account).some(group => group.some(rule => rule.names?.length));
  }

  private async previewDirectoryChanges(operation: Operation, account: AccountRecord, group: Target[]) {
    const ctx = this.context;
    if (!this.needsDirectoryPreview(operation, account)) return;
    const folderRules = this.directoryRules(account);
    const changes = await Promise.all(group.map(async (target): Promise<DirectoryChange> => {
      const change = await this.translate(operation, account, target, false);
      if (change.action === "folder_move" || change.action === "folder_update") return { ...change, folderRules };
      if (change.action === "folder_create" || change.action === "tag_create" || change.action === "tag_update") return change;
      return invalid("Expected a folder or label change.");
    }));
    if (account.provider !== "outlook") {
      const dependencies = await ctx.mail(account, provider => provider.checkDirectoryChanges?.(changes) ?? unsupported());
      if (account.provider === "imap") return dependencies;
      if (!folderRules.some(group => group.some(rule => rule.names?.length))) return;
    }
    const folders = changes.flatMap(change => {
      if (change.action === "folder_update") return [change.folder];
      if (change.action === "tag_update" && change.name !== undefined) return [{ ...change.tag, kind: "folder" as const }];
      return [];
    });
    if (!folders.length) return;
    // Gmail just loaded the complete current catalog for this group.
    const names = await ctx.mail(account, provider => provider.folderNames(folders, account.provider !== "gmail"));
    for (const change of changes) await this.authorizeFolders(account, change, { names });
  }

  async preview(operation: Operation, targets: Target[], count: number, moveDestination?: MoveDestination,
    review?: { deferFolderCopyChecks: boolean; reviewForward: boolean; forwardJob?: { id: string; files: Record<number, ForwardResource> };
      priorTargets?: readonly Target[] }) {
    const ctx = this.context;
    const recipients: Effect[] = [];
    const snapshots: Record<string, string> = {};
    let directoryDependencies: Plan["directoryDependencies"];
    const draftSenderNames: Record<number, string | null> = {};
    const accounts = new Set<string>();
    const folder = moveFolder(ctx, operation);
    const authorized = await this.submissionAccounts(operation, targets);
    const permission = count > 1 ? messagePreviewPermission(operation) : undefined;
    const directoryChange = isDirectoryChange(operation);
    const groups = permission || directoryChange || operation.tool === "folder_delete"
      ? Map.groupBy(targets, target => target.accountId) : undefined;
    const prior = directoryChange && review?.priorTargets ? Map.groupBy(review.priorTargets, target => target.accountId) : undefined;
    const outlookParents = new Map<string, Map<string, string | null>>();
    const sources = new Map<Target, PreviewSource>();
    const destinations = new Map<string, Destination>();
    const checkFolders = permission && (moveDestination || authorized.some(account =>
      this.needsPreviewSource(operation, permission, account)
      || (permission === "move" || permission === "read") && ctx.folderRules(account, "write").length));
    const meter = review && (checkFolders || operation.tool === "message_send" || operation.tool === "message_forward" || operation.tool === "folder_delete"
      || operation.tool === "tag_delete" && authorized.some(account => account.provider === "gmail")
      || (operation.tool === "trash_restore" || imapTransferRole(operation)) && authorized.some(account => account.provider === "imap")
      || directoryChange && authorized.some(account => this.needsDirectoryPreview(operation, account))
      || operation.tool === "message_create" && authorized.some(account => account.provider === "imap")
      || operation.tool === "message_reply" && authorized.some(account => account.provider !== "outlook"));
    let checked = 0;
    // Count the entire segment, including credential refreshes, paged catalogs and binary downloads.
    if (meter) await ctx.prepareSearchCredentials(authorized, freeWorkflowSubrequests - 18,
      moveDestination ? freeWorkflowSubrequests - 6 : freeWorkflowSubrequests);
    try {
      const files = await this.previewDraftInputs(operation, targets, authorized, review?.reviewForward);
      for (; checked < targets.length; checked++) {
        const target = targets[checked];
        const account = authorized[checked];
        accounts.add(account.address);
        if (operation.tool === "folder_copy") {
          if (!review?.deferFolderCopyChecks || account.provider !== "outlook") await this.previewFolderCopy(operation, target, account);
          continue;
        }
        if (operation.tool === "message_move" && folder && folder.account !== account.id) {
          await mailboxMoveSource(ctx, account, ctx.parse(target.ref!, "message", account.id), operation.args.source_folder_ids);
          continue;
        }
        // Fetch a mailbox only on its first target. A partial segment always
        // resumes from an input ordinal, never from a reordered mailbox group.
        const group = groups?.get(account.id);
        if (!group || group[0] === target) {
          const destination = await this.checkMailboxPreview(operation, account);
          if (destination) destinations.set(account.id, destination);
        }
        // Graph walks the parent chain for each move. Keep target boundaries
        // so a long list of unrelated parents can resume in another segment.
        if (directoryChange && group && !(operation.tool === "folder_move" && account.provider === "outlook")) {
          // A previous segment already checked this mailbox's entire group,
          // including later items interleaved with work in other mailboxes.
          if (group[0] === target && !prior?.has(account.id)) {
            const dependencies = await this.previewDirectoryChanges(operation, account, group);
            // Record even an empty prerequisite list for each checked batch item.
            // Mailboxes can be interleaved, including across preview segments.
            for (const [index, required] of dependencies?.entries() ?? []) {
              (directoryDependencies ??= {})[group[index].ordinal] = required.map(i => group[i].ordinal);
            }
          }
          continue;
        }
        if (operation.tool === "folder_delete" && account.provider === "imap" && group) {
          if (group[0] === target) {
            const folders = group.map(item => ctx.parse(item.ref!, "folder", account.id));
            await ctx.mail(account, provider => provider.checkFolderDeletionBatch?.(folders) ?? unsupported());
          }
          continue;
        }
        if (group && group.length > 1 && group[0] === target && permission) {
          await this.previewSources(operation, permission, account, group, sources);
        }
        const mutation = await this.authorizeFolders(account, await this.translate(operation, account, target, false),
          { source: sources.get(target), destinations });
        if (operation.tool === "folder_move" && mutation.action === "folder_move" && account.provider === "outlook") {
          // Restore only the planned moves, never a previous request's Graph cache.
          let parents = outlookParents.get(account.id);
          if (!parents) {
            parents = new Map<string, string | null>();
            for (const item of prior?.get(account.id) ?? []) {
              const { folder_id, parent_id } = operation.args.items[item.index];
              parents.set(native(ctx.parse(folder_id, "folder", account.id)),
                parent_id ? native(ctx.parse(parent_id, "folder", account.id)) : null);
            }
            outlookParents.set(account.id, parents);
          }
          await ctx.mail(account, provider => provider.checkFolderMove?.(mutation.folder, mutation.parent, parents) ?? unsupported());
        }
        if (mutation.action === "folder_delete") {
          await ctx.mail(account, async provider => provider.checkFolderDeletion?.(mutation.folder, mutation.recursive));
        }
        if (mutation.action === "tag_delete" && account.provider === "gmail") {
          await ctx.mail(account, provider => provider.checkTagDeletion?.(mutation.tag) ?? unsupported());
        }
        const { data, hash, forward, draftSender } = await this.snapshot(operation, account, target, review?.reviewForward, files.get(target.index));
        if (draftSender !== undefined) draftSenderNames[target.index] = draftSender;
        if (forward && review?.forwardJob) {
          review.forwardJob.files[target.ordinal] = await storeForwardMime(ctx, review.forwardJob.id, target.ordinal, forward);
        }
        if (data) {
          if (data.account !== account.address && !(mutation.action === "message_create" && mutation.mode === "insert")) {
            data.senderMailbox = account.address;
          }
          recipients.push(data);
        }
        if (hash) snapshots[target.ordinal] = hash;
      }
    } catch (error) {
      if (!meter || !searchPageLimit(error)) throw error;
      // Only a submitted Outlook forward must freeze all MIME in this request.
      if (review.forwardJob || !checked) {
        throw new MailcpError("SEARCH_INCOMPLETE", "The operation preview exceeds the request budget. Reduce the request size.");
      }
    } finally {
      if (meter) await ctx.finishSearch();
    }
    return { checked, snapshots, directoryDependencies, draftSenderNames: Object.keys(draftSenderNames).length ? draftSenderNames : undefined,
      preview: { operation: operation.tool, targets: count, accounts: [...accounts],
      sample: targets.slice(0, 5).map(item => item.ref ?? item.accountId),
      destination: operation.tool === "message_move" ? operation.args.destination : undefined,
      source_removal: moveDestination ? "permanent_delete" : undefined, effects: recipients } };
  }

  async previewFolderCopy(operation: Operation, target: Target, account: AccountRecord) {
    if (operation.tool !== "folder_copy") invalid("The preview must refer to a folder copy.");
    if (account.auth_version !== target.authVersion) throw new MailcpError("PERMISSION_DENIED", "The account authorization changed.");
    const mutation = await this.authorizeFolders(account, await this.translate(operation, account, target, false));
    if (mutation.action !== "folder_copy") unsupported();
    await this.context.mail(account, async provider => {
      if (!provider.checkFolderCopy) unsupported();
      await provider.checkFolderCopy(mutation);
    });
  }

  private async snapshot(op: Operation, account: AccountRecord, target: Target, captureForward = false, names?: string[]): Promise<{
    data?: Effect; hash?: string; source?: Message; forward?: string; draftSender?: string | null;
  }> {
    const ctx = this.context;
    const action = op.tool;
    const result = (data: Effect, extra?: unknown) =>
      ({ data, hash: extra === undefined ? undefined : ctx.refs.hash("preview", extra) });
    const policy = ctx.sendPolicy(account);
    const view = (input: Pick<ComposeInput, "from" | "to" | "cc" | "bcc" | "subject" | "body">, attachments?: string[]) => {
      const body = input.body && presentBody(input.body.type === "text" ? input.body.content : undefined,
        input.body.type === "html" ? input.body.content : undefined, "text").content;
      return {
        account: input.from?.address ?? account.address, senderName: input.from?.name, to: input.to?.map(displayAddress),
        cc: input.cc?.map(displayAddress), bcc: input.bcc?.map(displayAddress),
        subject: input.subject, body_preview: shorten(body, 1000), body_truncated: body !== undefined && body.length > 1000, attachments,
      };
    };
    const existingDraft = (message: Message, revision: unknown) => {
      const gmail = account.provider === "gmail";
      const senderName = gmail ? message.from?.name : effectiveSenderName(account.settings.senderName, message.from?.name);
      const replyTo = message.reply_to?.map(displayAddress);
      const snapshot = result({ ...view(message, message.attachments?.map(file => file.name)), senderName, replyTo }, revision);
      snapshot.data.draftFiles = message.attachments?.map(file => ctx.refs.hash("review-file", [file.id, snapshot.hash]).slice(0, 10));
      return { ...snapshot, draftSender: gmail ? undefined : message.from?.name ?? null };
    };
    if (op.tool === "message_create") {
      const item = op.args.items[target.index];
      if (item.action === "send") requireRecipients(account, policy, item);
      const message = item.action === "insert" ? { ...item, from: aiFrom, to: [{ address: account.address }] }
        : { ...item, from: senderAddress(account, item.from) };
      return { data: view(message, names), hash: undefined };
    }
    if (op.tool === "message_send" || op.tool === "message_reply" || op.tool === "message_forward") {
      const ref = ctx.parse(target.ref!, "message", account.id);
      if (op.tool === "message_send" && account.provider !== "imap") {
        return ctx.mail(account, async provider => {
          if (!provider.draftSnapshot) unsupported("The provider cannot take a consistent draft snapshot.");
          const draft = await provider.draftSnapshot(ref);
          return existingDraft(draft.message, draft.revision);
        });
      }
      const forwardsAttachments = account.provider === "outlook" && op.tool === "message_forward";
      const reviewedForward = captureForward && isOutlookForwardSend(op, target.index, account);
      if (reviewedForward) temporaryBucket(ctx.env);
      const { read, capture } = await ctx.mail(account, async provider => {
        if (reviewedForward) await ctx.checkMessage(account, provider, ref);
        const capture = reviewedForward ? await provider.forwardSnapshot?.(ref) : undefined;
        if (reviewedForward && !capture) unsupported("The provider cannot take a consistent forwarding snapshot.");
        if (capture) {
          await ctx.requireReadableMessage(account, provider, capture.message);
          return { read: capture.message, capture };
        }
        const read = op.tool === "message_send"
          ? await provider.message(ref, { format: "text", attachments: true })
          : await ctx.readMessage(account, provider, ref, { format: "text", attachments: forwardsAttachments });
        return { read, capture };
      });
      const raw = [read.id, read.modified_at, read.internet_message_id, read.from, read.body, read.attachments, read.subject, read.to, read.cc, read.bcc, read.reply_to];
      if (op.tool === "message_send") {
        if (!read.is_draft) invalid("Only drafts can be sent.");
        senderAddress(account, read.from);
        recipientCheck(read);
        requireRecipients(account, policy, read);
        return existingDraft(read, raw);
      }
      const item = op.args.items[target.index];
      const reply = action === "message_reply";
      if (reply && account.provider !== "outlook") requireReplyHeader(read);
      const draft = relatedDraft(read, { ...item, from: senderAddress(account, item.from), attachments: undefined }, reply,
        "mode" in item && item.mode === "all", account.address);
      if (capture && item.subject === undefined) draft.subject = /^fwd?:/i.test(read.subject) ? read.subject : `FW: ${read.subject}`;
      if (item.action === "send") {
        recipientCheck(draft);
        requireRecipients(account, policy, draft);
      }
      const quote = (draft.body || capture) && quoteMessage({ body: { type: draft.body?.type ?? "text", content: "" } }, read, reply).body;
      const excerpt = quote?.content ? cut(presentBody(quote.type === "text" ? quote.content : undefined,
        quote.type === "html" ? quote.content : undefined, "text").content.trim(), 1600) : undefined;
      let forward: string | undefined;
      let attachmentNames = names;
      if (capture) {
        const messageId = read.internet_message_id?.trim();
        const sourceId = messageId && /^<[^<>@\s]+@[^<>@\s]+>$/.test(messageId) ? messageId : undefined;
        const remaining = maxOutlookAttachments - capture.files.reduce((total, file) => total + file.data.byteLength, 0);
        const extras = await this.draft(item, account, true, remaining);
        const frozen = { ...draft, attachments: [...capture.files, ...(extras.attachments ?? [])] };
        forward = (await mime(frozen, { inReplyTo: sourceId, references: sourceId ? [sourceId] : undefined, forward: capture })).toString("base64");
        checkSize(forward.length, maxOutlookForwardBody);
        attachmentNames = extras.attachments?.map(file => file.name);
      }
      return { ...result({ ...view(draft, attachmentNames),
        quote_preview: excerpt?.content, quote_truncated: excerpt?.truncated,
        original_attachments: forwardsAttachments ? read.attachments?.map(file => file.name) : undefined,
        originalFiles: forwardsAttachments ? read.attachments?.map(file => ctx.refs.hash("review-file", [read.id, file.id]).slice(0, 10)) : undefined,
      }, forward === undefined ? raw : undefined), source: read, forward };
    }
    return { data: undefined, hash: undefined };
  }

  private async previewDraftInputs(op: Operation, targets: Target[], accounts: AccountRecord[], captureForward = false) {
    const ctx = this.context;
    const result = new Map<number, string[]>();
    if (op.tool !== "message_create" && op.tool !== "message_reply" && op.tool !== "message_forward") return result;
    const requests = targets.flatMap(({ index }, i) => {
      const item = op.args.items[index];
      const role = accounts[i].provider === "imap" ? imapAppendRole(item) : undefined;
      // IMAP needs a physical destination even without files or folder restrictions.
      // An Outlook send preview gets its names from the captured MIME.
      if ((!role && !item.attachments?.length) || captureForward && isOutlookForwardSend(op, index, accounts[i])) return [];
      return [{ index, account: accounts[i], attachments: item.attachments ?? [], role }];
    });
    for (const group of Map.groupBy(requests, entry => entry.account.id).values()) {
      const key = (item: AttachmentInput) => JSON.stringify([item.message_id, item.attachment_id]);
      const unique = new Map(group.flatMap(entry => entry.attachments.map(item => [key(item), item] as const)));
      const account = group[0].account;
      const sources = [...unique.values()].map(item => ({
        message: ctx.parse(item.message_id, "message", account.id), ref: ctx.parse(item.attachment_id, "attachment", account.id),
      }));
      const roles = [...new Set(group.flatMap(entry => entry.role ? [entry.role] : []))];
      const append = roles.length ? { roles, check: this.appendFolderCheck(account) } : undefined;
      const names = await ctx.mail(account, provider => provider.previewDraftInputs(sources, this.attachmentCheck(account, provider), append));
      const byKey = new Map([...unique.keys()].map((id, i) => [id, names[i]]));
      for (const entry of group) {
        if (entry.attachments.length) result.set(entry.index, entry.attachments.map(item => byKey.get(key(item))!));
      }
    }
    return result;
  }

  private attachmentCheck(account: AccountRecord, provider: MailProvider): CheckAttachmentSources | undefined {
    const ctx = this.context;
    if (!ctx.folderRules(account, "read").length) return;
    return async (messages, directory = provider) => {
      const memberships = messages.map(message => ctx.folderIds(account, message, true));
      const allowed = await ctx.messageReadRules(account, directory, memberships, {
        refreshNames: true, refreshRoles: account.provider === "imap",
      });
      for (const ids of memberships) ctx.requireFolders(allowed, ids, false);
    };
  }

  private appendFolderCheck(account: AccountRecord): CheckDraftFolder {
    const ctx = this.context;
    return async (directory, id) => {
      const rules = await ctx.resolvedFolderRule(account, "write", directory, [id], { refreshNames: true, refreshRoles: true });
      ctx.requireFolders(rules, [id]);
    };
  }

  private destination(input: DestinationInput | undefined, account?: string): Destination | undefined {
    return input && ("folder_id" in input ? this.context.parse(input.folder_id, "folder", account) : input.folder_role);
  }

  private async draft(input: ComposeInput, account: AccountRecord, read: boolean, limit = maxBinary) {
    const ctx = this.context;
    const { attachments, from, ...fields } = input;
    const sources = (attachments ?? []).map(attachment => {
      if (attachment.source !== "existing") invalid("Select an attachment from an existing message.");
      const message = ctx.parse(attachment.message_id, "message", account.id);
      const ref = ctx.parse(attachment.attachment_id, "attachment", account.id);
      return { message, ref };
    });
    const files: Binary[] = [];
    if (read && sources.length && (sources.length > 1 || account.provider === "imap")) {
      files.push(...await ctx.mail(account, provider =>
        provider.draftAttachments(sources, limit, this.attachmentCheck(account, provider))));
    } else if (read && sources.length) {
      const { message, ref } = sources[0];
      files.push(await ctx.mail(account, provider =>
        ctx.readMessageData(account, provider, message, () => provider.attachment(message, ref, limit))));
    }
    for (const file of files) {
      file.name = cut(file.name.replace(/[\u0000-\u001f\u007f]/g, ""), 250).content || "attachment";
      if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(file.mimeType)) file.mimeType = "application/octet-stream";
    }
    return { ...fields, ...(from ? { from: senderAddress(account, from) } : {}),
      ...(attachments !== undefined ? { attachments: files } : {}) } satisfies Draft;
  }

  private classifications(value: Input<"message_update">["labels"], account?: string): ClassificationChange | undefined {
    const refs = (values?: string[]) => values?.map(id => this.context.parse(id, "tag", account));
    return value ? { add: refs(value.add), remove: refs(value.remove), replace: refs(value.replace) } : undefined;
  }

  private async translate(operation: Operation, account: AccountRecord, entry: Target, execute: boolean): Promise<MailMutation> {
    const ctx = this.context;
    const index = entry.index;
    const same = <K extends Ref["kind"]>(id: string, kind: K) => ctx.parse(id, kind, account.id);
    const target = <K extends Ref["kind"]>(kind: K) => same(entry.ref!, kind);
    const folder = (id: string) => {
      const ref = same(id, "folder");
      if (account.provider === "outlook") requireOutlookPhysicalFolder(ref);
      return ref;
    };
    const dest = (value?: DestinationInput) => this.destination(value, account.id);
    switch (operation.tool) {
      case "message_create": {
        const item = operation.args.items[index];
        if (item.action === "send") recipientCheck(item);
        const destination = dest(item.destination);
        if (item.action === "insert" && account.provider === "gmail") gmailInsertLabel(destination);
        if (account.provider === "imap" && typeof destination === "string") requireImapRole(destination);
        const draft = await this.draft(item, account, execute);
        return { action: operation.tool, mode: item.action, draft: { ...draft,
          from: draft.from ?? senderAddress(account), subject: item.subject, body: item.body }, destination, isRead: item.is_read };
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
        if (operation.tool === "message_forward" && item.action === "send") recipientCheck(item);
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
      case "trash_restore": {
        const destination = dest(operation.args.destination);
        requireRestoreDestination(account, destination);
        return { action: operation.tool, message: target("message"), destination };
      }
      case "folder_create": {
        const item = operation.args.items[index];
        if (account.provider === "gmail") gmailFolderName(item.name);
        return { action: operation.tool, name: item.name, parent: item.parent_id ? folder(item.parent_id) : undefined };
      }
      case "folder_update": {
        const name = operation.args.items[index].name;
        if (account.provider === "gmail") gmailFolderName(name);
        return { action: operation.tool, folder: folder(entry.ref!), name };
      }
      case "folder_move":
      case "folder_copy": {
        const item = operation.args.items[index];
        if (item.parent_id === item.folder_id) invalid("A folder cannot be copied or moved into itself.");
        return { action: operation.tool, folder: folder(entry.ref!), parent: item.parent_id ? folder(item.parent_id) : undefined };
      }
      case "folder_delete": return { action: operation.tool, folder: folder(entry.ref!), recursive: operation.args.recursive === true };
      case "tag_create": {
        const item = operation.args.items[index];
        requireTagType(account.provider, item.type);
        return { action: operation.tool, ...item };
      }
      case "tag_update": {
        const item = operation.args.items[index];
        const tag = target("tag");
        if (account.provider === "outlook") requireCategoryUpdate(tag, item);
        return { action: operation.tool, tag, name: item.name, color: item.color };
      }
      case "tag_delete": return { action: operation.tool, tag: target("tag") };
    }
  }

  // Draft and attachment reads can outlive the initial grant check. Check ownership and
  // the exact authorization used to prepare the message immediately before dispatch.
  private async checkDelivery(plan: Plan, entry: Target, jobId: string, workflowId: string | null, account: AccountRecord,
    draftSenderName: string | null | undefined) {
    const ctx = this.context;
    const { userId, grantId, version, oauthGrantRef } = ctx.access;
    let active: boolean;
    let current: { state: string; status: string; authorized: number; sender: string | null; smtp: number | null } | null;
    try {
      active = !!oauthGrantRef && await activeGrant(ctx.env, userId, oauthGrantRef);
      current = await ctx.env.DB.prepare(`SELECT j.state,i.status,json_extract(a.settings_json,'$.senderName') AS sender,
        json_extract(a.config_json,'$.smtpVersion') AS smtp,
        (g.revoked_at IS NULL AND g.version=j.grant_version AND g.oauth_grant_ref=? AND g.permission_revision=?
          AND u.status='active' AND a.status='active' AND a.auth_version=?
          AND EXISTS (SELECT 1 FROM grant_accounts p WHERE p.grant_id=g.id AND p.account_id=a.id AND p.scope='mail.send')) AS authorized
        FROM jobs j JOIN job_items i ON i.job_id=j.id JOIN grants g ON g.id=j.grant_id AND g.user_id=j.user_id
        JOIN users u ON u.id=j.user_id JOIN accounts a ON a.id=i.account_id AND a.user_id=j.user_id
        WHERE j.id=? AND j.workflow_id IS ? AND j.user_id=? AND j.grant_id=? AND j.grant_version=? AND j.awaiting_approval=0
          AND i.account_id=? AND i.ordinal=?`)
        .bind(oauthGrantRef ?? null, plan.permissionRevision, account.auth_version, jobId, workflowId, userId, grantId, version,
          account.id, entry.ordinal).first<typeof current>();
    } catch {
      throw new DispatchCheckUnavailable();
    }
    if (current?.state === "cancel_requested" || current?.state === "cancelled") throw new DispatchCancelled();
    if (!active || current?.authorized !== 1) throw new MailcpError("PERMISSION_DENIED", "The sending authorization changed.");
    if (current.state !== "running" || current.status !== "running") throw new MailcpError("CONFLICT", "The send is no longer running.");
    if (account.provider === "imap") requireSmtpVersion(plan, entry.index, entry.ordinal, current.smtp);
    requireSendingName(plan, entry.index, account.id, account.provider, current.sender, { draftSenderName });
  }

  async apply(plan: Plan, entry: Target, jobId: string, account: AccountRecord, copy?: MutationResult,
    workflowId: string | null = null): Promise<MutationResult> {
    const { operation } = plan;
    const ctx = this.context;
    const version = plan.accountVersions[entry.accountId];
    if (account.auth_version !== version) throw new MailcpError("PERMISSION_DENIED", "The account authorization changed.");
    if (account.provider === "imap" && !plan.directoryDependencies?.[entry.ordinal]
      && (operation.tool === "folder_create" || operation.tool === "folder_update" || operation.tool === "folder_move")
      && operation.args.items.length > Object.keys(plan.accountVersions).length
      && operation.args.items.some((item, i) => i !== entry.index
        && ("account_id" in item ? item.account_id : ctx.parse(item.folder_id, "folder").account) === account.id)) {
      throw new MailcpError("CONFLICT", "The IMAP batch lacks verified path dependencies. Submit a new request.");
    }
    if (account.config.kind === "imap") requireSmtpVersion(plan, entry.index, entry.ordinal, account.config.smtpVersion);
    requireSendingName(plan, entry.index, entry.accountId, account.provider, account.settings.senderName);
    const folder = moveFolder(ctx, operation);
    if (operation.tool === "message_move" && folder && folder.account !== account.id) {
      if (plan.moveDestination?.sourceRemoval !== "purge" || plan.moveDestination.accountId !== folder.account) {
        throw new MailcpError("PERMISSION_DENIED", "Submit a new cross-mailbox move for this destination.");
      }
      return moveBetweenMailboxes(ctx, { source: account, message: ctx.parse(entry.ref!, "message", account.id),
        sourceFolders: operation.args.source_folder_ids, destination: plan.moveDestination, folder,
        permissionRevision: plan.permissionRevision, jobId, ordinal: entry.ordinal }, copy);
    }
    const beforeSend = (draftSenderName?: string | null) => this.checkDelivery(plan, entry, jobId, workflowId, account, draftSenderName);
    const snapshot = plan.snapshots?.[entry.ordinal];
    const forward = plan.forwardFiles?.[entry.ordinal];
    const forwardItem = operation.tool === "message_forward" ? operation.args.items[entry.index] : undefined;
    if (forwardItem?.action === "send" && account.provider === "outlook" && (forward || snapshot)) {
      if (!forward) throw new MailcpError("CONFLICT", "This request has no saved forwarding snapshot. Submit a new request.");
      const ref = ctx.parse(entry.ref!, "message", account.id);
      return ctx.mail(account, async provider => {
        if (!provider.sendForwardSnapshot) unsupported("The provider cannot send a forwarding snapshot.");
        const sources = new Set([entry.ref!, ...forwardItem.attachments?.map(attachment => attachment.message_id) ?? []]);
        for (const source of sources) await ctx.checkMessage(account, provider, ctx.parse(source, "message", account.id), "read", { refreshNames: true });
        const mimeBase64 = await loadForwardMime(ctx, jobId, entry.ordinal, account.id, forward.id);
        return provider.sendForwardSnapshot(ref, mimeBase64, beforeSend);
      }, true);
    }
    const expectedSenderName = plan.senderNames?.[entry.accountId] ?? plan.draftSenderNames?.[entry.index];
    if (snapshot && operation.tool === "message_send" && account.provider !== "imap") {
      const ref = ctx.parse(entry.ref!, "message", account.id);
      return ctx.mail(account, async provider => {
        if (!provider.draftSnapshot) unsupported("The provider cannot take a consistent draft snapshot.");
        const draft = await provider.draftSnapshot(ref, expectedSenderName);
        if (ctx.refs.hash("preview", draft.revision) !== snapshot) {
          throw new MailcpError("CONFLICT", "The approved source changed. Request a new preview.");
        }
        return draft.send(beforeSend);
      }, true);
    }
    const verified = snapshot ? await this.snapshot(operation, account, entry) : undefined;
    if (snapshot && verified?.hash !== snapshot) {
      throw new MailcpError("CONFLICT", "The approved source changed. Request a new preview.");
    }
    const mail = await this.translate(operation, account, entry, true);
    if (mail.action === "message_reply" || mail.action === "message_forward") mail.source = verified?.source;
    const checked = await this.authorizeFolders(account, mail);
    if (checked.action === "message_send") checked.expectedSenderName = expectedSenderName;
    return ctx.mail(account, provider => provider.write(checked, beforeSend), true);
  }

  private async authorizeFolders(account: AccountRecord, op: MailMutation, preview?: FolderPreview): Promise<MailMutation> {
    const ctx = this.context;
    const rule = (permission: typeof folderPermissions[number]) => {
      const rules = ctx.folderRules(account, permission);
      return rules.length ? rules : undefined;
    };
    if (account.provider === "imap" && (op.action === "folder_update" || op.action === "folder_move")) {
      const rules = this.directoryRules(account);
      return rules.length ? { ...op, folderRules: rules } : op;
    }
    if (op.action === "folder_copy") {
      const readRules = rule("read");
      const writeRules = rule("write");
      const readByName = readRules?.some(item => Boolean(item.names?.length)) ?? false;
      const writeByName = writeRules?.some(item => Boolean(item.names?.length)) ?? false;
      return {
        ...op,
        checkSource: readRules ? async (directory, folders) => {
          for (const folder of folders) if (typeof folder.name === "string") ctx.rememberFolderName(folder);
          const ids = folders.map(folder => folder.id);
          const [read] = await ctx.resolveFolderChecks(account, directory, [{ permission: "read", ids }]);
          ctx.requireFolders(read.rules, ids);
          return read.nameIds;
        } : undefined,
        checkDestination: writeRules ? async (directory, parentId) => {
          const [write] = await ctx.resolveFolderChecks(account, directory, [{ permission: "write", ids: [parentId] }]);
          ctx.requireFolders(write.rules, [parentId]);
          return write.nameIds.has(parentId);
        } : undefined,
        checkCopyTargets: writeRules && folderCopyChecksNewFolders(writeRules) ? names => {
          // A newly created Outlook folder cannot match an existing folder ID or a well-known role.
          const copies = names.map(name => name.normalize("NFC"));
          for (const rule of writeRules) {
            const matches = new Set(rule.names);
            if (copies.some(name => rule.mode === "only" ? !matches.has(name) : matches.has(name))) ctx.folderDenied();
          }
        } : undefined,
        recheckNames: readByName || writeByName ? {
          read: readByName,
          write: writeByName,
          async verify(directory, sourceIds, destinationIds) {
            const sources = readByName ? sourceIds : [];
            const destinations = writeByName ? destinationIds : [];
            const [read, write] = await ctx.resolveFolderChecks(account, directory, [
              { permission: "read", ids: sources }, { permission: "write", ids: destinations },
            ], { refreshNames: true });
            if (readByName) ctx.requireFolders(read.rules, sources);
            if (writeByName) ctx.requireFolders(write.rules, destinations);
          },
        } : undefined,
      };
    }
    const names = new Set(folderPermissions.flatMap(permission => rule(permission)?.flatMap(item => item.names ?? []) ?? []));
    const rename = op.action === "folder_update" ? { folder: op.folder, name: op.name }
      : account.provider === "gmail" && op.action === "tag_update" && op.name !== undefined
        ? { folder: { ...op.tag, kind: "folder" as const }, name: op.name } : undefined;
    if (names.size && rename) {
      const expectedName = await ctx.mail(account, async provider => {
        const id = ctx.refs.id(account.id, "folder", ...rename.folder.parts);
        const current = (preview?.names ?? await provider.folderNames([rename.folder], true)).get(id)?.normalize("NFC");
        const newName = (account.provider === "gmail" ? rename.name.slice(rename.name.lastIndexOf("/") + 1) : rename.name).normalize("NFC");
        if (current === undefined) return ctx.folderDenied();
        if (current === newName || !names.has(current) && !names.has(newName)) return current;
        for (const permission of folderPermissions) {
          const rules = ctx.folderRules(account, permission);
          const byName = (rule: FolderRule, name: string) => Boolean(rule.names?.includes(name));
          if (!rules.some(rule => byName(rule, current) !== byName(rule, newName))) continue;
          // Keep the role resolution with this preview's name snapshot, including
          // missing roles. Dispatch always resolves permissions again.
          const resolved = await ctx.resolvedFolderRule(account, permission, provider, [], { refreshRoles: !preview?.names });
          // Change only the candidate name. Missing roles and the intersection of
          // account and client rules must have the same effect as in an actual read.
          const allows = (name: string) => allowsFolders(resolved?.map((rule, index) =>
            byName(rules[index], name) ? { ...rule, ids: new Set([...rule.ids, id]) } : rule), [id]);
          if (allows(current) !== allows(newName)) return ctx.folderDenied();
        }
        return current;
      });
      if (account.provider === "gmail" && (op.action === "folder_update" || op.action === "tag_update")) {
        return { ...op, expectedName };
      }
    }
    if (op.action === "message_move" || op.action === "message_delete" || op.action === "trash_restore" || op.action === "message_copy") {
      const restrictedSource = op.action !== "message_copy" && rule("move");
      const target = op.action === "message_delete" ? "trash" : op.destination;
      const sources = op.action === "message_move" ? op.sources?.map(ref => ctx.refs.id(account.id, "folder", ...ref.parts)) : undefined;
      // Gmail checks the current labels itself when executing a move. Previews
      // need their own check even without any directory restrictions.
      const checkSource = Boolean(restrictedSource || rule("read") || sources && (preview || account.provider !== "gmail"));
      if (!checkSource && !rule("write")) return op;
      return ctx.mail(account, async provider => {
        let destination = preview?.destinations?.get(account.id)
          ?? await this.writeDestination(account, provider, target, account.provider === "imap",
            account.provider === "imap" && [restrictedSource, rule("read")].some(rules => rules && rules.some(r => r.roles?.length)));
        if (destination) preview?.destinations?.set(account.id, destination);
        const move = op.action === "message_move" && account.provider === "gmail" ? gmailMoveLabels(op.destination, op.sources) : undefined;
        const trash = op.action === "message_delete" || !!move?.trash;
        if (checkSource) {
          const source = preview?.source ?? await provider.message(op.message, { format: "metadata" });
          const readIds = ctx.folderIds(account, source, true);
          if (move) {
            this.checkGmailSource(account, move, source);
          } else requireMoveFolders(sources, readIds);
          const removals = move && !trash ? [...new Set([...(sources ?? []), ...move.implicit
            .map(label => ctx.refs.id(account.id, "folder", label)).filter(id => readIds.includes(id))])] : sources;
          const affected = !trash && account.provider === "gmail" && removals?.length ? removals
            : ctx.folderIds(account, source, !!restrictedSource && restrictedSource.some(item => item.mode === "except"));
          // Resolve both sets of roles before looking up names, so a single
          // IMAP directory snapshot covers the move and read checks.
          const [read, moveCheck] = await ctx.resolveFolderChecks(account, provider, [
            { permission: "read", memberships: [readIds] },
            ...restrictedSource ? [{ permission: "move" as const, ids: affected }] : [],
          ]);
          if (moveCheck) ctx.requireFolders(moveCheck.rules, affected);
          const readRule = read.rules;
          if (!allowsFolders(readRule, readIds)) {
            if (!target || op.action === "message_copy" || op.action === "trash_restore" && account.provider === "gmail") return ctx.folderDenied();
            destination = await this.checkBlindMove(account, provider, source, destination ?? target, removals ?? []);
            // A blind move can be the first time a role is resolved to a real
            // directory. Reuse that directory, but still check every source.
            preview?.destinations?.set(account.id, destination);
          }
          if (account.provider === "gmail" || account.provider === "outlook") {
            const expectedFolderIds = source.folder_ids;
            if (op.action === "message_delete") return { ...op, destination: typeof destination === "object" ? destination : undefined, expectedFolderIds };
            if (op.action === "trash_restore") return { ...op, destination, expectedFolderIds };
            return { ...op, destination: destination ?? op.destination, expectedFolderIds };
          }
        }
        if (op.action === "message_delete") return typeof destination === "object" ? { ...op, destination } : op;
        return destination ? { ...op, destination } : op;
      });
    }
    if (op.action === "message_create" && op.mode === "insert" && rule("write")) {
      // The grouped preview has already authorized the resolved roles.
      if (preview && account.provider === "imap" && typeof op.destination === "string" && op.destination !== "inbox") return op;
      const destination = await ctx.mail(account, provider => this.writeDestination(account, provider, op.destination ?? "inbox", true));
      return { ...op, destination };
    }
    if (op.action === "message_update" || op.action === "trash_purge") {
      const permission = op.action === "trash_purge" ? "purge" : op.draft ? "modify" : "state";
      const labels = op.action === "message_update" && account.provider === "gmail" ? op.labels : undefined;
      if (rule(permission) || labels && rule("read")) return ctx.mail(account, async provider => {
        const source = preview?.source ?? await provider.message(op.message, { format: "metadata" });
        const folders = ctx.folderIds(account, source, rule(permission)?.some(item => item.mode === "except"));
        ctx.requireFolders(await ctx.resolvedFolderRule(account, permission, provider, folders), folders);
        if (labels && rule("read")) {
          const before = ctx.folderIds(account, source, true);
          const ids = (refs?: Ref<"tag">[]) => refs?.map(ref => ctx.refs.id(account.id, "folder", ...ref.parts)) ?? [];
          const remove = labels.replace ? ids((source.label_ids ?? []).map(id => ctx.parse(id, "tag", account.id))
            .filter(ref => !["INBOX", "DRAFT", "SENT", "TRASH", "SPAM", "STARRED", "UNREAD", "IMPORTANT", "CHAT"].includes(ref.parts[0])))
            : ids(labels.remove);
          const next = ctx.folderIds(account, { folder_ids: [...source.folder_ids.filter(id => !remove.includes(id)), ...ids(labels.replace ?? labels.add)] }, true);
          const readRule = await ctx.messageReadRules(account, provider, [before, next]);
          if (!allowsFolders(readRule, before) && allowsFolders(readRule, next)) ctx.folderDenied();
        }
        return account.provider === "imap" ? op : { ...op, expectedFolderIds: source.folder_ids };
      });
    }
    if ((op.action === "message_reply" || op.action === "message_forward") && rule("read")) {
      await ctx.mail(account, provider => ctx.checkMessage(account, provider, op.message, "read", {
        refreshNames: !!op.source, refreshRoles: !!op.source && account.provider === "imap",
      }));
      if (!op.source) {
        op.checkQuote = (directory, message) => ctx.requireReadableMessage(account, directory, message);
      }
    }
    if ((op.action === "message_create" || op.action === "message_reply" || op.action === "message_forward")
      && op.mode === "draft" && rule("write")) {
      if (account.provider === "imap") {
        // The preview checked the whole group. Recheck the live APPEND path on dispatch.
        if (!preview) {
          await ctx.beginRead(account);
          op.checkDraftFolder = this.appendFolderCheck(account);
        }
      } else {
        await ctx.mail(account, provider => this.writeDestination(account, provider, "drafts"));
      }
    }
    return op;
  }

  private async checkBlindMove(account: AccountRecord, provider: MailProvider, source: PreviewSource, target: Destination, sources: string[]) {
    const ctx = this.context;
    let destination: Ref<"folder">;
    if (typeof target !== "string") destination = target;
    else {
      if (provider.folderIdForRole) destination = ctx.parse(await provider.folderIdForRole(target), "folder", account.id);
      else {
        const folder = await provider.folder(target, { forAppend: account.provider === "imap", allowPlainFallback: true });
        ctx.rememberFolderName(folder);
        destination = ctx.parse(folder.id, "folder", account.id);
      }
    }
    const id = ctx.refs.id(account.id, "folder", ...destination.parts);
    const gmail = account.provider === "gmail";
    const trash = gmail && native(destination) === "TRASH";
    let folders = [id];
    if (gmail) {
      const kept = trash ? source.folder_ids : source.folder_ids.filter(folder => !sources.includes(folder));
      const next = native(destination) === "@archive" ? kept : [...kept, id];
      folders = ctx.folderIds(account, { folder_ids: next }, true);
    }
    const rules = await ctx.messageReadRules(account, provider, [folders]);
    // Gmail can retain or remove existing labels when trashing a message. The Trash label is guaranteed.
    const becomesReadable = trash
      ? allowsFolders(rules?.filter(rule => rule.mode === "only"), folders) && allowsFolders(rules?.filter(rule => rule.mode === "except"), [id])
      : allowsFolders(rules, folders);
    if (becomesReadable) ctx.folderDenied();
    return destination;
  }

  private async writeDestination(account: AccountRecord, provider: MailProvider, destination?: Destination, forAppend = false,
    sourceNeedsRoles = false) {
    const ctx = this.context;
    // Resolve this before the unrestricted return: a blind move also needs the physical ID.
    if (account.provider === "imap" && destination === "inbox") {
      destination = { kind: "folder", account: account.id, parts: ["INBOX"] };
    }
    const rules = ctx.folderRules(account, "write");
    if (!rules.length) return destination;
    if (!destination) unsupported("The provider does not expose a restore destination to check.");
    const ref = typeof destination === "string" && provider.folderIdForRole
      ? ctx.parse(await provider.folderIdForRole(destination), "folder", account.id) : destination;
    if (typeof ref !== "string") {
      const id = ctx.refs.id(account.id, "folder", ...ref.parts);
      // IMAP's ordinary name lookup omits append-only folders. Use the full directory
      // only if a rule still needs a name or a server-declared role.
      const needsAppendDirectory = account.provider === "imap" && forAppend && imapFolderLookup(rules, id);
      if (!needsAppendDirectory) {
        ctx.requireFolders(await ctx.resolvedFolderRule(account, "write", provider, [id]), [id]);
        return ref;
      }
    }
    return this.listedDestination(account, provider, ref, { forAppend, allowPlainFallback: !sourceNeedsRoles && !rules.some(rule => rule.roles?.length) });
  }

  private async listedDestination(account: AccountRecord, provider: MailProvider, ref: Destination,
    options: { forAppend: boolean; allowPlainFallback?: boolean }) {
    const ctx = this.context;
    const folder = await provider.folder(ref, { ...options, includeCounts: false });
    ctx.rememberFolderName(folder);
    ctx.requireFolders(await ctx.resolvedFolderRule(account, "write", provider, [folder.id]), [folder.id]);
    return ctx.parse(folder.id, "folder", account.id);
  }

}
