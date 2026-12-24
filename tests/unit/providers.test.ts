import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import { sendSmtp } from "../../src/providers/smtp.ts";
import { envelope, partEnvelope, smtpCopy, wireParts, withoutBcc } from "../../src/providers/mime-headers.ts";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { cleanHtml, draftBodyReview, editedDraft, mime, parseMime, presentBody, quoteMessage, reviewBody, approvalHtml, storedEditMime, attachMimeFiles } from "../../src/providers/mime.ts";
import { nextGraphLink } from "../../src/providers/graph.ts";
import type { Graph } from "../../src/providers/graph.ts";
import { accountSettings, type AccountRecord } from "../../src/domain/account.ts";
import { References } from "../../src/domain/references.ts";
import { ImapFlow, type ListResponse } from "imapflow";
import { imapFolderRoles, imapHierarchy, listImapFolders, relocatedImapFolders } from "../../src/providers/imap-folders.ts";
import { Outlook } from "../../src/providers/outlook.ts";
import { Gmail } from "../../src/providers/gmail.ts";
import { MailcpError } from "../../src/domain/errors.ts";
import { mailHost, mailServer, publicAddress } from "../../src/security/hosts.ts";
import { cut } from "../../src/domain/text.ts";

test("IMAP paths without a hierarchy delimiter keep the full mailbox name", () => {
  const path = "Work.Shared/Notes";
  assert.deepEqual(imapHierarchy(path, ""), { path, name: path, parentPath: "", parent: [], delimiter: "" });
  assert.equal(imapHierarchy(path, ".").name, "Shared/Notes");
  assert.equal(imapHierarchy(path, "/").name, "Notes");
});

test("IMAP subtree constraints follow the destination parents even with incomplete LIST results", () => {
  const box = (path: string, ...flags: string[]): ListResponse => ({
    ...imapHierarchy(path, "."), pathAsListed: path, flags: new Set(flags), listed: true, subscribed: false,
  });
  const source = box("Source");
  const relocate = (destination: ListResponse, ...children: ListResponse[]) =>
    relocatedImapFolders([source, ...children, destination], source, "Work", ".");
  for (const flag of ["\\Noselect", "\\NonExistent"]) {
    const middle = box("Source.Group", flag);
    const restricted = box("Work.Group", "\\Noselect", "\\NoInferiors");
    assert.doesNotThrow(() => relocate(restricted, middle));
    for (const children of [
      [middle, box("Source.Group.Leaf")],
      [box("Source.Group", flag, "\\HasChildren")],
      [box("Source.Group.Section.Leaf")],
    ]) {
      assert.throws(() => relocate(restricted, ...children), { code: "UNSUPPORTED_OPERATION" });
      assert.throws(() => relocate({ ...restricted, flags: new Set(), delimiter: "/" }, ...children), { code: "UNSUPPORTED_OPERATION" });
      assert.doesNotThrow(() => relocate(box("Work.Group", "\\Noselect"), ...children));
      assert.doesNotThrow(() => relocate(box("Work.Groups", "\\NoInferiors"), ...children));
    }
  }
});

test("IMAP maps conventional special folders and prefers server-declared roles", () => {
  const folder = (path: string, flags: string[] = []): ListResponse => {
    const parent = path.split("/");
    return { path, pathAsListed: path, name: parent.pop()!, delimiter: "/", parent, parentPath: parent.join("/"),
      flags: new Set(flags), listed: true, subscribed: true };
  };
  const conventional = ["INBOX", "Archive", "Drafts", "Junk", "Sent", "Trash"].map(path => folder(path));
  assert.deepEqual([...imapFolderRoles(conventional)], [
    ["INBOX", ["inbox"]], ["Archive", ["archive"]], ["Drafts", ["drafts"]], ["Junk", ["junk"]], ["Sent", ["sent"]], ["Trash", ["trash"]],
  ]);
  const declared = imapFolderRoles([...conventional, folder("Tree/Deleted", ["\\Sent", "\\trash"]), folder("Tree/Sent")]);
  assert.deepEqual(declared.get("Tree/Deleted"), ["sent", "trash"]);
  assert.equal(declared.has("Trash"), false);
  assert.equal(declared.has("Sent"), false);
  assert.equal(declared.has("Tree/Sent"), false);
  assert.equal(imapFolderRoles([folder("Trash"), folder("Deleted Items")]).size, 0);
  assert.equal(imapFolderRoles([folder("Trash", ["\\Noselect"])]).size, 0);
  const appendOnlyTrash = [...conventional, folder("Drop", ["\\Noselect", "\\trash"])];
  const selectableRoles = imapFolderRoles(appendOnlyTrash);
  assert.equal(selectableRoles.has("Trash"), false);
  assert.equal(selectableRoles.has("Drop"), false);
  const appendRoles = imapFolderRoles(appendOnlyTrash, { forAppend: true });
  assert.deepEqual(appendRoles.get("Drop"), ["trash"]);
  assert.equal(appendRoles.has("Trash"), false);
  const inferredRoles = imapFolderRoles([...conventional, folder("Deleted Items", ["\\Noselect"])], { forAppend: true });
  assert.deepEqual(inferredRoles.get("Trash"), ["trash"]);
  assert.equal(inferredRoles.has("Deleted Items"), false);
});

test("IMAP requests special-use roles and falls back only when permitted", async () => {
  const cases = [
    { name: "extended LIST works" },
    { name: "legacy", legacy: true },
    { name: "display fallback", refusal: "BAD Fixture rejected SPECIAL-USE" },
    { name: "strict rejection", refusal: "BAD Fixture rejected SPECIAL-USE", strict: true, error: { responseStatus: "BAD" } },
    { name: "transient NO", refusal: "NO [UNAVAILABLE] Fixture temporarily unavailable", error: { responseStatus: "NO", serverResponseCode: "UNAVAILABLE" } },
    { name: "coded BAD", refusal: "BAD [AUTHENTICATIONFAILED] Fixture authentication failed", error: { responseStatus: "BAD", serverResponseCode: "AUTHENTICATIONFAILED" } },
    { name: "throttled BAD", refusal: "BAD Request is throttled. Suggested Backoff Time: 1 milliseconds", error: { responseStatus: "BAD", code: "ETHROTTLE" } },
  ];
  for (const server of cases) {
    const advertisesSpecialUse = !server.legacy;
    const commands: string[] = [];
    const client = new ImapFlow({ host: "imap.example.test", port: 993, secure: true, logger: false, disableAutoIdle: true,
      transport: { connect(_options, onConnect) {
        const socket = new Duplex({ read() {}, write(chunk: Buffer, _encoding, callback) {
          const [tag, command, ...args] = chunk.toString().trim().split(" ");
          const request = [command, ...args].join(" ");
          commands.push(request);
          let reply: string;
          switch (command) {
            case "CAPABILITY": reply = `* CAPABILITY IMAP4rev1 NAMESPACE${advertisesSpecialUse ? " SPECIAL-USE" : ""}\r\n`; break;
            case "NAMESPACE": reply = '* NAMESPACE (("" "/")) NIL NIL\r\n'; break;
            case "LIST": {
              const extended = request.endsWith(" RETURN (SPECIAL-USE)");
              if (extended && server.refusal) {
                callback();
                socket.push(`* LIST (\\Sent) "/" "Partial"\r\n${tag} ${server.refusal}\r\n`);
                return;
              }
              const flags = extended ? "\\Sent \\Trash" : "";
              reply = `* LIST () "/" "INBOX"\r\n* LIST (${flags}) "/" "Project"\r\n* LIST () "/" "Trash"\r\n`;
              break;
            }
            default: callback(new Error(`Unexpected fixture command ${command}`)); return;
          }
          callback();
          socket.push(`${reply}${tag} OK Fixture complete\r\n`);
        } });
        queueMicrotask(() => {
          onConnect();
          socket.push("* PREAUTH Ready\r\n");
        });
        return Object.assign(socket, { setTimeout: () => socket });
      } },
    });
    try {
      await client.connect();
      const listed = server.strict ? listImapFolders(client) : listImapFolders(client, { allowPlainFallback: true });
      if (server.error) {
        await assert.rejects(listed, server.error, server.name);
      } else {
        const rows = await listed;
        assert.deepEqual(rows.map(row => row.path), ["INBOX", "Project", "Trash"]);
        const roles = imapFolderRoles(rows);
        if (advertisesSpecialUse && !server.refusal) {
          assert.deepEqual(roles.get("Project"), ["sent", "trash"]);
          assert.equal(roles.has("Trash"), false);
        } else {
          assert.equal(roles.has("Project"), false);
          assert.deepEqual(roles.get("Trash"), ["trash"]);
        }
      }
      const listing = commands.filter(command => command.startsWith("LIST "));
      const plain = 'LIST "" "*"';
      const expected = advertisesSpecialUse ? [`${plain} RETURN (SPECIAL-USE)`] : [plain];
      if (server.refusal && !server.error) expected.push(plain);
      assert.deepEqual(listing, expected, server.name);
    } finally { client.close(); }
  }
});

