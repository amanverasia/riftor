import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Counts = readonly [hit: number, found: number];

describe("the coverage gate", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function run(files: Array<{ functions: Counts; lines: Counts }>, inActions = true) {
    const dir = mkdtempSync(join(tmpdir(), "riftor-coverage-"));
    dirs.push(dir);
    const report = join(dir, "lcov.info");
    const summary = join(dir, "summary.md");
    writeFileSync(
      report,
      files
        .map(({ functions, lines }, i) =>
          `TN:\nSF:file${i}.ts\nFNF:${functions[1]}\nFNH:${functions[0]}\nLF:${lines[1]}\nLH:${lines[0]}\nend_of_record\n`,
        )
        .join(""),
    );
    const { GITHUB_STEP_SUMMARY: _, ...env } = process.env;
    const { exitCode, stdout } = Bun.spawnSync([process.execPath, join(import.meta.dir, "check-coverage.ts"), report], {
      env: inActions ? { ...env, GITHUB_STEP_SUMMARY: summary } : env,
    });
    return { exitCode, log: stdout.toString(), summary: existsSync(summary) ? readFileSync(summary, "utf8") : null };
  }

  test("publishes the totals it decides by, also when they are too low", () => {
    // The average of both files would be 90%, which is enough.
    const { exitCode, log, summary } = run([
      { functions: [1, 1], lines: [1, 1] },
      { functions: [9, 10], lines: [80, 100] },
    ]);
    expect(exitCode).toBe(1);
    expect(log).toBe("Lines: 81/101 (80.20%, minimum 85%)\nFunctions: 10/11 (90.91%, minimum 80%)\n");
    expect(summary).toContain("| ❌ Lines | 81 of 101 | 80.20% | 85% |\n| ✅ Functions | 10 of 11 | 90.91% | 80% |\n");
  });

  test("passes at exactly the minimum, and needs no summary file", () => {
    const { exitCode, log, summary } = run([{ functions: [80, 100], lines: [85, 100] }], false);
    expect(exitCode).toBe(0);
    expect(log).toContain("Lines: 85/100 (85.00%, minimum 85%)");
    expect(summary).toBeNull();
  });
});
