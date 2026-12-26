import { CredentialRefreshDeferred } from "../credentials/credentials.ts";
import { senderAddress, type AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid, searchPageLimit } from "../domain/errors.ts";
import type { BatchOptions, Input, Selector } from "../domain/input.ts";
import { connectScope, type FolderRule } from "../domain/scopes.ts";
import { freeWorkflowSubrequests } from "../env.ts";
import { gmailTrashLabel, imapFolderLookup, imapNeedsName } from "../providers/folder-roles.ts";
import { gmailDraftPageLimit, metadataBatchSize } from "../providers/gmail.ts";
import { graphBatchSize } from "../providers/graph.ts";
import { maxBinary } from "../providers/mime.ts";
import { JobStore, inspectInstance, isActive, jobScopes, requireCurrentSelection, requeueJobItems, retryCandidates, type BuildPayload, type ComposePreview, type JobRow, type Reservation } from "../storage/jobs.ts";
import { discardUnregisteredForwardMime, forwardExecutionWindow, jobRetryLifetime, type ForwardResource } from "../storage/resources.ts";
import { isWholeMailboxQuery, selectionNeedsPreview, Selections, type QuerySelector, type Selection } from "../storage/selections.ts";
import { Context } from "./context.ts";
import { Reader } from "./read.ts";
import type { Destination } from "../domain/provider.ts";
import { appScopes, editImageBody, folderCopyChecksNewFolders, imapAppendRole, isDirectoryChange, isOutlookForwardSend, localMovePreview, messagePreviewPermission, needsFlagFolderCheck, needsMoveFolderCheck, operationSelector, prepareFlags, requireAccountVersion, requirePermissionRevision, requireSendingName, requireSmtpVersion, selectionReadDependency, transferFolders, transferRole, transfersMailbox, Writer, type Operation, type Plan, type Target } from "./write.ts";
import { mailboxMoveFolder, requireMailboxDestination } from "./mailbox-move.ts";
import { runItems } from "../workflows/items.ts";

const autoSyncMaximum = 3;
// MailCP's conservative preflight budget, independent of the platform's D1 limit.
const syncD1Budget = 50;
const jobRequestQueries = 22;
const moveItemQueries = { sameMailbox: 8, gmail: 12, imap: 12, outlook: 20 } as const;
// Claim, refresh grant, check account, reserve quota and persist outcome.
const writeItemQueries = 5;

type ComposeOperation = Extract<Operation, { tool: "message_create" | "message_reply" | "message_forward" | "message_send" }>;
function isComposeOperation(op: Operation): op is ComposeOperation {
  return op.tool === "message_create" || op.tool === "message_reply" || op.tool === "message_forward" || op.tool === "message_send";
}

// Approval and dispatch both need the bytes, not just the names.
function attachmentRequests(provider: AccountRecord["provider"], rules: readonly FolderRule[], messages: number, files: number) {
  if (!messages) return 0;
  if (provider === "imap") return 3; // DNS and one connection, including both folder checks.
  const gmail = provider === "gmail";
  const batches = Math.ceil(messages / (gmail ? metadataBatchSize : graphBatchSize));
  const names = rules.some(rule => rule.names?.length) ? (gmail ? 1 : batches) : 0;
  const checks = rules.length ? 2 * (batches + names) : 0;
  return (gmail ? messages : Math.ceil(files / graphBatchSize)) + checks + files;
}

const needsNames = (rules: FolderRule[]) => rules.some(rule => rule.names?.length);
const needsRoles = (rules: FolderRule[]) => rules.some(rule => rule.roles?.length);

function imapCheckRequests(rules: FolderRule[], ids: (string | undefined)[]) {
  // The membership lookup and an optional directory lookup each need DNS and a socket.
  return rules.length ? 3 * (1 + Number(ids.some(id => imapFolderLookup(rules, id)))) : 0;
}

type MailChange = Extract<Operation, { tool: "message_move" | "message_copy" | "message_delete" | "trash_restore" | "trash_purge" | "message_update" }>;

function imapSourceId(ctx: Context, target: Target) {
  const [path] = ctx.parse(target.ref!, "message", target.accountId).parts;
  return ctx.refs.id(target.accountId, "folder", path);
}

function imapDraftRequests(ctx: Context, account: AccountRecord, targets: Target[],
  compose: Exclude<ComposeOperation, { tool: "message_send" }> | undefined, send: boolean) {
  const read = ctx.folderRules(account, "read");
  const results: (string | undefined)[] = [];
  let total = send ? 3 : 0; // One sender lookup for all existing drafts.
  for (const target of targets) {
    const source = target.ref ? imapSourceId(ctx, target) : undefined;
    if (source) results.push(source);
    total += 3; // Read or replace the draft, or prepare the new message.
    if (!compose) {
      if (send) total += 3; // SMTP
      else total += imapCheckRequests(ctx.folderRules(account, "modify"), [source]);
      continue;
    }
    if (source) total += imapCheckRequests(read, [source]);
    const item = compose.args.items[target.index];
    if (item.action === "send") total += 3;
    else if (item.action === "insert") {
      const dest = item.destination;
      const id = !dest || "folder_role" in dest && dest.folder_role === "inbox" ? ctx.refs.id(account.id, "folder", "INBOX")
        : "folder_id" in dest ? dest.folder_id : undefined;
      // Resolve and authorize APPEND on the same connection as the insert.
      results.push(id);
    } else {
      // Draft APPEND resolves its path on the compose connection. The result
      // may need a separate directory lookup since the path isn't known yet.
      results.push(undefined);
    }
  }
  if (results.length && ctx.access.scopes.get(account.id)?.has("mail.read")) total += imapCheckRequests(read, results);
  return total;
}

function changeRequests(ctx: Context, op: MailChange, accounts: AccountRecord[], targets: Target[]) {
  const role = transferRole(op);
  const id = "destination" in op.args && op.args.destination && "folder_id" in op.args.destination
    ? op.args.destination.folder_id : undefined;
  let total = 0;
  const byId = new Map(accounts.map(account => [account.id, account]));
  for (const [accountId, group] of Map.groupBy(targets, target => target.accountId)) {
    const account = byId.get(accountId)!;
    const read = ctx.folderRules(account, "read");
    const sourceIds = account.provider === "imap" ? group.map(target => imapSourceId(ctx, target)) : [];
    const targetId = role === "inbox" ? ctx.refs.id(accountId, "folder", "INBOX") : id;
    // Result references are rechecked together once per restricted mailbox.
    if (read.length && ctx.access.scopes.get(accountId)?.has("mail.read")) total += account.provider === "imap"
      ? imapCheckRequests(read, role || id ? [...sourceIds, targetId] : sourceIds)
      : 1 + Number(needsNames(read)) + Number(account.provider === "outlook" && needsRoles(read));
    if (op.tool === "message_update" || op.tool === "trash_purge") {
      const purge = op.tool === "trash_purge";
      const rules = ctx.folderRules(account, purge ? "purge" : op.flagPlan?.folder ?? "state");
      // IMAP checks flags and trash membership on the write connection.
      // Folder policy checks precede that connection for each individual item.
      if (account.provider === "imap") {
        for (const sourceId of sourceIds) total += 3 + imapCheckRequests(rules, [sourceId]);
      } else {
        total += group.length * (2 + Number(purge) + Number(rules.length > 0) + Number(needsNames(rules))
          + Number(account.provider === "outlook" && needsRoles(rules)));
      }
      continue;
    }
    const transfer = transferFolders(op.tool);
    const move = transfer.source ? ctx.folderRules(account, transfer.source) : [];
    const write = ctx.folderRules(account, transfer.target);
    const source = [...move, ...read];
    const checkSource = source.length > 0 || op.tool === "message_move" && !!op.args.source_folder_ids?.length;
    // A role-based transfer may include other providers in the same invocation.
    if (account.provider === "gmail") {
      total += group.length * (3 + Number(checkSource) + Number(needsNames([...source, ...write])));
    } else if (account.provider === "outlook") {
      const lookups = [move, read, write].reduce((n, rules) => n + Number(needsNames(rules)) + Number(needsRoles(rules)), 0);
      total += group.length * (1 + Number(checkSource) + Number(!!role) + Number(op.tool === "trash_restore") + lookups);
    } else {
      const targetList = write.length > 0 && (!targetId || !!imapFolderLookup(write, targetId));
      // Strict LIST covers role and name checks on both sides. A blind move
      // may also have to resolve a target outside the write rules.
      const shared = targetList && (!targetId || needsRoles(source) || needsRoles(write));
      for (const sourceId of sourceIds) {
        const sourceList = !shared && !!imapFolderLookup(source, sourceId);
        const readableById = !imapFolderLookup(read, sourceId) && read.every(rule =>
          rule.folders.some(folder => folder.id === sourceId) === (rule.mode === "only"));
        const blind = !targetList && op.tool !== "message_copy" && !readableById
          && (!targetId || !needsRoles(source) && !!imapFolderLookup(read, targetId));
        total += 3 * (1 + Number(checkSource) + Number(targetList) + Number(sourceList) + Number(blind));
      }
    }
  }
  return total;
}

