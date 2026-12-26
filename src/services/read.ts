import { z } from "zod";
import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, SearchPageLimit, invalid, missing, publicError, searchPageLimit, upstreamError } from "../domain/errors.ts";
import { defaultReadFormats, defaultReadLimits, type Input, type MessageFilter, type Tool } from "../domain/input.ts";
import { isAggregateView, type Attachment, type Folder, type FolderRole, type Message, type Page, type Warning } from "../domain/model.ts";
import {
  ConversationSourceError, type Destination, type MailQuery, type ProviderPage, UnselectableFolderError,
  catalogBoundary, catalogOffset, freshDirectory, imapSearchVersion, native,
} from "../domain/provider.ts";
import { cursorIndex, expiredCursor, type Ref, type RefKind } from "../domain/references.ts";
import { allowsFolders, type Scope } from "../domain/scopes.ts";
import { cut } from "../domain/text.ts";
import { publicAccount, requireMessageQuery, requireUpstreamScopes } from "../providers/capabilities.ts";
import { supportsQueryRole } from "../providers/folder-roles.ts";
import { ImapSpecialUseRejected } from "../providers/imap-folders.ts";
import { maxBinary } from "../providers/mime.ts";
import { downloadBatch, downloadMetadata, type DownloadInput } from "../storage/resources.ts";
import { imapTagSnapshot } from "../storage/imap-tags.ts";
import { MailHistory } from "../storage/mail-history.ts";
import { approvedReadBytes, attachmentSummary, bodySegment, byteLength, messageSummary, requireBudget, responseBytes, responseMetadata, sizedPage } from "./budgets.ts";
import type { Context } from "./context.ts";

type Source<T> = { account: AccountRecord; value: T; discovered?: boolean; messageId?: string };
type SourcePage<T> = ProviderPage<T> & {
  gmailCandidates?: { matchedIds: string[]; uncheckedIds: string[] };
  attachmentAt?: (consumed: number) => Position["attachment"];
  messages?: { overlaps: boolean; hashes: (count: number) => string[] };
};
type PageParams = { cursor?: string; limit?: number };
type MailPageParams = PageParams & { filter?: MessageFilter; sort?: Input<"message_list">["sort"] };
type MailSearchParams = Input<"message_search">;
type MailInput = MailPageParams | MailSearchParams;
export type MailSources = Awaited<ReturnType<Reader["mailSources"]>>;
const nonempty = z.string().min(1);
const digest = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const listedPosition = z.strictObject({ source: cursorIndex, upstream: nonempty.optional(), boundary: nonempty.optional() });
const attachmentPosition = z.strictObject({
  source: cursorIndex, attachment: z.strictObject({ offset: z.int().positive(), prefix: digest }).optional(),
});
const mailPosition = listedPosition.omit({ boundary: true }).extend({
  page: z.int().min(2),
  partial: z.array(digest).min(1).optional(),
  partialBlock: digest.optional(),
  seen: z.array(digest).min(1).optional(),
  seenBlock: digest.optional(),
  gmail: z.strictObject({ ids: z.array(nonempty).min(1), nextPageToken: nonempty.optional() }).optional(),
});
const mailboxAnchor = z.strictObject({
  account: nonempty, version: cursorIndex, key: nonempty.optional(), pendingFolders: z.array(nonempty).min(1).optional(),
});
const bodyPosition = z.strictObject({
  source: cursorIndex, offset: cursorIndex, revision: digest.optional(), accountVersions: z.record(nonempty, cursorIndex),
}).refine(position => (position.offset > 0) === (position.revision !== undefined));
const detailPosition = z.strictObject({ offset: cursorIndex, accountVersions: z.record(nonempty, cursorIndex) });
type Position = z.infer<typeof listedPosition> & Partial<z.infer<typeof mailPosition>> & z.infer<typeof attachmentPosition>
  & { anchor?: z.infer<typeof mailboxAnchor> };

function pagePosition(tool: string) {
  if (tool === "attachment_list") return attachmentPosition;
  return tool === "message_search" || tool === "message_list" ? mailPosition : listedPosition;
}

function imapSearchBinding(tool: string, accounts: readonly AccountRecord[]) {
  return (tool === "message_list" || tool === "message_search") && accounts.some(a => a.provider === "imap")
    ? imapSearchVersion : undefined;
}

interface PageCursor {
  binding: ReturnType<Context["binding"]>;
  position?: Position;
}

interface MailboxSources extends PageCursor {
  accounts: readonly AccountRecord[];
  failures: Map<string, Warning>;
  position?: Position & { anchor: z.infer<typeof mailboxAnchor> };
  deferred?: AccountRecord;
}
const perSourceWarning: Warning = { code: "SOURCE_ORDER", message: "Pages follow account and folder order." };
const searchSourcesPerPage = 2;
const imapDiscoveryHeadroom = 12;

function folderWithoutCounts(folder: Folder) {
  return { ...folder, total_count: undefined, unread_count: undefined };
}

function requireMailAccount(account: AccountRecord, scope: Scope) {
  if (account.status !== "active") throw new MailcpError("REAUTH_REQUIRED", "Reconnect the upstream account.");
  requireUpstreamScopes(account, [scope]);
}

export function referenceAccounts(ctx: Context, refs: readonly Ref[], scope: Scope, allowSingleInactive = false) {
  const accountIds = [...new Set(refs.map(ref => ref.account))];
  return ctx.allowed(accountIds, scope, !allowSingleInactive && accountIds.length === 1);
}

export function readVersionConflict(account: AccountRecord, version: number | undefined) {
  return version === undefined || (account.auth_version !== version && account.status !== "reauth_required");
}

export function messageReadCursor(ctx: Context, input: Input<"message_get">, accounts: readonly AccountRecord[]) {
  const { cursor, ...request } = input;
  const binding = ctx.binding("message_get", request);
  const position = ctx.refs.position(cursor, binding, bodyPosition);
  if (position && (position.source >= new Set(input.message_ids).size
    || accounts.some(account => readVersionConflict(account, position.accountVersions[account.id])))) {
    expiredCursor();
  }
  return { binding, position: position ?? { source: 0, offset: 0, revision: undefined } };
}

export function attachmentReadCursor(ctx: Context, input: Input<"attachment_get">, accounts: readonly AccountRecord[]) {
  const { cursor, ...request } = input;
  const binding = ctx.binding("attachment_get", request);
  const position = ctx.refs.position(cursor, binding, detailPosition);
  if (position && (position.offset >= input.items.length
    || accounts.some(account => readVersionConflict(account, position.accountVersions[account.id])))) expiredCursor();
  return { binding, offset: position?.offset ?? 0 };
}

function isSourceFailure(error: unknown): error is MailcpError {
  return error instanceof MailcpError && !["INVALID_ARGUMENT", "CURSOR_EXPIRED", "INTERNAL_ERROR"].includes(error.code);
}

function mailboxFailure(mailboxes: MailboxSources | undefined, account: AccountRecord, error: unknown) {
  if (!mailboxes || mailboxes.accounts.length === 1 || !isSourceFailure(error)) throw error;
  mailboxes.failures.set(account.id, { code: error.code, account_id: account.id, message: error.message });
}

