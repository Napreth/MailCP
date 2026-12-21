import {
  AuthenticationHandler, BatchRequestContent, Client, HTTPMessageHandler, ResponseType, type BatchResponseBody,
} from "@microsoft/microsoft-graph-client";
import { MailcpError, upstreamError } from "../domain/errors.ts";
import { OutlookCooldown, type OutlookMailbox, type OutlookRequestKind } from "../storage/outlook.ts";
import { checkSize, readBytes } from "./mime.ts";

const graphOrigin = "https://graph.microsoft.com";
export const graphBatchSize = 20;
export const segment = encodeURIComponent;
export const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

export interface GraphPage<T> {
  value?: T[];
  "@odata.nextLink"?: string;
  "@odata.count"?: number;
}

export function nextGraphLink(value: string) {
  const url = new URL(value);
  if (url.origin !== graphOrigin || url.username || url.password || url.hash || !url.pathname.startsWith("/v1.0/")) {
    throw new MailcpError("UPSTREAM_UNAVAILABLE", "Microsoft Graph returned an unexpected continuation URL.");
  }
  return url.href;
}

type Query = Record<string, string | number>;
type FetchMethod = "get" | "post" | "patch" | "delete";
interface BatchStep { path: string; body?: unknown }
interface BatchOptions {
  ordered?: boolean;
  defaultIds?: boolean;
  beforeDispatch?: () => Promise<void>;
}
interface RequestOptions {
  query?: Query;
  body?: unknown;
  headers?: Record<string, string>;
  batchSize?: number;
  kind?: OutlookRequestKind;
  defaultIds?: boolean;
  beforeDispatch?: () => Promise<void>;
}

export interface GraphStats {
  traceId: string;
  requests: number;
  batchSubrequests: number;
  retries: number;
  deferred: number;
  statuses: Record<number, number>;
}

export class Graph {
  private readonly client: Client;
  private readonly mailbox?: OutlookMailbox;
  private readonly stats?: GraphStats;
  private readonly reserveQuota?: (kind: OutlookRequestKind) => Promise<boolean>;
  private readonly spendExternal?: () => void;
  private requests = 0;

  constructor(token: string, mailbox?: OutlookMailbox, stats?: GraphStats,
    reserveQuota?: (kind: OutlookRequestKind) => Promise<boolean>, spendExternal?: () => void) {
    this.mailbox = mailbox;
    this.stats = stats;
    this.reserveQuota = reserveQuota;
    this.spendExternal = spendExternal;
    const auth = new AuthenticationHandler({ getAccessToken: async () => token });
    this.client = Client.initWithMiddleware({ middleware: [auth, new HTTPMessageHandler()] });
  }

  get requestCount() { return this.stats?.requests ?? this.requests; }

  private recordResponse(method: string, status: number, headers: Headers, batch = false) {
    const stats = this.stats;
    if (!stats) return;
    stats.statuses[status] = (stats.statuses[status] ?? 0) + 1;
    if (status >= 400) console.warn(JSON.stringify({ trace_id: stats.traceId, provider: "outlook", method, status,
      batch_subrequest: batch || undefined, retry_after_header: headers.get("retry-after"), request_id: headers.get("request-id") }));
  }

  private async defer(kind: OutlookRequestKind, retryAfter: number) {
    try {
      await this.mailbox?.defer(kind, retryAfter);
    } catch {
      if (this.stats) console.warn(JSON.stringify({ trace_id: this.stats.traceId, provider: "outlook", cooldown_write_failed: true }));
    }
  }

