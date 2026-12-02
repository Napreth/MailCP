import { MailcpError, missing } from "../domain/errors.ts";
import { confirmableReads, type BatchOptions, type Input, type ReadRequest } from "../domain/input.ts";
import type { Job, JobPhase, JobState } from "../domain/model.ts";
import type { MutationResult } from "../domain/provider.ts";
import { connectScope, type GrantIdentity, type Scope } from "../domain/scopes.ts";
import { adminOrigin } from "../env.ts";
import type { Context } from "../services/context.ts";
import { mutating, type Operation, type Plan, type Target } from "../services/write.ts";
import type { QuerySelector, Selection } from "./selections.ts";

export const activeJob = ["queued", "running", "cancel_requested"] as const;
export function isActive(state: JobState) { return (activeJob as readonly string[]).includes(state); }
export const jobRetention = 30 * 86_400_000;
const approvalLifetime = 7 * 86_400_000;
const approvalDeadline = `COALESCE(approval_expires_at,updated_at+${approvalLifetime})`;
const jobActions = [...confirmableReads, ...mutating] as const;
const jobActionParameters = jobActions.map(() => "?").join(", ");
export function supportedJob(action: string) { return (jobActions as readonly string[]).includes(action); }
export interface BuildPayload {
  kind: "build";
  selector: QuerySelector;
  scope: Scope;
  accountVersions: Record<string, number>;
  moveDestination?: Plan["moveDestination"];
  operation?: Operation;
  options?: BatchOptions;
}
export type JobPayload = BuildPayload | { kind: "write"; plan: Plan }
  | { kind: "read"; submission: ReadSubmission };

export interface JobRow {
  id: string;
  user_id: string;
  grant_id: string;
  grant_version: number;
  selection_id: string | null;
  action: string;
  sealed: string | null;
  state: Exclude<JobState, "awaiting_approval">;
  phase: JobPhase;
  total: number | null;
  succeeded: number;
  failed: number;
  skipped: number;
  unknown: number;
  workflow_id: string | null;
  result_json: string | null;
  created_at: number;
  updated_at: number;
  awaiting_approval: number;
  approval_review: string | null;
  approved_result: string | null;
  approval_expires_at: number | null;
  oauth_scopes: string | null;
  result_scope: string | null;
}

export interface JobItem {
  job_id: string;
  ordinal: number;
  account_id: string;
  input_index: number;
  target_ref: string | null;
  status: "pending" | "running" | "succeeded" | "failed" | "skipped" | "unknown";
  attempts: number;
  error_code: string | null;
  resulting_ref: string | null;
  result_json: string | null;
  next_retry_at: number | null;
}

export interface ReadSubmission { read: ReadRequest; accountVersions: Record<string, number>; permissionRevision: number; requestedAt?: number }
export type ApprovalReview = { preview: unknown } & ({ read: ReadRequest } | { operation: Operation } | { query: QuerySelector });

interface ResultScope {
  accountVersions: Record<string, number>;
  permissionRevision: number;
  selection: boolean;
  filteredByReadPolicy?: boolean;
}
interface Idempotency { request_hash: string; result_ref: string }
interface Reservation { key: string; hash: string }
interface NewJob {
  action: string;
  payload: JobPayload;
  targets?: Target[];
  selection?: Selection;
  readSelection?: Selection;
  review?: object;
  reservation?: Reservation;
}

