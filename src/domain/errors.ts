export const errorCodes = [
  "INVALID_ARGUMENT", "UNAUTHENTICATED", "PERMISSION_DENIED", "REAUTH_REQUIRED",
  "NOT_FOUND", "UNSUPPORTED_OPERATION", "UNSUPPORTED_FILTER", "SEARCH_INCOMPLETE",
  "STALE_REFERENCE", "CURSOR_EXPIRED", "CONFIRMATION_REQUIRED", "IDEMPOTENCY_CONFLICT",
  "RATE_LIMITED", "PAYLOAD_TOO_LARGE", "UPSTREAM_UNAVAILABLE", "UNKNOWN_OUTCOME",
  "PARTIAL_FAILURE", "CONFLICT", "INTERNAL_ERROR",
] as const;
export type ErrorCode = typeof errorCodes[number];

export class MailcpError extends Error {
  readonly code: ErrorCode;
  readonly retryAfter?: number;
  readonly provider?: ProviderKind;

  constructor(code: ErrorCode, message: string, retryAfter?: number, provider?: ProviderKind) {
    super(message);
    this.name = "MailcpError";
    this.code = code;
    this.retryAfter = retryAfter;
    this.provider = provider;
  }
}

export function invalid(message: string): never {
  throw new MailcpError("INVALID_ARGUMENT", message);
}

export function unsupported(message = "The account does not support this operation."): never {
  throw new MailcpError("UNSUPPORTED_OPERATION", message);
}

export function unsupportedFilter(field: string): never {
  throw new MailcpError("UNSUPPORTED_FILTER", `The account cannot apply ${field} accurately.`);
}

export function missing(message = "The requested object is unavailable."): never {
  throw new MailcpError("NOT_FOUND", message);
}

export function publicError(error: unknown, trace_id: string) {
  const problem = error instanceof MailcpError
    ? error
    : new MailcpError("INTERNAL_ERROR", "The request could not be completed.");
  const retryable = problem.code === "RATE_LIMITED" || problem.code === "UPSTREAM_UNAVAILABLE";
  return { code: problem.code, message: problem.message, trace_id, retry_after: problem.retryAfter,
    retryable: retryable || undefined, provider: problem.provider };
}

export function upstreamError(error: unknown, write = false): MailcpError {
  if (error instanceof MailcpError) return error;
  const data = error as {
    statusCode?: number;
    status?: number;
    response?: { status?: number; headers?: Headers };
    headers?: Headers;
    authenticationFailed?: boolean;
  } | null;
  const status = data?.statusCode ?? data?.status ?? data?.response?.status;
  if (status === 401 || data?.authenticationFailed) return new MailcpError("REAUTH_REQUIRED", "Reconnect the upstream account.");
  if (status === 403) return new MailcpError("PERMISSION_DENIED", "The upstream service denied this operation.");
  if (status === 404 || status === 410) return new MailcpError("NOT_FOUND", "The upstream object is unavailable.");
  if (status === 409 || status === 412) return new MailcpError("CONFLICT", "The upstream object changed. Read it again.");
  if (status === 413) return new MailcpError("PAYLOAD_TOO_LARGE", "The upstream service rejected the payload size.");
  if (status === 429) {
    const value = data?.headers?.get?.("retry-after") ?? data?.response?.headers?.get?.("retry-after");
    const seconds = value ? (/^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000) : 5;
    return new MailcpError("RATE_LIMITED", "The upstream service is rate limiting requests.", Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds)) : 5);
  }
  if (status && status >= 400 && status < 500 && status !== 408) {
    return new MailcpError("INVALID_ARGUMENT", "The upstream service rejected the request.");
  }
  if (write) return new MailcpError("UNKNOWN_OUTCOME", "The upstream change could not be confirmed. Check its state before retrying.");
  return new MailcpError("UPSTREAM_UNAVAILABLE", "The upstream service is temporarily unavailable.");
}
import type { ProviderKind } from "./model.ts";

