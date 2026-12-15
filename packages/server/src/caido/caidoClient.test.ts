import { afterEach, describe, expect, test } from "bun:test";
import type { CaidoRequestSummary } from "@riftor/contracts";
import { buildCurlFromCaido, CaidoClient } from "./caidoClient.ts";

interface GraphQlCall {
  path: string;
  authorization: string | null;
  query: string;
  variables: Record<string, unknown>;
}

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** A Caido that answers every query with `answer`. */
function caido(answer: (call: GraphQlCall) => unknown, token: string | undefined = "caido-fixture-token") {
  const calls: GraphQlCall[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { query, variables } = (await req.json()) as Pick<GraphQlCall, "query" | "variables">;
      const call = { path: new URL(req.url).pathname, authorization: req.headers.get("Authorization"), query, variables };
      calls.push(call);
      const body = answer(call);
      return body instanceof Response ? body : Response.json(body);
    },
  });
  servers.push(server);
  const url = `http://127.0.0.1:${server.port}`;
  return { calls, url, client: new CaidoClient({ url, token }) };
}

const blob = (text: string | Uint8Array) => Buffer.from(text as string).toString("base64");

describe("connection", () => {
  test("sends the token, if there is one, to /graphql whether or not the URL ends in a slash", async () => {
    const { calls, url, client } = caido(() => ({ data: {} }));
    await client.getStatus();
    await new CaidoClient({ url: `${url}//` }).getStatus();
    client.setConfig({ url: `${url}/`, token: "replaced-token" });
    await client.getStatus();
    expect(calls.map(({ path, authorization }) => [path, authorization])).toEqual([
      ["/graphql", "Bearer caido-fixture-token"],
      ["/graphql", null],
      ["/graphql", "Bearer replaced-token"],
    ]);
  });

  test("reports the open project, or that none is open", async () => {
    const open = caido(() => ({ data: { currentProject: { project: { id: "7", name: "Acme" } } } }));
    expect(await open.client.getStatus()).toEqual({
      configured: true, connected: true, url: open.url, activeProjectId: "7", activeProjectName: "Acme",
    });
    const none = caido(() => ({ data: { currentProject: null } }));
    const status = await none.client.getStatus();
    expect(status.connected).toBe(true);
    expect(status.activeProjectId).toBeUndefined();
  });

  test.each([
    ["a rejected token", () => new Response("no", { status: 401 }), "Caido refused the token (HTTP 401)"],
    ["a server error", () => new Response("no", { status: 500 }), "Caido GraphQL HTTP 500"],
    ["an error from Caido", () => ({ errors: [{ message: "first" }, { message: "second" }] }), "first; second"],
    ["an answer without data", () => ({}), "Empty Caido GraphQL response"],
    ["an answer that isn't JSON", () => new Response("<html>"), "Something else than Caido answers at http://127.0.0.1:"],
  ])("explains %s instead of throwing, without repeating the token", async (_, answer, message) => {
    const status = await caido(answer).client.getStatus();
    expect(status).toMatchObject({ configured: true, connected: false });
    expect(status.error).toContain(message);
    expect(JSON.stringify(status)).not.toContain("caido-fixture-token");
  });

  test("an unreachable or missing Caido is not an error either", async () => {
    const { url, client } = caido(() => ({}));
    servers.pop()!.stop(true);
    expect(await client.getStatus()).toMatchObject({ configured: true, connected: false, url });
    await expect(client.listRequests()).rejects.toThrow("Can't reach Caido: ");
    expect(await new CaidoClient({ url: "" }).getStatus()).toEqual({ configured: false, connected: false });
    await expect(new CaidoClient({ url: "" }).listRequests()).rejects.toThrow("Caido URL not configured");
  });
});

