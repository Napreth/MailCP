import nodemailer from "nodemailer";
import PostalMime, { addressParser } from "postal-mime";
import { convert } from "html-to-text";
import sanitize from "sanitize-html";
import type { Draft } from "../domain/provider.ts";
import type { Address, Message, MessageBody } from "../domain/model.ts";
import { MailcpError, invalid } from "../domain/errors.ts";

export const maxBinary = 10 * 1024 * 1024;
export const maxMime = 16 * 1024 * 1024;
export const aiFrom: Address = { name: "AI Assistant", address: "assistant@ai.invalid" };

export function checkSize(size: number | undefined | null, max: number) {
  if (size !== undefined && size !== null && size > max) {
    throw new MailcpError("PAYLOAD_TOO_LARGE", "The message or attachment exceeds the requested size limit.");
  }
}

export function cleanHtml(html: string) {
  return sanitize(html, {
    allowedTags: ["p", "br", "div", "span", "strong", "em", "b", "i", "u", "code", "pre", "blockquote", "ul", "ol", "li", "h1", "h2", "h3", "table", "tr", "td", "th", "a"],
    allowedAttributes: { a: ["href"] }, allowedSchemes: ["https", "mailto"], allowProtocolRelative: false,
    nonTextTags: ["script", "style", "textarea", "option", "iframe", "object"],
  });
}

export function presentBody(text: string | undefined, html: string | undefined, format: "text" | "html"): MessageBody {
  if (format === "html" && html !== undefined) return { type: "html", content: cleanHtml(html) };
  return { type: "text", content: text ?? convert(cleanHtml(html ?? ""), { wordwrap: false }) };
}

export function parseAddresses(value?: string): Address[] {
  return addressParser(value ?? "", { flatten: true }).flatMap(item => item.address
    ? [{ address: item.address, name: item.name || undefined }]
    : []);
}

export function parseMime(bytes: Uint8Array) {
  checkSize(bytes.byteLength, maxMime);
  return PostalMime.parse(bytes, { maxNestingDepth: 20, maxHeadersSize: 256_000 });
}

export function mimeOptions(draft: Draft) {
  return {
    from: draft.from?.name ? { name: draft.from.name, address: draft.from.address } : draft.from?.address,
    to: draft.to?.map(item => ({ ...item, name: item.name ?? "" })),
    cc: draft.cc?.map(item => ({ ...item, name: item.name ?? "" })),
    bcc: draft.bcc?.map(item => ({ ...item, name: item.name ?? "" })),
    subject: draft.subject,
    text: draft.body?.type === "text" ? draft.body.content : undefined,
    html: draft.body?.type === "html" ? cleanHtml(draft.body.content) : undefined,
    attachments: draft.attachments?.map(item => ({ filename: item.name, contentType: item.mimeType, content: Buffer.from(item.data) })),
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

export async function mime(draft: Draft, extra: { inReplyTo?: string; references?: string[]; inserted?: boolean } = {}) {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" });
  const result = await transport.sendMail({
    ...mimeOptions(draft), messageId: `<${crypto.randomUUID()}@mailcp.invalid>`,
    inReplyTo: extra.inReplyTo, references: extra.references,
    ...(extra.inserted ? { headers: { "X-Email-MCP-Origin": "ai" } } : {}),
  });
  if (!Buffer.isBuffer(result.message)) throw new Error("Nodemailer did not return a buffered MIME message.");
  const bytes = result.message;
  checkSize(bytes.length, maxMime);
  return bytes;
}

export function recipientCheck(draft: Pick<Draft, "to" | "cc" | "bcc">) {
  if ((draft.to?.length ?? 0) + (draft.cc?.length ?? 0) + (draft.bcc?.length ?? 0) === 0) {
    invalid("At least one recipient is required for sending.");
  }
}

export function relatedDraft(source: Message, draft: Draft, reply: boolean, all: boolean, ownAddress: string): Draft {
  const replyTo = source.reply_to?.length ? source.reply_to : source.from ? [source.from] : [];
  const own = ownAddress.toLowerCase();
  const seen = new Set([own]);
  const distinct = (values: Address[]) => values.filter(item => {
    const email = item.address.toLowerCase();
    if (seen.has(email)) return false;
    seen.add(email);
    return true;
  });
  const prefix = reply ? "Re" : "Fwd";
  const subject = new RegExp(`^${prefix}:`, "i").test(source.subject) ? source.subject : `${prefix}: ${source.subject}`;
  return {
    ...draft, subject: draft.subject ?? subject,
    to: draft.to ?? (reply ? distinct(all ? [...replyTo, ...source.to] : replyTo) : undefined),
    cc: draft.cc ?? (reply && all ? distinct(source.cc) : undefined),
  };
}

export function quoteMessage(draft: Draft, source: Message, reply: boolean): Draft {
  if (!draft.body || !source.body?.content) return draft;
  const text = source.body.type === "text" ? source.body.content : presentBody(undefined, source.body.content, "text").content;
  const original = text.slice(0, 12_000) + (text.length > 12_000 ? "\n[Original text truncated]" : "");
  const subject = source.subject.replace(/[\r\n]/g, " ").slice(0, 998);
  const sender = source.from?.address ?? "Unknown sender";
  const stamp = source.sent_at ?? source.received_at;
  const heading = reply ? `On ${[stamp, sender].filter(Boolean).join(" · ")} wrote:`
    : `Forwarded message\nFrom: ${sender}\nSubject: ${subject}${stamp ? `\nDate: ${stamp}` : ""}`;
  if (draft.body.type === "text") {
    return { ...draft, body: { type: "text", content: `${draft.body.content}\n\n${heading}\n${original.split(/\r?\n/).map(line => `> ${line}`).join("\n")}` } };
  }
  const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return { ...draft, body: { type: "html", content: `${draft.body.content}<p>${escape(heading).replaceAll("\n", "<br>")}</p><blockquote><pre>${escape(original)}</pre></blockquote>` } };
}

export async function readBytes(stream: ReadableStream<Uint8Array> | null, max: number) {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let count = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, count);
      count += value.byteLength;
      checkSize(count, max);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
