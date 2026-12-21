import { accountAllows, accountSettings, sameAccountAuthorization, type AccountConfig, type AccountRecord, type AccountSettings, type Credential } from "../domain/account.ts";
import { canonical } from "../domain/canonical.ts";
import { providerKinds, type ProviderKind } from "../domain/model.ts";
import { MailcpError, missing } from "../domain/errors.ts";
import { actionRulesAuthority, basicScopes, folderRulesAuthority, isScope, scopes,
  type Access, type ActionRules, type FolderPolicy, type FolderRules, type GrantIdentity, type Scope } from "../domain/scopes.ts";
import { Vault } from "../credentials/vault.ts";
import type { CommonEnv } from "../env.ts";
import { OutlookCooldown, outlookCooldownTable } from "./outlook.ts";

type StoredAccount = Omit<AccountRecord, "config" | "settings"> & { config_json: string; settings_json: string };
type Grant = { id: string; user_id: string; oauth_grant_ref: string | null; client_id: string; version: number; revoked_at: number | null;
  permission_revision: number; folder_policy: string; oauth_resource: string | null; oauth_connected_at: number | null };
export type ClientAccount = { client_id: string; name: string | null; grant_id: string; future_accounts: number; account_id: string | null };
export type ClientAuthorization = { id: string; name: string; created_at: number };
type GrantPermission = { accountId: string; scope: Scope };
type SelectedGrantPermission = GrantPermission & { inherits: boolean };
export type AccountRequirement = { accountId: string; scopes: readonly Scope[] };
export type ClientGrant = {
  id: string; name: string; revision: number; global: Scope[]; future: Scope[]; futureOwner: Scope[];
  updatedAt: number;
  permissions: (GrantPermission & { inherits: number })[];
  folderPolicy: FolderPolicy;
};
export const accountProviderParameters = providerKinds.map(() => "?").join(", ");
export const mailAccounts = `a.provider IN (${accountProviderParameters})
  AND EXISTS (SELECT 1 FROM json_each(a.config_json, '$.services') WHERE value='mail')`;

const accountSnapshotMatches = `(SELECT COUNT(*)=? AND COUNT(seen.key)=? FROM accounts a
  LEFT JOIN json_each(?) seen ON json_extract(seen.value,'$[0]')=a.id AND json_extract(seen.value,'$[1]')=a.auth_version
  WHERE a.user_id=? AND a.status='active' AND ${mailAccounts})`;

function grantAccountsChanged(grant: ClientGrant, selected: SelectedGrantPermission[], removed: GrantPermission[]) {
  const key = ({ accountId, scope }: GrantPermission) => `${accountId}:${scope}`;
  const current = new Map(grant.permissions.map(permission => [key(permission), permission.inherits]));
  return removed.some(permission => current.has(key(permission))) || selected.some(permission => {
    const inherits = current.get(key(permission));
    return inherits === undefined || permission.scope === "account.read" && Boolean(inherits) !== permission.inherits;
  });
}

function grantPolicyAuthority(policy: FolderPolicy) {
  const accounts = Object.entries(policy.accounts ?? {}).filter(([, rules]) => Object.keys(rules).length);
  const actions = Object.entries(policy.actions?.accounts ?? {}).filter(([, rules]) => rules.confirm?.length || rules.send);
  return {
    global: folderRulesAuthority(policy.global),
    accounts: Object.fromEntries(accounts.map(([id, rules]) => [id, folderRulesAuthority(rules)])),
    actions: {
      global: actionRulesAuthority(policy.actions?.global),
      accounts: Object.fromEntries(actions.map(([id, rules]) => [id, actionRulesAuthority(rules)])),
    },
  };
}

function grantFolderPolicy(value: string): FolderPolicy {
  const policy: FolderPolicy = JSON.parse(value);
  if (Object.values(policy.global ?? {}).some(rule => rule.folders.length)) {
    throw new MailcpError("PERMISSION_DENIED", "Global folder rules must use folder names or roles.");
  }
  return policy;
}

function sameScopeSet(left: Scope[], right: Scope[]) {
  const previous = new Set(left);
  const next = new Set(right);
  return previous.size === next.size && [...next].every(scope => previous.has(scope));
}

const mailboxLimits = { read: 120, write: 90 };
type MailboxQuota = Partial<Record<keyof typeof mailboxLimits, number>>;

export class MailboxRateLimit extends MailcpError {
  constructor(until: number, provider: ProviderKind) {
    super("RATE_LIMITED", "The request limit for this account was reached.", secondsUntil(until), provider);
  }
}

