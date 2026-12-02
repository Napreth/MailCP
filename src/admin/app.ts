import { Hono } from "hono";
import { AuthorizationError } from "@cloudflare/workers-oauth-provider";
import { randomNonce, randomState } from "openid-client";
import { z } from "zod";
import { csrf, logout, requireSession, saveFlow, session, startSession, takeFlow, type AuthContext, type Session } from "../auth/browser.ts";
import { activeGrant, activeGrantIds, authorizationServer } from "../auth/server.ts";
import { cloudflareLoginIssuer, cloudflareUserDetailsScope, cloudflareUserProfile, exchange, loginConfig, revokeUpstream, startOAuth, upstreamConfig, upstreamOAuthAvailable, type OAuthFlow } from "../auth/upstream.ts";
import { accountSettings } from "../domain/account.ts";
import { providerKinds } from "../domain/model.ts";
import { MailcpError, invalid, missing, publicError } from "../domain/errors.ts";
import { References } from "../domain/references.ts";
import { accountPermissionsFor, connectScope } from "../domain/scopes.ts";
import { adminOrigin, oauthPagePath, type AuthEnv, type ResourceEnv } from "../env.ts";
import { Accounts, accountSnapshot, mailAccounts } from "../storage/accounts.ts";
import { expireApprovals, identity, isActive, JobStore, jobScopes, type JobRow } from "../storage/jobs.ts";
import { Context } from "../services/context.ts";
import { senderAddresses } from "../domain/recipient-policy.ts";
import { downloadObject, temporaryBucket } from "../storage/resources.ts";
import { editableAccountScopes } from "../providers/capabilities.ts";
import { readBytes } from "../providers/mime.ts";
import { accountFolderRules, availableScopes, bulkPermissionChange, clientPermissionChange, globalGrantScopes } from "./client-permissions.ts";
import { consentMatrix, consentScopes } from "./consent.ts";
import { connectOAuth, finishOAuth, finishOutlookDevice, mailboxPolicy, mailboxRetry, parseAccountPermissions, parseAccountSettings, parseMailboxAddress,
  recoverMailbox, saveImap, saveOAuth, submittedMailboxPolicy } from "./connections.ts";
import { browserView, localizedError, requestLocale, switchLanguage } from "./i18n.ts";
import { pageData, type SetupScopes } from "./page-data.ts";
import { confirmationPreview } from "./confirmation-view.ts";

const app = new Hono<{ Bindings: ResourceEnv }>();
const UUID = z.uuid();
const providerType = z.enum(providerKinds);
function id(value: unknown) {
  const result = UUID.safeParse(value);
  if (!result.success) invalid("Invalid identifier.");
  return result.data;
}
function text(value: unknown, max = 256) {
  if (typeof value !== "string" || !value || value.length > max) invalid("A required field is invalid.");
  return value;
}
function now() { return Date.now(); }

function settingsMatch(form: Record<string, unknown>, revision: number, updatedAt: number, requireTimestamp = false) {
  return form.revision === String(revision)
    && (form.updated_at === String(updatedAt) || !requireTimestamp && form.updated_at === undefined);
}

app.use("*", async (c, next) => {
  if (new URL(c.req.url).origin !== adminOrigin(c.env)) return c.text("Unknown host.", 404);
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  c.header("Content-Language", requestLocale(c));
  const languageSwitch = switchLanguage(c);
  if (languageSwitch) return languageSwitch;
  const maximumBody = c.req.path === oauthPagePath || /^\/clients\/[^/]+\/permissions$/.test(c.req.path) ? 256_000 : 50_000;
  if (c.req.method === "POST") {
    const tooLarge = () => c.json(pageData(c, { page: "error", message: browserView(c).t.error.tooLarge }), 413);
    if (Number(c.req.header("content-length")) > maximumBody) return tooLarge();
    const request = c.req.raw;
    if (request.body) {
      try {
        c.req.raw = new Request(request, { body: await readBytes(request.body, maximumBody) });
      } catch (error) {
        if (error instanceof MailcpError && error.code === "PAYLOAD_TOO_LARGE") return tooLarge();
        throw error;
      }
    }
  }
  await next();
});

