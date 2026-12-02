import type { Binary } from "../domain/provider.ts";
import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, unsupported } from "../domain/errors.ts";
import { adminApiPath, adminOrigin } from "../env.ts";
import type { Context } from "../services/context.ts";

const ordinaryLifetime = 86_400_000;
const downloadPrefix = "mailcp-downloads/";
const jobPrefix = "mailcp-job-downloads/";
const resourceId = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const keyFor = (id: string, job?: string | null) => (job ? jobPrefix : downloadPrefix) + id;

interface StoredLocation { id: string; job_id: string | null; stored_at: number | null }
interface StoredDownload { id: string; job_id: string | null; retained_until: number; name: string; mime_type: string; size: number }
export interface Download { resource_id: string; uri: string; name: string; mime_type: string; size: number; expires_at: string }

function downloadKeys(file: StoredLocation) {
  const key = keyFor(file.id, file.job_id);
  return file.stored_at === null && !file.job_id && resourceId.test(file.id) ? [key, file.id] : [key];
}

function downloadLink(ctx: Context, file: StoredDownload): Download {
  const url = new URL(`${file.job_id ? adminApiPath : ""}/resource/${file.id}`, adminOrigin(ctx.env));
  return { resource_id: file.id, uri: url.href, name: file.name, mime_type: file.mime_type,
    size: file.size, expires_at: new Date(file.retained_until).toISOString() };
}

export function temporaryBucket(env: { TEMP?: R2Bucket }) {
  return env.TEMP ?? unsupported("Temporary binary resources require an R2 binding.");
}

export async function download(context: Context, account: AccountRecord, source: string, file: Binary, job?: string) {
  const bucket = temporaryBucket(context.env);
  const db = context.env.DB;
  const id = crypto.randomUUID();
  const key = keyFor(id, job);
  const { userId, grantId, permissionRevision } = context.access;
  const name = file.name.slice(0, 250);
  const mimeType = file.mimeType.slice(0, 120);
  const size = file.data.byteLength;
  const started = Date.now();
  // Rows with stored_at derive their retention deadline from that timestamp.
  const inserted = await db.prepare(`INSERT INTO attachment_resources
    (id,user_id,account_id,grant_id,name,mime_type,size,purpose,expires_at,permission_revision,source_ref,account_version,job_id,stored_at)
    SELECT ?,?,?,?,?,?,?,'download',0,?,?,?,?,? WHERE ? IS NULL OR EXISTS (
      SELECT 1 FROM jobs WHERE id=? AND user_id=? AND grant_id=? AND grant_version=? AND state='running'
    )`).bind(id, userId, account.id, grantId, name, mimeType, size, permissionRevision ?? 1, source,
    account.auth_version, job ?? null, started, job ?? null, job ?? null, userId, grantId, context.access.version).run();
  if (!inserted.meta.changes) throw new MailcpError("CONFLICT", "The job is no longer running.");
  let saved: StoredDownload;
  try {
    const stored = await bucket.put(key, file.data);
    if (!stored) throw new MailcpError("UPSTREAM_UNAVAILABLE", "The attachment could not be stored.");
    const row = await db.prepare(`UPDATE attachment_resources SET stored_at=? WHERE id=? AND retained_until>?
      RETURNING id,job_id,retained_until,name,mime_type,size`).bind(stored.uploaded.getTime(), id, Date.now()).first<StoredDownload>();
    if (!row) throw new MailcpError("UPSTREAM_UNAVAILABLE", "The attachment could not be registered for download.");
    saved = row;
  } catch (error) {
    await bucket.delete(key).then(() => db.prepare("DELETE FROM attachment_resources WHERE id=?").bind(id).run()).catch(() => {});
    throw error;
  }
  return downloadLink(context, saved);
}

export async function jobDownloadLinks(ctx: Context, job: string, ids: string[], includeUnlinked: boolean) {
  const { userId, grantId, permissionRevision } = ctx.access;
  const { results } = await ctx.env.DB.prepare(`SELECT id,job_id,retained_until,name,mime_type,size FROM attachment_resources
    WHERE id IN (SELECT value FROM json_each(?)) AND (job_id=? OR (? AND job_id IS NULL))
    AND user_id=? AND grant_id=? AND permission_revision=? AND purpose='download' AND retained_until>?`)
    .bind(JSON.stringify(ids), job, includeUnlinked, userId, grantId, permissionRevision ?? 1, Date.now()).all<StoredDownload>();
  return new Map(results.map(file => [file.id, downloadLink(ctx, file)]));
}

export async function downloadObject(bucket: R2Bucket, file: StoredLocation) {
  for (const key of downloadKeys(file)) {
    const object = await bucket.get(key);
    if (object) return object;
  }
  return null;
}

const expiredDownloads = `retained_until<=? OR (job_id IS NOT NULL AND stored_at<=? AND NOT EXISTS (
  SELECT 1 FROM jobs j WHERE j.id=attachment_resources.job_id AND (
    j.state IN ('queued','running','cancel_requested') OR (j.state='completed' AND j.approved_result IS NOT NULL)
  )
))`;

export async function cleanDownloads(db: D1Database, bucket: R2Bucket, now: number, includeOrphans = true) {
  const cutoff = now - ordinaryLifetime;
  const files = (await db.prepare(`SELECT id,job_id,stored_at FROM attachment_resources WHERE ${expiredDownloads}
    ORDER BY retained_until LIMIT 500`).bind(now, cutoff).all<StoredLocation>()).results;
  if (files.length) {
    await bucket.delete(files.flatMap(downloadKeys));
    await db.prepare(`DELETE FROM attachment_resources WHERE id IN (SELECT value FROM json_each(?)) AND (${expiredDownloads})`)
      .bind(JSON.stringify(files.map(file => file.id)), now, cutoff).run();
  }
  if (!includeOrphans) return;

  const cursors = await db.prepare("SELECT after_key,job_after_key FROM attachment_cleanup WHERE id=1")
    .first<{ after_key: string; job_after_key: string | null }>();
  const next = await orphanPage(db, bucket, cutoff, downloadPrefix, cursors?.after_key);
  const nextJob = await orphanPage(db, bucket, cutoff, jobPrefix, cursors?.job_after_key ?? undefined);
  if (!next && !nextJob) {
    await db.prepare("DELETE FROM attachment_cleanup WHERE id=1").run();
  } else {
    await db.prepare(`INSERT INTO attachment_cleanup(id,after_key,job_after_key) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET after_key=excluded.after_key,job_after_key=excluded.job_after_key`).bind(next ?? "", nextJob ?? null).run();
  }
}

async function orphanPage(db: D1Database, bucket: R2Bucket, cutoff: number, prefix: string, after?: string) {
  if (!after?.startsWith(prefix)) after = undefined;
  for (let page = 0; page < 6; page++) {
    const listed = await bucket.list({ prefix, limit: 1000, startAfter: after });
    const candidates = listed.objects.filter(object => object.uploaded.getTime() <= cutoff && resourceId.test(object.key.slice(prefix.length)));
    if (candidates.length) {
      const ids = candidates.map(object => object.key.slice(prefix.length));
      const { results } = await db.prepare("SELECT id FROM attachment_resources WHERE id IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify(ids)).all<{ id: string }>();
      const registered = new Set(results.map(row => row.id));
      const orphaned = candidates.filter((_, index) => !registered.has(ids[index])).map(object => object.key);
      if (orphaned.length) await bucket.delete(orphaned);
    }
    after = listed.objects.at(-1)?.key;
    if (!listed.truncated || !after) return;
  }
  return after;
}