  private async request(method: FetchMethod, path: string | (() => Promise<string>), options: RequestOptions = {}) {
    const { query, body, headers, batchSize = 0, defaultIds, beforeDispatch, kind = method === "get" ? "read" : "write" } = options;
    try {
      const checkedWithQuota = await this.reserveQuota?.(kind);
      await this.mailbox?.checkCooldown(kind, checkedWithQuota);
    } catch (error) {
      if (this.stats && error instanceof OutlookCooldown) this.stats.deferred++;
      throw upstreamError(error);
    }
    // A destructive action can depend on the source folder verified after the cooldown check.
    if (typeof path === "function") path = await path();
    const endpoint = path.startsWith("/") ? path : nextGraphLink(path);
    const request = this.client.api(endpoint)
      .options({ redirect: "manual", signal: AbortSignal.timeout(20_000) }).responseType(ResponseType.RAW);
    if (!defaultIds) request.header("Prefer", 'IdType="ImmutableId"');
    if (headers) request.headers(headers);
    if (query && path.startsWith("/")) {
      // The SDK concatenates query values when building the URL.
      request.query(Object.fromEntries(Object.entries(query).map(([key, value]) => [key, encodeURIComponent(String(value))])));
    }
    if (beforeDispatch) await beforeDispatch();
    this.spendExternal?.();
    this.requests++;
    if (this.stats) {
      this.stats.requests++;
      this.stats.batchSubrequests += batchSize;
    }
    try {
      const response: Response = method === "get" || method === "delete" ? await request[method]() : await request[method](body);
      this.recordResponse(method, response.status, response.headers);
      if (!response.ok) {
        const problem = upstreamError({ status: response.status, headers: response.headers }, kind === "write");
        await response.body?.cancel().catch(() => {});
        if (problem.code === "RATE_LIMITED") await this.defer(kind, problem.retryAfter ?? 5);
        throw problem;
      }
      return response;
    } catch (error) {
      throw upstreamError(error, kind === "write");
    }
  }

  async data<T>(method: FetchMethod, path: string, query?: Query, body?: unknown, headers?: Record<string, string>,
    beforeDispatch?: () => Promise<void>): Promise<T> {
    return this.responseData<T>(await this.request(method, path, { query, body, headers, beforeDispatch }));
  }

  async listUsingDefaultIds<T>(path: string, query: Query) {
    return this.responseData<GraphPage<T>>(await this.request("get", path, { query, defaultIds: true }));
  }

  async postAction(path: string | (() => Promise<string>)) {
    await this.responseData<void>(await this.request("post", path));
  }

  private async responseData<T>(response: Response) {
    if (response.status === 204 || response.status === 202) return undefined as T;
    const payload = await this.read(response, 16 * 1024 * 1024);
    return payload.length ? JSON.parse(new TextDecoder().decode(payload)) as T : undefined as T;
  }

  async bytes(path: string, max: number) {
    return this.read(await this.request("get", path), max);
  }

