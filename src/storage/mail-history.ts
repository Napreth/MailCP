import { expiredCursor, type References } from "../domain/references.ts";

// Keep small queries stateless. Blocks are immutable so replaying an earlier
// cursor never consumes results from a later page or a concurrent reader.
const inlineLimit = 180;
const renewalInterval = 3_600_000;
// Leave room for a full Workflow cursor lifetime and approval window even just before renewal.
const historyLifetime = 8 * 86_400_000 + renewalInterval;
interface HistoryPosition {
  seen?: string[];
  seenBlock?: string;
  partial?: string[];
  partialBlock?: string;
}
type Block = { id: string; parent: string | null; hashes: string[] };

// A split provider page has a shorter lifetime than the cross-folder history.
// Never make its blocks ancestors of later provider pages.
const streams = [["seen", "seenBlock"], ["partial", "partialBlock"]] as const;

export class MailHistory {
  private readonly expires = new Map<string, number>();
  private readonly pending: Block[] = [];
  private readonly retained = new Set<string>();

  async matches(db: D1Database, position: HistoryPosition, candidates: string[]) {
    const heads = [...new Set(streams.flatMap(([, key]) => position[key] ? [position[key]] : []))];
    const found = new Set([...(position.seen ?? []), ...(position.partial ?? [])]);
    if (!heads.length) return found;
    // Look up this page's digests first. Each head contains the fixed-width,
    // space-separated block IDs on its own branch, not a list of messages.
    const { results } = await db.prepare(`SELECT h.id AS head,h.expires_at AS expires,(
      SELECT json_group_array(m.digest) FROM mail_page_members m
      WHERE m.digest IN (SELECT value FROM json_each(?2)) AND instr(p.blocks,m.block_id)>0
    ) AS matches FROM mail_page_history h JOIN mail_page_paths p ON p.head=h.id
      WHERE h.id IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify(heads), JSON.stringify(candidates)).all<{ head: string; expires: number; matches: string }>();
    if (results.length !== heads.length) expiredCursor();
    for (const row of results) {
      this.expires.set(row.head, row.expires);
      for (const hash of JSON.parse(row.matches) as string[]) found.add(hash);
    }
    return found;
  }

  // Response sizing can try several boundaries. Only persist the one actually returned.
  compact(refs: References, cursor: HistoryPosition) {
    this.pending.length = 0;
    this.retained.clear();
    const count = (cursor.seen?.length ?? 0) + (cursor.partial?.length ?? 0);
    const spill = count > inlineLimit || count > 0 && Buffer.byteLength(JSON.stringify(cursor)) > 17_000;
    for (const [field, key] of streams) {
      const parent = cursor[key] ?? null;
      if (spill && cursor[field]) {
        const hashes = cursor[field];
        const id = refs.hash("mail-block", [parent, hashes]);
        this.pending.push({ id, parent, hashes });
        cursor[key] = id;
        delete cursor[field];
      } else if (parent) this.retained.add(parent);
    }
  }

  async persist(db: D1Database) {
    const expires = Date.now() + historyLifetime;
    // A denied/empty source can carry the previous cursor forward without
    // calling matches(). Check every head the final cursor depends on.
    const needed = new Set(this.retained);
    for (const { parent } of this.pending) if (parent) needed.add(parent);
    const unknown = [...needed].filter(id => !this.expires.has(id));
    if (unknown.length) {
      const { results } = await db.prepare(
        `SELECT id,expires_at FROM mail_page_history JOIN mail_page_paths ON head=id
          WHERE id IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify(unknown)).all<{ id: string; expires_at: number }>();
      if (results.length !== unknown.length) expiredCursor();
      for (const row of results) this.expires.set(row.id, row.expires_at);
    }
    const writes: D1PreparedStatement[] = [];
    for (const { id, parent, hashes } of this.pending) {
      writes.push(
        db.prepare(`INSERT INTO mail_page_history(id,parent,hashes,expires_at) VALUES(?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET expires_at=MAX(expires_at,excluded.expires_at)`)
          .bind(id, parent, hashes.join(" "), expires),
        db.prepare(`INSERT INTO mail_page_paths(head,blocks)
          VALUES(?1,CASE WHEN ?2 IS NULL THEN ?1 ELSE ?1 || ' ' || (SELECT blocks FROM mail_page_paths WHERE head=?2) END)
          ON CONFLICT(head) DO NOTHING`).bind(id, parent),
        db.prepare(`INSERT OR IGNORE INTO mail_page_members(digest,block_id)
          SELECT value,?1 FROM json_each(?2)`).bind(id, JSON.stringify(hashes)),
      );
    }
    for (const id of this.retained) {
      if (this.expires.get(id)! >= expires - renewalInterval) continue;
      writes.push(db.prepare("UPDATE mail_page_history SET expires_at=MAX(expires_at,?) WHERE id=?").bind(expires, id));
    }
    if (writes.length) await db.batch(writes);
  }
}
