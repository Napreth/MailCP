import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { databaseUpgrade, instanceBindings, parseInstance } from "../../scripts/instance.ts";

const template = JSON.parse(readFileSync(new URL("../../mailcp.config.example.json", import.meta.url), "utf8"));
const key = Buffer.alloc(32, 3).toString("base64url");
const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const previousAttachmentSchema = schema.replace("  stored_at INTEGER NOT NULL,", `  expires_at INTEGER NOT NULL,
  permission_revision INTEGER NOT NULL DEFAULT 1,
  stored_at INTEGER,`).replace("  CHECK (purpose <> 'download' OR source_ref IS NOT NULL),\n", "")
  .replace("    stored_at + CASE WHEN job_id IS NULL THEN 86400000 ELSE 604800000 END",
    `    CASE WHEN stored_at IS NULL AND purpose='upload' THEN expires_at
    ELSE COALESCE(stored_at,expires_at-600000) + CASE WHEN job_id IS NULL THEN 86400000 ELSE 604800000 END END`);

test("D1 prepares both attachment writers and retires old objects after finalization", () => {
  const previous = previousAttachmentSchema.replace("  permission_defaults TEXT", `  legacy_scope_aliases INTEGER NOT NULL DEFAULT 0 CHECK (legacy_scope_aliases IN (0, 1)),
  permission_defaults TEXT`)
    .replace("  oauth_connected_at INTEGER,", "  oauth_connected_at INTEGER,\n  oauth_reconcile_at INTEGER,");
  const retiredBeforeFinalize = "303009a5-4f7a-48bd-bb8a-ae99974709d0";
  const retiredAfterPrepare = "4e5a2f42-b841-4c4c-8182-6e8992eede38";
  const noSource = "92e93481-ac33-461d-9cae-3940a0ac8311";
  const stillRegistered = "abb02ff6-a160-435a-9d66-02993f1176ec";
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`${previous}
      CREATE INDEX resources_expiration ON attachment_resources(expires_at);
      CREATE TABLE confirmations (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE INDEX confirmations_expiration ON confirmations(expires_at);
      CREATE INDEX grants_oauth_reconciliation ON grants(oauth_reconcile_at) WHERE revoked_at IS NULL AND oauth_reconcile_at IS NOT NULL;
      INSERT INTO users(id,identity_issuer,identity_subject,created_at) VALUES ('owner','issuer','subject',1);
      INSERT INTO accounts(id,user_id,provider,external_key,address,config_json,status,created_at)
        VALUES ('account','owner','gmail','mailbox','owner@example.test','{}','active',1);
      INSERT INTO grants(id,user_id,client_id,created_at,permission_revision,oauth_grant_ref,legacy_scope_aliases,oauth_reconcile_at)
        VALUES ('grant','owner','client',1,7,'oauth-grant',1,30);
      INSERT INTO grant_accounts(grant_id,account_id,user_id,scope) VALUES ('grant','account','owner','mail.read');
      INSERT INTO attachment_resources(id,user_id,account_id,name,mime_type,size,purpose,source_ref,stored_at,expires_at) VALUES
        ('valid','owner','account','mail.eml','message/rfc822',1,'download','source',1000,2000),
        ('${retiredBeforeFinalize}','owner','account','mail.eml','message/rfc822',1,'download','source',NULL,2000),
        ('${noSource}','owner','account','mail.eml','message/rfc822',1,'download',NULL,1000,2000),
        ('snapshot','owner','account','forward.eml','message/rfc822',1,'upload',NULL,1000,2000);`);
    const currentInsert = (id: string) => db.prepare(`INSERT INTO attachment_resources(id,user_id,account_id,grant_id,name,mime_type,size,purpose,source_ref,stored_at)
      VALUES (?,'owner','account','grant','mail.eml','message/rfc822',1,'download','source',3000)`).run(id);
    const oldInsert = (id: string, storedAt: number | null, revision = 7) => db.prepare(`INSERT INTO attachment_resources
      (id,user_id,account_id,grant_id,name,mime_type,size,purpose,source_ref,stored_at,expires_at,permission_revision)
      VALUES (?,'owner','account','grant','mail.eml','message/rfc822',1,'download','source',?,2000,?)`).run(id, storedAt, revision);
    const definition = () => ({
      attachments: db.prepare("SELECT sql FROM sqlite_schema WHERE name='attachment_resources'").get()?.sql as string | undefined,
      grantColumns: db.prepare("PRAGMA table_info(grants)").all().map(row => String(row.name)),
    });
    const retirements = () => db.prepare("SELECT object_key,ready FROM attachment_deletions ORDER BY object_key").all().map(row => ({ ...row }));
    const oldRead = (id: string) => db.prepare(`SELECT r.id FROM attachment_resources r JOIN grants g ON g.id=r.grant_id
      WHERE r.id=? AND g.permission_revision=r.permission_revision AND g.revoked_at IS NULL`).get(id)?.id;

    assert.throws(() => currentInsert("new"), /attachment_resources\.expires_at/);
    assert.throws(() => databaseUpgrade(schema, definition(), true), /Prepare the database/);
    const prepare = databaseUpgrade(schema, definition());
    assert.ok(prepare);
    db.exec(prepare);
    db.exec(databaseUpgrade(schema, definition()) ?? schema);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='attachment_approved_download_revision'").get());
    assert.ok(definition().grantColumns.includes("oauth_reconcile_at"));
    assert.deepEqual(retirements(), [{ object_key: retiredBeforeFinalize, ready: 0 }, { object_key: noSource, ready: 0 }]);
    assert.equal(db.prepare("SELECT retained_until FROM attachment_resources WHERE id=?").get(retiredBeforeFinalize)?.retained_until, 85_802_000);
    oldInsert("old", 2000);
    currentInsert("new");
    assert.equal(oldRead("old"), "old");
    assert.equal(oldRead("new"), "new");
    oldInsert("stale", 2000, 6);
    assert.equal(oldRead("stale"), undefined);
    assert.equal(db.prepare("SELECT permission_revision FROM attachment_resources WHERE id='stale'").get()?.permission_revision, 6);
    db.exec("UPDATE grants SET permission_revision=8 WHERE id='grant'");
    assert.equal(oldRead("new"), undefined);
    db.exec("UPDATE grants SET permission_revision=7 WHERE id='grant'");
    db.prepare("DELETE FROM attachment_resources WHERE id='stale'").run();
    oldInsert(stillRegistered, null);
    oldInsert(retiredAfterPrepare, null);
    db.prepare("DELETE FROM attachment_resources WHERE id IN (?,?)").run(retiredBeforeFinalize, retiredAfterPrepare);

    const finalize = databaseUpgrade(schema, definition(), true);
    assert.ok(finalize);
    db.exec(finalize);
    db.exec(databaseUpgrade(schema, definition(), true) ?? schema);
    assert.doesNotMatch(definition().attachments!, /expires_at|permission_revision/);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('confirmations','confirmations_expiration')").get(), undefined);
    assert.equal(definition().grantColumns.some(name => ["legacy_scope_aliases", "oauth_reconcile_at"].includes(name)), false);
    assert.equal(db.prepare("SELECT oauth_grant_ref FROM grants WHERE id='grant'").get()?.oauth_grant_ref, "oauth-grant");
    assert.equal(db.prepare("SELECT scope FROM grant_accounts WHERE grant_id='grant'").get()?.scope, "mail.read");
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='attachment_retirement_on_delete'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='attachment_download_revision'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='attachment_approved_download_revision'").get(), undefined);
    currentInsert("after");
    const rows = db.prepare("SELECT id,retained_until FROM attachment_resources ORDER BY id").all().map(row => ({ ...row }));
    assert.deepEqual(rows, [
      { id: "after", retained_until: 86_403_000 }, { id: "new", retained_until: 86_403_000 },
      { id: "old", retained_until: 86_402_000 }, { id: "snapshot", retained_until: 86_401_000 }, { id: "valid", retained_until: 86_401_000 },
    ]);
    assert.deepEqual(retirements(), [{ object_key: retiredBeforeFinalize, ready: 1 }, { object_key: retiredAfterPrepare, ready: 1 },
      { object_key: noSource, ready: 1 }, { object_key: stillRegistered, ready: 1 }]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); }
});

