import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { minimumKey } from "../src/domain/references.ts";
import { defaultPaidWorkflowSubrequests, freeWorkflowSubrequests, maxWorkflowSubrequests } from "../src/env.ts";
import { buildPages } from "./build-pages.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const localWorker = JSON.parse(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
const text = z.string().trim();
const origin = z.url().refine(value => {
  const url = new URL(value);
  return url.protocol === "https:" && url.origin === value.replace(/\/$/, "");
}).transform(value => new URL(value).origin);
const keyVersion = z.string().regex(/^\d{1,6}$/);
const fields = z.strictObject({
  CLOUDFLARE_ACCOUNT_ID: text,
  WORKER_NAME: text.min(1),
  PAGES_PROJECT_NAME: text.min(1),
  PAGES_BRANCH: text.min(1),
  PUBLIC_ORIGIN: origin,
  ADMIN_ORIGIN: origin,
  D1_DATABASE_NAME: text.min(1),
  D1_DATABASE_ID: text,
  OAUTH_KV_ID: text,
  R2_BUCKET_NAME: text,
  WORKFLOW_NAME: text.min(1),
  WORKFLOW_SUBREQUEST_BUDGET: z.int().min(freeWorkflowSubrequests).max(maxWorkflowSubrequests).optional(),
  LOGIN_CLIENT_ID: text,
  LOGIN_OWNER_SUBJECT: text,
  GOOGLE_CLIENT_ID: text,
  GOOGLE_CLIENT_SECRET: text,
  MICROSOFT_CLIENT_ID: text,
  MICROSOFT_CLIENT_SECRET: text,
  MICROSOFT_AUTH_MODE: z.enum(["device", "web"]).optional(),
  MICROSOFT_TENANT: text.regex(/^(common|consumers|organizations|[0-9a-f-]{36})$/i),
  SIGNING_KEY: text,
  DATA_KEYS: z.record(keyVersion, text),
  DATA_KEY_VERSION: keyVersion,
  ALLOW_DYNAMIC_CLIENTS: z.boolean(),
  ALLOW_CLIENT_METADATA: z.boolean(),
  MCP_REDIRECT_URIS: z.array(z.url()),
  MCP_ALLOWED_ORIGINS: z.array(origin),
});

type Settings = z.infer<typeof fields>;

export function parseInstance(input: unknown) {
  const result = fields.safeParse(input);
  if (!result.success) {
    const invalid = result.error.issues.flatMap(issue => issue.path.length ? [issue.path.join(".")] :
      issue.code === "unrecognized_keys" ? issue.keys : []);
    throw new Error(invalid.length ? `Check these instance settings: ${[...new Set(invalid)].join(", ")}` : "Expected an instance settings object.");
  }
  const settings = result.data;
  if (settings.SIGNING_KEY) validateKey(settings.SIGNING_KEY, "SIGNING_KEY");
  for (const [version, value] of Object.entries(settings.DATA_KEYS)) validateKey(value, `DATA_KEYS.${version}`);
  if (Object.keys(settings.DATA_KEYS).length && !Object.hasOwn(settings.DATA_KEYS, settings.DATA_KEY_VERSION)) {
    throw new Error("DATA_KEYS must include the active DATA_KEY_VERSION.");
  }
  for (const provider of ["GOOGLE", "MICROSOFT"] as const) {
    if (settings[`${provider}_CLIENT_SECRET`] && !settings[`${provider}_CLIENT_ID`]) {
      throw new Error(`Fill in ${provider}_CLIENT_ID for the supplied secret.`);
    }
  }
  if (settings.MICROSOFT_AUTH_MODE === "device" && settings.MICROSOFT_CLIENT_SECRET) {
    throw new Error("Clear MICROSOFT_CLIENT_SECRET for device authorization.");
  }
  return settings;
}

function validateKey(value: string, name: string) {
  try {
    if (minimumKey(value).length === 32) return;
  } catch {
    // Report the field name without printing its contents.
  }
  throw new Error(`Use a 32-byte unpadded base64url key for ${name}.`);
}

