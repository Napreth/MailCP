import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { z } from "zod";
import { permissionScriptCopy } from "../../pages/ui/accounts.ts";
import { permissionEditorScript } from "../../pages/ui/permission-editor-script.ts";
import { pageView } from "../../src/admin/i18n.ts";
import { Vault } from "../../src/credentials/vault.ts";
import { accountAllows, accountSettings, senderAddress } from "../../src/domain/account.ts";
import { inputs } from "../../src/domain/input.ts";
import { canonical } from "../../src/domain/canonical.ts";
import { References } from "../../src/domain/references.ts";
import { intersectRecipientPolicies } from "../../src/domain/recipient-policy.ts";
import { allowsFolders } from "../../src/domain/scopes.ts";
import { sizedPage } from "../../src/services/budgets.ts";

const key = Buffer.alloc(32, 7).toString("base64url");

test("permission picker retains incomplete-folder warnings while loading healthy Outlook siblings", async () => {
  class Element {
    listeners = new Map<string, () => void>();
    children: Element[] = [];
    value = "";
    textContent = "";
    hidden = false;
    addEventListener(type: string, listener: () => void) { this.listeners.set(type, listener); }
    append(...items: Element[]) { this.children.push(...items); }
    replaceChildren(...items: Element[]) { this.children = items; }
    querySelectorAll() { return []; }
  }
  const controls = new Map<string, Element>();
  function control(name: string) {
    if (!controls.has(name)) controls.set(name, new Element());
    return controls.get(name)!;
  }
  control("[data-folder-value]").value = "[]";
  const more = control("[data-folder-more]");
  const status = control("[data-folder-status]");
  const rule = { dataset: { folderAccount: "a", provider: "outlook" }, querySelector: control };
  const location = new URL("https://admin.test/consent");
  const form = {
    dataset: { permissionCopy: permissionScriptCopy(pageView("zh-CN", location).t.client) },
    querySelector: () => null, addEventListener() {},
    querySelectorAll: (selector: string) => selector === "[data-folder-account]" ? [rule] : [],
  };
  const document = {
    querySelector: (selector: string) => selector === ".consent-form" ? form : null,
    addEventListener() {}, createElement: () => new Element(),
  };
  const calls: string[] = [];
  const pages = [
    { folders: [], cursor: "sibling", warnings: [{ code: "PERMISSION_DENIED" }] },
    { folders: [{ id: "ok", name: "Projects" }] },
  ];
  runInNewContext(permissionEditorScript, { location, document, fetch: async (url: string) => {
    calls.push(url);
    return { ok: true, json: async () => pages.shift() };
  } });
  const picker = control("[data-folder-picker]");
  Object.assign(picker, { open: true });
  picker.listeners.get("toggle")!();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(status.textContent, /目录列表不完整/);
  assert.doesNotMatch(status.textContent, /没有可选目录/);
  assert.equal(more.hidden, false);
  await more.listeners.get("click")!();
  assert.match(calls[1], /cursor=sibling$/);
  assert.equal(control("[data-folder-options]").children.length, 1);
  assert.equal(more.hidden, true);
  assert.match(status.textContent, /目录列表不完整/);
  picker.listeners.get("toggle")!();
  assert.equal(calls.length, 2);
  assert.match(status.textContent, /目录列表不完整/);
});

test("all 36 mail tools declare input schemas and reject unknown fields", () => {
  assert.equal(Object.keys(inputs).length, 36);
  assert.equal(inputs.account_list.safeParse({ unexpected: true }).success, false);
  assert.equal(inputs.message_get.safeParse({ message_ids: ["ref"], max_total_chars: 3000 }).success, false);
  assert.equal(inputs.message_get.safeParse({ message_ids: ["ref"], max_chars_per_message: 1000 }).success, false);
  assert.equal(inputs.message_get.safeParse({ message_ids: ["ref"], budget: { max_total_chars: 3000, max_chars_per_message: 1000 } }).success, true);
  assert.equal(inputs.message_create.safeParse({
    items: [{ account_id: crypto.randomUUID(), subject: "example", body: { type: "text", content: "test" } }],
  }).success, false);
  assert.equal(Object.keys(inputs).some(name => /^(calendar|event)_/.test(name)), false);
  assert.equal(inputs.selection_create.safeParse({ selector: { resource_type: "event", type: "ids", event_ids: ["ref"] } }).success, false);
});

