import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, publicError } from "../domain/errors.ts";
import type { ReadRequest } from "../domain/input.ts";
import type { Warning } from "../domain/model.ts";
import { JobStore, type JobRow, type ReadSubmission } from "../storage/jobs.ts";
import { jobDownloadLinks, type Download } from "../storage/resources.ts";
import { Selections, type Selection } from "../storage/selections.ts";
import { approvedReadBytes, requireBudget } from "./budgets.ts";
import { Context } from "./context.ts";
import { Jobs } from "./jobs.ts";
import { Reader, type MailSources, attachmentReadCursor, messageReadCursor, readVersionConflict, referenceAccounts } from "./read.ts";

function isMailboxRead(tool: ReadRequest["tool"]) {
  return tool !== "selection_create" && tool !== "selection_get";
}

type ReadSources = { accounts: AccountRecord[]; selection?: Selection; mail?: MailSources };

async function readSources(ctx: Context, request: ReadRequest): Promise<ReadSources> {
  const saved = async (id: string, ready: boolean) => {
    const selections = new Selections(ctx);
    const selection = await selections.get(id, ready);
    return { selection, accounts: await selections.accounts(selection, "mail.read") };
  };
  const fromMessages = (ids: string[], allowSingleInactive = false) =>
    referenceAccounts(ctx, ids.map(id => ctx.parse(id, "message")), "mail.read", allowSingleInactive);
  switch (request.tool) {
    case "message_list":
    case "message_search": {
      const mail = await new Reader(ctx).mailSources(request.input, "mail.read", true);
      return { accounts: mail.accounts, mail };
    }
    case "message_get": return { accounts: await fromMessages(request.input.message_ids) };
    case "attachment_list": return { accounts: await fromMessages(request.input.message_ids, new Set(request.input.message_ids).size > 1) };
    case "attachment_get": return { accounts: await fromMessages(request.input.items.map(item => item.message_id)) };
    case "selection_get": return saved(request.input.selection_id, false);
    case "selection_create": {
      const { selector } = request.input;
      return selector.type === "selection" ? saved(selector.selection_id, true) : { accounts: await new Jobs(ctx).selectionAccounts(selector) };
    }
  }
}

function execute(ctx: Context, request: ReadRequest, jobId?: string, sources?: ReadSources) {
  const reader = new Reader(ctx, jobId);
  const accounts = sources?.accounts;
  switch (request.tool) {
    case "message_list":
    case "message_search": return sources?.mail ? reader.prepareMailPage(sources.mail).read() : reader.mailPage(request.input);
    case "message_get": return reader.messageGet(request.input, accounts);
    case "attachment_list": return reader.attachmentList(request.input, accounts);
    case "attachment_get": return reader.attachmentGet(request.input, accounts);
    case "selection_create": return new Jobs(ctx).selectionCreate(request.input, jobId !== undefined);
    case "selection_get": return new Jobs(ctx).selectionGet(request.input, jobId !== undefined);
  }
}

function readCursor(read: ReadRequest) {
  return "cursor" in read.input ? read.input.cursor : undefined;
}

function selectionReview(ctx: Context, { row, page }: Awaited<ReturnType<Selections["readPage"]>>) {
  const { member_count, status, complete, capped } = row;
  return { count: page.length, digest: ctx.refs.hash("selection-page", [row.id, page]),
    summary: { member_count, status, complete, capped } };
}

async function confirmedSelection(ctx: Context, submission: ReadSubmission, selection: Selection, accounts: readonly AccountRecord[]) {
  const scope = submission.selectionPage;
  if (!scope) throw new MailcpError("CONFLICT", "Request confirmation for the selection page.");
  const read = submission.read;
  const limit = read.tool === "selection_get" ? read.input.limit : undefined;
  const selections = new Selections(ctx);
  // Keep the caller's limit in the cursor binding. Appends may add a next page, never a new approved member.
  const current = await selections.readPage(selection, accounts, readCursor(read), limit);
  const page = current.page.slice(0, scope.count);
  if (page.length !== scope.count || ctx.refs.hash("selection-page", [selection.id, page]) !== scope.digest) {
    throw new MailcpError("CONFLICT", "The selected messages changed. Request confirmation again.");
  }
  return selections.inspectPage({ ...current, row: { ...current.row, ...scope.summary }, page,
    more: page.length > 0 && (current.more || current.page.length > page.length) }, true);
}

