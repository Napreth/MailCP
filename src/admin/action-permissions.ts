import type { AccountRecord } from "../domain/account.ts";
import { invalid } from "../domain/errors.ts";
import { recipientEntries, senderAddresses } from "../domain/recipient-policy.ts";
import { availableGroups, isSendRestriction, type ActionRules, type Scope } from "../domain/scopes.ts";

export function applySendChoice(form: Record<string, unknown>, prefix: string, chosen: Set<Scope>, allowed: ReadonlySet<Scope>) {
  const mode = form[`${prefix}group_send`];
  if (mode === undefined) return;
  if (mode === "off") chosen.delete("mail.send");
  else if ((mode === "on" || isSendRestriction(mode) && form.action_policy === "on") && allowed.has("mail.send")) chosen.add("mail.send");
  else invalid("Unknown sending permission.");
}

export function submittedActions(form: Record<string, unknown>, prefix: string, scopes: readonly Scope[],
  account?: Pick<AccountRecord, "settings" | "address">): ActionRules {
  const confirm = availableGroups(scopes).flatMap(({ group }) => form[`${prefix}confirm_${group}`] === "on" ? [group] : []);
  if (!scopes.includes("mail.send")) return { confirm };
  const mode = form[`${prefix}group_send`];
  const previousForm = form[`${prefix}send_whitelist`] === "on";
  if (!isSendRestriction(mode) && !previousForm) return { confirm };
  const senders = account ? senderAddresses(account) : [];
  if (mode === "senders" && senders.length < 2) invalid("Choose an account with sending aliases.");
  const send = mode === "senders" || !isSendRestriction(mode) && previousForm && senders.length > 1
    ? { senders: Object.fromEntries(senders.map(sender => [sender, recipientEntries(form[`${prefix}recipients_${sender}`])])) }
    : { recipients: recipientEntries(form[`${prefix}recipients`]) };
  return { confirm, send };
}
