import { OAuthResourceServer, insufficientScope } from "@cloudflare/workers-oauth-provider";
import { admin } from "../admin/app.ts";
import { authorizationServer, connectClientGrant } from "../auth/server.ts";
import { connectScope, type GrantIdentity } from "../domain/scopes.ts";
import { MailcpError, publicError } from "../domain/errors.ts";
import { adminApiPath, adminOrigin, allReadOnlyMcpPath, mcpPath, mcpResource, type McpPath, type ResourceEnv } from "../env.ts";
import { mcp } from "../mcp/server.ts";
import { Accounts } from "../storage/accounts.ts";
import { cleanDownloads, uploadFile } from "../storage/resources.ts";
import { Context } from "../services/context.ts";
import { maintain } from "../workflows/maintenance.ts";
export { MailcpWorkflow } from "../workflows/workflow.ts";

function resourceServer(env: ResourceEnv, path: McpPath) {
  const allReadOnlyHints = path === allReadOnlyMcpPath;
  return new OAuthResourceServer<ResourceEnv, GrantIdentity>({
    resourceMetadata: { resource: mcpResource(env, path), authorization_servers: [new URL(env.PUBLIC_ORIGIN).origin] },
    requiredScopes: [connectScope],
    validateToken: (bindings) => (resource, token) => authorizationServer(bindings).validateToken<GrantIdentity>(resource, token, bindings),
    handler: {
      async fetch(request, bindings, execution) {
        if (!execution.auth.scope.includes(connectScope)) return insufficientScope(execution.auth, [connectScope]);
        const traceId = crypto.randomUUID();
        try {
          const props = execution.props;
          if (!props || props.userId !== execution.auth.userId) throw new MailcpError("UNAUTHENTICATED", "The authorization is invalid.");
          const accounts = new Accounts(bindings);
          const clientId = execution.auth.clientId;
          const result = await accounts.access(props, clientId, execution.auth.scope);
          await accounts.limit(`grant:${result.userId}:${result.grantId}`, 180);
          await accounts.limit(`user:${result.userId}`, 300);
          const context = new Context(bindings, result, traceId);
          if (new URL(request.url).pathname === path + "/files") {
            if (result.oauthConnectionPending) throw new MailcpError("UNAUTHENTICATED", "Finish the MCP connection before uploading files.");
            return await uploadFile(context, request);
          }
          if (result.oauthConnectionPending) {
            if (!clientId) throw new MailcpError("UNAUTHENTICATED", "The authorization is invalid.");
            const connect = () => connectClientGrant(bindings, props, clientId, execution.auth.audience, execution);
            return await mcp(context, request, execution, allReadOnlyHints, connect);
          }
          return mcp(context, request, execution, allReadOnlyHints);
        } catch (error) {
          const result = publicError(error, traceId);
          const status = result.code === "UNAUTHENTICATED" ? 401 : result.code === "PERMISSION_DENIED" ? 403 : result.code === "RATE_LIMITED" ? 429
            : result.code === "INVALID_ARGUMENT" ? 400 : result.code === "PAYLOAD_TOO_LARGE" ? 413 : 503;
          return Response.json(result, { status, headers: result.retry_after ? { "retry-after": String(result.retry_after) } : undefined });
        }
      },
    },
  });
}

async function adminRequest(request: Request, env: ResourceEnv, execution: ExecutionContext, url: URL) {
  url.pathname = url.pathname.slice(adminApiPath.length) || "/";
  const response = await admin.fetch(new Request(url, request), env, execution);
  const location = response.headers.get("location");
  if (request.headers.get("x-mailcp-navigation") !== "1" || response.status < 300 || response.status >= 400 || !location) return response;
  const headers = new Headers(response.headers);
  headers.delete("location");
  headers.set("cache-control", "no-store");
  return Response.json({ location }, { headers });
}

export default {
  async fetch(request, env, execution) {
    const url = new URL(request.url);
    const { origin: host, pathname } = url;
    const publicOrigin = new URL(env.PUBLIC_ORIGIN).origin;
    const browserOrigin = adminOrigin(env);
    if (pathname === adminApiPath || pathname.startsWith(adminApiPath + "/")) {
      if (host !== browserOrigin) return new Response("Not found.", { status: 404 });
      return adminRequest(request, env, execution, url);
    }
    if (host !== publicOrigin) return new Response("Unknown host.", { status: 404 });
    if (pathname === "/healthz" && request.method === "GET") return Response.json({ status: "ok" });
    const metadata = "/.well-known/oauth-protected-resource";
    const path = pathname === allReadOnlyMcpPath || pathname === allReadOnlyMcpPath + "/files" || pathname === metadata + allReadOnlyMcpPath ? allReadOnlyMcpPath : mcpPath;
    if (pathname !== path && pathname !== path + "/files" && pathname !== metadata && pathname !== metadata + path) {
      return authorizationServer(env).fetch(request, env, execution);
    }
    const origin = request.headers.get("origin");
    const allowed = new Set([host, ...(env.MCP_ALLOWED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean)]);
    if (origin && !allowed.has(origin)) return new Response("Unknown origin.", { status: 403 });
    const cors = origin ? { "access-control-allow-origin": origin, "access-control-expose-headers": "WWW-Authenticate, MCP-Protocol-Version, MCP-Session-Id", vary: "Origin" } : undefined;
    if (request.method === "OPTIONS" && cors) {
      return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID" } });
    }
    const response = await resourceServer(env, path).fetch(request, env, execution);
    if (!cors) return response;
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(cors)) headers.set(name, value);
    return new Response(response.body, { status: response.status, headers });
  },
  async scheduled(event, env) {
    if (event.cron === "17 * * * *") await maintain(env);
    if (event.cron === "*/15 * * * *" && env.TEMP) await cleanDownloads(env.DB, env.TEMP, Date.now(), false);
    if (event.cron === "43 2 * * *") await authorizationServer(env).purgeExpiredData(env);
  },
} satisfies ExportedHandler<ResourceEnv>;
