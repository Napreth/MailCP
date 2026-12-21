import { canonical } from "../domain/canonical.ts";
import { minimumKey } from "../domain/references.ts";

export interface KeyEnv { DATA_KEYS: string; DATA_KEY_VERSION: string }

export class Vault {
  private readonly keys: Record<string, string>;
  private readonly current: string;

  constructor(env: KeyEnv) {
    this.keys = JSON.parse(env.DATA_KEYS);
    this.current = env.DATA_KEY_VERSION;
    if (!/^\d{1,6}$/.test(this.current)) throw new Error("Invalid active data key version.");
  }

  async seal(value: unknown, ...binding: string[]) {
    const version = this.current;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = new TextEncoder().encode(canonical(value));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: this.aad(version, binding) },
      await this.key(version), bytes,
    );
    return `${version}.${Buffer.from(iv).toString("base64url")}.${Buffer.from(encrypted).toString("base64url")}`;
  }

  async open<T>(sealed: string, ...binding: string[]): Promise<T> {
    const [version, iv, payload, end] = sealed.split(".");
    if (!iv || !payload || end !== undefined || !/^\d{1,6}$/.test(version)) throw new Error("Invalid sealed value.");
    const bytes = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: Uint8Array.from(Buffer.from(iv, "base64url")), additionalData: this.aad(version, binding) },
      await this.key(version), Uint8Array.from(Buffer.from(payload, "base64url")),
    );
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  }

  isCurrent(sealed: string) {
    return sealed.startsWith(`${this.current}.`);
  }

  private aad(version: string, binding: string[]) {
    return new TextEncoder().encode(canonical(["mailcp", 1, version, ...binding]));
  }

  private async key(version: string) {
    const key = minimumKey(this.keys[version]);
    if (key.length !== 32) throw new Error("AES-GCM requires a 32-byte key.");
    return crypto.subtle.importKey("raw", Uint8Array.from(key), "AES-GCM", false, ["encrypt", "decrypt"]);
  }
}
