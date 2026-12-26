import type { ResourceEnv } from "../env.ts";
import { Context } from "../services/context.ts";
import { activeMoveReservation } from "../services/mailbox-move.ts";
import { expireApprovals, identity, inspectInstance, JobStore, jobRetention, jobScopes, terminal, type RecoverableJob } from "../storage/jobs.ts";
import { cleanDownloads, downloadCleanupQueries, jobRetryLifetime } from "../storage/resources.ts";
import { SearchBudget } from "../storage/search-budget.ts";
import { rememberLegacyResults } from "../storage/selections.ts";
import { expiredImapTagCatalogs } from "../storage/imap-tags.ts";
import { MailcpError } from "../domain/errors.ts";

const recoveryBatch = 30;

export async function maintain(bindings: ResourceEnv) {
  const budget = new SearchBudget(bindings.DB, 50);
  const db = budget.db;
  const env = { ...bindings, DB: db };
  const now = Date.now();
  await expireApprovals(env, now);
  const expiredSelections = `SELECT id FROM selections WHERE expires_at<=? AND NOT EXISTS (SELECT 1 FROM jobs
    WHERE selection_id=selections.id AND state IN ('queued','running','cancel_requested'))`;
  const expired = [
    db.prepare("DELETE FROM sessions WHERE expires_at<=?").bind(now),
    db.prepare("DELETE FROM browser_flows WHERE expires_at<=?").bind(now),
    db.prepare(`DELETE FROM mail_page_history WHERE expires_at<=? AND NOT EXISTS (
      SELECT 1 FROM mail_page_history child WHERE child.parent=mail_page_history.id
    )`).bind(now),
    ...expiredImapTagCatalogs(db, now),
    db.prepare("DELETE FROM grants WHERE oauth_grant_ref IS NULL AND created_at<=?").bind(now - 15 * 60_000),
    db.prepare(`DELETE FROM idempotency WHERE expires_at<=? AND NOT (${activeMoveReservation})`).bind(now),
    db.prepare("DELETE FROM rate_windows WHERE window<?").bind(now - 3_600_000),
    db.prepare("DELETE FROM audit_events WHERE timestamp<?").bind(now - 90 * 86_400_000),
    db.prepare(rememberLegacyResults(expiredSelections)).bind(now),
    db.prepare(`DELETE FROM selections WHERE id IN (${expiredSelections})`).bind(now),
    db.prepare(`UPDATE jobs SET sealed=NULL WHERE updated_at<=? AND sealed IS NOT NULL AND state IN ('partial_failed','failed')`).bind(now - jobRetryLifetime),
    db.prepare(`DELETE FROM jobs WHERE updated_at<? AND state NOT IN ('queued','running','cancel_requested')`).bind(now - jobRetention),
  ];
  await db.batch(expired);
  const cursor = await db.prepare("SELECT after_updated_at,after_job_id FROM job_recovery_cursor WHERE id=1")
    .first<{ after_updated_at: number; after_job_id: string }>();
  const { results } = await db.prepare(`SELECT id,user_id,grant_id,grant_version,selection_id,state,workflow_id,
    updated_at,awaiting_approval,oauth_scopes,result_scope FROM jobs
    WHERE awaiting_approval=0 AND state IN ('queued','running','cancel_requested')
    AND updated_at<? AND (updated_at,id)>(?,?) ORDER BY updated_at,id LIMIT ?`)
    .bind(now - 300_000, cursor?.after_updated_at ?? 0, cursor?.after_job_id ?? "", recoveryBatch + 1).all<RecoverableJob>();
  const reserve = 1 + (env.TEMP ? downloadCleanupQueries : 0);
  let processed = 0;
  for (const row of results) {
    // Grant, claim, cancellation check and terminal batch. Live instances need none of these.
    if (processed === recoveryBatch || !budget.hasD1(reserve + 4)) break;
    processed++;
    if (row.state === "cancel_requested") {
      if (!row.workflow_id || now - row.updated_at > 30 * 60_000) {
        await terminal(env, row, "cancelled");
      } else {
        const status = await inspectInstance(env, row.workflow_id);
        if (status === "missing" || status === "ended") await terminal(env, row, "cancelled");
      }
      continue;
    }
    try {
      const current = row.workflow_id ? await inspectInstance(env, row.workflow_id) : "missing";
      if (current === "live" || current === "unavailable") continue;
      const ctx = await Context.job(env, identity(row), jobScopes(row));
      await new JobStore(ctx).schedule(row, current === "ended");
    } catch (error) {
      if (error instanceof MailcpError && error.code === "PERMISSION_DENIED") await terminal(env, row, "failed", error.code);
    }
  }
  const last = results[processed - 1];
  if (last && results.length > processed) {
    await db.prepare(`INSERT INTO job_recovery_cursor (id,after_updated_at,after_job_id) VALUES (1,?,?)
      ON CONFLICT(id) DO UPDATE SET after_updated_at=excluded.after_updated_at,after_job_id=excluded.after_job_id`)
      .bind(last.updated_at, last.id).run();
  } else if (cursor) {
    await db.prepare("DELETE FROM job_recovery_cursor WHERE id=1").run();
  }
  if (env.TEMP) await cleanDownloads(db, env.TEMP, now);
}
