import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid, unsupported } from "../domain/errors.ts";
import type { MailImport, MutationResult } from "../domain/provider.ts";
import type { Ref } from "../domain/references.ts";
import { nativeCapability } from "../providers/capabilities.ts";
import { maxMime } from "../providers/mime.ts";
import type { Context } from "./context.ts";

export type MoveDestination = { accountId: string; authVersion: number; sourceRemoval: "purge" };

export class MailboxMovePartial extends MailcpError {
  readonly result: MutationResult;

  constructor(result: MutationResult) {
    super("PARTIAL_FAILURE", "The destination was written. Deletion of the original could not be confirmed.");
    this.result = result;
  }
}

export async function requireMailboxMoveSource(ctx: Context, accountId: string) {
  const account = await ctx.accounts.require(ctx.access, accountId, ["mail.read", "trash.purge"]);
  if (nativeCapability(account, "mail.read") === "unsupported") unsupported("The source server does not support reading the original message.");
  if (nativeCapability(account, "trash.purge") !== "native") {
    if (account.provider === "gmail") throw new MailcpError("REAUTH_REQUIRED", "Save the source Gmail account settings and complete Google authorization.");
    unsupported("The source server does not support direct deletion of the original message.");
  }
  return account;
}

export async function requireMailboxDestination(ctx: Context, accountId: string) {
  const account = await ctx.require(accountId, ["account.read"]);
  if (account.provider === "outlook") unsupported("This Outlook connection cannot import an original message into another mailbox.");
  return ctx.require(accountId, ["mail.insert"]);
}

export async function mailboxMoveFolder(ctx: Context, account: AccountRecord, target: Ref<"folder">) {
  try {
    return await ctx.mail(account, async provider => {
      const folder = await provider.folder(target);
      if (!provider.appendMessage || ["drafts", "trash", "all", "starred", "unread"].includes(folder.role)
        || account.provider === "gmail" && ["sent", "junk"].includes(folder.role)) {
        unsupported("This destination cannot receive a cross-mailbox move.");
      }
      ctx.rememberFolderName(folder);
      ctx.requireFolders(await ctx.resolvedFolderRule(account, "write", provider, [folder.id]), [folder.id]);
      return ctx.parse(folder.id, "folder", account.id);
    });
  } catch (error) {
    if (error instanceof MailcpError && error.code === "NOT_FOUND") invalid("The destination folder is unavailable.");
    throw error;
  }
}

export async function mailboxMoveSource(ctx: Context, account: AccountRecord, ref: Ref<"message">, sources?: string[]) {
  const expected = sources?.map(id => ctx.parse(id, "folder", account.id));
  return ctx.mail(account, async provider => {
    const message = await provider.message(ref, { format: "metadata" });
    const folders = ctx.folderIds(account, message, true);
    ctx.requireFolders(await ctx.resolvedFolderRule(account, "read", provider, folders), folders, false);
    ctx.requireFolders(await ctx.resolvedFolderRule(account, "purge", provider, folders), folders);
    const trash = await provider.folderIdsForRoles(["trash"]);
    if (message.is_draft || folders.some(id => trash.includes(id))) unsupported("A cross-mailbox move requires a non-draft message outside Trash.");
    if (expected?.some(folder => !folders.includes(ctx.refs.id(account.id, "folder", ...folder.parts)))) invalid("The source folder no longer matches.");
    return message;
  });
}

interface MailboxMove {
  source: AccountRecord;
  message: Ref<"message">;
  sourceFolders?: string[];
  destination: MoveDestination;
  folder: Ref<"folder">;
  permissionRevision: number | undefined;
  jobId: string;
  ordinal: number;
}

async function refreshMoveAccess(ctx: Context, move: MailboxMove) {
  const fresh = await ctx.refresh();
  if (fresh.access.permissionRevision !== move.permissionRevision) {
    throw new MailcpError("PERMISSION_DENIED", "The client permissions changed. Submit the operation again.");
  }
  const source = await requireMailboxMoveSource(fresh, move.source.id);
  const destination = await requireMailboxDestination(fresh, move.destination.accountId);
  if (source.auth_version !== move.source.auth_version || destination.auth_version !== move.destination.authVersion) {
    throw new MailcpError("PERMISSION_DENIED", "The account authorization changed.");
  }
  return { fresh, source, destination };
}

export async function moveBetweenMailboxes(ctx: Context, move: MailboxMove): Promise<MutationResult> {
  const db = ctx.env.DB;
  const { userId } = ctx.access;
  const previousId = ctx.refs.id(move.source.id, "message", ...move.message.parts);
  const key = "mailbox-move:" + ctx.refs.hash("move-source", previousId);
  const attempt = `${move.jobId}:${move.ordinal}`;
  const now = Date.now();
  const reserved = await db.prepare(`INSERT INTO idempotency (user_id,key,request_hash,result_ref,expires_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id,key) DO UPDATE SET request_hash=excluded.request_hash,result_ref=excluded.result_ref,expires_at=excluded.expires_at
    WHERE idempotency.expires_at<=? RETURNING key`).bind(userId, key, attempt, attempt, now + 86_400_000, now).first();
  if (!reserved) throw new MailcpError("CONFLICT", "This message already has a cross-mailbox move in progress or with an unconfirmed outcome.");
  const release = () => db.prepare("DELETE FROM idempotency WHERE user_id=? AND key=? AND result_ref=?").bind(userId, key, attempt).run().catch(() => {});

  let inserted: MutationResult;
  try {
    await mailboxMoveSource(ctx, move.source, move.message, move.sourceFolders);
    const binary = await ctx.mail(move.source, provider => provider.raw(move.message, maxMime));
    const { fresh, source, destination } = await refreshMoveAccess(ctx, move);
    const [metadata, folder] = await Promise.all([
      mailboxMoveSource(fresh, source, move.message, move.sourceFolders),
      mailboxMoveFolder(fresh, destination, move.folder),
    ]);
    const input: MailImport = { ...metadata, data: binary.data };
    await fresh.accounts.limit(`write:${userId}:${destination.id}`, 90);
    inserted = await fresh.mail(destination, provider => {
      if (!provider.appendMessage) unsupported("This destination cannot import an original message.");
      return provider.appendMessage(folder, input);
    }, true);
  } catch (error) {
    if (!(error instanceof MailcpError) || !["UNKNOWN_OUTCOME", "PARTIAL_FAILURE"].includes(error.code)) await release();
    throw error;
  }

  const result = { ...inserted, destination_account_id: move.destination.accountId };
  const unconfirmed = { ...result, warnings: [...result.warnings ?? [], {
    code: "SOURCE_CLEANUP_UNCONFIRMED", message: "The destination was written. Check the source and destination before attempting another move.",
  }] };
  try {
    const checkpoint = await db.prepare(`UPDATE job_items SET result_json=?,resulting_ref=? WHERE job_id=? AND ordinal=? AND status='running'
      AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND state='running')`)
      .bind(JSON.stringify(unconfirmed), result.id ?? null, move.jobId, move.ordinal, move.jobId).run();
    if (!checkpoint.meta.changes) throw new MailboxMovePartial(unconfirmed);
    const { fresh, source } = await refreshMoveAccess(ctx, move);
    await mailboxMoveSource(fresh, source, move.message, move.sourceFolders);
    await fresh.mail(source, provider => provider.removeMovedMessage(move.message), true);
  } catch {
    throw new MailboxMovePartial(unconfirmed);
  }
  await release();
  return { ...result, previous_id: previousId };
}
