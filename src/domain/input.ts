import { z } from "zod";
import { folderRoles, jobStates, maxCursorLength } from "./model.ts";

const ref = z.string().min(1).max(8192);
const accountId = z.uuid();
const cursor = z.string().min(1).max(maxCursorLength);
const datetime = z.iso.datetime({ offset: true });
const name = z.string().trim().min(1).max(250).regex(/^[^\u0000-\u001f\u007f]+$/u);
const query = z.string().trim().min(1).max(500);
const key = z.string().min(1).max(160);
const ids = z.array(ref).min(1).max(100);
const accountIds = z.array(accountId).min(1).max(25);
const batch = <T extends z.ZodType>(validator: T) => z.array(validator).min(1).max(100);
const paging = { limit: z.int().min(1).max(100).optional(), cursor: cursor.optional() };
export const options = z.strictObject({
  dry_run: z.boolean().optional(),
  execution: z.enum(["auto", "sync", "async"]).optional(),
  idempotency_key: key.optional(),
});
export type BatchOptions = z.infer<typeof options>;

export const address = z.strictObject({ name: name.optional(), address: z.email().max(254) });
const addresses = z.array(address).max(50);
const body = z.strictObject({ type: z.enum(["text", "html"]), content: z.string().max(100_000) });
const subject = z.string().max(998).regex(/^[^\r\n\u0000]*$/u);
const color = z.string().min(1).max(40);
const folderRole = z.enum(folderRoles);
const tagType = z.enum(["label", "category"]);
const importance = z.enum(["low", "normal", "high"]);
const upload = z.strictObject({ file_id: z.uuid().describe("ID returned by an authenticated binary POST to the MCP endpoint plus /files?account_id=...&name=... (same grant and account, 24h).") });
const attachment = z.union([
  z.strictObject({ source: z.literal("existing"), message_id: ref, attachment_id: ref }),
  upload.extend({ source: z.literal("upload") }),
]);
export const destination = z.union([
  z.strictObject({ folder_id: ref }),
  z.strictObject({ folder_role: folderRole }),
]);
const messageContent = z.strictObject({
  subject: subject.optional(), from: address.optional(), to: addresses.optional(), cc: addresses.optional(), bcc: addresses.optional(),
  body: body.optional(), attachments: z.array(attachment).max(10).optional(),
});
const mime = z.union([upload, z.strictObject({
  content: z.string().min(1), encoding: z.enum(["utf8", "base64"]).optional(),
})]).describe("Complete RFC 5322 message including headers and body. Use instead of structured fields. If provided, nonempty attachment references append files without removing embedded parts.");
const editable = messageContent.extend({ mime: mime.optional() })
.refine(item => !item.mime || item.attachments?.length !== 0, "Omit attachments to keep all MIME parts or supply files to append.").refine(
  item => !item.mime || ![item.from, item.to, item.cc, item.bcc, item.subject, item.body].some(value => value !== undefined),
  "Use MIME or structured mail fields, not both.",
);
export const compose = editable.safeExtend({
  account_id: accountId, action: z.enum(["draft", "send", "insert"]),
  destination: destination.optional(),
  is_read: z.boolean().optional(), idempotency_key: key.optional(),
}).refine(item => item.mime || (item.subject !== undefined && item.body), "Provide subject and body, or a complete MIME message.");
const reply = messageContent.extend({
  message_id: ref, action: z.enum(["draft", "send"]), body,
  mode: z.enum(["single", "all"]).optional(),
});
const messageListFilter = z.strictObject({
  account_ids: accountIds.optional(), folder_ids: ids.optional(),
  folder_roles: z.array(folderRole).min(1).max(12).optional(),
  from: z.array(z.email()).min(1).max(20).optional(), to: z.array(z.email()).min(1).max(20).optional(),
  cc: z.array(z.email()).min(1).max(20).optional(), label_ids: ids.optional(), category_ids: ids.optional(),
  is_read: z.boolean().optional(), is_starred: z.boolean().optional(), is_flagged: z.boolean().optional(),
  is_draft: z.boolean().optional(), is_answered: z.boolean().optional(), is_forwarded: z.boolean().optional(),
  has_attachments: z.boolean().optional(), after: datetime.optional(), before: datetime.optional(),
  thread_id: ref.optional(), related_to: ref.optional(), relation: z.enum(["thread", "reply", "forward"]).optional(),
});
export const messageFilter = messageListFilter.extend({ query: query.optional(), subject: query.optional() });
export type MessageFilter = z.infer<typeof messageFilter>;
const messageSort = z.strictObject({
  field: z.enum(["received_at", "sent_at"]), order: z.enum(["asc", "desc"]),
});
const messageSearchScope = messageListFilter.pick({ account_ids: true, folder_ids: true, folder_roles: true, thread_id: true });
const classifications = z.strictObject({
  add: ids.optional(), remove: ids.optional(), replace: z.array(ref).max(100).optional(),
}).refine(value => value.replace === undefined || (!value.add && !value.remove), "replace is exclusive");
const budget = z.strictObject({ max_total_chars: z.int().min(1).max(40_000).optional(), max_chars_per_message: z.int().min(1).max(20_000).optional() });

