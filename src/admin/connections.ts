import { z } from "zod";
import { credentialFromToken, googleScopes, outlookUsesDeviceCode, startOAuth, upstreamConfig, type OAuthFlow } from "../auth/upstream.ts";
import { saveFlow, takeFlow, type AuthContext, type Session } from "../auth/browser.ts";
import { Credentials } from "../credentials/credentials.ts";
import { accountAllows, accountSettings, defaultMailPort, type AccountConfig, type AccountRecord, type AccountSettings, type Credential, type Server } from "../domain/account.ts";
import { invalid, MailcpError, upstreamError } from "../domain/errors.ts";
import type { ProviderKind } from "../domain/model.ts";
import type { References } from "../domain/references.ts";
import { defaultFolderRules, type AccountPolicy } from "../domain/scopes.ts";
import { adminOrigin, type AuthEnv } from "../env.ts";
import { editableAccountScopes, nativeCapability, nativePermissions } from "../providers/capabilities.ts";
import { gmailClient } from "../providers/google.ts";
import { Graph } from "../providers/graph.ts";
import { probeImap } from "../providers/imap.ts";
import { mailServer } from "../security/hosts.ts";
import { Accounts } from "../storage/accounts.ts";
import { initiateDeviceAuthorization, pollDeviceAuthorizationGrant, randomNonce, randomState, type DeviceAuthorizationResponse } from "openid-client";
import { pageData } from "./page-data.ts";
import { submittedActions } from "./action-permissions.ts";
import { submittedGroups, submittedRules } from "./client-permissions.ts";
import { browserView, localizedError } from "./i18n.ts";

type OAuthProvider = "gmail" | "outlook";
type AccountForm = Record<string, unknown>;
type ImapCredential = Extract<Credential, { kind: "imap" }>;
type OAuthTokens = Parameters<typeof credentialFromToken>[0] & { claims(): { sub?: string; email?: unknown; email_verified?: unknown; name?: unknown } | undefined; scope?: string };
interface FormSettings { displayName: string | null; settings: AccountSettings }
type MailboxFlow = Pick<OAuthFlow, "provider" | "scopes" | "settings" | "displayName" | "account" | "address"> & { expectedAddress?: string };
type MailboxRetry = FormSettings & { userId: string; address: string; message: string; version?: number };
type OutlookDeviceFlow = MailboxFlow & { userId: string; expiresAt: number; device: DeviceAuthorizationResponse };
const devicePurpose = "outlook-device";

export async function recoverMailbox(c: AuthContext, current: Session, flow: MailboxFlow, error: unknown) {
  if (!flow.provider || !flow.address || !flow.settings) throw error;
  const problem = error instanceof MailcpError ? error : new MailcpError("REAUTH_REQUIRED", "Mailbox authorization did not complete. Try again.");
  const path = flow.account ? `/accounts/${flow.account.id}` : `/accounts/new/${flow.provider}`;
  const retry = randomState();
  await saveFlow(c, retry, `mailbox-retry:${path}`, {
    userId: current.user_id, address: flow.address, settings: flow.settings, displayName: flow.displayName ?? null,
    message: localizedError(browserView(c), problem), version: flow.account?.version,
  } satisfies MailboxRetry);
  return c.redirect(`${path}?retry=${retry}`, 303);
}

export async function mailboxRetry(c: AuthContext, current: Session) {
  const retry = c.req.query("retry");
  if (!retry) return undefined;
  const draft = await takeFlow<MailboxRetry>(c, `mailbox-retry:${c.req.path}`, retry).catch(error => {
    if (error instanceof MailcpError && error.code === "INVALID_ARGUMENT") return undefined;
    throw error;
  });
  return draft?.userId === current.user_id ? draft : undefined;
}

const displayField = z.string().trim().max(250).regex(/^[^\u0000-\u001f\u007f]*$/u);
const email = z.email().max(254);
const mailboxAddress = z.string().trim().pipe(email);
const gmailAliasScopes = [googleScopes.settings, googleScopes.fullMail, googleScopes.mailWrite, googleScopes.mailRead];

