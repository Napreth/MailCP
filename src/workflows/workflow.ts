import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { CredentialRefreshDeferred } from "../credentials/credentials.ts";
import { MailcpError, publicError } from "../domain/errors.ts";
import { imapSearchVersion } from "../domain/provider.ts";
import { freeWorkflowSubrequests, maxWorkflowSubrequests, type ResourceEnv, type WorkflowParams } from "../env.ts";
import { Context } from "../services/context.ts";
import { Jobs, mailboxMoveStepLimit } from "../services/jobs.ts";
import { Reader } from "../services/read.ts";
import { runConfirmedRead } from "../services/read-approval.ts";
import { mayPreviewMoveSources, needsFlagFolderCheck, selectionReadDependency, type Plan } from "../services/write.ts";
import { meteredStatements } from "../storage/d1-statements.ts";
import { continueJob, identity, isActive, jobFields, JobStore, jobScopes, supportedJob, terminal, type BuildPayload, type JobRow } from "../storage/jobs.ts";
import { rebuildImapSelection, Selections } from "../storage/selections.ts";
import { runItems } from "./items.ts";

interface Resume {
  cursor?: string;
  imapSearch?: number;
  pendingTrashAccounts?: string[];
  pageSize: number;
  pages: number;
  incomplete: boolean;
  capped?: boolean;
  done?: boolean;
}

const selectionPageSize = 12;
// Preserve the scan capacity of 2,000 full 100-item pages even when the
// per-step request budget requires smaller provider pages.
const selectionScanPages = Math.ceil(200_000 / selectionPageSize);
const handoffReserve = 5;
const selectionNextPageReserve = 16;
// A paid instance has 10,000 steps by default. Each work step can have a sleep and the instance needs a final handoff.
const paidWorkSteps = 4_999;

interface AdvanceResult {
  done: boolean;
  wait?: number;
  stepLimit: number;
  selectionRequests?: number;
  writeRequests?: number;
  waitLimit?: number;
}

const finished: AdvanceResult = { done: true, stepLimit: 0 };

function workflowSubrequests(env: ResourceEnv) {
  const budget = Number(env.WORKFLOW_SUBREQUEST_BUDGET);
  return Number.isInteger(budget) && budget > freeWorkflowSubrequests && budget <= maxWorkflowSubrequests
    ? budget : freeWorkflowSubrequests;
}

export function countD1(db: D1Database) {
  let requests = 0;
  const wrap = meteredStatements(send => {
    requests++;
    return send();
  });
  // Workflow measures statements and batches on the main binding only.
  const binding: D1Database = {
    ...wrap(db),
    withSession: (...args) => db.withSession(...args),
    exec: sql => db.exec(sql),
    dump: () => db.dump(),
  };
  return { binding, queries: () => requests };
}

// Keep one item or one provider flag batch per step. The caps leave room for
// permission checks, credential refreshes and storage within a Free instance.
function writeStepLimit(ctx: Context, plan: Plan) {
  const op = plan.operation;
  switch (op.tool) {
    case "message_create": return op.args.items.every(item => !item.attachments?.length) ? 3 : 1;
    case "message_update": return op.args.content ? 1 : op.args.labels || op.args.categories ? 2 : 4;
    case "message_move": return mailboxMoveStepLimit(ctx, plan);
    case "message_copy":
    case "message_delete":
    case "trash_restore":
    case "trash_purge":
    case "trash_empty": return 2;
    case "tag_create": return 4;
    default: return 1;
  }
}

