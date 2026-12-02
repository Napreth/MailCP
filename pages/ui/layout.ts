import { html } from "hono/html";
import type { BrowserView } from "../../src/admin/i18n.ts";

type Markup = ReturnType<typeof html>;

export function hidden(name: string, value: string) {
  return html`<input type="hidden" name="${name}" value="${value}">`;
}

function headerActions({ locale, t, languages, owner }: BrowserView) {
  const activeLanguage = languages.find(language => language.locale === locale)?.label;
  const name = owner?.identity_display_name || t.header.account;
  return html`
    <div class="header-actions">
      <details class="header-menu language-menu" name="header-menu">
        <summary aria-label="${t.header.language} · ${activeLanguage}">${activeLanguage}</summary>
        <div class="header-menu-panel">
          ${languages.map(option => html`
            <a class="header-menu-item" href="${option.href}" lang="${option.locale}" hreflang="${option.locale}"
              aria-current="${option.locale === locale ? "true" : "false"}">${option.label}</a>`)}
        </div>
      </details>
      ${owner ? html`
        <details class="header-menu account-menu" name="header-menu">
          <summary title="${name}"><span class="header-account-name">${name}</span></summary>
          <div class="header-menu-panel">
            <form method="post" action="/auth/logout">${hidden("csrf", owner.csrf)}
              <button type="submit" class="header-menu-item">${t.header.signOut}</button>
            </form>
          </div>
        </details>` : ""}
    </div>`;
}