export function parseMailboxAddress(value: unknown) {
  const parsed = mailboxAddress.safeParse(value);
  if (!parsed.success) invalid("Enter a valid email address.");
  return parsed.data;
}

export function parseAccountPermissions(form: AccountForm, provider: AccountRecord["provider"]): AccountSettings["permissions"] {
  return { read: form.read === "on", write: form.write === "on", send: form.send === "on",
    delete: provider === "gmail" && form.delete === "on" };
}

export function parseAccountSettings(form: AccountForm, provider: AccountRecord["provider"]): FormSettings {
  const displayName = displayField.safeParse(form.display_name ?? "");
  const sender = displayField.safeParse(form.sender_name ?? "");
  const aliasField = form.aliases ?? "";
  const aliases = typeof aliasField === "string" && aliasField.length <= 5200 ? aliasField.split(/\s*[\r\n,;]+\s*/).map(value => value.trim()).filter(Boolean) : null;
  if (!displayName.success || !sender.success || !aliases || aliases.length > 20 || !aliases.every(value => email.safeParse(value).success)) {
    invalid("Enter valid names and sending aliases.");
  }
  return {
    displayName: displayName.data || null,
    settings: accountSettings({
      senderName: sender.data || null,
      aliases: [...new Set(aliases.map(value => value.toLowerCase()))],
      permissions: parseAccountPermissions(form, provider),
    }),
  };
}

export function mailboxPolicy(provider: ProviderKind, settings: AccountSettings, config?: AccountConfig): AccountPolicy {
  if (settings.policy) return settings.policy;
  const selected = editableAccountScopes(provider, config).filter(scope => accountAllows(settings, scope, provider));
  return { scopes: selected, folders: selected.includes("mail.draft.edit") ? defaultFolderRules : {}, actions: { confirm: [] } };
}

export function submittedMailboxPolicy(form: AccountForm, provider: ProviderKind, refs: References,
  settings: AccountSettings, account?: Pick<AccountRecord, "id" | "config" | "address">): AccountPolicy {
  const prefix = "mailbox:";
  const available = editableAccountScopes(provider, account?.config);
  const selected = [...submittedGroups(form, prefix, available)];
  const folders = submittedRules(form, prefix, available, refs, account?.id);
  const actions = submittedActions(form, prefix, selected, account && { address: account.address, settings });
  const policy = { scopes: selected, folders, actions };
  if (new TextEncoder().encode(JSON.stringify(policy)).byteLength > 90_000) invalid("Choose fewer folders or recipients.");
  return policy;
}

function supportsPermissions(account: Pick<AccountRecord, "provider" | "config">, settings: AccountSettings) {
  if (settings.policy) {
    if (account.config.kind !== "oauth") return false;
    const granted = new Set(account.config.scopes.map(scope => scope.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, "")));
    return settings.policy.scopes.every(scope => nativeCapability(account, scope) !== "unsupported")
      && (account.provider !== "outlook" || granted.has("mailboxsettings.read") || granted.has("mailboxsettings.readwrite"));
  }
  const granted = nativePermissions(account);
  const { read, write, send, delete: remove } = settings.permissions;
  return (!read || granted.read) && (!write || granted.write) && (!send || granted.send)
    && (!remove || account.provider === "gmail" && nativeCapability(account, "trash.purge") === "native");
}