function imapMoveSourceRequests(rules: FolderRule[], id?: string, first = true) {
  // Inspect metadata, fetch MIME, revalidate before copying, then open for
  // deletion. The final check runs on the deletion connection. Only the first
  // inspection of a path can need a new directory in the same Context.
  const initial = first && !!imapFolderLookup(rules, id);
  const refreshed = rules.filter(rule => rule.roles?.length).length + Number(imapNeedsName(rules, id));
  return 3 * (4 + Number(initial) + refreshed);
}

// Workflow steps have independent directory caches, even in the same instance.
// A different mailbox can run next if the first one is throttled.
export function mailboxMoveStepLimit(ctx: Context, plan: Plan) {
  const op = plan.operation;
  if (op.tool !== "message_move" || !plan.moveDestination || !("folder_id" in op.args.destination)) return 2;
  const { imapFolders, folderRules } = ctx.access;
  if (!imapFolders?.size) return 2;
  // Reuse the grant query instead of loading all source accounts on each step.
  const policies = (id: string) => [imapFolders.get(id), folderRules?.get(id)];
  const destination = plan.moveDestination.accountId;
  const write = policies(destination).flatMap(policy => policy?.write ?? []);
  const target = imapFolders.has(destination)
    ? 3 * (2 + Number(!!imapFolderLookup(write, op.args.destination.folder_id)))
    : 5; // Gmail custom label, hierarchy, insert and copy verification.
  const sources = op.args.selector.type === "ids"
    ? Map.groupBy(op.args.selector.message_ids.map(id => ctx.parse(id, "message")), ref => ref.account) : undefined;
  for (const id of Object.keys(plan.accountVersions)) {
    if (id === destination || !imapFolders.has(id)) continue;
    const rules = policies(id).flatMap(policy => [policy?.read, policy?.purge]).filter(rule => rule !== undefined);
    const folders = sources?.get(id)?.map(ref => ctx.refs.id(id, "folder", ref.parts[0]));
    if ((folders ?? [undefined]).some(id => 2 * (imapMoveSourceRequests(rules, id) + target) > freeWorkflowSubrequests)) return 1;
  }
  return 2;
}

function mailboxMoveRequests(ctx: Context, op: Extract<Operation, { tool: "message_move" }>,
  sources: AccountRecord[], targets: Target[], destination: AccountRecord) {
  const local = targets.filter(target => target.accountId === destination.id);
  const copies = targets.length - local.length;
  const folder = "folder_id" in op.args.destination ? op.args.destination.folder_id : undefined;
  let total = changeRequests(ctx, op, sources, local);
  // Local items already reserved the destination's result visibility check.
  const destinationRead = !local.length && ctx.access.scopes.get(destination.id)?.has("mail.read")
    ? ctx.folderRules(destination, "read") : [];
  // Check the destination on submission and before each APPEND. APPEND rechecks
  // its own directory on the open socket. Verify the copy on a separate one.
  if (destination.provider === "imap") {
    const lookup = imapFolderLookup(ctx.folderRules(destination, "write"), folder);
    total += 3 * (2 * copies + (lookup ? copies + 1 : 0));
    // APPEND retains the directory and destination name for result checks in
    // this Context. The new UIDs still need their own membership lookup.
    if (destinationRead.length) total += lookup ? 3 : imapCheckRequests(destinationRead, [folder]);
  } else {
    // Gmail custom label details and hierarchy, insert and receipt verification.
    total += 2 + 4 * copies;
    if (destinationRead.length) total += 1 + Number(needsNames(destinationRead));
  }

  const byId = new Map(sources.map(account => [account.id, account]));
  for (const [id, group] of Map.groupBy(targets, target => target.accountId)) {
    if (id === destination.id) continue;
    const account = byId.get(id)!;
    const read = ctx.folderRules(account, "read");
    const purge = ctx.folderRules(account, "purge");
    const rules = [...read, ...purge];
    if (account.provider === "imap") {
      const seen = new Set<string>();
      for (const item of group) {
        const sourceId = imapSourceId(ctx, item);
        total += imapMoveSourceRequests(rules, sourceId, !seen.has(sourceId));
        seen.add(sourceId);
      }
      if (read.length) total += 3; // Result memberships for the same source paths.
    } else {
      // Three metadata checks, raw MIME, permanent removal, and result visibility.
      const graph = account.provider === "outlook";
      const roles = graph ? Number(needsRoles(read)) + Number(needsRoles(purge)) : 0;
      total += group.length * ((graph ? 5 : 6) + 3 * (roles + Number(needsNames(rules))));
      if (read.length) total += 1 + Number(needsNames(read)) + Number(graph && needsRoles(read));
    }
  }
  return total;
}

type PreviewSegment = Awaited<ReturnType<Writer["preview"]>>;
function appendPreview(payload: ComposePreview, segment: PreviewSegment) {
  payload.offset += segment.checked;
  if (payload.dryRun) return;
  payload.effects.push(...segment.preview.effects);
  payload.plan.snapshots = { ...payload.plan.snapshots, ...segment.snapshots };
  if (segment.directoryDependencies) {
    payload.plan.directoryDependencies = { ...payload.plan.directoryDependencies, ...segment.directoryDependencies };
  }
  if (segment.draftSenderNames) {
    payload.plan.draftSenderNames = { ...payload.plan.draftSenderNames, ...segment.draftSenderNames };
  }
}

function versions(accounts: AccountRecord[]) { return Object.fromEntries(accounts.map(account => [account.id, account.auth_version])); }

export class Jobs {
  private readonly ctx: Context;
  private readonly store: JobStore;
  private readonly selections: Selections;
  private readonly reader: Reader;
  private readonly writer: Writer;

  constructor(context: Context) {
    this.ctx = context;
    this.store = new JobStore(context);
    this.selections = new Selections(context);
    this.reader = new Reader(context);
    this.writer = new Writer(context);
  }

  async selectionAccounts(selector: Selector) {
    const ctx = this.ctx;
    const scope = "mail.read";
    if (selector.type === "ids") {
      return ctx.allowed(selector.message_ids.map(id => ctx.parse(id, "message").account), scope);
    }
    if (selector.type === "selection") return this.selections.accounts(await this.selections.get(selector.selection_id, true), scope);
    for (const id of selector.exclude_ids ?? []) {
      if (!selector.account_ids.includes(ctx.parse(id, "message").account)) invalid("The reference is outside the selected accounts.");
    }
    const { accounts } = await this.reader.mailSources({ filter: { ...selector.filter, account_ids: selector.account_ids } }, scope, false);
    return accounts;
  }

  async selectionCreate(input: Input<"selection_create">, approved = false) {
    const { selector } = input;
    const accounts = await this.selectionAccounts(selector);
    if (selector.type === "selection") return this.selectionGet(selector, approved);
    if (selector.type === "ids") {
      await this.ctx.checkMessageReferences(accounts, selector.message_ids, "create");
      return this.selections.model(await this.selections.create(selector, accounts, input.ttl));
    }
    return this.build(selector, accounts, input.ttl);
  }

