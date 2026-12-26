import { activeGrant } from "../auth/grants.ts";
import { CredentialRefreshDeferred } from "../credentials/credentials.ts";
import type { AccountRecord } from "../domain/account.ts";
import { DispatchCancelled, DispatchCheckUnavailable, MailcpError, invalid, unsupported } from "../domain/errors.ts";
import { PartialMutation, freshDirectory, type BeforeRemoveMessage, type MailImport, type MutationResult, type RemovalSource } from "../domain/provider.ts";
import type { Ref } from "../domain/references.ts";
import { nativeCapability, requireUpstreamScopes } from "../providers/capabilities.ts";
import { imapFolderLookup } from "../providers/folder-roles.ts";
import { maxMime } from "../providers/mime.ts";
import type { Context } from "./context.ts";

export type MoveDestination = { accountId: string; authVersion: number; sourceRemoval: "purge" };

export const activeMoveReservation = `idempotency.key GLOB 'mailbox-move:*' AND EXISTS (
  SELECT 1 FROM jobs j JOIN job_items i ON i.job_id=j.id
  WHERE j.id=substr(idempotency.result_ref,1,instr(idempotency.result_ref,':')-1) AND j.user_id=idempotency.user_id
  AND i.ordinal=CAST(substr(idempotency.result_ref,instr(idempotency.result_ref,':')+1) AS INTEGER)
  AND j.state IN ('queued','running','cancel_requested') AND i.status IN ('pending','running')
)`;

export class MailboxMovePartial extends PartialMutation {
  readonly cleanupRetry?: MailcpError;

  constructor(result: MutationResult, cleanupRetry?: MailcpError) {
    super("The destination was written. Deletion of the original could not be confirmed.", result);
    this.cleanupRetry = cleanupRetry;
  }
}

export const mailboxMoveSourceScopes = ["mail.read", "trash.purge"] as const;
export const mailboxMoveDestinationScopes = ["mail.insert"] as const;

export function requireMailboxMoveSourceSupport(account: AccountRecord) {
  if (nativeCapability(account, "mail.read") === "unsupported") unsupported("The source server does not support reading the original message.");
  if (nativeCapability(account, "trash.purge") !== "native") {
    if (account.provider === "gmail") throw new MailcpError("REAUTH_REQUIRED", "Save the source Gmail account settings and complete Google authorization.");
    unsupported("The source server does not support direct deletion of the original message.");
  }
}

export async function requireMailboxMoveSource(ctx: Context, accountId: string) {
  const account = await ctx.accounts.require(ctx.access, accountId, mailboxMoveSourceScopes);
  requireMailboxMoveSourceSupport(account);
  return account;
}

export async function requireMailboxDestination(ctx: Context, accountId: string) {
  const account = await ctx.accounts.require(ctx.access, accountId, mailboxMoveDestinationScopes);
  if (account.provider === "outlook") unsupported("This Outlook connection cannot import an original message into another mailbox.");
  requireUpstreamScopes(account, mailboxMoveDestinationScopes);
  return account;
}

function moveFolderLookup(ctx: Context, account: AccountRecord, target: Ref<"folder">) {
  if (account.provider === "imap") {
    return imapFolderLookup(ctx.folderRules(account, "write"), ctx.refs.id(account.id, "folder", ...target.parts));
  }
}

function canReadGmailMoveCopy(account: AccountRecord) {
  return account.provider === "gmail" && nativeCapability(account, "mail.read") !== "unsupported";
}