test("the architecture table matches each tool's required and optional input fields", () => {
  const doc = readFileSync(new URL("../../docs/ARCHITECTURE.md", import.meta.url), "utf8");
  const rows = new Map([...doc.matchAll(/^\| `(\w+)` \| `([^`]+)` \|/gm)].map(([, name, fields]) => [name, fields]));
  for (const [name, schema] of Object.entries(inputs)) {
    const fields = Object.entries(schema.shape).map(([key, field]) => field.safeParse(undefined).success ? key + "?" : key);
    assert.deepEqual(rows.get(name)?.replaceAll("[]", "").split(", ").sort(), fields.sort(), name);
  }
});

test("ordinal pages account for UTF-8 metadata, escaping and the cursor only when continuing", () => {
  const fields = { warnings: [{ message: "无法读取目录" }] };
  const items = [2, 15, 20].map(ordinal => ({ ordinal, text: '📨 "归档"\n'.repeat(6) }));
  const cursor = (item: { ordinal: number }) => "after-" + item.ordinal;
  const bytes = (page: object) => Buffer.byteLength(JSON.stringify({ ...fields, ...page }));
  const end = { items, has_more: false, next_cursor: undefined };
  const first = { items: items.slice(0, 2), has_more: true, next_cursor: "after-15" };
  assert.deepEqual(sizedPage(fields, items, false, cursor, bytes(end)), end);
  assert.deepEqual(sizedPage(fields, items, false, cursor, bytes(end) - 1), first);
  assert.deepEqual(sizedPage(fields, items, true, cursor, bytes(first)), first);
  assert.equal(sizedPage(fields, items, true, cursor, bytes(first) - 1).next_cursor, "after-2");
  const single = { items: items.slice(0, 1), has_more: true, next_cursor: "after-2" };
  assert.throws(() => sizedPage(fields, items, true, cursor, bytes(single) - 1), { code: "PAYLOAD_TOO_LARGE" });
});

test("listing accepts metadata filters and searching accepts folder and conversation scope", () => {
  const accounts = [crypto.randomUUID(), crypto.randomUUID()];
  assert.equal(inputs.message_list.safeParse({ filter: { from: ["sender@example.test"] } }).success, true);
  assert.equal(inputs.message_list.safeParse({ filter: { query: "weekly report" } }).success, false);
  assert.equal(inputs.message_list.safeParse({ filter: { subject: "weekly report" } }).success, false);
  assert.equal(inputs.message_list.safeParse({ sort: { field: "subject", order: "asc" } }).success, false);
  assert.equal(inputs.message_search.safeParse({}).success, false);
  assert.equal(inputs.message_search.safeParse({ query: "weekly report",
    filter: { account_ids: accounts, folder_roles: ["inbox"] } }).success, true);
  assert.equal(inputs.message_search.safeParse({ query: "weekly report", filter: { thread_id: "thread-ref" } }).success, true);
  assert.equal(inputs.message_list.safeParse({ filter: { thread_id: "thread-ref" } }).success, true);
  const related = { related_to: "message-ref", relation: "thread" };
  assert.equal(inputs.message_list.safeParse({ filter: related }).success, true);
  assert.equal(inputs.message_search.safeParse({ query: "weekly report", filter: related }).success, false);
  assert.equal(inputs.message_search.safeParse({ query: "weekly report", filter: { related_to: "message-ref" } }).success, false);
});

test("account settings restrict mail scopes and sending identities", () => {
  const settings = accountSettings({
    policy: { scopes: ["mail.insert"], folders: {}, actions: { confirm: [] } }, aliases: ["alias@example.test"], senderName: "Sales",
  });
  assert.equal(accountAllows(settings, "account.read"), true);
  assert.equal(accountAllows(settings, "folder.read"), true);
  assert.equal(accountAllows(settings, "mail.send"), false);
  assert.equal(accountAllows(settings, "mail.insert"), true);
  assert.equal(accountAllows(settings, "trash.purge"), false);
  const deleteOnly = accountSettings({ policy: { scopes: ["trash.purge"], folders: {}, actions: { confirm: [] } } });
  assert.equal(accountAllows(deleteOnly, "trash.purge"), true);
  assert.equal(accountAllows(deleteOnly, "mail.insert"), false);
  const unconfigured = accountSettings(JSON.parse('{"permissions":{"read":true,"write":true,"send":true,"delete":true}}'));
  assert.equal(accountAllows(unconfigured, "account.read"), false);
  assert.equal(accountAllows(unconfigured, "mail.send"), false);
  const account = { address: "mail@example.test", settings };
  assert.deepEqual(senderAddress(account), { address: account.address, name: "Sales" });
  assert.deepEqual(senderAddress(account, { address: "ALIAS@example.test", name: "Ignored" }), { address: "alias@example.test", name: "Sales" });
  assert.throws(() => senderAddress(account, { address: "other@example.test" }), { code: "PERMISSION_DENIED" });
});

test("account and client folder rules must allow the same folder", () => {
  const account = { mode: "only", ids: new Set(["drafts"]) } as const;
  const client = { mode: "only", ids: new Set(["favorites"]) } as const;
  assert.equal(allowsFolders([account, client], ["drafts", "favorites"]), false);
  assert.equal(allowsFolders([account, { mode: "except", ids: new Set(["favorites"]) }], ["drafts", "favorites"]), false);
  assert.equal(allowsFolders([account, { mode: "only", ids: new Set(["drafts", "favorites"]) }], ["drafts"]), true);
});

test("account and client send policies intersect recipient domains, addresses and sending identities", () => {
  const account = { senders: {
    "main@example.test": ["example.test", "friend@elsewhere.test"],
    "alias@example.test": ["someone@third.test"],
  } };
  const client = { recipients: ["sales@example.test", "elsewhere.test"] };
  assert.deepEqual(intersectRecipientPolicies(account, client), { senders: {
    "main@example.test": ["friend@elsewhere.test", "sales@example.test"],
    "alias@example.test": [],
  } });
  assert.deepEqual(intersectRecipientPolicies(account, { senders: { "alias@example.test": ["third.test"] } }),
    { senders: { "main@example.test": [], "alias@example.test": ["someone@third.test"] } });
});

test("signed references bind account, object kind and native identity", () => {
  const refs = new References(key);
  const id = refs.id("a", "message", "INBOX", "42", "17");
  assert.deepEqual(refs.parse(id, "message"), { account: "a", kind: "message", parts: ["INBOX", "42", "17"] });
  assert.throws(() => refs.parse(id, "folder"), /Unexpected object reference/);
  assert.throws(() => refs.parse(id.slice(0, -1) + (id.endsWith("A") ? "B" : "A"), "message"), /Invalid object reference/);
});

test("cursor requires its current position shape, grant, query and account revision", () => {
  const refs = new References(key);
  const binding = { grant: "g1", query: { a: 1, b: 2 }, account_version: 1 };
  const position = z.strictObject({ next: z.string() });
  const cursor = refs.cursor(binding, { next: "native" });
  assert.throws(() => refs.cursor(binding, { next: "信".repeat(6_000) }), { code: "PAYLOAD_TOO_LARGE" });
  assert.deepEqual(refs.position(cursor, { ...binding, query: { b: 2, a: 1 } }, position), { next: "native" });
  assert.throws(() => refs.position(cursor, { ...binding, account_version: 2 }, position), { code: "CURSOR_EXPIRED" });
  assert.throws(() => refs.position(cursor, { ...binding, grant: "g2" }, position), { code: "CURSOR_EXPIRED" });
  for (const value of [{}, { next: 42 }, { next: "native", offset: 1 }]) {
    assert.throws(() => refs.position(refs.cursor(binding, value), binding, position), { code: "CURSOR_EXPIRED" });
  }
  assert.equal(canonical({ x: 1, y: undefined }), '{"x":1}');
});

test("an approved read retains only the submitted cursor past its public expiry", () => {
  const refs = new References(key);
  const binding = { grant: "g1", query: "fixture" };
  const at = Date.now() - 60_000;
  const cursor = refs.cursor(binding, "first", -100);
  const approved = new References(key, { value: cursor, at });
  const position = z.string();
  assert.throws(() => refs.position(cursor, binding, position), { code: "CURSOR_EXPIRED" });
  assert.equal(approved.position(cursor, binding, position), "first");
  assert.throws(() => approved.position(cursor, { ...binding, query: "other" }, position), { code: "CURSOR_EXPIRED" });
  assert.throws(() => approved.position(refs.cursor(binding, "second", -100), binding, position), { code: "CURSOR_EXPIRED" });
});

test("credential encryption uses fresh nonces, binding and versioned keys", async () => {
  const oldVault = new Vault({ DATA_KEYS: JSON.stringify({ 1: key }), DATA_KEY_VERSION: "1" });
  const value = { refresh: "sensitive" };
  const old = await oldVault.seal(value, "credential", "owner", "account", "oauth");
  assert.notEqual(old, await oldVault.seal(value, "credential", "owner", "account", "oauth"));
  const newVault = new Vault({ DATA_KEYS: JSON.stringify({ 1: key, 2: Buffer.alloc(32, 8).toString("base64url") }), DATA_KEY_VERSION: "2" });
  assert.equal(newVault.isCurrent(old), false);
  assert.deepEqual(await newVault.open(old, "credential", "owner", "account", "oauth"), value);
  await assert.rejects(newVault.open(old, "credential", "other-user", "account", "oauth"));
});

const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf8");

test("the architecture lists every D1 table and column in the installation schema", () => {
  const doc = readFileSync(new URL("../../docs/ARCHITECTURE.md", import.meta.url), "utf8");
  const section = doc.split("D1 逻辑表")[1].split("\n### ")[0];
  const documented = [...section.matchAll(/^\| `(\w+)` \| ([^|。]+)/gm)].flatMap(([, table, names]) =>
    names.trim().split(/,\s*/).map(name => table + "." + name));
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(schema);
    // table_xinfo includes generated columns such as attachment_resources.retained_until.
    const columns = db.prepare(`SELECT t.name || '.' || c.name AS field
      FROM sqlite_schema t JOIN pragma_table_xinfo(t.name) c
      WHERE t.type='table' AND t.name NOT LIKE 'sqlite_%'`).all();
    assert.deepEqual(documented.sort(), columns.map(row => row.field).sort());
  } finally { db.close(); }
});

test("database initialization preserves data and limits grants to the owner's accounts", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(schema);
    db.exec(`INSERT INTO users(id,identity_issuer,identity_subject,created_at)
      VALUES ('a','https://issuer','a',1), ('b','https://issuer','b',1);
      INSERT INTO accounts(id,user_id,provider,external_key,address,config_json,status,created_at)
      VALUES ('acct','a','gmail','external','mail@example.test','{}','active',1);
      INSERT INTO grants(id,user_id,client_id,created_at) VALUES ('grant','b','client',1);`);
    db.exec(schema);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM users").get()?.count, 2);
    assert.throws(() => db.exec(
      "INSERT INTO grant_accounts(grant_id,account_id,user_id,scope) VALUES ('grant','acct','b','mail.read')",
    ), /FOREIGN KEY/);
  } finally {
    db.close();
  }
});

test("the database rejects unsupported providers, credentials and selection types", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(schema);
    db.exec(`INSERT INTO users(id,identity_issuer,identity_subject,created_at)
      VALUES ('owner','https://issuer','owner',1);
      INSERT INTO accounts(id,user_id,provider,external_key,address,config_json,status,created_at)
      VALUES ('current','owner','gmail','current','mail@example.test','{}','active',1);`);
    assert.throws(() => db.exec(`INSERT INTO accounts(id,user_id,provider,external_key,address,config_json,status,created_at)
      VALUES ('other','owner','caldav','other','other@example.test','{}','active',1)`), /Unsupported account provider/);
    assert.throws(() => db.exec("UPDATE accounts SET provider='google_calendar' WHERE id='current'"), /Unsupported account provider/);
    assert.throws(() => db.exec("INSERT INTO credentials(account_id,kind,sealed) VALUES ('current','caldav','legacy')"), /Unsupported credential kind/);
    db.exec("INSERT INTO grants(id,user_id,client_id,created_at) VALUES ('grant','owner','client',1)");
    assert.throws(() => db.exec(`INSERT INTO selections(id,user_id,grant_id,grant_version,resource_type,query_hash,status,expires_at)
      VALUES ('other','owner','grant',1,'event','ids:fixture','ready',2)`), /CHECK constraint failed/);
  } finally {
    db.close();
  }
});
