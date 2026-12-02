import type { ResourceEnv } from "../env.ts";
import { Context } from "../services/context.ts";
import { expireApprovals, identity, JobStore, jobRetention, jobScopes, type JobRow } from "../storage/jobs.ts";
import { cleanDownloads } from "../storage/resources.ts";
import { terminal } from "./items.ts";
import { MailcpError } from "../domain/errors.ts";

export async function maintain(env: ResourceEnv) {
  const db = env.DB;
  const now = Date.now();
  await expireApprovals(db, now);
  const expired = [
    db.prepare("DELETE FROM sessions WHERE expires_at<=?").bind(now),
    db.prepare("DELETE FROM browser_flows WHERE expires_at<=?").bind(now),
    db.prepare("DELETE FROM grants WHERE oauth_grant_ref IS NULL AND created_at<=?").bind(now - 15 * 60_000),
    db.prepare("DELETE FROM idempotency WHERE expires_at<=?").bind(now),
    db.prepare("DELETE FROM confirmations WHERE expires_at<=?").bind(now),
    db.prepare("DELETE FROM rate_windows WHERE window<?").bind(now - 3_600_000),
    db.prepare("DELETE FROM audit_events WHERE timestamp<?").bind(now - 90 * 86_400_000),
    db.prepare(`DELETE FROM selections WHERE expires_at<=? AND NOT EXISTS (SELECT 1 FROM jobs
      WHERE selection_id=selections.id AND state IN ('queued','running','cancel_requested'))`).bind(now),
    db.prepare(`UPDATE jobs SET sealed=NULL WHERE updated_at<? AND sealed IS NOT NULL AND state IN ('partial_failed','failed')`).bind(now - 86_400_000),
    db.prepare(`DELETE FROM jobs WHERE updated_at<? AND state NOT IN ('queued','running','cancel_requested')`).bind(now - jobRetention),
  ];
  await db.batch(expired);
  const stalled = await db.prepare(`SELECT * FROM jobs WHERE awaiting_approval=0 AND state IN ('queued','running','cancel_requested')
    AND updated_at<? ORDER BY updated_at LIMIT 30`).bind(now - 300_000).all<JobRow>();
  for (const row of stalled.results) {
    if (row.state === "cancel_requested") {
      if (!row.workflow_id || now - row.updated_at > 30 * 60_000) await terminal(env, row, "cancelled");
      continue;
    }
    try {
      const ctx = await Context.job(env, identity(row), jobScopes(row));
      const store = new JobStore(ctx);
      if (!row.workflow_id) {
        await store.schedule(row);
      } else {
        const status = await (await env.JOBS.get(row.workflow_id)).status().catch(() => null);
        if (!status || ["errored", "terminated", "complete", "unknown"].includes(status.status)) await store.schedule(row, true);
      }
    } catch (error) {
      if (error instanceof MailcpError && error.code === "PERMISSION_DENIED") await terminal(env, row, "failed", error.code);
    }
  }
  if (env.TEMP) await cleanDownloads(db, env.TEMP, now);
}
