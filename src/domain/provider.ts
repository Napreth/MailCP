import type { AccountRecord } from "./account.ts";
import { MailcpError, searchPageLimit, upstreamError } from "./errors.ts";
import type { Input, MessageFilter } from "./input.ts";
import type { Address, Attachment, Folder, FolderRole, Message, MessageBody, Tag, Warning } from "./model.ts";
import { expiredCursor, type Ref, type References } from "./references.ts";
import type { FolderRule, RecipientAllowlist, SharedFolderRole } from "./scopes.ts";

export interface ProviderContext {
  account: AccountRecord;
  refs: References;
  sendAllowlist?: RecipientAllowlist;
}

export interface ProviderPage<T> {
  items: T[];
  cursor?: string;
  cursorAfter?: (count: number) => string;
  estimatedTotal?: number;
  warnings?: Warning[];
}

export interface PageRequest { cursor?: string; limit: number }

// Keep provider order. A change on one side of the boundary is safe when
// the other side still identifies it. Names and counts can change freely.
type Catalog = readonly { id: string }[];
function catalogHash(refs: References, items: Catalog) {
  return refs.hash("catalog-ids", items.map(item => item.id));
}

export function catalogBoundary(refs: References, items: Catalog, offset: number) {
  return [offset, catalogHash(refs, items.slice(0, offset)),
    items.length - offset, catalogHash(refs, items.slice(offset))].join(".");
}

export function catalogOffset(refs: References, items: Catalog, cursor: string) {
  const parts = /^([1-9]\d*)\.([\w-]{43})\.([1-9]\d*)\.([\w-]{43})$/.exec(cursor);
  if (!parts) expiredCursor();
  const consumed = Number(parts[1]);
  const remaining = Number(parts[3]);
  if (consumed <= items.length && catalogHash(refs, items.slice(0, consumed)) === parts[2]) return consumed;
  if (remaining <= items.length && catalogHash(refs, items.slice(-remaining)) === parts[4]) return items.length - remaining;
  expiredCursor();
}

export function catalogPage<T extends { id: string }>(refs: References, all: T[], query: PageRequest): ProviderPage<T> {
  const start = query.cursor ? catalogOffset(refs, all, query.cursor) : 0;
  const items = all.slice(start, start + query.limit);
  const cursorAfter = (count: number) => catalogBoundary(refs, all, start + count);
  return { items, cursorAfter, cursor: start + items.length < all.length ? cursorAfter(items.length) : undefined };
}

// Only a failure of the target folder itself can be skipped in a multi-folder read.
export class UnselectableFolderError extends MailcpError {
  constructor() { super("UNSUPPORTED_OPERATION", "The mailbox is not selectable."); }
}

// A missing conversation seed invalidates the filter, even if another folder is readable.
export class ConversationSourceError extends MailcpError {}

export async function readConversationSource<T>(load: () => Promise<T>) {
  try {
    return await load();
  } catch (error) {
    const problem = upstreamError(error);
    if (problem.code === "NOT_FOUND" || problem.code === "PERMISSION_DENIED" || problem.code === "STALE_REFERENCE") {
      throw new ConversationSourceError(problem.code, problem.message, problem.retryAfter, problem.provider);
    }
    throw error;
  }
}

// Earlier IMAP pages silently excluded messages with any unspecified flag set.
export const imapSearchVersion = 2;

