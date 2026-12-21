import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { canonical } from "./canonical.ts";
import { MailcpError, invalid } from "./errors.ts";
import { maxCursorLength } from "./model.ts";

export const refKinds = ["message", "folder", "tag", "attachment", "thread"] as const;
export const cursorLifetime = 900_000;
export const cursorIndex = z.int().nonnegative();
const cursorEnvelope = z.strictObject({ until: cursorIndex, binding: z.string(), position: z.unknown() });

export function expiredCursor(): never {
  throw new MailcpError("CURSOR_EXPIRED", "Start again with the same query and a fresh cursor.");
}

export type RefKind = typeof refKinds[number];
export interface Ref<K extends RefKind = RefKind> {
  kind: K;
  account: string;
  parts: string[];
}

export function minimumKey(secret: string): Buffer {
  if (!/^[A-Za-z0-9_-]{43,}$/.test(secret ?? "")) throw new Error("A base64url secret of at least 32 bytes is required.");
  const key = Buffer.from(secret, "base64url");
  if (key.length < 32 || key.toString("base64url") !== secret) throw new Error("Invalid base64url key.");
  return key;
}

export class References {
  private readonly key: Buffer;
  private readonly submittedCursor?: { value: string; at: number };

  constructor(secret: string, submittedCursor?: { value: string; at: number }) {
    this.key = minimumKey(secret);
    this.submittedCursor = submittedCursor;
  }

  hash(purpose: string, value: unknown): string {
    return this.sign(purpose, canonical(value));
  }

  // Stream the rendered text directly so large bodies need no additional JSON copy.
  bodyRevision(id: string, subject: string, type: string, text: string): string {
    return createHmac("sha256", this.key).update("message-body\0")
      .update(JSON.stringify([id, subject, type])).update(text).digest("base64url");
  }

  id(account: string, kind: RefKind, ...parts: string[]): string {
    const payload = Buffer.from(JSON.stringify([account, kind, ...parts])).toString("base64url");
    return `r1.${payload}.${this.sign("ref", payload)}`;
  }

  parse<K extends RefKind>(value: string, kind: K): Ref<K> {
    if (value.length > 8192) invalid("Invalid object reference.");
    const [version, payload, signature, trailing] = value.split(".");
    if (version !== "r1" || trailing !== undefined || !payload || !this.valid("ref", payload, signature)) {
      invalid("Invalid object reference.");
    }
    const data: unknown = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!Array.isArray(data) || data.length < 3 || data[1] !== kind || data.some(part => typeof part !== "string")) {
      invalid("Unexpected object reference type.");
    }
    return { account: data[0], kind, parts: data.slice(2) };
  }

  cursor(context: unknown, position: unknown, ttl = cursorLifetime): string {
    const payload = Buffer.from(JSON.stringify({ binding: this.hash("binding", context), position, until: Date.now() + ttl })).toString("base64url");
    const cursor = `c1.${payload}.${this.sign("cursor", payload)}`;
    if (cursor.length > maxCursorLength) {
      throw new MailcpError("PAYLOAD_TOO_LARGE", "The continuation exceeds the cursor limit. Narrow the query.");
    }
    return cursor;
  }

  position<T>(value: string | undefined, context: unknown, schema: z.ZodType<T>, fallback: T): T;
  position<T>(value: string | undefined, context: unknown, schema: z.ZodType<T>): T | undefined;
  position<T>(value: string | undefined, context: unknown, schema: z.ZodType<T>, fallback?: T): T | undefined {
    if (value === undefined) return fallback;
    if (value.length > maxCursorLength) expiredCursor();
    const [version, payload, signature, trailing] = value.split(".");
    if (version !== "c1" || trailing !== undefined || !payload || !this.valid("cursor", payload, signature)) expiredCursor();
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(payload, "base64url").toString());
    } catch {
      expiredCursor();
    }
    const { success, data } = cursorEnvelope.safeParse(decoded);
    const at = this.submittedCursor?.value === value ? this.submittedCursor.at : Date.now();
    if (!success || !(data.until > at) || data.binding !== this.hash("binding", context)) expiredCursor();
    const position = schema.safeParse(data.position);
    if (!position.success) expiredCursor();
    return position.data;
  }

  private sign(purpose: string, value: string) {
    return createHmac("sha256", this.key).update(`${purpose}\0${value}`).digest("base64url");
  }

  private valid(purpose: string, payload: string, signature?: string) {
    if (!signature || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
    return timingSafeEqual(Buffer.from(this.sign(purpose, payload)), Buffer.from(signature));
  }
}
