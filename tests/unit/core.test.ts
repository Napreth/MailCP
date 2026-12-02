import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Vault } from "../../src/credentials/vault.ts";
import { accountAllows, accountSettings, senderAddress } from "../../src/domain/account.ts";
import { inputs } from "../../src/domain/input.ts";
import { canonical, References } from "../../src/domain/references.ts";
import { intersectRecipientPolicies } from "../../src/domain/recipient-policy.ts";
import { allowsFolders } from "../../src/domain/scopes.ts";

const key = Buffer.alloc(32, 7).toString("base64url");

test("all 36 mail tools declare input schemas and reject unknown fields", () => {
  assert.equal(Object.keys(inputs).length, 36);
  assert.equal(inputs.account_list.safeParse({ unexpected: true }).success, false);
  assert.equal(inputs.message_create.safeParse({
    items: [{ account_id: crypto.randomUUID(), subject: "example", body: { type: "text", content: "test" } }],
  }).success, false);
  assert.equal(Object.keys(inputs).some(name => /^(calendar|event)_/.test(name)), false);
  assert.equal(inputs.selection_create.safeParse({ selector: { resource_type: "event", type: "ids", event_ids: ["ref"] } }).success, false);
});

test("listing accepts metadata filters and searching accepts text and folder scope", () => {
  const accounts = [crypto.randomUUID(), crypto.randomUUID()];
  assert.equal(inputs.message_list.safeParse({ filter: { from: ["sender@example.test"] } }).success, true);
  assert.equal(inputs.message_list.safeParse({ filter: { query: "weekly report" } }).success, false);
  assert.equal(inputs.message_list.safeParse({ filter: { subject: "weekly report" } }).success, false);
  assert.equal(inputs.message_list.safeParse({ sort: { field: "subject", order: "asc" } }).success, false);
  assert.equal(inputs.message_search.safeParse({}).success, false);
  assert.equal(inputs.message_search.safeParse({ query: "weekly report",
    filter: { account_ids: accounts, folder_roles: ["inbox"] } }).success, true);
});

test("account settings restrict mail scopes and sending identities", () => {
  const settings = accountSettings({
    permissions: { read: false, write: true, send: false }, aliases: ["alias@example.test"], senderName: "Sales",
  });
  assert.equal(accountAllows(settings, "account.read", "gmail"), true);
  assert.equal(accountAllows(settings, "folder.read", "gmail"), true);
  assert.equal(accountAllows(settings, "mail.send", "gmail"), false);
  assert.equal(accountAllows(settings, "mail.insert", "gmail"), true);
  assert.equal(accountAllows(settings, "trash.purge", "gmail"), false);
  assert.equal(accountAllows(settings, "trash.purge", "outlook"), true);
  const deleteOnly = accountSettings({ permissions: { read: false, write: false, send: false, delete: true } });
  assert.equal(accountAllows(deleteOnly, "trash.purge", "gmail"), true);
  assert.equal(accountAllows(deleteOnly, "mail.insert", "gmail"), false);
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

test("cursor rejects a changed grant, query or account revision", () => {
  const refs = new References(key);
  const binding = { grant: "g1", query: { a: 1, b: 2 }, account_version: 1 };
  const cursor = refs.cursor(binding, { next: "native" });
  assert.deepEqual(refs.position(cursor, { ...binding, query: { b: 2, a: 1 } }, {}), { next: "native" });
  assert.throws(() => refs.position(cursor, { ...binding, account_version: 2 }, {}), { code: "CURSOR_EXPIRED" });
  assert.throws(() => refs.position(cursor, { ...binding, grant: "g2" }, {}), { code: "CURSOR_EXPIRED" });
  assert.equal(canonical({ x: 1, y: undefined }), '{"x":1}');
});

test("an approved read retains only the submitted cursor past its public expiry", () => {
  const refs = new References(key);
  const binding = { grant: "g1", query: "fixture" };
  const at = Date.now() - 60_000;
  const cursor = refs.cursor(binding, "first", -100);
  const approved = new References(key, { value: cursor, at });
  assert.throws(() => refs.position(cursor, binding, ""), { code: "CURSOR_EXPIRED" });
  assert.equal(approved.position(cursor, binding, ""), "first");
  assert.throws(() => approved.position(cursor, { ...binding, query: "other" }, ""), { code: "CURSOR_EXPIRED" });
  assert.throws(() => approved.position(refs.cursor(binding, "second", -100), binding, ""), { code: "CURSOR_EXPIRED" });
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

test("the database rejects unsupported mail providers and credential kinds", () => {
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
  } finally {
    db.close();
  }
});
