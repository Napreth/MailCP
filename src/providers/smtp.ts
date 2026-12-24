import nodemailer from "nodemailer";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import type { Credential, Server } from "../domain/account.ts";
import { MailcpError, unsupported, upstreamError } from "../domain/errors.ts";
import type { BeforeSend, Draft } from "../domain/provider.ts";
import { mailServer, publicDestination } from "../security/hosts.ts";
import { smtpCopy, withoutBcc } from "./mime-headers.ts";
import { mimeOptions, recipientCheck } from "./mime.ts";

export async function smtp(server: Server, credentials: (Credential & { kind: "imap" }) | undefined) {
  const endpoint = mailServer(server);
  if (credentials && !credentials.smtp) unsupported("SMTP is not configured.");
  if (credentials && credentials.smtp_auth_type !== "password" && credentials.smtp_auth_type !== "oauth2") {
    throw new MailcpError("REAUTH_REQUIRED", "Choose the SMTP authentication method and reconnect the account.");
  }
  await publicDestination(endpoint.host);
  const secure = endpoint.security === "tls";
  return nodemailer.createTransport({
    host: endpoint.host, port: endpoint.port, servername: endpoint.host, secure,
    requireTLS: endpoint.security === "starttls", ignoreTLS: false,
    auth: !credentials ? undefined : credentials.smtp_auth_type === "oauth2"
      ? { type: "OAuth2", user: endpoint.user, accessToken: credentials.smtp }
      : { user: endpoint.user, pass: credentials.smtp },
    tls: { servername: endpoint.host, rejectUnauthorized: true, minVersion: "TLSv1.2" },
    getSocket(_options, finish) {
      // Keep the mail server hostname on the socket so Workers can verify it during TLS and STARTTLS.
      const open = (retry: boolean) => {
        let connection: Socket | undefined;
        let settled = false;
        const abort = AbortSignal.timeout(13_000);
        const expired = () => failure(new Error("SMTP connection setup timed out."), true);
        const failure = (error: Error, timedOut = false) => {
          if (settled) return;
          settled = true;
          abort.removeEventListener("abort", expired);
          connection?.destroy();
          const code = (error as NodeJS.ErrnoException).code;
          const transient = timedOut || ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN"].includes(code ?? "")
            || /proxy request failed/.test(error.message);
          if (retry && transient) open(false);
          else finish(error);
        };
        const opened = () => {
          if (settled || !connection) return;
          settled = true;
          abort.removeEventListener("abort", expired);
          connection.removeListener("error", failure);
          finish(null, { connection, secured: secure });
        };
        try {
          connection = secure ? connectTls({
            host: endpoint.host, port: endpoint.port, servername: endpoint.host,
            rejectUnauthorized: true, minVersion: "TLSv1.2",
          }, opened) : connectTcp({ host: endpoint.host, port: endpoint.port }, opened);
          connection.once("error", failure);
          abort.addEventListener("abort", expired, { once: true });
        } catch (error) { failure(error instanceof Error ? error : new Error("SMTP connection setup failed.")); }
      };
      open(true);
    },
    connectionTimeout: 32_000, greetingTimeout: 12_000, socketTimeout: 25_000,
    logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true,
  });
}

export async function probeSmtp(server: Server, credentials: Credential & { kind: "imap" }) {
  const transport = await smtp(server, credentials);
  try { await transport.verify(); }
  finally { transport.close(); }
}

export async function sendSmtp(server: Server, credentials: Credential & { kind: "imap" }, draft: Draft,
  extra?: { inReplyTo?: string; references?: string[]; beforeSend?: BeforeSend }) {
  recipientCheck(draft);
  const transport = await smtp(server, credentials);
  try {
    const envelope = { from: draft.from?.address ?? server.user, to: [...draft.to ?? [], ...draft.cc ?? [], ...draft.bcc ?? []].map(item => item.address) };
    const date = new Date();
    const baseBoundary = crypto.randomUUID();
    const messageId = `<${crypto.randomUUID()}@mailcp.invalid>`;
    const message = draft.raw
      ? { raw: withoutBcc(smtpCopy(draft.raw, messageId, date)), envelope, messageId }
      : { ...mimeOptions(draft), envelope, date, baseBoundary, inReplyTo: extra?.inReplyTo, references: extra?.references };
    await extra?.beforeSend?.();
    const result = await transport.sendMail(message);
    if (!result.accepted.length) throw new MailcpError("INVALID_ARGUMENT", "SMTP accepted no recipient.");
    const warnings = result.rejected.length ? [{ code: "PARTIAL_FAILURE", message: `SMTP rejected ${result.rejected.length} recipient(s).` }] : undefined;
    return { warnings, sent: { messageId: draft.raw ? messageId : result.messageId, date, baseBoundary } };
  } catch (error) {
    const details = error as { code?: string; responseCode?: number };
    if (details.code === "EAUTH") throw new MailcpError("REAUTH_REQUIRED", "SMTP rejected the credentials.");
    if (details.responseCode && details.responseCode >= 500) throw new MailcpError("INVALID_ARGUMENT", "SMTP rejected the message.");
    if (details.responseCode && details.responseCode >= 400) throw new MailcpError("RATE_LIMITED", "SMTP temporarily rejected the message.", 30);
    throw upstreamError(error, true);
  } finally {
    transport.close();
  }
}
