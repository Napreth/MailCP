import { senderAddress, type AccountRecord } from "../domain/account.ts";
import { invalid, MailcpError } from "../domain/errors.ts";
import { address, type Input } from "../domain/input.ts";
import type { Composed } from "../domain/provider.ts";
import { checkSize, draftBodyReview, draftCalendarText, mapMimeFiles, maxBinary, maxMime, mimeAddresses, parseMime } from "../providers/mime.ts";
import { fileDigest, loadUpload } from "../storage/resources.ts";
import type { Context } from "./context.ts";
import { envelope } from "../providers/mime-headers.ts";

type MimeInput = NonNullable<Input<"message_create">["items"][number]["mime"]>;
const decoded = new WeakMap<MimeInput, ReturnType<typeof decode>>();

export type UploadRows = Parameters<typeof loadUpload>[3];
export function mimePreview(rows: UploadRows) {
  return { rows, parsed: new Map<string, Awaited<ReturnType<typeof decode>>>(), bytes: 0 };
}

async function decode(input: MimeInput, ctx: Context, accountId: string, rows?: UploadRows) {
  const upload = "file_id" in input ? await loadUpload(ctx, accountId, input.file_id, rows) : undefined;
  const raw = "content" in input ? Buffer.from(input.content, input.encoding ?? "utf8") : upload!.data;
  checkSize(raw.length, maxMime);
  if ("content" in input && raw.toString(input.encoding ?? "utf8") !== input.content) invalid("Invalid MIME encoding.");
  envelope(raw);
  const mail = await parseMime(raw).catch(() => invalid("Invalid MIME message."));
  const addresses = (name: string) => mimeAddresses(mail, name);
  const from = addresses("from"), sender = addresses("sender");
  const draft: Composed = {
    raw, from: from[0], to: addresses("to"), cc: addresses("cc"), bcc: addresses("bcc"),
    replyTo: addresses("reply-to"), subject: mail.subject ?? "",
    body: mail.html !== undefined ? { type: "html", content: mail.html } : { type: "text", content: mail.text ?? "" },
  };
  return { draft, from, sender, mail, upload };
}

export async function mimeInput(ctx: Context, accountId: string, input: MimeInput, sending?: AccountRecord,
  preview?: ReturnType<typeof mimePreview>) {
  let result;
  if ("file_id" in input) {
    const key = accountId + "/" + input.file_id;
    result = preview?.parsed.get(key);
    if (!result) {
      result = await decode(input, ctx, accountId, preview?.rows);
      if (preview) {
        // Retain at most one upload budget per preview segment, never across dispatch.
        if (preview.bytes + result.draft.raw!.length > maxBinary) {
          preview.parsed.clear();
          preview.bytes = 0;
        }
        preview.parsed.set(key, result);
        preview.bytes += result.draft.raw!.length;
      }
    }
  } else {
    const parsed = decoded.get(input) ?? decode(input, ctx, accountId);
    decoded.set(input, parsed);
    result = await parsed;
  }
  if (sending) {
    const { draft, from, sender, mail } = result;
    const count = (name: string) => mail.headers.filter(header => header.key === name).length;
    if (from.length !== 1 || count("from") !== 1 || sender.length !== count("sender") || sender.length > 1 ||
        mail.headers.some(header => header.key.startsWith("resent-"))) {
      throw new MailcpError("PERMISSION_DENIED", "Sending requires a single authorized From and no alternate delivery headers.");
    }
    for (const author of [...from, ...sender]) senderAddress(sending, author);
    for (const key of ["to", "cc", "bcc"] as const) {
      const list = draft[key]!;
      if (count(key) > 1 || list.length > 50 || list.some(value => !address.safeParse(value).success) ||
          (count(key) && !list.length && mail.headers.some(header => header.key === key && header.value.trim() && !/^[^:]+:\s*;$/.test(header.value)))) {
        invalid("Use one valid MIME address list for each recipient header.");
      }
    }
  }
  return result;
}

function summarize(mail: Awaited<ReturnType<typeof parseMime>>) {
  return {
    ...draftBodyReview(mail, { raw: true }), calendar: draftCalendarText(mail),
    files: mapMimeFiles(mail, file => (file.filename || "attachment") + " · SHA-256 " + fileDigest(new Uint8Array(file.content as ArrayBuffer)).slice(0, 16)),
  };
}

const summaries = new WeakMap<object, ReturnType<typeof summarize>>();
export function mimeReview({ mail }: Awaited<ReturnType<typeof decode>>) {
  const review = summaries.get(mail) ?? summarize(mail);
  summaries.set(mail, review);
  return review;
}
