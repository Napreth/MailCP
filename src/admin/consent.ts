import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid } from "../domain/errors.ts";
import type { References } from "../domain/references.ts";
import { senderAddresses } from "../domain/recipient-policy.ts";
import { basicScopes, consentPermissionMode, isScope, scopes, type ActionRules, type FolderRules, type Scope } from "../domain/scopes.ts";
import { availableScopes, permissionFields, requirePermissionFields, submittedGlobalRules, submittedGroups, submittedRules } from "./client-permissions.ts";
import { submittedActions } from "./action-permissions.ts";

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
  if (form.permissions_mode !== consentPermissionMode || form.action_policy !== "on") invalid("Choose account permissions.");
  requirePermissionFields(form, ["handle", "decision", "account", "all_accounts", "known_account", "inherit",
    ...permissionFields("global:"), ...accounts.flatMap(account => permissionFields(`${account.id}:`, senderAddresses(account))),
  ]);
  const allAccounts = form.all_accounts === "yes";
  const selected = formValues(form.account);
  if (allAccounts) {
    selected.clear();
    for (const account of accounts) if (account.status === "active") selected.add(account.id);
  }
  const known = allAccounts ? formValues(form.known_account) : new Set<string>();
  const inherited = formValues(form.inherit);
  const allowed = new Set(requested);
  const global = submittedGroups(form, "global:", requested);
  const bound = new Map(accounts.map(account => [account.id, account]));
  const policy = {
    global: submittedGlobalRules(form, requested), accounts: {} as Record<string, FolderRules>,
    actions: { global: submittedActions(form, "global:", [...global]), accounts: {} as Record<string, ActionRules> },
  };
  const matrix = [...selected].flatMap(accountId => {
    const account = bound.get(accountId);
    const available = account?.status === "active" ? availableScopes(account, requested) : [];
    if (!available.length) {
      if (!allAccounts) throw new MailcpError("PERMISSION_DENIED", "The account cannot grant the selected permission.");
      return [];
    }
    const useGlobal = inherited.has(accountId) || (allAccounts && !known.has(accountId));
    const prefix = `${accountId}:`;
    const chosen = useGlobal ? global : submittedGroups(form, prefix, available);
    if (!useGlobal) {
      const rules = submittedRules(form, prefix, available, refs, account);
      if (Object.keys(rules).length) policy.accounts[accountId] = rules;
      if (chosen.has("account.read")) policy.actions.accounts[accountId] = submittedActions(form, prefix, [...chosen], account);
    }
    return [...chosen].filter(scope => useGlobal ? allowed.has(scope) : available.includes(scope))
      .map(scope => ({ accountId, scope, inherits: scope === "account.read" && useGlobal }));
  });
  if (!allAccounts && !matrix.length) invalid("Choose account permissions.");
  if (new TextEncoder().encode(JSON.stringify(policy)).byteLength > 90_000) invalid("Choose fewer folders or recipients.");
  return { matrix, globalScopes: [...global], futureScopes: allAccounts ? [...global] : undefined, policy };
}
