import type { AccountRecord } from "../domain/account.ts";
import { MailcpError } from "../domain/errors.ts";
import type { ImapTagCatalog, ImapTagSnapshot, ImapTagSources } from "../domain/provider.ts";
import { cursorLifetime } from "../domain/references.ts";
import type { Context } from "../services/context.ts";

const chunkBytes = 512 * 1024;
const batchBytes = 4 * 1024 * 1024;
const discoveryLifetime = 30_000;
interface TagChunk {
  items: [name: string, sourceSet: number][][];
  sources: number[][];
}
interface Manifest {
  groups: ImapTagCatalog["groups"];
  chunks: number;
}

function tagChunks(items: ImapTagSources[], pageSize: number): TagChunk[] {
  const chunks: TagChunk[] = [];
  // Keep normal pages aligned while allowing large source sets to end a chunk earlier.
  const maxEntries = Math.floor(256 / pageSize) * pageSize;
  let chunk: TagChunk = { items: [], sources: [] };
  let sourceSets = new Map<string, number>();
  let bytes = 128;
  for (const variants of items) {
    const entries = variants.map(([name, groups]) => ({ name, groups, key: groups.join(",") }));
    let labels = 2;
    let allSources = 0;
    let newSources = 0;
    for (const { name, key } of entries) {
      // Keywords are ASCII. Allow for the tuple, its source-set index and separators.
      labels += name.length + 24;
      const size = key.length + 3;
      allSources += size;
      if (!sourceSets.has(key)) newSources += size;
    }
    if (chunk.items.length && (chunk.items.length === maxEntries || bytes + labels + newSources > chunkBytes)) {
      chunks.push(chunk);
      chunk = { items: [], sources: [] };
      sourceSets = new Map();
      bytes = 128;
      newSources = allSources;
    }
    // Every one of the at most 5,000 folders contributes only one spelling per tag.
    bytes += labels + newSources;
    chunk.items.push(entries.map(({ name, groups, key }) => {
      let index = sourceSets.get(key);
      if (index === undefined) {
        index = chunk.sources.length;
        chunk.sources.push(groups);
        sourceSets.set(key, index);
      }
      return [name, index];
    }));
  }
  if (chunk.items.length) chunks.push(chunk);
  return chunks;
}

function expired(): never {
  throw new MailcpError("CURSOR_EXPIRED", "Start again with the same query and a fresh cursor.");
}

export function expiredImapTagCatalogs(db: D1Database, now: number) {
  // A catalog renewed through its metadata keeps its chunks. Unpublished chunks expire on their own.
  return [
    db.prepare(`DELETE FROM imap_tag_snapshots WHERE expires_at<=? AND NOT EXISTS (
      SELECT 1 FROM imap_tag_catalogs WHERE id=substr(imap_tag_snapshots.id,1,43) AND expires_at>?
    )`).bind(now, now),
    db.prepare("DELETE FROM imap_tag_catalogs WHERE expires_at<=?").bind(now),
  ];
}

