import { DispatchCancelled, DispatchCheckUnavailable, MailcpError, SyncWriteDeferred, publicError } from "../domain/errors.ts";
import { CredentialRefreshDeferred } from "../credentials/credentials.ts";
import { PartialMutation, type MailFlags, type MutationResult } from "../domain/provider.ts";
import { Accounts, MailboxRateLimit } from "../storage/accounts.ts";
import { copyRecorded, itemCounters, recountItems, retryableItemErrors, terminal, type JobItem, type JobRow } from "../storage/jobs.ts";
import { OutlookCooldown, outlookCooldownTable } from "../storage/outlook.ts";
import { forwardMimeLifetime } from "../storage/resources.ts";
import type { Context } from "../services/context.ts";
import { MailboxMovePartial } from "../services/mailbox-move.ts";
import { isDirectoryChange, requireOperation, requirePermissionRevision, Writer, type Plan, type Target } from "../services/write.ts";

interface ItemResult {
  status: Exclude<JobItem["status"], "running">;
  code?: string;
  result?: MutationResult;
  retryAt?: number;
  deferred?: boolean;
}

const remaps = new Set(["message_move", "message_update", "message_send", "message_delete", "trash_restore", "trash_purge", "trash_empty"]);

async function existingItem(ctx: Context, row: JobRow, plan: Plan, item: JobItem) {
  if (plan.operation.tool !== "message_create") return undefined;
  const input = plan.operation.args.items[item.input_index];
  if (!input.idempotency_key) return undefined;
  const key = `item:${input.idempotency_key}`;
  const hash = ctx.refs.hash("idempotent-item", [row.grant_id, input]);
  const result = `${row.id}:${item.ordinal}`;
  const now = Date.now();
  await ctx.env.DB.prepare(`INSERT INTO idempotency (user_id,key,request_hash,result_ref,expires_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id,key) DO UPDATE SET request_hash=excluded.request_hash,result_ref=excluded.result_ref,expires_at=excluded.expires_at
    WHERE idempotency.expires_at<=?`).bind(row.user_id, key, hash, result, now + 30 * 86_400_000, now).run();
  const stored = await ctx.env.DB.prepare("SELECT request_hash,result_ref FROM idempotency WHERE user_id=? AND key=?")
    .bind(row.user_id, key).first<{ request_hash: string; result_ref: string }>();
  if (!stored || stored.request_hash !== hash) throw new MailcpError("IDEMPOTENCY_CONFLICT", "The item idempotency key belongs to a different request.");
  if (stored.result_ref === result) return undefined;
  const [job, ordinal] = stored.result_ref.split(":");
  const prior = await ctx.env.DB.prepare(`SELECT i.status,i.result_json,i.error_code FROM job_items i JOIN jobs j ON j.id=i.job_id
    WHERE i.job_id=? AND i.ordinal=? AND j.user_id=? AND j.grant_id=?`).bind(job, Number(ordinal), row.user_id, row.grant_id)
    .first<Pick<JobItem, "status" | "result_json" | "error_code">>();
  if (prior?.status === "succeeded" && prior.result_json) return JSON.parse(prior.result_json) as MutationResult;
  throw new MailcpError("UNKNOWN_OUTCOME", "This item already has a prior attempt. Inspect its job before resubmitting.");
}

