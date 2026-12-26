import { activeGrant } from "../auth/grants.ts";
import { accountAllows, displayAddress, effectiveSenderName, senderAddress, type AccountRecord } from "../domain/account.ts";
import { DispatchCancelled, DispatchCheckUnavailable, MailcpError, invalid, missing, searchPageLimit, unsupported } from "../domain/errors.ts";
import type { BatchOptions, Input, Selector } from "../domain/input.ts";
import type { FolderRole, Message } from "../domain/model.ts";
import {
  type Binary, type FileIdentity, type CheckAppendFolder, type CheckAttachmentSources, type CheckReplacement, type ClassificationChange, type Destination, type DirectoryChange, type Draft,
  type DraftMimeReview, type DraftSenderName, type DraftSnapshot, type MailFlags, type MailMutation, type MailProvider, type MutationResult, type SendContent, native,
} from "../domain/provider.ts";
import type { Ref } from "../domain/references.ts";
import { requireRecipients } from "../domain/recipient-policy.ts";
import { freeWorkflowSubrequests } from "../env.ts";
import { allowsFolders, clientPermissionGroups, clientPermissions, folderPermissions, folderRulesAuthority, type FolderRule, type Scope } from "../domain/scopes.ts";
import { cut, shorten } from "../domain/text.ts";
import { nativeCapability, requireMessageChanges, requireTagType, requireUpstreamScopes } from "../providers/capabilities.ts";
import { imapFolderLookup, supportsQueryRole } from "../providers/folder-roles.ts";
import { gmailFolderName, gmailImplicitRemovals, gmailInsertLabel, gmailMoveLabels, requireGmailCategories, requireGmailMoveSource, requireGmailRestore } from "../providers/gmail.ts";
import { aiFrom, approvalHtml, attachMimeFiles, checkSize, cleanHtml, fileIdentity, fileMetadata, maxBinary, mime, presentBody, quoteMessage, recipientCheck, relatedDraft, requireReplyHeader, reviewBody } from "../providers/mime.ts";
import { maxOutlookAttachments, maxOutlookForwardBody, requireCategoryUpdate, requireOutlookPhysicalFolder } from "../providers/outlook.ts";
import { loadUpload, registeredUpload, uploadRegistrations, loadForwardMime, storeForwardMime, temporaryBucket, type ForwardResource } from "../storage/resources.ts";
import { mimeInput, mimeReview, mimePreview, type UploadRows } from "./mime-input.ts";
import type { Context } from "./context.ts";
import { mailboxMoveSource, mailboxMoveDestinationScopes, mailboxMoveSourceScopes, moveBetweenMailboxes, requireMailboxDestination,
  requireMailboxMoveSource, requireMailboxMoveSourceSupport, requireMoveFolders, type MoveDestination } from "./mailbox-move.ts";

export const mutating = [
  "message_create", "message_update", "message_send", "message_reply", "message_forward", "message_move", "message_copy", "message_delete",
  "folder_create", "folder_update", "folder_move", "folder_copy", "folder_delete", "tag_create", "tag_update", "tag_delete",
  "trash_restore", "trash_purge", "trash_empty",
] as const;
export type WriteTool = typeof mutating[number];
type WithoutOptions<T> = T extends unknown ? Omit<T, "options"> : never;
type RequestOperation = { [K in WriteTool]: { tool: K; args: WithoutOptions<Input<K>> } }[WriteTool];
export type FlagOperation = Extract<RequestOperation, { tool: "message_update" }> & {
  args: { set: MailFlags };
  flagPlan: { scopes: Scope[]; folder: "state"; effects: ReturnType<typeof flagEffects>; readOnly?: Record<string, string> };
};
const localMove = { scopes: ["mail.move"], source: "move", target: "write" } as const;
// The saved action fully specifies a soft delete, including for in-flight
// jobs. Only the physical Trash folder needs to be resolved at run time.
const softDelete = { action: "message_delete", destination: { folder_role: "trash" }, ...localMove } as const;
const moveEffects = {
  local: { action: "moveWithinMailbox", scopes: localMove.scopes, transfer: false },
  imap: { action: "moveWithinImap", scopes: localMove.scopes, transfer: false },
  transfer: { action: "moveAcrossMailboxes", scopes: mailboxMoveSourceScopes, transfer: true },
} as const;
interface ExplicitMove {
  destination: Destination;
  sources?: Ref<"folder">[];
  // All items from one mailbox have the same effect. The live memberships
  // and the new UID (if any) are deliberately not part of the plan.
  bySource: Record<string, keyof typeof moveEffects>;
  gmail?: ReturnType<typeof gmailMoveLabels>;
}
type MoveOperation = Extract<RequestOperation, { tool: "message_move" }> & { movePlan?: ExplicitMove; flagPlan?: never };
export type Operation = (Exclude<RequestOperation, { tool: "message_move" }> & { flagPlan?: never }) | FlagOperation | MoveOperation;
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
  senderNamePriority?: "request";
  senderNames?: Record<string, string | null>;
  draftFrom?: Record<string, AddressInput>;
  draftSenderNames?: Record<number, DraftSenderName>;
  smtpVersions?: Record<number, number>;
  selectionId?: string;
  // Sources with no active targets still authorize the selection's read results.
  readOnly?: Record<string, string>;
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

export function requireAccountVersion(plan: Plan, account: AccountRecord, accountId: string) {
  if (account.id !== accountId || account.auth_version !== plan.accountVersions[accountId]) {
    throw new MailcpError("PERMISSION_DENIED", "The account authorization changed.");
  }
}

type AddressInput = NonNullable<Input<"message_create">["items"][number]["to"]>[number];
type AttachmentInput = NonNullable<Input<"message_create">["items"][number]["attachments"]>[number];

function composeItem(op: Operation, index: number) {
  return op.tool === "message_create" || op.tool === "message_reply" || op.tool === "message_forward" ? op.args.items[index]
    : op.tool === "message_update" ? op.args.content : undefined;
}

function fileLabels(files: FileIdentity[]) {
  return files.map(file => file.name + " · SHA-256 " + file.digest.slice(0, 16));
}

function fileSnapshot(ctx: Context, files: FileIdentity[], source?: string) {
  const identities = files.map(file => [file.name, file.mimeType, file.digest]);
  return ctx.refs.hash("mime-files", source ? [source, identities] : identities);
}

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

function outgoingFrom(account: AccountRecord, requested?: AddressInput) {
  const from = senderAddress(account, requested);
  return requested?.name ? { ...from, name: requested.name } : from;
}

function sendContent(account: AccountRecord, content?: SendContent) {
  return content?.from ? { ...content, from: outgoingFrom(account, content.from) } : content;
}

function composeHeaders(account: AccountRecord, item: ComposeInput & { action: "insert" | "draft" | "send" }, draftFrom?: AddressInput) {
  const { from, to, cc, bcc } = item;
  if (item.action === "insert") return { from: from ?? aiFrom, to: to ?? [{ address: account.address }], cc, bcc };
  if (item.action === "draft") return { from: from ?? draftFrom ?? senderAddress(account), to, cc, bcc };
  return { from: outgoingFrom(account, from), to, cc, bcc };
}

export interface Effect {
  account: string;
  senderMailbox?: string;
  senderName?: string;
  senderHeader?: string;
  authors?: string[];
  mime?: boolean;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string[];
  subject?: string;
  body_preview?: string;
  body_truncated?: boolean;
  html_preview?: string;
  html_markup?: string;
  html_truncated?: boolean;
  calendar_preview?: string;
  quote_preview?: string;
  quote_truncated?: boolean;
  attachments?: string[];
  original_attachments?: string[];
  draftFiles?: string[];
  originalFiles?: string[];
}

function htmlPreview(html?: string) {
  if (html === undefined) return {};
  const part = cut(html, 4000);
  return { html_markup: part.content, html_truncated: part.truncated };
}

export function writeRequest<T extends WriteTool>(tool: T, input: Input<T>) {
  const { options, ...args } = input as { options?: BatchOptions };
  return { operation: { tool, args } as Operation, options: options ?? {} };
}

export function operationSelector(operation: Operation): Selector | undefined {
  return "selector" in operation.args ? operation.args.selector as Selector : undefined;
}

export function hasItemPlan(operation: Operation) {
  return Boolean(operation.flagPlan || operation.tool === "message_move" && operation.movePlan);
}