function warnChangedSource(mailboxes: MailboxSources, account: string, messageId?: string) {
  const key = messageId ?? account;
  if (mailboxes.failures.has(key)) return;
  const reauthenticate = mailboxes.accounts.some(item => item.id === account && item.status !== "active");
  mailboxes.failures.set(key, reauthenticate
    ? { account_id: account, message_id: messageId, code: "REAUTH_REQUIRED", message: "Reconnect the upstream account." }
    : { account_id: account, message_id: messageId, code: "SEARCH_INCOMPLETE", message: "The source changed between pages." });
}

function sourceKey(ctx: Context, source: Source<unknown>) {
  return ctx.refs.hash("search-source", [source.account.id, source.value]);
}

// Sorting, cursor validation and execution must agree on the available sources.
function fixedMessageSources(account: AccountRecord, refs: Ref<"folder">[], roles: FolderRole[] | undefined,
  fallback: Destination | null, isolateFailures: boolean, skipped?: Warning[]) {
  const folders = refs.length ? refs.filter(folder => folder.account === account.id) : roles?.length ? roles : [fallback];
  return folders.filter(value => {
    if (!isolateFailures || typeof value !== "string" || supportsQueryRole(account.provider, value)) return true;
    skipped?.push({ account_id: account.id, code: "UNSUPPORTED_OPERATION",
      message: `Folder role ${value} is unavailable in this account.` });
    return false;
  }).map(value => ({ account, value }));
}

