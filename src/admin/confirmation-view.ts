import type { MessageFilter } from "../domain/input.ts";
import type { FolderRole } from "../domain/model.ts";
import type { Ref, RefKind } from "../domain/references.ts";
import type { Context } from "../services/context.ts";
import type { ApprovalReview } from "../storage/jobs.ts";
import { shorten } from "../services/budgets.ts";
import { presentBody } from "../providers/mime.ts";

export type ReviewValue = string | { role: FolderRole } | { checked: boolean } | { relation: NonNullable<MessageFilter["relation"]> };
export type ReviewField = { label: "account" | "from" | "to" | "cc" | "bcc" | "query" | "subject" | "folder" | "destination" | "before" | "after"
  | "name" | "color" | "attachments" | "originalAttachments" | "maxCount" | "labels" | "categories" | "thread" | "related" | "relation" | "excluded"
  | "read" | "starred" | "flagged" | "draft" | "answered" | "forwarded" | "hasAttachments";
  values: ReviewValue[] };
export interface ConfirmationPreview {
  action: string;
  count?: number;
  accounts: string[];
  fields: ReviewField[];
  entries: { title?: string; fields: ReviewField[]; body?: string; bodyTruncated?: boolean;
    quote?: string; quoteTruncated?: boolean; unavailable?: boolean }[];
  destructive: boolean;
  recursive: boolean;
  attachments: boolean;
  dryRun?: boolean;
  queryApproval?: boolean;
  targetPage?: { page: number; pages: number };
}

interface StoredPreview {
  targets?: number;
  sample?: string[];
  accounts?: string[];
  source_removal?: string;
  dry_run?: boolean;
  effects?: { account: string; recipient?: string[]; to?: string[]; cc?: string[]; bcc?: string[]; subject?: string; body_preview?: string;
    body_truncated?: boolean; quote_preview?: string; quote_truncated?: boolean; attachments?: string[]; original_attachments?: string[] }[];
}

const kinds = ["message", "folder", "tag"] as const;
function reference(ctx: Context, id: string) {
  for (const kind of kinds) {
    try { return ctx.refs.parse(id, kind); } catch { /* references are typed */ }
  }
}

