import * as oidc from "openid-client";
import { z } from "zod";
import type { AccountRecord, AccountSettings, Credential } from "../domain/account.ts";
import { MailcpError, invalid, searchPageLimit } from "../domain/errors.ts";
import type { ProviderKind } from "../domain/model.ts";
import type { AuthEnv, CommonEnv } from "../env.ts";

export interface OAuthFlow {
  purpose: "login" | "upstream";
  provider?: ProviderKind;
  userId?: string;
  resume?: string;
  address?: string;
  settings?: AccountSettings;
  displayName?: string | null;
  account?: { id: string; version: number; settingsUpdatedAt: number };
  scopes: string[];
  verifier: string;
  nonce?: string;
}

export const googleScopes = {
  fullMail: "https://mail.google.com/",
  mailRead: "https://www.googleapis.com/auth/gmail.readonly",
  mailMetadata: "https://www.googleapis.com/auth/gmail.metadata",
  mailWrite: "https://www.googleapis.com/auth/gmail.modify",
  mailSend: "https://www.googleapis.com/auth/gmail.send",
  mailDraft: "https://www.googleapis.com/auth/gmail.compose",
  mailInsert: "https://www.googleapis.com/auth/gmail.insert",
  mailTags: "https://www.googleapis.com/auth/gmail.labels",
  settings: "https://www.googleapis.com/auth/gmail.settings.basic",
};

export type OAuthProvider = "gmail" | "outlook";
export const gmailAliasScopes = [googleScopes.settings, googleScopes.fullMail, googleScopes.mailWrite, googleScopes.mailRead];

export function oauthScopes(provider: OAuthProvider, settings: AccountSettings) {
  if (!settings.policy) invalid("Select account permissions.");
  const selected = new Set(settings.policy.scopes);
  const read = selected.has("mail.read");
  const send = selected.has("mail.send");
  const insert = selected.has("mail.insert");
  const purge = selected.has("trash.purge");
  const modify = (["mail.create", "mail.copy", "mail.modify", "mail.draft.edit", "mail.move", "trash.restore"] as const)
    .some(scope => selected.has(scope));
  const manageFolders = selected.has("folder.manage");
  const manageTags = selected.has("tag.manage");
  if (provider === "outlook") return ["offline_access", "User.Read",
    modify || insert || purge || manageFolders ? "Mail.ReadWrite" : read ? "Mail.Read" : "Mail.ReadBasic",
    manageTags ? "MailboxSettings.ReadWrite" : "MailboxSettings.Read", ...(send ? ["Mail.Send"] : [])];
  if (purge || modify) return ["openid", "email", "profile", purge ? googleScopes.fullMail : googleScopes.mailWrite];
  return ["openid", "email", "profile", ...(read ? [googleScopes.mailRead] : []),
    ...(insert ? [googleScopes.mailInsert] : []),
    ...(!read || manageFolders || manageTags ? [googleScopes.mailTags] : []), ...(send ? [googleScopes.mailSend] : []),
    ...(!read && settings.aliases.length ? [googleScopes.settings] : [])];
}

export function gmailInsertGrantTooBroad(account: Pick<AccountRecord, "provider" | "settings" | "config">) {
  return account.provider === "gmail" && account.config.kind === "oauth" && account.settings.policy !== undefined
    && hasExtraGmailInsertScopes(oauthScopes("gmail", account.settings), account.config.scopes);
}

function hasExtraGmailInsertScopes(allowed: readonly string[], granted: readonly string[]) {
  const expected = new Set(allowed.map(scope => scope.toLowerCase()));
  return expected.has(googleScopes.mailInsert) && granted.some(scope => {
    const value = scope.toLowerCase();
    return (value === googleScopes.fullMail || value.startsWith("https://www.googleapis.com/auth/gmail.")) && !expected.has(value);
  });
}

export const cloudflareLoginIssuer = "https://dash.cloudflare.com";
export const cloudflareUserDetailsScope = "user-details.read";
const cloudflareUserDetails = z.object({
  success: z.literal(true),
  result: z.object({ id: z.string().min(1), first_name: z.string().nullish(), last_name: z.string().nullish(), email: z.string().nullish() }),
});

