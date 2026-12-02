import { MailcpError, publicError } from "../domain/errors.ts";
import type { ReadRequest } from "../domain/input.ts";
import { JobStore, type JobRow, type ReadSubmission } from "../storage/jobs.ts";
import { jobDownloadLinks, type Download } from "../storage/resources.ts";
import { Selections } from "../storage/selections.ts";
import { requireBudget, responseBytes } from "./budgets.ts";
import { Context } from "./context.ts";
import { Jobs } from "./jobs.ts";
import { Reader } from "./read.ts";

async function readAccounts(ctx: Context, request: ReadRequest) {
  const fromMessages = (ids: string[]) => ctx.allowed(ids.map(id => ctx.parse(id, "message").account), "mail.read");
  switch (request.tool) {
    case "message_list":
    case "message_search": return new Reader(ctx).messageAccounts(request.input);
    case "message_get":
    case "attachment_list": return fromMessages(request.input.message_ids);
    case "attachment_get": return fromMessages(request.input.items.map(item => item.message_id));
    case "selection_create": return new Jobs(ctx).selectionAccounts(request.input.selector);
    case "selection_get": {
      const selections = new Selections(ctx);
      return selections.accounts(await selections.get(request.input.selection_id), "mail.read");
    }
  }
}

function execute(ctx: Context, request: ReadRequest, jobId?: string) {
  const reader = new Reader(ctx, jobId);
  switch (request.tool) {
    case "message_list":
    case "message_search": return reader.mailPage(request.input);
    case "message_get": return reader.messageGet(request.input);
    case "attachment_list": return reader.attachmentList(request.input);
    case "attachment_get": return reader.attachmentGet(request.input);
    case "selection_create": return new Jobs(ctx).selectionCreate(request.input);
    case "selection_get": return new Jobs(ctx).selectionGet(request.input);
  }
}

function readHash(ctx: Context, submission: ReadSubmission) { return ctx.refs.hash("approved-read", submission); }

function readCursor(read: ReadRequest) {
  return "cursor" in read.input ? read.input.cursor : undefined;
}

function readSelection(read: ReadRequest) {
  if (read.tool === "selection_get") return read.input.selection_id;
  if (read.tool === "selection_create" && read.input.selector.type === "selection") return read.input.selector.selection_id;
}

async function verify(ctx: Context, submission: ReadSubmission) {
  const accounts = await readAccounts(ctx, submission.read);
  const current = { ...submission, permissionRevision: ctx.access.permissionRevision ?? 1,
    accountVersions: Object.fromEntries(accounts.map(account => [account.id, account.auth_version])) };
  if (readHash(ctx, current) !== readHash(ctx, submission)) {
    throw new MailcpError("CONFLICT", "The accounts or permissions changed. Request confirmation again.");
  }
}

export async function requestRead(ctx: Context, read: ReadRequest): Promise<object> {
  if ([...ctx.access.scopes.keys()].some(id => ctx.needsConfirmation(id, "read"))) {
    const accounts = await readAccounts(ctx, read);
    if (accounts.some(account => ctx.needsConfirmation(account.id, "read"))) {
      const requestedAt = Date.now();
      const cursor = readCursor(read);
      if (cursor) ctx.refs.checkCursor(cursor, requestedAt);
      const selectionId = readSelection(read);
      const selection = selectionId ? await new Selections(ctx).get(selectionId) : undefined;
      const submission: ReadSubmission = { read, permissionRevision: ctx.access.permissionRevision ?? 1, requestedAt,
        accountVersions: Object.fromEntries(accounts.map(account => [account.id, account.auth_version])) };
      const preview = { operation: read.tool, accounts: accounts.map(account => account.address) };
      const store = new JobStore(ctx);
      const { row } = await store.create({ action: read.tool, payload: { kind: "read", submission }, review: preview, readSelection: selection });
      return { status: "confirmation_required", job_id: row.id, confirmation_required: store.approvalLink(row.id) };
    }
  }
  return execute(ctx, read);
}

export async function runConfirmedRead(ctx: Context, job: JobRow, submission: ReadSubmission) {
  const db = ctx.env.DB;
  const claimed = await db.prepare(`UPDATE jobs SET state='running',updated_at=? WHERE id=? AND state='queued' AND awaiting_approval=0 RETURNING id`)
    .bind(Date.now(), job.id).first();
  if (!claimed) {
    if (job.state === "running") throw new MailcpError("UNKNOWN_OUTCOME", "The approved read stopped before saving its result.");
    return;
  }
  let result: object;
  try {
    await verify(ctx, submission);
    const value = readCursor(submission.read);
    const approved = value && submission.requestedAt !== undefined
      ? new Context(ctx.env, ctx.access, ctx.trace, ctx.workflow, { value, at: submission.requestedAt }) : ctx;
    result = await execute(approved, submission.read, job.id);
  } catch (error) {
    if (error instanceof MailcpError && error.code === "RATE_LIMITED") {
      await db.prepare("UPDATE jobs SET state='queued',updated_at=? WHERE id=? AND state='running'").bind(Date.now(), job.id).run();
    }
    throw error;
  }
  requireBudget(result, responseBytes - 2048);
  const sealed = await ctx.accounts.vault.seal({ submission, result }, "approved-result", job.user_id, job.grant_id, job.id);
  await db.prepare(`UPDATE jobs SET state='completed',phase='finished',sealed=NULL,approved_result=?,updated_at=?
    WHERE id=? AND state='running'`).bind(sealed, Date.now(), job.id).run();
}