describe("requests", () => {
  const node = {
    id: "12", method: "GET", host: "app.example.test", port: 443, path: "/orders", query: "id=7", isTls: true, createdAt: "1",
    response: { statusCode: 200, length: 512 },
  };

  test("lists the newest requests, with the response details next to them", async () => {
    const { calls, client } = caido(() => ({
      data: { requests: { edges: [{ node }, { node: { ...node, id: "11", response: null } }] } },
    }));
    const [first, unanswered] = await client.listRequests("", 5);
    expect(first).toEqual({
      id: "12", method: "GET", host: "app.example.test", port: 443, path: "/orders", query: "id=7", isTls: true,
      createdAt: "1", statusCode: 200, length: 512,
    });
    expect(unanswered!.statusCode).toBeUndefined();
    expect(calls[0]!.variables).toEqual({ first: 5 });
    expect(await caido(() => ({ data: { requests: null } })).client.listRequests()).toEqual([]);
  });

  test("filters with the object that Caido expects since 0.56", async () => {
    const { calls, client } = caido(() => ({ data: { requests: { edges: [] } } }));
    await client.listRequests('req.host.eq:"a"');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toContain("$filter: HTTPQLInput");
    expect(calls[0]!.variables).toEqual({ filter: { code: 'req.host.eq:"a"' }, first: 30 });
  });

  test("falls back to the plain string that older versions expect", async () => {
    const { calls, client } = caido(({ query }) =>
      query.includes("HTTPQLInput")
        ? { errors: [{ message: 'Unknown type "HTTPQLInput"' }] }
        : { data: { requests: { edges: [{ node }] } } },
    );
    expect(await client.listRequests('req.host.eq:"a"')).toHaveLength(1);
    expect(calls[1]!.query).toContain("$filter: HTTPQL,");
    expect(calls[1]!.variables.filter).toBe('req.host.eq:"a"');
  });

  test("passes on a mistake in the filter without trying again", async () => {
    const { calls, client } = caido(() => ({ errors: [{ message: "Invalid HTTPQL query" }] }));
    await expect(client.listRequests("req.nonsense")).rejects.toThrow("Invalid HTTPQL query");
    expect(calls).toHaveLength(1);
  });

  test("decodes the captured bytes", async () => {
    const request = "POST /login HTTP/1.1\r\nHost: naïve.example.test\r\n\r\nname=Zoë";
    const { calls, client } = caido(() => ({
      data: { request: { ...node, raw: blob(request), response: { statusCode: 302, length: 9, raw: blob("HTTP/1.1 302 Found\r\n\r\n") } } },
    }));
    expect(await client.getRequest("12")).toMatchObject({
      id: "12", rawRequest: request, rawResponse: "HTTP/1.1 302 Found\r\n\r\n", statusCode: 302,
    });
    expect(calls[0]!.variables).toEqual({ id: "12" });
  });

  test("a request without an answer has no response, and an unknown one is null", async () => {
    const pending = await caido(() => ({ data: { request: { ...node, raw: blob("GET / HTTP/1.1\r\n\r\n"), response: null } } })).client.getRequest("12");
    expect(pending).toMatchObject({ rawRequest: "GET / HTTP/1.1\r\n\r\n" });
    expect(pending!.rawResponse).toBeUndefined();
    expect(await caido(() => ({ data: { request: null } })).client.getRequest("99")).toBeNull();
  });
});

describe("buildCurlFromCaido", () => {
  const request: CaidoRequestSummary = { id: "1", method: "GET", host: "app.example.test", port: 443, path: "/", isTls: true };

  test.each([
    [{}, "curl -i -X GET 'https://app.example.test/'"],
    [{ port: 8443, query: "a=1&b=2" }, "curl -i -X GET 'https://app.example.test:8443/?a=1&b=2'"],
    [{ isTls: false, port: 80 }, "curl -i -X GET 'http://app.example.test/'"],
    [{ isTls: false, port: 443, method: "DELETE" }, "curl -i -X DELETE 'http://app.example.test:443/'"],
  ])("builds the URL from %o", (change, command) => {
    expect(buildCurlFromCaido({ ...request, ...change })).toBe(command);
  });

  test("nothing captured can run in the shell the command is pasted into", () => {
    // HTTP allows backticks, pipes and quotes in a method, so a hostile page can send these.
    const hostile = buildCurlFromCaido({ ...request, method: "X`id`|'sh", path: "/'$(id)'" });
    const parsed = Bun.spawnSync(["sh", "-c", hostile.replace(/^curl/, "printf '%s\\n'")]).stdout.toString();
    expect(parsed).toBe("-i\n-X\nX`id`|'sh\nhttps://app.example.test/'$(id)'\n");
  });
});
