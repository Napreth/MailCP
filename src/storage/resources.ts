import { createHash } from "node:crypto";
import type { Binary } from "../domain/provider.ts";
import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid, unsupported } from "../domain/errors.ts";
import { cut } from "../domain/text.ts";
import { adminApiPath, adminOrigin } from "../env.ts";
import type { Context } from "../services/context.ts";
import { checkSize, maxBinary } from "../providers/mime.ts";

const ordinaryLifetime = 86_400_000;
export const jobRetryLifetime = ordinaryLifetime;
export const forwardMimeLifetime = 7 * ordinaryLifetime;
export const forwardExecutionWindow = 5 * 60_000;
const downloadPrefix = "mailcp-downloads/";
const jobPrefix = "mailcp-job-downloads/";
const orphanPagesPerPrefix = 6;
// Expired rows, two conditional deletes, cursor read/write and one registration check per R2 page.
export const downloadCleanupQueries = 5 + 2 * orphanPagesPerPrefix;
const resourceId = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const keyFor = (id: string, job?: string | null) => (job ? jobPrefix : downloadPrefix) + id;

interface StoredLocation { id: string; job_id: string | null }
interface StoredDownload { id: string; job_id: string | null; retained_until: number; name: string; mime_type: string; size: number }
export interface Download { resource_id: string; uri: string; name: string; mime_type: string; size: number; expires_at: string }
export interface ForwardResource { id: string; size: number; storedAt: number }
export interface DownloadInput { account: AccountRecord; source: string; file: Binary }

function downloadLink(ctx: Context, file: StoredDownload): Download {
  const url = new URL(`${file.job_id ? adminApiPath : ""}/resource/${file.id}`, adminOrigin(ctx.env));
  return { resource_id: file.id, uri: url.href, name: file.name, mime_type: file.mime_type,
    size: file.size, expires_at: new Date(file.retained_until).toISOString() };
}

export function temporaryBucket(env: { TEMP?: R2Bucket }) {
  return env.TEMP ?? unsupported("Temporary binary resources require an R2 binding.");
}

export function fileDigest(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

function uploadBinding(ctx: Context, id: string, file: Binary) {
  return ctx.refs.hash("upload", [id, ctx.access.version, file.name, file.mimeType, fileDigest(file.data)]);
}

// Binary POSTs use the same OAuth resource and live grant as the MCP tools.
// A registration is immutable. No client-supplied R2 keys or remote URLs.
export async function uploadFile(ctx: Context, request: Request) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const query = new URL(request.url).searchParams;
  const accountId = query.get("account_id") ?? "";
  const name = query.get("name")?.trim();
  const mimeType = request.headers.get("content-type")?.split(";")[0].trim() || "application/octet-stream";
  if (!name || name.length > 250 || /[\u0000-\u001f\u007f/\\]/.test(name) ||
      !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mimeType)) invalid("Provide a filename and MIME type.");
  const scopes = ctx.access.scopes.get(accountId);
  const scope = (["mail.create", "mail.send", "mail.insert", "mail.draft.edit"] as const).find(value => scopes?.has(value));
  if (!scope) throw new MailcpError("PERMISSION_DENIED", "Select an authorized destination account.");
  const account = await ctx.require(accountId, [scope]);
  const bucket = temporaryBucket(ctx.env);
  checkSize(Number(request.headers.get("content-length")), maxBinary);
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) for await (const chunk of request.body) {
    size += chunk.byteLength;
    checkSize(size, maxBinary);
    chunks.push(chunk);
  }
  const file = { name, mimeType, data: Buffer.concat(chunks) };
  const id = crypto.randomUUID();
  const stored = await bucket.put(keyFor(id), file.data);
  if (!stored) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Could not store the file.");
  const at = stored.uploaded.getTime();
  await ctx.env.DB.prepare("INSERT INTO attachment_resources (id,user_id,account_id,grant_id,name,mime_type,size,purpose,source_ref,account_version,stored_at) VALUES (?,?,?,?,?,?,?,'upload',?,?,?)")
    .bind(id, ctx.access.userId, accountId, ctx.access.grantId, name, mimeType, size, uploadBinding(ctx, id, file), account.auth_version, at).run();
  return Response.json({ file_id: id, name, mime_type: mimeType, size, sha256: fileDigest(file.data),
    expires_at: new Date(at + ordinaryLifetime).toISOString() }, { headers: { "cache-control": "no-store" } });
}

interface Registration {
  id: string; account_id: string; name: string; mime_type: string; size: number; source_ref: string; retained_until: number;
}