test("Gmail distinguishes empty files from missing or truncated attachment data", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const gmail = new Gmail({ account, refs }, "fixture");
  const message = refs.parse(refs.id(account.id, "message", "mail"), "message");
  const encoded = Buffer.from("文").toString("base64url");
  let body: { size?: number; attachmentId?: string; data?: string } = { size: 3, attachmentId: "file" };
  let binary: { size?: number; data?: string } = {};
  Object.defineProperty(gmail, "api", { value: { messages: {
    get: async () => ({ data: { id: "mail", payload: { filename: "document.txt", body } } }),
    attachments: { get: async () => ({ data: binary }) },
  } } });
  const [item] = await gmail.attachments(message);
  const file = () => gmail.attachment(message, refs.parse(item.id, "attachment"), 100);
  await assert.rejects(file(), { code: "UPSTREAM_UNAVAILABLE" });
  binary = { data: "YQ==" };
  await assert.rejects(file(), { code: "UPSTREAM_UNAVAILABLE" });
  binary = { data: encoded };
  assert.equal(Buffer.from((await file()).data).toString(), "文");
  body = { size: 3, data: "" };
  await assert.rejects(file(), { code: "UPSTREAM_UNAVAILABLE" });
  body = { size: 0 };
  assert.equal((await file()).data.byteLength, 0);
});

test("Gmail body reads use the latest labels and never treat a missing raw message as empty mail", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const gmail = new Gmail({ account, refs }, "fixture");
  const message = refs.parse(refs.id(account.id, "message", "mail"), "message");
  let raw: string | undefined = Buffer.from("Subject: Mail\r\n\r\nContent").toString("base64url");
  Object.defineProperty(gmail, "api", { value: { messages: {
    get: async ({ format }: { format: string }) => ({ data: format === "raw"
      ? { id: "mail", labelIds: ["private"], raw } : { id: "mail", labelIds: ["INBOX"] } }),
  } } });
  const result = await gmail.message(message, { format: "text" });
  assert.deepEqual(result.folder_ids, [refs.id(account.id, "folder", "private")]);
  raw = undefined;
  await assert.rejects(gmail.message(message, { format: "text" }), { code: "UPSTREAM_UNAVAILABLE" });
});

test("Gmail inserts into supported system labels and verifies the requested location", async () => {
  const account = { id: crypto.randomUUID(), address: "owner@example.test" } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const provider = new Gmail({ account, refs }, "fixture");
  const parseFolder = (label: string) => refs.parse(refs.id(account.id, "folder", label), "folder");
  const raw = Buffer.from("Subject: fixture\r\n\r\nMessage\r\n");
  let stored: string[] = [];
  let storedRaw: string | undefined;
  Object.defineProperty(provider, "api", { value: { messages: {
    insert: async ({ requestBody }: { requestBody: { raw: string; labelIds: string[] } }) => {
      storedRaw = requestBody.raw;
      stored = requestBody.labelIds;
      return { data: { id: "copy" } };
    },
    get: async ({ id }: { id: string }) => ({ data: { id, labelIds: stored } }),
  } } });
  for (const label of ["INBOX", "TRASH", "SPAM", "STARRED", "UNREAD", "SENT", "DRAFT", "@archive"]) {
    const folder = parseFolder(label);
    const moved = await provider.appendMessage(folder, { data: raw, is_read: false, is_starred: true });
    assert.equal(storedRaw, raw.toString("base64url"));
    const expected = label === "DRAFT" ? ["DRAFT"] : [...new Set([...(label === "@archive" ? [] : [label]), "UNREAD", "STARRED"])];
    assert.deepEqual(stored, expected);
    const copy = refs.parse(moved.id!, "message");
    assert.equal(await provider.verifyMoveCopy(copy, folder), true);
    stored = label === "INBOX" ? ["TRASH"] : ["INBOX"];
    assert.equal(await provider.verifyMoveCopy(copy, folder), false);
  }
  await assert.rejects(provider.appendMessage(parseFolder("@all"), { data: raw }), { code: "UNSUPPORTED_OPERATION" });
  for (const label of ["SPAM", "TRASH"]) {
    await provider.write({ action: "message_create", mode: "insert", destination: parseFolder(label),
      draft: { subject: "Fixture", body: { type: "text", content: "Fixture" } } });
    assert.deepEqual(stored, [label, "UNREAD"]);
  }
});

test("Gmail checks current labels and flags on initial, resumed and thread candidates", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const valid = ["INBOX", "UNREAD", "STARRED", "Label_42", "CATEGORY_PERSONAL"];
  const messages = [valid, ...valid.map(label => valid.filter(value => value !== label)),
    ...["SPAM", "TRASH", "DRAFT"].map(label => [...valid, label])].map((labelIds, index) => ({
      id: String(index), labelIds, threadId: "conversation",
    }));
  const ids = messages.map(item => item.id);
  const provider = new Gmail({ account, refs }, "fixture", async () => {
    const parts = messages.map((item, index) => [
      "--batch", "Content-Type: application/http", `Content-ID: <response-mailcp-${index}>`, "",
      "HTTP/1.1 200 OK", "Content-Type: application/json", "", JSON.stringify(item),
    ].join("\r\n"));
    return new Response([...parts, "--batch--"].join("\r\n"), { headers: { "Content-Type": "multipart/mixed; boundary=batch" } });
  });
  Object.defineProperty(provider, "api", { value: {
    messages: { list: async () => ({ data: { messages: ids.map(id => ({ id })), nextPageToken: "next" } }) },
    threads: { get: async () => ({ data: { messages: [...messages] } }) },
  } });
  const folder = (name: string) => refs.parse(refs.id(account.id, "folder", name), "folder");
  const tag = (name: string) => refs.parse(refs.id(account.id, "tag", name), "tag");
  const thread = refs.parse(refs.id(account.id, "thread", "conversation"), "thread");
  const query = { folder: folder("INBOX"), labels: [tag("Label_42")], categories: [tag("CATEGORY_PERSONAL")],
    filter: { is_read: false, is_starred: true, is_draft: false }, limit: 10 };
  for (const extra of [{}, { content: "test" }, { gmailCandidateIds: ids }, { thread }]) {
    const page = await provider.listMessages({ ...query, ...extra });
    assert.deepEqual(page.items.map(item => refs.parse(item.id, "message").parts[0]), ["0"]);
    if (!("thread" in extra || "gmailCandidateIds" in extra)) assert.equal(page.cursor, "next");
  }
  const archive = await provider.listMessages({ ...query, folder: folder("@archive"), thread });
  assert.deepEqual(archive.items.map(item => refs.parse(item.id, "message").parts[0]), ["1"]);
});

