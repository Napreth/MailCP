import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const network = process.env.MAILCP_SDK_NETWORK === "1";
const tcp = process.env.MAILCP_SDK_TCP === "1";
const scriptPath = fileURLToPath(new URL("../../.wrangler/build/sdk/sdk-worker.js", import.meta.url));

test("Workers runs Nodemailer Stream Transport and PostalMime; optional real Google and Graph HTTPS", { timeout: 45_000 }, async () => {
  const worker = new Miniflare(convertV4MiniflareOptions({ scriptPath, modules: true, compatibilityDate: "2026-11-27",
    compatibilityFlags: ["global_fetch_strictly_public"] }));
  try {
    const data = await (await worker.dispatchFetch(`https://mailcp.localhost/${network ? "network" : "mime"}`)).json() as {
      mime: boolean; results?: { code: string; sdk?: string; status?: number; detail?: string }[];
    };
    assert.equal(data.mime, true);
    if (network) assert.deepEqual(data.results?.map(item => item.code), ["REAUTH_REQUIRED", "REAUTH_REQUIRED", "REAUTH_REQUIRED"], JSON.stringify(data));
  } finally {
    await worker.dispose();
  }
});

test("Workers connects to public IMAP 993 and SMTP 465/587 without authenticating or sending", {
  timeout: 55_000, skip: !tcp,
}, async () => {
  const worker = new Miniflare(convertV4MiniflareOptions({ scriptPath, modules: true, compatibilityDate: "2026-11-27",
    compatibilityFlags: ["global_fetch_strictly_public"] }));
  try {
    const data = await (await worker.dispatchFetch("https://mailcp.localhost/tcp")).json() as { sockets: { name: string; code: string }[] };
    const [imap, implicit, upgrade] = data.sockets;
    assert.match(imap.code, /connected|auth.*(credentials|configuration)|no authentication|configure the login/i, JSON.stringify(data.sockets));
    assert.equal(implicit.code, "connected", JSON.stringify(data.sockets));
    assert.equal(upgrade.code, "connected", JSON.stringify(data.sockets));
  } finally {
    await worker.dispose();
  }
});
