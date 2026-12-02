import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid, missing, publicError, upstreamError } from "../domain/errors.ts";
import type { Input, MessageFilter } from "../domain/input.ts";
import type { Attachment, Folder, FolderRole, Message, Page, Warning } from "../domain/model.ts";
import { type Destination, type ProviderPage, native } from "../domain/provider.ts";
import type { Ref, RefKind } from "../domain/references.ts";
import { allowsFolders, type Scope } from "../domain/scopes.ts";
import { publicAccount } from "../providers/capabilities.ts";
import { maxBinary } from "../providers/mime.ts";
import { download } from "../storage/resources.ts";
import { attachmentSummary, byteLength, cut, messageSummary, requireBudget, responseBytes } from "./budgets.ts";
import type { Context } from "./context.ts";

type Source<T> = { account: AccountRecord; value: T };
type PageParams = { cursor?: string; limit?: number };
type MailPageParams = PageParams & { filter?: MessageFilter; sort?: Input<"message_list">["sort"] };
type MailSearchParams = Input<"message_search">;
interface Position { source: number; upstream?: string; skip?: number }
const perSourceWarning: Warning = { code: "SOURCE_ORDER", message: "Pages follow account and folder order." };
const searchSourcesPerPage = 4;

function folderWithoutCounts(folder: Folder) {
  return { ...folder, total_count: undefined, unread_count: undefined };
}

export class Reader {
  private readonly context: Context;
  constructor(context: Context, private readonly jobId?: string) { this.context = context; }

  private async accounts(scope: Scope, supplied?: string[], refs: Ref[] = []) {
    if (supplied && refs.some(ref => !supplied.includes(ref.account))) invalid("The reference is outside the selected accounts.");
    return this.context.allowed(supplied ?? (refs.length ? refs.map(ref => ref.account) : undefined), scope);
  }

  private async page<T, V>(tool: string, input: PageParams, sources: Source<V>[],
    loader: (source: Source<V>, limit: number, upstream: string | undefined, index: number) => Promise<ProviderPage<T>>,
    sourceLimit = 1): Promise<Page<T>> {
    const { cursor, ...query } = input;
    const ctx = this.context;
    const binding = ctx.binding(tool, { query, sources: sources.map(source => [source.account.id, source.value]) }, sources.map(source => source.account));
    let next: Position | undefined = ctx.refs.position<Position>(cursor, binding, { source: 0 });
    const limit = input.limit ?? 20;
    const items: T[] = [];
    const warnings = sources.length > 1 ? [perSourceWarning] : [];
    let estimatedTotal: number | undefined;
    let bytes = 0;
    for (let scanned = 0; next && scanned < sourceLimit; scanned++) {
      const index: Position = next;
      const source = sources[index.source];
      if (!source) { next = undefined; break; }
      const data = await loader(source, limit, index.upstream, index.source);
      if (sourceLimit === 1 || sources.length === 1) estimatedTotal = data.estimatedTotal;
      warnings.push(...(data.warnings ?? []).map(warning => ({ ...warning, account_id: source.account.id })));
      let consumed = index.skip ?? 0;
      for (const value of data.items.slice(consumed)) {
        const size = byteLength(value) + 16;
        if (!items.length && size > responseBytes - 6000) requireBudget(value, responseBytes - 6000);
        if (items.length === limit || bytes + size > responseBytes - 6000) break;
        items.push(value);
        bytes += size;
        consumed++;
      }
      next = consumed < data.items.length ? { ...index, skip: consumed } : data.cursor
        ? { source: index.source, upstream: data.cursor }
        : index.source + 1 < sources.length ? { source: index.source + 1 } : undefined;
      if (next?.source === index.source || items.length >= limit) break;
    }
    return { items, has_more: Boolean(next), next_cursor: next ? ctx.refs.cursor(binding, next, ctx.workflow ? 86_400_000 : undefined) : undefined,
      estimated_total: estimatedTotal, total_is_exact: estimatedTotal === undefined ? undefined : false,
      warnings: warnings.length ? warnings : undefined };
  }