export function localMovePreview(plan: Plan) {
  return !plan.moveDestination && (plan.operation.tool === softDelete.action || plan.operation.tool === "message_move");
}

export function needsMoveFolderCheck(ctx: Context, account: AccountRecord) {
  return ctx.folderRules(account, localMove.source).length > 0 || ctx.folderRules(account, "read").length > 0;
}

// Before the query is sealed only the candidate mailboxes are known. An
// explicit destination rules out local moves from every other mailbox.
export function mayPreviewMoveSources(ctx: Context, op: Operation, accounts: AccountRecord[], dryRun?: boolean) {
  if (op.tool !== softDelete.action && op.tool !== "message_move") return false;
  const destination = moveFolder(ctx, op)?.account;
  return (dryRun || accounts.some(account => ctx.needsConfirmation(account.id, localMove.source)))
    && accounts.some(account => (!destination || account.id === destination) && needsMoveFolderCheck(ctx, account));
}

export function explicitMessageIds(operation: Operation) {
  const selector = operationSelector(operation);
  if (selector?.type === "ids") return hasItemPlan(operation) ? selector.message_ids : [...new Set(selector.message_ids)];
}

type FlagAction = "markRead" | "markUnread" | "star" | "unstar" | "flag" | "unflag";

function flagEffects(flags: MailFlags) {
  const actions: FlagAction[] = [];
  if (flags.is_read !== undefined) actions.push(flags.is_read ? "markRead" : "markUnread");
  if (flags.is_starred !== undefined) actions.push(flags.is_starred ? "star" : "unstar");
  if (flags.is_flagged !== undefined) actions.push(flags.is_flagged ? "flag" : "unflag");
  return { actions, importance: flags.importance };
}

// Keep the flag values in args.set exactly once so existing workers can read
// these jobs. The selector and values are fixed before creating any job items.
export function prepareFlags(operation: Operation): Operation {
  if (operation.tool !== "message_update" || operation.flagPlan) return operation;
  const { set, selector, labels, categories, content } = operation.args;
  if (!set || labels || categories || content || operation.args.replace_received) return operation;
  // False is an explicit change. Keep star and flag distinct until capability
  // validation: only IMAP aliases the two, and it rejects conflicting values.
  const flags: MailFlags = Object.fromEntries(Object.entries(set).filter(([, value]) => value !== undefined));
  const targets = selector.type === "ids" ? { ...selector, message_ids: [...new Set(selector.message_ids)] } : selector;
  return { tool: "message_update", args: { selector: targets, set: flags },
    flagPlan: { scopes: requiredScopes(operation, 0), folder: "state", effects: flagEffects(flags) } };
}

export function reviewedFlags(operation: Extract<Operation, { tool: "message_update" }>) {
  // A combined label/category change still follows the ordinary update path.
  return operation.flagPlan?.effects ?? (operation.args.set && flagEffects(operation.args.set));
}

export function needsFlagFolderCheck(ctx: Context, account: AccountRecord, operation: FlagOperation) {
  return ctx.folderRules(account, operation.flagPlan.folder).length > 0;
}

// Only after selection is complete can a source be known to have no targets.
// Its read policy still matters. Client rules are bound by permissionRevision.
export function selectionReadDependency(ctx: Context, account: AccountRecord) {
  const { settings, config } = account;
  const source = config.kind === "imap" ? config.imap : config;
  return ctx.refs.hash("flag-selection-read", [account.id, account.provider, account.external_key, account.address, source,
    accountAllows(settings, "mail.read"), folderRulesAuthority(settings.policy?.folders).read ?? null,
    settings.policy?.actions.confirm.includes("read") === true]);
}

export function editImageBody(operation: Operation) {
  const edit = operation.tool === "message_update" ? operation.args.content : undefined;
  return edit?.body?.type === "html" && edit.attachments === undefined && /<img(?=[\s/>])/i.test(edit.body.content)
    ? edit.body : undefined;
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
  if (operation.tool === "message_send") {
    return operation.args.content?.from ? !operation.args.content.from.name : provider !== "gmail";
  }
  if (operation.tool === "message_create" && operation.args.items[index].mime) return false;
  return (operation.tool === "message_create" || operation.tool === "message_reply" || operation.tool === "message_forward")
    && operation.args.items[index].action === "send" && !operation.args.items[index].from?.name;
}

export function requireSendingName(plan: Plan, index: number, accountId: string, provider: AccountRecord["provider"],
  name?: string | null, dispatch?: { draftSenderName?: string | null }) {
  const op = plan.operation;
  const original = plan.senderNames?.[accountId];
  // An older approval may have displayed the account name instead of the requested name.
  // Retire this only after pre-marker plans can no longer be approved, dispatched or retried.
  if (op.tool === "message_create" || op.tool === "message_reply" || op.tool === "message_forward") {
    const item = op.args.items[index];
    if ("mime" in item && item.mime) return;
    if (item.action === "draft" && !item.from && plan.snapshots && !plan.draftFrom?.[accountId]) {
      throw new MailcpError("CONFLICT", "The approved draft has no saved sender. Submit a new request.");
    }
    if (!plan.senderNamePriority && original && item.action === "send" && item.from?.name && original !== item.from.name) {
      throw new MailcpError("CONFLICT", "The requested sender name differs from the previously reviewed name. Submit the operation again.");
    }
  }
  if (!usesDefaultSenderName(op, index, provider)) return;
  const baseline = op.tool === "message_send" && !op.args.content?.from ? plan.draftSenderNames?.[index] : undefined;
  // The provider compares an envelope-only baseline if the MIME also lacks From.
  const submittedDraft = baseline && typeof baseline === "object" ? undefined : baseline;
  const requested = submittedDraft ?? undefined;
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
    case "message_update": return op.args.replace_received ? ["mail.read", "mail.draft.edit", "mail.insert", "mail.move"]
      : op.args.content ? ["mail.draft.edit"] : ["mail.modify"];
    case "message_send": return ["mail.send"];
    case "message_reply":
    case "message_forward": return [op.args.items[index].action === "send" ? "mail.send" : "mail.create", "mail.read"];
    case "message_move": return [...localMove.scopes];
    case softDelete.action: return [...softDelete.scopes];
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
  if (operation.tool !== "message_move") return;
  if (operation.movePlan) return typeof operation.movePlan.destination === "object" ? operation.movePlan.destination : undefined;
  if ("folder_id" in operation.args.destination) return ctx.parse(operation.args.destination.folder_id, "folder");
}

function moveRoute(source: string, destination?: string) {
  return destination !== undefined && destination !== source ? "transfer" : "local";
}

function moveEffect(operation: MoveOperation, source: string, destination?: string) {
  // Selections and jobs sealed before explicit move planning still use the
  // saved destination. Never recreate a missing transfer checkpoint.
  if (!operation.movePlan) return moveEffects[moveRoute(source, destination)];
  const route = operation.movePlan.bySource[source];
  if (!route) throw new MailcpError("CONFLICT", "The move target is not in the submitted plan.");
  return moveEffects[route];
}

export function transfersMailbox(plan: Plan, source: string) {
  return plan.operation.tool === "message_move" && moveEffect(plan.operation, source, plan.moveDestination?.accountId).transfer;
}

export async function reviewedMove(ctx: Context, operation: MoveOperation) {
  const folder = moveFolder(ctx, operation);
  const sources = operation.args.source_folder_ids ?? [];
  let implicit = operation.movePlan?.gmail?.implicit ?? [];
  // Deferred selectors and old reviews have no recorded provider effects.
  if (!operation.movePlan && sources.length) {
    const source = ctx.parse(sources[0], "folder").account;
    const target = "folder_role" in operation.args.destination ? operation.args.destination.folder_role : folder;
    if (target && !moveEffect(operation, source, folder?.account).transfer) {
      const account = await ctx.require(source, ["account.read"], false).catch(() => undefined);
      if (account?.provider === "gmail") implicit = gmailImplicitRemovals(target)
        .filter(label => !sources.includes(ctx.refs.id(source, "folder", label)));
    }
  }
  return { folder, sources, implicit, action: (source: string) => operation.movePlan || folder
    ? moveEffect(operation, source, folder?.account).action : undefined };
}

function targetRequirement(operation: Operation, accountId: string, index: number, destination?: string) {
  if (operation.tool === "message_move") {
    const effect = moveEffect(operation, accountId, destination);
    if (effect.transfer || operation.movePlan) return effect;
  }
  return { scopes: requiredScopes(operation, index), transfer: false };
}