  private async batch(method: "GET" | "PATCH" | "POST" | "DELETE", steps: readonly BatchStep[], options: BatchOptions = {}) {
    const kind = method === "GET" ? "read" : "write";
    const headers: Record<string, string> = options.defaultIds ? {} : { Prefer: 'IdType="ImmutableId"' };
    const batch = new BatchRequestContent(steps.map(({ path, body }, index) => ({
      id: String(index + 1),
      // Mutations of the same draft must stop at the first failed subrequest.
      dependsOn: options.ordered && index > 0 ? [String(index)] : undefined,
      request: new Request(graphOrigin + "/v1.0" + path, {
        method, headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    })));
    const response = await this.responseData<BatchResponseBody>(await this.request("post", "/$batch", {
      body: await batch.getContent(), batchSize: steps.length, kind, defaultIds: options.defaultIds, beforeDispatch: options.beforeDispatch,
    }));
    let retryAfter = 0;
    for (const result of response.responses) {
      const headers = new Headers(result.headers);
      this.recordResponse(method.toLowerCase(), result.status, headers, true);
      if (result.status === 429) {
        retryAfter = Math.max(retryAfter, upstreamError({ status: result.status, headers }).retryAfter ?? 5);
      }
    }
    if (retryAfter) await this.defer(kind, retryAfter);
    return { response, retryAfter };
  }

  async batchPatch(paths: string[], body: unknown) {
    return this.batchWrite("PATCH", paths.map(path => ({ path, body })));
  }

  async copyMessages(paths: readonly string[], destinationId: string, beforeDispatch?: () => Promise<void>) {
    const issues = await this.batchWrite("POST", paths.map(path => ({ path, body: { destinationId } })), { defaultIds: true, beforeDispatch });
    const error = issues.find(issue => issue !== undefined);
    if (error) throw error;
  }

  async changeDraftAttachments(method: "POST" | "DELETE", steps: readonly BatchStep[]) {
    if (steps.length === 1) {
      const [{ path, body }] = steps;
      const response = await this.request(method === "POST" ? "post" : "delete", path, { body });
      await response.body?.cancel();
      if (response.status !== (method === "POST" ? 201 : 204)) {
        throw new MailcpError("UNKNOWN_OUTCOME", "Graph did not confirm the attachment change.");
      }
      return;
    }
    const issues = await this.batchWrite(method, steps, { ordered: true });
    const error = issues.find(issue => issue !== undefined);
    if (error) throw error;
  }

  private async batchWrite(method: "PATCH" | "POST" | "DELETE", steps: readonly BatchStep[], options?: BatchOptions) {
    const { response, retryAfter } = await this.batch(method, steps, options);
    const results = new Map(response.responses.map(result => [result.id, result]));
    return steps.map((_, index) => {
      const result = results.get(String(index + 1));
      if (!result) return new MailcpError("UNKNOWN_OUTCOME", "Graph did not return the batch subresponse.");
      if (result.status === 429) return this.batchThrottle(retryAfter);
      if (method === "DELETE" && result.status >= 200 && result.status < 300 && result.status !== 204) {
        return new MailcpError("UNKNOWN_OUTCOME", "Graph did not confirm the attachment deletion.");
      }
      if (method === "POST" && result.status >= 200 && result.status < 300 && result.status !== 201) {
        return new MailcpError("UNKNOWN_OUTCOME", "Graph did not confirm object creation.");
      }
      return result.status >= 200 && result.status < 300 ? undefined
        : upstreamError({ status: result.status, headers: new Headers(result.headers) }, true);
    });
  }

  async batchGet<T>(paths: readonly string[], options?: { allowPartial?: boolean; omitDenied?: boolean }) {
    const { response, retryAfter } = await this.batch("GET", paths.map(path => ({ path }))).catch(error => {
      if (error instanceof MailcpError && error.code === "UNKNOWN_OUTCOME") {
        throw new MailcpError("UPSTREAM_UNAVAILABLE", "Graph batch lookups could not be completed.");
      }
      throw error;
    });
    const results = new Map(response.responses.map(result => [result.id, result]));
    // Let the caller refresh an expired token when the entire batch was rejected.
    const partial = options?.allowPartial && !response.responses.every(result => result.status === 401);
    return paths.map((_, index) => {
      const result = results.get(String(index + 1));
      if (partial && (!result || result.status < 200 || result.status >= 300)) return undefined;
      if (result?.status === 404 || result?.status === 410 || options?.omitDenied && result?.status === 403) return undefined;
      if (!result) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Graph omitted a batch lookup.");
      if (result.status === 429) throw this.batchThrottle(retryAfter);
      if (result.status < 200 || result.status >= 300) throw upstreamError({ status: result.status, headers: new Headers(result.headers) });
      return result.body as T;
    });
  }

  private batchThrottle(retryAfter: number) {
    return new MailcpError("RATE_LIMITED", "The upstream service is rate limiting requests.", retryAfter, "outlook");
  }

  private async read(response: Response, max: number) {
    const length = Number(response.headers.get("content-length"));
    if (length > max) await response.body?.cancel();
    checkSize(length, max);
    return readBytes(response.body, max);
  }
}