export interface MailQuery extends PageRequest {
  filter: Omit<MessageFilter, "account_ids" | "folder_ids" | "label_ids" | "category_ids" | "thread_id" | "related_to">;
  content?: string;
  gmailCandidateIds?: readonly string[];
  folder?: Ref<"folder">;
  folderRole?: FolderRole;
  trashOnly?: boolean;
  allowPlainFolderFallback?: boolean;
  labels?: Ref<"tag">[];
  categories?: Ref<"tag">[];
  thread?: Ref<"thread">;
  related?: Ref<"message">;
  sort?: Input<"message_list">["sort"];
}
export interface FolderQuery extends PageRequest { parent?: Ref<"folder">; recursive?: boolean; selectableOnly?: boolean; requireRoles?: boolean }
export type ImapTagFolder = [pathKey: string, uidValidity: string];
export type ImapTagGroup = [fingerprint: string, folders: ImapTagFolder[]];
export type ImapTagSources = [name: string, groups: number[]][];
export interface ImapTagCatalog {
  groups: ImapTagGroup[];
  items: ImapTagSources[];
}
export type ImapTagPage = ImapTagCatalog & { cursor?: string };
export interface ImapTagSnapshot {
  read(cursor: string): Promise<ImapTagPage>;
  recent(folderKeys: Iterable<string>): Promise<ImapTagPage | undefined>;
  save(catalog: ImapTagCatalog, folderKeys: Iterable<string>, offset: number): Promise<string | undefined>;
}
export interface TagQuery extends PageRequest {
  type?: Tag["type"];
  preferCached?: boolean;
  imapSnapshot?: ImapTagSnapshot;
  folderFilter?: {
    requireRoles: boolean;
    allowed(ids: readonly string[], directory: FolderDirectory): Promise<ReadonlySet<string>>;
  };
}
export interface DraftMimeReview {
  hasHtml: boolean;
  body: MessageBody;
  htmlMarkup?: string;
  calendarText?: string;
  revision: string;
  files: { name: string; id: number }[];
}
export interface MailRead {
  format: "metadata" | "text" | "html";
  headers?: boolean;
  attachments?: boolean;
  /** Keep the delivery preview separate from the source and ordinary reads. */
  draftReview?: { body?: MessageBody; capture(review: DraftMimeReview): void };
}
export interface Binary {
  name: string;
  mimeType: string;
  data: Uint8Array;
  contentId?: string;
  /** Original MIME part retained by a local body-only edit. */
  rawPart?: Buffer;
}
export interface DraftAttachmentSource { message: Ref<"message">; ref: Ref<"attachment">; keepData?: boolean }
export interface FileIdentity { name: string; mimeType: string; size: number; digest: string; data?: Uint8Array }
export type CheckAttachmentSources = (messages: readonly Pick<Message, "folder_ids">[], directory?: FolderDirectory) => Promise<void>;
export type MailImport = Pick<Message, "received_at" | "is_read" | "is_starred" | "is_flagged" | "is_answered"> & { data: Uint8Array };
export interface Draft {
  /** Full MIME including the delivery headers verified by the writer. */
  raw?: Buffer;
  from?: Address;
  replyTo?: Address[];
  to?: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject?: string;
  body?: MessageBody;
  /** The original text/plain part paired with an unmodified HTML body. */
  textAlternative?: string;
  /** Original calendar body parts, kept separate from downloadable files during MIME assembly. */
  calendarAlternatives?: { mimeType: string; data: Uint8Array; name?: string; inline: boolean }[];
  attachments?: Binary[];
}
export interface Composed extends Draft { subject: string; body: MessageBody }
export type SendContent = Pick<Draft, "from" | "to" | "cc" | "bcc" | "subject" | "body">;
// null confirms a nameless From. An unnamed IMAP envelope alone can only
// establish a baseline for a delivery that also has to use the envelope.
export type DraftSenderName = string | null | { envelope: null };
export type CheckReplacement = (directory: FolderDirectory, source: Message, trashId: string) => Promise<void>;
export type Destination = Ref<"folder"> | FolderRole;
export interface ClassificationChange {
  add?: Ref<"tag">[];
  remove?: Ref<"tag">[];
  replace?: Ref<"tag">[];
}
export type MailFlags = NonNullable<Input<"message_update">["set"]>;
export type FolderRelocation = (
  | { action: "folder_update"; folder: Ref<"folder">; name: string; expectedName?: string }
  | { action: "folder_move"; folder: Ref<"folder">; parent?: Ref<"folder"> }
) & { folderRules?: readonly (readonly FolderRule[])[] };
export interface FolderCopy {
  action: "folder_copy";
  folder: Ref<"folder">;
  parent?: Ref<"folder">;
  /** Report the name-dependent folders for the provider's dispatch budget. */
  checkSource?: (directory: FolderDirectory, folders: readonly Pick<Folder, "id" | "name">[]) => Promise<ReadonlySet<string>>;
  checkDestination?: (directory: FolderDirectory, parentId: string) => Promise<boolean>;
  checkCopyTargets?: (names: readonly string[]) => void;
  recheckNames?: {
    read: boolean;
    write: boolean;
    verify(directory: FolderDirectory, sourceIds: readonly string[], destinationIds: readonly string[]): Promise<void>;
  };
}

export type CheckAppendFolder = (directory: FolderDirectory, folderId: string) => Promise<void>;
export type AppendPreview = { roles: readonly FolderRole[]; check: CheckAppendFolder };

interface RelatedMutation {
  action: "message_reply" | "message_forward";
  message: Ref<"message">;
  mode: "draft" | "send";
  replyAll?: boolean;
  draft: Draft;
  source?: Message;
  checkQuote?: (directory: FolderDirectory, message: Message) => Promise<void>;
  checkAppendFolder?: CheckAppendFolder;
}

// Only use the message that passed the preview hash or the live folder check.
// Failures here precede dispatch, so a failed read has no unknown write outcome.
export async function relatedSource(op: RelatedMutation, directory: FolderDirectory, read: () => Promise<Message>) {
  if (op.source) return op.source;
  try {
    const message = await read();
    await op.checkQuote?.(directory, message);
    return message;
  } catch (error) {
    throw searchPageLimit(error) ?? upstreamError(error);
  }
}

