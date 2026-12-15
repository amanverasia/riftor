import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Scope } from "@riftor/contracts";

const WORKSPACE_DIRS = [
  "recon",
  "poc",
  "artifacts",
  "notes",
  "reports",
  "loot",
  "requests",
  "wordlists",
];

/** Create an engagement's folders, its scope.md and a .gitignore for captured data. */
export async function scaffoldEngagementWorkdir(
  workdir: string,
  scope: Scope,
): Promise<void> {
  if (!workdir) return;
  try {
    for (const dir of WORKSPACE_DIRS) {
      await mkdir(join(workdir, dir), { recursive: true });
    }
    const scopeMd = [
      `# Scope — ${scope.target}`,
      "",
      `- **Platform:** ${scope.platform || "N/A"}`,
      `- **Mode:** ${scope.mode}`,
      "",
      "## In-Scope",
      ...(scope.inScope.length ? scope.inScope.map((s) => `- \`${s}\``) : ["_(none)_"]),
      "",
      "## Out-of-Scope",
      ...(scope.outOfScope.length ? scope.outOfScope.map((s) => `- \`${s}\``) : ["_(none)_"]),
      ...(scope.notes ? ["", "## Notes", scope.notes] : []),
      "",
    ].join("\n");
    await writeFile(join(workdir, "scope.md"), scopeMd, "utf8");

    const giPath = join(workdir, ".gitignore");
    const marker = "loot/\nrequests/\nartifacts/\n*.key\n*.pem\n*.token\n";
    const existing = await readFile(giPath, "utf8").catch(() => "");
    if (!existing.includes("loot/")) {
      await writeFile(giPath, existing ? `${existing}\n${marker}` : marker, "utf8");
    }
  } catch {
    // Non-fatal if workspace directory isn't locally writable
  }
}