function oauthScopes(provider: OAuthProvider, settings: AccountSettings) {
  if (settings.policy) {
    const selected = new Set(settings.policy.scopes);
    const read = selected.has("mail.read");
    const send = selected.has("mail.send");
    const write = (["mail.create", "mail.insert", "mail.copy", "mail.modify", "mail.draft.edit", "mail.move", "trash.restore", "trash.purge", "folder.manage"] as const)
      .some(scope => selected.has(scope));
    const manageTags = selected.has("tag.manage");
    if (provider === "outlook") return ["offline_access", "User.Read",
      write ? "Mail.ReadWrite" : read ? "Mail.Read" : "Mail.ReadBasic",
      manageTags ? "MailboxSettings.ReadWrite" : "MailboxSettings.Read", ...(send ? ["Mail.Send"] : [])];
    const full = selected.has("trash.purge");
    if (full || write) return ["openid", "email", "profile", full ? googleScopes.fullMail : googleScopes.mailWrite];
    return ["openid", "email", "profile", ...(read ? [googleScopes.mailRead] : []),
      ...(!read || manageTags ? [googleScopes.mailTags] : []), ...(send ? [googleScopes.mailSend] : []),
      ...(!read && settings.aliases.length ? [googleScopes.settings] : [])];
  }
  const { read, write, send, delete: remove } = settings.permissions;
  if (provider === "gmail") {
    const requested = ["openid", "email", "profile"];
    if (remove) requested.push(googleScopes.fullMail);
    else if (write) requested.push(googleScopes.mailWrite);
    else if (read) requested.push(googleScopes.mailRead);
    if (send && !write && !remove) requested.push(googleScopes.mailSend);
    if (settings.aliases.length && !gmailAliasScopes.some(scope => requested.includes(scope))) requested.push(googleScopes.settings);
    return requested;
  }
  return ["offline_access", "User.Read",
    ...(write ? ["Mail.ReadWrite", "MailboxSettings.ReadWrite"] : read ? ["Mail.Read"] : []),
    ...(send ? ["Mail.Send"] : []),
  ];
}

export async function connectOAuth(c: AuthContext, current: Session, provider: OAuthProvider, fields: FormSettings,
  address: string, account?: AccountRecord) {
  const requested = oauthScopes(provider, fields.settings);
  const state = randomState();
  const flow = {
    provider, userId: current.user_id, scopes: requested, address, ...fields,
    account: account ? { id: account.id, version: account.auth_version } : undefined,
  };
  if (provider === "outlook" && outlookUsesDeviceCode(c.env)) {
    const scopes = [...requested, "openid", "profile"];
    const device = await upstreamConfig(c.env, provider)
      .then(config => initiateDeviceAuthorization(config, { scope: scopes.join(" ") }))
      .catch(error => { throw upstreamError(error); });
    const verify = new URL(device.verification_uri);
    if (verify.protocol !== "https:" || verify.username || verify.password ||
      !["login.microsoft.com", "microsoft.com", "www.microsoft.com"].includes(verify.hostname)) {
      throw new MailcpError("UPSTREAM_UNAVAILABLE", "Microsoft did not complete the device authorization. Start again.");
    }
    const expiresAt = Date.now() + Math.min(device.expires_in, 600) * 1000;
    await saveFlow(c, state, devicePurpose, {
      ...flow, scopes, expiresAt, device, expectedAddress: account ? undefined : address,
    } satisfies OutlookDeviceFlow, expiresAt + 600_000);
    return showOutlookCode(c, current, state, device);
  }
  const nonce = provider === "gmail" ? randomNonce() : undefined;
  const parameters: Record<string, string> = { login_hint: address };
  if (provider === "gmail") Object.assign(parameters, { access_type: "offline", prompt: "consent" });
  const { url, verifier } = await startOAuth(await upstreamConfig(c.env, provider), requested,
    new URL("/auth/provider/callback", adminOrigin(c.env)).href, state, nonce, parameters);
  await saveFlow(c, state, "upstream", {
    purpose: "upstream", ...flow, verifier, nonce,
  } satisfies OAuthFlow, Date.now() + 1200_000);
  return c.redirect(url.href, 303);
}

function showOutlookCode(c: AuthContext, current: Session, state: string, device: DeviceAuthorizationResponse, pending = false) {
  return c.json(pageData(c, { page: "outlook-device", id: state, code: device.user_code, url: device.verification_uri, pending }, current));
}