export type MailMutation =
  | { action: "message_create"; mode: "draft" | "send" | "insert"; draft: Composed; destination?: Destination; isRead?: boolean;
    checkAppendFolder?: CheckAppendFolder }
  | { action: "message_update"; message: Ref<"message">; flags?: MailFlags; labels?: ClassificationChange; categories?: ClassificationChange;
    draft?: Draft; expectedFolderIds?: readonly string[]; checkReplacement?: CheckReplacement; expectedEditRevision?: string }
  | { action: "message_send"; message: Ref<"message">; content?: SendContent; expectedSenderName?: string | null;
      expectUnnamedEnvelope?: boolean; expectedDraftRevision?: string; checkAppendFolder?: CheckAppendFolder }
  | RelatedMutation
  | { action: "message_move" | "message_copy"; message: Ref<"message">; destination: Destination; sources?: Ref<"folder">[];
    gmailLabels?: { target: string; trash: boolean; from: string[]; implicit: string[] };
    expectedFolderIds?: readonly string[] }
  | { action: "message_delete"; message: Ref<"message">; destination?: Ref<"folder">; expectedFolderIds?: readonly string[] }
  | { action: "trash_purge"; message: Ref<"message">; expectedFolderIds?: readonly string[] }
  | { action: "trash_restore"; message: Ref<"message">; destination?: Destination; expectedFolderIds?: readonly string[] }
  | { action: "folder_create"; name: string; parent?: Ref<"folder"> }
  | FolderRelocation
  | FolderCopy
  | { action: "folder_delete"; folder: Ref<"folder">; recursive: boolean }
  | { action: "tag_create"; type: Tag["type"]; name: string; color?: string }
  | { action: "tag_update"; tag: Ref<"tag">; name?: string; color?: string; expectedName?: string }
  | { action: "tag_delete"; tag: Ref<"tag"> };

export type DirectoryChange = Extract<MailMutation, { action: "folder_create" | "folder_update" | "folder_move" | "tag_create" | "tag_update" }>;

export interface MutationResult {
  id?: string;
  previous_id?: string;
  resulting_ref?: "resolved" | "unresolved" | "removed";
  accepted?: boolean;
  destination_account_id?: string;
  warnings?: Warning[];
  retainsSource?: boolean;
}

export class PartialMutation extends MailcpError {
  readonly result: MutationResult;

  constructor(message: string, result: MutationResult) {
    super("PARTIAL_FAILURE", message);
    this.result = result;
  }
}

// For drafts whose From is rebuilt, pass the name before the account override.
// null is a draft with no display name.
export type BeforeSend = (draftSenderName?: string | null) => Promise<void>;

export interface DraftSnapshot {
  message: Message;
  revision: string;
  htmlMarkup?: string;
  calendarText?: string;
  senderHeader?: Address;
  send(beforeSend?: BeforeSend): Promise<MutationResult>;
}
export interface ForwardSnapshot {
  message: Message;
  files: Binary[];
  originalHtml?: string;
}
export interface FolderRoleResolution {
  confirmed: ReadonlySet<string>;
  complete: boolean;
  isKnown(id: string): boolean;
}
export interface FolderDirectory {
  folderIdsForRoles(roles: readonly SharedFolderRole[], refresh?: boolean): Promise<string[]>;
  resolveRoleFolders?(roles: readonly SharedFolderRole[], refresh?: boolean): Promise<FolderRoleResolution>;
  folderNames(refs: readonly Ref<"folder">[], refresh?: boolean): Promise<ReadonlyMap<string, string>>;
}
export function freshDirectory(provider: FolderDirectory): FolderDirectory {
  const resolve = provider.resolveRoleFolders?.bind(provider);
  return {
    folderNames: refs => provider.folderNames(refs, true),
    folderIdsForRoles: roles => provider.folderIdsForRoles(roles, true),
    resolveRoleFolders: resolve && (roles => resolve(roles, true)),
  };
}

export interface RemovalSource extends FolderDirectory {
  readMessage(): Promise<Message>;
}
export type BeforeAppendMessage = (folder?: Folder) => Promise<void>;
export type BeforeRemoveMessage = (source?: RemovalSource) => Promise<Pick<Message, "folder_ids">>;

