import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid, missing } from "../domain/errors.ts";
import type { Selector } from "../domain/input.ts";
import type { Scope } from "../domain/scopes.ts";
import type { Context } from "../services/context.ts";

export type QuerySelector = Extract<Selector, { type: "query" }>;
export interface Selection {
  id: string;
  resource_type: "message";
  query_hash: string;
  status: "building" | "ready" | "failed";
  complete: number;
  capped: number;
  member_count: number;
  revision: number;
  expires_at: number;
  read_filtered: number;
}
export interface SelectionMember {
  ordinal: number;
  account_id: string;
  original_ref: string;
  current_ref: string | null;
  status: "active" | "stale";
}

export class Selections {
  private readonly ctx: Context;
  constructor(context: Context) { this.ctx = context; }

  async create(selector: Selector, accounts: AccountRecord[], ttl = 86_400, scope: Scope = "mail.read") {
    const ctx = this.ctx;
    const db = ctx.env.DB;
    const id = crypto.randomUUID();
    const hash = ctx.refs.hash("selection-query", selector);
    const initial = selector.type === "ids" ? [...new Set(selector.message_ids)]
      .map(ref => [ctx.parse(ref, "message").account, ref]) : [];
    const status = selector.type === "ids" ? "ready" : "building";
    const expiresAt = Date.now() + ttl * 1000;
    await db.batch([
      db.prepare(`INSERT INTO selections(id,user_id,grant_id,grant_version,resource_type,query_hash,status,complete,member_count,expires_at,permission_revision,read_filtered)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, ctx.access.userId, ctx.access.grantId, ctx.access.version, "message", hash,
        status, status === "ready" ? 1 : 0, initial.length, expiresAt, ctx.access.permissionRevision ?? 1, scope === "mail.read" ? 1 : 0),
      db.prepare(`INSERT INTO selection_accounts(selection_id,account_id,auth_version)
        SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)`)
        .bind(id, JSON.stringify(accounts.map(account => [account.id, account.auth_version]))),
      this.insert(id, initial),
    ]);
    return this.get(id);
  }

  async get(id: string, ready = false) {
    const ctx = this.ctx;
    const row = await ctx.env.DB.prepare(`SELECT id,resource_type,query_hash,status,complete,capped,member_count,revision,expires_at,read_filtered FROM selections
      WHERE id=? AND user_id=? AND grant_id=? AND grant_version=? AND expires_at>? AND permission_revision=? AND resource_type='message'`)
      .bind(id, ctx.access.userId, ctx.access.grantId, ctx.access.version, Date.now(), ctx.access.permissionRevision ?? 1).first<Selection>();
    if (!row) missing("The selection has expired or is unavailable.");
    if (ready && row.status !== "ready") invalid("The selection is not ready.");
    return row;
  }

  async accounts(row: Selection, scope: Scope) {
    const ctx = this.ctx;
    const result = await ctx.env.DB.prepare("SELECT account_id,auth_version FROM selection_accounts WHERE selection_id=? ORDER BY account_id")
      .bind(row.id).all<{ account_id: string; auth_version: number }>();
    const accounts: AccountRecord[] = [];
    for (const stored of result.results) {
      const account = await ctx.require(stored.account_id, [scope]);
      if (account.auth_version !== stored.auth_version) throw new MailcpError("PERMISSION_DENIED", "A selection account changed. Create a fresh selection.");
      accounts.push(account);
    }
    return accounts;
  }

  async members(id: string, after: number, limit: number) {
    return (await this.ctx.env.DB.prepare(`SELECT ordinal,account_id,original_ref,current_ref,status FROM selection_members
      WHERE selection_id=? AND ordinal>? ORDER BY ordinal LIMIT ?`).bind(id, after, limit).all<SelectionMember>()).results;
  }

  canReadContents(row: Selection, accounts: AccountRecord[]) {
    return row.read_filtered === 1 || accounts.every(account => !this.ctx.folderRules(account, "read").length);
  }

  async inspect(id: string, cursor?: string, limit = 20, scope?: Scope) {
    const row = await this.get(id);
    const ctx = this.ctx;
    const accounts = await this.accounts(row, scope ?? "mail.read");
    if (!this.canReadContents(row, accounts)) {
      throw new MailcpError("PERMISSION_DENIED", "The selection may include mail outside the allowed folders.");
    }
    const binding = ctx.binding("selection_get", [id, row.revision, limit], accounts);
    const after = ctx.refs.position(cursor, binding, -1);
    const members = await this.members(id, after, limit + 1);
    const page = members.slice(0, limit);
    const items = await Promise.all(page.map(async item => {
      const original = await ctx.canReadMessage(item.original_ref);
      const current = item.current_ref === item.original_ref ? original
        : item.current_ref && await ctx.canReadMessage(item.current_ref);
      return { ...item, original_ref: original ? item.original_ref : undefined, current_ref: current ? item.current_ref : null };
    }));
    return {
      ...this.model(row), items, has_more: members.length > limit,
      next_cursor: members.length > limit ? ctx.refs.cursor(binding, items[items.length - 1].ordinal) : undefined,
    };
  }

  model(row: Selection) {
    return {
      selection_id: row.id, resource_type: row.resource_type, status: row.status,
      complete: row.complete === 1, capped: row.capped === 1, member_count: row.member_count,
      expires_at: new Date(row.expires_at).toISOString(),
    };
  }

  hash(row: Selection) {
    return this.ctx.refs.hash("frozen-selection", [row.id, row.revision, row.query_hash, row.member_count, row.complete, row.capped]);
  }

  private insert(id: string, members: string[][]) {
    return this.ctx.env.DB.prepare(`INSERT OR IGNORE INTO selection_members(selection_id,ordinal,account_id,original_ref,current_ref)
      SELECT ?, (SELECT COALESCE(MAX(ordinal)+1,0) FROM selection_members WHERE selection_id=?) + CAST(key AS INTEGER),
      json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[1]') FROM json_each(?)`)
      .bind(id, id, JSON.stringify(members));
  }

  async append(row: Selection, refs: string[], jobId: string, checkpoint: unknown) {
    const ctx = this.ctx;
    const db = ctx.env.DB;
    const members = refs.map(ref => [ctx.parse(ref, "message").account, ref]);
    const encrypted = await ctx.accounts.vault.seal(checkpoint, "job-progress", ctx.access.userId, ctx.access.grantId, jobId);
    await db.batch([
      this.insert(row.id, members),
      db.prepare(`UPDATE selections SET member_count=(SELECT COUNT(*) FROM selection_members WHERE selection_id=?),
        expires_at=MAX(expires_at,?) WHERE id=? AND status='building'`).bind(row.id, Date.now() + 3_600_000, row.id),
      db.prepare(`UPDATE jobs SET result_json=?,updated_at=? WHERE id=? AND phase='selecting'`).bind(encrypted, Date.now(), jobId),
    ]);
    return this.get(row.id);
  }

  async markReady(id: string, complete: boolean, capped: boolean) {
    await this.ctx.env.DB.prepare("UPDATE selections SET status='ready',complete=?,capped=? WHERE id=? AND status='building'")
      .bind(Number(complete), Number(capped), id).run();
    return this.get(id);
  }

  async delete(ids: string[]) {
    const ctx = this.ctx;
    const out = [];
    for (const id of new Set(ids)) {
      await this.get(id);
      const deleted = await ctx.env.DB.prepare(`DELETE FROM selections WHERE id=? AND user_id=? AND grant_id=? AND NOT EXISTS
        (SELECT 1 FROM jobs WHERE selection_id=? AND state IN ('queued','running','cancel_requested')) RETURNING id`)
        .bind(id, ctx.access.userId, ctx.access.grantId, id).first();
      if (!deleted) throw new MailcpError("CONFLICT", "An active job is using the selection.");
      out.push(id);
    }
    return { deleted: out };
  }
}