  async selectionGet(input: Input<"selection_get">, approved = false) {
    return this.selections.inspect(input.selection_id, input.cursor, input.limit, approved);
  }
  async selectionDelete(input: Input<"selection_delete">) { return this.selections.delete(input.selection_ids); }
  async jobList(input: Input<"job_list">) { return this.store.list(input); }
  async jobCancel(input: Input<"job_cancel">) { return this.store.cancel(input.job_ids); }

  private reservation(key: string | undefined, operation: Operation): Reservation | undefined {
    if (!key) return undefined;
    return { key: `batch:${key}`, hash: this.ctx.refs.hash("idempotent-request", [this.ctx.access.grantId, operation]) };
  }
  private async selectionPreview(operation: Operation, row: Selection, moveDestination?: Plan["moveDestination"], visibleOnly = false) {
    let samples = (await this.selections.members(row.id, -1, 5)).flatMap(item =>
      item.status === "active" && item.current_ref ? [item.current_ref] : []);
    if (visibleOnly) {
      const ids = new Set(samples.map(ref => this.ctx.parse(ref, "message").account));
      const accounts = await this.ctx.readResultAccounts([...ids], false);
      const allowed = await this.ctx.checkMessageReferences(accounts, samples, "result");
      samples = samples.filter(ref => allowed.get(ref));
    }
    return { operation: operation.tool, targets: row.member_count, complete: row.complete === 1, capped: row.capped === 1,
      sample: samples, selection_id: row.id, destination: operation.tool === "message_move" ? operation.args.destination : undefined,
      source_removal: moveDestination ? "permanent_delete" : undefined };
  }

  private async refreshSelectionSources(plan: Plan) {
    const readOnly = plan.operation.flagPlan?.readOnly ?? plan.readOnly;
    if (!readOnly) return;
    const ids = Object.keys(readOnly);
    const current = await this.ctx.accounts.byIds(this.ctx.access.userId, ids);
    if (current.length !== ids.length || current.some(account => account.status !== "active"
      || selectionReadDependency(this.ctx, account) !== readOnly[account.id])) {
      throw new MailcpError("PERMISSION_DENIED", "A source account's read permissions changed during the preview.");
    }
    // The final conditional write still checks these versions atomically.
    Object.assign(plan.accountVersions, versions(current));
  }

  private async checkSelectionPreview(plan: Plan, selection: Selection, accounts: AccountRecord[], dryRun?: boolean,
    progress?: BuildPayload["moveProgress"], sources?: AccountRecord[]): Promise<BuildPayload["moveProgress"]> {
    const op = plan.operation;
    const local = localMovePreview(plan);
    if (progress && progress.revision !== selection.revision) {
      throw new MailcpError("CONFLICT", "The selection changed during preparation. Submit the operation again.");
    }
    // Pre-phase local checkpoints may denote either mailbox offsets or member
    // ordinals. Recheck the destinations and sources of these unfinished previews.
    const after = local && !progress?.phase ? -1 : progress?.after ?? -1;
    const revision = selection.revision;
    if (local) plan.readOnly = progress?.readOnly;
    if (local || op.flagPlan) {
      const dependencies = op.flagPlan ?? plan;
      if (!dependencies.readOnly && accounts.length < Object.keys(plan.accountVersions).length) {
        const targets = new Set(accounts.map(account => account.id));
        const all = sources ?? await this.selections.accounts(selection, "mail.read");
        dependencies.readOnly = Object.fromEntries(all.filter(account => !targets.has(account.id))
          .map(account => [account.id, selectionReadDependency(this.ctx, account)]));
      }
    }
    const restricted = accounts.filter(account => op.flagPlan ? needsFlagFolderCheck(this.ctx, account, op)
      : local && needsMoveFolderCheck(this.ctx, account));
    const destinations = new Map<string, Destination>();
    const checkingMembers = local && progress?.phase === "members";
    const samples = operationSelector(op)?.type === "selection" && accounts.some(account => this.ctx.folderRules(account, "read").length);
    if (!checkingMembers && (local || accounts.length > 1 && transferRole(op))) {
      // A role may resolve to a different physical destination in each mailbox.
      const pending = accounts.filter(account => this.writer.needsRolePreview(op, account))
        .sort((a, b) => a.id.localeCompare(b.id));
      const limit = this.ctx.workflow ? 4 : samples ? 5 : 15;
      const page = pending.slice(after + 1, after + 1 + limit);
      const meter = page.length > 1 || page.length === 1 && restricted.length > 0;
      if (meter) await this.ctx.prepareSearchCredentials(page, local ? freeWorkflowSubrequests - 18 : undefined);
      let last = after;
      try {
        for (const account of page) {
          const destination = await this.writer.checkMailboxPreview(op, account);
          if (destination) destinations.set(account.id, destination);
          last++;
          if (!this.ctx.hasSearchExternalRoom((samples ? 5 * 6 : 0) + 3)) break;
        }
      } catch (error) {
        if (last === after || !searchPageLimit(error)) throw error;
      } finally {
        if (meter) await this.ctx.finishSearch();
      }
      if (last + 1 < pending.length) return local
        ? { phase: "mailboxes", after: last, revision, readOnly: plan.readOnly } : { after: last, revision };
      if (!local) return;
      // After a segmented destination scan, start the sources with a fresh
      // budget. Small requests can reuse the resolved directories in this step.
      if (page.length && restricted.length && (after >= 0 || !this.ctx.hasSearchExternalRoom(6))) {
        return { phase: "members", after: -1, revision, readOnly: plan.readOnly };
      }
    }
    const ordinal = local && !checkingMembers ? -1 : after;
    if (restricted.length) {
      // Read only active members of restricted mailboxes. Advance through the
      // contiguous checked prefix, never through the whole prefetched group.
      const limit = 100;
      const members = await this.selections.members(selection.id, ordinal, limit + 1, restricted.map(account => account.id));
      if (!members.length) return;
      const targets = members.slice(0, limit).map(({ ordinal, current_ref, account_id }) => ({
        ordinal, index: 0, accountId: account_id, authVersion: plan.accountVersions[account_id], ref: current_ref!,
      }));
      const { checked } = await this.writer.preview(op, targets, selection.member_count, undefined,
        { deferFolderCopyChecks: false, reviewForward: false, checkedDestinations: local ? destinations : undefined });
      // A saved dry run may still need five separate read checks for its samples.
      if (checked < members.length || dryRun && samples && (!this.ctx.hasSearchExternalRoom(5 * 6) || (this.ctx.searchUsage?.d1 ?? 0) > 12)) {
        const end = targets[checked - 1].ordinal;
        return local ? { phase: "members", after: end, revision, readOnly: plan.readOnly } : { after: end, revision };
      }
      return;
    }
    if (op.flagPlan) return;
    if (!local && !plan.moveDestination) for (const account of accounts) await this.writer.checkMailboxPreview(op, account);
    if (op.tool !== "message_move" || !op.args.source_folder_ids?.length || !accounts.length) return;
    // Explicit source IDs already bind every match to one account. Keep the
    // larger membership-only batches and IMAP's signed source path check.
    const limit = Math.min(graphBatchSize, metadataBatchSize) * 20;
    const members = await this.selections.members(selection.id, ordinal, limit + 1);
    const page = members.slice(0, limit);
    const ids = page.flatMap(item => item.status === "active" && item.current_ref ? [item.current_ref] : []);
    if (ids.length) await this.writer.checkSelectedMoveSources(op, accounts[0], ids);
    if (members.length > limit) return local ? { phase: "members", after: page.at(-1)!.ordinal, revision, readOnly: plan.readOnly }
      : { after: page.at(-1)!.ordinal, revision };
  }

