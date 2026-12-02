import {
  AuthenticationHandler, BatchRequestContent, BatchResponseContent, Client, HTTPMessageHandler, ResponseType, type BatchResponseBody,
} from "@microsoft/microsoft-graph-client";
import { MailcpError, upstreamError } from "../domain/errors.ts";
import { checkSize, readBytes } from "./mime.ts";

const graphOrigin = "https://graph.microsoft.com";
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

export class Graph {
  private readonly client: Client;

  constructor(token: string) {
    const auth = new AuthenticationHandler({ getAccessToken: async () => token });
    this.client = Client.initWithMiddleware({ middleware: [auth, new HTTPMessageHandler()] });
  }

  private async request(method: FetchMethod, path: string, query?: Query, body?: unknown, headers?: Record<string, string>) {
    const endpoint = path.startsWith("/") ? path : nextGraphLink(path);
    const request = this.client.api(endpoint).header("Prefer", 'IdType="ImmutableId"')
      .options({ redirect: "manual", signal: AbortSignal.timeout(20_000) }).responseType(ResponseType.RAW);
    if (headers) request.headers(headers);
    if (query && path.startsWith("/")) request.query(query);
    try {
      const response: Response = method === "get" || method === "delete" ? await request[method]() : await request[method](body);
      if (!response.ok) {
        await response.body?.cancel();
        throw upstreamError({ status: response.status, headers: response.headers }, method !== "get");
      }
      return response;
    } catch (error) {
      throw upstreamError(error, method !== "get");
    }
  }

  async data<T>(method: FetchMethod, path: string, query?: Query, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const response = await this.request(method, path, query, body, headers);
    if (response.status === 204 || response.status === 202) return undefined as T;
    const payload = await this.read(response, 16 * 1024 * 1024);
    return payload.length ? JSON.parse(new TextDecoder().decode(payload)) as T : undefined as T;
  }

  async bytes(path: string, max: number) {
    return this.read(await this.request("get", path), max);
  }

  async batchPatch(paths: string[], body: unknown) {
    const batch = new BatchRequestContent(paths.map((path, index) => ({
      id: String(index + 1),
      request: new Request(graphOrigin + "/v1.0" + path, {
        method: "PATCH", headers: { "content-type": "application/json", Prefer: 'IdType="ImmutableId"' }, body: JSON.stringify(body),
      }),
    })));
    const response = await this.data<BatchResponseBody>("post", "/$batch", undefined, await batch.getContent());
    const parsed = new BatchResponseContent(response);
    return paths.map((_, index) => {
      const result = parsed.getResponseById(String(index + 1));
      if (!result) return new MailcpError("UNKNOWN_OUTCOME", "Graph did not return the batch subresponse.");
      return result.ok ? undefined : upstreamError({ status: result.status, headers: result.headers }, true);
    });
  }

  async batchGet<T>(paths: readonly string[]) {
    const batch = new BatchRequestContent(paths.map((path, index) => ({
      id: String(index + 1),
      request: new Request(graphOrigin + "/v1.0" + path, { headers: { Prefer: 'IdType="ImmutableId"' } }),
    })));
    const body = await batch.getContent();
    const response = await this.data<BatchResponseBody>("post", "/$batch", undefined, body).catch(error => {
      if (error instanceof MailcpError && error.code === "UNKNOWN_OUTCOME") {
        throw new MailcpError("UPSTREAM_UNAVAILABLE", "Graph folder lookups could not be completed.");
      }
      throw error;
    });
    const results = new Map(response.responses.map(result => [result.id, result]));
    return paths.map((_, index) => {
      const result = results.get(String(index + 1));
      if (result?.status === 404 || result?.status === 410) return undefined;
      if (!result) throw new MailcpError("UPSTREAM_UNAVAILABLE", "Graph omitted a folder lookup.");
      if (result.status < 200 || result.status >= 300) throw upstreamError({ status: result.status, headers: new Headers(result.headers) });
      return result.body as T;
    });
  }

  private async read(response: Response, max: number) {
    const length = Number(response.headers.get("content-length"));
    if (length > max) await response.body?.cancel();
    checkSize(length, max);
    return readBytes(response.body, max);
  }
}
