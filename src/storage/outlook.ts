import { MailcpError } from "../domain/errors.ts";
import type { FolderRole } from "../domain/model.ts";
import type { SearchBudget } from "./search-budget.ts";

export interface OutlookDirectory {
  root?: string;
  roles: [string, FolderRole][];
  incomplete?: boolean;
}

interface MailboxState {
  folder_version: number;
  folder_directory: string | null;
  folder_expires_at: number;
  folder_lease_until: number;
  retry_at: number;
}

export type OutlookRequestKind = "read" | "write";
export const outlookCooldownTable = { read: "outlook_mailbox_state", write: "outlook_write_cooldowns" } as const;

interface CooldownState {
  retryAt: number;
  nextCheck: number;
  pending?: Promise<void>;
}

const directoryLifetime = 5 * 60_000;
const partialDirectoryLifetime = 30_000;
const discoveryLease = 100_000;
const discoveryPolls = [0, 100, 200, 400, 800, 800, 800, 800, 800];

export class OutlookCooldown extends MailcpError {
  constructor(seconds: number) {
    super("RATE_LIMITED", "The upstream service is rate limiting requests.", seconds, "outlook");
  }
}

export class OutlookMailbox {
  private readonly db: D1Database;
  private readonly account: string;
  private readonly version: number;
  private readonly searchBudget?: SearchBudget;
  private readonly cooldown: Record<OutlookRequestKind, CooldownState> = {
    read: { retryAt: 0, nextCheck: 0 }, write: { retryAt: 0, nextCheck: 0 },
  };

  constructor(db: D1Database, account: string, version: number, searchBudget?: SearchBudget) {
    this.db = db;
    this.account = account;
    this.version = version;
    this.searchBudget = searchBudget;
  }

  private requireAvailable(state: CooldownState) {
    const seconds = Math.ceil((state.retryAt - Date.now()) / 1000);
    if (seconds > 0) throw new OutlookCooldown(seconds);
  }

  requireReadBudget(requests: number) {
    this.searchBudget?.require(0, requests);
  }

  requireWriteBudget(requests: number) {
    // Every dispatch can miss the cooldown cache. Keep one more query for a 429.
    this.searchBudget?.require(requests + 1, requests);
  }

  async checkCooldown(kind: OutlookRequestKind, checkedWithQuota = false) {
    const state = this.cooldown[kind];
    this.requireAvailable(state);
    if (checkedWithQuota) state.nextCheck = Date.now() + 250;
    if (Date.now() >= state.nextCheck) {
      state.pending ??= this.db.prepare(`SELECT retry_at FROM ${outlookCooldownTable[kind]} WHERE account_id=?`)
        .bind(this.account).first<number>("retry_at").then(value => {
          state.retryAt = Math.max(state.retryAt, value ?? 0);
          state.nextCheck = Date.now() + 250;
        }).finally(() => { state.pending = undefined; });
    }
    await state.pending;
    this.requireAvailable(state);
    this.searchBudget?.require(); // Keep a D1 call available to record an upstream 429.
  }

  async defer(kind: OutlookRequestKind, retryAfter: number) {
    const state = this.cooldown[kind];
    const until = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + retryAfter * 1000);
    if (until <= state.retryAt) return;
    state.retryAt = until;
    await this.db.prepare(`INSERT INTO ${outlookCooldownTable[kind]}(account_id,retry_at) VALUES(?,?)
      ON CONFLICT(account_id) DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)`).bind(this.account, until).run();
  }

  async directory(load: () => Promise<OutlookDirectory>) {
    const cooldown = this.cooldown.read;
    const read = this.db.prepare(`SELECT folder_version,folder_directory,folder_expires_at,folder_lease_until,retry_at
      FROM outlook_mailbox_state WHERE account_id=?`).bind(this.account);
    for (const delay of discoveryPolls) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const row = await read.first<MailboxState>();
      const now = Date.now();
      cooldown.retryAt = Math.max(cooldown.retryAt, row?.retry_at ?? 0);
      cooldown.nextCheck = now + 250;
      if (row && row.folder_version > this.version) throw new MailcpError("CONFLICT", "The mailbox changed. Retry the request.");
      if (row?.folder_version === this.version && row.folder_directory && row.folder_expires_at > now) {
        return JSON.parse(row.folder_directory) as OutlookDirectory;
      }
      this.requireAvailable(cooldown);
      if (row?.folder_version === this.version && row.folder_lease_until > now) continue;
      const lease = crypto.randomUUID();
      const claimed = await this.db.prepare(`INSERT INTO outlook_mailbox_state(account_id,folder_version,folder_lease,folder_lease_until)
        VALUES(?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET folder_version=excluded.folder_version,
          folder_directory=NULL,folder_expires_at=0,folder_lease=excluded.folder_lease,folder_lease_until=excluded.folder_lease_until
        WHERE retry_at<=? AND (folder_version<excluded.folder_version OR
          (folder_version=excluded.folder_version AND folder_expires_at<=? AND folder_lease_until<=?))`)
        .bind(this.account, this.version, lease, now + discoveryLease, now, now, now).run();
      if (!claimed.meta.changes) continue;
      try {
        const directory = await load();
        const saved = await this.db.prepare(`UPDATE outlook_mailbox_state SET folder_directory=?,folder_expires_at=?,
          folder_lease=NULL,folder_lease_until=0 WHERE account_id=? AND folder_lease=?`)
          .bind(JSON.stringify(directory), Date.now() + (directory.incomplete ? partialDirectoryLifetime : directoryLifetime),
            this.account, lease).run();
        if (!saved.meta.changes) throw new MailcpError("CONFLICT", "The mailbox changed. Retry the request.");
        return directory;
      } catch (error) {
        await this.db.prepare(`UPDATE outlook_mailbox_state SET folder_lease=NULL,folder_lease_until=0
          WHERE account_id=? AND folder_lease=?`).bind(this.account, lease).run().catch(() => {});
        throw error;
      }
    }
    throw new MailcpError("UPSTREAM_UNAVAILABLE", "Outlook is loading the folder directory. Retry shortly.", 1, "outlook");
  }
}
