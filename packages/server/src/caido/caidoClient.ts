import type { CaidoRequestSummary, CaidoStatus } from "@riftor/contracts";

export interface CaidoConfig {
  url: string;
  token?: string;
}

export class CaidoClient {
  constructor(private config: CaidoConfig) {}

  setConfig(config: CaidoConfig): void {
    this.config = {
      url: config.url.replace(/\/+$/, ""),
      token: config.token,
    };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    if (!this.config.url) throw new Error("Caido URL not configured");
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
    });

    if (!res.ok) {
      throw new Error(`Caido GraphQL HTTP ${res.status}`);
    }
    const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (json.errors?.length) {
      throw new Error(json.errors.map((e) => e.message).join("; "));
    }
    if (!json.data) throw new Error("Empty Caido GraphQL response");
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
      return {
        configured: Boolean(this.config.token),
        connected: true,
        url: this.config.url,
        activeProjectId: data.currentProject?.project?.id,
        activeProjectName: data.currentProject?.project?.name,
      };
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
    const data = await this.graphql<{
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
    }>(
      `query ListRequests($filter: HTTPQL, $first: Int) {
        requests(filter: $filter, first: $first, order: { by: ID, ordering: DESC }) {
          edges {
            node {
              id method host port path query isTls createdAt
              response { statusCode length }
            }
          }
        }
      }`,
      { filter: filter || undefined, first },
    );

    return (data.requests?.edges ?? []).map(({ node }) => ({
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
    return {
      id: r.id,
      method: r.method,
      host: r.host,
      port: r.port,
      path: r.path,
      query: r.query,
      isTls: r.isTls,
      rawRequest: r.raw,
      rawResponse: r.response?.raw,
      statusCode: r.response?.statusCode,
      length: r.response?.length,
      createdAt: r.createdAt,
    };
  }
}

export function buildCurlFromCaido(req: CaidoRequestSummary): string {
  const scheme = req.isTls ? "https" : "http";
  const portPart = (req.isTls && req.port === 443) || (!req.isTls && req.port === 80) ? "" : `:${req.port}`;
  const qs = req.query ? `?${req.query}` : "";
  const url = `${scheme}://${req.host}${portPart}${req.path}${qs}`;
  return `curl -i -X ${req.method} '${url.replace(/'/g, "'\\''")}'`;
}
