import { createHash } from "node:crypto";
import nodemailer from "nodemailer";
import PostalMime, { addressParser, type Attachment, type Email } from "postal-mime";
import { compile } from "html-to-text";
import sanitize from "sanitize-html";
import type { Binary, Draft, FileIdentity } from "../domain/provider.ts";
import type { Address, Message, MessageBody } from "../domain/model.ts";
import { MailcpError, invalid, unsupported } from "../domain/errors.ts";
import { assemble, contentField, envelope, partEnvelope, replaceHeaders, smtpCopy, wireParts } from "./mime-headers.ts";
import { cut, hasVisibleText } from "../domain/text.ts";

export const maxBinary = 10 * 1024 * 1024;
export const maxMime = 16 * 1024 * 1024;
export const aiFrom: Address = { name: "AI Assistant", address: "assistant@ai.invalid" };
const originHeader = "X-Email-MCP-Origin";

export function fileMetadata(file: Binary) {
  const name = cut(file.name.replace(/[\u0000-\u001f\u007f]/g, ""), 250).content || "attachment";
  const mimeType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(file.mimeType) ? file.mimeType : "application/octet-stream";
  return { name, mimeType };
}

export function fileIdentity(file: Binary, keepData = false): FileIdentity {
  return { ...fileMetadata(file), size: file.data.byteLength, digest: createHash("sha256").update(file.data).digest("hex"),
    data: keepData ? file.data : undefined };
}
export const messageHeaders = ["Subject", "From", "Sender", "To", "Cc", "Bcc", "Reply-To", "Date", "Message-ID", "In-Reply-To", "References", originHeader];

const mailHtmlTags = ["p", "br", "div", "span", "strong", "em", "b", "i", "u", "s", "strike", "del", "code", "pre", "blockquote", "ul", "ol", "li",
  "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "td", "th", "caption", "colgroup", "col", "thead", "tbody", "tfoot",
  "hr", "small", "sub", "sup", "a"];
const hiddenHtmlTags = ["script", "style", "textarea", "option", "iframe", "object"];

export function checkSize(size: number | undefined | null, max: number) {
  if (size !== undefined && size !== null && size > max) {
    throw new MailcpError("PAYLOAD_TOO_LARGE", "The message or attachment exceeds the requested size limit.");
  }
}

const lineStyles = [/^(?:line-through|none|underline)$/i];
const textStyles = { "text-decoration": lineStyles, "text-decoration-line": lineStyles,
  "white-space": [/^(?:normal|pre|pre-wrap|pre-line|nowrap|break-spaces)$/i],
  "vertical-align": [/^(?:baseline|top|middle|bottom|sub|super)$/i] };
const listAttributes = { ol: ["start", "reversed", "type"], li: ["value"] };

function normalizeMailAttributes(tagName: string, attribs: Record<string, string>) {
  // sanitize-html looks up CSS property names case-sensitively. Values still
  // have to pass the same allowlist in the ordinary and inline-image paths.
  if (attribs.style) attribs.style = attribs.style.replace(/(?:^|;)\s*(?:text-decoration(?:-line)?|vertical-align|white-space)\s*:/gi,
    name => name.toLowerCase());
  return { tagName, attribs };
}

