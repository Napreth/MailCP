import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { MailcpError, invalid } from "../domain/errors.ts";
import { References } from "../domain/references.ts";
import { adminOrigin, type ResourceEnv } from "../env.ts";
import { Accounts } from "../storage/accounts.ts";
import { cloudflareLoginIssuer } from "./upstream.ts";

export type AuthContext = Context<{ Bindings: ResourceEnv }>;
const sessionCookie = "mailcp_session";
const browserCookie = "mailcp_browser";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface Session { id: string; user_id: string; csrf: string; identity_display_name: string | null }

function cookieOptions(c: AuthContext, maxAge?: number) {
  return { httpOnly: true, secure: new URL(c.req.url).protocol === "https:", sameSite: "Lax" as const, path: "/", maxAge };
}
function hash(c: AuthContext, purpose: string, value: string) { return new References(c.env.SIGNING_KEY).hash(purpose, value); }

export async function session(c: AuthContext) {
  const owner = c.env.LOGIN_OWNER_SUBJECT?.trim();
  const token = getCookie(c, sessionCookie);
  if (!owner || !token || !uuid.test(token)) return null;
  return c.env.DB.prepare(`SELECT s.id,s.user_id,s.csrf,u.identity_display_name FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.id=? AND s.expires_at>? AND u.status='active' AND u.identity_issuer=? AND u.identity_subject=?`)
    .bind(hash(c, "session", token), Date.now(), cloudflareLoginIssuer, owner).first<Session>();
}

export async function requireSession(c: AuthContext) {
  const current = await session(c);
  if (!current) throw new MailcpError("UNAUTHENTICATED", "Sign in to manage MailCP.");
  return current;
}

export async function startSession(c: AuthContext, userId: string) {
  const token = crypto.randomUUID();
  const previous = await session(c);
  if (previous) await c.env.DB.prepare("DELETE FROM sessions WHERE id=?").bind(previous.id).run();
  await c.env.DB.prepare("INSERT INTO sessions VALUES(?, ?, ?, ?)")
    .bind(hash(c, "session", token), userId, crypto.randomUUID(), Date.now() + 8 * 3_600_000).run();
  setCookie(c, sessionCookie, token, cookieOptions(c, 8 * 3600));
}

export async function logout(c: AuthContext, current: Session) {
  await c.env.DB.prepare("DELETE FROM sessions WHERE id=?").bind(current.id).run();
  deleteCookie(c, sessionCookie, cookieOptions(c));
}

export function csrf(c: AuthContext, current: Session, token: unknown) {
  if (c.req.header("origin") !== adminOrigin(c.env) || token !== current.csrf) {
    throw new MailcpError("PERMISSION_DENIED", "The form could not be verified. Reload the page.");
  }
}

export async function saveFlow(c: AuthContext, id: string, purpose: string, value: unknown, expiresAt = Date.now() + 600_000) {
  let browser = getCookie(c, browserCookie);
  if (!browser || !uuid.test(browser)) {
    browser = crypto.randomUUID();
  }
  setCookie(c, browserCookie, browser, cookieOptions(c, 1200));
  const storage = new Accounts(c.env);
  const sealed = await storage.vault.seal(value, "oauth-flow", purpose, id);
  await c.env.DB.prepare("INSERT INTO browser_flows VALUES (?, ?, ?, ?, ?)")
    .bind(id, purpose, hash(c, "browser", browser), sealed, expiresAt).run();
}

export async function takeFlow<T>(c: AuthContext, purpose: string, id: string | undefined) {
  const browser = getCookie(c, browserCookie);
  if (!id || id.length > 256 || !browser || !uuid.test(browser)) invalid("The authorization session expired.");
  const row = await c.env.DB.prepare("DELETE FROM browser_flows WHERE id=? AND purpose=? AND browser=? AND expires_at>? RETURNING sealed")
    .bind(id, purpose, hash(c, "browser", browser), Date.now()).first<{ sealed: string }>();
  if (!row) invalid("The authorization session expired.");
  return new Accounts(c.env).vault.open<T>(row.sealed, "oauth-flow", purpose, id);
}