export async function mailboxMoveFolder(ctx: Context, account: AccountRecord, target: Ref<"folder">) {
  const lookup = moveFolderLookup(ctx, account, target);
  if (account.provider === "imap" && !lookup) {
    const id = ctx.refs.id(account.id, "folder", ...target.parts);
    ctx.requireFolders(ctx.folderRules(account, "write").map(rule => ({
      mode: rule.mode, ids: new Set(rule.folders.map(folder => folder.id)),
    })), [id]);
    return target;
  }
  try {
    return await ctx.mail(account, async provider => {
      const folder = await provider.folder(target, { forAppend: true, allowPlainFallback: lookup === "names" });
      if (!provider.appendMessage || !provider.verifyMoveCopy || folder.role === "all" && folder.type === "virtual") {
        unsupported("This destination cannot receive a cross-mailbox move.");
      }
      ctx.rememberFolderName(folder);
      ctx.requireFolders(await ctx.resolvedFolderRule(account, "write", provider, [folder.id], { refreshRoles: true }), [folder.id]);
      return ctx.parse(folder.id, "folder", account.id);
    }, false, canReadGmailMoveCopy(account));
  } catch (error) {
    if (error instanceof MailcpError && error.code === "NOT_FOUND") invalid("The destination folder is unavailable.");
    throw error;
  }
}

export function requireMoveFolders(expected: readonly string[] | undefined, current: readonly string[]) {
  if (expected?.some(id => !current.includes(id))) invalid("The source folder no longer matches.");
}

export async function mailboxMoveSource(ctx: Context, account: AccountRecord, ref: Ref<"message">, sources?: string[],
  recheck?: { source?: RemovalSource }) {
  for (const id of sources ?? []) ctx.parse(id, "folder", account.id);
  return ctx.mail(account, async provider => {
    const selected = recheck?.source;
    const directory = selected ?? (recheck ? freshDirectory(provider) : provider);
    const message = await (selected?.readMessage() ?? provider.message(ref, { format: "metadata" }));
    const folders = ctx.folderIds(account, message, true);
    const [read, purge] = await ctx.resolveFolderChecks(account, directory, [
      { permission: "read", memberships: [folders] }, { permission: "purge", ids: folders },
    ], { refreshRoles: Boolean(recheck), refreshNames: Boolean(recheck) });
    ctx.requireFolders(read.rules, folders, false);
    ctx.requireFolders(purge.rules, folders);
    if (message.is_draft) unsupported("A cross-mailbox move requires a non-draft message.");
    requireMoveFolders(sources, folders);
    return message;
  });
}

interface MailboxMove {
  source: AccountRecord;
  message: Ref<"message">;
  sourceFolders?: string[];
  destination: MoveDestination;
  folder: Ref<"folder">;
  permissionRevision: number;
  jobId: string;
  ordinal: number;
}

async function requireRunningMove(ctx: Context, move: MailboxMove) {
  const { userId, grantId, version, oauthGrantRef } = ctx.access;
  let oauthActive: boolean;
  let current: { state: string; item_status: string; authorized: number | null } | null;
  try {
    oauthActive = !!oauthGrantRef && await activeGrant(ctx.env, userId, oauthGrantRef);
    // The policy was evaluated before mailbox preparation. Verify that snapshot and the job at dispatch.
    current = await ctx.env.DB.prepare(`SELECT j.state, i.status AS item_status, (
    u.status='active' AND g.revoked_at IS NULL AND g.version=j.grant_version
    AND g.oauth_grant_ref=? AND g.permission_revision=?
    AND source.status='active' AND source.auth_version=? AND destination.status='active' AND destination.auth_version=?
    AND (SELECT COUNT(*) FROM grant_accounts p WHERE p.grant_id=g.id AND p.account_id=source.id
      AND p.scope IN ('mail.read','trash.purge'))=2
    AND EXISTS (SELECT 1 FROM grant_accounts p WHERE p.grant_id=g.id AND p.account_id=destination.id AND p.scope='mail.insert')
  ) AS authorized FROM jobs j JOIN job_items i ON i.job_id=j.id AND i.ordinal=?
    JOIN grants g ON g.id=j.grant_id AND g.user_id=j.user_id JOIN users u ON u.id=j.user_id
    LEFT JOIN accounts source ON source.id=i.account_id AND source.user_id=j.user_id
    LEFT JOIN accounts destination ON destination.id=? AND destination.user_id=j.user_id
    WHERE j.id=? AND j.user_id=? AND j.grant_id=? AND j.grant_version=? AND j.awaiting_approval=0 AND i.account_id=?`)
      .bind(oauthGrantRef ?? null, move.permissionRevision, move.source.auth_version, move.destination.authVersion,
        move.ordinal, move.destination.accountId, move.jobId, userId, grantId, version, move.source.id)
      .first<typeof current>();
  } catch {
    throw new DispatchCheckUnavailable();
  }
  if (current?.state === "cancel_requested" || current?.state === "cancelled") throw new DispatchCancelled();
  if (!oauthActive || current?.authorized !== 1) throw new MailcpError("PERMISSION_DENIED", "The move authorization changed.");
  if (current.state !== "running" || current.item_status !== "running") throw new MailcpError("CONFLICT", "The move is no longer running.");
}

