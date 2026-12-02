import { gmailClient } from "../../src/providers/google.ts";
import { Graph } from "../../src/providers/graph.ts";
import { upstreamError } from "../../src/domain/errors.ts";
import { mime, parseMime } from "../../src/providers/mime.ts";
import { connect } from "cloudflare:sockets";
import { ImapFlow, createSocketsTransport } from "imapflow";
import { smtp } from "../../src/providers/smtp.ts";
import { publicDestination } from "../../src/security/hosts.ts";

async function responseCode(call: () => Promise<unknown>) {
  try {
    await call();
    return { code: "UNEXPECTED_SUCCESS" };
  } catch (error) {
    const value = error as { name?: string; message?: string; code?: unknown; statusCode?: number; response?: { status?: number } };
    return { code: upstreamError(error).code, sdk: value.name, status: value.statusCode ?? value.response?.status,
      detail: typeof value.code === "string" && /^[A-Z0-9_]+$/.test(value.code) ? value.code : undefined,
      message: value.message?.slice(0, 300) };
  }
}

export default {
  async fetch(request: Request) {
    const token = "mailcp-runtime-invalid-token";
    const bytes = await mime({ from: { address: "test@ai.invalid" }, subject: "Workers MIME", body: { type: "text", content: "parse test" } });
    const message = await parseMime(bytes);
    const network = new URL(request.url).pathname === "/network";
    const tcp = new URL(request.url).pathname === "/tcp";
    const sockets = tcp ? await Promise.all([
      (async () => {
        const host = "imap.gmail.com";
        const client = new ImapFlow({ host, port: 993, secure: true, disableAutoIdle: true, logger: false,
          transport: createSocketsTransport((address, options) => connect(address, {
            secureTransport: options?.secureTransport ?? "off", allowHalfOpen: options?.allowHalfOpen ?? false,
          })), connectionTimeout: 12_000, greetingTimeout: 8000, socketTimeout: 15_000 });
        client.on("error", () => {});
        try {
          await publicDestination(host);
          await client.connect();
          return { name: "IMAP 993", code: "connected" };
        } catch (error) {
          return { name: "IMAP 993", code: (error as Error).message.slice(0, 200) };
        } finally { client.close(); }
      })(),
      ...([465, 587] as const).map(async port => {
        const host = "smtp.gmail.com";
        try {
          const transport = await smtp({ host, port, security: port === 465 ? "tls" : "starttls", user: "unused" }, undefined);
          try {
            await transport.verify();
            return { name: `SMTP ${port}`, code: "connected" };
          } finally { transport.close(); }
        } catch (error) { return { name: `SMTP ${port}`, code: (error as Error).message.slice(0, 200) }; }
      }),
    ]) : undefined;
    const results = network ? await Promise.all([
      responseCode(() => gmailClient(token).users.labels.list({ userId: "me" })),
      responseCode(() => gmailClient(token).users.settings.sendAs.list({ userId: "me" })),
      responseCode(() => new Graph(token).data("get", "/me", { $select: "id,proxyAddresses" })),
    ]) : undefined;
    const direct = network ? await Promise.all([
      "https://gmail.googleapis.com/gmail/v1/users/me/labels",
      "https://graph.microsoft.com/v1.0/me",
    ].map(async url => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        await response.body?.cancel();
        return response.status;
      } catch (error) { return (error as Error).message.slice(0, 150); }
    })) : undefined;
    return Response.json({ mime: message.subject === "Workers MIME" && message.text?.trim() === "parse test", results, direct, sockets });
  },
};