function safeHtmlView(html: string, retainedImages = false, links?: string[]) {
  let visible = false;
  const cleaned = sanitize(html, {
    allowedTags: mailHtmlTags,
    allowedAttributes: { ...listAttributes, "*": ["style"], a: ["href"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan"] },
    allowedStyles: { "*": textStyles },
    allowedSchemes: links ? ["http", "https", "mailto"] : ["https", "mailto"], allowProtocolRelative: Boolean(links),
    transformTags: { "*": normalizeMailAttributes, img: (tagName, { alt, src }) => {
      // Describe images only after delivery filtering. Never expose or load the URL.
      const fallback = retainedImages && src?.trim() && !hasVisibleText(alt ?? "");
      return { tagName, attribs: {}, text: fallback ? (/^cid:/i.test(src.trim()) ? "[inline image]" : "[image]") : alt };
    } },
    nonTextTags: hiddenHtmlTags,
    exclusiveFilter(frame) {
      if (!links || frame.tag !== "a") return false;
      if (frame.attribs.href) links.push(frame.attribs.href);
      return "excludeTag";
    },
    // Count only actual text and image descriptions, before the converter
    // adds list numbers, quote prefixes or other formatting.
    textFilter(text) {
      visible ||= hasVisibleText(text);
      return text;
    },
  });
  return { cleaned, visible };
}

export function cleanHtml(html: string) {
  return safeHtmlView(html).cleaned;
}

function mimeContentId(value?: string) {
  const id = value?.trim().replace(/^<([^<>]+)>$/, "$1");
  return id && /^[\x21-\x7e]+$/.test(id) && !/[<>"\\]/.test(id) ? id : undefined;
}

type InlineFile = { contentId?: string };
function cleanInlineHtml(html: string, files?: readonly InlineFile[], used?: Set<string>) {
  const ids = new Set(files?.map(file => mimeContentId(file.contentId)).filter(id => id !== undefined));
  const color = /^(?:#[0-9a-f]{3,8}|[a-z]+|rgba?\([\d., %]+\))$/i;
  const length = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|pt|em|rem|%)?$/i;
  return sanitize(html, {
    allowedTags: [...mailHtmlTags, "img"],
    transformTags: { "*": normalizeMailAttributes },
    allowedAttributes: { ...listAttributes, "*": ["style", "dir"], a: ["href", "title"], img: ["src", "alt", "width", "height"],
      table: ["border", "cellpadding", "cellspacing", "width"], col: ["span", "width"], td: ["colspan", "rowspan", "width"], th: ["colspan", "rowspan"] },
    allowedStyles: { "*": { color: [color], "background-color": [color], "font-size": [length], "line-height": [length],
      "font-family": [/^[\p{L}\p{N} ,"'-]+$/u], "font-weight": [/^(?:normal|bold|[1-9]00)$/i], "font-style": [/^(?:normal|italic|oblique)$/i],
      "text-align": [/^(?:left|right|center|justify|start|end)$/i], ...textStyles } },
    allowedSchemes: ["https", "mailto"], allowedSchemesByTag: { img: ["cid"] }, allowProtocolRelative: false,
    nonTextTags: hiddenHtmlTags,
    exclusiveFilter(frame) {
      if (frame.tag !== "img") return false;
      const reference = /^cid:(.+)$/i.exec(frame.attribs.src ?? "")?.[1];
      if (!reference) return true;
      let id = reference;
      try { if (!ids.has(id)) id = decodeURIComponent(id); }
      catch { return true; }
      if (!ids.has(id)) return true;
      used?.add(id);
      return false;
    },
  });
}

function deliveryHtml(html: string, files?: readonly InlineFile[], used?: Set<string>) {
  return files?.some(file => file.contentId) ? cleanInlineHtml(html, files, used) : cleanHtml(html);
}

// Formatting belongs to the browser. Plain text is a fallback for quoting,
// text-only clients and local substring checks.
const htmlAsText = compile({ wordwrap: false, selectors: [
  ...["h1", "h2", "h3", "h4", "h5", "h6"].map(selector => ({ selector, options: { uppercase: false } })),
  ...["td", "th"].map(selector => ({ selector, format: "block" })),
] });

function reviewHtml(html: string, retainedImages = false) {
  const { cleaned, visible } = safeHtmlView(html, retainedImages);
  return visible ? htmlAsText(cleaned) : "";
}

export function approvalHtml(html: string) {
  // No navigation, remote assets or active content in the isolated preview.
  const links: string[] = [];
  const { cleaned, visible } = safeHtmlView(html, true, links);
  return links.map(link => "<p>↗ " + escapeHtml(link) + "</p>").join("") + (visible ? cleaned : "");
}

export function reviewBody(body: MessageBody, { retainedImages = false } = {}) {
  return body.type === "html" ? reviewHtml(body.content, retainedImages) : body.content;
}

// Forwarded HTML only retains images backed by an inline attachment.
// Apply that filter before turning image descriptions into quoted text.
export function reviewForwardHtml(html: string, files: readonly InlineFile[]): MessageBody {
  return { type: "text", content: reviewHtml(cleanInlineHtml(html, files), true) };
}

export function presentBody(text: string | undefined, html: string | undefined, format: "text" | "html"): MessageBody {
  if (html === undefined || (format !== "html" && text && hasVisibleText(text))) return { type: "text", content: text ?? "" };
  const { cleaned, visible } = safeHtmlView(html);
  if (format !== "html") {
    return { type: "text", content: visible ? htmlAsText(cleaned) : "" };
  }
  if (text && hasVisibleText(text) && !visible) return { type: "text", content: text };
  return { type: "html", content: cleaned };
}

export function parseAddresses(value?: string): Address[] {
  return addressParser(value ?? "", { flatten: true }).flatMap(item => item.address
    ? [{ address: item.address, name: item.name || undefined }]
    : []);
}

const sources = new WeakMap<Email, { bytes: Buffer; root?: MimePart }>();
const binaryEntities = new WeakMap<Attachment, Buffer>();
type ParsedMail = Email & { calendarAlternatives?: Set<Attachment> };

// Preserve the original MIME indices even when an invitation and a file have the same name.
export function mapMimeFiles<T>(mail: ParsedMail, map: (file: Attachment, index: number) => T) {
  return mail.attachments.flatMap((file, index) => mail.calendarAlternatives?.has(file) ? [] : [map(file, index)]);
}

function inlineId(file: Attachment) {
  return file.related || file.disposition === "inline" ? file.contentId : undefined;
}

function retainedHtml(mail: ParsedMail, html: string, used?: Set<string>) {
  return deliveryHtml(html, mapMimeFiles(mail, file => ({ contentId: inlineId(file) })), used);
}

// Only bind the approved HTML and the parts it actually references. Changes
// to an unrelated attachment or an omitted subject can still be preserved.
function editImageSnapshot(mail: ParsedMail, html: string) {
  const used = new Set<string>();
  const outgoing = retainedHtml(mail, html, used);
  const hash = createHash("sha256").update(JSON.stringify(outgoing));
  for (const file of mail.attachments) {
    const id = mimeContentId(inlineId(file));
    if (!id || !used.has(id) || mail.calendarAlternatives?.has(file)) continue;
    const { data, mimeType } = mimePartContent(file);
    hash.update(JSON.stringify([id, mimeType, data.length])).update(data);
  }
  return { outgoing, revision: hash.digest("hex") };
}

export function reviewEditImages(mail: ParsedMail, html: string) {
  const { outgoing, revision } = editImageSnapshot(mail, html);
  return { text: reviewHtml(outgoing, true), html: approvalHtml(outgoing), revision };
}

export function draftBodyReview(mail: ParsedMail, { override, raw = false }: { override?: MessageBody; raw?: boolean } = {}) {
  if (override?.type === "text") return { body: override };
  const text = override ? undefined : mail.text;
  const html = override?.content ?? mail.html;
  const outgoing = html === undefined ? undefined : raw ? html : retainedHtml(mail, html);
  return {
    body: { type: "text" as const, content: text ?? (outgoing === undefined ? "" : reviewHtml(outgoing, true)) },
    htmlMarkup: outgoing === undefined ? undefined : approvalHtml(outgoing),
  };
}

export function draftCalendarText(mail: ParsedMail) {
  if (!mail.calendarAlternatives?.size) return;
  let text = "";
  for (const file of mail.calendarAlternatives) {
    const method = calendarMethod(file);
    const bytes = file.content instanceof Uint8Array ? file.content : new Uint8Array(file.content as ArrayBuffer);
    text += (text ? "\n\n" : "") + file.mimeType + method + "\n" + new TextDecoder().decode(bytes.subarray(0, 4096));
    if (text.length > 1000) return cut(text, 1000).content + "…";
  }
  return text.trimEnd();
}

// PostalMime 4.2 flattens calendars into attachments in tree order. Only the
// parser's MIME tree distinguishes a body alternative from a sibling .ics file
// with no Content-Disposition. Do not guess if nested messages added more parts.
interface MimePart {
  contentType: { parsed: { value: string; params: { boundary?: string } } };
  contentDisposition: { parsed: { value: string } };
  contentTransferEncoding?: { encoding: string };
  content?: ArrayBuffer;
  childNodes: MimePart[];
}

// PostalMime's line reader may supply a final LF or group payload CRs
// with a delimiter. For binary attachments use the wire body throughout.
// Match by the parser's content object, never by filename or position.
function preserveBinaryParts(part: MimePart, bytes: Buffer, files: Map<Attachment["content"], Attachment>, child = false) {
  const content = part.content;
  const file = content && files.get(content);
  if (file && part.contentTransferEncoding?.encoding === "binary") {
    const { body } = child ? partEnvelope(bytes) : envelope(bytes);
    if (!body.equals(Buffer.from(content))) file.content = Uint8Array.from(body).buffer;
    binaryEntities.set(file, bytes);
    return;
  }
  const boundary = part.contentType.parsed.params.boundary;
  if (!part.childNodes.length || !boundary) return;
  const parts = wireParts(bytes, boundary, part.childNodes.length);
  parts?.forEach((raw, i) => preserveBinaryParts(part.childNodes[i], raw, files, true));
}

export async function parseMime(bytes: Uint8Array): Promise<ParsedMail> {
  checkSize(bytes.byteLength, maxMime);
  const parser = new PostalMime({ maxNestingDepth: 20, maxHeadersSize: 256_000 });
  const mail: ParsedMail = await parser.parse(bytes);
  const root = (parser as PostalMime & { root?: MimePart }).root;
  const raw = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  sources.set(mail, { bytes: raw, root });
  const calendars = mail.attachments.filter(file => file.mimeType === "text/calendar");
  if (!root) return mail;
  let binary = false;
  const alternatives: boolean[] = [];
  function visit(part: MimePart, body: boolean) {
    if (part.contentTransferEncoding?.encoding === "binary") binary = true;
    const type = part.contentType.parsed.value;
    if (type === "text/calendar" && part.content) alternatives.push(body);
    // PostalMime omits empty strings. Remember the empty alternative's type across edits.
    if (part.content?.byteLength === 0 && part.contentDisposition.parsed.value !== "attachment") {
      if (type === "text/html") mail.html ??= "";
      if (type === "text/plain") mail.text ??= "";
    }
    for (const child of part.childNodes) visit(child, type === "multipart/alternative");
  }
  visit(root, true);
  if (binary && mail.attachments.length) {
    preserveBinaryParts(root, raw, new Map(mail.attachments.map(file => [file.content, file])));
  }
  if (calendars.length && alternatives.length === calendars.length) {
    mail.calendarAlternatives = new Set(calendars.filter((file, i) => alternatives[i] && file.disposition !== "attachment"));
  }
  return mail;
}

export function mimeAddresses(original: Pick<Email, "headers">, name: string) {
  return parseAddresses(original.headers.filter(header => header.key === name).map(header => header.value).join(", "));
}

export function replyAddresses(original: Email) {
  return original.replyTo?.flatMap(entry => entry.group ?? [entry]);
}

export function mimeFrom(original: Email, fallback?: Address) {
  return mimeAddresses(original, "from")[0] ?? fallback;
}

// An IMAP envelope or Gmail metadata response may omit names or recipients.
// Prefer the message itself whenever the corresponding header is present.
export function mimeFields(current: Message, original: Email) {
  return {
    subject: original.subject ?? current.subject,
    from: mimeFrom(original, current.from),
    to: original.to ? mimeAddresses(original, "to") : current.to,
    cc: original.cc ? mimeAddresses(original, "cc") : current.cc,
    bcc: original.bcc ? mimeAddresses(original, "bcc") : current.bcc,
    in_reply_to: original.inReplyTo ?? current.in_reply_to,
  };
}

function calendarMethod(file: Attachment) {
  return file.method && /^[A-Z0-9-]+$/.test(file.method) ? `; method=${file.method}` : "";
}

function mimePartContent(file: Attachment) {
  const data = Buffer.from(file.content as ArrayBuffer);
  if (file.mimeType !== "text/calendar" && file.mimeType !== "application/ics") return { mimeType: file.mimeType, data };
  // PostalMime decodes calendar payloads to UTF-8 with LF endings.
  return { mimeType: `${file.mimeType}; charset=utf-8${calendarMethod(file)}`, data: Buffer.from(data.toString().replace(/\r?\n/g, "\r\n")) };
}

export function editedDraft(current: Pick<Message, "subject" | "from" | "to" | "cc" | "bcc">, original: ParsedMail, changes: Draft): Draft {
  const { subject, from, to, cc, bcc } = current;
  const calendars = original.calendarAlternatives;
  return {
    subject, from, to, cc, bcc,
    replyTo: replyAddresses(original),
    ...changes,
    body: changes.body ?? (original.html !== undefined ? { type: "html", content: original.html } : { type: "text", content: original.text ?? "" }),
    textAlternative: !changes.body && original.html !== undefined ? original.text : undefined,
    calendarAlternatives: calendars && Array.from(calendars, file => ({
      ...mimePartContent(file), name: file.filename ?? undefined, inline: file.disposition === "inline",
    })),
    attachments: changes.attachments ?? mapMimeFiles(original, file => {
      const part = binaryEntities.get(file);
      // A single-part message becomes a child. Keep its content headers only.
      const rawPart = part && part === sources.get(original)?.bytes ? contentEntity(envelope(part)) : part;
      return { name: file.filename || "attachment", ...mimePartContent(file), contentId: inlineId(file), rawPart };
    }),
  };
}

export function mimeOptions(draft: Draft) {
  const html = draft.body?.type === "html" ? draft.body.content : undefined;
  // Nodemailer skips empty strings. A zero-length buffer keeps the body part
  // and its multipart/alternative parent even when the sanitized HTML is empty.
  const bodyPart = (value?: string) => value === "" ? Buffer.alloc(0) : value;
  return {
    from: draft.from?.name ? { name: draft.from.name, address: draft.from.address } : draft.from?.address,
    replyTo: draft.replyTo?.map(item => ({ ...item, name: item.name ?? "" })),
    to: draft.to?.map(item => ({ ...item, name: item.name ?? "" })),
    cc: draft.cc?.map(item => ({ ...item, name: item.name ?? "" })),
    bcc: draft.bcc?.map(item => ({ ...item, name: item.name ?? "" })),
    subject: draft.subject,
    text: bodyPart(draft.body?.type === "text" ? draft.body.content : draft.textAlternative),
    html: html === undefined ? undefined : bodyPart(deliveryHtml(html, draft.attachments)),
    // Nodemailer's icalEvent option also generates a second .ics attachment.
    alternatives: draft.calendarAlternatives?.map(item => ({
      contentType: item.mimeType, content: Buffer.from(item.data), filename: item.name,
      // Without an explicit disposition Nodemailer marks every named part as an attachment.
      headers: item.inline || item.name ? { "Content-Disposition": "inline" } : undefined,
    })),
    attachments: draft.attachments?.map(item => {
      const cid = mimeContentId(item.contentId);
      return { filename: item.name, contentType: item.mimeType, content: Buffer.from(item.data), raw: item.rawPart, cid,
        contentDisposition: cid ? "inline" : undefined };
    }),
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

interface MimeOptions {
  inReplyTo?: string; references?: string[]; inserted?: boolean; forward?: { message: Message; originalHtml?: string };
  date?: Date; sent?: { messageId: string; date: Date; baseBoundary: string };
}

export async function mime(draft: Draft, extra: MimeOptions = {}) {
  if (!draft.raw) return renderMime(draft, extra);
  if (extra.sent) return smtpCopy(draft.raw, extra.sent.messageId, extra.sent.date);
  if (!extra.inserted) return draft.raw;
  const stamp = await renderMime({}, { inserted: true });
  return replaceHeaders(draft.raw, stamp, new Set(["message-id", originHeader.toLowerCase()]));
}

function contentEntity({ fields, body, eol }: ReturnType<typeof envelope>) {
  const headers = fields.filter(({ key }) => key.startsWith("content-"));
  if (!headers.some(field => field.key === "content-type")) headers.push({ key: "content-type", line: "Content-Type: text/plain" });
  return assemble(headers, body, eol);
}

// Promote a lone child to a complete body, or keep its bytes opaque when
// wrapping it with new siblings.
async function withSiblingFiles(part: Buffer, files: NonNullable<Draft["attachments"]>) {
  if (!files.length) return contentEntity(partEnvelope(part));
  // A transport-wide newline transform also rewrites binary bytes in raw parts.
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const result = await transport.sendMail({ ...mimeOptions({ attachments: files }),
    alternatives: [{ raw: part, contentType: "application/octet-stream" }] });
  return result.message as Buffer;
}

export async function attachMimeFiles(bytes: Buffer, files: NonNullable<Draft["attachments"]>) {
  if (!files.length) return bytes;
  const original = envelope(bytes);
  const wrapped = envelope(await withSiblingFiles(contentEntity(original), files));
  const final = assemble([...original.fields.filter(({ key }) => !contentField(key)),
    ...wrapped.fields.filter(({ key }) => contentField(key))], wrapped.body);
  checkSize(final.length, maxMime);
  return final;
}

function originalEntities(mail: ParsedMail, bytes: Buffer, root?: MimePart) {
  if (!root) return;
  const files = mapMimeFiles(mail, file => file);
  const fallback = files.length ? undefined : { primary: bytes, files: [] };
  const { value, params } = root.contentType.parsed;
  if (!["multipart/mixed", "multipart/related"].includes(value) || !params.boundary ||
      root.childNodes.length !== files.length + 1 || root.childNodes[0].contentDisposition.parsed.value === "attachment" ||
      !["text/plain", "text/html", "multipart/alternative", "multipart/related"].includes(root.childNodes[0].contentType.parsed.value) ||
      files.some((file, i) => root.childNodes[i + 1].contentType.parsed.value !== file.mimeType)) return fallback;
  const parts = wireParts(bytes, params.boundary, root.childNodes.length);
  return parts ? { primary: parts[0], files: parts.slice(1) } : fallback;
}

export async function storedEditMime(current: Message, original: ParsedMail, changes: Draft, kind: "draft" | "received" | "delivery", expectedEditRevision?: string) {
  if (expectedEditRevision && (changes.body?.type !== "html" || changes.attachments !== undefined ||
      editImageSnapshot(original, changes.body.content).revision !== expectedEditRevision)) {
    throw new MailcpError("CONFLICT", "The approved inline images changed. Request a new preview.");
  }
  const received = kind === "received";
  if (changes.raw) return mime(changes, { inserted: received });
  const source = sources.get(original);
  const rebuild = changes.body !== undefined || changes.attachments !== undefined;
  const entities = source && rebuild && originalEntities(original, source.bytes, source.root);
  // Keep the body entity intact on a files-only edit unless inline references
  // require filtering. A body-only edit can reuse untouched attachment entities.
  const primary = entities && !changes.body && !original.attachments.some(inlineId) ? entities.primary : undefined;
  const fields = mimeFields(current, original);
  const draft = primary ? { ...changes, attachments: undefined } : rebuild || !source ? editedDraft(fields, original, changes) : changes;
  if (entities && changes.body && !changes.attachments) {
    draft.attachments?.forEach((file, i) => { file.rawPart = entities.files[i]; });
  }
  const sentAt = Date.parse(current.sent_at ?? original.date ?? "");
  let generated = await renderMime(draft, {
    inserted: received, date: received && Number.isFinite(sentAt) ? new Date(sentAt) : undefined,
    inReplyTo: fields.in_reply_to, references: original.references?.split(/\s+/) ?? current.references,
  });
  if (!source) return generated;
  if (primary) {
    const files = changes.attachments ?? [];
    const entity = primary === source.bytes ? await attachMimeFiles(primary, files) : await withSiblingFiles(primary, files);
    generated = replaceHeaders(generated, entity, new Set(), true);
  }
  const keys = new Set(["from", "to", "cc", "bcc", "subject"].filter(key => changes[key as keyof Draft] !== undefined));
  if (changes.from) keys.add("sender");
  if (kind === "delivery") {
    for (const { key } of original.headers) if (key.startsWith("resent-")) keys.add(key);
  }
  if (received) {
    keys.add(originHeader.toLowerCase());
    keys.add("message-id");
    if (!original.date) keys.add("date");
  }
  const result = replaceHeaders(source.bytes, generated, keys, rebuild);
  checkSize(result.length, maxMime);
  return result;
}

async function renderMime(draft: Draft, extra: MimeOptions) {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true,
    newline: draft.attachments?.some(file => file.rawPart) ? undefined : "windows" });
  const forward = extra.forward;
  let outgoing = draft;
  if (forward) {
    const body = draft.body ?? { type: "text", content: "" } as const;
    const note = forward.originalHtml === undefined || body.type === "text" ? body : { type: "text" as const, content: reviewBody(body) };
    outgoing = quoteMessage({ ...draft, body: note }, forward.message, false, Infinity);
  }
  const options = mimeOptions(outgoing);
  if (forward?.originalHtml !== undefined) {
    const note = draft.body?.type === "html" ? cleanHtml(draft.body.content)
      : draft.body?.content ? textParagraph(draft.body.content) : "";
    if (hasQuoteBody(forward.message)) {
      const heading = textParagraph(quoteHeading(forward.message, false));
      options.html = `${note}${heading}<blockquote>${cleanInlineHtml(forward.originalHtml, draft.attachments)}</blockquote>`;
    } else options.html = note || Buffer.alloc(0);
  }
  const result = await transport.sendMail({
    ...options, ...(extra.sent ?? { messageId: `<${crypto.randomUUID()}@mailcp.invalid>`, date: extra.date }),
    inReplyTo: extra.inReplyTo, references: extra.references,
    ...(extra.inserted ? { headers: { [originHeader]: "ai" } } : {}),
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

// Keep the reviewed text's indentation in the HTML alternative. Explicit
// breaks also retain line boundaries in clients that discard inline styles.
function textParagraph(value: string) {
  return `<p style="white-space:pre-wrap">${escapeHtml(value).replace(/\r\n?|\n/g, "<br>")}</p>`;
}

function quoteHeading(source: Message, reply: boolean) {
  const subject = cut(source.subject.replace(/[\r\n]/g, " "), 998).content;
  const sender = source.from?.address ?? "Unknown sender";
  const stamp = source.sent_at ?? source.received_at;
  return reply ? `On ${[stamp, sender].filter(Boolean).join(" · ")} wrote:`
    : `Forwarded message\nFrom: ${sender}\nSubject: ${subject}${stamp ? `\nDate: ${stamp}` : ""}`;
}

// Use the same reviewed body for the approval, plain text and HTML heading.
function hasQuoteBody(source: Message): source is Message & { body: MessageBody } {
  return !!source.body && hasVisibleText(source.body.content);
}

export function quoteMessage(draft: Draft, source: Message, reply: boolean, maximum = 12_000): Draft {
  if (!draft.body || !hasQuoteBody(source)) return draft;
  const text = source.body.type === "text" ? source.body.content : presentBody(undefined, source.body.content, "text").content;
  const original = text.length > maximum ? cut(text, maximum).content + "\n[Original text truncated]" : text;
  const heading = quoteHeading(source, reply);
  if (draft.body.type === "text") {
    return { ...draft, body: { type: "text", content: `${draft.body.content}\n\n${heading}\n${original.split(/\r?\n/).map(line => `> ${line}`).join("\n")}` } };
  }
  return { ...draft, body: { type: "html", content: `${draft.body.content}${textParagraph(heading)}<blockquote><pre>${escapeHtml(original)}</pre></blockquote>` } };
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