export function isDirectoryChange(operation: Operation) {
  return operation.tool === "folder_create" || operation.tool === "folder_update" || operation.tool === "folder_move"
    || operation.tool === "tag_create" || operation.tool === "tag_update";
}

export function messagePreviewPermission(operation: Operation) {
  if (operation.flagPlan) return operation.flagPlan.folder;
  if (operationSelector(operation)?.type !== "ids") return;
  switch (operation.tool) {
    case "message_update": return operation.args.content ? "modify" : "state";
    case "message_copy": return "read";
    case "trash_purge": return "purge";
    case softDelete.action:
    case "message_move":
    case "trash_restore": return transferFolders(operation.tool).source;
  }
}

type PreviewPermission = NonNullable<ReturnType<typeof messagePreviewPermission>>;
type PreviewSource = Pick<Message, "folder_ids" | "label_ids">;
interface FolderPreview {
  source?: PreviewSource;
  names?: ReadonlyMap<string, string>;
  // A single explicit message operation has one destination per mailbox.
  destinations?: Map<string, Destination>;
  destinationChecked?: boolean;
}

// Explicit IDs and INBOX can be addressed directly. Other roles need a live LIST.
export function imapAppendRole(item: { action: string; destination?: DestinationInput }) {
  if (item.action === "draft") return "drafts";
  if (item.action === "insert" && item.destination && "folder_role" in item.destination
    && item.destination.folder_role !== "inbox") return item.destination.folder_role;
}

export function transferDestination(operation: Operation) {
  if (operation.tool === softDelete.action) return softDelete.destination;
  if ("destination" in operation.args) return operation.args.destination;
}

export function transferRole(operation: Operation) {
  if (operation.tool === "message_move" && operation.movePlan) {
    const target = operation.movePlan.destination;
    return typeof target === "string" ? target : undefined;
  }
  const dest = transferDestination(operation);
  if (dest && "folder_role" in dest) return dest.folder_role;
}

export function transferFolders(action: "message_move" | "message_copy" | "trash_restore" | typeof softDelete.action) {
  if (action === "message_copy") return { source: undefined, target: localMove.target };
  return action === softDelete.action ? softDelete : localMove;
}

function imapTransferRole(operation: Operation) {
  const role = transferRole(operation);
  // A restore also has to rule out a secondary trash role on the destination.
  if (role !== "inbox" || operation.tool === "trash_restore") return role;
}

function requireImapRole(role: FolderRole) {
  if (!supportsQueryRole("imap", role)) unsupported("IMAP cannot resolve this folder role. Use a folder ID instead.");
}