app.onError((error, c) => {
  const trace = crypto.randomUUID();
  const known = publicError(error, trace);
  const status = known.code === "UNAUTHENTICATED" ? 401 : known.code === "PERMISSION_DENIED" ? 403
    : known.code === "CONFLICT" ? 409 : known.code === "NOT_FOUND" ? 404 : known.code === "RATE_LIMITED" ? 429
      : known.code === "INTERNAL_ERROR" ? 500 : known.code === "UPSTREAM_UNAVAILABLE" ? 502 : 400;
  if (known.retry_after) c.header("Retry-After", String(known.retry_after));
  const view = browserView(c);
  return c.json(pageData(c, { page: "error", message: localizedError(view, known) }), status);
});

function missingLoginSettings(env: AuthEnv) {
  const settings = ["LOGIN_CLIENT_ID", "LOGIN_OWNER_SUBJECT"] as const;
  return settings.filter(setting => !env[setting]?.trim());
}

function signInSetupRequired(c: AuthContext, missing: readonly string[], status: 200 | 503 = 503) {
  return c.json(pageData(c, { page: "setup", missing }), status);
}

async function login(c: AuthContext, resume: string) {
  const missing = missingLoginSettings(c.env);
  if (missing.length) return signInSetupRequired(c, missing);
  const storage = new Accounts(c.env);
  const clientIp = c.req.header("cf-connecting-ip");
  if (clientIp) await storage.limit(`login:${new References(c.env.SIGNING_KEY).hash("login-ip", clientIp)}`, 15);
  await storage.limit("login", 120);
  const state = randomState();
  const nonce = randomNonce();
  const scopes = ["openid", cloudflareUserDetailsScope];
  const callback = new URL("/auth/login/callback", adminOrigin(c.env)).href;
  const { url, verifier } = await startOAuth(await loginConfig(c.env), scopes, callback, state, nonce);
  await saveFlow(c, state, "login", { purpose: "login", scopes, verifier, nonce, resume } satisfies OAuthFlow);
  return c.redirect(url.href, 303);
}

app.get("/admin", c => c.redirect("/", 308));
app.get("/auth/login", c => login(c, "/"));

app.get("/auth/login/callback", async c => {
  const missing = missingLoginSettings(c.env);
  if (missing.length) return signInSetupRequired(c, missing);
  const state = c.req.query("state");
  const flow = await takeFlow<OAuthFlow>(c, "login", state);
  const tokens = await exchange(await loginConfig(c.env), new URL(c.req.url), flow, state!);
  const claims = tokens.claims();
  const owner = c.env.LOGIN_OWNER_SUBJECT?.trim();
  const profile = claims?.iss === cloudflareLoginIssuer && claims.sub === owner ? await cloudflareUserProfile(tokens) : null;
  if (!profile || profile.id !== owner) {
    throw new MailcpError("PERMISSION_DENIED", "Only the instance owner can sign in.");
  }
  const storage = new Accounts(c.env);
  await startSession(c, await storage.identify(cloudflareLoginIssuer, profile.id, profile.displayName));
  const resume = flow.resume?.startsWith(oauthPagePath + "?") || /^\/accounts\/new\/(gmail|outlook|imap)$/.test(flow.resume ?? "") ? flow.resume! : "/";
  return c.redirect(resume, 303);
});

app.post("/auth/logout", async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody();
  csrf(c, current, form.csrf);
  await logout(c, current);
  return c.redirect("/", 303);
});

