export const scopes = [
  "account.read", "mail.read", "mail.create", "mail.insert", "mail.copy", "mail.send", "mail.modify", "mail.draft.edit",
  "mail.move", "folder.read", "folder.manage", "tag.manage", "trash.restore",
  "trash.purge",
] as const;
export type Scope = typeof scopes[number];
export const connectScope = "mcp";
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
export type ResolvedFolderRule = { mode: FolderRule["mode"]; ids: ReadonlySet<string>; unresolved?: ReadonlySet<string>;
  missingRoles?: boolean; isKnownRoleFolder?: (id: string) => boolean };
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

function sortedPermissions<T extends string>(values: readonly T[] = []) {
  return [...new Set(values)].sort();
}

export function folderRulesAuthority(rules: FolderRules = {}) {
  return Object.fromEntries(Object.entries(rules).map(([group, rule]) => [group, {
    mode: rule.mode,
    folders: sortedPermissions(rule.folders.map(folder => folder.id)),
    roles: sortedPermissions(rule.roles),
    names: sortedPermissions(rule.names),
  }]));
}

export function actionRulesAuthority(rules?: ActionRules) {
  const send = rules?.send;
  return {
    confirm: sortedPermissions(rules?.confirm),
    send: send && ("recipients" in send ? sortedPermissions(send.recipients)
      : Object.fromEntries(Object.entries(send.senders).map(([address, recipients]) => [address, sortedPermissions(recipients)]))),
  };
}

export function isFolderPermission(group: ClientPermission): group is FolderPermission {
  return (folderPermissions as readonly ClientPermission[]).includes(group);
}

export function allowsFolders(rules: readonly ResolvedFolderRule[] | undefined, ids: readonly string[], all = false) {
  if (!rules?.length) return true;
  if (!ids.length || rules.some(rule => rule.missingRoles)) return false;
  if (rules.some(rule => rule.mode === "except" && ids.some(id => rule.ids.has(id) || rule.unresolved?.has(id)
    || rule.isKnownRoleFolder?.(id) === false))) return false;
  const matches = (id: string) => rules.every(rule => rule.mode !== "only" || rule.ids.has(id));
  return all ? ids.every(matches) : ids.some(matches);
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
  // In-memory planning data only. Execution rechecks each account and its current policy.
  imapFolders?: ReadonlyMap<string, FolderRules>;
  accountVersions?: ReadonlyMap<string, number>;
  permissionRevision: number;
  oauthGrantRef?: string;
  oauthConnectionPending?: boolean;
}

export type AccountPolicy = { scopes: Scope[]; folders: FolderRules; actions: ActionRules };