export function accountSnapshot(accounts: AccountRecord[]) {
  return accounts.filter(account => account.status === "active").map(account => [account.id, account.auth_version] as const);
}

export function currentAccountVersion(access: Access, account: AccountRecord) {
  return !access.accountVersions || access.accountVersions.get(account.id) === account.auth_version;
}

export interface StoredCredential {
  kind: Credential["kind"];
  sealed: string;
  expires_at: number | null;
  revision: number;
  lease_id: string | null;
  lease_until: number | null;
}

function accountRow(row: StoredAccount): AccountRecord {
  const { config_json, settings_json, ...fields } = row;
  const config: AccountConfig = { ...JSON.parse(config_json) as AccountConfig, services: ["mail"] };
  return { ...fields, config, settings: accountSettings(JSON.parse(settings_json)) };
}

export class Accounts {
  readonly db: D1Database;
  readonly vault: Vault;

  constructor(env: CommonEnv) {
    this.db = env.DB;
    this.vault = new Vault(env);
  }

  async identify(issuer: string, subject: string, displayName: string | null) {
    const user = await this.db.prepare(`INSERT INTO users (id, identity_issuer, identity_subject, created_at, identity_display_name)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(identity_issuer, identity_subject) DO UPDATE
      SET identity_display_name=COALESCE(excluded.identity_display_name, users.identity_display_name)
      WHERE users.status='active' RETURNING id`)
      .bind(crypto.randomUUID(), issuer, subject, Date.now(), displayName).first<{ id: string }>();
    if (!user) throw new MailcpError("PERMISSION_DENIED", "The user is disabled.");
    return user.id;
  }

  async account(userId: string, id: string) {
    const row = await this.db.prepare(`SELECT a.* FROM accounts a WHERE a.id=? AND a.user_id=? AND ${mailAccounts}`)
      .bind(id, userId, ...providerKinds).first<StoredAccount>();
    if (!row) missing("The requested account is unavailable.");
    return accountRow(row);
  }

  async byIds(userId: string, ids: readonly string[]) {
    const { results } = await this.db.prepare(`SELECT a.* FROM accounts a WHERE a.user_id=?
      AND a.id IN (SELECT value FROM json_each(?)) AND ${mailAccounts}`)
      .bind(userId, JSON.stringify(ids), ...providerKinds).all<StoredAccount>();
    return results.map(accountRow);
  }

  // An approval can name just one of several mailboxes with the same address.
  // Check the owner's bindings, including accounts outside this client's grant.
  async ambiguousMailboxes(userId: string) {
    const { results } = await this.db.prepare(`SELECT id, address FROM (
      SELECT a.id, a.address, COUNT(*) OVER (PARTITION BY a.address COLLATE NOCASE) AS copies
      FROM accounts a WHERE a.user_id=? AND ${mailAccounts}
    ) WHERE copies>1`).bind(userId, ...providerKinds).all<{ id: string; address: string }>();
    return new Map(results.map(row => [row.id, row.address]));
  }

  async authorizedClientCount(userId: string, accountId: string, activeRefs: string[]) {
    return await this.db.prepare(`SELECT COUNT(DISTINCT g.client_id) AS count
      FROM grant_accounts p JOIN grants g ON g.id=p.grant_id AND g.user_id=p.user_id
      WHERE p.user_id=? AND p.account_id=? AND p.scope IN (SELECT value FROM json_each(?))
        AND g.revoked_at IS NULL AND g.oauth_grant_ref IN (SELECT value FROM json_each(?))`)
      .bind(userId, accountId, JSON.stringify(scopes), JSON.stringify(activeRefs)).first<number>("count") ?? 0;
  }

  async list(userId: string, after = "", limit = 101) {
    const { results } = await this.db.prepare(`SELECT a.* FROM accounts a WHERE a.user_id=? AND a.id>?
      AND ${mailAccounts} ORDER BY a.id LIMIT ?`)
      .bind(userId, after, ...providerKinds, limit).all<StoredAccount>();
    return results.map(accountRow);
  }

