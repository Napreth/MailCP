import type { Tool } from "../domain/input.ts";
import type { Attachment, Message } from "../domain/model.ts";
import { MailcpError } from "../domain/errors.ts";
import { cut, shorten } from "../domain/text.ts";

export const responseBytes = 128 * 1024;
// An approved read is nested in the job_get response.
export const approvedReadBytes = responseBytes - 2048;
export function byteLength(value: unknown) { return new TextEncoder().encode(JSON.stringify(value)).byteLength; }

const externalRead = new Set<Tool>([
  "job_get", "message_list", "message_search", "message_get", "folder_list", "folder_get", "tag_list", "attachment_list",
  "attachment_get",
]);

export function responseMetadata(tool: Tool, trace: string) {
  return { trace_id: trace, untrusted_external_content: externalRead.has(tool) || undefined };
}

export function sizedPage<T>(
  fields: object, items: T[], more: boolean, cursor: (last: T, count: number) => string, max = responseBytes,
) {
  // Count the visible items once, including the commas between them. The last page needs no cursor.
  const header = byteLength({ ...fields, items: [], has_more: false });
  const prefix = [0];
  for (const item of items) {
    const size = prefix[prefix.length - 1] + (prefix.length > 1 ? 1 : 0) + byteLength(item);
    if (header + size > max) break;
    prefix.push(size);
  }
  if (!more && prefix.length === items.length + 1 && header <= max) {
    return { items, has_more: false, next_cursor: undefined };
  }
  for (let count = prefix.length - 1; count > 0; count--) {
    const next_cursor = cursor(items[count - 1], count);
    if (byteLength({ ...fields, items: [], has_more: true, next_cursor }) + prefix[count] <= max) {
      return { items: items.slice(0, count), has_more: true, next_cursor };
    }
  }
  throw new MailcpError("PAYLOAD_TOO_LARGE", "The next item and page metadata exceed the response budget.");
}

// The caller has already counted the empty JSON string and all metadata.
export function bodySegment(value: string, length: number, offset: number, available: number) {
  const segment = cut(value, length, offset);
  if (!segment.content || byteLength(segment.content) - 2 <= available) return segment;
  let low = 0;
  let high = segment.content.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    const part = cut(value, middle, offset);
    if (byteLength(part.content) - 2 <= available) low = middle;
    else high = middle;
  }
  if (!low) throw new MailcpError("PAYLOAD_TOO_LARGE", "Request less metadata to leave room for the message body.");
  return cut(value, low, offset);
}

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