export function imapTagSnapshot(ctx: Context, account: AccountRecord, pageSize: number): ImapTagSnapshot {
  const { userId, grantId } = ctx.access;
  const { DB: db, DATA_KEY_VERSION: keyVersion } = ctx.env;
  const vault = ctx.accounts.vault;
  const binding = ["imap-tag-catalog", userId, grantId, account.id];
  const scope = ctx.binding("tag_list", { limit: pageSize }, [account]);
  const queryKey = (folders: Iterable<string>) => ctx.refs.hash("imap-tag-query", [scope, keyVersion, [...folders].sort()]);

  async function load(id: string, chunkIndex: number, offset: number, expiresAt: number) {
    const manifestKey = `${id}:folders`;
    const chunkKey = `${id}:${chunkIndex}`;
    // Folder identities have bounded length. Each chunk is bounded independently of the catalog size.
    const { results } = await db.prepare(`SELECT part.id,part.sealed FROM imap_tag_snapshots AS part
      JOIN imap_tag_catalogs AS catalog ON catalog.id=? AND catalog.expires_at>?
      WHERE part.id IN (?,?)`)
      .bind(id, Date.now(), manifestKey, chunkKey).all<{ id: string; sealed: string }>();
    const manifestRow = results.find(row => row.id === manifestKey);
    const chunkRow = results.find(row => row.id === chunkKey);
    if (!manifestRow || !chunkRow) return;
    const [manifest, chunk] = await Promise.all([
      vault.open<Manifest>(manifestRow.sealed, ...binding, manifestKey),
      vault.open<TagChunk>(chunkRow.sealed, ...binding, chunkKey),
    ]);
    const end = offset + pageSize;
    const items = chunk.items.slice(offset, end).map((entry): ImapTagSources =>
      entry.map(([name, sourceSet]) => [name, chunk.sources[sourceSet]]));
    let cursor: string | undefined;
    if (end < chunk.items.length) cursor = `${id}:${chunkIndex}:${end}:${expiresAt}`;
    else if (chunkIndex + 1 < manifest.chunks) cursor = `${id}:${chunkIndex + 1}:0:${expiresAt}`;
    return { items, groups: manifest.groups, cursor };
  }

  return {
    async read(cursor) {
      const [id, index, position, deadline] = cursor.split(":");
      const chunkIndex = Number(index);
      const offset = Number(position);
      const expiresAt = Number(deadline);
      const now = Date.now();
      if (!/^[\w-]{43}$/.test(id) || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0
        || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(expiresAt) || expiresAt <= now) expired();
      return await load(id, chunkIndex, offset, expiresAt) ?? expired();
    },
    async recent(folderKeys) {
      const now = Date.now();
      const row = await db.prepare(`SELECT id,expires_at FROM imap_tag_catalogs
        WHERE query_key=? AND observed_at>? AND expires_at>? ORDER BY observed_at DESC LIMIT 1`)
        .bind(queryKey(folderKeys), now - discoveryLifetime, now).first<{ id: string; expires_at: number }>();
      if (row) return load(row.id, 0, 0, row.expires_at);
    },
    async save(catalog, folderKeys, offset) {
      const observedAt = Date.now();
      const chunks = tagChunks(catalog.items, pageSize);
      if (!chunks.length) chunks.push({ items: [], sources: [] });
      const manifest: Manifest = { groups: catalog.groups, chunks: chunks.length };
      // Chunk hashes avoid serializing the full catalog into one large temporary string.
      const fingerprints = chunks.map(chunk => ctx.refs.hash("imap-tag-chunk", chunk));
      const query = queryKey(folderKeys);
      const id = ctx.refs.hash("imap-tag-snapshot", [query, fingerprints, manifest]);
      const hasMore = offset < catalog.items.length;
      const expiresAt = Date.now() + (hasMore || chunks.length > 1 ? cursorLifetime : discoveryLifetime);
      let cursor: string | undefined;
      if (hasMore) {
        let chunkIndex = 0;
        while (offset >= chunks[chunkIndex].items.length) {
          offset -= chunks[chunkIndex].items.length;
          chunkIndex++;
        }
        cursor = `${id}:${chunkIndex}:${offset}:${expiresAt}`;
      }
      const { meta } = await db.prepare(`UPDATE imap_tag_catalogs
        SET observed_at=MAX(observed_at,?), expires_at=MAX(expires_at,?) WHERE id=?`)
        .bind(observedAt, expiresAt, id).run();
      if (meta.changes) return cursor;

      const insert = db.prepare(`INSERT INTO imap_tag_snapshots(id,sealed,expires_at) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET expires_at=MAX(imap_tag_snapshots.expires_at,excluded.expires_at)`);
      const records = [...chunks.entries(), ["folders", manifest] as const];
      let batch: D1PreparedStatement[] = [];
      let bytes = 0;
      for (const [part, value] of records) {
        const key = `${id}:${part}`;
        const sealed = await vault.seal(value, ...binding, key);
        if (batch.length && bytes + sealed.length > batchBytes) {
          await db.batch(batch);
          batch = [];
          bytes = 0;
        }
        batch.push(insert.bind(key, sealed, expiresAt));
        bytes += sealed.length;
      }
      batch.push(db.prepare(`INSERT INTO imap_tag_catalogs(id,query_key,observed_at,expires_at) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET observed_at=MAX(imap_tag_catalogs.observed_at,excluded.observed_at),
          expires_at=MAX(imap_tag_catalogs.expires_at,excluded.expires_at)`)
        .bind(id, query, observedAt, expiresAt));
      await db.batch(batch);
      return cursor;
    },
  };
}
