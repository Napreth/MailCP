import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid } from "../domain/errors.ts";
import type { References } from "../domain/references.ts";
import { basicScopes, clientPermissionGroups, consentPermissionMode, defaultFolderRules, isScope, legacyScopeSources, permissionGroup, scopes,
  type FolderPolicy, type Scope } from "../domain/scopes.ts";
import { availableScopes, submittedGlobalRules, submittedGroups, submittedRules } from "./client-permissions.ts";
import { applySendChoice, submittedActions } from "./action-permissions.ts";

const groupedPermissions = "groups";

export function consentScopes(requested: string[]) {
  const requestedMailScopes = requested.filter(isScope);
  return requestedMailScopes.length ? [...new Set([...basicScopes, ...requestedMailScopes])] : scopes;
}

function formValues(value: unknown) {
  const values = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (values.some(item => typeof item !== "string")) invalid("Choose account permissions.");
  return new Set(values as string[]);
}

export function consentMatrix(form: Record<string, unknown>, accounts: AccountRecord[], requested: readonly Scope[], refs: References) {
  const custom = formValues(form.permission);
  const policies = form.permissions_mode === consentPermissionMode;
  if (policies && form.action_policy !== "on") invalid("Choose account permissions.");
  const grouped = form.permissions_mode === groupedPermissions;
  const defaults = policies || grouped || form.permissions_mode === "account_defaults";
  const allAccounts = defaults && form.all_accounts === "yes";
  // Forms opened before the layout change still submit individual account permissions.
  const selected = defaults ? formValues(form.account) : new Set([...custom].map(value => value.split(":", 1)[0]));
  if (allAccounts) {
    selected.clear();
    for (const account of accounts) if (account.status === "active") selected.add(account.id);
  }
  const known = allAccounts ? formValues(form.known_account) : new Set<string>();
  const inherited = defaults ? formValues(form.inherit) : new Set<string>();
  const allowed = new Set(requested);
  function expand(value: string): Scope[] {
    if (grouped && permissionGroup(value)) {
      const supported = clientPermissionGroups[value].filter(scope => allowed.has(scope));
      if (supported.length) return supported;
    }
    if (!grouped && isScope(value) && allowed.has(value)) return [value];
    invalid("Unknown permission.");
  }
  const global = policies ? submittedGroups(form, "global:", requested)
    : new Set<Scope>([...basicScopes, ...(defaults ? [...formValues(form.global_scope)].flatMap(expand) : [])]);
  if (grouped) applySendChoice(form, "global:", global, allowed);
  if (!grouped && !policies) for (const [scope, previous] of legacyScopeSources) if (global.has(previous) && allowed.has(scope)) global.add(scope);
  const bound = new Map(accounts.map(account => [account.id, account]));
  const overrides = new Map<string, Scope[]>();
  for (const value of custom) {
    const [accountId, scope, extra] = value.split(":");
    if (!selected.has(accountId) || inherited.has(accountId)) continue;
    if (extra !== undefined) invalid("Unknown permission.");
    const entries = overrides.get(accountId) ?? [];
    entries.push(...expand(scope));
    overrides.set(accountId, entries);
  }
  const policy: FolderPolicy = {};
  if (policies) {
    policy.global = submittedGlobalRules(form, requested);
    policy.accounts = {};
  }
  const matrix = [...selected].flatMap(accountId => {
    const account = bound.get(accountId);
    const available = account?.status === "active" ? availableScopes(account, requested) : [];
    if (!available.length && !allAccounts) throw new MailcpError("PERMISSION_DENIED", "The account cannot grant the selected permission.");
    const useGlobal = inherited.has(accountId) || (allAccounts && !known.has(accountId) && !overrides.has(accountId));
    const explicit = overrides.get(accountId) ?? [];
    if (!grouped && !policies && explicit.some(scope => !available.includes(scope))) {
      throw new MailcpError("PERMISSION_DENIED", "The account cannot grant the selected permission.");
    }
    const prefix = `${accountId}:`;
    const chosen = useGlobal ? new Set(global) : policies ? submittedGroups(form, prefix, available) : new Set<Scope>([...basicScopes, ...explicit]);
    if (grouped && !useGlobal) applySendChoice(form, prefix, chosen, new Set(available));
    if (!grouped && !policies) for (const [scope, previous] of legacyScopeSources) if (chosen.has(previous)) chosen.add(scope);
    if (policies && !useGlobal && available.length) {
      const rules = submittedRules(form, prefix, available, refs, accountId);
      if (Object.keys(rules).length) policy.accounts![accountId] = rules;
    }
    if (!available.length) return [];
    return [...chosen].filter(scope => useGlobal ? allowed.has(scope) : available.includes(scope))
      .map(scope => ({ accountId, scope, inherits: scope === "account.read" && useGlobal }));
  });
  if (!allAccounts && !matrix.length) invalid("Choose account permissions.");
  if (grouped) {
    if (global.has("mail.draft.edit")) policy.global = defaultFolderRules;
    const inheritedAccounts = new Set(matrix.filter(entry => entry.inherits).map(entry => entry.accountId));
    policy.accounts = Object.fromEntries(matrix.filter(entry => entry.scope === "mail.draft.edit" && !inheritedAccounts.has(entry.accountId))
      .map(entry => [entry.accountId, defaultFolderRules]));
  }
  if (policies || grouped && form.action_policy === "on") {
    policy.actions = {
      global: submittedActions(form, "global:", [...global]),
      accounts: Object.fromEntries(matrix.filter(entry => entry.scope === "account.read" && !entry.inherits).map(entry => [
        entry.accountId, submittedActions(form, `${entry.accountId}:`,
          matrix.filter(item => item.accountId === entry.accountId).map(item => item.scope), bound.get(entry.accountId)),
      ])),
    };
  }
  if (new TextEncoder().encode(JSON.stringify(policy)).byteLength > 90_000) invalid("Choose fewer folders or recipients.");
  return { matrix, globalScopes: [...global], futureScopes: allAccounts ? [...global] : undefined, policy };
}
