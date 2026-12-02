import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { MailcpError, publicError } from "../domain/errors.ts";
import type { ResourceEnv, WorkflowParams } from "../env.ts";
import { Context } from "../services/context.ts";
import { Jobs } from "../services/jobs.ts";
import { Reader } from "../services/read.ts";
import { runConfirmedRead } from "../services/read-approval.ts";
import { identity, isActive, JobStore, jobScopes, supportedJob, type BuildPayload, type JobRow } from "../storage/jobs.ts";
import { Selections } from "../storage/selections.ts";
import { runItems, terminal } from "./items.ts";

interface Resume {
  cursor?: string;
  pages: number;
  incomplete: boolean;
  capped?: boolean;
  done?: boolean;
}

async function build(ctx: Context, job: JobRow, payload: BuildPayload) {
  if (!job.selection_id) throw new Error("Selection job has no selection.");
  const selections = new Selections(ctx);
  const reader = new Reader(ctx);
  const service = new Jobs(ctx);
  if (payload.operation && job.approval_review !== "approved"
    && Object.keys(payload.accountVersions).some(id => ctx.needsConfirmation(id, "read"))) {
    throw new MailcpError("PERMISSION_DENIED", "The query requires read approval. Submit the operation again.");
  }
  for (const [id, version] of Object.entries(payload.accountVersions)) {
    const account = await ctx.require(id, [payload.scope]);
    if (account.auth_version !== version) throw new MailcpError("PERMISSION_DENIED", "An account changed during selection.");
  }
  const selection = await selections.get(job.selection_id);
  if (selection.status === "ready") {
    await service.finishBuild(job, payload, selection);
    return;
  }
  const resume = job.result_json
    ? await ctx.accounts.vault.open<Resume>(job.result_json, "job-progress", job.user_id, job.grant_id, job.id)
    : { pages: 0, incomplete: false };
  if (resume.done) {
    const ready = await selections.markReady(selection.id, !resume.incomplete && !resume.capped, resume.capped === true);
    await service.finishBuild(job, payload, ready);
    return;
  }
  const selector = payload.selector;
  const page = await reader.mailPage({ filter: { ...selector.filter, account_ids: selector.account_ids }, limit: 100, cursor: resume.cursor },
      payload.operation?.tool !== "trash_empty", payload.scope);
  const exclude = new Set(selector.exclude_ids ?? []);
  const candidates = [...new Set(page.items.map(item => item.id))].filter(id => !exclude.has(id));
  const already = await ctx.env.DB.prepare(`SELECT original_ref FROM selection_members WHERE selection_id=?
    AND original_ref IN(SELECT value FROM json_each(?))`).bind(selection.id, JSON.stringify(candidates)).all<{ original_ref: string }>();
  const seen = new Set(already.results.map(item => item.original_ref));
  const unique = candidates.filter(id => !seen.has(id));
  const cap = selector.max_count ?? 20_000;
  const room = Math.max(0, cap - selection.member_count);
  const hitsLimit = unique.length > room || unique.length === room && page.has_more;
  const scanLimit = resume.pages >= 1999 && page.has_more;
  const upstreamIncomplete = page.warnings?.some(warning => warning.code === "SEARCH_INCOMPLETE") === true;
  const incomplete = resume.incomplete || upstreamIncomplete || scanLimit || hitsLimit && selector.max_count === undefined;
  const intentional = selector.max_count !== undefined && (hitsLimit || incomplete && !page.has_more || scanLimit);
  await selections.append(selection, unique.slice(0, room), job.id, {
    cursor: page.next_cursor, pages: resume.pages + 1, incomplete, capped: intentional, done: !page.has_more || hitsLimit || scanLimit,
  } satisfies Resume);
}

export async function advance(env: ResourceEnv, id: string, workflowId: string): Promise<{ done: boolean; wait?: number }> {
  const db = env.DB;
  let job = await db.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first<JobRow>();
  if (!job || job.workflow_id !== workflowId || job.awaiting_approval || !isActive(job.state)) return { done: true };
  if (job.state === "cancel_requested") {
    await terminal(env, job, "cancelled");
    return { done: true };
  }
  if (!supportedJob(job.action)) {
    await terminal(env, job, "failed", "UNSUPPORTED_OPERATION");
    return { done: true };
  }
  try {
    const ctx = await Context.job(env, identity(job), jobScopes(job));
    const store = new JobStore(ctx);
    const payload = await store.payload(job);
    if (payload.kind === "write") return await runItems(ctx, job, payload.plan);
    if (payload.kind === "read") {
      await runConfirmedRead(ctx, job, payload.submission);
      return { done: true };
    }
    if (job.state === "queued") {
      await db.prepare("UPDATE jobs SET state='running',updated_at=? WHERE id=? AND state='queued'").bind(Date.now(), job.id).run();
      job = await store.get(id, false);
    }
    await build(ctx, job, payload);
    const next = await store.get(job.id, false);
    return { done: next.workflow_id !== workflowId || Boolean(next.awaiting_approval) || !isActive(next.state) };
  } catch (error) {
    if (error instanceof MailcpError && error.code === "RATE_LIMITED") {
      return { done: false, wait: Math.min(error.retryAfter ?? 4, 120) * 1000 };
    }
    if (error instanceof MailcpError && error.code !== "UPSTREAM_UNAVAILABLE") {
      await terminal(env, job, "failed", error.code);
      return { done: true };
    }
    throw error;
  }
}

export class MailcpWorkflow extends WorkflowEntrypoint<ResourceEnv, WorkflowParams> {
  async run(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep) {
    const id = event.payload.jobId;
    let backoff = 0;
    for (let index = 0; index < 5000; index++) {
      try {
        const result = await step.do(`process-${index}`, {
          retries: { limit: 3, delay: "2 seconds", backoff: "exponential" }, timeout: "8 minutes",
        }, () => advance(this.env, id, event.instanceId));
        if (result.done) return;
        if (result.wait) {
          backoff++;
          if (backoff > 50) break;
          await step.sleep(`wait-${index}`, result.wait);
        } else backoff = 0;
      } catch (error) {
        await step.do(`fail-${index}`, async () => {
          const job = await this.env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first<JobRow>();
          if (job?.workflow_id === event.instanceId) await terminal(this.env, job, "failed", publicError(error, crypto.randomUUID()).code);
        });
        return;
      }
    }
    await step.do("operation-limit", async () => {
      const job = await this.env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first<JobRow>();
      if (job?.workflow_id === event.instanceId) await terminal(this.env, job, "failed", "UPSTREAM_UNAVAILABLE");
    });
  }
}
