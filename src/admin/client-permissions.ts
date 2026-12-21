import type { AccountRecord } from "../domain/account.ts";
import { invalid } from "../domain/errors.ts";
import { isAggregateView } from "../domain/model.ts";
import type { References } from "../domain/references.ts";
import { senderAddresses } from "../domain/recipient-policy.ts";
import { availableGroups, basicScopes, clientPermissions, folderPermissions, isFolderPermission, isSendRestriction, scopes, sharedFolderRoles,
  type FolderPermission, type FolderPolicy, type FolderRules, type Scope } from "../domain/scopes.ts";
import { capability, nativeCapability } from "../providers/capabilities.ts";
import type { ClientGrant } from "../storage/accounts.ts";
import { submittedActions } from "./action-permissions.ts";

export function availableScopes(account: AccountRecord, requested: readonly Scope[] = scopes) {
  return requested.filter(scope => ["native", "mapped"].includes(capability(account, scope)));
}

export function permissionFields(prefix: string, senders?: readonly string[]) {
  const names = ["recipients"];
  for (const group of clientPermissions) {
    names.push(`group_${group}`, `confirm_${group}`, `baseline_${group}`);
  }
  for (const group of folderPermissions) {
    names.push(`partial_${group}`, `role_${group}`, `names_${group}`);
    if (senders) names.push(`folders_${group}`);
  }
  if (senders && senders.length > 1) names.push(...senders.map(address => `recipients_${address}`));
  return names.map(name => prefix + name);
}

export function requirePermissionFields(form: Record<string, unknown>, fields: string[]) {
  const allowed = new Set(["csrf", "permissions_mode", "action_policy", ...fields]);
  if (Object.keys(form).some(name => !allowed.has(name))) invalid("Unknown permission form field. Reload the page.");
}

export function submittedGroups(form: Record<string, unknown>, prefix: string, available: readonly Scope[], current: ReadonlySet<Scope> = new Set()) {
  const selected = new Set<Scope>();
  for (const { group, scopes } of availableGroups(available)) {
    const choice = form[`${prefix}group_${group}`];
    const scoped = isFolderPermission(group) && (choice === "only" || choice === "except");
    const permittedSend = group === "send" && isSendRestriction(choice);
    if (choice !== undefined && choice !== "on" && choice !== "off" && choice !== "keep" && !scoped && !permittedSend) invalid("Unknown permission.");
    const baseline = form[`${prefix}baseline_${group}`];
    const granted = typeof baseline === "string" ? new Set(baseline.split(" ")) : current;
    for (const scope of scopes) if (choice === "on" || permittedSend || scoped && form[`${prefix}partial_${group}`] !== "on"
      || (choice === "keep" || scoped) && granted.has(scope)) selected.add(scope);
  }
  for (const scope of basicScopes) if (available.includes(scope)) selected.add(scope);
  return selected;
}

function submittedFolderNames(value: unknown) {
  if (value === undefined) return [];
  if (typeof value !== "string" || value.length > 32_000) invalid("Choose fewer folders.");
  let entries: unknown;
  try { entries = JSON.parse(value); } catch { invalid("Invalid folder list."); }
  if (!Array.isArray(entries) || entries.length > 100) invalid("Choose fewer folders.");
  const names = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") invalid("Invalid folder name.");
    const name = entry.trim().normalize("NFC");
    if (!name || name.length > 256 || /[\x00-\x1f\x7f]/.test(name)) invalid("Invalid folder name.");
    names.add(name);
  }
  return [...names];
}

function portableFolders(form: Record<string, unknown>, prefix: string, group: FolderPermission) {
  const submitted = form[`${prefix}role_${group}`];
  const picked = new Set(Array.isArray(submitted) ? submitted : submitted === undefined ? [] : [submitted]);
  const roles = sharedFolderRoles.filter(role => picked.has(role));
  if (roles.length !== picked.size) invalid("Unknown standard folder.");
  const names = submittedFolderNames(form[`${prefix}names_${group}`]);
  return { roles, ...(names.length ? { names } : {}) };
}

export function submittedGlobalRules(form: Record<string, unknown>, available: readonly Scope[], previous?: FolderRules): FolderRules {
  const rules: FolderRules = Object.fromEntries(folderPermissions.filter(group => previous?.[group]).map(group => [group, previous![group]]));
  for (const { group } of availableGroups(available)) {
    const mode = form[`global:group_${group}`];
    if (!isFolderPermission(group)) continue;
    delete rules[group];
    if (mode !== "only" && mode !== "except") continue;
    const portable = portableFolders(form, "global:", group);
    if (portable.roles.length || portable.names?.length || mode === "only") {
      rules[group] = { mode, folders: [], ...portable };
    }
  }
  return rules;
}

