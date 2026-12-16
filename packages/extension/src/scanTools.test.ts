import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import riftorExtension from "./index.ts";
import { runShell } from "./shell.ts";

// Runs the real commands, but with a PATH that has nothing but stand-ins for the programs.
describe("tools that send requests to a target", () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), "riftor-scan-tools-"));
  const bin = join(dir.path, "bin");
  const savedEnv = { ...process.env };
  let server: ReturnType<typeof Bun.serve>;
  let ticked: string[];
  let assets: string[];

  function install(program: string, script: string): void {
    writeFileSync(join(bin, program), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, program), 0o755);
  }

  beforeAll(() => {
    mkdirSync(bin);
    for (const program of ["bash", "sh", "sleep", "sort"]) symlinkSync(Bun.which(program)!, join(bin, program));
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/snapshot")) {
          const scope = { target: "acme.test", inScope: ["acme.test"], outOfScope: [], mode: "strict" };
          return Response.json({ engagement: { id: "eng_1", scope, noiseProfile: "balanced" } });
        }
        const body = (await request.json()) as { item?: string; items?: Array<{ value: string }> };
        if (body.item) ticked.push(body.item);
        if (body.items) assets.push(...body.items.map(({ value }) => value));
        return Response.json({});
      },
    });
    process.env.PATH = bin;
    process.env.RIFTOR_API_URL = `http://127.0.0.1:${server.port}`;
    process.env.RIFTOR_SESSION_TOKEN = "example-token";
    process.env.RIFTOR_ENGAGEMENT_ID = "eng_1";
    process.env.RIFTOR_SESSION_ID = "ses_1";
  });

  beforeEach(() => {
    ticked = [];
    assets = [];
    install("nmap", "sleep 0.2; echo '22/tcp open ssh'; echo 'SF-Port22-TCP:V=7.94%r(GetRequest,78'; echo 'SF:,\"HTTP\");'");
    install("whois", "echo 'No match for domain.'; exit 1");
    install("dig", "echo 203.0.113.7");
  });

  afterAll(() => {
    server.stop(true);
    for (const name of ["PATH", "RIFTOR_API_URL", "RIFTOR_SESSION_TOKEN", "RIFTOR_ENGAGEMENT_ID", "RIFTOR_SESSION_ID"]) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    dir.remove();
  });

  /** The results, and what Riftor itself says about them after the untrusted part. */
  async function call(name: string, params: Record<string, unknown>): Promise<{ results: string; note: string }> {
    const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
    riftorExtension({
      on() {},
      registerCommand() {},
      registerTool: (tool: { name: string; execute: never }) => tools.set(tool.name, tool),
      exec: (_program: string, args: string[]) => runShell(args.at(-1)!, { timeoutMs: 5_000 }),
    } as never, { resolveHostAddresses: async () => ["203.0.113.7"] });
    const { content } = await tools.get(name)!.execute("call", params, undefined, undefined, { hasUI: false });
    const [, results, note] = /^<<<RIFTOR_UNTRUSTED_[^\n]*>>>\n([\s\S]*)\n<<<END_RIFTOR_UNTRUSTED_\w+>>>([\s\S]*)$/.exec(content[0]!.text)!;
    return { results: results!, note: note! };
  }

  const recon = (params: Record<string, unknown>) => call("riftor_recon", { target: "acme.test", ...params });

  test("a batch shows each result under its own task", async () => {
    const { results, note } = await recon({ task: "batch", batchTasks: ["ports", "whois"] });
    expect(results).toBe("=== PORTS ===\n22/tcp open ssh\n\n=== WHOIS ===\nNo match for domain.");
    expect(note).toBe("");
  });

  test("only tasks that worked are ticked off in the checklist", async () => {
    await recon({ task: "batch", batchTasks: ["ports", "whois", "dns", "nuclei"] });
    expect(ticked).toEqual(["Port scanning", "DNS enumeration"]);
  });

  test("the real reason is shown when something fails", async () => {
    install("nmap", "echo 'Failed to open device eth0' >&2; exit 1");
    expect(await recon({ task: "ports" })).toEqual({ results: "STDERR: Failed to open device eth0", note: "" });
    expect((await recon({ task: "nuclei" })).results).toBe("STDERR: nuclei is not installed on this machine");
    expect(ticked).toEqual([]);
  });

  test("a scan that ran out of time is marked as incomplete", async () => {
    install("nmap", "echo 'Starting Nmap'; exec sleep 60");
    const { results, note } = await recon({ task: "batch", batchTasks: ["ports", "dns"], timeout: 0.5 });
    expect(results).toContain("=== PORTS ===\nStarting Nmap\n\n=== DNS ===\nA:\n203.0.113.7");
    expect(note).toContain("Cut off after 0.5 seconds: ports. These results are incomplete");
    expect(ticked).toEqual(["DNS enumeration"]);
  });

  test("technology detection falls back to the headers if no scanner gave a result", async () => {
    install("httpx", "echo 'No such option: -u' >&2; exit 2");
    install("curl", "echo 'Server: nginx'");
    expect((await recon({ task: "tech" })).results).toBe("Server: nginx\nSTDERR: No such option: -u");
    install("httpx-toolkit", "echo 'https://acme.test [200] [nginx]'");
    expect((await recon({ task: "tech" })).results).toBe("https://acme.test [200] [nginx]");
  });

  test("found subdomains are added, but not those from error messages", async () => {
    install("subfinder", "echo api.acme.test; echo 'timeout: ns1.acme.test' >&2");
    expect((await recon({ task: "subdomains" })).results).toContain("api.acme.test\nSTDERR: ");
    expect(assets).toEqual(["api.acme.test"]);
  });

  test("a request counts as a review of the headers only if there was a response", async () => {
    install("curl", "echo 'curl: (7) Failed to connect' >&2; echo '---RIFTOR_HTTP_CODE:000---'; exit 7");
    await call("riftor_http", { url: "https://acme.test/" });
    expect(ticked).toEqual([]);
    install("curl", "echo 'HTTP/2 404'; echo '---RIFTOR_HTTP_CODE:404---'");
    await call("riftor_http", { url: "https://acme.test/" });
    expect(ticked).toEqual(["Security headers review"]);
  });

  test("an unknown task is refused with the ones that exist", async () => {
    await expect(recon({ task: "batch", batchTasks: ["port_scan"] })).rejects.toThrow("Unknown recon task: port_scan. Choose from subdomains, ports");
    await expect(recon({ task: "batch", batchTasks: ["constructor"] })).rejects.toThrow("Unknown recon task: constructor");
  });
});
