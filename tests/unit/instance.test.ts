import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { instanceBindings, parseInstance } from "../../scripts/instance.ts";

const template = JSON.parse(readFileSync(new URL("../../mailcp.config.example.json", import.meta.url), "utf8"));
const key = Buffer.alloc(32, 3).toString("base64url");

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
