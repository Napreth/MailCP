import type { ImapFlow, ListResponse } from "imapflow";
import { MailcpError, unsupported } from "../domain/errors.ts";
import type { FolderRole } from "../domain/model.ts";
import type { FolderRule, SharedFolderRole } from "../domain/scopes.ts";
import { imapSpecialRoles as specialRoles } from "./folder-roles.ts";

const commonNames = new Map<string, FolderRole>([
  ["archive", "archive"], ["archives", "archive"], ["归档", "archive"], ["封存", "archive"],
  ["draft", "drafts"], ["drafts", "drafts"], ["草稿", "drafts"], ["草稿箱", "drafts"], ["草稿夾", "drafts"],
  ["sent", "sent"], ["sent items", "sent"], ["sent messages", "sent"], ["已发送", "sent"], ["已发送邮件", "sent"], ["寄件備份", "sent"],
  ["junk", "junk"], ["spam", "junk"], ["junk email", "junk"], ["junk e-mail", "junk"], ["垃圾邮件", "junk"], ["垃圾郵件", "junk"],
  ["trash", "trash"], ["deleted items", "trash"], ["deleted messages", "trash"], ["回收站", "trash"],
  ["已删除", "trash"], ["已删除邮件", "trash"], ["垃圾桶", "trash"], ["已刪除的郵件", "trash"],
]);

export function selectable(box: ListResponse) {
  return ![...box.flags].some(flag => ["\\noselect", "\\nonexistent"].includes(flag.toLowerCase()));
}

export function exists(box: ListResponse) {
  return ![...box.flags].some(flag => flag.toLowerCase() === "\\nonexistent");
}

function declaredFolderRoles(box: ListResponse) {
  const roles = new Set<FolderRole>();
  if (box.path.toUpperCase() === "INBOX") roles.add("inbox");
  if (box.specialUseSource === "extension") {
    const role = specialRoles[box.specialUse?.toLowerCase() ?? ""];
    if (role) roles.add(role);
  }
  for (const flag of box.flags) {
    const role = specialRoles[flag.toLowerCase()];
    if (role) roles.add(role);
  }
  return roles;
}

function conventionalRole(box: ListResponse) {
  return commonNames.get(box.name.normalize("NFC").toLowerCase());
}

export function imapPermissionRoles(boxes: readonly ListResponse[], roles: readonly SharedFolderRole[]) {
  const requested = new Set<FolderRole>(roles);
  const missing = new Set(requested);
  const listed = new Set<string>();
  const confirmed = new Set<string>();
  for (const box of boxes) {
    if (!exists(box)) continue;
    listed.add(box.path);
    for (const role of declaredFolderRoles(box)) {
      if (!requested.has(role)) continue;
      missing.delete(role);
      confirmed.add(box.path);
    }
  }
  return { confirmed, known: listed, complete: missing.size === 0 };
}

// Only an unqualified rejection of this specific LIST extension is local to
// role discovery. A failed connection or a coded server error is different.
export class ImapSpecialUseRejected extends Error {
  readonly responseStatus: "BAD" | "NO";
  constructor(status: "BAD" | "NO", cause: unknown) {
    super("The IMAP server rejected LIST RETURN (SPECIAL-USE).", { cause });
    this.responseStatus = status;
  }
}

export async function listImapFolders(client: ImapFlow, { allowPlainFallback = false } = {}) {
  const options = { listOnly: true };
  if (!client.capabilities.has("SPECIAL-USE")) return client.list(options);
  // ImapFlow's LIST-only option has no way to request SPECIAL-USE on its own.
  // Add it to the command on this connection and let the SDK parse the reply.
  const wire = client as unknown as { exec(command: string, args: unknown[], options: unknown): Promise<unknown> };
  const exec = wire.exec;
  const atom = (value: string) => ({ type: "ATOM", value });
  let extendedListError: unknown;
  wire.exec = async (command, args, requestOptions) => {
    if (command !== "LIST" || args.length !== 2) return exec.call(wire, command, args, requestOptions);
    try {
      return await exec.call(wire, command, [...args, atom("RETURN"), [atom("SPECIAL-USE")]], requestOptions);
    } catch (error) {
      extendedListError = error;
      throw error;
    }
  };
  try {
    return await client.list(options);
  } catch (error) {
    const response = error as { responseStatus?: string; code?: string; serverResponseCode?: string; authenticationFailed?: boolean } | null;
    // An unqualified rejection can mean the server cannot run the extension. Coded failures propagate.
    if (error !== extendedListError || (response?.responseStatus !== "BAD" && response?.responseStatus !== "NO")
      || response.code || response.serverResponseCode || response.authenticationFailed) throw error;
    if (!allowPlainFallback) throw new ImapSpecialUseRejected(response.responseStatus, error);
  } finally {
    wire.exec = exec;
  }
  return client.list(options);
}

