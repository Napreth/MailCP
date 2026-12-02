import type { KeyEnv } from "./credentials/vault.ts";

export const mcpPath = "/mcp";
export const allReadOnlyMcpPath = "/mcp/all-read-only";
export const adminApiPath = "/api/admin";
export const oauthPagePath = "/oauth";
export const oauthTokenPath = "/api/oauth/token";
export const oauthRegisterPath = "/api/oauth/register";
export type McpPath = typeof mcpPath | typeof allReadOnlyMcpPath;

export function mcpResource(env: Pick<CommonEnv, "PUBLIC_ORIGIN">, path: McpPath = mcpPath) {
  return new URL(path, env.PUBLIC_ORIGIN).href;
}

export function adminOrigin(env: Pick<CommonEnv, "ADMIN_ORIGIN" | "PUBLIC_ORIGIN">) {
  return new URL(env.ADMIN_ORIGIN || env.PUBLIC_ORIGIN).origin;
}

export interface CommonEnv extends KeyEnv {
  DB: D1Database;
  TEMP?: R2Bucket;
  SIGNING_KEY: string;
  PUBLIC_ORIGIN: string;
  ADMIN_ORIGIN?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  MICROSOFT_AUTH_MODE?: "device" | "web";
  MICROSOFT_TENANT?: string;
}

export interface AuthEnv extends CommonEnv {
  OAUTH_KV: KVNamespace;
  LOGIN_CLIENT_ID?: string;
  LOGIN_OWNER_SUBJECT?: string;
  ALLOW_DYNAMIC_CLIENTS?: string;
  ALLOW_CLIENT_METADATA?: string;
  MCP_REDIRECT_URIS?: string;
}

export interface WorkflowParams { jobId: string }
export interface ResourceEnv extends AuthEnv {
  JOBS: Workflow<WorkflowParams>;
  SEND_CONFIRMATION?: string;
  MCP_ALLOWED_ORIGINS?: string;
}
