import { defaultReadFormats, defaultReadLimits, defaultSelectionTtl, type Input, type MessageFilter } from "../domain/input.ts";
import { displayAddress, type AccountRecord } from "../domain/account.ts";
import type { FolderRole, Message } from "../domain/model.ts";
import type { RefKind } from "../domain/references.ts";
import { allowsFolders } from "../domain/scopes.ts";
import { shorten } from "../domain/text.ts";
import { fileDigest, loadUpload } from "../storage/resources.ts";
import { mimeInput, mimeReview } from "../services/mime-input.ts";
import type { Context } from "../services/context.ts";
import type { Effect, Operation } from "../services/write.ts";
import { gmailImplicitRemovals } from "../providers/gmail.ts";
import type { ApprovalReview } from "../storage/jobs.ts";
import { approvalHtml, cleanHtml, maxBinary, reviewBody } from "../providers/mime.ts";

export type ReviewDetail = "draft" | "send" | "insert" | "metadata" | "text" | "html" | "raw" | "mime" | "mimeWrite" | "appendAttachments" | "resource" | "attachmentText"
  | "firstPage" | "continuation" | "defaultOrder" | "receivedAt" | "sentAt" | "asc" | "desc"
  | "headers" | "attachmentMetadata" | "noQuotes" | "markRead" | "markUnread" | "star" | "unstar" | "flag" | "unflag"
  | "low" | "normal" | "high" | "clearAttachments" | "replaceAttachments" | "clearLabels" | "clearCategories"
  | "clear" | "clearBody" | "clearSubject" | "replaceBody" | "replaceReceived" | "root" | "moveWithinMailbox" | "moveAcrossMailboxes";
export type ReviewValue = string | { role: FolderRole } | { checked: boolean } | { relation: NonNullable<MessageFilter["relation"]> }
  | { detail: ReviewDetail } | { file: string; name?: string };
export type ReviewField = { label: "account" | "from" | "senderHeader" | "to" | "cc" | "bcc" | "replyTo" | "query" | "subject" | "folder" | "destination" | "before" | "after"
  | "newSubject" | "name" | "color" | "attachments" | "originalAttachments" | "maxCount" | "labels" | "categories" | "thread" | "related" | "relation" | "excluded"
  | "read" | "starred" | "flagged" | "draft" | "answered" | "forwarded" | "hasAttachments" | "action" | "access" | "importance"
  | "addLabels" | "removeLabels" | "replaceLabels" | "addCategories" | "removeCategories" | "replaceCategories"
  | "sourceFolders" | "sourceFolder" | "parentFolder" | "implicitRemovals" | "selection" | "selectionSize" | "selectionPositions" | "selectionTtl"
  | "readPage" | "pageLimit" | "sort" | "totalChars" | "charsPerMessage" | "totalBytes"
  | "startMessage" | "startCharacter" | "startAttachment" | "messageKey" | "currentName" | "destinationMailbox" | "sourceMailbox";
  values: ReviewValue[] };
export interface ConfirmationPreview {
  action: string;
  count?: number;
  accounts: string[];
  fields: ReviewField[];
  entries: { title?: string; fields: ReviewField[]; body?: string; bodyTruncated?: boolean;
    htmlText?: string; htmlMarkup?: string; htmlTruncated?: boolean; calendarText?: string;
    quote?: string; quoteTruncated?: boolean; unavailable?: boolean }[];
  destructive: boolean;
  recursive: boolean;
  attachments: boolean;
  dryRun?: boolean;
  queryApproval?: boolean;
  targetPage?: { page: number; pages: number };
  mailboxGroups?: { page: number; pages: number; fields: ReviewField[][] };
}

const mailboxPageSize = 5;
const maxReviewAccounts = 10;

// A frozen selection can show filters and messages from disjoint mailboxes.
// Bound the combined set to ten accounts even when every token needs renewal.
export function targetPageSize(operation: Operation) {
  if (operation.tool === "trash_empty") {
    if (operation.args.folder_ids?.length && new Set(operation.args.account_ids).size > maxReviewAccounts) return mailboxPageSize;
  }
  if ("selector" in operation.args && operation.args.selector.type === "query") {
    const { filter, account_ids } = operation.args.selector;
    if (new Set(account_ids).size > maxReviewAccounts && (filter.folder_ids?.length || filter.label_ids?.length || filter.category_ids?.length)) {
      return mailboxPageSize;
    }
  }
  return maxReviewAccounts;
}

interface StoredPreview {
  mailAccounts?: string[];
  mailPage?: number;
  messagePosition?: { source: number; offset: number };
  attachmentOffset?: number;
  selectionSize?: number;
  selectionPositions?: number[];
  targets?: number;
  accounts?: string[];
  source_removal?: string;
  dry_run?: boolean;
  effects?: Effect[];
}

type FolderItem = ({ account_id: string; folder_id?: never } | { account_id?: never; folder_id: string }) & {
  parent_id?: string | null;
  name?: string;
};

