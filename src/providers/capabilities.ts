import { accountAllows, type AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid, unsupported, unsupportedFilter } from "../domain/errors.ts";
import type { Account, ProviderKind, SupportLevel } from "../domain/model.ts";
import type { MailFlags, MailQuery } from "../domain/provider.ts";
import { scopes } from "../domain/scopes.ts";
import type { Scope } from "../domain/scopes.ts";
import { googleScopes as gs } from "../auth/upstream.ts";

function requireImapFlagAgreement(flags?: Pick<MailFlags, "is_starred" | "is_flagged">) {
  if (flags?.is_starred !== undefined && flags.is_flagged !== undefined && flags.is_starred !== flags.is_flagged) {
    invalid("IMAP stars and flags refer to the same mailbox flag.");
  }
}

// These constraints depend only on the request and provider, not mailbox state.
export function requireMessageQuery(provider: ProviderKind,
  query: Pick<MailQuery, "filter" | "sort" | "content" | "labels" | "categories" | "related" | "thread">) {
  const { filter, sort, related, thread } = query;
  const searchText = query.content ?? filter.query;
  if (provider === "gmail") {
    if (sort && (sort.field !== "received_at" || sort.order !== "desc")) unsupportedFilter("sort");
    if (filter.is_flagged !== undefined || filter.is_forwarded !== undefined || filter.is_answered !== undefined) unsupportedFilter("message flags");
    if (related && filter.relation !== "thread") unsupportedFilter("reply or forward relationship");
    if (thread || related) {
      if (Object.keys(filter).some(key => !["relation", "is_read", "is_starred", "is_draft", "after", "before"].includes(key))) {
        unsupportedFilter("additional search fields in a thread");
      }
      // Thread searches match the content locally, without Gmail search syntax.
      return;
    }
    const phrases = [searchText, filter.subject, ...filter.from ?? [], ...filter.to ?? [], ...filter.cc ?? []];
    if (phrases.some(text => text && /["\\{}\r\n\u0000]/.test(text))) unsupportedFilter("quoted Gmail search text");
  } else if (provider === "outlook") {
    if (query.labels?.length || filter.is_starred !== undefined || filter.is_answered !== undefined || filter.is_forwarded !== undefined || filter.to || filter.cc) {
      unsupportedFilter("independent labels, stars, reply/forward flags or recipient collections");
    }
    if (related && filter.relation !== "thread") unsupportedFilter("non-thread relationship");
    if (searchText && (Object.keys(filter).some(field => field !== "query" && field !== "is_read") || thread || related || query.categories?.length)) {
      unsupportedFilter("combined full-text search and Graph filters");
    }
    if (searchText && (/["\\:\r\n\u0000]/.test(searchText) || sort)) unsupportedFilter("Graph full-text phrase or sorting");
  } else {
    if (sort) unsupportedFilter("explicit IMAP sorting");
    if (query.categories?.length) unsupportedFilter("categories");
    requireImapFlagAgreement(filter);
    if (related && filter.relation !== "thread" && filter.relation !== "reply") unsupportedFilter("forward relationships");
  }
}

export function requireMessageChanges(provider: ProviderKind, flags?: MailFlags, changes?: { labels?: object; categories?: object }) {
  if (provider === "gmail" && (flags?.is_flagged !== undefined || flags?.importance === "low")) {
    unsupported("Gmail has no equivalent independent flag or low importance.");
  }
  if (provider === "outlook" && (changes?.labels || flags?.is_starred !== undefined)) {
    unsupported("Outlook has no independent labels or stars.");
  }
  if (provider === "imap") {
    if (changes?.categories || flags?.importance !== undefined) unsupported("IMAP has no native categories or importance mutation.");
    requireImapFlagAgreement(flags);
  }
}

export function requireTagType(provider: ProviderKind, type: "label" | "category") {
  if (provider === "gmail" && type !== "label") unsupported("Gmail categories are system classifications.");
  if (provider === "outlook" && type !== "category") unsupported("Outlook supports categories.");
}

export function capability(account: Pick<AccountRecord, "provider" | "config" | "settings">, scope: Scope): SupportLevel {
  return accountAllows(account.settings, scope) ? nativeCapability(account, scope) : "unsupported";
}

export function requireUpstreamScopes(account: AccountRecord, scopes: readonly Scope[]) {
  if (account.config.kind === "imap" && account.config.smtp && account.config.smtpVersion == null && scopes.includes("mail.send")) {
    throw new MailcpError("REAUTH_REQUIRED", "Reconnect SMTP before sending mail.");
  }
  if (scopes.some(scope => !["native", "mapped"].includes(capability(account, scope)))) {
    unsupported("The connected upstream scopes or provider do not support this operation.");
  }
}

export function editableAccountScopes(provider: ProviderKind, config?: AccountRecord["config"]): Scope[] {
  if (provider === "gmail") config = { kind: "oauth", services: ["mail"], scopes: [gs.fullMail] };
  if (provider === "outlook") config = { kind: "oauth", services: ["mail"], scopes: ["Mail.ReadWrite", "Mail.Send", "MailboxSettings.ReadWrite"] };
  if (!config) return scopes.filter(scope => scope !== "tag.manage");
  const candidate = { provider, config };
  return scopes.filter(scope => nativeCapability(candidate, scope) !== "unsupported" || provider === "imap" && scope === "mail.send");
}

export function nativeCapability(account: Pick<AccountRecord, "provider" | "config">, scope: Scope | "message_send"): SupportLevel {
  if (scope === "account.read") return "native";
  if (scope === "mail.copy" && account.provider === "gmail") return "unsupported";
  const config = account.config;
  if (config.kind === "imap") {
    if (scope === "mail.send" || scope === "message_send") return config.smtp && config.smtpVersion != null ? "native" : "unsupported";
    if (scope === "tag.manage") return "unsupported";
    if (scope === "trash.purge") return config.extensions?.some(value => ["UIDPLUS", "IMAP4REV2"].includes(value.toUpperCase())) ? "native" : "unsupported";
    return "native";
  }
  const granted = new Set(config.scopes.map(value => value.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, "")));
  const has = (...values: string[]) => values.some(value => granted.has(value.toLowerCase()));
  if (account.provider === "outlook") {
    if (scope === "mail.insert") return "unsupported";
    if (scope === "message_send") return has("Mail.Send") && has("Mail.Read", "Mail.ReadWrite") ? "native" : "unsupported";
    if (scope === "mail.send") return has("Mail.Send") ? "native" : "unsupported";
    if (scope === "tag.manage") return has("MailboxSettings.ReadWrite") ? "native" : "unsupported";
    if (scope === "folder.read" && has("Mail.ReadBasic")) return "native";
    if (scope === "mail.read" || scope === "folder.read") return has("Mail.Read", "Mail.ReadWrite") ? "native" : "unsupported";
    return has("Mail.ReadWrite") ? "native" : "unsupported";
  }
  const write = has(gs.fullMail, gs.mailWrite);
  switch (scope) {
    case "message_send": {
      // Gmail reads metadata, looks up the raw draft and submits it via messages.send.
      const metadata = has(gs.mailRead, gs.mailMetadata);
      const draft = has(gs.mailRead, gs.mailDraft);
      return write || metadata && draft && has(gs.mailSend, gs.mailDraft) ? "native" : "unsupported";
    }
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
  const copy = capabilities["mail.read"] !== "unsupported" ? capabilities["mail.copy"] : "unsupported";
  return {
    id: row.id, provider: row.provider, status: row.status, address: row.address, display_name: row.display_name ?? undefined,
    services: row.config.services,
    capabilities: {
      ...capabilities,
      message_send: capabilities["mail.send"] === "unsupported" ? "unsupported" : nativeCapability(row, "message_send"),
      message_move: capabilities["mail.move"],
      message_move_out: capabilities["mail.read"] !== "unsupported"
        && capabilities["trash.purge"] === "native" ? "mapped" : "unsupported",
      message_move_in: row.provider !== "outlook" ? capabilities["mail.insert"] : "unsupported",
      trash_restore: capabilities["trash.restore"],
      message_copy: copy,
      folder_copy: row.provider === "outlook" && copy !== "unsupported" ? capabilities["folder.manage"] : "unsupported",
      message_keywords: row.config.kind === "imap" && row.config.keywords && capabilities["mail.modify"] === "native" ? "native" : "unsupported",
    },
  };
}
