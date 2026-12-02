import { accountAllows, type AccountRecord } from "../domain/account.ts";
import type { Account, ProviderKind, SupportLevel } from "../domain/model.ts";
import { scopes } from "../domain/scopes.ts";
import type { Scope } from "../domain/scopes.ts";
import { googleScopes as gs } from "../auth/upstream.ts";

export function capability(account: Pick<AccountRecord, "provider" | "config" | "settings">, scope: Scope): SupportLevel {
  return accountAllows(account.settings, scope, account.provider) ? nativeCapability(account, scope) : "unsupported";
}

export function nativePermissions(account: Pick<AccountRecord, "provider" | "config">) {
  return {
    read: nativeCapability(account, "mail.read") !== "unsupported",
    write: nativeCapability(account, "mail.modify") !== "unsupported",
    send: nativeCapability(account, "mail.send") !== "unsupported",
  };
}

export function editableAccountScopes(provider: ProviderKind, config?: AccountRecord["config"]): Scope[] {
  if (provider === "gmail") config = { kind: "oauth", services: ["mail"], scopes: [gs.fullMail] };
  if (provider === "outlook") config = { kind: "oauth", services: ["mail"], scopes: ["Mail.ReadWrite", "Mail.Send", "MailboxSettings.ReadWrite"] };
  if (!config) return scopes.filter(scope => scope !== "mail.delete" && scope !== "tag.manage");
  const candidate = { provider, config };
  return scopes.filter(scope => scope !== "mail.delete" && (nativeCapability(candidate, scope) !== "unsupported"
    || provider === "imap" && scope === "mail.send"));
}

export function nativeCapability(account: Pick<AccountRecord, "provider" | "config">, scope: Scope): SupportLevel {
  if (scope === "account.read") return "native";
  if (scope === "mail.copy" && account.provider === "gmail") return "unsupported";
  const config = account.config;
  if (config.kind === "imap") {
    if (scope === "mail.send") return config.smtp ? "native" : "unsupported";
    if (scope === "tag.manage") return "unsupported";
    if (scope === "trash.purge") return config.extensions?.some(value => ["UIDPLUS", "IMAP4REV2"].includes(value.toUpperCase())) ? "native" : "unsupported";
    return "native";
  }
  const granted = new Set(config.scopes.map(value => value.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, "")));
  const has = (...values: string[]) => values.some(value => granted.has(value.toLowerCase()));
  if (account.provider === "outlook") {
    if (scope === "mail.insert") return "unsupported";
    if (scope === "mail.send") return has("Mail.Send") ? "native" : "unsupported";
    if (scope === "tag.manage") return has("MailboxSettings.ReadWrite") ? "native" : "unsupported";
    if (scope === "folder.read" && has("Mail.ReadBasic")) return "native";
    if (scope === "mail.read" || scope === "folder.read") return has("Mail.Read", "Mail.ReadWrite") ? "native" : "unsupported";
    return has("Mail.ReadWrite") ? "native" : "unsupported";
  }
  const write = has(gs.fullMail, gs.mailWrite);
  switch (scope) {
    case "mail.read": return write || has(gs.mailRead) ? "native" : "unsupported";
    case "folder.read": return write || has(gs.mailRead, gs.mailTags) ? "mapped" : "unsupported";
    case "folder.manage": return write || has(gs.mailTags) ? "mapped" : "unsupported";
    case "tag.manage": return write || has(gs.mailTags) ? "native" : "unsupported";
    case "mail.send": return write || has(gs.mailSend, gs.mailDraft) ? "native" : "unsupported";
    case "mail.create":
    case "mail.draft.edit": return write || has(gs.mailDraft) ? "native" : "unsupported";
    case "mail.insert": return write || has(gs.mailInsert) ? "native" : "unsupported";
    case "trash.purge": return has(gs.fullMail) ? "native" : "unsupported";
    case "mail.move": return write ? "mapped" : "unsupported";
    default: return write ? "native" : "unsupported";
  }
}

export function publicAccount(row: AccountRecord, allowed: ReadonlySet<Scope>): Account {
  const capabilities = Object.fromEntries(scopes.map(scope => [scope, allowed.has(scope) ? capability(row, scope) : "unsupported"]));
  const canWriteTarget = capabilities["mail.read"] !== "unsupported"
    && capabilities[row.provider === "gmail" ? "mail.insert" : "mail.copy"] !== "unsupported";
  const transfer = (scope: "mail.move" | "trash.restore") => canWriteTarget ? capabilities[scope] : "unsupported";
  return {
    id: row.id, provider: row.provider, status: row.status, address: row.address, display_name: row.display_name ?? undefined,
    services: row.config.services,
    capabilities: {
      ...capabilities,
      "mail.delete": transfer("mail.move"),
      message_move: transfer("mail.move"),
      message_move_out: capabilities["mail.read"] !== "unsupported"
        && capabilities["trash.purge"] === "native" ? "mapped" : "unsupported",
      message_move_in: row.provider !== "outlook" ? capabilities["mail.insert"] : "unsupported",
      trash_restore: transfer("trash.restore"),
      message_copy: canWriteTarget ? capabilities["mail.copy"] : "unsupported",
      folder_copy: row.provider === "outlook" && canWriteTarget ? capabilities["folder.manage"] : "unsupported",
      message_keywords: row.config.kind === "imap" && row.config.keywords && capabilities["mail.modify"] === "native" ? "native" : "unsupported",
    },
  };
}