  private async prepareSyncMove(operation: Operation, targets: Target[], destination: AccountRecord, idempotent: boolean, forceSync: boolean) {
    const sources = await this.writer.submissionAccounts(operation, targets);
    const queries = sources.reduce((total, account) => total + moveItemQueries[
      account.id === destination.id ? "sameMailbox" : account.provider
    ], jobRequestQueries + (idempotent ? 2 : 0));
    if (queries > syncD1Budget) return false;
    const accounts = [...new Map([...sources, destination].map(account => [account.id, account])).values()];
    const meterMail = accounts.some(account => account.provider === "imap");
    if (meterMail && operation.tool === "message_move"
      && mailboxMoveRequests(this.ctx, operation, sources, targets, destination) > freeWorkflowSubrequests) {
      if (forceSync) invalid("This cross-mailbox move exceeds the synchronous request budget. Use auto or async execution.");
      return false;
    }
    // The estimate includes the individual credential loads that this batch replaces.
    return this.ctx.prepareSyncCredentials(accounts, syncD1Budget - queries + accounts.length,
      meterMail ? { meterMail, graphRequests: freeWorkflowSubrequests } : undefined);
  }

  private async prepareSyncWrite(operation: Operation, targets: Target[], idempotent: boolean, forceSync: boolean) {
    // A direct directory preview shares this invocation's limits with dispatch.
    const preview = isDirectoryChange(operation) ? this.ctx.searchUsage : undefined;
    let queries = jobRequestQueries + (idempotent ? 2 : 0) + writeItemQueries * targets.length + (preview?.d1 ?? 0);
    if (queries >= syncD1Budget) return false;
    const accounts = await this.writer.submissionAccounts(operation, targets);
    const distinct = new Map(accounts.map(account => [account.id, account]));
    const hasImap = accounts.some(account => account.provider === "imap");
    const change = hasImap && (operation.tool === "message_move" || operation.tool === "message_copy"
      || operation.tool === "message_delete" || operation.tool === "trash_restore" || operation.tool === "trash_purge"
      || operation.tool === "message_update" && !operation.args.content) ? operation : undefined;
    if (change && changeRequests(this.ctx, change, accounts, targets) > freeWorkflowSubrequests) {
      if (forceSync) invalid("This operation exceeds the synchronous request budget. Use auto or async execution.");
      return false;
    }
    let graphQueries = 0;
    let graphRequests = freeWorkflowSubrequests - (preview?.external ?? 0);
    let graphMinimum = 0;
    const send = operation.tool === "message_send";
    const edit = operation.tool === "message_update" && operation.args.content;
    const compose = isComposeOperation(operation) && !send ? operation : undefined;
    const withFiles = compose?.args.items.some(item => item.attachments?.length || "mime" in item && item.mime && "file_id" in item.mime);
    const composeBudget = !!compose && (withFiles || hasImap);
    const draftBudget = send || Boolean(edit && (edit.attachments?.length || hasImap || accounts.some(account => account.provider === "gmail")));
    if (draftBudget) {
      for (const group of Map.groupBy(accounts, a => a.id).values()) {
        const { provider } = group[0];
        if (send && provider !== "gmail") queries++; // Sender lookup quota.
        // Gmail shares drafts.list pages. Each item reads metadata and MIME before its own update or send.
        if (provider === "gmail") {
          if (operation.tool === "message_update" && operation.args.replace_received) {
            // Metadata, raw MIME, pre-insert check, insert, both verification reads and trash.
            // Resolve names before reading the body and again before each mutation.
            const named = (["read", "modify", "move", "write"] as const).some(permission =>
              needsNames(this.ctx.folderRules(group[0], permission)));
            graphRequests -= (7 + (named ? 3 : 0)) * group.length + 2;
            continue;
          }
          graphRequests -= gmailDraftPageLimit + 3 * group.length;
          if (edit) {
            const restricted = this.ctx.folderRules(group[0], "read").length > 0;
            if (this.ctx.folderRules(group[0], "modify").length) graphRequests -= group.length + 1;
            if (restricted) graphRequests -= 2; // Result memberships and label names.
          }
        }
        else if (provider === "outlook") graphMinimum += (send ? 1 : 0) + 4 * group.length;
      }
    }
    for (const [i, target] of targets.entries()) {
      const account = accounts[i];
      const rules = this.ctx.folderRules(account, "read");
      const delivery = appScopes(operation, target.index).includes("mail.send");
      if (operation.tool === "message_update" && operation.args.replace_received && !operation.args.content?.attachments?.length) queries++;
      if (delivery) queries++; // Check authorization and cancellation at dispatch.
      if (!delivery || rules.length) queries++; // Result visibility.
      if (account.provider === "outlook") graphQueries += 2; // Read cooldown and throttling.
      if (operation.tool === "message_create" && operation.args.items[target.index].idempotency_key) queries += 3;
      if (edit && edit.attachments && account.provider === "outlook") {
        // The existing catalog has unknown length, even for a replacement with [].
        if (targets.length > 1) return false;
        graphQueries += 3 + Number(edit.attachments.length > 0); // Draft, first catalog page, PATCH and optional upload.
      }
      const files = edit ? edit.attachments : compose?.args.items[target.index].attachments;
      const item = edit || compose?.args.items[target.index];
      const uploads = files?.filter(file => file.source === "upload").length ?? 0;
      const eml = item && "mime" in item && item.mime && "file_id" in item.mime;
      queries += Number(uploads > 0) + Number(!!eml);
      graphRequests -= uploads + Number(!!eml);
      const existing = files?.filter(file => file.source === "existing");
      if (existing?.length) {
        queries++; // One read quota reservation per item, shared by all files and folder checks.
        const sources = new Set(existing.map(file => file.message_id));
        const reads = attachmentRequests(account.provider, rules, sources.size, existing.length);
        if (account.provider === "outlook") {
          graphMinimum += reads;
          graphQueries += reads - 1; // The quota reservation covers the first cooldown check.
        } else graphRequests -= reads;
      }
      if (compose && composeBudget && account.provider !== "imap") {
        // Reserve the rest of the batch too, including items without attachments.
        const related = compose.tool !== "message_create";
        const destination = !delivery && this.ctx.folderRules(account, "write").length > 0;
        if (account.provider === "outlook") graphMinimum += 1 + Number(related);
        else {
          graphRequests -= 1 + Number(compose.args.items[target.index].action === "insert") + Number(destination);
          // Metadata, MIME and a possible label refresh when the raw response omits labels.
          if (related) graphRequests -= 3 + Number(rules.length > 0) + 2 * Number(rules.some(rule => rule.names?.length));
        }
      }
    }
    // IMAP can use the path in each message reference for both authorization
    // and result checks. Keep each mailbox's shared lookups together.
    if (composeBudget || draftBudget) {
      for (const [id, group] of Map.groupBy(targets, target => target.accountId)) {
        const account = distinct.get(id)!;
        if (account.provider === "imap") graphRequests -= imapDraftRequests(this.ctx, account, group, compose, send);
        else if (account.provider === "gmail" && composeBudget) {
          const rules = this.ctx.folderRules(account, "read");
          if (rules.length) graphRequests -= 1 + Number(needsNames(rules));
        }
      }
    }
    if (graphRequests < graphMinimum) {
      if (forceSync) invalid("This draft operation exceeds the synchronous request budget. Use auto or async execution.");
      return false;
    }
    const remaining = syncD1Budget - queries;
    if (remaining <= graphQueries) return false;
    // One credential query plus at most one reseal per mailbox. Keep spare calls for Graph.
    const credentials = Math.min(1 + distinct.size, remaining - graphQueries);
    const labelTrees = targets.length > 1 && accounts.some(account => account.provider === "gmail")
      && (operation.tool === "folder_delete" || operation.tool === "folder_move" || operation.tool === "folder_update" || operation.tool === "tag_update");
    return this.ctx.prepareSyncCredentials([...distinct.values()], credentials, {
      graphQueries: graphQueries ? remaining - credentials : undefined,
      graphRequests: draftBudget || composeBudget || preview || change ? graphRequests : undefined, meterMail: labelTrees || !!change,
    });
  }

