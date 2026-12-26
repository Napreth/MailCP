import { createHash } from "node:crypto";
import { z } from "zod";
import { MailcpError, missing } from "../domain/errors.ts";
import { confirmableReads, type BatchOptions, type Input, type ReadRequest, type Selector } from "../domain/input.ts";
import type { Job, JobPhase, JobState, ProviderKind } from "../domain/model.ts";
import type { Warning } from "../domain/model.ts";
import { imapSearchVersion, type MutationResult } from "../domain/provider.ts";
import { cursorIndex } from "../domain/references.ts";
import { connectScope, type GrantIdentity, type Scope } from "../domain/scopes.ts";
import { adminOrigin, type ResourceEnv } from "../env.ts";
import { responseMetadata, sizedPage } from "../services/budgets.ts";
import type { Context } from "../services/context.ts";
import { hasItemPlan, localMovePreview, mutating, prepareFlags, requirePermissionRevision, requireSendingName, requireSmtpVersion, type Effect, type Operation, type Plan, type Target } from "../services/write.ts";
import { forwardExecutionWindow, jobRetryLifetime } from "./resources.ts";
import { legacyImapSelection, rebuildImapSelection, type QuerySelector, type Selection } from "./selections.ts";

export const activeJob = ["queued", "running", "cancel_requested"] as const;
export function isActive(state: JobState) { return (activeJob as readonly string[]).includes(state); }
export const jobRetention = 30 * 86_400_000;

// A sender can see the outcome without read access to the draft. Never copy
// arbitrary provider text, message IDs or account IDs into this restricted view.
function deliveryWarnings(warnings?: Warning[]) {
  const safe: Warning[] = [];
  for (const { code, message } of warnings ?? []) {
    switch (code) {
      case "PARTIAL_FAILURE":
        safe.push({ code, message: /^SMTP rejected \d+ recipient\(s\)\.$/.test(message)
          ? message : "Some recipients were rejected. Check delivery before retrying." });
        break;
      case "SENT_COPY_UNCONFIRMED":
        safe.push({ code, message: "SMTP accepted the message. MailCP could not confirm a copy in Sent. Do not resend." });
        break;
      case "DRAFT_RETAINED":
        safe.push({ code, message: "The original draft remains in the mailbox." });
        break;
      case "DRAFT_CLEANUP_UNCONFIRMED":
        safe.push({ code, message: "Removal of the original draft could not be confirmed." });
        break;
    }
  }
  return safe.length ? safe : undefined;
}

export const retryableItemErrors = "'RATE_LIMITED','UPSTREAM_UNAVAILABLE'";
const retryableTarget = `i.status='failed' AND i.error_code IN (${retryableItemErrors})
  AND (jobs.selection_id IS NULL OR EXISTS (SELECT 1 FROM selection_members m
    WHERE m.selection_id=jobs.selection_id AND m.ordinal=i.ordinal AND m.status='active' AND m.current_ref=i.target_ref))`;
// Reads retain the selection, but only builders and writers occupy its write slot.
const selectionWriteAvailable = `NOT EXISTS (SELECT 1 FROM jobs busy WHERE busy.selection_id=?
  AND busy.state IN ('queued','running','cancel_requested')
  AND (busy.phase='selecting' OR busy.action NOT IN ('selection_get','selection_create')))`;
const retrySelectionReady = `EXISTS (SELECT 1 FROM selections s WHERE s.id=jobs.selection_id
  AND s.user_id=jobs.user_id AND s.grant_id=jobs.grant_id AND s.grant_version=jobs.grant_version
  AND s.resource_type='message' AND s.status='ready' AND s.expires_at>?)`;
export const itemCounters = ["succeeded", "failed", "skipped", "unknown"] as const;
export const recountItems = itemCounters.map(status =>
  `${status}=(SELECT COUNT(*) FROM job_items WHERE job_id=jobs.id AND status='${status}')`).join(", ");
export const copyRecorded = "json_extract(result_json,'$.destination_account_id') IS NOT NULL";
const approvalLifetime = 7 * 86_400_000;
const approvalDeadline = `CASE WHEN action='message_forward' THEN MIN(approval_expires_at, COALESCE((
  SELECT MIN(retained_until)-${forwardExecutionWindow} FROM attachment_resources WHERE job_id=jobs.id AND purpose='upload'
),approval_expires_at)) ELSE approval_expires_at END`;
const dryRunResult = JSON.stringify({ dry_run: true });
const jobPosition = z.strictObject({ time: cursorIndex, id: z.string().min(1) });
const jobActions = [...confirmableReads, ...mutating] as const;
const jobActionParameters = jobActions.map(() => "?").join(", ");
export function supportedJob(action: string) { return (jobActions as readonly string[]).includes(action); }
export interface BuildPayload {
  kind: "build";
  selector: Exclude<Selector, { type: "ids" }>;
  // Local moves distinguish a sorted mailbox offset from a selection ordinal.
  // Older checkpoints lack the phase and cannot prove source authorization.
  moveProgress?: { after: number; revision: number; phase?: "mailboxes" | "members"; readOnly?: Plan["readOnly"] };
  pendingTrashAccounts?: string[];
  scope: Scope;
  accountVersions: Record<string, number>;
  operation?: Operation;
  options?: BatchOptions;
}
export interface ComposePreview {
  kind: "compose_preview";
  plan: Plan;
  directDirectory?: true;
  dryRun: boolean;
  offset: number;
  effects: Effect[];
}
export type JobPayload = BuildPayload | ComposePreview | { kind: "write"; plan: Plan } | { kind: "folder_copy_preview"; plan: Plan }
  | { kind: "read"; submission: ReadSubmission };

// A queued write may already have expanded a ready selection into job_items.
// Check its source in the existing lookup, including approval and retry reads.
export const jobFields = `j.*, EXISTS(SELECT 1 FROM selections s WHERE s.id=j.selection_id
  AND ${legacyImapSelection}) AS legacy_imap`;

export function requireCurrentSelection(row: JobRow) {
  if (row.legacy_imap) throw new MailcpError("CURSOR_EXPIRED", rebuildImapSelection);
}