app.get(oauthPagePath, async c => {
  const api = authorizationServer(c.env).getOAuthApi(c.env);
  let request;
  try { request = await api.parseAuthRequest(c.req.raw); }
  catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    invalid("The OAuth request could not be verified.");
  }
  if (!request.codeChallenge || request.codeChallengeMethod !== "S256") invalid("A PKCE S256 code challenge is required.");
  const current = await session(c);
  if (!current) return login(c, `${oauthPagePath}${new URL(c.req.url).search}`);
  const accounts = (await new Accounts(c.env).list(current.user_id, "", -1)).filter(item => item.status === "active");
  const description = await api.describeConsent(request);
  const consent = await api.beginConsent(request);
  const redirect = new URL(request.redirectUri);
  const requested = consentScopes(request.scope);
  const page = pageData(c, { page: "consent", client: description.clientName, redirectHost: redirect.host,
    handle: consent.handle, requested, accounts: accounts.map(account => ({
      id: account.id, address: account.address, provider: account.provider, available: availableScopes(account, requested), senders: senderAddresses(account),
    })) }, current);
  const headers = new Headers(consent.headers);
  headers.set("content-type", "application/json");
  return c.body(JSON.stringify(page), { headers });
});

app.post(oauthPagePath, async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody({ all: true });
  csrf(c, current, form.csrf);
  const api = authorizationServer(c.env).getOAuthApi(c.env);
  const handle = text(form.handle);
  if (form.decision === "deny") {
    const denied = await api.denyConsent(c.req.raw, handle);
    return new Response(null, { status: 303, headers: denied.headers });
  }
  if (form.decision !== "allow") invalid("Select an authorization decision.");
  const approved = await api.approveConsent(c.req.raw, handle);
  const redirectUris = (c.env.MCP_REDIRECT_URIS ?? "").split(",").map(value => value.trim()).filter(Boolean);
  if (redirectUris.length && !redirectUris.includes(approved.request.redirectUri)) throw new MailcpError("PERMISSION_DENIED", "The OAuth redirect is not approved.");
  const storage = new Accounts(c.env);
  const accounts = await storage.list(current.user_id, "", -1);
  const { matrix, globalScopes, futureScopes, policy } = consentMatrix(form, accounts, consentScopes(approved.request.scope), new References(c.env.SIGNING_KEY));
  const approvedScopes = [connectScope, ...new Set([...matrix.map(item => item.scope), ...(futureScopes ?? [])])];
  const client = await api.describeConsent(approved.request);
  const identity = await storage.createGrant(current.user_id, approved.request.clientId, matrix, client.clientName, globalScopes,
    futureScopes ? { scopes: futureScopes, accounts } : undefined, policy);
  try {
    const result = await api.completeAuthorization({
      request: approved.request, userId: current.user_id, metadata: { mailcp: identity.grantId },
      props: identity, scope: approvedScopes, revokeExistingGrants: false,
    });
    const headers = new Headers(approved.headers);
    headers.set("location", result.redirectTo);
    return new Response(null, { status: 303, headers });
  } catch (error) {
    await storage.revoke(current.user_id, identity.grantId);
    throw error;
  }
});

app.get("/", async c => {
  const current = await session(c);
  if (!current) {
    const missing = missingLoginSettings(c.env);
    if (missing.length) return signInSetupRequired(c, missing, 200);
    return c.json(pageData(c, { page: "sign-in" }));
  }
  const storage = new Accounts(c.env);
  const [accounts, clients] = await Promise.all([storage.list(current.user_id, "", -1),
    activeGrantIds(c.env, current.user_id).then(refs => storage.clients(current.user_id, refs))]);
  return c.json(pageData(c, { page: "home", clients, accounts: accounts.map(account => ({
    id: account.id, address: account.address, display_name: account.display_name, provider: account.provider, status: account.status,
    scopes: availableScopes(account), aliasCount: account.settings.aliases.length,
  })) }, current));
});

function accountProvider(value: string | undefined) {
  const provider = providerType.safeParse(value);
  if (!provider.success) missing();
  return provider.data;
}

const providerScopes: SetupScopes = {
  gmail: editableAccountScopes("gmail"), outlook: editableAccountScopes("outlook"), imap: editableAccountScopes("imap"),
};

app.get("/accounts/new/:provider?", async c => {
  const selection = c.req.param("provider");
  const provider = selection ? accountProvider(selection) : "gmail";
  const current = await session(c);
  if (!current) return login(c, c.req.path);
  const draft = await mailboxRetry(c, current);
  const setup = draft && { address: draft.address, policy: mailboxPolicy(provider, draft.settings), message: draft.message };
  return c.json(pageData(c, { page: "new-account", provider, available: providerScopes[provider], providerScopes, setup }, current));
});

