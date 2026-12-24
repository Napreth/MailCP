import { invalid } from "../domain/errors.ts";

// Complete messages always require headers and a header/body separator.
export function envelope(bytes: Buffer) {
  return splitHeaders(bytes, false);
}

// Only for a child isolated by wireParts. RFC 2046 §5.1.1 permits an
// empty header area and also permits omitting the entire body section.
export function partEnvelope(bytes: Buffer) {
  return splitHeaders(bytes, true);
}

function splitHeaders(bytes: Buffer, child: boolean) {
  if (child && (!bytes.length || bytes[0] === 10 || bytes[0] === 13 && bytes[1] === 10)) {
    const eol = bytes[0] === 10 ? "\n" : "\r\n";
    return { fields: [], body: bytes.subarray(eol.length), eol };
  }
  const end = bytes.indexOf("\r\n\r\n");
  const lf = bytes.indexOf("\n\n");
  const index = lf >= 0 && (end < 0 || lf < end) ? lf : end;
  if (child && index < 0) {
    // The last header may end at the boundary or have its own line break.
    const newline = bytes.at(-1) === 10;
    const eol = newline && bytes.at(-2) !== 13 ? "\n" : "\r\n";
    return { fields: headerFields(newline ? bytes.subarray(0, -eol.length) : bytes), body: Buffer.alloc(0), eol };
  }
  if (index < 0) invalid("Provide a complete MIME message with a header/body separator.");
  const eol = index === lf ? "\n" : "\r\n";
  return { fields: headerFields(bytes.subarray(0, index)), body: bytes.subarray(index + eol.length * 2), eol };
}

function headerFields(bytes: Buffer) {
  if (bytes.length > 256_000) invalid("MIME headers exceed the size limit.");
  // Latin-1 maps each header byte to one character. Never decode the body.
  return bytes.toString("latin1").split(/\r?\n(?![ \t])/).map(line => {
    const at = line.indexOf(":");
    if (at <= 0 || !/^[!-9;-~]+$/.test(line.slice(0, at)) || /\r(?!\n)|\0/.test(line)) invalid("Invalid MIME header.");
    return { key: line.slice(0, at).toLowerCase(), line };
  });
}

type Envelope = ReturnType<typeof envelope>;
export function assemble(fields: Envelope["fields"], body: Buffer, eol = "\r\n") {
  return Buffer.concat([Buffer.from(fields.map(field => field.line).join(eol) + eol + eol, "latin1"), body]);
}

export function contentField(key: string) {
  return key.startsWith("content-") || key === "mime-version";
}

// PostalMime identifies the entities but doesn't expose their wire offsets.
// Only slice one multipart when its delimiters agree with the parsed children.
export function wireParts(bytes: Buffer, boundary: string, count: number) {
  if (!/^[a-zA-Z0-9'()+_,./:=? -]{1,70}$/.test(boundary) || boundary.endsWith(" ")) return;
  const { body } = envelope(bytes);
  const marker = Buffer.from("--" + boundary);
  const parts: Buffer[] = [];
  let start = -1;
  let crlf = true;
  for (let at = body.indexOf(marker); at >= 0; at = body.indexOf(marker, at + marker.length)) {
    if (at && body[at - 1] !== 10) continue;
    let end = at + marker.length;
    const closing = body[end] === 45 && body[end + 1] === 45;
    if (closing) end += 2;
    // RFC 2046 §5.1.1 permits transport padding after either delimiter.
    while (body[end] === 32 || body[end] === 9) end++;
    if (body[end] === 13 && body[end + 1] === 10) end++;
    if (body[end] !== 10 && !(closing && end === body.length)) continue;
    if (start >= 0) {
      // The boundary owns one line break. On LF-only input a final CR
      // belongs to the preceding binary part, even immediately before LF.
      if (parts.length >= count) return;
      parts.push(body.subarray(start, at - (crlf && body[at - 2] === 13 ? 2 : 1)));
    }
    if (closing) return parts.length === count ? parts : undefined;
    crlf = body[end - 1] === 13;
    start = end + 1;
  }
}

// A changed message cannot carry forward proofs of delivery or authentication.
const transportField = /^(?:received|return-path|delivery-date|delivered-to|authentication-results|dkim-signature|arc-.*|received-spf)$/;

export function replaceHeaders(original: Buffer, generated: Buffer, keys: Set<string>, replaceBody = false) {
  const source = envelope(original);
  const fresh = envelope(generated);
  const changed = (key: string) => keys.has(key) || replaceBody && contentField(key);
  const fields = source.fields.filter(({ key }) => !changed(key) && !transportField.test(key));
  fields.push(...fresh.fields.filter(({ key }) => changed(key)));
  if (replaceBody && !fields.some(field => field.key === "mime-version")) {
    fields.push({ key: "mime-version", line: "MIME-Version: 1.0" });
  }
  return assemble(fields, replaceBody ? fresh.body : source.body, source.eol);
}

// Keep the same fresh ID in SMTP DATA and the Sent copy, even when a
// submitted template or an existing draft already has a Message-ID.
export function smtpCopy(bytes: Buffer, id: string, date: Date) {
  const { fields, body } = envelope(bytes);
  const headers = fields.filter(({ key }) => key !== "message-id" && key !== "date" && !transportField.test(key));
  headers.push({ key: "message-id", line: "Message-ID: " + id }, { key: "date", line: "Date: " + date.toUTCString() });
  return assemble(headers, body);
}

export function withoutBcc(bytes: Buffer) {
  const { fields, body, eol } = envelope(bytes);
  return assemble(fields.filter(field => field.key !== "bcc"), body, eol);
}
