import { html } from "hono/html";
import { defaultMailPort, type Server } from "../../src/domain/account.ts";
import { providerKinds, type ProviderKind } from "../../src/domain/model.ts";
import { availableGroups, basicScopes, defaultConfirmations, isFolderPermission, sharedFolderRoles, type AccountPolicy, type ActionRules,
  type FolderRule, type FolderRules, type Scope } from "../../src/domain/scopes.ts";
import type { ClientAccount, ClientAuthorization, ClientGrant } from "../../src/storage/accounts.ts";
import type { BrowserView, Messages } from "../../src/admin/i18n.ts";
import { hidden, layout } from "./layout.ts";
import { confirmationControl, recipientControl, sendingChoice, sendingOptions } from "./action-permissions.ts";
import type { AccountDetails, AccountSetup, AccountSummary, ConsentAccount, PermissionAccount, SetupScopes } from "../../src/admin/page-data.ts";

const initialPolicy: AccountPolicy = { scopes: [...basicScopes, "mail.read"], folders: {}, actions: { confirm: [...defaultConfirmations] } };

export function providerMark(provider: ProviderKind) {
  return html`<span class="provider-mark provider-mark--${provider}" aria-hidden="true">
    ${provider === "imap" ? html`<span class="envelope"></span>`
      : html`<img src="/assets/providers/${provider}.png" alt="" width="96" height="96">`}
  </span>`;
}

function settingsFields(t: Messages, account: AccountDetails) {
  const copy = t.account;
  const settings = account.settings;
  const aliasRow = (address: string) => html`<li class="alias-row">
    <input type="email" inputmode="email" maxlength="254" spellcheck="false" autocapitalize="none" autocomplete="off"
      value="${address}" placeholder="${copy.email}" aria-label="${copy.aliasAddress}" data-alias-address>
    <button type="button" class="alias-remove" data-alias-remove aria-label="${copy.removeAlias}" title="${copy.removeAlias}">
      <span class="trash-icon" aria-hidden="true"></span></button>
  </li>`;
  return html`
    <div class="field-grid">
      <label>${copy.display}<input name="display_name" maxlength="250" value="${account.display_name ?? ""}"></label>
      <label>${copy.sender}<input name="sender_name" maxlength="250" value="${settings.senderName ?? ""}"></label>
      <section class="alias-editor full-field" aria-labelledby="sending-aliases-heading" data-alias-editor>
        <h3 id="sending-aliases-heading">${copy.aliases}</h3>
        ${hidden("aliases", settings.aliases.join("\n"))}
        <div class="alias-list">
          <ul data-alias-rows>${settings.aliases.map(aliasRow)}</ul>
          <button type="button" class="alias-add" data-alias-add>
            <span class="home-add-icon" aria-hidden="true"></span>${copy.addAlias}</button>
        </div>
        <template>${aliasRow("")}</template>
      </section>
    </div>`;
}

function deleteDialog(view: BrowserView, id: string, action: string, title: string, detail: string) {
  return html`<dialog class="authorization-dialog" id="${id}" aria-labelledby="${id}-title" aria-describedby="${id}-detail">
    <form method="post" action="${action}">
      ${hidden("csrf", view.owner!.csrf)}
      <h2 id="${id}-title">${title}</h2>
      <p id="${id}-detail">${detail}</p>
      <div class="form-actions">
        <button type="button" data-cancel-delete autofocus>${view.t.account.cancel}</button>
        <button class="button--danger" type="submit">${title}</button>
      </div>
    </form>
  </dialog>`;
}