test("D1 migrates live job reservations and normalizes invalid global folder rules", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const policy = { global: { read: { mode: "except", folders: [{ id: "account-folder", name: "Private" }] },
      write: { mode: "only", folders: [], roles: ["inbox"] } } };
    db.exec(`${previousAttachmentSchema}
      INSERT INTO users(id,identity_issuer,identity_subject,created_at) VALUES ('owner','issuer','subject',1);`);
    db.prepare("INSERT INTO grants(id,user_id,client_id,created_at,folder_policy) VALUES ('grant','owner','client',1,?)")
      .run(JSON.stringify(policy));
    const expires = Date.now() + 60_000;
    const reserve = db.prepare("INSERT INTO idempotency VALUES ('owner',?,?,?,?)");
    reserve.run("query:legacy", "hash-legacy", "job-legacy", expires);
    reserve.run("query:conflict", "hash-old", "job-old", expires + 60_000);
    reserve.run("batch:conflict", "hash-current", "job-current", expires);
    reserve.run("batch:expired", "hash-expired", "job-expired", 1);
    reserve.run("query:expired", "hash-expired", "job-expired", 1);
    const migrate = (finalize = false) => db.exec(databaseUpgrade(schema, {
      attachments: db.prepare("SELECT sql FROM sqlite_schema WHERE name='attachment_resources'").get()?.sql as string,
      grantColumns: [],
    }, finalize) ?? schema);
    const lookup = db.prepare("SELECT request_hash,result_ref,expires_at FROM idempotency WHERE user_id='owner' AND key=?");
    migrate();
    assert.deepEqual({ ...lookup.get("batch:legacy") }, { request_hash: "hash-legacy", result_ref: "job-legacy", expires_at: expires });
    assert.equal(lookup.get("batch:conflict")?.result_ref, "job-current");
    assert.equal(lookup.get("batch:conflict")?.expires_at, expires + 60_000);
    reserve.run("query:old-worker", "hash-old-worker", "old-worker-job", expires);
    reserve.run("batch:new-worker", "hash-new-worker", "new-worker-job", expires);
    assert.equal(lookup.get("batch:old-worker")?.result_ref, "old-worker-job");
    assert.equal(lookup.get("query:new-worker")?.result_ref, "new-worker-job");
    db.prepare("UPDATE idempotency SET request_hash='hash-reused',result_ref='job-reused',expires_at=? WHERE key='query:expired'").run(expires);
    assert.equal(lookup.get("batch:expired")?.result_ref, "job-reused");

    const grant = db.prepare("SELECT folder_policy,permission_revision FROM grants WHERE id='grant'");
    assert.deepEqual(JSON.parse(grant.get()?.folder_policy as string), { global: { ...policy.global, read: { mode: "only", folders: [] } } });
    assert.equal(grant.get()?.permission_revision, 2);
    migrate(true);
    migrate(true);
    assert.equal(grant.get()?.permission_revision, 2);
    assert.equal(lookup.get("query:legacy"), undefined);
    assert.equal(lookup.get("batch:legacy")?.result_ref, "job-legacy");
    reserve.run("batch:after", "hash-after", "job-after", expires);
    assert.equal(lookup.get("query:after"), undefined);
    reserve.run("query:already-finalized", "hash-finalized", "job-finalized", expires);
    migrate();
    assert.equal(lookup.get("query:already-finalized"), undefined);
    assert.equal(lookup.get("batch:already-finalized")?.result_ref, "job-finalized");
  } finally { db.close(); }
});