  async bind(userId: string, provider: ProviderKind, externalKey: string, address: string, config: AccountConfig,
    credential: Credential, settings: AccountSettings, displayName: string | null) {
    const proposedId = crypto.randomUUID();
    const row = await this.db.prepare("SELECT id, status FROM accounts WHERE user_id = ? AND provider = ? AND external_key = ?")
      .bind(userId, provider, externalKey).first<{ id: string; status: AccountRecord["status"] }>();
    const id = row?.id ?? proposedId;
    const sealed = await this.vault.seal(credential, "credential", userId, id, credential.kind);
    const now = Date.now();
    const statements = [
      this.db.prepare(`INSERT INTO accounts (id, user_id, provider, external_key, address, display_name, config_json, settings_json, status, created_at, settings_updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        ON CONFLICT(id) DO UPDATE SET address=excluded.address, display_name=excluded.display_name,
        config_json=excluded.config_json, settings_json=excluded.settings_json, status='active', auth_version=accounts.auth_version+1,
        settings_updated_at=MAX(accounts.settings_updated_at+1,excluded.settings_updated_at)
        WHERE accounts.user_id=excluded.user_id`)
        .bind(id, userId, provider, externalKey, address, displayName, JSON.stringify(config), JSON.stringify(settings), now, now),
      this.db.prepare(`INSERT INTO credentials (account_id, kind, sealed, expires_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET kind=excluded.kind, sealed=excluded.sealed,
        expires_at=excluded.expires_at, revision=credentials.revision+1, lease_id=NULL, lease_until=NULL`)
        .bind(id, credential.kind, sealed, credential.kind === "oauth" ? credential.expires_at : null),
      this.db.prepare("DELETE FROM grant_accounts WHERE account_id = ? AND user_id = ?").bind(id, userId),
    ];
    if (!row || row.status === "disabled") {
      statements.push(this.db.prepare(`INSERT INTO grant_accounts (grant_id, account_id, user_id, scope, owner_added, inherits_global)
        SELECT g.id, ?, g.user_id, permission.value,
          EXISTS (SELECT 1 FROM json_each(g.future_owner_scopes) WHERE value=permission.value), permission.value='account.read'
        FROM grants g CROSS JOIN json_each(g.future_account_scopes) permission
        WHERE g.user_id=? AND g.revoked_at IS NULL AND permission.value IN (SELECT value FROM json_each(?))`)
        .bind(id, userId, JSON.stringify(scopes)));
    }
    await this.db.batch(statements);
    return id;
  }

  async update(account: AccountRecord, displayName: string | null, settings: AccountSettings, connection?: {
    config: AccountConfig; credential: Credential; externalKey?: string; address?: string; revoke?: "all" | "send"; authorizationChanged?: boolean;
  }) {
    const { id, user_id: user, auth_version: version } = account;
    const matches = [id, user, version, account.settings_updated_at] as const;
    const authorizationChanged = Boolean(connection && connection.authorizationChanged !== false)
      || !sameAccountAuthorization(settings, account.settings);
    const now = Date.now();
    const statements: D1PreparedStatement[] = [];
    if (connection) {
      const credential = connection.credential;
      const sealed = await this.vault.seal(credential, "credential", user, id, credential.kind);
      if (connection.revoke) {
        const unchanged = "EXISTS (SELECT 1 FROM accounts WHERE id=? AND user_id=? AND auth_version=? AND settings_updated_at=?)";
        if (connection.revoke === "send") {
          statements.push(this.db.prepare(`UPDATE grants SET permissions_updated_at=MAX(permissions_updated_at+1,?)
            WHERE user_id=? AND id IN (SELECT grant_id FROM grant_accounts WHERE account_id=? AND user_id=? AND scope='mail.send')
              AND ${unchanged}`).bind(now, user, id, user, ...matches));
        }
        statements.push(this.db.prepare(`DELETE FROM grant_accounts WHERE account_id=? AND user_id=? AND (?='all' OR scope='mail.send')
          AND ${unchanged}`).bind(id, user, connection.revoke, ...matches));
      }
      statements.push(this.db.prepare(`INSERT INTO credentials (account_id, kind, sealed, expires_at)
        SELECT id,?,?,? FROM accounts WHERE id=? AND user_id=? AND auth_version=? AND settings_updated_at=?
        ON CONFLICT(account_id) DO UPDATE SET kind=excluded.kind, sealed=excluded.sealed,
        expires_at=excluded.expires_at, revision=credentials.revision+1, lease_id=NULL, lease_until=NULL`)
        .bind(credential.kind, sealed, credential.kind === "oauth" ? credential.expires_at : null, ...matches));
    }
    statements.push(this.db.prepare(`UPDATE accounts SET display_name=?, settings_json=?, config_json=?, address=?,
      external_key=?, status=?, auth_version=auth_version+?,settings_updated_at=MAX(settings_updated_at+1,?)
      WHERE id=? AND user_id=? AND auth_version=? AND settings_updated_at=?`)
      .bind(displayName, JSON.stringify(settings), JSON.stringify(connection?.config ?? account.config), connection?.address ?? account.address,
        connection?.externalKey ?? account.external_key, connection ? "active" : account.status, Number(authorizationChanged), now, ...matches));
    const result = (await this.db.batch(statements)).at(-1);
    if (!result?.meta.changes) throw new MailcpError("CONFLICT", "The account changed. Reload the page.");
  }

