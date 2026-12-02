import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanHtml, mime, parseMime, presentBody } from "../../src/providers/mime.ts";
import { nextGraphLink } from "../../src/providers/graph.ts";
import type { Graph } from "../../src/providers/graph.ts";
import { accountSettings, type AccountRecord } from "../../src/domain/account.ts";
import { References } from "../../src/domain/references.ts";
import type { ListResponse } from "imapflow";
import { imapFolderRoles } from "../../src/providers/imap-folders.ts";
import { Outlook } from "../../src/providers/outlook.ts";
import { Gmail } from "../../src/providers/gmail.ts";
import { MailcpError } from "../../src/domain/errors.ts";
import { mailHost, mailServer, publicAddress } from "../../src/security/hosts.ts";
import { cut } from "../../src/services/budgets.ts";

test("IMAP maps conventional special folders and prefers server-declared roles", () => {
  const folder = (path: string, flags: string[] = []): ListResponse => {
    const parent = path.split("/");
    return { path, pathAsListed: path, name: parent.pop()!, delimiter: "/", parent, parentPath: parent.join("/"),
      flags: new Set(flags), listed: true, subscribed: true };
  };
  const conventional = ["INBOX", "Archive", "Drafts", "Junk", "Sent", "Trash"].map(path => folder(path));
  assert.deepEqual([...imapFolderRoles(conventional)], [
    ["INBOX", "inbox"], ["Archive", "archive"], ["Drafts", "drafts"], ["Junk", "junk"], ["Sent", "sent"], ["Trash", "trash"],
  ]);
  const declared = imapFolderRoles([...conventional, folder("Tree/Deleted", ["\\Trash"]), folder("Tree/Sent")]);
  assert.equal(declared.get("Tree/Deleted"), "trash");
  assert.equal(declared.has("Trash"), false);
  assert.equal(declared.has("Tree/Sent"), false);
  assert.equal(imapFolderRoles([folder("Trash"), folder("Deleted Items")]).size, 0);
  assert.equal(imapFolderRoles([folder("Trash", ["\\Noselect"])]).size, 0);
});

test("Outlook reconciles a copy accepted without a folder body and protects nonempty descendants", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const root = "/me/mailFolders";
  const source = { id: "source", displayName: "Reports", parentFolderId: "root", totalItemCount: 0, childFolderCount: 1 };
  const child = { id: "child", displayName: "Subfolder", parentFolderId: "source", totalItemCount: 1, childFolderCount: 0 };
  const copied = { ...source, id: "copied" };
  const existing = { ...copied, id: "existing" };
  const created = [existing];
  const writes: string[] = [];
  const graph = {
    async data(method: string, path: string, query?: { includeHiddenFolders?: string }, body?: unknown) {
      if (method === "post") {
        assert.equal(path, root + "/source/copy");
        assert.deepEqual(body, { destinationId: "root" });
        writes.push("copy");
        created.push(copied);
        return undefined;
      }
      if (method === "delete") { writes.push(path); return; }
      if (path.endsWith("/childFolders")) {
        assert.equal(query?.includeHiddenFolders, "true");
        return { value: path === root + "/source/childFolders" ? [child] : created };
      }
      if (path === root + "/source") return source;
      if (path === root + "/msgfolderroot") return { id: "root" };
      return { id: "system:" + path };
    },
  };
  const provider = new Outlook({ account, refs }, graph as unknown as Graph);
  const folder = refs.parse(refs.id(account.id, "folder", source.id), "folder");
  const copy = await provider.write({ action: "folder_copy", folder });
  assert.ok("id" in copy);
  assert.equal(copy.id, refs.id(account.id, "folder", copied.id));
  await assert.rejects(provider.write({ action: "folder_delete", folder, recursive: true }), { code: "CONFLICT" });
  assert.deepEqual(writes, ["copy"]);
  child.totalItemCount = 0;
  await assert.rejects(provider.write({ action: "folder_delete", folder, recursive: false }), { code: "UNSUPPORTED_OPERATION" });
  await provider.write({ action: "folder_delete", folder, recursive: true });
  assert.deepEqual(writes, ["copy", root + "/source"]);
});