export async function loginConfig(env: AuthEnv) {
  const clientId = env.LOGIN_CLIENT_ID?.trim();
  if (!clientId) invalid("Configure the Cloudflare OAuth client before signing in.");
  const config = await oidc.discovery(new URL(cloudflareLoginIssuer), clientId,
    { token_endpoint_auth_method: "none" }, oidc.None(), { timeout: 15, execute: [oidc.enableNonRepudiationChecks] });
  config.timeout = 15;
  return config;
}

export async function cloudflareUserProfile(tokens: oidc.TokenEndpointResponse) {
  const permissionRequired = "Allow User Details Read in Cloudflare to sign in.";
  if (tokens.scope !== undefined && !tokens.scope.split(/\s+/).includes(cloudflareUserDetailsScope)) {
    throw new MailcpError("PERMISSION_DENIED", permissionRequired);
  }

  const unavailable = "Cloudflare user details could not be verified. Start again.";
  let response: Response;
  try {
    response = await fetch("https://api.cloudflare.com/client/v4/user", {
      headers: { authorization: `Bearer ${tokens.access_token}`, accept: "application/json" },
      cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new MailcpError("UPSTREAM_UNAVAILABLE", unavailable);
  }
  if (response.status === 401 || response.status === 403) throw new MailcpError("PERMISSION_DENIED", permissionRequired);
  if (!response.ok) throw new MailcpError("UPSTREAM_UNAVAILABLE", unavailable);
  const profile = cloudflareUserDetails.safeParse(await response.json().catch(() => null));
  if (!profile.success) throw new MailcpError("UPSTREAM_UNAVAILABLE", unavailable);
  const { id, first_name, last_name, email } = profile.data.result;
  const fullName = [first_name?.trim(), last_name?.trim()].filter(Boolean).join(" ");
  return { id, displayName: fullName || email?.trim() || null };
}

export async function upstreamConfig(env: CommonEnv, provider: ProviderKind, fetchUpstream?: oidc.CustomFetch) {
  if (provider === "gmail") {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) invalid("Google OAuth is unavailable.");
    const config = new oidc.Configuration({
      issuer: "https://accounts.google.com",
      authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      token_endpoint: "https://oauth2.googleapis.com/token",
      revocation_endpoint: "https://oauth2.googleapis.com/revoke",
      jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
    }, env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, oidc.ClientSecretPost(env.GOOGLE_CLIENT_SECRET));
    config.timeout = 15;
    if (fetchUpstream) config[oidc.customFetch] = fetchUpstream;
    oidc.enableNonRepudiationChecks(config);
    return config;
  }
  if (provider === "outlook") {
    const clientId = env.MICROSOFT_CLIENT_ID?.trim();
    if (!clientId) invalid("Microsoft OAuth is unavailable.");
    const tenant = env.MICROSOFT_TENANT || "common";
    if (!/^(common|consumers|organizations|[0-9a-f-]{36})$/i.test(tenant)) invalid("Invalid Microsoft tenant.");
    const origin = `https://login.microsoftonline.com/${tenant}`;
    if (outlookUsesDeviceCode(env)) {
      const config = await oidc.discovery(new URL(`${origin}/v2.0`), clientId,
        { token_endpoint_auth_method: "none" }, oidc.None(), {
          timeout: 15, execute: [oidc.enableNonRepudiationChecks], [oidc.customFetch]: fetchUpstream,
        });
      config.timeout = 15;
      return config;
    }
    const secret = env.MICROSOFT_CLIENT_SECRET?.trim();
    if (!secret) invalid("Microsoft OAuth is unavailable.");
    const config = new oidc.Configuration({
      issuer: `${origin}/v2.0`,
      authorization_endpoint: `${origin}/oauth2/v2.0/authorize`,
      token_endpoint: `${origin}/oauth2/v2.0/token`,
    }, clientId, { token_endpoint_auth_method: "client_secret_post" }, oidc.ClientSecretPost(secret));
    config.timeout = 15;
    if (fetchUpstream) config[oidc.customFetch] = fetchUpstream;
    return config;
  }
  return invalid("The provider does not use this OAuth flow.");
}

export function outlookUsesDeviceCode(env: CommonEnv) {
  return env.MICROSOFT_AUTH_MODE === "device"
    || (env.MICROSOFT_AUTH_MODE !== "web" && !env.MICROSOFT_CLIENT_SECRET?.trim());
}

export function upstreamOAuthAvailable(env: CommonEnv, provider: "gmail" | "outlook") {
  return provider === "gmail" ? Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim())
    : Boolean(env.MICROSOFT_CLIENT_ID?.trim() && (outlookUsesDeviceCode(env) || env.MICROSOFT_CLIENT_SECRET?.trim()));
}

