import { MailcpError, publicError } from "../domain/errors.ts";
import type { MailFlags, MutationResult } from "../domain/provider.ts";
import { Accounts } from "../storage/accounts.ts";
import type { JobItem, JobRow } from "../storage/jobs.ts";
import type { Context } from "../services/context.ts";
import { MailboxMovePartial } from "../services/mailbox-move.ts";
import { requireOperation, Writer, type Plan, type Target } from "../services/write.ts";
import type { ResourceEnv } from "../env.ts";

interface ItemResult {
  status: JobItem["status"];
  code?: string;
  result?: MutationResult;
  retryAt?: number;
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

async function saveItem(ctx: Context, row: JobRow, plan: Plan, item: JobItem, change: ItemResult) {
  const db = ctx.env.DB;
  const { retainsSource, ...stored } = change.result ?? {};
  const result = change.result ? stored : undefined;
  const update = db.prepare(`UPDATE job_items SET status=?,error_code=?,resulting_ref=?,result_json=?,next_retry_at=?
    WHERE job_id=? AND ordinal=? AND status='running'`).bind(change.status, change.code ?? null, result?.id ?? null,
    result ? JSON.stringify(result) : null, change.retryAt ?? null, row.id, item.ordinal);
  if (!item.target_ref || !remaps.has(plan.operation.tool) || change.status === "pending") {
    await update.run();
    return;
  }
  const replace = !retainsSource && result?.previous_id === item.target_ref && result.resulting_ref !== undefined && result.id !== item.target_ref;
  const stale = (replace && !result?.id) || change.code === "STALE_REFERENCE" || change.code === "NOT_FOUND";
  if (!replace && !stale) {
    await update.run();
    return;
  }
  const next = stale || result?.destination_account_id ? null : result?.id ?? null;
  await db.batch([
    update,
    db.prepare(`UPDATE selections SET revision=revision+1 WHERE grant_id=? AND user_id=? AND status='ready'
      AND EXISTS (SELECT 1 FROM selection_members WHERE selection_id=selections.id AND current_ref=?)`)
      .bind(row.grant_id, row.user_id, item.target_ref),
    db.prepare(`UPDATE selection_members SET current_ref=?,status=? WHERE current_ref=?
      AND selection_id IN(SELECT id FROM selections WHERE grant_id=? AND user_id=? AND status='ready')`)
      .bind(next, next ? "active" : "stale", item.target_ref, row.grant_id, row.user_id),
  ]);
}

async function applyItem(ctx: Context, row: JobRow, plan: Plan, item: JobItem): Promise<ItemResult> {
  const entry: Target = {
    index: item.input_index, ordinal: item.ordinal, accountId: item.account_id,
    authVersion: plan.accountVersions[item.account_id], ref: item.target_ref ?? undefined,
  };
  try {
    const fresh = await ctx.refresh();
    requirePermissionRevision(fresh, plan, item.account_id);
    await requireOperation(fresh, item.account_id, plan.operation, entry.index);
    if (!await activeTarget(ctx, plan, item)) return { status: "skipped", code: "STALE_REFERENCE" };
    await fresh.accounts.limit(`write:${row.user_id}:${item.account_id}`, 90);
    const previous = await existingItem(fresh, row, plan, item);
    const result = previous ?? await new Writer(fresh).apply(plan, entry, row.id);
    return { status: "succeeded", result };
  } catch (error) {
    if (error instanceof MailboxMovePartial) return { status: "unknown", code: error.code, result: error.result };
    return failedItem(ctx, item, error);
  }
}

function requirePermissionRevision(ctx: Context, plan: Plan, accountId: string) {
  if ((plan.permissionRevision !== undefined || ctx.access.actionRules?.has(accountId))
    && plan.permissionRevision !== ctx.access.permissionRevision) {
    throw new MailcpError("PERMISSION_DENIED", "The client permissions changed. Submit the operation again.");
  }
}

async function activeTarget(ctx: Context, plan: Plan, item: JobItem) {
  return !plan.selectionId || Boolean(await ctx.env.DB.prepare(
    "SELECT 1 FROM selection_members WHERE selection_id=? AND ordinal=? AND status='active' AND current_ref=?",
  ).bind(plan.selectionId, item.ordinal, item.target_ref).first());
}

function failedItem(ctx: Context, item: JobItem, error: unknown): ItemResult {
  const issue = publicError(error, ctx.trace);
  if (issue.code === "RATE_LIMITED" && item.attempts < 3) {
    const delay = Math.max(issue.retry_after ?? 2, 2 ** item.attempts);
    return { status: "pending", code: issue.code, retryAt: Date.now() + Math.min(120, delay) * 1000 + Math.floor(Math.random() * 1000) };
  }
  return { status: issue.code === "UNKNOWN_OUTCOME" || issue.code === "PARTIAL_FAILURE" ? "unknown" : "failed", code: issue.code };
}

async function claim(ctx: Context, id: string, ordinals: number[]) {
  const { results } = await ctx.env.DB.prepare(`UPDATE job_items SET status='running',attempts=attempts+1
    WHERE job_id=? AND ordinal IN (SELECT value FROM json_each(?)) AND status='pending'
    AND EXISTS(SELECT 1 FROM jobs j JOIN grants g ON g.id=j.grant_id JOIN users u ON u.id=j.user_id
      WHERE j.id=? AND j.state='running' AND j.awaiting_approval=0 AND g.revoked_at IS NULL AND g.version=j.grant_version AND u.status='active') RETURNING *`)
    .bind(id, JSON.stringify(ordinals), id).all<JobItem>();
  return results;
}

async function flagBatch(ctx: Context, row: JobRow, plan: Plan, accountId: string, items: JobItem[], flags: MailFlags) {
  const pending: JobItem[] = [];
  for (const item of items) {
    if (await activeTarget(ctx, plan, item)) pending.push(item);
    else await saveItem(ctx, row, plan, item, { status: "skipped", code: "STALE_REFERENCE" });
  }
  if (!pending.length) return;
  let results: (MutationResult | MailcpError)[];
  try {
    const fresh = await ctx.refresh();
    requirePermissionRevision(fresh, plan, accountId);
    const account = await requireOperation(fresh, accountId, plan.operation, pending[0].input_index);
    if (account.auth_version !== plan.accountVersions[accountId]) throw new MailcpError("PERMISSION_DENIED", "The account authorization changed.");
    if (fresh.folderRules(account, "state").length) {
      for (const item of pending) await saveItem(ctx, row, plan, item, await applyItem(ctx, row, plan, item));
      return;
    }
    await fresh.accounts.limit(`write:${row.user_id}:${accountId}`, 90);
    if (await ctx.env.DB.prepare("SELECT state FROM jobs WHERE id=?").bind(row.id).first("state") !== "running") {
      for (const item of pending) await saveItem(ctx, row, plan, item, { status: "skipped" });
      return;
    }
    const refs = pending.map(item => fresh.parse(item.target_ref!, "message", accountId));
    results = await fresh.mail(account, adapter => adapter.setFlags(refs, flags), true);
  } catch (error) {
    for (const item of pending) await saveItem(ctx, row, plan, item, failedItem(ctx, item, error));
    return;
  }
  for (let index = 0; index < pending.length; index++) {
    const item = pending[index];
    const result = results[index] ?? new MailcpError("UNKNOWN_OUTCOME", "The provider omitted the batch result.");
    await saveItem(ctx, row, plan, item, result instanceof MailcpError ? failedItem(ctx, item, result) : { status: "succeeded", result });
  }
}

type Counts = { pending: number; running: number; succeeded: number; failed: number; skipped: number; unknown: number; retryable: number; due: number | null };

async function count(db: D1Database, id: string) {
  return (await db.prepare(`SELECT COALESCE(SUM(status='pending'),0) AS pending, COALESCE(SUM(status='running'),0) AS running,
    COALESCE(SUM(status='succeeded'),0) AS succeeded, COALESCE(SUM(status='failed'),0) AS failed,
    COALESCE(SUM(status='skipped'),0) AS skipped, COALESCE(SUM(status='unknown'),0) AS unknown,
    COALESCE(SUM(status='failed' AND error_code IN ('RATE_LIMITED','UPSTREAM_UNAVAILABLE')),0) AS retryable,
    MIN(CASE WHEN status='pending' THEN COALESCE(next_retry_at,0) END) AS due
    FROM job_items WHERE job_id=?`).bind(id).first<Counts>())!;
}

export async function terminal(env: ResourceEnv, row: JobRow, outcome: "cancelled" | "failed", issue?: string) {
  const db = env.DB;
  const now = Date.now();
  await db.batch([
    db.prepare(`UPDATE job_items SET status='unknown',error_code='UNKNOWN_OUTCOME' WHERE job_id=? AND status='running'`).bind(row.id),
    db.prepare("UPDATE job_items SET status='skipped',error_code=? WHERE job_id=? AND status='pending'").bind(issue ?? null, row.id),
    db.prepare(`UPDATE selections SET status='failed' WHERE id=? AND status='building'`).bind(row.selection_id),
    db.prepare(`UPDATE jobs SET state=?,phase='finished',sealed=NULL,updated_at=?,result_json=?,
      skipped=(SELECT COUNT(*) FROM job_items WHERE job_id=? AND status='skipped'),
      unknown=(SELECT COUNT(*) FROM job_items WHERE job_id=? AND status='unknown')
      WHERE id=? AND state IN ('queued','running','cancel_requested')`).bind(outcome, now,
      issue ? JSON.stringify({ status: outcome, error_code: issue }) : null, row.id, row.id, row.id),
  ]);
}

export async function runItems(ctx: Context, row: JobRow, plan: Plan, limit = 10): Promise<{ done: boolean; wait?: number }> {
  const db = ctx.env.DB;
  const now = Date.now();
  await db.prepare(`UPDATE jobs SET state='running',updated_at=? WHERE id=? AND state='queued' AND awaiting_approval=0`).bind(now, row.id).run();
  const current = await db.prepare("SELECT state FROM jobs WHERE id=?").bind(row.id).first<string>("state");
  if (current === "cancel_requested") {
    await terminal(ctx.env, row, "cancelled");
    return { done: true };
  }
  if (current !== "running") return { done: true };
  // A restarted step cannot establish whether an interrupted provider write reached its server.
  await db.prepare(`UPDATE job_items SET status='unknown',error_code='UNKNOWN_OUTCOME' WHERE job_id=? AND status='running'`).bind(row.id).run();
  const items = await db.prepare(`SELECT ordinal,account_id FROM job_items WHERE job_id=? AND status='pending'
    AND (next_retry_at IS NULL OR next_retry_at<=?) ORDER BY ordinal LIMIT ?`).bind(row.id, now, limit)
    .all<{ ordinal: number; account_id: string }>();
  const operation = plan.operation;
  const flags = operation.tool === "message_update" && !operation.args.labels && !operation.args.categories && !operation.args.content ? operation.args.set : undefined;
  const groups = new Map<string, number[]>();
  for (const candidate of items.results) {
    const key = ctx.workflow && flags ? candidate.account_id : String(candidate.ordinal);
    const group = groups.get(key) ?? [];
    group.push(candidate.ordinal);
    groups.set(key, group);
  }
  for (const ordinals of groups.values()) {
    const claimed = await claim(ctx, row.id, ordinals);
    if (!claimed.length) break;
    if (flags && claimed.length > 1) await flagBatch(ctx, row, plan, claimed[0].account_id, claimed, flags);
    else {
      const item = claimed[0];
      await saveItem(ctx, row, plan, item, await applyItem(ctx, row, plan, item));
    }
  }
  const state = await db.prepare("SELECT state FROM jobs WHERE id=?").bind(row.id).first<string>("state");
  if (state === "cancel_requested") {
    await terminal(ctx.env, row, "cancelled");
    return { done: true };
  }
  const totals = await count(db, row.id);
  const done = totals.pending + totals.running === 0;
  const status = !done ? "running" : totals.failed + totals.unknown > 0
    ? totals.succeeded + totals.skipped > 0 ? "partial_failed" : "failed" : "completed";
  const result = await db.prepare(`UPDATE jobs SET state=?,phase=?,succeeded=?,failed=?,skipped=?,unknown=?,updated_at=?,
    sealed=CASE WHEN ? THEN NULL ELSE sealed END WHERE id=? AND state='running'`)
    .bind(status, done ? "finished" : "executing", totals.succeeded, totals.failed, totals.skipped, totals.unknown,
      Date.now(), Number(done && totals.retryable === 0), row.id).run();
  if (done && result.meta.changes) {
    await new Accounts(ctx.env).audit(row.user_id, row.grant_id, row.action, row.total, status, ctx.trace).catch(() => {});
  }
  return { done, wait: !done && totals.due && totals.due > Date.now() ? totals.due - Date.now() : undefined };
}