export interface JobRow {
  legacy_imap?: number;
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

export interface ReadSubmission {
  read: ReadRequest; accountVersions: Record<string, number>; permissionRevision: number; requestedAt: number; attachmentOffset?: number;
  selectionPage?: { count: number; digest: string; summary: Pick<Selection, "member_count" | "status" | "complete" | "capped"> };
}
export type ApprovalReview = { preview: unknown } & ({ read: ReadRequest } | { operation: Operation } | { query: QuerySelector });

interface ResultScope {
  accountVersions: Record<string, number>;
  permissionRevision: number;
  selection: boolean;
  imapSearch?: number;
  filteredByReadPolicy?: boolean;
  dry_run?: boolean;
}
type JobResultMetadata = Pick<JobRow, "id" | "result_scope">;
type JobSummary = Pick<JobRow, "action" | "state" | "total" | "succeeded" | "failed" | "skipped" | "unknown"
  | "created_at" | "updated_at" | "awaiting_approval" | "approval_review" | "phase"> & JobResultMetadata;
// A page of large drafts can exceed D1's result limit if sealed requests or review bodies are selected.
const summaryColumns = `j.id,j.action,j.state,j.phase,j.total,j.succeeded,j.failed,j.skipped,j.unknown,j.created_at,j.updated_at,
  j.awaiting_approval,CASE WHEN j.approval_review IN ('denied','expired') THEN j.approval_review END AS approval_review,j.result_scope`;
type JobOwner = Pick<JobRow, "workflow_id" | "selection_id"> & JobResultMetadata;
export type RecoverableJob = JobOwner & Pick<JobRow, "user_id" | "grant_id" | "grant_version" | "oauth_scopes"
  | "state" | "awaiting_approval" | "updated_at">;
interface Idempotency { request_hash: string; result_ref: string }
export interface Reservation { key: string; hash: string }
interface NewJob {
  id?: string;
  action: string;
  payload: JobPayload;
  targets?: Target[];
  selection?: Selection;
  readSelection?: Selection;
  review?: object;
  preview?: object;
  dispatch?: boolean;
  reservation?: Reservation;
}

export function identity(row: Pick<JobRow, "user_id" | "grant_id" | "grant_version">): GrantIdentity {
  return { userId: row.user_id, grantId: row.grant_id, version: row.grant_version };
}
export function jobScopes(row: Pick<JobRow, "oauth_scopes">): string[] {
  let scopes: unknown;
  try { scopes = row.oauth_scopes && JSON.parse(row.oauth_scopes); } catch { /* reject invalid stored scopes */ }
  if (!Array.isArray(scopes) || !scopes.includes(connectScope) || scopes.some(scope => typeof scope !== "string")) {
    throw new MailcpError("PERMISSION_DENIED", "The authorization for this job is unavailable. Submit a new request.");
  }
  return scopes;
}
export async function expireApprovals(env: Pick<ResourceEnv, "DB">, now: number,
  target?: string | GrantIdentity) {
  const db = env.DB;
  const scope = typeof target === "string" ? "AND id=?" : target ? "AND user_id=? AND grant_id=? AND grant_version=?" : "";
  const bindings = [now, ...(typeof target === "string" ? [target] : target ? [target.userId, target.grantId, target.version] : [])];
  const expired = `awaiting_approval=1 AND state='queued' AND COALESCE(${approvalDeadline},0)<=? ${scope}`;
  await db.batch([
    closePendingBuilds(db, expired).bind(...bindings),
    db.prepare(`UPDATE jobs SET awaiting_approval=0,state='cancelled',phase='finished',sealed=NULL,
      approval_review='expired',updated_at=?,result_json=NULL WHERE ${expired}`).bind(now, ...bindings),
  ]);
}

// Run in the same batch, before closing the matching approvals. Reading a
// selection holds a reference to it but must never close another job's build.
function closePendingBuilds(db: D1Database, condition: string, prefix = "") {
  return db.prepare(`${prefix} UPDATE selections SET status='failed' WHERE status='building'
    AND id IN (SELECT selection_id FROM jobs WHERE phase='selecting' AND awaiting_approval=1 AND ${condition})`);
}

export async function inspectInstance(env: ResourceEnv, id: string): Promise<"live" | "ended" | "missing" | "unavailable"> {
  try {
    const { status } = await (await env.JOBS.get(id)).status();
    if (status === "unknown") return "unavailable";
    return ["errored", "terminated", "complete"].includes(status) ? "ended" : "live";
  } catch (error) {
    if (error instanceof Error && (error.message === "instance.not_found" || error.message.startsWith("(instance.not_found)")
      || ("code" in error && error.code === "instance.not_found"))) return "missing";
    return "unavailable";
  }
}

function storedResultScope(row: JobResultMetadata): ResultScope | undefined {
  return row.result_scope ? JSON.parse(row.result_scope) as ResultScope : undefined;
}

// Keep the read dependencies of every query source, including zero matches.
// Only versions rechecked for this result may change. Never rebase the selection.
function checkedResultScope(row: JobResultMetadata, plan?: Plan) {
  if (!plan || !(plan.operation.flagPlan?.readOnly || plan.readOnly) || !row.result_scope) return null;
  return JSON.stringify({ ...storedResultScope(row), accountVersions: plan.accountVersions });
}

function guardPreview(plan: Plan) {
  return hasItemPlan(plan.operation) || localMovePreview(plan);
}

function terminalStatements(db: D1Database, row: JobOwner, outcome: "cancelled" | "failed", now: number, issue?: string) {
  const activeOwner = "id=? AND workflow_id IS ? AND awaiting_approval=0 AND state IN ('queued','running','cancel_requested')";
  const owner = [row.id, row.workflow_id] as const;
  const dryRun = storedResultScope(row)?.dry_run === true;
  const itemStatus = dryRun ? "'skipped'" : `CASE WHEN status='running' OR ${copyRecorded} THEN 'unknown' ELSE 'skipped' END`;
  const writeErrors = dryRun ? "" : `WHEN ${copyRecorded} THEN 'PARTIAL_FAILURE' WHEN status='running' THEN 'UNKNOWN_OUTCOME'`;
  const cancelledResult = dryRun ? dryRunResult : null;
  const failureResult = issue ? JSON.stringify({ status: outcome, error_code: issue, dry_run: dryRun || undefined }) : cancelledResult;
  return [
    db.prepare(`UPDATE job_items SET status=${itemStatus},error_code=CASE ${writeErrors}
        WHEN (SELECT state FROM jobs WHERE id=job_items.job_id)='cancel_requested' THEN NULL ELSE ? END,
      next_retry_at=NULL WHERE job_id=? AND status IN ('pending','running')
      AND EXISTS (SELECT 1 FROM jobs WHERE ${activeOwner})`).bind(issue ?? null, row.id, ...owner),
    db.prepare(`UPDATE selections SET status='failed' WHERE id=? AND status='building'
      AND EXISTS (SELECT 1 FROM jobs WHERE ${activeOwner} AND phase='selecting')`).bind(row.selection_id, ...owner),
    db.prepare(`UPDATE jobs SET state=CASE WHEN state='cancel_requested' THEN 'cancelled' ELSE ? END,
      phase='finished',sealed=NULL,updated_at=?,result_json=CASE WHEN state='cancel_requested' THEN ? ELSE ? END,${recountItems}
      WHERE ${activeOwner}`).bind(outcome, now, cancelledResult, failureResult, ...owner),
  ];
}

export async function terminal(env: ResourceEnv, row: JobOwner, outcome: "cancelled" | "failed", issue?: string) {
  await env.DB.batch(terminalStatements(env.DB, row, outcome, Date.now(), issue));
}

async function scheduleJob(env: ResourceEnv, row: RecoverableJob, resume = false, successor?: { id: string; waits: number }) {
  if (!isActive(row.state) || row.awaiting_approval) return;
  const id = successor?.id ?? (resume ? null : row.workflow_id) ?? crypto.randomUUID();
  if (id !== row.workflow_id) {
    const claimed = await env.DB.prepare(`UPDATE jobs SET workflow_id=?,updated_at=? WHERE id=? AND workflow_id IS ?
      AND awaiting_approval=0 AND state IN ('queued','running','cancel_requested') RETURNING id`)
      .bind(id, Date.now(), row.id, row.workflow_id).first();
    if (!claimed) return;
  }
  try {
    await env.JOBS.create({ id, params: { jobId: row.id, consecutiveWaits: successor?.waits ?? 0 } });
  } catch (error) {
    if (error instanceof Error && error.message.includes("(instance.already_exists)")) return;
    const status = await inspectInstance(env, id);
    if (status === "live" || status === "ended") return;
    if (status === "missing") {
      const current = await env.DB.prepare("SELECT * FROM jobs WHERE id=? AND workflow_id=? AND state='cancel_requested'")
        .bind(row.id, id).first<JobRow>();
      if (current) {
        await terminal(env, current, "cancelled");
        return;
      }
    }
    // Creation may have succeeded without a response. Recovery must keep checking the same ID.
    throw new MailcpError("UPSTREAM_UNAVAILABLE", "The workflow could not be scheduled.");
  }
}

export async function continueJob(env: ResourceEnv, jobId: string, predecessor: string, waits: number) {
  const id = `next-${createHash("sha256").update(predecessor).digest("hex")}`;
  const row = await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(jobId).first<JobRow>();
  // Retries use the same successor even if the previous attempt stopped between the claim and creation.
  if (row && (row.workflow_id === predecessor || row.workflow_id === id)) await scheduleJob(env, row, false, { id, waits });
}

export async function retryCandidates(db: D1Database, row: JobRow) {
  if (!row.selection_id && storedResultScope(row)?.selection) return [];
  if (row.selection_id) {
    const selection = await db.prepare(`SELECT ${selectionWriteAvailable} AS available FROM jobs
      WHERE id=? AND selection_id=? AND ${retrySelectionReady}`)
      .bind(row.selection_id, row.id, row.selection_id, Date.now()).first<{ available: number }>();
    if (!selection) return [];
    if (!selection.available) throw new MailcpError("CONFLICT", "Another job is writing to this selection.");
  }
  return (await db.prepare(`SELECT i.ordinal,i.account_id,i.input_index FROM job_items i JOIN jobs ON jobs.id=i.job_id
    WHERE jobs.id=? AND jobs.selection_id IS ? AND ${retryableTarget}`)
    .bind(row.id, row.selection_id).all<{ ordinal: number; account_id: string; input_index: number }>()).results;
}

export async function requeueJobItems(db: D1Database, row: JobRow, scopes: string[], items: { ordinal: number; snapshot?: string }[]) {
  if (!row.selection_id && storedResultScope(row)?.selection) throw new MailcpError("CONFLICT", "The selection is unavailable.");
  const checkedAt = Date.now();
  const now = Math.max(checkedAt, row.updated_at + 1);
  const snapshots = items.flatMap(item => item.snapshot ? [item.snapshot] : []);
  const ordinals = JSON.stringify(items.map(item => item.ordinal));
  // Recheck just the requested targets while claiming the slot. Unrelated moves may change the selection revision.
  const transitions = await db.batch([
    db.prepare(`UPDATE jobs SET state='queued',phase='executing',updated_at=?,
      result_json=CASE WHEN json_type(result_json,'$.preview')='object' THEN result_json END,oauth_scopes=?
      WHERE id=? AND state=? AND phase='finished' AND updated_at=? AND sealed IS NOT NULL AND updated_at>?
      AND selection_id IS ? AND (selection_id IS NULL OR (${retrySelectionReady} AND ${selectionWriteAvailable}))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) candidate WHERE NOT EXISTS (
        SELECT 1 FROM job_items i WHERE i.job_id=jobs.id AND i.ordinal=candidate.value AND ${retryableTarget}
      ))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) snapshot WHERE NOT EXISTS (
        SELECT 1 FROM attachment_resources r WHERE r.id=snapshot.value AND r.job_id=jobs.id
        AND r.purpose='upload' AND r.retained_until>?
      ))`)
      .bind(now, JSON.stringify(scopes), row.id, row.state, row.updated_at, checkedAt - jobRetryLifetime,
        row.selection_id, checkedAt, row.selection_id, ordinals,
        JSON.stringify(snapshots), checkedAt + forwardExecutionWindow),
    db.prepare(`UPDATE job_items SET status='pending',error_code=NULL,next_retry_at=NULL,attempts=0
      WHERE changes()=1 AND job_id=? AND status='failed' AND error_code IN (${retryableItemErrors})
        AND ordinal IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND state='queued' AND updated_at=?)`)
      .bind(row.id, ordinals, row.id, now),
    db.prepare("UPDATE jobs SET failed=MAX(0,failed-changes()) WHERE id=? AND changes()>0").bind(row.id),
  ]);
  if (!transitions[0].meta.changes) throw new MailcpError("CONFLICT", "The job changed. Reload its status.");
}

function jobModel(row: JobSummary, details: boolean, dryRun: boolean): Job {
  return {
    id: row.id, operation: row.action, state: row.awaiting_approval ? "awaiting_approval" : row.state, phase: row.phase,
    dry_run: dryRun || undefined,
    total: details ? row.total ?? undefined : undefined,
    succeeded: details ? row.succeeded : undefined, failed: details ? row.failed : undefined,
    skipped: details ? row.skipped : undefined, unknown: details ? row.unknown : undefined,
    created_at: new Date(row.created_at).toISOString(), updated_at: new Date(row.updated_at).toISOString(),
  };
}

// Seek the next account in job_items_account instead of visiting every item for DISTINCT.
function itemAccounts(jobId: string) {
  return `WITH RECURSIVE item_accounts(account_id) AS (
    SELECT MIN(account_id) FROM job_items WHERE job_id=${jobId}
    UNION ALL
    SELECT (SELECT MIN(account_id) FROM job_items WHERE job_id=${jobId} AND account_id>item_accounts.account_id)
    FROM item_accounts WHERE account_id IS NOT NULL
  )`;
}

function visibleResultScope(row: JobSummary, scope: ResultScope | undefined, permissionRevision: number): ResultScope | undefined {
  if (!scope || row.approval_review === "denied" || row.approval_review === "expired") return;
  if (!scope.selection) return scope;
  if (row.awaiting_approval || scope.permissionRevision !== permissionRevision) return;
  if (row.state === "cancelled" && row.succeeded + row.failed + row.unknown === 0) return;
  return scope;
}

const selectingOwner = "id=? AND workflow_id IS ? AND state='running' AND phase='selecting'";
const readyRevision = "status='ready' AND revision=?";
const reviewedSelection = `selection_id=? AND EXISTS (SELECT 1 FROM selections WHERE id=jobs.selection_id AND ${readyRevision})`;

export class JobStore {
  readonly ctx: Context;
  readonly db: D1Database;

