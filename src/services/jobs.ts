import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid } from "../domain/errors.ts";
import type { BatchOptions, Input, Selector } from "../domain/input.ts";
import { connectScope } from "../domain/scopes.ts";
import { JobStore, isActive, jobScopes, type BuildPayload, type JobRow } from "../storage/jobs.ts";
import { Selections, type QuerySelector, type Selection } from "../storage/selections.ts";
import { Context } from "./context.ts";
import { Reader } from "./read.ts";
import { operationSelector, requireOperation, Writer, type Operation, type Plan, type Target } from "./write.ts";
import { requireMailboxDestination } from "./mailbox-move.ts";
import { runItems } from "../workflows/items.ts";

const syncMaximum = 10;
const autoSyncMaximum = 3;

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

  async selectionAccounts(selector: Selector, operation?: Operation) {
    const ctx = this.ctx;
    const scope = operation?.tool === "trash_empty" ? "trash.purge" : "mail.read";
    if (selector.type === "ids") {
      return ctx.allowed(selector.message_ids.map(id => ctx.parse(id, "message").account), scope);
    }
    if (selector.type === "selection") return this.selections.accounts(await this.selections.get(selector.selection_id, true), scope);
    return this.reader.messageAccounts({ filter: { ...selector.filter, account_ids: selector.account_ids } }, scope);
  }

  async selectionCreate(input: Input<"selection_create">) {
    const { selector } = input;
    const accounts = await this.selectionAccounts(selector);
    if (selector.type === "selection") return this.selections.inspect(selector.selection_id);
    if (selector.type === "ids") {
      for (const account of accounts) {
        if (!this.ctx.folderRules(account, "read").length) continue;
        for (const ref of new Set(selector.message_ids)) {
          const target = this.ctx.parse(ref, "message");
          if (target.account === account.id) await this.ctx.mail(account, provider => this.ctx.checkMessage(account, provider, target));
        }
      }
      return this.selections.model(await this.selections.create(selector, accounts, input.ttl));
    }
    return this.build(selector, accounts, input.ttl);
  }

  async selectionGet(input: Input<"selection_get">) {
    return this.selections.inspect(input.selection_id, input.cursor, input.limit);
  }
  async selectionDelete(input: Input<"selection_delete">) { return this.selections.delete(input.selection_ids); }
  async jobList(input: Input<"job_list">) { return this.store.list(input); }
  async jobCancel(input: Input<"job_cancel">) { return this.store.cancel(input.job_ids); }

  private reservation(key: string | undefined, operation: Operation, namespace = "batch") {
    if (!key) return undefined;
    return { key: `${namespace}:${key}`, hash: this.ctx.refs.hash("idempotent-request", [this.ctx.access.grantId, operation]) };
  }
  private queryPreview(operation: Operation, row: Selection, samples: string[], moveDestination?: Plan["moveDestination"]) {
    return { operation: operation.tool, targets: row.member_count, complete: row.complete === 1, capped: row.capped === 1,
      sample: samples, selection_id: row.id, destination: operation.tool === "message_move" ? operation.args.destination : undefined,
      source_removal: moveDestination ? "permanent_delete" : undefined };
  }

  private async build(selector: QuerySelector, accounts: AccountRecord[], ttl?: number, operation?: Operation, options?: BatchOptions) {
    if (options?.execution === "sync") invalid("Query selections build asynchronously.");
    const reservation = operation && !options?.dry_run ? this.reservation(options?.idempotency_key, operation, "query") : undefined;
    const prior = await this.store.find(reservation);
    if (prior) return this.reply(await this.store.get(prior));
    const moveDestination = operation ? await this.writer.moveDestination(operation, accounts.map(account => account.id)) : undefined;
    const scope = operation?.tool === "trash_empty" ? "trash.purge" : "mail.read";
    const selection = await this.selections.create(selector, accounts, ttl, scope);
    const payload: BuildPayload = {
      kind: "build", selector, scope,
      accountVersions: versions(accounts), moveDestination, operation, options: options ? { dry_run: options.dry_run, execution: "async" } : undefined,
    };
    const review = operation && accounts.some(account => this.ctx.needsConfirmation(account.id, "read"))
      ? { accounts: accounts.map(account => account.address), source_removal: moveDestination ? "permanent_delete" : undefined, dry_run: options?.dry_run }
      : undefined;
    const { row, created } = await this.store.create({ action: operation?.tool ?? "selection_create", payload, selection, reservation, review });
    if (!created || row.awaiting_approval) return this.reply(row);
    await this.store.schedule(row);
    const discloseSelection = !operation || (await this.store.model(row)).succeeded !== undefined;
    return { status: "accepted", selection_id: discloseSelection ? row.selection_id : undefined, job_id: row.id, selection_status: "building" };
  }

  private async trashSelector(input: Input<"trash_empty">): Promise<QuerySelector> {
    const ctx = this.ctx;
    const accounts = await ctx.allowed(input.account_ids, "trash.purge");
    for (const id of input.folder_ids ?? []) {
      const ref = ctx.parse(id, "folder");
      const account = accounts.find(item => item.id === ref.account);
      if (!account) invalid("Select only trash folders from the specified accounts.");
      const folder = await ctx.mail(account, provider => provider.folder(ref));
      if (folder.role !== "trash") invalid("Empty trash only accepts configured trash folders.");
    }
    if (input.folder_ids && accounts.some(account => !input.folder_ids!.some(id => ctx.parse(id, "folder").account === account.id))) {
      invalid("Every selected account needs an explicit trash folder.");
    }
    return { type: "query", account_ids: input.account_ids, filter: input.folder_ids ? { folder_ids: input.folder_ids } : { folder_roles: ["trash"] } };
  }

  async submit(operation: Operation, options: BatchOptions) {
    const ctx = this.ctx;
    this.writer.validate(operation);
    const key = options.dry_run ? undefined : this.reservation(options.idempotency_key, operation);
    const prior = await this.store.find(key);
    if (prior) return this.reply(await this.store.get(prior));
    let selector = operationSelector(operation);
    if (operation.tool === "trash_empty") selector = await this.trashSelector(operation.args);
    if (selector?.type === "query") {
      const accounts = await this.selectionAccounts(selector, operation);
      for (const account of accounts) await requireOperation(ctx, account.id, operation, 0);
      return this.build(selector, accounts, undefined, operation, options);
    }
    let selection: Selection | undefined;
    let targets: Target[] = [];
    const plan: Plan = { operation, accountVersions: {} };
    if (selector?.type === "selection") {
      selection = await this.selections.get(selector.selection_id, true);
      this.completeSelection(selection);
      const accounts = await this.selections.accounts(selection, operation.tool === "trash_empty" ? "trash.purge" : "mail.read");
      for (const account of accounts) await requireOperation(ctx, account.id, operation, 0);
      if (options.dry_run && !this.selections.canReadContents(selection, accounts)) return { status: "completed", dry_run: true };
      plan.accountVersions = versions(accounts);
      plan.selectionId = selection.id;
      plan.selectionRevision = selection.revision;
    } else {
      targets = await this.writer.targets(operation);
      plan.accountVersions = Object.fromEntries(targets.map(target => [target.accountId, target.authVersion]));
    }
    const count = selection?.member_count ?? targets.length;
    const accountIds = Object.keys(plan.accountVersions);
    plan.moveDestination = await this.writer.moveDestination(operation, accountIds);
    if (plan.moveDestination || accountIds.some(id => ctx.access.actionRules?.has(id) || ctx.access.accountActions?.has(id))) {
      plan.permissionRevision = ctx.access.permissionRevision;
    }
    const mustConfirm = count > 0 && await this.writer.requiresConfirmation(operation, count, accountIds, targets, plan.moveDestination);
    if (!count) return { status: "completed", selected: 0, succeeded: 0, failed: 0 };
    if (mustConfirm || options.dry_run) {
      let samples = selection ? (await this.selections.members(selection.id, -1, 5)).map(item => item.current_ref ?? item.original_ref) : [];
      if (options.dry_run) {
        const allowed = await Promise.all(samples.map(ref => ctx.canReadMessage(ref)));
        samples = samples.filter((_, index) => allowed[index]);
      }
      const preview = selection ? { preview: this.queryPreview(operation, selection, samples, plan.moveDestination), snapshots: undefined }
        : await this.writer.preview(operation, targets, count, plan.moveDestination);
      plan.snapshots = preview.snapshots;
      if (options.dry_run) return { status: "completed", selected: count, dry_run: true, preview: { ...preview.preview, effects: undefined } };
      plan.permissionRevision = ctx.access.permissionRevision ?? 1;
      const { row } = await this.store.create({ action: operation.tool, payload: { kind: "write", plan },
        targets, selection, reservation: key, review: preview.preview });
      return this.reply(row);
    }
    if (options.execution === "sync" && (selection || count > syncMaximum)) invalid("Use asynchronous execution for this operation.");
    const result = await this.store.create({ action: operation.tool, payload: { kind: "write", plan },
      targets, selection, reservation: key });
    if (!result.created) return this.reply(result.row);
    const asynchronous = options.execution === "async" || Boolean(selection) || count > autoSyncMaximum && options.execution !== "sync";
    if (!asynchronous) {
      const work = await runItems(ctx, result.row, plan, count);
      if (work.done) return this.reply(await this.store.get(result.row.id));
    }
    await this.store.schedule(await this.store.get(result.row.id));
    return this.reply(await this.store.get(result.row.id));
  }

  private completeSelection(selection: Selection) {
    if (selection.complete !== 1 && selection.capped !== 1) {
      throw new MailcpError("SEARCH_INCOMPLETE", "The selection is incomplete. Narrow the query or explicitly cap the target count.");
    }
  }

  async finishBuild(row: JobRow, payload: BuildPayload, selection: Selection) {
    const operation = payload.operation;
    const ctx = this.ctx;
    if (!operation) {
      await this.finalBuild(row, { ...this.selections.model(selection) });
      return;
    }
    this.completeSelection(selection);
    const counts = selection.member_count;
    const plan: Plan = { operation, accountVersions: payload.accountVersions, moveDestination: payload.moveDestination,
      selectionId: selection.id, selectionRevision: selection.revision };
    if (plan.moveDestination && plan.moveDestination.sourceRemoval !== "purge") {
      throw new MailcpError("CONFLICT", "Submit a new cross-mailbox move for direct deletion of the original.");
    }
    const accountIds = Object.keys(plan.accountVersions);
    if (plan.moveDestination || accountIds.some(id => ctx.access.actionRules?.has(id) || ctx.access.accountActions?.has(id))) {
      plan.permissionRevision = ctx.access.permissionRevision;
    }
    const mustConfirm = counts > 0 && await this.writer.requiresConfirmation(operation, counts, accountIds, [], plan.moveDestination,
      row.approval_review === "approved");
    if (!counts) {
      await this.finalBuild(row, { status: "completed", selected: 0, selection_id: selection.id });
    } else if (mustConfirm || payload.options?.dry_run) {
      const samples = (await this.selections.members(selection.id, -1, 5)).map(item => item.current_ref ?? item.original_ref);
      const preview = this.queryPreview(operation, selection, samples, plan.moveDestination);
      if (payload.options?.dry_run) {
        await this.finalBuild(row, { status: "completed", selected: counts, dry_run: true, preview });
      } else {
        plan.permissionRevision = ctx.access.permissionRevision ?? 1;
        await this.store.promote(row, selection, plan, preview);
      }
    } else {
      await this.store.promote(row, selection, plan);
    }
  }

  private async finalBuild(row: JobRow, result: unknown) {
    await this.ctx.env.DB.prepare(`UPDATE jobs SET state='completed',phase='finished',result_json=?,sealed=NULL,updated_at=?,
      total=(SELECT member_count FROM selections WHERE id=jobs.selection_id)
      WHERE id=? AND state='running' AND phase='selecting'`).bind(JSON.stringify(result), Date.now(), row.id).run();
  }

  private async reply(row: JobRow) {
    const model = await this.store.model(row);
    if (row.awaiting_approval) return { status: "confirmation_required", job_id: row.id,
      selected: model.total, confirmation_required: this.store.approvalLink(row.id) };
    if (isActive(row.state)) return { status: "accepted", job_id: row.id,
      selection_id: model.succeeded === undefined ? undefined : row.selection_id ?? undefined, selected: model.total };
    const details = await this.store.inspect(row.id, undefined, 20, row);
    if (details.result) return { ...details.result, job_id: row.id, selection_id: details.selection_id };
    return { status: row.state === "completed" ? "completed" : "partial", job_id: row.id, selected: details.total,
      succeeded: details.succeeded, failed: details.failed, skipped: details.skipped, unknown: details.unknown, items: details.items,
      result_cursor: details.next_cursor };
  }

  async jobRetry(input: Input<"job_retry">) {
    const ctx = this.ctx;
    const row = await this.store.get(input.job_id);
    if (isActive(row.state)) invalid("Wait for the active job to finish.");
    const retryable = "'RATE_LIMITED','UPSTREAM_UNAVAILABLE'";
    const groups = (await ctx.env.DB.prepare(`SELECT account_id,input_index,COUNT(*) AS count
      FROM job_items WHERE job_id=? AND status='failed' AND error_code IN (${retryable}) GROUP BY account_id,input_index`)
      .bind(row.id).all<{ account_id: string; input_index: number; count: number }>()).results;
    if (!groups.length) return { ...await this.store.model(row), retryable: 0 };
    const result = (await this.store.model(row)).succeeded === undefined ? undefined : groups.reduce((count, group) => count + group.count, 0);
    const originalScopes = jobScopes(row);
    const payload = await this.store.payload(row);
    if (payload.kind !== "write") invalid("A failed selection must be rebuilt.");
    const { plan } = payload;
    const retryScopes = ctx.access.tokenScopes;
    const scopes = originalScopes.filter(scope => retryScopes?.includes(scope));
    if (!scopes.includes(connectScope)) throw new MailcpError("PERMISSION_DENIED", "The token does not authorize this job.");
    const execution = new Context(ctx.env, await ctx.accounts.access(ctx.access, undefined, scopes), ctx.trace, ctx.workflow);
    if (plan.permissionRevision !== undefined && plan.permissionRevision !== execution.access.permissionRevision) {
      throw new MailcpError("PERMISSION_DENIED", "The client permissions changed. Submit the operation again.");
    }
    for (const group of groups) {
      const account = await requireOperation(execution, group.account_id, plan.operation, group.input_index);
      if (account.auth_version !== plan.accountVersions[account.id]) throw new MailcpError("PERMISSION_DENIED", "The account authorization changed.");
    }
    const destination = plan.moveDestination;
    if (destination && groups.some(group => group.account_id !== destination.accountId)) {
      const account = await requireMailboxDestination(execution, destination.accountId);
      if (destination.sourceRemoval !== "purge" || account.auth_version !== destination.authVersion) {
        throw new MailcpError("PERMISSION_DENIED", "The destination authorization changed.");
      }
    }
    if (input.options?.dry_run) return { job_id: row.id, retryable: result };
    if (input.options?.execution === "sync") invalid("Retries run asynchronously.");
    const now = Math.max(Date.now(), row.updated_at + 1);
    const transitions = await ctx.env.DB.batch([
      ctx.env.DB.prepare(`UPDATE jobs SET state='queued',phase='executing',updated_at=?,result_json=NULL,oauth_scopes=?
        WHERE id=? AND state=? AND phase='finished' AND updated_at=?`).bind(now, JSON.stringify(scopes), row.id, row.state, row.updated_at),
      ctx.env.DB.prepare(`UPDATE job_items SET status='pending',error_code=NULL,next_retry_at=NULL,attempts=0
        WHERE job_id=? AND status='failed' AND error_code IN (${retryable}) AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND state='queued' AND updated_at=?)`)
        .bind(row.id, row.id, now),
    ]);
    if (!transitions[0].meta.changes) throw new MailcpError("CONFLICT", "The job changed. Reload its status.");
    await this.store.schedule(await this.store.get(row.id), true);
    return { status: "accepted", job_id: row.id, retryable: result };
  }
}