  async disconnect(userId: string, accountId: string) {
    await this.account(userId, accountId);
    await this.db.batch([
      this.db.prepare("UPDATE accounts SET status='disabled',auth_version=auth_version+1,settings_updated_at=MAX(settings_updated_at+1,?) WHERE id=? AND user_id=?")
        .bind(Date.now(), accountId, userId),
      this.db.prepare("DELETE FROM credentials WHERE account_id=?").bind(accountId),
      this.db.prepare("DELETE FROM grant_accounts WHERE account_id=? AND user_id=?").bind(accountId, userId),
    ]);
  }

  async stored(accountId: string) {
    const row = await this.db.prepare("SELECT * FROM credentials WHERE account_id = ? AND kind IN ('oauth', 'imap')")
      .bind(accountId).first<StoredCredential>();
    if (!row) throw new MailcpError("REAUTH_REQUIRED", "Reconnect the upstream account.");
    return row;
  }

  async storedMany(accountIds: readonly string[]) {
    const { results } = await this.db.prepare(`SELECT * FROM credentials WHERE account_id IN (SELECT value FROM json_each(?))
      AND kind IN ('oauth', 'imap')`).bind(JSON.stringify(accountIds)).all<StoredCredential & { account_id: string }>();
    return new Map(results.map(row => [row.account_id, row]));
  }

  async credential(account: AccountRecord, stored: StoredCredential) {
    return this.vault.open<Credential>(stored.sealed, "credential", account.user_id, account.id, stored.kind);
  }

  async access(identity: GrantIdentity, clientId?: string, tokenScopes?: readonly string[]): Promise<Access> {
    type Permission = { account_id: string; provider: ProviderKind; scope: string; owner_added: number; inherits_global: number; settings_json: string; auth_version: number };
    const [grants, permissions] = await this.db.batch<Grant | Permission>([
      this.db.prepare(`SELECT g.* FROM grants g JOIN users u ON u.id=g.user_id
      WHERE g.id=? AND g.user_id=? AND g.version=? AND g.revoked_at IS NULL
      AND g.oauth_grant_ref IS NOT NULL AND g.oauth_resource IS NOT NULL AND u.status='active'`)
        .bind(identity.grantId, identity.userId, identity.version),
      this.db.prepare(`SELECT p.account_id, p.scope, p.owner_added, p.inherits_global, a.provider, a.settings_json, a.auth_version FROM grant_accounts p
        JOIN accounts a ON a.id=p.account_id AND a.user_id=p.user_id
        WHERE p.grant_id=? AND p.user_id=? AND ${mailAccounts} ORDER BY p.account_id`)
        .bind(identity.grantId, identity.userId, ...providerKinds),
    ]);
    const row = grants.results[0] as Grant | undefined;
    if (!row || (clientId && row.client_id !== clientId)) {
      throw new MailcpError("PERMISSION_DENIED", "The authorization is unavailable or revoked.");
    }
    const policy = grantFolderPolicy(row.folder_policy);
    const folderRules = new Map<string, FolderRules>();
    const actionRules = new Map<string, ActionRules>();
    const accountActions = new Map<string, ActionRules>();
    const imapFolders = new Map<string, FolderRules>();
    const accountVersions = new Map<string, number>();
    const tokenScopeSet = tokenScopes && new Set(tokenScopes);
    const scopes = new Map<string, Set<Scope>>();
    const known = (permissions.results as Permission[]).filter((entry): entry is Permission & { scope: Scope } => isScope(entry.scope));
    const byAccount = Map.groupBy(known, permission => permission.account_id);
    for (const [id, entries] of byAccount) {
      const settings = accountSettings(JSON.parse(entries[0].settings_json));
      if (!settings.policy) continue;
      const group = new Set<Scope>(basicScopes);
      for (const { scope, owner_added } of entries) {
        if (accountAllows(settings, scope) && (!tokenScopeSet || owner_added || tokenScopeSet.has(scope))) {
          group.add(scope);
        }
      }
      scopes.set(id, group);
      accountVersions.set(id, entries[0].auth_version);
      accountActions.set(id, settings.policy.actions);
      if (entries[0].provider === "imap") imapFolders.set(id, settings.policy.folders);
      const global = entries.some(entry => entry.scope === "account.read" && entry.inherits_global);
      const rules = global ? policy.global : policy.accounts?.[id];
      if (rules) folderRules.set(id, rules);
      const actions = global ? policy.actions?.global : policy.actions?.accounts[id];
      if (actions) actionRules.set(id, actions);
    }
    return { ...identity, scopes, tokenScopes, folderRules, actionRules, accountActions, imapFolders, accountVersions, permissionRevision: row.permission_revision,
      oauthGrantRef: row.oauth_grant_ref ?? undefined,
      oauthConnectionPending: row.oauth_connected_at === null || undefined };
  }

