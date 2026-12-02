import { html } from "hono/html";
import type { Messages } from "../../src/admin/i18n.ts";
import type { ClientPermission, RecipientAllowlist } from "../../src/domain/scopes.ts";

export function confirmationControl(copy: Messages["client"], prefix: string, group: ClientPermission, label: string, checked: boolean) {
  return html`<label class="check action-confirm"><input type="checkbox" name="${prefix}confirm_${group}" value="on"
    data-action-confirm="${group}" aria-label="${label} · ${copy.requireConfirmation}" ${checked ? "checked" : ""}>${copy.requireConfirmation}</label>`;
}

export function sendingChoice(policy: RecipientAllowlist | undefined, senders: readonly string[]) {
  if (!policy) return "on";
  return "senders" in policy && senders.length > 1 ? "senders" : "recipients";
}

export function sendingOptions(copy: Messages["client"], choice: string, senders: readonly string[]) {
  return html`<option value="recipients" ${choice === "recipients" ? "selected" : ""}>${copy.onlyRecipients}</option>
    ${senders.length > 1 ? html`<option value="senders" ${choice === "senders" ? "selected" : ""}>${copy.onlySenders}</option>` : ""}`;
}

export function recipientControl(copy: Messages["client"], prefix: string, policy?: RecipientAllowlist, senders: string[] = []) {
  const field = (sender: string, entries?: string[]) => html`<label class="send-policy-field">${sender || copy.recipientEntries}
    <textarea name="${prefix}recipients${sender ? "_" + sender : ""}" data-send-recipients rows="2"
      placeholder="${copy.recipientPlaceholder}" maxlength="32000">${entries?.join("\n") ?? ""}</textarea></label>`;
  const recipients = policy && ("recipients" in policy ? policy.recipients
    : senders.length === 1 ? policy.senders[senders[0]] : undefined);
  return html`<div class="send-policy">
    <div class="send-policy-fields" data-send-fields="recipients" hidden>${field("", recipients)}</div>
    ${senders.length > 1 ? html`<div class="send-policy-fields" data-send-fields="senders" hidden>
      ${senders.map(sender => field(sender, policy && "senders" in policy ? policy.senders[sender] : undefined))}
    </div>` : ""}
  </div>`;
}