async function moveCopyAvailable(ctx: Context, destination: AccountRecord, folder: Ref<"folder">, id?: string) {
  if (!id) return false;
  if (destination.provider === "gmail" && !canReadGmailMoveCopy(destination)) return "unreadable" as const;
  const ref = ctx.parse(id, "message", destination.id);
  try {
    const imap = destination.provider === "imap";
    return await ctx.mail(destination, async provider => provider.verifyMoveCopy?.(ref, folder,
      imap ? () => ctx.beginRead(destination) : undefined) ?? false, false, !imap);
  } catch (error) {
    if (error instanceof MailcpError && (error.code === "NOT_FOUND" || error.code === "STALE_REFERENCE")) return false;
    throw error;
  }
}

export async function moveBetweenMailboxes(ctx: Context, move: MailboxMove, copy?: MutationResult): Promise<MutationResult> {
  if (copy && copy.destination_account_id !== move.destination.accountId) throw new MailboxMovePartial(copy);
  const destination = await requireMailboxDestination(ctx, move.destination.accountId);
  if (ctx.access.permissionRevision !== move.permissionRevision || destination.auth_version !== move.destination.authVersion) {
    throw new MailcpError("PERMISSION_DENIED", "The move authorization changed.");
  }
  const db = ctx.env.DB;
  const { userId } = ctx.access;
  const previousId = ctx.refs.id(move.source.id, "message", ...move.message.parts);
  const key = "mailbox-move:" + ctx.refs.hash("move-source", previousId);
  const attempt = `${move.jobId}:${move.ordinal}`;
  const now = Date.now();
  const deadline = now + 86_400_000;
  const lock = copy
    ? db.prepare(`UPDATE idempotency SET expires_at=? WHERE user_id=? AND key=? AND result_ref=? RETURNING key`)
      .bind(deadline, userId, key, attempt)
    : db.prepare(`INSERT INTO idempotency (user_id,key,request_hash,result_ref,expires_at) VALUES (?,?,?,?,?)
      ON CONFLICT(user_id,key) DO UPDATE SET request_hash=excluded.request_hash,result_ref=excluded.result_ref,expires_at=excluded.expires_at
      WHERE idempotency.result_ref=excluded.result_ref
        OR (idempotency.expires_at<=? AND NOT (${activeMoveReservation})) RETURNING key`).bind(userId, key, attempt, attempt, deadline, now);
  if (!await lock.first()) {
    if (copy) throw new MailboxMovePartial(copy);
    throw new MailcpError("CONFLICT", "This message already has a cross-mailbox move in progress or with an unconfirmed outcome.");
  }
  const release = () => db.prepare("DELETE FROM idempotency WHERE user_id=? AND key=? AND result_ref=?").bind(userId, key, attempt).run().catch(() => {});

  const unconfirmed = copy ?? await copyForMove(ctx, move, destination, release);
  if (!copy) {
    const checkpoint = await db.prepare(`UPDATE job_items SET result_json=?,resulting_ref=? WHERE job_id=? AND ordinal=? AND status='running'
      RETURNING (SELECT state FROM jobs WHERE id=?) AS job_state`)
      .bind(JSON.stringify(unconfirmed), unconfirmed.id ?? null, move.jobId, move.ordinal, move.jobId).first<string>("job_state").catch(() => null);
    if (checkpoint !== "running") throw new MailboxMovePartial(unconfirmed);
  }

  let deleting = false;
  let dispatchedRemoval = false;
  try {
    if (copy) await ctx.beginWrite(move.source, 1);
    const beforeRemove: BeforeRemoveMessage = async activeSource => {
      // Check only the copy created by this job, without exposing destination metadata to the client.
      const verification = await moveCopyAvailable(ctx, destination, move.folder, unconfirmed.id);
      const acknowledgedAppend = !copy && !dispatchedRemoval && unconfirmed.accepted === true
        && (verification === "unreadable" || destination.provider === "imap" && !unconfirmed.id);
      if (verification !== true && !acknowledgedAppend) {
        throw new MailboxMovePartial({ ...unconfirmed, warnings: [...unconfirmed.warnings ?? [], {
          code: "DESTINATION_COPY_UNAVAILABLE", message: "The destination copy could not be verified. The original was kept.",
        }] });
      }
      // The source can move to another folder while the destination is being verified.
      const source = await mailboxMoveSource(ctx, move.source, move.message, move.sourceFolders, { source: activeSource });
      await requireRunningMove(ctx, move);
      deleting = true;
      dispatchedRemoval = true;
      return source;
    };
    await ctx.mail(move.source, provider => {
      deleting = false;
      return provider.removeMovedMessage(move.message, beforeRemove);
    }, true);
  } catch (error) {
    if (error instanceof MailboxMovePartial) throw error;
    const retry = error instanceof MailcpError
      && (error instanceof CredentialRefreshDeferred || error.code === "RATE_LIMITED" || !deleting && error.code === "UPSTREAM_UNAVAILABLE") ? error : undefined;
    throw new MailboxMovePartial(unconfirmed, retry);
  }
  await release();
  const warnings = unconfirmed.warnings?.filter(warning => warning.code !== "SOURCE_CLEANUP_UNCONFIRMED");
  return { ...unconfirmed, warnings: warnings?.length ? warnings : undefined, previous_id: previousId };
}