export function identity(row: JobRow): GrantIdentity {
  return { userId: row.user_id, grantId: row.grant_id, version: row.grant_version };
}
export function jobScopes(row: JobRow): string[] {
  let scopes: unknown;
  try { scopes = row.oauth_scopes && JSON.parse(row.oauth_scopes); } catch { /* reject invalid stored scopes */ }
  if (!Array.isArray(scopes) || !scopes.includes(connectScope) || scopes.some(scope => typeof scope !== "string")) {
    throw new MailcpError("PERMISSION_DENIED", "The authorization for this job is unavailable. Submit a new request.");
  }
  return scopes;
}
export async function expireApprovals(db: D1Database, now: number, id?: string) {
  await db.prepare(`UPDATE jobs SET awaiting_approval=0,state='cancelled',phase='finished',sealed=NULL,
    approval_review='expired',result_json=NULL,updated_at=? WHERE awaiting_approval=1 AND state='queued'
    AND ${approvalDeadline}<=? ${id ? "AND id=?" : ""}`).bind(now, now, ...(id ? [id] : [])).run();
}
function jobModel(row: JobRow, details: boolean): Job {
  return {
    id: row.id, operation: row.action, state: row.awaiting_approval ? "awaiting_approval" : row.state, phase: row.phase,
    total: details ? row.total ?? undefined : undefined,
    succeeded: details ? row.succeeded : undefined, failed: details ? row.failed : undefined,
    skipped: details ? row.skipped : undefined, unknown: details ? row.unknown : undefined,
    created_at: new Date(row.created_at).toISOString(), updated_at: new Date(row.updated_at).toISOString(),
  };
}

export class JobStore {
  readonly ctx: Context;
  readonly db: D1Database;

  constructor(context: Context) {
    this.ctx = context;
    this.db = context.env.DB;
  }

  async get(id: string, checkAccounts = true) {
    const { userId, grantId, version } = this.ctx.access;
    const lookup = this.db.prepare(`SELECT * FROM jobs j WHERE id=? AND user_id=? AND grant_id=? AND grant_version=?
      AND NOT EXISTS (SELECT 1 FROM selections s WHERE s.id=j.selection_id AND s.resource_type<>'message')`)
      .bind(id, userId, grantId, version);
    let row = await lookup.first<JobRow>();
    if (!row || !supportedJob(row.action)) missing("The job is unavailable.");
    const now = Date.now();
    if (row.awaiting_approval && (row.approval_expires_at ?? row.updated_at + approvalLifetime) <= now) {
      await expireApprovals(this.db, now, id);
      row = await lookup.first<JobRow>();
      if (!row) missing("The job is unavailable.");
    }
    if (checkAccounts) {
      const ids = await this.db.prepare(`SELECT DISTINCT account_id FROM job_items WHERE job_id=? UNION
        SELECT account_id FROM selection_accounts WHERE selection_id=?`).bind(row.id, row.selection_id).all<{ account_id: string }>();
      if (ids.results.some(item => !this.ctx.access.scopes.has(item.account_id))) missing("The job is unavailable.");
    }
    return row;
  }

  async payload(row: JobRow) {
    if (!row.sealed) missing("The job payload has expired.");
    return this.ctx.accounts.vault.open<JobPayload>(row.sealed, "job", row.user_id, row.grant_id, row.id);
  }

  async canReadReference(value: string) {
    const ctx = this.ctx;
    for (const kind of ["folder", "tag"] as const) {
      try { return ctx.access.scopes.get(ctx.refs.parse(value, kind).account)?.has("folder.read") === true; }
      catch { /* try the next reference kind */ }
    }
    return ctx.canReadMessage(value);
  }