export function layout(view: BrowserView, title: string, body: Markup, page: "form" | "home" | "detail" | "consent" | "permissions" | "wizard" | "approval" = "form") {
  return html`<!doctype html>
  <html lang="${view.locale}"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · MailCP</title>
  <style>
    :root {
      color-scheme: light dark;
      font: 15px/1.45 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
      --accent: #f38020;
      --accent-line: #df741d;
      --accent-hover: #ff933c;
      --accent-text: #934908;
      --accent-surface: #fff2e6;
      --page: #f7f7f8;
      --surface: #fff;
      --hover: #f5f5f6;
      --line: #e2e2e4;
      --input-line: #bdbdc2;
      --ink: #242428;
      --muted: #616166;
      --danger: #a4262c;
      --danger-line: #e4afb3;
      --danger-hover: #fff0f1;
      --good: #246845;
      --warning: #9d620c;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --accent-text: #ffb97d;
        --accent-surface: #39291f;
        --page: #1c1c20;
        --surface: #252529;
        --hover: #303036;
        --line: #424249;
        --input-line: #6b6b74;
        --ink: #f1f1f3;
        --muted: #c5c5cb;
        --danger: #ffb4b7;
        --danger-line: #91535a;
        --danger-hover: #4b292f;
        --good: #91d5aa;
        --warning: #f3c67b;
      }
    }
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; color: var(--ink); background: var(--page); }
    a { color: var(--accent-text); text-underline-offset: .15em; }
    h1, h2, form, p, dl, dd { margin: 0; }
    h1 { font-size: 1.55rem; font-weight: 650; line-height: 1.25; }
    h2 { margin-bottom: .6rem; font-size: 1.22rem; font-weight: 650; }
    input, select, textarea, button { font: inherit; }
    :focus-visible { outline: none; }
    :is(a, summary):focus-visible, label:has(:is(input[type="checkbox"], input[type="radio"]):focus-visible) {
      text-decoration: underline; text-underline-offset: .2em;
    }
    :is(input:not([type="checkbox"], [type="radio"]), select, textarea):focus {
      --field-border: var(--accent-line);
      outline: none;
    }
    .muted, small { color: var(--muted); }
    .masthead { border-bottom: 1px solid var(--line); background: var(--surface); }
    .masthead-inner, .page { width: min(calc(100% - 2.5rem), 65rem); margin-inline: auto; }
    .masthead-inner { display: flex; align-items: center; gap: .55rem; min-height: 3.5rem; }
    .brand {
      display: inline-flex; flex: none; gap: .55rem; align-items: center;
      color: inherit; font-size: 1.12rem; text-decoration: none; font-weight: 650;
    }
    .brand-mark { display: grid; width: 1.7rem; height: 1.7rem; place-items: center; background: var(--accent); color: #29180d; border-radius: 4px; }
    .envelope {
      position: relative; width: var(--envelope-width, .95rem); aspect-ratio: 1.5;
      border: 1.5px solid currentColor; border-radius: 2px; overflow: hidden;
    }
    .envelope::before {
      position: absolute; content: ""; inset: -55% auto auto 50%; width: 72%; aspect-ratio: 1;
      border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: translateX(-50%) rotate(45deg);
    }
    summary { list-style: none; cursor: pointer; }
    summary::-webkit-details-marker { display: none; }
    summary::after {
      content: ""; width: .48rem; height: .48rem; border: solid var(--muted); border-width: 0 1.5px 1.5px 0;
      transform: rotate(45deg) translateY(-2px); flex: none;
    }
    details[open] > summary::after { transform: rotate(225deg) translateY(-1px); }
    .header-actions { display: flex; align-items: center; gap: .25rem; margin-inline-start: auto; min-width: 0; }
    .header-menu { position: relative; min-width: 0; }
    .language-menu { flex: none; }
    .header-menu summary {
      display: flex; gap: .45rem; align-items: center; padding: .4rem .65rem; border-radius: 4px;
      font-size: .9rem; white-space: nowrap;
    }
    .header-menu summary:hover, .header-menu[open] > summary { background: var(--hover); }
    .header-account-name { max-width: 16rem; overflow: hidden; text-overflow: ellipsis; }
    .header-menu-panel {
      position: absolute; z-index: 3; inset: calc(100% + .35rem) 0 auto auto; min-width: 8rem; padding: .25rem;
      background: var(--surface); border: 1px solid var(--line); border-radius: 5px; box-shadow: 0 4px 14px #0003;
    }
    .header-menu:not([open]) > .header-menu-panel { display: none; }
    .header-menu-item {
      display: block; width: 100%; text-align: start; background: transparent; border: 0; padding: .45rem .7rem;
      color: inherit; text-decoration: none; white-space: nowrap; cursor: pointer; border-radius: 3px;
    }
    .header-menu-item:hover, .header-menu-item[aria-current="true"] { background: var(--accent-surface); color: var(--accent-text); }
    .page { padding-block: 1.85rem 3rem; }
    .page > section + section { margin-top: 1.55rem; }
    .page--form { max-width: 47rem; }
    .dialog { padding: 1.25rem; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); }
    .dialog > * + * { margin-top: .85rem; }
    .provider-mark {
      display: grid; place-items: center; flex: none; width: 2.05rem; height: 2.05rem;
      background: var(--accent-surface); color: var(--accent-text); border-radius: 50%; font-weight: 650;
    }
    .provider-mark img { display: block; width: 55%; height: auto; }
    .provider-mark--gmail { background: #ffe4e2; }
    .provider-mark--outlook { background: #e0ecfc; }
    .provider-mark--imap { background: var(--hover); color: var(--muted); border: 1px solid var(--line); }
    label { display: block; font-weight: 550; }
    label input:not([type="checkbox"]), label textarea, label select {
      display: block; width: 100%; min-width: 0; margin-top: .25rem; padding: .42rem .55rem; min-height: 2.3rem;
      border: 1px solid var(--field-border, var(--input-line)); border-radius: 4px; background: var(--surface); color: inherit; font-weight: 400;
    }
    textarea { resize: vertical; }
    .settings-form, .field-grid { display: grid; gap: .7rem; min-width: 0; }
    .settings-form { gap: 1rem; }
    .form-error { color: var(--danger); }
    .device-code { font-size: 1.35em; font-weight: 650; letter-spacing: .1em; }
    .field-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .full-field { grid-column: 1 / -1; }
    fieldset { margin: 0; min-width: 0; border: 1px solid var(--line); border-radius: 5px; padding: .63rem .75rem; }
    fieldset + fieldset { margin-top: .65rem; }
    .field-grid fieldset { margin: 0; }
    legend { padding-inline: .3rem; overflow-wrap: anywhere; font-weight: 600; }
    .permissions { display: flex; flex-wrap: wrap; gap: .45rem 1.25rem; }
    .check { display: flex; align-items: center; gap: .4rem; font-weight: 400; }
    .check input { margin: 0; accent-color: var(--accent); }
    button, .button {
      display: inline-flex; align-items: center; justify-content: center; min-height: 2.26rem; padding: .35rem .75rem;
      border: 1px solid var(--input-line); border-radius: 4px; background: var(--surface);
      color: var(--ink); font-weight: 600; text-decoration: none; cursor: pointer; white-space: nowrap;
    }
    button:hover, .button:hover { background: var(--hover); }
    :is(button, .button):focus-visible { text-decoration: underline; text-underline-offset: .2em; }
    button.header-menu-item { display: block; border: 0; padding: .45rem .7rem; background: transparent; text-align: start; font-weight: 400; }
    button.header-menu-item:hover { background: var(--accent-surface); }
    .button--primary { background: var(--accent); color: #23160d; border-color: var(--accent-line); }
    .button--primary:hover { background: var(--accent-hover); }
    .button--danger { border-color: var(--danger-line); color: var(--danger); }
    .button--danger:hover { background: var(--danger-hover); }
    .form-actions { display: flex; align-items: center; flex-wrap: wrap; gap: .55rem; }
    form:not(.settings-form) > .form-actions { margin-top: .85rem; }
    .page--home, body:has(.page--home) .masthead-inner { width: min(calc(100% - 3rem), 55rem); }
    .page--home { padding-top: clamp(1.3rem, 3vw, 2.5rem); }
    .page--home > section + section { margin-top: clamp(1.35rem, 3vw, 2rem); }
    .page--home h2 { margin-bottom: .65rem; font-size: 1.18rem; }
    .home-sr-only {
      position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; white-space: nowrap;
    }
    .home-section-heading {
      display: flex; align-items: center; justify-content: space-between; gap: 1rem;
      margin-bottom: .65rem;
    }
    .home-section-heading h2 { margin: 0; }
    .home-add { gap: .45rem; padding-inline: .7rem; border-radius: 7px; font-size: .88rem; }
    .home-add-icon { display: grid; place-items: center; width: .9rem; height: .9rem; }
    .home-add-icon::before, .home-add-icon::after { content: ""; grid-area: 1 / 1; background: currentColor; border-radius: 1px; }
    .home-add-icon::before { width: .8rem; height: 1.5px; }
    .home-add-icon::after { width: 1.5px; height: .8rem; }
    .home-list {
      list-style: none; padding: 0; margin: 0; border: 1px solid var(--line);
      border-radius: 12px; background: var(--surface);
    }
    .home-list > li + li { border-top: 1px solid var(--line); }
    .home-empty { padding: 1.25rem 1.05rem; color: var(--muted); font-size: .9rem; }
    .home-row {
      display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center;
      gap: .75rem; padding: .85rem 1.05rem; min-height: 4.35rem; color: inherit; text-decoration: none;
    }
    .home-row:hover { background: var(--hover); }
    .home-row::after {
      content: ""; width: .47rem; height: .47rem; border: solid var(--muted); border-width: 1.5px 1.5px 0 0;
      transform: rotate(45deg);
    }
    .home-row--grant { grid-template-columns: minmax(0, 1fr) auto; }
    .home-list > li:first-child > .home-row { border-start-start-radius: 11px; border-start-end-radius: 11px; }
    .home-list > li:last-child > .home-row { border-end-start-radius: 11px; border-end-end-radius: 11px; }
    .home-row .provider-mark, .home-client-mark { width: 2.5rem; height: 2.5rem; border-radius: 10px; }
    .home-item-name { min-width: 0; overflow-wrap: anywhere; }
    .home-item-name strong { display: block; font-size: .99rem; font-weight: 640; }
    .home-item-name small { display: block; margin-top: .12rem; font-size: .82rem; }
    .home-row-meta { display: grid; gap: .12rem; color: var(--muted); font-size: .82rem; text-align: end; }
    .page--detail { max-width: 48rem; }
    .page--approval { --approval-inset: clamp(1rem, 4vw, 1.65rem); max-width: 48rem; padding-top: clamp(1.5rem, 4vw, 3.2rem); }
    .approval-heading { display: flex; align-items: flex-end; justify-content: space-between; gap: .75rem; margin-bottom: 1rem; }
    .approval-heading > div { min-width: 0; overflow-wrap: anywhere; }
    .approval-heading h1 { font-size: clamp(1.45rem, 4vw, 1.95rem); }
    .approval-heading p { margin-top: .28rem; color: var(--muted); font-size: .88rem; }
    .approval-count { flex: none; padding-bottom: .1rem; }
    .approval-sheet { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
    .approval-scope, .approval-entry { padding: 1rem var(--approval-inset); }
    .approval-scope > * + * { margin-top: .6rem; }
    .approval-fields { display: grid; gap: .3rem; font-size: .9rem; }
    .approval-fields > div { display: grid; grid-template-columns: minmax(4.5rem, 18%) minmax(0, 1fr); gap: .55rem; }
    .approval-fields dt { color: var(--muted); overflow-wrap: anywhere; }
    .approval-fields dd { display: flex; flex-wrap: wrap; gap: .12rem .8rem; overflow-wrap: anywhere; }
    .approval-fields dd span { min-width: 0; }
    .approval-entries { list-style: none; padding: 0; margin: 0; }
    .approval-scope + .approval-entries, .approval-entry + .approval-entry { border-top: 1px solid var(--line); }
    .approval-subject { margin: 0; font-size: 1rem; line-height: 1.32; overflow-wrap: anywhere; }
    .approval-entry:has(.approval-fields, .approval-mail-body) .approval-subject { font-size: 1.19rem; }
    .approval-subject + .approval-fields { margin-top: .65rem; }
    .approval-mail-body { line-height: 1.62; white-space: pre-wrap; overflow-wrap: anywhere; }
    .approval-entry > * + .approval-mail-body { margin-top: .9rem; padding-top: .9rem; border-top: 1px solid var(--line); }
    .approval-more { padding: .7rem var(--approval-inset); border-top: 1px solid var(--line); color: var(--muted); font-size: .86rem; }
    .approval-pagination { display: flex; justify-content: flex-end; align-items: center; gap: 1rem; padding: .7rem var(--approval-inset); border-top: 1px solid var(--line); font-size: .86rem; }
    .approval-warning { padding: .58rem .7rem; border-radius: 6px; background: var(--danger-hover); color: var(--danger); font-size: .9rem; }
    .approval-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: .48rem; margin-top: .8rem; }
    .approval-actions button { min-height: 2.55rem; padding-inline: .95rem; border-radius: 7px; }
    .approval-deny { border-color: transparent; background: transparent; color: var(--muted); }
    .approval-actions .button--danger { background: var(--danger-hover); }
    .approval-actions .button--danger:hover { border-color: var(--danger); }
    .approval-success { display: grid; justify-items: center; gap: .85rem; padding-top: clamp(3rem, 13vh, 7rem); }
    .approval-success h1 { font-size: 1.42rem; }
    .approval-success-mark { display: grid; place-items: center; width: 2.85rem; height: 2.85rem; border-radius: 50%;
      color: var(--good); background: color-mix(in srgb, var(--good) 12%, var(--surface)); }
    .approval-success-mark::after { content: ""; width: .64rem; height: 1.07rem; border: solid currentColor;
      border-width: 0 2px 2px 0; transform: translateY(-.13rem) rotate(45deg); }
    .detail-heading { margin-bottom: .9rem; overflow-wrap: anywhere; }
    .detail-heading h1 { margin-top: .3rem; }
    .detail-heading p { margin-top: .35rem; font-size: .88rem; }
    .detail-back { display: inline-flex; align-items: center; gap: .42rem; font-size: .88rem; color: var(--muted); text-decoration: none; }
    .detail-back:hover { color: var(--accent-text); }
    .detail-back::before {
      content: ""; width: .38rem; height: .38rem; border: solid currentColor; border-width: 0 0 1.5px 1.5px; transform: rotate(45deg);
    }
    :is(.account-detail, .wizard-connection) label { font-size: .86rem; }
    :is(.account-detail, .wizard-connection) label :is(input:not([type="checkbox"], [type="radio"]), select, textarea) {
      border: 1px solid var(--field-border, transparent); border-radius: 7px; background: var(--hover); padding: .5rem .65rem;
    }
    .alias-editor h3 { margin: .25rem 0 .4rem; font-size: .86rem; font-weight: 550; }
    .alias-list ul { list-style: none; margin: 0; padding: 0; }
    .alias-row {
      display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: .3rem;
      border: 1px solid var(--line); padding: .24rem .38rem;
    }
    .alias-row:first-child { border-radius: 8px 8px 0 0; }
    .alias-row + .alias-row, .alias-list ul:not(:empty) + .alias-add { margin-top: -1px; }
    .alias-row:focus-within { position: relative; z-index: 1; border-color: var(--accent-line); }
    .alias-row input {
      min-width: 0; width: 100%; min-height: 2rem; padding: .32rem .4rem;
      background: transparent; color: inherit; border: 0; border-radius: 4px;
    }
    .alias-remove, .alias-add { border: 0; background: transparent; border-radius: 6px; }
    .alias-remove { width: 2.25rem; padding: 0; color: var(--muted); }
    .alias-remove:hover { background: var(--danger-hover); color: var(--danger); }
    .alias-remove:focus-visible { color: var(--danger); }
    .alias-add {
      display: flex; width: 100%; justify-content: flex-start; gap: .5rem; padding: .4rem .8rem;
      border: 1px solid var(--line); border-radius: 0 0 8px 8px; font-size: .88rem;
    }
    .alias-list ul:empty + .alias-add { border-radius: 8px; }
    .alias-add:disabled { color: var(--muted); background: transparent; cursor: default; }
    .trash-icon {
      position: relative; width: .67rem; height: .68rem; margin-top: .23rem;
      border: 1.5px solid currentColor; border-top: 0; border-radius: 0 0 2px 2px;
    }
    .trash-icon::before, .trash-icon::after { content: ""; position: absolute; left: 50%; transform: translateX(-50%); }
    .trash-icon::before { width: .86rem; border-top: 1.5px solid currentColor; top: -.13rem; }
    .trash-icon::after { width: .34rem; height: .18rem; border: 1.5px solid currentColor; border-bottom: 0; top: -.31rem; border-radius: 2px 2px 0 0; }
    .home-client-mark { display: grid; place-items: center; background: var(--accent-surface); color: var(--accent-text); }
    .home-client-mark::before, .home-client-mark::after {
      content: ""; grid-area: 1 / 1; width: .78rem; height: .47rem; border: 1.5px solid currentColor; border-radius: 50px;
    }
    .home-client-mark::before { transform: translate(-.17rem, .17rem) rotate(-45deg); }
    .home-client-mark::after { transform: translate(.17rem, -.17rem) rotate(-45deg); }
    .consent-page { max-width: 62rem; padding-block: clamp(2.75rem, 7vh, 5.75rem) 3rem; }
    .consent-heading { margin-bottom: 1.5rem; text-align: center; overflow-wrap: anywhere; }
    .consent-heading h1 { font-size: clamp(1.55rem, 4vw, 2rem); }
    .consent-heading p { margin-top: .5rem; color: var(--muted); }
    .consent-heading strong { color: var(--ink); font-weight: 550; }
    .consent-form {
      display: grid; grid-template-columns: 1.2fr 1fr; border: 1px solid var(--line); border-radius: 12px;
      background: var(--surface); overflow: hidden;
    }
    .consent-permissions, .consent-accounts { min-width: 0; padding: clamp(.9rem, 2.5vw, 1.65rem); }
    .consent-accounts { display: flex; flex-direction: column; border-inline-start: 1px solid var(--line); background: var(--hover); }
    .consent-accounts h2 { font-size: 1rem; margin-bottom: .85rem; }
    .consent-group + .consent-group { border-top: 1px solid var(--line); }
    .consent-group > summary { display: flex; align-items: center; justify-content: space-between; gap: .65rem; padding: .8rem .4rem; overflow-wrap: anywhere; font-weight: 600; }
    .consent-group > summary:hover { color: var(--accent-text); }
    .consent-global > summary { padding-top: .15rem; font-size: 1rem; }
    .consent-scopes { padding: .2rem .4rem .9rem; }
    .consent-scopes .permission-setting { margin-inline: 0; }
    .consent-scopes .permission-setting[data-permission-future]:has(select:disabled) { color: var(--muted); }
    .consent-scopes .check { align-items: baseline; column-gap: .5rem; }
    .consent-scopes input { flex: none; }
    .consent-inherit { margin: 0 .4rem .85rem; font-weight: 550; }
    .consent-account-permissions:has(.consent-inherit input:checked) .consent-overrides { display: none; }
    .consent-empty { padding: .15rem .4rem .85rem; }
    .consent-all { padding-bottom: .75rem; margin-bottom: .75rem; border-bottom: 1px solid var(--line); }
    .consent-all .check { cursor: pointer; font-weight: 600; }
    .consent-all small { display: block; margin-top: .25rem; }
    .consent-form[data-no-current-permissions]:not(:has(.consent-all input:checked)) :is(.consent-global .consent-scopes, .consent-authorize),
    .consent-form:has(.consent-all input:checked) :is(.consent-account input, .consent-no-current) { display: none; }
    .consent-account-list { padding: 0; margin: 0; list-style: none; }
    .consent-account-list li + li { margin-top: .45rem; }
    .consent-account { padding: .6rem .7rem; gap: .6rem; background: var(--surface); border: 1px solid var(--line); border-radius: 7px; }
    .consent-form:not(:has(.consent-all input:checked)) .consent-account:has(input:enabled) { cursor: pointer; }
    .consent-account span:last-child { min-width: 0; overflow-wrap: anywhere; }
    .consent-account strong { font-weight: 550; }
    .consent-account small { display: block; }
    .consent-actions { display: grid; gap: .45rem; margin-top: auto; padding-top: 1.25rem; }
    .consent-actions button { min-height: 2.55rem; }
    .page--permissions, body:has(.page--permissions) .masthead-inner { width: min(calc(100% - 3rem), 73rem); }
    .page--permissions { padding-top: .9rem; }
    .permissions-editor, .consent-form, .account-setup-permissions {
      --status-positive: #246841;
      --status-positive-bg: #eaf5ee;
    }
    .permissions-editor {
      display: grid; grid-template: "heading heading" auto "accounts main" 1fr / minmax(14rem, 24%) minmax(0, 1fr);
      gap: .8rem 1.55rem; align-items: start;
    }
    .account-permissions-editor {
      grid-template-columns: minmax(11rem, 20%) minmax(0, 1fr);
    }
    .account-heading-identity { display: flex; align-items: center; gap: .65rem; }
    .account-heading-identity .provider-mark { flex: none; width: 2.45rem; height: 2.45rem; }
    .account-heading-identity h1 { overflow-wrap: anywhere; }
    .account-permissions-editor .account-detail { padding: .1rem clamp(.9rem, 3vw, 1.55rem) 1.3rem; }
    .account-permissions-heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .4rem 1rem; }
    .account-permissions-heading p { color: var(--muted); font-size: .86rem; }
    .mail-servers { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .95rem; align-items: start; }
    .mail-server { border-radius: 8px; margin: 0; padding: .65rem .8rem .85rem; }
    .mail-servers .mail-server { margin: 0; }
    .mail-server legend { padding-inline: .28rem; font-size: .9rem; }
    .mail-server legend label { font-size: inherit; font-weight: inherit; }
    .mail-server-grid {
      display: grid; grid-template-columns: minmax(0, .65fr) minmax(0, 1fr);
      gap: .65rem .75rem; align-items: end;
    }
    .mail-server-grid :is(.mail-server-host, .mail-server-user, .mail-auth-type, .mail-server-secret) { grid-column: 1 / -1; }
    .smtp-server-fields { border: 0; padding: 0; }
    .smtp-server-fields:disabled { opacity: .55; }
    .page--wizard, body:has(.page--wizard) .masthead-inner { width: min(calc(100% - 3rem), 64rem); }
    .page--wizard { padding-block: 1.65rem 3rem; }
    .account-wizard-heading { margin-bottom: 1rem; }
    .account-wizard-heading h1 { font-size: clamp(1.45rem, 3vw, 1.95rem); letter-spacing: -.025em; }
    .account-wizard {
      --wizard-inset: clamp(.95rem, 3.3vw, 2rem);
      display: grid; grid-template-columns: 13.25rem minmax(0, 1fr);
      min-height: 23rem; border: 1px solid var(--line); border-radius: 12px; background: var(--surface);
    }
    .account-wizard-steps {
      align-self: stretch; list-style: none; padding: 1.45rem .9rem; margin: 0;
      border-inline-end: 1px solid var(--line); border-start-start-radius: inherit; border-end-start-radius: inherit;
      background: var(--hover);
    }
    .account-wizard-steps li {
      display: flex; align-items: center; gap: .55rem; padding: .48rem .55rem; position: relative;
      color: var(--muted); font-size: .9rem; font-weight: 560;
    }
    .account-wizard-steps li + li { margin-top: .52rem; }
    .account-wizard-steps li + li::before {
      content: ""; position: absolute; inset: -.55rem auto auto 1.33rem; height: .63rem; width: 1px; background: var(--line);
    }
    .account-wizard-steps li span {
      display: grid; place-items: center; flex: none; width: 1.65rem; height: 1.65rem;
      border: 1px solid var(--line); border-radius: 50%; background: var(--surface); font-size: .8rem;
    }
    .account-wizard-steps li[aria-current="step"] { color: var(--ink); font-weight: 650; }
    .account-wizard-steps li[aria-current="step"] span { color: var(--accent-text); background: var(--accent-surface); border-color: var(--accent); }
    .account-wizard-content { display: flex; flex-direction: column; min-width: 0; }
    .wizard-connection, .wizard-permissions { flex: 1; min-width: 0; padding-block: 1.4rem 1.15rem; }
    .wizard-connection { padding-inline: var(--wizard-inset); }
    .wizard-connection h2, .wizard-permissions h2 { font-size: 1.25rem; margin: 0 0 1rem; outline: none; }
    .wizard-provider-options { margin: 0 0 1.05rem; padding: 0; border: 0; }
    .wizard-provider-options legend { padding: 0; margin-bottom: .35rem; font-size: .86rem; }
    .wizard-providers { display: flex; flex-wrap: wrap; gap: .45rem; }
    .wizard-providers label { position: relative; }
    .wizard-providers label input[type="radio"] {
      position: absolute; width: 1px; height: 1px; min-height: 0; padding: 0; clip-path: inset(50%);
    }
    .wizard-providers label > span {
      display: flex; align-items: center; gap: .45rem; min-height: 2.71rem; padding: .35rem .66rem;
      border: 1px solid var(--line); border-radius: 7px; white-space: nowrap; cursor: pointer;
    }
    .wizard-providers label:hover > span { background: var(--hover); }
    .wizard-providers input:checked + span { background: var(--accent-surface); color: var(--accent-text); border-color: var(--accent); }
    .wizard-providers input:focus-visible + span { border-color: var(--accent-line); }
    .wizard-providers .provider-mark { width: 1.55rem; height: 1.55rem; }
    .wizard-email { width: min(100%, 28rem); }
    .wizard-imap { margin-top: 1.1rem; border: 0; padding: 0; }
    .wizard-permissions { padding-bottom: 0; }
    .wizard-permissions h2 { padding-inline: var(--wizard-inset); }
    .wizard-permissions .permission-section h3 { padding-inline: var(--wizard-inset); }
    .wizard-permissions .permission-setting { margin-inline: var(--wizard-inset); }
    .account-wizard-footer {
      position: sticky; bottom: 0; z-index: 1; margin-top: auto;
      padding: .8rem var(--wizard-inset); border-top: 1px solid var(--line); background: var(--surface); border-end-end-radius: 11px;
    }
    .account-wizard-footer .form-error { margin-bottom: .55rem; font-size: .86rem; }
    .account-wizard-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: .45rem; }
    .account-wizard-actions :is(button, .button) { border-radius: 6px; }
    .account-wizard-actions .wizard-cancel { margin-inline-end: auto; border-color: transparent; }
    .account-wizard-actions button[type="submit"] { min-width: 5.15rem; }
    .home-row-meta { max-width: 25rem; }
    @media (prefers-color-scheme: dark) {
      .permissions-editor, .consent-form, .account-setup-permissions { --status-positive: #9de4b1; --status-positive-bg: #243c2d; }
    }
    :is(.permissions-editor, .consent-form, .account-wizard) [hidden] { display: none; }
    .permissions-heading {
      grid-area: heading; position: sticky; z-index: 2; top: 0; display: flex; align-items: end; justify-content: space-between;
      gap: .7rem 1rem; padding: .6rem 0 .8rem; border-bottom: 1px solid var(--line); background: var(--page);
    }
    .permission-title { min-width: 0; }
    :is(.permission-title a, .settings-back) {
      display: inline-flex; align-items: center; gap: .45rem; padding: .2rem .1rem; margin-bottom: .28rem;
      color: var(--muted); font-size: .85rem; font-weight: 600; text-decoration: none;
    }
    :is(.permission-title a, .settings-back)::before { content: ""; width: .48rem; height: .48rem; border: solid currentColor; border-width: 0 0 1.5px 1.5px; transform: rotate(45deg); }
    :is(.permission-title a, .settings-back):hover { color: var(--accent-text); }
    .permission-title h1 { font-size: clamp(1.35rem, 2.8vw, 1.95rem); letter-spacing: -.025em; }
    .permission-title p { margin-top: .2rem; color: var(--muted); font-size: .86rem; overflow-wrap: anywhere; }
    .permission-save { display: flex; align-items: center; justify-content: end; gap: .75rem; text-align: end; }
    .permission-buttons { display: flex; flex-wrap: wrap; justify-content: end; gap: .45rem; }
    .permission-save button { padding-inline: 1rem; min-height: 2.55rem; border-radius: 7px; white-space: nowrap; }
    .permission-save p { color: var(--good); font-size: .83rem; }
    .permission-save p:empty { display: none; }
    .permission-save [data-unsaved] { color: var(--muted); }
    .permission-save [data-save-error] { color: var(--danger); }
    .authorization-dialog {
      width: min(calc(100% - 2rem), 25rem); padding: 1.25rem; color: var(--ink); background: var(--surface);
      border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 .75rem 2rem #0003;
    }
    .authorization-dialog::backdrop { background: #15151b66; }
    .authorization-dialog p { color: var(--muted); overflow-wrap: anywhere; }
    .authorization-dialog .form-actions { justify-content: end; margin-top: 1.1rem; }
    .permission-accounts { grid-area: accounts; position: sticky; top: 7.15rem; min-width: 0; padding: .82rem 0; }
    .permission-accounts h2 { font-size: .85rem; font-weight: 600; color: var(--muted); margin: 0 0 .45rem .65rem; }
    .permission-account-list { display: grid; gap: .22rem; padding: 0; margin: 0; list-style: none; }
    .permission-mailbox {
      display: flex; width: 100%; justify-content: flex-start; gap: .6rem; min-height: 2.8rem; padding: .46rem .64rem;
      border: 1px solid transparent; border-radius: 7px; background: transparent; text-align: start; color: var(--ink);
    }
    .permission-mailbox:hover { background: var(--hover); border-color: var(--line); }
    .permission-mailbox[aria-pressed="true"] { background: var(--accent-surface); border-color: transparent; color: var(--accent-text); }
    .permission-mailbox strong { display: block; font-size: .88rem; font-weight: 630; overflow-wrap: anywhere; }
    .permission-mailbox small { display: block; font-size: .75rem; font-weight: 400; }
    .permission-mailbox .provider-mark, .permission-global-icon { width: 1.85rem; height: 1.85rem; }
    .permission-global-icon { display: grid; place-content: center; flex: none; border-radius: 6px; background: var(--hover); color: var(--muted); }
    .permission-global-icon::before { content: ""; width: .71rem; height: .71rem; border: 1.5px solid currentColor; border-radius: 2px; box-shadow: .19rem -.19rem 0 -.08rem var(--hover), .19rem -.19rem 0 currentColor; }
    .permission-mailbox--global[aria-pressed="true"] .permission-global-icon { color: var(--accent-text); }
    .permissions-editor:not(.permission-tabs-ready) > nav { display: none; }
    .permissions-editor:not(.permission-tabs-ready) { grid-template: "heading" auto "main" 1fr / minmax(0, 1fr); }
    .permissions-form { grid-area: main; min-width: 0; }
    .permission-panel { border: 1px solid var(--line); border-radius: 12px; background: var(--surface); scroll-margin-top: 7.4rem; }
    .permission-panel + .permission-panel { margin-top: .8rem; }
    .permission-tabs-ready .permission-panel { margin-top: 0; }
    .permission-panel-heading { padding: 1.05rem clamp(.9rem, 3vw, 1.55rem) .88rem; }
    .permission-panel-heading h2 { margin: 0; font-size: 1.18rem; line-height: 1.32; overflow-wrap: anywhere; }
    .permission-account-settings { display: flex; flex-wrap: wrap; gap: .4rem 1.25rem; margin-top: .6rem; font-size: .89rem; }
    .permission-account-settings label:has(:disabled) { color: var(--muted); }
    .permission-setting strong { font-size: .98rem; font-weight: 630; }
    .permission-setting small { display: block; color: var(--muted); font-size: .85rem; font-weight: 400; }
    .permission-section h3 {
      border-block: 1px solid var(--line); margin: 0; padding: .46rem clamp(.9rem, 3vw, 1.55rem);
      background: var(--hover); color: var(--muted); font-size: .81rem; font-weight: 630;
    }
    .permission-inherited { display: none; }
    .permission-panel:has(.permission-inherit input:checked) .permission-custom { display: none; }
    .permission-panel:has(.permission-inherit input:checked) .permission-inherited { display: block; }
    .permission-setting {
      display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: .5rem 1rem; align-items: center;
      margin-inline: clamp(.9rem, 3vw, 1.55rem); padding-block: .61rem;
    }
    .permission-setting + .permission-setting { border-top: 1px solid var(--line); }
    .permission-setting:is([data-scopes=""], [data-group-unavailable]) { color: var(--muted); }
    .permission-action { display: grid; justify-items: end; align-content: center; gap: .15rem; }
    .action-confirm { width: max-content; font-size: .8rem; color: var(--muted); margin-block: .12rem; }
    .permission-action .action-confirm { justify-self: end; }
    .permission-panel:has(.permission-inherit input:checked) .permission-action .action-confirm { display: none; }
    .send-policy { grid-column: 1 / -1; font-size: .85rem; }
    .send-policy:not(:has([data-send-fields]:not([hidden]))) { display: none; }
    .send-policy-fields:not([hidden]) { display: flex; flex-direction: column; gap: .6rem; max-width: 33rem; }
    .send-policy-field { color: var(--muted); overflow-wrap: anywhere; }
    .send-policy-field textarea { border: 1px solid var(--field-border, transparent); background: var(--hover); }
    .permission-status {
      --status-ink: var(--muted); --status-fill: var(--hover);
      --control-width: 9.75rem;
      justify-self: end; align-items: center; position: relative; color: var(--status-ink);
      background: var(--status-fill); border-radius: 6px; font-size: .82rem; font-weight: 630;
    }
    .permission-status:lang(zh) { --control-width: 8.25rem; }
    .permission-status[data-state="on"] { --status-ink: var(--status-positive); --status-fill: var(--status-positive-bg); }
    .permission-status:is([data-state="only"], [data-state="except"], [data-state="keep"], [data-state="recipients"], [data-state="senders"]) {
      --status-ink: var(--accent-text); --status-fill: var(--accent-surface);
    }
    .permission-status :is(select, .permission-menu-trigger) {
      display: block; appearance: none; width: max-content; min-width: var(--control-width); max-width: 100%;
      min-height: 2.15rem; padding: .32rem 1.65rem .32rem .65rem;
      border: 1px solid transparent; border-radius: inherit; color: inherit; background: transparent; cursor: pointer; text-align: start;
    }
    .permission-status select[hidden] { display: none; }
    .permission-status :is(select, .permission-menu-trigger):hover:enabled { border-color: currentColor; }
    .permission-status option { color: var(--ink); background: var(--surface); }
    .permission-status :is(select, .permission-menu-trigger):disabled { cursor: default; }
    .permission-custom::after {
      position: absolute; inset: 50% .67rem auto auto; width: .39rem; height: .39rem; content: ""; pointer-events: none;
      border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: translateY(-72%) rotate(45deg);
    }
    .permission-custom:has(select:disabled)::after { display: none; }
    .permission-custom:has(select:disabled) { background: transparent; }
    .permission-custom :is(select, .permission-menu-trigger):disabled {
      width: auto; min-width: 0; padding-inline: 0; opacity: 1; -webkit-text-fill-color: currentColor;
    }
    .permission-custom:has(.permission-menu-options:not([hidden])) { z-index: 3; }
    .permission-menu-options {
      position: absolute; inset: calc(100% + .28rem) 0 auto auto; min-width: max(100%, var(--control-width)); padding: .25rem;
      border: 1px solid var(--line); border-radius: 8px; background: var(--surface);
      box-shadow: 0 .4rem 1.25rem #0002; color: var(--ink);
    }
    .permission-custom[data-menu-above] .permission-menu-options { inset: auto 0 calc(100% + .28rem) auto; }
    .permission-menu-options button {
      display: flex; align-items: center; justify-content: space-between; width: 100%; gap: .4rem;
      min-height: 1.95rem; padding: .28rem .45rem; border: 0; border-radius: 4px; background: transparent;
      text-align: start; white-space: nowrap; font-weight: 500;
    }
    .permission-menu-options button:hover { background: var(--hover); }
    .permission-menu-options button[aria-selected="true"] { background: var(--accent-surface); color: var(--accent-text); }
    .permission-menu-options button[aria-selected="true"]::after {
      content: ""; flex: none; width: .57rem; height: .33rem; border: solid currentColor; border-width: 0 0 1.5px 1.5px; transform: rotate(-45deg);
    }
    .permission-status:has([data-send-mode]) .permission-menu-options { width: max-content; max-width: min(22rem, 78vw); }
    .permission-status:has([data-send-mode]) :is(.permission-menu-trigger, .permission-menu-options button) { white-space: normal; }
    .permission-status:has([data-send-mode]) .permission-menu-trigger { max-width: min(20rem, 53vw); }
    .permission-inherited, .permission-required {
      justify-self: end; max-width: min(13rem, 37vw); color: var(--muted); font-size: .85rem; text-align: end;
    }
    .permission-inherited[data-state="on"] { color: var(--status-positive); }
    .permission-inherited[data-state="off"] { color: var(--danger); }
    .permission-inherited:is([data-state="only"], [data-state="except"], [data-state="keep"], [data-state="recipients"], [data-state="senders"]) { color: var(--accent-text); }
    .permission-inherited small { margin-top: .1rem; font-size: .76rem; overflow-wrap: anywhere; }
    .permission-directories { grid-column: 1 / -1; min-width: 0; }
    .permission-directories > .permission-folder-rule { margin-top: .45rem; }
    .permission-role-options { display: flex; flex-wrap: wrap; gap: .3rem .4rem; }
    .permission-role-options label {
      display: flex; align-items: center; gap: .4rem; min-height: 1.95rem; padding: .22rem .5rem;
      border: 1px solid var(--line); border-radius: 5px; font-size: .82rem; font-weight: 500; cursor: pointer;
    }
    .permission-role-options label:hover { border-color: var(--input-line); }
    .permission-role-options label:has(:checked) { border-color: var(--accent-line); background: var(--accent-surface); color: var(--accent-text); }
    .permission-role-options input { margin: 0; accent-color: var(--accent); }
    .permission-folder-name-entry { display: flex; align-items: center; flex-wrap: wrap; gap: .3rem .4rem; margin-top: .48rem; }
    .permission-folder-name-entry input[type="text"] {
      width: min(100%, 15rem); min-width: 0; min-height: 1.95rem; padding: .22rem .48rem;
      border-radius: 5px; color: var(--ink); font-size: .82rem;
    }
    .permission-folder-name-entry input[type="text"] {
      border: 1px solid var(--field-border, transparent); background: var(--hover);
    }
    .permission-folder-name-entry button { min-height: 1.95rem; padding: .2rem .55rem; font-size: .82rem; }
    .permission-folder-name-entry small:empty { display: none; }
    .permission-folder-name-entry small[data-error] { color: var(--danger); }
    .permission-folder-legacy { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .6rem; margin-top: .45rem; }
    .permission-folder-legacy button { min-height: 1.75rem; padding: .12rem .45rem; font-size: .79rem; }
    .permission-folder-rule:not([hidden]):not(:has(details[open])) { display: flex; align-items: center; flex-wrap: wrap; gap: .35rem .5rem; }
    .permission-folder-rule summary {
      display: inline-flex; align-items: center; gap: .45rem; min-height: 1.9rem; padding: .2rem .48rem; font-size: .82rem; font-weight: 570;
      border: 1px solid var(--line); border-radius: 5px;
    }
    .permission-folder-rule summary:hover, .permission-folder-rule details[open] > summary { background: var(--hover); color: var(--accent-text); }
    .permission-folder-rule summary::after { width: .4rem; height: .4rem; }
    .permission-folder-rule [data-folder-count] {
      color: var(--muted); font-size: .74rem; font-weight: 500;
    }
    .permission-folder-picker { margin-top: .3rem; padding: .45rem .5rem; border: 1px solid var(--line); border-radius: 6px; }
    .permission-folder-picker input[type="search"] {
      width: min(100%, 24rem); min-width: 0; min-height: 2rem; padding: .25rem .55rem; border: 1px solid var(--input-line);
      border-radius: 5px; border-color: var(--field-border, var(--input-line)); color: var(--ink); background: var(--surface); font-size: .86rem;
    }
    .permission-folder-options {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: .08rem .35rem;
      max-height: 9.2rem; overflow: auto; overscroll-behavior: contain; margin: .35rem 0 0; padding: 0; list-style: none; scrollbar-width: thin;
    }
    .permission-folder-options label {
      display: flex; align-items: center; gap: .55rem; min-height: 2rem; padding: .25rem .45rem; border-radius: 5px;
      font-size: .86rem; font-weight: 470; cursor: pointer; overflow-wrap: anywhere;
    }
    .permission-folder-options label:hover { background: var(--hover); }
    .permission-folder-options label:has(:checked) { color: var(--accent-text); background: var(--accent-surface); }
    .permission-folder-options input { flex: none; margin: 0; accent-color: var(--accent); }
    .permission-folder-feedback { display: flex; align-items: center; justify-content: end; gap: .55rem; }
    .permission-folder-feedback [role="status"] { margin-inline-end: auto; }
    .permission-folder-feedback [role="status"]:empty { display: none; }
    .permission-folder-feedback:has(button:not([hidden]), [role="status"]:not(:empty)) { margin-top: .45rem; }
    .permission-folder-feedback button { min-height: 1.9rem; padding: .2rem .55rem; font-size: .79rem; }
    .permission-folder-chips { display: flex; flex-wrap: wrap; gap: .3rem; padding: 0; margin: .32rem 0 0; list-style: none; }
    .permission-folder-rule:not(:has(details[open])) .permission-folder-chips { margin-top: 0; }
    .permission-folder-chips li {
      display: flex; align-items: center; gap: .18rem; max-width: 100%; padding: .12rem .15rem .12rem .49rem;
      border-radius: 5px; background: var(--hover); font-size: .77rem; overflow-wrap: anywhere;
    }
    .permission-folder-chips button { min-height: 1.4rem; padding: 0 .37rem; border-color: transparent; background: transparent; color: var(--muted); }
    .permission-folder-chips button:hover { color: var(--danger); background: var(--surface); }
    @media (max-width: 48rem) {
      .page--home, body:has(.page--home) .masthead-inner { width: calc(100% - 1.35rem); }
      .consent-form { grid-template-columns: 1fr; }
      .consent-accounts { border-inline-start: 0; border-top: 1px solid var(--line); }
      .page--permissions, body:has(.page--permissions) .masthead-inner { width: min(calc(100% - 1.35rem), 73rem); }
      .permissions-editor { grid-template: "heading" auto "accounts" auto "main" 1fr / minmax(0, 1fr); gap: .6rem; }
      .permission-accounts { position: static; padding: 0; }
      .permission-accounts h2 { margin-inline-start: .15rem; }
      .permission-account-list { display: flex; gap: .35rem; overflow-x: auto; padding: .19rem; scrollbar-width: thin; }
      .permission-account-list li { flex: 0 0 auto; max-width: min(16rem, 78vw); }
      .permission-mailbox { border-color: var(--line); background: var(--surface); }
      .page--wizard, body:has(.page--wizard) .masthead-inner { width: calc(100% - 1.35rem); }
      .account-wizard { grid-template-columns: minmax(0, 1fr); min-height: 0; }
      .account-wizard-steps {
        display: flex; gap: .45rem 1rem; flex-wrap: wrap; padding: .55rem .72rem;
        border-inline-end: 0; border-bottom: 1px solid var(--line);
        border-radius: 11px 11px 0 0;
      }
      .account-wizard-steps li, .account-wizard-steps li + li { margin: 0; }
      .account-wizard-steps li + li::before { display: none; }
      .account-wizard-footer { border-end-start-radius: 11px; }
    }
    @media (max-width: 28rem) {
      .consent-scopes { grid-template-columns: 1fr; }
      .permission-title a { margin-bottom: .1rem; }
      .permissions-heading { flex-wrap: wrap; }
      .permission-save { flex-direction: column-reverse; align-items: end; gap: .18rem; }
      .permission-save { margin-inline-start: auto; }
      .permission-save button { min-height: 2.25rem; padding-inline: .62rem; }
      .permission-setting { gap: .46rem; }
      .permission-status :is(select, .permission-menu-trigger) { width: auto; min-width: 0; max-width: min(39vw, var(--control-width)); }
      .home-row { padding-inline: .73rem; gap: .48rem; }
      .home-row .provider-mark, .home-client-mark { width: 2.15rem; height: 2.15rem; }
      .home-row-meta { max-width: 35vw; }
    }
    pre { padding: .7rem; margin-bottom: 0; background: var(--hover); white-space: pre-wrap; overflow-wrap: anywhere; }
    @media (max-width: 40rem) {
      .masthead-inner, .page { width: calc(100% - 1.35rem); }
      .page { padding-top: 1.15rem; }
      .header-account-name { max-width: 31vw; }
      .header-menu summary { padding-inline: .4rem; }
      .field-grid { grid-template-columns: 1fr; }
      .mail-servers { grid-template-columns: minmax(0, 1fr); }
      label input:not([type="checkbox"]), label select, label textarea, .alias-row input,
      .account-detail label :is(input:not([type="checkbox"]), select, textarea) { font-size: 16px; }
    }
  </style></head>
  <body>
    <header class="masthead"><div class="masthead-inner">
      <a class="brand" href="/"><span class="brand-mark" aria-hidden="true"><span class="envelope"></span></span>MailCP</a>
      ${headerActions(view)}
    </div></header>
    <main class="page ${page === "consent" ? "consent-page" : `page--${page}`}">
      ${page === "form" ? html`<div class="dialog"><h1>${title}</h1>${body}</div>` : body}
    </main>
  </body></html>`;
}