async function copyForMove(ctx: Context, move: MailboxMove, destination: AccountRecord, release: () => Promise<unknown>) {
  try {
    // Reserve the source reads for inspection, revalidation before insert, and revalidation before removal.
    await ctx.beginWrite(move.source, 3);
    await mailboxMoveSource(ctx, move.source, move.message, move.sourceFolders);
    const binary = await ctx.mail(move.source, provider => provider.raw(move.message, maxMime));
    const lookup = moveFolderLookup(ctx, destination, move.folder);
    await ctx.beginWrite(destination, canReadGmailMoveCopy(destination) ? 1 : undefined);
    const [metadata, folder] = await Promise.all([
      mailboxMoveSource(ctx, move.source, move.message, move.sourceFolders, {}),
      mailboxMoveFolder(ctx, destination, move.folder),
    ]);
    const input: MailImport = { ...metadata, data: binary.data };
    const inserted = await ctx.mail(destination, provider => {
      if (!provider.appendMessage) unsupported("This destination cannot import an original message.");
      return provider.appendMessage(folder, input, async current => {
        if (current) {
          ctx.rememberFolderName(current);
          ctx.requireFolders(await ctx.resolvedFolderRule(destination, "write", provider, [current.id], { refreshRoles: true }), [current.id]);
        }
        await requireRunningMove(ctx, move);
      }, lookup);
    }, true);
    return { ...inserted, destination_account_id: move.destination.accountId, warnings: [...inserted.warnings ?? [], {
      code: "SOURCE_CLEANUP_UNCONFIRMED", message: "The destination was written. Check the source and destination before attempting another move.",
    }] };
  } catch (error) {
    if (!(error instanceof MailcpError) || !["UNKNOWN_OUTCOME", "PARTIAL_FAILURE"].includes(error.code)) await release();
    throw error;
  }
}
