import { MailcpError } from "./errors.ts";
import type { AccountStatus, Address, ProviderKind, Service } from "./model.ts";
import { canonical } from "./canonical.ts";
import { actionRulesAuthority, folderRulesAuthority, isScope, type AccountPolicy, type Scope } from "./scopes.ts";

export interface Server {
  host: string;
  port: number;
  user: string;
  security: "tls" | "starttls";
}

const defaultMailPorts = { imap: { tls: 993, starttls: 143 }, smtp: { tls: 465, starttls: 587 } };

export function defaultMailPort(kind: keyof typeof defaultMailPorts, security: Server["security"]) {
  return defaultMailPorts[kind][security];
}

export type AccountConfig =
  | { kind: "oauth"; services: Service[]; scopes: string[] }
  | { kind: "imap"; services: Service[]; imap: Server; smtp?: Server; smtpVersion?: number; extensions?: string[]; keywords?: boolean };

export interface AccountSettings {
  senderName: string | null;
  aliases: string[];
  policy?: AccountPolicy;
}

export function accountSettings(value: Partial<AccountSettings> = {}): AccountSettings {
  return {
    senderName: value.senderName ?? null,
    aliases: value.aliases ?? [],
    ...(value.policy ? { policy: { ...value.policy, scopes: value.policy.scopes.filter(isScope) } } : {}),
  };
}

export function accountAllows(settings: AccountSettings, scope: Scope) {
  return settings.policy !== undefined && (scope === "account.read" || scope === "folder.read" || settings.policy.scopes.includes(scope));
}

function authority({ aliases, policy }: AccountSettings) {
  const granted = policy?.scopes.filter(scope => scope !== "account.read" && scope !== "folder.read").sort();
  return { aliases: [...aliases].sort(), scopes: granted, folders: folderRulesAuthority(policy?.folders),
    ...actionRulesAuthority(policy?.actions) };
}

export function sameAccountAuthorization(left: AccountSettings, right: AccountSettings) {
  return canonical(authority(left)) === canonical(authority(right));
}

export interface AccountRecord {
  id: string;
  user_id: string;
  provider: ProviderKind;
  external_key: string;
  address: string;
  display_name: string | null;
  status: AccountStatus;
  auth_version: number;
  settings_updated_at: number;
  config: AccountConfig;
  settings: AccountSettings;
}

export type Credential =
  | { kind: "oauth"; access_token: string; refresh_token: string; expires_at: number }
  | { kind: "imap"; imap: string; smtp?: string; smtpVersion?: number; auth_type: "password" | "oauth2"; smtp_auth_type?: "password" | "oauth2" };

export function displayAddress({ address, name }: Address) {
  return name ? `${name} <${address}>` : address;
}

export function effectiveSenderName(configured?: string | null, requested?: string) {
  return configured ?? requested;
}

export function senderAddress(account: Pick<AccountRecord, "address" | "settings">, requested?: Address,
  expectedName?: string | null): Address {
  const address = requested?.address ?? account.address;
  const configured = [account.address, ...account.settings.aliases].find(value => value.toLowerCase() === address.toLowerCase());
  if (!configured) throw new MailcpError("PERMISSION_DENIED", "Use the account address or a configured sending alias.");
  const name = effectiveSenderName(account.settings.senderName, requested?.name);
  if (expectedName !== undefined && (name ?? null) !== expectedName) {
    throw new MailcpError("CONFLICT", "The sending name changed. Submit the operation again.");
  }
  return { address: configured, name };
}
