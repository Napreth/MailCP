import { OAuthAuthorizationServer, OAuthError, type GrantSummary } from "@cloudflare/workers-oauth-provider";
import { adminOrigin, allReadOnlyMcpPath, mcpResource, oauthPagePath, oauthRegisterPath, oauthTokenPath, type AuthEnv } from "../env.ts";
import { connectScope, scopes, type GrantIdentity } from "../domain/scopes.ts";
import { Accounts } from "../storage/accounts.ts";

export function authorizationServer(env: AuthEnv) {
  const enabled = env.ALLOW_DYNAMIC_CLIENTS === "true";
  const resource = mcpResource(env);
  return new OAuthAuthorizationServer<AuthEnv>({
    issuer: new URL(env.PUBLIC_ORIGIN).origin, resources: [resource, mcpResource(env, allReadOnlyMcpPath)], defaultResource: resource,
    authorizeEndpoint: new URL(oauthPagePath, adminOrigin(env)).href,
    tokenEndpoint: oauthTokenPath,
    clientRegistrationEndpoint: enabled ? oauthRegisterPath : undefined,
    clientIdMetadataDocumentEnabled: env.ALLOW_CLIENT_METADATA === "true",
    accessTokenTTL: 900, refreshTokenTTL: 30 * 86_400, scopesSupported: [connectScope, ...scopes, "offline_access"],
    clientRegistrationCallback: ({ clientMetadata }) => {
      const allowed = new Set((env.MCP_REDIRECT_URIS ?? "").split(",").map(value => value.trim()).filter(Boolean));
      const urls = clientMetadata.redirect_uris;
      if (!enabled || !Array.isArray(urls) || !urls.length || urls.some(uri => typeof uri !== "string" || !allowed.has(uri))) {
        return { code: "invalid_redirect_uri", description: "Register a redirect URI configured for this deployment." };
      }
    },
    tokenExchangeCallback: async (request) => {
      const identity = request.props as GrantIdentity | undefined;
      const storage = new Accounts(request.env);
      const grant = identity && await storage.grant(request.userId, identity.grantId);
      if (!identity || identity.userId !== request.userId || grant?.client_id !== request.clientId
        || !request.requestedScope.includes(connectScope) || !await storage.linkGrant(identity, request.grantId, request.resource)) {
        throw new OAuthError("invalid_grant", { description: "The account grant is unavailable." });
      }
    },
  });
}

// workers-oauth-provider 1.4 stores grants under this key and exposes no single-grant lookup.
function grantKey(userId: string, grantId: string) {
  return `grant:${userId}:${grantId}`;
}

function usableGrant(grant: GrantSummary | null, userId: string, grantId: string, audiences: string[], now: number) {
  if (grant?.id !== grantId || grant.userId !== userId || grant.expiresAt && grant.expiresAt * 1000 <= now) return false;
  const resources = typeof grant.resource === "string" ? [grant.resource] : grant.resource;
  return resources?.some(resource => audiences.includes(resource)) === true;
}

export async function activeGrant(env: AuthEnv, userId: string, oauthGrantId: string) {
  const grant = await env.OAUTH_KV.get<GrantSummary>(grantKey(userId, oauthGrantId), "json");
  return usableGrant(grant, userId, oauthGrantId, [mcpResource(env), mcpResource(env, allReadOnlyMcpPath)], Date.now());
}

export async function connectClientGrant(env: AuthEnv, identity: GrantIdentity, clientId: string, resource: string, execution: ExecutionContext) {
  const accounts = new Accounts(env);
  const replace = env.ALLOW_CLIENT_METADATA !== "true" || !/^https:\/\//i.test(clientId);
  const matching: string[] = [];
  let unsettled = false;
  if (replace) {
    const refs = await accounts.legacyGrantRefs(identity.userId, clientId, identity.grantId);
    for (let offset = 0; offset < refs.length; offset += 100) {
      const batch = refs.slice(offset, offset + 100);
      const keys = batch.map(ref => grantKey(identity.userId, ref));
      const grants = await env.OAUTH_KV.get<GrantSummary>(keys, "json").catch(() => null);
      for (const [index, key] of keys.entries()) {
        const grant = grants?.get(key);
        if (!grant) { unsettled = true; continue; }
        if (grant.userId !== identity.userId || grant.id !== batch[index] || grant.clientId !== clientId) continue;
        const audience = grant.resource ?? mcpResource(env);
        if (audience === resource || Array.isArray(audience) && audience.length === 1 && audience[0] === resource) matching.push(grant.id);
      }
    }
  }
  const retired = await accounts.connectGrant(identity, clientId, resource, replace, matching, unsettled ? Date.now() + 60_000 : null);
  if (retired.length) {
    const api = authorizationServer(env).getOAuthApi(env);
    execution.waitUntil(Promise.allSettled(retired.map(ref => api.revokeGrant(ref, identity.userId))));
  }
}

export async function reconcileClientGrants(env: AuthEnv, execution: ExecutionContext) {
  const pending = await new Accounts(env).pendingOAuthReconciliations();
  await Promise.allSettled(pending.map(grant => connectClientGrant(env,
    { userId: grant.user_id, grantId: grant.id, version: grant.version }, grant.client_id, grant.oauth_resource, execution)));
}

export async function activeGrantIds(env: AuthEnv, userId: string) {
  const accounts = new Accounts(env);
  const linked = await accounts.linkedGrants(userId);
  const audiences = [mcpResource(env), mcpResource(env, allReadOnlyMcpPath)];
  const now = Date.now();
  const ids: string[] = [];
  const missing: string[] = [];
  const recovered: string[] = [];
  const revoke: string[] = [];
  for (let offset = 0; offset < linked.length; offset += 100) {
    const batch = linked.slice(offset, offset + 100);
    const records = await env.OAUTH_KV.get<GrantSummary>(batch.map(row => grantKey(userId, row.oauth_grant_ref)), "json");
    for (const row of batch) {
      const grant = records.get(grantKey(userId, row.oauth_grant_ref)) ?? null;
      if (usableGrant(grant, userId, row.oauth_grant_ref, audiences, now)) {
        ids.push(row.oauth_grant_ref);
        if (row.oauth_missing_at !== null) recovered.push(row.oauth_grant_ref);
      } else if (!grant || grant.id === row.oauth_grant_ref && grant.userId === userId && grant.expiresAt && grant.expiresAt * 1000 <= now) {
        if (row.oauth_missing_at === null) missing.push(row.oauth_grant_ref);
        else if (row.oauth_missing_at <= now - 3_600_000) revoke.push(row.oauth_grant_ref);
      }
    }
  }
  await accounts.reconcileGrants(userId, missing, recovered, revoke, now);
  return ids;
}