function uniqueMessageSources(sources: Source<Destination | null>[]) {
  const seen = new Set<string>();
  return sources.filter(source => {
    const key = JSON.stringify([source.account.id, source.value]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function overlappingSources(sources: Source<Destination | null>[], byRole: boolean) {
  const track = new Set<Source<Destination | null>>();
  for (const group of Map.groupBy(sources, source => source.account.id).values()) {
    // Gmail labels and Outlook aggregate views overlap. IMAP may declare
    // several roles on a single mailbox. Explicit IMAP paths are unique.
    const provider = group[0].account.provider;
    if (group.length < 2 || provider === "imap" && !byRole) continue;
    if (provider === "outlook" && !group.some(({ value }) => typeof value === "string"
      ? value === "all" || value === "unread" : value && isAggregateView(provider, native(value)))) continue;
    for (const source of group.slice(0, -1)) track.add(source);
  }
  return track;
}

function checkMailPosition(tool: string, input: MailPageParams, position: Position, account: AccountRecord) {
  const gmailThread = account.provider === "gmail" && (input.filter?.thread_id || input.filter?.related_to);
  if (gmailThread && (position.upstream || position.gmail?.nextPageToken)) expiredCursor();
  if (position.gmail && (position.upstream || !gmailThread && (account.provider !== "gmail" || tool !== "message_search"))) expiredCursor();
}

type PendingDownload = DownloadInput & { slot: number; id: string };

export class Reader {
  private readonly context: Context;
  constructor(context: Context, private readonly jobId?: string) { this.context = context; }

  private mailboxSources(tool: string, input: PageParams, accounts: readonly AccountRecord[]): MailboxSources {
    const ctx = this.context;
    const { cursor, ...query } = input;
    const binding = ctx.binding(tool, { query, accounts: accounts.map(account => account.id), imapSearch: imapSearchBinding(tool, accounts) });
    const position = ctx.refs.position(cursor, binding, pagePosition(tool).extend({ anchor: mailboxAnchor }));
    return { accounts, failures: new Map(), binding, position };
  }

  private pageCursor(tool: string, input: MailPageParams, sources: Source<unknown>[]): PageCursor {
    const { cursor, ...query } = input;
    const ctx = this.context;
    const accounts = sources.map(source => source.account);
    const binding = ctx.binding(tool, { query, sources: sources.map(source => [source.account.id, source.value]),
      imapSearch: imapSearchBinding(tool, accounts) }, accounts);
    const position = ctx.refs.position<Position>(cursor, binding, pagePosition(tool));
    if (position) {
      const source = sources[position.source];
      if (!source) expiredCursor();
      if (tool === "message_search" || tool === "message_list") checkMailPosition(tool, input, position, source.account);
    }
    return { binding, position };
  }

  private async listSources(tool: string, input: PageParams, accounts: readonly AccountRecord[], count = accounts.length) {
    if (count < 2) return;
    const mailboxes = this.mailboxSources(tool, input, accounts);
    await this.context.prepareSearchCredentials(accounts);
    return mailboxes;
  }

  private async page<T extends { id: string }, V>(tool: Tool, input: PageParams, sources: Source<V>[],
    loader: (source: Source<V>, limit: number, position: Position, history: MailHistory) => Promise<SourcePage<T>>,
    { sourceLimit = 1, mailboxes, initial, initialWarnings = [], buildingSelection = false }: {
      sourceLimit?: number; mailboxes?: MailboxSources; initial?: PageCursor; initialWarnings?: Warning[]; buildingSelection?: boolean;
    }): Promise<Page<T>> {
    const ctx = this.context;
    const { binding, position } = mailboxes ?? initial ?? this.pageCursor(tool, input, sources);
    const budgeted = tool === "message_search" || mailboxes !== undefined;
    let next: Position | undefined = position ?? { source: 0 };
    const key = (index: number) => sourceKey(ctx, sources[index]);
    if (mailboxes && next?.anchor) {
      const anchor = next.anchor;
      const index = sources.findIndex((source, index) => source.account.id === anchor.account
        && source.account.auth_version === anchor.version
        && (anchor.key === undefined || key(index) === anchor.key));
      if (index >= 0) {
        next = { ...next, source: index };
      } else if (sources[next.source]?.messageId) {
        warnChangedSource(mailboxes, anchor.account, sources[next.source].messageId);
        next = next.source + 1 < sources.length ? { source: next.source + 1 } : undefined;
      } else {
        const sameMailbox = sources.findIndex(source => source.discovered && source.account.id === anchor.account
          && source.account.auth_version === anchor.version);
        const order = new Map(mailboxes.accounts.map((account, index) => [account.id, index]));
        const previous = order.get(anchor.account)!;
        const later = sameMailbox >= 0 ? sameMailbox : sources.findIndex(source => order.get(source.account.id)! > previous);
        warnChangedSource(mailboxes, anchor.account);
        next = later < 0 ? undefined : { source: later };
      }
    }
    const limit = input.limit ?? defaultReadLimits.page;
    const items: T[] = [];
    const warnings = sources.length > 1 ? [perSourceWarning, ...initialWarnings] : [...initialWarnings];
    const history = new MailHistory();
    let estimatedTotal: number | undefined;
    let warningBytes = 0;
    const segments: { start: number; offset: number; position: Position; data: SourcePage<T> }[] = [];
    const after = (index: Position, data: SourcePage<T>, consumed: number): Position | undefined => {
      const attachment = data.attachmentAt?.(consumed);
      if (attachment) return { source: index.source, attachment };
      const pending = data.gmailCandidates && [...data.gmailCandidates.matchedIds.slice(consumed), ...data.gmailCandidates.uncheckedIds];
      const replay = !pending?.length && consumed < data.items.length;
      let resume: Position;
      if (pending?.length) {
        resume = { source: index.source, gmail: { ids: pending, nextPageToken: data.cursor } };
      } else if (replay) {
        // After a deletion or a change of order an offset can skip a different message.
        if (data.cursorAfter) return { source: index.source, upstream: data.cursorAfter(consumed) };
        resume = data.messages ? { ...index } : { ...index, boundary: catalogBoundary(ctx.refs, data.items, consumed) };
      } else {
        const source = data.cursor ? index.source : index.source + 1;
        if (source >= sources.length) return;
        resume = { source, upstream: data.cursor };
      }
      if (sources[resume.source].account.id === sources[index.source].account.id) {
        resume.seenBlock = index.seenBlock;
        resume.seen = index.seen;
        if (data.messages && consumed) {
          // Only overlapping sources need history beyond this provider page.
          if (data.messages.overlaps) resume.seen = [...(index.seen ?? []), ...data.messages.hashes(consumed)];
          else if (replay) resume.partial = [...(index.partial ?? []), ...data.messages.hashes(consumed)];
        }
      }
      return resume;
    };
    for (let scanned = 0; next && scanned < sourceLimit;) {
      const index: Position = next;
      const source = sources[index.source];
      if (!source) { next = undefined; break; }
      let data: SourcePage<T>;
      try {
        data = await loader(source, limit, index, history);
      } catch (error) {
        if (budgeted && searchPageLimit(error)) break;
        if (source.messageId && sources.length > 1 && isSourceFailure(error)) {
          const warning = { code: error.code, message: error.message, account_id: source.account.id, message_id: source.messageId };
          const size = byteLength(warning) + 16;
          if (warningBytes + size > responseBytes - 6000) break;
          warningBytes += size;
          warnings.push(warning);
          next = index.source + 1 < sources.length ? { source: index.source + 1 } : undefined;
          continue;
        }
        mailboxFailure(mailboxes, source.account, error);
        const later = sources.findIndex((other, position) => position > index.source && other.account.id !== source.account.id);
        next = later < 0 ? undefined : { source: later };
        continue;
      }
      scanned++;
      if (sourceLimit === 1 || sources.length === 1) estimatedTotal = data.estimatedTotal;
      warnings.push(...(data.warnings ?? []).map(warning => ({ ...warning, account_id: source.account.id })));
      const offset = index.boundary ? catalogOffset(ctx.refs, data.items, index.boundary) : 0;
      const values = data.items.slice(offset, offset + limit - items.length);
      // A page of per-message attachment errors can already fill the response.
      // Leave the first healthy message at the head of the next page.
      if (warningBytes && values.length && warningBytes + byteLength(values[0]) > responseBytes - 6000) break;
      if (values.length) segments.push({ start: items.length, offset, position: index, data });
      items.push(...values);
      next = after(index, data, offset + values.length);
      if (next?.source === index.source || items.length >= limit) break;
    }
    if (budgeted) await ctx.finishSearch();
    if (mailboxes) warnings.push(...mailboxes.failures.values());
    if (!next && mailboxes?.deferred) {
      next = { source: sources.length, anchor: { account: mailboxes.deferred.id, version: mailboxes.deferred.auth_version } };
    }
    const encode = (resume: Position) => {
      const cursor = { ...resume };
      // Count response pages, including empty pages and pages split by the byte limit.
      if (tool === "message_list" || tool === "message_search") {
        cursor.page = (position?.page ?? 1) + 1;
      }
      if (mailboxes && sources[cursor.source]) {
        const { account, discovered } = sources[cursor.source];
        const pendingFolders = discovered ? sources.slice(cursor.source).filter(source => source.account.id === account.id)
          .map(source => sourceKey(ctx, source)) : undefined;
        cursor.anchor = { account: account.id, key: key(cursor.source), version: account.auth_version, pendingFolders };
      }
      history.compact(ctx.refs, cursor);
      return ctx.refs.cursor(binding, cursor, ctx.workflow ? 86_400_000 : undefined);
    };
    const fields = { estimated_total: estimatedTotal, total_is_exact: estimatedTotal === undefined ? undefined : false,
      warnings: warnings.length ? warnings : undefined };
    // A byte boundary can fall inside an earlier source. Resume that provider's page,
    // including Gmail's unconsumed candidate IDs, instead of advancing to the last source.
    // Selection checkpoints consume IDs internally and never serialize an MCP response.
    const page = buildingSelection || !items.length ? { items, has_more: !!next, next_cursor: next && encode(next) }
      : sizedPage({ ...fields, ...responseMetadata(tool, ctx.trace) }, items, !!next, (_, count) => {
        if (count === items.length) return encode(next!);
        const { position, data, start, offset } = segments.findLast(segment => segment.start < count)!;
        return encode(after(position, data, offset + count - start)!);
      }, this.jobId ? approvedReadBytes : responseBytes);
    if (page.next_cursor) await history.persist(ctx.env.DB);
    return { ...fields, ...page };
  }

  async accountList(input: Input<"account_list">) {
    const ctx = this.context;
    const accounts = await ctx.allowed(undefined, "account.read", false);
    const limit = input.limit ?? 20;
    const binding = ctx.binding("account_list", limit, accounts);
    const offset = ctx.refs.position(input.cursor, binding, cursorIndex, 0);
    const items = accounts.slice(offset, offset + limit).map(account => publicAccount(account, ctx.access.scopes.get(account.id)!));
    return sizedPage(responseMetadata("account_list", ctx.trace), items, offset + items.length < accounts.length,
      (_, count) => ctx.refs.cursor(binding, offset + count));
  }

  async accountGet(input: Input<"account_get">) {
    const account = await this.context.require(input.account_id, ["account.read"], false);
    return publicAccount(account, this.context.access.scopes.get(account.id)!);
  }

  private messageFilter(filter: MessageFilter) {
    const ctx = this.context;
    if (filter.folder_ids && filter.folder_roles) invalid("Specify folders or folder roles.");
    if (filter.thread_id && filter.related_to || Boolean(filter.related_to) !== Boolean(filter.relation)) {
      invalid("Specify one thread or one related message with a relation.");
    }
    if (filter.after && filter.before && Date.parse(filter.after) >= Date.parse(filter.before)) invalid("The message time range is empty.");
    const { account_ids, folder_ids, folder_roles, label_ids, category_ids, thread_id, related_to, ...query } = filter;
    const folderRefs = folder_ids?.map(id => ctx.parse(id, "folder")) ?? [];
    const labels = label_ids?.map(id => ctx.parse(id, "tag")) ?? [];
    const categories = category_ids?.map(id => ctx.parse(id, "tag")) ?? [];
    const thread = thread_id ? ctx.parse(thread_id, "thread") : undefined;
    const related = related_to ? ctx.parse(related_to, "message") : undefined;
    const groups = [folderRefs, labels, categories, thread ? [thread] : [], related ? [related] : []]
      .filter(refs => refs.length).map(refs => new Set(refs.map(ref => ref.account)));
    const requested = account_ids && new Set(account_ids);
    if (requested && groups.some(group => [...group].some(id => !requested.has(id)))) {
      invalid("The reference is outside the selected accounts.");
    }
    const included = requested ?? groups[0];
    const accountIds = included && [...included].filter(id => groups.every(group => group.has(id)));
    const folderRoles = folder_roles && [...new Set(folder_roles)];
    return { accountIds, folderRefs, folderRoles, labels, categories, thread, related, query };
  }

  private mailQuery(input: MailInput, scope: Scope, interactive: boolean) {
    const content = "query" in input ? input.query : undefined;
    const search = content !== undefined;
    return {
      input, scope, content, sort: "sort" in input ? input.sort : undefined,
      tool: search ? "message_search" : "message_list",
      filters: this.messageFilter(input.filter ?? {}),
      buildingSelection: !interactive,
      wide: search || (!interactive && scope !== "trash.purge"),
      allowMailboxFailures: interactive && (search || scope === "mail.read"),
    } as const;
  }

  async mailSources(input: MailInput, scope: Scope, interactive: boolean, checkedAccounts?: readonly AccountRecord[]) {
    const request = this.mailQuery(input, scope, interactive);
    const { filters, allowMailboxFailures } = request;
    const { accountIds, folderRefs, folderRoles } = filters;
    const accounts = checkedAccounts
      ? checkedAccounts.filter(account => !accountIds || accountIds.includes(account.id))
      : await this.context.allowed(accountIds, scope, !allowMailboxFailures);
    if (accounts.length > 25) invalid("Select at most 25 accounts per query.");
    if (!checkedAccounts && allowMailboxFailures && accounts.length === 1) requireMailAccount(accounts[0], scope);
    // Approval and execution use the same local checks. Only interactive
    // multi-mailbox reads can skip an incompatible provider.
    const excluded = new Map<string, MailcpError>();
    const { query, labels, categories, thread, related } = filters;
    const checkQuery = (account: AccountRecord, sort?: MailQuery["sort"]) =>
      requireMessageQuery(account.provider, { filter: query, thread, related, sort,
        labels: labels.filter(ref => ref.account === account.id), categories: categories.filter(ref => ref.account === account.id),
        content: request.content });
    // Provider support must stay stable across approval and pagination, even
    // when a mailbox needs to reconnect. Check availability separately in mailPage.
    for (const account of accounts) {
      try {
        checkQuery(account);
        if (folderRoles?.length) {
          const supported = (role: FolderRole) => supportsQueryRole(account.provider, role);
          if (!(allowMailboxFailures ? folderRoles.some(supported) : folderRoles.every(supported))) {
            throw new MailcpError("UNSUPPORTED_OPERATION", "The mailbox cannot resolve the requested folder role. Use a folder ID instead.");
          }
        }
      } catch (error) {
        if (!allowMailboxFailures || accounts.length === 1 || !(error instanceof MailcpError)
          || (error.code !== "UNSUPPORTED_FILTER" && error.code !== "UNSUPPORTED_OPERATION")) throw error;
        excluded.set(account.id, error);
      }
    }
    if (request.sort) {
      // Count the sources of the unsorted query. Sorting cannot itself remove a mailbox.
      const sources = uniqueMessageSources(accounts.filter(account => !excluded.has(account.id))
        .flatMap(account => fixedMessageSources(account, folderRefs, folderRoles, null, allowMailboxFailures)));
      if (sources.length > 1) invalid("Explicit sort is available on a single account and folder source.");
      const account = sources[0]?.account;
      if (account) checkQuery(account, request.sort);
    }
    return { accounts, request, excluded };
  }

  private messageMailboxes(tool: string, input: MailPageParams, accounts: readonly AccountRecord[], isolateFailures: boolean, discoverFolders: boolean) {
    if (!(isolateFailures && accounts.length > 1) && !(tool === "message_search" && accounts[0]?.provider === "imap")) return;
    const mailboxes = this.mailboxSources(tool, input, accounts);
    const position = mailboxes.position;
    if (position) {
      const account = accounts.find(item => item.id === position.anchor.account);
      if (!account || discoverFolders && account.provider === "imap" && position.anchor.key && !position.anchor.pendingFolders) expiredCursor();
      checkMailPosition(tool, input, position, account);
    }
    return mailboxes;
  }

  private mailCursor(request: ReturnType<Reader["mailQuery"]>, accounts: readonly AccountRecord[]) {
    const { tool, input, wide, allowMailboxFailures: isolateFailures, filters: { folderRefs, folderRoles, thread, related } } = request;
    const discoverFolders = wide && !folderRefs.length && !folderRoles?.length;
    const mailboxes = this.messageMailboxes(tool, input, accounts, isolateFailures, discoverFolders);
    const sourcesFor = (account: AccountRecord, skipped?: Warning[]) =>
      fixedMessageSources(account, folderRefs, folderRoles, wide || thread || related ? null : "inbox", isolateFailures, skipped);
    const initial = mailboxes || discoverFolders && accounts.some(account => account.provider === "imap") ? undefined
      : this.pageCursor(tool, input, uniqueMessageSources(accounts.flatMap(account => sourcesFor(account))));
    // Source indexes are local to a page of folders. Only the signed mailbox anchor
    // identifies which accounts have already been exhausted.
    const anchor = mailboxes?.position?.anchor;
    const remaining = anchor ? accounts.slice(accounts.findIndex(account => account.id === anchor.account)) : accounts;
    return { mailboxes, initial, sourcesFor, discoverFolders, remaining, mailPage: (mailboxes ?? initial)?.position?.page };
  }

  // Historical results validate their own continuation against the current scope.
  validateMailCursor(input: MailInput, accounts: readonly AccountRecord[]) {
    const { remaining, mailPage } = this.mailCursor(this.mailQuery(input, "mail.read", true), accounts);
    return { remaining, mailPage };
  }

  async mailPage(input: MailInput, buildingSelection = false, scope: Scope = "mail.read", checkedAccounts?: readonly AccountRecord[]) {
    const sources = await this.mailSources(input, scope, !buildingSelection, checkedAccounts);
    return this.prepareMailPage(sources).read();
  }

  // Request-local only. Credentials and remote folder discovery start at read().
  prepareMailPage(sources: MailSources) {
    const cursor = this.mailCursor(sources.request, sources.accounts);
    return { remaining: cursor.remaining, mailPage: cursor.mailPage, read: () => this.readMailPage(sources, cursor) };
  }

  private async readMailPage({ request, excluded }: MailSources, cursor: ReturnType<Reader["mailCursor"]>) {
    const ctx = this.context;
    const { tool, input, scope, content, sort, buildingSelection, allowMailboxFailures, filters } = request;
    const { labels, categories, thread, related, query } = filters;
    const sources: Source<Destination | null>[] = [];
    const initialWarnings: Warning[] = [];
    const { mailboxes, initial, sourcesFor, discoverFolders, remaining } = cursor;
    const continuingSource = mailboxes?.position?.anchor?.key !== undefined;
    // Keep the full account list in the cursor. Only prepare credentials for
    // mailboxes that have a potential source after the local checks.
    let readable = remaining;
    if (content !== undefined || mailboxes) {
      readable = remaining.filter(account => {
        try {
          requireMailAccount(account, scope);
        } catch (error) {
          mailboxFailure(mailboxes, account, error);
          return false;
        }
        const reason = excluded.get(account.id);
        if (!reason) return true;
        // Static exclusions were already reported on the first page, regardless
        // of whether the skipped mailbox sorts before or after the cursor.
        if (!mailboxes?.position) mailboxFailure(mailboxes, account, reason);
        return false;
      });
      if (readable.length) await ctx.prepareSearchCredentials(readable);
    }
    for (const [index, account] of readable.entries()) {
      if (discoverFolders && account.provider === "imap") {
        const wouldDelayContinuation = continuingSource && index > 0 && sources.length > 0;
        if (mailboxes && (wouldDelayContinuation || !ctx.hasSearchExternalRoom(imapDiscoveryHeadroom))) {
          mailboxes.deferred = account;
          break;
        }
        const requireRoles = ctx.folderRules(account, scope === "trash.purge" ? "purge" : "read").some(rule => rule.roles?.length);
        try {
          const folders = await ctx.mail(account, provider => provider.listFolders({ limit: 100, recursive: true,
            selectableOnly: true, requireRoles }));
          if (folders.cursor) throw new MailcpError("SEARCH_INCOMPLETE", "Select IMAP folders explicitly for a wide query.");
          const discovered = folders.items.filter(item => item.type !== "virtual").map(folder => ({
            account, value: ctx.parse(folder.id, "folder", account.id), discovered: true,
          }));
          const anchor = mailboxes?.position?.anchor;
          if (mailboxes && anchor?.account === account.id && anchor.version === account.auth_version && anchor.pendingFolders) {
            const available = new Map(discovered.map(source => [sourceKey(ctx, source), source]));
            for (const key of anchor.pendingFolders) {
              const source = available.get(key);
              if (source) sources.push(source);
              else warnChangedSource(mailboxes, account.id);
            }
          } else sources.push(...discovered);
        } catch (error) {
          if (mailboxes && searchPageLimit(error)) {
            mailboxes.deferred = account;
            break;
          }
          mailboxFailure(mailboxes, account, error);
        }
      } else {
        sources.push(...sourcesFor(account, input.cursor ? undefined : initialWarnings));
      }
    }
    const unique = uniqueMessageSources(sources);
    if (unique.length > 250) invalid("Select fewer folders.");
    const multiple = unique.length > 1 || (filters.folderRoles?.length ?? 0) > 1;
    // Selection builds already use indexed original and current references at
    // the checkpoint. They never need a second, cross-page set of message IDs.
    const track = buildingSelection ? undefined : overlappingSources(unique, !!filters.folderRoles);
    return this.page(tool, input, unique, (source, limit, position, history) => ctx.mail(source.account, async provider => {
      const { account, value, discovered } = source;
      const { upstream, gmail } = position;
      const gmailSearch = content !== undefined && account.provider === "gmail";
      const gmailThread = account.provider === "gmail" && !!(thread || related);
      const keepCandidates = gmailSearch || gmailThread;
      const group = scope === "trash.purge" ? "purge" : "read";
      const policies = ctx.folderRules(account, group);
      const imapTrash = scope === "trash.purge" && account.provider === "imap";
      const folderRole = typeof value === "string" && account.provider === "outlook" && !policies.length ? value : undefined;
      const unavailableFolder = (error: unknown, role?: FolderRole): SourcePage<Message> => {
        if (error instanceof ConversationSourceError) throw error;
        const { code } = upstreamError(error);
        const rejectedDiscovery = multiple && error instanceof ImapSpecialUseRejected && !policies.some(rule => rule.roles?.length);
        const unavailableRole = role !== undefined && (code === "NOT_FOUND" || code === "UNSUPPORTED_OPERATION" || rejectedDiscovery);
        const folderChanged = account.provider === "imap" && upstream !== undefined && code === "STALE_REFERENCE";
        const unselectable = error instanceof UnselectableFolderError && multiple && !buildingSelection && scope === "mail.read";
        // Gmail reads the thread itself and then filters it by label. A failure there is not a missing folder.
        const gmailConversation = account.provider === "gmail" && (thread || related);
        const canContinue = value !== null && (multiple || discovered) && !gmailConversation
          && (code === "NOT_FOUND" || code === "PERMISSION_DENIED" || folderChanged || unselectable);
        const isolateFolder = allowMailboxFailures && (content !== undefined || multiple || !!mailboxes);
        if (!isolateFolder || (!unavailableRole && !canContinue)) throw error;
        const message = code === "PERMISSION_DENIED" ? "Access to a selected folder was denied."
          : role ? `Folder role ${role} is unavailable in this account.` : "A selected folder is unavailable.";
        return { items: [], warnings: [{ code, message }] };
      };
      let folder: Ref<"folder"> | undefined;
      if (imapTrash && value === "trash") {
        const [id] = await provider.folderIdsForRoles(["trash"], true);
        if (!id) invalid("The IMAP server has not declared a selectable trash folder.");
        folder = ctx.parse(id, "folder", account.id);
      } else if (account.provider === "imap" && value === "inbox") {
        // IMAP defines this path directly. Directory policies still resolve
        // and recheck their own roles before and after reading the mailbox.
        folder = { kind: "folder", account: account.id, parts: ["INBOX"] };
      } else if (typeof value === "string") {
        if (!folderRole) {
          try {
            if (provider.folderIdForRole) {
              folder = ctx.parse(await provider.folderIdForRole(value), "folder", account.id);
            } else {
              const location = await provider.folder(value, { includeCounts: false });
              ctx.rememberFolderName(location);
              folder = ctx.parse(location.id, "folder", account.id);
            }
          } catch (error) {
            return unavailableFolder(error, value);
          }
        }
      } else {
        folder = value ?? undefined;
      }
      // A related query discloses the relationship to the source even if every
      // result belongs to a readable folder. Keep source errors out of the
      // per-target fallback and refresh directory rules at both boundaries.
      const checkSource = related && policies.length ? () => ctx.checkMessage(account, provider, related, group, {
        refreshNames: true, refreshRoles: account.provider === "imap",
      }) : undefined;
      await checkSource?.();
      const folderId = folder && ctx.refs.id(account.id, "folder", ...folder.parts);
      const virtual = folder && isAggregateView(account.provider, native(folder));
      const resolveNames = policies.some(rule => rule.names?.length);
      const gmailCandidateIds = gmailThread ? gmail?.ids.slice(0, limit) : gmail?.ids;
      // Once resolved, an IMAP path needs only a membership check. Role-based
      // authorization still requires the full server declarations.
      const request: MailQuery = { filter: query, content, folder, folderRole, labels: labels.filter(ref => ref.account === account.id),
        allowPlainFolderFallback: !!folder && !policies.some(rule => rule.roles?.length),
        trashOnly: imapTrash || undefined,
        categories: categories.filter(ref => ref.account === account.id),
        thread, related, sort, limit, cursor: upstream, gmailCandidateIds };
      let data: ProviderPage<Message>;
      try {
        if (policies.length && folderId && !virtual && !allowsFolders(
          await ctx.resolvedFolderRule(account, group, provider, [folderId]), [folderId],
        )) return { items: [] };
        // Leave enough room to check a batch's current labels before retaining any of its IDs.
        if (gmailSearch && !ctx.hasSearchExternalRoom((gmail || gmailThread ? 1 : 2) + Number(resolveNames))) throw new SearchPageLimit();
        data = await provider.listMessages(request);
      } catch (error) {
        return unavailableFolder(error, upstream ? undefined : folderRole);
      }
      await checkSource?.();
      const messageHash = (item: Message) => ctx.refs.hash("mail-page-message", item.id);
      const hashes = position.seenBlock || position.partialBlock || position.seen || position.partial
        ? data.items.map(messageHash) : undefined;
      const seen = hashes && await history.matches(ctx.env.DB, position, hashes);
      const sourceId = virtual ? undefined : folderId;
      // The selected folder and the messages can change independently during the provider read.
      // Check the source separately even when another label grants access to the message.
      const liveRules = async (memberships: string[][]) => {
        if (!policies.length) return;
        const current = sourceId ? [...memberships, [sourceId]] : memberships;
        const directory = freshDirectory(provider);
        const options = { refreshNames: true, refreshRoles: account.provider === "imap" };
        return group === "read" ? ctx.messageReadRules(account, directory, current, options)
          : ctx.resolvedFolderRule(account, group, directory, current.flat(), options);
      };
      const memberships = data.items.map(item => ctx.folderIds(account, item, group === "read" || policies.some(rule => rule.mode === "except")));
      const rule = memberships.length ? await liveRules(memberships) : undefined;
      if (sourceId && !allowsFolders(rule, [sourceId])) return { items: [] };
      const candidates = data.items.filter((_, offset) =>
        allowsFolders(rule, memberships[offset], group !== "read") && !(hashes && seen?.has(hashes[offset])));
      const canReadBody = async (current: Message) => {
        if (!policies.length) return true;
        const ids = ctx.folderIds(account, current, true);
        const rules = await liveRules([ids]);
        return allowsFolders(rules, ids) && (!sourceId || allowsFolders(rules, [sourceId]));
      };
      const messageId = (item: Message) => native(ctx.parse(item.id, "message", account.id));
      const matches: Message[] = [];
      let incomplete = false;
      let offset = 0;
      for (; offset < candidates.length && (!gmailThread || matches.length < limit); offset++) {
        let item = candidates[offset];
        if (content !== undefined && provider.matchContent) {
          try {
            const match = await provider.matchContent(item, { ...request, content }, canReadBody);
            if (!match) continue;
            item = match;
          } catch (error) {
            if (gmailSearch && searchPageLimit(error)) break;
            if (upstreamError(error).code !== "PAYLOAD_TOO_LARGE") throw error;
            incomplete = true;
            continue;
          }
        }
        matches.push(buildingSelection ? item : messageSummary(item));
      }
      const uncheckedIds = keepCandidates ? candidates.slice(offset).map(messageId) : [];
      if (gmailThread && gmail) uncheckedIds.push(...gmail.ids.slice(limit));
      return {
        ...data, estimatedTotal: policies.length || content !== undefined ? undefined : data.estimatedTotal,
        messages: { overlaps: track?.has(source) ?? false, hashes: count => matches.slice(0, count).map(messageHash) },
        cursor: gmail ? gmail.nextPageToken : data.cursor,
        items: matches, gmailCandidates: keepCandidates ? { matchedIds: matches.map(messageId), uncheckedIds } : undefined,
        warnings: incomplete ? [...(data.warnings ?? []), {
          code: "SEARCH_INCOMPLETE", message: "Some messages exceeded the search body verification limit.",
        }] : data.warnings,
      };
    }), { sourceLimit: content === undefined ? 1 : searchSourcesPerPage, mailboxes, initial, initialWarnings, buildingSelection });
  }

  private async references<K extends RefKind>(ids: string[], kind: K, scope: Scope, allowSingleInactive = false, checkedAccounts?: readonly AccountRecord[]) {
    const targets = [...new Set(ids)].map(id => ({ id, ref: this.context.parse(id, kind) }));
    const accounts = checkedAccounts ?? await referenceAccounts(this.context, targets.map(item => item.ref), scope, allowSingleInactive);
    const byId = new Map(accounts.map(account => [account.id, account]));
    return { accounts, targets: targets.map(item => {
      const account = byId.get(item.ref.account);
      if (!account) throw new MailcpError("PERMISSION_DENIED", "The grant does not authorize the account and operation.");
      return { ...item, account };
    }) };
  }

  private async registerDownloads(resources: PendingDownload[], items: unknown[], nested: boolean) {
    if (!resources.length) return;
    const ctx = this.context;
    const links = await downloadBatch(ctx, resources, this.jobId).catch(error =>
      resources.map(() => ({ status: "rejected" as const, reason: error })));
    for (const [i, { slot, id }] of resources.entries()) {
      const link = links[i];
      items[slot] = link.status === "rejected" ? { id, error: publicError(link.reason, ctx.trace) }
        : nested ? { id, resource: link.value } : { id, ...link.value };
    }
  }

  async messageGet(input: Input<"message_get">, checkedAccounts?: readonly AccountRecord[]) {
    const ctx = this.context;
    const { accounts, targets } = await this.references(input.message_ids, "message", "mail.read", false, checkedAccounts);
    const { binding, position: start } = messageReadCursor(ctx, input, accounts);
    let offset = start.offset;
    let source = start.source;
    let revision: string | undefined = start.revision;
    const format = input.format ?? defaultReadFormats.message_get;
    // MIME carries the entire wire message, often including encoded files.
    // Use the available response budget unless the client chose a smaller page.
    const mimeLimit = format === "mime" ? defaultReadLimits.mimeChars : undefined;
    let remaining = input.budget?.max_total_chars ?? mimeLimit ?? defaultReadLimits.totalChars;
    const charLimit = input.budget?.max_chars_per_message ?? mimeLimit ?? defaultReadLimits.charsPerMessage;
    const pageBytes = (this.jobId ? approvedReadBytes : responseBytes) - 6000;
    const items: unknown[] = [];
    let bytes = 0;
    let binary = maxBinary;
    const resources: PendingDownload[] = [];
    await ctx.prepareSearchCredentials(accounts);
    for (; source < targets.length && remaining > 0 && binary > 0; source++) {
      const target = targets[source];
      try {
        requireMailAccount(target.account, "mail.read");
        let result: unknown;
        let resource: DownloadInput | undefined;
        let next: ReturnType<typeof cut> | undefined;
        let nextRevision: string | undefined;
        let count = 0;
        if (format === "raw" || format === "mime") {
          const file = await ctx.mail(target.account, provider =>
            ctx.readMessageData(target.account, provider, target.ref, () => provider.raw(target.ref, binary)));
          binary -= file.data.byteLength;
          if (format === "raw") {
            resource = { account: target.account, source: target.id, file };
            result = { id: target.id, name: file.name, mime_type: file.mimeType };
          } else {
            const data = Buffer.from(file.data);
            const utf8 = data.toString("utf8");
            const encoding = Buffer.from(utf8).equals(data) ? "utf8" : "base64";
            const content = encoding === "utf8" ? utf8 : data.toString("base64");
            const detail = { id: target.id, mime: { encoding, content: "" }, body_offset: offset, truncated: false };
            next = bodySegment(content, Math.min(remaining, charLimit), offset, pageBytes - bytes - byteLength(detail));
            if (revision || next.truncated) {
              nextRevision = ctx.refs.bodyRevision(target.id, "mime", encoding, content);
              if (revision && revision !== nextRevision) throw new MailcpError("CONFLICT", "The MIME message changed between pages.");
            }
            count = next.content.length;
            detail.mime.content = next.content;
            detail.truncated = next.truncated;
            result = detail;
          }
        } else {
          const message = await ctx.mail(target.account, provider => ctx.readMessage(target.account, provider, target.ref, {
            format, headers: input.include_headers, attachments: input.include_attachment_metadata,
          }));
          const content = message.body?.content ?? "";
          const collapseQuotes = message.body?.type === "text" && input.include_quoted_text === false;
          const display = collapseQuotes ? content.replace(/^>[^\r\n]*(?:\r?\n|$)/gm, "") : content;
          const detail = { ...messageSummary(message, true), body: message.body && { type: message.body.type, content: "" },
            truncated: false, body_offset: message.body ? offset : undefined,
            quoted_text_hidden: collapseQuotes && display !== content ? true : undefined };
          if (detail.body) {
            next = bodySegment(display, Math.min(remaining, charLimit), offset, pageBytes - byteLength(detail));
            detail.body.content = next.content;
            detail.truncated = next.truncated;
          }
          if (revision || next?.truncated) {
            nextRevision = message.body && ctx.refs.bodyRevision(target.id, message.subject, message.body.type, display);
            if (revision && revision !== nextRevision) {
              throw new MailcpError("CONFLICT", "The message changed since the last segment.");
            }
          }
          count = next?.content.length ?? 0;
          result = detail;
        }
        const size = byteLength(result) + (resource ? 512 : 16);
        if (items.length && size + bytes > pageBytes) break;
        requireBudget(result, pageBytes);
        if (resource) resources.push({ ...resource, id: target.id, slot: items.length });
        items.push(result);
        bytes += size;
        remaining -= count;
        if (next?.truncated) {
          offset = next.offset;
          revision = nextRevision;
          break;
        }
        offset = 0;
        revision = undefined;
      } catch (error) {
        if (searchPageLimit(error)) {
          if (items.length) break;
          throw new MailcpError("SEARCH_INCOMPLETE", "Reading this message exceeded the request budget.");
        }
        // Retry the current message on a new page only if this one advanced.
        if (items.length && (format === "raw" || format === "mime") && error instanceof MailcpError && error.code === "PAYLOAD_TOO_LARGE" && binary < maxBinary) break;
        const failure = { id: target.id, error: publicError(error, ctx.trace) };
        const size = byteLength(failure) + 16;
        if (items.length && bytes + size > pageBytes) break;
        items.push(failure);
        bytes += size;
        offset = 0;
        revision = undefined;
      }
    }
    if (format === "raw") await this.registerDownloads(resources, items, true);
    await ctx.finishSearch();
    return { items, has_more: source < targets.length,
      next_cursor: source < targets.length ? ctx.refs.cursor(binding, { source, offset, revision,
        accountVersions: Object.fromEntries(accounts.map(account => [account.id, account.auth_version])),
      }) : undefined };
  }

  async folderList(input: Input<"folder_list">) {
    const ctx = this.context;
    const parent = input.parent_id ? ctx.parse(input.parent_id, "folder") : undefined;
    if (parent && input.account_ids && !input.account_ids.includes(parent.account)) invalid("The parent folder is outside the selected accounts.");
    const accounts = await ctx.allowed(parent ? [parent.account] : input.account_ids, "folder.read", false);
    const mailboxes = await this.listSources("folder_list", input, accounts);
    const sources = accounts.map(account => ({ account, value: parent ?? null }));
    return this.page("folder_list", input, sources, async (source, limit, { upstream: cursor }) => {
      requireMailAccount(source.account, "folder.read");
      const page = await ctx.mail(source.account, provider => provider.listFolders({ parent: source.value ?? undefined, recursive: input.recursive, limit, cursor }));
      return ctx.folderRules(source.account, "read").length ? { ...page, items: page.items.map(folderWithoutCounts) } : page;
    }, { mailboxes });
  }

  private detailPage(tool: "attachment_get" | "folder_get", binding: unknown, accounts: readonly AccountRecord[], start: number, total: number) {
    const ctx = this.context;
    const accountVersions = Object.fromEntries(accounts.map(account => [account.id, account.auth_version]));
    const cursor = (offset: number) => ctx.refs.cursor(binding, { offset, accountVersions });
    // Reserve the longest possible continuation before registering any downloads.
    const next_cursor = start + 1 < total ? cursor(total - 1) : undefined;
    const header = byteLength({ ...responseMetadata(tool, ctx.trace), items: [], has_more: false, next_cursor });
    return { cursor, pageBytes: (this.jobId ? approvedReadBytes : responseBytes) - header };
  }

  async folderGet(input: Input<"folder_get">) {
    const ctx = this.context;
    const { accounts, targets } = await this.references(input.folder_ids, "folder", "folder.read");
    const binding = ctx.binding("folder_get", input.folder_ids);
    const position = ctx.refs.position(input.cursor, binding, detailPosition);
    if (position && (position.offset >= targets.length
      || accounts.some(account => readVersionConflict(account, position.accountVersions[account.id])))) expiredCursor();
    let offset = position?.offset ?? 0;
    const { cursor, pageBytes } = this.detailPage("folder_get", binding, accounts, offset, targets.length);
    const items = [];
    let bytes = 0;
    await ctx.prepareSearchCredentials(accounts);
    for (; offset < targets.length; offset++) {
      const item = targets[offset];
      let value;
      try {
        requireMailAccount(item.account, "folder.read");
        const includeCounts = ctx.folderRules(item.account, "read").length === 0;
        const folder = await ctx.mail(item.account, provider => provider.folder(item.ref, { allowPlainFallback: true, includeCounts }));
        value = includeCounts ? folder : folderWithoutCounts(folder);
      } catch (error) {
        if (searchPageLimit(error)) {
          if (items.length) break;
          throw new MailcpError("SEARCH_INCOMPLETE", "Reading this folder exceeded the request budget.");
        }
        value = { id: item.id, error: publicError(error, ctx.trace) };
      }
      const size = byteLength(value) + 16;
      if (items.length && bytes + size > pageBytes) break;
      requireBudget(value, pageBytes);
      items.push(value);
      bytes += size;
    }
    await ctx.finishSearch();
    return { items, has_more: offset < targets.length, next_cursor: offset < targets.length ? cursor(offset) : undefined };
  }

  async tagList(input: Input<"tag_list">) {
    const ctx = this.context;
    const accounts = await this.context.allowed(input.account_ids, "folder.read", false);
    const { prefer_cached, ...query } = input;
    const mailboxes = await this.listSources("tag_list", query, accounts);
    return this.page("tag_list", query, accounts.map(account => ({ account, value: input.type ?? null })), async ({ account }, limit, { upstream: cursor }) => {
      requireMailAccount(account, "folder.read");
      if (account.provider !== "imap") return ctx.mail(account, provider => provider.listTags({ type: input.type, cursor, limit }));
      if (input.type === "category") return { items: [] };
      const rules = ctx.folderRules(account, "read");
      return ctx.mail(account, provider => provider.listTags({
        type: input.type, cursor, limit, preferCached: prefer_cached, imapSnapshot: imapTagSnapshot(ctx, account, limit),
        folderFilter: rules.length ? {
          requireRoles: rules.some(rule => rule.roles?.length),
          async allowed(ids, directory) {
            const resolved = await ctx.resolvedFolderRule(account, "read", directory, ids);
            return new Set(ids.filter(id => allowsFolders(resolved, [id])));
          },
        } : undefined,
      }));
    }, { mailboxes });
  }

  private async attachmentSources(input: Input<"attachment_list">, checkedAccounts?: readonly AccountRecord[]) {
    const { accounts, targets } = await this.references(input.message_ids, "message", "mail.read", true, checkedAccounts);
    const sources = targets.map(item => ({ account: item.account, value: item.ref, messageId: item.id }));
    return { accounts, sources };
  }

  async validateAttachmentCursor(input: Input<"attachment_list">, checkedAccounts: readonly AccountRecord[]) {
    const { accounts, sources } = await this.attachmentSources(input, checkedAccounts);
    const { position } = sources.length > 1 ? this.mailboxSources("attachment_list", input, accounts)
      : this.pageCursor("attachment_list", input, sources);
    if (!position || !sources[position.source]) expiredCursor();
    return { source: position.source, offset: position.attachment?.offset ?? 0 };
  }

  private attachmentCatalog(account: AccountRecord, ref: Ref<"message">) {
    const ctx = this.context;
    return ctx.mail(account, provider => ctx.readMessageData(account, provider, ref, () => provider.attachments(ref)));
  }

  async attachmentList(input: Input<"attachment_list">, checkedAccounts?: readonly AccountRecord[]) {
    const { accounts, sources } = await this.attachmentSources(input, checkedAccounts);
    const mailboxes = await this.listSources("attachment_list", input, accounts, sources.length);
    return this.page("attachment_list", input, sources, async (source, limit, { attachment }) => {
      requireMailAccount(source.account, "mail.read");
      const list = await this.attachmentCatalog(source.account, source.value);
      const offset = attachment?.offset ?? 0;
      const prefix = (end: number) => this.context.refs.hash("attachment-prefix", list.slice(0, end).map(item => item.id));
      if (attachment && (offset > list.length || attachment.prefix !== prefix(offset))) expiredCursor();
      return {
        items: list.slice(offset, offset + limit).map(attachmentSummary),
        attachmentAt(consumed: number) {
          const end = offset + consumed;
          return end < list.length ? { offset: end, prefix: prefix(end) } : undefined;
        },
      };
    }, { mailboxes });
  }

  async attachmentGet(input: Input<"attachment_get">, checkedAccounts?: readonly AccountRecord[]) {
    const ctx = this.context;
    const { targets, accounts } = await this.references(input.items.map(item => item.message_id), "message", "mail.read", false, checkedAccounts);
    const { binding, offset } = attachmentReadCursor(ctx, input, accounts);
    const { cursor, pageBytes } = this.detailPage("attachment_get", binding, accounts, offset, input.items.length);
    const byId = new Map(targets.map(item => [item.id, item]));
    const cache = new Map<string, Attachment[]>();
    const output: object[] = [];
    const resources: PendingDownload[] = [];
    const format = input.format ?? defaultReadFormats.attachment_get;
    let bytes = input.budget?.max_bytes ?? maxBinary;
    const maxChars = input.budget?.max_chars ?? defaultReadLimits.attachmentChars;
    let chars = maxChars;
    let index = offset;
    let responseSize = 0;
    await ctx.prepareSearchCredentials(accounts);
    for (; index < input.items.length && bytes > 0 && (format !== "text" || chars > 0); index++) {
      const item = input.items[index];
      const target = byId.get(item.message_id)!;
      const id = item.attachment_id;
      let result: object;
      let resource: DownloadInput | undefined;
      try {
        const ref = ctx.parse(id, "attachment", target.account.id);
        requireMailAccount(target.account, "mail.read");
        if (format === "metadata") {
          let available = cache.get(item.message_id);
          if (!available) {
            available = await this.attachmentCatalog(target.account, target.ref);
            cache.set(item.message_id, available);
          }
          const found = available.find(meta => meta.id === id);
          if (!found) missing();
          result = attachmentSummary(found);
        } else {
          const file = await ctx.mail(target.account, provider =>
            ctx.readMessageData(target.account, provider, target.ref, () => provider.attachment(target.ref, ref, bytes)));
          bytes -= file.data.byteLength;
          if (format === "resource") {
            resource = { account: target.account, source: item.message_id, file };
            result = { id, ...downloadMetadata(file) };
          } else {
            if (!/^text\/|^application\/(json|xml)(?:;|$)/i.test(file.mimeType)) invalid("Only text attachments can use the text format.");
            const text = new TextDecoder().decode(file.data);
            // A partial page must not permanently truncate the next file.
            if (chars < maxChars && text.length > chars) break;
            const detail = { id, name: cut(file.name, 250).content, text: "", truncated: false };
            const part = bodySegment(text, chars, 0, pageBytes - byteLength(detail));
            chars -= part.content.length;
            result = { ...detail, text: part.content, truncated: part.truncated };
          }
        }
      } catch (error) {
        if (searchPageLimit(error)) {
          if (output.length) break;
          throw new MailcpError("SEARCH_INCOMPLETE", "Reading this attachment exceeded the request budget.");
        }
        if (error instanceof MailcpError && error.code === "PAYLOAD_TOO_LARGE" && bytes < (input.budget?.max_bytes ?? maxBinary)) break;
        result = { id, error: publicError(error, ctx.trace) };
      }
      const size = byteLength(result) + (resource ? 512 : 16);
      if (output.length && responseSize + size > pageBytes) break;
      requireBudget(result, pageBytes);
      if (resource) resources.push({ ...resource, id, slot: output.length });
      output.push(result);
      responseSize += size;
    }
    await this.registerDownloads(resources, output, false);
    await ctx.finishSearch();
    const hasMore = index < input.items.length;
    return { items: output, has_more: hasMore, next_cursor: hasMore ? cursor(index) : undefined };
  }
}