  private async canViewDetails(row: JobRow) {
    if (!row.result_scope || row.approval_review === "denied" || row.approval_review === "expired") return false;
    const scope = JSON.parse(row.result_scope) as ResultScope;
    if (!scope.selection) return true;
    if (row.awaiting_approval || row.state === "cancelled" || scope.permissionRevision !== this.ctx.access.permissionRevision) return false;
    try {
      for (const [id, version] of Object.entries(scope.accountVersions)) {
        const account = await this.ctx.readAccount(id);
        if (account.auth_version !== version || !scope.filteredByReadPolicy && this.ctx.folderRules(account, "read").length) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async model(row: JobRow) {
    return jobModel(row, await this.canViewDetails(row));
  }

  async list(input: Input<"job_list">) {
    const ctx = this.ctx;
    const { userId, grantId, version } = ctx.access;
    const limit = input.limit ?? 20;
    const binding = ctx.binding("job_list", [input.status, limit, [...ctx.access.scopes.keys()]]);
    const position = ctx.refs.position(input.cursor, binding, { time: Number.MAX_SAFE_INTEGER, id: "" });
    await expireApprovals(this.db, Date.now());
    const { results } = await this.db.prepare(`SELECT * FROM jobs j WHERE j.user_id=? AND j.grant_id=? AND j.grant_version=?
      AND j.action IN (${jobActionParameters})
      AND NOT EXISTS (SELECT 1 FROM selections s WHERE s.id=j.selection_id AND s.resource_type<>'message')
      AND (? IS NULL OR CASE WHEN j.awaiting_approval=1 THEN 'awaiting_approval' ELSE j.state END=?)
      AND (j.created_at<? OR (j.created_at=? AND j.id>?))
      AND NOT EXISTS (SELECT 1 FROM job_items i WHERE i.job_id=j.id
        AND NOT EXISTS (SELECT 1 FROM grant_accounts p WHERE p.grant_id=j.grant_id AND p.account_id=i.account_id))
      AND NOT EXISTS (SELECT 1 FROM selection_accounts s WHERE s.selection_id=j.selection_id
        AND NOT EXISTS (SELECT 1 FROM grant_accounts p WHERE p.grant_id=j.grant_id AND p.account_id=s.account_id))
      ORDER BY j.created_at DESC,j.id LIMIT ?`).bind(userId, grantId, version, ...jobActions, input.status ?? null, input.status ?? null,
      position.time, position.time, position.id, limit + 1).all<JobRow>();
    const rows = results.slice(0, limit);
    const last = rows.at(-1);
    return { items: await Promise.all(rows.map(row => this.model(row))), has_more: results.length > limit,
      next_cursor: last && results.length > limit ? ctx.refs.cursor(binding, { time: last.created_at, id: last.id }) : undefined };
  }

  async inspect(id: string, cursor?: string, limit = 20, known?: JobRow) {
    const row = known ?? await this.get(id);
    const details = await this.canViewDetails(row);
    const model = jobModel(row, details);
    if (!details) {
      return { ...model, items: [], has_more: false, next_cursor: undefined, selection_id: undefined, result: undefined };
    }
    const ctx = this.ctx;
    const binding = ctx.binding("job_get", [id, limit, [...ctx.access.scopes.keys()]]);
    const offset = ctx.refs.position(cursor, binding, -1);
    const result = await this.db.prepare("SELECT * FROM job_items WHERE job_id=? AND ordinal>? ORDER BY ordinal LIMIT ?")
      .bind(id, offset, limit + 1).all<JobItem>();
    const items = result.results.slice(0, limit);
    const last = items.at(-1);
    const saved = row.result_json && row.phase === "finished" ? JSON.parse(row.result_json) as Record<string, unknown> : undefined;
    const preview = saved?.preview as { sample?: string[] } | undefined;
    if (preview?.sample) {
      const readable = await Promise.all(preview.sample.map(ref => this.canReadReference(ref)));
      preview.sample = preview.sample.filter((_, index) => readable[index]);
    }
    return { ...model, selection_id: row.selection_id ?? undefined,
      result: saved,
      items: await Promise.all(items.map(async item => {
        const result = item.result_json ? JSON.parse(item.result_json) as MutationResult : undefined;
        const destination = result?.destination_account_id;
        const targetRef = item.target_ref && await this.canReadReference(item.target_ref) ? item.target_ref : undefined;
        const resultRef = item.resulting_ref && await this.canReadReference(item.resulting_ref) ? item.resulting_ref : undefined;
        const previous = result?.previous_id && (result.previous_id === targetRef
          || result.previous_id !== item.target_ref && await this.canReadReference(result.previous_id)) ? result.previous_id : undefined;
        const visible = (!item.target_ref || targetRef) && (!item.resulting_ref || resultRef)
          && (!destination || ctx.access.scopes.get(destination)?.has("mail.read"));
        return {
          ordinal: item.ordinal, target_ref: targetRef, status: item.status, attempts: item.attempts,
          error_code: item.error_code ?? undefined, resulting_ref: resultRef,
          result: result && { accepted: result.accepted, resulting_ref: result.resulting_ref, id: resultRef, previous_id: previous,
            destination_account_id: destination && ctx.access.scopes.get(destination)?.has("account.read") ? destination : undefined,
            warnings: visible ? result.warnings : undefined },
        };
      })), has_more: result.results.length > limit,
      next_cursor: last && result.results.length > limit ? ctx.refs.cursor(binding, last.ordinal) : undefined };
  }

  async find(key: Reservation | undefined) {
    if (!key) return undefined;
    const idempotency = await this.db.prepare("SELECT request_hash,result_ref FROM idempotency WHERE user_id=? AND key=? AND expires_at>?")
      .bind(this.ctx.access.userId, key.key, Date.now()).first<Idempotency>();
    if (!idempotency) return undefined;
    if (idempotency.request_hash !== key.hash) throw new MailcpError("IDEMPOTENCY_CONFLICT", "The idempotency key belongs to a different request.");
    return idempotency.result_ref;
  }

  private fromSelection(job: string, selection: string) {
    return this.db.prepare(`INSERT OR IGNORE INTO job_items(job_id,ordinal,account_id,target_ref,status)
      SELECT ?,ordinal,account_id,current_ref,CASE WHEN status='stale' OR current_ref IS NULL THEN 'skipped' ELSE 'pending' END
      FROM selection_members WHERE selection_id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=?)`).bind(job, selection, job);
  }

  async create(input: NewJob) {
    const previous = await this.find(input.reservation);
    if (previous) return { row: await this.get(previous), created: false };
    const { userId, grantId, version, tokenScopes } = this.ctx.access;
    if (!tokenScopes?.includes(connectScope)) throw new MailcpError("PERMISSION_DENIED", "The token does not authorize this job.");
    const db = this.db;
    const job = crypto.randomUUID();
    const sealed = await this.ctx.accounts.vault.seal(input.payload, "job", userId, grantId, job);
    const now = Date.now();
    const build = input.payload.kind === "build";
    const selection = input.selection;
    const dependency = selection ?? input.readSelection;
    const accountVersions = input.payload.kind === "write" ? input.payload.plan.accountVersions
      : input.payload.kind === "read" ? input.payload.submission.accountVersions : input.payload.accountVersions;
    const scope: ResultScope = { accountVersions,
      permissionRevision: this.ctx.access.permissionRevision ?? 1, selection: Boolean(selection),
      filteredByReadPolicy: selection?.read_filtered === 1 };
    const review = input.review ? await this.sealReview(job, input.review) : null;
    const deadline = review ? now + approvalLifetime : null;
    const reservation = input.reservation;
    const statements = [
      db.prepare(`INSERT INTO jobs (id,user_id,grant_id,grant_version,selection_id,action,sealed,state,phase,total,created_at,updated_at,
         awaiting_approval,approval_review,approval_expires_at,oauth_scopes,result_scope)
         SELECT ?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?
        WHERE EXISTS (SELECT 1 FROM grants WHERE id=? AND user_id=? AND version=? AND permission_revision=? AND revoked_at IS NULL)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM selections WHERE id=? AND revision=? AND expires_at>?))
        AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM jobs WHERE selection_id=? AND state IN ('queued','running','cancel_requested')))
        AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM idempotency WHERE user_id=? AND key=? AND expires_at>?))`)
        .bind(job, userId, grantId, version, selection?.id ?? null, input.action, sealed, build ? "selecting" : "executing", build ? null : selection?.member_count ?? input.targets?.length ?? 0, now, now,
           review ? 1 : 0, review, deadline, JSON.stringify(tokenScopes), JSON.stringify(scope),
          grantId, userId, version, this.ctx.access.permissionRevision ?? 1, dependency?.id ?? null, dependency?.id ?? null, dependency?.revision ?? 0, now,
          selection?.id ?? null, selection?.id ?? null,
          reservation?.key ?? null, userId, reservation?.key ?? null, now),
    ];
    if (reservation) statements.push(db.prepare(`INSERT INTO idempotency(user_id,key,request_hash,result_ref,expires_at)
      SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM jobs WHERE id=?)
      ON CONFLICT(user_id,key) DO UPDATE SET request_hash=excluded.request_hash,result_ref=excluded.result_ref,expires_at=excluded.expires_at
      WHERE idempotency.expires_at<=?`).bind(userId, reservation.key, reservation.hash, job, now + jobRetention, job, now));
    if (selection && !build) {
      statements.push(this.fromSelection(job, selection.id));
    } else if (input.targets?.length) {
      statements.push(db.prepare(`INSERT INTO job_items(job_id,ordinal,account_id,input_index,target_ref,status)
        SELECT ?, json_extract(value,'$.ordinal'), json_extract(value,'$.accountId'), json_extract(value,'$.index'),
        json_extract(value,'$.ref'), 'pending' FROM json_each(?) WHERE EXISTS (SELECT 1 FROM jobs WHERE id=?)`)
        .bind(job, JSON.stringify(input.targets), job));
    }
    if (dependency) statements.push(db.prepare(`UPDATE selections SET expires_at=MAX(expires_at,?)
       WHERE id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=?)`).bind((deadline ?? now) + 3_600_000, dependency.id, job));
    const result = await db.batch(statements);
    if (result[0].meta.changes) return { row: await this.get(job), created: true };
    const same = await this.find(reservation);
    if (same) return { row: await this.get(same), created: false };
    throw new MailcpError("CONFLICT", "The grant or selection changed while submitting the job.");
  }

  async promote(row: JobRow, selection: Selection, plan: Plan, review?: object) {
    const payload = await this.ctx.accounts.vault.seal({ kind: "write", plan }, "job", row.user_id, row.grant_id, row.id);
    const sealedReview = review ? await this.sealReview(row.id, review) : null;
    const now = Date.now();
    const deadline = review ? now + approvalLifetime : null;
    await this.db.batch([
      this.fromSelection(row.id, selection.id),
      this.db.prepare(`UPDATE jobs SET sealed=?,phase='executing',total=?,result_json=NULL,updated_at=?,
         awaiting_approval=?,approval_review=COALESCE(?,approval_review),approval_expires_at=?,state=?,workflow_id=CASE WHEN ?=1 THEN NULL ELSE workflow_id END
        WHERE id=? AND state='running' AND phase='selecting'`)
         .bind(payload, selection.member_count, now, review ? 1 : 0, sealedReview, deadline, review ? "queued" : "running", review ? 1 : 0, row.id),
      this.db.prepare(`UPDATE selections SET expires_at=MAX(expires_at,?) WHERE id=? AND EXISTS
        (SELECT 1 FROM jobs WHERE id=? AND awaiting_approval=1)`).bind((deadline ?? now) + 3_600_000, selection.id, row.id),
    ]);
  }

  private async sealReview(id: string, review: object) {
    const { userId, grantId } = this.ctx.access;
    return this.ctx.accounts.vault.seal(review, "job-approval", userId, grantId, id);
  }

  async approvalReview(row: JobRow) {
    if (!row.approval_review) missing("The approval is unavailable.");
    const preview = await this.ctx.accounts.vault.open(row.approval_review, "job-approval", row.user_id, row.grant_id, row.id);
    const payload = await this.payload(row);
    if (payload.kind === "read") return { preview, read: payload.submission.read } satisfies ApprovalReview;
    if (payload.kind === "write") return { preview, operation: payload.plan.operation } satisfies ApprovalReview;
    if (payload.operation) return { preview, query: payload.selector } satisfies ApprovalReview;
    missing("The approval is unavailable.");
  }

  approvalLink(id: string) {
    return { url: new URL(`/confirm/${id}`, adminOrigin(this.ctx.env)).href };
  }

  approvalKey(row: JobRow) {
    return this.ctx.refs.hash("job-approval-review", [row.id, row.phase, row.approval_review]);
  }

  async reviewTargets(row: JobRow, requestedPage: number) {
    const size = 10;
    const pages = Math.max(1, Math.ceil((row.total ?? 0) / size));
    const page = Math.min(requestedPage, pages);
    const { results } = await this.db.prepare(`SELECT target_ref FROM job_items WHERE job_id=?
      ORDER BY ordinal LIMIT ? OFFSET ?`).bind(row.id, size, (page - 1) * size).all<Pick<JobItem, "target_ref">>();
    return { page, pages, refs: results.map(item => item.target_ref) };
  }

  async approve(row: JobRow) {
    const now = Date.now();
    const changed = await this.db.prepare(`UPDATE jobs SET awaiting_approval=0,approval_review='approved',updated_at=?
       WHERE id=? AND state='queued' AND phase=? AND approval_review=? AND awaiting_approval=1 AND ${approvalDeadline}>?
      AND EXISTS (SELECT 1 FROM grants WHERE id=? AND version=? AND permission_revision=? AND revoked_at IS NULL)`)
       .bind(now, row.id, row.phase, row.approval_review, now, row.grant_id, row.grant_version, this.ctx.access.permissionRevision ?? 1).run();
    const current = await this.get(row.id);
    if (current.phase === row.phase && current.approval_review === "approved" && !current.workflow_id) await this.schedule(current, true);
    if (!changed.meta.changes && current.awaiting_approval && current.approval_review === row.approval_review) {
      throw new MailcpError("CONFLICT", "The permissions changed. Review the request again.");
    }
    return Boolean(changed.meta.changes);
  }

  async deny(row: JobRow) {
    const now = Date.now();
    await this.db.prepare(`UPDATE jobs SET awaiting_approval=0,state='cancelled',phase='finished',sealed=NULL,
       approval_review=CASE WHEN ${approvalDeadline}<=? THEN 'expired' ELSE 'denied' END,updated_at=?
       WHERE id=? AND state='queued' AND phase=? AND approval_review=? AND awaiting_approval=1`)
      .bind(now, now, row.id, row.phase, row.approval_review).run();
  }

  async schedule(row: JobRow, resume = false) {
    if (!isActive(row.state) || row.awaiting_approval) return;
    const id = resume ? crypto.randomUUID() : row.workflow_id ?? row.id;
    if (!row.workflow_id || resume) {
      const claimed = await this.db.prepare(`UPDATE jobs SET workflow_id=?,updated_at=? WHERE id=? AND workflow_id IS ?
        AND awaiting_approval=0 AND state IN ('queued','running','cancel_requested') RETURNING id`).bind(id, Date.now(), row.id, row.workflow_id).first();
      if (!claimed) return;
    }
    try {
      await this.ctx.env.JOBS.create({ id, params: { jobId: row.id } });
    } catch {
      try { await (await this.ctx.env.JOBS.get(id)).status(); }
      catch {
        await this.db.prepare("UPDATE jobs SET workflow_id=NULL WHERE id=? AND workflow_id=?").bind(row.id, id).run();
        throw new MailcpError("UPSTREAM_UNAVAILABLE", "The job is queued and will be retried by maintenance.");
      }
    }
  }

  async cancel(ids: string[]) {
    const current = [];
    for (const id of new Set(ids)) {
      const job = await this.get(id);
      if (job.awaiting_approval) {
        await this.deny(job);
      } else if (["running", "queued"].includes(job.state)) {
        await this.db.prepare("UPDATE jobs SET state='cancel_requested',updated_at=? WHERE id=? AND state IN ('running','queued')")
          .bind(Date.now(), id).run();
      }
      current.push(await this.model(await this.get(id)));
    }
    return { items: current };
  }
}
