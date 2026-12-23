import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("concurrent first starts (#335)", () => {
  test("racing loadConfig processes all adopt the one persisted master token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "riftor-config-race-test-"));
    try {
      const configModule = join(import.meta.dir, "config.ts");
      const script = `
        const { loadConfig } = await import(${JSON.stringify(configModule)});
        const cfg = loadConfig({ dataDir: ${JSON.stringify(dir)}, port: 0 });
        process.stdout.write(cfg.authToken);
      `;
      const procs = Array.from({ length: 6 }, () =>
        Bun.spawn([process.execPath, "-e", script], {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, RIFTOR_AUTH_TOKEN: "", RIFTOR_DATA_DIR: "" },
        }),
      );
      const tokens = await Promise.all(
        procs.map(async (proc) => {
          const [out, err, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          if (code !== 0) throw new Error(`child failed (${code}): ${err}`);
          return out.trim();
        }),
      );
      const persisted = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as {
        authToken: string;
      };
      expect(persisted.authToken).toMatch(/^[0-9a-f]{64}$/);
      for (const token of tokens) expect(token).toBe(persisted.authToken);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