export async function finishOutlookDevice(c: AuthContext, current: Session, state: string, cancel = false) {
  const flow = await takeFlow<OutlookDeviceFlow>(c, devicePurpose, state);
  if (flow.userId !== current.user_id || flow.provider !== "outlook" || !outlookUsesDeviceCode(c.env)) {
    throw new MailcpError("PERMISSION_DENIED", "Return to the browser that started this connection.");
  }
  try {
    if (cancel) throw new MailcpError("REAUTH_REQUIRED", "Mailbox authorization did not complete. Try again.");
    return await completeOutlookDevice(c, current, state, flow);
  } catch (error) {
    return recoverMailbox(c, current, flow, error);
  }
}

async function completeOutlookDevice(c: AuthContext, current: Session, state: string, flow: OutlookDeviceFlow) {
  const remaining = flow.expiresAt - Date.now();
  if (remaining <= 0) invalid("The authorization session expired.");
  const config = await upstreamConfig(c.env, "outlook").catch(error => { throw upstreamError(error); });
  const pollTime = flow.expiresAt - Date.now();
  if (pollTime <= 0) invalid("The authorization session expired.");
  const interval = flow.device.interval ?? 5;
  const signal = AbortSignal.timeout(Math.min(pollTime, Math.max(12, interval + 5) * 1000, 40_000));
  let tokens: OAuthTokens;
  try {
    tokens = await pollDeviceAuthorizationGrant(config, flow.device, undefined, { signal });
  } catch (error) {
    if (signal.aborted && Date.now() < flow.expiresAt) {
      await saveFlow(c, state, devicePurpose, flow, flow.expiresAt + 600_000);
      return showOutlookCode(c, current, state, flow.device, true);
    }
    if (Date.now() >= flow.expiresAt) invalid("The authorization session expired.");
    if ((error as { error?: string } | null)?.error) {
      throw new MailcpError("REAUTH_REQUIRED", "Microsoft did not complete the device authorization. Start again.");
    }
    throw upstreamError(error);
  }
  await finishOAuth(c.env, current.user_id, flow, tokens);
  return c.redirect(flow.account ? `/accounts/${flow.account.id}?saved=1` : "/", 303);
}

async function verifyAliases(provider: OAuthProvider, token: string, primary: string, aliases: string[]) {
  const others = aliases.filter(alias => alias !== primary.toLowerCase());
  if (!others.length) return;
  let verified: string[];
  try {
    if (provider === "gmail") {
      const response = await gmailClient(token).users.settings.sendAs.list({ userId: "me" });
      verified = (response.data.sendAs ?? []).flatMap(alias => alias.sendAsEmail
        && (alias.isPrimary || alias.verificationStatus === "accepted") ? [alias.sendAsEmail] : []);
    } else {
      const graph = new Graph(token);
      const person = await graph.data<{ proxyAddresses?: string[] }>("get", "/me", { $select: "proxyAddresses" });
      verified = (person.proxyAddresses ?? []).filter(value => /^smtp:/i.test(value)).map(value => value.slice(5));
    }
  } catch (error) {
    throw upstreamError(error);
  }
  const available = new Set(verified.map(value => value.toLowerCase()));
  if (!others.every(alias => available.has(alias))) invalid("The provider has not verified one or more sending aliases.");
}

export async function saveOAuth(c: AuthContext, current: Session, account: AccountRecord, fields: FormSettings) {
  if (account.config.kind !== "oauth" || account.provider === "imap") invalid("Select an OAuth provider.");
  const provider = account.provider;
  const added = fields.settings.aliases.filter(alias => !account.settings.aliases.includes(alias) && alias !== account.address.toLowerCase());
  const hasAliasScope = account.config.scopes.some(scope => gmailAliasScopes.includes(scope));
  if (account.status !== "active" || !supportsPermissions(account, fields.settings) || (provider === "gmail" && added.length && !hasAliasScope)) {
    return connectOAuth(c, current, provider, fields, account.address, account);
  }
  const storage = new Accounts(c.env);
  if (added.length) {
    const credential = await new Credentials(c.env, storage).get(account);
    if (credential.kind !== "oauth") invalid("Select an OAuth provider.");
    await verifyAliases(provider, credential.access_token, account.address, added);
  }
  await storage.update(account, fields.displayName, fields.settings);
  return c.redirect(`/accounts/${account.id}?saved=1`, 303);
}