function requireTransferFolder(account: AccountRecord, destination: Destination) {
  if (account.provider === "imap" && typeof destination === "string") requireImapRole(destination);
  if (account.provider === "outlook") requireOutlookPhysicalFolder(destination);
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
  if (op.flagPlan) return op.flagPlan.scopes;
  const required = appScopes(op, index);
  const selector = operationSelector(op);
  if (selector && selector.type !== "ids"
    || "items" in op.args && "attachments" in op.args.items[index] && op.args.items[index].attachments?.some(file => file.source === "existing")
    || op.tool === "message_update" && op.args.content?.attachments?.some(file => file.source === "existing")) {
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
  const requirement = targetRequirement(operation, id, index, moveFolder(ctx, operation)?.account);
  if (requirement.transfer) return requireMailboxMoveSource(ctx, id);
  const account = await ctx.require(id, requirement.scopes);
  requireDraftAccess(account, operation);
  return account;
}

export class Writer {
  private readonly context: Context;
  private readonly uploads = new WeakMap<Operation, NonNullable<UploadRows>>();
  private readonly submissionChecks = new WeakMap<Operation, Map<string, AccountRecord>>();
  constructor(context: Context) { this.context = context; }

  async prepareMove(operation: MoveOperation): Promise<MoveOperation> {
    if (operation.movePlan || operation.args.selector.type !== "ids") return operation;
    const { selector, destination, source_folder_ids } = operation.args;
    const message_ids = explicitMessageIds(operation)!;
    const accounts = [...new Set(message_ids.map(id => this.context.parse(id, "message").account))];
    const folder = this.destination(destination)!;
    const destinationAccount = typeof folder === "object" ? folder.account : undefined;
    const plan: ExplicitMove = {
      destination: folder, sources: source_folder_ids?.map(id => this.context.parse(id, "folder")),
      bySource: Object.fromEntries(accounts.map(id => [id, moveRoute(id, destinationAccount)])),
    };
    const prepared: MoveOperation = { tool: "message_move", args: { ...operation.args, selector: { ...selector, message_ids } }, movePlan: plan };
    // Reuse the ordinary batched grant check. targets() and preview() will
    // hit this Writer's cache, including for interleaved local/transfer items.
    const sources = await this.submissionAccounts(prepared, accounts.map(accountId => ({ accountId, index: 0 })));
    for (const account of sources) {
      if (plan.sources?.some(source => source.account !== account.id)) invalid("References must belong to the same account.");
      if (moveEffect(prepared, account.id).transfer) continue;
      if (account.provider === "gmail") plan.gmail ??= gmailMoveLabels(folder, plan.sources);
      requireTransferFolder(account, folder);
      if (account.provider === "imap") plan.bySource[account.id] = "imap";
    }
    return prepared;
  }

  async submissionAccounts(operation: Operation, targets: readonly Pick<Target, "accountId" | "index">[]) {
    const ctx = this.context;
    let accounts = this.submissionChecks.get(operation);
    if (!accounts) {
      accounts = new Map();
      this.submissionChecks.set(operation, accounts);
    }
    const folder = moveFolder(ctx, operation);
    const checks = targets.map(({ accountId, index }) => {
      const { transfer: crossMailbox, scopes } = targetRequirement(operation, accountId, index, folder?.account);
      return { accountId, scopes, crossMailbox, key: JSON.stringify([accountId, [...scopes].sort()]) };
    });
    const pending = new Map(checks.filter(check => !accounts.has(check.key)).map(check => [check.key, check]));
    const required = [...pending.values()];
    const validated = await ctx.accounts.requireMany(ctx.access, required);
    required.forEach(({ key, crossMailbox, scopes }, index) => {
      const account = validated[index];
      if (crossMailbox) {
        requireMailboxMoveSourceSupport(account);
        if (operation.tool === "message_move" && !operation.movePlan) {
          for (const id of operation.args.source_folder_ids ?? []) ctx.parse(id, "folder", account.id);
        }
      } else requireUpstreamScopes(account, scopes);
      requireDraftAccess(account, operation);
      if (!crossMailbox && !(operation.tool === "message_move" && operation.movePlan)) this.validateLocalOperation(operation, account, account.id);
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
    if (operation.tool === "trash_restore") requireRestoreDestination(account, destination);
    if (destination) requireTransferFolder(account, destination);
  }

  // These references are shared by every message in a mailbox, including saved selections.
  needsRolePreview(operation: Operation, account: AccountRecord) {
    return account.provider === "imap" && !!imapTransferRole(operation) || this.context.folderRules(account, localMove.target).length > 0;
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
    if (operation.tool === "message_move" || operation.tool === "message_copy"
      || operation.tool === softDelete.action || operation.tool === "trash_restore") {
      if (!ctx.folderRules(account, transferFolders(operation.tool).target).length) return;
      const folder = operation.tool === "message_move" && operation.movePlan ? operation.movePlan.destination
        : this.destination(transferDestination(operation), account.id);
      return ctx.mail(account, provider => this.writeDestination(account, provider, folder, account.provider === "imap"));
    }
    if (operation.tool === "message_update" && account.provider === "gmail" && operation.args.labels) {
      const labels = this.classifications(operation.args.labels, account.id)!;
      if (labels.replace?.length === 0) return;
      await ctx.mail(account, provider => provider.checkLabelChanges?.(labels) ?? unsupported());
    }
  }

  private gmailMove(operation: Extract<Operation, { tool: "message_move" }>, accountId?: string) {
    return operation.movePlan?.gmail ?? gmailMoveLabels(this.destination(operation.args.destination, accountId)!,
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
    if (operation.tool !== "message_move" || !folder || !sourceIds.some(id => moveEffect(operation, id, folder.account).transfer)) return;
    const account = await requireMailboxDestination(ctx, folder.account);
    const move: MoveDestination = { accountId: account.id, authVersion: account.auth_version, sourceRemoval: "purge" };
    return { account, folder, move };
  }

  requiresConfirmation(op: Operation, targets: readonly Pick<Target, "accountId" | "index">[], destination?: MoveDestination, readApproved = false) {
    const ctx = this.context;
    const confirms = (id: string, required: readonly Scope[]) => clientPermissions.some(group =>
      !(readApproved && group === "read") && ctx.needsConfirmation(id, group)
      && clientPermissionGroups[group].some(scope => required.includes(scope)));
    if (destination && confirms(destination.accountId, mailboxMoveDestinationScopes)
      && targets.some(({ accountId, index }) => targetRequirement(op, accountId, index, destination.accountId).transfer)) return true;
    return targets.some(({ accountId, index }) => confirms(accountId, targetRequirement(op, accountId, index, destination?.accountId).scopes));
  }

  validate(operation: Operation) {
    const selector = operationSelector(operation);
    if (operation.tool === "message_create" || operation.tool === "message_update") {
      const items = operation.tool === "message_create" ? operation.args.items : [operation.args.content];
      for (const item of items) if (item?.mime) {
        if (item.attachments?.length === 0) invalid("Omit attachments to retain the MIME files or provide files to append.");
        if ([item.subject, item.body, item.from, item.to, item.cc, item.bcc].some(value => value !== undefined)) {
          invalid("Choose either complete MIME or structured fields.");
        }
      }
    }
    // Deferred targets skip translate() at submission. Validate reference types now,
    // then check account ownership for each actual target when it is known.
    const deferred = selector && selector.type !== "ids";
    if (deferred && "destination" in operation.args) this.destination(operation.args.destination);
    if (operation.tool === "message_move" && deferred) {
      for (const id of operation.args.source_folder_ids ?? []) this.context.parse(id, "folder");
    }
    if (operation.tool === "message_update") {
      if (operation.args.replace_received && !operation.args.content) invalid("Specify the content to replace on received messages.");
      if (!operation.args.set && !operation.args.labels && !operation.args.categories && !operation.args.content) invalid("Specify a message change.");
      if (operation.args.content && (selector?.type !== "ids" || operation.args.set || operation.args.labels || operation.args.categories)) {
        invalid("Edit message content separately using explicit message IDs.");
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
    if (operation.tool === "message_send" && operation.args.content) supplied(operation.args.content);
    if (operation.tool === "message_create") {
      const keys = operation.args.items.map(item => item.idempotency_key).filter(Boolean);
      if (new Set(keys).size !== keys.length) invalid("Each item idempotency key must be unique in the batch.");
      for (const item of operation.args.items) {
        if (item.action !== "insert" && (item.is_read !== undefined || item.destination)) invalid("Direct-insert fields require the insert action.");
      }
    }
    if (operation.tool === "tag_update") for (const item of operation.args.items) if (item.name === undefined && item.color === undefined) invalid("Specify a name or color.");
  }

  private async checkUploads(operation: Operation, targets: readonly Pick<Target, "accountId" | "index">[]) {
    const inputs = targets.flatMap(({ accountId, index }) => {
      const item = composeItem(operation, index);
      if (!item) return [];
      const eml = "mime" in item && item.mime && "file_id" in item.mime ? item.mime.file_id : undefined;
      const files = item.attachments?.filter(file => file.source === "upload").map(file => file.file_id) ?? [];
      return eml || files.length ? [{ accountId, eml, files }] : [];
    });
    if (!inputs.length) return;
    const rows = await uploadRegistrations(this.context, inputs.flatMap(({ eml, files }) => eml ? [eml, ...files] : files));
    for (const { accountId, eml, files } of inputs) {
      if (eml) registeredUpload(rows, accountId, eml);
      checkSize(files.reduce((total, id) => total + registeredUpload(rows, accountId, id).size, 0), maxBinary);
    }
    this.uploads.set(operation, rows);
  }

  uploadSize(operation: Operation, accountId: string, id: string) {
    const rows = this.uploads.get(operation);
    if (!rows) throw new MailcpError("CONFLICT", "Upload registration missing. Submit the operation again.");
    return registeredUpload(rows, accountId, id).size;
  }

  private createDestination(item: Input<"message_create">["items"][number], account: AccountRecord) {
    const destination = this.destination(item.destination, account.id);
    if (item.action === "insert" && account.provider === "gmail") gmailInsertLabel(destination);
    if (account.provider === "imap" && typeof destination === "string") requireImapRole(destination);
    return destination;
  }

  async targets(operation: Operation) {
    const ctx = this.context;
    let targets: { accountId: string; index: number; ref?: string }[];
    const from = (ids: string[], kind: Ref["kind"]) => [...new Set(ids)].map((ref, index) => ({ accountId: ctx.parse(ref, kind).account, index, ref }));
    const items = <T>(values: T[], pick: (value: T) => { accountId: string; ref?: string }) => values.map((value, index) => ({ ...pick(value), index }));
    const item = (id: string, kind: Ref["kind"]) => ({ accountId: ctx.parse(id, kind).account, ref: id });
    const selector = operationSelector(operation);
    if (selector) {
      const ids = explicitMessageIds(operation);
      if (!ids) return [];
      targets = ids.map((id, index) => ({ ...item(id, "message"), index }));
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
    const accounts = await this.submissionAccounts(operation, targets);
    await this.checkUploads(operation, targets);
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
      if (operation.flagPlan || operation.tool === "message_move") {
        out.push(target);
        continue;
      }
      if (usesDefaultSenderName(operation, value.index, account.provider)) target.senderName = account.settings.senderName ?? null;
      if (account.config.kind === "imap" && appScopes(operation, value.index).includes("mail.send")) {
        target.smtpVersion = account.config.smtpVersion;
      }
      // The envelope of an uploaded EML is checked in the bounded preview
      // segment, or at execution for unreviewed jobs. Never download every
      // file during submission to discover whether a job must be queued.
      const item = composeItem(operation, target.index);
      if (item && "mime" in item && item.mime && "file_id" in item.mime) {
        if (operation.tool === "message_create") this.createDestination(operation.args.items[target.index], account);
        if (operation.tool === "message_update" && account.provider === "outlook") unsupported("Graph cannot replace the entire MIME.");
        await this.draft({ attachments: item.attachments }, account, false);
      } else await this.translate(operation, account, target, false);
      out.push(target);
    }
    return out;
  }

  async collectDraftSenderNames(operation: Operation, targets: Target[], d1Limit: number) {
    if (operation.tool === "message_send" && operation.args.content?.from) return;
    const ctx = this.context;
    const names: Record<number, DraftSenderName> = {};
    // Gmail transmits the original MIME and never applies a default sender name.
    const groups = Map.groupBy(targets.filter(target => target.senderName !== undefined), target => target.accountId);
    if (!groups.size) return;
    const accounts = await this.submissionAccounts(operation, [...groups.values()].map(group => group[0]));
    if (groups.size > 1) await ctx.prepareSearchCredentials(accounts, d1Limit);
    try {
      for (const account of accounts) {
        const group = groups.get(account.id)!;
        const refs = group.map(item => ctx.parse(item.ref!, "message", account.id));
        let senders: (DraftSenderName | undefined)[];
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
    if (operation.tool === "message_move" && operation.args.source_folder_ids) return true;
    if (permission === localMove.source) return needsMoveFolderCheck(ctx, account);
    if (ctx.folderRules(account, permission).length) return true;
    const labels = operation.tool === "message_update" && account.provider === "gmail" && operation.args.labels;
    return Boolean(labels) && ctx.folderRules(account, "read").length > 0;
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

  private async previewDirectoryChanges(operation: Exclude<Operation, MoveOperation>, account: AccountRecord, group: Target[]) {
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
      checkedDestinations?: Map<string, Destination>;
      priorTargets?: readonly Target[]; draftFrom?: Plan["draftFrom"] }) {
    const ctx = this.context;
    const recipients: Effect[] = [];
    const snapshots: Record<string, string> = {};
    let directoryDependencies: Plan["directoryDependencies"];
    const draftSenderNames: Record<number, string | null> = {};
    const accounts = new Set<string>();
    const authorized = await this.submissionAccounts(operation, targets);
    // Received replacements check the live source and Trash together on one provider connection.
    const replacing = operation.tool === "message_update" && operation.args.replace_received;
    const imageBody = editImageBody(operation);
    const permission = review?.checkedDestinations ? localMove.source : count > 1 && !replacing ? messagePreviewPermission(operation) : undefined;
    const directoryChange = isDirectoryChange(operation);
    const groups = permission || directoryChange || operation.tool === "folder_delete"
      ? Map.groupBy(targets, target => target.accountId) : undefined;
    const prior = directoryChange && review?.priorTargets ? Map.groupBy(review.priorTargets, target => target.accountId) : undefined;
    const outlookParents = new Map<string, Map<string, string | null>>();
    const sources = new Map<Target, PreviewSource>();
    const destinations = review?.checkedDestinations ?? new Map<string, Destination>();
    const checkFolders = permission && (moveDestination || authorized.some(account =>
      this.needsPreviewSource(operation, permission, account)
      || (permission === "move" || permission === "read") && ctx.folderRules(account, "write").length));
    const meter = review && (checkFolders || replacing || imageBody && authorized.some(account => account.provider !== "outlook")
      || operation.tool === "message_send" || operation.tool === "message_forward" || operation.tool === "folder_delete"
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
      if (!this.uploads.has(operation)) await this.checkUploads(operation, targets);
      const preview = mimePreview(this.uploads.get(operation));
      const files = await this.previewDraftInputs(operation, targets, authorized, preview, review?.reviewForward);
      for (; checked < targets.length; checked++) {
        const target = targets[checked];
        const account = authorized[checked];
        accounts.add(account.address);
        if (operation.tool === "folder_copy") {
          if (!review?.deferFolderCopyChecks || account.provider !== "outlook") await this.previewFolderCopy(operation, target, account);
          continue;
        }
        const move = operation.tool === "message_move" ? this.moveItem(operation, account, target) : undefined;
        if (move?.transfer) {
          await mailboxMoveSource(ctx, account, move.message, move.sourceFolders);
          continue;
        }
        // Fetch a mailbox only on its first target. A partial segment always
        // resumes from an input ordinal, never from a reordered mailbox group.
        const group = groups?.get(account.id);
        if (!review?.checkedDestinations && (!group || group[0] === target)) {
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
        if (group && (group.length > 1 || review?.checkedDestinations) && group[0] === target && permission) {
          await this.previewSources(operation, permission, account, group, sources);
        }
        if (operation.flagPlan) {
          await this.flagMutation(operation, account, target, sources.get(target));
          continue;
        }
        const folders = { source: sources.get(target), destinations, destinationChecked: !!review?.checkedDestinations };
        if (operation.tool === "message_move") {
          await this.authorizeFolders(account, move!.mutation, folders);
          continue;
        }
        const draftFrom = review?.draftFrom?.[account.id];
        const reviewed = files.get(target.index);
        const mutation = await this.authorizeFolders(account, await this.translate(operation, account, target, false, draftFrom, preview, reviewed),
          folders);
        if (reviewed && mutation.action === "message_update") {
          snapshots[target.ordinal] = fileSnapshot(ctx, reviewed);
          recipients.push({ account: account.address, attachments: fileLabels(reviewed) });
        }
        if (mutation.action === "message_update" && (mutation.checkReplacement || imageBody)) {
          const reviewed = account.provider !== "outlook" || mutation.checkReplacement
            ? await ctx.mail(account, provider => provider.previewEdit?.(mutation, imageBody?.content) ?? unsupported()) : undefined;
          if (imageBody) {
            if (!reviewed && account.provider !== "outlook") unsupported();
            const body = cut(reviewed?.text ?? reviewBody(imageBody), 1000);
            recipients.push({ account: account.address, body_preview: body.content, body_truncated: body.truncated,
              ...htmlPreview(reviewed?.html ?? approvalHtml(cleanHtml(imageBody.content))) });
            if (reviewed) snapshots[target.ordinal] = reviewed.revision;
          }
          continue;
        }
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
        const { data, hash, forward, draftSender } = await this.snapshot(operation, account, target,
          { captureForward: review?.reviewForward, names: reviewed && fileLabels(reviewed), draftFrom, preview });
        if (draftSender !== undefined) draftSenderNames[target.index] = draftSender;
        if (forward && review?.forwardJob) {
          review.forwardJob.files[target.ordinal] = await storeForwardMime(ctx, review.forwardJob.id, target.ordinal, forward);
        }
        if (data) {
          if (data.account !== account.address || mutation.action === "message_create" && mutation.mode === "insert") {
            data.senderMailbox = account.address;
          }
          recipients.push(data);
        }
        if (reviewed) snapshots[target.ordinal] = fileSnapshot(ctx, reviewed, hash);
        else if (hash) snapshots[target.ordinal] = hash;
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

  private async snapshot(op: Operation, account: AccountRecord, target: Target,
    { captureForward, names, draftFrom, preview }: { captureForward?: boolean; names?: string[]; draftFrom?: AddressInput; preview?: ReturnType<typeof mimePreview> } = {}): Promise<{
    data?: Effect; hash?: string; source?: Message; forward?: string; draftSender?: string | null; draftRevision?: string;
  }> {
    const ctx = this.context;
    const action = op.tool;
    const result = (data: Effect, extra?: unknown) =>
      ({ data, hash: extra === undefined ? undefined : ctx.refs.hash("preview", extra) });
    const policy = ctx.sendPolicy(account);
    const view = (input: Pick<ComposeInput, "from" | "to" | "cc" | "bcc" | "subject" | "body">, attachments?: string[]) => {
      const body = input.body && reviewBody(input.body);
      return {
        account: input.from?.address ?? account.address, senderName: input.from?.name, to: input.to?.map(displayAddress),
        cc: input.cc?.map(displayAddress), bcc: input.bcc?.map(displayAddress),
        ...htmlPreview(input.body?.type === "html" ? approvalHtml(cleanHtml(input.body.content)) : undefined),
        subject: input.subject, body_preview: shorten(body, 1000), body_truncated: body !== undefined && body.length > 1000, attachments,
      };
    };
    const existingDraft = ({ message, revision, htmlMarkup, calendarText, senderHeader }:
      Pick<DraftSnapshot, "message" | "htmlMarkup" | "calendarText" | "senderHeader"> & { revision: unknown },
      files: { name: string; id: string | number }[] | undefined = message.attachments) => {
      const gmail = account.provider === "gmail";
      const senderName = gmail || op.tool === "message_send" && op.args.content?.from
        ? message.from?.name : effectiveSenderName(account.settings.senderName, message.from?.name);
      const replyTo = message.reply_to?.map(displayAddress);
      const snapshot = result({ ...view(message, files?.map(file => file.name)), senderName, replyTo }, revision);
      if (senderHeader) snapshot.data.senderHeader = displayAddress(senderHeader);
      if (calendarText !== undefined) snapshot.data.calendar_preview = calendarText;
      Object.assign(snapshot.data, htmlPreview(htmlMarkup));
      snapshot.data.draftFiles = files?.map(file => ctx.refs.hash("review-file", [file.id, snapshot.hash]).slice(0, 10));
      return { ...snapshot, draftSender: gmail ? undefined : message.from?.name ?? null };
    };
    if (op.tool === "message_create") {
      const item = op.args.items[target.index];
      if (item.mime) {
        const raw = await mimeInput(ctx, account.id, item.mime, item.action === "send" ? account : undefined, preview);
        const { body, htmlMarkup, calendar, files } = mimeReview(raw);
        const data: Effect = {
          ...view({ ...raw.draft, body }, [...names ?? [], ...files]), ...htmlPreview(htmlMarkup),
          mime: true, authors: raw.from.map(displayAddress), senderHeader: raw.sender.map(displayAddress).join(", "),
          replyTo: raw.draft.replyTo?.map(displayAddress), calendar_preview: calendar,
        };
        return { data };
      }
      if (item.action === "send") requireRecipients(account, policy, item);
      return { data: view({ ...item, ...composeHeaders(account, item, draftFrom) }, names), hash: undefined };
    }
    if (op.tool === "message_send" || op.tool === "message_reply" || op.tool === "message_forward") {
      const ref = ctx.parse(target.ref!, "message", account.id);
      if (op.tool === "message_send" && account.provider !== "imap") {
        return ctx.mail(account, async provider => {
          if (!provider.draftSnapshot) unsupported("The provider cannot take a consistent draft snapshot.");
          return existingDraft(await provider.draftSnapshot(ref, undefined, sendContent(account, op.args.content)));
        });
      }
      const forwardsAttachments = account.provider === "outlook" && op.tool === "message_forward";
      const reviewedForward = captureForward && isOutlookForwardSend(op, target.index, account);
      if (reviewedForward) temporaryBucket(ctx.env);
      let draftMime: DraftMimeReview | undefined;
      const { read, capture } = await ctx.mail(account, async provider => {
        if (reviewedForward) await ctx.checkMessage(account, provider, ref);
        const capture = reviewedForward ? await provider.forwardSnapshot?.(ref) : undefined;
        if (reviewedForward && !capture) unsupported("The provider cannot take a consistent forwarding snapshot.");
        if (capture) {
          await ctx.requireReadableMessage(account, provider, capture.message);
          return { read: capture.message, capture };
        }
        const read = op.tool === "message_send"
          ? await provider.message(ref, { format: "text", attachments: true,
            draftReview: { body: op.args.content?.body, capture: review => { draftMime = review; } } })
          : await ctx.readMessage(account, provider, ref, { format: "text", attachments: forwardsAttachments });
        return { read, capture };
      });
      const raw = [read.id, read.modified_at, read.internet_message_id, read.from, read.body, read.attachments, read.subject, read.to, read.cc, read.bcc, read.reply_to];
      if (op.tool === "message_send") {
        if (!read.is_draft) invalid("Only drafts can be sent.");
        const outgoing = { ...read, ...sendContent(account, op.args.content) };
        if (draftMime) outgoing.body = draftMime.body;
        recipientCheck(outgoing);
        requireRecipients(account, policy, outgoing);
        const htmlMarkup = draftMime?.htmlMarkup;
        if (htmlMarkup !== undefined) raw.push(htmlMarkup);
        // A text preview cannot identify the original HTML, just as a filename
        // cannot identify the attachment. Bind the MIME when retaining either.
        if (draftMime && (draftMime.files.length || draftMime.calendarText !== undefined ||
          (draftMime.hasHtml && !op.args.content?.body))) raw.push(draftMime.revision);
        const review = existingDraft({ message: outgoing, revision: raw, htmlMarkup, calendarText: draftMime?.calendarText }, draftMime?.files);
        return { ...review, draftRevision: draftMime?.revision };
      }
      const item = op.args.items[target.index];
      const reply = action === "message_reply";
      if (reply && account.provider !== "outlook") requireReplyHeader(read);
      const draft = relatedDraft(read, { ...item, ...composeHeaders(account, item, draftFrom), attachments: undefined }, reply,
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
        attachmentNames = extras.attachments && fileLabels(extras.attachments.map(file => fileIdentity(file)));
      }
      return { ...result({ ...view(draft, attachmentNames),
        quote_preview: excerpt?.content, quote_truncated: excerpt?.truncated,
        original_attachments: forwardsAttachments ? read.attachments?.map(file => file.name) : undefined,
        originalFiles: forwardsAttachments ? read.attachments?.map(file => ctx.refs.hash("review-file", [read.id, file.id]).slice(0, 10)) : undefined,
      }, forward === undefined ? raw : undefined), source: read, forward };
    }
    return { data: undefined, hash: undefined };
  }

  private async previewDraftInputs(op: Operation, targets: Target[], accounts: AccountRecord[], preview: ReturnType<typeof mimePreview>, captureForward = false) {
    const ctx = this.context;
    const result = new Map<number, FileIdentity[]>();
    const originals = new Set<string>();
    const requests = targets.flatMap(({ index }, i) => {
      const item = composeItem(op, index);
      if (!item) return [];
      if ("mime" in item && item.mime && "file_id" in item.mime) originals.add(item.mime.file_id);
      const role = accounts[i].provider === "imap" && "action" in item ? imapAppendRole(item) : undefined;
      // Approved Graph forwards capture their own immutable MIME including all files.
      if ((!role && !item.attachments?.length) || captureForward && isOutlookForwardSend(op, index, accounts[i])) return [];
      return [{ index, account: accounts[i], attachments: item.attachments ?? [], role, appendMime: "mime" in item && !!item.mime }];
    });
    for (const group of Map.groupBy(requests, entry => entry.account.id).values()) {
      const key = (item: Extract<AttachmentInput, { source: "existing" }>) => JSON.stringify([item.message_id, item.attachment_id]);
      // Only full MIME appends need the bytes to measure the final wire message.
      const keep = new Set(group.flatMap(entry => entry.appendMime
        ? entry.attachments.map(file => file.source === "upload" ? file.file_id : key(file)) : []));
      const unique = new Map(group.flatMap(entry => entry.attachments.filter(item => item.source === "existing").map(item => [key(item), item] as const)));
      const account = group[0].account;
      const sources = [...unique.values()].map(item => ({
        message: ctx.parse(item.message_id, "message", account.id), ref: ctx.parse(item.attachment_id, "attachment", account.id),
        keepData: keep.has(key(item)),
      }));
      const roles = [...new Set(group.flatMap(entry => entry.role ? [entry.role] : []))];
      const append = roles.length ? { roles, check: this.appendFolderCheck(account) } : undefined;
      const identities = sources.length || append ? await ctx.mail(account, provider =>
        provider.previewDraftInputs(sources, this.attachmentCheck(account, provider), append)) : [];
      const byKey = new Map([...unique.keys()].map((id, i) => [id, identities[i]]));
      const uploaded = new Map<string, FileIdentity>();
      for (const entry of group) {
        if (!entry.attachments.length) continue;
        const files: FileIdentity[] = [];
        for (const item of entry.attachments) {
          if (item.source === "existing") files.push(byKey.get(key(item))!);
          else {
            let file = uploaded.get(item.file_id);
            if (!file) {
              // The same .eml may also be attached to another message in this segment.
              const upload = originals.has(item.file_id)
                ? (await mimeInput(ctx, account.id, item, undefined, preview)).upload!
                : await loadUpload(ctx, account.id, item.file_id, preview.rows);
              file = fileIdentity(upload, keep.has(item.file_id));
              uploaded.set(item.file_id, file);
            }
            files.push(file);
          }
        }
        checkSize(files.reduce((total, file) => total + file.size, 0), account.provider === "outlook" ? maxOutlookAttachments : maxBinary);
        result.set(entry.index, files);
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

  private appendFolderCheck(account: AccountRecord): CheckAppendFolder {
    const ctx = this.context;
    return async (directory, id) => {
      const rules = await ctx.resolvedFolderRule(account, "write", directory, [id], { refreshNames: true, refreshRoles: true });
      ctx.requireFolders(rules, [id]);
    };
  }

  private replacementCheck(account: AccountRecord): CheckReplacement {
    const ctx = this.context;
    return async (directory, source, trashId) => {
      const readIds = ctx.folderIds(account, source, true);
      const ids = (permission: "modify" | "move" | "write") =>
        ctx.folderIds(account, source, ctx.folderRules(account, permission).some(rule => rule.mode === "except"));
      const checks = [
        { permission: "read" as const, ids: readIds },
        { permission: "modify" as const, ids: ids("modify") },
        { permission: "move" as const, ids: ids("move") },
        { permission: "write" as const, ids: [...ids("write"), trashId] },
      ];
      const rules = await ctx.resolveFolderChecks(account, directory, checks, { refreshNames: true, refreshRoles: true });
      checks.forEach((check, index) => ctx.requireFolders(rules[index].rules, check.ids, check.permission !== "read"));
    };
  }

  private destination(input: DestinationInput | undefined, account?: string): Destination | undefined {
    return input && ("folder_id" in input ? this.context.parse(input.folder_id, "folder", account) : input.folder_role);
  }

  private async draft(input: ComposeInput, account: AccountRecord, read: boolean, limit = maxBinary): Promise<Draft> {
    const ctx = this.context;
    const { attachments, ...fields } = input;
    const sources = (attachments ?? []).filter(item => item.source === "existing").map(attachment => {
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
    if (read && attachments?.some(item => item.source === "upload")) {
      const rows = await uploadRegistrations(ctx, attachments.filter(item => item.source === "upload").map(item => item.file_id));
      const existing = files.splice(0);
      const uploaded = new Map<string, Binary>();
      let size = 0;
      for (const item of attachments) {
        const file = item.source === "upload"
          ? uploaded.get(item.file_id) ?? await loadUpload(ctx, account.id, item.file_id, rows) : existing.shift();
        if (!file) missing("An attachment is unavailable.");
        if (item.source === "upload") uploaded.set(item.file_id, file);
        size += file.data.length;
        checkSize(size, limit);
        files.push(file);
      }
    }
    for (const file of files) Object.assign(file, fileMetadata(file));
    return { ...fields, ...(attachments !== undefined ? { attachments: files } : {}) } satisfies Draft;
  }

  private classifications(value: Input<"message_update">["labels"], account?: string): ClassificationChange | undefined {
    const refs = (values?: string[]) => values?.map(id => this.context.parse(id, "tag", account));
    return value ? { add: refs(value.add), remove: refs(value.remove), replace: refs(value.replace) } : undefined;
  }

  private async translate(operation: Exclude<Operation, MoveOperation>, account: AccountRecord, entry: Target, execute: boolean, draftFrom?: AddressInput,
    preview?: ReturnType<typeof mimePreview>, reviewed?: FileIdentity[]): Promise<MailMutation> {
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
    const mimeFiles = (attachments?: AttachmentInput[]) => reviewed
      ? { attachments: reviewed.map(({ name, mimeType, data }) => ({ name, mimeType, data: data ?? missing("Missing MIME attachment data.") })) }
      : this.draft({ attachments }, account, execute);
    switch (operation.tool) {
      case "message_create": {
        const item = operation.args.items[index];
        if (item.action === "send" && !item.mime) recipientCheck(item);
        const destination = this.createDestination(item, account);
        if (item.mime) {
          const { draft } = await mimeInput(ctx, account.id, item.mime, item.action === "send" ? account : undefined, preview);
          if (item.action === "send") {
            recipientCheck(draft);
            requireRecipients(account, ctx.sendPolicy(account), draft);
          }
          const files = await mimeFiles(item.attachments);
          const raw = await attachMimeFiles(draft.raw!, files.attachments ?? []);
          if (account.provider === "outlook") checkSize(Math.ceil(raw.length / 3) * 4, maxOutlookForwardBody);
          return { action: operation.tool, mode: item.action, draft: { ...draft, ...files, raw }, destination, isRead: item.is_read };
        }
        if (item.subject === undefined || !item.body) invalid("Provide subject and body, or a complete MIME message.");
        const headers = composeHeaders(account, item, draftFrom);
        const files = await this.draft({ attachments: item.attachments }, account, execute);
        return { action: operation.tool, mode: item.action, draft: { ...headers, ...files,
          subject: item.subject, body: item.body }, destination, isRead: item.is_read };
      }
      case "message_update": {
        const edit = operation.args.content;
        if (edit?.mime && account.provider === "outlook") unsupported("Graph can only update draft fields, not replace the entire MIME.");
        const draft: Draft | undefined = edit && await (edit.mime ? mimeFiles(edit.attachments) : this.draft(edit, account, execute));
        if (edit?.mime && draft) {
          const { draft: original } = await mimeInput(ctx, account.id, edit.mime, undefined, preview);
          draft.raw = await attachMimeFiles(original.raw!, draft.attachments ?? []);
        }
        return {
        action: operation.tool, message: target("message"), flags: operation.args.set,
        labels: this.classifications(operation.args.labels, account.id), categories: this.classifications(operation.args.categories, account.id),
        draft,
        checkReplacement: operation.args.replace_received ? this.replacementCheck(account) : undefined,
        };
      }
      case "message_send": return { action: operation.tool, message: target("message"), content: sendContent(account, operation.args.content) };
      case "message_reply":
      case "message_forward": {
        const item = operation.args.items[index];
        if (operation.tool === "message_forward" && item.action === "send") recipientCheck(item);
        const { subject, body, attachments } = item;
        const draft = await this.draft({ ...composeHeaders(account, item, draftFrom), subject, body, attachments }, account, execute);
        return { action: operation.tool, message: target("message"), mode: item.action, replyAll: "mode" in item && item.mode === "all",
          draft };
      }
      case "message_copy": return { action: operation.tool, message: target("message"), destination: dest(operation.args.destination)! };
      case softDelete.action: return { action: softDelete.action, message: target("message") };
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

  private flagMutation(operation: FlagOperation, account: AccountRecord, target: Target, source?: PreviewSource) {
    const message = this.context.parse(target.ref!, "message", account.id);
    return this.authorizeMessageChange(account, { action: "message_update", message, flags: operation.args.set },
      operation.flagPlan.folder, source);
  }

  private moveItem(operation: MoveOperation, account: AccountRecord, item: Target) {
    const { movePlan, args } = operation;
    if (movePlan && (args.selector.type !== "ids" || args.selector.message_ids[item.index] !== item.ref)) {
      throw new MailcpError("CONFLICT", "The message no longer matches the submitted move.");
    }
    const message = this.context.parse(item.ref!, "message", account.id);
    const folder = moveFolder(this.context, operation);
    if (moveEffect(operation, account.id, folder?.account).transfer) {
      if (!folder || folder.account === account.id) invalid("The transfer destination is unavailable.");
      return { transfer: true as const, message, folder, sourceFolders: args.source_folder_ids };
    }
    const mutation: MailMutation = { action: "message_move", message,
      destination: movePlan?.destination ?? this.destination(args.destination, account.id)!,
      sources: movePlan ? movePlan.sources : args.source_folder_ids?.map(id => this.context.parse(id, "folder", account.id)),
      gmailLabels: account.provider === "gmail" ? movePlan?.gmail : undefined };
    return { transfer: false as const, mutation };
  }

  async apply(plan: Plan, entry: Target, jobId: string, account: AccountRecord, copy?: MutationResult,
    workflowId: string | null = null): Promise<MutationResult> {
    const { operation } = plan;
    const ctx = this.context;
    requireAccountVersion(plan, account, entry.accountId);
    if (operation.flagPlan) {
      const mutation = await this.flagMutation(operation, account, entry);
      return ctx.mail(account, provider => provider.write(mutation), true);
    }
    if (operation.tool === "message_move") {
      const move = this.moveItem(operation, account, entry);
      if (!move.transfer) {
        const mutation = await this.authorizeFolders(account, move.mutation);
        return ctx.mail(account, provider => provider.write(mutation), true);
      }
      if (plan.moveDestination?.sourceRemoval !== "purge" || plan.moveDestination.accountId !== move.folder.account) {
        throw new MailcpError("PERMISSION_DENIED", "Submit a new cross-mailbox move for this destination.");
      }
      return moveBetweenMailboxes(ctx, { source: account, message: move.message,
        sourceFolders: move.sourceFolders, destination: plan.moveDestination, folder: move.folder,
        permissionRevision: plan.permissionRevision, jobId, ordinal: entry.ordinal }, copy);
    }
    if (account.provider === "imap" && !plan.directoryDependencies?.[entry.ordinal]
      && (operation.tool === "folder_create" || operation.tool === "folder_update" || operation.tool === "folder_move")
      && operation.args.items.length > Object.keys(plan.accountVersions).length
      && operation.args.items.some((item, i) => i !== entry.index
        && ("account_id" in item ? item.account_id : ctx.parse(item.folder_id, "folder").account) === account.id)) {
      throw new MailcpError("CONFLICT", "The IMAP batch lacks verified path dependencies. Submit a new request.");
    }
    if (account.config.kind === "imap") requireSmtpVersion(plan, entry.index, entry.ordinal, account.config.smtpVersion);
    requireSendingName(plan, entry.index, entry.accountId, account.provider, account.settings.senderName);
    const beforeSend = (draftSenderName?: string | null) => this.checkDelivery(plan, entry, jobId, workflowId, account, draftSenderName);
    const snapshot = plan.snapshots?.[entry.ordinal];
    if (plan.snapshots && !snapshot && account.provider !== "outlook" && editImageBody(operation)) {
      throw new MailcpError("CONFLICT", "The approved edit has no inline image snapshot. Request a new preview.");
    }
    const forward = plan.forwardFiles?.[entry.ordinal];
    const forwardItem = operation.tool === "message_forward" ? operation.args.items[entry.index] : undefined;
    if (forwardItem?.action === "send" && account.provider === "outlook" && (forward || snapshot)) {
      if (!forward) throw new MailcpError("CONFLICT", "This request has no saved forwarding snapshot. Submit a new request.");
      const ref = ctx.parse(entry.ref!, "message", account.id);
      return ctx.mail(account, async provider => {
        if (!provider.sendForwardSnapshot) unsupported("The provider cannot send a forwarding snapshot.");
        const sources = new Set([entry.ref!, ...forwardItem.attachments?.filter(item => item.source === "existing").map(attachment => attachment.message_id) ?? []]);
        for (const source of sources) await ctx.checkMessage(account, provider, ctx.parse(source, "message", account.id), "read", { refreshNames: true });
        const mimeBase64 = await loadForwardMime(ctx, jobId, entry.ordinal, account.id, forward.id);
        return provider.sendForwardSnapshot(ref, mimeBase64, beforeSend);
      }, true);
    }
    const baseline = plan.draftSenderNames?.[entry.index];
    const envelopeOnly = baseline != null && typeof baseline === "object";
    const expectedSenderName = plan.senderNames?.[entry.accountId] ?? (envelopeOnly ? undefined : baseline);
    if (snapshot && operation.tool === "message_send" && account.provider !== "imap") {
      const ref = ctx.parse(entry.ref!, "message", account.id);
      return ctx.mail(account, async provider => {
        if (!provider.draftSnapshot) unsupported("The provider cannot take a consistent draft snapshot.");
        const draft = await provider.draftSnapshot(ref, expectedSenderName, sendContent(account, operation.args.content));
        if (ctx.refs.hash("preview", draft.revision) !== snapshot) {
          throw new MailcpError("CONFLICT", "The approved source changed. Request a new preview.");
        }
        return draft.send(beforeSend);
      }, true);
    }
    // Recheck an edit against the very MIME source being rebuilt, without a second read.
    const related = operation.tool === "message_reply" || operation.tool === "message_forward";
    const references = composeItem(operation, entry.index)?.attachments;
    const draftFrom = plan.draftFrom?.[account.id];
    const verified = snapshot && (related || operation.tool === "message_send")
      ? await this.snapshot(operation, account, entry, { draftFrom }) : undefined;
    const mail = await this.translate(operation, account, entry, true, draftFrom);
    if (plan.snapshots && references?.length && "draft" in mail) {
      const files = mail.draft?.attachments?.map(file => fileIdentity(file)) ?? [];
      if (files.length !== references.length || fileSnapshot(ctx, files, verified?.hash) !== snapshot) {
        throw new MailcpError("CONFLICT", "The approved attachments or source changed. Request a new preview.");
      }
    } else if (mail.action === "message_update" && snapshot) mail.expectedEditRevision = snapshot;
    else if (snapshot && verified?.hash !== snapshot) {
      throw new MailcpError("CONFLICT", "The approved source changed. Request a new preview.");
    }
    if (mail.action === "message_reply" || mail.action === "message_forward") mail.source = verified?.source;
    const checked = await this.authorizeFolders(account, mail);
    if (checked.action === "message_send") {
      checked.expectedSenderName = expectedSenderName;
      if (verified?.draftRevision) checked.expectedDraftRevision = verified.draftRevision;
      if (envelopeOnly && expectedSenderName === undefined) checked.expectUnnamedEnvelope = true;
    }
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
    if (op.action === "message_move" || op.action === softDelete.action || op.action === "trash_restore" || op.action === "message_copy") {
      const transfer = transferFolders(op.action);
      const restrictedSource = transfer.source ? rule(transfer.source) : undefined;
      const deleting = op.action === softDelete.action;
      const target = deleting ? softDelete.destination.folder_role : op.destination;
      const sources = op.action === "message_move" ? op.sources?.map(ref => ctx.refs.id(account.id, "folder", ...ref.parts)) : undefined;
      // Gmail checks the current labels itself when executing a move. Previews
      // need their own check even without any directory restrictions.
      const checkSource = Boolean(restrictedSource || rule("read") || sources && (preview || account.provider !== "gmail"));
      if (!checkSource && !rule(transfer.target)) return op;
      return ctx.mail(account, async provider => {
        let destination = preview?.destinations?.get(account.id);
        // Selection previews check the target once per mailbox. After a page
        // boundary only a blind move needs the physical destination again.
        if (!destination && !preview?.destinationChecked) {
          destination = await this.writeDestination(account, provider, target, account.provider === "imap",
            account.provider === "imap" && [restrictedSource, rule("read")].some(rules => rules && rules.some(r => r.roles?.length)));
        }
        if (destination) preview?.destinations?.set(account.id, destination);
        const move = op.action === "message_move" && account.provider === "gmail" ? op.gmailLabels ?? gmailMoveLabels(op.destination, op.sources) : undefined;
        const trash = deleting || !!move?.trash;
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
            ...restrictedSource && transfer.source ? [{ permission: transfer.source, ids: affected }] : [],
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
            if (deleting) return { ...op, destination: typeof destination === "object" ? destination : undefined, expectedFolderIds };
            if (op.action === "trash_restore") return { ...op, destination, expectedFolderIds };
            return { ...op, destination: destination ?? op.destination, expectedFolderIds };
          }
        }
        if (deleting) return typeof destination === "object" ? { ...op, destination } : op;
        return destination ? { ...op, destination } : op;
      });
    }
    if (op.action === "message_create" && op.mode === "insert" && rule("write")) {
      if (!preview) {
        // Authorize the resolved destination on the connection doing the write.
        await ctx.beginRead(account);
        return { ...op, checkAppendFolder: this.appendFolderCheck(account) };
      }
      // The grouped preview has already authorized the resolved roles.
      if (account.provider === "imap" && typeof op.destination === "string" && op.destination !== "inbox") return op;
      const destination = await ctx.mail(account, provider => this.writeDestination(account, provider, op.destination ?? "inbox", true));
      return { ...op, destination };
    }
    if (op.action === "message_update" && op.checkReplacement) {
      if (!preview) await ctx.beginRead(account);
      return op;
    }
    if (op.action === "message_update" || op.action === "trash_purge") {
      const permission = op.action === "trash_purge" ? "purge" : op.draft ? "modify" : "state";
      return this.authorizeMessageChange(account, op, permission, preview?.source);
    }
    if ((op.action === "message_reply" || op.action === "message_forward") && rule("read")) {
      await ctx.mail(account, provider => ctx.checkMessage(account, provider, op.message, "read", {
        refreshNames: !!op.source, refreshRoles: !!op.source && account.provider === "imap",
      }));
      if (!op.source) {
        op.checkQuote = (directory, message) => ctx.requireReadableMessage(account, directory, message);
      }
    }
    if (op.action === "message_send" || op.action === "message_create" || op.action === "message_reply" || op.action === "message_forward") {
      const mode = op.action === "message_send" ? "send" : op.mode;
      if (mode === "insert" || !rule("write")) return op;
      if (account.provider === "imap") {
        // Check the actual APPEND path on dispatch. Sent copies are best effort after SMTP acceptance.
        if (!preview) {
          if (mode === "draft") await ctx.beginRead(account);
          op.checkAppendFolder = this.appendFolderCheck(account);
        }
      } else if (mode === "draft") {
        await ctx.mail(account, provider => this.writeDestination(account, provider, "drafts"));
      }
    }
    return op;
  }

  private async authorizeMessageChange(account: AccountRecord, op: Extract<MailMutation, { action: "message_update" | "trash_purge" }>,
    permission: "state" | "modify" | "purge", preview?: PreviewSource): Promise<MailMutation> {
    const ctx = this.context;
    const rules = ctx.folderRules(account, permission);
    const labels = op.action === "message_update" && account.provider === "gmail" ? op.labels : undefined;
    const checkLabels = labels && ctx.folderRules(account, "read").length;
    if (!rules.length && !checkLabels) return op;
    return ctx.mail(account, async provider => {
      const source = preview ?? await provider.message(op.message, { format: "metadata" });
      const folders = ctx.folderIds(account, source, rules.some(item => item.mode === "except"));
      ctx.requireFolders(await ctx.resolvedFolderRule(account, permission, provider, folders), folders);
      if (labels && checkLabels) {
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

  private async checkBlindMove(account: AccountRecord, provider: MailProvider, source: PreviewSource, target: Destination, sources: string[]) {
    const ctx = this.context;
    let destination: Ref<"folder">;
    if (typeof target !== "string") destination = target;
    else if (account.provider === "imap" && target === "inbox") destination = { kind: "folder", account: account.id, parts: ["INBOX"] };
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