async function build(ctx: Context, job: JobRow, payload: BuildPayload) {
  if (!job.selection_id) throw new Error("Selection job has no selection.");
  const selections = new Selections(ctx);
  const reader = new Reader(ctx);
  const service = new Jobs(ctx);
  if (payload.selector.type === "query" && payload.operation && payload.scope === "mail.read" && job.approval_review !== "approved"
    && Object.keys(payload.accountVersions).some(id => ctx.needsConfirmation(id, "read"))) {
    throw new MailcpError("PERMISSION_DENIED", "The query requires read approval. Submit the operation again.");
  }
  const accounts = await ctx.allowed(Object.keys(payload.accountVersions), payload.scope);
  for (const account of accounts) {
    if (account.auth_version === payload.accountVersions[account.id]) continue;
    const readOnly = payload.moveProgress && (payload.operation?.flagPlan?.readOnly ?? payload.moveProgress.readOnly)?.[account.id];
    if (!readOnly || selectionReadDependency(ctx, account) !== readOnly) {
      throw new MailcpError("PERMISSION_DENIED", "An account changed during selection.");
    }
  }
  const selection = await selections.get(job.selection_id);
  if (selection.status === "ready") {
    await service.finishBuild(job, payload, selection, accounts);
    return;
  }
  if (payload.selector.type !== "query") throw new MailcpError("INVALID_ARGUMENT", "The selection is not ready.");
  const resume: Resume = job.result_json
    ? await ctx.accounts.vault.open<Resume>(job.result_json, "job-progress", job.user_id, job.grant_id, job.id)
    : { pages: 0, incomplete: false, pageSize: selectionPageSize, pendingTrashAccounts: payload.pendingTrashAccounts };
  if (resume.pageSize !== selectionPageSize) throw new MailcpError("CURSOR_EXPIRED", "The selection checkpoint is unavailable. Create a fresh selection.");
  const imapSearch = accounts.some(account => account.provider === "imap") ? imapSearchVersion : undefined;
  // A final page or a capped query may have no cursor left to validate.
  if (imapSearch && (resume.pages || resume.done || selection.member_count) && resume.imapSearch !== imapSearch) {
    throw new MailcpError("CURSOR_EXPIRED", rebuildImapSelection);
  }
  if (resume.pendingTrashAccounts) {
    if (payload.operation?.tool !== "trash_empty" || !payload.operation.args.folder_ids) throw new Error("Invalid trash validation checkpoint.");
    const pendingTrashAccounts = await service.checkTrashFolders(accounts, payload.operation.args.folder_ids, resume.pendingTrashAccounts);
    // Never list messages until all explicit folders have passed validation.
    await selections.append(selection, [], job, { ...resume, pendingTrashAccounts });
    return;
  }
  if (resume.done) {
    const ready = await selections.markReady(selection.id, job, !resume.incomplete && !resume.capped, resume.capped === true);
    if (ready) await service.finishBuild(job, payload, ready, accounts);
    return;
  }
  const selector = payload.selector;
  const pageSize = resume.pageSize;
  const page = await reader.mailPage({ filter: { ...selector.filter, account_ids: selector.account_ids }, limit: pageSize, cursor: resume.cursor },
    true, payload.scope, accounts);
  const exclude = new Set(selector.exclude_ids ?? []);
  const candidates = [...new Set(page.items.map(item => item.id))].filter(id => !exclude.has(id));
  // A move can put an earlier member in a folder we have yet to scan. Both
  // identities must be counted as seen before applying the selection cap.
  const already = await ctx.env.DB.prepare(`SELECT original_ref AS ref FROM selection_members
      WHERE selection_id=?1 AND original_ref IN (SELECT value FROM json_each(?2))
    UNION ALL SELECT current_ref AS ref FROM selection_members
      WHERE selection_id=?1 AND current_ref IN (SELECT value FROM json_each(?2))`)
    .bind(selection.id, JSON.stringify(candidates)).all<{ ref: string }>();
  const seen = new Set(already.results.map(item => item.ref));
  const unique = candidates.filter(id => !seen.has(id));
  const cap = selector.max_count ?? 20_000;
  const room = Math.max(0, cap - selection.member_count);
  // A following view may contain only duplicates. At the hard cap the
  // selection is incomplete only if a further distinct member actually exists.
  const hitsLimit = unique.length > room || selector.max_count !== undefined && unique.length === room && page.has_more;
  const scanLimit = resume.pages + 1 >= selectionScanPages && page.has_more;
  const upstreamIncomplete = page.warnings?.some(warning => warning.code === "SEARCH_INCOMPLETE") === true;
  const incomplete = resume.incomplete || upstreamIncomplete || scanLimit || hitsLimit && selector.max_count === undefined;
  const intentional = selector.max_count !== undefined && (hitsLimit || incomplete && !page.has_more || scanLimit);
  const done = !page.has_more || hitsLimit || scanLimit;
  await selections.append(selection, unique.slice(0, room), job, {
    cursor: page.next_cursor, imapSearch, pageSize, pages: resume.pages + 1, incomplete, capped: intentional, done,
  } satisfies Resume);
  // A restricted member preview may consume a full step. Do not start it in
  // the leftover budget of a series of otherwise cheap Gmail query pages.
  const op = payload.operation;
  if (done && op?.flagPlan && accounts.some(account => needsFlagFolderCheck(ctx, account, op))) return;
  if (done && op && mayPreviewMoveSources(ctx, op, accounts, payload.options?.dry_run)) return;
  // The reader loads one source per selection page. A small Gmail page has a bounded HTTP footprint.
  return accounts.every(account => account.provider === "gmail")
    && !selector.filter.thread_id && !selector.filter.related_to;
}