test("D1 restores verified attachment revisions during preparation and when read jobs complete", () => {
  const preparedSchema = previousAttachmentSchema.replace(
    "expires_at INTEGER NOT NULL,\n  permission_revision INTEGER NOT NULL DEFAULT 1,\n  stored_at INTEGER,",
    "expires_at INTEGER NOT NULL DEFAULT 0,\n  permission_revision INTEGER NOT NULL DEFAULT 1,\n  stored_at INTEGER,",
  );
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`${preparedSchema}
      INSERT INTO users(id,identity_issuer,identity_subject,created_at) VALUES ('owner','issuer','subject',1);
      INSERT INTO accounts(id,user_id,provider,external_key,address,config_json,status,created_at)
        VALUES ('account','owner','gmail','mailbox','owner@example.test','{}','active',1);
      INSERT INTO grants(id,user_id,client_id,created_at) VALUES ('grant','owner','client',1);
      INSERT INTO grant_accounts(grant_id,account_id,user_id,scope) VALUES ('grant','account','owner','mail.read');`);
    const insertJob = db.prepare(`INSERT INTO jobs(id,user_id,grant_id,grant_version,action,state,phase,
      created_at,updated_at,approval_review,approved_result,result_scope)
      VALUES (?,'owner','grant',1,'attachment_get','completed','finished',1,1,'approved','result',?)`);
    const insertDownload = db.prepare(`INSERT INTO attachment_resources
      (id,user_id,account_id,grant_id,name,mime_type,size,purpose,source_ref,account_version,job_id,stored_at)
      VALUES (?,'owner','account','grant','mail.eml','message/rfc822',1,'download','source',1,?,?)`);
    const resultScope = (permissionRevision: number) => JSON.stringify({ permissionRevision, accountVersions: { account: 1 } });
    const now = Date.now();
    insertJob.run("old-approval", resultScope(1));
    insertDownload.run("old-job-download", "old-approval", now - 1);
    insertDownload.run("old-direct-download", null, now - 1);
    db.exec("UPDATE grants SET permission_revision=7 WHERE id='grant'");
    insertJob.run("current-approval", resultScope(7));
    insertJob.run("running-approval", resultScope(7));
    insertJob.run("changed-approval", resultScope(7));
    insertJob.run("malformed-approval", "{");
    db.exec(`UPDATE jobs SET state='running',phase='executing',approved_result=NULL
      WHERE id IN ('running-approval','changed-approval')`);
    insertDownload.run("verified-download", "current-approval", now);
    insertDownload.run("pending-download", "running-approval", now);
    insertDownload.run("changed-download", "changed-approval", now);
    insertDownload.run("expired-download", "current-approval", now - 604_800_000);
    insertDownload.run("unproven-download", "malformed-approval", now);
    insertDownload.run("direct-download", null, now);

    const prepare = () => db.exec(databaseUpgrade(schema, {
      attachments: db.prepare("SELECT sql FROM sqlite_schema WHERE name='attachment_resources'").get()?.sql as string,
      grantColumns: [],
    }) ?? schema);
    const legacyReadable = () => db.prepare(`SELECT r.id FROM attachment_resources r JOIN grants g ON g.id=r.grant_id
      WHERE r.permission_revision=g.permission_revision AND g.revoked_at IS NULL ORDER BY r.id`).all().map(row => row.id);
    const retention = () => db.prepare("SELECT id,retained_until FROM attachment_resources ORDER BY id").all();
    const originalRetention = retention();
    assert.deepEqual(legacyReadable(), []);
    prepare();
    assert.deepEqual(legacyReadable(), ["verified-download"]);
    assert.deepEqual(retention(), originalRetention);

    const complete = db.prepare("UPDATE jobs SET state='completed',phase='finished',approved_result='result' WHERE id=?");
    complete.run("running-approval");
    assert.deepEqual(legacyReadable(), ["pending-download", "verified-download"]);

    // A prepared database may have the corrected default without the completion trigger.
    db.exec(`DROP TRIGGER attachment_approved_download_revision;
      UPDATE attachment_resources SET permission_revision=1 WHERE id='verified-download'`);
    prepare();
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='attachment_approved_download_revision'").get());
    assert.deepEqual(legacyReadable(), ["pending-download", "verified-download"]);
    const totalChanges = () => db.prepare("SELECT total_changes() AS count").get()?.count;
    const changes = totalChanges();
    prepare();
    assert.equal(totalChanges(), changes);
    db.exec("UPDATE grants SET permission_revision=8 WHERE id='grant'");
    complete.run("changed-approval");
    assert.equal(db.prepare("SELECT permission_revision FROM attachment_resources WHERE id='changed-download'").get()?.permission_revision, 1);
    prepare();
    assert.deepEqual(legacyReadable(), []);
  } finally { db.close(); }
});

