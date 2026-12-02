import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { minimumKey } from "../src/domain/references.ts";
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
  LOGIN_CLIENT_ID: text,
  LOGIN_OWNER_SUBJECT: text,
  GOOGLE_CLIENT_ID: text,
  GOOGLE_CLIENT_SECRET: text,
  GOOGLE_ALLOW_PURGE: z.boolean().optional(), // Existing config files may still contain this setting.
  MICROSOFT_CLIENT_ID: text,
  MICROSOFT_CLIENT_SECRET: text,
  MICROSOFT_AUTH_MODE: z.enum(["device", "web"]).optional(),
  MICROSOFT_TENANT: text.regex(/^(common|consumers|organizations|[0-9a-f-]{36})$/i),
  SIGNING_KEY: text,
  DATA_KEYS: z.record(keyVersion, text),
  DATA_KEY_VERSION: keyVersion,
  SEND_CONFIRMATION: z.boolean(),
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
    SEND_CONFIRMATION: String(settings.SEND_CONFIRMATION),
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

function wrangler(args: string[], cwd = root, env = process.env) {
  const manifest = createRequire(import.meta.url).resolve("wrangler/package.json");
  const bin = resolve(dirname(manifest), JSON.parse(readFileSync(manifest, "utf8")).bin.wrangler);
  const result = spawnSync(process.execPath, [bin, ...args], { cwd, env, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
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
  const config = {
    ...localWorker,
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
    if (action === "db:remote") return wrangler(["d1", "execute", "DB", "--remote", "--file", join(root, "schema.sql"), ...cli], root, env);
    if (!Object.keys(secrets).length) return wrangler(["deploy", ...cli], root, env);
    writeFileSync(secretsPath, JSON.stringify(secrets), { mode: 0o600 });
    return wrangler(["deploy", "--secrets-file", secretsPath, ...cli], root, env);
  } finally {
    if (dirname(realpathSync(temp)) === scratch) rmSync(temp, { recursive: true, force: true });
  }
}

function main() {
  const [action, ...args] = process.argv.slice(2);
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
