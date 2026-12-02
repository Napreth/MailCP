import type { ProviderKind } from "./model.ts";

export const scopes = [
  "account.read", "mail.read", "mail.create", "mail.insert", "mail.copy", "mail.send", "mail.modify", "mail.draft.edit",
  "mail.move", "mail.delete", "folder.read", "folder.manage", "tag.manage", "trash.restore",
  "trash.purge",
] as const;
export type Scope = typeof scopes[number];
export const connectScope = "mcp";
export const readScopes = ["account.read", "mail.read", "folder.read"] as const satisfies readonly Scope[];
export const readScopeSet: ReadonlySet<Scope> = new Set(readScopes);
export const basicScopes = ["account.read", "folder.read"] as const satisfies readonly Scope[];
export const clientPermissionGroups = {
  read: ["mail.read"],
  write: ["mail.create", "mail.insert", "mail.copy"],
  modify: ["mail.draft.edit"],
  state: ["mail.modify"],
  move: ["mail.move", "trash.restore"],
  send: ["mail.send"],
  purge: ["trash.purge"],
  folders: ["folder.manage"],
  labels: ["tag.manage"],
} satisfies Record<string, Scope[]>;
export type ClientPermission = keyof typeof clientPermissionGroups;
export const clientPermissions = Object.keys(clientPermissionGroups) as ClientPermission[];
export const defaultConfirmations: readonly ClientPermission[] = ["send", "purge"];

export function availableGroups(available: readonly Scope[], includeUnavailable = false) {
  return clientPermissions.map(group => ({ group, scopes: clientPermissionGroups[group].filter(scope => available.includes(scope)) }))
    .filter(entry => includeUnavailable || entry.scopes.length);
}

export const folderPermissions = ["read", "write", "modify", "state", "move", "purge"] as const satisfies readonly ClientPermission[];
export type FolderPermission = typeof folderPermissions[number];
export const sharedFolderRoles = ["inbox", "drafts", "sent", "archive", "junk", "trash"] as const;
export type SharedFolderRole = typeof sharedFolderRoles[number];
export type FolderRule = { mode: "only" | "except"; folders: { id: string; name: string }[]; roles?: SharedFolderRole[]; names?: string[] };
export type ResolvedFolderRule = { mode: FolderRule["mode"]; ids: ReadonlySet<string>; unresolved?: ReadonlySet<string> };
export type FolderRules = Partial<Record<FolderPermission, FolderRule>>;
export const defaultFolderRules: FolderRules = { modify: { mode: "only", folders: [], roles: ["drafts"] } };
export const consentPermissionMode = "policies";
export type RecipientAllowlist = { recipients: string[] } | { senders: Record<string, string[]> };
export function isSendRestriction(value: unknown): value is "recipients" | "senders" {
  return value === "recipients" || value === "senders";
}

export type ActionRules = { confirm: ClientPermission[]; send?: RecipientAllowlist };
export type FolderPolicy = {
  global?: FolderRules;
  accounts?: Record<string, FolderRules>;
  actions?: { global: ActionRules; accounts: Record<string, ActionRules> };
};

export function isFolderPermission(group: ClientPermission): group is FolderPermission {
  return (folderPermissions as readonly ClientPermission[]).includes(group);
}

export function allowsFolders(rules: readonly ResolvedFolderRule[] | undefined, ids: readonly string[], all = false) {
  if (!rules?.length) return true;
  if (!ids.length) return false;
  if (rules.some(rule => rule.mode === "except" && ids.some(id => rule.ids.has(id) || rule.unresolved?.has(id)))) return false;
  const matches = (id: string) => rules.every(rule => rule.mode !== "only" || rule.ids.has(id));
  return all ? ids.every(matches) : ids.some(matches);
}
export const legacyScopeSources: ReadonlyMap<Scope, Scope> = new Map([["mail.copy", "mail.move"], ["mail.draft.edit", "mail.create"]]);

export function permissionGroup(value: string): value is ClientPermission {
  return Object.hasOwn(clientPermissionGroups, value);
}

const standardAccountPermissions = ["read", "write", "send"] as const;
const gmailAccountPermissions = [...standardAccountPermissions, "delete"] as const;
export type AccountPermission = typeof gmailAccountPermissions[number];

export function accountPermissionsFor(provider: ProviderKind): readonly AccountPermission[] {
  return provider === "gmail" ? gmailAccountPermissions : standardAccountPermissions;
}

export function permissionForScope(scope: Scope, provider: ProviderKind): AccountPermission {
  if (provider === "gmail" && scope === "trash.purge") return "delete";
  if (scope === "mail.send") return "send";
  if (readScopeSet.has(scope)) return "read";
  return "write";
}

export function isScope(value: string): value is Scope {
  return (scopes as readonly string[]).includes(value);
}

export interface GrantIdentity {
  userId: string;
  grantId: string;
  version: number;
}

export interface Access extends GrantIdentity {
  scopes: ReadonlyMap<string, ReadonlySet<Scope>>;
  tokenScopes?: readonly string[];
  folderRules?: ReadonlyMap<string, FolderRules>;
  actionRules?: ReadonlyMap<string, ActionRules>;
  accountActions?: ReadonlyMap<string, ActionRules>;
  permissionRevision?: number;
  oauthConnectionPending?: boolean;
  oauthReconciliationDue?: boolean;
}

export type AccountPolicy = { scopes: Scope[]; folders: FolderRules; actions: ActionRules };