function folderItems(operation: Operation): FolderItem[] | undefined {
  switch (operation.tool) {
    case "folder_create":
    case "folder_update":
    case "folder_move":
    case "folder_copy": return operation.args.items;
    case "folder_delete": return [...new Set(operation.args.folder_ids)].map(folder_id => ({ folder_id }));
  }
}

type TagItem = Input<"tag_create">["items"][number] | Input<"tag_update">["items"][number];

export async function confirmationPreview(ctx: Context, review: ApprovalReview,
  targetsPage?: { page: number; pages: number; refs: (string | null)[] }, requestedPage = 1, mailboxPage = 1): Promise<ConfirmationPreview> {
  const stored = review.preview as StoredPreview;
  const operation = "operation" in review ? review.operation : undefined;
  const read = "read" in review ? review.read : undefined;
  const query = "query" in review ? review.query : undefined;
  const action = operation?.tool ?? read?.tool ?? "message_search";
  const fields: ReviewField[] = [];
  const entries: ConfirmationPreview["entries"] = [];
  const accountIds = new Set<string>();
  const addressesByAccount = new Map<string, string>();
  const ambiguous = await ctx.accounts.ambiguousMailboxes(ctx.access.userId);
  const directoryAccounts = new Map<string, AccountRecord>();
  const preview: ConfirmationPreview = { action, count: stored.targets, accounts: stored.accounts ?? [], fields, entries,
    dryRun: stored.dry_run, queryApproval: Boolean(query),
    destructive: !query && (["trash_empty", "trash_purge"].includes(action) || Boolean(stored.source_removal)), recursive: false, attachments: false };

  function add(target: ReviewField[], label: ReviewField["label"], ...values: (ReviewValue | undefined | null)[]) {
    const present = values.filter((value): value is ReviewValue => Boolean(value));
    if (present.length) target.push({ label, values: present });
  }

  function bodyChange(detail: ReviewField[], preview?: string) {
    // An HTML override may consist entirely of images removed before writing.
    add(detail, "action", { detail: preview ? "replaceBody" : "clearBody" });
  }

  function visibleItems<T>(items: T[]) {
    const size = 5;
    const pages = Math.max(1, Math.ceil(items.length / size));
    const page = Math.min(pages, requestedPage);
    preview.count = items.length;
    preview.targetPage = { page, pages };
    return items.slice((page - 1) * size, page * size);
  }

  function mailboxLabel(id: string, address: string) {
    return ambiguous.has(id) && address !== id ? address + " #" + id : address;
  }

  // Only pair a stored address with an ID that belongs to this approval.
  function includeStoredMailbox(id: string) {
    const address = ambiguous.get(id);
    if (address && preview.accounts.includes(address)) addressesByAccount.set(id, address);
  }
  for (const id of stored.mailAccounts ?? []) includeStoredMailbox(id);

  const addressRequests = new Map<string, Promise<string>>();
  async function accountAddress(id: string) {
    if (!addressesByAccount.has(id) && !addressRequests.has(id)) {
      addressRequests.set(id, ctx.require(id, ["account.read"], false).then(account => account.address, () => id));
    }
    const address = addressesByAccount.get(id) ?? await addressRequests.get(id)!;
    addressesByAccount.set(id, address);
    return mailboxLabel(id, address);
  }

  function refLabel(id: string, kind: RefKind) {
    const ref = ctx.refs.parse(id, kind);
    accountIds.add(ref.account);
    return ref.parts.join(" / ");
  }

  const catalogs = new Map<string, Map<string, string>>();
  async function tagNames(ids: string[]) {
    const names: string[] = [];
    for (const id of ids) {
      const ref = ctx.refs.parse(id, "tag");
      accountIds.add(ref.account);
      let catalog = catalogs.get(ref.account);
      if (!catalog) {
        catalog = new Map();
        catalogs.set(ref.account, catalog);
        try {
          const account = directoryAccounts.get(ref.account) ?? await ctx.require(ref.account, ["account.read"], false);
          addressesByAccount.set(account.id, account.address);
          // Outlook and IMAP already use the category name or keyword as the native ID.
          if (account.provider === "gmail" && account.status === "active") {
            const { items } = await ctx.mail(account, provider => provider.listTags({ limit: Number.MAX_SAFE_INTEGER }));
            for (const tag of items) catalog.set(tag.id, tag.name);
          }
        } catch { /* Fall back to the signed reference's native label ID. */ }
      }
      names.push(catalog.get(id) ?? ref.parts.join(" / "));
    }
    return names;
  }

  async function showTags(items: TagItem[]) {
    for (const item of visibleItems(items)) {
      const detail: ReviewField[] = [];
      const id = "tag_id" in item ? ctx.refs.parse(item.tag_id, "tag").account : item.account_id;
      accountIds.add(id);
      const current = "tag_id" in item ? await tagNames([item.tag_id]) : [];
      add(detail, "account", await accountAddress(id));
      add(detail, "currentName", ...current);
      add(detail, "type" in item ? item.type === "label" ? "labels" : "categories" : "name", item.name);
      add(detail, "color", item.color);
      entries.push({ fields: detail });
    }
  }

  const readAccounts = new Map<string, ReturnType<Context["require"]>>();
  async function visibleReadAccounts() {
    const ids = new Set((targetsPage?.refs ?? []).flatMap(ref => ref ? [ctx.refs.parse(ref, "message").account] : []));
    const accounts = await ctx.readResultAccounts([...ids], false);
    for (const account of accounts) readAccounts.set(account.id, Promise.resolve(account));
    return accounts;
  }

  async function readAccount(id: string) {
    accountIds.add(id);
    if (!readAccounts.has(id)) readAccounts.set(id, ctx.require(id, ["mail.read"]));
    const account = await readAccounts.get(id)!;
    addressesByAccount.set(account.id, account.address);
    return account;
  }

  async function reviewMessages(ids: (string | null)[], attachments = false) {
    const messages = new Map<string, Pick<Message, "subject" | "attachments">>();
    const sources = [...new Set(ids)].flatMap(id => id ? [{ id, ref: ctx.refs.parse(id, "message") }] : []);
    const groups = Map.groupBy(sources, source => source.ref.account);
    await Promise.all([...groups].map(async ([id, group]) => {
      const account = await readAccount(id).catch(() => undefined);
      if (!account) return;
      if (account.provider === "imap") {
        const rows = await ctx.mail(account, async provider => provider.reviewMessages?.(group.map(item => item.ref), attachments, async (ids, directory) => {
          const rules = await ctx.messageReadRules(account, directory, ids.map(id => [id]), { refreshNames: true, refreshRoles: true });
          return new Set(ids.filter(id => allowsFolders(rules, [id])));
        })).catch(() => []);
        if (rows) {
          rows.forEach((message, i) => { if (message) messages.set(group[i].id, message); });
          return;
        }
      }
      const readOne = async ({ id, ref }: typeof group[number]) => {
        const message = await ctx.mail(account, provider => ctx.readMessage(account, provider, ref, { format: "metadata", attachments })).catch(() => undefined);
        if (message) messages.set(id, message);
      };
      if (attachments) {
        for (const item of group) await readOne(item);
      } else await Promise.all(group.map(readOne));
    }));
    return messages;
  }

  async function fileViews(items: Input<"attachment_get">["items"], includeSubject = true) {
    const files = items.map(item => {
      const message = ctx.refs.parse(item.message_id, "message");
      const value: { file: string; name?: string } = { file: ctx.refs.hash("review-file", [item.message_id, item.attachment_id]).slice(0, 10) };
      return { item, message, source: message.account, title: undefined as string | undefined, value };
    });
    await Promise.all([...Map.groupBy(files, file => file.source)].map(async ([id, group]) => {
      const account = await readAccount(id).catch(() => undefined);
      if (!account) return;
      if (account.provider === "outlook") {
        const valid = group.flatMap(file => {
          try {
            return [{ file, message: file.message, ref: ctx.parse(file.item.attachment_id, "attachment", id) }];
          } catch { return []; }
        });
        if (!valid.length) return;
        const restricted = ctx.folderRules(account, "read").length > 0;
        const rows = await ctx.mail(account, async provider => provider.reviewAttachments?.(valid, includeSubject, restricted
          ? async (ids, directory) => {
            const rules = await ctx.messageReadRules(account, directory, ids.map(folder => [folder]), { refreshNames: true });
            return new Set(ids.filter(folder => allowsFolders(rules, [folder])));
          } : undefined)).catch(() => undefined);
        rows?.forEach((row, index) => {
          if (!row) return;
          const { file } = valid[index];
          file.title = shorten(row.subject, 250);
          file.value.name = row.name;
        });
        return;
      }
      const messages = await reviewMessages(group.map(file => file.item.message_id), true);
      for (const file of group) {
        const message = messages.get(file.item.message_id);
        file.title = message && shorten(message.subject ?? "", 250);
        file.value.name = message?.attachments?.find(entry => entry.id === file.item.attachment_id)?.name;
      }
    }));
    return files;
  }

  async function prepareDirectories(scope: ReadonlySet<string>, selected: ReadonlySet<string> = scope) {
    const authorized = [...scope].filter(id => ctx.access.scopes.get(id)?.has("account.read") && ctx.access.scopes.get(id)?.has("folder.read"));
    const accounts = await ctx.accounts.requireMany(ctx.access,
      authorized.map(accountId => ({ accountId, scopes: ["account.read", "folder.read"] })), false);
    for (const account of accounts) {
      addressesByAccount.set(account.id, account.address);
      directoryAccounts.set(account.id, account);
    }
    // One credential batch, then one quota reservation and two renewal queries per account.
    await ctx.prepareSearchCredentials(accounts.filter(account => selected.has(account.id)), 32, 40);
  }

  async function folderPaths(ids: string[]) {
    const folders = [...new Set(ids)].map(id => ctx.refs.parse(id, "folder"));
    const groups = Map.groupBy(folders, ref => ref.account);
    const names = new Map<string, string>();
    for (const [accountId, refs] of groups) {
      accountIds.add(accountId);
      try {
        const account = directoryAccounts.get(accountId) ?? await ctx.require(accountId, ["folder.read"], false);
        addressesByAccount.set(accountId, account.address);
        if (account.status !== "active") continue;
        const paths = await ctx.mail(account, provider => provider.folderPaths(refs));
        for (const [id, name] of paths) names.set(id, name);
      } catch { /* identifiers remain available if the provider cannot resolve names */ }
    }
    return (id: string) => names.get(id) || refLabel(id, "folder");
  }

  async function showFolders(items: FolderItem[]) {
    const visible = visibleItems(items);
    const path = await folderPaths(visible.flatMap(item => [item.folder_id, item.parent_id].filter((id): id is string => !!id)));
    const owner = (item: FolderItem) => item.account_id ?? ctx.refs.parse(item.folder_id, "folder").account;
    const multiple = new Set(items.map(owner)).size > 1;
    for (const item of visible) {
      const id = owner(item);
      accountIds.add(id);
      const detail: ReviewField[] = [];
      if (multiple) add(detail, "account", await accountAddress(id));
      if (item.folder_id) add(detail, "sourceFolder", path(item.folder_id));
      if (action === "folder_create" || action === "folder_move" || action === "folder_copy") {
        add(detail, "parentFolder", item.parent_id ? path(item.parent_id) : { detail: "root" });
      }
      add(detail, "name", item.name);
      entries.push({ fields: detail });
    }
  }

  async function filterView(filter: MessageFilter, excluded?: string[]) {
    const scope = stored.mailAccounts && new Set(stored.mailAccounts);
    const groups = new Map<string, { folders: string[]; labels: string[]; categories: string[]; excluded: string[] }>();
    for (const [key, kind, ids] of [
      ["folders", "folder", filter.folder_ids], ["labels", "tag", filter.label_ids],
      ["categories", "tag", filter.category_ids], ["excluded", "message", excluded],
    ] as const) {
      for (const id of ids ?? []) {
        const { account } = ctx.refs.parse(id, kind);
        if (scope && !scope.has(account)) continue;
        const group = groups.get(account) ?? { folders: [], labels: [], categories: [], excluded: [] };
        group[key].push(id);
        groups.set(account, group);
      }
    }
    if (!stored.accounts) for (const id of scope ?? filter.account_ids ?? []) accountIds.add(id);
    add(fields, "query", filter.query);
    add(fields, "subject", filter.subject);
    add(fields, "from", ...filter.from ?? []);
    add(fields, "to", ...filter.to ?? []);
    add(fields, "cc", ...filter.cc ?? []);
    add(fields, "before", filter.before);
    add(fields, "after", filter.after);
    add(fields, "folder", ...(filter.folder_roles ?? []).map(role => ({ role })));
    const order = scope ?? new Set(filter.account_ids ?? [...groups.keys()].sort());
    for (const id of order) includeStoredMailbox(id);
    // Resolve only the displayed groups. Every mailbox can need credentials,
    // a quota reservation and several upstream calls for its folder hierarchy.
    const grouped = [...order].filter(id => groups.has(id));
    const size = mailboxPageSize;
    const pages = Math.max(1, Math.ceil(grouped.length / size));
    const page = Math.min(pages, mailboxPage);
    const visible = grouped.slice((page - 1) * size, page * size);
    if (order.size > 1 && grouped.length) preview.mailboxGroups = { page, pages, fields: [] };
    if (order.size > size || targetsPage && order.size > 1) {
      // The mailbox list and the frozen message list can have different page counts.
      // Share credentials and budget only for the two slices being displayed.
      const selected = new Set(visible.filter(id => {
        const group = groups.get(id)!;
        return group.folders.length || group.labels.length || group.categories.length;
      }));
      for (const account of await visibleReadAccounts()) selected.add(account.id);
      await prepareDirectories(order, selected);
    }
    for (const account of visible) {
      const group = groups.get(account)!;
      const detail: ReviewField[] = [];
      const path = await folderPaths(group.folders);
      const labels = await tagNames(group.labels);
      const categories = await tagNames(group.categories);
      if (preview.mailboxGroups) add(detail, "account", await accountAddress(account));
      add(detail, "folder", ...group.folders.map(path));
      add(detail, "labels", ...labels);
      add(detail, "categories", ...categories);
      add(detail, "excluded", ...group.excluded.map(id => refLabel(id, "message")));
      if (preview.mailboxGroups) preview.mailboxGroups.fields.push(detail);
      else fields.push(...detail);
    }
    const source = filter.thread_id ?? filter.related_to;
    if (source) {
      const ref = ctx.refs.parse(source, filter.thread_id ? "thread" : "message");
      if (!scope || scope.has(ref.account)) {
        add(fields, "sourceMailbox", await accountAddress(ref.account));
        add(fields, filter.thread_id ? "thread" : "related", ref.parts.join(" / "));
        add(fields, "relation", filter.relation && { relation: filter.relation });
      }
    }
    const flags = [["is_read", "read"], ["is_starred", "starred"], ["is_flagged", "flagged"], ["is_draft", "draft"],
      ["is_answered", "answered"], ["is_forwarded", "forwarded"], ["has_attachments", "hasAttachments"]] as const;
    for (const [flag, label] of flags) if (filter[flag] !== undefined) add(fields, label, { checked: filter[flag] });
  }

  async function selectorView(selector: NonNullable<typeof query>) {
    await filterView({ ...selector.filter, account_ids: selector.account_ids }, selector.exclude_ids);
    if (selector.max_count !== undefined) add(fields, "maxCount", String(selector.max_count));
  }

  let targetRefs = targetsPage?.refs;
  // An edit can keep different inline images on each target. Page the saved
  // body previews in exactly the same order as the deduplicated message IDs.
  const editEffects = operation?.tool === "message_update" && stored.effects?.length ? stored.effects : undefined;
  const targetBodies = editEffects && editEffects.length > 1 && !editEffects[0].attachments ? visibleItems(editEffects) : undefined;
  if (targetsPage) preview.targetPage = { page: targetsPage.page, pages: targetsPage.pages };
  if (query) await selectorView(query);
  if (read) {
    if (read.tool === "message_search") add(fields, "query", read.input.query);
    if (read.tool === "message_list" || read.tool === "message_search") {
      await filterView(read.input.filter ?? {});
      const { cursor, limit } = read.input;
      add(fields, "readPage", { detail: cursor ? "continuation" : "firstPage" },
        stored.mailPage ? String(stored.mailPage) : undefined, cursor && "#" + ctx.refs.hash("review-page", cursor).slice(0, 10));
      add(fields, "pageLimit", String(limit ?? defaultReadLimits.page));
      const sort = read.tool === "message_list" && read.input.sort;
      if (sort) add(fields, "sort", { detail: sort.field === "received_at" ? "receivedAt" : "sentAt" }, { detail: sort.order });
      else add(fields, "sort", { detail: "defaultOrder" });
    } else if (read.tool === "message_get" || read.tool === "attachment_list") {
      const { source, offset } = stored.messagePosition ?? { source: 0, offset: 0 };
      targetRefs = visibleItems([...new Set(read.input.message_ids)].slice(source));
      if (source) add(fields, "startMessage", String(source + 1));
      if (offset) add(fields, read.tool === "message_get" ? "startCharacter" : "startAttachment", String(offset + 1));
      if (read.tool === "message_get") {
        const format = read.input.format ?? defaultReadFormats.message_get;
        const details: ReviewDetail[] = [format];
        if (format !== "raw" && format !== "mime") {
          if (read.input.include_headers) details.push("headers");
          if (read.input.include_attachment_metadata) details.push("attachmentMetadata");
          if (format === "text" && read.input.include_quoted_text === false) details.push("noQuotes");
        }
        add(fields, "access", ...details.map(detail => ({ detail })));
        if (format === "text" || format === "html" || format === "mime") {
          const mimeLimit = format === "mime" ? defaultReadLimits.mimeChars : undefined;
          add(fields, "totalChars", String(read.input.budget?.max_total_chars ?? mimeLimit ?? defaultReadLimits.totalChars));
          add(fields, "charsPerMessage", String(read.input.budget?.max_chars_per_message ?? mimeLimit ?? defaultReadLimits.charsPerMessage));
        }
        preview.attachments = format === "raw" || format === "mime";
      } else add(fields, "pageLimit", String(read.input.limit ?? defaultReadLimits.page));
    } else if (read.tool === "attachment_get") {
      const files = read.input.items.slice(stored.attachmentOffset ?? 0);
      const visible = await fileViews(visibleItems(files));
      const multiple = (stored.mailAccounts?.length ?? new Set(visible.map(file => file.source)).size) > 1;
      for (const { source, title, value } of visible) {
        const detail: ReviewField[] = [];
        if (multiple || ambiguous.has(source)) add(detail, "sourceMailbox", await accountAddress(source));
        add(detail, "attachments", value);
        entries.push({ title, fields: detail });
      }
      const format = read.input.format ?? defaultReadFormats.attachment_get;
      add(fields, "access", { detail: format === "text" ? "attachmentText" : format });
      if (stored.attachmentOffset) add(fields, "startAttachment", String(stored.attachmentOffset + 1));
      if (format !== "metadata") add(fields, "totalBytes", String(read.input.budget?.max_bytes ?? maxBinary));
      if (format === "text") add(fields, "totalChars", String(read.input.budget?.max_chars ?? defaultReadLimits.attachmentChars));
      preview.attachments = format !== "metadata";
    } else if (read.tool === "selection_get") {
      add(fields, "selection", read.input.selection_id);
    } else if (read.tool === "selection_create") {
      const selector = read.input.selector;
      if (selector.type !== "selection") add(fields, "selectionTtl", String(read.input.ttl ?? defaultSelectionTtl));
      if (selector.type === "query") await selectorView(selector);
      if (selector.type === "ids") targetRefs = visibleItems([...new Set(selector.message_ids)]);
      if (selector.type === "selection") add(fields, "selection", selector.selection_id);
    }
    if (stored.selectionSize !== undefined) add(fields, "selectionSize", String(stored.selectionSize));
    const positions = stored.selectionPositions;
    if (positions?.length) {
      // Duplicate candidates can leave gaps in the saved ordinals.
      const ranges: string[] = [];
      for (let i = 0; i < positions.length; i++) {
        const first = positions[i];
        while (positions[i + 1] === positions[i] + 1) i++;
        ranges.push(first === positions[i] ? String(first) : `${first}–${positions[i]}`);
      }
      add(fields, "selectionPositions", ...ranges);
    }
  }

  let perItemActions: ("draft" | "send" | "insert")[] | undefined;
  const moveTarget = operation?.tool === "message_move" && "folder_id" in operation.args.destination
    ? ctx.refs.parse(operation.args.destination.folder_id, "folder") : undefined;
  if (operation) {
    const { args } = operation;
    if (operation.tool === "message_create" || operation.tool === "message_reply" || operation.tool === "message_forward") {
      const modes = operation.args.items.map(item => item.action);
      if (new Set(modes).size > 1) perItemActions = modes;
      else if (operation.tool === "message_create") preview.action = modes[0];
      else add(fields, "action", { detail: modes[0] });
    }
    if ("account_ids" in args) for (const id of args.account_ids) accountIds.add(id);
    if ("selector" in args && args.selector.type === "query") {
      await selectorView(args.selector);
    }
    if ("selector" in args && args.selector.type === "selection") add(fields, "selection", args.selector.selection_id);
    if ("selector" in args && args.selector.type === "ids") targetRefs = visibleItems([...new Set(args.selector.message_ids)]);
    const destination = "destination" in args ? args.destination : undefined;
    const sources = operation.tool === "message_move" ? operation.args.source_folder_ids ?? [] : [];
    const path = await folderPaths(destination && "folder_id" in destination ? [...sources, destination.folder_id] : sources);
    if (operation.tool === "message_move" && operation.args.source_folder_ids) {
      const { source_folder_ids: sources, destination } = operation.args;
      add(fields, "sourceFolders", ...sources.map(path));
      const target = "folder_role" in destination ? destination.folder_role : moveTarget;
      const sourceId = ctx.refs.parse(sources[0], "folder").account;
      if (typeof target === "string" || target?.account === sourceId) {
        const account = await ctx.require(sourceId, ["account.read"], false).catch(() => undefined);
        if (account?.provider === "gmail") {
          const extra = gmailImplicitRemovals(target).filter(label => !sources.includes(ctx.refs.id(sourceId, "folder", label)));
          add(fields, "implicitRemovals", ...extra);
        }
      }
    }
    if (destination) {
      if (moveTarget) add(fields, "destinationMailbox", await accountAddress(moveTarget.account));
      add(fields, "destination", "folder_role" in destination ? { role: destination.folder_role } : path(destination.folder_id));
    } else if (operation.tool === "trash_empty") {
      const { account_ids, folder_ids } = operation.args;
      await filterView({ account_ids, folder_ids, folder_roles: folder_ids ? undefined : ["trash"] });
    } else if (operation.tool === "message_delete") {
      add(fields, "destination", { role: "trash" });
    }
    if (operation.tool === "folder_delete") preview.recursive = operation.args.recursive === true;
    if (operation.tool === "message_update") {
      for (const [changes, append, remove, replace, clear] of [
        [operation.args.labels, "addLabels", "removeLabels", "replaceLabels", "clearLabels"],
        [operation.args.categories, "addCategories", "removeCategories", "replaceCategories", "clearCategories"],
      ] as const) {
        if (!changes) continue;
        if (changes.add) add(fields, append, ...await tagNames(changes.add));
        if (changes.remove) add(fields, remove, ...await tagNames(changes.remove));
        if (changes.replace?.length) add(fields, replace, ...await tagNames(changes.replace));
        if (changes.replace?.length === 0) add(fields, "action", { detail: clear });
      }
    }
    if (operation.tool === "message_update" && operation.args.set) {
      const set = operation.args.set;
      add(fields, "action",
        set.is_read === undefined ? undefined : { detail: set.is_read ? "markRead" : "markUnread" },
        set.is_starred === undefined ? undefined : { detail: set.is_starred ? "star" : "unstar" },
        set.is_flagged === undefined ? undefined : { detail: set.is_flagged ? "flag" : "unflag" });
      if (set.importance) add(fields, "importance", { detail: set.importance });
    }
    if (operation.tool === "message_update" && operation.args.content) {
      const content = operation.args.content;
      const accountId = operation.args.selector.type === "ids" ? ctx.refs.parse(operation.args.selector.message_ids[0], "message").account : "";
      const raw = content.mime && await mimeInput(ctx, accountId, content.mime);
      const review = raw && mimeReview(raw);
      const body = review?.body.content ?? (targetBodies ? undefined : editEffects?.[0].body_preview ?? (content.body && reviewBody(content.body)));
      const detail: ReviewField[] = [];
      if (operation.args.replace_received) add(detail, "action", { detail: "replaceReceived" });
      if (raw && review) {
        add(detail, "action", { detail: "mimeWrite" });
        add(detail, "from", ...raw.from.map(displayAddress));
        add(detail, "senderHeader", ...raw.sender.map(displayAddress));
        add(detail, "subject", raw.draft.subject);
        add(detail, "replyTo", ...raw.draft.replyTo?.map(displayAddress) ?? []);
        add(detail, "attachments", ...review.files);
      }
      if (content.from) add(detail, "from", displayAddress(content.from));
      for (const key of ["to", "cc", "bcc"] as const) {
        const addresses = raw?.draft[key] ?? content[key];
        if (addresses?.length) add(detail, key, ...addresses.map(displayAddress));
        else if (addresses) add(detail, key, { detail: "clear" });
      }
      if (content.subject === "") add(detail, "action", { detail: "clearSubject" });
      else add(detail, operation.args.replace_received ? "subject" : "newSubject", content.subject);
      if (content.body && !targetBodies) bodyChange(detail, body);
      if (content.attachments) {
        add(detail, "action", { detail: raw ? "appendAttachments" : content.attachments.length ? "replaceAttachments" : "clearAttachments" });
        const existing = await fileViews(content.attachments.filter(item => item.source === "existing"), false);
        const values: ReviewValue[] = [];
        for (const [index, item] of content.attachments.entries()) {
          const reviewed = editEffects?.[0].attachments?.[index];
          if (item.source === "existing") {
            // The current folder check still controls whether the saved name is visible.
            const { value } = existing.shift()!;
            if (value.name !== undefined && reviewed) value.name = reviewed;
            values.push(value);
          } else if (reviewed) values.push(reviewed);
          else {
            const file = await loadUpload(ctx, accountId, item.file_id);
            values.push(file.name + " · SHA-256 " + fileDigest(file.data).slice(0, 16));
          }
        }
        add(detail, "attachments", ...values);
      }
      const markup = review?.htmlMarkup ?? (targetBodies ? undefined : editEffects?.[0].html_markup ??
        (content.body?.type === "html" ? approvalHtml(cleanHtml(content.body.content)) : undefined));
      if (detail.length) entries.push({ fields: detail, body: shorten(body, 1000),
        calendarText: review?.calendar, htmlMarkup: shorten(markup, 4000), htmlTruncated: editEffects?.[0].html_truncated ?? (markup?.length ?? 0) > 4000,
        bodyTruncated: editEffects?.[0].body_truncated ?? (body?.length ?? 0) > 1000 });
    }
    const folders = folderItems(operation);
    if (folders) await showFolders(folders);
    if (operation.tool === "tag_create" || operation.tool === "tag_update") await showTags(operation.args.items);
    if (operation.tool === "tag_delete") await showTags([...new Set(operation.args.tag_ids)].map(tag_id => ({ tag_id })));
  }

  if (stored.effects?.length && !editEffects) {
    const created = operation?.tool === "message_create" ? operation.args.items : [];
    const sendIds = operation?.tool === "message_send" ? [...new Set(operation.args.message_ids)] : [];
    // Keep original indexes across pages: actions, attachment references and effects are parallel arrays.
    const indexed = [...stored.effects.entries()];
    const paged = created.some(item => item.action === "insert" && item.destination && "folder_id" in item.destination);
    const visible = paged ? visibleItems(indexed) : indexed;
    const ids = visible.flatMap(([index]) => {
      const destination = created[index]?.destination;
      return destination && "folder_id" in destination ? [destination.folder_id] : [];
    });
    if (paged) {
      for (const item of created) includeStoredMailbox(item.account_id);
      const selected = new Set(ids.map(id => ctx.refs.parse(id, "folder").account));
      if (selected.size > 1) await prepareDirectories(selected);
    }
    const path = await folderPaths(ids);
    for (const [index, effect] of visible) {
      const detail: ReviewField[] = [];
      if (perItemActions) add(detail, "action", { detail: perItemActions[index] });
      const item = created[index];
      const original = operation?.tool === "message_reply" || operation?.tool === "message_forward"
        ? operation.args.items[index].message_id : sendIds[index];
      const mailbox = item?.account_id ?? (original && ctx.refs.parse(original, "message").account);
      if (mailbox && (effect.senderMailbox || ambiguous.has(mailbox))) {
        if (effect.senderMailbox) addressesByAccount.set(mailbox, effect.senderMailbox);
        else includeStoredMailbox(mailbox);
        add(detail, "account", await accountAddress(mailbox));
      }
      if (item?.action === "insert") {
        const destination = item.destination ?? { folder_role: "inbox" };
        add(detail, "destination", "folder_role" in destination ? { role: destination.folder_role } : path(destination.folder_id));
      }
      if (effect.mime) add(detail, "action", { detail: "mimeWrite" });
      add(detail, "from", ...effect.authors ?? [displayAddress({ address: effect.account, name: effect.senderName })]);
      add(detail, "senderHeader", effect.senderHeader);
      if (item?.action === "insert") add(detail, "read", { checked: item.is_read === true });
      const overrides = operation?.tool === "message_send" ? operation.args.content : undefined;
      for (const key of ["to", "cc", "bcc"] as const) {
        if (overrides?.[key]?.length === 0) add(detail, key, { detail: "clear" });
        else add(detail, key, ...effect[key] ?? []);
      }
      if (overrides?.subject === "") add(detail, "action", { detail: "clearSubject" });
      if (overrides?.body) bodyChange(detail, effect.body_preview);
      add(detail, "replyTo", ...effect.replyTo ?? []);
      const references = operation?.tool === "message_create" || operation?.tool === "message_reply" || operation?.tool === "message_forward"
        ? operation.args.items[index].attachments : undefined;
      if (effect.mime && references?.length) add(detail, "action", { detail: "appendAttachments" });
      const files = effect.attachments?.map((name, i) => {
        const ref = references?.[i];
        const file = ref?.source === "existing" ? ctx.refs.hash("review-file", [ref.message_id, ref.attachment_id]).slice(0, 10) : effect.draftFiles?.[i];
        return file ? { file, name } : name;
      });
      add(detail, "attachments", ...files ?? []);
      add(detail, "originalAttachments", ...effect.original_attachments?.map((name, i) => {
        const file = effect.originalFiles?.[i];
        return file ? { file, name } : name;
      }) ?? []);
      entries.push({ title: effect.subject, fields: detail, body: effect.body_preview, bodyTruncated: effect.body_truncated,
        htmlMarkup: effect.html_markup, htmlText: effect.html_preview, htmlTruncated: effect.html_truncated, calendarText: effect.calendar_preview,
        quote: effect.quote_preview, quoteTruncated: effect.quote_truncated });
    }
  } else if (targetRefs) {
    // Saved selections have no filterView to batch the visible targets with.
    if (targetsPage && operation && "selector" in operation.args && operation.args.selector.type === "selection") {
      const accounts = await visibleReadAccounts();
      if (accounts.length > 1) await ctx.prepareSearchCredentials(accounts, 32, 40);
    }
    const messages = await reviewMessages(targetRefs);
    entries.push(...await Promise.all(targetRefs.map(async (id, index) => {
      const detail: ReviewField[] = [];
      if (!id) return { fields: detail, unavailable: true };
      add(detail, "messageKey", ctx.refs.hash("review-message", id).slice(0, 10));
      const message = messages.get(id);
      const source = ctx.refs.parse(id, "message").account;
      add(detail, moveTarget ? "sourceMailbox" : "account", await accountAddress(source));
      if (moveTarget) add(detail, "action", { detail: source === moveTarget.account ? "moveWithinMailbox" : "moveAcrossMailboxes" });
      const edit = targetBodies?.[index];
      if (edit) bodyChange(detail, edit.body_preview);
      return { title: message && shorten(message.subject ?? "", 250), fields: detail, unavailable: !message,
        htmlMarkup: edit?.html_markup, htmlTruncated: edit?.html_truncated,
        body: edit?.body_preview, bodyTruncated: edit?.body_truncated };
    })));
  }
  await ctx.finishSearch();
  await Promise.all([...accountIds].map(async id => {
    if (addressesByAccount.has(id)) return;
    const account = await ctx.require(id, ["account.read"], false).catch(() => undefined);
    if (account) addressesByAccount.set(id, account.address);
  }));
  const identified = new Set<string>();
  const labels = [...addressesByAccount].map(([id, address]) => {
    if (ambiguous.has(id)) identified.add(address);
    return mailboxLabel(id, address);
  });
  preview.accounts = [...new Set([...preview.accounts.filter(address => !identified.has(address)), ...labels])];
  return preview;
}