  constructor(context: Context) {
    this.ctx = context;
    this.db = context.env.DB;
  }

  // Reuse the grant revision and the exact mailbox dependencies of this plan.
  // Match them inside the final INSERT/UPDATE, once per batch, not per message.
  private grantCheck(plan?: Plan) {
    const { grantId, userId, version, permissionRevision } = this.ctx.access;
    const checked = plan && guardPreview(plan);
    const destination = plan?.moveDestination;
    const versions = checked && destination
      ? { ...plan.accountVersions, [destination.accountId]: destination.authVersion } : plan?.accountVersions;
    const accounts = checked ? ` AND NOT EXISTS (
      SELECT 1 FROM json_each(?) expected LEFT JOIN accounts a
        ON a.id=expected.key AND a.user_id=g.user_id AND a.status='active' AND a.auth_version=expected.value
      WHERE a.id IS NULL)` : "";
    return {
      sql: `EXISTS (SELECT 1 FROM grants g WHERE g.id=? AND g.user_id=? AND g.version=? AND g.permission_revision=?
        AND g.revoked_at IS NULL${accounts})`,
      args: [grantId, userId, version, checked ? plan.permissionRevision : permissionRevision,
        ...(checked ? [JSON.stringify(versions)] : [])],
    };
  }

  private previewCheck(plan?: Plan) {
    return plan && guardPreview(plan) ? this.grantCheck(plan) : { sql: "1", args: [] };
  }

