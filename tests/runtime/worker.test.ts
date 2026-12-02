import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, Client, PROTOCOL_VERSION_META_KEY, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Miniflare, convertV4MiniflareOptions, type V4WorkerOptions } from "miniflare";
import { calculatePKCECodeChallenge, randomPKCECodeVerifier } from "openid-client";
import { unstable_splitSqlQuery } from "wrangler";
import { Vault } from "../../src/credentials/vault.ts";
import { accountSettings } from "../../src/domain/account.ts";
import { References } from "../../src/domain/references.ts";
import { Accounts, accountSnapshot } from "../../src/storage/accounts.ts";
import { cleanDownloads } from "../../src/storage/resources.ts";
import type { PageData } from "../../src/admin/page-data.ts";
import { adminApiPath } from "../../src/env.ts";
import { renderPage } from "../../pages/ui/render.ts";

const issuer = "https://mailcp.localhost";
const adminSite = "https://mailcp-admin.localhost";
const identityIssuer = "https://dash.cloudflare.com";
const resource = `${issuer}/mcp`;
const redirect = "https://client.mailcp.test/callback";
const key = Buffer.alloc(32, 31).toString("base64url");
const refs = new References(key);
const bundle = new URL("../../.wrangler/build/mailcp/", import.meta.url);
const base = {
  name: "mailcp",
  compatibilityDate: "2026-11-27",
  compatibilityFlags: ["global_fetch_strictly_public"],
  modulesRoot: fileURLToPath(bundle),
  modules: [{ type: "ESModule", path: fileURLToPath(new URL("worker.js", bundle)) }],
  d1Databases: { DB: "mailcp-runtime" },
  r2Buckets: { TEMP: "mailcp-runtime" },
  kvNamespaces: { OAUTH_KV: "mailcp-runtime" },
  workflows: { JOBS: { name: "mailcp-jobs", className: "MailcpWorkflow" } },
  bindings: { PUBLIC_ORIGIN: issuer, DATA_KEYS: JSON.stringify({ 1: key }), DATA_KEY_VERSION: "1", SIGNING_KEY: key },
} satisfies V4WorkerOptions;

async function testClient(mf: Miniflare, browserOrigin = adminSite) {
  const worker = await mf.getWorker(base.name) as unknown as { fetch: typeof fetch };
  return {
    fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      const address = new URL(request.url);
      if (address.origin !== browserOrigin || address.pathname.startsWith("/api/")
          || address.pathname !== "/" && !/^\/(oauth|auth|accounts|clients|confirm|resource)(\/|$)/.test(address.pathname)) {
        return worker.fetch(request);
      }
      const api = new URL(adminApiPath + address.pathname + address.search, address);
      const response = await worker.fetch(new Request(api, request));
      if (!response.headers.get("content-type")?.includes("application/json")) return response;
      const data = await response.clone().json() as PageData;
      if (!data.page) return response;
      const headers = new Headers(response.headers);
      headers.set("content-type", "text/html; charset=UTF-8");
      return new Response(String(await renderPage(data, address)), { status: response.status, headers });
    },
  };
}

async function initializeDatabase(mf: Miniflare) {
  const db = await mf.getD1Database("DB", base.name);
  const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf8");
  await db.batch(unstable_splitSqlQuery(schema).map(statement => db.prepare(statement)));
  return db;
}