  async accountList(input: Input<"account_list">) {
    const ctx = this.context;
    const accounts = await ctx.allowed(undefined, "account.read", false);
    const limit = input.limit ?? 20;
    const binding = ctx.binding("account_list", limit, accounts);
    const offset = ctx.refs.position(input.cursor, binding, 0);
    const items = accounts.slice(offset, offset + limit).map(account => publicAccount(account, ctx.access.scopes.get(account.id)!));
    const has_more = offset + limit < accounts.length;
    return { items, has_more, next_cursor: has_more ? ctx.refs.cursor(binding, offset + limit) : undefined };
  }

  async accountGet(input: Input<"account_get">) {
    const account = await this.context.require(input.account_id, ["account.read"], false);
    return publicAccount(account, this.context.access.scopes.get(account.id)!);
  }

  async messageAccounts(input: { filter?: MessageFilter }, scope: Scope = "mail.read") {
    const ctx = this.context;
    const filter = input.filter ?? {};
    const folderRefs = filter.folder_ids?.map(id => ctx.parse(id, "folder")) ?? [];
    const labelRefs = filter.label_ids?.map(id => ctx.parse(id, "tag")) ?? [];
    const categoryRefs = filter.category_ids?.map(id => ctx.parse(id, "tag")) ?? [];
    const thread = filter.thread_id ? ctx.parse(filter.thread_id, "thread") : undefined;
    const related = filter.related_to ? ctx.parse(filter.related_to, "message") : undefined;
    const refs = [...folderRefs, ...labelRefs, ...categoryRefs, ...(thread ? [thread] : []), ...(related ? [related] : [])];
    return this.accounts(scope, filter.account_ids, refs);
  }

