import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRemoteProbeCommand, buildRemoteProbeScript, parseRemoteProbeOutput } from "./sshTransport.ts";

// Unique names so nothing on the developer's PATH can shadow the fixtures.
const OK_TOOL = "riftor-fake-ok";
const BROKEN_INTERP_TOOL = "riftor-fake-broken";
const MISSING_TOOL = "riftor-fake-absent";

describe("SSH remote probe script", () => {
  let binDir: string;

  beforeAll(() => {
    binDir = mkdtempSync(join(tmpdir(), "riftor-probe-bin-"));
    const write = (name: string, body: string) => {
      const p = join(binDir, name);
      writeFileSync(p, body, "utf8");
      chmodSync(p, 0o755);
    };
    write(OK_TOOL, "#!/bin/sh\necho ok\n");
    write(BROKEN_INTERP_TOOL, "#!/nonexistent/riftor/python9 -u\nprint('x')\n");
  });

  afterAll(() => rmSync(binDir, { recursive: true, force: true }));

  async function runViaLoginShell(command: string): Promise<{ stdout: string; code: number }> {
    // ssh hands its joined trailing args to the remote login shell as one string;
    // `sh -c <string>` reproduces exactly that parsing step locally.
    const proc = Bun.spawn(["sh", "-c", command], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin` },
    });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { stdout, code };
  }

  test("command survives remote-shell word splitting and reports verified/broken tools", async () => {
    const tools = [OK_TOOL, BROKEN_INTERP_TOOL, MISSING_TOOL];
    const { stdout, code } = await runViaLoginShell(buildRemoteProbeCommand(tools));
    expect(code).toBe(0);
    const caps = parseRemoteProbeOutput(stdout, "fallback-host");
    expect(caps.hostname).not.toBe("fallback-host");
    expect(caps.os).toContain("/");
    expect(caps.tools).toEqual([OK_TOOL]);
    expect(caps.brokenTools).toEqual([
      {
        name: BROKEN_INTERP_TOOL,
        path: join(binDir, BROKEN_INTERP_TOOL),
        reason: "Missing interpreter: /nonexistent/riftor/python9",
      },
    ]);
  });

  test("builds one single-quoted sh -c argument rather than separate ssh args", () => {
    // Regression guard: passing `sh -c <script>` as separate ssh args left `export` as the
    // only command sh ran. Our builder must produce a single quoted argument instead.
    const cmd = buildRemoteProbeCommand([OK_TOOL]);
    expect(cmd.startsWith("sh -c '")).toBe(true);
    expect(cmd.endsWith("'")).toBe(true);
    expect(buildRemoteProbeScript([OK_TOOL])).toContain(`for t in ${OK_TOOL}; do`);
  });

  test("parses python httpx and keeps output backwards compatible without a broken field", () => {
    const withBroken = parseRemoteProbeOutput(
      '{"hostname":"kali","os":"linux/x86_64","isKali":true,"providers":{"omp":"/usr/bin/omp","pi":"","claude":"","codex":""},"tools":" nmap","broken":" httpx|python_httpx||/usr/bin/httpx"}',
      "fb",
    );
    expect(withBroken.providers).toEqual({ omp: "/usr/bin/omp", pi: undefined, claude: undefined, codex: undefined });
    expect(withBroken.brokenTools).toEqual([
      { name: "httpx", path: "/usr/bin/httpx", reason: "Python httpx CLI found instead of ProjectDiscovery httpx" },
    ]);

    const legacy = parseRemoteProbeOutput('noise\n{"hostname":"","tools":" nmap curl"}', "fb");
    expect(legacy.hostname).toBe("fb");
    expect(legacy.tools).toEqual(["nmap", "curl"]);
    expect(legacy.brokenTools).toBeUndefined();
  });
});
