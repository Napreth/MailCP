import { accountAllows, accountSettings, type AccountConfig, type AccountRecord, type AccountSettings, type Credential } from "../domain/account.ts";
import { providerKinds, type ProviderKind } from "../domain/model.ts";
import { MailcpError, missing } from "../domain/errors.ts";
import { basicScopes, isScope, legacyScopeSources, scopes, type Access, type ActionRules, type FolderPolicy, type FolderRules, type GrantIdentity, type Scope } from "../domain/scopes.ts";
import { Vault } from "../credentials/vault.ts";
import type { CommonEnv } from "../env.ts";
import { nativePermissions } from "../providers/capabilities.ts";

type StoredAccount = Omit<AccountRecord, "config" | "settings"> & { config_json: string; settings_json: string };
type Grant = { id: string; user_id: string; oauth_grant_ref: string | null; client_id: string; version: number; revoked_at: number | null;
  legacy_scope_aliases: number; permission_revision: number; folder_policy: string; oauth_resource: string | null; oauth_connected_at: number | null;
  oauth_reconcile_at: number | null };
export type ClientAccount = { client_id: string; name: string | null; grant_id: string; future_accounts: number; account_id: string | null };
export type ClientAuthorization = { id: string; name: string; created_at: number };
type GrantPermission = { accountId: string; scope: Scope };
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

