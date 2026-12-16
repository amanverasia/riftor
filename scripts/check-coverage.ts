import { appendFileSync, readFileSync } from "node:fs";

// Gate the workspace as a whole. Bun's native threshold also rejects individual
// files, even when the suite's aggregate coverage is above the requested floor.
const report = readFileSync(process.argv[2] ?? "dist/coverage/lcov.info", "utf8");
const records = report.split("end_of_record").filter((record) => record.trim());

function total(field: string): number {
  const pattern = new RegExp(`^${field}:(\\d+)$`, "m");
  return records.reduce((sum, record) => {
    const match = pattern.exec(record);
    if (!match) throw new Error(`Incomplete LCOV record: missing ${field}`);
    return sum + Number(match[1]);
  }, 0);
}

const summary = ["## Test coverage", "", "| | Covered | Share | Minimum |", "| --- | ---: | ---: | ---: |"];

function check(label: string, hits: number, found: number, minimum: number): void {
  if (!found || hits > found) throw new Error(`Invalid LCOV totals for ${label}: ${hits}/${found}`);
  const percent = (100 * hits) / found;
  const passed = percent >= minimum;
  console.log(`${label}: ${hits}/${found} (${percent.toFixed(2)}%, minimum ${minimum}%)`);
  summary.push(`| ${passed ? "✅" : "❌"} ${label} | ${hits} of ${found} | ${percent.toFixed(2)}% | ${minimum}% |`);
  if (!passed) process.exitCode = 1;
}

check("Lines", total("LH"), total("LF"), 85);
check("Functions", total("FNH"), total("FNF"), 80);

// GitHub shows this on the page of the run. Bun's own table has different totals, because
// it averages the percentages of all files, however small they are.
const summaryFile = process.env.GITHUB_STEP_SUMMARY;
if (summaryFile) appendFileSync(summaryFile, `${summary.join("\n")}\n`);