async function saveItem(ctx: Context, row: JobRow, plan: Plan, item: JobItem, change: ItemResult, preview = false) {
  const db = ctx.env.DB;
  const forward = plan.forwardFiles?.[item.ordinal];
  if (forward && change.retryAt !== undefined && change.retryAt >= forward.storedAt + forwardMimeLifetime) {
    change = { status: "failed", code: "CONFLICT", deferred: change.deferred };
  }
  const { retainsSource, ...stored } = change.result ?? {};
  const result = change.result ? stored : undefined;
  const runningPreview = preview
    ? "AND EXISTS (SELECT 1 FROM jobs WHERE id=job_items.job_id AND workflow_id IS ? AND state='running')" : "";
  const update = db.prepare(`UPDATE job_items SET status=?,error_code=?,resulting_ref=?,result_json=?,next_retry_at=?,attempts=attempts-?
    WHERE job_id=? AND ordinal=? AND status='running' ${runningPreview}`).bind(change.status, change.code ?? null, result?.id ?? null,
    result ? JSON.stringify(result) : null, change.retryAt ?? null, Number(change.deferred ?? false), row.id, item.ordinal,
    ...(preview ? [row.workflow_id] : []));
  if (change.status === "pending") {
    await update.run();
    return;
  }
  const statements = [update, countItem(db, row.id, change.status)];
  // NOT_FOUND and STALE_REFERENCE can refer to a label, destination or attachment.
  // Only a confirmed change to the source message can replace a saved reference.
  if (change.status === "succeeded" && item.target_ref && remaps.has(plan.operation.tool) && !retainsSource
    && result?.previous_id === item.target_ref && result.resulting_ref !== undefined && result.id !== item.target_ref) {
    const next = result.destination_account_id ? null : result.id ?? null;
    const liveSelection = "grant_id=? AND user_id=? AND status IN ('building','ready')";
    statements.push(
      db.prepare(`UPDATE selections SET revision=revision+1 WHERE changes()>0 AND ${liveSelection}
        AND id IN (SELECT selection_id FROM selection_members WHERE current_ref=?)`)
        .bind(row.grant_id, row.user_id, item.target_ref),
      db.prepare(`UPDATE selection_members SET current_ref=?,status=? WHERE changes()>0 AND current_ref=?
        AND EXISTS (SELECT 1 FROM selections WHERE id=selection_members.selection_id AND ${liveSelection})`)
        .bind(next, next ? "active" : "stale", item.target_ref, row.grant_id, row.user_id),
    );
  }
  await db.batch(statements);
}

function countItem(db: D1Database, id: string, status: typeof itemCounters[number]) {
  return db.prepare(`UPDATE jobs SET ${status}=${status}+changes(),updated_at=? WHERE id=? AND changes()>0`).bind(Date.now(), id);
}

async function applyItem(ctx: Context, row: JobRow, plan: Plan, item: JobItem, preview = false): Promise<ItemResult> {
  const entry: Target = {
    index: item.input_index, ordinal: item.ordinal, accountId: item.account_id,
    authVersion: plan.accountVersions[item.account_id], ref: item.target_ref ?? undefined,
  };
  const crossesMailboxes = plan.moveDestination && plan.moveDestination.accountId !== item.account_id;
  let copy: MutationResult | undefined;
  try {
    if (crossesMailboxes && item.result_json) copy = JSON.parse(item.result_json) as MutationResult;
    // Cross-mailbox dispatch checks the current grant and both account versions before either mutation.
    const fresh = crossesMailboxes ? ctx : await ctx.refresh();
    requirePermissionRevision(plan, fresh.access.permissionRevision);
    const account = await requireOperation(fresh, item.account_id, plan.operation, entry.index);
    if (!await activeTarget(ctx, plan, item)) {
      if (copy) throw new MailboxMovePartial(copy);
      return { status: "skipped", code: "STALE_REFERENCE" };
    }
    const writer = new Writer(fresh);
    if (preview) {
      await writer.previewFolderCopy(plan.operation, entry, account);
      return { status: "succeeded" };
    }
    if (!crossesMailboxes) await fresh.beginWrite(account);
    const previous = await existingItem(fresh, row, plan, item);
    const result = previous ?? await writer.apply(plan, entry, row.id, account, copy, row.workflow_id);
    return { status: "succeeded", result };
  } catch (error) {
    const partial = error instanceof PartialMutation ? error : copy && new MailboxMovePartial(copy);
    if (partial) {
      if (partial instanceof MailboxMovePartial && partial.cleanupRetry) {
        const retry = failedItem(ctx, item, partial.cleanupRetry, true);
        if (retry.status === "pending") return { ...retry, result: partial.result };
      }
      return { status: "unknown", code: partial.code, result: partial.result };
    }
    if (error instanceof DispatchCancelled) return { status: "skipped" };
    return failedItem(ctx, item, error, preview || error instanceof DispatchCheckUnavailable || error instanceof CredentialRefreshDeferred);
  }
}

async function activeTarget(ctx: Context, plan: Plan, item: JobItem) {
  return !plan.selectionId || Boolean(await ctx.env.DB.prepare(
    "SELECT 1 FROM selection_members WHERE selection_id=? AND ordinal=? AND status='active' AND current_ref=?",
  ).bind(plan.selectionId, item.ordinal, item.target_ref).first());
}

