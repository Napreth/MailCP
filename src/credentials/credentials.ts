import type { AccountRecord, Credential } from "../domain/account.ts";
import { MailcpError } from "../domain/errors.ts";
import type { CommonEnv } from "../env.ts";
import { refreshCredential } from "../auth/upstream.ts";
import { Accounts } from "../storage/accounts.ts";

const minimumLifetime = 90_000;
const leaseLifetime = 45_000;

export class Credentials {
  private readonly accounts: Accounts;
  private readonly env: CommonEnv;

  constructor(env: CommonEnv, accounts: Accounts) {
    this.env = env;
    this.accounts = accounts;
  }

  async get(account: AccountRecord, refreshRejectedToken?: string): Promise<Credential> {
    const db = this.accounts.db;
    for (let attempt = 0; attempt < 8; attempt++) {
      const stored = await this.accounts.stored(account.id);
      const current = await this.accounts.credential(account, stored);
      if (current.kind !== "oauth" || (current.expires_at > Date.now() + minimumLifetime && current.access_token !== refreshRejectedToken)) {
        if (!this.accounts.vault.isCurrent(stored.sealed)) {
          const sealed = await this.accounts.vault.seal(current, "credential", account.user_id, account.id, stored.kind);
          await db.prepare("UPDATE credentials SET sealed=? WHERE account_id=? AND revision=? AND lease_id IS NULL")
            .bind(sealed, account.id, stored.revision).run();
        }
        return current;
      }
      const lease = crypto.randomUUID();
      const now = Date.now();
      const acquired = await db.prepare(`UPDATE credentials SET lease_id=?, lease_until=? WHERE account_id=? AND revision=?
        AND (lease_until IS NULL OR lease_until < ?) RETURNING account_id`)
        .bind(lease, now + leaseLifetime, account.id, stored.revision, now).first();
      if (!acquired) {
        await new Promise(resolve => setTimeout(resolve, Math.min(1000, 100 * 2 ** attempt)));
        continue;
      }
      try {
        const result = await refreshCredential(this.env, account, current);
        const sealed = await this.accounts.vault.seal(result.credential, "credential", account.user_id, account.id, current.kind);
        const write = db.prepare(`UPDATE credentials SET sealed=?, expires_at=?, revision=revision+1, lease_id=NULL, lease_until=NULL
          WHERE account_id=? AND revision=? AND lease_id=? RETURNING revision`)
          .bind(sealed, result.credential.expires_at, account.id, stored.revision, lease);
        const config = account.config;
        if (config.kind === "oauth" && result.scopes) {
          const reported = new Set(result.scopes.map(scope => scope.toLowerCase()));
          const remaining = config.scopes.filter(scope => reported.has(scope.toLowerCase()));
          if (remaining.length !== config.scopes.length) {
            await db.batch([
              write,
              db.prepare(`UPDATE accounts SET config_json=?, status='reauth_required', auth_version=auth_version+1
                WHERE id=? AND auth_version=? AND EXISTS (SELECT 1 FROM credentials WHERE account_id=? AND sealed=?)`)
                .bind(JSON.stringify({ ...config, scopes: remaining }), account.id, account.auth_version, account.id, sealed),
            ]);
            throw new MailcpError("REAUTH_REQUIRED", "The upstream authorization changed. Reconnect the account.");
          }
        }
        if (await write.first()) return result.credential;
      } catch (error) {
        if (error instanceof MailcpError && error.code === "REAUTH_REQUIRED") {
          await db.prepare(`UPDATE accounts SET status='reauth_required', auth_version=auth_version+1 WHERE id=?
            AND auth_version=? AND EXISTS (SELECT 1 FROM credentials WHERE account_id=? AND lease_id=?)`)
            .bind(account.id, account.auth_version, account.id, lease).run();
        }
        throw error;
      } finally {
        await db.prepare("UPDATE credentials SET lease_id=NULL, lease_until=NULL WHERE account_id=? AND lease_id=?").bind(account.id, lease).run();
      }
    }
    throw new MailcpError("UPSTREAM_UNAVAILABLE", "A credential refresh is already in progress.");
  }
}