test("Gmail copy verification excludes Spam and Trash from other views", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const provider = new Gmail({ account, refs }, "fixture");
  const copyId = refs.id(account.id, "message", "copy");
  const copy = refs.parse(copyId, "message");
  const thread = refs.parse(refs.id(account.id, "thread", "thread"), "thread");
  let labelIds: string[] = [];
  Object.defineProperty(provider, "api", { value: {
    messages: { get: async () => ({ data: { id: "copy", labelIds } }) },
    threads: { get: async () => ({ data: { messages: [{ id: "copy", labelIds }] } }) },
  } });

  for (const hidden of ["SPAM", "TRASH"]) {
    for (const view of ["STARRED", "UNREAD", "INBOX", "Label_42"]) {
      labelIds = [view, hidden];
      const folder = refs.parse(refs.id(account.id, "folder", view), "folder");
      assert.equal(await provider.verifyMoveCopy(copy, folder), false, `${hidden} in ${view}`);
      assert.deepEqual((await provider.listMessages({ filter: {}, folder, thread, limit: 10 })).items, []);
    }
    const folder = refs.parse(refs.id(account.id, "folder", hidden), "folder");
    assert.equal(await provider.verifyMoveCopy(copy, folder), true);
    assert.deepEqual((await provider.listMessages({ filter: {}, folder, thread, limit: 10 })).items.map(item => item.id), [copyId]);
  }

  const archive = refs.parse(refs.id(account.id, "folder", "@archive"), "folder");
  for (const hidden of ["SPAM", "TRASH", "INBOX", "DRAFT"]) {
    labelIds = ["STARRED", hidden];
    assert.equal(await provider.verifyMoveCopy(copy, archive), false);
  }
  labelIds = ["STARRED"];
  assert.equal(await provider.verifyMoveCopy(copy, archive), true);
});

test("Gmail verifies source labels before moving or deleting a message into Trash", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const provider = new Gmail({ account, refs }, "fixture");
  const folder = (name: string) => refs.parse(refs.id(account.id, "folder", name), "folder");
  const message = refs.parse(refs.id(account.id, "message", "fixture"), "message");
  let labels = ["INBOX", "Label_current"];
  let calls = 0;
  Object.defineProperty(provider, "api", { value: { messages: {
    get: async () => ({ data: { id: "fixture", labelIds: labels } }),
    trash: async () => { calls++; labels = ["TRASH"]; },
  } } });
  for (const destination of ["trash", folder("TRASH")] as const) {
    await assert.rejects(provider.write({ action: "message_move", destination, message,
      sources: [folder("Label_current"), folder("Label_previous")] }), { code: "STALE_REFERENCE" });
    await assert.rejects(provider.write({ action: "message_move", destination, message,
      sources: [folder("@archive")] }), { code: "STALE_REFERENCE" });
  }
  const expectedFolders = (names: string[]) => names.map(name => refs.id(account.id, "folder", name));
  await assert.rejects(provider.write({ action: "message_delete", message,
    expectedFolderIds: expectedFolders(["INBOX", "Label_previous"]) }), { code: "STALE_REFERENCE" });
  assert.equal(calls, 0);
  await provider.write({ action: "message_move", destination: "trash", message, sources: [folder("Label_current")] });
  await provider.write({ action: "message_delete", message });
  assert.equal(calls, 1);
  labels = ["INBOX", "Label_current"];
  await provider.write({ action: "message_delete", message, expectedFolderIds: expectedFolders(labels) });
  assert.equal(calls, 2);
});

test("Gmail moves verify the source and leave spam messages visible in the requested destination", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const provider = new Gmail({ account, refs }, "fixture");
  const folder = (name: string) => refs.parse(refs.id(account.id, "folder", name), "folder");
  const message = refs.parse(refs.id(account.id, "message", "fixture"), "message");
  let labels = ["Label_current"];
  const changes: unknown[] = [];
  Object.defineProperty(provider, "api", { value: {
    labels: { list: async () => ({ data: { labels: ["Label_current", "Label_target"].map(id => ({ id, type: "user" })) } }) },
    messages: {
      get: async () => ({ data: { id: "fixture", labelIds: labels } }),
      modify: async ({ requestBody }: { requestBody: { addLabelIds: string[]; removeLabelIds: string[] } }) => {
        changes.push(requestBody);
        labels = [...new Set([...labels.filter(label => !requestBody.removeLabelIds.includes(label)), ...requestBody.addLabelIds])];
        return { data: { id: "fixture", labelIds: labels } };
      },
    },
  } });
  for (const destination of ["inbox", folder("INBOX")] as const) {
    await assert.rejects(provider.write({ action: "message_move", destination, message,
      sources: [folder("INBOX")] }), { code: "STALE_REFERENCE" });
  }
  labels = ["INBOX", "Label_current"];
  await assert.rejects(provider.write({ action: "message_move", destination: "inbox", message,
    sources: [folder("@archive"), folder("Label_current")] }), { code: "STALE_REFERENCE" });
  await assert.rejects(provider.write({ action: "message_move", destination: "inbox", message,
    sources: [folder("Label_current")], expectedFolderIds: [refs.id(account.id, "folder", "Label_current")] }), { code: "STALE_REFERENCE" });
  assert.deepEqual(changes, []);

  labels = ["Label_current"];
  await provider.write({ action: "message_move", destination: "inbox", message, sources: [folder("@archive")] });
  assert.deepEqual(changes, [{ addLabelIds: ["INBOX"], removeLabelIds: [] }]);
  for (const destination of ["archive", folder("@archive")] as const) {
    labels = ["INBOX", "Label_current", "Label_unrelated"];
    await provider.write({ action: "message_move", destination, message, sources: [folder("Label_current")] });
    assert.deepEqual(changes.at(-1), { addLabelIds: [], removeLabelIds: ["Label_current", "INBOX"] });
  }
  for (const target of ["Label_target", "INBOX", "SPAM"]) {
    labels = ["SPAM", "Label_current", "Label_unrelated"];
    await provider.write({ action: "message_move", destination: folder(target), message, sources: [folder("Label_current")] });
    assert.deepEqual(changes.at(-1), { addLabelIds: [target], removeLabelIds: target === "SPAM" ? ["Label_current"] : ["Label_current", "SPAM"] });
    assert.ok(await provider.verifyMoveCopy(message, folder(target)));
    assert.ok(labels.includes("Label_unrelated"));
  }
});

