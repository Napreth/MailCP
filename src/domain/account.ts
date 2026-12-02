import { MailcpError } from "./errors.ts";
import type { AccountStatus, Address, ProviderKind, Service } from "./model.ts";
import { accountPermissionsFor, permissionForScope, type AccountPermission, type AccountPolicy, type Scope } from "./scopes.ts";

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
  | { kind: "imap"; services: Service[]; imap: Server; smtp?: Server; extensions?: string[]; keywords?: boolean };

export interface AccountSettings {
  senderName: string | null;
  aliases: string[];
  permissions: Record<AccountPermission, boolean>;
  policy?: AccountPolicy;
}

type AccountSettingsInput = Omit<Partial<AccountSettings>, "permissions"> & { permissions?: Partial<AccountSettings["permissions"]> };

export function accountSettings(value: AccountSettingsInput = {}): AccountSettings {
  return {
    senderName: value.senderName ?? null,
    aliases: value.aliases ?? [],
    permissions: { read: true, write: true, send: true, delete: false, ...value.permissions },
    ...(value.policy ? { policy: value.policy } : {}),
  };
}

export function accountAllows(settings: AccountSettings, scope: Scope, provider: ProviderKind) {
  if (settings.policy) return scope === "account.read" || scope === "folder.read" || settings.policy.scopes.includes(scope);
  if (scope === "account.read" || scope === "folder.read") return accountPermissionsFor(provider).some(permission => settings.permissions[permission]);
  return settings.permissions[permissionForScope(scope, provider)];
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
  | { kind: "imap"; imap: string; smtp?: string; auth_type: "password" | "oauth2"; smtp_auth_type?: "password" | "oauth2" };

export function senderAddress(account: Pick<AccountRecord, "address" | "settings">, requested?: Address): Address {
  const address = requested?.address ?? account.address;
  const configured = [account.address, ...account.settings.aliases].find(value => value.toLowerCase() === address.toLowerCase());
  if (!configured) throw new MailcpError("PERMISSION_DENIED", "Use the account address or a configured sending alias.");
  return { address: configured, name: account.settings.senderName ?? requested?.name };
}
