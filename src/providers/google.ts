import { gmail, type gmail_v1 } from "@googleapis/gmail";
import { MailcpError, upstreamError } from "../domain/errors.ts";

function gmailStatus(status: number, payload: string) {
  if (status !== 403) return status;
  try {
    const data = JSON.parse(payload) as { error?: { errors?: { reason?: string }[] } };
    if (Array.isArray(data?.error?.errors) && data.error.errors.some(item =>
      item?.reason === "rateLimitExceeded" || item?.reason === "userRateLimitExceeded")) return 429;
  } catch { /* A response without a Gmail error reason keeps its HTTP status. */ }
  return status;
}

export function googleOptions(token: string, fetchUpstream = fetch) {
  return {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 20_000, retry: false,
    fetchImplementation: async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.protocol !== "https:" || !["gmail.googleapis.com", "www.googleapis.com"].includes(url.hostname)) {
        throw new MailcpError("UPSTREAM_UNAVAILABLE", "Google SDK requested an unexpected endpoint.");
      }
      const response = await fetchUpstream(input, { ...options, redirect: "manual" });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new MailcpError("UPSTREAM_UNAVAILABLE", "Google returned an unexpected redirect.");
      }
      const maximum = 24 * 1024 * 1024;
      if (Number(response.headers.get("content-length")) > maximum) {
        await response.body?.cancel();
        throw new MailcpError("PAYLOAD_TOO_LARGE", "The upstream response exceeds the size limit.");
      }
      if (!response.body) return response;
      let size = 0;
      const bounded = new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > maximum) throw new MailcpError("PAYLOAD_TOO_LARGE", "The upstream response exceeds the size limit.");
          controller.enqueue(chunk);
        },
      })), { status: response.status, statusText: response.statusText, headers: response.headers });
      if (bounded.status !== 403) return bounded;
      const error = await bounded.text();
      const status = gmailStatus(bounded.status, error);
      return new Response(error, { status, statusText: status === 429 ? "Too Many Requests" : bounded.statusText, headers: bounded.headers });
    },
  };
}

export function gmailClient(token: string, fetchUpstream?: typeof fetch) {
  return gmail({ version: "v1", ...googleOptions(token, fetchUpstream) });
}

export async function gmailMetadataBatch(token: string, ids: string[], metadataHeaders: string[], fetchUpstream?: typeof fetch, omitDenied = false) {
  const boundary = `mailcp_${crypto.randomUUID()}`;
  const options = googleOptions(token, fetchUpstream);
  const query = new URLSearchParams({ format: "metadata" });
  for (const header of metadataHeaders) query.append("metadataHeaders", header);
  const body = ids.map((id, index) => [
    `--${boundary}`, "Content-Type: application/http", `Content-ID: <mailcp-${index}>`, "",
    `GET /gmail/v1/users/me/messages/${encodeURIComponent(id)}?${query} HTTP/1.1`, "", "",
  ].join("\r\n")).join("") + `--${boundary}--\r\n`;
  const response = await options.fetchImplementation("https://gmail.googleapis.com/batch", {
    method: "POST", headers: { ...options.headers, "content-type": `multipart/mixed; boundary=${boundary}` },
    body, signal: AbortSignal.timeout(options.timeout),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw upstreamError(response);
  }
  const responseBoundary = /\bmultipart\/mixed\b[^\r\n]*?;\s*boundary\s*=\s*(?:"([^"\r\n]+)"|([^;\s]+))/i
    .exec(response.headers.get("content-type") ?? "");
  const separator = responseBoundary?.[1] ?? responseBoundary?.[2];
  if (!separator || separator.length > 70) {
    await response.body?.cancel();
    throw invalidBatch();
  }
  const boundaryPattern = separator.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = (await response.text()).replaceAll("\r\n", "\n")
    .split(new RegExp(`^--${boundaryPattern}(?:--)?[\\t ]*$`, "gm")).slice(1, -1);
  const results = new Map<number, gmail_v1.Schema$Message | undefined>();
  let throttled: MailcpError | undefined;
  let failure: MailcpError | undefined;
  for (const part of parts) {
    const envelopeEnd = part.indexOf("\n\n");
    const indexMatch = /^content-id:[\t ]*<response-mailcp-(\d+)>[\t ]*$/im.exec(part.slice(0, envelopeEnd));
    const index = Number(indexMatch?.[1]);
    if (envelopeEnd < 0 || !Number.isInteger(index) || index >= ids.length || results.has(index)) throw invalidBatch();
    const http = part.slice(envelopeEnd + 2);
    const payloadStart = http.indexOf("\n\n");
    const status = Number(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/.exec(http)?.[1]);
    if (payloadStart < 0 || !Number.isInteger(status)) throw invalidBatch();
    if (status === 404 || status === 410) {
      results.set(index, undefined);
      continue;
    }
    const payload = http.slice(payloadStart + 2);
    if (status !== 200) {
      const retryAfter = /^retry-after:[\t ]*(.+)$/im.exec(http.slice(0, payloadStart))?.[1];
      const error = upstreamError({ status: gmailStatus(status, payload), headers: retryAfter ? new Headers({ "retry-after": retryAfter }) : undefined });
      if (error.code === "RATE_LIMITED") {
        if (!throttled || (error.retryAfter ?? 0) > (throttled.retryAfter ?? 0)) throttled = error;
      } else if (!omitDenied || error.code !== "PERMISSION_DENIED") failure ??= error;
      results.set(index, undefined);
      continue;
    }
    let message: gmail_v1.Schema$Message;
    try { message = JSON.parse(payload); }
    catch { throw invalidBatch(); }
    if (message?.id !== ids[index]) throw invalidBatch();
    results.set(index, message);
  }
  if (results.size !== ids.length) throw invalidBatch();
  const error = throttled ?? failure;
  if (error) throw error;
  return ids.map((_, index) => results.get(index));
}

function invalidBatch() {
  return new MailcpError("UPSTREAM_UNAVAILABLE", "Gmail returned an incomplete metadata batch.");
}