test("Outlook reads and changes ordinary folders independently of unrelated roles", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const root = "/me/mailFolders";
  const source = { id: "source", displayName: "Reports", parentFolderId: "root", totalItemCount: 0, childFolderCount: 1 };
  const child = { id: "child", displayName: "Subfolder", parentFolderId: "source", totalItemCount: 1, childFolderCount: 0 };
  const copied = { ...source, id: "copied" };
  const writes: string[] = [];
  const reads: string[] = [];
  let trashAvailable = false;
  const graph = {
    async data(method: string, path: string, query?: { includeHiddenFolders?: string }, body?: unknown) {
      if (method === "post") {
        const { destinationId } = body as { destinationId: string };
        writes.push(`${path} to ${destinationId}`);
        if (path === "/me/messages/trashed/move") return { id: "restored" };
        assert.equal(path, root + "/source/copy");
        return { ...copied, parentFolderId: destinationId };
      }
      if (method === "delete") { writes.push(path); return; }
      reads.push(path);
      if (path.endsWith("/childFolders")) {
        assert.equal(query?.includeHiddenFolders, "true");
        return { value: path === root + "/source/childFolders" ? [child] : [] };
      }
      if (path === root + "/source") return source;
      if (path === root + "/msgfolderroot") return { id: "root" };
      if (path === "/me/messages/trashed") return { parentFolderId: "trash-folder" };
      if (path === root + "/trash-folder" || path === root + "/drafts-folder") return { parentFolderId: "root" };
      if (path === root + "/deleteditems" && trashAvailable) return { id: "trash-folder" };
      if (path === root + "/deleteditems" || path === root + "/junkemail") {
        throw new MailcpError("UPSTREAM_UNAVAILABLE", "Fixture role lookup failed.");
      }
      return { id: "system:" + path };
    },
  };
  const provider = new Outlook({ account, refs }, graph as unknown as Graph);
  const folderRef = (id: string) => refs.parse(refs.id(account.id, "folder", id), "folder");
  const folder = folderRef(source.id);
  const details = await provider.folder(folder);
  assert.equal(details.name, "Reports");
  assert.equal(details.parent_id, null);
  assert.ok(reads.includes(root + "/deleteditems"));
  assert.equal(reads[0], root + "/source");
  await assert.rejects(provider.folderIdsForRoles(["trash"]), { code: "UPSTREAM_UNAVAILABLE" });
  reads.length = 0;
  const copy = await provider.write({ action: "folder_copy", folder });
  assert.ok("id" in copy);
  assert.equal(copy.id, refs.id(account.id, "folder", copied.id));
  await assert.rejects(provider.write({ action: "folder_delete", folder, recursive: true }), { code: "CONFLICT" });
  assert.deepEqual(writes, [root + "/source/copy to root"]);
  child.totalItemCount = 0;
  await assert.rejects(provider.write({ action: "folder_delete", folder, recursive: false }), { code: "UNSUPPORTED_OPERATION" });
  await provider.write({ action: "folder_delete", folder, recursive: true });
  assert.deepEqual(writes, [root + "/source/copy to root", root + "/source"]);
  for (const id of ["trash-folder", "drafts-folder"]) {
    const outcome = await provider.write({ action: "folder_copy", folder, parent: folderRef(id) });
    assert.equal(outcome.id, refs.id(account.id, "folder", copied.id));
    assert.equal(writes.at(-1), `${root}/source/copy to ${id}`);
  }
  assert.ok(!reads.includes(root + "/deleteditems") && !reads.includes(root + "/junkemail"));

  trashAvailable = true;
  reads.length = 0;
  const message = refs.parse(refs.id(account.id, "message", "trashed"), "message");
  const restored = await provider.write({ action: "trash_restore", message, destination: folder });
  assert.equal(restored.id, refs.id(account.id, "message", "restored"));
  assert.deepEqual(reads, ["/me/messages/trashed", root + "/deleteditems"]);
  assert.equal(writes.at(-1), "/me/messages/trashed/move to source");
});

test("Outlook folder copy resolves only the ID identified by the copy response", async () => {
  const account = { id: crypto.randomUUID() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const source = { id: "source", displayName: "Receipts", childFolderCount: 0, totalItemCount: 1 };
  const unrelated = { ...source, id: "other-copy", parentFolderId: "root" };
  let outcome: "uncertain" | "accepted" | "identified" = "uncertain";
  let posts = 0;
  let destinationReads = 0;
  const graph = {
    async data(method: string, path: string) {
      if (method === "post") {
        assert.equal(path, "/me/mailFolders/source/copy");
        posts++;
        if (outcome === "uncertain") throw new MailcpError("UNKNOWN_OUTCOME", "The copy request could not be confirmed.");
        return outcome === "accepted" ? undefined : { ...unrelated, id: "receipt-copy" };
      }
      if (path === "/me/mailFolders/msgfolderroot") return { id: "root" };
      if (path === "/me/mailFolders/source") return source;
      assert.equal(path, "/me/mailFolders/root/childFolders");
      destinationReads++;
      return { value: posts ? [unrelated] : [] };
    },
  };
  const provider = new Outlook({ account, refs }, graph as unknown as Graph);
  const id = (name: string) => refs.id(account.id, "folder", name);
  const request = { action: "folder_copy" as const, folder: refs.parse(id(source.id), "folder") };
  await assert.rejects(provider.write(request), { code: "UNKNOWN_OUTCOME" });
  assert.equal(posts, 1);
  outcome = "accepted";
  assert.deepEqual(await provider.write(request), {
    id: undefined, previous_id: id(source.id), resulting_ref: "unresolved", accepted: true,
  });
  outcome = "identified";
  assert.equal((await provider.write(request)).id, id("receipt-copy"));
  assert.equal(destinationReads, 0);
});

test("Outlook sends a captured draft even if its original changes after capture", async () => {
  const account = { id: crypto.randomUUID(), address: "sender@example.test", settings: accountSettings() } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const path = "/me/messages/draft";
  const recipient = { emailAddress: { address: "recipient@example.test" } };
  const originalFile = { id: "file", name: "example.txt", size: 5, contentType: "text/plain", contentBytes: btoa("first") };
  let file = originalFile;
  let draft = { id: "draft", isDraft: true, changeKey: "first", subject: "Example", toRecipients: [recipient],
    from: { emailAddress: { address: "unapproved@example.test" } },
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
  const overrides = { from: { address: account.address, name: "Ops" }, subject: "New",
    body: { type: "text" as const, content: "Replacement" }, to: [{ address: "new@example.test" }], bcc: [] };
  await assert.rejects(provider.draftSnapshot(ref), { code: "PERMISSION_DENIED" });
  const changed = await provider.draftSnapshot(ref, undefined, overrides);
  assert.equal(changed.message.body?.content, "Replacement");
  await changed.send();
  const outgoing = (sent.pop() as { message: Record<string, unknown> }).message;
  assert.deepEqual(outgoing.from, { emailAddress: overrides.from });
  assert.deepEqual(outgoing.toRecipients, [{ emailAddress: { ...overrides.to[0], name: undefined } }]);
  assert.deepEqual(outgoing.bccRecipients, []);
  assert.deepEqual(outgoing.body, { contentType: "text", content: "Replacement" });
  assert.equal(outgoing.subject, "New");
  draft.from.emailAddress.address = account.address;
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

test("SMTP checks dispatch permission after DNS and closes the transport on cancellation", async t => {
  const calls: string[] = [];
  t.mock.method(dns, "resolve4", async () => { calls.push("dns"); return ["93.184.216.34"]; });
  t.mock.method(dns, "resolve6", async () => []);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async () => { calls.push("sent"); return { accepted: ["recipient@example.test"], rejected: [] }; },
    close: () => calls.push("closed"),
  }));
  await assert.rejects(sendSmtp({ host: "smtp.example.org", port: 465, user: "sender@example.org", security: "tls" },
    { kind: "imap", auth_type: "password", imap: "fixture", smtp_auth_type: "password", smtp: "fixture", smtpVersion: 1 },
    { to: [{ address: "recipient@example.test" }] },
    { beforeSend: async () => { calls.push("checked"); throw new MailcpError("CONFLICT", "Cancelled"); } }), { code: "CONFLICT" });
  assert.deepEqual(calls, ["dns", "checked", "closed"]);
});

test("SMTP and the Sent copy share message identity, date and MIME parts while Bcc stays off the wire", async t => {
  t.mock.method(dns, "resolve4", async () => ["93.184.216.34"]);
  t.mock.method(dns, "resolve6", async () => []);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let wire!: Buffer;
  const transport = t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail(options: ConstructorParameters<typeof MailComposer>[0]) {
      const message = new MailComposer(options).compile();
      assert.deepEqual(message.getEnvelope().to, ["to@example.test", "cc@example.test", "secret@example.test"]);
      wire = await message.build();
      return { accepted: ["to@example.test", "secret@example.test"], rejected: ["cc@example.test"], messageId: message.messageId() };
    },
    close() {},
  }));
  const draft = { from: { address: "sender@example.org" }, to: [{ address: "to@example.test" }],
    cc: [{ address: "cc@example.test" }], bcc: [{ address: "secret@example.test" }],
    subject: "测试", body: { type: "text" as const, content: "Body" },
    attachments: [{ name: "file.bin", mimeType: "application/octet-stream", data: Uint8Array.of(0, 4, 255) }] };
  const thread = { inReplyTo: "<parent@example.test>", references: ["<root@example.test>", "<parent@example.test>"] };
  const { warnings, sent } = await sendSmtp({ host: "smtp.example.org", port: 465, user: draft.from.address, security: "tls" },
    { kind: "imap", auth_type: "password", imap: "fixture", smtp_auth_type: "password", smtp: "fixture", smtpVersion: 1 }, draft, thread);
  transport.mock.restore();
  assert.equal(warnings?.[0].code, "PARTIAL_FAILURE");
  const copy = await mime(draft, { ...thread, sent });
  assert.doesNotMatch(wire.toString(), /secret@example.test|^Bcc:/im);
  assert.match(copy.toString(), /^Bcc: secret@example.test/im);
  const headers = async (raw: Buffer) => Object.fromEntries((await parseMime(raw)).headers.map(({ key, value }) => [key, value]));
  assert.deepEqual(await headers(copy), { ...await headers(wire), bcc: "secret@example.test" });
  const body = (raw: Buffer) => raw.subarray(raw.indexOf("\r\n\r\n") + 4);
  assert.deepEqual(body(copy), body(wire));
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
  await assert.rejects(snapshot.send(async () => { throw new MailcpError("PERMISSION_DENIED", "Revoked"); }),
    { code: "PERMISSION_DENIED" });
  assert.equal(sent.length, 0);
  const outcome = await snapshot.send();
  assert.equal(outcome.previous_id, refs.id(account.id, "message", "mail"));
  assert.equal(outcome.retainsSource, true);
  assert.equal(message.id, "newer");
  assert.deepEqual(sent, [{ raw, threadId: "thread" }]);
});