export async function advance(env: ResourceEnv, id: string, workflowId: string, continuingSelection = false): Promise<AdvanceResult> {
  let job = await env.DB.prepare(`SELECT ${jobFields} FROM jobs j WHERE id=?`).bind(id).first<JobRow>();
  if (!job || job.workflow_id !== workflowId || job.awaiting_approval || !isActive(job.state)) return finished;
  if (job.state === "cancel_requested") {
    await terminal(env, job, "cancelled");
    return finished;
  }
  if (!supportedJob(job.action)) {
    await terminal(env, job, "failed", "UNSUPPORTED_OPERATION");
    return finished;
  }
  const paid = workflowSubrequests(env) > freeWorkflowSubrequests;
  const selecting = job.phase === "selecting";
  const measurement = selecting || paid || job.action === "message_update" ? countD1(env.DB) : undefined;
  if (measurement) env = { ...env, DB: measurement.binding };
  const db = env.DB;
  try {
    const ctx = await Context.job(env, identity(job), jobScopes(job));
    const store = new JobStore(ctx);
    const payload = await store.payload(job);
    if (payload.kind === "write" || payload.kind === "folder_copy_preview") {
      const operation = payload.plan.operation;
      if (measurement && operation.tool === "message_update" && operation.args.content?.attachments) {
        // The initial job lookup precedes measurement. Reserve the write quota,
        // a possible 429, result persistence, progress, terminal update, audit and handoff.
        ctx.remainingDraftRequests = () => Math.min(
          freeWorkflowSubrequests - measurement.queries() - 7 - handoffReserve,
          freeWorkflowSubrequests - ctx.graphStats.requests - 2 - handoffReserve,
        );
      }
      const result = await runItems(ctx, job, payload.plan, 1, payload.kind === "folder_copy_preview");
      const stepLimit = writeStepLimit(ctx, payload.plan);
      // The existing Free step count bounds upstream work. On Paid, also count the D1 work in each step.
      const writeRequests = paid && measurement ? measurement.queries() + Math.ceil(freeWorkflowSubrequests / stepLimit) + 3 : undefined;
      return { ...result, stepLimit, writeRequests };
    }
    if (payload.kind === "read") {
      await runConfirmedRead(ctx, job, payload.submission);
      return finished;
    }
    if (continuingSelection) ctx.deferCredentialRefresh();
    if (job.state === "queued") {
      const started = await db.prepare(`UPDATE jobs SET state='running',updated_at=? WHERE id=? AND workflow_id=?
        AND state='queued' AND awaiting_approval=0 RETURNING *`).bind(Date.now(), job.id, workflowId).first<JobRow>();
      if (!started) {
        const current = await store.get(id, false);
        if (current.workflow_id === workflowId && current.state === "cancel_requested") await terminal(env, current, "cancelled");
        return finished;
      }
      job = started;
    }
    if (payload.kind === "compose_preview") {
      await new Jobs(ctx).prepareComposeReview(job, payload);
      const next = await store.get(job.id, false);
      return { done: next.workflow_id !== workflowId || Boolean(next.awaiting_approval) || !isActive(next.state), stepLimit: 1 };
    }
    const boundedPage = await build(ctx, job, payload);
    const next = await store.get(job.id, false);
    // Include the initial D1 lookup and upstream calls. The first Gmail step can also renew OAuth and retry a read.
    const selectionOverhead = boundedPage ? (continuingSelection ? 6 : 11) : freeWorkflowSubrequests + 3;
    const selectionRequests = measurement && (boundedPage || paid && boundedPage !== undefined)
      ? measurement.queries() + selectionOverhead : undefined;
    return { done: next.workflow_id !== workflowId || Boolean(next.awaiting_approval) || !isActive(next.state), selectionRequests, stepLimit: 1 };
  } catch (error) {
    if (error instanceof MailcpError && error.code !== "UPSTREAM_UNAVAILABLE" && error.code !== "RATE_LIMITED") {
      await terminal(env, job, "failed", error.code);
      return finished;
    }
    const state = await db.prepare("SELECT state FROM jobs WHERE id=? AND workflow_id=?").bind(id, workflowId).first<string>("state");
    if (state === "cancel_requested") {
      await terminal(env, job, "cancelled");
      return finished;
    }
    if (error instanceof CredentialRefreshDeferred) return { done: false, stepLimit: 1 };
    if (error instanceof MailcpError && error.code === "RATE_LIMITED") {
      return { done: false, wait: (error.retryAfter ?? 4) * 1000, stepLimit: 1 };
    }
    if (selecting && error instanceof MailcpError && error.code === "UPSTREAM_UNAVAILABLE") {
      return { done: false, wait: 2_000, waitLimit: 3, stepLimit: 1 };
    }
    throw error;
  }
}