  private async build(selector: QuerySelector, accounts: AccountRecord[], ttl?: number, operation?: Operation, options?: BatchOptions,
    reservation?: Reservation) {
    if (options?.execution === "sync") invalid("Query selections build asynchronously.");
    const scope = operation?.tool === "trash_empty" ? "trash.purge" : "mail.read";
    const pendingTrashAccounts = operation?.tool === "trash_empty" && operation.args.folder_ids
      ? await this.checkTrashFolders(accounts, operation.args.folder_ids) : undefined;
    const selection = await this.selections.create(selector, accounts, ttl, scope);
    const payload: BuildPayload = {
      kind: "build", selector, scope, pendingTrashAccounts,
      accountVersions: versions(accounts), operation, options: options ? { dry_run: options.dry_run, execution: "async" } : undefined,
    };
    const review = operation && scope === "mail.read" && accounts.some(account => this.ctx.needsConfirmation(account.id, "read"))
      ? { accounts: accounts.map(account => account.address), dry_run: options?.dry_run }
      : undefined;
    let created = false;
    try {
      const result = await this.store.create({ action: operation?.tool ?? "selection_create", payload, selection, reservation, review });
      created = result.created;
      const { row } = result;
      if (!created) return this.replay(row);
      if (row.awaiting_approval) return this.reply(row);
      await this.store.schedule(row);
      const discloseSelection = !operation || (await this.store.model(row)).succeeded !== undefined;
      return { status: "accepted", selection_id: discloseSelection ? row.selection_id : undefined, job_id: row.id,
        selection_status: "building", dry_run: options?.dry_run || undefined };
    } finally {
      if (!created) await this.selections.delete([selection.id]).catch(() => {});
    }
  }

  async checkTrashFolders(accounts: readonly AccountRecord[], ids: string[], pending?: string[]) {
    const ctx = this.ctx;
    const folders = Map.groupBy(new Set(ids), id => ctx.parse(id, "folder").account);
    if (accounts.some(account => !folders.has(account.id))) {
      invalid("Every selected account needs an explicit trash folder.");
    }
    if (folders.size !== accounts.length) invalid("Select only trash folders from the specified accounts.");
    const remote: AccountRecord[] = [];
    for (const account of accounts) {
      if (account.provider === "gmail") {
        const trash = ctx.refs.id(account.id, "folder", gmailTrashLabel);
        if (folders.get(account.id)!.some(id => id !== trash)) invalid("Empty trash only accepts configured trash folders.");
      } else if (!pending || pending.includes(account.id)) remote.push(account);
    }
    // A Worker has separate D1 and external budgets. Workflow steps share a
    // subrequest budget and must leave room for the checkpoint and handoff.
    if (remote.length > 1) await ctx.prepareSearchCredentials(remote, ctx.workflow ? 18 : 32, ctx.workflow ? 14 : 44);
    try {
      for (const [index, account] of remote.entries()) {
        try {
          const trash = await ctx.mail(account, provider => provider.folderIdsForRoles(["trash"]));
          if (folders.get(account.id)!.some(id => !trash.includes(id))) {
            invalid(account.provider === "imap" ? "Empty trash requires a server-declared IMAP trash folder."
              : "Empty trash only accepts configured trash folders.");
          }
        } catch (error) {
          if (!searchPageLimit(error) || ctx.workflow && !index) throw error;
          return remote.slice(index).map(account => account.id);
        }
      }
    } finally {
      if (remote.length > 1) await ctx.finishSearch();
    }
  }