  private requireGrant(access: Access, accountId: string, scopes: readonly Scope[]) {
    const allowed = access.scopes.get(accountId);
    if (!allowed || !scopes.every(scope => allowed.has(scope))) {
      throw new MailcpError("PERMISSION_DENIED", "The grant does not authorize the account and operation.");
    }
  }

  private requireAccount(access: Access, account: AccountRecord, scopes: readonly Scope[], active: boolean) {
    if (active && account.status !== "active") {
      throw new MailcpError("REAUTH_REQUIRED", "Reconnect the upstream account.");
    }
    // The approval rules and the account used to execute them must come from the same authorization.
    if (account.status === "active" && !currentAccountVersion(access, account)) {
      throw new MailcpError("PERMISSION_DENIED", "The account authorization changed. Submit the request again.");
    }
    if (scopes.some(scope => !accountAllows(account.settings, scope))) {
      throw new MailcpError("PERMISSION_DENIED", "The account does not allow this operation.");
    }
    return account;
  }

  async require(access: Access, accountId: string, scopes: readonly Scope[], active = true) {
    this.requireGrant(access, accountId, scopes);
    return this.requireAccount(access, await this.account(access.userId, accountId), scopes, active);
  }

  async requireMany(access: Access, requirements: readonly AccountRequirement[], active = true) {
    if (!requirements.length) return [];
    for (const { accountId, scopes } of requirements) this.requireGrant(access, accountId, scopes);
    const ids = [...new Set(requirements.map(requirement => requirement.accountId))];
    const accounts = new Map((await this.byIds(access.userId, ids)).map(account => [account.id, account]));
    return requirements.map(({ accountId, scopes }) => {
      const account = accounts.get(accountId);
      if (!account) missing("The requested account is unavailable.");
      return this.requireAccount(access, account, scopes, active);
    });
  }

  async grant(userId: string, id: string) {
    return this.db.prepare("SELECT * FROM grants WHERE user_id=? AND id=?").bind(userId, id).first<Grant>();
  }

  async linkedGrants(userId: string) {
    return (await this.db.prepare(`SELECT oauth_grant_ref,oauth_missing_at FROM grants
      WHERE user_id=? AND revoked_at IS NULL AND oauth_grant_ref IS NOT NULL AND oauth_resource IS NOT NULL`)
      .bind(userId).all<{ oauth_grant_ref: string; oauth_missing_at: number | null }>()).results;
  }

  async reconcileGrants(userId: string, missing: string[], recovered: string[], revoked: string[], now: number) {
    const statements = [];
    const matches = "user_id=? AND revoked_at IS NULL AND oauth_grant_ref IN (SELECT value FROM json_each(?))";
    if (missing.length) statements.push(this.db.prepare(`UPDATE grants SET oauth_missing_at=?
      WHERE ${matches} AND oauth_missing_at IS NULL`).bind(now, userId, JSON.stringify(missing)));
    if (recovered.length) statements.push(this.db.prepare(`UPDATE grants SET oauth_missing_at=NULL WHERE ${matches}`)
      .bind(userId, JSON.stringify(recovered)));
    if (revoked.length) statements.push(this.db.prepare(`UPDATE grants SET revoked_at=?,version=version+1
      WHERE ${matches} AND oauth_missing_at<=?`).bind(now, userId, JSON.stringify(revoked), now - 3_600_000));
    if (statements.length) await this.db.batch(statements);
  }

  async clients(userId: string, activeRefs: string[]) {
    return (await this.db.prepare(`WITH active AS (
      SELECT * FROM grants WHERE user_id=? AND revoked_at IS NULL AND oauth_grant_ref IN (SELECT value FROM json_each(?))
    ), clients AS (
      SELECT client_id, MAX(client_name) AS name, MAX(created_at) AS recent FROM active
      GROUP BY client_id
    ) SELECT DISTINCT c.client_id, c.name, g.id AS grant_id, p.account_id,
      EXISTS (SELECT 1 FROM json_each(g.future_account_scopes) WHERE value='account.read') AS future_accounts
      FROM clients c JOIN active g ON g.client_id=c.client_id
      LEFT JOIN grant_accounts p ON p.grant_id=g.id AND p.user_id=g.user_id AND p.scope IN (SELECT value FROM json_each(?))
      ORDER BY c.recent DESC, c.client_id, g.created_at DESC, g.id, p.account_id`)
      .bind(userId, JSON.stringify(activeRefs), JSON.stringify(scopes)).all<ClientAccount>()).results;
  }