  async requirePlanPreview(plan?: Plan, selection?: Selection) {
    if (!plan || !guardPreview(plan)) return;
    const check = this.grantCheck(plan);
    const current = selection ? `EXISTS (SELECT 1 FROM selections WHERE id=? AND ${readyRevision})` : "1";
    const result = await this.db.prepare(`SELECT ${check.sql} AS authorized, ${current} AS current`)
      .bind(...check.args, ...(selection ? [selection.id, selection.revision] : [])).first<{ authorized: number; current: number }>();
    if (!result?.authorized) throw new MailcpError("PERMISSION_DENIED", "Permissions changed during preview. Submit the operation again.");
    if (!result.current) throw new MailcpError("CONFLICT", "The selection changed during preparation. Submit the operation again.");
  }

  async get(id: string, checkAccounts = true) {
    const { userId, grantId, version } = this.ctx.access;
    const lookup = this.db.prepare(`SELECT ${jobFields} FROM jobs j WHERE id=? AND user_id=? AND grant_id=? AND grant_version=?
      AND NOT EXISTS (SELECT 1 FROM selections s WHERE s.id=j.selection_id AND s.resource_type<>'message')`)
      .bind(id, userId, grantId, version);
    let row = await lookup.first<JobRow>();
    if (!row || !supportedJob(row.action)) missing("The job is unavailable.");
    const now = Date.now();
    const expirationCheckAt = row.action === "message_forward" ? now + forwardExecutionWindow : now;
    if (row.awaiting_approval && (row.approval_expires_at === null || row.approval_expires_at <= expirationCheckAt)) {
      await expireApprovals(this.ctx.env, now, id);
      row = await lookup.first<JobRow>();
      if (!row) missing("The job is unavailable.");
    }
    if (checkAccounts) {
      const ids = await this.db.prepare(`${itemAccounts("?1")}
        SELECT account_id FROM item_accounts WHERE account_id IS NOT NULL UNION
        SELECT account_id FROM selection_accounts WHERE selection_id=?2`).bind(row.id, row.selection_id).all<{ account_id: string }>();
      if (ids.results.some(item => !this.ctx.access.scopes.has(item.account_id))) missing("The job is unavailable.");
    }
    if (!row.selection_id && row.result_scope) {
      const scope = storedResultScope(row)!;
      if (scope.imapSearch === 1) row.legacy_imap = 1;
      else if (!scope.imapSearch && row.state === "completed" && (row.action === "selection_create" || row.action === "selection_get")) {
        row.legacy_imap = Number(await this.legacySelectionResult(row, scope));
      }
    }
    return row;
  }

  // Deletion and TTL cleanup both null out jobs.selection_id. A query builder
  // keeps its source accounts and final selection ID, unlike an explicit ID list.
  private async legacySelectionResult(row: JobRow, scope: ResultScope) {
    let match = "j.id=?", id = row.id;
    if (!scope.selection) {
      if (!row.approved_result) return false;
      const { submission } = await this.ctx.accounts.vault.open<{ submission: ReadSubmission }>(
        row.approved_result, "approved-result", row.user_id, row.grant_id, row.id);
      const { read } = submission;
      if (read.tool === "selection_get") id = read.input.selection_id;
      else if (read.tool === "selection_create" && read.input.selector.type === "selection") id = read.input.selector.selection_id;
      else return false;
      // An old page doesn't record how the set was created. Match only its
      // own completed query builder, never a different selection on the account.
      match = "json_extract(j.result_json,'$.selection_id')=?";
    }
    return Boolean(await this.db.prepare(`SELECT 1 FROM jobs j WHERE j.grant_id=? AND j.user_id=? AND j.grant_version=?
      AND j.action='selection_create' AND j.state='completed' AND j.selection_id IS NULL
      AND json_extract(j.result_scope,'$.selection')=1 AND json_extract(j.result_scope,'$.imapSearch') IS NOT ?
      AND json_extract(j.result_json,'$.status')='ready' AND ${match}
      AND EXISTS (SELECT 1 FROM json_each(j.result_scope,'$.accountVersions') src
        JOIN accounts a ON a.id=src.key WHERE a.user_id=j.user_id AND a.provider='imap') LIMIT 1`)
      .bind(row.grant_id, row.user_id, row.grant_version, imapSearchVersion, id).first());
  }

  async payload(row: JobRow) {
    requireCurrentSelection(row);
    if (!row.sealed) missing("The job payload has expired.");
    const payload = await this.ctx.accounts.vault.open<JobPayload>(row.sealed, "job", row.user_id, row.grant_id, row.id);
    // Upgrade unplanned flag updates at the sealed payload boundary only.
    // Never replace persisted targets, review keys or item progress.
    const source = payload.kind === "build" ? payload : "plan" in payload ? payload.plan : undefined;
    if (source?.operation) source.operation = prepareFlags(source.operation);
    const dryRun = storedResultScope(row)?.dry_run;
    if (payload.kind === "build" && dryRun !== (payload.options?.dry_run === true)
      || payload.kind === "compose_preview" && dryRun !== payload.dryRun
      || payload.kind === "folder_copy_preview" && dryRun !== true) {
      missing("The job payload is unavailable. Submit a new request.");
    }
    if ("plan" in payload) {
      requirePermissionRevision(payload.plan, this.ctx.access.permissionRevision);
    }
    if (payload.kind === "read" && (!Number.isSafeInteger(payload.submission.requestedAt) || payload.submission.requestedAt <= 0)) {
      throw new MailcpError("CONFLICT", "The saved read request is unavailable. Request confirmation again.");
    }
    return payload;
  }

  private async visibleReferences(values: Set<string>, warnings: Warning[]) {
    const ctx = this.ctx;
    const visible = new Map<string, boolean>();
    const ids = new Set<string>();
    const messages: string[] = [];
    for (const value of values) {
      try {
        ids.add(ctx.parse(value, "message").account);
        messages.push(value);
      } catch {
        // Non-message results require folder metadata access. Never expose unrecognized IDs.
        visible.set(value, false);
        for (const kind of ["folder", "tag"] as const) {
          try {
            const { account } = ctx.parse(value, kind);
            visible.set(value, ctx.access.scopes.get(account)?.has("folder.read") === true);
            break;
          } catch { /* try the next reference kind */ }
        }
      }
    }
    const accounts = await ctx.readResultAccounts([...ids], false);
    const checked = await ctx.checkMessageReferences(accounts, messages, "page", warnings);
    for (const [id, allowed] of checked) visible.set(id, allowed);
    return visible;
  }