  async submit(operation: Operation, options: BatchOptions) {
    const ctx = this.ctx;
    this.writer.validate(operation);
    const key = options.dry_run ? undefined : this.reservation(options.idempotency_key, operation);
    const prior = await this.store.find(key);
    if (prior) return this.replay(await this.store.get(prior));
    // Idempotency binds the original public request, including its ID order.
    operation = operation.tool === "message_move" ? await this.writer.prepareMove(operation) : prepareFlags(operation);
    if (operation.tool === "trash_empty") {
      const { account_ids, folder_ids } = operation.args;
      const accounts = await ctx.allowed(account_ids, "trash.purge");
      const selector: QuerySelector = { type: "query", account_ids, filter: folder_ids ? { folder_ids } : { folder_roles: ["trash"] } };
      return this.build(selector, accounts, undefined, operation, options, key);
    }
    const selector = operationSelector(operation);
    if (selector?.type === "query") {
      const accounts = await this.selectionAccounts(selector);
      this.writer.validateQueryOperation(operation, accounts);
      return this.build(selector, accounts, undefined, operation, options, key);
    }
    let selection: Selection | undefined;
    let selectionSources: AccountRecord[] | undefined;
    let selectedAccounts: AccountRecord[] | undefined;
    let targets: Target[] = [];
    const plan: Plan = { operation, accountVersions: {}, permissionRevision: ctx.access.permissionRevision };
    if (selector?.type === "selection") {
      selection = await this.selections.get(selector.selection_id, true);
      this.completeSelection(selection);
      const accounts = await this.selections.accounts(selection, "mail.read");
      selectionSources = accounts;
      const ids = await this.selections.targetAccounts(selection.id);
      selectedAccounts = await this.writer.submissionAccounts(operation, ids.map(accountId => ({ accountId, index: 0 })));
      if (options.dry_run && !this.selections.canReadContents(selection, accounts)) return { status: "completed", dry_run: true };
      plan.accountVersions = versions(accounts);
      plan.selectionId = selection.id;
    } else {
      targets = await this.writer.targets(operation);
      if (isComposeOperation(operation) && operation.tool !== "message_send") plan.senderNamePriority = "request";
      plan.accountVersions = Object.fromEntries(targets.map(target => [target.accountId, target.authVersion]));
      const senderNames = targets.flatMap(target => target.senderName === undefined ? [] : [[target.accountId, target.senderName]]);
      if (senderNames.length) plan.senderNames = Object.fromEntries(senderNames);
      const smtpVersions = targets.flatMap(target => target.smtpVersion === undefined ? [] : [[target.ordinal, target.smtpVersion]]);
      if (smtpVersions.length) plan.smtpVersions = Object.fromEntries(smtpVersions);
    }
    const count = selection?.member_count ?? targets.length;
    const accountIds = selectedAccounts?.map(account => account.id) ?? Object.keys(plan.accountVersions);
    const destination = await this.writer.moveDestination(operation, accountIds);
    if (destination && operation.tool === "message_move" && operation.movePlan && Object.hasOwn(plan.accountVersions, destination.account.id)) {
      // A mixed batch depends on this account as both a local source and the import destination.
      requireAccountVersion(plan, destination.account, destination.account.id);
    }
    plan.moveDestination = destination?.move;
    if (!count && !options.dry_run) return { status: "completed", selected: 0, succeeded: 0, failed: 0 };
    const approvalTargets = selectedAccounts?.map(account => ({ accountId: account.id, index: 0 })) ?? targets;
    const mustConfirm = this.writer.requiresConfirmation(operation, approvalTargets, plan.moveDestination);
    let queueMove = false;
    let moveProgress: BuildPayload["moveProgress"];
    try {
      if (destination) {
        if (!options.dry_run) ctx.deferCredentialRefresh();
        const trySync = !selection && !mustConfirm && !options.dry_run && options.execution !== "async";
        if (trySync) {
          queueMove = !await this.prepareSyncMove(operation, targets, destination.account, key !== undefined, options.execution === "sync");
          if (queueMove && options.execution === "sync") {
            invalid("This cross-mailbox move exceeds the synchronous D1 query budget. Use auto or async execution.");
          }
        }
        if (!queueMove) await mailboxMoveFolder(ctx, destination.account, destination.folder);
      }
      if (selection && selectedAccounts && (mustConfirm || options.dry_run)) {
        moveProgress = await this.checkSelectionPreview(plan, selection, selectedAccounts, options.dry_run, undefined, selectionSources);
      }
    } catch (error) {
      if (!(error instanceof CredentialRefreshDeferred)) throw error;
      if (options.execution === "sync") invalid(error.message);
      if (mustConfirm || options.dry_run) {
        // Restart both folder checks after renewal, even if only the destination was interrupted.
        if (!selection) return this.queueComposePreview(plan, targets, options, key);
        moveProgress = { after: -1, revision: selection.revision,
          phase: localMovePreview(plan) ? "mailboxes" : undefined, readOnly: plan.readOnly };
      } else {
        queueMove = true;
      }
    }
    if (moveProgress && selection && selector?.type === "selection") {
      if (options.execution === "sync") invalid("This preview exceeds the synchronous request budget. Use auto or async execution.");
      const payload: BuildPayload = { kind: "build", selector, moveProgress, scope: "mail.read", operation,
        accountVersions: plan.accountVersions, options: { dry_run: options.dry_run, execution: "async" } };
      const job = await this.store.create({ action: operation.tool, payload, selection, reservation: key });
      if (!job.created) return this.replay(job.row);
      await this.store.schedule(job.row);
      return this.reply(job.row);
    }
    const selectionPreview = selection && (mustConfirm || options.dry_run || selectionNeedsPreview(selection))
      ? await this.selectionPreview(operation, selection, plan.moveDestination, options.dry_run) : undefined;
    if (mustConfirm || options.dry_run) {
      let forward: { id: string; files: Record<number, ForwardResource> } | undefined;
      if (isComposeOperation(operation)) {
        const accounts = await this.writer.submissionAccounts(operation, targets);
        // Keep the reviewed default separate from the request. Item idempotency
        // must distinguish an omitted From from an explicitly chosen sender.
        if (!options.dry_run && operation.tool !== "message_send") {
          for (const [index, item] of operation.args.items.entries()) {
            if (item.action !== "draft" || item.from || "mime" in item && item.mime) continue;
            const account = accounts[index];
            (plan.draftFrom ??= {})[account.id] ??= senderAddress(account);
          }
        }
        // Outlook forward MIME must be frozen during the original request.
        if (!options.dry_run && accounts.some((account, i) => isOutlookForwardSend(operation, i, account))) {
          forward = { id: crypto.randomUUID(), files: {} };
        } else if (count > 1 && this.previewEnd(operation, accounts, 0, mustConfirm) < count) {
          return this.queueComposePreview(plan, targets, options, key);
        }
      }
      const queueFolderCopyPreview = options.dry_run && operation.tool === "folder_copy" && options.execution !== "sync"
        && (count > 1 || options.execution === "async");
      let created = false;
      try {
        const segment = selectionPreview ? undefined : await this.writer.preview(operation, targets, count, plan.moveDestination,
            { deferFolderCopyChecks: !options.dry_run || queueFolderCopyPreview === true, reviewForward: mustConfirm,
              forwardJob: forward, draftFrom: plan.draftFrom });
        if (segment && segment.checked < count) return this.queueComposePreview(plan, targets, options, key, segment);
        const preview = selectionPreview ?? segment!.preview;
        await this.refreshSelectionSources(plan);
        plan.snapshots = segment?.snapshots;
        plan.directoryDependencies = segment?.directoryDependencies;
        plan.draftSenderNames = segment?.draftSenderNames;
        if (queueFolderCopyPreview) {
          const { row } = await this.store.create({ action: operation.tool, payload: { kind: "folder_copy_preview", plan },
            targets, preview, dispatch: true });
          await this.store.schedule(row);
          return this.reply(row);
        }
        if (options.dry_run) {
          // An immediate result has no job UPDATE to guard its final sample.
          await this.store.requirePlanPreview(plan, selection);
          return { status: "completed", selected: count, dry_run: true, preview: { ...preview, effects: undefined } };
        }
        plan.forwardFiles = forward?.files;
        const job = await this.store.create({ id: forward?.id, action: operation.tool, payload: { kind: "write", plan },
          targets, selection, reservation: key, review: preview });
        created = job.created;
        return created ? this.reply(job.row) : this.replay(job.row);
      } catch (error) {
        if (!(error instanceof CredentialRefreshDeferred) || !plan.moveDestination || selection) throw error;
        if (options.execution === "sync") invalid(error.message);
        return this.queueComposePreview(plan, targets, options, key);
      } finally {
        if (forward && !created) await discardUnregisteredForwardMime(ctx, forward.id, Object.values(forward.files)).catch(() => {});
      }
    }
    // Resolve directory conflicts against the current mailbox before the
    // first write, without requiring confirmation.
    const dependent = await this.checkDirectDirectoryBatch(operation, targets);
    if (dependent.length) {
      const segment = await this.writer.preview(operation, dependent, dependent.length, undefined,
        { deferFolderCopyChecks: false, reviewForward: false });
      if (segment.checked < dependent.length) return this.queueComposePreview(plan, targets, options, key, segment, true);
      plan.directoryDependencies = segment.directoryDependencies;
    }
    const scopedFolderCopyBatch = operation.tool === "folder_copy" && count > 1 && options.execution !== "async"
      && (await this.writer.submissionAccounts(operation, targets)).some(account => account.provider === "outlook"
        && (ctx.folderRules(account, "read").length > 0 || folderCopyChecksNewFolders(ctx.folderRules(account, "write"))));
    if (options.execution === "sync" && scopedFolderCopyBatch) invalid("Use asynchronous execution for multiple Outlook folder copies with directory access rules.");
    if (options.execution === "sync" && selection) invalid("Use asynchronous execution for this operation.");
    let asynchronous = options.execution === "async" || scopedFolderCopyBatch || Boolean(selection) || (plan.moveDestination ? queueMove
      : count > autoSyncMaximum && options.execution !== "sync");
    if (!asynchronous && !plan.moveDestination) {
      try {
        asynchronous = !await this.prepareSyncWrite(operation, targets, key !== undefined, options.execution === "sync");
        if (asynchronous && options.execution === "sync") {
          invalid("This operation exceeds the synchronous D1 query budget. Use auto or async execution.");
        }
      } catch (error) {
        if (error instanceof CredentialRefreshDeferred) {
          if (options.execution === "sync") invalid(error.message);
        } else if (!(error instanceof MailcpError && error.code === "REAUTH_REQUIRED" && options.execution !== "sync")) {
          throw error;
        }
        asynchronous = true;
      }
    }
    // A synchronous attempt can be deferred or retried using this same sealed plan.
    if (operation.tool === "message_send") {
      plan.draftSenderNames = await this.writer.collectDraftSenderNames(operation, targets, syncD1Budget - jobRequestQueries);
    }
    const result = await this.store.create({ action: operation.tool, payload: { kind: "write", plan },
      targets, selection, reservation: key, preview: selectionPreview, dispatch: asynchronous });
    if (!result.created) return this.replay(result.row);
    if (!asynchronous) {
      const work = await runItems(ctx, result.row, plan, count);
      if (work.done) return this.reply(await this.store.get(result.row.id));
    }
    await this.store.schedule(await this.store.get(result.row.id));
    return this.reply(await this.store.get(result.row.id));
  }

  private async checkDirectDirectoryBatch(op: Operation, targets: Target[]) {
    if (targets.length < 2 || !isDirectoryChange(op)) return [];
    const accounts = await this.writer.submissionAccounts(op, targets);
    const pending = new Set<string>();
    for (const [accountId, group] of Map.groupBy(targets, target => target.accountId)) {
      if (group.length < 2) continue;
      const account = accounts[group[0].index];
      if (!this.writer.needsDirectoryPreview(op, account)) continue;
      // Gmail tag and folder names share a namespace. Color-only changes
      // cannot introduce a path conflict or change name-based permissions.
      if (op.tool === "tag_update" && group.every(({ index }) => op.args.items[index].name === undefined)) continue;
      pending.add(accountId);
      if (op.tool !== "folder_move" || account.provider === "imap") continue;
      // Gmail and Outlook IDs survive moves. Reject explicit cycles before
      // contacting any provider, including cycles repaired by a later item.
      const parents = new Map<string, string | null>();
      for (const { index } of group) {
        const { folder_id, parent_id } = op.args.items[index];
        for (let ancestor = parent_id; ancestor !== null; ancestor = parents.get(ancestor) ?? null) {
          if (ancestor === folder_id) invalid("A folder cannot be moved into itself.");
        }
        parents.set(folder_id, parent_id);
      }
    }
    return targets.filter(target => pending.has(target.accountId));
  }