export function instanceBindings(settings: Settings) {
  const vars = {
    PUBLIC_ORIGIN: settings.PUBLIC_ORIGIN,
    ADMIN_ORIGIN: settings.ADMIN_ORIGIN,
    LOGIN_CLIENT_ID: settings.LOGIN_CLIENT_ID,
    LOGIN_OWNER_SUBJECT: settings.LOGIN_OWNER_SUBJECT,
    GOOGLE_CLIENT_ID: settings.GOOGLE_CLIENT_ID,
    MICROSOFT_CLIENT_ID: settings.MICROSOFT_CLIENT_ID,
    ...(settings.MICROSOFT_AUTH_MODE ? { MICROSOFT_AUTH_MODE: settings.MICROSOFT_AUTH_MODE } : {}),
    MICROSOFT_TENANT: settings.MICROSOFT_TENANT,
    DATA_KEY_VERSION: settings.DATA_KEY_VERSION,
    MCP_ALLOWED_ORIGINS: settings.MCP_ALLOWED_ORIGINS.join(","),
    MCP_REDIRECT_URIS: settings.MCP_REDIRECT_URIS.join(","),
    ALLOW_DYNAMIC_CLIENTS: String(settings.ALLOW_DYNAMIC_CLIENTS),
    ALLOW_CLIENT_METADATA: String(settings.ALLOW_CLIENT_METADATA),
    ...(settings.WORKFLOW_SUBREQUEST_BUDGET !== undefined ? { WORKFLOW_SUBREQUEST_BUDGET: String(settings.WORKFLOW_SUBREQUEST_BUDGET) } : {}),
  };
  const required = ["SIGNING_KEY", "DATA_KEYS"];
  if (settings.GOOGLE_CLIENT_ID) required.push("GOOGLE_CLIENT_SECRET");
  if (settings.MICROSOFT_CLIENT_ID && settings.MICROSOFT_AUTH_MODE !== "device") required.push("MICROSOFT_CLIENT_SECRET");
  const values = {
    SIGNING_KEY: settings.SIGNING_KEY,
    DATA_KEYS: Object.keys(settings.DATA_KEYS).length ? JSON.stringify(settings.DATA_KEYS) : "",
    GOOGLE_CLIENT_SECRET: settings.GOOGLE_CLIENT_SECRET,
    MICROSOFT_CLIENT_SECRET: settings.MICROSOFT_CLIENT_SECRET,
  };
  const secrets = Object.fromEntries(Object.entries(values).filter(([, value]) => value));
  return { vars, required, secrets };
}

export function loadInstance(path = resolve(process.env.MAILCP_CONFIG ?? join(root, "mailcp.config.json"))) {
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`Could not read ${path}. Copy mailcp.config.example.json to mailcp.config.json and fill it in as JSON.`);
  }
  return parseInstance(input);
}

function runWrangler(args: string[], cwd: string, env: NodeJS.ProcessEnv, capture = false) {
  const manifest = createRequire(import.meta.url).resolve("wrangler/package.json");
  const bin = resolve(dirname(manifest), JSON.parse(readFileSync(manifest, "utf8")).bin.wrangler);
  const result = spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: "utf8",
    stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit" });
  if (result.error) throw result.error;
  return result;
}

function wrangler(args: string[], cwd = root, env = process.env) {
  return runWrangler(args, cwd, env).status ?? 1;
}

function schemaTable(schema: string, name: string) {
  const definition = new RegExp(`^CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]+?^\\);`, "m").exec(schema)?.[0];
  if (!definition) throw new Error(`The schema is missing ${name}.`);
  return definition;
}

function incompleteAttachment(prefix = "") {
  return `(${prefix}stored_at IS NULL OR (${prefix}purpose='download' AND ${prefix}source_ref IS NULL))`;
}

// Completed read jobs record the revision verified before downloading their resources.
const restoreApprovedDownloadRevisions = `
UPDATE attachment_resources AS r SET permission_revision=g.permission_revision
FROM jobs j JOIN grants g ON g.id=j.grant_id AND g.user_id=j.user_id AND g.version=j.grant_version
WHERE r.job_id=j.id AND r.grant_id=g.id AND r.user_id=g.user_id
  AND r.purpose='download' AND r.expires_at=0 AND r.permission_revision=1 AND r.source_ref IS NOT NULL
  AND r.stored_at IS NOT NULL AND r.retained_until>unixepoch('subsec')*1000
  AND j.action IN ('message_get','attachment_get') AND j.state='completed'
  AND j.approval_review='approved' AND j.approved_result IS NOT NULL
  AND g.revoked_at IS NULL AND g.permission_revision>1
  AND CASE WHEN json_valid(j.result_scope) THEN
    json_extract(j.result_scope,'$.permissionRevision')=g.permission_revision
    AND json_extract(j.result_scope,'$.accountVersions.'||json_quote(r.account_id))=r.account_version
  ELSE 0 END
  AND EXISTS (SELECT 1 FROM accounts a WHERE a.id=r.account_id AND a.user_id=r.user_id
    AND a.status='active' AND a.auth_version=r.account_version)`;