  async clientAuthorizations(userId: string, grantId: string, activeRefs: string[]) {
    const { results } = await this.db.prepare(`WITH active AS (
      SELECT * FROM grants WHERE user_id=? AND revoked_at IS NULL AND oauth_grant_ref IN (SELECT value FROM json_each(?))
    ) SELECT g.id, COALESCE(NULLIF(g.client_name,''), g.client_id) AS name, g.created_at
      FROM active g WHERE g.client_id=(SELECT client_id FROM active WHERE id=?)
      ORDER BY g.created_at DESC, g.id`).bind(userId, JSON.stringify(activeRefs), grantId).all<ClientAuthorization>();
    if (!results.length) missing("The client authorization is unavailable.");
    return results;
  }

  async clientGrant(userId: string, id: string, activeRefs?: string[]): Promise<ClientGrant> {
    const active = activeRefs ? JSON.stringify(activeRefs) : null;
    const grant = await this.db.prepare(`SELECT g.id, COALESCE(NULLIF(g.client_name,''), g.client_id) AS name,
      g.permission_revision AS revision, g.permissions_updated_at AS updatedAt, g.permission_defaults AS global,
      g.future_account_scopes AS future, g.future_owner_scopes AS futureOwner,
      g.folder_policy AS folderPolicy,
      (SELECT json_group_array(json_object('accountId', p.account_id, 'scope', p.scope, 'inherits', p.inherits_global))
        FROM grant_accounts p WHERE p.grant_id=g.id AND p.user_id=g.user_id) AS permissions
      FROM grants g WHERE g.id=? AND g.user_id=? AND g.revoked_at IS NULL AND g.oauth_grant_ref IS NOT NULL AND g.oauth_resource IS NOT NULL
      AND (? IS NULL OR g.oauth_grant_ref IN (SELECT value FROM json_each(?)))`)
      .bind(id, userId, active, active).first<{ id: string; name: string; revision: number; updatedAt: number; global: string; future: string; futureOwner: string; permissions: string; folderPolicy: string }>();
    if (!grant) missing("The client authorization is unavailable.");
    return { ...grant, global: (JSON.parse(grant.global) as string[]).filter(isScope),
      future: (JSON.parse(grant.future) as string[]).filter(isScope), futureOwner: (JSON.parse(grant.futureOwner) as string[]).filter(isScope),
      permissions: (JSON.parse(grant.permissions) as ClientGrant["permissions"]).filter(permission => isScope(permission.scope)),
      folderPolicy: grantFolderPolicy(grant.folderPolicy) };
  }

  async updateGrantPermissions(userId: string, grant: ClientGrant, accounts: AccountRecord[], global: Scope[],
    selected: SelectedGrantPermission[], removed: GrantPermission[], policy: FolderPolicy, includeFuture: boolean) {
    const snapshot = accountSnapshot(accounts);
    const editable = `id=? AND user_id=? AND permission_revision=? AND permissions_updated_at=? AND revoked_at IS NULL
      AND oauth_grant_ref IS NOT NULL AND oauth_resource IS NOT NULL AND ${accountSnapshotMatches}`;
    const match = [grant.id, userId, grant.revision, grant.updatedAt, snapshot.length, snapshot.length, JSON.stringify(snapshot), userId, ...providerKinds];
    const future = includeFuture ? global : [];
    const futureOwner = future.filter(scope => !grant.future.includes(scope) || grant.futureOwner.includes(scope));
    if (!grantAccountsChanged(grant, selected, removed) && sameScopeSet(global, grant.global)
      && sameScopeSet(future, grant.future) && sameScopeSet(futureOwner, grant.futureOwner)
      && canonical(grantPolicyAuthority(policy)) === canonical(grantPolicyAuthority(grant.folderPolicy))) {
      return this.requireEditableGrant(editable, match);
    }
    const result = await this.db.batch([
      this.db.prepare(`DELETE FROM grant_accounts WHERE grant_id IN (SELECT id FROM grants WHERE ${editable})
        AND (account_id,scope) IN (SELECT json_extract(value,'$.accountId'),json_extract(value,'$.scope') FROM json_each(?))`)
        .bind(...match, JSON.stringify(removed)),
      this.db.prepare(`INSERT INTO grant_accounts (grant_id, account_id, user_id, scope, owner_added, inherits_global)
        SELECT grant.id,json_extract(entry.value,'$.accountId'),grant.user_id,json_extract(entry.value,'$.scope'),1,json_extract(entry.value,'$.inherits')
        FROM (SELECT id,user_id FROM grants WHERE ${editable}) grant CROSS JOIN json_each(?) entry WHERE 1
        ON CONFLICT(grant_id, account_id, scope) DO UPDATE SET inherits_global=excluded.inherits_global
        WHERE excluded.scope='account.read'`).bind(...match, JSON.stringify(selected)),
      this.db.prepare(`UPDATE grants SET permission_revision=permission_revision+1,permissions_updated_at=MAX(permissions_updated_at+1,?),
        permission_defaults=?,future_account_scopes=?,future_owner_scopes=?,folder_policy=? WHERE ${editable}`)
        .bind(Date.now(), JSON.stringify(global), JSON.stringify(future), JSON.stringify(futureOwner), JSON.stringify(policy), ...match),
    ]);
    if (!result[2].meta.changes) throw new MailcpError("CONFLICT", "Permissions changed. Reload the page.");
  }

