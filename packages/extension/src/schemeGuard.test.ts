import { describe, expect, test } from "bun:test";
import riftorExtension, { parseHttpUrl } from "./index.ts";

type Execute = (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

function setup(): { tools: Map<string, Execute>; commands: string[] } {
  const tools = new Map<string, Execute>();
  const commands: string[] = [];
  riftorExtension({
    on() {},
    registerCommand() {},
    registerTool(def: { name: string; execute: Execute }) {
      tools.set(def.name, def.execute);
    },
    async exec(_cmd: string, args: string[]) {
      commands.push(args[args.length - 1] ?? "");
      return { stdout: "", stderr: "", code: 0 };
    },
  } as never, {
    async runShell(command) {
      commands.push(command);
      return { stdout: "", stderr: "", code: 0, timedOut: false };
    },
  });
  return { tools, commands };
}

const BAD_URLS = ["file:///etc/passwd", "gopher://127.0.0.1:6379/_x", "ftp://example.com/a", "FILE:///etc/hosts"];

describe("non-http(s) schemes are refused before curl", () => {
  test("parseHttpUrl", () => {
    for (const url of BAD_URLS) expect(() => parseHttpUrl(url)).toThrow(/scheme/);
    expect(parseHttpUrl("https://example.com/a").hostname).toBe("example.com");
    expect(parseHttpUrl("http://example.com").protocol).toBe("http:");
  });

  test("riftor_http and riftor_probe never run a command", async () => {
    const { tools, commands } = setup();
    for (const url of BAD_URLS) {
      await expect(tools.get("riftor_http")!("h", { url })).rejects.toThrow(/BLOCKED/);
      await expect(
        tools.get("riftor_probe")!("p", { url, vulnClass: "sqli", param: "id" }),
      ).rejects.toThrow(/BLOCKED/);
    }
    expect(commands).toHaveLength(0);
  });

  test("riftor_recon rejects non-http(s) scheme targets", async () => {
    const { tools, commands } = setup();
    await expect(tools.get("riftor_recon")!("r", { task: "headers", target: "file:///etc/passwd" })).rejects.toThrow(/BLOCKED/);
    expect(commands).toHaveLength(0);
  });
});