function serverFields(copy: Messages["account"], kind: "imap" | "smtp", editing: boolean, server?: Server, address?: string) {
  return html`
    <div class="mail-server-grid">
      <label class="mail-server-host">${copy.host}<input name="${kind}_host" maxlength="253" value="${server?.host ?? ""}"
        spellcheck="false" autocapitalize="none" autocomplete="off" required></label>
      <label>${copy.port}<input name="${kind}_port" type="number" inputmode="numeric" min="1" max="65535" step="1"
        value="${server?.port ?? ""}" placeholder="${defaultMailPort(kind, server?.security ?? "tls")}"
        data-mail-port data-tls-port="${defaultMailPort(kind, "tls")}" data-starttls-port="${defaultMailPort(kind, "starttls")}"></label>
      <label>${copy.encryption}<select name="${kind}_tls" data-mail-encryption>
        <option value="tls" ${server?.security !== "starttls" ? "selected" : ""}>TLS</option>
        <option value="starttls" ${server?.security === "starttls" ? "selected" : ""}>STARTTLS</option>
      </select></label>
      <label class="mail-server-user">${copy.username}<input name="${kind}_user" maxlength="254" value="${server?.user ?? ""}"
        placeholder="${address ?? ""}" autocapitalize="none" spellcheck="false" autocomplete="off" data-mail-user></label>
      <label class="mail-auth-type">${copy.authType}<select name="${kind}_auth_type">
        ${editing && server ? html`<option value="keep">${copy.keepAuth}</option>` : ""}
        <option value="password">${copy.passwordAuth}</option><option value="oauth2">${copy.tokenAuth}</option>
      </select></label>
      <label class="mail-server-secret">${copy.password}<input name="${kind}_password" type="password" autocomplete="new-password" maxlength="8192"
        placeholder="${editing && server ? copy.retainedSecret : ""}" ${editing && server ? "" : "required"}></label>
    </div>`;
}

function imapFields(copy: Messages["account"], account?: AccountDetails) {
  const config = account?.config.kind === "imap" ? account.config : undefined;
  return html`
    <div class="mail-servers" data-mail-servers>
      <fieldset class="mail-server">
        <legend>${copy.incoming}</legend>
        ${serverFields(copy, "imap", !!account, config?.imap, account?.address)}
      </fieldset>
      <fieldset class="mail-server">
        <legend><label class="check"><input type="checkbox" data-smtp-enabled aria-controls="smtp-server-fields" aria-label="${copy.configureSmtp}"
          ${config?.smtp ? "checked" : ""}>${copy.outgoing}</label></legend>
        <fieldset class="smtp-server-fields" id="smtp-server-fields" data-smtp-fields ${config?.smtp ? "" : "disabled"}>
          ${serverFields(copy, "smtp", !!account, config?.smtp, account?.address)}
        </fieldset>
      </fieldset>
    </div>`;
}

function accountEntry(view: BrowserView, account: AccountSummary) {
  const { t } = view;
  const { scopes, aliasCount } = account;
  return html`
    <li>
      <a class="home-row" href="/accounts/${account.id}">
        ${providerMark(account.provider)}
        <span class="home-item-name"><strong>${account.display_name || account.address}</strong>
          ${account.display_name && account.display_name !== account.address ? html`<small>${account.address}</small>` : ""}
        </span>
        <span class="home-row-meta">
          <span>${t.account.enabledPermissions(availableGroups(scopes).length)}</span>
          ${aliasCount ? html`<span>${t.account.aliasCount(aliasCount)}</span>` : ""}
        </span>
      </a>
    </li>`;
}