test("Gmail rechecks the final draft sender and recipients after send-time overrides", async () => {
  const account = { id: crypto.randomUUID(), address: "owner@example.test", settings: accountSettings({ aliases: ["alias@example.test"] }) } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const ref = refs.parse(refs.id(account.id, "message", "draft"), "message");
  const provider = new Gmail({ account, refs }, "fixture");
  let raw = "";
  const sent: string[] = [];
  Object.defineProperty(provider, "api", { value: {
    messages: {
      get: async () => ({ data: { id: "draft", labelIds: ["DRAFT"] } }),
      send: async ({ requestBody }: { requestBody: { raw: string } }) => {
        sent.push(requestBody.raw);
        return { data: { id: "sent" } };
      },
    },
    drafts: {
      list: async () => ({ data: { drafts: [{ id: "d", message: { id: "draft" } }] } }),
      get: async () => ({ data: { message: { id: "draft", raw } } }),
    },
  } });
  for (const from of ["outsider@example.test", "owner@example.test, outsider@example.test", "owner@example.test\r\nFrom: outsider@example.test"]) {
    raw = Buffer.from(`From: ${from}\r\nTo: old@example.test\r\n\r\nOld`).toString("base64url");
    await assert.rejects(provider.write({ action: "message_send", message: ref }), { code: "PERMISSION_DENIED" });
  }
  const withSender = (sender: string) => Buffer.from(`From: owner@example.test\r\nSender: ${sender}\r\nTo: old@example.test\r\n\r\nOld`).toString("base64url");
  raw = withSender("Team <alias@example.test>");
  await provider.draftSnapshot(ref);
  raw = withSender("other@example.test");
  await assert.rejects(provider.write({ action: "message_send", message: ref }), { code: "PERMISSION_DENIED" });
  raw = Buffer.from("From: owner@example.test, second@example.test\r\nSender: other@example.test\r\nTo: old@example.test\r\n\r\nOld").toString("base64url");
  const content = { from: { address: "alias@example.test", name: "Team" }, to: [], cc: [{ address: "new@example.test" }],
    bcc: [{ address: "private@example.test" }], subject: "Updated", body: { type: "text" as const, content: "New" } };
  await assert.rejects(provider.draftSnapshot(ref, undefined, { ...content, to: [], cc: [], bcc: [] }), { code: "INVALID_ARGUMENT" });
  const snapshot = await provider.draftSnapshot(ref, undefined, content);
  assert.deepEqual(snapshot.message.from, content.from);
  assert.equal(sent.length, 0);
  await snapshot.send();
  const outgoing = await parseMime(Buffer.from(sent[0], "base64url"));
  assert.deepEqual(outgoing.from, content.from);
  assert.equal(outgoing.sender, undefined);
  assert.equal(outgoing.to?.length ?? 0, 0);
  assert.equal(outgoing.cc?.[0].address, "new@example.test");
  assert.equal(outgoing.bcc?.[0].address, "private@example.test");
  assert.equal(outgoing.text?.trim(), "New");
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

test("recursive Outlook folder listing retains siblings after a queued subtree becomes unavailable", async () => {
  const account = { id: "outlook" } as AccountRecord;
  const refs = new References(Buffer.alloc(32, 6).toString("base64url"));
  const parent = refs.parse(refs.id(account.id, "folder", "gone"), "folder");
  let failure = new MailcpError("NOT_FOUND", "This folder was removed.");
  const provider = new Outlook({ account, refs }, {
    async data(_method: string, path: string) {
      if (path === "/me/mailFolders") return { value: ["gone", "denied", "ok"].map(id => ({ id, displayName: id, childFolderCount: 1 })) };
      if (path.includes("/mailFolders/gone/childFolders")) throw failure;
      if (path === "/me/mailFolders/denied/childFolders") throw new MailcpError("PERMISSION_DENIED", "No access.");
      if (path === "/me/mailFolders/ok/childFolders") return { value: [{ id: "nested", displayName: "Nested" }] };
      return { id: path.split("/").at(-1) };
    },
  } as unknown as Graph);
  const list = (cursor?: string) => provider.listFolders({ recursive: true, limit: 10, cursor });
  const root = await list();
  assert.ok(root.cursor);
  const gone = await list(root.cursor);
  assert.deepEqual(gone.items, []);
  assert.equal(gone.warnings?.[0].code, "NOT_FOUND");
  assert.ok(gone.cursor);
  const denied = await list(gone.cursor);
  assert.equal(denied.warnings?.[0].code, "PERMISSION_DENIED");
  assert.ok(denied.cursor);
  const next = await list(denied.cursor);
  assert.deepEqual(next.items.map(item => item.name), ["Nested"]);
  assert.equal(next.cursor, undefined);
  await assert.rejects(provider.listFolders({ parent, recursive: true, limit: 10 }), { code: "NOT_FOUND" });
  const cursor = JSON.stringify(["https://graph.microsoft.com/v1.0/users/owner/mailFolders/gone/childFolders?$skip=10"]);
  await assert.rejects(provider.listFolders({ parent, recursive: true, limit: 10, cursor }), { code: "NOT_FOUND" });
  for (const code of ["REAUTH_REQUIRED", "RATE_LIMITED", "UPSTREAM_UNAVAILABLE"] as const) {
    failure = new MailcpError(code, "Mailbox failure.");
    await assert.rejects(list(root.cursor), { code });
  }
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
  await assert.rejects(provider.listMessages({ filter: {}, thread, content: "Project", limit: 5 }), { code: "UNSUPPORTED_FILTER" });
  const related = refs.parse(refs.id(account.id, "message", "source"), "message");
  await assert.rejects(provider.listMessages({ filter: { relation: "thread" }, related, limit: 5 }), { code: "UNSUPPORTED_FILTER" });
});

test("editing metadata preserves both alternatives while replacing the body discards both old versions", async () => {
  const original = await parseMime(Buffer.from([
    "MIME-Version: 1.0", 'Content-Type: multipart/alternative; boundary="separate"', "",
    "--separate", "Content-Type: text/plain; charset=utf-8", "", "Plain version only",
    "--separate", "Content-Type: text/html; charset=utf-8", "", "<p>HTML version only</p>", "--separate--", "",
  ].join("\r\n")));
  const current = { id: "msg", account_id: "account", folder_ids: [], subject: "Original", is_draft: false, to: [], cc: [] };
  const changed = await parseMime(await mime(editedDraft(current, original, { subject: "Revised" })));
  assert.equal(changed.subject, "Revised");
  assert.equal(changed.text?.trim(), "Plain version only");
  assert.equal(changed.html?.trim(), "<p>HTML version only</p>");
  for (const type of ["text", "html"] as const) {
    const next = await parseMime(await mime(editedDraft(current, original, { body: { type, content: "Replacement" } })));
    assert.equal(next[type]?.trim(), "Replacement");
    assert.equal(next[type === "text" ? "html" : "text"], undefined);
  }
});

test("body display prefers visible content without merging independent alternatives", () => {
  const html = "<p>Rich &amp; visible</p><script>hidden</script>";
  for (const text of ["", " \t\r\n", "\u200b", " \u200f\u2060 "]) {
    assert.deepEqual(presentBody(text, html, "text"), { type: "text", content: "Rich & visible" });
  }
  for (const blank of ["", " \n", "<p>&nbsp;<br></p>", "<p>&rlm;&#x2060;</p>", "<script>hidden</script>"]) {
    assert.deepEqual(presentBody("Plain <text>", blank, "html"), { type: "text", content: "Plain <text>" });
  }
  assert.deepEqual(presentBody("Plain", html, "text"), { type: "text", content: "Plain" });
  const visible = "👩‍💻 \u200fTicket eXb32";
  assert.equal(presentBody(visible, html, "text").content, visible);
  assert.equal(presentBody("", "<h2>" + visible + "</h2>", "text").content, visible);
  assert.deepEqual(presentBody("Plain", html, "html"), { type: "html", content: "<p>Rich &amp; visible</p>" });
  assert.deepEqual(presentBody("", "", "text"), { type: "text", content: "" });
  assert.deepEqual(presentBody("", "", "html"), { type: "html", content: "" });
});

test("empty structural markup cannot supply body text or approval markers", () => {
  for (const content of ["<blockquote><br></blockquote>", "<ul><li> </li></ul>", "<ol><li>&nbsp;</li></ol>",
    "<table><tr><th></th><td>&nbsp;</td></tr><tr><td><br></td><td>&#8203;</td></tr></table>",
    "<blockquote><ol><li><s>&#8203;</s></li></ol></blockquote>", "<ol><li><script>hidden</script></li></ol>"]) {
    assert.deepEqual(presentBody("Plain text", content, "html"), { type: "text", content: "Plain text" });
    assert.equal(presentBody(undefined, content, "text").content, "");
    assert.equal(reviewBody({ type: "html", content }), "");
  }
  for (const value of ["&gt;", "*", "1.", "A", "<img alt='Photo' src='cid:photo'>"]) {
    const content = "<blockquote>" + value + "</blockquote>";
    assert.equal(presentBody("Other", content, "html").type, "html");
    assert.ok(reviewBody({ type: "html", content }).length);
  }
});

test("metadata edits retain an empty text or HTML part without a calendar", async () => {
  const current = { subject: "Message", to: [], cc: [] };
  for (const [text, html] of [["Plain", ""], ["", "<p>Rich</p>"], ["", ""]]) {
    let message = await parseMime(Buffer.from([
      "MIME-Version: 1.0", "Content-Type: multipart/alternative; boundary=a", "",
      "--a", "Content-Type: text/plain", "", text,
      "--a", "Content-Type: text/html", "", html, "--a--", "",
    ].join("\r\n")));
    for (const subject of ["First", "Second"]) {
      const bytes = await mime(editedDraft(current, message, { subject }));
      assert.match(bytes.toString(), /Content-Type: multipart\/alternative/i);
      message = await parseMime(bytes);
      assert.equal(message.text?.trim(), text);
      assert.equal(message.html?.trim(), html);
    }
  }
  const onlyFile = await parseMime(Buffer.from([
    "MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=m", "",
    "--m", "Content-Type: text/plain", "", "Visible",
    "--m", "Content-Type: text/html", "Content-Disposition: attachment; filename=blank.html", "", "", "--m--", "",
  ].join("\r\n")));
  assert.equal(onlyFile.html, undefined);
  assert.equal(onlyFile.attachments[0].filename, "blank.html");
});

test("repeated edits keep calendar alternatives separate from .ics files and inline images", async () => {
  const current = { subject: "Meeting", to: [], cc: [] };
  const original = await parseMime(Buffer.from([
    "MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=outer", "",
    "--outer", "Content-Type: multipart/alternative; boundary=inner", "",
    "--inner", "Content-Type: text/plain", "", "Plain",
    "--inner", "Content-Type: multipart/related; boundary=related", "",
    "--related", "Content-Type: text/html", "", '<p>HTML<img src="cid:pic@example.test"></p>',
    "--related", "Content-Type: image/png", "Content-ID: <pic@example.test>", "Content-Transfer-Encoding: base64",
    "Content-Disposition: inline; filename=pic.png", "", "ABX1", "--related--",
    "--inner", 'Content-Type: text/calendar; name=reply.ics; method="reply"; charset=utf-8', "",
    "BEGIN:VCALENDAR", "METHOD:REPLY", "SUMMARY:例会", "END:VCALENDAR", "--inner--",
    "--outer", "Content-Type: text/calendar; method=PUBLISH; name=event.ics", "",
    "BEGIN:VCALENDAR", "METHOD:PUBLISH", "END:VCALENDAR",
    "--outer", "Content-Type: application/ics; method=CANCEL", "Content-Disposition: attachment; filename=file.ics", "",
    "BEGIN:VCALENDAR", "METHOD:CANCEL", "END:VCALENDAR", "--outer--", "",
  ].join("\r\n")));
  let parsed = original;
  for (const subject of ["First edit", "Second edit"]) {
    const bytes = await mime(editedDraft(current, parsed, { subject }));
    parsed = await parseMime(bytes);
    assert.equal(parsed.subject, subject);
    assert.equal(parsed.text?.trim(), "Plain");
    assert.match(parsed.html!, /<p>HTML<img src="cid:pic@example.test"/);
    assert.equal(parsed.attachments.length, 4);
    assert.deepEqual([...parsed.calendarAlternatives ?? []].map(file => file.filename), ["reply.ics"]);
    for (const [name, method, disposition] of [["reply.ics", "REPLY", "inline"], ["event.ics", "PUBLISH", "attachment"],
      ["file.ics", "CANCEL", "attachment"]]) {
      const part = parsed.attachments.find(file => file.filename === name)!;
      assert.equal(part.method, method);
      assert.equal(part.disposition, disposition);
      const before = original.attachments.find(file => file.filename === name)!;
      assert.deepEqual(part.content, before.content);
    }
    const image = parsed.attachments.find(file => file.filename === "pic.png")!;
    assert.equal(image.contentId, "<pic@example.test>");
    assert.equal(image.related, true);
    assert.deepEqual([...new Uint8Array(image.content as ArrayBuffer)], [0, 21, 245]);
  }
  const changed = await parseMime(await mime(editedDraft(current, parsed, { body: { type: "text", content: "New" } })));
  assert.equal(changed.text?.trim(), "New");
  assert.equal(changed.html, undefined);
  assert.equal(changed.attachments.length, 4);
  assert.equal(changed.calendarAlternatives?.size, 1);
  const cleared = await parseMime(await mime(editedDraft(current, parsed, { attachments: [] })));
  assert.equal(cleared.attachments.length, 1);
  assert.equal(cleared.calendarAlternatives?.size, 1);
  assert.equal(cleared.text?.trim(), "Plain");
  assert.doesNotMatch(cleared.html!, /cid:/);
});

test("MIME delimiter padding is limited to spaces and tabs after a complete marker", () => {
  for (const nl of ["\r\n", "\n"]) {
    const message = (...lines: string[]) => Buffer.from(["Content-Type: multipart/mixed; boundary=b", "", ...lines].join(nl));
    const payload = ["Content-Type: application/octet-stream", "", "text", " --b", "x--b", "--bX", "--b--X",
      "--b---", "--b \t--", "--b\tX", "--b--\tX", "--b\rX", "--b\v", "--b--\f", "end"];
    const expected = Buffer.from(payload.join(nl));
    for (const close of ["--b--", "--b-- \t", "--b-- \t" + nl + "epilogue"]) {
      assert.deepEqual(wireParts(message("preamble", "--b \t", ...payload, close), "b", 1), [expected]);
    }
    for (const bad of ["--b--suffix", "--b --", "--b--\r", "--b--\v", "--b--\t x"]) {
      assert.equal(wireParts(message("--b", ...payload, bad), "b", 1), undefined);
    }
    assert.equal(wireParts(message("--b", ...payload, "--b--"), "b", 2), undefined);
    assert.equal(wireParts(message("--b \t", ...payload, "--b--"), "b ", 1), undefined);
  }
});

test("attachment edits preserve headerless mixed children without accepting headerless messages", async () => {
  const current = { subject: "Outer" } as Parameters<typeof storedEditMime>[0];
  const extra = { name: "new.bin", mimeType: "application/octet-stream", data: Buffer.from([0, 255, 10, 13]) };
  for (const nl of ["\r\n", "\n"]) {
    const invalid = Buffer.from(nl + "Subject: body" + nl + nl + "text");
    assert.throws(() => envelope(invalid), { code: "INVALID_ARGUMENT" });
    await assert.rejects(attachMimeFiles(invalid, [extra]), { code: "INVALID_ARGUMENT" });
    for (const pad of ["", " \t"]) for (const old of [false, true]) {
      const marker = "--b" + pad;
      for (const text of [undefined, "", "text", "Subject: body" + nl + nl + "next", nl + "  spaced\t" + nl]) {
        const part = text === undefined ? "" : nl + text;
        const raw = Buffer.from(["Subject: Outer", "X-Mail: keep", "Content-Type: multipart/mixed; boundary=b", "",
          marker, part, ...(old ? [marker, "Content-Disposition: attachment; filename=old.bin", "", "old"] : []),
          "--b--" + pad, ""].join(nl));
        const original = await parseMime(raw);
        assert.equal(original.attachments.length, Number(old));
        for (const attachments of [[], [extra]]) {
          const result = await storedEditMime(current, original, { attachments }, "draft");
          const parsed = await parseMime(result);
          assert.equal(parsed.subject, "Outer");
          assert.ok(result.includes("X-Mail: keep"));
          assert.equal(parsed.attachments.length, attachments.length);
          if (!attachments.length) {
            // PostalMime can add a final LF to its top-level text view.
            // The bytes after the actual header separator must stay exact.
            assert.deepEqual(envelope(result).body, Buffer.from(text ?? ""));
            assert.ok(result.includes("Content-Type: text/plain"));
          } else {
            assert.equal(parsed.text, original.text);
            const boundary = /boundary="([^"]+)"/.exec(result.toString("latin1"))![1];
            assert.deepEqual(wireParts(result, boundary, 2)?.[0], Buffer.from(part));
            assert.equal(parsed.attachments[0].filename, extra.name);
            assert.deepEqual(Buffer.from(parsed.attachments[0].content as ArrayBuffer), extra.data);
          }
        }
      }
    }
  }
});