app.post("/accounts/new/:provider?", async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody({ all: true });
  csrf(c, current, form.csrf);
  const provider = accountProvider(c.req.param("provider") ?? (typeof form.provider === "string" ? form.provider : undefined));
  const address = parseMailboxAddress(form.address);
  const permissions = parseAccountPermissions(form, provider);
  const settings = accountSettings({ permissions });
  if (form.permissions_mode === "account") settings.policy = submittedMailboxPolicy(form, provider, new References(c.env.SIGNING_KEY), settings);
  const storage = new Accounts(c.env);
  if (provider === "imap") {
    if (!settings.policy) invalid("Select account permissions.");
    await storage.limit(`bind:${current.user_id}`, 8);
    await saveImap(c.env, current.user_id, form, { displayName: null, settings });
    return c.redirect("/", 303);
  }
  const hasPermission = !!settings.policy || accountPermissionsFor(provider).some(permission => permissions[permission]);
  if (!hasPermission || !upstreamOAuthAvailable(c.env, provider)) {
    const error = hasPermission ? (provider === "gmail" ? "googleUnavailable" : "microsoftUnavailable") : "selectPermission";
    return c.json(pageData(c, { page: "new-account", provider, available: providerScopes[provider], providerScopes,
      setup: { address, policy: mailboxPolicy(provider, settings), message: browserView(c).t.account[error] } }, current), hasPermission ? 503 : 400);
  }
  await storage.limit(`bind:${current.user_id}`, 8);
  return connectOAuth(c, current, provider, { displayName: null, settings }, address);
});

app.get("/accounts/:id", async c => {
  const current = await requireSession(c);
  const storage = new Accounts(c.env);
  const accountId = id(c.req.param("id"));
  const [{ user_id, external_key, ...account }, authorizedClients, draft] = await Promise.all([
    storage.account(current.user_id, accountId),
    activeGrantIds(c.env, current.user_id).then(refs => storage.authorizedClientCount(current.user_id, accountId, refs)), mailboxRetry(c, current),
  ]);
  if (draft) {
    account.settings = draft.settings;
    account.display_name = draft.displayName;
    account.auth_version = draft.version ?? account.auth_version;
  }
  return c.json(pageData(c, { page: "account", account, policy: mailboxPolicy(account.provider, account.settings, account.config),
    available: editableAccountScopes(account.provider, account.config), authorizedClients, saved: c.req.query("saved") === "1",
    recoveryError: draft?.message }, current));
});

app.post("/accounts/:id", async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody({ all: true });
  csrf(c, current, form.csrf);
  const storage = new Accounts(c.env);
  const account = await storage.account(current.user_id, id(c.req.param("id")));
  const newEditor = form.permissions_mode === "account";
  if (!settingsMatch(form, account.auth_version, account.settings_updated_at, newEditor)) {
    throw new MailcpError("CONFLICT", "The account changed. Reload the page.");
  }
  const fields = parseAccountSettings(form, account.provider);
  if (newEditor) fields.settings.policy = submittedMailboxPolicy(form, account.provider, new References(c.env.SIGNING_KEY), fields.settings, account);
  else if (account.settings.policy) fields.settings.policy = account.settings.policy;
  await storage.limit(`edit:${current.user_id}`, 30);
  if (account.provider !== "imap") return saveOAuth(c, current, account, fields);
  await saveImap(c.env, current.user_id, form, fields, account);
  return c.redirect(`/accounts/${account.id}?saved=1`, 303);
});

app.post("/auth/outlook/device", async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody();
  csrf(c, current, form.csrf);
  return finishOutlookDevice(c, current, text(form.flow), form.decision === "cancel");
});