export function accountDetailsPage(view: BrowserView, account: AccountDetails, policy: AccountPolicy, available: Scope[], authorizedClients: number,
  saved: boolean, recoveryError?: string) {
  const { t } = view;
  const copy = t.account;
  const path = `/accounts/${account.id}`;
  const csrf = view.owner!.csrf;
  const folderAccount = { id: account.id, address: account.address, provider: account.provider, available,
    senders: [...new Set([account.address, ...account.settings.aliases].map(address => address.toLowerCase()))] };
  const title = account.display_name || account.address;
  const sections = [
    { id: "account-profile", label: copy.profile },
    ...(account.provider === "imap" ? [{ id: "account-servers", label: copy.connection }] : []),
    { id: "account-permissions", label: copy.permissionSettings },
  ];
  return layout(view, account.address, html`
    <form class="permissions-editor account-permissions-editor" method="post" action="${path}" data-standalone-permissions
      data-permission-copy="${permissionScriptCopy(t.client)}">
      ${hidden("csrf", csrf)}${hidden("revision", String(account.auth_version))}${hidden("updated_at", String(account.settings_updated_at))}
      ${hidden("permissions_mode", "account")}${hidden("action_policy", "on")}
      <header class="permissions-heading">
        <div class="permission-title">
          <a href="/#accounts-heading">${copy.list}</a>
          <div class="account-heading-identity">${providerMark(account.provider)}<div>
            <h1>${title}</h1>
            ${title !== account.address ? html`<p>${account.address}</p>` : ""}
            ${account.status !== "active" ? html`<p>${t.statuses[account.status]}</p>` : ""}
          </div></div>
        </div>
        <div class="permission-save">
          <p role="status" data-permission-status ${recoveryError ? "data-save-error" : ""}>${recoveryError ?? (saved ? copy.settingsSaved : "")}</p>
          <div class="permission-buttons">
            ${account.status !== "disabled" ? html`<button class="button--danger" type="button" data-delete-dialog aria-controls="delete-account"
              aria-haspopup="dialog">${copy.deleteAccount}</button>` : ""}
            <button class="button--primary" type="submit">${t.client.savePermissions}</button>
          </div>
        </div>
      </header>
      <nav class="permission-accounts account-sections" aria-label="${copy.settings}">
        <ul class="permission-account-list">
          ${sections.map(({ id, label }, index) => html`<li><button type="button" class="permission-mailbox" aria-controls="${id}"
            aria-pressed="${index === 0}" data-permission-tab="${id}"><strong>${label}</strong></button></li>`)}
        </ul>
      </nav>
      <div class="permissions-form">
        <section class="permission-panel" id="account-profile" data-permission-panel aria-labelledby="account-profile-heading">
          <header class="permission-panel-heading"><h2 id="account-profile-heading">${copy.profile}</h2></header>
          <div class="settings-form account-detail">${settingsFields(t, account)}</div>
        </section>
        ${account.provider === "imap" ? html`<section class="permission-panel" id="account-servers" data-permission-panel aria-labelledby="account-servers-heading">
          <header class="permission-panel-heading"><h2 id="account-servers-heading">${copy.connection}</h2></header>
          <div class="account-detail">${imapFields(copy, account)}</div>
        </section>` : ""}
        <section class="permission-panel" id="account-permissions" data-permission-panel aria-labelledby="account-permissions-heading">
          <header class="permission-panel-heading account-permissions-heading">
            <h2 id="account-permissions-heading">${copy.permissionSettings}</h2>
            <p>${copy.authorizedClients(authorizedClients)}</p>
          </header>
          ${permissionSettings(view, "mailbox:", available, new Set(policy.scopes), policy.folders, policy.actions, folderAccount)}
        </section>
      </div>
    </form>
    ${account.status !== "disabled" ? deleteDialog(view, "delete-account", `${path}/disconnect`, copy.deleteAccount, copy.deleteAccountDetail(account.address)) : ""}
    `, "permissions");
}

function clientEntries(view: BrowserView, accounts: AccountSummary[], rows: ClientAccount[]) {
  const eligible = new Set(accounts.filter(account => account.status === "active" && account.scopes.includes("account.read")).map(account => account.id));
  const clients = new Map<string, { name: string; grants: Set<string>; accounts: Set<string>; future: boolean }>();
  for (const row of rows) {
    const client = clients.get(row.client_id) ?? { name: row.name || row.client_id, grants: new Set(), accounts: new Set(), future: false };
    clients.set(row.client_id, client);
    client.grants.add(row.grant_id);
    client.future ||= row.future_accounts === 1;
    if (row.account_id && eligible.has(row.account_id)) client.accounts.add(row.account_id);
  }
  const { t } = view;
  if (!clients.size) return html`<li class="home-empty">${t.client.empty}</li>`;
  return [...clients].map(([id, client]) => {
    const path = `/clients/${client.grants.values().next().value}`;
    const all = client.future && client.accounts.size === eligible.size;
    return html`<li class="client-row">
      <a class="home-row" href="${client.grants.size === 1 ? path + "/permissions" : path}">
        <span class="home-client-mark" aria-hidden="true"></span>
        <span class="home-item-name"><strong title="${id}">${client.name}</strong></span>
        <span class="home-row-meta">${all ? t.auth.allAccounts : t.client.accountCount(client.accounts.size)}</span>
      </a>
    </li>`;
  });
}