const approvedDownloadRevisionTrigger = "attachment_approved_download_revision";
const prepareApprovedDownloadRevisions = `
CREATE TRIGGER IF NOT EXISTS ${approvedDownloadRevisionTrigger} AFTER UPDATE OF state,approved_result ON jobs
WHEN NEW.state='completed' AND NEW.approved_result IS NOT NULL
  AND (OLD.state<>'completed' OR OLD.approved_result IS NULL) AND NEW.action IN ('message_get','attachment_get')
BEGIN
  ${restoreApprovedDownloadRevisions} AND j.id=NEW.id;
END;
${restoreApprovedDownloadRevisions};`;

function attachmentTableUpgrade(schema: string, existing: string | undefined, finalize: boolean) {
  if (!existing) return;
  const deadline = /^([ \t]*expires_at INTEGER NOT NULL)( DEFAULT 0)?(?=,)/m;
  const expiryColumn = deadline.exec(existing);
  if (!expiryColumn) return;
  const revisionDefault = /^([ \t]*permission_revision INTEGER NOT NULL) DEFAULT ([01])(?=,)/m;
  const revisionColumn = revisionDefault.exec(existing);
  if (!revisionColumn) throw new Error("The existing attachment table has an unexpected permission revision column.");
  if (!finalize && expiryColumn[2] && revisionColumn[2] === "0") return `${schema}\n${prepareApprovedDownloadRevisions}`;
  if (finalize && !expiryColumn[2]) throw new Error("Prepare the database before finalizing the attachment upgrade.");

  const current = ["id", "user_id", "account_id", "grant_id", "name", "mime_type", "size", "purpose", "source_ref",
    "account_version", "job_id", "stored_at"];
  const columns = (finalize ? current : [...current, "expires_at", "permission_revision"]).join(",");
  const definition = finalize ? schemaTable(schema, "attachment_resources")
    : existing.replace(deadline, "$1 DEFAULT 0").replace(revisionDefault, "$1 DEFAULT 0");
  const header = /^CREATE TABLE (?:IF NOT EXISTS )?(?:"attachment_resources"|attachment_resources)\s*\(/i;
  if (!header.test(definition)) throw new Error("The existing attachment table has an unexpected schema.");
  const table = definition.replace(header, "CREATE TABLE attachment_resources_upgrade (").trimEnd().replace(/;$/, "");
  const filter = finalize ? ` WHERE NOT ${incompleteAttachment()}` : "";
  const finish = finalize ? "UPDATE attachment_deletions SET ready=1 WHERE ready=0;" : `
CREATE INDEX IF NOT EXISTS resources_expiration ON attachment_resources(expires_at);
CREATE TRIGGER attachment_download_revision AFTER INSERT ON attachment_resources
WHEN NEW.permission_revision=0 AND NEW.purpose='download' AND NEW.source_ref IS NOT NULL AND NEW.grant_id IS NOT NULL
BEGIN
  UPDATE attachment_resources SET permission_revision=COALESCE((
    SELECT permission_revision FROM grants WHERE id=NEW.grant_id AND user_id=NEW.user_id AND revoked_at IS NULL
  ),0) WHERE id=NEW.id;
END;
CREATE TRIGGER attachment_retirement_on_delete BEFORE DELETE ON attachment_resources
WHEN ${incompleteAttachment("OLD.")}
BEGIN
  INSERT OR IGNORE INTO attachment_deletions(object_key) VALUES (OLD.id);
END;
${prepareApprovedDownloadRevisions}`;
  return `${schemaTable(schema, "attachment_deletions")}
INSERT OR IGNORE INTO attachment_deletions(object_key)
  SELECT id FROM attachment_resources WHERE ${incompleteAttachment()};
${table};
INSERT INTO attachment_resources_upgrade (${columns}) SELECT ${columns} FROM attachment_resources${filter};
DROP TRIGGER IF EXISTS ${approvedDownloadRevisionTrigger};
DROP TABLE attachment_resources;
ALTER TABLE attachment_resources_upgrade RENAME TO attachment_resources;
${schema}
${finish}`;
}

const obsoleteGrantColumns = ["legacy_scope_aliases", "oauth_reconcile_at"] as const;
const databaseTime = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
const reservationColumns = "user_id,key,request_hash,result_ref,expires_at";
// Keep an active reservation through both expiration dates when the old namespaces contain a collision.
const mergeJobReservation = `ON CONFLICT(user_id,key) DO UPDATE SET
  request_hash=CASE WHEN idempotency.expires_at<=${databaseTime} THEN excluded.request_hash ELSE idempotency.request_hash END,
  result_ref=CASE WHEN idempotency.expires_at<=${databaseTime} THEN excluded.result_ref ELSE idempotency.result_ref END,
  expires_at=excluded.expires_at WHERE idempotency.expires_at<excluded.expires_at`;

function normalizeJobReservations(preparing: boolean) {
  const canonical = `INSERT INTO idempotency(${reservationColumns})
    SELECT user_id,'batch:'||substr(key,7),request_hash,result_ref,expires_at FROM idempotency
    WHERE key GLOB 'query:*' AND expires_at>${databaseTime}
    ${mergeJobReservation};`;
  const triggers = ["job_reservation_insert", "job_reservation_update"];
  if (!preparing) return `${triggers.map(name => `DROP TRIGGER IF EXISTS ${name};`).join("\n")}
${canonical}
DELETE FROM idempotency WHERE key GLOB 'query:*';`;

  const mirror = (event: string, name: string) => `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON idempotency
WHEN NEW.expires_at>${databaseTime} AND (NEW.key GLOB 'query:*' OR NEW.key GLOB 'batch:*')
BEGIN
  INSERT INTO idempotency(${reservationColumns}) VALUES (NEW.user_id,
    (CASE WHEN NEW.key GLOB 'query:*' THEN 'batch:' ELSE 'query:' END)||substr(NEW.key,7),
    NEW.request_hash,NEW.result_ref,NEW.expires_at) ${mergeJobReservation};
END;`;
  return `${mirror("INSERT", triggers[0])}
${mirror("UPDATE OF request_hash,result_ref,expires_at", triggers[1])}
${canonical}`;
}

const normalizeGlobalFolderRules = `UPDATE grants AS g SET folder_policy=json_set(g.folder_policy,'$.global',
  (SELECT json_group_object(rule.key,json(CASE WHEN json_array_length(rule.value,'$.folders')>0
    THEN '{"mode":"only","folders":[]}' ELSE rule.value END))
  FROM json_each(g.folder_policy,'$.global') rule)),
  permission_revision=g.permission_revision+1,permissions_updated_at=MAX(g.permissions_updated_at+1,${databaseTime})
WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(g.folder_policy) THEN g.folder_policy ELSE '{}' END,'$.global') rule
  WHERE CASE WHEN rule.type='object' THEN json_array_length(rule.value,'$.folders')>0 ELSE 0 END);`;

export function databaseUpgrade(schema: string, existing: { attachments?: string; grantColumns: string[] }, finalize = false) {
  if (!existing.attachments) return;
  const attachments = attachmentTableUpgrade(schema, existing.attachments, finalize);
  const removed = finalize ? obsoleteGrantColumns.filter(name => existing.grantColumns.includes(name)) : [];
  const commands = removed.map(name => `ALTER TABLE grants DROP COLUMN ${name};`);
  if (finalize) commands.push("DROP TABLE IF EXISTS confirmations;");
  if (removed.includes("oauth_reconcile_at")) commands.unshift("DROP INDEX IF EXISTS grants_oauth_reconciliation;");
  return [attachments ?? schema, normalizeJobReservations(!finalize && attachments !== undefined), normalizeGlobalFolderRules, ...commands].join("\n");
}

function retireAttachmentObjects(scope: "local" | "remote", command: string[], args: string[], bucket: string, env: NodeJS.ProcessEnv) {
  const shared = ["--config", "-c", "--persist-to", "--profile", "--env", "-e", "--env-file", "--cwd"];
  const storage = args.flatMap((arg, index) => shared.includes(arg) && args[index + 1] ? [arg, args[index + 1]]
    : shared.some(flag => arg.startsWith(`${flag}=`)) ? [arg] : []);
  const uuid = z.uuidv4();
  for (;;) {
    const selected = runWrangler([...command, "--command",
      "SELECT object_key FROM attachment_deletions WHERE ready=1 ORDER BY object_key LIMIT 50", "--json"], root, env, true);
    if (selected.status !== 0) return selected.status ?? 1;
    const [page] = z.tuple([z.object({ success: z.literal(true), results: z.array(z.object({ object_key: z.string() })) })])
      .parse(JSON.parse(selected.stdout));
    if (!page.results.length) return 0;
    const deleted: string[] = [];
    let status = 0;
    for (const { object_key: key } of page.results) {
      if (uuid.safeParse(key).success) {
        if (!bucket) throw new Error("Configure the attachment bucket before cleaning up retired downloads.");
        status = wrangler(["r2", "object", "delete", `${bucket}/${key}`, `--${scope}`, ...storage], root, env);
        if (status !== 0) break;
      }
      deleted.push(key);
    }
    if (deleted.length) {
      const keys = JSON.stringify(deleted).replaceAll("'", "''");
      const recorded = wrangler([...command, "--command",
        `DELETE FROM attachment_deletions WHERE ready=1 AND object_key IN (SELECT value FROM json_each('${keys}'))`], root, env);
      if (recorded !== 0) return recorded;
    }
    if (status !== 0) return status;
  }
}

function database(scope: "local" | "remote", args: string[], bucket: string, env = process.env) {
  const finalize = args.includes("--finalize");
  const command = ["d1", "execute", "DB", `--${scope}`, ...args.filter(arg => arg !== "--finalize")];
  const readTable = "SELECT name, sql FROM sqlite_schema WHERE type='table' AND name='attachment_resources'"
    + (finalize ? " UNION ALL SELECT name, NULL FROM pragma_table_info('grants')" : "");
  const found = runWrangler([...command, "--command", readTable, "--json"], root, env, true);
  if (found.status !== 0) return found.status ?? 1;
  const [result] = z.tuple([z.object({ success: z.literal(true), results: z.array(z.object({ name: z.string(), sql: z.string().nullable() })) })])
    .parse(JSON.parse(found.stdout));
  const schemaPath = join(root, "schema.sql");
  const upgrade = databaseUpgrade(readFileSync(schemaPath, "utf8"), {
    attachments: result.results.find(row => row.name === "attachment_resources")?.sql ?? undefined,
    grantColumns: result.results.filter(row => row.sql === null).map(row => row.name),
  }, finalize);
  if (!upgrade) return wrangler([...command, "--file", schemaPath], root, env);

  const directory = join(root, ".wrangler");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `schema-${crypto.randomUUID()}.sql`);
  writeFileSync(file, upgrade, { mode: 0o600, flag: "wx" });
  try {
    const applied = wrangler([...command, "--file", file], root, env);
    return finalize && applied === 0 ? retireAttachmentObjects(scope, command, args, bucket, env) : applied;
  } finally {
    rmSync(file);
  }
}