app.get("/auth/provider/callback", async c => {
  const current = await requireSession(c);
  const state = c.req.query("state");
  const flow = await takeFlow<OAuthFlow>(c, "upstream", state);
  if (flow.userId !== current.user_id || !flow.provider) throw new MailcpError("PERMISSION_DENIED", "Return to the browser that started this connection.");
  try {
    if (c.req.query("error")) throw new MailcpError("REAUTH_REQUIRED", "Mailbox authorization did not complete. Try again.");
    const tokens = await exchange(await upstreamConfig(c.env, flow.provider), new URL(c.req.url), flow, state!);
    await finishOAuth(c.env, current.user_id, flow, tokens);
  } catch (error) {
    return recoverMailbox(c, current, flow, error);
  }
  return c.redirect(flow.account ? `/accounts/${flow.account.id}?saved=1` : "/", 303);
});

app.post("/accounts/:id/disconnect", async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody();
  csrf(c, current, form.csrf);
  const storage = new Accounts(c.env);
  const account = await storage.account(current.user_id, id(c.req.param("id")));
  const credential = account.status !== "disabled" ? await storage.credential(account, await storage.stored(account.id)).catch(() => undefined) : undefined;
  await storage.disconnect(current.user_id, account.id);
  if (credential) await revokeUpstream(c.env, account, credential).catch(() => {});
  return c.redirect("/", 303);
});

app.get("/clients/:id", async c => {
  const current = await requireSession(c);
  const grantId = id(c.req.param("id"));
  const grants = await new Accounts(c.env).clientAuthorizations(current.user_id, grantId, await activeGrantIds(c.env, current.user_id));
  if (grants.length === 1) return c.redirect(`/clients/${grants[0]!.id}/permissions`);
  return c.json(pageData(c, { page: "client", grants }, current));
});

async function editableGrant(c: AuthContext, storage: Accounts, userId: string) {
  const grantId = id(c.req.param("id"));
  return storage.clientGrant(userId, grantId, await activeGrantIds(c.env, userId));
}

app.get("/clients/:id/permissions", async c => {
  const current = await requireSession(c);
  const storage = new Accounts(c.env);
  const [grant, accounts] = await Promise.all([
    editableGrant(c, storage, current.user_id), storage.list(current.user_id, "", -1),
  ]);
  const active = accounts.filter(account => account.status === "active");
  const refs = new References(c.env.SIGNING_KEY);
  return c.json(pageData(c, { page: "permissions", grant, globalAvailable: globalGrantScopes(active, grant),
    saved: c.req.query("saved") === "1", legacyConfirmSend: c.env.SEND_CONFIRMATION !== "false", accounts: active.map(account => ({
      id: account.id, address: account.address, provider: account.provider, auth_version: account.auth_version,
      available: availableScopes(account), globalRules: accountFolderRules(grant.folderPolicy.global, account.id, refs), senders: senderAddresses(account),
      accountPolicy: account.settings.policy,
    })) }, current));
});

app.get("/accounts/:id/permission-folders", async c => {
  const current = await requireSession(c);
  const ctx = new Context(c.env, { userId: current.user_id, grantId: "", version: 0, scopes: new Map() });
  const account = await ctx.accounts.account(current.user_id, id(c.req.param("id")));
  if (account.status !== "active") missing("The requested account is unavailable.");
  const rawCursor = c.req.query("cursor");
  const binding = ctx.binding("permission-folders", undefined, [account]);
  const cursor = ctx.refs.position<string | undefined>(rawCursor, binding, undefined);
  const page = await ctx.mail(account, provider => provider.listFolders({ recursive: true, limit: 100, cursor }));
  c.header("Cache-Control", "private, no-store");
  return c.json({ folders: page.items.filter(folder => folder.type !== "virtual" || folder.role === "archive")
    .map(folder => ({ id: folder.id, name: folder.path ?? folder.name })),
    cursor: page.cursor ? ctx.refs.cursor(binding, page.cursor) : undefined });
});