  private async requireEditableGrant(guard: string, match: readonly (string | number)[]) {
    if (!await this.db.prepare(`SELECT 1 FROM grants WHERE ${guard}`).bind(...match).first()) {
      throw new MailcpError("CONFLICT", "Permissions changed. Reload the page.");
    }
  }

  async createGrant(userId: string, client: string, matrix: (GrantPermission & { inherits: boolean })[], name: string,
    global: Scope[], future?: { scopes: Scope[]; accounts: AccountRecord[] }, policy: FolderPolicy = {}) {
    const grantId = crypto.randomUUID();
    // Either a newly bound account sees this policy, or the current-account snapshot must include it.
    const snapshot = future ? accountSnapshot(future.accounts) : undefined;
    const guard = snapshot ? `WHERE ${accountSnapshotMatches}` : "";
    const now = Date.now();
    const result = await this.db.batch([
      this.db.prepare(`INSERT INTO grants (id, user_id, client_id, created_at, client_name, future_account_scopes, permission_defaults, folder_policy, permissions_updated_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? ${guard}`).bind(grantId, userId, client, now, name, JSON.stringify(future?.scopes ?? []), JSON.stringify(global), JSON.stringify(policy), now,
          ...(snapshot ? [snapshot.length, snapshot.length, JSON.stringify(snapshot), userId, ...providerKinds] : [])),
      this.db.prepare(`INSERT INTO grant_accounts (grant_id, account_id, user_id, scope, inherits_global)
        SELECT ?, json_extract(value,'$.accountId'), ?, json_extract(value,'$.scope'), json_extract(value,'$.inherits') FROM json_each(?) WHERE EXISTS (SELECT 1 FROM grants WHERE id=?)`)
        .bind(grantId, userId, JSON.stringify(matrix), grantId),
    ]);
    if (!result[0].meta.changes) throw new MailcpError("CONFLICT", "The account changed. Reload the page.");
    return { userId, grantId, version: 1 };
  }

  async linkGrant(identity: GrantIdentity, oauthId: string, resource: string) {
    return this.db.prepare(`UPDATE grants SET oauth_grant_ref=?,oauth_resource=?,oauth_missing_at=NULL
      WHERE id=? AND user_id=? AND version=? AND revoked_at IS NULL
      AND ((oauth_grant_ref IS NULL AND oauth_resource IS NULL) OR (oauth_grant_ref=? AND oauth_resource=?)) RETURNING id`)
      .bind(oauthId, resource, identity.grantId, identity.userId, identity.version, oauthId, resource).first();
  }

  async connectGrant(identity: GrantIdentity, clientId: string, resource: string, replace: boolean) {
    const { userId, grantId, version } = identity;
    const now = Date.now();
    const liveGrant = "id=? AND user_id=? AND client_id=? AND oauth_resource=? AND version=? AND revoked_at IS NULL AND oauth_grant_ref IS NOT NULL";
    const current = [grantId, userId, clientId, resource, version] as const;
    const peers = "user_id=? AND client_id=? AND oauth_resource=? AND revoked_at IS NULL";
    const sameAudience = [userId, clientId, resource] as const;
    const consent = "(SELECT created_at,id FROM grants WHERE id=?)";
    const statements = [
      this.db.prepare(`UPDATE grants SET oauth_connected_at=COALESCE(oauth_connected_at,?)
        WHERE ${liveGrant} AND (?=0 OR NOT EXISTS (
          SELECT 1 FROM grants WHERE ${peers} AND oauth_connected_at IS NOT NULL AND (created_at,id)>${consent}
        )) RETURNING id`).bind(now, ...current, replace ? 1 : 0, ...sameAudience, grantId),
    ];
    if (replace) statements.push(this.db.prepare(`UPDATE grants SET revoked_at=?,version=version+1
      WHERE ${peers} AND (created_at,id)<${consent}
      AND EXISTS (SELECT 1 FROM grants WHERE ${liveGrant} AND oauth_connected_at IS NOT NULL)
      RETURNING oauth_grant_ref`).bind(now, ...sameAudience, grantId, ...current));
    const [activation, retired] = await this.db.batch<{ oauth_grant_ref: string | null }>(statements);
    if (!activation.results.length) throw new MailcpError("PERMISSION_DENIED", "The authorization is unavailable or revoked.");
    return retired?.results.flatMap(row => row.oauth_grant_ref ? [row.oauth_grant_ref] : []) ?? [];
  }

