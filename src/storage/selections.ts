import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid, missing } from "../domain/errors.ts";
import { defaultSelectionTtl, type Selector } from "../domain/input.ts";
import { imapSearchVersion } from "../domain/provider.ts";
import { cursorIndex, expiredCursor } from "../domain/references.ts";
import type { Scope } from "../domain/scopes.ts";
import { approvedReadBytes, responseMetadata, sizedPage } from "../services/budgets.ts";
import type { Context } from "../services/context.ts";
import type { JobRow } from "./jobs.ts";

type Builder = Pick<JobRow, "id" | "workflow_id" | "result_json">;
const activeBuilder = `id=? AND selection_id=? AND workflow_id IS ? AND result_json IS ?
  AND phase='selecting' AND state='running' AND awaiting_approval=0`;

export type QuerySelector = Extract<Selector, { type: "query" }>;

// Old ready selections retain only the query digest. An IMAP source can be
// missing from the member list precisely because every message was skipped.
const queryVersion = `:v${imapSearchVersion}`;
export const legacyImapSelection = `s.status='ready' AND (s.query_hash GLOB 'filtered:*' OR s.query_hash GLOB 'whole-mailbox:*')
  AND s.query_hash NOT GLOB '*${queryVersion}' AND EXISTS (
    SELECT 1 FROM selection_accounts sa JOIN accounts a ON a.id=sa.account_id
    WHERE sa.selection_id=s.id AND a.provider='imap')`;
export const rebuildImapSelection = "IMAP search has changed. Create a fresh selection before continuing.";

// The FK clears jobs.selection_id on deletion. Preserve the old search version
// on the dependent results themselves, even if the builder is a write or expires first.
export function rememberLegacyResults(targets: string) {
  return `UPDATE jobs SET result_scope=json_set(result_scope,'$.imapSearch',1)
    WHERE selection_id IN (SELECT s.id FROM selections s WHERE s.id IN (${targets}) AND ${legacyImapSelection})
      AND result_scope IS NOT NULL`;
}

export function isWholeMailboxQuery(selector: QuerySelector) {
  return Object.values(selector.filter).every(value => value === undefined);
}

export interface Selection {
  id: string;
  legacy_imap?: number;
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

export function selectionNeedsPreview(row: Selection) {
  return row.query_hash.startsWith("whole-mailbox:");
}

function requireSelection(row: Selection | null | undefined, ready = false) {
  if (!row || !/^(ids|filtered|whole-mailbox):/.test(row.query_hash)) missing("The selection has expired or is unavailable.");
  if (row.legacy_imap) throw new MailcpError("CURSOR_EXPIRED", rebuildImapSelection);
  if (ready && row.status !== "ready") invalid("The selection is not ready.");
  return row;
}

export class Selections {
  private readonly ctx: Context;
  constructor(context: Context) { this.ctx = context; }

