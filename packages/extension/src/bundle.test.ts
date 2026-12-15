import { expect, test } from "bun:test";
import { mkdtempDisposableSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sourceExtension from "./index.ts";

type Extension = typeof sourceExtension;

interface Tool {
  name: string;
  parameters: unknown;
  execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
}

function register(extension: Extension): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  extension({
    on() {},
    registerCommand() {},
    registerTool(tool: Tool) {
      tools.set(tool.name, tool);
    },
    async exec() {
      return { stdout: "", stderr: "", code: 0 };
    },
  } as never);
  return tools;
}

// Agents load the minified bundle, from a directory without node_modules.
test("the bundle is one self-contained file that offers the same tools as the source", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "riftor-extension-bundle-"));
  const build = Bun.spawnSync([process.execPath, join(import.meta.dir, "../build.ts"), dir.path]);
  expect(build.stderr.toString()).toBe("");
  expect(readdirSync(dir.path)).toEqual(["riftor-extension.mjs"]);

  const bundle = join(dir.path, "riftor-extension.mjs");
  const imports = new Bun.Transpiler({ loader: "js" }).scanImports(readFileSync(bundle));
  expect(imports.map((item) => item.path.replace(/^node:/, "")).filter((name) => !builtinModules.includes(name))).toEqual([]);

  const bundled = register(((await import(bundle)) as { default: Extension }).default);
  const source = register(sourceExtension);
  expect([...bundled.keys()]).toEqual([...source.keys()]);
  expect(source.size).toBeGreaterThan(15);
  for (const [name, tool] of source) expect(bundled.get(name)!.parameters).toEqual(tool.parameters);

  const check = await bundled.get("riftor_scope")!.execute("call", { action: "check", host: "app.example.test" });
  const expected = await source.get("riftor_scope")!.execute("call", { action: "check", host: "app.example.test" });
  expect(check.content[0]!.text).toBe(expected.content[0]!.text);
});