  async mailPage(input: MailPageParams | MailSearchParams, accountWide = false, scope: Scope = "mail.read") {
    const ctx = this.context;
    const content = "query" in input ? input.query : undefined;
    const sort = "sort" in input ? input.sort : undefined;
    const wide = accountWide || content !== undefined;
    const filter: MessageFilter = input.filter ?? {};
    const { account_ids, folder_ids, folder_roles, label_ids, category_ids, thread_id, related_to, ...query } = filter;
    if (folder_ids && folder_roles) invalid("Specify folders or folder roles.");
    if (thread_id && related_to || Boolean(related_to) !== Boolean(filter.relation)) invalid("Specify one thread or one related message with a relation.");
    if (filter.after && filter.before && Date.parse(filter.after) >= Date.parse(filter.before)) invalid("The message time range is empty.");
    const folderRefs = folder_ids?.map(id => ctx.parse(id, "folder")) ?? [];
    const labels = label_ids?.map(id => ctx.parse(id, "tag")) ?? [];
    const categories = category_ids?.map(id => ctx.parse(id, "tag")) ?? [];
    const thread = thread_id ? ctx.parse(thread_id, "thread") : undefined;
    const related = related_to ? ctx.parse(related_to, "message") : undefined;
    const rows = await this.messageAccounts(input, scope);
    if (rows.length > 25) invalid("Select at most 25 accounts per query.");
    const sources: Source<Destination | null>[] = [];
    for (const account of rows) {
      if (thread && thread.account !== account.id || related && related.account !== account.id) continue;
      if (labels.length && !labels.some(ref => ref.account === account.id) || categories.length && !categories.some(ref => ref.account === account.id)) continue;
      if (folderRefs.length) {
        for (const folder of folderRefs.filter(ref => ref.account === account.id)) sources.push({ account, value: folder });
      } else if (folder_roles?.length) {
        for (const role of new Set(folder_roles)) sources.push({ account, value: role });
      } else if (wide && account.provider === "imap") {
        const folders = await ctx.mail(account, provider => provider.listFolders({ limit: 100, recursive: true, selectableOnly: content !== undefined }));
        if (folders.cursor) throw new MailcpError("SEARCH_INCOMPLETE", "Select IMAP folders explicitly for a wide query.");
        for (const folder of folders.items.filter(item => !["all", "starred", "unread"].includes(item.role))) {
          sources.push({ account, value: ctx.parse(folder.id, "folder", account.id) });
        }
      } else {
        sources.push({ account, value: wide || thread || related ? null : "inbox" });
      }
    }
    const seenSources = new Set<string>();
    const unique = sources.filter(source => {
      const key = JSON.stringify([source.account.id, source.value]);
      if (seenSources.has(key)) return false;
      seenSources.add(key);
      return true;
    });
    if (unique.length > 250) invalid("Select fewer folders.");
    if (unique.length > 1 && sort) invalid("Explicit sort is available on a single account and folder source.");
    const tool = content === undefined ? "message_list" : "message_search";
    return this.page(tool, input, unique, async ({ account, value }, limit, upstream, index) => ctx.mail(account, async provider => {
      let folder: Ref<"folder"> | undefined;
      if (typeof value === "string") {
        let location: Folder;
        try {
          location = await provider.folder(value);
        } catch (error) {
          const problem = upstreamError(error);
          if (content !== undefined && (problem.code === "NOT_FOUND" || problem.code === "UNSUPPORTED_OPERATION")) {
            return { items: [], warnings: [{ code: problem.code, message: `Folder role ${value} is unavailable in this account.` }] };
          }
          throw error;
        }
        ctx.rememberFolderName(location);
        folder = ctx.parse(location.id, "folder", account.id);
      } else {
        folder = value ?? undefined;
      }
      const group = scope === "trash.purge" ? "purge" : "read";
      const policies = ctx.folderRules(account, group);
      if (policies.length && related) await ctx.checkMessage(account, provider, related, group);
      const folderId = folder && ctx.refs.id(account.id, "folder", ...folder.parts);
      const virtual = folder && ["@all", "@unread", "STARRED", "UNREAD"].includes(native(folder));
      if (policies.length && folderId && !virtual && !allowsFolders(
        await ctx.resolvedFolderRule(account, group, provider, [folderId]), [folderId],
      )) return { items: [] };
      const data = await provider.listMessages({ filter: query, content, folder, labels: labels.filter(ref => ref.account === account.id),
        categories: categories.filter(ref => ref.account === account.id), thread, related, sort, limit, cursor: upstream });
      const roleName: Partial<Record<FolderRole, string>> = account.provider === "gmail" ? {
        inbox: "INBOX", sent: "SENT", drafts: "DRAFT", junk: "SPAM", trash: "TRASH", starred: "STARRED", unread: "UNREAD",
        all: "@all", archive: "@archive",
      } : { unread: "@unread", all: "@all" };
      const earlier = unique.slice(0, index).filter(source => source.account.id === account.id)
        .map(({ value }) => typeof value === "string" ? roleName[value] : value && native(value));
      const signedFolder = (name: string) => ctx.refs.id(account.id, "folder", name);
      const isVirtual = (name: string) => ["@all", "@unread", "STARRED", "UNREAD"].includes(name);
      const earlierFolderIds = earlier.flatMap(name => name && !isVirtual(name) ? [signedFolder(name)] : []);
      const earlierRules = earlierFolderIds.length ? await ctx.resolvedFolderRule(account, group, provider, earlierFolderIds) : undefined;
      const earlierAllowed = earlier.filter(name => name !== undefined && (name === null || isVirtual(name)
        || allowsFolders(earlierRules, [signedFolder(name)])));
      function priorView(item: Message) {
        return earlierAllowed.some(name => {
          if (name === null) return true;
          if (name === undefined) return false;
          const has = (label: string) => item.folder_ids.includes(signedFolder(label));
          if (has(name)) return true;
          if (account.provider === "imap") return false;
          if (name === "@unread" || name === "UNREAD") return item.is_read === false;
          if (name === "STARRED") return item.is_starred === true;
          if (name === "@all") return account.provider === "outlook" || (!has("TRASH") && !has("SPAM"));
          if (name === "@archive") return !["INBOX", "TRASH", "SPAM", "DRAFT"].some(has);
          return has(name);
        });
      }
      const memberships = data.items.map(item => ctx.folderIds(account, item, group === "read" || policies.some(rule => rule.mode === "except")));
      const rule = await ctx.resolvedFolderRule(account, group, provider, policies.some(rule => rule.names?.length) ? memberships.flat() : []);
      let matches = data.items.filter((item, index) => allowsFolders(rule, memberships[index], group !== "read") && !priorView(item));
      let incomplete = false;
      if (content !== undefined && provider.matchesContent) {
        const candidates = matches;
        matches = [];
        for (const item of candidates) {
          try {
            if (await provider.matchesContent(item, content)) matches.push(item);
          } catch (error) {
            if (upstreamError(error).code !== "PAYLOAD_TOO_LARGE") throw error;
            incomplete = true;
          }
        }
      }
      return {
        ...data, estimatedTotal: rule || content !== undefined ? undefined : data.estimatedTotal,
        items: matches.map(item => messageSummary(item)),
        warnings: incomplete ? [...(data.warnings ?? []), {
          code: "SEARCH_INCOMPLETE", message: "Some messages exceeded the search body verification limit.",
        }] : data.warnings,
      };
    }), content === undefined ? 1 : searchSourcesPerPage);
  }