export async function finishOAuth(env: AuthEnv, userId: string, flow: MailboxFlow, tokens: OAuthTokens) {
  if ((flow.provider !== "gmail" && flow.provider !== "outlook") || !flow.settings) invalid("The authorization session expired.");
  const { provider, settings } = flow;
  const storage = new Accounts(env);
  const current = flow.account ? await storage.account(userId, flow.account.id) : undefined;
  if (current && (current.provider !== provider || current.auth_version !== flow.account!.version)) {
    throw new MailcpError("CONFLICT", "The account changed. Reload the page.");
  }
  const credential = credentialFromToken(tokens);
  const config: AccountConfig = { kind: "oauth", services: ["mail"], scopes: tokens.scope?.split(/\s+/).filter(Boolean) ?? flow.scopes };
  if (!supportsPermissions({ provider, config }, settings)) {
    invalid("The provider did not grant the selected permissions.");
  }
  let profile: { subject: string; address: string; name: string | null };
  if (provider === "outlook") {
    const person = await new Graph(credential.access_token).data<{ id: string; mail?: string; userPrincipalName?: string; displayName?: string; proxyAddresses?: string[] }>(
      "get", "/me", { $select: "id,mail,userPrincipalName,displayName" + (flow.expectedAddress ? ",proxyAddresses" : "") });
    profile = { subject: person.id, address: person.mail || person.userPrincipalName || "", name: person.displayName || null };
    if (flow.expectedAddress) {
      const address = flow.expectedAddress.toLowerCase();
      const proxies = (person.proxyAddresses ?? []).filter(value => /^smtp:/i.test(value)).map(value => value.slice(5));
      if (![person.mail, person.userPrincipalName, ...proxies].some(value => value?.toLowerCase() === address)) {
        throw new MailcpError("PERMISSION_DENIED", "Authorize the Outlook address you entered.");
      }
    }
  } else {
    const claims = tokens.claims();
    if (claims?.email_verified !== true || typeof claims.email !== "string") invalid("Google did not verify the account email.");
    profile = { subject: claims.sub ?? "", address: claims.email, name: typeof claims.name === "string" ? claims.name : null };
  }
  if (!profile.subject || !email.safeParse(profile.address).success) invalid("The provider did not supply a usable mailbox identity.");
  if (current && current.external_key !== profile.subject) {
    throw new MailcpError("PERMISSION_DENIED", "Reconnect using the same mailbox.");
  }
  await verifyAliases(provider, credential.access_token, profile.address, settings.aliases);
  if (current) {
    await storage.update(current, flow.displayName ?? null, settings, {
      config, credential, address: profile.address, revoke: profile.address.toLowerCase() !== current.address.toLowerCase(),
    });
  } else {
    await storage.bind(userId, provider, profile.subject, profile.address, config, credential, settings, flow.displayName ?? profile.name);
  }
}

function value(form: AccountForm, key: string, maximum: number, optional = false) {
  const input = form[key];
  if (optional && (input === undefined || input === "")) return "";
  if (typeof input !== "string" || !input || input.length > maximum) invalid("A required field is invalid.");
  return input;
}

function serverFields(form: AccountForm, kind: "imap" | "smtp", address: string, existing?: Server): Server {
  const security = form[`${kind}_tls`] ?? "tls";
  if (security !== "tls" && security !== "starttls") invalid("Select a TLS encryption method.");
  const portField = `${kind}_port`;
  const port = value(form, portField, 5, true);
  if (port && !/^\d{1,5}$/.test(port)) invalid("Enter a port between 1 and 65535.");
  return mailServer({
    host: value(form, `${kind}_host`, 256).trim().toLowerCase(),
    user: value(form, `${kind}_user`, 254, true) || address,
    security,
    port: port ? Number(port) : (form[portField] === undefined ? existing?.port : undefined) ?? defaultMailPort(kind, security),
  });
}

