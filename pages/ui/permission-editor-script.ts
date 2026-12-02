export const permissionEditorScript = `(() => {
  const editor = document.querySelector(".permissions-editor");
  const standalone = document.querySelector("[data-standalone-permissions]");
  const form = standalone ?? editor ?? document.querySelector(".consent-form");
  if (!form) return;
  const permissionMenus = new Map();
  let openedMenu;
  const restricted = value => value === "only" || value === "except";
  const sendRestricted = value => value === "recipients" || value === "senders";
  document.addEventListener("pointerdown", event => {
    if (openedMenu && !openedMenu.wrapper.contains(event.target)) openedMenu.close();
  });
  const panels = Array.from(form.querySelectorAll("[data-permission-panel]"));
  const tabs = Array.from(form.querySelectorAll("[data-permission-tab]"));
  const global = panels[0];
  const stateKey = "mailcp-permission-panel:" + location.pathname;
  const copy = JSON.parse(form.dataset.permissionCopy);
  const folderPages = new Map();
  const directoryEditors = new Map();
  const saveStatus = form.querySelector("[data-permission-status]");
  const allowAll = form.querySelector("[data-allow-all]");
  const individualAccess = new Map();
  const savedMessage = saveStatus?.textContent;
  const formValues = () => JSON.stringify(Array.from(new FormData(form)));
  let savedValues;

  const deleteButton = form.querySelector("[data-delete-dialog]");
  if (deleteButton) {
    const dialog = document.getElementById(deleteButton.getAttribute("aria-controls"));
    deleteButton.addEventListener("click", () => dialog.showModal());
    dialog.querySelector("[data-cancel-delete]").addEventListener("click", () => dialog.close());
  }

  function updateSaveStatus() {
    if (!saveStatus || saveStatus.hasAttribute("data-save-error")) return;
    const changed = formValues() !== savedValues;
    saveStatus.textContent = changed ? copy.unsaved : savedMessage;
    saveStatus.toggleAttribute("data-unsaved", changed);
  }

  function initAliasEditor(editor) {
    const aliases = editor.querySelector('input[name="aliases"]');
    const rows = editor.querySelector("[data-alias-rows]");
    const add = editor.querySelector("[data-alias-add]");
    const template = editor.querySelector("template");

    function sync() {
      const addresses = [...rows.querySelectorAll("[data-alias-address]")].map(input => input.value.trim()).filter(Boolean);
      aliases.value = addresses.join("\\n");
      add.disabled = rows.children.length >= 20;
      updateSaveStatus();
    }

    add.addEventListener("click", () => {
      const row = template.content.firstElementChild.cloneNode(true);
      rows.append(row);
      sync();
      row.querySelector("[data-alias-address]").focus();
    });
    rows.addEventListener("input", sync);
    rows.addEventListener("click", event => {
      const remove = event.target.closest("[data-alias-remove]");
      if (!remove) return;
      const row = remove.closest("li");
      const adjacent = row.nextElementSibling ?? row.previousElementSibling;
      row.remove();
      sync();
      (adjacent?.querySelector("[data-alias-address]") ?? add).focus();
    });
    add.disabled = rows.children.length >= 20;
  }

  function folderChip(name, labelText, removeEntry) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = labelText;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", copy.remove + " " + name);
    remove.addEventListener("click", removeEntry);
    item.append(label, remove);
    return item;
  }

  function showPanel(id) {
    if (!panels.some(panel => panel.id === id)) id = global.id;
    for (const panel of panels) panel.hidden = panel.id !== id;
    for (const tab of tabs) tab.setAttribute("aria-pressed", String(tab.dataset.permissionTab === id));
    try { sessionStorage.setItem(stateKey, id); } catch { /* The page still works without browser storage. */ }
  }

  function initPanelNavigation() {
    if (!tabs.length) return;
    let selected = global.id;
    try { selected = sessionStorage.getItem(stateKey) || selected; } catch { /* Use the default panel. */ }
    showPanel(selected);
    editor.classList.add("permission-tabs-ready");
    for (const tab of tabs) tab.addEventListener("click", () => {
      openedMenu?.close();
      showPanel(tab.dataset.permissionTab);
      const panel = document.getElementById(tab.dataset.permissionTab);
      if (panel.getBoundingClientRect().top < editor.querySelector(".permissions-heading").getBoundingClientRect().bottom) {
        panel.scrollIntoView({ block: "start" });
      }
    });
    form.addEventListener("invalid", event => {
      const panel = event.target.closest("[data-permission-panel]");
      if (panel?.hidden) showPanel(panel.id);
    }, true);
  }

  function initPermissionMenu(select) {
    const wrapper = select.parentElement;
    const trigger = document.createElement("button");
    const list = document.createElement("div");
    trigger.type = "button";
    trigger.className = "permission-menu-trigger";
    trigger.id = select.id + "-trigger";
    trigger.setAttribute("aria-labelledby", select.id + "-label " + trigger.id);
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-controls", select.id + "-options");
    trigger.setAttribute("aria-expanded", "false");
    list.id = select.id + "-options";
    list.className = "permission-menu-options";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-labelledby", select.id + "-label");
    list.hidden = true;

    function close(focus = false) {
      list.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      if (openedMenu === menu) openedMenu = undefined;
      if (focus && !trigger.disabled) trigger.focus();
    }

    function update(label) {
      trigger.textContent = label ?? select.selectedOptions[0]?.textContent;
      trigger.disabled = select.disabled;
      close();
    }

    function open() {
      openedMenu?.close();
      openedMenu = menu;
      list.replaceChildren(...Array.from(select.options).filter(option => !option.hidden).map(option => {
        const button = document.createElement("button");
        button.type = "button";
        button.tabIndex = -1;
        button.textContent = option.textContent;
        button.dataset.value = option.value;
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(option.selected));
        button.addEventListener("click", () => {
          select.value = option.value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
          close(true);
        });
        return button;
      }));
      list.hidden = false;
      wrapper.removeAttribute("data-menu-above");
      wrapper.toggleAttribute("data-menu-above", list.getBoundingClientRect().bottom > innerHeight
        && trigger.getBoundingClientRect().top > list.offsetHeight);
      trigger.setAttribute("aria-expanded", "true");
      (list.querySelector('[aria-selected="true"]') ?? list.firstElementChild)?.focus();
    }

    const menu = { wrapper, close, update };
    select.hidden = true;
    wrapper.append(trigger, list);
    trigger.addEventListener("click", () => { if (list.hidden) open(); else close(); });
    trigger.addEventListener("keydown", event => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        open();
      }
    });
    list.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); close(true); return; }
      if (event.key === "Tab") { close(true); return; }
      const options = Array.from(list.children);
      const index = options.indexOf(document.activeElement);
      const next = { ArrowDown: (index + 1) % options.length, ArrowUp: (index + options.length - 1) % options.length,
        Home: 0, End: options.length - 1 }[event.key];
      if (next !== undefined) { event.preventDefault(); options[next]?.focus(); }
    });
    permissionMenus.set(select, menu);
    update();
  }

  function selectedScopes(setting) {
    const value = setting.querySelector("[data-group-control]").value;
    const partial = setting.querySelector("[data-scope-partial]");
    const limited = partial && !partial.disabled;
    const scopes = value === "on" || sendRestricted(value) || restricted(value) && !limited ? setting.dataset.scopes
      : value === "keep" || restricted(value) ? setting.dataset.current : "";
    return scopes.split(" ").filter(Boolean);
  }

  function copyGlobalSettings(panel) {
    for (const setting of panel.querySelectorAll("[data-scopes]")) {
      if (!setting.dataset.scopes) continue;
      const source = global.querySelector('[data-group="' + setting.dataset.group + '"]');
      const sourceControl = source.querySelector("[data-group-control]");
      const control = setting.querySelector("[data-group-control]");
      const supported = setting.dataset.scopes.split(" ");
      const copied = sourceControl.disabled ? [] : selectedScopes(source).filter(scope => supported.includes(scope));
      const partial = copied.length > 0 && copied.length < supported.length;
      const sourceMode = sourceControl.value;
      const mode = copied.length === 0 ? "off" : restricted(sourceMode) || sendRestricted(sourceMode) ? sourceMode : partial ? "keep" : "on";
      const baseline = setting.querySelector("[data-scope-baseline]");
      baseline.value = setting.dataset.current = copied.join(" ");
      baseline.disabled = !partial;
      control.querySelector('option[value="keep"]').hidden = !partial;
      control.value = mode;
      const partialField = setting.querySelector("[data-scope-partial]");
      if (partialField) partialField.disabled = !partial;
      const confirm = setting.querySelector("[data-action-confirm]");
      confirm.checked = source.querySelector("[data-action-confirm]")?.checked ?? false;
      if (control.matches("[data-send-mode]")) {
        for (const field of setting.querySelectorAll("[data-send-recipients]")) {
          field.value = field.closest("[data-send-fields]").dataset.sendFields === "recipients"
            ? source.querySelector("[data-send-recipients]")?.value ?? "" : "";
        }
      }
      const destinationRule = setting.querySelector("[data-folder-rule]");
      const sourceRule = source.querySelector("[data-folder-rule]");
      if (!destinationRule || !sourceRule) continue;
      const roles = restricted(mode) ? Array.from(sourceRule.querySelectorAll("[data-folder-role]:checked"), input => input.value) : [];
      const names = restricted(mode) ? JSON.parse(sourceRule.querySelector("[data-folder-names]").value) : [];
      const accountPicker = destinationRule.querySelector("[data-folder-account]");
      const legacy = restricted(mode) && !roles.length && !names.length && sourceRule.querySelector("[data-folder-legacy]")?.value === "on";
      directoryEditors.get(destinationRule.querySelector("[data-portable-folders]"))({ roles, names });
      directoryEditors.get(accountPicker)(legacy ? JSON.parse(accountPicker.dataset.legacyFolders) : []);
    }
  }

  function syncInheritedPermissions() {
    const groups = new Map();
    for (const setting of global.querySelectorAll("[data-scopes]")) {
      const control = setting.querySelector("[data-group-control]");
      const value = control.value;
      syncPicker(setting, control.disabled);
      if (control.disabled) continue;
      const roles = Array.from(setting.querySelectorAll("[data-folder-role]:checked"), input => copy.sharedFolders[input.value]);
      const names = JSON.parse(setting.querySelector("[data-folder-names]")?.value ?? "[]");
      groups.set(setting.dataset.group, { value, folders: [...roles, ...names], scopes: new Set(selectedScopes(setting)),
        confirmation: setting.querySelector("[data-action-confirm]")?.checked });
    }
    for (const panel of panels.slice(1)) {
      const account = panel.querySelector(".permission-enabled input");
      const inherited = panel.querySelector(".permission-inherit input");
      const available = account.dataset.available === "yes";
      const coveredByAll = available && allowAll.checked;
      if (coveredByAll && !individualAccess.has(account)) {
        individualAccess.set(account, { checked: account.checked, inherits: inherited.checked });
        if (!account.checked) inherited.checked = true;
        account.checked = true;
      } else if (!coveredByAll && individualAccess.has(account)) {
        const prior = individualAccess.get(account);
        account.checked = prior.checked;
        if (!prior.checked) inherited.checked = prior.inherits;
        individualAccess.delete(account);
      }
      const enabled = available && account.checked;
      account.disabled = !available || coveredByAll;
      inherited.disabled = !enabled;
      panel.querySelector("[data-all-accounts-custom]").disabled = !coveredByAll || inherited.checked;
      for (const setting of panel.querySelectorAll("[data-scopes]")) {
        const unavailable = !enabled || inherited.checked || !setting.dataset.scopes;
        setting.querySelector("[data-group-control]").disabled = unavailable;
        syncPicker(setting, unavailable);
        const globalGroup = groups.get(setting.dataset.group);
        const scopes = setting.dataset.scopes.split(" ").filter(Boolean);
        const count = scopes.filter(scope => globalGroup?.scopes.has(scope)).length;
        const value = !scopes.length ? "unavailable"
          : count && (restricted(globalGroup.value) || sendRestricted(globalGroup.value)) ? globalGroup.value
          : count === 0 ? "off" : count < scopes.length ? "keep" : "on";
        const output = setting.querySelector("[data-global-preview]");
        output.textContent = copy[value];
        output.dataset.state = value;
        const details = restricted(value) ? [...globalGroup.folders] : [];
        const accountMode = setting.dataset.accountMode;
        if (count && accountMode) {
          const accountFolders = JSON.parse(setting.dataset.accountFolders);
          details.push([copy.accountLimit, copy[accountMode], ...accountFolders].join(" · "));
        }
        if (count && (globalGroup.confirmation || setting.hasAttribute("data-account-confirm"))) details.push(copy.requireConfirmation);
        if (details.length) {
          const detail = document.createElement("small");
          detail.textContent = details.join(" · ");
          output.append(detail);
        }
      }
    }
  }

  function syncSendFields(row, mode) {
    for (const fields of row.querySelectorAll("[data-send-fields]")) {
      fields.hidden = fields.dataset.sendFields !== mode;
      for (const field of fields.querySelectorAll("[data-send-recipients]")) field.disabled = fields.hidden;
    }
  }

  function syncPicker(setting, disabled, unavailable = !setting.dataset.scopes) {
    const control = setting.querySelector("[data-group-control]");
    control.closest(".permission-status").dataset.state = unavailable ? "unavailable" : control.value;
    permissionMenus.get(control)?.update(unavailable ? copy.unavailable : undefined);
    const inactive = disabled || control.value === "off";
    const confirm = setting.querySelector("[data-action-confirm]");
    if (confirm) confirm.disabled = inactive;
    if (control.matches("[data-send-mode]")) syncSendFields(setting, inactive ? "off" : control.value);
    const picker = setting.querySelector("[data-folder-rule]");
    if (!picker) return;
    picker.hidden = disabled || !restricted(control.value);
    for (const input of picker.querySelectorAll("[data-folder-value], [data-folder-role], [data-folder-legacy], [data-folder-names]")) {
      input.disabled = picker.hidden;
    }
  }

  function initStandardFolders(picker) {
    const input = picker.querySelector("[data-folder-names]");
    const entry = picker.querySelector("[data-folder-name-input]");
    const add = picker.querySelector("[data-folder-name-add]");
    const chips = picker.querySelector("[data-folder-name-chips]");
    const status = picker.querySelector("[data-folder-name-status]");
    const note = picker.querySelector("[data-folder-legacy-note]");
    const legacy = note?.querySelector("[data-folder-legacy]");
    let names = JSON.parse(input.value);

    function syncLegacy() {
      if (note) note.hidden = legacy.value !== "on" || names.length > 0 || Boolean(picker.querySelector("[data-folder-role]:checked"));
    }

    function renderNames() {
      input.value = JSON.stringify(names);
      chips.hidden = !names.length;
      chips.replaceChildren(...names.map(name => folderChip(name, name, () => {
        names = names.filter(selected => selected !== name);
        syncNames();
        entry.focus();
      })));
      syncLegacy();
    }

    function syncNames() {
      status.textContent = "";
      delete status.dataset.error;
      renderNames();
      if (editor && !standalone) syncInheritedPermissions();
      updateSaveStatus();
    }

    function addName() {
      const name = entry.value.trim().normalize("NFC");
      if (!name) return true;
      if (!names.includes(name) && names.length >= 100) {
        status.textContent = copy.folderNameLimit;
        status.dataset.error = "";
        return false;
      }
      if (!names.includes(name)) names.push(name);
      entry.value = "";
      syncNames();
      return true;
    }

    add.addEventListener("click", () => { addName(); entry.focus(); });
    entry.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      addName();
    });
    form.addEventListener("submit", event => {
      if (event.submitter?.value !== "deny" && !input.disabled && !addName()) event.preventDefault();
    });
    picker.addEventListener("change", syncLegacy);
    note?.querySelector("[data-clear-legacy]").addEventListener("click", () => {
      legacy.value = "off";
      syncLegacy();
      picker.querySelector("[data-folder-role]").focus();
      updateSaveStatus();
    });
    renderNames();
    directoryEditors.set(picker, value => {
      names = value.names;
      for (const input of picker.querySelectorAll("[data-folder-role]")) input.checked = value.roles.includes(input.value);
      entry.value = "";
      renderNames();
    });
  }

  function initPicker(rule) {
    const input = rule.querySelector("[data-folder-value]");
    const chips = rule.querySelector("[data-folder-chips]");
    const picker = rule.querySelector("[data-folder-picker]");
    const { folderAccount: accountId, provider } = rule.dataset;
    const search = rule.querySelector("[data-folder-search]");
    const choices = rule.querySelector("[data-folder-options]");
    const more = rule.querySelector("[data-folder-more]");
    const status = rule.querySelector("[data-folder-status]");
    const count = rule.querySelector("[data-folder-count]");
    const gmailOrder = Object.keys(copy.gmailFolders);
    let selected = JSON.parse(input.value);
    let loading = false;
    let failed = false;

    function folderName(name) {
      return provider === "gmail" && Object.hasOwn(copy.gmailFolders, name) ? copy.gmailFolders[name] : name;
    }

    function renderChips() {
      input.value = JSON.stringify(selected);
      count.textContent = copy.selected.replace("{count}", String(selected.length));
      const entries = selected.map(folder => folderChip(folder.name, folderName(folder.name), () => {
        selected = selected.filter(entry => entry.id !== folder.id);
        renderChips();
        syncChecks();
        updateSaveStatus();
        picker.querySelector("summary").focus();
      }));
      chips.hidden = !entries.length;
      chips.replaceChildren(...entries);
    }

    function syncChecks() {
      const chosen = new Set(selected.map(folder => folder.id));
      for (const check of choices.querySelectorAll("input")) {
        check.checked = chosen.has(check.value);
        check.disabled = !check.checked && selected.length >= 100;
      }
    }

    function renderOptions() {
      const page = folderPages.get(accountId);
      const query = search.value.trim().toLowerCase();
      const results = (page?.folders ?? []).filter(folder =>
        folder.name.toLowerCase().includes(query) || folderName(folder.name).toLowerCase().includes(query));
      if (provider === "gmail") {
        const order = name => gmailOrder.includes(name) ? gmailOrder.indexOf(name) : gmailOrder.length;
        results.sort((left, right) => order(left.name) - order(right.name));
      }
      choices.replaceChildren(...results.map(folder => {
        const item = document.createElement("li");
        const label = document.createElement("label");
        const check = document.createElement("input");
        check.type = "checkbox";
        check.value = folder.id;
        const name = document.createElement("span");
        name.textContent = folderName(folder.name);
        check.addEventListener("change", () => {
          if (check.checked && selected.length < 100) {
            selected.push(folder);
          } else {
            selected = selected.filter(entry => entry.id !== folder.id);
          }
          renderChips();
          syncChecks();
          updateSaveStatus();
        });
        label.append(check, name);
        item.append(label);
        return item;
      }));
      choices.hidden = !results.length;
      syncChecks();
      renderFeedback(results.length);
    }

    function renderFeedback(count) {
      const page = folderPages.get(accountId);
      more.hidden = !failed && !page?.cursor;
      more.disabled = loading;
      more.textContent = failed ? copy.retry : copy.more;
      status.textContent = loading ? copy.loading : failed ? copy.failed : count ? "" :
        search.value.trim() ? copy.noMatches : copy.noFolders;
    }

    async function loadFolders(next = false) {
      const page = folderPages.get(accountId) ?? { folders: [] };
      if (loading || page.loaded && !next && !failed) {
        renderOptions();
        return;
      }
      loading = true;
      failed = false;
      renderFeedback(choices.children.length);
      try {
        const url = "/api/admin/accounts/" + encodeURIComponent(accountId) + "/permission-folders" + (page.cursor ? "?cursor=" + encodeURIComponent(page.cursor) : "");
        const response = await fetch(url);
        if (!response.ok) throw new Error();
        const data = await response.json();
        const latest = folderPages.get(accountId);
        if (!latest || latest.cursor === page.cursor) {
          const folders = new Map([...(latest ?? page).folders, ...data.folders].map(folder => [folder.id, folder]));
          folderPages.set(accountId, { loaded: true, folders: [...folders.values()], cursor: data.cursor });
        }
      } catch {
        failed = true;
      } finally {
        loading = false;
        renderOptions();
      }
    }

    search.addEventListener("input", renderOptions);
    search.addEventListener("keydown", event => { if (event.key === "Enter") event.preventDefault(); });
    more.addEventListener("click", () => loadFolders(true));
    picker.addEventListener("toggle", () => { if (picker.open) loadFolders(); });
    renderChips();
    renderOptions();
    directoryEditors.set(rule, folders => {
      selected = folders;
      renderChips();
      syncChecks();
    });
  }

  for (const picker of form.querySelectorAll("[data-portable-folders]")) initStandardFolders(picker);
  for (const picker of form.querySelectorAll("[data-folder-account]")) initPicker(picker);
  for (const select of form.querySelectorAll("[data-group-control]")) initPermissionMenu(select);

  if (standalone) {
    const aliasEditor = form.querySelector("[data-alias-editor]");
    if (aliasEditor) initAliasEditor(aliasEditor);
    const settings = [...form.querySelectorAll("[data-scopes]")];
    const wizard = form.matches("[data-account-wizard]");
    const wizardGroups = wizard ? JSON.parse(form.dataset.wizardGroups) : undefined;
    const imapSection = form.querySelector("[data-wizard-imap]");
    const smtpToggle = form.querySelector("[data-smtp-enabled]");
    const smtpFields = form.querySelector("[data-smtp-fields]");
    const address = wizard ? form.elements.address : undefined;

    function sync() {
      const provider = wizard ? form.elements.provider.value : smtpToggle ? "imap" : undefined;
      if (imapSection) imapSection.hidden = imapSection.disabled = provider !== "imap";
      if (smtpFields) smtpFields.disabled = !smtpToggle.checked;
      for (const select of form.querySelectorAll("[data-mail-encryption]")) {
        const port = select.closest(".mail-server-grid").querySelector("[data-mail-port]");
        port.placeholder = select.value === "starttls" ? port.dataset.starttlsPort : port.dataset.tlsPort;
      }
      for (const row of settings) {
        const group = row.dataset.group;
        const unavailable = !row.dataset.scopes || (wizardGroups && !wizardGroups[provider].includes(group))
          || (group === "send" && provider === "imap" && !smtpToggle.checked);
        row.querySelector("[data-group-control]").disabled = unavailable;
        row.toggleAttribute("data-group-unavailable", unavailable);
        syncPicker(row, unavailable, unavailable);
      }
    }

    if (wizard) {
      const steps = [...form.querySelectorAll("[data-wizard-step]")];
      const indicators = [...form.querySelectorAll("[data-wizard-indicator]")];
      const back = form.querySelector("[data-wizard-back]");
      const next = form.querySelector("[data-wizard-next]");
      const connect = form.querySelector("[data-wizard-connect]");
      const error = form.querySelector("[data-wizard-error]");
      let current;
      const showStep = (step, focus = false) => {
        current = step;
        openedMenu?.close();
        for (const pane of steps) pane.hidden = pane.dataset.wizardStep !== step;
        for (const indicator of indicators) {
          if (indicator.dataset.wizardIndicator === step) indicator.setAttribute("aria-current", "step");
          else indicator.removeAttribute("aria-current");
        }
        back.hidden = step === "connection";
        next.disabled = next.hidden = step === "permissions";
        connect.disabled = connect.hidden = step === "connection";
        if (focus) {
          steps.find(pane => !pane.hidden).querySelector("h2").focus({ preventScroll: true });
          window.scrollTo(0, 0);
        }
      };
      const syncUsernames = () => {
        for (const field of form.querySelectorAll("[data-mail-user]")) field.placeholder = address.value.trim();
      };
      showStep(form.dataset.wizardStart);
      syncUsernames();
      address.addEventListener("input", syncUsernames);
      form.addEventListener("invalid", event => {
        const pane = event.target.closest("[data-wizard-step]");
        if (pane?.hidden) showStep(pane.dataset.wizardStep);
      }, true);
      back.addEventListener("click", () => {
        error.hidden = true;
        showStep("connection", true);
      });
      form.addEventListener("submit", event => {
        if (event.defaultPrevented) return;
        error.hidden = true;
        if (current === "connection") {
          event.preventDefault();
          showStep("permissions", true);
        }
      });
    } else initPanelNavigation();

    sync();
    savedValues = formValues();
    form.addEventListener("change", () => { sync(); updateSaveStatus(); });
    form.addEventListener("input", updateSaveStatus);
    return;
  }

  if (!editor) {
    function syncConsent() {
      for (const panel of panels) {
        const inherited = panel.querySelector(".consent-inherit input")?.checked;
        for (const setting of panel.querySelectorAll("[data-scopes]")) {
          const unavailable = !setting.dataset.scopes || setting.hasAttribute("data-permission-future") && !allowAll.checked;
          const disabled = unavailable || inherited === true;
          setting.querySelector("[data-group-control]").disabled = disabled;
          syncPicker(setting, disabled, unavailable);
        }
      }
    }
    form.addEventListener("change", event => {
      if (event.target.matches(".consent-inherit input") && !event.target.checked) {
        copyGlobalSettings(event.target.closest("[data-permission-panel]"));
      }
      if (event.target.matches("[data-allow-all], [data-group-control], .consent-inherit input")) syncConsent();
    });
    syncConsent();
    return;
  }

  const allMode = global.querySelector('input[name="all_accounts_mode"]');
  allowAll.indeterminate = allMode.value === "keep";
  initPanelNavigation();
  editor.addEventListener("change", event => {
    if (!event.target.matches("[data-allow-all], [data-group-control], [data-folder-role], [data-action-confirm], .permission-enabled input, .permission-inherit input")) return;
    if (event.target === allowAll) allMode.value = "edit";
    if (event.target.matches(".permission-inherit input") && !event.target.checked) copyGlobalSettings(event.target.closest("[data-permission-panel]"));
    syncInheritedPermissions();
    updateSaveStatus();
  });
  editor.addEventListener("input", event => {
    if (event.target.matches("[data-send-recipients]")) updateSaveStatus();
  });
  syncInheritedPermissions();
  savedValues = formValues();
})();`;