function secureCookie(response: Response, name: string) {
  const cookie = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`));
  assert.ok(cookie);
  const [pair, ...flags] = cookie.split("; ");
  for (const flag of ["Secure", "HttpOnly", "SameSite=Lax"]) assert.ok(flags.includes(flag));
  return pair;
}

test("workerd requires an owner and renders the chosen management language", async () => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...base, bindings: { ...base.bindings, LOGIN_CLIENT_ID: "mailcp-public-login-fixture" },
  }));
  try {
    const worker = await testClient(mf, issuer);
    const api = await worker.fetch(new URL("/api/admin/", issuer));
    assert.equal(api.headers.get("content-type"), "application/json");
    assert.deepEqual(await api.json(), { page: "setup", missing: ["LOGIN_OWNER_SUBJECT"], locale: "en" });
    const oversized = { method: "POST", duplex: "half" as const, body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const size of [30_000, 20_001]) controller.enqueue(new Uint8Array(size));
        controller.close();
      },
    }) };
    assert.equal((await worker.fetch(new URL("/api/admin/auth/logout", issuer), oversized)).status, 413);
    for (const path of ["/", "/auth/login", "/auth/login/callback"]) {
      const response = await worker.fetch(new URL(path, issuer), { redirect: "manual" });
      assert.equal(response.status, path === "/" ? 200 : 503);
      const page = await response.text();
      assert.match(page, /<code>LOGIN_OWNER_SUBJECT<\/code>/);
      assert.doesNotMatch(page, /LOGIN_CLIENT_ID/);
    }
    const headers = { "accept-language": "fr-FR, en-US;q=0.3, zh-HK;q=0.8" };
    const chinese = await worker.fetch(new URL("/", issuer), { headers });
    assert.equal(chinese.headers.get("content-language"), "zh-CN");
    assert.match(await chinese.text(), /<html lang="zh-CN">[\s\S]*需要配置登录/);
    const change = await worker.fetch(new URL("/?ui_lang=en", issuer), { headers, redirect: "manual" });
    assert.equal(change.status, 303);
    assert.equal(change.headers.get("location"), "/");
    const english = await worker.fetch(new URL("/", issuer), { headers: { ...headers, cookie: secureCookie(change, "mailcp_locale") } });
    assert.equal(english.headers.get("content-language"), "en");
    assert.match(await english.text(), /<html lang="en">[\s\S]*Sign-in setup required/);
  } finally {
    await mf.dispose();
  }
});

test("workerd single Worker OAuth, MCP SDK, D1 permissions, selections and Workflow", { timeout: 75_000 }, async () => {
  const sentMessages: string[] = [];
  let sendGate: Promise<void> | undefined;
  const folderLabels = [{ id: "INBOX", name: "Inbox", type: "system" }, { id: "TRASH", name: "Trash", type: "system" },
    { id: "Label_allowed", name: "Work", type: "user" }, { id: "Label_restricted", name: "Private", type: "user" }];
  const mailLabels = new Map([["fixture-work", ["INBOX", "Label_allowed"]], ["fixture-private", ["INBOX", "Label_restricted"]]]);
  const mailChanges: string[] = [];
  const crossMoveChanges: string[] = [];
  const original = (id: string) => `From: Example <source@example.net>\r\nTo: inbox@example.net\r\nSubject: ${id}\r\nDate: Mon, 30 Nov 2026 09:00:00 +0000\r\n\r\nOriginal body\r\n`;
  const searchTerm = "weekly report";
  const searchFixtures = new Map([
    ["fixture-work", original("fixture-work").replace("Original body", "The Weekly Report is ready")],
    ["fixture-private", original("fixture-private").replace("Original body", "Private weekly report")],
    ["fixture-header", original("fixture-header").replace("From: Example", "From: Weekly Report")],
    ["fixture-subject", original("fixture-subject").replace("Subject: fixture-subject", "Subject: Weekly Report")],
  ]);
  const gmailSearchFolders: (string | null)[] = [];
  const rawSearchReads: string[] = [];
  const unavailableMessages = new Set<string>();
  const outlookSearches: string[] = [];
  const outlookSends: unknown[] = [];
  let outlookDraftVersion = "reviewed";
  let outlookAttachmentName = "review.txt";
  let outlookForwards = 0;
  let rateLimitOutlook = false;
  const deletedFolders: string[] = [];
  const outlookFolders = new Map([["favorite-outlook-id", "favorites"], ["other-outlook-id", "Favorites"], ["localized-outlook-drafts", "Brouillons"]]);
  const outlookMessages = new Map([
    ["outlook-draft", { id: "outlook-draft", isDraft: true, parentFolderId: "localized-outlook-drafts" }],
    ["outlook-inbox", { id: "outlook-inbox", isDraft: false, parentFolderId: "outlook-inbox-id" }],
    ["outlook-favorite", { id: "outlook-favorite", isDraft: true, parentFolderId: "favorite-outlook-id" }],
    ["outlook-other", { id: "outlook-other", isDraft: true, parentFolderId: "other-outlook-id" }],
    ["outlook-missing", { id: "outlook-missing", isDraft: true, parentFolderId: "missing-outlook-id" }],
  ]);
  const mf = new Miniflare(convertV4MiniflareOptions({ ...base,
    bindings: {
      ...base.bindings, ADMIN_ORIGIN: adminSite, LOGIN_OWNER_SUBJECT: "local-test", ALLOW_DYNAMIC_CLIENTS: "true", MCP_REDIRECT_URIS: redirect,
      GOOGLE_CLIENT_ID: "gmail-fixture", GOOGLE_CLIENT_SECRET: "fixture",
      MICROSOFT_CLIENT_ID: "outlook-fixture", MICROSOFT_CLIENT_SECRET: "fixture",
    },
    outboundService: { node: async (request, response) => {
      const url = new URL(request.url!, `https://${request.headers.host}`);
      if (url.origin === "https://graph.microsoft.com") {
        assert.equal(request.headers.authorization, "Bearer outlook-folder-fixture");
        response.setHeader("content-type", "application/json");
        if (url.pathname === "/v1.0/me/sendMail") {
          assert.equal(request.method, "POST");
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          outlookSends.push(JSON.parse(Buffer.concat(chunks).toString()));
          response.statusCode = 202;
          response.end();
          return;
        }
        if (url.pathname === "/v1.0/me/messages/outlook-draft/forward") {
          assert.equal(request.method, "POST");
          outlookForwards++;
          response.statusCode = 202;
          response.end();
          return;
        }
        const file = { id: "review-file", name: outlookAttachmentName, contentType: "text/plain", size: 3 };
        if (url.pathname === "/v1.0/me/messages/outlook-draft/attachments") {
          response.end(JSON.stringify({ value: [file] }));
          return;
        }
        if (url.pathname === "/v1.0/me/messages/outlook-draft/attachments/review-file") {
          response.end(JSON.stringify({ ...file, contentBytes: "eHl6" }));
          return;
        }
        if (url.pathname === "/v1.0/me/messages/outlook-draft/attachments/review-file/$value") {
          response.setHeader("content-type", "text/plain");
          response.end("xyz");
          return;
        }
        if (url.pathname === "/v1.0/$batch") {
          assert.equal(request.method, "POST");
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          const { requests } = JSON.parse(Buffer.concat(chunks).toString()) as { requests: { id: string; method: string; url: string }[] };
          response.end(JSON.stringify({ responses: requests.map(entry => {
            assert.equal(entry.method, "GET");
            const path = new URL(entry.url, "https://graph.microsoft.com").pathname;
            const name = outlookFolders.get(path.split("/").at(-1)!);
            return { id: entry.id, status: name ? 200 : 404, headers: { "content-type": "application/json" }, body: { displayName: name } };
          }) }));
          return;
        }
        assert.equal(request.method, "GET");
        if (url.pathname === "/v1.0/me/mailFolders/drafts") response.end(JSON.stringify({ id: "localized-outlook-drafts" }));
        else if (url.pathname.startsWith("/v1.0/me/mailFolders/")) {
          const displayName = outlookFolders.get(url.pathname.split("/").at(-1)!);
          response.statusCode = displayName ? 200 : 404;
          response.end(JSON.stringify({ displayName }));
        } else if (url.pathname === "/v1.0/me/messages") {
          if (rateLimitOutlook) {
            response.statusCode = 429;
            response.setHeader("retry-after", "9");
            response.end();
            return;
          }
          const search = url.searchParams.get("$search");
          if (search) outlookSearches.push(JSON.parse(search));
          response.end(JSON.stringify({ value: ["outlook-favorite", "outlook-other", "outlook-missing"].map(id => outlookMessages.get(id)) }));
        }
        else {
          const match = /^\/v1\.0\/me\/messages\/(outlook-[a-z]+)$/.exec(url.pathname);
          assert.ok(match);
          assert.ok(outlookMessages.has(match[1]));
          response.end(JSON.stringify({ ...outlookMessages.get(match[1]), subject: "Fixture", changeKey: outlookDraftVersion,
            toRecipients: [{ emailAddress: { address: "review-recipient@mailcp.test" } }],
            body: { contentType: "text", content: "Graph draft body" } }));
        }
        return;
      }
      assert.equal(url.origin, "https://gmail.googleapis.com");
      if (url.pathname === "/gmail/v1/users/me/messages" && request.method === "POST") {
        assert.equal(request.headers.authorization, "Bearer gmail-destination-fixture");
        assert.equal(url.searchParams.get("internalDateSource"), "dateHeader");
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const { raw, labelIds } = JSON.parse(Buffer.concat(chunks).toString()) as { raw: string; labelIds: string[] };
        const message = Buffer.from(raw, "base64url").toString();
        const source = /^Subject: (fixture-cross-[a-z]+)\r?$/m.exec(message)?.[1];
        assert.ok(source);
        assert.equal(message, original(source));
        assert.deepEqual(labelIds, ["INBOX", "UNREAD", "STARRED"]);
        crossMoveChanges.push(`insert:${source}`);
        response.setHeader("content-type", "application/json");
        response.statusCode = source.endsWith("-reject") ? 400 : 200;
        response.end(JSON.stringify(source.endsWith("-reject") ? { error: { message: "Rejected by fixture" } } : { id: `moved-${source}` }));
        return;
      }
      if (url.pathname !== "/gmail/v1/users/me/messages/send") {
        const [kind, key, action] = url.pathname.replace("/gmail/v1/users/me/", "").split("/");
        response.setHeader("content-type", "application/json");
        if (kind === "labels") {
          if (request.method === "DELETE") deletedFolders.push(key);
          const label = folderLabels.find(label => label.id === key);
          response.end(JSON.stringify(key ? {
            ...label, messagesTotal: [...mailLabels.values()].filter(ids => ids.includes(key)).length,
          } : { labels: folderLabels }));
        } else if (!key) {
          const search = url.searchParams.get("q") === `"${searchTerm}"`;
          const folder = url.searchParams.get("labelIds");
          if (search) gmailSearchFolders.push(folder);
          const scoped = search || folder === "TRASH";
          const ids = [...mailLabels].filter(([id, labels]) =>
            (!search || searchFixtures.has(id)) && (!scoped || !folder || labels.includes(folder)));
          const offset = search ? Number(url.searchParams.get("pageToken") ?? 0) : 0;
          const limit = search ? Number(url.searchParams.get("maxResults")) : ids.length;
          response.end(JSON.stringify({ messages: ids.slice(offset, offset + limit).map(([id]) => ({ id })),
            nextPageToken: offset + limit < ids.length ? String(offset + limit) : undefined, resultSizeEstimate: ids.length }));
        } else if (request.method === "GET") {
          assert.ok(mailLabels.has(key));
          if (unavailableMessages.has(key)) {
            response.statusCode = 404;
            response.end(JSON.stringify({ error: { message: "Fixture message unavailable" } }));
            return;
          }
          let raw: string | undefined;
          const fixture = searchFixtures.get(key);
          if (url.searchParams.get("format") === "raw") {
            if (fixture) rawSearchReads.push(key);
            if (fixture || key.startsWith("fixture-cross-")) raw = Buffer.from(fixture ?? original(key)).toString("base64url");
          }
          response.end(JSON.stringify({ id: key, threadId: key, labelIds: mailLabels.get(key), raw,
            payload: { headers: [{ name: "Subject", value: /^Subject: (.+)\r?$/m.exec(fixture ?? "")?.[1] ?? key }] } }));
        } else if ((key.startsWith("fixture-cross-") || key === "fixture-trash-empty") && request.method === "DELETE") {
          assert.equal(request.headers.authorization, "Bearer gmail-send-fixture");
          assert.equal(action, undefined);
          assert.ok(mailLabels.has(key));
          if (key === "fixture-trash-empty") assert.ok(mailLabels.get(key)?.includes("TRASH"));
          else crossMoveChanges.push(`delete:${key}`);
          if (key.endsWith("-partial")) {
            response.statusCode = 403;
            response.end(JSON.stringify({ error: { message: "Fixture cannot delete" } }));
            return;
          }
          mailLabels.delete(key);
          response.statusCode = 204;
          response.end();
        } else {
          assert.equal(kind, "messages");
          assert.equal(request.method, "POST");
          assert.ok(!key.startsWith("fixture-cross-"), "A cross-mailbox move must not trash the original");
          mailChanges.push(`${key}/${action}`);
          response.end(JSON.stringify({ id: key }));
        }
        return;
      }
      assert.equal(url.pathname, "/gmail/v1/users/me/messages/send");
      assert.equal(request.method, "POST");
      assert.equal(request.headers.authorization, "Bearer gmail-send-fixture");
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const { raw } = JSON.parse(Buffer.concat(chunks).toString()) as { raw: string };
      await sendGate;
      sentMessages.push(Buffer.from(raw, "base64url").toString());
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: "sent-fixture" }));
    } },
  }));
  let client: Client | undefined;
  try {
    const worker = await testClient(mf);
    const db = await initializeDatabase(mf);
    const user = crypto.randomUUID();
    const other = crypto.randomUUID();
    const account = crypto.randomUUID();
    const inaccessible = crypto.randomUUID();
    const browser = crypto.randomUUID();
    const otherBrowser = crypto.randomUUID();
    const csrf = crypto.randomUUID();
    const now = Date.now();
    const config = JSON.stringify({ kind: "oauth", services: ["mail"], scopes: ["https://www.googleapis.com/auth/gmail.modify"] });
    await db.batch([
      db.prepare("INSERT INTO users (id,identity_issuer,identity_subject,status,created_at) VALUES (?,?,?,?,?),(?,?,?,?,?)")
        .bind(user, identityIssuer, "local-test", "active", now, other, identityIssuer, "other-test", "active", now),
      db.prepare(`INSERT INTO accounts (id,user_id,provider,external_key,address,config_json,status,created_at)
        VALUES (?,?,'gmail','local-test','test@mailcp.test',?,'active',?), (?,?,'gmail','other-test','other@mailcp.test',?,'active',?)`)
        .bind(account, user, config, now, inaccessible, other, config, now),
      db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").bind(refs.hash("session", browser), user, csrf, now + 600_000),
      db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").bind(refs.hash("session", otherBrowser), other, csrf, now + 600_000),
    ]);

    const health = await worker.fetch(`${issuer}/healthz`);
    assert.equal(health.status, 200);
    const oldHome = await worker.fetch(issuer, { redirect: "manual" });
    assert.equal(oldHome.status, 404);
    assert.equal((await worker.fetch(`${adminSite}/mcp`, { method: "POST" })).status, 404);
    const missingLoginClient = await worker.fetch(`${adminSite}/auth/login`, { redirect: "manual" });
    assert.equal(missingLoginClient.status, 503);
    const setup = await missingLoginClient.text();
    assert.match(setup, /<code>LOGIN_CLIENT_ID<\/code>/);
    assert.doesNotMatch(setup, /LOGIN_OWNER_SUBJECT/);
    const oldNonOwnerSession = await worker.fetch(`${adminSite}/`, { headers: { cookie: `mailcp_session=${otherBrowser}` } });
    assert.match(await oldNonOwnerSession.text(), /<code>LOGIN_CLIENT_ID<\/code>/);
    const authorizationServer = await worker.fetch(`${issuer}/.well-known/oauth-authorization-server`);
    assert.equal(authorizationServer.status, 200);
    const serverMetadata = await authorizationServer.json() as { issuer: string; authorization_endpoint: string; token_endpoint: string };
    assert.equal(serverMetadata.issuer, issuer);
    assert.equal(serverMetadata.authorization_endpoint, `${adminSite}/oauth`);
    assert.equal(serverMetadata.token_endpoint, `${issuer}/api/oauth/token`);
    assert.equal((await worker.fetch(`${issuer}/oauth/token`, { method: "POST" })).status, 404);
    assert.equal((await worker.fetch(`${adminSite}/api/admin/authorize`)).status, 404);
    const metadata = await worker.fetch(new URL("/.well-known/oauth-protected-resource/mcp", resource));
    assert.equal(metadata.status, 200);
    const discovery = await metadata.json() as { resource: string; authorization_servers: string[] };
    assert.equal(discovery.resource, resource);
    assert.deepEqual(discovery.authorization_servers, [issuer]);
    const denied = await worker.fetch(resource, { method: "POST" });
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate") ?? "", /resource_metadata/);

    const registration = await worker.fetch(`${issuer}/api/oauth/register`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        client_name: "MailCP local test", redirect_uris: [redirect], token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(registration.status, 201);
    const { client_id } = await registration.json() as { client_id: string };
    const verifier = randomPKCECodeVerifier();
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: redirect, resource, scope: "mcp", state: "mcp-test",
      code_challenge: await calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
    });
    const session = `mailcp_session=${browser}`;
    const oldConsent = await worker.fetch(`${issuer}/oauth?${query}`, { redirect: "manual" });
    assert.equal(oldConsent.status, 404);
    const languageChange = await worker.fetch(`${adminSite}/oauth?${query}&ui_lang=zh-CN`, { headers: { cookie: session }, redirect: "manual" });
    assert.equal(languageChange.status, 303);
    assert.equal(languageChange.headers.get("location"), `/oauth?${query}`);
    const consent = await worker.fetch(`${adminSite}/oauth?${query}`, { headers: { cookie: session }, redirect: "manual" });
    assert.equal(consent.status, 200);
    assert.equal(consent.headers.get("referrer-policy"), "no-referrer");
    const markup = await consent.text();
    assert.match(markup, /<details class="consent-group consent-global" name="consent-permissions" data-permission-panel open>\s*<summary>Permissions<\/summary>/);
    assert.match(markup, /<details class="consent-group" name="consent-permissions" data-permission-panel>/);
    for (const group of ["read", "write", "modify", "state", "move", "send", "purge", "folders", "labels"]) {
      const select = new RegExp('<select[^>]*name="global:group_' + group + '"[^>]*>([\\s\\S]*?)</select>').exec(markup)?.[1];
      assert.ok(select?.includes(group === "modify" ? 'value="only" selected' : 'value="on" selected'));
      const confirmation = new RegExp('name="global:confirm_' + group + '"[^>]*\\bchecked\\b');
      assert.equal(confirmation.test(markup), group === "send" || group === "purge");
    }
    assert.match(markup, /name="global:group_send"[^>]*>[\s\S]*?<option value="recipients"[^>]*>Specific recipients only<\/option>/);
    assert.doesNotMatch(markup, /send_whitelist|<option value="senders"/);
    assert.match(markup, /name="global:role_modify" value="drafts"\s+data-folder-role checked/);
    assert.doesNotMatch(markup, /Drafts only|name="global_scope"/);
    assert.doesNotMatch(markup, /<script\b/);
    assert.match(markup, /Use global settings/);
    assert.match(markup, /name="all_accounts"[^>]*>All accounts/);
    const handle = /name="handle" value="([^"]+)"/.exec(markup)?.[1];
    assert.ok(handle);
    const cookies = consent.headers.getSetCookie().map(cookie => cookie.split(";", 1)[0]);
    const form = new URLSearchParams({ csrf, handle, decision: "allow", permissions_mode: "account_defaults",
      account, inherit: account, known_account: account, permission: `${account}:mail.send` });
    for (const granted of ["account.read", "mail.modify"]) form.append("global_scope", granted);
    const approved = await worker.fetch(`${adminSite}/oauth`, { method: "POST", redirect: "manual",
      headers: { cookie: [session, ...cookies].join("; "), origin: adminSite }, body: form });
    const approvalStatus = approved.status;
    assert.equal(approvalStatus, 303, approvalStatus !== 303 ? await approved.text() : undefined);
    const callback = new URL(approved.headers.get("location")!);
    assert.equal(callback.searchParams.get("state"), "mcp-test");
    assert.equal(callback.searchParams.get("iss"), issuer);
    const code = callback.searchParams.get("code");
    assert.ok(code);
    const tokenResponse = await worker.fetch(`${issuer}/api/oauth/token`, { method: "POST", body: new URLSearchParams({
      grant_type: "authorization_code", client_id, code, redirect_uri: redirect, code_verifier: verifier, resource,
    }) });
    assert.equal(tokenResponse.status, 200);
    const { access_token: token, scope: tokenScope } = await tokenResponse.json() as { access_token: string; scope: string };
    assert.ok(token);
    assert.ok(!tokenScope.split(" ").includes("mail.send"));
    assert.ok(!tokenScope.split(" ").includes("mail.read"));
    const linked = await db.prepare("SELECT id FROM grants WHERE user_id=? AND revoked_at IS NULL").bind(user).first<string>("id");
    assert.ok(linked);
    await db.prepare("INSERT INTO grant_accounts(grant_id,account_id,user_id,scope,owner_added) VALUES (?,?,?,'mail.read',1)")
      .bind(linked, account, user).run();
    assert.equal((await worker.fetch(`${resource}/all-read-only`, { method: "POST", headers: {
      authorization: `Bearer ${token}`,
    } })).status, 401);

    client = new Client({ name: "mailcp-runtime", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
      authProvider: { token: async () => token }, fetch: async (input, init) => worker.fetch(input, init),
    }));
    const registered = (await client.listTools()).tools;
    assert.equal(registered.length, 36);
    assert.ok(registered.every(tool => tool.inputSchema.type === "object"));
    const listSchema = JSON.stringify(registered.find(tool => tool.name === "message_list")?.inputSchema);
    const searchSchema = JSON.stringify(registered.find(tool => tool.name === "message_search")?.inputSchema);
    assert.doesNotMatch(listSchema, /"(query|subject|confirmation_token)"\s*:/);
    assert.match(searchSchema, /"query"\s*:/);
    const trashTool = registered.find(tool => tool.name === "trash_empty");
    assert.match(trashTool?.description ?? "", /asynchronous job/);
    const trashOptions = trashTool?.inputSchema.properties?.options as { properties?: { execution?: { enum?: string[] } } } | undefined;
    assert.deepEqual(trashOptions?.properties?.execution?.enum, ["auto", "async"]);
    assert.ok(registered.every(tool => !JSON.stringify(tool.inputSchema).includes("confirmation_token")));
    assert.equal(registered.find(tool => tool.name === "message_send")?.annotations?.readOnlyHint, false);
    assert.equal(registered.find(tool => tool.name === "message_get")?.annotations?.readOnlyHint, false);
    assert.equal(registered.find(tool => tool.name === "message_search")?.annotations?.readOnlyHint, true);
    assert.equal(registered.find(tool => tool.name === "attachment_get")?.annotations?.readOnlyHint, false);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client!.callTool({ name, arguments: args });
      return { ...result, structuredContent: result.structuredContent as Record<string, unknown> | undefined };
    };
    const completedJob = async (jobId: unknown) => {
      for (let attempt = 0; attempt < 180; attempt++) {
        const job = await call("job_get", { job_id: jobId });
        if (!["queued", "running", "cancel_requested"].includes(String(job.structuredContent?.state))) return job;
        await setTimeout(45);
      }
      assert.fail("The approved job did not finish.");
    };
    const reviewKey = (markup: string) => {
      const key = /name="review" value="([^"]+)"/.exec(markup)?.[1];
      assert.ok(key, "The confirmation form has a review key.");
      return key;
    };
    const approveJob = async (url: string, key?: string) => {
      const review = key ?? reviewKey(await (await worker.fetch(url, { headers: { cookie: session } })).text());
      return worker.fetch(url, { method: "POST", headers: { origin: adminSite, cookie: session }, redirect: "manual",
        body: new URLSearchParams({ csrf, review, decision: "approve" }) });
    };
    const visible = await call("account_get", { account_id: account });
    assert.equal(visible.structuredContent?.id, account);
    const forbidden = await call("account_get", { account_id: inaccessible });
    assert.equal(forbidden.isError, true);
    assert.equal(forbidden.structuredContent?.code, "PERMISSION_DENIED");
    assert.equal((visible.structuredContent?.capabilities as Record<string, string>)["folder.read"], "mapped");
    const folders = await call("folder_list", { account_ids: [account] });
    assert.equal(folders.structuredContent?.code, "REAUTH_REQUIRED");

    const fake = refs.id(account, "message", "fixture-only");
    const selection = await call("selection_create", { selector: { type: "ids", message_ids: [fake, fake] } });
    assert.equal(selection.structuredContent?.member_count, 1);
    const selectionId = selection.structuredContent?.selection_id;
    const snapshot = await call("selection_get", { selection_id: selectionId });
    assert.equal(snapshot.structuredContent?.complete, true);
    const work = await call("message_update", {
      selector: { type: "selection", selection_id: selectionId }, set: { is_read: true }, options: { execution: "async", idempotency_key: "runtime-write" },
    });
    assert.equal(work.structuredContent?.status, "accepted", JSON.stringify(work.structuredContent));
    const jobId = work.structuredContent?.job_id;
    assert.equal(typeof jobId, "string");
    let finished: Awaited<ReturnType<typeof call>> | undefined;
    for (let attempt = 0; attempt < 50; attempt++) {
      finished = await call("job_get", { job_id: jobId });
      if (finished.structuredContent?.phase === "finished") break;
      await setTimeout(100);
    }
    assert.equal(finished?.structuredContent?.state, "failed", JSON.stringify(finished?.structuredContent));
    const items = finished?.structuredContent?.items as { error_code: string }[];
    assert.equal(items[0].error_code, "REAUTH_REQUIRED");
    const repeated = await call("message_update", {
      selector: { type: "selection", selection_id: selectionId }, set: { is_read: true }, options: { idempotency_key: "runtime-write" },
    });
    assert.equal(repeated.structuredContent?.job_id, jobId);
    const conflict = await call("message_update", {
      selector: { type: "selection", selection_id: selectionId }, set: { is_read: false }, options: { idempotency_key: "runtime-write" },
    });
    assert.equal(conflict.structuredContent?.code, "IDEMPOTENCY_CONFLICT");

    const sendArguments = {
      items: [{ account_id: account, action: "send", to: [{ address: "explicit-fixture@mailcp.test" }],
        subject: "Intent", body: { type: "text", content: "Reviewed text" } }],
    };
    assert.equal((await call("message_create", sendArguments)).structuredContent?.code, "PERMISSION_DENIED");
    const duplicate = crypto.randomUUID();
    await db.batch([
      db.prepare("INSERT INTO grants (id,user_id,client_id,client_name,oauth_grant_ref,created_at) VALUES (?,?,?,?,?,?)")
        .bind(duplicate, user, client_id, "MailCP local test", "other-fixture-oauth-grant", now),
      db.prepare("INSERT INTO grant_accounts (grant_id,account_id,user_id,scope) VALUES (?,?,?,?)").bind(duplicate, account, user, "mail.read"),
    ]);
    const editorPath = `/clients/${linked}/permissions`;
    assert.equal((await worker.fetch(`${adminSite}/clients/${duplicate}/permissions`, { headers: { cookie: session } })).status, 404);
    const editor = await worker.fetch(`${adminSite}${editorPath}`, { headers: { cookie: session, "accept-language": "zh-CN" } });
    assert.equal(editor.status, 200);
    const editorMarkup = await editor.text();
    assert.match(editorMarkup, /name="0:group_send"[^>]*>/);
    assert.match(editorMarkup, /name="0:group_read"[^>]*>\s*<option value="on" selected>/);
    assert.match(editorMarkup, /name="0:group_state"[^>]*>\s*<option value="on" selected>/);
    assert.match(editorMarkup, /name="0:inherit"[^>]*\bchecked\b[^>]*>/);
    assert.match(editorMarkup, /name="0:group_purge"[^>]*\bdisabled\b[^>]*>/);
    assert.match(editorMarkup, /data-permission-tab="global-permissions"/);
    assert.ok(editorMarkup.includes(`action="/clients/${linked}/revoke"`));
    assert.match(editorMarkup, /data-delete-dialog aria-controls="delete-authorization"[^>]*>删除授权<\/button>/);
    assert.doesNotMatch(editorMarkup, /href="[^"]*\?account=/);
    assert.doesNotMatch(editorMarkup, /<script\b/);
    assert.doesNotMatch(editorMarkup, /name="permission"/);
    assert.doesNotMatch(editorMarkup, /other@mailcp\.test/);
    const updateGrant = (revision: string, scopes: string[], options: { id?: string; origin?: string } = {}) => worker.fetch(`${adminSite}${editorPath}`, {
      method: "POST", headers: { cookie: session, origin: options.origin ?? adminSite }, redirect: "manual",
      body: new URLSearchParams([["csrf", csrf], ["revision", revision], ["account_revision", "1"], ["account_id", options.id ?? account],
        ...scopes.map(scope => ["permission", scope])]),
    });
    const existingScopes = ["account.read", "mail.read", "mail.modify"];
    const sendScopes = [...existingScopes, "mail.send"];
    assert.equal((await updateGrant("1", sendScopes, { origin: issuer })).status, 403);
    assert.equal((await updateGrant("1", sendScopes, { id: inaccessible })).status, 404);
    assert.equal((await updateGrant("1", [...sendScopes, "trash.purge"])).status, 403);
    const bulk = new URLSearchParams({ csrf, revision: "1", account_snapshot: JSON.stringify([[account, 1]]), permissions_mode: "bulk",
      "0:enabled": "on", "0:inherit": "on", "global:group_read": "on", "global:group_state": "on", "global:group_send": "on" });
    const saved = await worker.fetch(`${adminSite}${editorPath}`, { method: "POST", headers: { cookie: session, origin: adminSite }, redirect: "manual", body: bulk,
    });
    assert.equal(saved.status, 303, saved.status !== 303 ? await saved.text() : undefined);
    assert.equal(saved.headers.get("location"), `${editorPath}?saved=1`);
    assert.equal((await updateGrant("1", existingScopes)).status, 409);
    assert.equal(await db.prepare("SELECT COUNT(*) FROM grant_accounts WHERE grant_id=? AND scope='mail.send'")
      .bind(duplicate).first("COUNT(*)"), 0);

    const requestSend = await call("message_create", sendArguments);
    assert.equal(requestSend.structuredContent?.status, "confirmation_required");
    const sendJob = requestSend.structuredContent?.job_id;
    const link = requestSend.structuredContent?.confirmation_required as { url: string };
    assert.deepEqual(link, { url: adminSite + "/confirm/" + sendJob });
    const pendingJob = (await call("job_get", { job_id: sendJob })).structuredContent;
    assert.equal(pendingJob?.state, "awaiting_approval");
    assert.deepEqual(pendingJob?.confirmation_required, link);
    const pendingJobs = (await call("job_list", { status: "awaiting_approval" })).structuredContent?.items as { id: string }[];
    assert.ok(pendingJobs.some(job => job.id === sendJob));
    assert.equal(await db.prepare("SELECT approval_expires_at-created_at AS lifetime FROM jobs WHERE id=?")
      .bind(sendJob).first("lifetime"), 7 * 86_400_000);
    const early = await call("message_create", { ...sendArguments, options: { confirmation_token: sendJob } });
    assert.equal(early.isError, true);
    const review = await worker.fetch(link.url, { headers: { cookie: session } });
    assert.equal(review.headers.get("referrer-policy"), "no-referrer");
    const reviewMarkup = await review.text();
    assert.match(reviewMarkup, /explicit-fixture@mailcp\.test/);
    assert.match(reviewMarkup, /Send mail[\s\S]*value="approve">\s*Approve\s*<\/button>/);
    assert.match(reviewMarkup, /Reviewed text/);
    assert.doesNotMatch(reviewMarkup, /<pre>|body_preview|Expires/);
    assert.equal(sentMessages.length, 0);
    const sendCredential = { kind: "oauth" as const, access_token: "gmail-send-fixture", refresh_token: "fixture", expires_at: now + 3_600_000 };
    const sealedCredential = await new Vault(base.bindings).seal(sendCredential, "credential", user, account, "oauth");
    await db.prepare("INSERT INTO credentials (account_id,kind,sealed,expires_at) VALUES (?,?,?,?)")
      .bind(account, "oauth", sealedCredential, sendCredential.expires_at).run();
    const batch = await call("message_create", { items: Array.from({ length: 6 }, (_, index) => ({
      ...sendArguments.items[0], subject: `Batch example ${index + 1}`,
    })) });
    const batchLink = (batch.structuredContent?.confirmation_required as { url: string }).url;
    assert.match(await (await worker.fetch(batchLink, { headers: { cookie: session } })).text(), /Batch example 6/);
    await call("job_cancel", { job_ids: [batch.structuredContent?.job_id] });

    const retryJob = crypto.randomUUID();
    const retryPayload = await new Vault(base.bindings).seal({ kind: "write", plan: {
      operation: { tool: "message_create", args: sendArguments }, accountVersions: { [account]: 1 },
    } }, "job", user, linked, retryJob);
    await db.batch([
      db.prepare(`INSERT INTO jobs(id,user_id,grant_id,grant_version,action,sealed,state,phase,total,created_at,updated_at,oauth_scopes)
        VALUES(?,?,?,1,'message_create',?,'failed','finished',1,?,?,?)`).bind(retryJob, user, linked, retryPayload, now, now,
          JSON.stringify(["mcp", "mail.read", "mail.send"])),
      db.prepare("INSERT INTO job_items(job_id,ordinal,account_id,status,error_code) VALUES(?,0,?,'failed','RATE_LIMITED')").bind(retryJob, account),
      db.prepare("UPDATE grant_accounts SET owner_added=0 WHERE grant_id=? AND account_id=? AND scope='mail.send'").bind(linked, account),
    ]);
    assert.equal((await call("job_retry", { job_id: retryJob })).structuredContent?.code, "PERMISSION_DENIED");
    assert.equal(await db.prepare("SELECT state FROM jobs WHERE id=?").bind(retryJob).first("state"), "failed");
    await db.prepare("UPDATE grant_accounts SET owner_added=1 WHERE grant_id=? AND account_id=? AND scope='mail.send'").bind(linked, account).run();
    await db.prepare("UPDATE jobs SET oauth_scopes=NULL WHERE id=?").bind(retryJob).run();
    assert.equal((await call("job_retry", { job_id: retryJob })).structuredContent?.code, "PERMISSION_DENIED");
    const approve = (origin = adminSite) => worker.fetch(link.url, { method: "POST", headers: { origin, cookie: session }, redirect: "manual",
      body: new URLSearchParams({ csrf, review: reviewKey(reviewMarkup), decision: "approve", subject: "Unreviewed change" }) });
    assert.equal((await approve(issuer)).status, 403);
    const gate = Promise.withResolvers<void>();
    sendGate = gate.promise;
    try {
      const approvals = await Promise.all([approve(), approve()]);
      for (const approved of approvals) {
        assert.equal(approved.status, 303, approved.status !== 303 ? await approved.text() : undefined);
        assert.equal(approved.headers.get("location"), new URL(link.url).pathname);
      }
      const status = await call("job_get", { job_id: sendJob });
      assert.ok(["queued", "running"].includes(String(status.structuredContent?.state)));
      const receipt = await worker.fetch(link.url, { headers: { cookie: session, "accept-language": "zh-CN" } });
      assert.equal(receipt.status, 200);
      const receiptMarkup = await receipt.text();
      assert.match(receiptMarkup, /<h1>批准成功<\/h1>/);
      assert.doesNotMatch(receiptMarkup, /正在执行|刷新状态|操作已完成/);
    } finally {
      gate.resolve();
      sendGate = undefined;
    }
    const execution = await completedJob(sendJob);
    assert.equal(execution.structuredContent?.succeeded, 1, JSON.stringify(execution.structuredContent));
    const receipt = await worker.fetch(link.url, { headers: { cookie: session, "accept-language": "zh-CN" } });
    assert.equal(receipt.status, 200);
    assert.match(await receipt.text(), /<h1>批准成功<\/h1>/);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0], /^To: explicit-fixture@mailcp\.test\r?$/m);
    assert.match(sentMessages[0], /^Subject: Intent\r?$/m);
    assert.match(sentMessages[0], /Reviewed text/);
    assert.equal(sentMessages.length, 1);
    await db.prepare("DELETE FROM credentials WHERE account_id=?").bind(account).run();

    const denyRequest = await call("message_create", sendArguments);
    const denyLink = (denyRequest.structuredContent?.confirmation_required as { url: string }).url;
    const denyKey = reviewKey(await (await worker.fetch(denyLink, { headers: { cookie: session } })).text());
    const decide = (decision: string) => worker.fetch(denyLink, { method: "POST", headers: { origin: adminSite, cookie: session },
      redirect: "manual", body: new URLSearchParams({ csrf, review: denyKey, decision }) });
    assert.equal((await decide("deny")).status, 303);
    assert.equal((await decide("approve")).status, 303);
    assert.equal((await call("job_get", { job_id: denyRequest.structuredContent?.job_id })).structuredContent?.state, "cancelled");
    const deniedReceipt = await worker.fetch(denyLink, { headers: { cookie: session, "accept-language": "zh-CN" } });
    assert.match(await deniedReceipt.text(), /<h1>请求已取消<\/h1>/);
    assert.equal(sentMessages.length, 1);

    assert.equal((await updateGrant("2", existingScopes)).status, 303);
    assert.equal((await call("message_create", sendArguments)).structuredContent?.code, "PERMISSION_DENIED");
    assert.equal((await updateGrant("3", sendScopes)).status, 303);

    await db.prepare("INSERT INTO credentials (account_id,kind,sealed,expires_at) VALUES (?,?,?,?)")
      .bind(account, "oauth", sealedCredential, sendCredential.expires_at).run();
    const picker = await worker.fetch(`${adminSite}/accounts/${account}/permission-folders`, { headers: { cookie: session } });
    assert.equal(picker.status, 200);
    const { folders: choices } = await picker.json() as { folders: { id: string; name: string }[] };
    const workFolder = choices.find(folder => folder.name === "Work")!;
    const privateFolder = choices.find(folder => folder.name === "Private")!;
    assert.equal(workFolder.id, refs.id(account, "folder", "Label_allowed"));
    assert.equal((await worker.fetch(`${adminSite}/accounts/${inaccessible}/permission-folders`, { headers: { cookie: session } })).status, 404);
    const savePolicy = (revision: string, override: Record<string, string> = {}) => worker.fetch(`${adminSite}${editorPath}`, {
      method: "POST", headers: { cookie: session, origin: adminSite }, redirect: "manual",
      body: new URLSearchParams({ csrf, revision, account_snapshot: JSON.stringify([[account, 1]]), permissions_mode: "bulk",
        "0:enabled": "on", "0:group_read": "except", "0:folders_read": JSON.stringify([privateFolder]),
        "0:group_write": "only", "0:folders_write": JSON.stringify([workFolder]),
        "0:group_state": "except", "0:folders_state": JSON.stringify([privateFolder]),
        "0:group_move": "on", "0:group_send": "on", ...override }),
    });
    assert.equal((await savePolicy("4", { "0:folders_read": JSON.stringify([{ id: refs.id(inaccessible, "folder", "INBOX"), name: "Other" }]) })).status, 400);
    const clientBaseline = String(await db.prepare("SELECT permissions_updated_at FROM grants WHERE id=?")
      .bind(linked).first<number>("permissions_updated_at"));
    assert.equal((await savePolicy("4", { updated_at: String(Number(clientBaseline) - 1) })).status, 409);
    assert.equal((await savePolicy("4", { updated_at: clientBaseline })).status, 303);
    const scopedMarkup = await (await worker.fetch(`${adminSite}${editorPath}`, { headers: { cookie: session } })).text();
    assert.ok(Number(/name="updated_at" value="(\d+)"/.exec(scopedMarkup)?.[1]) > Number(clientBaseline));
    assert.match(scopedMarkup, /name="0:group_read"[^>]*>[\s\S]*?<option value="except" selected>/);
    const workMail = refs.id(account, "message", "fixture-work");
    const privateMail = refs.id(account, "message", "fixture-private");
    const listing = await call("message_list", { filter: { account_ids: [account] } });
    assert.deepEqual((listing.structuredContent?.items as { id: string }[]).map(item => item.id), [workMail]);
    assert.equal(listing.structuredContent?.estimated_total, undefined);
    mailLabels.set("fixture-header", ["INBOX"]);
    mailLabels.set("fixture-subject", ["INBOX"]);
    const scopedSearch = { query: searchTerm, filter: { account_ids: [account], folder_roles: ["inbox"] } };
    const inboxResults = (await call("message_search", scopedSearch)).structuredContent;
    assert.deepEqual((inboxResults?.items as { id: string }[])?.map(item => item.id),
      [workMail, refs.id(account, "message", "fixture-subject")], JSON.stringify(inboxResults));
    assert.equal(inboxResults?.untrusted_external_content, true);
    assert.deepEqual(gmailSearchFolders, ["INBOX"]);
    assert.deepEqual(rawSearchReads, ["fixture-work", "fixture-header"]);
    assert.equal((await call("message_search", { ...scopedSearch, filter: { account_ids: [account, inaccessible] } }))
      .structuredContent?.code, "PERMISSION_DENIED");
    const byFolder = await call("message_search", { query: searchTerm, filter: { folder_ids: [workFolder.id] } });
    assert.deepEqual((byFolder.structuredContent?.items as { id: string }[])?.map(item => item.id), [workMail]);
    mailLabels.delete("fixture-header");
    mailLabels.delete("fixture-subject");
    const originalSettings = await db.prepare("SELECT settings_json FROM accounts WHERE id=?").bind(account).first<string>("settings_json");
    await db.prepare("UPDATE accounts SET settings_json=json_set(settings_json,'$.policy',json(?)) WHERE id=?")
      .bind(JSON.stringify({
        scopes: ["account.read", "folder.read", "mail.read"],
        folders: { read: { mode: "only", folders: [workFolder] } },
        actions: { confirm: [] },
      }), account).run();
    const restrictedListing = await call("message_list", { filter: { account_ids: [account] } });
    assert.deepEqual(restrictedListing.structuredContent?.items, []);
    const fromPermittedFolder = await call("message_search", { query: searchTerm,
      filter: { folder_ids: [refs.id(account, "folder", "INBOX"), workFolder.id] } });
    assert.deepEqual((fromPermittedFolder.structuredContent?.items as { id: string }[]).map(item => item.id), [workMail]);
    await db.prepare("UPDATE accounts SET settings_json=? WHERE id=?").bind(originalSettings, account).run();
    const deniedMail = await call("message_get", { message_ids: [privateMail], format: "metadata" });
    assert.equal((deniedMail.structuredContent?.items as { error?: { code: string } }[])[0].error?.code, "PERMISSION_DENIED");
    const deniedUpdate = await call("message_update", { selector: { type: "ids", message_ids: [privateMail] }, set: { is_read: true } });
    assert.equal((deniedUpdate.structuredContent?.items as { error_code?: string }[])[0].error_code, "PERMISSION_DENIED");
    const move = (destination: string) => call("message_move", { selector: { type: "ids", message_ids: [workMail] },
      source_folder_ids: [refs.id(account, "folder", "INBOX")], destination: { folder_id: destination } });
    const deniedMove = await move(privateFolder.id);
    assert.equal((deniedMove.structuredContent?.items as { error_code?: string }[])[0].error_code, "PERMISSION_DENIED");
    assert.deepEqual(mailChanges, []);
    assert.equal((await move(workFolder.id)).structuredContent?.succeeded, 1);
    assert.deepEqual(mailChanges, ["fixture-work/modify"]);
    assert.equal((await savePolicy("5", { "0:group_move": "only",
      "0:folders_move": JSON.stringify([privateFolder]) })).status, 303);
    const deniedSource = await move(workFolder.id);
    assert.equal((deniedSource.structuredContent?.items as { error_code?: string }[])[0].error_code, "PERMISSION_DENIED");
    const deniedDelete = await call("message_delete", { selector: { type: "ids", message_ids: [workMail] } });
    assert.equal((deniedDelete.structuredContent?.items as { error_code?: string }[])[0].error_code, "PERMISSION_DENIED");
    assert.deepEqual(mailChanges, ["fixture-work/modify"]);
    assert.equal((await savePolicy("6", { "0:group_read": "on", "0:role_write": "trash", "0:group_move": "only",
      "0:folders_move": JSON.stringify([privateFolder]) })).status, 303);
    const directDelete = await call("message_delete", { selector: { type: "ids", message_ids: [privateMail] } });
    const deleteElsewhere = await call("message_delete", { selector: { type: "ids", message_ids: [workMail] } });
    assert.equal((deleteElsewhere.structuredContent?.items as { error_code?: string }[])[0].error_code, "PERMISSION_DENIED");
    assert.equal(directDelete.structuredContent?.failed, 1); // Gmail also associates this message with Inbox.
    const inbox = choices.find(folder => folder.name === "Inbox")!;
    assert.equal((await savePolicy("7", { "0:group_read": "on", "0:role_write": "trash", "0:group_move": "only",
      "0:folders_move": JSON.stringify([privateFolder, inbox]) })).status, 303);
    assert.equal((await call("message_delete", { selector: { type: "ids", message_ids: [privateMail] } })).structuredContent?.succeeded, 1);
    const trash = choices.find(folder => folder.name === "Trash")!;
    assert.equal((await call("message_move", { selector: { type: "ids", message_ids: [privateMail] },
      destination: { folder_id: trash.id } })).structuredContent?.succeeded, 1);
    assert.deepEqual(mailChanges, ["fixture-work/modify", "fixture-private/trash", "fixture-private/trash"]);

    const outlook = crypto.randomUUID();
    const outlookCredential = { ...sendCredential, access_token: "outlook-folder-fixture" };
    const outlookSecret = await new Vault(base.bindings).seal(outlookCredential, "credential", user, outlook, "oauth");
    await db.batch([
      db.prepare(`INSERT INTO accounts (id,user_id,provider,external_key,address,config_json,status,created_at)
        VALUES (?,?,'outlook','folder-fixture','outlook@mailcp.test',?,'active',?)`).bind(outlook, user,
        JSON.stringify({ kind: "oauth", services: ["mail"], scopes: ["Mail.ReadWrite"] }), now),
      db.prepare("INSERT INTO credentials (account_id,kind,sealed,expires_at) VALUES (?,?,?,?)")
        .bind(outlook, "oauth", outlookSecret, outlookCredential.expires_at),
      db.prepare("UPDATE grants SET folder_policy=? WHERE id=?").bind(JSON.stringify({
        global: { modify: { mode: "only", folders: [{ id: refs.id(account, "folder", "DRAFT"), name: "DRAFT" }] } },
      }), linked),
    ]);
    const globalForm = (revision: string, extra: Record<string, string>) => savePolicy(revision, {
      account_snapshot: JSON.stringify([account, outlook].sort().map(id => [id, 1])), "0:inherit": "on", "1:enabled": "on", "1:inherit": "on",
      "global:group_read": "on", "global:group_modify": "only", "global:group_send": "on", ...extra,
    });
    assert.equal((await globalForm("8", { "global:role_modify": "custom" })).status, 400);
    assert.equal((await globalForm("8", { "global:folders_modify": JSON.stringify([workFolder]) })).status, 400);
    assert.equal((await globalForm("8", { "global:legacy_modify": "on" })).status, 303);
    const previewEdit = (accountId: string, nativeId: string) => call("message_update", {
      selector: { type: "ids", message_ids: [refs.id(accountId, "message", nativeId)] },
      content: { subject: "Scoped edit" }, options: { dry_run: true },
    });
    mailLabels.set("fixture-draft", ["DRAFT"]);
    assert.equal((await previewEdit(outlook, "outlook-draft")).structuredContent?.code, "PERMISSION_DENIED");
    assert.equal((await previewEdit(account, "fixture-draft")).structuredContent?.dry_run, true);
    assert.equal((await globalForm("9", { "global:role_modify": "drafts", "global:legacy_modify": "on" })).status, 303);
    const savedPolicy = await db.prepare("SELECT folder_policy FROM grants WHERE id=?").bind(linked).first<string>("folder_policy");
    assert.deepEqual(JSON.parse(savedPolicy!).global.modify, { mode: "only", folders: [], roles: ["drafts"] });
    assert.equal((await previewEdit(account, "fixture-draft")).structuredContent?.dry_run, true);
    assert.equal((await previewEdit(account, "fixture-work")).structuredContent?.code, "PERMISSION_DENIED");
    assert.equal((await previewEdit(outlook, "outlook-draft")).structuredContent?.dry_run, true);
    assert.equal((await previewEdit(outlook, "outlook-inbox")).structuredContent?.code, "PERMISSION_DENIED");
    assert.equal((await globalForm("10", { "global:names_modify": '[""]' })).status, 400);
    folderLabels.push({ id: "Label_favorite", name: "Projects/favorites", type: "user" });
    mailLabels.set("fixture-favorite", ["DRAFT", "Label_favorite"]);
    assert.equal((await globalForm("10", {
      "global:group_modify": "except", "global:names_modify": '["favorites"]',
      "global:group_read": "except", "global:names_read": '["favorites"]',
      "global:group_folders": "on",
    })).status, 303);
    assert.equal((await previewEdit(account, "fixture-favorite")).structuredContent?.code, "PERMISSION_DENIED");
    assert.equal((await previewEdit(account, "fixture-draft")).structuredContent?.dry_run, true);
    assert.equal((await previewEdit(outlook, "outlook-favorite")).structuredContent?.code, "PERMISSION_DENIED");
    assert.equal((await previewEdit(outlook, "outlook-other")).structuredContent?.dry_run, true);
    assert.equal((await previewEdit(outlook, "outlook-missing")).structuredContent?.code, "PERMISSION_DENIED");
    const previewRename = (accountId: string, id: string, name: string) => call("folder_update", {
      items: [{ folder_id: refs.id(accountId, "folder", id), name }], options: { dry_run: true },
    });
    assert.equal((await previewRename(account, "Label_favorite", "renamed")).structuredContent?.code, "PERMISSION_DENIED");
    assert.equal((await previewRename(outlook, "other-outlook-id", "favorites")).structuredContent?.code, "PERMISSION_DENIED");
    assert.equal((await previewRename(outlook, "other-outlook-id", "other")).structuredContent?.dry_run, true);
    const outlookListing = await call("message_list", { filter: { account_ids: [outlook], folder_roles: ["all"] } });
    assert.deepEqual((outlookListing.structuredContent?.items as { id: string }[])?.map(item => item.id),
      [refs.id(outlook, "message", "outlook-other")], JSON.stringify(outlookListing.structuredContent));
    rateLimitOutlook = true;
    const throttled = (await call("message_list", { filter: { account_ids: [outlook], folder_roles: ["all"] } })).structuredContent;
    rateLimitOutlook = false;
    assert.equal(throttled?.code, "RATE_LIMITED");
    assert.equal(throttled?.provider, "outlook");
    assert.equal(throttled?.retryable, true);
    assert.equal(throttled?.retry_after, 9);
    const crossSearch = (await call("message_search", { query: searchTerm })).structuredContent;
    const searchItems = (result?: Record<string, unknown>) => (result?.items as { id: string; account_id: string }[] | undefined) ?? [];
    assert.deepEqual(new Set(searchItems(crossSearch).map(item => item.account_id)), new Set([account, outlook]), JSON.stringify(crossSearch));
    assert.deepEqual(new Set(searchItems(crossSearch).map(item => item.id)),
      new Set([workMail, privateMail, refs.id(outlook, "message", "outlook-other")]));
    assert.equal(crossSearch?.has_more, false);
    assert.equal(gmailSearchFolders.at(-1), null);
    assert.deepEqual(outlookSearches, ['subject:"weekly report" OR body:"weekly report"']);
    const pages = await call("message_search", { query: searchTerm, limit: 1 });
    const resume = pages.structuredContent?.next_cursor;
    assert.equal(typeof resume, "string");
    const rejection = await call("message_search", { query: "other", limit: 1, cursor: resume });
    assert.equal(rejection.structuredContent?.code, "CURSOR_EXPIRED");
    const nextSearch = await call("message_search", { query: searchTerm, limit: 1, cursor: resume });
    assert.equal(searchItems(nextSearch.structuredContent).length, 1, JSON.stringify(nextSearch.structuredContent));
    assert.notEqual(searchItems(nextSearch.structuredContent)[0].id, searchItems(pages.structuredContent)[0].id);
    const gmailIndex = [account, outlook].sort().indexOf(account);
    assert.equal((await globalForm("11", {
      "global:group_read": "on", "global:group_modify": "off",
      [`${gmailIndex}:inherit`]: "off", [`${gmailIndex}:group_modify`]: "only",
      [`${gmailIndex}:folders_modify`]: "[]", [`${gmailIndex}:role_modify`]: "drafts",
      [`${gmailIndex}:names_modify`]: '["favorites"]',
      [`${gmailIndex}:group_write`]: "keep", [`${gmailIndex}:baseline_write`]: "mail.create",
    })).status, 303);
    assert.equal((await previewEdit(account, "fixture-draft")).structuredContent?.dry_run, true);
    assert.equal((await previewEdit(account, "fixture-favorite")).structuredContent?.dry_run, true);
    assert.equal((await previewEdit(outlook, "outlook-draft")).structuredContent?.code, "PERMISSION_DENIED");
    const localGrant = await db.prepare("SELECT folder_policy FROM grants WHERE id=?").bind(linked).first<string>("folder_policy");
    assert.deepEqual(JSON.parse(localGrant!).accounts[account].modify, { mode: "only", folders: [], roles: ["drafts"], names: ["favorites"] });
    const localScopes = await db.prepare("SELECT scope FROM grant_accounts WHERE grant_id=? AND account_id=? ORDER BY scope")
      .bind(linked, account).all<{ scope: string }>();
    const rows: { scope: string }[] = localScopes.results;
    assert.deepEqual(rows.map(row => row.scope).filter(scope => ["mail.create", "mail.insert"].includes(scope)), ["mail.create"]);
    await db.batch([
      db.prepare("UPDATE accounts SET config_json=json_set(config_json,'$.scopes',json_array('Mail.ReadWrite','Mail.Send')) WHERE id=?").bind(outlook),
      db.prepare(`INSERT INTO grant_accounts (grant_id,account_id,user_id,scope,owner_added) VALUES (?,?,?,'mail.send',1)
        ON CONFLICT(grant_id,account_id,scope) DO UPDATE SET owner_added=1`).bind(linked, outlook, user),
    ]);
    const sendOutlookDraft = () => call("message_send", { message_ids: [refs.id(outlook, "message", "outlook-draft")] });
    const approveOutlookDraft = async (result: Awaited<ReturnType<typeof sendOutlookDraft>>) => {
      assert.equal(result.structuredContent?.status, "confirmation_required", JSON.stringify(result.structuredContent));
      const url = (result.structuredContent?.confirmation_required as { url: string }).url;
      const preview = await (await worker.fetch(url, { headers: { cookie: session } })).text();
      assert.match(preview, /review\.txt/);
      assert.match(preview, /review-recipient@mailcp\.test/);
      const approved = await approveJob(url, reviewKey(preview));
      assert.equal(approved.status, 303);
      return (await completedJob(result.structuredContent?.job_id)).structuredContent;
    };
    const staleDraft = await sendOutlookDraft();
    outlookDraftVersion = "edited";
    const staleDraftJob = await approveOutlookDraft(staleDraft);
    assert.equal((staleDraftJob?.items as { error_code: string }[])[0].error_code, "CONFLICT");
    assert.equal(outlookSends.length, 0);
    assert.equal((await approveOutlookDraft(await sendOutlookDraft()))?.succeeded, 1);
    assert.equal(outlookSends.length, 1);
    const forward = await call("message_forward", { items: [{ message_id: refs.id(outlook, "message", "outlook-draft"),
      action: "send", to: [{ address: "review-recipient@mailcp.test" }], body: { type: "text", content: "Forward note" } }] });
    assert.equal(forward.structuredContent?.status, "confirmation_required", JSON.stringify(forward.structuredContent));
    const forwardLink = (forward.structuredContent?.confirmation_required as { url: string }).url;
    const forwardReview = await (await worker.fetch(forwardLink, { headers: { cookie: session } })).text();
    assert.match(forwardReview, /Original attachments[\s\S]*review\.txt/);
    assert.match(forwardReview, /Forward note[\s\S]*Quoted original[\s\S]*Graph draft body/);
    outlookAttachmentName = "edited.txt";
    assert.equal((await approveJob(forwardLink, reviewKey(forwardReview))).status, 303);
    const staleForward = (await completedJob(forward.structuredContent?.job_id)).structuredContent;
    assert.equal((staleForward?.items as { error_code: string }[])[0].error_code, "CONFLICT");
    assert.equal(outlookForwards, 0);
    outlookAttachmentName = "review.txt";
    const bucket = await mf.getR2Bucket("TEMP", base.name) as unknown as R2Bucket;
    const day = 86_400_000;
    const normalDownload = (await call("attachment_get", { items: [{ message_id: refs.id(outlook, "message", "outlook-draft"),
      attachment_id: refs.id(outlook, "attachment", "outlook-draft", "review-file") }] })).structuredContent;
    const normalFile = (normalDownload?.items as { resource_id: string; uri: string; expires_at: string }[])?.[0];
    assert.ok(normalFile?.resource_id, JSON.stringify(normalDownload));
    assert.equal(await (await worker.fetch(normalFile.uri, { headers: { cookie: session } })).text(), "xyz");
    const timedFile = await db.prepare("SELECT job_id,stored_at,retained_until FROM attachment_resources WHERE id=?")
      .bind(normalFile.resource_id).first<{ job_id: string | null; stored_at: number; retained_until: number }>();
    assert.equal(timedFile?.job_id, null);
    assert.equal(timedFile!.retained_until - timedFile!.stored_at, day);
    assert.equal(Date.parse(normalFile.expires_at), timedFile!.retained_until);
    const fileAge = db.prepare("UPDATE attachment_resources SET stored_at=? WHERE id=?");
    await fileAge.bind(Date.now() - 23 * 3_600_000, normalFile.resource_id).run();
    await cleanDownloads(db, bucket, Date.now(), false);
    assert.ok(await bucket.head(`mailcp-downloads/${normalFile.resource_id}`));
    assert.equal(await (await worker.fetch(normalFile.uri, { headers: { cookie: session } })).text(), "xyz");
    await fileAge.bind(Date.now() - day, normalFile.resource_id).run();
    assert.equal((await worker.fetch(normalFile.uri, { headers: { cookie: session } })).status, 404);
    await cleanDownloads(db, bucket, Date.now(), false);
    assert.equal(await bucket.head(`mailcp-downloads/${normalFile.resource_id}`), null);
    await db.prepare("DELETE FROM accounts WHERE id=?").bind(outlook).run();
    await db.prepare("DELETE FROM credentials WHERE account_id=?").bind(account).run();
    await db.prepare("UPDATE accounts SET settings_json=json_set(settings_json, '$.aliases', json_array(?)) WHERE id=?")
      .bind("alias@mailcp.test", account).run();

    const home = await worker.fetch(`${adminSite}/`, { headers: { cookie: session } });
    const homeMarkup = await home.text();
    assert.equal(home.status, 200);
    assert.equal((homeMarkup.match(/class="client-row"/g) ?? []).length, 1);
    assert.match(homeMarkup, /MailCP local test/);
    assert.match(homeMarkup, /class="home-row-meta">1 account<\/span>/);
    assert.ok(homeMarkup.includes(`class="home-row" href="/accounts/${account}"`));
    assert.match(homeMarkup, /\d+ permissions enabled[\s\S]*1 alias/);
    assert.doesNotMatch(homeMarkup, /Read mail|Manage folders/);
    assert.doesNotMatch(homeMarkup, /name="sender_name"|\/clients\/revoke|row-status/);
    const clientPath = /class="client-row">\s*<a class="home-row" href="([^"]+)"/.exec(homeMarkup)?.[1];
    assert.equal(clientPath, editorPath);
    assert.doesNotMatch(homeMarkup, new RegExp(duplicate));
    const clientDetails = await worker.fetch(`${adminSite}/clients/${linked}`, { headers: { cookie: session }, redirect: "manual" });
    assert.equal(clientDetails.headers.get("location"), editorPath);
    assert.equal((await worker.fetch(`${adminSite}${clientPath}`, { headers: { cookie: `mailcp_session=${otherBrowser}` } })).status, 401);
    assert.match(homeMarkup, /class="button button--primary home-add" href="\/accounts\/new"/);
    assert.doesNotMatch(homeMarkup, /Temporary attachments|Recent jobs|Audit events/);
    const accountWizard = await worker.fetch(`${adminSite}/accounts/new`, { headers: { cookie: session } });
    assert.equal(accountWizard.status, 200);
    const setupMarkup = await accountWizard.text();
    assert.match(setupMarkup, /data-wizard-step="connection"[\s\S]*data-wizard-step="permissions"/);
    assert.match(setupMarkup, /name="address" type="email"/);
    assert.match(setupMarkup, /data-wizard-imap disabled hidden/);
    assert.match(setupMarkup, /name="imap_port" type="number"/);
    assert.match(setupMarkup, /name="smtp_port" type="number"/);
    assert.doesNotMatch(setupMarkup, /name="(?:sender_name|display_name|aliases|read|write|send|delete)"/);
    for (const filename of ["gmail.png", "outlook.png"]) {
      const path = `/assets/providers/${filename}`;
      assert.ok(setupMarkup.includes(`src="${path}"`));
      const icon = readFileSync(new URL(`../../pages/public${path}`, import.meta.url));
      assert.equal(icon.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    }
    assert.match(setupMarkup, /provider-mark--imap" aria-hidden="true">\s*<span class="envelope"/);
    for (const group of ["read", "write", "modify", "move", "send", "purge"]) {
      assert.ok(setupMarkup.includes(`name="mailbox:group_${group}"`), group);
    }
    for (const provider of ["outlook", "imap"]) {
      const add = await worker.fetch(`${adminSite}/accounts/new/${provider}`, { headers: { cookie: session } });
      assert.equal(add.status, 200);
      const markup = await add.text();
      assert.ok(markup.includes(`name="provider" value="${provider}" checked`));
      assert.equal(markup.includes("data-wizard-imap disabled hidden"), provider !== "imap");
    }
    const addAccount = (provider: string, address: string, grants: readonly string[] = [], origin = adminSite, useEditor = false) => worker.fetch(`${adminSite}/accounts/new${useEditor ? "" : "/" + provider}`, {
      method: "POST", headers: { cookie: session, origin }, redirect: "manual",
      body: new URLSearchParams([["csrf", csrf], ["address", address],
        ...(useEditor ? [["provider", provider], ["permissions_mode", "account"], ["action_policy", "on"]] : []),
        ...grants.map(grant => [useEditor ? `mailbox:group_${grant}` : grant, "on"])]),
    });
    assert.equal((await addAccount("gmail", "invalid address")).status, 400);
    const address = "setup@mailcp.test";
    assert.equal((await addAccount("gmail", address, ["read"], issuer)).status, 403);
    const missingPermission = await addAccount("gmail", address);
    assert.equal(missingPermission.status, 400);
    assert.match(await missingPermission.text(), /Select at least one permission/);
    const googleEndpoint = "https://accounts.google.com/o/oauth2/v2/auth";
    const microsoftEndpoint = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
    const googleIdentity = ["openid", "email", "profile"];
    const microsoftIdentity = ["offline_access", "User.Read"];
    for (const [provider, grants, endpoint, expectedScopes] of [
      ["gmail", ["read"], googleEndpoint, [...googleIdentity, "https://www.googleapis.com/auth/gmail.readonly"]],
      ["gmail", ["send"], googleEndpoint, [...googleIdentity, "https://www.googleapis.com/auth/gmail.labels", "https://www.googleapis.com/auth/gmail.send"]],
      ["gmail", ["write"], googleEndpoint, [...googleIdentity, "https://www.googleapis.com/auth/gmail.modify"]],
      ["gmail", ["move"], googleEndpoint, [...googleIdentity, "https://www.googleapis.com/auth/gmail.modify"]],
      ["outlook", ["read"], microsoftEndpoint, [...microsoftIdentity, "Mail.Read", "MailboxSettings.Read"]],
      ["outlook", ["send"], microsoftEndpoint, [...microsoftIdentity, "Mail.ReadBasic", "MailboxSettings.Read", "Mail.Send"]],
      ["outlook", ["write", "send", "labels"], microsoftEndpoint, [...microsoftIdentity, "Mail.ReadWrite", "Mail.Send", "MailboxSettings.ReadWrite"]],
    ] as const) {
      const start = await addAccount(provider, address, grants, adminSite, true);
      assert.equal(start.status, 303);
      const authorize = new URL(start.headers.get("location")!);
      assert.equal(authorize.origin + authorize.pathname, endpoint);
      assert.equal(authorize.searchParams.get("login_hint"), address);
      assert.equal(authorize.searchParams.get("redirect_uri"), `${adminSite}/auth/provider/callback`);
      assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
      assert.deepEqual(authorize.searchParams.get("scope")?.split(" ").sort(), [...expectedScopes].sort());
      if (provider === "gmail" && grants[0] === "write") {
        const browser = `${session}; ${secureCookie(start, "mailcp_browser")}`;
        const denied = await worker.fetch(`${adminSite}/auth/provider/callback?error=access_denied&state=${authorize.searchParams.get("state")}`,
          { headers: { cookie: browser }, redirect: "manual" });
        assert.equal(denied.status, 303);
        assert.match(denied.headers.get("location") ?? "", /^\/accounts\/new\/gmail\?retry=/);
        const retry = await worker.fetch(`${adminSite}/api/admin${denied.headers.get("location")}`, { headers: { cookie: browser } });
        const page = await retry.json() as PageData;
        assert.ok(page.page === "new-account" && page.setup?.address === address && page.setup.policy.scopes.includes("mail.create"));
        assert.match(page.setup.message, /authorization did not complete/);
      }
    }
    const gmailDetails = await worker.fetch(`${adminSite}/accounts/${account}`, { headers: { cookie: session } });
    const gmailMarkup = await gmailDetails.text();
    assert.match(gmailMarkup, /data-permission-tab="account-profile"[\s\S]*data-permission-tab="account-permissions"/);
    assert.doesNotMatch(gmailMarkup, /data-permission-tab="account-servers"/);
    assert.match(gmailMarkup, /1 client authorized/);
    assert.match(gmailMarkup, /name="mailbox:group_purge"/);
    assert.match(gmailMarkup, /name="mailbox:group_modify"/);
    assert.doesNotMatch(gmailMarkup, /name="(?:delete|authorize_move_out)"/);
    const accountRevision = /name="revision" value="(\d+)"/.exec(gmailMarkup)?.[1];
    const accountBaseline = /name="updated_at" value="(\d+)"/.exec(gmailMarkup)?.[1];
    assert.ok(accountRevision && accountBaseline);
    const saveDeletePermission = await worker.fetch(`${adminSite}/accounts/${account}`, {
      method: "POST", headers: { cookie: session, origin: adminSite }, redirect: "manual",
      body: new URLSearchParams({ csrf, revision: accountRevision, updated_at: accountBaseline,
        display_name: "Unsaved display", permissions_mode: "account", action_policy: "on", "mailbox:group_purge": "on" }),
    });
    assert.equal(saveDeletePermission.status, 303);
    const deleteOAuth = new URL(saveDeletePermission.headers.get("location")!);
    assert.equal(deleteOAuth.origin + deleteOAuth.pathname, googleEndpoint);
    assert.deepEqual(deleteOAuth.searchParams.get("scope")?.split(" ").sort(), [...googleIdentity, "https://mail.google.com/"].sort());
    const accountBrowser = `${session}; ${secureCookie(saveDeletePermission, "mailcp_browser")}`;
    const editDenied = await worker.fetch(`${adminSite}/auth/provider/callback?error=access_denied&state=${deleteOAuth.searchParams.get("state")}`,
      { headers: { cookie: accountBrowser }, redirect: "manual" });
    assert.equal(editDenied.status, 303);
    const retryEdit = await worker.fetch(`${adminSite}${editDenied.headers.get("location")}`, { headers: { cookie: accountBrowser } });
    assert.match(await retryEdit.text(), /Unsaved display[\s\S]*?authorization did not complete/);
    await db.prepare("DELETE FROM rate_windows WHERE key=?").bind(`bind:${user}`).run();
    const connectImap = (host: string, port = "1993") => worker.fetch(`${adminSite}/accounts/new`, {
      method: "POST", headers: { cookie: session, origin: adminSite }, redirect: "manual",
      body: new URLSearchParams({ csrf, address, provider: "imap", imap_host: host, imap_port: port, imap_tls: "starttls", auth_type: "password",
        permissions_mode: "account", action_policy: "on", "mailbox:group_read": "on" }),
    });
    const publicHost = await connectImap("mail.example.net");
    assert.equal(publicHost.status, 400);
    assert.match(await publicHost.text(), /Enter credentials for the configured servers/);
    const privateHost = await connectImap("localhost");
    assert.equal(privateHost.status, 403);
    assert.match(await privateHost.text(), /Use a public mail server hostname/);
    const invalidPort = await connectImap("mail.example.net", "65536");
    assert.equal(invalidPort.status, 400);
    assert.match(await invalidPort.text(), /Enter a port between 1 and 65535/);
    const reservedPort = await connectImap("mail.example.net", "25");
    assert.equal(reservedPort.status, 400);
    assert.match(await reservedPort.text(), /Workers cannot connect to port 25/);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM accounts WHERE user_id=?").bind(user).first("count"), 1);
    const imapStorage = new Accounts({ ...base.bindings, DB: db as unknown as D1Database });
    const imap = await imapStorage.bind(user, "imap", "custom-ports", address, {
      kind: "imap", services: ["mail"],
      imap: { host: "mail.example.net", port: 1993, security: "starttls", user: address },
      smtp: { host: "mail.example.net", port: 2465, security: "tls", user: address },
    }, { kind: "imap", auth_type: "password", smtp_auth_type: "oauth2", imap: "fixture-incoming", smtp: "fixture-outgoing" },
    accountSettings({ permissions: { read: true, write: true, send: true } }), null);
    const imapSettings = await imapStorage.account(user, imap);
    const imapPage = await worker.fetch(`${adminSite}/accounts/${imap}`, { headers: { cookie: session } });
    const imapMarkup = await imapPage.text();
    assert.match(imapMarkup, /data-permission-tab="account-profile"[\s\S]*data-permission-tab="account-servers"[\s\S]*data-permission-tab="account-permissions"/);
    assert.match(imapMarkup, /name="imap_port"[^>]*value="1993"/);
    assert.match(imapMarkup, /name="smtp_port"[^>]*value="2465"/);
    assert.match(imapMarkup, /name="imap_auth_type"[\s\S]*name="smtp_auth_type"/);
    assert.match(setupMarkup, /data-smtp-fields disabled>/);
    assert.doesNotMatch(imapMarkup, /fixture-(?:incoming|outgoing)|TLS ·/);
    const savedImap = await worker.fetch(`${adminSite}/accounts/${imap}`, {
      method: "POST", headers: { cookie: session, origin: adminSite }, redirect: "manual",
      body: new URLSearchParams({ csrf, revision: String(imapSettings.auth_version), updated_at: String(imapSettings.settings_updated_at),
        imap_host: "mail.example.net", imap_port: "1993", imap_tls: "starttls",
        smtp_host: "mail.example.net", smtp_port: "2465", smtp_tls: "tls", imap_auth_type: "keep", smtp_auth_type: "keep",
        display_name: "Custom ports", aliases: "one@mailcp.test\ntwo@mailcp.test", permissions_mode: "account", action_policy: "on",
        "mailbox:group_send": "on" }),
    });
    assert.equal(savedImap.status, 303);
    const savedImapSettings = await imapStorage.account(user, imap);
    assert.equal(savedImapSettings.display_name, "Custom ports");
    assert.deepEqual(savedImapSettings.settings.aliases, ["one@mailcp.test", "two@mailcp.test"]);
    assert.deepEqual(savedImapSettings.config, imapSettings.config);
    assert.equal((await imapStorage.credential(savedImapSettings, await imapStorage.stored(imap)) as { smtp_auth_type?: string }).smtp_auth_type, "oauth2");
    assert.ok(savedImapSettings.settings.policy?.scopes.includes("mail.send"));
    await db.prepare("DELETE FROM accounts WHERE id=?").bind(imap).run();
    const accountDetails = await worker.fetch(`${adminSite}/accounts/${account}`, { headers: { cookie: session } });
    assert.equal(accountDetails.status, 200);
    const accountDetailsMarkup = await accountDetails.text();
    assert.match(accountDetailsMarkup, /name="sender_name"/);
    assert.match(accountDetailsMarkup, /alias@mailcp\.test/);
    assert.match(accountDetailsMarkup, /data-delete-dialog aria-controls="delete-account"[\s\S]*?Delete account[\s\S]*?<\/header>/);
    assert.match(accountDetailsMarkup, /<dialog[^>]*id="delete-account"[\s\S]*?action="\/accounts\/[^/]+\/disconnect"/);
    assert.match(accountDetailsMarkup, /data-alias-rows>[\s\S]*?value="alias@mailcp\.test"[\s\S]*?data-alias-remove[\s\S]*?data-alias-add/);
    assert.doesNotMatch(accountDetailsMarkup, /<textarea name="aliases"/);
    const partialGrant = crypto.randomUUID();
    const revokedGrant = crypto.randomUUID();
    const staleGrant = crypto.randomUUID();
    const kv = await mf.getKVNamespace("OAUTH_KV", base.name) as unknown as KVNamespace;
    const partialRef = `grant:${user}:fixture-partial`;
    await kv.put(partialRef, JSON.stringify({ id: "fixture-partial", userId: user, clientId: "partial-client",
      scope: ["mcp", "mail.read"], createdAt: Math.floor(now / 1000), resource }));
    await db.batch([
      db.prepare("INSERT INTO grants (id,user_id,client_id,oauth_grant_ref,created_at) VALUES (?,?,?,?,?)")
        .bind(partialGrant, user, "partial-client", "fixture-partial", now),
      db.prepare("INSERT INTO grants (id,user_id,client_id,oauth_grant_ref,created_at,revoked_at) VALUES (?,?,?,?,?,?)")
        .bind(revokedGrant, user, "revoked-client", "fixture-revoked", now, now),
      db.prepare("INSERT INTO grants (id,user_id,client_id,oauth_grant_ref,created_at,oauth_missing_at) VALUES (?,?,?,?,?,?)")
        .bind(staleGrant, user, "stale-client", "fixture-stale", now, Date.now() - 3_600_100),
      ...[partialGrant, revokedGrant].map(grant => db.prepare("INSERT INTO grant_accounts (grant_id,account_id,user_id,scope) VALUES (?,?,?,?)")
        .bind(grant, account, user, "mail.read")),
    ]);
    const counted = await worker.fetch(`${adminSite}/api/admin/accounts/${account}`, { headers: { cookie: session } });
    assert.equal((await counted.json() as { authorizedClients: number }).authorizedClients, 2);
    assert.ok(await db.prepare("SELECT revoked_at FROM grants WHERE id=?").bind(staleGrant).first("revoked_at"));
    await db.prepare("DELETE FROM grants WHERE id IN (?,?,?)").bind(partialGrant, revokedGrant, staleGrant).run();
    await kv.delete(partialRef);
    assert.equal((await worker.fetch(`${adminSite}/accounts/${inaccessible}`, { headers: { cookie: session } })).status, 404);
    const policyMarkup = await (await worker.fetch(adminSite + editorPath, { headers: { cookie: session, "accept-language": "zh-CN" } })).text();
    assert.ok(policyMarkup.includes('name="0:recipients_alias@mailcp.test"'));
    assert.ok(policyMarkup.includes('name="global:recipients"'));
    const ownerAddress = await db.prepare("SELECT address FROM accounts WHERE id=?").bind(account).first<string>("address");
    assert.ok(ownerAddress);
    assert.ok(/<option value="senders"[^>]*>仅限特定发件地址和收件人<\/option>/.test(policyMarkup));
    assert.equal((await savePolicy("12", {
      action_policy: "on", "0:group_send": "senders", "0:group_read": "on", "0:group_folders": "on",
      "0:group_state": "on",
      "0:confirm_read": "on", ["0:recipients_" + ownerAddress]: "mailcp.test",
      "0:recipients_alias@mailcp.test": "only@external.test",
    })).status, 303);
    await db.prepare("INSERT INTO credentials (account_id,kind,sealed,expires_at) VALUES (?,?,?,?)")
      .bind(account, "oauth", sealedCredential, sendCredential.expires_at).run();
    const rejected = (result: Awaited<ReturnType<typeof call>>) =>
      (result.structuredContent?.items as { error_code?: string }[])[0].error_code;
    const sendWith = (fields: Record<string, unknown>) => call("message_create", { items: [{ ...sendArguments.items[0], ...fields }] });
    assert.equal((await sendWith({})).structuredContent?.succeeded, 1);
    assert.equal(rejected(await sendWith({ cc: [{ address: "x@sub.mailcp.test" }] })), "PERMISSION_DENIED");
    assert.equal(rejected(await sendWith({ bcc: [{ address: "x@external.test" }] })), "PERMISSION_DENIED");
    assert.equal(rejected(await sendWith({ from: { address: "alias@mailcp.test" } })), "PERMISSION_DENIED");
    assert.equal((await sendWith({ from: { address: "alias@mailcp.test" }, to: [{ address: "only@external.test" }] })).structuredContent?.succeeded, 1);
    assert.equal(sentMessages.length, 3);
    const reading = { message_ids: [workMail, privateMail] };
    const readRequest = await call("message_get", reading);
    assert.equal(readRequest.structuredContent?.status, "confirmation_required");
    const readLink = (readRequest.structuredContent?.confirmation_required as { url: string }).url;
    const readJob = readRequest.structuredContent?.job_id;
    assert.equal((await call("job_get", { job_id: readJob })).structuredContent?.state, "awaiting_approval");
    const readDecision = await approveJob(readLink);
    assert.equal(readDecision.status, 303);
    const readDone = (await completedJob(readJob)).structuredContent;
    assert.equal(readDone?.state, "completed", JSON.stringify(readDone));
    assert.deepEqual((readDone?.result as { items: { id: string }[] }).items.map(item => item.id), [workMail, privateMail]);
    const rawRead = (await call("message_get", { message_ids: [workMail], format: "raw" })).structuredContent;
    assert.equal(rawRead?.status, "confirmation_required");
    const rawJob = rawRead?.job_id as string;
    assert.equal((await approveJob((rawRead?.confirmation_required as { url: string }).url)).status, 303);
    const jobExport = (result: Record<string, unknown> | undefined) => (result?.result as {
      items: { resource: { uri: string; resource_id: string; expires_at: string } }[];
    }).items[0].resource;
    const rawFile = jobExport((await completedJob(rawJob)).structuredContent);
    const rawStorage = await db.prepare("SELECT job_id,stored_at,retained_until FROM attachment_resources WHERE id=?")
      .bind(rawFile.resource_id).first<{ job_id: string; stored_at: number; retained_until: number }>();
    assert.equal(rawStorage?.job_id, rawJob);
    assert.equal(rawStorage!.retained_until - rawStorage!.stored_at, 7 * day);
    assert.equal(Date.parse(rawFile.expires_at), rawStorage!.retained_until);
    assert.equal(new URL(rawFile.uri).search, "");
    assert.deepEqual(jobExport((await call("job_get", { job_id: rawJob })).structuredContent), rawFile);
    assert.equal((await worker.fetch(rawFile.uri)).status, 401);
    await cleanDownloads(db, bucket, rawStorage!.stored_at + day);
    assert.ok(await bucket.head(`mailcp-job-downloads/${rawFile.resource_id}`));
    await fileAge.bind(Date.now() - 6 * day, rawFile.resource_id).run();
    const expired = Date.now() - 1000;
    const oldLink = new URL(rawFile.uri);
    oldLink.searchParams.set("expires", String(expired));
    oldLink.searchParams.set("signature", refs.hash("attachment-download", [rawFile.resource_id, rawJob, expired]));
    assert.equal((await worker.fetch(oldLink, { headers: { cookie: session } })).status, 200);
    const rawResponse = await worker.fetch(rawFile.uri, { headers: { cookie: session } });
    assert.equal(rawResponse.status, 200);
    assert.match(await rawResponse.text(), /The Weekly Report is ready/);
    await fileAge.bind(Date.now() - 7 * day, rawFile.resource_id).run();
    assert.equal((await worker.fetch(rawFile.uri, { headers: { cookie: session } })).status, 404);
    await cleanDownloads(db, bucket, Date.now());
    assert.equal(await bucket.head(`mailcp-job-downloads/${rawFile.resource_id}`), null);
    const expiredJob = (await call("job_get", { job_id: rawJob })).structuredContent;
    assert.equal((expiredJob?.result as { items: { error: { code: string } }[] }).items[0].error.code, "NOT_FOUND");
    const unfilteredPolicy = await db.prepare("SELECT folder_policy FROM grants WHERE id=?").bind(linked).first<string>("folder_policy");
    const allowWork = JSON.parse(unfilteredPolicy!);
    allowWork.accounts[account].read = { mode: "only", folders: [workFolder], roles: [] };
    await db.prepare("UPDATE grants SET folder_policy=?,permission_revision=permission_revision+1 WHERE id=?")
      .bind(JSON.stringify(allowWork), linked).run();
    const partialRead = (await call("job_get", { job_id: readJob })).structuredContent?.result as { items: { id: string }[]; next_cursor?: string };
    assert.deepEqual(partialRead?.items.map(item => item.id), [workMail]);
    assert.equal(partialRead?.next_cursor, undefined);
    await db.prepare("UPDATE grants SET folder_policy=?,permission_revision=permission_revision-1 WHERE id=?").bind(unfilteredPolicy, linked).run();
    const previousLabels = mailLabels.get("fixture-private")!;
    mailLabels.set("fixture-private", ["INBOX", "Label_restricted", "Label_allowed"]);
    await db.prepare("UPDATE grants SET folder_policy=? WHERE id=?").bind(JSON.stringify(allowWork), linked).run();
    const pagedArgs = { query: searchTerm, filter: { folder_ids: [workFolder.id] }, limit: 1 };
    const pagedSearch = (await call("message_search", pagedArgs)).structuredContent;
    assert.equal(pagedSearch?.status, "confirmation_required");
    assert.equal((await approveJob((pagedSearch?.confirmation_required as { url: string }).url)).status, 303);
    const pagedJob = pagedSearch?.job_id;
    const firstPage = (await completedJob(pagedJob)).structuredContent?.result as { items: { id: string }[]; has_more: boolean; next_cursor: string };
    assert.ok(firstPage?.has_more && firstPage.next_cursor, JSON.stringify(firstPage));
    const firstNative = refs.parse(firstPage.items[0].id, "message").parts[0];
    unavailableMessages.add(firstNative);
    const stillPaged = (await call("job_get", { job_id: pagedJob })).structuredContent?.result as typeof firstPage;
    assert.deepEqual(stillPaged.items, []);
    assert.equal(stillPaged.has_more, true);
    assert.equal(stillPaged.next_cursor, firstPage.next_cursor);
    const continued = (await call("message_search", { ...pagedArgs, cursor: stillPaged.next_cursor })).structuredContent;
    assert.equal(continued?.status, "confirmation_required");
    assert.equal((await approveJob((continued?.confirmation_required as { url: string }).url)).status, 303);
    const secondPage = (await completedJob(continued?.job_id)).structuredContent?.result as typeof firstPage;
    assert.equal(secondPage.items.length, 1);
    assert.notEqual(secondPage.items[0].id, firstPage.items[0].id);
    unavailableMessages.delete(firstNative);
    mailLabels.set("fixture-private", previousLabels);
    await db.prepare("UPDATE grants SET folder_policy=? WHERE id=?").bind(unfilteredPolicy, linked).run();
    const ownerRead = (enabled: number) => db.prepare("UPDATE grant_accounts SET owner_added=? WHERE grant_id=? AND account_id=? AND scope='mail.read'")
      .bind(enabled, linked, account).run();
    await ownerRead(0);
    assert.equal((await call("job_get", { job_id: readJob })).structuredContent?.result, undefined);
    await ownerRead(1);
    const createReadSelection = (await call("selection_create", { selector: { type: "ids", message_ids: [workMail] }, ttl: 60 })).structuredContent;
    assert.equal(createReadSelection?.status, "confirmation_required");
    const selectionLink = (createReadSelection?.confirmation_required as { url: string }).url;
    assert.equal((await approveJob(selectionLink)).status, 303);
    const readSelection = (await completedJob(createReadSelection?.job_id)).structuredContent?.result as { selection_id: string };
    const requestSelection = (await call("selection_get", { selection_id: readSelection.selection_id })).structuredContent;
    assert.equal(requestSelection?.status, "confirmation_required");
    const lifetime = await db.prepare("SELECT expires_at-(SELECT approval_expires_at FROM jobs WHERE id=?) AS grace FROM selections WHERE id=?")
      .bind(requestSelection?.job_id, readSelection.selection_id).first<number>("grace");
    assert.ok(lifetime !== null && lifetime >= 3_600_000);
    await call("job_cancel", { job_ids: [requestSelection?.job_id] });
    const readsBeforeConfirmation = gmailSearchFolders.length;
    const expiry = (await call("message_search", scopedSearch)).structuredContent;
    assert.equal(expiry?.status, "confirmation_required");
    const expiredLink = (expiry?.confirmation_required as { url: string }).url;
    await db.prepare("UPDATE jobs SET approval_expires_at=? WHERE id=?").bind(Date.now() - 1, expiry?.job_id).run();
    assert.equal((await worker.fetch(expiredLink, { method: "POST", headers: { cookie: session, origin: adminSite }, redirect: "manual",
      body: new URLSearchParams({ csrf, decision: "approve" }) })).status, 303);
    assert.match(await (await worker.fetch(expiredLink, { headers: { cookie: session } })).text(), /Request expired/);
    assert.equal((await call("job_get", { job_id: expiry?.job_id })).structuredContent?.state, "cancelled");
    assert.equal(gmailSearchFolders.length, readsBeforeConfirmation);
    folderLabels.push({ id: "Label_child", name: "Work/child", type: "user" });
    const removeFolder = () => call("folder_delete", { folder_ids: [workFolder.id], recursive: true });
    assert.equal((await removeFolder()).structuredContent?.failed, 1);
    assert.deepEqual(deletedFolders, []);
    mailLabels.set("fixture-work", ["INBOX"]);
    const removal = await removeFolder();
    assert.equal(removal.structuredContent?.succeeded, 1, JSON.stringify(removal.structuredContent));
    assert.deepEqual(deletedFolders, ["Label_child", "Label_allowed"]);
    assert.equal((await savePolicy("13", {
      action_policy: "on", "0:group_send": "recipients", "0:recipients": "mailcp.test",
    })).status, 303);
    assert.equal((await sendWith({ from: { address: "alias@mailcp.test" } })).structuredContent?.succeeded, 1);
    assert.equal(rejected(await sendWith({ from: { address: "alias@mailcp.test" }, to: [{ address: "only@external.test" }] })), "PERMISSION_DENIED");

    const destinationAccount = crypto.randomUUID();
    const destinationCredential = { ...sendCredential, access_token: "gmail-destination-fixture" };
    const destinationSecret = await new Vault(base.bindings).seal(destinationCredential, "credential", user, destinationAccount, "oauth");
    const savedSourcePolicy = await db.prepare("SELECT folder_policy FROM grants WHERE id=?").bind(linked).first<string>("folder_policy");
    const savedSourceSettings = await db.prepare("SELECT settings_json FROM accounts WHERE id=?").bind(account).first<string>("settings_json");
    assert.ok(savedSourcePolicy && savedSourceSettings);
    const setTransferPolicy = (confirm: string[], sourceConfirm: string[] = [], restrictPurge = false) => {
      const policy = JSON.parse(savedSourcePolicy);
      policy.accounts[destinationAccount] = { write: { mode: "only", folders: [], roles: ["inbox"] } };
      policy.actions.accounts[destinationAccount] = { confirm };
      policy.actions.accounts[account] = { ...policy.actions.accounts[account], confirm: sourceConfirm };
      if (restrictPurge) policy.accounts[account] = { ...policy.accounts[account], purge: { mode: "only", folders: [], roles: ["trash"] } };
      return db.prepare("UPDATE grants SET folder_policy=? WHERE id=?").bind(JSON.stringify(policy), linked).run();
    };
    await db.batch([
      db.prepare(`INSERT INTO accounts (id,user_id,provider,external_key,address,config_json,status,created_at)
        VALUES (?,?,'gmail','cross-destination','destination@mailcp.test',?,'active',?)`).bind(destinationAccount, user, config, now),
      db.prepare("INSERT INTO credentials (account_id,kind,sealed,expires_at) VALUES (?,?,?,?)")
        .bind(destinationAccount, "oauth", destinationSecret, destinationCredential.expires_at),
      db.prepare("INSERT INTO grant_accounts (grant_id,account_id,user_id,scope,owner_added) VALUES (?,?,?,?,1)")
        .bind(linked, destinationAccount, user, "account.read"),
      db.prepare("DELETE FROM grant_accounts WHERE grant_id=? AND account_id=? AND scope IN ('mail.insert','mail.move','trash.purge')").bind(linked, account),
    ]);
    for (const id of ["ok", "reject", "partial", "selection"]) mailLabels.set(`fixture-cross-${id}`, ["INBOX", "UNREAD", "STARRED"]);
    const crossRefs = (name: string) => ({ type: "ids", message_ids: [refs.id(account, "message", `fixture-cross-${name}`)] });
    const crossArgs = (name: string, folder = "INBOX") => ({
      selector: crossRefs(name), destination: { folder_id: refs.id(destinationAccount, "folder", folder) },
    });
    assert.equal((await call("message_move", crossArgs("ok"))).structuredContent?.code, "PERMISSION_DENIED");
    const sourceSettings = accountSettings(JSON.parse(savedSourceSettings));
    sourceSettings.permissions.delete = true;
    await db.prepare("UPDATE accounts SET settings_json=? WHERE id=?").bind(JSON.stringify(sourceSettings), account).run();
    await db.prepare("INSERT INTO grant_accounts (grant_id,account_id,user_id,scope,owner_added) VALUES (?,?,?,?,1)")
      .bind(linked, account, user, "trash.purge").run();
    assert.equal((await call("message_move", crossArgs("ok"))).structuredContent?.code, "REAUTH_REQUIRED");
    const fullGmail = JSON.stringify({ ...JSON.parse(config), scopes: ["https://mail.google.com/"] });
    await db.prepare("UPDATE accounts SET config_json=? WHERE id=?").bind(fullGmail, account).run();
    assert.equal((await call("message_move", crossArgs("ok"))).structuredContent?.code, "PERMISSION_DENIED");
    await db.prepare("INSERT INTO grant_accounts (grant_id,account_id,user_id,scope,owner_added) VALUES (?,?,?,?,1)")
      .bind(linked, destinationAccount, user, "mail.insert").run();
    await setTransferPolicy([], ["purge"], true);
    assert.equal((await call("message_move", crossArgs("ok"))).structuredContent?.code, "PERMISSION_DENIED");
    await setTransferPolicy([], ["purge"]);
    assert.equal((await call("message_move", crossArgs("ok", "Label_restricted"))).structuredContent?.code, "PERMISSION_DENIED");
    const confirmMove = await call("message_move", crossArgs("ok"));
    assert.equal(confirmMove.structuredContent?.status, "confirmation_required");
    assert.equal(crossMoveChanges.length, 0);
    const confirmMoveLink = (confirmMove.structuredContent?.confirmation_required as { url: string }).url;
    const movePreview = await worker.fetch(confirmMoveLink, { headers: { cookie: session, "accept-language": "zh-CN" } });
    assert.match(await movePreview.text(), /邮件将从原邮箱永久移除/);
    const approveMove = await approveJob(confirmMoveLink);
    assert.equal(approveMove.status, 303);
    const moved = await completedJob(confirmMove.structuredContent?.job_id);
    assert.equal(moved.structuredContent?.succeeded, 1, JSON.stringify(moved.structuredContent));
    const hiddenDestination = (moved.structuredContent?.items as { target_ref: string; resulting_ref?: string; result: { id?: string } }[])[0];
    assert.equal(hiddenDestination.target_ref, undefined);
    assert.equal(hiddenDestination.resulting_ref, undefined);
    assert.equal(hiddenDestination.result.id, undefined);
    await db.prepare("INSERT INTO grant_accounts (grant_id,account_id,user_id,scope,owner_added) VALUES (?,?,?,?,1)")
      .bind(linked, destinationAccount, user, "mail.read").run();
    const readableMove = await call("job_get", { job_id: confirmMove.structuredContent?.job_id });
    const moveResult = (readableMove.structuredContent?.items as { result: { id: string; previous_id: string } }[])[0].result;
    assert.equal(moveResult.id, refs.id(destinationAccount, "message", "moved-fixture-cross-ok"));
    assert.equal(moveResult.previous_id, undefined);
    assert.deepEqual(crossMoveChanges.slice(), ["insert:fixture-cross-ok", "delete:fixture-cross-ok"]);
    assert.ok(!mailLabels.has("fixture-cross-ok"));
    mailLabels.set("fixture-cross-query", ["INBOX", "UNREAD", "STARRED"]);
    await setTransferPolicy(["write"], ["read"]);
    const queryMoveArgs = {
      selector: { type: "query", account_ids: [account], filter: { is_read: false, is_starred: true }, max_count: 1,
        exclude_ids: [...mailLabels.keys()].filter(id => id !== "fixture-cross-query").map(id => refs.id(account, "message", id)) },
      destination: crossArgs("query").destination,
      options: { idempotency_key: "two-stage-move" },
    };
    const needsApproval = await call("message_move", queryMoveArgs);
    const queryJob = needsApproval.structuredContent?.job_id;
    assert.equal(needsApproval.structuredContent?.status, "confirmation_required");
    assert.equal(needsApproval.structuredContent?.selection_id, undefined);
    const frozen = (await call("job_get", { job_id: queryJob })).structuredContent;
    assert.equal(frozen?.state, "awaiting_approval", JSON.stringify(frozen));
    assert.equal(frozen?.selection_id, undefined);
    assert.equal(frozen?.total, undefined);
    assert.deepEqual(frozen?.items, []);
    assert.equal(await db.prepare("SELECT workflow_id FROM jobs WHERE id=?").bind(queryJob).first("workflow_id"), null);
    const queryLink = (frozen?.confirmation_required as { url: string }).url;
    assert.equal(new URL(queryLink).pathname, "/confirm/" + queryJob);
    const searchReview = await (await worker.fetch(queryLink, { headers: { cookie: session } })).text();
    assert.match(searchReview, /<h1>Search mail<\/h1>/);
    assert.match(searchReview, /<dt>Read<\/dt><dd><span>No/);
    assert.match(searchReview, /<dt>Starred<\/dt><dd><span>Yes/);
    assert.match(searchReview, /Excluded messages/);
    assert.doesNotMatch(searchReview, /permanently removed/);
    const readKey = reviewKey(searchReview);
    const browserReview = (url: string, key?: string) => worker.fetch(adminSite + "/api/admin" + new URL(url).pathname, {
      method: key ? "POST" : "GET",
      headers: { cookie: session, origin: adminSite, "x-mailcp-navigation": "1" },
      body: key ? new URLSearchParams({ csrf, review: key, decision: "approve" }) : undefined,
    });
    const readReceipt = await browserReview(queryLink, readKey);
    assert.equal(readReceipt.status, 200);
    assert.equal((await readReceipt.json() as { followUp?: boolean }).followUp, true);
    const writePending = (await completedJob(queryJob)).structuredContent;
    assert.equal(writePending?.state, "awaiting_approval");
    assert.equal(writePending?.phase, "executing");
    assert.equal(writePending?.total, undefined);
    assert.deepEqual(writePending?.items, []);
    const writeReview = await (await worker.fetch(queryLink, { headers: { cookie: session } })).text();
    assert.match(writeReview, /<h1>Move mail<\/h1>/);
    assert.match(writeReview, /permanently removed/);
    const followed = await (await browserReview(queryLink)).json() as { page: string; reviewKey: string };
    assert.equal(followed.page, "confirmation");
    assert.equal(followed.reviewKey, reviewKey(writeReview));
    assert.equal((await approveJob(queryLink, readKey)).status, 303);
    assert.equal((await call("job_get", { job_id: queryJob })).structuredContent?.state, "awaiting_approval");
    assert.ok(mailLabels.has("fixture-cross-query"));
    assert.equal((await approveJob(queryLink, reviewKey(writeReview))).status, 303);
    assert.equal((await completedJob(queryJob)).structuredContent?.succeeded, 1);
    assert.equal(crossMoveChanges.filter(change => change === "delete:fixture-cross-query").length, 1);
    const narrowRead = JSON.parse(savedSourcePolicy);
    narrowRead.accounts[account] = { ...narrowRead.accounts[account], read: { mode: "only", folders: [], roles: ["drafts"] } };
    await db.prepare("UPDATE grants SET folder_policy=?,permission_revision=permission_revision+1 WHERE id=?").bind(JSON.stringify(narrowRead), linked).run();
    const hiddenJob = (await call("job_get", { job_id: queryJob })).structuredContent;
    assert.equal(hiddenJob?.state, "completed");
    assert.equal(hiddenJob?.total, undefined);
    assert.deepEqual(hiddenJob?.items, []);
    const hiddenReplay = (await call("message_move", queryMoveArgs)).structuredContent;
    assert.equal(hiddenReplay?.selected, undefined);
    assert.deepEqual(hiddenReplay?.items, []);
    assert.equal(hiddenReplay?.selection_id, undefined);
    assert.equal(crossMoveChanges.filter(change => change === "delete:fixture-cross-query").length, 1);
    await db.prepare("UPDATE grants SET permission_revision=permission_revision-1 WHERE id=?").bind(linked).run();
    mailLabels.set("fixture-cross-readapprove", ["INBOX", "UNREAD", "STARRED"]);
    await setTransferPolicy([], ["read"]);
    const readOnlyReview = await call("message_move", {
      ...queryMoveArgs,
      selector: { ...queryMoveArgs.selector, exclude_ids: [...mailLabels.keys()].filter(id => id !== "fixture-cross-readapprove")
        .map(id => refs.id(account, "message", id)) },
      options: { idempotency_key: "move-after-read-review" },
    });
    assert.equal(readOnlyReview.structuredContent?.status, "confirmation_required");
    const readOnlyLink = (readOnlyReview.structuredContent?.confirmation_required as { url: string }).url;
    assert.equal((await approveJob(readOnlyLink)).status, 303);
    const readOnlyDone = (await completedJob(readOnlyReview.structuredContent?.job_id)).structuredContent;
    assert.equal(readOnlyDone?.state, "completed", JSON.stringify(readOnlyDone));
    assert.equal(readOnlyDone?.succeeded, 1);
    assert.equal((await (await browserReview(readOnlyLink)).json() as { followUp?: boolean }).followUp, undefined);
    const failedQuery = (await call("message_move", {
      ...queryMoveArgs,
      selector: { ...queryMoveArgs.selector, filter: { after: "2026-12-02T00:00:00Z", before: "2026-12-01T00:00:00Z" } },
      options: { idempotency_key: "invalid-time-range-after-approval" },
    })).structuredContent;
    assert.equal(failedQuery?.status, "confirmation_required");
    const failedLink = (failedQuery?.confirmation_required as { url: string }).url;
    const failedKey = reviewKey(await (await worker.fetch(failedLink, { headers: { cookie: session } })).text());
    const failedReceipt = await (await browserReview(failedLink, failedKey)).json() as { page: string; followUp?: boolean };
    assert.equal(failedReceipt.page, "confirmation-result");
    assert.equal(failedReceipt.followUp, true);
    assert.equal((await completedJob(failedQuery?.job_id)).structuredContent?.state, "failed");
    const failedPage = await (await browserReview(failedLink)).json() as { page: string; followUp?: boolean };
    assert.equal(failedPage.page, "confirmation-failed");
    assert.equal(failedPage.followUp, undefined);
    await setTransferPolicy([]);
    assert.equal(rejected(await call("message_move", crossArgs("reject"))), "INVALID_ARGUMENT");
    assert.deepEqual(mailLabels.get("fixture-cross-reject"), ["INBOX", "UNREAD", "STARRED"]);
    assert.ok(!crossMoveChanges.includes("delete:fixture-cross-reject"));
    const partial = await call("message_move", crossArgs("partial"));
    assert.equal(partial.structuredContent?.unknown, 1);
    assert.equal(rejected(partial), "PARTIAL_FAILURE");
    assert.ok(mailLabels.has("fixture-cross-partial"));
    assert.equal((partial.structuredContent?.items as { resulting_ref: string }[])[0].resulting_ref,
      refs.id(destinationAccount, "message", "moved-fixture-cross-partial"));
    assert.equal(rejected(await call("message_move", crossArgs("partial"))), "CONFLICT");
    assert.equal(crossMoveChanges.filter(change => change === "insert:fixture-cross-partial").length, 1);

    const movePolicy = await db.prepare("SELECT folder_policy FROM grants WHERE id=?").bind(linked).first<string>("folder_policy");
    const inboxOnly = JSON.parse(movePolicy!);
    inboxOnly.accounts[account].read = { mode: "only", folders: [], roles: ["inbox"] };
    await db.prepare("UPDATE grants SET folder_policy=? WHERE id=?").bind(JSON.stringify(inboxOnly), linked).run();
    const selectedForMove = await call("selection_create", { selector: crossRefs("selection") });
    const transferSelectionId = selectedForMove.structuredContent?.selection_id;
    assert.equal(typeof transferSelectionId, "string");
    mailLabels.set("fixture-cross-selection", ["SENT"]);
    const selectionPreview = await call("message_move", { selector: { type: "selection", selection_id: transferSelectionId },
      destination: crossArgs("selection").destination, options: { dry_run: true } });
    assert.deepEqual((selectionPreview.structuredContent?.preview as { sample: string[] }).sample, []);
    const hiddenSelection = (await call("selection_get", { selection_id: transferSelectionId })).structuredContent;
    const hiddenMember = (hiddenSelection?.items as { current_ref: string | null; original_ref?: string }[])[0];
    assert.equal(hiddenMember.original_ref, undefined);
    assert.equal(hiddenMember.current_ref, null);
    mailLabels.set("fixture-cross-selection", ["INBOX", "UNREAD", "STARRED"]);
    await db.prepare("UPDATE grants SET folder_policy=? WHERE id=?").bind(movePolicy, linked).run();
    const selectedMove = await call("message_move", { selector: { type: "selection", selection_id: transferSelectionId },
      destination: crossArgs("selection").destination });
    assert.equal(selectedMove.structuredContent?.status, "accepted");
    const transferJob = await completedJob(selectedMove.structuredContent?.job_id);
    assert.equal(transferJob.structuredContent?.succeeded, 1, JSON.stringify(transferJob.structuredContent));
    const staleSelection = await call("selection_get", { selection_id: transferSelectionId });
    assert.equal((staleSelection.structuredContent?.items as { status: string }[])[0].status, "stale");

    const trashFixture = "fixture-trash-empty";
    mailLabels.set(trashFixture, ["TRASH"]);
    const purgePolicy = JSON.parse(savedSourcePolicy);
    purgePolicy.actions.accounts[account] = { ...purgePolicy.actions.accounts[account], confirm: ["purge"] };
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO grant_accounts (grant_id,account_id,user_id,scope,owner_added) VALUES (?,?,?,?,1)")
        .bind(linked, account, user, "trash.purge"),
      db.prepare("UPDATE grants SET folder_policy=? WHERE id=?").bind(JSON.stringify(purgePolicy), linked),
    ]);
    const trashArgs = { account_ids: [account] };
    const syncTrash = await call("trash_empty", { ...trashArgs, options: { dry_run: true, execution: "sync" } });
    assert.equal(syncTrash.isError, true);
    const dryTrash = await call("trash_empty", { ...trashArgs, options: { dry_run: true, execution: "async" } });
    assert.equal(dryTrash.structuredContent?.status, "accepted", JSON.stringify(dryTrash.structuredContent));
    const dryTrashJob = (await completedJob(dryTrash.structuredContent?.job_id)).structuredContent;
    assert.equal(dryTrashJob?.state, "completed", JSON.stringify(dryTrashJob));
    assert.equal(dryTrashJob?.result, undefined);
    assert.equal(dryTrashJob?.total, undefined);
    const storedDryRun = await db.prepare("SELECT result_json FROM jobs WHERE id=?")
      .bind(dryTrash.structuredContent?.job_id).first<string>("result_json");
    assert.equal(JSON.parse(storedDryRun!).selected, 1);
    assert.ok(mailLabels.has(trashFixture));

    const clearTrash = await call("trash_empty", trashArgs);
    assert.equal(clearTrash.structuredContent?.status, "accepted", JSON.stringify(clearTrash.structuredContent));
    const trashJobId = clearTrash.structuredContent?.job_id;
    const trashJob = (await completedJob(trashJobId)).structuredContent;
    assert.equal(trashJob?.state, "awaiting_approval", JSON.stringify(trashJob));
    assert.ok(mailLabels.has(trashFixture));
    const trashApproval = (trashJob?.confirmation_required as { url: string }).url;
    assert.equal((await approveJob(trashApproval)).status, 303);
    const cleared = (await completedJob(trashJobId)).structuredContent;
    assert.equal(cleared?.state, "completed", JSON.stringify(cleared));
    assert.equal(cleared?.succeeded, undefined);
    assert.equal(mailLabels.has(trashFixture), false);
    assert.ok(mailLabels.has("fixture-work"));

    const orphan = `mailcp-downloads/${crypto.randomUUID()}`;
    const jobOrphan = `mailcp-job-downloads/${crypto.randomUUID()}`;
    const legacyOrphan = crypto.randomUUID();
    const registeredLegacy = crypto.randomUUID();
    await db.prepare(`INSERT INTO attachment_resources
      (id,user_id,account_id,grant_id,name,mime_type,size,purpose,expires_at,permission_revision,source_ref,account_version)
      SELECT ?,a.user_id,a.id,g.id,'legacy','text/plain',1,'download',?,g.permission_revision,?,a.auth_version
      FROM accounts a JOIN grants g ON g.user_id=a.user_id WHERE a.id=? AND g.id=?`)
      .bind(registeredLegacy, Date.now() + 600_000, workMail, account, linked).run();
    await Promise.all([bucket.put(orphan, "file"), bucket.put(jobOrphan, "file"), bucket.put(legacyOrphan, "unknown"),
      bucket.put(registeredLegacy, "x"), bucket.put("other/file", "unrelated")]);
    const fetchDownload = (id: string) => worker.fetch(`${adminSite}/resource/${id}`, { headers: { cookie: session } });
    const legacyDownload = await fetchDownload(registeredLegacy);
    assert.equal(legacyDownload.status, 200);
    assert.equal(await legacyDownload.text(), "x");
    assert.equal((await fetchDownload(legacyOrphan)).status, 404);
    const legacyExpiry = db.prepare("UPDATE attachment_resources SET expires_at=? WHERE id=?");
    await legacyExpiry.bind(Date.now() - 1, registeredLegacy).run();
    assert.equal(await (await fetchDownload(registeredLegacy)).text(), "x");
    await legacyExpiry.bind(Date.now() - day + 600_000, registeredLegacy).run();
    assert.equal((await fetchDownload(registeredLegacy)).status, 404);
    await cleanDownloads(db, bucket, Date.now() + day + 1000);
    assert.equal(await bucket.head(orphan), null);
    assert.equal(await bucket.head(jobOrphan), null);
    assert.equal(await bucket.head(registeredLegacy), null);
    assert.ok(await bucket.head(legacyOrphan));
    assert.ok(await bucket.head("other/file"));

    await db.batch([
      db.prepare("UPDATE grants SET folder_policy=? WHERE id=?").bind(savedSourcePolicy, linked),
      db.prepare("DELETE FROM grant_accounts WHERE grant_id=? AND account_id=? AND scope='trash.purge'").bind(linked, account),
      db.prepare("UPDATE accounts SET config_json=?,settings_json=? WHERE id=?").bind(config, savedSourceSettings, account),
      db.prepare("DELETE FROM accounts WHERE id=?").bind(destinationAccount),
    ]);
    await db.prepare("DELETE FROM credentials WHERE account_id=?").bind(account).run();
    const edit = (updatedAt: string) => worker.fetch(`${adminSite}/accounts/${account}`, {
      method: "POST", headers: { cookie: session, origin: adminSite }, redirect: "manual",
      body: new URLSearchParams({ csrf, revision: accountRevision, updated_at: updatedAt,
        display_name: "Operations", sender_name: "MailCP team", permissions_mode: "account", action_policy: "on",
        "mailbox:group_read": "only", "mailbox:role_read": "inbox" }),
    });
    assert.equal((await edit(String(Number(accountBaseline) - 1))).status, 409);
    const parallelEdits = await Promise.all([edit(accountBaseline), edit(accountBaseline)]);
    assert.deepEqual(parallelEdits.map(response => response.status).sort(), [303, 409]);
    const settings = await db.prepare("SELECT display_name,settings_json,settings_updated_at FROM accounts WHERE id=?").bind(account)
      .first<{ display_name: string; settings_json: string; settings_updated_at: number }>();
    assert.equal(settings?.display_name, "Operations");
    assert.ok(settings!.settings_updated_at > Number(accountBaseline));
    assert.equal(JSON.parse(settings!.settings_json).senderName, "MailCP team");
    assert.deepEqual(JSON.parse(settings!.settings_json).policy.folders.read.roles, ["inbox"]);
    const sendDenied = await call("message_create", sendArguments);
    assert.equal(sendDenied.structuredContent?.code, "PERMISSION_DENIED");

    const revokeOne = (origin = adminSite, csrfValue: string = csrf) => worker.fetch(`${adminSite}/clients/${linked}/revoke`, {
      method: "POST", headers: { origin, cookie: session }, redirect: "manual",
      body: new URLSearchParams({ csrf: csrfValue }),
    });
    assert.equal((await revokeOne(issuer)).status, 403);
    assert.equal((await revokeOne(adminSite, "invalid")).status, 403);
    const deleted = await revokeOne();
    assert.equal(deleted.status, 303);
    assert.equal(deleted.headers.get("location"), "/#clients-heading");
    assert.equal((await worker.fetch(adminSite + editorPath, { headers: { cookie: session } })).status, 404);
    assert.equal((await worker.fetch(`${adminSite}/clients/${duplicate}/permissions`, { headers: { cookie: session } })).status, 404);
    assert.equal((await revokeOne()).status, 404);
    const revoked = await worker.fetch(resource, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    assert.ok(revoked.status === 401 || revoked.status === 403);

    const revoke = await worker.fetch(`${adminSite}/clients/revoke`, {
      method: "POST", headers: { origin: adminSite, cookie: session }, redirect: "manual",
      body: new URLSearchParams({ csrf, client_id }),
    });
    assert.equal(revoke.status, 303);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM grants WHERE client_id=? AND revoked_at IS NULL").bind(client_id).first("count"), 0);

    const allReadOnlyResource = `${resource}/all-read-only`;
    const allReadOnlyMetadata = `${issuer}/.well-known/oauth-protected-resource/mcp/all-read-only`;
    const unauthenticated = await worker.fetch(allReadOnlyResource, { method: "POST" });
    assert.equal(unauthenticated.status, 401);
    assert.ok(unauthenticated.headers.get("www-authenticate")?.includes(allReadOnlyMetadata));
    const metadataResponse = await worker.fetch(allReadOnlyMetadata);
    assert.equal(metadataResponse.status, 200);
    assert.equal((await metadataResponse.json() as { resource: string }).resource, allReadOnlyResource);

    const enableWrites = await worker.fetch(`${adminSite}/accounts/${account}`, {
      method: "POST", headers: { cookie: session, origin: adminSite }, redirect: "manual",
      body: new URLSearchParams({ csrf, revision: "2", updated_at: String(settings!.settings_updated_at),
        display_name: "Operations", sender_name: "MailCP team", permissions_mode: "account", action_policy: "on",
        "mailbox:group_read": "on", "mailbox:group_write": "on", "mailbox:group_modify": "only",
        "mailbox:role_modify": "drafts", "mailbox:group_state": "on", "mailbox:group_send": "on" }),
    });
    assert.equal(enableWrites.status, 303);

    const allReadOnlyVerifier = randomPKCECodeVerifier();
    const allReadOnlyQuery = new URLSearchParams(query);
    allReadOnlyQuery.set("resource", allReadOnlyResource);
    allReadOnlyQuery.set("code_challenge", await calculatePKCECodeChallenge(allReadOnlyVerifier));
    allReadOnlyQuery.set("state", "all-read-only-test");
    async function approveAllReadOnly(...extra: string[]) {
      const response = await worker.fetch(`${adminSite}/oauth?${allReadOnlyQuery}`, { headers: { cookie: session } });
      assert.equal(response.status, 200);
      const markup = await response.text();
      assert.ok(markup.includes(`name="${account}:group_read"`));
      assert.ok(markup.includes(`name="${account}:group_send"`));
      const handle = /name="handle" value="([^"]+)"/.exec(markup)?.[1];
      assert.ok(handle);
      const cookies = response.headers.getSetCookie().map(cookie => cookie.split(";", 1)[0]);
      const form = new URLSearchParams({ csrf, handle, decision: "allow", permission: `${account}:account.read` });
      for (const scope of extra) form.append("permission", `${account}:${scope}`);
      return worker.fetch(`${adminSite}/oauth`, { method: "POST", redirect: "manual",
        headers: { cookie: [session, ...cookies].join("; "), origin: adminSite }, body: form });
    }
    const approvedAllReadOnly = await approveAllReadOnly("mail.read", "mail.modify", "mail.send");
    assert.equal(approvedAllReadOnly.status, 303);
    const allReadOnlyCode = new URL(approvedAllReadOnly.headers.get("location")!).searchParams.get("code");
    assert.ok(allReadOnlyCode);
    const allReadOnlyTokenResponse = await worker.fetch(`${issuer}/api/oauth/token`, { method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", client_id, code: allReadOnlyCode, redirect_uri: redirect,
        code_verifier: allReadOnlyVerifier, resource: allReadOnlyResource }) });
    assert.equal(allReadOnlyTokenResponse.status, 200);
    const allReadOnlyToken = (await allReadOnlyTokenResponse.json() as { access_token: string; scope: string });
    assert.deepEqual(allReadOnlyToken.scope.split(" ").sort(), ["account.read", "folder.read", "mail.modify", "mail.read", "mail.send", "mcp"]);
    assert.equal((await worker.fetch(resource, { method: "POST", headers: {
      authorization: `Bearer ${allReadOnlyToken.access_token}`,
    } })).status, 401);
    const legacyRpc = (target: string, accessToken: string, payload: unknown) => worker.fetch(target, {
      method: "POST", headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json",
        accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify(payload),
    });
    const clientInfo = { name: "runtime", version: "1" };
    const initialize = { jsonrpc: "2.0", id: "batch-init", method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo } };
    const batchedInit = await legacyRpc(allReadOnlyResource, allReadOnlyToken.access_token, [initialize]);
    assert.equal(batchedInit.status, 200);
    assert.match(await batchedInit.text(), /"protocolVersion"\s*:\s*"2025-11-25"/);
    const readOnlyConnection = () => db.prepare("SELECT oauth_connected_at FROM grants WHERE user_id=? AND oauth_resource=? AND revoked_at IS NULL")
      .bind(user, allReadOnlyResource).first("oauth_connected_at");
    assert.equal(await readOnlyConnection(), null);
    const ready = await legacyRpc(allReadOnlyResource, allReadOnlyToken.access_token, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(ready.status, 202);
    assert.ok(await readOnlyConnection());
    const reader = new Client({ name: "mailcp-runtime-all-read-only", version: "1.0.0" });
    try {
      await reader.connect(new StreamableHTTPClientTransport(new URL(allReadOnlyResource), {
        authProvider: { token: async () => allReadOnlyToken.access_token }, fetch: async (input, init) => worker.fetch(input, init),
      }));
      const listed = (await reader.listTools()).tools;
      assert.equal(listed.length, registered.length);
      assert.deepEqual(listed.map(tool => tool.name).sort(), registered.map(tool => tool.name).sort());
      assert.ok(listed.every(tool => tool.annotations?.readOnlyHint === true));
      assert.equal(listed.find(tool => tool.name === "message_send")?.annotations?.destructiveHint, true);
      for (const tool of listed) {
        const standard = registered.find(item => item.name === tool.name);
        assert.deepEqual(tool.inputSchema, standard?.inputSchema);
        assert.deepEqual(tool.outputSchema, standard?.outputSchema);
        assert.equal(tool.description, standard?.description);
        assert.deepEqual({ ...tool.annotations, readOnlyHint: standard?.annotations?.readOnlyHint }, standard?.annotations);
      }
      const attachment = listed.find(tool => tool.name === "attachment_get");
      const format = attachment?.inputSchema.properties?.format;
      assert.ok(format && typeof format === "object" && "enum" in format);
      assert.ok(Array.isArray(format.enum) && format.enum.includes("resource"));
      const read = await reader.callTool({ name: "account_get", arguments: { account_id: account } });
      assert.equal((read.structuredContent as Record<string, unknown>)?.id, account);
      const selection = await reader.callTool({ name: "selection_create", arguments: {
        selector: { type: "ids", message_ids: [fake] },
      } });
      assert.equal(selection.isError, undefined);
      const selectionId = (selection.structuredContent as Record<string, unknown>)?.selection_id;
      assert.equal(typeof selectionId, "string");
      const removed = await reader.callTool({ name: "selection_delete", arguments: { selection_ids: [selectionId] } });
      assert.equal(removed.isError, undefined);
      const missing = await reader.callTool({ name: "selection_get", arguments: { selection_id: selectionId } });
      assert.equal(missing.isError, true);

      const consent = await worker.fetch(`${adminSite}/oauth?${query}`, { headers: { cookie: session, "accept-language": "zh-CN" } });
      const markup = await consent.text();
      assert.match(markup, /<summary>权限<\/summary>[\s\S]*使用全局设置[\s\S]*所有账号/);
      const handle = /name="handle" value="([^"]+)"/.exec(markup)?.[1];
      assert.ok(handle);
      const cookies = consent.headers.getSetCookie().map(cookie => cookie.split(";", 1)[0]);
      const form = new URLSearchParams({ csrf, handle, decision: "allow", permissions_mode: "policies", all_accounts: "yes", known_account: account,
        action_policy: "on", "global:group_send": "recipients", "global:recipients": "mailcp.test", "global:confirm_send": "on",
        "global:group_read": "on", "global:group_write": "except", "global:names_write": '["favorites"]',
        "global:group_modify": "only", "global:role_modify": "drafts",
        [`${account}:group_modify`]: "only", [`${account}:folders_modify`]: JSON.stringify([workFolder]), [`${account}:confirm_modify`]: "on",
      });
      const approved = await worker.fetch(`${adminSite}/oauth`, { method: "POST", redirect: "manual",
        headers: { cookie: [session, ...cookies].join("; "), origin: adminSite }, body: form });
      assert.equal(approved.status, 303, approved.status !== 303 ? await approved.text() : undefined);
      const code = new URL(approved.headers.get("location")!).searchParams.get("code");
      assert.ok(code);
      const minted = await worker.fetch(`${issuer}/api/oauth/token`, { method: "POST", body: new URLSearchParams({
        grant_type: "authorization_code", client_id, code, redirect_uri: redirect, code_verifier: verifier, resource,
      }) });
      assert.equal(minted.status, 200);
      const { access_token: allAccountsToken, scope: allAccountsScope } = await minted.json() as { access_token: string; scope: string };
      assert.deepEqual(allAccountsScope.split(" ").sort(), ["account.read", "folder.read", "mail.copy", "mail.create", "mail.draft.edit", "mail.insert", "mail.read", "mail.send", "mcp"]);
      const sendPolicy = await db.prepare("SELECT folder_policy FROM grants WHERE user_id=? AND future_account_scopes<>'[]'")
        .bind(user).first<string>("folder_policy");
      assert.deepEqual(JSON.parse(sendPolicy!).actions.global, { confirm: ["send"], send: { recipients: ["mailcp.test"] } });

      const storage = new Accounts({ ...base.bindings, DB: db as unknown as D1Database });
      const bindFuture = () => storage.bind(user, "gmail", "future-mailbox", "future@mailcp.test", JSON.parse(config), sendCredential,
        accountSettings({ permissions: { read: true, write: true, send: false } }), null);
      const future = await bindFuture();
      const excluded = await reader.callTool({ name: "account_get", arguments: { account_id: future } });
      assert.equal((excluded.structuredContent as { code?: string })?.code, "PERMISSION_DENIED");
      const all = new Client({ name: "mailcp-runtime-all-accounts", version: "1.0.0" });
      try {
        await all.connect(new StreamableHTTPClientTransport(new URL(resource), {
          authProvider: { token: async () => allAccountsToken }, fetch: async (input, init) => worker.fetch(input, init),
        }));
        const result = await all.callTool({ name: "account_list", arguments: {} });
        const { items } = result.structuredContent as { items: { id: string; capabilities: Record<string, string> }[] };
        assert.deepEqual(items.map(item => item.id).sort(), [account, future].sort());
        assert.equal(items.find(item => item.id === account)?.capabilities["mail.read"], "unsupported");
        assert.equal(items.find(item => item.id === future)?.capabilities["mail.read"], "native");
        assert.equal(items.find(item => item.id === future)?.capabilities["mail.create"], "native");
        assert.equal(items.find(item => item.id === future)?.capabilities["mail.draft.edit"], "native");
        assert.equal(items.find(item => item.id === future)?.capabilities["mail.modify"], "unsupported");
        assert.equal(items.find(item => item.id === future)?.capabilities["mail.send"], "unsupported");
        await storage.disconnect(user, future);
        const allAccountsHome = await worker.fetch(`${adminSite}/`, { headers: { cookie: session, "accept-language": "zh-CN" } });
        const allAccountsHomeMarkup = await allAccountsHome.text();
        assert.match(allAccountsHomeMarkup, /class="home-row-meta">所有账号<\/span>/);
        assert.ok(!allAccountsHomeMarkup.includes(`href="/accounts/${future}"`));
        assert.equal(await bindFuture(), future);
        const reconnected = await all.callTool({ name: "account_get", arguments: { account_id: future } });
        assert.equal(reconnected.isError, undefined);

        const allGrant = await db.prepare("SELECT id FROM grants WHERE user_id=? AND json_array_length(future_account_scopes)>0").bind(user).first<string>("id");
        assert.ok(allGrant);
        const initialGrant = await storage.clientGrant(user, allGrant);
        assert.deepEqual(initialGrant.folderPolicy.global?.modify, { mode: "only", folders: [], roles: ["drafts"] });
        assert.deepEqual(initialGrant.folderPolicy.global?.write, { mode: "except", folders: [], roles: [], names: ["favorites"] });
        assert.deepEqual(initialGrant.folderPolicy.accounts?.[account]?.modify, { mode: "only", folders: [workFolder], roles: [] });
        assert.deepEqual(initialGrant.folderPolicy.actions?.accounts[account], { confirm: ["modify"] });
        const active = await storage.list(user, "", -1);
        const futureIndex = active.findIndex(item => item.id === future);
        const otherIndex = active.findIndex(item => item.id === account);
        const editorPath = `${adminSite}/clients/${allGrant}/permissions`;
        const editor = await worker.fetch(editorPath, { headers: { cookie: session } });
        const markup = await editor.text();
        assert.ok(markup.includes("future@mailcp.test") && markup.includes("test@mailcp.test"));
        assert.match(markup, /name="all_accounts"[^>]*checked[^>]*>Allow access to all accounts/);
        assert.match(markup, /<h3>Mail permissions<\/h3>\s*<div class="permission-setting">\s*<div><strong>Basic access<\/strong>/);
        assert.doesNotMatch(markup, /These permissions apply to accounts|Exact name, case-sensitive/);
        const form = new URLSearchParams({ csrf, revision: "1", account_snapshot: JSON.stringify(accountSnapshot(active)), permissions_mode: "bulk",
          "global:group_read": "on", "global:group_state": "on", [`${futureIndex}:enabled`]: "on", [`${futureIndex}:inherit`]: "on",
          [`${otherIndex}:enabled`]: "on" });
        const update = await worker.fetch(editorPath, { method: "POST", headers: { cookie: session, origin: adminSite }, body: form, redirect: "manual" });
        assert.equal(update.status, 303, update.status !== 303 ? await update.text() : undefined);
        const added = await storage.bind(user, "gmail", "after-edit", "after-edit@mailcp.test", JSON.parse(config), sendCredential,
          accountSettings({ permissions: { read: true, write: true, send: true } }), null);
        const resultAfterEdit = await all.callTool({ name: "account_list", arguments: {} });
        const accountsAfter = (resultAfterEdit.structuredContent as { items: typeof items }).items;
        assert.equal(accountsAfter.find(item => item.id === future)?.capabilities["mail.modify"], "native");
        assert.equal(accountsAfter.find(item => item.id === future)?.capabilities["mail.create"], "unsupported");
        assert.equal(accountsAfter.find(item => item.id === added)?.capabilities["mail.modify"], "native");
        assert.equal(accountsAfter.find(item => item.id === added)?.capabilities["mail.send"], "unsupported");
        assert.equal(accountsAfter.find(item => item.id === account)?.capabilities["mail.modify"], "unsupported");

        const saveAccountCoverage = async (revision: string, includeAll: boolean, newlyIncluded?: string) => {
          const rows = (await storage.list(user, "", -1)).filter(row => row.status === "active");
          const edit = new URLSearchParams({ csrf, revision, account_snapshot: JSON.stringify(accountSnapshot(rows)), permissions_mode: "bulk",
            all_accounts_mode: "edit", "global:group_read": "on", "global:group_state": "on" });
          if (includeAll) edit.set("all_accounts", "yes");
          rows.forEach((row, index) => {
            if (!includeAll) edit.set(`${index}:enabled`, "on");
            if (row.id !== account && row.id !== newlyIncluded) edit.set(`${index}:inherit`, "on");
          });
          const updated = await worker.fetch(editorPath, { method: "POST", headers: { cookie: session, origin: adminSite }, body: edit, redirect: "manual" });
          assert.equal(updated.status, 303, updated.status !== 303 ? await updated.text() : undefined);
        };
        const addMailbox = (key: string) => storage.bind(user, "gmail", key, `${key}@mailcp.test`, JSON.parse(config), sendCredential,
          accountSettings({ permissions: { read: true, write: true, send: true } }), null);
        const getAccount = async (id: string) => (await all.callTool({ name: "account_get", arguments: { account_id: id } }))
          .structuredContent as { id?: string; code?: string; capabilities?: Record<string, string> };
        await saveAccountCoverage("2", false);
        const existing = await addMailbox("after-all-disabled");
        assert.equal((await getAccount(existing)).code, "PERMISSION_DENIED");
        assert.equal((await getAccount(future)).id, future);
        await saveAccountCoverage("3", true, existing);
        assert.equal((await getAccount(existing)).capabilities?.["mail.modify"], "native");
        assert.equal((await getAccount(account)).capabilities?.["mail.modify"], "unsupported");
        const later = await addMailbox("after-all-enabled");
        assert.equal((await getAccount(later)).capabilities?.["mail.modify"], "native");

        // Replacement waits until the new connection is used and only applies to that MCP resource.
        await db.prepare("UPDATE grants SET oauth_resource=NULL,oauth_connected_at=NULL WHERE id=?").bind(allGrant).run();
        const renewedVerifier = randomPKCECodeVerifier();
        const renewedQuery = new URLSearchParams(query);
        renewedQuery.set("code_challenge", await calculatePKCECodeChallenge(renewedVerifier));
        const renewedConsent = await worker.fetch(`${adminSite}/oauth?${renewedQuery}`, { headers: { cookie: session } });
        const renewedHandle = /name="handle" value="([^"]+)"/.exec(await renewedConsent.text())?.[1];
        assert.ok(renewedHandle);
        const renewedCookies = renewedConsent.headers.getSetCookie().map(cookie => cookie.split(";", 1)[0]);
        const renewed = await worker.fetch(`${adminSite}/oauth`, { method: "POST", redirect: "manual",
          headers: { cookie: [session, ...renewedCookies].join("; "), origin: adminSite },
          body: new URLSearchParams({ csrf, handle: renewedHandle, decision: "allow", permission: `${account}:account.read` }),
        });
        assert.equal(renewed.status, 303);
        assert.equal((await getAccount(later)).id, later);
        const newCode = new URL(renewed.headers.get("location")!).searchParams.get("code");
        assert.ok(newCode);
        const renewal = await worker.fetch(`${issuer}/api/oauth/token`, { method: "POST", body: new URLSearchParams({
          grant_type: "authorization_code", client_id, code: newCode, redirect_uri: redirect, code_verifier: renewedVerifier, resource,
        }) });
        assert.equal(renewal.status, 200);
        const { access_token: renewedToken } = await renewal.json() as { access_token: string };
        assert.equal((await getAccount(later)).id, later);
        const malformed = await worker.fetch(resource, { method: "POST", headers: { authorization: `Bearer ${renewedToken}`,
          "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "bad-init", method: "initialize", params: {} }),
        });
        assert.match(await malformed.text(), /"error"/);
        const offer = await legacyRpc(resource, renewedToken, { ...initialize,
          params: { ...initialize.params, protocolVersion: "2024-01-01" } });
        assert.equal(offer.status, 200);
        assert.match(await offer.text(), /"protocolVersion"\s*:\s*"2025-/);
        assert.equal((await getAccount(later)).id, later);
        const modernVersion = "2026-07-28";
        const discovery = await worker.fetch(resource, { method: "POST", headers: { authorization: `Bearer ${renewedToken}`,
          "content-type": "application/json", accept: "application/json, text/event-stream",
          "mcp-protocol-version": modernVersion, "mcp-method": "server/discover" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "discover", method: "server/discover", params: { _meta: {
            [PROTOCOL_VERSION_META_KEY]: modernVersion, [CLIENT_INFO_META_KEY]: clientInfo, [CLIENT_CAPABILITIES_META_KEY]: {},
          } } }),
        });
        assert.equal(discovery.status, 200);
        assert.match(await discovery.text(), /"supportedVersions"\s*:\s*\["2026-07-28"\]/);
        assert.equal((await getAccount(later)).id, later);
        const legacyRef = await db.prepare("SELECT oauth_grant_ref FROM grants WHERE id=?").bind(allGrant).first<string>("oauth_grant_ref");
        assert.ok(legacyRef);
        const legacyKey = `grant:${user}:${legacyRef}`;
        const legacyRecord = await kv.get(legacyKey);
        assert.ok(legacyRecord);
        await kv.delete(legacyKey);
        const directCall = (accountId: string) => legacyRpc(resource, renewedToken, { jsonrpc: "2.0", id: "direct-call", method: "tools/call",
          params: { name: "account_get", arguments: { account_id: accountId } } });
        assert.match(await (await directCall(inaccessible)).text(), /"isError"\s*:\s*true/);
        assert.equal(await db.prepare("SELECT oauth_reconcile_at FROM grants WHERE user_id=? AND oauth_resource=? AND revoked_at IS NULL")
          .bind(user, resource).first("oauth_reconcile_at"), null);
        const successfulCall = await directCall(account);
        assert.equal(successfulCall.status, 200);
        const successfulBody = await successfulCall.text();
        assert.ok(successfulBody.includes(`"id":"${account}"`));
        assert.doesNotMatch(successfulBody, /"isError"\s*:\s*true/);
        assert.equal(await db.prepare("SELECT revoked_at FROM grants WHERE id=?").bind(allGrant).first("revoked_at"), null);
        const retry = await db.prepare("SELECT id,oauth_reconcile_at FROM grants WHERE user_id=? AND oauth_reconcile_at IS NOT NULL")
          .bind(user).first<{ id: string; oauth_reconcile_at: number }>();
        assert.ok(retry && retry.oauth_reconcile_at > Date.now());
        await kv.put(legacyKey, legacyRecord);
        await db.prepare("UPDATE grants SET oauth_reconcile_at=? WHERE id=?").bind(Date.now() - 1, retry.id).run();
        await (await directCall(account)).text();
        for (let attempt = 0; attempt < 40; attempt++) {
          if (await db.prepare("SELECT revoked_at FROM grants WHERE id=?").bind(allGrant).first("revoked_at")) break;
          await setTimeout(25);
        }
        assert.ok(await db.prepare("SELECT revoked_at FROM grants WHERE id=?").bind(allGrant).first("revoked_at"));
        const old = await worker.fetch(resource, { method: "POST", headers: { authorization: `Bearer ${allAccountsToken}` } });
        assert.ok(old.status === 401 || old.status === 403, `Old authorization returned ${old.status}`);
        const separate = await reader.callTool({ name: "account_get", arguments: { account_id: account } });
        assert.equal((separate.structuredContent as { id: string }).id, account);
      } finally { await all.close(); }
    } finally { await reader.close(); }
  } finally {
    await client?.close();
    await mf.dispose();
  }
});