export function imapFolderRoles(boxes: readonly ListResponse[], { forAppend = false } = {}) {
  const roles = new Map<string, FolderRole[]>();
  const candidates = new Map<FolderRole, { path: string; selectable: boolean }[]>();
  const declaredRoles = new Set<FolderRole>();
  for (const box of boxes) {
    if (!exists(box)) continue;
    const canOpen = selectable(box);
    const discovered = declaredFolderRoles(box);
    if (box.specialUseSource === "user") {
      const role = specialRoles[box.specialUse?.toLowerCase() ?? ""];
      if (role) discovered.add(role);
    }
    if (discovered.size) {
      for (const role of discovered) declaredRoles.add(role);
      if (canOpen || forAppend) roles.set(box.path, [...discovered]);
    } else if ((canOpen || forAppend) && (!box.parentPath || box.parentPath.toUpperCase() === "INBOX")) {
      const fallback = conventionalRole(box);
      if (fallback) candidates.set(fallback, [...candidates.get(fallback) ?? [], { path: box.path, selectable: canOpen }]);
    }
  }
  for (const [role, paths] of candidates) {
    if (declaredRoles.has(role)) continue;
    const selectablePaths = paths.filter(path => path.selectable);
    const eligible = selectablePaths.length ? selectablePaths : paths;
    if (eligible.length === 1) roles.set(eligible[0].path, [role]);
  }
  return roles;
}

export function requireFreeMailbox(paths: ReadonlySet<string>, path: string) {
  if (paths.has(path)) throw new MailcpError("CONFLICT", "The mailbox already exists.");
}

export function imapHierarchy(path: string, delimiter: string) {
  const split = delimiter ? path.lastIndexOf(delimiter) : -1;
  const parentPath = split < 0 ? "" : path.slice(0, split);
  const name = split < 0 ? path : path.slice(split + delimiter.length);
  return { path, parentPath, parent: parentPath ? parentPath.split(delimiter) : [], name, delimiter };
}

export function forbidsChildren(box: ListResponse) {
  return [...box.flags].some(flag => flag.toLowerCase() === "\\noinferiors");
}

// The parent delimiter constructs this mailbox's path. LIST at that exact
// path describes its children, even when the mailbox was only a placeholder.
export function materializeImapFolder<T extends ListResponse>(mailbox: T, container?: ListResponse): T {
  if (!container) return mailbox;
  // The same string can be a leaf in one namespace and a nested path in another.
  if (container.parentPath !== mailbox.parentPath || container.name !== mailbox.name) {
    unsupported("The listed mailbox has a different parent or name. Use its listed hierarchy.");
  }
  const flags = new Set(mailbox.flags);
  if (forbidsChildren(container)) flags.add("\\NoInferiors");
  return { ...mailbox, delimiter: container.delimiter, flags };
}

type MailboxPath = Pick<ListResponse, "path" | "delimiter">;
export type ImapPathChange = [created: MailboxPath & { parent?: string; suppliesParent: boolean }]
  | [source: MailboxPath, target: MailboxPath];

export function imapPathDependencies(changes: ImapPathChange[]) {
  // Both the path vacated and the path occupied by a rename affect later
  // references. A parent rename also carries the subtree left by earlier items.
  const overlaps = (a: MailboxPath, b: MailboxPath) => a.path === b.path
    || !!b.delimiter && a.path.startsWith(b.path + b.delimiter)
    || !!a.delimiter && b.path.startsWith(a.path + a.delimiter);
  return changes.map((paths, index) => {
    const required: number[] = [];
    for (let prior = 0; prior < index; prior++) {
      const previous = changes[prior];
      // CREATE neither moves existing descendants nor needs their ancestors
      // to be selectable. Only the immediate container can be a prerequisite.
      if (paths.length === 1 && previous.length === 1) {
        if (previous[0].suppliesParent && paths[0].parent === previous[0].path) required.push(prior);
        continue;
      }
      if (previous.length === 2 && previous[0].path === previous[1].path) continue;
      if (previous.some(a => paths.some(b => overlaps(a, b)))) required.push(prior);
    }
    return required;
  });
}

