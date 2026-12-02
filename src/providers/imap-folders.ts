import type { ListResponse } from "imapflow";
import type { FolderRole } from "../domain/model.ts";

const specialRoles: Record<string, FolderRole> = {
  "\\inbox": "inbox", "\\sent": "sent", "\\drafts": "drafts", "\\archive": "archive", "\\junk": "junk",
  "\\trash": "trash", "\\all": "all", "\\flagged": "starred",
};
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

export function imapFolderRoles(boxes: readonly ListResponse[]) {
  const roles = new Map<string, FolderRole>();
  const candidates = new Map<FolderRole, string[]>();
  for (const box of boxes) {
    if (!selectable(box)) continue;
    const flagged = [...box.flags].map(flag => specialRoles[flag.toLowerCase()]).find(Boolean);
    const declared = box.specialUseSource === "extension" || box.specialUseSource === "user"
      ? specialRoles[box.specialUse?.toLowerCase() ?? ""] : undefined;
    const role = box.path.toUpperCase() === "INBOX" ? "inbox" : declared ?? flagged;
    if (role) {
      roles.set(box.path, role);
    } else if (!box.parentPath || box.parentPath.toUpperCase() === "INBOX") {
      const fallback = commonNames.get(box.name.normalize("NFC").toLowerCase());
      if (fallback) candidates.set(fallback, [...candidates.get(fallback) ?? [], box.path]);
    }
  }
  const declared = new Set(roles.values());
  for (const [role, paths] of candidates) {
    if (!declared.has(role) && paths.length === 1) roles.set(paths[0], role);
  }
  return roles;
}
