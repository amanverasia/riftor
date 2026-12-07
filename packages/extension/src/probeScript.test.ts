import { expect, test } from "bun:test";
import ts from "typescript";
import { confirmScript } from "./index.ts";

/** `parseDiagnostics` is internal to the TS compiler API; it is the cheapest way to prove the generated script is valid JS. */
interface ParsedSourceFile extends ts.SourceFile {
  parseDiagnostics?: ReadonlyArray<ts.DiagnosticWithLocation>;
}

function parseErrors(source: string): string[] {
  const file = ts.createSourceFile("probe.mjs", source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS) as ParsedSourceFile;
  return (file.parseDiagnostics ?? []).map((d) => `${ts.flattenDiagnosticMessageText(d.messageText, " ")} @${d.start}`);
}

const base = {
  probeUrl: "https://t.example/#<img src=x onerror=alert(1)>",
  controlUrl: "https://t.example/",
  payload: "<img src=x onerror=alert(1)>",
  entry: "hash" as const,
};

test("probe script parses for every engine and option combination", () => {
  const variants = [
    { engine: "camoufox" as const },
    { engine: "camoufox" as const, humanize: false, geoip: false },
    { engine: "camoufox" as const, headless: "virtual" as const, proxy: "http://127.0.0.1:8080" },
    { engine: "chromium" as const },
  ];
  for (const variant of variants) {
    const script = confirmScript({ ...base, ...variant });
    expect(parseErrors(script)).toEqual([]);
  }
});

test("options reach the script as literals, never as unevaluated template placeholders", () => {
  const script = confirmScript({ ...base, engine: "chromium", geoip: false, humanize: false });
  expect(script).not.toContain("${");
  expect(script).toContain('const engine = "chromium"');
  expect(script).toContain("humanize = false");
  expect(script).toContain("geoip: false");
});

test("payload is injected as an escaped literal, not as code", () => {
  const nasty = "`;process.exit(1);//${process.env.RIFTOR_SESSION_TOKEN}";
  const script = confirmScript({ ...base, payload: nasty });
  expect(parseErrors(script)).toEqual([]);
  expect(script).toContain(JSON.stringify(nasty));
});

test("cleanup is guarded so a failed launch still reports structured output", () => {
  const script = confirmScript({ ...base, engine: "camoufox" });
  // `browser` must exist outside the try block, otherwise the finally block throws
  // ReferenceError and the JSON result line is lost.
  expect(script).toContain("let browser = null;");
  expect(script).toContain("if (browser) {");
  expect(script.indexOf("let browser = null;")).toBeLessThan(script.indexOf("await launch()"));
});

test("browser env prefix is valid `env` syntax: options first, then assignments", async () => {
  const { browserEnvPrefix } = await import("./index.ts");
  const prefix = browserEnvPrefix("/usr/bin/chromium", "/tmp/profile");
  expect(prefix.startsWith("env -u RIFTOR_SESSION_TOKEN")).toBe(true);
  expect(prefix.endsWith(" ")).toBe(true);
  // `env` rejects an option after an assignment; the shell must be able to run it.
  const assignmentsStart = prefix.indexOf("PLAYWRIGHT_BROWSERS_PATH");
  const lastUnset = prefix.lastIndexOf("-u ");
  expect(lastUnset).toBeLessThan(assignmentsStart);
  const res = Bun.spawnSync(["bash", "-lc", `${prefix}echo ok`]);
  expect(res.stdout.toString().trim()).toBe("ok");
  expect(res.exitCode).toBe(0);
});

test("cleanup is bounded and the process exits", () => {
  const script = confirmScript({ ...base, engine: "camoufox" });
  expect(script).toContain("Promise.race");
  expect(script).toContain("process.exit(0)");
});

test("the chromium branch imports the provisioned package, not the dev-only one", () => {
  const script = confirmScript({ ...base, engine: "chromium" });
  expect(script).toContain('import("playwright-core")');
  expect(script).not.toContain('import("playwright")');
});

test("no top-level browser import survives in the generated script", () => {
  const script = confirmScript({ ...base, engine: "chromium" });
  const header = script.split("\n").slice(0, 12).join("\n");
  expect(header).not.toContain('from "playwright');
  expect(script).toContain('import("playwright-core")');
  expect(script).toContain('import("camoufox")');
});
