import type { FolderRole, ProviderKind } from "../domain/model.ts";
import type { FolderRule } from "../domain/scopes.ts";

export const gmailTrashLabel = "TRASH";
export const gmailRoleLabels: Partial<Record<FolderRole, string>> = {
  inbox: "INBOX", sent: "SENT", drafts: "DRAFT", junk: "SPAM", trash: gmailTrashLabel,
  archive: "@archive", all: "@all", starred: "STARRED", unread: "UNREAD",
};

export const outlookRoleEntries = [
  ["inbox", "inbox"], ["sent", "sentitems"], ["drafts", "drafts"], ["archive", "archive"],
  ["junk", "junkemail"], ["trash", "deleteditems"],
] as const;

export function outlookRoleAlias(role: FolderRole) {
  if (role === "all" || role === "unread") return "@" + role;
  return outlookRoleEntries.find(([name]) => name === role)?.[1];
}

export const imapSpecialRoles: Record<string, FolderRole> = {
  "\\inbox": "inbox", "\\sent": "sent", "\\drafts": "drafts", "\\archive": "archive", "\\junk": "junk",
  "\\trash": "trash", "\\all": "all", "\\flagged": "starred",
};

// A matching ID settles names only in its own rule. Every requested role
// must still be declared, even when the folder already matches by ID.
export function imapNeedsName(rules: readonly FolderRule[], id?: string) {
  return rules.some(rule => rule.names?.length && !rule.folders.some(folder => folder.id === id));
}

export function imapFolderLookup(rules: readonly FolderRule[], id?: string) {
  if (rules.some(rule => rule.roles?.length)) return "roles";
  if (imapNeedsName(rules, id)) return "names";
}

// These mappings describe what the adapter can resolve. Whether a particular
// mailbox actually has the folder is determined by its live directory.
export function supportsQueryRole(provider: ProviderKind, role: FolderRole) {
  switch (provider) {
    case "gmail": return gmailRoleLabels[role] !== undefined;
    case "outlook": return outlookRoleAlias(role) !== undefined;
    case "imap": return Object.values(imapSpecialRoles).includes(role);
  }
}