test("instance settings keep Worker secrets separate from plain bindings", () => {
  const settings = parseInstance({
    ...template, SIGNING_KEY: key, DATA_KEYS: { "1": key }, GOOGLE_CLIENT_ID: "example-client",
    GOOGLE_CLIENT_SECRET: "example-secret", ALLOW_DYNAMIC_CLIENTS: true,
    MCP_REDIRECT_URIS: ["https://consumer.example/callback"],
  });
  const { vars, required, secrets } = instanceBindings(settings);
  assert.deepEqual(required, ["SIGNING_KEY", "DATA_KEYS", "GOOGLE_CLIENT_SECRET"]);
  assert.equal(secrets.GOOGLE_CLIENT_SECRET, "example-secret");
  assert.deepEqual(JSON.parse(secrets.DATA_KEYS), { "1": key });
  assert.equal(vars.GOOGLE_CLIENT_ID, "example-client");
  assert.equal(vars.ALLOW_DYNAMIC_CLIENTS, "true");
  assert.equal(vars.MCP_REDIRECT_URIS, "https://consumer.example/callback");
  assert.ok(!JSON.stringify(vars).includes("example-secret"));
  assert.ok(!JSON.stringify(vars).includes(key));
});

test("blank secrets inherit existing bindings and invalid keys report only the field name", () => {
  const { secrets, required } = instanceBindings(parseInstance({ ...template, GOOGLE_CLIENT_ID: "old-client" }));
  assert.deepEqual(secrets, {});
  assert.ok(required.includes("GOOGLE_CLIENT_SECRET"));
  assert.throws(() => parseInstance({ ...template, SIGNING_KEY: "sensitive-value" }), error => {
    assert.ok(error instanceof Error);
    return error.message.includes("SIGNING_KEY") && !error.message.includes("sensitive-value");
  });
  assert.throws(() => parseInstance({ ...template, DATA_KEYS: { "1": key }, DATA_KEY_VERSION: "2" }), /active DATA_KEY_VERSION/);
  const device = instanceBindings(parseInstance({ ...template, MICROSOFT_CLIENT_ID: "outlook-client" }));
  assert.equal(device.vars.MICROSOFT_AUTH_MODE, "device");
  assert.ok(!device.required.includes("MICROSOFT_CLIENT_SECRET"));
});

test("instance settings reject removed confirmation and Gmail purge switches", () => {
  for (const key of ["SEND_CONFIRMATION", "GOOGLE_ALLOW_PURGE"]) {
    for (const value of [true, false]) {
      assert.throws(() => parseInstance({ ...template, [key]: value }), new RegExp(key));
    }
  }
});

test("instance settings accept a paid workflow budget and reject out-of-range values", () => {
  assert.equal(instanceBindings(parseInstance(template)).vars.WORKFLOW_SUBREQUEST_BUDGET, "50");
  const paid = parseInstance({ ...template, WORKFLOW_SUBREQUEST_BUDGET: 500 });
  assert.equal(instanceBindings(paid).vars.WORKFLOW_SUBREQUEST_BUDGET, "500");
  assert.throws(() => parseInstance({ ...template, WORKFLOW_SUBREQUEST_BUDGET: 10_000_001 }), /WORKFLOW_SUBREQUEST_BUDGET/);
});