app.post("/clients/:id/permissions", async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody({ all: true });
  csrf(c, current, form.csrf);
  const storage = new Accounts(c.env);
  if (form.permissions_mode === "bulk") {
    const [grant, accounts] = await Promise.all([
      editableGrant(c, storage, current.user_id), storage.list(current.user_id, "", -1),
    ]);
    const active = accounts.filter(account => account.status === "active");
    if (!settingsMatch(form, grant.revision, grant.updatedAt) || form.account_snapshot !== JSON.stringify(accountSnapshot(active))) {
      throw new MailcpError("CONFLICT", "Permissions changed. Reload the page.");
    }
    const { global, selected, removed, policy, includeFuture } = bulkPermissionChange(form, active, grant, new References(c.env.SIGNING_KEY));
    await storage.updateGrantPermissions(current.user_id, grant, active, global, selected, removed, policy, includeFuture);
    return c.redirect(`/clients/${grant.id}/permissions?saved=1`, 303);
  }
  const [grant, account] = await Promise.all([
    editableGrant(c, storage, current.user_id), storage.account(current.user_id, id(form.account_id)),
  ]);
  if (!settingsMatch(form, grant.revision, grant.updatedAt)) throw new MailcpError("CONFLICT", "Permissions changed. Reload the page.");
  if (grant.folderPolicy.actions || Object.keys(grant.folderPolicy.global ?? {}).length || Object.keys(grant.folderPolicy.accounts ?? {}).length) {
    throw new MailcpError("CONFLICT", "Permissions changed. Reload the page.");
  }
  if (account.status !== "active" || form.account_revision !== String(account.auth_version)) {
    throw new MailcpError("CONFLICT", "The account changed. Reload the page.");
  }
  const currentScopes = new Set(grant.permissions.filter(item => item.accountId === account.id).map(item => item.scope));
  const { selected, removed } = clientPermissionChange(form, account, currentScopes);
  await storage.updateClientPermissions(grant, account, selected, removed);
  return c.redirect(`/clients/${grant.id}/permissions?saved=1`, 303);
});

app.post("/clients/revoke", async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody();
  csrf(c, current, form.csrf);
  const clientId = text(form.client_id, 2048);
  const revoked = await new Accounts(c.env).revokeClient(current.user_id, clientId);
  const api = authorizationServer(c.env).getOAuthApi(c.env);
  for (let index = 0; index < revoked.length; index += 20) {
    await Promise.allSettled(revoked.slice(index, index + 20).flatMap(grant => grant.oauth_grant_ref
      ? [api.revokeGrant(grant.oauth_grant_ref, current.user_id)] : []));
  }
  return c.redirect("/", 303);
});

app.post("/clients/:id/revoke", async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody();
  csrf(c, current, form.csrf);
  const revoked = await new Accounts(c.env).revoke(current.user_id, id(c.req.param("id")));
  if (!revoked) missing("The client authorization is unavailable.");
  if (revoked.oauth_grant_ref) {
    const api = authorizationServer(c.env).getOAuthApi(c.env);
    await api.revokeGrant(revoked.oauth_grant_ref, current.user_id).catch(() => {});
  }
  return c.redirect("/#clients-heading", 303);
});

app.get("/resource/:id", async c => {
  const current = await requireSession(c);
  const bucket = temporaryBucket(c.env);
  const resource = id(c.req.param("id"));
  const row = await c.env.DB.prepare(`SELECT r.id,r.name,r.size,r.source_ref,r.account_id,r.permission_revision,r.job_id,r.stored_at,r.retained_until,
    g.id AS grant_id, g.version,g.oauth_grant_ref
    FROM attachment_resources r JOIN grants g ON g.id=r.grant_id
    JOIN accounts a ON a.id=r.account_id
    WHERE r.id=? AND r.user_id=? AND r.purpose='download' AND r.retained_until>? AND g.revoked_at IS NULL AND a.status='active'
    AND (r.job_id IS NULL OR EXISTS (SELECT 1 FROM jobs j WHERE j.id=r.job_id AND j.state='completed' AND j.approved_result IS NOT NULL))
    AND g.permission_revision=r.permission_revision AND a.auth_version=r.account_version
    AND ${mailAccounts}
    AND EXISTS (SELECT 1 FROM grant_accounts p WHERE p.grant_id=g.id AND p.account_id=a.id AND p.scope='mail.read')`)
    .bind(resource, current.user_id, now(), ...providerKinds)
    .first<{ id: string; name: string; size: number; source_ref: string | null; account_id: string; grant_id: string; job_id: string | null;
      stored_at: number | null; retained_until: number; version: number; permission_revision: number; oauth_grant_ref: string | null }>();
  if (!row?.oauth_grant_ref || !await activeGrant(c.env, current.user_id, row.oauth_grant_ref)) missing("The attachment link expired or is unavailable.");
  const access = await new Accounts(c.env).access({ userId: current.user_id, grantId: row.grant_id, version: row.version });
  if (row.permission_revision !== access.permissionRevision || !access.scopes.get(row.account_id)?.has("mail.read")) missing("The attachment link expired or is unavailable.");
  const ctx = new Context(c.env, access);
  const account = await ctx.require(row.account_id, ["mail.read"]);
  if (ctx.folderRules(account, "read").length) {
    if (!row.source_ref) missing("The attachment link expired or is unavailable.");
    const target = ctx.parse(row.source_ref, "message", account.id);
    await ctx.mail(account, provider => ctx.checkMessage(account, provider, target));
  }
  if (row.retained_until <= now()) missing("The attachment link expired or is unavailable.");
  const object = await downloadObject(bucket, row);
  if (!object) missing();
  return new Response(object.body, { headers: {
    "content-type": "application/octet-stream", "content-length": String(row.size), "cache-control": "private, no-store",
    "content-disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(row.name).replaceAll("'", "%27")}`,
    "x-content-type-options": "nosniff",
  } });
});