export async function confirmationPreview(ctx: Context, review: ApprovalReview,
  targetsPage?: { page: number; pages: number; refs: (string | null)[] }): Promise<ConfirmationPreview> {
  const stored = review.preview as StoredPreview;
  const operation = "operation" in review ? review.operation : undefined;
  const read = "read" in review ? review.read : undefined;
  const query = "query" in review ? review.query : undefined;
  const action = operation?.tool ?? read?.tool ?? "message_search";
  const fields: ReviewField[] = [];
  const entries: ConfirmationPreview["entries"] = [];
  const accountIds = new Set<string>();
  const preview: ConfirmationPreview = { action, count: stored.targets, accounts: stored.accounts ?? [], fields, entries,
    dryRun: stored.dry_run, queryApproval: Boolean(query),
    destructive: !query && (["trash_empty", "trash_purge"].includes(action) || Boolean(stored.source_removal)), recursive: false, attachments: false };

  function add(target: ReviewField[], label: ReviewField["label"], ...values: (ReviewValue | undefined | null)[]) {
    const present = values.filter((value): value is ReviewValue => Boolean(value));
    if (present.length) target.push({ label, values: present });
  }

  async function title(ref: Ref<RefKind>) {
    accountIds.add(ref.account);
    try {
      const account = await ctx.require(ref.account, ["account.read"], false);
      return await ctx.mail(account, async provider => {
        if (ref.kind === "message") return shorten((await provider.message(ref as Ref<"message">, { format: "metadata" })).subject, 250);
        if (ref.kind === "folder") {
          const names = await provider.folderNames([ref as Ref<"folder">]);
          return names.get(ctx.refs.id(ref.account, "folder", ...ref.parts));
        }
        const id = ctx.refs.id(ref.account, "tag", ...ref.parts);
        return (await provider.listTags({ limit: 100 })).items.find(tag => tag.id === id)?.name;
      });
    } catch { return undefined; }
  }

  function refLabel(id: string, kind: RefKind) {
    const ref = ctx.refs.parse(id, kind);
    accountIds.add(ref.account);
    return ref.parts.join(" / ");
  }

  async function folderNames(ids: string[]) {
    const groups = new Map<string, Ref<"folder">[]>();
    for (const id of ids) {
      const ref = ctx.refs.parse(id, "folder");
      accountIds.add(ref.account);
      const group = groups.get(ref.account) ?? [];
      group.push(ref);
      groups.set(ref.account, group);
    }
    const names = new Map<string, string>();
    for (const [accountId, refs] of groups) {
      try {
        const account = await ctx.require(accountId, ["folder.read"], false);
        for (const [id, name] of await ctx.mail(account, provider => provider.folderNames(refs))) names.set(id, name);
      } catch { /* identifiers remain available if the provider cannot resolve names */ }
    }
    return ids.map(id => names.get(id) || refLabel(id, "folder"));
  }

  async function filterView(filter: MessageFilter) {
    for (const id of filter.account_ids ?? []) accountIds.add(id);
    add(fields, "query", filter.query);
    add(fields, "subject", filter.subject);
    add(fields, "from", ...filter.from ?? []);
    add(fields, "to", ...filter.to ?? []);
    add(fields, "cc", ...filter.cc ?? []);
    add(fields, "before", filter.before);
    add(fields, "after", filter.after);
    add(fields, "folder", ...(filter.folder_roles ?? []).map(role => ({ role })), ...await folderNames(filter.folder_ids ?? []));
    add(fields, "labels", ...(filter.label_ids ?? []).map(id => refLabel(id, "tag")));
    add(fields, "categories", ...(filter.category_ids ?? []).map(id => refLabel(id, "tag")));
    add(fields, "thread", filter.thread_id && refLabel(filter.thread_id, "thread"));
    add(fields, "related", filter.related_to && refLabel(filter.related_to, "message"));
    add(fields, "relation", filter.relation && { relation: filter.relation });
    const flags = [["is_read", "read"], ["is_starred", "starred"], ["is_flagged", "flagged"], ["is_draft", "draft"],
      ["is_answered", "answered"], ["is_forwarded", "forwarded"], ["has_attachments", "hasAttachments"]] as const;
    for (const [flag, label] of flags) if (filter[flag] !== undefined) add(fields, label, { checked: filter[flag] });
  }

  async function selectorView(selector: NonNullable<typeof query>) {
    await filterView({ ...selector.filter, account_ids: selector.account_ids });
    add(fields, "excluded", ...(selector.exclude_ids ?? []).map(id => refLabel(id, "message")));
    if (selector.max_count !== undefined) add(fields, "maxCount", String(selector.max_count));
  }

  let targets = stored.sample ?? [];
  if (query) await selectorView(query);
  if (read) {
    if (read.tool === "message_search") add(fields, "query", read.input.query);
    if (read.tool === "message_list" || read.tool === "message_search") {
      await filterView(read.input.filter ?? {});
    } else if (read.tool === "message_get" || read.tool === "attachment_list") {
      targets = read.input.message_ids;
    } else if (read.tool === "attachment_get") {
      targets = read.input.items.map(item => item.message_id);
      preview.attachments = read.input.format === "resource" || read.input.format === "text";
    } else if (read.tool === "selection_create") {
      const selector = read.input.selector;
      if (selector.type === "query") await selectorView(selector);
      if (selector.type === "ids") targets = selector.message_ids;
    }
    preview.count ??= targets.length || undefined;
  }

  if (operation) {
    const { args } = operation;
    if (operation.tool === "message_create") {
      const modes = new Set(operation.args.items.map(item => item.action));
      if (modes.size === 1) preview.action = operation.args.items[0].action;
    }
    if ("account_ids" in args) for (const id of args.account_ids) accountIds.add(id);
    if ("selector" in args && args.selector.type === "query") {
      await selectorView(args.selector);
    }
    if ("destination" in args && args.destination) {
      const destination = args.destination;
      add(fields, "destination", "folder_role" in destination ? { role: destination.folder_role } : await title(ctx.refs.parse(destination.folder_id, "folder")));
    } else if (operation.tool === "trash_empty" && operation.args.folder_ids) {
      add(fields, "folder", ...await folderNames(operation.args.folder_ids));
    } else if (operation.tool === "message_delete" || operation.tool === "trash_empty") {
      add(fields, operation.tool === "message_delete" ? "destination" : "folder", { role: "trash" });
    }
    if (operation.tool === "folder_delete") preview.recursive = operation.args.recursive === true;
    if (operation.tool === "message_update" && operation.args.content) {
      const content = operation.args.content;
      const body = content.body && presentBody(content.body.type === "text" ? content.body.content : undefined,
        content.body.type === "html" ? content.body.content : undefined, "text").content;
      const detail: ReviewField[] = [];
      add(detail, "to", ...content.to?.map(person => person.address) ?? []);
      add(detail, "cc", ...content.cc?.map(person => person.address) ?? []);
      add(detail, "bcc", ...content.bcc?.map(person => person.address) ?? []);
      entries.push({ title: content.subject, fields: detail, body: shorten(body, 1000), bodyTruncated: (body?.length ?? 0) > 1000 });
    }
    if ("items" in args) {
      for (const item of args.items.slice(0, 5)) {
        if ("account_id" in item) accountIds.add(item.account_id);
        if ("name" in item && item.name) add(fields, "name", item.name);
        if ("color" in item) add(fields, "color", item.color);
        if ("parent_id" in item && item.parent_id) add(fields, "destination", await title(ctx.refs.parse(item.parent_id, "folder")));
      }
    }
  }

  const samples = targets.slice(0, 5).map(id => reference(ctx, id)).filter(ref => ref !== undefined);
  samples.forEach(ref => accountIds.add(ref.account));
  if (stored.effects?.length) {
    for (const effect of stored.effects) {
      const detail: ReviewField[] = [];
      add(detail, "from", effect.account);
      add(detail, "to", ...effect.to ?? effect.recipient ?? []);
      add(detail, "cc", ...effect.cc ?? []);
      add(detail, "bcc", ...effect.bcc ?? []);
      add(detail, "attachments", ...effect.attachments ?? []);
      add(detail, "originalAttachments", ...effect.original_attachments ?? []);
      entries.push({ title: effect.subject, fields: detail, body: effect.body_preview, bodyTruncated: effect.body_truncated,
        quote: effect.quote_preview, quoteTruncated: effect.quote_truncated });
    }
  } else if (targetsPage) {
    preview.targetPage = { page: targetsPage.page, pages: targetsPage.pages };
    entries.push(...await Promise.all(targetsPage.refs.map(async id => {
      const ref = id ? reference(ctx, id) : undefined;
      const subject = ref ? await title(ref) : undefined;
      return { title: subject, fields: [], unavailable: subject === undefined };
    })));
  } else {
    const names = await Promise.all(samples.map(title));
    for (const name of names) if (name !== undefined) entries.push({ title: name, fields: [] });
  }
  const addresses = await Promise.all([...accountIds].map(id => ctx.require(id, ["account.read"], false).then(account => account.address, () => undefined)));
  preview.accounts = [...new Set([...preview.accounts, ...addresses.filter(address => address !== undefined)])];
  return preview;
}