export class MailcpWorkflow extends WorkflowEntrypoint<ResourceEnv, WorkflowParams> {
  async run(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep) {
    const id = event.payload.jobId;
    const budget = workflowSubrequests(this.env);
    const paid = budget > freeWorkflowSubrequests;
    let waits = event.payload.consecutiveWaits;
    let selectionRequests = 0;
    let writeRequests = 0;
    for (let index = 0; ; index++) {
      let result: AdvanceResult;
      try {
        if (!Number.isSafeInteger(waits) || waits < 0) throw new MailcpError("INVALID_ARGUMENT", "Invalid Workflow wait count.");
        result = await step.do(`process-${index}`, {
          retries: { limit: 3, delay: "2 seconds", backoff: "exponential" }, timeout: "8 minutes",
        }, () => advance(this.env, id, event.instanceId, selectionRequests > 0));
      } catch (error) {
        await step.do(`fail-${index}`, async () => {
          const job = await this.env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first<JobRow>();
          if (job?.workflow_id === event.instanceId) await terminal(this.env, job, "failed", publicError(error, crypto.randomUUID()).code);
        });
        return;
      }
      if (result.done) return;
      waits = result.wait ? waits + 1 : 0;
      if (waits > (result.waitLimit ?? 50)) {
        await step.do("operation-limit", async () => {
          const job = await this.env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first<JobRow>();
          if (job?.workflow_id === event.instanceId) await terminal(this.env, job, "failed", "UPSTREAM_UNAVAILABLE");
        });
        return;
      }
      if (result.wait) await step.sleep(`wait-${index}`, result.wait);
      if (paid && index + 1 >= paidWorkSteps) break;
      if (result.selectionRequests !== undefined) {
        selectionRequests += result.selectionRequests;
        const nextPage = paid ? Math.max(freeWorkflowSubrequests, result.selectionRequests) : selectionNextPageReserve;
        if (selectionRequests + nextPage + handoffReserve <= budget) continue;
        break;
      }
      if (selectionRequests) break;
      if (result.writeRequests !== undefined) {
        writeRequests += result.writeRequests;
        if (writeRequests + Math.max(freeWorkflowSubrequests, result.writeRequests) + handoffReserve <= budget) continue;
        break;
      }
      if (index + 1 < result.stepLimit) continue;
      break;
    }
    await step.do("continue", { retries: { limit: 4, delay: "2 seconds", backoff: "exponential" } },
      () => continueJob(this.env, id, event.instanceId, waits));
  }
}