  private async references<K extends RefKind>(ids: string[], kind: K, scope: Scope) {
    const targets = [...new Set(ids)].map(id => ({ id, ref: this.context.parse(id, kind) }));
    const accounts = await this.accounts(scope, undefined, targets.map(item => item.ref));
    return { accounts, targets: targets.map(item => ({ ...item, account: accounts.find(account => account.id === item.ref.account)! })) };
  }

  async messageGet(input: Input<"message_get">) {
    const ctx = this.context;
    const { accounts, targets } = await this.references(input.message_ids, "message", "mail.read");
    const { cursor, ...request } = input;
    const binding = ctx.binding("message_get", request, accounts);
    const start = ctx.refs.position(cursor, binding, { source: 0, offset: 0, revision: undefined as string | undefined });
    let offset = start.offset;
    let source = start.source;
    let revision: string | undefined = start.revision;
    let remaining = input.budget?.max_total_chars ?? input.max_total_chars ?? 20_000;
    const charLimit = input.budget?.max_chars_per_message ?? input.max_chars_per_message ?? 8_000;
    const format = input.format ?? "text";
    const items: unknown[] = [];
    let bytes = 0;
    let binary = maxBinary;
    for (; source < targets.length && remaining > 0; source++) {
      const target = targets[source];
      try {
        let result: unknown;
        let next: ReturnType<typeof cut> | undefined;
        let count = 0;
        if (format === "raw") {
          const file = await ctx.mail(target.account, async provider => {
            await ctx.checkMessage(target.account, provider, target.ref);
            const data = await provider.raw(target.ref, binary);
            await ctx.checkMessage(target.account, provider, target.ref);
            return data;
          });
          binary -= file.data.byteLength;
          result = { id: target.id, resource: await download(ctx, target.account, target.id, file, this.jobId) };
        } else {
          const message = await ctx.mail(target.account, async provider => {
            const value = await provider.message(target.ref, { format, headers: input.include_headers, attachments: input.include_attachment_metadata });
            const folders = ctx.folderIds(target.account, value, true);
            ctx.requireFolders(await ctx.resolvedFolderRule(target.account, "read", provider, folders), folders, false);
            return value;
          });
          if (revision && revision !== (message.modified_at ?? message.internet_message_id)) {
            throw new MailcpError("CONFLICT", "The message changed since the last segment.");
          }
          const content = message.body?.content ?? "";
          const collapseQuotes = message.body?.type === "text" && input.include_quoted_text === false;
          const display = collapseQuotes ? content.replace(/^>[^\r\n]*(?:\r?\n|$)/gm, "") : content;
          next = message.body ? cut(display, Math.min(remaining, charLimit), offset) : undefined;
          count = next?.content.length ?? 0;
          result = { ...messageSummary(message, true), body: next && message.body ? { type: message.body.type, content: next.content } : undefined,
            truncated: next?.truncated === true, body_offset: next ? offset : undefined, quoted_text_hidden: collapseQuotes && display !== content ? true : undefined };
          revision = message.modified_at ?? message.internet_message_id;
        }
        const size = byteLength(result) + 16;
        if (items.length && size + bytes > responseBytes - 6000) break;
        requireBudget(result, responseBytes - 6000);
        items.push(result);
        bytes += size;
        remaining -= count;
        if (next?.truncated) {
          offset = next.offset;
          break;
        }
        offset = 0;
        revision = undefined;
      } catch (error) {
        items.push({ id: target.id, error: publicError(error, ctx.trace) });
        offset = 0;
        revision = undefined;
      }
    }
    return { items, has_more: source < targets.length,
      next_cursor: source < targets.length ? ctx.refs.cursor(binding, { source, offset, revision }) : undefined };
  }

