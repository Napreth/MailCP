import { createHmac, timingSafeEqual } from "node:crypto";
import { MailcpError, invalid } from "./errors.ts";

export const refKinds = ["message", "folder", "tag", "attachment", "thread"] as const;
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

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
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

  cursor(context: unknown, position: unknown, ttl = 900_000): string {
    const payload = Buffer.from(JSON.stringify({ binding: this.hash("binding", context), position, until: Date.now() + ttl })).toString("base64url");
    return `c1.${payload}.${this.sign("cursor", payload)}`;
  }

  private cursorData(value: string, at: number) {
    const [version, payload, signature, trailing] = value.split(".");
    if (value.length <= 24000 && version === "c1" && trailing === undefined && payload && this.valid("cursor", payload, signature)) {
      const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as { until: number; binding: string; position: unknown };
      if (data.until > at) return data;
    }
  }

  checkCursor(value: string, at: number) {
    if (!this.cursorData(value, at)) throw new MailcpError("CURSOR_EXPIRED", "Start again with the same query and a fresh cursor.");
  }

  position<T>(value: string | undefined, context: unknown, fallback: T): T {
    if (!value) return fallback;
    const data = this.cursorData(value, this.submittedCursor?.value === value ? this.submittedCursor.at : Date.now());
    if (data?.binding === this.hash("binding", context)) return data.position as T;
    throw new MailcpError("CURSOR_EXPIRED", "Start again with the same query and a fresh cursor.");
  }

  private sign(purpose: string, value: string) {
    return createHmac("sha256", this.key).update(purpose).update("\0").update(value).digest("base64url");
  }

  private valid(purpose: string, payload: string, signature?: string) {
    if (!signature || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
    return timingSafeEqual(Buffer.from(this.sign(purpose, payload)), Buffer.from(signature));
  }
}
