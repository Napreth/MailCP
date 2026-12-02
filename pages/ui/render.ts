import { html } from "hono/html";
import { pageView } from "../../src/admin/i18n.ts";
import type { PageData } from "../../src/admin/page-data.ts";
import { accountDetailsPage, accountPage, clientAuthorizationsPage, clientPermissionsPage,
  newAccountPage, outlookDevicePage } from "./accounts.ts";
import { consentPage } from "./consent.ts";
import { layout } from "./layout.ts";
import { approvalSuccessPage, confirmationPage } from "./confirmation.ts";

export function renderPage(data: PageData, url: URL) {
  const view = pageView(data.locale, url, data.owner);
  const { t } = view;
  const confirmation = t.confirmation;
  switch (data.page) {
    case "setup":
      return layout(view, t.auth.setup, html`<p>${t.auth.setupPrefix}<code>${data.missing.join(", ")}</code>${t.auth.setupSuffix}</p>`);
    case "error":
      return layout(view, t.error.title, html`<p>${data.message}</p><a class="button" href="/">${t.error.back}</a>`);
    case "sign-in":
      return layout(view, t.auth.signIn, html`<a class="button button--primary" href="/auth/login">${t.auth.continueCloudflare}</a>`);
    case "home":
      return accountPage(view, data.accounts, data.clients);
    case "consent":
      return consentPage(view, data.client, data.redirectHost, data.handle, data.accounts, data.requested);
    case "new-account":
      return newAccountPage(view, data.provider, data.providerScopes, data.setup);
    case "outlook-device":
      return outlookDevicePage(view, data.id, data.code, data.url, data.pending);
    case "account":
      return accountDetailsPage(view, data.account, data.policy, data.available, data.authorizedClients, data.saved, data.recoveryError);
    case "client":
      return clientAuthorizationsPage(view, data.grants);
    case "permissions":
      return clientPermissionsPage(view, data.grant, data.accounts, data.globalAvailable, data.saved, data.legacyConfirmSend);
    case "confirmation-sign-in":
      return layout(view, confirmation.signIn, html`
        <p><a href="/auth/login" target="_blank" rel="noopener">${t.auth.signIn}</a>${confirmation.reload}</p>`);
    case "confirmation":
      return confirmationPage(view, data.preview, data.client, data.reviewKey);
    case "confirmation-denied":
      return layout(view, confirmation.denied, html`<a class="button" href="/">${t.error.back}</a>`);
    case "confirmation-expired":
      return layout(view, confirmation.expired, html`<a class="button" href="/">${t.error.back}</a>`);
    case "confirmation-failed":
      return layout(view, data.partial ? confirmation.partial : confirmation.failed, html`<a class="button" href="/">${t.error.back}</a>`);
    case "confirmation-result":
      return approvalSuccessPage(view);
  }
}