export function relocatedImapFolders<T extends ListResponse & { unlistedChildren?: boolean }>(
  boxes: readonly T[], source: T, target: string, delimiter: string,
) {
  const moving = (path: string) => path === source.path || path.startsWith(source.path + source.delimiter);
  // A listed hierarchy placeholder need not be a mailbox. Let the server decide
  // whether it can be made selectable. Only concrete mailboxes reserve paths.
  const occupied = new Set<string>();
  const destinations = new Map<string, T>();
  for (const box of boxes) {
    if (moving(box.path)) continue;
    if (selectable(box)) occupied.add(box.path);
    destinations.set(box.path, box);
  }
  const carriedParents = new Set<string>();
  const mapped = boxes.map(box => {
    if (!moving(box.path)) return box;
    if (box.path !== source.path && (delimiter !== source.delimiter || box.delimiter !== source.delimiter)) {
      unsupported("Cannot determine descendant paths across different mailbox delimiters.");
    }
    const path = target + box.path.slice(source.path.length);
    const moved = { ...box, ...imapHierarchy(path, delimiter) };
    // A descendant implies every parent back to the relocated root, even
    // when LIST omits an intermediate node or marks it as unselectable.
    for (let end = path.lastIndexOf(delimiter); end >= target.length; end = path.lastIndexOf(delimiter, end - 1)) {
      const parent = path.slice(0, end);
      if (carriedParents.has(parent)) break;
      carriedParents.add(parent);
    }
    if (box.unlistedChildren ?? [...box.flags].some(flag => flag.toLowerCase() === "\\haschildren")) {
      carriedParents.add(path);
    }
    if (!selectable(box)) return moved;
    requireFreeMailbox(occupied, path);
    occupied.add(path);
    return materializeImapFolder(moved, destinations.get(path));
  });
  for (const path of carriedParents) {
    const parent = destinations.get(path);
    if (parent && (parent.delimiter !== delimiter || forbidsChildren(parent))) {
      unsupported("The destination hierarchy cannot safely accept this mailbox's children.");
    }
  }
  // Keep mapped aligned with the original LIST for permission checks. The
  // next operation needs one entry per path, including inside a moved subtree.
  const byPath = new Map<string, T>();
  for (const box of mapped) {
    const previous = byPath.get(box.path);
    if (!previous) {
      byPath.set(box.path, box);
      continue;
    }
    // A selectable mailbox replaces a placeholder. An existing \Noselect
    // container can still host children and takes precedence over \NonExistent.
    let merged = selectable(box) || !exists(previous) ? box : previous;
    if (exists(previous) && exists(box) && !selectable(previous) && !selectable(box)) {
      merged = { ...previous, flags: new Set([...previous.flags, ...box.flags]),
        delimiter: previous.delimiter === box.delimiter ? box.delimiter : "" };
    }
    if (previous.unlistedChildren || box.unlistedChildren) merged = { ...merged, unlistedChildren: true };
    byPath.set(box.path, merged);
  }
  return { mapped, after: [...byPath.values()], targetDelimiter: byPath.get(target)!.delimiter };
}

export function imapRenamePreservesPermissions(boxes: readonly ListResponse[], { mapped, after }: ReturnType<typeof relocatedImapFolders>,
  groups: readonly (readonly FolderRule[])[], pathForId: (id: string) => string | undefined) {
  const policies = (boxes: readonly ListResponse[]) => groups.map(group => group.map(rule => ({
    mode: rule.mode, paths: new Set(rule.folders.map(folder => pathForId(folder.id))),
    names: new Set(rule.names), roles: rule.roles?.length ? imapPermissionRoles(boxes, rule.roles) : undefined,
  })));
  const allowed = (group: ReturnType<typeof policies>[number], box: ListResponse) => {
    const name = box.name.normalize("NFC");
    return group.every(rule => {
      if (rule.roles && !rule.roles.complete) return false;
      const matches = rule.paths.has(box.path) || rule.names.has(name) || Boolean(rule.roles?.confirmed.has(box.path));
      return rule.mode === "only" ? matches : !matches && (!rule.roles || rule.roles.known.has(box.path));
    });
  };
  const previousPolicies = policies(boxes);
  const nextPolicies = policies(after);
  return boxes.every((box, index) => !exists(box) || previousPolicies.every((group, policy) =>
    allowed(group, box) === allowed(nextPolicies[policy], mapped[index])));
}