  private async models(rows: readonly JobSummary[]) {
    const ctx = this.ctx;
    const { permissionRevision } = ctx.access;
    const views = rows.map(row => {
      const scope = storedResultScope(row);
      return { row, scope: visibleResultScope(row, scope, permissionRevision), dryRun: scope?.dry_run === true };
    });
    const accountIds = new Set<string>();
    for (const { scope } of views) {
      if (!scope?.selection) continue;
      for (const id of Object.keys(scope.accountVersions)) accountIds.add(id);
    }
    const readable = new Map<string, { version: number; restricted: boolean }>();
    for (const account of await ctx.readResultAccounts([...accountIds], false)) {
      readable.set(account.id, { version: account.auth_version, restricted: ctx.folderRules(account, "read").length > 0 });
    }
    return views.map(({ row, scope, dryRun }) => {
      const details = scope !== undefined && (!scope.selection || Object.entries(scope.accountVersions).every(([id, version]) => {
        const account = readable.get(id);
        return account?.version === version && (scope.filteredByReadPolicy || !account.restricted);
      }));
      return jobModel(row, details, dryRun);
    });
  }

  async model(row: JobRow) {
    const [model] = await this.models([row]);
    return model;
  }

  async list(input: Input<"job_list">) {
    const ctx = this.ctx;
    const { userId, grantId, version } = ctx.access;
    const limit = input.limit ?? 20;
    const binding = ctx.binding("job_list", [input.status, limit, [...ctx.access.scopes.keys()]]);
    const position = ctx.refs.position(input.cursor, binding, jobPosition, { time: Number.MAX_SAFE_INTEGER, id: "" });
    await expireApprovals(ctx.env, Date.now(), ctx.access);
    const { results } = await this.db.prepare(`SELECT ${summaryColumns} FROM jobs j WHERE j.user_id=? AND j.grant_id=? AND j.grant_version=?
      AND j.action IN (${jobActionParameters})
      AND NOT EXISTS (SELECT 1 FROM selections s WHERE s.id=j.selection_id AND s.resource_type<>'message')
      AND (? IS NULL OR CASE WHEN j.awaiting_approval=1 THEN 'awaiting_approval' ELSE j.state END=?)
      AND (j.created_at<? OR (j.created_at=? AND j.id>?))
      AND NOT EXISTS (${itemAccounts("j.id")} SELECT 1 FROM item_accounts i
        WHERE i.account_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM grant_accounts p WHERE p.grant_id=j.grant_id AND p.account_id=i.account_id))
      AND NOT EXISTS (SELECT 1 FROM selection_accounts s WHERE s.selection_id=j.selection_id
        AND NOT EXISTS (SELECT 1 FROM grant_accounts p WHERE p.grant_id=j.grant_id AND p.account_id=s.account_id))
      ORDER BY j.created_at DESC,j.id LIMIT ?`).bind(userId, grantId, version, ...jobActions, input.status ?? null, input.status ?? null,
      position.time, position.time, position.id, limit + 1).all<JobSummary>();
    const rows = results.slice(0, limit);
    const last = rows.at(-1);
    return { items: await this.models(rows), has_more: results.length > limit,
      next_cursor: last && results.length > limit ? ctx.refs.cursor(binding, { time: last.created_at, id: last.id }) : undefined };
  }

  async summary(row: JobRow) {
    if (row.awaiting_approval) requireCurrentSelection(row);
    return { ...await this.model(row), confirmation_required: row.awaiting_approval ? this.approvalLink(row.id) : undefined };
  }

  async inspect(id: string, cursor?: string, limit = 20, known?: JobRow) {
    const row = known ?? await this.get(id);
    const model = await this.summary(row);
    if (model.succeeded === undefined) {
      return { ...model, items: [], has_more: false, next_cursor: undefined, selection_id: undefined, result: undefined, warnings: undefined };
    }
    const ctx = this.ctx;
    const binding = ctx.binding("job_get", [id, limit, [...ctx.access.scopes.keys()]]);
    const offset = ctx.refs.position(cursor, binding, cursorIndex, -1);
    const result = await this.db.prepare("SELECT * FROM job_items WHERE job_id=? AND ordinal>? ORDER BY ordinal LIMIT ?")
      .bind(id, offset, limit + 1).all<JobItem>();
    const saved = row.result_json && row.result_json !== "{}" && row.phase !== "selecting"
      ? JSON.parse(row.result_json) as Record<string, unknown> : undefined;
    const warnings: Warning[] = [];
    if (row.legacy_imap) {
      warnings.push({ code: "CURSOR_EXPIRED", message: rebuildImapSelection });
      if (saved) delete saved.preview;
    }
    const preview = saved?.preview as { sample?: string[] } | undefined;
    const values = new Set(preview?.sample);
    const page = result.results.slice(0, limit).map(item => {
      const mutation = item.result_json ? JSON.parse(item.result_json) as MutationResult : undefined;
      const refs = [item.target_ref, item.resulting_ref, mutation?.previous_id].filter((id): id is string => !!id);
      for (const ref of refs) values.add(ref);
      return { item, mutation, refs };
    });
    const checked = await this.visibleReferences(values, warnings);
    if (preview?.sample) preview.sample = preview.sample.filter(ref => checked.get(ref));
    const items = [];
    for (const { item, mutation, refs } of page) {
      if (refs.some(ref => !checked.has(ref))) break;
      const destination = mutation?.destination_account_id;
      const targetRef = item.target_ref && checked.get(item.target_ref) ? item.target_ref : undefined;
      const resultRef = item.resulting_ref && checked.get(item.resulting_ref) ? item.resulting_ref : undefined;
      const previous = mutation?.previous_id && checked.get(mutation.previous_id) ? mutation.previous_id : undefined;
      const visible = (!item.target_ref || targetRef) && (!item.resulting_ref || resultRef)
        && (!destination || ctx.access.scopes.get(destination)?.has("mail.read"));
      const scopes = ctx.access.scopes.get(item.account_id);
      const itemWarnings = visible && (!mutation?.accepted || scopes?.has("mail.read")) ? mutation?.warnings
        : mutation?.accepted && scopes?.has("mail.send")
          ? deliveryWarnings(mutation.warnings) : undefined;
      items.push({
        ordinal: item.ordinal, target_ref: targetRef, status: item.status, attempts: item.attempts,
        error_code: item.error_code ?? undefined, resulting_ref: resultRef,
        result: mutation && { accepted: mutation.accepted, resulting_ref: mutation.resulting_ref, id: resultRef, previous_id: previous,
          destination_account_id: destination && ctx.access.scopes.get(destination)?.has("account.read") ? destination : undefined,
          warnings: itemWarnings },
      });
    }
    if (page.length && !items.length) throw new MailcpError("SEARCH_INCOMPLETE", "Could not verify the next job item within the request budget.");
    const fields = { ...model, selection_id: row.selection_id ?? undefined, result: row.legacy_imap && saved?.status === "ready" ? undefined : saved,
      warnings: warnings.length ? warnings : undefined };
    return { ...fields, ...sizedPage({ ...fields, ...responseMetadata("job_get", ctx.trace) },
      items, result.results.length > items.length, last => ctx.refs.cursor(binding, last.ordinal)) };
  }