  async revoke(userId: string, id: string) {
    return this.db.prepare(`UPDATE grants SET revoked_at=?, version=version+1
      WHERE id=? AND user_id=? AND revoked_at IS NULL RETURNING oauth_grant_ref`)
      .bind(Date.now(), id, userId).first<{ oauth_grant_ref: string | null }>();
  }

  async revokeClient(userId: string, clientId: string) {
    return (await this.db.prepare(`UPDATE grants SET revoked_at=?, version=version+1
      WHERE user_id=? AND client_id=? AND revoked_at IS NULL RETURNING oauth_grant_ref`)
      .bind(Date.now(), userId, clientId).all<{ oauth_grant_ref: string | null }>()).results;
  }

  async limitMailbox(account: AccountRecord, quotas: MailboxQuota) {
    const kinds = (["read", "write"] as const).filter(kind => quotas[kind]);
    const limits = kinds.map(kind => ({ key: `${kind}:${account.user_id}:${account.id}`, maximum: mailboxLimits[kind], units: quotas[kind] }));
    const now = Date.now();
    const period = 60_000;
    const window = Math.floor(now / period) * period;
    const cooldown = account.provider === "outlook" ? kinds.map(kind =>
      `SELECT retry_at FROM ${outlookCooldownTable[kind]} WHERE account_id=?`).join(" UNION ALL ") : "";
    const ids = cooldown ? kinds.map(() => account.id) : [];
    const available = cooldown ? `NOT EXISTS (SELECT 1 FROM (${cooldown}) WHERE retry_at>?) AND` : "";
    const reserve = this.db.prepare(`WITH limits AS (
        SELECT json_extract(value,'$.key') AS key, json_extract(value,'$.maximum') AS maximum,
          json_extract(value,'$.units') AS units FROM json_each(?)
      )
      INSERT INTO rate_windows (key, window, count)
      SELECT key, ?, units FROM limits WHERE ${available} NOT EXISTS (
        SELECT 1 FROM limits l LEFT JOIN rate_windows r ON r.key=l.key AND r.window=?
        WHERE COALESCE(r.count,0)+l.units>l.maximum
      ) ON CONFLICT(key, window) DO UPDATE SET count=count+excluded.count`)
      .bind(JSON.stringify(limits), window, ...(cooldown ? [...ids, now] : []), window);
    if (cooldown) {
      const [inserted, state] = await this.db.batch<{ retry_at: number | null }>([
        reserve, this.db.prepare(`SELECT MAX(retry_at) AS retry_at FROM (${cooldown})`).bind(...ids),
      ]);
      if (inserted.meta.changes) return;
      const until = state.results[0]?.retry_at ?? 0;
      if (until > now) throw new OutlookCooldown(secondsUntil(until));
    } else if ((await reserve.run()).meta.changes) {
      return;
    }
    throw new MailboxRateLimit(window + period, account.provider);
  }

  async limit(key: string, maximum: number, period = 60_000) {
    const window = Math.floor(Date.now() / period) * period;
    const count = await this.db.prepare(`INSERT INTO rate_windows (key, window, count) VALUES (?, ?, 1)
      ON CONFLICT(key, window) DO UPDATE SET count=count+1 RETURNING count`).bind(key, window).first<number>("count");
    if (count !== null && count > maximum) {
      throw rateLimit(window + period);
    }
  }

  async audit(userId: string, grant: string | null, action: string, count: number | null, outcome: string, traceId: string) {
    await this.db.prepare("INSERT INTO audit_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), userId, grant, action, count, outcome, traceId, Date.now()).run();
  }
}

function rateLimit(until: number) {
  return new MailcpError("RATE_LIMITED", "The request limit for this grant or account was reached.", secondsUntil(until));
}

function secondsUntil(until: number) {
  return Math.max(1, Math.ceil((until - Date.now()) / 1000));
}