  async create(selector: Exclude<Selector, { type: "selection" }>, accounts: AccountRecord[], ttl = defaultSelectionTtl, scope: Scope = "mail.read") {
    const ctx = this.ctx;
    const db = ctx.env.DB;
    const id = crypto.randomUUID();
    const scopeKey = selector.type === "ids" ? "ids" : isWholeMailboxQuery(selector) ? "whole-mailbox" : "filtered";
    const hash = `${scopeKey}:${ctx.refs.hash("selection-query", selector)}`;
    const initial = selector.type === "ids" ? [...new Set(selector.message_ids)]
      .map(ref => [ctx.parse(ref, "message").account, ref]) : [];
    const status = selector.type === "ids" ? "ready" : "building";
    const expiresAt = Date.now() + ttl * 1000;
    await db.batch([
      db.prepare(`INSERT INTO selections(id,user_id,grant_id,grant_version,resource_type,query_hash,status,complete,member_count,expires_at,permission_revision,read_filtered)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, ctx.access.userId, ctx.access.grantId, ctx.access.version, "message", hash,
        status, status === "ready" ? 1 : 0, initial.length, expiresAt, ctx.access.permissionRevision, scope === "mail.read" ? 1 : 0),
      db.prepare(`INSERT INTO selection_accounts(selection_id,account_id,auth_version)
        SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)`)
        .bind(id, JSON.stringify(accounts.map(account => [account.id, account.auth_version]))),
      this.insert(id, initial),
    ]);
    return this.get(id);
  }

  private selectionQuery(id: string) {
    const ctx = this.ctx;
    return ctx.env.DB.prepare(`SELECT id,resource_type,query_hash,status,complete,capped,member_count,revision,expires_at,read_filtered,
      (${legacyImapSelection}) AS legacy_imap FROM selections s
      WHERE id=? AND user_id=? AND grant_id=? AND grant_version=? AND expires_at>? AND permission_revision=? AND resource_type='message'`)
      .bind(id, ctx.access.userId, ctx.access.grantId, ctx.access.version, Date.now(), ctx.access.permissionRevision);
  }

  async get(id: string, ready = false) {
    return requireSelection(await this.selectionQuery(id).first<Selection>(), ready);
  }

  async accounts(row: Selection, scope: Scope) {
    const ctx = this.ctx;
    const result = await ctx.env.DB.prepare("SELECT account_id,auth_version FROM selection_accounts WHERE selection_id=? ORDER BY account_id")
      .bind(row.id).all<{ account_id: string; auth_version: number }>();
    const versions = new Map(result.results.map(row => [row.account_id, row.auth_version]));
    const accounts = await ctx.allowed([...versions.keys()], scope);
    if (accounts.some(account => account.auth_version !== versions.get(account.id))) {
      throw new MailcpError("PERMISSION_DENIED", "A selection account changed. Create a fresh selection.");
    }
    return accounts;
  }

  private membersQuery(id: string, after: number, limit: number, activeAccounts?: string[]) {
    const filter = activeAccounts
      ? "AND status='active' AND current_ref IS NOT NULL AND account_id IN (SELECT value FROM json_each(?))" : "";
    return this.ctx.env.DB.prepare(`SELECT ordinal,account_id,original_ref,current_ref,status FROM selection_members
      WHERE selection_id=? AND ordinal>? ${filter} ORDER BY ordinal LIMIT ?`)
      .bind(id, after, ...(activeAccounts ? [JSON.stringify(activeAccounts)] : []), limit);
  }

  async members(id: string, after: number, limit: number, activeAccounts?: string[]) {
    return (await this.membersQuery(id, after, limit, activeAccounts).all<SelectionMember>()).results;
  }

  async targetAccounts(id: string) {
    const { results } = await this.ctx.env.DB.prepare(`SELECT DISTINCT account_id FROM selection_members
      WHERE selection_id=? AND status='active' AND current_ref IS NOT NULL`).bind(id).all<{ account_id: string }>();
    return results.map(item => item.account_id);
  }

  canReadContents(row: Selection, accounts: readonly AccountRecord[]) {
    return row.read_filtered === 1 || accounts.every(account => !this.ctx.folderRules(account, "read").length);
  }

  async readPage(selection: Selection, accounts: readonly AccountRecord[], cursor?: string, limit = 20) {
    const binding = (revision: number) => this.ctx.binding("selection_get", [selection.id, revision, limit], accounts);
    const after = this.ctx.refs.position(cursor, binding(selection.revision), cursorIndex, -1);
    // Appends update the count without changing the revision. Read the header and page in one D1 transaction.
    const [header, data] = await this.ctx.env.DB.batch<Selection | SelectionMember>([
      this.selectionQuery(selection.id), this.membersQuery(selection.id, after, limit + 1),
    ]);
    const row = requireSelection(header.results[0] as Selection | undefined);
    if (cursor !== undefined && row.revision !== selection.revision) expiredCursor();
    const members = data.results as SelectionMember[];
    return { row, accounts, binding: binding(row.revision), page: members.slice(0, limit), more: members.length > limit };
  }

  async inspect(id: string, cursor?: string, limit = 20, approved = false) {
    const row = await this.get(id);
    const accounts = await this.accounts(row, "mail.read");
    return this.inspectPage(await this.readPage(row, accounts, cursor, limit), approved);
  }

  async inspectPage({ row, accounts, binding, page, more }: Awaited<ReturnType<Selections["readPage"]>>, approved = false) {
    const ctx = this.ctx;
    if (!this.canReadContents(row, accounts)) {
      throw new MailcpError("PERMISSION_DENIED", "The selection may include mail outside the allowed folders.");
    }
    const checked = await ctx.checkMessageReferences(accounts,
      page.flatMap(item => item.current_ref ? [item.original_ref, item.current_ref] : [item.original_ref]), "page");
    const items = [];
    for (const item of page) {
      if (!checked.has(item.original_ref) || item.current_ref && !checked.has(item.current_ref)) break;
      items.push({ ...item, original_ref: checked.get(item.original_ref) ? item.original_ref : undefined,
        current_ref: item.current_ref && checked.get(item.current_ref) ? item.current_ref : null });
    }
    if (page.length && !items.length) throw new MailcpError("SEARCH_INCOMPLETE", "The selection member could not be verified within the request budget.");
    const model = this.model(row);
    const fields = approved ? model : { ...model, ...responseMetadata("selection_get", ctx.trace) };
    return { ...model, ...sizedPage(fields, items, more || page.length > items.length,
      last => ctx.refs.cursor(binding, last.ordinal), approved ? approvedReadBytes : undefined) };
  }

  model(row: Selection) {
    return {
      selection_id: row.id, resource_type: row.resource_type, status: row.status,
      complete: row.complete === 1, capped: row.capped === 1, member_count: row.member_count,
      expires_at: new Date(row.expires_at).toISOString(),
    };
  }

  private insert(id: string, members: string[][], afterCheckpoint = false) {
    return this.ctx.env.DB.prepare(`INSERT OR IGNORE INTO selection_members(selection_id,ordinal,account_id,original_ref,current_ref)
      SELECT ?, (SELECT COALESCE(MAX(ordinal)+1,0) FROM selection_members WHERE selection_id=?) + CAST(key AS INTEGER),
      json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[1]') FROM json_each(?)
      ${afterCheckpoint ? "WHERE changes()=1" : ""}`)
      .bind(id, id, JSON.stringify(members));
  }

  async append(row: Selection, refs: string[], job: Builder, checkpoint: unknown) {
    const ctx = this.ctx;
    const db = ctx.env.DB;
    const members = refs.map(ref => [ctx.parse(ref, "message").account, ref]);
    const encrypted = await ctx.accounts.vault.seal(checkpoint, "job-progress", ctx.access.userId, ctx.access.grantId, job.id);
    // A remap can change which candidates are duplicates. Keep the checkpoint
    // unchanged so the next step can retry this page against the new revision.
    await db.batch([
      db.prepare(`UPDATE jobs SET result_json=?,updated_at=? WHERE ${activeBuilder}
        AND EXISTS (SELECT 1 FROM selections WHERE id=jobs.selection_id AND status='building' AND revision=?)`)
        .bind(encrypted, Date.now(), job.id, row.id, job.workflow_id, job.result_json, row.revision),
      this.insert(row.id, members, true),
      db.prepare(`UPDATE selections SET member_count=member_count+changes(),
        expires_at=MAX(expires_at,?) WHERE id=? AND status='building'
        AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND result_json=?)`)
        .bind(Date.now() + 3_600_000, row.id, job.id, encrypted),
    ]);
  }

  async markReady(id: string, job: Builder, complete: boolean, capped: boolean) {
    // Stamp completion, not creation. An older worker may have scanned the last page.
    const result = await this.ctx.env.DB.prepare(`UPDATE selections SET status='ready',complete=?,capped=?,query_hash=query_hash || '${queryVersion}'
      WHERE id=? AND status='building' AND EXISTS (SELECT 1 FROM jobs WHERE ${activeBuilder})`)
      .bind(Number(complete), Number(capped), id, job.id, id, job.workflow_id, job.result_json).run();
    if (result.meta.changes) return this.get(id);
  }

  async delete(ids: string[]) {
    const { env: { DB }, access } = this.ctx;
    const requested = [...new Set(ids)];
    const parameters = [JSON.stringify(requested), access.userId, access.grantId, access.version, access.permissionRevision, Date.now()];
    const visible = `SELECT id FROM selections WHERE id IN (SELECT value FROM json_each(?))
      AND user_id=? AND grant_id=? AND grant_version=? AND permission_revision=? AND expires_at>?
      AND resource_type='message' AND (query_hash GLOB 'ids:*' OR query_hash GLOB 'filtered:*' OR query_hash GLOB 'whole-mailbox:*')`;
    // Materialize the entire authorized set before any cascading deletes. An active job blocks the whole batch.
    const releasable = `WITH targets AS MATERIALIZED (${visible})
      SELECT id FROM targets WHERE (SELECT COUNT(*) FROM targets)=?
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE selection_id IN (SELECT id FROM targets)
        AND state IN ('queued','running','cancel_requested'))`;
    const [, removed] = await DB.batch([
      DB.prepare(rememberLegacyResults(releasable)).bind(...parameters, requested.length),
      DB.prepare(`DELETE FROM selections WHERE id IN (${releasable}) RETURNING id`).bind(...parameters, requested.length),
    ]);
    if (removed.results.length !== requested.length) {
      const found = await DB.prepare(visible).bind(...parameters).all();
      if (found.results.length !== requested.length) missing("The selection has expired or is unavailable.");
      throw new MailcpError("CONFLICT", "An active job is using the selection.");
    }
    return { deleted: requested };
  }
}