  async folderList(input: Input<"folder_list">) {
    const ctx = this.context;
    const parent = input.parent_id ? ctx.parse(input.parent_id, "folder") : undefined;
    const accounts = await this.accounts("folder.read", input.account_ids, parent ? [parent] : []);
    const sources = accounts.filter(item => !parent || item.id === parent.account).map(account => ({ account, value: parent ?? null }));
    return this.page("folder_list", input, sources, async (source, limit, cursor) => {
      const page = await ctx.mail(source.account, provider => provider.listFolders({ parent: source.value ?? undefined, recursive: input.recursive, limit, cursor }));
      return ctx.folderRules(source.account, "read").length ? { ...page, items: page.items.map(folderWithoutCounts) } : page;
    });
  }

  async folderGet(input: Input<"folder_get">) {
    const { targets } = await this.references(input.folder_ids, "folder", "folder.read");
    const items = [];
    for (const item of targets) {
      try {
        const folder = await this.context.mail(item.account, provider => provider.folder(item.ref));
        items.push(this.context.folderRules(item.account, "read").length ? folderWithoutCounts(folder) : folder);
      }
      catch (error) { items.push({ id: item.id, error: publicError(error, this.context.trace) }); }
    }
    return { items };
  }

  async tagList(input: Input<"tag_list">) {
    const accounts = await this.accounts("folder.read", input.account_ids);
    return this.page("tag_list", input, accounts.map(account => ({ account, value: input.type ?? null })), (source, limit, cursor) =>
      this.context.mail(source.account, provider => provider.listTags({ type: input.type, cursor, limit })));
  }

  async attachmentList(input: Input<"attachment_list">) {
    const ctx = this.context;
    const { targets } = await this.references(input.message_ids, "message", "mail.read");
    return this.page("attachment_list", input, targets.map(item => ({ account: item.account, value: item.ref })), async (source, limit, cursor) => {
      const list = await ctx.mail(source.account, async provider => {
        await ctx.checkMessage(source.account, provider, source.value);
        return provider.attachments(source.value);
      });
      const offset = Number(cursor ?? 0);
      return { items: list.slice(offset, offset + limit).map(attachmentSummary), cursor: offset + limit < list.length ? String(offset + limit) : undefined };
    });
  }

  async attachmentGet(input: Input<"attachment_get">) {
    const ctx = this.context;
    const { targets } = await this.references(input.items.map(item => item.message_id), "message", "mail.read");
    const byId = new Map(targets.map(item => [item.id, item]));
    const cache = new Map<string, Attachment[]>();
    const output = [];
    const format = input.format ?? "resource";
    let bytes = input.budget?.max_bytes ?? maxBinary;
    let chars = input.budget?.max_chars ?? 10_000;
    for (const item of input.items) {
      const target = byId.get(item.message_id)!;
      const ref = ctx.parse(item.attachment_id, "attachment", target.account.id);
      try {
        if (format === "metadata") {
          let available = cache.get(item.message_id);
          if (!available) {
            available = await ctx.mail(target.account, async provider => {
              await ctx.checkMessage(target.account, provider, target.ref);
              return provider.attachments(target.ref);
            });
            cache.set(item.message_id, available);
          }
          const found = available.find(meta => meta.id === item.attachment_id);
          if (!found) missing();
          output.push(attachmentSummary(found));
        } else {
          if (bytes <= 0 || format === "text" && chars <= 0) throw new MailcpError("PAYLOAD_TOO_LARGE", "The requested output budget is exhausted.");
          const file = await ctx.mail(target.account, async provider => {
            await ctx.checkMessage(target.account, provider, target.ref);
            const data = await provider.attachment(target.ref, ref, bytes);
            await ctx.checkMessage(target.account, provider, target.ref);
            return data;
          });
          bytes -= file.data.byteLength;
          if (format === "resource") output.push({ id: item.attachment_id, ...(await download(ctx, target.account, item.message_id, file, this.jobId)) });
          else {
            if (!/^text\/|^application\/(json|xml)(?:;|$)/i.test(file.mimeType)) invalid("Only text attachments can use the text format.");
            const part = cut(new TextDecoder().decode(file.data), chars);
            chars -= part.content.length;
            output.push({ id: item.attachment_id, name: file.name.slice(0, 250), text: part.content, truncated: part.truncated });
          }
        }
      } catch (error) { output.push({ id: item.attachment_id, error: publicError(error, ctx.trace) }); }
    }
    return { items: output };
  }
}