// One indexed lookup for all referenced uploads. Submission never needs to
// materialize a batch of EMLs in memory. Execution always uses a fresh lookup.
export async function uploadRegistrations(ctx: Context, ids: Iterable<string>) {
  const keys = [...new Set(ids)];
  if (!keys.length) return new Map<string, Registration>();
  const { results } = await ctx.env.DB.prepare("SELECT r.id,r.account_id,r.name,r.mime_type,r.size,r.source_ref,r.retained_until FROM attachment_resources r " +
    "JOIN accounts a ON a.id=r.account_id AND a.user_id=r.user_id AND a.auth_version=r.account_version " +
    "WHERE r.id IN (SELECT value FROM json_each(?)) AND r.user_id=? AND r.grant_id=? AND r.purpose='upload' AND r.job_id IS NULL AND r.retained_until>?")
    .bind(JSON.stringify(keys), ctx.access.userId, ctx.access.grantId, Date.now()).all<Registration>();
  return new Map(results.map(row => [row.id, row]));
}

export function registeredUpload(rows: Map<string, Registration>, accountId: string, id: string) {
  const row = rows.get(id);
  if (!row || row.account_id !== accountId || row.retained_until <= Date.now()) {
    throw new MailcpError("CONFLICT", "Upload unavailable or expired. Upload the file again.");
  }
  checkSize(row.size, maxBinary);
  return row;
}

export async function loadUpload(ctx: Context, accountId: string, id: string, rows?: Map<string, Registration>) {
  const row = registeredUpload(rows ?? await uploadRegistrations(ctx, [id]), accountId, id);
  const object = await temporaryBucket(ctx.env).get(keyFor(id));
  if (!object || object.size !== row.size) throw new MailcpError("CONFLICT", "Upload unavailable or expired. Upload the file again.");
  const file = { name: row.name, mimeType: row.mime_type, data: Buffer.from(await object.arrayBuffer()) };
  if (Date.now() >= row.retained_until || row.source_ref !== uploadBinding(ctx, id, file)) {
    throw new MailcpError("CONFLICT", "Upload changed or expired. Upload the file again.");
  }
  return file;
}

function forwardBinding(ctx: Context, job: string, ordinal: number, id: string) {
  return ["forward-mime", ctx.access.userId, ctx.access.grantId, job, String(ordinal), id];
}

export async function storeForwardMime(ctx: Context, job: string, ordinal: number, mime: string): Promise<ForwardResource> {
  const bucket = temporaryBucket(ctx.env);
  const id = crypto.randomUUID();
  const sealed = await ctx.accounts.vault.seal(mime, ...forwardBinding(ctx, job, ordinal, id));
  const stored = await bucket.put(keyFor(id, job), sealed);
  if (!stored) throw new MailcpError("UPSTREAM_UNAVAILABLE", "The forwarding snapshot could not be stored.");
  return { id, size: stored.size, storedAt: stored.uploaded.getTime() };
}

export async function loadForwardMime(ctx: Context, job: string, ordinal: number, account: string, id: string) {
  const row = await ctx.env.DB.prepare(`SELECT id FROM attachment_resources WHERE id=? AND job_id=? AND account_id=?
    AND user_id=? AND grant_id=? AND purpose='upload' AND stored_at IS NOT NULL AND retained_until>?`)
    .bind(id, job, account, ctx.access.userId, ctx.access.grantId, Date.now()).first();
  const object = row && await temporaryBucket(ctx.env).get(keyFor(id, job));
  if (!object) throw new MailcpError("CONFLICT", "The forwarding snapshot is unavailable. Submit a new request.");
  return ctx.accounts.vault.open<string>(await object.text(), ...forwardBinding(ctx, job, ordinal, id));
}

export async function discardUnregisteredForwardMime(ctx: Context, job: string, files: ForwardResource[]) {
  if (!files.length || await ctx.env.DB.prepare("SELECT 1 FROM jobs WHERE id=?").bind(job).first()) return;
  await temporaryBucket(ctx.env).delete(files.map(file => keyFor(file.id, job)));
}

export function downloadMetadata(file: Binary) {
  return { name: cut(file.name, 250).content, mime_type: cut(file.mimeType, 120).content, size: file.data.byteLength };
}

