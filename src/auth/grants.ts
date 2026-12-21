import type { GrantSummary } from "@cloudflare/workers-oauth-provider";
import { allReadOnlyMcpPath, mcpResource, type AuthEnv } from "../env.ts";

// workers-oauth-provider 1.4 stores grants under this key and exposes no single-grant lookup.
export function grantKey(userId: string, grantId: string) {
  return `grant:${userId}:${grantId}`;
}

export function usableGrant(grant: GrantSummary | null, userId: string, grantId: string, audiences: string[], now: number) {
  if (grant?.id !== grantId || grant.userId !== userId || grant.expiresAt && grant.expiresAt * 1000 <= now) return false;
  const resources = typeof grant.resource === "string" ? [grant.resource] : grant.resource;
  return resources?.some(resource => audiences.includes(resource)) === true;
}

export async function activeGrant(env: AuthEnv, userId: string, oauthGrantId: string) {
  const grant = await env.OAUTH_KV.get<GrantSummary>(grantKey(userId, oauthGrantId), "json");
  return usableGrant(grant, userId, oauthGrantId, [mcpResource(env), mcpResource(env, allReadOnlyMcpPath)], Date.now());
}