test("workerd binds Outlook with device authorization and a public client", { timeout: 30_000 }, async () => {
  const microsoft = "https://login.microsoftonline.com";
  const tenant = "9188040d-6c67-4c5b-b112-36a304b66dad";
  const authority = `${microsoft}/consumers/oauth2/v2.0`;
  const discovery = `${microsoft}/consumers/v2.0/.well-known/openid-configuration`;
  const jwks = `${microsoft}/consumers/discovery/v2.0/keys`;
  const verification = "https://login.microsoft.com/device";
  const clientId = "outlook-public-fixture";
  const address = "fixture@outlook.com";
  const owner = "fixture-owner";
  const secretCode = "fixture-private-device-code";
  const refresh = "fixture-renewal-token";
  const scopes = ["offline_access", "User.Read", "Mail.Read", "openid", "profile"];
  const keyPair = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]),
  }, true, ["sign", "verify"]);
  const jwk = { ...await crypto.subtle.exportKey("jwk", keyPair.publicKey), kid: "outlook-fixture", alg: "RS256", use: "sig" };
  const timestamp = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode({
    iss: `${microsoft}/${tenant}/v2.0`, tid: tenant, aud: clientId, sub: "profile-id", iat: timestamp, exp: timestamp + 300,
  })}`;
  const signature = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, Buffer.from(jwt)));
  const idToken = `${jwt}.${signature.toString("base64url")}`;
  let polls = 0;
  let keyReads = 0;
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...base, bindings: {
      ...base.bindings, ADMIN_ORIGIN: adminSite, LOGIN_OWNER_SUBJECT: owner,
      MICROSOFT_CLIENT_ID: clientId, MICROSOFT_AUTH_MODE: "device", MICROSOFT_TENANT: "consumers",
    },
    outboundService: { node: async (request, response) => {
      const url = new URL(request.url!, `https://${request.headers.host}`);
      let body: object;
      if (url.origin === "https://graph.microsoft.com") {
        assert.equal(url.pathname, "/v1.0/me");
        assert.equal(request.headers.authorization, "Bearer fixture-graph-token");
        body = { id: "profile-id", mail: address, displayName: "Fixture Outlook" };
      } else if (url.href === discovery) {
        body = { issuer: `${microsoft}/{tenantid}/v2.0`, device_authorization_endpoint: `${authority}/devicecode`,
          authorization_endpoint: `${authority}/authorize`, token_endpoint: `${authority}/token`, jwks_uri: jwks };
      } else if (url.href === jwks) {
        keyReads++;
        body = { keys: [jwk] };
      } else {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        assert.equal(form.get("client_id"), clientId);
        assert.equal(form.has("client_secret"), false);
        if (url.href === `${authority}/devicecode`) {
          assert.deepEqual(form.get("scope")?.split(" "), scopes);
          body = { user_code: "OUTLOOK-CODE", device_code: secretCode, verification_uri: verification, expires_in: 900, interval: 1 };
        } else {
          assert.equal(url.href, `${authority}/token`);
          assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
          assert.equal(form.get("device_code"), secretCode);
          if (++polls === 1) {
            response.statusCode = 400;
            body = { error: "authorization_pending" };
          } else {
            body = { token_type: "Bearer", access_token: "fixture-graph-token", refresh_token: refresh,
              expires_in: 3600, scope: scopes.join(" "), id_token: idToken };
          }
        }
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    } },
  }));
  try {
    const worker = await testClient(mf);
    const db = await initializeDatabase(mf);
    const user = crypto.randomUUID();
    const csrf = crypto.randomUUID();
    const session = crypto.randomUUID();
    const now = Date.now();
    await db.batch([
      db.prepare("INSERT INTO users (id,identity_issuer,identity_subject,status,created_at) VALUES (?,?,?,'active',?)")
        .bind(user, identityIssuer, owner, now),
      db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").bind(refs.hash("session", session), user, csrf, now + 600_000),
    ]);
    const cookie = `mailcp_session=${session}`;
    const start = await worker.fetch(`${adminSite}/accounts/new/outlook`, {
      method: "POST", headers: { cookie, origin: adminSite }, body: new URLSearchParams({ csrf, address, read: "on" }),
    });
    const markup = await start.text();
    assert.equal(start.status, 200, markup);
    assert.match(markup, /OUTLOOK-CODE/);
    assert.ok(markup.includes(verification));
    assert.ok(!markup.includes(secretCode));
    const flow = markup.match(/name="flow" value="([^"]+)"/)?.[1];
    assert.ok(flow);
    const deviceCookie = secureCookie(start, "mailcp_browser");
    const finish = (cookies: string, origin: string) => worker.fetch(`${adminSite}/auth/outlook/device`, {
      method: "POST", headers: { cookie: cookies, origin }, body: new URLSearchParams({ csrf, flow }), redirect: "manual",
    });
    assert.equal((await finish(cookie, adminSite)).status, 400);
    assert.equal((await finish(`${cookie}; ${deviceCookie}`, issuer)).status, 403);
    assert.equal(polls, 0);
    const result = await finish(`${cookie}; ${deviceCookie}`, adminSite);
    assert.equal(result.status, 303, result.status !== 303 ? await result.text() : undefined);
    assert.equal(result.headers.get("location"), "/");
    assert.equal(polls, 2);
    assert.equal(keyReads, 1);
    const linked = await db.prepare("SELECT accounts.address, credentials.sealed FROM accounts JOIN credentials ON accounts.id=credentials.account_id WHERE provider='outlook'")
      .first<{ address: string; sealed: string }>();
    assert.equal(linked?.address, address);
    assert.ok(linked?.sealed && !linked.sealed.includes(refresh));
    assert.equal((await finish(`${cookie}; ${deviceCookie}`, adminSite)).status, 400);
    const restart = await worker.fetch(`${adminSite}/accounts/new/outlook`, {
      method: "POST", headers: { cookie, origin: adminSite },
      body: new URLSearchParams({ csrf, address, read: "on" }),
    });
    const restartFlow = (await restart.text()).match(/name="flow" value="([^"]+)"/)?.[1];
    assert.ok(restartFlow);
    const retryCookie = `${cookie}; ${secureCookie(restart, "mailcp_browser")}`;
    const canceled = await worker.fetch(`${adminSite}/auth/outlook/device`, {
      method: "POST", headers: { cookie: retryCookie, origin: adminSite }, redirect: "manual",
      body: new URLSearchParams({ csrf, flow: restartFlow, decision: "cancel" }),
    });
    assert.equal(canceled.status, 303);
    const retry = await worker.fetch(`${adminSite}/api/admin${canceled.headers.get("location")}`, { headers: { cookie: retryCookie } });
    const page = await retry.json() as PageData;
    assert.ok(page.page === "new-account" && page.setup?.address === address && page.setup.policy.scopes.includes("mail.read"));
    assert.equal(polls, 2);
  } finally {
    await mf.dispose();
  }
});

