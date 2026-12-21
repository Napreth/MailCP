import type { AccountRecord, Credential } from "../domain/account.ts";
import { MailcpError } from "../domain/errors.ts";
import type { CommonEnv } from "../env.ts";
import { gmailInsertGrantTooBroad, refreshCredential } from "../auth/upstream.ts";
import { Accounts, type StoredCredential } from "../storage/accounts.ts";
import type { SearchBudget } from "../storage/search-budget.ts";

const minimumLifetime = 90_000;
const leaseLifetime = 45_000;

type OAuthCredential = Extract<Credential, { kind: "oauth" }>;

export class CredentialRefreshDeferred extends MailcpError {
  constructor() {
    super("UPSTREAM_UNAVAILABLE", "A mailbox credential needs to be refreshed. Use auto or async execution.", 1);
  }
}

export class Credentials {
  private readonly accounts: Accounts;
  private readonly env: CommonEnv;
  private readonly searchBudget?: SearchBudget;
  private readonly searchReseals = new Map<string, D1PreparedStatement>();

  constructor(env: CommonEnv, accounts: Accounts, searchBudget?: SearchBudget) {
    this.env = env;
    this.accounts = accounts;
    this.searchBudget = searchBudget;
  }

  async prepareForSync(accounts: readonly AccountRecord[], queries: number) {
    if (queries < 1) return;
    const outdated = accounts.find(gmailInsertGrantTooBroad);
    if (outdated) return this.requireGmailReauthorization(outdated);
    const distinct = new Map(accounts.map(account => [account.id, account]));
    const stored = await this.accounts.storedMany([...distinct.keys()]);
    const cutoff = Date.now() + minimumLifetime;
    const prepared = await Promise.all([...distinct.values()].map(async account => {
      const row = stored.get(account.id);
      if (!row) throw new MailcpError("REAUTH_REQUIRED", "Reconnect the upstream account.");
      const credential = await this.accounts.credential(account, row);
      if (credential.kind === "oauth" && credential.expires_at <= cutoff) throw new CredentialRefreshDeferred();
      return { account, row, credential, reseal: !this.accounts.vault.isCurrent(row.sealed) };
    }));
    const required = prepared.reduce((sum, entry) => sum + Number(entry.reseal), 1);
    if (required > queries) return;

    const ready = new Map<string, Credential>();
    for (const { account, row, credential, reseal } of prepared) {
      if (reseal) await this.reseal(account, row, credential);
      ready.set(`${account.id}:${account.auth_version}`, credential);
    }
    return ready;
  }