export const mailSelector = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ids"), message_ids: ids }),
  z.strictObject({
    type: z.literal("query"), account_ids: accountIds, filter: messageFilter.omit({ account_ids: true }),
    exclude_ids: ids.optional(), max_count: z.int().min(1).max(20_000).optional(),
  }),
  z.strictObject({ type: z.literal("selection"), selection_id: z.uuid() }),
]);
export type Selector = z.infer<typeof mailSelector>;
const batchOptions = options.optional();
const trashEmptyOptions = options.extend({ execution: z.enum(["auto", "async"]).optional() }).optional();
export const confirmableReads = ["message_list", "message_search", "message_get", "attachment_list", "attachment_get", "selection_create", "selection_get"] as const;
export type ConfirmableRead = typeof confirmableReads[number];
export const defaultReadFormats = { message_get: "text", attachment_get: "resource" } as const;
export const defaultSelectionTtl = 86_400;
export const defaultReadLimits = { page: 20, totalChars: 20_000, charsPerMessage: 8_000, mimeChars: 120_000, attachmentChars: 10_000 } as const;
const folderTransfer = z.strictObject({ folder_id: ref, parent_id: ref.nullable() });
export const inputs = {
  account_list: z.strictObject(paging),
  account_get: z.strictObject({ account_id: accountId }),
  message_list: z.strictObject({ filter: messageListFilter.optional(), sort: messageSort.optional(), ...paging }),
  message_search: z.strictObject({
    query: query.describe("Keyword or phrase to match in the subject or message body."),
    filter: messageSearchScope.optional(), ...paging,
  }),
  message_get: z.strictObject({
    message_ids: z.array(ref).min(1).max(20), format: z.enum(["metadata", "text", "html", "raw", "mime"]).optional(),
    include_headers: z.boolean().optional(), include_quoted_text: z.boolean().optional(),
    include_attachment_metadata: z.boolean().optional(), budget: budget.optional(),
    cursor: cursor.optional(),
  }),
  message_create: z.strictObject({ items: batch(compose), options: batchOptions }),
  message_update: z.strictObject({
    selector: mailSelector,
    set: z.strictObject({ is_read: z.boolean().optional(), is_starred: z.boolean().optional(), is_flagged: z.boolean().optional(), importance: importance.optional() }).optional(),
    labels: classifications.optional(), categories: classifications.optional(), content: editable.optional(),
    replace_received: z.boolean().optional(), options: batchOptions,
  }),
  message_send: z.strictObject({ message_ids: ids, content: messageContent.omit({ attachments: true }).optional(), options: batchOptions }),
  message_reply: z.strictObject({ items: batch(reply), options: batchOptions }),
  message_forward: z.strictObject({ items: batch(reply.omit({ mode: true })), options: batchOptions }),
  message_move: z.strictObject({ selector: mailSelector, destination, source_folder_ids: ids.optional(), options: batchOptions }),
  message_copy: z.strictObject({ selector: mailSelector, destination, options: batchOptions }),
  message_delete: z.strictObject({ selector: mailSelector, options: batchOptions }),
  folder_list: z.strictObject({ account_ids: accountIds.optional(), parent_id: ref.optional(), recursive: z.boolean().optional(), ...paging }),
  folder_get: z.strictObject({ folder_ids: ids, cursor: cursor.optional() }),
  folder_create: z.strictObject({ items: batch(z.strictObject({ account_id: accountId, parent_id: ref.optional(), name })), options: batchOptions }),
  folder_update: z.strictObject({ items: batch(z.strictObject({ folder_id: ref, name })), options: batchOptions }),
  folder_move: z.strictObject({ items: batch(folderTransfer), options: batchOptions }),
  folder_copy: z.strictObject({ items: batch(folderTransfer), options: batchOptions }),
  folder_delete: z.strictObject({ folder_ids: ids, recursive: z.boolean().optional(), options: batchOptions }),
  tag_list: z.strictObject({
    account_ids: accountIds.optional(), type: tagType.optional(), ...paging,
    prefer_cached: z.boolean().optional().describe("Allow an IMAP snapshot up to 30 seconds old. Omit to discover current labels."),
  }),
  tag_create: z.strictObject({ items: batch(z.strictObject({ account_id: accountId, type: tagType, name, color: color.optional() })), options: batchOptions }),
  tag_update: z.strictObject({ items: batch(z.strictObject({ tag_id: ref, name: name.optional(), color: color.optional() })), options: batchOptions }),
  tag_delete: z.strictObject({ tag_ids: ids, options: batchOptions }),
  trash_restore: z.strictObject({ selector: mailSelector, destination: destination.optional(), options: batchOptions }),
  trash_purge: z.strictObject({ selector: mailSelector, options: batchOptions }),
  trash_empty: z.strictObject({ account_ids: accountIds, folder_ids: ids.optional(), options: trashEmptyOptions }),
  attachment_list: z.strictObject({ message_ids: z.array(ref).min(1).max(20), ...paging }),
  attachment_get: z.strictObject({
    items: batch(z.strictObject({ message_id: ref, attachment_id: ref })),
    format: z.enum(["metadata", "resource", "text"]).optional(),
    cursor: cursor.optional(),
    budget: z.strictObject({ max_bytes: z.int().min(1).max(10_485_760).optional(), max_chars: z.int().min(1).max(20_000).optional() }).optional(),
  }),
  selection_create: z.strictObject({ selector: mailSelector, ttl: z.int().min(60).max(86_400).optional() }),
  selection_get: z.strictObject({ selection_id: z.uuid(), ...paging }),
  selection_delete: z.strictObject({ selection_ids: z.array(z.uuid()).min(1).max(100) }),
  job_list: z.strictObject({ status: z.enum(jobStates).optional(), ...paging }),
  job_get: z.strictObject({ job_id: z.uuid(), status_only: z.boolean().optional(), ...paging }),
  job_cancel: z.strictObject({ job_ids: z.array(z.uuid()).min(1).max(100) }),
  job_retry: z.strictObject({ job_id: z.uuid(), failed_only: z.literal(true).optional(), options: batchOptions }),
} as const;

export type Tool = keyof typeof inputs;
export type Input<N extends Tool> = z.infer<typeof inputs[N]>;
export type ReadRequest = { [K in ConfirmableRead]: { tool: K; input: Input<K> } }[ConfirmableRead];
