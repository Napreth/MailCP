import { senderAddress, type AccountRecord } from "./account.ts";
import { MailcpError, invalid } from "./errors.ts";
import type { Address } from "./model.ts";
import type { RecipientAllowlist } from "./scopes.ts";

export function senderAddresses(account: Pick<AccountRecord, "address" | "settings">) {
  return [...new Set([account.address, ...account.settings.aliases].map(address => address.toLowerCase()))];
}

const domain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function recipientEntries(value: unknown) {
  if (value === undefined) return [];
  if (typeof value !== "string" || value.length > 32_000) invalid("Enter fewer recipient addresses or domains.");
  const entries = [...new Set(value.toLowerCase().split(/[\s,]+/).filter(Boolean).map(entry => entry.replace(/^@/, "")))];
  if (entries.length > 100) invalid("Enter at most 100 recipient addresses or domains per sender.");
  for (const entry of entries) {
    const parts = entry.split("@");
    if (entry.length > 254 || parts.length > 2 || !domain.test(parts.at(-1)!) ||
      parts.length === 2 && !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(parts[0])) {
      invalid("Enter a valid recipient email address or domain.");
    }
  }
  return entries;
}

export function intersectRecipientPolicies(first?: RecipientAllowlist, second?: RecipientAllowlist): RecipientAllowlist | undefined {
  if (!first || !second) return first ?? second;
  function intersection(left: string[], right: string[]) {
    const leftSet = new Set(left);
    const rightSet = new Set(right);
    return [...new Set([
      ...left.filter(entry => rightSet.has(entry) || rightSet.has(entry.split("@").at(-1)!)),
      ...right.filter(entry => leftSet.has(entry) || leftSet.has(entry.split("@").at(-1)!)),
    ])];
  }
  if ("recipients" in first && "recipients" in second) return { recipients: intersection(first.recipients, second.recipients) };
  const senders = "senders" in first ? Object.keys(first.senders) : "senders" in second ? Object.keys(second.senders) : [];
  const recipients = (policy: RecipientAllowlist, sender: string) =>
    "recipients" in policy ? policy.recipients : policy.senders[sender] ?? [];
  return { senders: Object.fromEntries(senders.map(sender => [sender, intersection(recipients(first, sender), recipients(second, sender))])) };
}

export function requireRecipients(account: AccountRecord, policy: RecipientAllowlist | undefined,
  mail: { from?: Address; to?: Address[]; cc?: Address[]; bcc?: Address[] }) {
  if (!policy) return;
  const from = senderAddress(account, mail.from).address.toLowerCase();
  const allowed = new Set("recipients" in policy ? policy.recipients : policy.senders[from] ?? []);
  const recipients = [...mail.to ?? [], ...mail.cc ?? [], ...mail.bcc ?? []];
  if (!recipients.length || recipients.some(recipient => {
    const address = recipient.address.toLowerCase();
    return !allowed.has(address) && !allowed.has(address.slice(address.lastIndexOf("@") + 1));
  })) throw new MailcpError("PERMISSION_DENIED", "The sending address or a recipient falls outside the allowlist.");
}