test("a MIME child may end after the headers, including a zero-byte binary attachment", async () => {
  const current = { subject: "Outer" } as Parameters<typeof storedEditMime>[0];
  const extra = { name: "new.bin", mimeType: "application/octet-stream", data: Buffer.from([42]) };
  for (const nl of ["\r\n", "\n"]) {
    const note = "Content-Type: text/plain;" + nl + " charset=UTF-8";
    const file = ["Content-Type: application/octet-stream", "Content-Disposition: attachment; filename=zero.bin",
      "Content-Transfer-Encoding: binary"].join(nl);
    for (const value of [note, note + nl, file, file + nl]) {
      assert.throws(() => envelope(Buffer.from(value)), { code: "INVALID_ARGUMENT" });
      assert.equal(partEnvelope(Buffer.from(value)).body.length, 0);
    }
    assert.throws(() => partEnvelope(Buffer.from("malformed header")), { code: "INVALID_ARGUMENT" });
    for (const suffix of ["", nl, nl + nl]) for (const fileSuffix of ["", nl, nl + nl]) {
      const raw = Buffer.from(["Subject: Outer", "Content-Type: multipart/mixed; boundary=b", "", "--b \t",
        note + suffix, "--b", file + fileSuffix, "--b--\t"].join(nl));
      const original = await parseMime(raw);
      const cleared = await storedEditMime(current, original, { attachments: [] }, "draft");
      assert.ok(cleared.includes(note));
      assert.equal(envelope(cleared).body.length, 0);
      assert.equal((await parseMime(cleared)).attachments.length, 0);
      const replacement = await storedEditMime(current, original, { attachments: [extra] }, "draft");
      const boundary = /boundary="([^"]+)"/.exec(replacement.toString("latin1"))![1];
      assert.deepEqual(wireParts(replacement, boundary, 2)?.[0], Buffer.from(note + suffix));
      assert.equal((await parseMime(replacement)).attachments[0].filename, extra.name);
      const changed = await storedEditMime(current, original, { body: { type: "text", content: "Changed" } }, "draft");
      for (const mail of [original, await parseMime(changed), await parseMime(await attachMimeFiles(raw, [extra]))]) {
        assert.equal(mail.attachments[0].filename, "zero.bin");
        assert.equal(Buffer.from(mail.attachments[0].content as ArrayBuffer).length, 0);
      }
    }
  }
});