function failedItem(ctx: Context, item: JobItem, error: unknown, retryUnavailable = false): ItemResult {
  if (error instanceof SyncWriteDeferred) return { status: "pending", deferred: true };
  const issue = publicError(error, ctx.trace);
  if (error instanceof OutlookCooldown || error instanceof MailboxRateLimit) {
    return { status: "pending", code: issue.code, retryAt: Date.now() + (error.retryAfter ?? 1) * 1000, deferred: true };
  }
  if ((issue.code === "RATE_LIMITED" || retryUnavailable && issue.code === "UPSTREAM_UNAVAILABLE") && item.attempts < 3) {
    const delay = Math.max(issue.retry_after ?? 2, 2 ** item.attempts);
    return { status: "pending", code: issue.code, retryAt: Date.now() + delay * 1000 + Math.floor(Math.random() * 1000) };
  }
  return { status: issue.code === "UNKNOWN_OUTCOME" || issue.code === "PARTIAL_FAILURE" ? "unknown" : "failed", code: issue.code };
}

async function claim(ctx: Context, row: JobRow, ordinals: number[], required?: number[]) {
  // Only earlier ordinals are inspected. Reuse the claim round trip even
  // when a Workflow resumes after an interrupted or unsuccessful rename.
  const completed = required ? `, (SELECT COUNT(*) FROM job_items WHERE job_id=?1 AND status='succeeded'
    AND ordinal IN (SELECT value FROM json_each(?5))) AS completed_dependencies` : "";
  const { results } = await ctx.env.DB.prepare(`UPDATE job_items SET status='running',attempts=attempts+1
    WHERE job_id=? AND ordinal IN (SELECT value FROM json_each(?)) AND status='pending'
    AND EXISTS(SELECT 1 FROM jobs j JOIN grants g ON g.id=j.grant_id JOIN users u ON u.id=j.user_id
      WHERE j.id=? AND j.workflow_id IS ? AND j.state='running' AND j.awaiting_approval=0
      AND g.revoked_at IS NULL AND g.version=j.grant_version AND u.status='active') RETURNING *${completed}`)
    .bind(row.id, JSON.stringify(ordinals), row.id, row.workflow_id, ...(required ? [JSON.stringify(required)] : []))
    .all<JobItem & { completed_dependencies?: number }>();
  return results;
}

async function flagBatch(ctx: Context, row: JobRow, plan: Plan, accountId: string, items: JobItem[], flags: MailFlags) {
  let retryAt: number | undefined;
  const record = (item: JobItem, change: ItemResult) => {
    if (change.retryAt !== undefined) retryAt = Math.max(retryAt ?? 0, change.retryAt);
    return saveItem(ctx, row, plan, item, change);
  };
  const pending: JobItem[] = [];
  for (const item of items) {
    if (await activeTarget(ctx, plan, item)) pending.push(item);
    else await saveItem(ctx, row, plan, item, { status: "skipped", code: "STALE_REFERENCE" });
  }
  if (!pending.length) return;
  let results: (MutationResult | MailcpError)[];
  try {
    const fresh = await ctx.refresh();
    requirePermissionRevision(plan, fresh.access.permissionRevision);
    const account = await requireOperation(fresh, accountId, plan.operation, pending[0].input_index);
    if (account.auth_version !== plan.accountVersions[accountId]) throw new MailcpError("PERMISSION_DENIED", "The account authorization changed.");
    if (fresh.folderRules(account, "state").length) {
      for (const item of pending) await record(item, await applyItem(ctx, row, plan, item));
      return retryAt;
    }
    await fresh.beginWrite(account);
    if (await ctx.env.DB.prepare("SELECT state FROM jobs WHERE id=?").bind(row.id).first("state") !== "running") {
      for (const item of pending) await saveItem(ctx, row, plan, item, { status: "skipped" });
      return;
    }
    const refs = pending.map(item => fresh.parse(item.target_ref!, "message", accountId));
    results = await fresh.mail(account, adapter => adapter.setFlags(refs, flags), true);
  } catch (error) {
    for (const item of pending) await record(item, failedItem(ctx, item, error));
    return retryAt;
  }
  for (let index = 0; index < pending.length; index++) {
    const item = pending[index];
    const result = results[index] ?? new MailcpError("UNKNOWN_OUTCOME", "The provider omitted the batch result.");
    await record(item, result instanceof MailcpError ? failedItem(ctx, item, result) : { status: "succeeded", result });
  }
  return retryAt;
}

