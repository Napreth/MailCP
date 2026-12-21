import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { calculatePKCECodeChallenge, randomPKCECodeVerifier } from "openid-client";

type Provider = "gmail" | "outlook" | "imap";
type LiveAccount = {
  account_id: string;
  message_id?: string;
  attachment_id?: string;
  sender_alias?: string;
  sender_name?: string;
  expect_categories?: boolean;
  volume_count?: number;
};
type Result = Record<string, unknown>;
const endpoint = process.env.MAILCP_LIVE_MCP_URL;
const adminEndpoint = process.env.MAILCP_LIVE_ADMIN_URL;
const chatgptOrigin = process.env.MAILCP_LIVE_CHATGPT_ORIGIN;
const token = process.env.MAILCP_LIVE_TOKEN;
const accounts: Partial<Record<Provider, LiveAccount>> = JSON.parse(process.env.MAILCP_LIVE_ACCOUNTS ?? "{}");
const present = Boolean(endpoint && token);
const writes = process.env.MAILCP_LIVE_WRITE === "1";
const requireLive = process.env.MAILCP_REQUIRE_LIVE === "1";

if (requireLive && (!present || !Object.keys(accounts).length)) {
  throw new Error("Set MAILCP_LIVE_MCP_URL, MAILCP_LIVE_TOKEN and MAILCP_LIVE_ACCOUNTS for live acceptance.");
}

async function withMcp<T>(run: (client: Client) => Promise<T>) {
  if (!endpoint || !token) throw new Error("Missing live MCP configuration.");
  assert.equal(new URL(endpoint).protocol, "https:", "Use an HTTPS live Worker resource.");
  const client = new Client({ name: "mailcp-live-integration", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: { token: async () => token } }));
  try { return await run(client); }
  finally { await client.close(); }
}

async function invoke(client: Client, name: string, args: Result, allowError = false) {
  const data = await client.callTool({ name, arguments: args });
  const result = data.structuredContent as Result | undefined;
  assert.ok(result, `${name} returned no structured result.`);
  if (!allowError) assert.notEqual(data.isError, true, `${name} returned ${String(result.code)}`);
  return result;
}

function rows(result: Result) { return Array.isArray(result.items) ? result.items as Result[] : []; }
function id(result: Result, key = "id") {
  const value = result[key];
  assert.equal(typeof value, "string", `Missing ${key}`);
  return value as string;
}

async function waitJob(client: Client, result: Result, maximum = 120_000) {
  if (result.status !== "accepted") return result;
  const until = Date.now() + maximum;
  while (Date.now() < until) {
    const job = await invoke(client, "job_get", { job_id: id(result, "job_id") });
    if (job.phase === "finished") return job;
    await setTimeout(1000);
  }
  throw new Error("The live Workflow did not finish within the test window.");
}

async function write(client: Client, tool: string, args: Result) {
  const result = await waitJob(client, await invoke(client, tool, args));
  assert.notEqual(result.status, "confirmation_required", `${tool} requires human approval. Use the documented confirmation flow for this test.`);
  assert.equal(result.failed ?? 0, 0, `${tool} reported a failed item.`);
  assert.equal(result.unknown ?? 0, 0, `${tool} reported an unknown outcome.`);
  return rows(result).map(item => item.result as Result | undefined);
}

test("deployed admin starts a Cloudflare PKCE login requesting User Details Read", { skip: !adminEndpoint, timeout: 30_000 }, async () => {
  const admin = new URL(adminEndpoint!);
  assert.equal(admin.protocol, "https:");
  assert.equal(admin.pathname, "/");
  const issuer = "https://dash.cloudflare.com";
  const [metadata, login, home, data] = await Promise.all([
    fetch(new URL("/.well-known/openid-configuration", issuer)),
    fetch(new URL("/api/admin/auth/login", admin), { redirect: "manual", headers: { "x-mailcp-navigation": "1" } }),
    fetch(admin, { redirect: "manual", headers: { "accept-language": "en" } }),
    fetch(new URL("/api/admin/", admin), { headers: { "accept-language": "en" } }),
  ]);
  assert.equal(home.status, 200);
  const markup = await home.text();
  assert.match(markup, /src="\/assets\/app\.js"/);
  assert.equal(data.status, 200);
  assert.equal((await data.json() as { page: string }).page, "sign-in");
  assert.equal(metadata.status, 200);
  const discovery = await metadata.json() as {
    issuer: string; authorization_endpoint: string; token_endpoint_auth_methods_supported: string[];
  };
  assert.equal(discovery.issuer, issuer);
  assert.ok(discovery.token_endpoint_auth_methods_supported.includes("none"));
  assert.equal(login.status, 200, "The deployed Worker needs LOGIN_CLIENT_ID and LOGIN_OWNER_SUBJECT.");
  const authorization = new URL((await login.json() as { location: string }).location);
  assert.equal(`${authorization.origin}${authorization.pathname}`, discovery.authorization_endpoint);
  const query = authorization.searchParams;
  assert.ok(query.get("client_id"));
  assert.ok(query.get("nonce"));
  assert.ok(query.get("state"));
  assert.equal(query.get("redirect_uri"), new URL("/auth/login/callback", admin).href);
  assert.equal(query.get("response_type"), "code");
  assert.deepEqual(new Set(query.get("scope")?.split(/\s+/)), new Set(["openid", "user-details.read"]));
  assert.equal(query.get("code_challenge_method"), "S256");
  assert.match(query.get("code_challenge") ?? "", /^[\w-]{43}$/);
});