  async find(key: Reservation | undefined) {
    if (!key) return undefined;
    const idempotency = await this.db.prepare(`SELECT request_hash,result_ref FROM idempotency
      WHERE user_id=? AND key=? AND expires_at>?`)
      .bind(this.ctx.access.userId, key.key, Date.now()).first<Idempotency>();
    if (!idempotency) return undefined;
    if (idempotency.request_hash !== key.hash) throw new MailcpError("IDEMPOTENCY_CONFLICT", "The idempotency key belongs to a different request.");
    return idempotency.result_ref;
  }

  private fromSelection(job: string, selection: string, afterPromotion = false) {
    return this.db.prepare(`INSERT OR IGNORE INTO job_items(job_id,ordinal,account_id,target_ref,status)
      SELECT ?,ordinal,account_id,current_ref,CASE WHEN status='stale' OR current_ref IS NULL THEN 'skipped' ELSE 'pending' END
      FROM selection_members WHERE selection_id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=?)
      ${afterPromotion ? "AND changes()=1" : ""}`).bind(job, selection, job);
  }

  async create(input: NewJob) {
    const previous = await this.find(input.reservation);
    if (previous) return { row: await this.get(previous), created: false };
    const { userId, grantId, version, tokenScopes } = this.ctx.access;
    if (!tokenScopes?.includes(connectScope)) throw new MailcpError("PERMISSION_DENIED", "The token does not authorize this job.");
    const db = this.db;
    const job = input.id ?? crypto.randomUUID();
    const sealed = await this.ctx.accounts.vault.seal(input.payload, "job", userId, grantId, job);
    const now = Date.now();
    const build = input.payload.kind === "build";
    const selection = input.selection;
    const dependency = selection ?? input.readSelection;
    const folderCopyPreview = input.payload.kind === "folder_copy_preview";
    const composing = input.payload.kind === "compose_preview";
    const checked = input.payload.kind === "compose_preview" && input.payload.dryRun ? input.payload.offset : 0;
    const dryRun = folderCopyPreview || input.payload.kind === "build" && input.payload.options?.dry_run === true
      || input.payload.kind === "compose_preview" && input.payload.dryRun;
    const accountVersions = "plan" in input.payload ? input.payload.plan.accountVersions
      : input.payload.kind === "read" ? input.payload.submission.accountVersions : input.payload.accountVersions;
    const scope: ResultScope = { accountVersions,
      permissionRevision: this.ctx.access.permissionRevision, selection: Boolean(selection),
      imapSearch: input.readSelection || input.payload.kind === "read" && input.action === "selection_create" ? imapSearchVersion : undefined,
      filteredByReadPolicy: selection?.read_filtered === 1, dry_run: build || folderCopyPreview || composing ? dryRun : undefined };
    const review = input.review ? await this.sealReview(job, input.review) : null;
    const workflow = !review && (build || input.dispatch) ? job : null;
    const forwardFiles = input.payload.kind === "write" ? Object.entries(input.payload.plan.forwardFiles ?? {}) : [];
    const deadline = review ? Math.min(now, ...forwardFiles.map(([, file]) => file.storedAt - forwardExecutionWindow)) + approvalLifetime : null;
    const reservation = input.reservation;
    const reviewedPlan = input.review && input.payload.kind === "write" ? input.payload.plan : undefined;
    const grant = this.grantCheck(reviewedPlan);
    const statements = [
      db.prepare(`INSERT INTO jobs (id,user_id,grant_id,grant_version,selection_id,action,sealed,state,phase,total,created_at,updated_at,
         awaiting_approval,approval_review,approval_expires_at,oauth_scopes,result_scope,result_json,workflow_id,succeeded)
         SELECT ?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?,?,?,?
        WHERE ${grant.sql}
        AND (? IS NULL OR EXISTS (SELECT 1 FROM selections WHERE id=? AND revision=? AND expires_at>?))
        AND (? IS NULL OR ${selectionWriteAvailable})
        AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM idempotency WHERE user_id=? AND key=? AND expires_at>?))`)
        .bind(job, userId, grantId, version, dependency?.id ?? null, input.action, sealed, build || composing ? "selecting" : "executing", build ? null : selection?.member_count ?? input.targets?.length ?? 0, now, now,
           review ? 1 : 0, review, deadline, JSON.stringify(tokenScopes), JSON.stringify(scope),
          input.preview || folderCopyPreview ? JSON.stringify({ preview: input.preview, dry_run: dryRun || undefined }) : null, workflow, checked,
          ...grant.args, dependency?.id ?? null, dependency?.id ?? null, dependency?.revision ?? 0, now,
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
        json_extract(value,'$.ref'), CASE WHEN json_extract(value,'$.ordinal')<? THEN 'succeeded' ELSE 'pending' END
        FROM json_each(?) WHERE EXISTS (SELECT 1 FROM jobs WHERE id=?)`)
        .bind(job, checked, JSON.stringify(input.targets), job));
    }
    if (forwardFiles.length) statements.push(db.prepare(`INSERT INTO attachment_resources
      (id,user_id,account_id,grant_id,name,mime_type,size,purpose,job_id,stored_at)
      SELECT json_extract(file.value,'$[1].id'),j.user_id,i.account_id,j.grant_id,'forward.eml','message/rfc822',
        json_extract(file.value,'$[1].size'),'upload',j.id,json_extract(file.value,'$[1].storedAt')
      FROM json_each(?) file JOIN jobs j ON j.id=? JOIN job_items i ON i.job_id=j.id
        AND i.ordinal=CAST(json_extract(file.value,'$[0]') AS INTEGER)`)
      .bind(JSON.stringify(forwardFiles), job));
    if (dependency) statements.push(db.prepare(`UPDATE selections SET expires_at=MAX(expires_at,?)
       WHERE id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=?)`).bind((deadline ?? now) + 3_600_000, dependency.id, job));
    const result = await db.batch(statements);
    if (result[0].meta.changes) return { row: await this.get(job), created: true };
    const same = await this.find(reservation);
    if (same) return { row: await this.get(same), created: false };
    await this.requirePlanPreview(reviewedPlan);
    throw new MailcpError("CONFLICT", "The grant or selection changed while submitting the job.");
  }

  async saveComposePreview(row: JobRow, payload: ComposePreview, complete?: object) {
    const check = this.previewCheck(complete ? payload.plan : undefined);
    const owner = `id=? AND workflow_id=? AND state='running' AND phase='selecting' AND awaiting_approval=0 AND ${check.sql}`;
    const args = [row.id, row.workflow_id, ...check.args];
    const now = Date.now();
    const seal = (data: JobPayload) => this.ctx.accounts.vault.seal(data, "job", row.user_id, row.grant_id, row.id);
    if (payload.dryRun) {
      const [, updated] = await this.db.batch([
        this.db.prepare(`UPDATE job_items SET status='succeeded' WHERE job_id=? AND ordinal<? AND status='pending'
          AND EXISTS (SELECT 1 FROM jobs WHERE ${owner})`).bind(row.id, payload.offset, ...args),
        this.db.prepare(`UPDATE jobs SET state=?,phase=?,sealed=?,updated_at=?,succeeded=?,result_json=? WHERE ${owner}`)
          .bind(complete ? "completed" : "running", complete ? "finished" : "selecting", complete ? null : await seal(payload),
            now, payload.offset, complete ? JSON.stringify({ dry_run: true, preview: complete }) : null, ...args),
      ]);
      if (complete && !updated.meta.changes) await this.requirePlanPreview(payload.plan);
      return;
    }
    // Seal intermediate effects with the request. Only the complete review may be approved.
    const sealed = await seal(complete ? { kind: "write", plan: payload.plan } : payload);
    if (!complete) {
      await this.db.prepare(`UPDATE jobs SET sealed=?,updated_at=? WHERE ${owner}`)
        .bind(sealed, now, row.id, row.workflow_id).run();
      return;
    }
    if (payload.directDirectory) {
      await this.db.prepare(`UPDATE jobs SET phase='executing',sealed=?,updated_at=? WHERE ${owner}`)
        .bind(sealed, now, row.id, row.workflow_id).run();
      return;
    }
    const review = await this.sealReview(row.id, complete);
    const updated = await this.db.prepare(`UPDATE jobs SET state='queued',phase='executing',sealed=?,updated_at=?,workflow_id=NULL,
      awaiting_approval=1,approval_review=?,approval_expires_at=? WHERE ${owner}`)
      .bind(sealed, now, review, now + approvalLifetime, ...args).run();
    if (!updated.meta.changes) await this.requirePlanPreview(payload.plan);
  }

  async saveMoveProgress(row: JobRow, payload: BuildPayload, moveProgress: NonNullable<BuildPayload["moveProgress"]>) {
    const sealed = await this.ctx.accounts.vault.seal({ ...payload, moveProgress }, "job", row.user_id, row.grant_id, row.id);
    await this.db.prepare(`UPDATE jobs SET sealed=?,updated_at=? WHERE id=? AND workflow_id IS ? AND sealed=?
      AND state='running' AND phase='selecting' AND awaiting_approval=0`)
      .bind(sealed, Date.now(), row.id, row.workflow_id, row.sealed).run();
  }

  private async checkSelectionConflict(row: JobRow, selection: Selection, plan?: Plan) {
    if (await this.db.prepare(`SELECT 1 FROM jobs WHERE ${selectingOwner} AND selection_id=?`)
      .bind(row.id, row.workflow_id, selection.id).first()) {
      await this.requirePlanPreview(plan);
      throw new MailcpError("CONFLICT", "The selection changed during preparation. Submit the operation again.");
    }
  }

  async finalBuild(row: JobRow, result: unknown, checked?: { selection: Selection; plan: Plan }) {
    // Publish a checked selection preview under the same guard as a write review.
    const check = this.previewCheck(checked?.plan);
    const selection = checked?.selection;
    const update = await this.db.prepare(`UPDATE jobs SET state='completed',phase='finished',result_json=?,sealed=NULL,updated_at=?,
      result_scope=CASE WHEN action='selection_create' THEN json_set(result_scope,'$.imapSearch',?) ELSE COALESCE(?,result_scope) END,
      total=(SELECT member_count FROM selections WHERE id=jobs.selection_id)
      WHERE ${selectingOwner} AND ${check.sql}${selection ? " AND " + reviewedSelection : ""}`)
      .bind(JSON.stringify(result), Date.now(), imapSearchVersion, checkedResultScope(row, checked?.plan), row.id, row.workflow_id,
        ...check.args, ...(selection ? [selection.id, selection.revision] : [])).run();
    if (checked && !update.meta.changes) await this.checkSelectionConflict(row, checked.selection, checked.plan);
  }

  async promote(row: JobRow, selection: Selection, plan: Plan, { review, preview }: { review?: object; preview?: object }) {
    const payload = await this.ctx.accounts.vault.seal({ kind: "write", plan }, "job", row.user_id, row.grant_id, row.id);
    const sealedReview = review ? await this.sealReview(row.id, review) : null;
    const result = preview ? JSON.stringify({ preview }) : null;
    const now = Date.now();
    const deadline = review ? now + approvalLifetime : null;
    const check = this.previewCheck(review ? plan : undefined);
    const [promoted] = await this.db.batch([
      this.db.prepare(`UPDATE jobs SET sealed=?,phase='executing',total=?,result_json=?,updated_at=?,result_scope=COALESCE(?,result_scope),
         awaiting_approval=?,approval_review=COALESCE(?,approval_review),approval_expires_at=?,state=?,workflow_id=CASE WHEN ?=1 THEN NULL ELSE workflow_id END
        WHERE ${selectingOwner} AND ${reviewedSelection} AND ${check.sql}`)
         .bind(payload, selection.member_count, result, now, checkedResultScope(row, plan), review ? 1 : 0, sealedReview, deadline,
          review || preview ? "queued" : "running", review ? 1 : 0, row.id, row.workflow_id, selection.id, selection.revision, ...check.args),
      this.fromSelection(row.id, selection.id, true),
      this.db.prepare(`UPDATE selections SET expires_at=MAX(expires_at,?) WHERE id=? AND EXISTS
        (SELECT 1 FROM jobs WHERE id=? AND awaiting_approval=1)`).bind((deadline ?? now) + 3_600_000, selection.id, row.id),
    ]);
    if (!promoted.meta.changes) await this.checkSelectionConflict(row, selection, review ? plan : undefined);
  }

  private async sealReview(id: string, review: object) {
    const { userId, grantId } = this.ctx.access;
    return this.ctx.accounts.vault.seal(review, "job-approval", userId, grantId, id);
  }

  async approvalReview(row: JobRow) {
    if (!row.approval_review) missing("The approval is unavailable.");
    const preview = await this.ctx.accounts.vault.open<object>(row.approval_review, "job-approval", row.user_id, row.grant_id, row.id);
    const payload = await this.payload(row);
    if (payload.kind === "read") return { preview, read: payload.submission.read } satisfies ApprovalReview;
    // Jobs.build records the actual intersection of mailbox, folder and message filters.
    // Both approval phases must use these IDs, even when the original selector is broader.
    const queryPreview = (versions: Record<string, number>) => ({ ...preview, mailAccounts: Object.keys(versions) });
    if (payload.kind === "build" && payload.operation && payload.selector.type === "query") {
      return { preview: queryPreview(payload.accountVersions), query: payload.selector } satisfies ApprovalReview;
    }
    if (payload.kind === "write") {
      const { operation, accountVersions } = payload.plan;
      const queried = "selector" in operation.args && operation.args.selector.type === "query";
      return { preview: queried ? queryPreview(accountVersions) : preview, operation } satisfies ApprovalReview;
    }
    missing("The approval is unavailable.");
  }

  approvalLink(id: string) {
    return { url: new URL(`/confirm/${id}`, adminOrigin(this.ctx.env)).href };
  }

  approvalKey(row: JobRow) {
    return this.ctx.refs.hash("job-approval-review", [row.id, row.phase, row.approval_review]);
  }

  async reviewTargets(row: JobRow, requestedPage: number, size: number) {
    const pages = Math.max(1, Math.ceil((row.total ?? 0) / size));
    const page = Math.min(requestedPage, pages);
    const { results } = await this.db.prepare(`SELECT target_ref FROM job_items WHERE job_id=?
      ORDER BY ordinal LIMIT ? OFFSET ?`).bind(row.id, size, (page - 1) * size).all<Pick<JobItem, "target_ref">>();
    return { page, pages, refs: results.map(item => item.target_ref) };
  }

  private async checkSendingApproval(row: JobRow, plan: Plan) {
    if (row.phase !== "executing" || !["message_create", "message_send", "message_reply", "message_forward"].includes(row.action)) return;
    const { results } = await this.db.prepare(`SELECT i.ordinal,i.input_index,i.account_id,a.provider,
      json_extract(a.settings_json,'$.senderName') AS sender_name,json_extract(a.config_json,'$.smtpVersion') AS smtp_version
      FROM job_items i JOIN accounts a ON a.id=i.account_id AND a.user_id=?
      WHERE i.job_id=?`)
      .bind(row.user_id, row.id).all<{ ordinal: number; input_index: number; account_id: string; provider: ProviderKind;
        sender_name: string | null; smtp_version: number | null }>();
    for (const item of results) {
      if (item.provider === "imap") requireSmtpVersion(plan, item.input_index, item.ordinal, item.smtp_version);
      requireSendingName(plan, item.input_index, item.account_id, item.provider, item.sender_name);
    }
  }

  async approve(row: JobRow) {
    const payload = await this.payload(row);
    if (payload.kind === "write") await this.checkSendingApproval(row, payload.plan);
    const now = Date.now();
    const changed = await this.db.prepare(`UPDATE jobs SET awaiting_approval=0,approval_review='approved',updated_at=?
       WHERE id=? AND state='queued' AND phase=? AND approval_review=? AND awaiting_approval=1 AND ${approvalDeadline}>?
      AND EXISTS (SELECT 1 FROM grants WHERE id=? AND version=? AND permission_revision=? AND revoked_at IS NULL)`)
       .bind(now, row.id, row.phase, row.approval_review, now, row.grant_id, row.grant_version, this.ctx.access.permissionRevision).run();
    const current = await this.get(row.id);
    if (current.phase === row.phase && current.approval_review === "approved" && !current.workflow_id) await this.schedule(current, true);
    if (!changed.meta.changes && current.awaiting_approval && current.approval_review === row.approval_review) {
      throw new MailcpError("CONFLICT", "The permissions changed. Review the request again.");
    }
    return Boolean(changed.meta.changes);
  }

  async deny(row: JobRow) {
    const now = Date.now();
    const pending = "id=? AND state='queued' AND phase=? AND approval_review=? AND awaiting_approval=1";
    const bindings = [row.id, row.phase, row.approval_review];
    await this.db.batch([
      closePendingBuilds(this.db, pending).bind(...bindings),
      this.db.prepare(`UPDATE jobs SET awaiting_approval=0,state='cancelled',phase='finished',sealed=NULL,
        approval_review=CASE WHEN COALESCE(${approvalDeadline},0)<=? THEN 'expired' ELSE 'denied' END,updated_at=?,result_json=NULL
        WHERE ${pending}`).bind(now, now, ...bindings),
    ]);
  }

  schedule(row: RecoverableJob, resume = false) {
    return scheduleJob(this.ctx.env, row, resume);
  }

  async cancel(ids: string[]) {
    const requested = [...new Set(ids)];
    const { userId, grantId, version, scopes } = this.ctx.access;
    const allowed = `WITH requested(id,position) AS (SELECT value,key FROM json_each(?1)),
      permitted(account_id) AS (SELECT value FROM json_each(?2)),
      allowed AS MATERIALIZED (
        SELECT j.id,r.position FROM requested r JOIN jobs j ON j.id=r.id
        WHERE j.user_id=?3 AND j.grant_id=?4 AND j.grant_version=?5 AND j.action IN (${jobActionParameters})
        AND NOT EXISTS (SELECT 1 FROM selections s WHERE s.id=j.selection_id AND s.resource_type<>'message')
        AND NOT EXISTS (${itemAccounts("j.id")} SELECT 1 FROM item_accounts a
          WHERE a.account_id IS NOT NULL AND a.account_id NOT IN (SELECT account_id FROM permitted))
        AND NOT EXISTS (SELECT 1 FROM selection_accounts s WHERE s.selection_id=j.selection_id
          AND s.account_id NOT IN (SELECT account_id FROM permitted))
      )`;
    const bindings = [JSON.stringify(requested), JSON.stringify([...scopes.keys()]), userId, grantId, version, ...jobActions] as const;
    const timestamp = `?${bindings.length + 1}`;
    const lookup = this.db.prepare(`${allowed}
      SELECT ${summaryColumns},j.workflow_id,j.selection_id
      FROM allowed a JOIN jobs j ON j.id=a.id ORDER BY a.position`).bind(...bindings);
    const cancelImmediately = "awaiting_approval=1";
    const cancellable = `id IN (SELECT id FROM allowed) AND state IN ('running','queued')
      AND (SELECT COUNT(*) FROM allowed)=(SELECT COUNT(*) FROM requested)`;
    // Check the entire request before mutating any job, against the state seen by the UPDATE.
    const cancel = this.db.prepare(`${allowed}
      UPDATE jobs SET state=CASE WHEN ${cancelImmediately} THEN 'cancelled' ELSE 'cancel_requested' END,
        phase=CASE WHEN ${cancelImmediately} THEN 'finished' ELSE phase END,
        sealed=CASE WHEN ${cancelImmediately} THEN NULL ELSE sealed END,
        result_json=CASE WHEN ${cancelImmediately} THEN NULL ELSE result_json END,
        approval_review=CASE WHEN awaiting_approval=0 THEN approval_review WHEN COALESCE(${approvalDeadline},0)<=${timestamp} THEN 'expired' ELSE 'denied' END,
        awaiting_approval=0,updated_at=${timestamp}
      WHERE ${cancellable}`).bind(...bindings, Date.now());
    const [, , found] = await this.db.batch<JobSummary & JobOwner>([
      closePendingBuilds(this.db, cancellable, allowed).bind(...bindings), cancel, lookup,
    ]);
    if (found.results.length !== requested.length) missing("The job is unavailable.");
    let rows = found.results;
    const pending = rows.filter(row => row.state === "cancel_requested");
    const stopped: JobOwner[] = [];
    const scheduled = pending.filter(row => row.workflow_id);
    for (let start = 0; start < scheduled.length; start += 6) {
      await Promise.all(scheduled.slice(start, start + 6).map(async row => {
        const status = await inspectInstance(this.ctx.env, row.workflow_id!);
        if (status === "missing" || status === "ended") stopped.push(row);
      }));
    }
    if (stopped.length) {
      const now = Date.now();
      await this.db.batch(stopped.flatMap(row => terminalStatements(this.db, row, "cancelled", now)));
      rows = (await lookup.all<JobSummary & JobOwner>()).results;
      if (rows.length !== requested.length) missing("The job is unavailable.");
    }
    return { items: await this.models(rows) };
  }
}