function sameServer(left: Server | undefined, right: Server | undefined) {
  return left?.host === right?.host && left?.port === right?.port && left?.user === right?.user && left?.security === right?.security;
}

export async function saveImap(env: AuthEnv, userId: string, form: AccountForm, fields: FormSettings, account?: AccountRecord) {
  const address = account?.address ?? parseMailboxAddress(form.address);
  const storage = new Accounts(env);
  const existing = account?.config.kind === "imap" ? account.config : undefined;
  const imap = serverFields(form, "imap", address, existing?.imap);
  const smtp = value(form, "smtp_host", 256, true).trim() ? serverFields(form, "smtp", address, existing?.smtp) : undefined;
  if (accountAllows(fields.settings, "mail.send", "imap") && !smtp) invalid("Configure SMTP to enable sending.");
  const sameImap = sameServer(imap, existing?.imap);
  const sameSmtp = sameServer(smtp, existing?.smtp);
  const imapSecret = value(form, "imap_password", 8192, true);
  const smtpSecret = value(form, "smtp_password", 8192, true);
  const imapMode = form.imap_auth_type ?? form.auth_type;
  const smtpMode = form.smtp_auth_type ?? form.auth_type;
  if (account?.status === "active" && sameImap && sameSmtp && !imapSecret && !smtpSecret
    && imapMode === "keep" && (!smtp || smtpMode === "keep")) {
    await storage.update(account, fields.displayName, fields.settings);
    return;
  }
  const saved = account && account.status !== "disabled"
    ? await storage.credential(account, await storage.stored(account.id)).catch(error => {
      if (error instanceof MailcpError && error.code === "REAUTH_REQUIRED") return undefined;
      throw error;
    }) : undefined;
  const savedImap = saved?.kind === "imap" ? saved : undefined;
  function mode(input: unknown, previous: ImapCredential["auth_type"] | undefined) {
    if (input === "keep") return previous ?? "password";
    if (input === "password" || input === "oauth2") return input;
    invalid("Select an authentication method.");
  }
  const authType = mode(imapMode, savedImap?.auth_type);
  const savedSmtpMode = savedImap?.smtp_auth_type ?? savedImap?.auth_type;
  const smtpAuthType = smtp ? mode(smtpMode, savedSmtpMode) : undefined;
  const imapPassword = imapSecret || (authType === savedImap?.auth_type && sameImap ? savedImap?.imap : undefined);
  const smtpPassword = smtpSecret || (smtpAuthType === savedSmtpMode && sameSmtp ? savedImap?.smtp : undefined);
  if (!imapPassword || (smtp && !smtpPassword)) invalid("Enter credentials for the configured servers.");
  const credential: ImapCredential = { kind: "imap", auth_type: authType, imap: imapPassword,
    smtp: smtp ? smtpPassword : undefined, smtp_auth_type: smtpAuthType };
  const capabilities = await probeImap(imap, smtp, credential).catch(error => { throw upstreamError(error); });
  const config: AccountConfig = { kind: "imap", services: ["mail"], imap, smtp, ...capabilities };
  if (fields.settings.policy?.scopes.includes("trash.purge") && nativeCapability({ provider: "imap", config }, "trash.purge") === "unsupported") {
    invalid("This IMAP server does not support permanent deletion.");
  }
  const externalKey = JSON.stringify([imap.host, imap.port, imap.user]);
  if (account) await storage.update(account, fields.displayName, fields.settings, { config, credential, externalKey, revoke: !sameImap || !sameSmtp });
  else await storage.bind(userId, "imap", externalKey, address, config, credential, fields.settings, fields.displayName);
}