export async function startOAuth(config: oidc.Configuration, scopes: string[], callback: string, state: string, nonce?: string, parameters?: Record<string, string>) {
  const verifier = oidc.randomPKCECodeVerifier();
  const url = oidc.buildAuthorizationUrl(config, {
    ...parameters, redirect_uri: callback, scope: scopes.join(" "), state,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
    ...(nonce ? { nonce } : {}),
  });
  return { url, verifier };
}

export async function exchange(config: oidc.Configuration, current: URL, flow: OAuthFlow, state: string) {
  try {
    return await oidc.authorizationCodeGrant(config, current, {
      pkceCodeVerifier: flow.verifier, expectedState: state,
      ...(flow.nonce ? { expectedNonce: flow.nonce, idTokenExpected: true } : {}),
    });
  } catch {
    throw new MailcpError("REAUTH_REQUIRED", "The upstream authorization could not be verified. Start again.");
  }
}

export function credentialFromToken(tokens: { access_token: string; refresh_token?: string; expires_in?: number }, previous?: string): Credential & { kind: "oauth" } {
  const refresh = tokens.refresh_token ?? previous;
  if (!refresh || !tokens.access_token || !tokens.expires_in || tokens.expires_in <= 0) {
    throw new MailcpError("REAUTH_REQUIRED", "The provider did not issue a renewable token.");
  }
  return { kind: "oauth", access_token: tokens.access_token, refresh_token: refresh, expires_at: Date.now() + tokens.expires_in * 1000 };
}

export async function refreshCredential(env: CommonEnv, account: AccountRecord, old: Credential & { kind: "oauth" }, spendExternal?: () => void) {
  const fetchUpstream: oidc.CustomFetch | undefined = spendExternal && ((url, options) => {
    spendExternal();
    const body = options.body instanceof Uint8Array ? new Uint8Array(options.body) : options.body;
    return fetch(url, { ...options, body });
  });
  try {
    const tokens = await oidc.refreshTokenGrant(await upstreamConfig(env, account.provider, fetchUpstream), old.refresh_token);
    const scopes = tokens.scope?.split(/\s+/).filter(Boolean);
    if (account.provider === "gmail" && account.config.kind === "oauth" && scopes && hasExtraGmailInsertScopes(account.config.scopes, scopes)) {
      throw new MailcpError("REAUTH_REQUIRED", "Google granted extra Gmail permissions. Authorize the mailbox again.");
    }
    return { credential: credentialFromToken(tokens, old.refresh_token), scopes };
  } catch (error) {
    if (error instanceof MailcpError) throw error;
    const limit = searchPageLimit(error);
    if (limit) throw limit;
    const name = (error as { error?: string } | null)?.error;
    if (name === "invalid_grant" || name === "invalid_token") throw new MailcpError("REAUTH_REQUIRED", "Reconnect the upstream account.");
    throw new MailcpError("UPSTREAM_UNAVAILABLE", "The upstream token could not be refreshed.");
  }
}

export async function revokeUpstream(env: CommonEnv, account: AccountRecord, credential: Credential) {
  if (credential.kind !== "oauth" || account.provider !== "gmail") return;
  await oidc.tokenRevocation(await upstreamConfig(env, account.provider), credential.refresh_token);
}
