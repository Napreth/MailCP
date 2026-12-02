import { html } from "hono/html";
import type { BrowserView } from "../../src/admin/i18n.ts";
import type { ConsentAccount } from "../../src/admin/page-data.ts";
import { consentPermissionMode, defaultConfirmations, defaultFolderRules, type Scope } from "../../src/domain/scopes.ts";
import { oauthPagePath } from "../../src/env.ts";
import { permissionScriptCopy, permissionSettings, providerMark } from "./accounts.ts";
import { hidden, layout } from "./layout.ts";

const defaultActions = { confirm: [...defaultConfirmations] };

export function consentPage(view: BrowserView, client: string, redirectHost: string, handle: string,
  accounts: ConsentAccount[], requested: readonly Scope[]) {
  const { t } = view;
  const copy = t.auth;
  const global = new Set(accounts.flatMap(account => account.available));
  return layout(view, copy.authorize, html`
    <header class="consent-heading">
      <h1>${copy.clientAccess(client)}</h1>
      <p>${copy.redirectHost} <strong>${redirectHost}</strong></p>
    </header>
    <form class="consent-form" method="post" action="${oauthPagePath}" data-permission-copy="${permissionScriptCopy(t.client)}"
      ${global.size ? "" : 'data-no-current-permissions'}>
      ${hidden("handle", handle)}${hidden("csrf", view.owner!.csrf)}${hidden("permissions_mode", consentPermissionMode)}${hidden("action_policy", "on")}
      <div class="consent-permissions">
        <details class="consent-group consent-global" name="consent-permissions" data-permission-panel open>
          <summary>${t.account.selectPermissions}</summary>
          <div class="consent-scopes" role="group" aria-label="${copy.globalPermissions}">
            ${permissionSettings(view, "global:", requested, new Set(requested), defaultFolderRules, defaultActions,
              undefined, undefined, { requested, currentGlobal: global })}
          </div>
          ${global.size ? "" : html`<p class="muted consent-empty consent-no-current">${t.client.noPermissions}</p>`}
        </details>
        ${accounts.map(account => html`<details class="consent-group" name="consent-permissions" data-permission-panel>
          <summary>${account.address}</summary>
          <div class="consent-account-permissions">
            ${hidden("known_account", account.id)}
            <label class="check consent-inherit"><input type="checkbox" name="inherit" value="${account.id}" checked
              ${account.available.length ? "" : "disabled"}>${copy.useGlobal}</label>
            ${account.available.length ? html`<div class="consent-scopes consent-overrides" role="group" aria-label="${account.address}">
              ${permissionSettings(view, `${account.id}:`, account.available, new Set(account.available), defaultFolderRules,
                defaultActions, account, undefined, { requested })}
            </div>` : html`<p class="muted consent-empty">${t.client.noPermissions}</p>`}
          </div>
        </details>`)}
      </div>
      <section class="consent-accounts" aria-labelledby="consent-accounts-title">
        <h2 id="consent-accounts-title">${t.account.list}</h2>
        <div class="consent-all">
          <label class="check"><input type="checkbox" name="all_accounts" value="yes" data-allow-all aria-describedby="consent-all-explanation">${copy.allAccounts}</label>
          <small id="consent-all-explanation">${copy.futureAccounts}</small>
        </div>
        ${accounts.length ? html`<ul class="consent-account-list">
          ${accounts.map(account => html`<li><label class="check consent-account">
            <input type="checkbox" name="account" value="${account.id}" ${account.available.length ? "checked" : "disabled"}>
            ${providerMark(account.provider)}
            <span><strong>${account.address}</strong><small>${t.providers[account.provider]}</small></span>
          </label></li>`)}
        </ul>` : html`<p class="muted"><a href="/" target="_blank" rel="noopener">${copy.connectAccount}</a>${copy.reloadAfterConnect}</p>`}
        <div class="consent-actions">
          <button class="button--primary consent-authorize" name="decision" value="allow">${copy.allow}</button>
          <button name="decision" value="deny">${copy.deny}</button>
        </div>
      </section>
    </form>`, "consent");
}