async function nextMailbox(db: D1Database, row: JobRow, plan: Plan, preview: boolean) {
  // Directory changes may use a path freed by an earlier item. Wait for that
  // mailbox's first pending change while other mailboxes remain eligible.
  const order = isDirectoryChange(plan.operation) ? "ordinal" : "next_retry_at,ordinal";
  return db.prepare(`WITH pending_mailboxes AS MATERIALIZED (
    SELECT m.value AS account_id,
      (SELECT ordinal FROM job_items WHERE job_id=?1 AND account_id=m.value AND status='pending'
        ORDER BY ${order} LIMIT 1) AS ordinal,
      MAX(COALESCE(o.retry_at,0),COALESCE((SELECT next_retry_at FROM job_items
        WHERE job_id=?1 AND account_id=m.value AND status='pending' AND next_retry_at>?3 AND error_code='RATE_LIMITED'
        ORDER BY next_retry_at DESC LIMIT 1),0)) AS mailbox_ready_at
    FROM json_each(?2) m LEFT JOIN ${outlookCooldownTable[preview ? "read" : "write"]} o ON o.account_id=m.value
  ) SELECT m.account_id,MAX(m.mailbox_ready_at,COALESCE(i.next_retry_at,0)) AS ready_at
    FROM pending_mailboxes m JOIN job_items i ON i.job_id=?1 AND i.ordinal=m.ordinal
    ORDER BY CASE WHEN ready_at<=?3 THEN 0 ELSE ready_at END,m.ordinal LIMIT 1`)
    .bind(row.id, JSON.stringify(Object.keys(plan.accountVersions)), Date.now())
    .first<{ account_id: string; ready_at: number }>();
}