  private async queueComposePreview(plan: Plan, targets: Target[], options: BatchOptions, key: Reservation | undefined,
    partial?: PreviewSegment, directDirectory?: true) {
    if (options.execution === "sync") invalid("This preview exceeds the synchronous request budget. Use auto or async execution.");
    const payload: ComposePreview = { kind: "compose_preview", plan, dryRun: Boolean(options.dry_run), offset: 0, effects: [], directDirectory };
    if (partial) appendPreview(payload, partial);
    const job = await this.store.create({ action: plan.operation.tool, payload, targets, dispatch: true, reservation: key });
    if (!job.created) return this.replay(job.row);
    await this.store.schedule(job.row);
    return this.reply(job.row);
  }

  private previewEnd(operation: ComposeOperation, accounts: AccountRecord[], start: number, reviewForward: boolean) {
    // Leave headroom for credentials, quota checks and checkpointing. Price each source once per mailbox.
    const sources = new Map<string, { messages: Set<string>; files: Set<string>; uploads: Set<string>; cost: number }>();
    const originals = new Set<string>();
    const appended = new Set<string>();
    let requests = 0, emlBytes = 0, appendBytes = 0;
    for (let i = start; i < accounts.length; i++) {
      const account = accounts[i];
      const item = operation.tool === "message_send" ? undefined : operation.args.items[i];
      const role = account.provider === "imap" && item && imapAppendRole(item);
      const checkDestination = !role && item && item.action !== "send" && this.ctx.folderRules(account, "write").length > 0;
      const raw = item && "mime" in item ? item.mime : undefined;
      if (operation.tool === "message_create" && !raw && !item?.attachments?.length && !role && !checkDestination) continue;
      const group = sources.get(account.id) ?? { messages: new Set<string>(), files: new Set<string>(), uploads: new Set<string>(), cost: 0 };
      if (!sources.has(account.id)) {
        sources.set(account.id, group);
        requests += 4;
      }
      const readRules = this.ctx.folderRules(account, "read");
      const restricted = readRules.length > 0;
      const byName = readRules.some(rule => rule.names?.length);
      if (!item) {
        // Gmail metadata, draft lookup and MIME, Graph draft, catalog and revision, or one IMAP connection.
        requests += 3;
      } else if (reviewForward && isOutlookForwardSend(operation, i, account)) {
        // Price the source, catalog and revision here. The provider checks the file groups once it has the catalog.
        const extra = item.attachments?.length ?? 0;
        requests += 3 + (restricted ? 2 : 0) + (byName ? 3 : 0);
        if (extra) requests += 1 + extra + (restricted ? 4 : 0); // Metadata, content and both folder checks.
      } else {
        if (operation.tool !== "message_create") {
          // Graph includes the body. Gmail fetches metadata and raw MIME separately.
          if (account.provider === "outlook") {
            const forward = operation.tool === "message_forward";
            requests += 1 + Number(forward) + Number(restricted) + 2 * Number(byName);
            if (forward && restricted) requests += 1 + Number(byName); // Recheck after reading the original attachments.
          } else if (account.provider === "gmail") {
            // A restricted source needs a precheck and may need fresh metadata if raw omits its labels.
            requests += 2 + 2 * Number(restricted) + Number(byName);
          } else {
            // Each IMAP connection reserves DNS lookups and a socket.
            requests += 3 * (1 + Number(restricted) + Number(byName));
          }
        }
        if (checkDestination) requests += account.provider === "imap" ? 3 : 2;
        if (raw && "file_id" in raw && !originals.has(raw.file_id)) {
          emlBytes += this.writer.uploadSize(operation, account.id, raw.file_id);
          if (i > start && emlBytes > maxBinary) return i;
          originals.add(raw.file_id);
          group.uploads.add(raw.file_id);
        }
        // Keep at most one attachment budget in memory for MIME assembly.
        // Mailbox sizes are unknown until download, so reserve one full set.
        const beforeAppend = appendBytes;
        let newMailboxFiles = false;
        for (const file of item.attachments ?? []) {
          if (raw) {
            const id = file.source === "upload" ? file.file_id : file.attachment_id;
            if (!appended.has(id)) {
              appended.add(id);
              if (file.source === "upload") appendBytes += this.writer.uploadSize(operation, account.id, id);
              else newMailboxFiles = true;
            }
          }
          if (file.source === "upload") { group.uploads.add(file.file_id); continue; }
          group.messages.add(file.message_id);
          group.files.add(file.attachment_id);
        }
        // The per-message limit already covers uploads in this same set.
        if (newMailboxFiles) appendBytes = beforeAppend + maxBinary;
        if (i > start && appendBytes > maxBinary) return i;
        // IMAP append roles and file digests share one connection. Each unique
        // upload needs a single R2 read for this mailbox and segment.
        const cost = Math.max(group.cost, group.uploads.size + (role ? 3 : attachmentRequests(account.provider, readRules, group.messages.size, group.files.size)));
        requests += cost - group.cost;
        group.cost = cost;
      }
      if (i > start && requests > freeWorkflowSubrequests - 10) return i;
    }
    return accounts.length;
  }

  async prepareComposeReview(row: JobRow, payload: ComposePreview) {
    const { plan, offset, dryRun } = payload;
    const op = plan.operation;
    if (!isComposeOperation(op) && op.tool !== "folder_delete" && op.tool !== "tag_delete"
      && !isDirectoryChange(op) && !messagePreviewPermission(op)) invalid("Invalid operation preview.");
    // Effects are positional. A missing earlier preview would shift every
    // subsequent body onto the wrong target on the confirmation page.
    if (!dryRun && (isComposeOperation(op) || editImageBody(op)) && payload.effects.length !== offset) {
      throw new MailcpError("CONFLICT", "The per-message preview is incomplete. Submit a new request.");
    }
    if (plan.moveDestination) {
      const destination = await this.writer.moveDestination(op, Object.keys(plan.accountVersions));
      if (!destination || destination.account.id !== plan.moveDestination.accountId
        || destination.account.auth_version !== plan.moveDestination.authVersion) {
        throw new MailcpError("PERMISSION_DENIED", "The destination authorization changed during preview.");
      }
      if (offset === 0) await mailboxMoveFolder(this.ctx, destination.account, destination.folder);
    }
    const targets = await this.writer.targets(op);
    const accounts = await this.writer.submissionAccounts(op, targets);
    for (const target of targets) {
      const account = accounts[target.index];
      if (plan.accountVersions[target.accountId] !== account.auth_version) {
        throw new MailcpError("PERMISSION_DENIED", "Account permissions changed during preview.");
      }
      requireSendingName(plan, target.index, target.accountId, account.provider, account.settings.senderName);
      if (account.config.kind === "imap") requireSmtpVersion(plan, target.index, target.ordinal, account.config.smtpVersion);
    }
    // The whole batch determines whether a forward needs a full snapshot, even during a dry run.
    const reviewForward = this.writer.requiresConfirmation(op, targets, plan.moveDestination);
    if (payload.directDirectory && (reviewForward || dryRun || !isDirectoryChange(op))) {
      throw new MailcpError("PERMISSION_DENIED", "The folder operation needs a new preview.");
    }
    const pending = payload.directDirectory ? await this.checkDirectDirectoryBatch(op, targets) : targets;
    // Folder discovery and membership checks stop at a whole target when the meter runs out.
    const end = isComposeOperation(op) ? this.previewEnd(op, accounts, offset, reviewForward) : pending.length;
    const segment = await this.writer.preview(op, pending.slice(offset, end), targets.length, plan.moveDestination,
      { deferFolderCopyChecks: false, reviewForward, draftFrom: plan.draftFrom,
        priorTargets: isDirectoryChange(op) ? pending.slice(0, offset) : undefined });
    appendPreview(payload, segment);
    const complete = payload.offset === pending.length;
    const summary = complete ? { ...segment.preview, accounts: [...new Set(accounts.map(account => account.address))],
      sample: targets.slice(0, 5).map(target => target.ref ?? target.accountId), effects: dryRun ? undefined : payload.effects } : undefined;
    await this.store.saveComposePreview(row, payload, summary);
  }