test("binary MIME leaves keep their wire body at the root and inside padded multiparts", async () => {
  const current = { subject: "Old" } as Parameters<typeof storedEditMime>[0];
  const files = [{ name: "extra.txt", mimeType: "text/plain", data: Buffer.from("added") }];
  for (const nl of ["\r\n", "\n"]) for (const depth of [0, 1, 2]) {
    const headers = ["Content-Type: application/octet-stream", "Content-Disposition: attachment; filename=old.bin",
      "Content-Description: preserved", "Content-Transfer-Encoding: binary", "", ""].join(nl);
    for (const pad of depth ? ["", " ", "\t", " \t  "] : [""]) for (const tail of ["", "\r", "\r\r", "\r\n", "\n", "\n\r", "\0"]) {
      const bytes = Buffer.concat([Buffer.from([0, 255, 10, 13, 10, 129, 10, 65]), Buffer.from(tail)]);
      const part = Buffer.concat([Buffer.from(headers), bytes]);
      let raw = part;
      for (let level = 0; level < depth; level++) {
        const boundary = "part-" + level;
        const open = "--" + boundary + pad;
        raw = Buffer.concat([Buffer.from(["Content-Type: multipart/mixed; boundary=" + boundary, "",
          open, "Content-Type: text/plain", "", "Old", open, ""].join(nl)), raw,
        Buffer.from(nl + "--" + boundary + "--" + pad + nl)]);
      }
      raw = Buffer.concat([Buffer.from(["Subject: Old", "From: sender@example.test", ""].join(nl)), raw]);
      const original = await parseMime(raw);
      const edited = await storedEditMime(current, original, { body: { type: "text", content: "New" } }, "draft");
      const appended = await attachMimeFiles(raw, files);
      const label = JSON.stringify({ nl, depth, pad, tail });
      assert.equal(edited.toString("latin1").split("From: sender@example.test").length, 2, label);
      for (const [wire, parsed] of [[raw, original], [edited, await parseMime(edited)], [appended, await parseMime(appended)]] as const) {
        assert.ok(wire.includes(part), label);
        assert.deepEqual(Buffer.from(parsed.attachments[0].content as ArrayBuffer), bytes, label);
      }
    }
  }
});