test("deployed MCP tool discovery and authorized account visibility", { skip: !present, timeout: 30_000 }, async () => withMcp(async client => {
  assert.equal((await client.listTools()).tools.length, 36);
  for (const account of Object.values(accounts)) {
    const value = await invoke(client, "account_get", { account_id: account.account_id });
    assert.equal(value.id, account.account_id);
    assert.equal(value.status, "active");
  }
}));

test("both deployed MCP resources can start OAuth after dynamic registration for ChatGPT", { skip: !chatgptOrigin, timeout: 30_000 }, async () => {
  const origin = new URL(chatgptOrigin!);
  assert.equal(origin.protocol, "https:");
  const metadata = await fetch(new URL("/.well-known/oauth-authorization-server", origin));
  assert.equal(metadata.status, 200);
  const discovery = await metadata.json() as {
    issuer: string; authorization_endpoint: string; registration_endpoint: string;
    code_challenge_methods_supported: string[]; authorization_response_iss_parameter_supported: boolean;
  };
  assert.equal(discovery.issuer, origin.origin);
  assert.equal(discovery.authorization_response_iss_parameter_supported, true);
  assert.ok(discovery.code_challenge_methods_supported.includes("S256"));

  const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
  const registration = new URL(discovery.registration_endpoint);
  assert.equal(registration.origin, origin.origin);
  assert.equal(registration.pathname, "/api/oauth/register");
  const client = await fetch(registration, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      client_name: "MailCP deployment test", redirect_uris: [redirect], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    }),
  });
  assert.equal(client.status, 201);
  const { client_id } = await client.json() as { client_id: string };
  assert.ok(client_id);
  await Promise.all(["/mcp", "/mcp/all-read-only"].map(async path => {
    const resource = new URL(path, origin);
    const metadataUrl = new URL("/.well-known/oauth-protected-resource" + path, origin);
    const [challenge, response] = await Promise.all([fetch(resource, { method: "POST" }), fetch(metadataUrl)]);
    assert.equal(challenge.status, 401);
    assert.ok(challenge.headers.get("www-authenticate")?.includes(metadataUrl.href));
    assert.equal(response.status, 200);
    const advertised = await response.json() as { resource: string; authorization_servers: string[] };
    assert.equal(advertised.resource, resource.href);
    assert.deepEqual(advertised.authorization_servers, [discovery.issuer]);
    const authorize = new URL(discovery.authorization_endpoint);
    assert.equal(authorize.pathname, "/oauth");
    authorize.pathname = "/api/admin" + authorize.pathname;
    authorize.search = new URLSearchParams({
      client_id, redirect_uri: redirect, resource: resource.href, response_type: "code", scope: "mcp",
      state: crypto.randomUUID(), code_challenge: await calculatePKCECodeChallenge(randomPKCECodeVerifier()), code_challenge_method: "S256",
    }).toString();
    const started = await fetch(authorize, { redirect: "manual", headers: { "x-mailcp-navigation": "1" } });
    assert.equal(started.status, 200, `${path} could not start instance-owner login after dynamic registration.`);
    assert.equal(new URL((await started.json() as { location: string }).location).origin, "https://dash.cloudflare.com");
  }));
});