test("Outlook sends a captured draft even if its original changes after capture", async () => {
  const account = { id: crypto.randomUUID(), address: "sender@example.test", settings: accountSettings() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const path = "/me/messages/draft";
  const recipient = { emailAddress: { address: "recipient@example.test" } };
  const originalFile = { id: "file", name: "example.txt", size: 5, contentType: "text/plain", contentBytes: btoa("first") };
  let file = originalFile;
  let draft = { id: "draft", isDraft: true, changeKey: "first", subject: "Example", toRecipients: [recipient],
    bccRecipients: [{ emailAddress: { address: "bcc@example.test" } }], body: { contentType: "text", content: "first body" } };
  let editDuringCapture = false;
  const sent: unknown[] = [];
  const graph = {
    async data(method: string, endpoint: string, _query?: unknown, body?: unknown) {
      if (method === "post") { assert.equal(endpoint, "/me/sendMail"); sent.push(body); return; }
      if (endpoint === path) return structuredClone(draft);
      if (endpoint === `${path}/attachments`) return { value: [file] };
      assert.equal(endpoint, `${path}/attachments/file`);
      if (editDuringCapture) draft.changeKey = "third";
      return file;
    },
  };
  const provider = new Outlook({ account, refs }, graph as unknown as Graph);
  const ref = refs.parse(refs.id(account.id, "message", "draft"), "message");
  const snapshot = await provider.draftSnapshot(ref);
  assert.equal(snapshot.message.attachments?.[0].name, "example.txt");
  assert.equal(snapshot.revision, "first");
  draft = { ...draft, changeKey: "second", toRecipients: [{ emailAddress: { address: "other@example.test" } }],
    body: { contentType: "text", content: "changed body" } };
  file = { ...file, contentBytes: btoa("changed") };
  const result = await snapshot.send();
  assert.equal(result.previous_id, refs.id(account.id, "message", "draft"));
  assert.equal(result.retainsSource, true);
  const [{ message }] = sent as { message: { body: { content: string }; toRecipients: unknown[]; bccRecipients: unknown[];
    attachments: { contentBytes: string }[] } }[];
  assert.deepEqual(message.toRecipients, [{ emailAddress: { address: "recipient@example.test", name: undefined } }]);
  assert.deepEqual(message.bccRecipients, [{ emailAddress: { address: "bcc@example.test", name: undefined } }]);
  assert.equal(message.body.content, "first body");
  assert.equal(message.attachments[0].contentBytes, originalFile.contentBytes);
  editDuringCapture = true;
  await assert.rejects(provider.draftSnapshot(ref), { code: "CONFLICT" });
  assert.equal(sent.length, 1);
});

test("Gmail sends reviewed MIME without consuming concurrent draft edits", async () => {
  const account = { id: crypto.randomUUID(), address: "sender@example.test", settings: accountSettings() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const raw = Buffer.from("From: sender@example.test\r\nTo: recipient@example.test\r\nBcc: bcc@example.test\r\n"
    + "Subject: Reviewed\r\nContent-Type: text/plain\r\n\r\nReviewed body").toString("base64url");
  let message = { id: "mail", threadId: "thread", raw };
  const sent: unknown[] = [];
  const provider = new Gmail({ account, refs }, "fixture");
  Object.defineProperty(provider, "api", { value: {
    messages: {
      get: async () => ({ data: { id: "mail", labelIds: ["DRAFT"], threadId: "thread" } }),
      send: async ({ requestBody }: { requestBody: unknown }) => {
        sent.push(requestBody);
        return { data: { id: "sent" } };
      },
    },
    drafts: {
      list: async () => ({ data: { drafts: [{ id: "draft", message: { id: "mail" } }] } }),
      get: async () => ({ data: { message } }),
    },
  } });
  const ref = refs.parse(refs.id(account.id, "message", "mail"), "message");
  const snapshot = await provider.draftSnapshot(ref);
  assert.deepEqual(snapshot.message.bcc?.map(item => item.address), ["bcc@example.test"]);
  message = { ...message, id: "newer", raw: Buffer.from("changed").toString("base64url") };
  await assert.rejects(provider.draftSnapshot(ref), { code: "STALE_REFERENCE" });
  const outcome = await snapshot.send();
  assert.equal(outcome.previous_id, refs.id(account.id, "message", "mail"));
  assert.equal(outcome.retainsSource, true);
  assert.equal(message.id, "newer");
  assert.deepEqual(sent, [{ raw, threadId: "thread" }]);
});

test("Outlook replies and forwards through the original message without creating drafts on retry", async () => {
  const account = { id: crypto.randomUUID(), address: "sender@example.test", settings: accountSettings() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const writes: { path: string; body: unknown }[] = [];
  const graph = {
    async data(method: string, path: string, _query?: unknown, body?: unknown) {
      assert.equal(method, "post");
      writes.push({ path, body });
      if (writes.length === 1) throw new MailcpError("RATE_LIMITED", "Try again.", 1);
    },
  };
  const provider = new Outlook({ account, refs, sendAllowlist: { recipients: ["example.test"] } }, graph as unknown as Graph);
  const ref = refs.parse(refs.id(account.id, "message", "original"), "message");
  const source = { id: refs.id(account.id, "message", "original"), account_id: account.id, folder_ids: [], subject: "Subject",
    from: { address: "recipient@example.test" }, to: [{ address: account.address }, { address: "other@example.test" }],
    cc: [{ address: "copy@example.test" }], is_draft: false };
  const draft = { body: { type: "text" as const, content: "Approved" }, bcc: [{ address: "hidden@example.test" }] };
  const reply = () => provider.write({ action: "message_reply", message: ref, mode: "send", replyAll: true, draft, source });
  await assert.rejects(reply(), { code: "RATE_LIMITED" });
  const delivered = await reply();
  assert.ok("accepted" in delivered && delivered.accepted);
  const forwarded = await provider.write({ action: "message_forward", message: ref, mode: "send", source,
    draft: { ...draft, to: [{ address: "forward@example.test" }] } });
  assert.ok("accepted" in forwarded && forwarded.accepted);
  assert.deepEqual(writes.map(write => write.path), ["/me/messages/original/reply", "/me/messages/original/reply", "/me/messages/original/forward"]);
  assert.deepEqual(writes[0].body, writes[1].body);
  const payload = writes[1].body as { comment: string; message: Record<string, { emailAddress: { address: string } }[]> };
  assert.equal(payload.comment, "Approved");
  assert.deepEqual(payload.message.toRecipients.map(item => item.emailAddress.address), ["recipient@example.test", "other@example.test"]);
  assert.deepEqual(payload.message.ccRecipients.map(item => item.emailAddress.address), ["copy@example.test"]);
  assert.deepEqual(payload.message.bccRecipients.map(item => item.emailAddress.address), ["hidden@example.test"]);
});

test("Outlook preserves unread and conversation restrictions in query results", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const graph = {
    async data(_method: string, path: string) {
      if (path === "/me/messages/source") return {};
      assert.equal(path, "/me/messages");
      return { value: [
        { id: "unread", conversationId: "thread", isRead: false },
        { id: "read", conversationId: "thread", isRead: true },
        { id: "other", conversationId: "other", isRead: false },
        { id: "unknown", conversationId: "thread" },
      ] };
    },
  };
  const provider = new Outlook({ account, refs }, graph as unknown as Graph);
  const unread = refs.parse(refs.id(account.id, "folder", "@unread"), "folder");
  const result = await provider.listMessages({ filter: { query: "fixture" }, folder: unread, limit: 5 });
  assert.deepEqual(result.items.map(item => item.id), [refs.id(account.id, "message", "unread"), refs.id(account.id, "message", "other")]);
  const thread = refs.parse(refs.id(account.id, "thread", "thread"), "thread");
  const threaded = await provider.listMessages({ filter: { is_read: false }, thread, limit: 5 });
  assert.deepEqual(threaded.items.map(item => item.id), [refs.id(account.id, "message", "unread")]);
  const related = refs.parse(refs.id(account.id, "message", "source"), "message");
  await assert.rejects(provider.listMessages({ filter: { relation: "thread" }, related, limit: 5 }), { code: "UNSUPPORTED_FILTER" });
});

test("Nodemailer and PostalMime preserve recipients, Unicode, bytes and AI provenance", async () => {
  const source = await mime({
    from: { name: "AI Assistant", address: "assistant@ai.invalid" }, to: [{ address: "receiver@example.test" }],
    subject: "邮件测试", body: { type: "text", content: "邮件正文" },
    attachments: [{ name: "bytes.bin", mimeType: "application/octet-stream", data: Uint8Array.of(0, 21, 245) }],
  }, { inserted: true });
  const mail = await parseMime(source);
  assert.equal(mail.subject, "邮件测试");
  assert.equal(mail.from?.address, "assistant@ai.invalid");
  assert.match(mail.text ?? "", /邮件正文/);
  assert.deepEqual([...new Uint8Array(mail.attachments[0].content as ArrayBuffer)], [0, 21, 245]);
  assert.match(source.toString(), /X-Email-MCP-Origin: ai/i);
});

test("HTML output drops remote loads and active content", () => {
  const source = '<p>Hello<script>alert(1)</script><img src="https://example.test/"><a href="javascript:bad()">link</a></p>';
  assert.equal(cleanHtml(source), "<p>Hello<a>link</a></p>");
  assert.equal(presentBody(undefined, source, "text").content, "Hellolink");
  const breaks = cut("A😀Z", 2);
  assert.equal(breaks.content, "A");
  assert.equal(cut("A😀Z", 2, breaks.offset).content, "😀");
});

test("provider continuations and mail connections enforce origins, public hosts and TLS ports", () => {
  assert.match(nextGraphLink("https://graph.microsoft.com/v1.0/me/messages?$skip=50"), /graph\.microsoft\.com/);
  assert.throws(() => nextGraphLink("https://graph.microsoft.com.example.net/v1.0/me/messages"), { code: "UPSTREAM_UNAVAILABLE" });
  assert.equal(mailHost("IMAP.GMAIL.COM"), "imap.gmail.com");
  assert.equal(mailHost("mail.example.net"), "mail.example.net");
  assert.throws(() => mailHost("mail.internal"), { code: "PERMISSION_DENIED" });
  assert.throws(() => mailHost("127.0.0.1"), { code: "PERMISSION_DENIED" });
  assert.throws(() => mailHost("localhost"), { code: "PERMISSION_DENIED" });
  const tls = { host: "IMAP.GMAIL.COM", security: "tls", port: 1993, user: "x" } as const;
  const starttls = { host: "smtp.gmail.com", security: "starttls", port: 2465, user: "x" } as const;
  assert.deepEqual(mailServer(tls), { ...tls, host: "imap.gmail.com" });
  assert.deepEqual(mailServer(starttls), starttls);
  for (const port of [0, 25, 1.5, 65536]) {
    assert.throws(() => mailServer({ ...starttls, port }), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(publicAddress("192.168.1.2"), false);
  assert.equal(publicAddress("::ffff:127.0.0.1"), false);
  assert.equal(publicAddress("1.1.1.1"), true);
});
