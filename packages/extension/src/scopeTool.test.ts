import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import riftorExtension from "./index.ts";

interface ToolDef {
  name: string;
  parameters: { properties?: { action?: { enum?: string[] } } };
  execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
}

function setupScopeTool(): ToolDef {
  const tools = new Map<string, ToolDef>();
  riftorExtension({
    on() {},
    registerCommand() {},
    registerTool(def: ToolDef) {
      tools.set(def.name, def);
    },
    async exec() {
      return { stdout: "", stderr: "", code: 0 };
    },
  } as never);
  const tool = tools.get("riftor_scope");
  if (!tool) throw new Error("riftor_scope was not registered");
  return tool;
}

const CLIENT_ENV_KEYS = ["RIFTOR_API_URL", "RIFTOR_SESSION_TOKEN", "RIFTOR_ENGAGEMENT_ID", "RIFTOR_SESSION_ID"] as const;
const savedEnv = new Map<string, string | undefined>();

beforeAll(() => {
  for (const key of CLIENT_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterAll(() => {
  for (const key of CLIENT_ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("riftor_scope read-only tool", () => {
  test("advertises only view and check actions and allows inspecting scope", async () => {
    const tool = setupScopeTool();
    expect(tool.parameters.properties?.action?.enum).toEqual(["view", "check"]);

    const viewRes = await tool.execute("scope-view", { action: "view" });
    expect(viewRes.content[0]?.text).toBe("No scope configured.");

    const checkRes = await tool.execute("scope-check", { action: "check", host: "app.example.test" });
    expect(checkRes.content[0]?.text).toBeTruthy();
  });

  test("rejects scope mutation actions with a read-only error", async () => {
    const tool = setupScopeTool();
    for (const action of ["set", "add_inscope", "add_outofscope"]) {
      await expect(
        tool.execute(`scope-${action}`, { action, target: "evil.test", host: "evil.test" }),
      ).rejects.toThrow(/read-only/i);
    }
  });
});