test("workerd admits only the configured Cloudflare owner after PKCE and a verified profile", { timeout: 30_000 }, async () => {
  const owner = "fixture-owner";
  const nonOwner = "fixture-other-member";
  const clientId = "mailcp-public-login-fixture";
  const callbackUri = `${issuer}/auth/login/callback`;
  const keyPair = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]),
  }, true, ["sign", "verify"]);
  const jwk = { ...await crypto.subtle.exportKey("jwk", keyPair.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  let authorization: URL;
  let exchanges = 0;
  const profileReads: string[] = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...base, bindings: { ...base.bindings, LOGIN_CLIENT_ID: clientId, LOGIN_OWNER_SUBJECT: owner },
    outboundService: { node: async (request, response) => {
      const url = new URL(request.url!, `https://${request.headers.host}`);
      let body: object;
      if (url.origin === "https://api.cloudflare.com") {
        assert.equal(url.pathname, "/client/v4/user");
        assert.equal(request.method, "GET");
        assert.equal(request.headers.accept, "application/json");
        const code = /^Bearer fixture-(.+)$/.exec(request.headers.authorization ?? "")?.[1];
        assert.ok(code);
        profileReads.push(code);
        if (code === "ungranted-profile") response.statusCode = 403;
        body = code === "ungranted-profile" ? { success: false } : {
          success: true,
          result: {
            id: code === "different-profile" ? nonOwner : owner, email: "owner@example.test",
            first_name: code === "email-only" ? "" : "Fixture &", last_name: code === "email-only" ? null : "Owner",
          },
        };
      } else if (url.href === `${identityIssuer}/.well-known/openid-configuration`) {
        body = {
          issuer: identityIssuer, authorization_endpoint: `${identityIssuer}/oauth2/auth`,
          token_endpoint: `${identityIssuer}/oauth2/token`, jwks_uri: `${identityIssuer}/.well-known/jwks.json`,
          response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"], id_token_signing_alg_values_supported: ["RS256"],
        };
      } else if (url.href === `${identityIssuer}/.well-known/jwks.json`) {
        body = { keys: [jwk] };
      } else {
        assert.equal(url.href, `${identityIssuer}/oauth2/token`);
        assert.equal(request.method, "POST");
        assert.equal(request.headers.authorization, undefined);
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        assert.equal(form.get("client_id"), clientId);
        assert.equal(form.get("grant_type"), "authorization_code");
        assert.equal(form.get("redirect_uri"), callbackUri);
        assert.equal(form.has("client_secret"), false);
        assert.equal(await calculatePKCECodeChallenge(form.get("code_verifier")!), authorization.searchParams.get("code_challenge"));
        exchanges++;
        const code = form.get("code");
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: identityIssuer, aud: clientId, sub: code === "non-owner" ? nonOwner : owner, iat: now, exp: now + 300,
          nonce: code === "wrong-nonce" ? "unexpected" : authorization.searchParams.get("nonce"),
        };
        const jwt = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode(claims)}`;
        const signature = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, Buffer.from(jwt)));
        if (code === "wrong-signature") signature[0] ^= 1;
        body = {
          token_type: "Bearer", access_token: `fixture-${code}`, id_token: `${jwt}.${signature.toString("base64url")}`,
          ...(code === "ungranted-profile" ? {} : { scope: code === "missing-scope" ? "openid" : "openid user-details.read" }),
        };
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    } },
  }));
  try {
    const worker = await testClient(mf, issuer);
    const db = await initializeDatabase(mf);
    async function begin(code: string) {
      const login = await worker.fetch(`${issuer}/auth/login`, { redirect: "manual" });
      assert.equal(login.status, 303, login.status !== 303 ? await login.text() : undefined);
      assert.equal(login.headers.get("cache-control"), "no-store");
      authorization = new URL(login.headers.get("location")!);
      assert.equal(`${authorization.origin}${authorization.pathname}`, `${identityIssuer}/oauth2/auth`);
      assert.equal(authorization.searchParams.get("client_id"), clientId);
      assert.equal(authorization.searchParams.get("redirect_uri"), callbackUri);
      assert.equal(authorization.searchParams.get("response_type"), "code");
      assert.equal(authorization.searchParams.get("scope"), "openid user-details.read");
      assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
      assert.match(authorization.searchParams.get("code_challenge") ?? "", /^[\w-]{43}$/);
      const nonce = authorization.searchParams.get("nonce");
      const state = authorization.searchParams.get("state");
      assert.ok(nonce && state);
      const callback = new URL(callbackUri);
      callback.search = new URLSearchParams({ code, state }).toString();
      return { callback, cookie: secureCookie(login, "mailcp_browser") };
    }
    const other = await begin("non-owner");
    const denied = await worker.fetch(other.callback, { headers: { cookie: other.cookie }, redirect: "manual" });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.getSetCookie().some(value => value.startsWith("mailcp_session=")), false);
    assert.deepEqual(profileReads, []);
    const { callback, cookie } = await begin("valid");
    const unbound = await worker.fetch(callback, { redirect: "manual" });
    assert.equal(unbound.status, 400);
    assert.equal(exchanges, 1);
    const signedIn = await worker.fetch(callback, { headers: { cookie }, redirect: "manual" });
    assert.equal(signedIn.status, 303, signedIn.status !== 303 ? await signedIn.text() : undefined);
    assert.equal(signedIn.headers.get("location"), "/");
    assert.equal(signedIn.headers.get("referrer-policy"), "no-referrer");
    const session = secureCookie(signedIn, "mailcp_session");
    const page = await worker.fetch(`${issuer}/`, { headers: { cookie: session } });
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.match(await page.text(), /class="account-menu|class="header-menu account-menu"/);
    const chinesePage = await worker.fetch(`${issuer}/`, { headers: { cookie: session, "accept-language": "zh-CN" } });
    const chineseMarkup = await chinesePage.text();
    assert.match(chineseMarkup, /id="accounts-heading">账号/);
    assert.match(chineseMarkup, /Fixture &amp; Owner/);
    assert.match(chineseMarkup, /退出登录/);
    assert.equal(await db.prepare("SELECT identity_issuer FROM users WHERE identity_subject=?").bind(owner).first("identity_issuer"), identityIssuer);
    const replay = await worker.fetch(callback, { headers: { cookie }, redirect: "manual" });
    assert.equal(replay.status, 400);
    assert.equal(exchanges, 2);
    for (const [code, message] of [
      ["missing-scope", /Allow User Details Read/],
      ["ungranted-profile", /Allow User Details Read/],
      ["different-profile", /Only the instance owner/],
    ] as const) {
      const rejectedFlow = await begin(code);
      const rejected = await worker.fetch(rejectedFlow.callback, { headers: { cookie: rejectedFlow.cookie }, redirect: "manual" });
      assert.equal(rejected.status, 403);
      assert.equal(rejected.headers.getSetCookie().some(value => value.startsWith("mailcp_session=")), false);
      assert.match(await rejected.text(), message);
    }
    for (const code of ["wrong-nonce", "wrong-signature"]) {
      const invalid = await begin(code);
      const rejected = await worker.fetch(invalid.callback, { headers: { cookie: invalid.cookie }, redirect: "manual" });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.headers.getSetCookie().some(value => value.startsWith("mailcp_session=")), false);
    }
    assert.deepEqual(profileReads, ["valid", "ungranted-profile", "different-profile"]);
    assert.equal(exchanges, 7);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM users").first("count"), 1);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM sessions").first("count"), 1);
    const csrf = await db.prepare("SELECT csrf FROM sessions").first<string>("csrf");
    assert.ok(csrf);
    const signOut = (origin: string, token: string) => worker.fetch(`${issuer}/auth/logout`, {
      method: "POST", headers: { origin, cookie: session }, body: new URLSearchParams({ csrf: token }), redirect: "manual",
    });
    assert.equal((await signOut("null", csrf)).status, 403);
    assert.equal((await signOut(issuer, "invalid")).status, 403);
    const signedOut = await signOut(issuer, csrf);
    assert.equal(signedOut.status, 303);
    assert.equal(signedOut.headers.get("location"), "/");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM sessions").first("count"), 0);
    const afterLogout = await worker.fetch(`${issuer}/`, { headers: { cookie: session } });
    assert.match(await afterLogout.text(), /Sign in with Cloudflare/);
    const emailOnly = await begin("email-only");
    const fallback = await worker.fetch(emailOnly.callback, { headers: { cookie: emailOnly.cookie }, redirect: "manual" });
    assert.equal(fallback.status, 303);
    const emailPage = await worker.fetch(`${issuer}/`, { headers: { cookie: secureCookie(fallback, "mailcp_session") } });
    assert.match(await emailPage.text(), /owner@example\.test/);
    assert.equal(await db.prepare("SELECT identity_display_name FROM users WHERE identity_subject=?").bind(owner).first("identity_display_name"), "owner@example.test");
    const rateWindow = Math.floor(Date.now() / 60_000) * 60_000;
    await db.prepare("INSERT OR REPLACE INTO rate_windows(key,window,count) VALUES('login',?,120),('login',?,120)")
      .bind(rateWindow, rateWindow + 60_000).run();
    const beforeBlockedLogin = await db.prepare("SELECT COUNT(*) AS count FROM browser_flows").first("count");
    const blockedLogin = await worker.fetch(`${issuer}/auth/login`, { redirect: "manual" });
    assert.equal(blockedLogin.status, 429);
    assert.match(blockedLogin.headers.get("retry-after") ?? "", /^\d+$/);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM browser_flows").first("count"), beforeBlockedLogin);
  } finally {
    await mf.dispose();
  }
});