export function clientAuthorizationsPage(view: BrowserView, grants: ClientAuthorization[]) {
  const title = grants[0]!.name;
  const copy = view.t.client;
  const date = new Intl.DateTimeFormat(view.locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
  return layout(view, title, html`
    <header class="detail-heading">
      <a class="detail-back" href="/#clients-heading">${copy.list}</a>
      <h1>${title}</h1>
    </header>
    <ul class="home-list">
      ${grants.map(grant => html`<li><a class="home-row home-row--grant" href="/clients/${grant.id}/permissions">
        <span class="home-item-name"><strong>${date.format(grant.created_at)} UTC</strong><small>${grant.id.slice(0, 8)}</small></span>
      </a></li>`)}
    </ul>`, "detail");
}

function permissionDirectories(copy: Messages["client"], prefix: string, group: string, rule?: FolderRule, account?: ConsentAccount,
  legacyFolders: FolderRule["folders"] = []) {
  return html`<div class="permission-directories" data-folder-rule ${rule ? "" : "hidden"}>
    <div class="permission-shared-folders" data-portable-folders>
    <div class="permission-role-options" role="group" aria-label="${copy.standardFolders}">
      ${sharedFolderRoles.map(role => html`<label><input type="checkbox" name="${prefix}role_${group}" value="${role}"
        data-folder-role ${rule?.roles?.includes(role) ? "checked" : ""}><span>${copy.sharedFolders[role]}</span></label>`)}
    </div>
    <div class="permission-folder-name-entry" data-folder-name-entry>
      <input type="hidden" name="${prefix}names_${group}" value="${JSON.stringify(rule?.names ?? [])}" data-folder-names>
      <input type="text" aria-label="${copy.folderName}" placeholder="${copy.folderNameExample}" maxlength="256" autocomplete="off" data-folder-name-input>
      <button type="button" data-folder-name-add>${copy.addFolderName}</button>
      <small data-folder-name-status aria-live="polite"></small>
    </div>
    <ul class="permission-folder-chips" data-folder-name-chips hidden></ul>
    ${!account && rule?.folders.length ? html`<div class="permission-folder-legacy" data-folder-legacy-note>
      <input type="hidden" name="${prefix}legacy_${group}" value="on" data-folder-legacy>
      <small>${copy.legacyFolders}</small>
      <button type="button" data-clear-legacy>${copy.clearLegacyFolders}</button>
    </div>` : ""}
    </div>
    ${account ? html`<div class="permission-folder-rule" data-folder-account="${account.id}" data-provider="${account.provider}"
      data-legacy-folders="${JSON.stringify(legacyFolders)}">
    <input type="hidden" name="${prefix}folders_${group}" data-folder-value value="${JSON.stringify(rule?.folders ?? [])}">
    <details data-folder-picker>
      <summary><span>${copy.chooseFolders}</span><span data-folder-count>${copy.selectedFolders(rule?.folders.length ?? 0)}</span></summary>
      <div class="permission-folder-picker">
        <input type="search" data-folder-search placeholder="${copy.searchFolders}" aria-label="${copy.searchFolders}" autocomplete="off">
        <ul class="permission-folder-options" data-folder-options aria-label="${copy.chooseFolders}" hidden></ul>
        <div class="permission-folder-feedback">
          <small data-folder-status role="status"></small>
          <button type="button" data-folder-more hidden>${copy.moreFolders}</button>
        </div>
      </div>
    </details>
    <ul class="permission-folder-chips" data-folder-chips hidden></ul>
  </div>` : ""}
  </div>`;
}

export function permissionSettings(view: BrowserView, prefix: string, available: readonly Scope[], selected: ReadonlySet<Scope>,
  rules: FolderRules, actions: ActionRules, account?: ConsentAccount, globalRules: FolderRules = {},
  consent?: { requested: readonly Scope[]; currentGlobal?: ReadonlySet<Scope> }, accountPolicy?: AccountPolicy) {
  const { t } = view;
  const settings = availableGroups(consent?.requested ?? available, !consent).map(({ group, scopes: requested }) => {
      const scopes = requested.filter(scope => available.includes(scope));
      const future = consent?.currentGlobal && !scopes.some(scope => consent.currentGlobal?.has(scope));
      const current = scopes.filter(scope => selected.has(scope));
      const partial = current.length > 0 && current.length < scopes.length;
      const label = t.permissionGroups[group];
      const control = `${prefix.replace(":", "-")}permission-${group}`;
      const rule = isFolderPermission(group) ? rules[group] : undefined;
      const legacyFolders = isFolderPermission(group) ? globalRules[group]?.folders : undefined;
      const accountRule = isFolderPermission(group) ? accountPolicy?.folders[group] : undefined;
      const accountFolders = accountRule ? [...accountRule.roles?.map(role => t.client.sharedFolders[role]) ?? [],
        ...accountRule.names ?? [], ...accountRule.folders.map(folder => folder.name)] : [];
      const accountMode = accountRule?.mode ?? (group === "send" && accountPolicy?.actions.send ? sendingChoice(accountPolicy.actions.send, account?.senders ?? []) : "");
      const senders = account?.senders ?? [];
      const choice = group === "send" && current.length ? sendingChoice(actions.send, senders)
        : rule?.mode ?? (partial ? "keep" : current.length ? "on" : "off");
      return { group, markup: html`<div class="permission-setting" data-group="${group}" data-scopes="${scopes.join(" ")}" data-current="${current.join(" ")}"
        data-account-mode="${accountMode}" data-account-folders="${JSON.stringify(accountFolders)}"
        ${accountPolicy?.actions.confirm.includes(group) ? "data-account-confirm" : ""}
        ${future ? "data-permission-future" : ""}>
        <label for="${control}" id="${control}-label"><strong>${label.name}</strong>${consent ? "" : html`<small>${label.description}</small>`}</label>
        <div class="permission-action">
        <span class="permission-custom permission-status" data-state="${scopes.length ? choice : "unavailable"}">
          <select id="${control}" name="${prefix}group_${group}" data-group-control ${group === "send" ? "data-send-mode" : ""} ${scopes.length ? "" : "disabled"}>
            ${scopes.length ? html`
              <option value="on" ${choice === "on" ? "selected" : ""}>${t.client.enableGroup}</option>
              <option value="off" ${choice === "off" ? "selected" : ""}>${t.client.disableGroup}</option>
              ${isFolderPermission(group) ? html`<option value="only" ${choice === "only" ? "selected" : ""}>${t.client.onlyFolders}</option>
                <option value="except" ${choice === "except" ? "selected" : ""}>${t.client.exceptFolders}</option>` : ""}
              ${group === "send" ? sendingOptions(t.client, choice, senders) : ""}
              <option value="keep" ${partial ? "" : "hidden"} ${choice === "keep" ? "selected" : ""}>${t.client.keep}</option>
            ` : html`<option value="off">${t.client.unavailable}</option>`}
          </select>
        </span>
        ${account && !consent ? html`<output class="permission-inherited" data-global-preview aria-labelledby="${control}-label"></output>` : ""}
        ${scopes.length ? confirmationControl(t.client, prefix, group, label.name, actions.confirm.includes(group)) : ""}
        </div>
        ${group === "send" && scopes.length ? recipientControl(t.client, prefix, actions.send, account?.senders) : ""}
        ${account ? html`<input type="hidden" name="${prefix}baseline_${group}" data-scope-baseline disabled>` : ""}
        ${isFolderPermission(group) && scopes.length ? html`
          <input type="hidden" name="${prefix}partial_${group}" value="on" data-scope-partial ${partial ? "" : "disabled"}>
          ${permissionDirectories(t.client, prefix, group, rule, account, legacyFolders)}` : ""}
      </div>` };
  });
  const basic = html`<div class="permission-setting">
    <div><strong>${t.client.basicAccess}</strong><small>${t.client.basicDetails}</small></div>
    <span class="permission-required">${t.client.requiredAccess}</span>
  </div>`;
  if (consent) return html`${basic}${settings.map(setting => setting.markup)}`;
  const management = new Set(["folders", "labels"]);
  return html`<div class="permission-controls">
    <div class="permission-section">
      <h3>${t.client.mailPermissions}</h3>
      ${basic}
      ${settings.filter(setting => !management.has(setting.group)).map(setting => setting.markup)}
    </div>
    <div class="permission-section">
      <h3>${t.client.mailboxManagement}</h3>
      ${settings.filter(setting => management.has(setting.group)).map(setting => setting.markup)}
    </div>
  </div>`;
}

export function permissionScriptCopy(copy: Messages["client"]) {
  return JSON.stringify({
    on: copy.enableGroup, off: copy.disableGroup, keep: copy.partial, only: copy.onlyFolders, except: copy.exceptFolders,
    remove: copy.removeFolder, loading: copy.loadingFolders, failed: copy.failedFolders, more: copy.moreFolders, retry: copy.retryFolders,
    noFolders: copy.noFolders, noMatches: copy.noFolderMatches, selected: copy.selectedFolders("{count}"), unavailable: copy.unavailable,
    unsaved: copy.unsaved, gmailFolders: copy.gmailFolders, sharedFolders: copy.sharedFolders,
    folderNameLimit: copy.folderNameLimit, requireConfirmation: copy.requireConfirmation,
    recipients: copy.onlyRecipients, senders: copy.onlySenders,
    accountLimit: copy.accountLimit,
  });
}

export function clientPermissionsPage(view: BrowserView, grant: ClientGrant, accounts: PermissionAccount[], globalAvailable: readonly Scope[],
  saved: boolean, legacyConfirmSend: boolean) {
  const { t } = view;
  const copy = t.client;
  const path = `/clients/${grant.id}/permissions`;
  const covered = new Set(grant.permissions.filter(permission => permission.scope === "account.read").map(permission => permission.accountId));
  const mixed = grant.future.length > 0 && accounts.some(account => account.available.includes("account.read") && !covered.has(account.id));
  const legacy: ActionRules = { confirm: legacyConfirmSend ? ["send", "purge"] : ["purge"] };
  const globalActions = grant.folderPolicy.actions?.global ?? legacy;
  return layout(view, copy.edit, html`
    <form class="permissions-editor" method="post" action="${path}" data-permission-copy="${permissionScriptCopy(copy)}">
      ${hidden("csrf", view.owner!.csrf)}${hidden("revision", String(grant.revision))}${hidden("updated_at", String(grant.updatedAt))}
      ${hidden("action_policy", "on")}
      ${hidden("permissions_mode", "bulk")}${hidden("account_snapshot", JSON.stringify(accounts.map(account => [account.id, account.auth_version])))}
      <header class="permissions-heading">
        <div class="permission-title">
          <a href="/#clients-heading">${t.client.list}</a>
          <h1>${copy.edit}</h1>
          <p>${grant.name}</p>
        </div>
        <div class="permission-save">
          <p role="status" data-permission-status>${saved ? copy.saved : ""}</p>
          <div class="permission-buttons">
            <button class="button--danger" type="button" data-delete-dialog aria-controls="delete-authorization" aria-haspopup="dialog">${copy.deleteAuthorization}</button>
            <button class="button--primary" type="submit">${copy.savePermissions}</button>
          </div>
        </div>
      </header>
      <nav class="permission-accounts" aria-labelledby="permission-mailboxes">
        <h2 id="permission-mailboxes">${t.account.list}</h2>
        <ul class="permission-account-list">
          <li><button type="button" class="permission-mailbox permission-mailbox--global" aria-controls="global-permissions" data-permission-tab="global-permissions">
            <span class="permission-global-icon" aria-hidden="true"></span><span><strong>${t.auth.globalPermissions}</strong></span></button></li>
          ${accounts.map(account => html`<li><button type="button" class="permission-mailbox" aria-controls="account-${account.id}"
            data-permission-tab="account-${account.id}">${providerMark(account.provider)}
            <span><strong>${account.address}</strong><small>${t.providers[account.provider]}</small></span></button></li>`)}
        </ul>
      </nav>
      <div class="permissions-form">
        <section class="permission-panel" id="global-permissions" data-permission-panel>
          <header class="permission-panel-heading">
            <h2>${t.auth.globalPermissions}</h2>
            <div class="permission-account-settings">
              ${hidden("all_accounts_mode", mixed ? "keep" : "edit")}
              <label class="check"><input type="checkbox" name="all_accounts" value="yes" data-allow-all
                ${grant.future.length && !mixed ? "checked" : ""}>${copy.allAccountAccess}</label>
            </div>
          </header>
          ${permissionSettings(view, "global:", globalAvailable, new Set(grant.global), grant.folderPolicy.global ?? {}, globalActions)}
        </section>
        ${accounts.map((account, index) => {
          const current = grant.permissions.filter(permission => permission.accountId === account.id);
          const { available, globalRules } = account;
          const inherits = current.some(permission => permission.inherits);
          return html`<section class="permission-panel" id="account-${account.id}" data-permission-panel data-account>
            <header class="permission-panel-heading">
              <h2>${account.address}</h2>
              <div class="permission-account-settings">
                <label class="check permission-enabled"><input type="checkbox" name="${index}:enabled" value="on" data-available="${available.length ? "yes" : "no"}"
                  ${current.length ? "checked" : ""} ${available.length ? "" : "disabled"}>${copy.accountAccess}</label>
                <label class="check permission-inherit"><input type="checkbox" name="${index}:inherit" value="on"
                  ${inherits ? "checked" : ""} ${available.length ? "" : "disabled"}>${t.auth.useGlobal}</label>
                <input type="hidden" name="${index}:custom" value="on" data-all-accounts-custom disabled>
              </div>
            </header>
            ${permissionSettings(view, `${index}:`, available, new Set(current.map(permission => permission.scope)),
              inherits ? globalRules : grant.folderPolicy.accounts?.[account.id] ?? {},
              inherits ? globalActions : grant.folderPolicy.actions?.accounts[account.id] ?? legacy, account, globalRules, undefined, account.accountPolicy)}
          </section>`;
        })}
      </div>
    </form>
    ${deleteDialog(view, "delete-authorization", `/clients/${grant.id}/revoke`, copy.deleteAuthorization, copy.deleteAuthorizationDetail(grant.name))}`, "permissions");
}

export function accountPage(view: BrowserView, accounts: AccountSummary[], rows: ClientAccount[]) {
  const t = view.t;
  const mailboxes = accounts.filter(account => account.status !== "disabled");
  return layout(view, t.account.homeTitle, html`
    <h1 class="home-sr-only">${t.account.homeTitle}</h1>
    <section aria-labelledby="accounts-heading">
      <header class="home-section-heading">
        <h2 id="accounts-heading">${t.account.list}</h2>
        <a class="button button--primary home-add" href="/accounts/new"><span class="home-add-icon" aria-hidden="true"></span>${t.account.add}</a>
      </header>
      <ul class="home-list">
        ${mailboxes.length ? mailboxes.map(account => accountEntry(view, account)) : html`<li class="home-empty">${t.account.empty}</li>`}
      </ul>
    </section>
    <section aria-labelledby="clients-heading">
      <h2 id="clients-heading">${t.client.list}</h2>
      <ul class="home-list">${clientEntries(view, accounts, rows)}</ul>
    </section>`, "home");
}

export function newAccountPage(view: BrowserView, provider: ProviderKind, providerScopes: SetupScopes, setup?: AccountSetup) {
  const copy = view.t.account;
  const policy = setup?.policy ?? initialPolicy;
  const available = [...new Set(Object.values(providerScopes).flat())];
  const groups = Object.fromEntries(providerKinds.map(item => [item, availableGroups(providerScopes[item]).map(({ group }) => group)]));
  return layout(view, copy.add, html`
    <header class="account-wizard-heading"><a class="settings-back" href="/#accounts-heading">${copy.list}</a><h1>${copy.add}</h1></header>
    <form class="account-wizard account-setup-permissions" method="post" action="/accounts/new"
      data-account-wizard data-standalone-permissions data-permission-copy="${permissionScriptCopy(view.t.client)}"
      data-wizard-groups="${JSON.stringify(groups)}" data-wizard-start="${setup ? "permissions" : "connection"}">
      ${hidden("csrf", view.owner!.csrf)}${hidden("permissions_mode", "account")}${hidden("action_policy", "on")}
      <ol class="account-wizard-steps">
        <li data-wizard-indicator="connection" aria-current="step"><span aria-hidden="true">1</span>${copy.connectionSetup}</li>
        <li data-wizard-indicator="permissions"><span aria-hidden="true">2</span>${copy.choosePermissions}</li>
      </ol>
      <div class="account-wizard-content">
        <section class="wizard-connection" data-wizard-step="connection" aria-labelledby="connection-step-heading">
          <h2 id="connection-step-heading" tabindex="-1">${copy.connectionSetup}</h2>
          <fieldset class="wizard-provider-options">
            <legend>${copy.provider}</legend>
            <div class="wizard-providers">
              ${providerKinds.map(item => html`<label>
                <input type="radio" name="provider" value="${item}" ${item === provider ? "checked" : ""}>
                <span>${providerMark(item)}${view.t.providers[item]}</span>
              </label>`)}
            </div>
          </fieldset>
          <label class="wizard-email">${copy.email}<input name="address" type="email" autocomplete="email" autocapitalize="none"
            value="${setup?.address ?? ""}" spellcheck="false" maxlength="254" required></label>
          <fieldset class="wizard-imap" data-wizard-imap ${provider === "imap" ? "" : "disabled hidden"}>
            ${imapFields(copy)}
          </fieldset>
        </section>
        <section class="wizard-permissions" data-wizard-step="permissions" aria-labelledby="permission-step-heading" hidden>
          <h2 id="permission-step-heading" tabindex="-1">${copy.choosePermissions}</h2>
          ${permissionSettings(view, "mailbox:", available, new Set(policy.scopes), policy.folders, policy.actions)}
        </section>
        <footer class="account-wizard-footer">
          <p class="form-error" role="alert" data-wizard-error ${setup ? "" : "hidden"}>${setup?.message ?? ""}</p>
          <div class="account-wizard-actions">
            <a class="button wizard-cancel" href="/#accounts-heading">${copy.cancel}</a>
            <button type="button" data-wizard-back hidden>${copy.back}</button>
            <button type="submit" data-wizard-next class="button--primary">${copy.next}</button>
            <button type="submit" data-wizard-connect class="button--primary" hidden>${copy.connect}</button>
          </div>
        </footer>
      </div>
    </form>`, "wizard");
}

export function outlookDevicePage(view: BrowserView, id: string, code: string, url: string, pending = false) {
  const copy = view.t.account;
  const device = view.t.outlookDevice;
  return layout(view, copy.addProvider(view.t.providers.outlook), html`
    <p>${device.instructions}</p>
    <p><code class="device-code">${code}</code></p>
    <a class="button" href="${url}" target="_blank" rel="noopener noreferrer">${device.open}</a>
    ${pending ? html`<p role="status">${device.pending}</p>` : ""}
    <form method="post" action="/auth/outlook/device">
      ${hidden("csrf", view.owner!.csrf)}${hidden("flow", id)}
      <div class="form-actions">
        <button type="submit" class="button--primary">${device.finish}</button>
        <button name="decision" value="cancel" type="submit">${copy.cancel}</button>
      </div>
    </form>`);
}