async function readPageScope(ctx: Context, read: ReadRequest, accounts: readonly AccountRecord[], cursor: string | undefined, selection?: Selection) {
  const remainingFor = (messages: string[]) => {
    const ids = new Set(messages.map(id => ctx.parse(id, "message").account));
    return accounts.filter(account => ids.has(account.id));
  };
  if (selection && (read.tool === "selection_get" || read.tool === "selection_create")) {
    const limit = read.tool === "selection_get" ? read.input.limit : undefined;
    const selectionPage = await new Selections(ctx).readPage(selection, accounts, cursor, limit);
    // A status-only response still describes the whole selection.
    const remaining = selectionPage.page.length ? remainingFor(selectionPage.page.flatMap(item =>
      item.current_ref && item.current_ref !== item.original_ref ? [item.original_ref, item.current_ref] : [item.original_ref])) : accounts;
    return { remaining, selectionPage };
  }
  if (cursor === undefined) return;
  switch (read.tool) {
    case "message_get":
    case "attachment_list": {
      const { source, offset } = read.tool === "message_get"
        ? messageReadCursor(ctx, { ...read.input, cursor }, accounts).position
        : await new Reader(ctx).validateAttachmentCursor({ ...read.input, cursor }, accounts);
      const remaining = remainingFor([...new Set(read.input.message_ids)].slice(source));
      return { remaining, messagePosition: { source, offset } };
    }
    case "message_list":
    case "message_search": {
      const { remaining, mailPage } = new Reader(ctx).validateMailCursor({ ...read.input, cursor }, accounts);
      return { remaining, mailPage };
    }
    case "attachment_get": {
      const { offset } = attachmentReadCursor(ctx, { ...read.input, cursor }, accounts);
      return { remaining: remainingFor(read.input.items.slice(offset).map(item => item.message_id)), attachmentOffset: offset };
    }
  }
}

async function verify(ctx: Context, submission: ReadSubmission) {
  const sources = await readSources(ctx, submission.read);
  const { accounts } = sources;
  const isolateReconnect = isMailboxRead(submission.read.tool) && accounts.length > 1;
  if (ctx.access.permissionRevision !== submission.permissionRevision
    || accounts.some(account => {
      const version = submission.accountVersions[account.id];
      return isolateReconnect ? readVersionConflict(account, version) : version !== account.auth_version;
    })) {
    throw new MailcpError("CONFLICT", "The accounts or permissions changed. Request confirmation again.");
  }
  return { ...sources, submission: { ...submission,
    accountVersions: Object.fromEntries(accounts.map(account => [account.id, submission.accountVersions[account.id]])),
  } };
}

export async function requestRead(ctx: Context, read: ReadRequest): Promise<object> {
  if (![...ctx.access.scopes.keys()].some(id => ctx.needsConfirmation(id, "read"))) return execute(ctx, read);
  const sources = await readSources(ctx, read);
  const { accounts, selection, mail } = sources;
  const mailboxRead = isMailboxRead(read.tool);
  const needsApproval = (account: AccountRecord) => (!mailboxRead || account.status === "active") && ctx.needsConfirmation(account.id, "read");
  if (!accounts.some(needsApproval)) return execute(ctx, read, undefined, sources);

  // Keep the entire request bound to its cursor and authorization versions. Only
  // sources this page can still read participate in this approval.
  const requestedAt = Date.now();
  const page = mail && new Reader(ctx).prepareMailPage(mail);
  const position = page ? undefined : await readPageScope(ctx, read, accounts, readCursor(read), selection);
  const remaining = (page?.remaining ?? position?.remaining ?? accounts).filter(account => !mail?.excluded.has(account.id));
  if (!remaining.some(needsApproval)) {
    // Reuse the exact members checked above, even if the selection is still growing.
    if (position?.selectionPage) return new Selections(ctx).inspectPage(position.selectionPage);
    return page ? page.read() : execute(ctx, read, undefined, sources);
  }
  const submission: ReadSubmission = { read, permissionRevision: ctx.access.permissionRevision, requestedAt,
    accountVersions: Object.fromEntries(accounts.map(account => [account.id, account.auth_version])),
    selectionPage: position?.selectionPage ? selectionReview(ctx, position.selectionPage) : undefined,
    attachmentOffset: position?.attachmentOffset };
  const preview = { operation: read.tool, accounts: remaining.map(account => account.address),
    mailPage: page?.mailPage,
    mailAccounts: remaining.map(account => account.id),
    selectionSize: submission.selectionPage?.summary.member_count,
    selectionPositions: position?.selectionPage?.page.map(member => member.ordinal + 1),
    messagePosition: position?.messagePosition, attachmentOffset: position?.attachmentOffset };
  const store = new JobStore(ctx);
  const { row } = await store.create({ action: read.tool, payload: { kind: "read", submission }, review: preview,
    readSelection: position?.selectionPage?.row });
  return { status: "confirmation_required", job_id: row.id, confirmation_required: store.approvalLink(row.id) };
}