function pages(settings: Settings, args: string[]) {
  buildPages();
  const cwd = join(root, "pages");
  const config = join(cwd, "wrangler.jsonc");
  writeFileSync(config, JSON.stringify({
    name: settings.PAGES_PROJECT_NAME,
    pages_build_output_dir: "./public",
    compatibility_date: localWorker.compatibility_date,
    vars: { ADMIN_ORIGIN: settings.ADMIN_ORIGIN },
    services: [{ binding: "MAILCP", service: settings.WORKER_NAME }],
  }), { flag: "wx" });
  try {
    return wrangler(["pages", "deploy", "--branch", settings.PAGES_BRANCH, ...args], cwd, {
      ...process.env, CLOUDFLARE_ACCOUNT_ID: settings.CLOUDFLARE_ACCOUNT_ID,
    });
  } finally {
    rmSync(config);
  }
}

function worker(settings: Settings, action: string, args: string[]) {
  const { vars, required, secrets } = instanceBindings(settings);
  const dev = action === "dev";
  if (dev) buildPages();
  const workflowBudget = settings.WORKFLOW_SUBREQUEST_BUDGET ?? freeWorkflowSubrequests;
  const config = {
    ...localWorker,
    ...(workflowBudget > defaultPaidWorkflowSubrequests ? { limits: {
      ...localWorker.limits, subrequests: Math.max(localWorker.limits?.subrequests ?? 0, workflowBudget),
    } } : {}),
    main: resolve(root, localWorker.main),
    // Generated files are outside the source directory.
    $schema: resolve(root, "node_modules/wrangler/config-schema.json"),
    secrets: { required },
    ...(dev ? {
      vars: { ...vars, PUBLIC_ORIGIN: localWorker.vars.PUBLIC_ORIGIN, ADMIN_ORIGIN: localWorker.vars.PUBLIC_ORIGIN },
      assets: { directory: join(root, "pages/public"), not_found_handling: "single-page-application",
        run_worker_first: ["/api/*", "/mcp", "/mcp/*", "/.well-known/*", "/healthz"] },
    } : {
      name: settings.WORKER_NAME,
      account_id: settings.CLOUDFLARE_ACCOUNT_ID,
      workers_dev: true,
      preview_urls: false,
      vars,
      kv_namespaces: [{ binding: "OAUTH_KV", id: settings.OAUTH_KV_ID }],
      d1_databases: [{ binding: "DB", database_name: settings.D1_DATABASE_NAME, database_id: settings.D1_DATABASE_ID }],
      r2_buckets: settings.R2_BUCKET_NAME ? [{ binding: "TEMP", bucket_name: settings.R2_BUCKET_NAME }] : [],
      workflows: [{ ...localWorker.workflows[0], name: settings.WORKFLOW_NAME }],
    }),
  };
  const working = join(root, ".wrangler");
  mkdirSync(working, { recursive: true });
  const scratch = realpathSync(working);
  const temp = mkdtempSync(join(scratch, "instance-"));
  const configPath = join(temp, "worker.json");
  const secretsPath = join(temp, "secrets.json");
  try {
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    const cli = ["--config", configPath, ...args];
    if (dev) return wrangler(["dev", "--persist-to", join(working, "state"), ...cli], root, {
      ...process.env, ...vars, ...secrets, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
      PUBLIC_ORIGIN: localWorker.vars.PUBLIC_ORIGIN, ADMIN_ORIGIN: localWorker.vars.PUBLIC_ORIGIN,
    });
    const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: settings.CLOUDFLARE_ACCOUNT_ID };
    if (action === "db:remote") return database("remote", cli, settings.R2_BUCKET_NAME, env);
    if (!Object.keys(secrets).length) return wrangler(["deploy", ...cli], root, env);
    writeFileSync(secretsPath, JSON.stringify(secrets), { mode: 0o600 });
    return wrangler(["deploy", "--secrets-file", secretsPath, ...cli], root, env);
  } finally {
    if (dirname(realpathSync(temp)) === scratch) rmSync(temp, { recursive: true, force: true });
  }
}

