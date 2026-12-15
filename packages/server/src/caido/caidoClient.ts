import { type CaidoRequestSummary, type CaidoStatus, omitUndefined, trimEndMatching } from "@riftor/contracts";
import { ExpectedError } from "../expectedError.ts";

export interface CaidoConfig {
  url: string;
  token?: string | undefined;
}

/** Caido sends the bytes of a request or response as base64. */
function decodeBlob(blob: string | undefined): string | undefined {
  return blob === undefined ? undefined : Buffer.from(blob, "base64").toString("utf8");
}

interface RequestList {
  requests?: {
    edges?: Array<{
      node: {
        id: string;
        method: string;
        host: string;
        port: number;
        path: string;
        query?: string;
        isTls: boolean;
        createdAt?: string;
        response?: { statusCode?: number; length?: number };
      };
    }>;
  };
}

export class CaidoClient {
  private config: CaidoConfig = { url: "" };

  constructor(config: CaidoConfig) {
    this.setConfig(config);
  }

  setConfig(config: CaidoConfig): void {
    this.config = {
      url: trimEndMatching(config.url, /\//),
      token: config.token,
    };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    if (!this.config.url) throw new ExpectedError("Caido URL not configured", 409);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.config.token) {
      headers.Authorization = `Bearer ${this.config.token}`;
    }

    const res = await fetch(`${this.config.url}/graphql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(5000),
    }).catch((error: unknown) => {
      throw new ExpectedError(`Can't reach Caido: ${error instanceof Error ? error.message : String(error)}`, 502);
    });

    if (res.status === 401 || res.status === 403) {
      throw new ExpectedError(`Caido refused the token (HTTP ${res.status})`, 502);
    }
    if (!res.ok) throw new ExpectedError(`Caido GraphQL HTTP ${res.status}`, 502);
    const json = (await res.json().catch(() => null)) as { data?: T; errors?: Array<{ message: string }> } | null;
    if (!json) throw new ExpectedError(`Something else than Caido answers at ${this.config.url}`, 502);
    if (json.errors?.length) {
      throw new ExpectedError(json.errors.map((e) => e.message).join("; "), 502);
    }
    if (!json.data) throw new ExpectedError("Empty Caido GraphQL response", 502);
    return json.data;
  }

  async getStatus(): Promise<CaidoStatus> {
    if (!this.config.url) {
      return { configured: false, connected: false };
    }
    try {
      const data = await this.graphql<{
        currentProject?: { project?: { id: string; name: string } };
      }>(`query { currentProject { project { id name } } }`);
      return omitUndefined<CaidoStatus>({
        configured: Boolean(this.config.token),
        connected: true,
        url: this.config.url,
        activeProjectId: data.currentProject?.project?.id,
        activeProjectName: data.currentProject?.project?.name,
      });
    } catch (err) {
      return {
        configured: Boolean(this.config.token),
        connected: false,
        url: this.config.url,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listRequests(filter = "", first = 30): Promise<CaidoRequestSummary[]> {
    const load = (filterType: string, filterValue: unknown) =>
      this.graphql<RequestList>(
        `query ListRequests($filter: ${filterType}, $first: Int) {
          requests(filter: $filter, first: $first, order: { by: ID, ordering: DESC }) {
            edges {
              node {
                id method host port path query isTls createdAt
                response { statusCode length }
              }
            }
          }
        }`,
        { filter: filter ? filterValue : undefined, first },
      );
    // Caido 0.56 made the filter an object. Earlier versions take a string and don't know the new type.
    const data = await load("HTTPQLInput", { code: filter }).catch((error: unknown) => {
      if (!(error instanceof Error && error.message.includes('Unknown type "HTTPQLInput"'))) throw error;
      return load("HTTPQL", filter);
    });

    return (data.requests?.edges ?? []).map(({ node }) => omitUndefined<CaidoRequestSummary>({
      id: node.id,
      method: node.method,
      host: node.host,
      port: node.port,
      path: node.path,
      query: node.query,
      isTls: node.isTls,
      createdAt: node.createdAt,
      statusCode: node.response?.statusCode,
      length: node.response?.length,
    }));
  }

  async getRequest(id: string): Promise<CaidoRequestSummary | null> {
    const data = await this.graphql<{
      request?: {
        id: string;
        method: string;
        host: string;
        port: number;
        path: string;
        query?: string;
        isTls: boolean;
        raw?: string;
        createdAt?: string;
        response?: { statusCode?: number; length?: number; raw?: string };
      };
    }>(
      `query GetRequest($id: ID!) {
        request(id: $id) {
          id method host port path query isTls raw createdAt
          response { statusCode length raw }
        }
      }`,
      { id },
    );

    const r = data.request;
    if (!r) return null;
    return omitUndefined<CaidoRequestSummary>({
      id: r.id,
      method: r.method,
      host: r.host,
      port: r.port,
      path: r.path,
      query: r.query,
      isTls: r.isTls,
      rawRequest: decodeBlob(r.raw),
      rawResponse: decodeBlob(r.response?.raw),
      statusCode: r.response?.statusCode,
      length: r.response?.length,
      createdAt: r.createdAt,
    });
  }
}

/** The method and URL come from captured traffic, and the command gets pasted into a shell. */
function shellQuote(value: string): string {
  return /^[A-Za-z]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildCurlFromCaido(req: CaidoRequestSummary): string {
  const scheme = req.isTls ? "https" : "http";
  const portPart = (req.isTls && req.port === 443) || (!req.isTls && req.port === 80) ? "" : `:${req.port}`;
  const qs = req.query ? `?${req.query}` : "";
  const url = `${scheme}://${req.host}${portPart}${req.path}${qs}`;
  return `curl -i -X ${shellQuote(req.method)} ${shellQuote(url)}`;
}