export interface MailProvider extends FolderDirectory {
  folderPaths(refs: readonly Ref<"folder">[]): Promise<ReadonlyMap<string, string>>;
  listMessages(query: MailQuery): Promise<ProviderPage<Message>>;
  matchContent?(message: Message, query: MailQuery & { content: string },
    canRead: (current: Message) => Promise<boolean>): Promise<Message | undefined>;
  message(ref: Ref<"message">, read: MailRead): Promise<Message>;
  // Results are aligned with the requested references. Missing messages have no membership.
  // Gmail can include the full label set for replacement previews without an extra fetch.
  messageMemberships(refs: readonly Ref<"message">[], omitDenied?: boolean, includeLabels?: boolean):
    Promise<(Pick<Message, "folder_ids" | "label_ids"> | undefined)[]>;
  // Check the current folder of each result before returning any approval metadata.
  reviewMessages?(refs: readonly Ref<"message">[], attachments: boolean,
    allowed: (ids: string[], directory: FolderDirectory) => Promise<ReadonlySet<string>>):
    Promise<(Pick<Message, "subject" | "attachments"> | undefined)[]>;
  // Keep each preview aligned with its source, even when another source is unavailable.
  reviewAttachments?(sources: readonly DraftAttachmentSource[], includeSubject: boolean,
    allowed?: (ids: string[], directory: FolderDirectory) => Promise<ReadonlySet<string>>):
    Promise<({ subject?: string; name: string } | undefined)[]>;
  // null denotes a known nameless sender, undefined an unavailable draft.
  draftSenderNames?(refs: readonly Ref<"message">[]): Promise<(DraftSenderName | undefined)[]>;
  draftSnapshot?(ref: Ref<"message">, expectedSenderName?: string | null, content?: SendContent): Promise<DraftSnapshot>;
  previewEdit?(op: Extract<MailMutation, { action: "message_update" }>, html?: string): Promise<{ text: string; html: string; revision: string } | undefined>;
  forwardSnapshot?(ref: Ref<"message">): Promise<ForwardSnapshot>;
  sendForwardSnapshot?(ref: Ref<"message">, mimeBase64: string, beforeDispatch: BeforeSend): Promise<MutationResult>;
  raw(ref: Ref<"message">, maximum: number): Promise<Binary>;
  appendMessage?(folder: Ref<"folder">, message: MailImport, beforeAppend?: BeforeAppendMessage, lookup?: "names" | "roles"): Promise<MutationResult>;
  verifyMoveCopy?(ref: Ref<"message">, folder: Ref<"folder">, beforeRead?: () => Promise<void>): Promise<boolean | "unreadable">;
  removeMovedMessage(ref: Ref<"message">, beforeRemove: BeforeRemoveMessage): Promise<void>;
  attachments(ref: Ref<"message">): Promise<Attachment[]>;
  attachment(message: Ref<"message">, attachment: Ref<"attachment">, maximum: number): Promise<Binary>;
  // IMAP resolves all APPEND roles on the same connection as attachment metadata.
  previewDraftInputs(sources: readonly DraftAttachmentSource[], checkFolders?: CheckAttachmentSources, append?: AppendPreview): Promise<FileIdentity[]>;
  draftAttachments(sources: readonly DraftAttachmentSource[], maximum: number, checkFolders?: CheckAttachmentSources): Promise<Binary[]>;
  listFolders(query: FolderQuery): Promise<ProviderPage<Folder>>;
  folder(ref: Ref<"folder"> | FolderRole, options?: { forAppend?: boolean; allowPlainFallback?: boolean; includeCounts?: boolean }): Promise<Folder>;
  folderIdForRole?(role: FolderRole): Promise<string>;
  checkRestoreDestination?(folder: Destination): Promise<string>;
  checkLabelChanges?(labels: ClassificationChange): Promise<ReadonlySet<string>>;
  checkFolderCopy?(operation: FolderCopy): Promise<void>;
  checkFolderMove?(folder: Ref<"folder">, parent: Ref<"folder"> | undefined, parents: Map<string, string | null>): Promise<void>;
  checkFolderDeletion?(ref: Ref<"folder">, recursive: boolean): Promise<void>;
  checkFolderDeletionBatch?(refs: readonly Ref<"folder">[]): Promise<void>;
  // A provider with path-based references can report dependencies by mailbox-local operation index.
  checkDirectoryChanges?(operations: readonly DirectoryChange[]): Promise<void | number[][]>;
  checkTagDeletion?(tag: Ref<"tag">): Promise<void>;
  listTags(query: TagQuery): Promise<ProviderPage<Tag>>;
  write(operation: MailMutation, beforeSend?: BeforeSend): Promise<MutationResult>;
  setFlags(refs: Ref<"message">[], flags: MailFlags): Promise<(MutationResult | MailcpError)[]>;
}

export function native(ref: Ref) {
  return ref.parts[0];
}

export function folderRole(destination: Destination): destination is FolderRole {
  return typeof destination === "string";
}