function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === "db:local") return database("local", ["--config", join(root, "wrangler.jsonc"), ...args],
    localWorker.r2_buckets.find((bucket: { binding: string }) => bucket.binding === "TEMP")?.bucket_name ?? "");
  if (!["deploy", "deploy:pages", "db:remote", "dev"].includes(action)) throw new Error("Unknown instance command.");
  const path = resolve(process.env.MAILCP_CONFIG ?? join(root, "mailcp.config.json"));
  const settings = action === "dev" && !existsSync(path) && !process.env.MAILCP_CONFIG
    ? loadInstance(join(root, "mailcp.config.example.json")) : loadInstance(path);
  if (action !== "dev" && !/^[a-f0-9]{32}$/i.test(settings.CLOUDFLARE_ACCOUNT_ID)) {
    throw new Error("Fill in CLOUDFLARE_ACCOUNT_ID.");
  }
  if (action === "deploy:pages") return pages(settings, args);
  if (action !== "dev") {
    const missing = [
      !/^[a-f0-9]{32}$/i.test(settings.OAUTH_KV_ID) && "OAUTH_KV_ID",
      !z.uuid().safeParse(settings.D1_DATABASE_ID).success && "D1_DATABASE_ID",
    ].filter(Boolean);
    if (missing.length) throw new Error(`Fill in valid resource IDs: ${missing.join(", ")}`);
  }
  return worker(settings, action, args);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Instance command failed.");
    process.exitCode = 1;
  }
}