export async function runConfirmedRead(ctx: Context, job: JobRow, submission: ReadSubmission) {
  const db = ctx.env.DB;
  const finish = (sealed: string | null) => db.prepare(`UPDATE jobs SET
    state=CASE state WHEN 'cancel_requested' THEN 'cancelled' ELSE 'completed' END,phase='finished',sealed=NULL,
    approved_result=CASE WHEN state='running' THEN ?1 END,updated_at=?2
    WHERE id=?3 AND workflow_id IS ?4 AND (state='cancel_requested' OR (state='running' AND ?1 IS NOT NULL)) RETURNING state`)
    .bind(sealed, Date.now(), job.id, job.workflow_id).first<string>("state");
  const claimed = await db.prepare(`UPDATE jobs SET state='running',updated_at=? WHERE id=? AND workflow_id IS ?
    AND state='queued' AND awaiting_approval=0 RETURNING id`).bind(Date.now(), job.id, job.workflow_id).first();
  if (!claimed) {
    if (await finish(null)) return;
    if (job.state === "running") throw new MailcpError("UNKNOWN_OUTCOME", "The approved read stopped before saving its result.");
    return;
  }
  let sealed: string;
  try {
    const checked = await verify(ctx, submission);
    const value = readCursor(submission.read);
    const approved = value !== undefined
      ? new Context(ctx.env, ctx.access, ctx.trace, ctx.workflow, { value, at: submission.requestedAt }) : ctx;
    const result = checked.selection
      ? await confirmedSelection(approved, submission, checked.selection, checked.accounts)
      : await execute(approved, submission.read, job.id, checked);
    requireBudget(result, approvedReadBytes);
    sealed = await ctx.accounts.vault.seal({ submission: checked.submission, result }, "approved-result", job.user_id, job.grant_id, job.id);
  } catch (error) {
    if (error instanceof MailcpError && error.code === "RATE_LIMITED") {
      await db.prepare("UPDATE jobs SET state='queued',updated_at=? WHERE id=? AND workflow_id IS ? AND state='running'")
        .bind(Date.now(), job.id, job.workflow_id).run();
    }
    if (await finish(null)) return;
    throw error;
  }
  await finish(sealed);
}