  async get(account: AccountRecord, refreshRejectedToken?: string, deferRefresh = false, initial?: { stored?: StoredCredential }): Promise<Credential> {
    if (gmailInsertGrantTooBroad(account)) return this.requireGmailReauthorization(account);
    for (let attempt = 0; attempt < 8; attempt++) {
      const prefetched = attempt === 0 ? initial : undefined;
      let stored = prefetched ? prefetched.stored : await this.accounts.stored(account.id);
      if (!stored) throw new MailcpError("REAUTH_REQUIRED", "Reconnect the upstream account.");
      let current = await this.accounts.credential(account, stored);
      if (prefetched && refreshRejectedToken !== undefined && current.kind === "oauth" && current.access_token !== refreshRejectedToken) {
        stored = await this.accounts.stored(account.id);
        current = await this.accounts.credential(account, stored);
      }
      if (current.kind !== "oauth" || (current.expires_at > Date.now() + minimumLifetime && current.access_token !== refreshRejectedToken)) {
        if (!this.accounts.vault.isCurrent(stored.sealed)) await this.reseal(account, stored, current);
        return current;
      }
      if (deferRefresh) throw new CredentialRefreshDeferred();
      const renewed = await this.renew(account, stored, current);
      if (renewed) return renewed;
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, 100 * 2 ** attempt)));
    }
    throw new MailcpError("UPSTREAM_UNAVAILABLE", "A credential refresh is already in progress.");
  }

  private async requireGmailReauthorization(account: AccountRecord): Promise<never> {
    if (account.status === "active") {
      await this.accounts.db.prepare(`UPDATE accounts SET status='reauth_required', auth_version=auth_version+1
        WHERE id=? AND user_id=? AND auth_version=? AND status='active'`)
        .bind(account.id, account.user_id, account.auth_version).run();
    }
    throw new MailcpError("REAUTH_REQUIRED", "Reconnect the Gmail account to apply the selected permissions.");
  }

  private async reseal(account: AccountRecord, stored: StoredCredential, credential: Credential) {
    const sealed = await this.accounts.vault.seal(credential, "credential", account.user_id, account.id, stored.kind);
    const update = this.accounts.db.prepare("UPDATE credentials SET sealed=? WHERE account_id=? AND revision=? AND lease_id IS NULL")
      .bind(sealed, account.id, stored.revision);
    if (this.searchBudget) this.searchReseals.set(account.id, update);
    else await update.run();
  }

  async finishSearch() {
    if (!this.searchReseals.size) return;
    const updates = [...this.searchReseals.values()];
    this.searchReseals.clear();
    await this.accounts.db.batch(updates);
  }

  private async renew(account: AccountRecord, stored: StoredCredential, current: OAuthCredential) {
    // A refresh needs room to acquire, finalize, and release the lease if finalization fails.
    this.searchBudget?.require(3);
    const db = this.accounts.db;
    const lease = crypto.randomUUID();
    const now = Date.now();
    const acquired = await db.prepare(`UPDATE credentials SET lease_id=?, lease_until=? WHERE account_id=? AND revision=?
      AND (lease_until IS NULL OR lease_until < ?) RETURNING account_id`)
      .bind(lease, now + leaseLifetime, account.id, stored.revision, now).first();
    if (!acquired) return;

    const release = db.prepare("UPDATE credentials SET lease_id=NULL, lease_until=NULL WHERE account_id=? AND lease_id=?")
      .bind(account.id, lease);
    let committed = false;
    let reconnect = false;
    try {
      const result = await refreshCredential(this.env, account, current, this.searchBudget?.spendExternal).catch(error => {
        reconnect = error instanceof MailcpError && error.code === "REAUTH_REQUIRED";
        throw error;
      });
      const sealed = await this.accounts.vault.seal(result.credential, "credential", account.user_id, account.id, current.kind);
      const write = db.prepare(`UPDATE credentials SET sealed=?, expires_at=?, revision=revision+1, lease_id=NULL, lease_until=NULL
        WHERE account_id=? AND revision=? AND lease_id=? RETURNING revision`)
        .bind(sealed, result.credential.expires_at, account.id, stored.revision, lease);
      const config = account.config;
      if (config.kind === "oauth" && result.scopes) {
        const reported = new Set(result.scopes.map(scope => scope.toLowerCase()));
        const remaining = config.scopes.filter(scope => reported.has(scope.toLowerCase()));
        if (remaining.length !== config.scopes.length) {
          const [saved] = await db.batch([
            write,
            db.prepare(`UPDATE accounts SET config_json=?, status='reauth_required', auth_version=auth_version+1
              WHERE id=? AND auth_version=? AND EXISTS (SELECT 1 FROM credentials WHERE account_id=? AND sealed=?)`)
              .bind(JSON.stringify({ ...config, scopes: remaining }), account.id, account.auth_version, account.id, sealed),
          ]);
          committed = saved.meta.changes > 0;
          throw new MailcpError("REAUTH_REQUIRED", "The upstream authorization changed. Reconnect the account.");
        }
      }
      committed = Boolean(await write.first());
      if (committed) return result.credential;
    } finally {
      if (!committed && reconnect) {
        const mark = db.prepare(`UPDATE accounts SET status='reauth_required', auth_version=auth_version+1 WHERE id=?
          AND auth_version=? AND EXISTS (SELECT 1 FROM credentials WHERE account_id=? AND lease_id=?)`)
          .bind(account.id, account.auth_version, account.id, lease);
        try { await db.batch([mark, release]); }
        catch (error) {
          await release.run().catch(() => {});
          throw error;
        }
      } else if (!committed) {
        await release.run();
      }
    }
  }
}