export function submittedRules(form: Record<string, unknown>, prefix: string, available: readonly Scope[], refs: References,
  account?: Pick<AccountRecord, "id" | "provider">): FolderRules {
  const rules: FolderRules = {};
  for (const { group } of availableGroups(available)) {
    const mode = form[`${prefix}group_${group}`];
    if (!isFolderPermission(group) || mode !== "only" && mode !== "except") continue;
    const value = form[`${prefix}folders_${group}`] ?? "[]";
    if (typeof value !== "string" || value.length > 48000) invalid("Choose fewer folders.");
    let entries: unknown;
    try { entries = JSON.parse(value); } catch { invalid("Invalid folder list."); }
    if (!Array.isArray(entries) || entries.length > 100) invalid("Choose fewer folders.");
    const folders = new Map<string, { id: string; name: string }>();
    for (const entry of entries) {
      if (!entry || typeof entry.id !== "string" || typeof entry.name !== "string" || entry.name.length > 512) invalid("Invalid folder list.");
      const ref = refs.parse(entry.id, "folder");
      if (!account || ref.account !== account.id || isAggregateView(account.provider, ref.parts[0])) invalid("Choose a folder from the selected account.");
      folders.set(entry.id, { id: entry.id, name: entry.name });
    }
    const portable = portableFolders(form, prefix, group);
    if (folders.size || portable.roles.length || portable.names?.length || mode === "only") {
      rules[group] = { mode, folders: [...folders.values()], ...portable };
    }
  }
  return rules;
}

export function globalGrantScopes(accounts: AccountRecord[], grant: ClientGrant): readonly Scope[] {
  if (grant.future.length) return scopes;
  return scopes.filter(scope => basicScopes.some(basic => basic === scope)
    || accounts.some(account => nativeCapability(account, scope) !== "unsupported"));
}

export function bulkPermissionChange(form: Record<string, unknown>, accounts: AccountRecord[], grant: ClientGrant, refs: References) {
  requirePermissionFields(form, ["revision", "updated_at", "account_snapshot", "all_accounts", "all_accounts_mode",
    ...permissionFields("global:"), ...accounts.flatMap((account, index) => {
      const prefix = `${index}:`;
      return [`${prefix}enabled`, `${prefix}inherit`, `${prefix}custom`, ...permissionFields(prefix, senderAddresses(account))];
    }),
  ]);
  const allAccounts = form.all_accounts === "yes";
  const mode = form.all_accounts_mode;
  if (mode !== "edit" && mode !== "keep") invalid("Choose account permissions.");
  const includeFuture = allAccounts || mode === "keep" && grant.future.length > 0;
  const globalAvailable = globalGrantScopes(accounts, grant);
  const global = submittedGroups(form, "global:", globalAvailable, new Set(grant.global));
  for (const scope of grant.global) if (!globalAvailable.includes(scope)) global.add(scope);
  const selected: { accountId: string; scope: Scope; inherits: boolean }[] = [];
  const removed: { accountId: string; scope: Scope }[] = [];
  const policy = {
    global: submittedGlobalRules(form, globalAvailable, grant.folderPolicy.global),
    accounts: { ...grant.folderPolicy.accounts },
    actions: { global: submittedActions(form, "global:", [...global]), accounts: { ...grant.folderPolicy.actions?.accounts } },
  } satisfies FolderPolicy;
  accounts.forEach((account, index) => {
    const prefix = `${index}:`;
    const available = availableScopes(account);
    if (!available.length) return;
    const current = new Set(grant.permissions.filter(item => item.accountId === account.id).map(item => item.scope));
    const enabled = allAccounts || form[`${prefix}enabled`] === "on";
    const inherits = enabled && (form[`${prefix}inherit`] === "on"
      || allAccounts && current.size === 0 && form[`${prefix}custom`] !== "on");
    const chosen = !enabled ? new Set<Scope>() : inherits ? global
      : submittedGroups(form, prefix, available, current);
    if (enabled && !inherits) {
      const editable = new Set(availableGroups(available).map(item => item.group));
      const unavailable = new Set(clientPermissions.filter(group => !editable.has(group)));
      const rules = submittedRules(form, prefix, available, refs, account);
      const previousRules = grant.folderPolicy.accounts?.[account.id];
      for (const group of folderPermissions) {
        if (unavailable.has(group) && previousRules?.[group]) rules[group] = previousRules[group];
      }
      if (Object.keys(rules).length) policy.accounts![account.id] = rules;
      else delete policy.accounts![account.id];
      const actions = submittedActions(form, prefix, [...chosen], account);
      const previous = grant.folderPolicy.actions?.accounts[account.id];
      if (previous) {
        actions.confirm.push(...previous.confirm.filter(group => unavailable.has(group)));
        if (unavailable.has("send") && previous.send) actions.send = previous.send;
      }
      policy.actions.accounts[account.id] = actions;
    } else {
      delete policy.accounts![account.id];
      delete policy.actions.accounts[account.id];
    }
    for (const scope of chosen) selected.push({ accountId: account.id, scope, inherits: inherits && scope === "account.read" });
    for (const scope of current) {
      if (!chosen.has(scope) && (!enabled || inherits || available.includes(scope))) removed.push({ accountId: account.id, scope });
    }
  });
  if (new TextEncoder().encode(JSON.stringify(policy)).byteLength > 90_000) invalid("Choose fewer folders or recipients.");
  return { global: [...global], selected, removed, policy, includeFuture };
}