for (const provider of ["gmail", "outlook", "imap"] as const) {
  const account = accounts[provider];
  test(`${provider} authenticated folder and message reads`, { skip: !present || !account, timeout: 90_000 }, async () => withMcp(async client => {
    const folders = await invoke(client, "folder_list", { account_ids: [account!.account_id], recursive: true, limit: 15 });
    assert.ok(rows(folders).length, "The live account needs at least one visible folder.");
    const page = await invoke(client, "message_list", { filter: { account_ids: [account!.account_id], folder_roles: ["inbox"] }, limit: 1 });
    const message = account!.message_id ?? (rows(page)[0] ? id(rows(page)[0]) : undefined);
    assert.ok(message, "Seed an inbox message or configure message_id.");
    const before = rows(await invoke(client, "message_get", { message_ids: [message], format: "metadata" }))[0];
    assert.equal(before.error, undefined);
    const body = rows(await invoke(client, "message_get", { message_ids: [message], format: "text", budget: { max_total_chars: 3000 } }))[0];
    assert.equal(body.error, undefined);
    const after = rows(await invoke(client, "message_get", { message_ids: [message], format: "metadata" }))[0];
    assert.equal(after.is_read, before.is_read, "Reading the body must preserve unread state.");
    if (page.next_cursor) {
      const next = await invoke(client, "message_list", { filter: { account_ids: [account!.account_id], folder_roles: ["inbox"] }, limit: 1, cursor: page.next_cursor });
      assert.ok(rows(next).every(item => !rows(page).some(previous => previous.id === item.id)));
    }
    if (provider !== "outlook" || account!.expect_categories) await invoke(client, "tag_list", { account_ids: [account!.account_id] });
  }));

  test(`${provider} native attachment metadata and private resource`, {
    skip: !present || !account?.message_id || !account.attachment_id, timeout: 60_000,
  }, async () => withMcp(async client => {
    const message_id = account!.message_id;
    const attachment_id = account!.attachment_id;
    const listed = await invoke(client, "attachment_list", { message_ids: [message_id] });
    assert.ok(rows(listed).some(item => item.id === attachment_id));
    const handle = rows(await invoke(client, "attachment_get", { items: [{ message_id, attachment_id }], format: "resource" }))[0];
    assert.equal(handle.error, undefined);
    assert.equal(new URL(id(handle, "uri")).protocol, "https:");
    const unauthenticated = await fetch(id(handle, "uri"), { redirect: "manual" });
    assert.ok([401, 403, 404].includes(unauthenticated.status));
  }));

  test(`${provider} live draft creation and replacement`, { skip: !present || !writes || !account, timeout: 150_000 }, async () => withMcp(async client => {
    const marker = `MailCP draft ${crypto.randomUUID()}`;
    const [created] = await write(client, "message_create", { items: [{
      account_id: account!.account_id, action: "draft", subject: marker, body: { type: "text", content: marker },
      ...(account!.sender_alias ? { from: { address: account!.sender_alias } } : {}),
    }] });
    const draft = id(created!);
    if (account!.sender_alias || account!.sender_name) {
      const saved = rows(await invoke(client, "message_get", { message_ids: [draft], format: "metadata" }))[0];
      const sender = saved.from as { address?: string; name?: string } | undefined;
      if (account!.sender_alias) assert.equal(sender?.address?.toLowerCase(), account!.sender_alias.toLowerCase());
      if (account!.sender_name) assert.equal(sender?.name, account!.sender_name);
    }
    const [changed] = await write(client, "message_update", { selector: { type: "ids", message_ids: [draft] }, content: { subject: `${marker} updated` } });
    const value = rows(await invoke(client, "message_get", { message_ids: [id(changed!)], format: "text" }))[0];
    assert.equal(value.is_draft, true);
    assert.equal(value.subject, `${marker} updated`);
    assert.match((value.body as { content: string }).content, /MailCP draft/);
  }));

  test(`${provider} live insertion, unread flag and trash round trip`, {
    skip: !present || !writes || !account || provider === "outlook", timeout: 180_000,
  }, async () => withMcp(async client => {
    const marker = `MailCP insert ${crypto.randomUUID()}`;
    const [created] = await write(client, "message_create", { items: [{ account_id: account!.account_id, action: "insert", subject: marker,
      body: { type: "text", content: marker }, destination: { folder_role: "inbox" }, is_read: false, idempotency_key: marker }] });
    const message = id(created!);
    const value = rows(await invoke(client, "message_get", { message_ids: [message], format: "text" }))[0];
    assert.equal(value.subject, marker);
    assert.equal(value.is_read, false);
    assert.equal((value.from as { address: string }).address, "assistant@ai.invalid");
    const [deleted] = await write(client, "message_delete", { selector: { type: "ids", message_ids: [message] } });
    const [restored] = await write(client, "trash_restore", { selector: { type: "ids", message_ids: [id(deleted!)] },
      ...(provider === "imap" ? { destination: { folder_role: "inbox" } } : {}) });
    await write(client, "message_delete", { selector: { type: "ids", message_ids: [id(restored!)] } });
  }));
}

const scale = Object.values(accounts).find(account => (account.volume_count ?? 0) >= 10_000);
test("live Workflow freezes and pages at least 10,000 native object references", {
  skip: !present || !scale, timeout: 720_000,
}, async () => withMcp(async client => {
  const account = scale!;
  const selection = await waitJob(client, await invoke(client, "selection_create", {
    selector: { type: "query", account_ids: [account.account_id], filter: { folder_roles: ["inbox"] }, max_count: account.volume_count },
  }), 700_000);
  assert.equal(selection.state, "completed");
  const members = await invoke(client, "selection_get", { selection_id: id(selection, "selection_id"), limit: 100 });
  assert.ok(Number(members.member_count) >= 10_000);
  assert.ok(members.next_cursor);
  await invoke(client, "selection_delete", { selection_ids: [id(selection, "selection_id")] });
}));
