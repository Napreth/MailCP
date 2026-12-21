export const providerKinds = ["gmail", "outlook", "imap"] as const;
export type ProviderKind = typeof providerKinds[number];
export type Service = "mail";
export type SupportLevel = "native" | "mapped" | "unsupported" | "experimental";
export type Capabilities = Record<string, SupportLevel>;
export type AccountStatus = "active" | "reauth_required" | "disabled" | "error";

export interface Account {
  id: string;
  provider: ProviderKind;
  address: string;
  display_name?: string;
  status: AccountStatus;
  capabilities: Capabilities;
  services: Service[];
}

export const folderRoles = [
  "inbox", "sent", "drafts", "archive", "junk", "trash", "starred", "unread", "all", "custom",
] as const;
export type FolderRole = typeof folderRoles[number];

export function isAggregateView(provider: ProviderKind, folder: string) {
  return provider === "gmail" && ["@all", "UNREAD", "STARRED"].includes(folder)
    || provider === "outlook" && ["@all", "@unread"].includes(folder);
}

export interface Folder {
  id: string;
  account_id: string;
  parent_id: string | null;
  name: string;
  path?: string;
  role: FolderRole;
  type: "physical" | "label" | "virtual";
  total_count?: number;
  unread_count?: number;
  capabilities: Capabilities;
}

export interface Tag {
  id: string;
  account_id: string;
  type: "label" | "category";
  name: string;
  color?: string;
  system: boolean;
  capabilities: Capabilities;
}

export interface Address { name?: string; address: string }
export interface MessageBody { type: "text" | "html"; content: string }
export interface Attachment {
  id: string;
  message_id: string;
  name: string;
  mime_type: string;
  size?: number;
  inline: boolean;
  content_id?: string;
}

export interface Message {
  id: string;
  account_id: string;
  folder_ids: string[];
  label_ids?: string[];
  category_ids?: string[];
  subject: string;
  from?: Address;
  to: Address[];
  cc: Address[];
  bcc?: Address[];
  reply_to?: Address[];
  received_at?: string;
  sent_at?: string;
  modified_at?: string;
  is_read?: boolean;
  is_starred?: boolean;
  is_flagged?: boolean;
  is_draft: boolean;
  is_answered?: boolean;
  is_forwarded?: boolean;
  has_attachments?: boolean;
  importance?: "low" | "normal" | "high";
  thread_id?: string;
  internet_message_id?: string;
  in_reply_to?: string;
  references?: string[];
  snippet?: string;
  body?: MessageBody;
  attachments?: Attachment[];
  headers?: Record<string, string>;
}

export interface Warning { code: string; message: string; account_id?: string; message_id?: string }
export const maxCursorLength = 24_000;
export interface Page<T> {
  items: T[];
  next_cursor?: string;
  has_more: boolean;
  estimated_total?: number;
  total_is_exact?: boolean;
  warnings?: Warning[];
}

export const jobStates = [
  "awaiting_approval", "queued", "running", "cancel_requested", "cancelled", "completed", "partial_failed", "failed",
] as const;
export type JobState = typeof jobStates[number];
export type JobPhase = "selecting" | "executing" | "reconciling" | "finished";

export interface Job {
  id: string;
  operation: string;
  state: JobState;
  phase: JobPhase;
  dry_run?: true;
  total?: number;
  succeeded?: number;
  failed?: number;
  skipped?: number;
  unknown?: number;
  created_at: string;
  updated_at: string;
}