test("editing one field preserves untouched MIME entities and appending files keeps independent originals", async () => {
  const current = { subject: "Old" } as Parameters<typeof storedEditMime>[0];
  const html = '<article style="letter-spacing:3px">Original <em>HTML</em></article>';
  const body = ["Content-Type: multipart/alternative; boundary=inner", "", "--inner", "Content-Type: text/html", "", html,
    "--inner", "Content-Type: text/calendar; method=REQUEST", "", "BEGIN:VCALENDAR", "METHOD:REQUEST", "END:VCALENDAR", "--inner--"].join("\r\n");
  const file = ["Content-Type: application/octet-stream", "Content-ID: <custom@example.test>", "X-File: 42",
    "Content-Disposition: attachment; filename=old.bin", "Content-Transfer-Encoding: base64", "", "AQID"].join("\r\n");
  const bytes = Buffer.from(["From: Alice <alice@example.test>", "Bcc: blind@example.test", "Subject: Old", "X-Example: one",
    "  two", "MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=outer", "", "--outer", body, "--outer", file, "--outer--", ""].join("\r\n"));
  const original = await parseMime(bytes);
  const changed = await storedEditMime(current, original, { subject: "新主题" }, "draft");
  assert.equal((await parseMime(changed)).subject, "新主题");
  assert.ok(changed.includes("X-Example: one\r\n  two"));
  assert.deepEqual(envelope(changed).body, envelope(bytes).body);
  const note = await storedEditMime(current, original, { body: { type: "text", content: "Changed" } }, "draft");
  assert.ok(note.includes(file));
  assert.equal((await parseMime(note)).calendarAlternatives?.size, 1);
  const files = [{ name: "new.txt", mimeType: "text/plain", data: Buffer.from("added") }];
  for (const attachments of [[], files]) {
    const edited = await storedEditMime(current, original, { attachments }, "received");
    assert.ok(edited.includes(html));
    assert.ok(edited.includes("Content-Type: text/calendar; method=REQUEST"));
    assert.equal(edited.includes("old.bin"), false);
    const parsed = await parseMime(edited);
    assert.equal(parsed.calendarAlternatives?.size, 1);
    assert.equal(parsed.attachments.length, 1 + attachments.length);
  }
  const appended = await attachMimeFiles(bytes, files);
  assert.ok(appended.includes(file));
  assert.ok(appended.includes(body));
  assert.equal((await parseMime(appended)).attachments.length, 3);
  const copy = smtpCopy(appended, "<fresh@example.test>", new Date(0));
  const data = withoutBcc(copy);
  assert.ok(copy.includes("Bcc: blind@example.test"));
  assert.ok(!data.includes("blind@example.test"));
  assert.deepEqual(envelope(copy).body, envelope(data).body);
  assert.equal((await parseMime(data)).messageId, "<fresh@example.test>");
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

test("forwarded subjects and quoted bodies never split a Unicode character at the limit", () => {
  const subject = "S".repeat(997);
  const message = { id: "original", account_id: "account", folder_ids: [], subject: subject + "📩", to: [], cc: [], is_draft: false,
    body: { type: "text" as const, content: "A📩B" } };
  const draft = { body: { type: "text" as const, content: "Note" } };
  const truncated = quoteMessage(draft, message, false, 2).body!.content;
  assert.ok(truncated.includes(`Subject: ${subject}\n> A\n> [Original text truncated]`));
  assert.ok(quoteMessage(draft, message, false, 3).body!.content.includes("> A📩\n"));
});

test("HTML output drops remote loads and active content", () => {
  const source = '<p>Hello<script>alert(1)</script><img src="https://example.test/"><a href="javascript:bad()">link</a></p>';
  assert.equal(cleanHtml(source), "<p>Hello<a>link</a></p>");
  assert.equal(presentBody(undefined, source, "text").content, "Hellolink");
  const breaks = cut("A😀Z", 2);
  assert.equal(breaks.content, "A");
  assert.equal(cut("A😀Z", 2, breaks.offset).content, "😀");
});

test("draft review describes only images in the outgoing HTML and never displays the image address", async () => {
  const original = await parseMime(Buffer.from(["MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "",
    '<img src="https://example.test/plan.png"><img src="cid:photo@test" alt="&#8203;">',
    '<img src="https://example.test/logo.png" alt="Company logo">'].join("\r\n")));
  assert.equal(draftBodyReview(original, { raw: true }).body.content, "[image][inline image]Company logo");
  assert.equal(draftBodyReview(original).body.content, "Company logo");
  assert.equal(reviewBody({ type: "html", content: original.html! }), "Company logo");
  assert.doesNotMatch(cleanHtml(original.html!), /https:|cid:|\[image\]/);
});

test("approval HTML keeps native structure without navigation, external resources or scripts", () => {
  const preview = approvalHtml('<ol start="7"><li><del>Old</del> 10<sup>4</sup></li></ol><a href="https://example.test/">Link</a>');
  assert.match(preview, /<ol start="7">.*<del>Old<\/del>.*<sup>4<\/sup>/);
  assert.ok(preview.includes("https://example.test/"));
  assert.doesNotMatch(preview, /href|<a /);
  assert.equal(cleanHtml('<p style="text-decoration:LINE-THROUGH;background:url(https://example.test/pixel);position:fixed">Notice</p>'),
    '<p style="text-decoration:LINE-THROUGH">Notice</p>');
  const source = '<table><tr><th colspan="2"><s>Old</s> <del>Price</del></th></tr>'
    + '<tr><td rowspan="2"><strike>Was</strike></td><td><img src="https://example.test/pixel" '
    + 'srcset="https://example.test/pixel2" onerror="alert(1)" alt="Receipt &lt;tag&gt; &amp; total"></td></tr></table>';
  assert.equal(cleanHtml(source), '<table><tr><th colspan="2"><s>Old</s> <del>Price</del></th></tr>'
    + '<tr><td rowspan="2"><strike>Was</strike></td><td>Receipt &lt;tag&gt; &amp; total</td></tr></table>');
  assert.equal(cleanHtml('<span style="color: red; background: url(https://example.test/pixel); text-decoration: line-through">Sale</span>'),
    '<span style="text-decoration:line-through">Sale</span>');
  assert.equal(presentBody(undefined, '<p><img src="//example.test/pixel" alt="Receipt &amp; total"></p>', "text").content, "Receipt & total");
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
