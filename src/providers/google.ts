import { gmail } from "@googleapis/gmail";
import { MailcpError } from "../domain/errors.ts";

export function googleOptions(token: string) {
  return {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 20_000, retry: false,
    fetchImplementation: async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.protocol !== "https:" || !["gmail.googleapis.com", "www.googleapis.com"].includes(url.hostname)) {
        throw new MailcpError("UPSTREAM_UNAVAILABLE", "Google SDK requested an unexpected endpoint.");
      }
      const response = await fetch(input, { ...options, redirect: "manual" });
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
      return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > maximum) throw new MailcpError("PAYLOAD_TOO_LARGE", "The upstream response exceeds the size limit.");
          controller.enqueue(chunk);
        },
      })), { status: response.status, statusText: response.statusText, headers: response.headers });
    },
  };
}

export function gmailClient(token: string) { return gmail({ version: "v1", ...googleOptions(token) }); }
