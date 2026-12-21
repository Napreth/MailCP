import nodemailer from "nodemailer";
import PostalMime, { addressParser } from "postal-mime";
import { convert } from "html-to-text";
import sanitize from "sanitize-html";
import type { Draft } from "../domain/provider.ts";
import type { Address, Message, MessageBody } from "../domain/model.ts";
import { MailcpError, invalid, unsupported } from "../domain/errors.ts";
import { cut } from "../domain/text.ts";

export const maxBinary = 10 * 1024 * 1024;
export const maxMime = 16 * 1024 * 1024;
export const aiFrom: Address = { name: "AI Assistant", address: "assistant@ai.invalid" };

const mailHtmlTags = ["p", "br", "div", "span", "strong", "em", "b", "i", "u", "s", "strike", "del", "code", "pre", "blockquote", "ul", "ol", "li",
  "h1", "h2", "h3", "table", "tr", "td", "th", "a"];
const hiddenHtmlTags = ["script", "style", "textarea", "option", "iframe", "object"];

export function checkSize(size: number | undefined | null, max: number) {
  if (size !== undefined && size !== null && size > max) {
    throw new MailcpError("PAYLOAD_TOO_LARGE", "The message or attachment exceeds the requested size limit.");
  }
}

export function cleanHtml(html: string) {
  return sanitize(html, {
    allowedTags: mailHtmlTags,
    allowedAttributes: { a: ["href"], span: ["style"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan"] },
    allowedStyles: { span: { "text-decoration": [/^line-through$/i], "text-decoration-line": [/^line-through$/i] } },
    allowedSchemes: ["https", "mailto"], allowProtocolRelative: false,
    transformTags: { img: (tagName, { alt }) => ({ tagName, attribs: {}, text: alt }) },
    nonTextTags: hiddenHtmlTags,
  });
}

function mimeContentId(value?: string) {
  const id = value?.trim().replace(/^<([^<>]+)>$/, "$1");
  return id && /^[\x21-\x7e]+$/.test(id) && !/[<>"\\]/.test(id) ? id : undefined;
}

function cleanInlineHtml(html: string, files: Draft["attachments"]) {
  const ids = new Set(files?.map(file => mimeContentId(file.contentId)).filter(id => id !== undefined));
  const color = /^(?:#[0-9a-f]{3,8}|[a-z]+|rgba?\([\d., %]+\))$/i;
  const length = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|pt|em|rem|%)?$/i;
  return sanitize(html, {
    allowedTags: [...mailHtmlTags, "h4", "h5", "h6", "caption", "colgroup", "col", "thead", "tbody", "tfoot", "hr", "small", "sub", "sup", "img"],
    allowedAttributes: { "*": ["style", "dir"], a: ["href", "title"], img: ["src", "alt", "width", "height"],
      table: ["border", "cellpadding", "cellspacing", "width"], col: ["span", "width"], td: ["colspan", "rowspan", "width"], th: ["colspan", "rowspan"] },
    allowedStyles: { "*": { color: [color], "background-color": [color], "font-size": [length], "line-height": [length],
      "font-family": [/^[\p{L}\p{N} ,"'-]+$/u], "font-weight": [/^(?:normal|bold|[1-9]00)$/i], "font-style": [/^(?:normal|italic|oblique)$/i],
      "text-align": [/^(?:left|right|center|justify|start|end)$/i], "text-decoration": [/^(?:none|underline|line-through)$/i],
      "white-space": [/^(?:normal|pre|pre-wrap|pre-line|nowrap)$/i], "vertical-align": [/^(?:baseline|top|middle|bottom|sub|super)$/i] } },
    allowedSchemes: ["https", "mailto"], allowedSchemesByTag: { img: ["cid"] }, allowProtocolRelative: false,
    nonTextTags: hiddenHtmlTags,
    exclusiveFilter(frame) {
      if (frame.tag !== "img") return false;
      const reference = /^cid:(.+)$/i.exec(frame.attribs.src ?? "")?.[1];
      if (reference && ids.has(reference)) return false;
      try { return !reference || !ids.has(decodeURIComponent(reference)); }
      catch { return true; }
    },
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

export function replyAddresses(original: Awaited<ReturnType<typeof parseMime>>) {
  return original.replyTo?.flatMap(entry => entry.group ?? [entry]);
}

export function editedDraft(current: Message, original: Awaited<ReturnType<typeof parseMime>>, changes: Draft): Draft {
  const { subject, from, to, cc, bcc } = current;
  return {
    subject, from, to, cc, bcc,
    replyTo: replyAddresses(original),
    ...changes,
    body: changes.body ?? (original.html ? { type: "html", content: original.html } : { type: "text", content: original.text ?? "" }),
    attachments: changes.attachments ?? original.attachments.map(file => ({
      name: file.filename || "attachment", mimeType: file.mimeType, data: new Uint8Array(file.content as ArrayBuffer),
      contentId: file.related || file.disposition === "inline" ? file.contentId : undefined,
    })),
  };
}

export function mimeOptions(draft: Draft) {
  const html = draft.body?.type === "html" ? draft.body.content : undefined;
  return {
    from: draft.from?.name ? { name: draft.from.name, address: draft.from.address } : draft.from?.address,
    replyTo: draft.replyTo?.map(item => ({ ...item, name: item.name ?? "" })),
    to: draft.to?.map(item => ({ ...item, name: item.name ?? "" })),
    cc: draft.cc?.map(item => ({ ...item, name: item.name ?? "" })),
    bcc: draft.bcc?.map(item => ({ ...item, name: item.name ?? "" })),
    subject: draft.subject,
    text: draft.body?.type === "text" ? draft.body.content : undefined,
    html: html === undefined ? undefined : draft.attachments?.some(file => file.contentId)
      ? cleanInlineHtml(html, draft.attachments) : cleanHtml(html),
    attachments: draft.attachments?.map(item => {
      const cid = mimeContentId(item.contentId);
      return { filename: item.name, contentType: item.mimeType, content: Buffer.from(item.data), cid, contentDisposition: cid ? "inline" : undefined };
    }),
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

export async function mime(draft: Draft, extra: {
  inReplyTo?: string; references?: string[]; inserted?: boolean; forward?: { message: Message; originalHtml?: string };
} = {}) {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" });
  const forward = extra.forward;
  let outgoing = draft;
  if (forward) {
    const body = draft.body ?? { type: "text", content: "" } as const;
    const note = forward.originalHtml === undefined || body.type === "text" ? body : presentBody(undefined, body.content, "text");
    outgoing = quoteMessage({ ...draft, body: note }, forward.message, false, Infinity);
  }
  const options = mimeOptions(outgoing);
  if (forward?.originalHtml) {
    const note = draft.body?.type === "html" ? cleanHtml(draft.body.content)
      : draft.body?.content ? `<p>${escapeHtml(draft.body.content).replace(/\r?\n/g, "<br>")}</p>` : "";
    const heading = escapeHtml(quoteHeading(forward.message, false)).replaceAll("\n", "<br>");
    options.html = `${note}<p>${heading}</p><blockquote>${cleanInlineHtml(forward.originalHtml, draft.attachments)}</blockquote>`;
  }
  const result = await transport.sendMail({
    ...options, messageId: `<${crypto.randomUUID()}@mailcp.invalid>`,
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

export function requireReplyHeader(source: Message) {
  if (!source.internet_message_id) unsupported("The source has no Internet Message-ID for threading.");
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

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function quoteHeading(source: Message, reply: boolean) {
  const subject = cut(source.subject.replace(/[\r\n]/g, " "), 998).content;
  const sender = source.from?.address ?? "Unknown sender";
  const stamp = source.sent_at ?? source.received_at;
  return reply ? `On ${[stamp, sender].filter(Boolean).join(" · ")} wrote:`
    : `Forwarded message\nFrom: ${sender}\nSubject: ${subject}${stamp ? `\nDate: ${stamp}` : ""}`;
}

export function quoteMessage(draft: Draft, source: Message, reply: boolean, maximum = 12_000): Draft {
  if (!draft.body || !source.body?.content) return draft;
  const text = source.body.type === "text" ? source.body.content : presentBody(undefined, source.body.content, "text").content;
  const original = text.length > maximum ? cut(text, maximum).content + "\n[Original text truncated]" : text;
  const heading = quoteHeading(source, reply);
  if (draft.body.type === "text") {
    return { ...draft, body: { type: "text", content: `${draft.body.content}\n\n${heading}\n${original.split(/\r?\n/).map(line => `> ${line}`).join("\n")}` } };
  }
  return { ...draft, body: { type: "html", content: `${draft.body.content}<p>${escapeHtml(heading).replaceAll("\n", "<br>")}</p><blockquote><pre>${escapeHtml(original)}</pre></blockquote>` } };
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