export function accountSnapshot(accounts: AccountRecord[]) {
  return accounts.filter(account => account.status === "active").map(account => [account.id, account.auth_version] as const);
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
  const settings: Partial<AccountSettings> = JSON.parse(settings_json);
  const mail = { ...fields, config };
  return { ...mail, settings: accountSettings({ ...settings, permissions: settings.permissions ?? nativePermissions(mail) }) };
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
    config: AccountConfig; credential: Credential; externalKey?: string; address?: string; revoke?: boolean;
  }) {
    const { id, user_id: user, auth_version: version } = account;
    const matches = [id, user, version, account.settings_updated_at] as const;
    const statements: D1PreparedStatement[] = [];
    if (connection) {
      const credential = connection.credential;
      const sealed = await this.vault.seal(credential, "credential", user, id, credential.kind);
      if (connection.revoke) {
        statements.push(this.db.prepare(`DELETE FROM grant_accounts WHERE account_id=? AND user_id=?
          AND EXISTS (SELECT 1 FROM accounts WHERE id=? AND user_id=? AND auth_version=? AND settings_updated_at=?)`).bind(id, user, ...matches));
      }
      statements.push(this.db.prepare(`INSERT INTO credentials (account_id, kind, sealed, expires_at)
        SELECT id,?,?,? FROM accounts WHERE id=? AND user_id=? AND auth_version=? AND settings_updated_at=?
        ON CONFLICT(account_id) DO UPDATE SET kind=excluded.kind, sealed=excluded.sealed,
        expires_at=excluded.expires_at, revision=credentials.revision+1, lease_id=NULL, lease_until=NULL`)
        .bind(credential.kind, sealed, credential.kind === "oauth" ? credential.expires_at : null, ...matches));
    }
    statements.push(this.db.prepare(`UPDATE accounts SET display_name=?, settings_json=?, config_json=?, address=?,
      external_key=?, status=?, auth_version=auth_version+1,settings_updated_at=MAX(settings_updated_at+1,?)
      WHERE id=? AND user_id=? AND auth_version=? AND settings_updated_at=?`)
      .bind(displayName, JSON.stringify(settings), JSON.stringify(connection?.config ?? account.config), connection?.address ?? account.address,
        connection?.externalKey ?? account.external_key, connection ? "active" : account.status, Date.now(), ...matches));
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

  async credential(account: AccountRecord, stored: StoredCredential) {
    return this.vault.open<Credential>(stored.sealed, "credential", account.user_id, account.id, stored.kind);
  }

  async access(identity: GrantIdentity, clientId?: string, tokenScopes?: readonly string[]): Promise<Access> {
    type Permission = { account_id: string; scope: string; owner_added: number; inherits_global: number; settings_json: string; provider: ProviderKind };
    const [grants, permissions] = await this.db.batch<Grant | Permission>([
      this.db.prepare(`SELECT g.* FROM grants g JOIN users u ON u.id=g.user_id
      WHERE g.id=? AND g.user_id=? AND g.version=? AND g.revoked_at IS NULL AND g.oauth_grant_ref IS NOT NULL AND u.status='active'`)
        .bind(identity.grantId, identity.userId, identity.version),
      this.db.prepare(`SELECT p.account_id, p.scope, p.owner_added, p.inherits_global, a.settings_json, a.provider FROM grant_accounts p
        JOIN accounts a ON a.id=p.account_id AND a.user_id=p.user_id
        WHERE p.grant_id=? AND p.user_id=? AND ${mailAccounts} ORDER BY p.account_id`)
        .bind(identity.grantId, identity.userId, ...providerKinds),
    ]);
    const row = grants.results[0] as Grant | undefined;
    if (!row || (clientId && row.client_id !== clientId)) {
      throw new MailcpError("PERMISSION_DENIED", "The authorization is unavailable or revoked.");
    }
    const policy: FolderPolicy = JSON.parse(row.folder_policy);
    const folderRules = new Map<string, FolderRules>();
    const actionRules = new Map<string, ActionRules>();
    const accountActions = new Map<string, ActionRules>();
    const tokenScopeSet = tokenScopes && new Set(tokenScopes);
    const scopes = new Map<string, Set<Scope>>();
    for (const permission of permissions.results as Permission[]) {
      if (!isScope(permission.scope)) continue;
      const settings = accountSettings(JSON.parse(permission.settings_json));
      if (!accountAllows(settings, "account.read", permission.provider)) continue;
      const group = scopes.get(permission.account_id) ?? new Set<Scope>();
      for (const scope of basicScopes) if (accountAllows(settings, scope, permission.provider)) group.add(scope);
      const previousScope = row.legacy_scope_aliases ? legacyScopeSources.get(permission.scope) : undefined;
      if (accountAllows(settings, permission.scope, permission.provider) && (!tokenScopeSet || permission.owner_added || tokenScopeSet.has(permission.scope)
        || (previousScope && tokenScopeSet.has(previousScope)))) {
        group.add(permission.scope);
      }
      scopes.set(permission.account_id, group);
      if (permission.scope === "account.read") {
        if (settings.policy) accountActions.set(permission.account_id, settings.policy.actions);
        const rules = permission.inherits_global ? policy.global : policy.accounts?.[permission.account_id];
        if (rules) folderRules.set(permission.account_id, rules);
        const actions = permission.inherits_global ? policy.actions?.global : policy.actions?.accounts[permission.account_id];
        if (actions) actionRules.set(permission.account_id, actions);
      }
    }
    return { ...identity, scopes, tokenScopes, folderRules, actionRules, accountActions, permissionRevision: row.permission_revision,
      oauthConnectionPending: Boolean(row.oauth_resource) && row.oauth_connected_at === null || undefined,
      oauthReconciliationDue: row.oauth_reconcile_at !== null && row.oauth_reconcile_at <= Date.now() || undefined };
  }

  async require(access: Access, accountId: string, scopes: readonly Scope[], active = true) {
    const allowed = access.scopes.get(accountId);
    if (!allowed || !scopes.every(scope => allowed.has(scope))) {
      throw new MailcpError("PERMISSION_DENIED", "The grant does not authorize the account and operation.");
    }
    const account = await this.account(access.userId, accountId);
    if (active && account.status !== "active") {
      throw new MailcpError("REAUTH_REQUIRED", "Reconnect the upstream account.");
    }
    if (scopes.some(scope => !accountAllows(account.settings, scope, account.provider))) {
      throw new MailcpError("PERMISSION_DENIED", "The account does not allow this operation.");
    }
    return account;
  }

  async grant(userId: string, id: string) {
    return this.db.prepare("SELECT * FROM grants WHERE user_id=? AND id=?").bind(userId, id).first<Grant>();
  }

  async linkedGrants(userId: string) {
    return (await this.db.prepare(`SELECT oauth_grant_ref,oauth_missing_at FROM grants
      WHERE user_id=? AND revoked_at IS NULL AND oauth_grant_ref IS NOT NULL`)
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
      FROM grants g WHERE g.id=? AND g.user_id=? AND g.revoked_at IS NULL AND g.oauth_grant_ref IS NOT NULL
      AND (? IS NULL OR g.oauth_grant_ref IN (SELECT value FROM json_each(?)))`)
      .bind(id, userId, active, active).first<{ id: string; name: string; revision: number; updatedAt: number; global: string; future: string; futureOwner: string; permissions: string; folderPolicy: string }>();
    if (!grant) missing("The client authorization is unavailable.");
    return { ...grant, global: JSON.parse(grant.global), future: JSON.parse(grant.future), futureOwner: JSON.parse(grant.futureOwner),
      permissions: JSON.parse(grant.permissions), folderPolicy: JSON.parse(grant.folderPolicy) };
  }

  async updateClientPermissions(grant: ClientGrant, account: AccountRecord, selected: Scope[], removed: Scope[]) {
    const { id, user_id: userId, auth_version: accountVersion } = account;
    // All statements share a guard so a stale form cannot write any part of its edit.
    const editable = `grants.id=? AND grants.user_id=? AND permission_revision=? AND permissions_updated_at=? AND revoked_at IS NULL AND oauth_grant_ref IS NOT NULL
      AND EXISTS (SELECT 1 FROM accounts WHERE id=? AND user_id=? AND auth_version=? AND status='active')`;
    const match = [grant.id, userId, grant.revision, grant.updatedAt, id, userId, accountVersion] as const;
    const results = await this.db.batch([
      this.db.prepare(`DELETE FROM grant_accounts WHERE account_id=? AND scope IN (SELECT value FROM json_each(?))
        AND grant_id IN (SELECT id FROM grants WHERE ${editable})`).bind(id, JSON.stringify(removed), ...match),
      this.db.prepare(`INSERT INTO grant_accounts (grant_id, account_id, user_id, scope, owner_added)
        SELECT grants.id, ?, grants.user_id, json_each.value, 1 FROM grants CROSS JOIN json_each(?) WHERE ${editable}
        ON CONFLICT(grant_id, account_id, scope) DO UPDATE SET inherits_global=0 WHERE excluded.scope='account.read'`).bind(id, JSON.stringify(selected), ...match),
      this.db.prepare(`UPDATE grants SET permission_revision=permission_revision+1,permissions_updated_at=MAX(permissions_updated_at+1,?) WHERE ${editable}`)
        .bind(Date.now(), ...match),
    ]);
    if (!results[2].meta.changes) throw new MailcpError("CONFLICT", "Permissions changed. Reload the page.");
  }

  async updateGrantPermissions(userId: string, grant: ClientGrant, accounts: AccountRecord[], global: Scope[],
    selected: (GrantPermission & { inherits: boolean })[], removed: GrantPermission[], policy: FolderPolicy, includeFuture: boolean) {
    const snapshot = accountSnapshot(accounts);
    const editable = `id=? AND user_id=? AND permission_revision=? AND permissions_updated_at=? AND revoked_at IS NULL AND oauth_grant_ref IS NOT NULL AND ${accountSnapshotMatches}`;
    const match = [grant.id, userId, grant.revision, grant.updatedAt, snapshot.length, snapshot.length, JSON.stringify(snapshot), userId, ...providerKinds];
    const future = includeFuture ? global : [];
    const futureOwner = future.filter(scope => !grant.future.includes(scope) || grant.futureOwner.includes(scope));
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
    return this.db.prepare(`UPDATE grants SET oauth_grant_ref=?,oauth_resource=?,oauth_missing_at=NULL,
      oauth_connected_at=CASE WHEN oauth_grant_ref IS NOT NULL AND oauth_resource IS NULL
        THEN COALESCE(oauth_connected_at,created_at) ELSE oauth_connected_at END WHERE id=? AND user_id=? AND version=?
      AND revoked_at IS NULL AND (oauth_grant_ref IS NULL OR oauth_grant_ref=?) AND (oauth_resource IS NULL OR oauth_resource=?) RETURNING id`)
      .bind(oauthId, resource, identity.grantId, identity.userId, identity.version, oauthId, resource).first();
  }

  async legacyGrantRefs(userId: string, clientId: string, grantId: string) {
    const { results } = await this.db.prepare(`SELECT oauth_grant_ref FROM grants
      WHERE user_id=? AND client_id=? AND revoked_at IS NULL AND oauth_resource IS NULL AND oauth_grant_ref IS NOT NULL
      AND (created_at,id)<(SELECT created_at,id FROM grants WHERE id=?)`)
      .bind(userId, clientId, grantId).all<{ oauth_grant_ref: string }>();
    return results.map(row => row.oauth_grant_ref);
  }

  async pendingOAuthReconciliations() {
    return (await this.db.prepare(`SELECT id,user_id,client_id,version,oauth_resource FROM grants
      WHERE revoked_at IS NULL AND oauth_reconcile_at<=? ORDER BY oauth_reconcile_at LIMIT 12`)
      .bind(Date.now()).all<{ id: string; user_id: string; client_id: string; version: number; oauth_resource: string }>()).results;
  }

  async connectGrant(identity: GrantIdentity, clientId: string, resource: string,
    replace: boolean, legacyRefs: string[], reconcileAt: number | null) {
    const { userId, grantId, version } = identity;
    const now = Date.now();
    const liveGrant = "id=? AND user_id=? AND client_id=? AND oauth_resource=? AND version=? AND revoked_at IS NULL AND oauth_grant_ref IS NOT NULL";
    const current = [grantId, userId, clientId, resource, version] as const;
    const peers = "user_id=? AND client_id=? AND oauth_resource=? AND revoked_at IS NULL";
    const sameAudience = [userId, clientId, resource] as const;
    const consent = "(SELECT created_at,id FROM grants WHERE id=?)";
    const statements = [
      this.db.prepare(`UPDATE grants SET oauth_resource=?,oauth_connected_at=COALESCE(oauth_connected_at,created_at)
        WHERE user_id=? AND client_id=? AND revoked_at IS NULL
        AND oauth_resource IS NULL AND oauth_grant_ref IN (SELECT value FROM json_each(?))`)
        .bind(resource, userId, clientId, JSON.stringify(legacyRefs)),
      this.db.prepare(`UPDATE grants SET oauth_connected_at=COALESCE(oauth_connected_at,?),oauth_reconcile_at=?
        WHERE ${liveGrant} AND (?=0 OR NOT EXISTS (
          SELECT 1 FROM grants WHERE ${peers} AND oauth_connected_at IS NOT NULL AND (created_at,id)>${consent}
        )) RETURNING id`).bind(now, reconcileAt, ...current, replace ? 1 : 0, ...sameAudience, grantId),
    ];
    if (replace) statements.push(this.db.prepare(`UPDATE grants SET revoked_at=?,version=version+1
      WHERE ${peers} AND (created_at,id)<${consent}
      AND EXISTS (SELECT 1 FROM grants WHERE ${liveGrant} AND oauth_connected_at IS NOT NULL)
      RETURNING oauth_grant_ref`).bind(now, ...sameAudience, grantId, ...current));
    const [, activation, retired] = await this.db.batch<{ oauth_grant_ref: string | null }>(statements);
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

  async limit(key: string, maximum: number, period = 60_000) {
    const window = Math.floor(Date.now() / period) * period;
    const count = await this.db.prepare(`INSERT INTO rate_windows (key, window, count) VALUES (?, ?, 1)
      ON CONFLICT(key, window) DO UPDATE SET count=count+1 RETURNING count`).bind(key, window).first<number>("count");
    if (count !== null && count > maximum) {
      throw new MailcpError("RATE_LIMITED", "The request limit for this grant or account was reached.", Math.ceil((window + period - Date.now()) / 1000));
    }
  }

  async audit(userId: string, grant: string | null, action: string, count: number | null, outcome: string, traceId: string) {
    await this.db.prepare("INSERT INTO audit_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), userId, grant, action, count, outcome, traceId, Date.now()).run();
  }
}
