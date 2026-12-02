import type { Attachment, Message } from "../domain/model.ts";
import { MailcpError } from "../domain/errors.ts";

export const responseBytes = 128 * 1024;
export function byteLength(value: unknown) { return new TextEncoder().encode(JSON.stringify(value)).byteLength; }

export function cut(value: string, length: number, offset = 0) {
  let end = Math.min(value.length, offset + length);
  if (end < value.length) {
    const next = value.charCodeAt(end);
    if (next >= 0xdc00 && next <= 0xdfff) end += end === offset + 1 ? 1 : -1;
  }
  return { content: value.slice(offset, end), offset: end, truncated: end < value.length };
}
export function shorten(value?: string, limit = 200) { return value === undefined ? undefined : cut(value, limit).content; }

function people<T extends { name?: string; address: string }>(items?: T[], maximum = 25) {
  return items?.slice(0, maximum).map(value => ({ ...value, name: shorten(value.name, 120), address: cut(value.address, 254).content }));
}

export function attachmentSummary(item: Attachment): Attachment {
  return { ...item, name: cut(item.name, 240).content, mime_type: cut(item.mime_type, 120).content, content_id: shorten(item.content_id, 200) };
}

export function messageSummary(value: Message, detailed = false) {
  return {
    ...value, body: undefined, subject: cut(value.subject, detailed ? 998 : 320).content,
    snippet: shorten(value.snippet), from: people(value.from ? [value.from] : [], 1)?.[0],
    to: people(value.to, detailed ? 25 : 5) ?? [], cc: people(value.cc, detailed ? 25 : 5) ?? [],
    bcc: detailed ? people(value.bcc) : undefined, reply_to: detailed ? people(value.reply_to) : undefined,
    folder_ids: value.folder_ids.slice(0, detailed ? 30 : 8),
    label_ids: value.label_ids?.slice(0, detailed ? 30 : 8), category_ids: value.category_ids?.slice(0, 12),
    internet_message_id: shorten(value.internet_message_id, 500), in_reply_to: shorten(value.in_reply_to, 500),
    references: detailed ? value.references?.slice(0, 10).map(item => cut(item, 500).content) : undefined,
    attachments: detailed ? value.attachments?.slice(0, 15).map(attachmentSummary) : undefined,
    headers: detailed && value.headers ? Object.fromEntries(Object.entries(value.headers).slice(0, 24)
      .map(([key, content]) => [cut(key, 80).content, cut(content, 500).content])) : undefined,
  };
}

export function requireBudget(value: unknown, max = responseBytes) {
  if (byteLength(value) > max) throw new MailcpError("PAYLOAD_TOO_LARGE", "Reduce the page size or requested output budget.");
}
