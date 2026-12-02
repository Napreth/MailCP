import type { PageData } from "../../src/admin/page-data.ts";
import { adminApiPath } from "../../src/env.ts";
import { renderPage } from "./render.ts";

const parser = new DOMParser();
let submitting = false;

async function showPage(data: PageData, address: URL) {
  const page = parser.parseFromString(String(await renderPage(data, address)), "text/html");
  const style = page.head.querySelector("style");
  if (style && !document.head.querySelector("style")) document.head.appendChild(style);
  document.title = page.title;
  document.documentElement.lang = data.locale;
  document.body.replaceChildren(...page.body.childNodes);
  if (data.page === "permissions" || data.page === "consent" || data.page === "account" || data.page === "new-account") {
    const script = document.createElement("script");
    script.src = "/assets/permission-editor.js?v=mailbox-recovery";
    document.body.appendChild(script);
  }
  const hash = location.hash.slice(1);
  if (hash) document.getElementById(hash)?.scrollIntoView();
}

function showFormError(message: string, permissionConflict = false) {
  const status = document.querySelector<HTMLElement>("[data-wizard-error], "
    + (permissionConflict ? "[data-permission-status]" : ".account-permissions-editor [data-permission-status]"));
  if (!status) return false;
  status.textContent = message;
  status.hidden = false;
  status.setAttribute("data-save-error", "");
  return true;
}

async function requestPage(address: URL, body?: URLSearchParams, followUpDelay = 0) {
  const followUp = () => {
    const delay = followUpDelay ? Math.min(followUpDelay * 2, 10_000) : 1_000;
    window.setTimeout(() => void requestPage(address, undefined, delay), delay);
  };
  try {
    const response = await fetch(adminApiPath + address.pathname + address.search, {
      method: body ? "POST" : "GET", body, credentials: "same-origin", cache: "no-store", redirect: "error",
      // Send a same-origin Origin on form submissions. Page navigation itself uses no-referrer.
      referrerPolicy: "strict-origin", headers: { "x-mailcp-navigation": "1" },
    });
    const result: PageData | { location: string } = await response.json();
    if ("location" in result) {
      const target = new URL(result.location, address);
      if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("Invalid navigation");
      if (body) location.assign(target);
      else location.replace(target);
      return;
    }
    if (body && !response.ok && result.page === "error" && showFormError(result.message, response.status === 409)) return;
    if (!body && response.ok && address.searchParams.has("retry") && (result.page === "new-account" || result.page === "account")) {
      address.searchParams.delete("retry");
      history.replaceState(history.state, "", address);
    }
    if (!followUpDelay || result.page !== "confirmation-result") await showPage(result, address);
    if (result.page === "confirmation-result" && result.followUp) followUp();
  } catch {
    if (followUpDelay) {
      followUp();
      return;
    }
    const chinese = (document.documentElement.lang || navigator.language).startsWith("zh");
    const message = chinese ? "无法连接 MailCP，请刷新页面。" : "Could not reach MailCP. Reload this page to try again.";
    if (!body || !showFormError(message)) await showPage({ page: "error", locale: chinese ? "zh-CN" : "en", message }, address);
  }
}

document.addEventListener("submit", async event => {
  const form = event.target;
  if (event.defaultPrevented || !(form instanceof HTMLFormElement) || form.method.toLowerCase() !== "post") return;
  event.preventDefault();
  if (submitting) return;
  const address = new URL(form.action);
  if (address.origin !== location.origin) return;
  const body = new URLSearchParams();
  for (const [name, value] of new FormData(form, event.submitter)) body.append(name, String(value));
  submitting = true;
  form.setAttribute("aria-busy", "true");
  try {
    await requestPage(address, body);
  } finally {
    submitting = false;
    form.removeAttribute("aria-busy");
  }
});

void requestPage(new URL(location.href));