async function confirmationJob(c: AuthContext, userId: string, jobId: string) {
  await expireApprovals(c.env.DB, now(), jobId);
  const result = await c.env.DB.prepare(`SELECT j.*,g.client_name
    FROM jobs j JOIN grants g ON g.id=j.grant_id AND g.version=j.grant_version
    WHERE j.id=? AND j.user_id=? AND j.approval_review IS NOT NULL AND g.revoked_at IS NULL`)
    .bind(jobId, userId).first<JobRow & { client_name: string | null }>();
  if (!result) missing("The approval is unavailable.");
  return result;
}

app.get("/confirm/:id", async c => {
  const current = await session(c);
  if (!current) return c.json(pageData(c, { page: "confirmation-sign-in" }));
  const row = await confirmationJob(c, current.user_id, id(c.req.param("id")));
  if (row.approval_review === "expired") return c.json(pageData(c, { page: "confirmation-expired" }, current));
  if (row.state === "cancelled") return c.json(pageData(c, { page: "confirmation-denied" }, current));
  if (row.state === "failed" || row.state === "partial_failed") {
    return c.json(pageData(c, { page: "confirmation-failed", partial: row.state === "partial_failed" }, current));
  }
  if (!row.awaiting_approval) {
    return c.json(pageData(c, { page: "confirmation-result", followUp: isActive(row.state) || undefined }, current));
  }
  const context = await Context.job(c.env, identity(row), jobScopes(row));
  const store = new JobStore(context);
  const review = await store.approvalReview(row);
  const requestedPage = Number(c.req.query("page") ?? 1);
  const targets = row.selection_id && "operation" in review
    ? await store.reviewTargets(row, Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1)
    : undefined;
  return c.json(pageData(c, { page: "confirmation", client: row.client_name ?? undefined,
    reviewKey: store.approvalKey(row), preview: await confirmationPreview(context, review, targets) }, current));
});

app.post("/confirm/:id", async c => {
  const current = await requireSession(c);
  const form = await c.req.parseBody();
  csrf(c, current, form.csrf);
  const row = await confirmationJob(c, current.user_id, id(c.req.param("id")));
  if (!row.awaiting_approval) return c.redirect(c.req.path, 303);
  const store = new JobStore(await Context.job(c.env, identity(row), jobScopes(row)));
  if (form.review !== store.approvalKey(row)) return c.redirect(c.req.path, 303);
  if (form.decision === "deny") {
    await store.deny(row);
  } else if (form.decision === "approve") {
    const approved = await store.approve(row);
    if (approved && c.req.header("x-mailcp-navigation") === "1") {
      return c.json(pageData(c, { page: "confirmation-result", followUp: true }, current));
    }
  } else invalid("Select a confirmation decision.");
  return c.redirect(c.req.path, 303);
});

export { app as admin };