export async function runItems(ctx: Context, row: JobRow, plan: Plan, limit = 1, preview = false): Promise<{ done: boolean; wait?: number }> {
  const db = ctx.env.DB;
  const now = Date.now();
  // Interrupted preview checks can be retried. Interrupted writes may already have reached their provider.
  const interrupted = preview ? "status='pending',error_code=NULL,next_retry_at=NULL"
    : `status='unknown',error_code=CASE WHEN ${copyRecorded} THEN 'PARTIAL_FAILURE' ELSE 'UNKNOWN_OUTCOME' END`;
  const started = await db.batch<Pick<JobRow, "state">>([
    // Initialize counts from recorded progress, including items skipped when the selection was materialized.
    db.prepare(`UPDATE jobs SET state='running',updated_at=?,${recountItems},result_json=COALESCE(result_json,'{}') WHERE id=? AND workflow_id IS ?
      AND state IN ('queued','running') AND phase='executing' AND awaiting_approval=0 AND (state='queued' OR result_json IS NULL)`)
      .bind(now, row.id, row.workflow_id),
    db.prepare(`UPDATE job_items SET ${interrupted}
      WHERE job_id=? AND status='running' AND EXISTS (SELECT 1 FROM jobs WHERE id=job_items.job_id AND workflow_id IS ? AND state='running')`)
      .bind(row.id, row.workflow_id),
    ...(preview ? [] : [countItem(db, row.id, "unknown")]),
    db.prepare("SELECT state FROM jobs WHERE id=? AND workflow_id IS ?").bind(row.id, row.workflow_id),
  ]);
  const current = started.at(-1)?.results[0]?.state;
  if (current === "cancel_requested") {
    await terminal(ctx.env, row, "cancelled");
    return { done: true };
  }
  if (current !== "running") return { done: true };
  const operation = plan.operation;
  const flags = !preview && operation.tool === "message_update" && !operation.args.labels && !operation.args.categories && !operation.args.content
    ? operation.args.set : undefined;
  const batchFlags = ctx.workflow && flags;
  const mailbox = ctx.workflow ? await nextMailbox(db, row, plan, preview) : null;
  const wait = (mailbox?.ready_at ?? 0) - Date.now();
  if (wait > 0) return { done: false, wait };
  const account = mailbox && batchFlags && await ctx.accounts.account(row.user_id, mailbox.account_id).catch(() => undefined);
  const readyItems = mailbox && batchFlags
    ? db.prepare(`SELECT ordinal,account_id FROM job_items WHERE job_id=? AND account_id=? AND status='pending'
        AND (next_retry_at IS NULL OR next_retry_at<=?) ORDER BY next_retry_at,ordinal LIMIT ?`)
      .bind(row.id, mailbox.account_id, Date.now(), account && !ctx.folderRules(account, "state").length ? 8 : 1)
    : mailbox ? db.prepare(`SELECT MIN(ordinal) AS ordinal,?2 AS account_id FROM (
        SELECT MIN(ordinal) AS ordinal FROM job_items WHERE job_id=?1 AND account_id=?2 AND status='pending' AND next_retry_at IS NULL
        UNION ALL
        SELECT MIN(ordinal) FROM job_items WHERE job_id=?1 AND account_id=?2 AND status='pending' AND next_retry_at<=?3
      ) HAVING MIN(ordinal) IS NOT NULL`).bind(row.id, mailbox.account_id, Date.now())
    : db.prepare(`SELECT ordinal,account_id FROM job_items WHERE job_id=? AND status='pending'
        AND (next_retry_at IS NULL OR next_retry_at<=?) ORDER BY ordinal LIMIT ?`).bind(row.id, now, limit);
  const { results: candidates } = await readyItems.all<{ ordinal: number; account_id: string }>();
  const groups = new Map<string, number[]>();
  for (const candidate of candidates) {
    const key = batchFlags ? candidate.account_id : String(candidate.ordinal);
    const group = groups.get(key) ?? [];
    group.push(candidate.ordinal);
    groups.set(key, group);
  }
  let deferredUntil: number | undefined;
  for (const ordinals of groups.values()) {
    const dependencies = plan.directoryDependencies?.[ordinals[0]];
    const required = dependencies?.length ? dependencies : undefined;
    const claimed = await claim(ctx, row, ordinals, required);
    if (!claimed.length) break;
    if (flags && claimed.length > 1) deferredUntil = await flagBatch(ctx, row, plan, claimed[0].account_id, claimed, flags);
    else {
      const item = claimed[0];
      const change: ItemResult = required && item.completed_dependencies !== required.length
        ? { status: "skipped", code: "STALE_REFERENCE", deferred: true }
        : await applyItem(ctx, row, plan, item, preview);
      await saveItem(ctx, row, plan, item, change, preview);
      if (ctx.workflow) deferredUntil = change.retryAt;
      else if (change.status === "pending" && isDirectoryChange(operation)) break;
    }
    if (deferredUntil) break;
  }
  const progress = await db.prepare(`SELECT state,succeeded,failed,skipped,unknown,
    EXISTS (SELECT 1 FROM job_items WHERE job_id=jobs.id AND status IN ('pending','running')) AS unfinished
    FROM jobs WHERE id=? AND workflow_id IS ?`)
    .bind(row.id, row.workflow_id).first<Pick<JobRow, "state" | typeof itemCounters[number]> & { unfinished: number }>();
  if (progress?.state === "cancel_requested") {
    await terminal(ctx.env, row, "cancelled");
    return { done: true };
  }
  if (progress?.state !== "running") return { done: true };
  if (progress.unfinished) {
    let due = deferredUntil;
    if (due && ctx.workflow) {
      const next = await nextMailbox(db, row, plan, preview);
      due = next?.ready_at ?? due;
    } else if (!due && ctx.workflow && !candidates.length) {
      due = await db.prepare("SELECT MIN(next_retry_at) AS due FROM job_items WHERE job_id=? AND status='pending'")
        .bind(row.id).first<number>("due") ?? undefined;
    }
    return { done: false, wait: due ? Math.max(0, due - Date.now()) : undefined };
  }
  // Retrying a failed directory change never replays its skipped dependents.
  const skippedDependencies = plan.directoryDependencies && progress.skipped > 0;
  const status = progress.failed + progress.unknown > 0 || skippedDependencies
    ? progress.succeeded + progress.skipped > 0 ? "partial_failed" : "failed" : "completed";
  const result = await db.prepare(`UPDATE jobs SET state=?,phase='finished',updated_at=?,result_json=NULLIF(result_json,'{}'),
    sealed=CASE WHEN failed>0 AND EXISTS (SELECT 1 FROM job_items WHERE job_id=jobs.id
      AND status='failed' AND error_code IN (${retryableItemErrors})) THEN sealed ELSE NULL END
    WHERE id=? AND workflow_id IS ? AND state='running'`).bind(status, Date.now(), row.id, row.workflow_id).run();
  if (result.meta.changes) {
    await new Accounts(ctx.env).audit(row.user_id, row.grant_id, row.action, row.total, status, ctx.trace).catch(() => {});
  } else if (await db.prepare("SELECT state FROM jobs WHERE id=?").bind(row.id).first("state") === "cancel_requested") {
    await terminal(ctx.env, row, "cancelled");
  }
  return { done: true };
}