export async function downloadBatch(context: Context, files: readonly DownloadInput[], job?: string): Promise<PromiseSettledResult<Download>[]> {
  if (!files.length) return [];
  const bucket = temporaryBucket(context.env);
  const db = context.env.DB;
  const { userId, grantId } = context.access;
  const metadata = files.map(({ account, source, file }) => ({ id: crypto.randomUUID(), account: account.id,
    version: account.auth_version, source, ...downloadMetadata(file) }));
  const inserted = await db.prepare(`INSERT INTO attachment_resources
    (id,user_id,account_id,grant_id,name,mime_type,size,purpose,source_ref,account_version,job_id,stored_at)
    SELECT json_extract(value,'$.id'),?1,json_extract(value,'$.account'),?2,json_extract(value,'$.name'),
      json_extract(value,'$.mime_type'),json_extract(value,'$.size'),'download',json_extract(value,'$.source'),
      json_extract(value,'$.version'),?3,?4 FROM json_each(?5) WHERE ?3 IS NULL OR EXISTS (
      SELECT 1 FROM jobs WHERE id=?3 AND user_id=?1 AND grant_id=?2 AND grant_version=?6 AND state='running'
    )`).bind(userId, grantId, job ?? null, Date.now(), JSON.stringify(metadata), context.access.version).run();
  if (!inserted.meta.changes) throw new MailcpError("CONFLICT", "The job is no longer running.");
  const uploads = await Promise.allSettled(metadata.map(async ({ id }, index) => {
    const stored = await bucket.put(keyFor(id, job), files[index].file.data);
    if (!stored) throw new MailcpError("UPSTREAM_UNAVAILABLE", "The attachment could not be stored.");
    return { id, at: stored.uploaded.getTime() };
  }));
  const uploaded = uploads.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  const links = new Map<string, StoredDownload>();
  let registrationError: unknown = new MailcpError("UPSTREAM_UNAVAILABLE", "The attachment could not be registered for download.");
  try {
    if (uploaded.length) {
      const { results } = await db.prepare(`UPDATE attachment_resources AS resource SET stored_at=json_extract(upload.value,'$.at')
        FROM json_each(?) upload WHERE resource.id=json_extract(upload.value,'$.id') AND resource.retained_until>?
        RETURNING id,job_id,retained_until,name,mime_type,size`).bind(JSON.stringify(uploaded), Date.now()).all<StoredDownload>();
      for (const file of results) links.set(file.id, file);
    }
  } catch (error) {
    registrationError = error;
  }
  const incomplete = metadata.filter(({ id }) => !links.has(id)).map(({ id }) => id);
  if (incomplete.length) {
    await bucket.delete(incomplete.map(id => keyFor(id, job))).then(() => db.prepare(`DELETE FROM attachment_resources
      WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(incomplete)).run()).catch(() => {});
  }
  return uploads.map((result, index) => {
    if (result.status === "rejected") return result;
    const link = links.get(metadata[index].id);
    return link ? { status: "fulfilled", value: downloadLink(context, link) } : { status: "rejected", reason: registrationError };
  });
}

export async function jobDownloadLinks(ctx: Context, job: string, ids: string[]) {
  const { userId, grantId } = ctx.access;
  const { results } = await ctx.env.DB.prepare(`SELECT r.id,r.job_id,r.retained_until,r.name,r.mime_type,r.size,r.source_ref
    FROM attachment_resources r JOIN accounts a ON a.id=r.account_id AND a.user_id=r.user_id
    WHERE r.id IN (SELECT value FROM json_each(?)) AND r.job_id=?
    AND r.user_id=? AND r.grant_id=? AND r.purpose='download' AND r.retained_until>? AND a.auth_version=r.account_version
    AND r.stored_at IS NOT NULL AND r.source_ref IS NOT NULL`)
    .bind(JSON.stringify(ids), job, userId, grantId, Date.now())
    .all<StoredDownload & { source_ref: string }>();
  return new Map(results.map(file => [file.id, { link: downloadLink(ctx, file), source: file.source_ref }]));
}

export function downloadObject(bucket: R2Bucket, file: StoredLocation) {
  return bucket.get(keyFor(file.id, file.job_id));
}

const expiredDownloads = `retained_until<=? OR (job_id IS NOT NULL AND stored_at<=? AND NOT EXISTS (
  SELECT 1 FROM jobs j WHERE j.id=attachment_resources.job_id AND (
    j.state IN ('queued','running','cancel_requested') OR (j.state='completed' AND j.approved_result IS NOT NULL)
    OR (attachment_resources.purpose='upload' AND j.state IN ('failed','partial_failed') AND j.sealed IS NOT NULL AND j.updated_at>?)
  )
))`;

export async function cleanDownloads(db: D1Database, bucket: R2Bucket, now: number, includeOrphans = true) {
  const cutoff = now - ordinaryLifetime;
  const retryCutoff = now - jobRetryLifetime;
  const files = (await db.prepare(`SELECT id,job_id,purpose FROM attachment_resources WHERE ${expiredDownloads}
    ORDER BY retained_until LIMIT 500`).bind(now, cutoff, retryCutoff).all<StoredLocation & { purpose: string }>()).results;
  if (files.length) {
    const remove = (locations: StoredLocation[]) => db.prepare(`DELETE FROM attachment_resources
      WHERE id IN (SELECT value FROM json_each(?)) AND (${expiredDownloads}) RETURNING id,job_id`)
      .bind(JSON.stringify(locations.map(file => file.id)), now, cutoff, retryCutoff);
    const snapshots = files.filter(file => file.purpose === "upload");
    const downloads = files.filter(file => file.purpose === "download");
    // Drop the snapshot's registration before touching R2. A concurrent retry can only claim registered snapshots.
    const claimed = snapshots.length ? (await remove(snapshots).all<StoredLocation>()).results : [];
    const keys = [...claimed, ...downloads].map(file => keyFor(file.id, file.job_id));
    if (keys.length) await bucket.delete(keys);
    if (downloads.length) await remove(downloads).run();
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
  for (let page = 0; page < orphanPagesPerPrefix; page++) {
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