  private completeSelection(selection: Selection) {
    if (selection.complete !== 1 && selection.capped !== 1) {
      throw new MailcpError("SEARCH_INCOMPLETE", "The selection is incomplete. Narrow the query or explicitly cap the target count.");
    }
  }

  async finishBuild(row: JobRow, payload: BuildPayload, selection: Selection, sources?: AccountRecord[]) {
    const operation = payload.operation;
    const ctx = this.ctx;
    if (!operation) {
      await this.store.finalBuild(row, { ...this.selections.model(selection) });
      return;
    }
    this.completeSelection(selection);
    const count = selection.member_count;
    const accountIds = count ? await this.selections.targetAccounts(selection.id) : [];
    const targets = accountIds.map(accountId => ({ accountId, index: 0 }));
    const accounts = await this.writer.submissionAccounts(operation, targets);
    const destination = await this.writer.moveDestination(operation, accountIds);
    if (destination) await mailboxMoveFolder(ctx, destination.account, destination.folder);
    const plan: Plan = { operation, accountVersions: payload.accountVersions, permissionRevision: ctx.access.permissionRevision, moveDestination: destination?.move,
      selectionId: selection.id };
    const mustConfirm = this.writer.requiresConfirmation(operation, targets, plan.moveDestination, row.approval_review === "approved");
    const dryRun = payload.options?.dry_run;
    // The last mailbox requiring confirmation may have lost all its active
    // members. A resumed preview must still validate its saved revision.
    if (mustConfirm || dryRun || (payload.moveProgress && localMovePreview(plan))) {
      const progress = await this.checkSelectionPreview(plan, selection, accounts, dryRun, payload.moveProgress, sources);
      if (progress) return this.store.saveMoveProgress(row, payload, progress);
    }
    const preview = mustConfirm || dryRun || payload.selector.type === "query" && isWholeMailboxQuery(payload.selector)
      ? await this.selectionPreview(operation, selection, plan.moveDestination, payload.selector.type === "selection" && dryRun) : undefined;
    await this.refreshSelectionSources(plan);
    if (!count || dryRun) {
      await this.store.finalBuild(row, { status: "completed", selected: count, selection_id: selection.id, dry_run: dryRun || undefined, preview },
        operation.flagPlan || localMovePreview(plan) ? { selection, plan } : undefined);
      return;
    }
    await this.store.promote(row, selection, plan, mustConfirm ? { review: preview } : { preview });
  }

  private async replay(row: JobRow) {
    if (isActive(row.state)) requireCurrentSelection(row);
    // Initial dispatch reserves an ID before calling Workflows. A successor is owned by its predecessor.
    if (!row.workflow_id || row.workflow_id.startsWith("next-") || row.awaiting_approval
      || row.state !== "queued" && row.state !== "running") return this.reply(row);
    const status = await inspectInstance(this.ctx.env, row.workflow_id);
    if (status === "live" || status === "ended") return this.reply(row);
    const current = await this.store.get(row.id);
    if (current.workflow_id !== row.workflow_id || current.state === "cancel_requested") return this.reply(current);
    await this.store.schedule(current);
    return this.reply(await this.store.get(row.id));
  }

  private async reply(row: JobRow) {
    const model = await this.store.model(row);
    if (row.awaiting_approval) return { status: "confirmation_required", job_id: row.id, dry_run: model.dry_run,
      selected: model.total, confirmation_required: this.store.approvalLink(row.id) };
    if (isActive(row.state)) return { status: "accepted", job_id: row.id, dry_run: model.dry_run,
      selection_id: model.succeeded === undefined ? undefined : row.selection_id ?? undefined, selected: model.total };
    const details = await this.store.inspect(row.id, undefined, 20, row);
    if (details.result?.status) return { ...details.result, job_id: row.id, selection_id: details.selection_id };
    return { status: row.state === "completed" ? "completed" : "partial", job_id: row.id, dry_run: details.dry_run, selected: details.total,
      succeeded: details.succeeded, failed: details.failed, skipped: details.skipped, unknown: details.unknown, items: details.items,
      result_cursor: details.next_cursor, warnings: details.warnings, preview: details.result?.preview };
  }

  async jobRetry(input: Input<"job_retry">) {
    const ctx = this.ctx;
    const row = await this.store.get(input.job_id);
    if (isActive(row.state)) invalid("Wait for the active job to finish.");
    const noRetry = async () => ({ ...await this.store.model(row), retryable: 0 });
    if (!row.sealed || row.updated_at <= Date.now() - jobRetryLifetime) return noRetry();
    const candidates = await retryCandidates(ctx.env.DB, row);
    if (!candidates.length) return noRetry();
    const payload = await this.store.payload(row);
    if (payload.kind === "folder_copy_preview") invalid("Submit a new folder copy preview to retry its checks.");
    if (payload.kind !== "write") invalid("A failed selection must be rebuilt.");
    const { plan } = payload;
    if ((plan.selectionId ?? null) !== row.selection_id) return noRetry();
    const originalScopes = jobScopes(row);
    const retained = plan.forwardFiles && new Set((await ctx.env.DB.prepare(`SELECT id FROM attachment_resources
      WHERE job_id=? AND purpose='upload' AND retained_until>?`).bind(row.id, Date.now() + forwardExecutionWindow).all<{ id: string }>()).results.map(file => file.id));
    const eligible = candidates.filter(item => {
      const file = plan.forwardFiles?.[item.ordinal];
      return !file || retained?.has(file.id);
    });
    if (!eligible.length) return noRetry();
    const result = (await this.store.model(row)).succeeded === undefined ? undefined : eligible.length;
    const groups = [...new Map(eligible.map(item => [JSON.stringify([item.account_id, item.input_index]), item])).values()];
    const retryScopes = ctx.access.tokenScopes;
    const scopes = originalScopes.filter(scope => retryScopes?.includes(scope));
    if (!scopes.includes(connectScope)) throw new MailcpError("PERMISSION_DENIED", "The token does not authorize this job.");
    const execution = new Context(ctx.env, await ctx.accounts.access(ctx.access, undefined, scopes), ctx.trace, ctx.workflow);
    requirePermissionRevision(plan, execution.access.permissionRevision);
    const writer = new Writer(execution);
    const accounts = await writer.submissionAccounts(plan.operation, groups.map(group => ({ accountId: group.account_id, index: group.input_index })));
    for (const [index, group] of groups.entries()) {
      const account = accounts[index];
      requireAccountVersion(plan, account, group.account_id);
      if (account.config.kind === "imap") requireSmtpVersion(plan, group.input_index, group.ordinal, account.config.smtpVersion);
      requireSendingName(plan, group.input_index, group.account_id, account.provider, account.settings.senderName);
    }
    const destination = plan.moveDestination;
    if (destination && groups.some(group => transfersMailbox(plan, group.account_id))) {
      const account = await requireMailboxDestination(execution, destination.accountId);
      if (destination.sourceRemoval !== "purge" || account.auth_version !== destination.authVersion) {
        throw new MailcpError("PERMISSION_DENIED", "The destination authorization changed.");
      }
    }
    if (input.options?.dry_run) return { job_id: row.id, retryable: result };
    if (input.options?.execution === "sync") invalid("Retries run asynchronously.");
    await requeueJobItems(ctx.env.DB, row, scopes, eligible.map(({ ordinal }) => ({ ordinal, snapshot: plan.forwardFiles?.[ordinal]?.id })));
    await this.store.schedule(await this.store.get(row.id), true);
    return { status: "accepted", job_id: row.id, retryable: result };
  }
}