export async function approvedReadResult(ctx: Context, row: JobRow) {
  if (!row.approved_result || row.state !== "completed") return;
  const { submission, result } = await ctx.accounts.vault.open<{ submission: ReadSubmission; result: object }>(
    row.approved_result, "approved-result", row.user_id, row.grant_id, row.id,
  );
  const accounts = await Promise.all(Object.entries(submission.accountVersions).map(async ([id, version]) => {
    const matches = await ctx.readAccount(id).then(account => account.auth_version === version, () => false);
    return { id, matches };
  }));
  const allowed = new Set(accounts.filter(account => account.matches).map(account => account.id));
  const sameScope = (ctx.access.permissionRevision ?? 1) === submission.permissionRevision && allowed.size === accounts.length;
  type ResultItem = { id?: string; message_id?: string; ordinal?: number; account_id?: string; current_ref?: string | null; original_ref?: string;
    resource?: Download; resource_id?: string; error?: ReturnType<typeof publicError> };
  const page = result as { items?: ResultItem[]; has_more?: boolean; next_cursor?: string };
  if (!page.items) return sameScope ? result : undefined;

  const checks = new Map<string, Promise<boolean>>();
  function visible(ref?: string | null): Promise<boolean> {
    if (!ref) return Promise.resolve(false);
    const stored = checks.get(ref);
    if (stored) return stored;
    let check: Promise<boolean>;
    try {
      check = allowed.has(ctx.refs.parse(ref, "message").account) ? ctx.canReadMessage(ref) : Promise.resolve(false);
    } catch {
      check = Promise.resolve(false);
    }
    checks.set(ref, check);
    return check;
  }

  const read = submission.read;
  const fromSelection = read.tool === "selection_get" || read.tool === "selection_create";
  const attachmentSources = new Map<string, string | null>();
  if (read.tool === "attachment_get") {
    for (const { attachment_id, message_id } of read.input.items) {
      const prior = attachmentSources.get(attachment_id);
      attachmentSources.set(attachment_id, prior === undefined || prior === message_id ? message_id : null);
    }
  }
  const resourceIds = page.items.map(item => item.resource?.resource_id ?? item.resource_id).filter(id => id !== undefined);
  const downloads = resourceIds.length ? await jobDownloadLinks(ctx, row.id, resourceIds, sameScope) : undefined;
  function downloadResult(item: ResultItem): ResultItem {
    const id = item.resource?.resource_id ?? item.resource_id;
    if (!id) return item;
    const link = downloads?.get(id);
    if (link) return item.resource ? { ...item, resource: link } : { ...item, ...link };
    return { id: item.id, error: publicError(new MailcpError("NOT_FOUND", "The attachment link expired or is unavailable."), ctx.trace) };
  }
  const items: ResultItem[] = [];
  let changed = !sameScope;
  for (const item of page.items) {
    if (fromSelection) {
      const original = await visible(item.original_ref);
      const current = await visible(item.current_ref);
      if (!original && !current) continue;
      const original_ref = original ? item.original_ref : undefined;
      const current_ref = current ? item.current_ref : null;
      if (original_ref === item.original_ref && current_ref === item.current_ref) items.push(item);
      else {
        changed = true;
        const account_id = !original && current_ref ? ctx.refs.parse(current_ref, "message").account : item.account_id;
        items.push({ ...item, account_id, original_ref, current_ref });
      }
    } else {
      const ref = read.tool === "attachment_get" ? attachmentSources.get(item.id ?? "") :
        read.tool === "attachment_list" ? item.message_id : item.id;
      if (await visible(ref)) items.push(downloadResult(item));
    }
  }
  if (!changed && items.length === page.items.length) return downloads ? { ...result, items } : result;
  const next_cursor = sameScope ? page.next_cursor : undefined;
  if (items.length || next_cursor) return { items: fromSelection ? items.map(item => ({ ...item, ordinal: undefined })) : items,
    has_more: sameScope ? page.has_more : page.has_more === undefined ? undefined : false, next_cursor };
}