export async function approvedReadResult(ctx: Context, row: JobRow) {
  if (!row.approved_result || row.state !== "completed" || row.legacy_imap) return;
  const { submission, result } = await ctx.accounts.vault.open<{ submission: ReadSubmission; result: object }>(
    row.approved_result, "approved-result", row.user_id, row.grant_id, row.id,
  );
  const read = submission.read;
  const ids = Object.keys(submission.accountVersions);
  const pageRead = read.tool === "message_list" || read.tool === "message_search" || read.tool === "attachment_list";
  const detailRead = read.tool === "message_get" || read.tool === "attachment_get";
  type ResultItem = { id?: string; message_id?: string; ordinal?: number; account_id?: string; current_ref?: string | null; original_ref?: string;
    resource?: Download; resource_id?: string; error?: ReturnType<typeof publicError> };
  const page = result as { items?: ResultItem[]; has_more?: boolean; next_cursor?: string; warnings?: Warning[] };
  const hasReconnectError = detailRead && page.items?.some(item => item.error?.code === "REAUTH_REQUIRED");
  const detailCursor = detailRead ? page.next_cursor : undefined;
  const current = await ctx.readResultAccounts(ids, pageRead || Boolean(hasReconnectError || detailCursor));
  const accounts = new Map(current.map(account => [account.id, account]));
  const allowed = new Set(ids.filter(id => accounts.get(id)?.auth_version === submission.accountVersions[id]));
  const samePermissions = ctx.access.permissionRevision === submission.permissionRevision;
  const sameScope = samePermissions && allowed.size === ids.length;
  const originalItems = page.items;
  if (!originalItems) return sameScope ? result : undefined;

  const fromSelection = read.tool === "selection_get" || read.tool === "selection_create";
  if (fromSelection && !row.selection_id && page.has_more) {
    // Keep the authorized historical page, but a deleted set cannot serve another one.
    page.has_more = false;
    delete page.next_cursor;
  }
  const references = originalItems.map((item, index) => {
    if (read.tool === "attachment_get") {
      // Repeated attachment IDs are disambiguated by the message in the original request.
      const pair = read.input.items[(submission.attachmentOffset ?? 0) + index];
      return pair && pair.attachment_id === item.id ? pair.message_id : undefined;
    }
    return read.tool === "attachment_list" ? item.message_id : item.id;
  });
  const toCheck = fromSelection ? originalItems.flatMap(item => [item.original_ref, item.current_ref])
    : references.filter((_, index) => !detailRead || originalItems[index].error?.code !== "REAUTH_REQUIRED");
  // Returning even a single match would confirm its relationship to the seed.
  // Include the seed in the same membership batch, even when it isn't on this page.
  const related = read.tool === "message_list" ? read.input.filter?.related_to : undefined;
  if (related) toCheck.push(related);
  const warnings: Warning[] = [];
  const checked = await ctx.checkMessageReferences(
    current.filter(account => allowed.has(account.id) && account.status === "active"),
    toCheck.filter((ref): ref is string => !!ref), "result", warnings);
  if (related && !checked.get(related)) return warnings.length ? { items: [], has_more: false, warnings } : undefined;
  const resourceIds = originalItems.map(item => item.resource?.resource_id ?? item.resource_id).filter(id => id !== undefined);
  const downloads = resourceIds.length ? await jobDownloadLinks(ctx, row.id, resourceIds) : undefined;
  function downloadResult(item: ResultItem, source?: string | null): ResultItem {
    const id = item.resource?.resource_id ?? item.resource_id;
    if (!id) return item;
    const file = downloads?.get(id);
    if (file && file.source === source) {
      return item.resource ? { ...item, resource: file.link } : { ...item, ...file.link };
    }
    return { id: item.id, error: publicError(new MailcpError("NOT_FOUND", "The attachment link expired or is unavailable."), ctx.trace) };
  }
  const items: ResultItem[] = [];
  const reconnect = new Map<string, Warning>();
  function mailboxWarning(accountId: string) {
    reconnect.set(accountId, { code: "REAUTH_REQUIRED", account_id: accountId, message: "Reconnect the upstream account." });
  }
  let changed = !sameScope;
  for (const [index, item] of originalItems.entries()) {
    if (fromSelection) {
      const original = item.original_ref && checked.get(item.original_ref);
      const current = item.current_ref && checked.get(item.current_ref);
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
      const ref = references[index];
      if (detailRead && item.error?.code === "REAUTH_REQUIRED" && ref) {
        const accountId = ctx.parse(ref, "message").account;
        if (!accountId || !accounts.has(accountId)) continue;
        if (sameScope) items.push(item);
        else mailboxWarning(accountId);
      } else if (ref && checked.get(ref)) items.push(downloadResult(item, ref));
    }
  }
  if (!changed && items.length === originalItems.length) return downloads ? { ...result, items } : result;
  if (pageRead) for (const warning of page.warnings ?? []) {
    if (!warning.account_id || !accounts.has(warning.account_id)) continue;
    if (warning.code !== "REAUTH_REQUIRED") {
      // Filtering messages does not lift a provider's search limit. Only carry over
      // mailbox diagnostics from a still-readable version, never hidden message IDs.
      if (!warning.message_id && allowed.has(warning.account_id) && accounts.get(warning.account_id)?.status === "active") {
        warnings.push(warning);
      }
      continue;
    }
    // A mailbox diagnostic can survive an account version change without exposing its old message references.
    if (sameScope) reconnect.set(warning.message_id ?? warning.account_id, warning);
    else mailboxWarning(warning.account_id);
  }
  let next_cursor = sameScope ? page.next_cursor : undefined;
  const cursor = page.next_cursor;
  if (!sameScope && cursor && samePermissions && accounts.size === ids.length && (pageRead || detailCursor)) {
    const checked = [...accounts.values()];
    if (checked.some(account => account.status === "active")
      && checked.every(account => !readVersionConflict(account, submission.accountVersions[account.id]))) {
      try {
        await readPageScope(ctx, read, checked, cursor);
        next_cursor = cursor;
      } catch (error) {
        if (!(error instanceof MailcpError) || error.code !== "CURSOR_EXPIRED") throw error;
      }
    }
  }
  warnings.push(...reconnect.values());
  // A folder change can hide every reference on a page without invalidating
  // the approved selection summary. Never restore it after a scope change.
  const keepSelection = fromSelection && sameScope;
  if (keepSelection || items.length || next_cursor || warnings.length) return {
    ...(keepSelection ? result : {}),
    items: fromSelection ? items.map(item => ({ ...item, ordinal: undefined })) : items,
    has_more: sameScope || next_cursor ? page.has_more : page.has_more === undefined ? undefined : false, next_cursor,
    warnings: warnings.length ? warnings : undefined };
}
