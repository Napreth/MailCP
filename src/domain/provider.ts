import type { AccountRecord } from "./account.ts";
import type { MailcpError } from "./errors.ts";
import type { Input, MessageFilter } from "./input.ts";
import type { Address, Attachment, Folder, FolderRole, Message, MessageBody, Tag, Warning } from "./model.ts";
import type { Ref } from "./references.ts";
import type { References } from "./references.ts";
import type { RecipientAllowlist, SharedFolderRole } from "./scopes.ts";

export interface ProviderContext {
  account: AccountRecord;
  refs: References;
  sendAllowlist?: RecipientAllowlist;
}

export interface ProviderPage<T> {
  items: T[];
  cursor?: string;
  estimatedTotal?: number;
  warnings?: Warning[];
}

export interface PageRequest { cursor?: string; limit: number }

export interface MailQuery extends PageRequest {
  filter: Omit<MessageFilter, "account_ids" | "folder_ids" | "label_ids" | "category_ids" | "thread_id" | "related_to">;
  content?: string;
  folder?: Ref<"folder">;
  labels?: Ref<"tag">[];
  categories?: Ref<"tag">[];
  thread?: Ref<"thread">;
  related?: Ref<"message">;
  sort?: Input<"message_list">["sort"];
}
export interface FolderQuery extends PageRequest { parent?: Ref<"folder">; recursive?: boolean; selectableOnly?: boolean }
export interface TagQuery extends PageRequest { type?: Tag["type"] }
export interface MailRead {
  format: "metadata" | "text" | "html";
  headers?: boolean;
  attachments?: boolean;
}
export interface Binary {
  name: string;
  mimeType: string;
  data: Uint8Array;
}
export type MailImport = Pick<Message, "received_at" | "is_read" | "is_starred" | "is_flagged" | "is_answered"> & { data: Uint8Array };
export interface Draft {
  from?: Address;
  to?: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject?: string;
  body?: MessageBody;
  attachments?: Binary[];
}
export interface Composed extends Draft { subject: string; body: MessageBody }
export type Destination = Ref<"folder"> | FolderRole;
export interface ClassificationChange {
  add?: Ref<"tag">[];
  remove?: Ref<"tag">[];
  replace?: Ref<"tag">[];
}
export type MailFlags = NonNullable<Input<"message_update">["set"]>;

export type MailMutation =
  | { action: "message_create"; mode: "draft" | "send" | "insert"; draft: Composed; destination?: Destination; isRead?: boolean }
  | { action: "message_update"; message: Ref<"message">; flags?: MailFlags; labels?: ClassificationChange; categories?: ClassificationChange; draft?: Draft }
  | { action: "message_send"; message: Ref<"message"> }
  | { action: "message_reply" | "message_forward"; message: Ref<"message">; mode: "draft" | "send"; replyAll?: boolean; draft: Draft; source?: Message }
  | { action: "message_move" | "message_copy"; message: Ref<"message">; destination: Destination; sources?: Ref<"folder">[] }
  | { action: "message_delete"; message: Ref<"message"> }
  | { action: "trash_purge"; message: Ref<"message"> }
  | { action: "trash_restore"; message: Ref<"message">; destination?: Destination }
  | { action: "folder_create"; name: string; parent?: Ref<"folder"> }
  | { action: "folder_update"; folder: Ref<"folder">; name: string }
  | { action: "folder_move" | "folder_copy"; folder: Ref<"folder">; parent?: Ref<"folder"> }
  | { action: "folder_delete"; folder: Ref<"folder">; recursive: boolean }
  | { action: "tag_create"; type: Tag["type"]; name: string; color?: string }
  | { action: "tag_update"; tag: Ref<"tag">; name?: string; color?: string }
  | { action: "tag_delete"; tag: Ref<"tag"> };

export interface MutationResult {
  id?: string;
  previous_id?: string;
  resulting_ref?: "resolved" | "unresolved" | "removed";
  accepted?: boolean;
  destination_account_id?: string;
  warnings?: Warning[];
  retainsSource?: boolean;
}
export interface DraftSnapshot {
  message: Message;
  revision: string;
  send(): Promise<MutationResult>;
}
export interface MailProvider {
  listMessages(query: MailQuery): Promise<ProviderPage<Message>>;
  matchesContent?(message: Message, query: string): Promise<boolean>;
  message(ref: Ref<"message">, read: MailRead): Promise<Message>;
  draftSnapshot?(ref: Ref<"message">): Promise<DraftSnapshot>;
  raw(ref: Ref<"message">, maximum: number): Promise<Binary>;
  appendMessage?(folder: Ref<"folder">, message: MailImport): Promise<MutationResult>;
  removeMovedMessage(ref: Ref<"message">): Promise<void>;
  attachments(ref: Ref<"message">): Promise<Attachment[]>;
  attachment(message: Ref<"message">, attachment: Ref<"attachment">, maximum: number): Promise<Binary>;
  listFolders(query: FolderQuery): Promise<ProviderPage<Folder>>;
  folder(ref: Ref<"folder"> | FolderRole): Promise<Folder>;
  folderIdsForRoles(roles: readonly SharedFolderRole[]): Promise<string[]>;
  folderNames(refs: readonly Ref<"folder">[]): Promise<ReadonlyMap<string, string>>;
  checkFolderDeletion?(ref: Ref<"folder">, recursive: boolean): Promise<void>;
  listTags(query: TagQuery): Promise<ProviderPage<Tag>>;
  write(operation: MailMutation): Promise<MutationResult>;
  setFlags(refs: Ref<"message">[], flags: MailFlags): Promise<(MutationResult | MailcpError)[]>;
}

export function native(ref: Ref) {
  return ref.parts[0];
}

export function folderRole(destination: Destination): destination is FolderRole {
  return typeof destination === "string";
}

