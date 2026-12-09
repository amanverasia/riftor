import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveScopedWorkdir } from "./scopedWorkdir.ts";

test("local overrides resolve inside the workspace and reject data directories and symlink escapes", () => {
  const tmp = mkdtempSync(join(tmpdir(), "riftor-scoped-workdir-"));
  try {
    const root = realpathSync(tmp);
    const dataDir = join(root, "data");
    const workspace = join(root, "workspace");
    mkdirSync(dataDir);
    mkdirSync(workspace);
    symlinkSync(dataDir, join(workspace, "alias"));
    const base = { engagement: { slug: "fixture", workdir: workspace }, machine: { kind: "local" }, dataDir } as const;
    expect(resolveScopedWorkdir({ ...base, workdir: "notes/receipts" })).toEqual({
      workdir: join(workspace, "notes", "receipts"),
    });
    expect(resolveScopedWorkdir({ ...base, workdir: workspace })).toEqual({ workdir: workspace });
    for (const workdir of ["alias/nested", "notes/../drafts", dataDir, workspace + "-adjacent"]) {
      expect(resolveScopedWorkdir({ ...base, workdir })).toHaveProperty("error");
    }

    const managed = { ...base, engagement: { slug: "fixture", workdir: join(dataDir, "engagements", "fixture") } };
    expect(resolveScopedWorkdir(managed)).toEqual({ workdir: managed.engagement.workdir });
    expect(resolveScopedWorkdir({ ...managed, workdir: "." })).toHaveProperty("error");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("remote override paths resolve against the configured POSIX workspace", () => {
  const base = {
    engagement: { slug: "fixture", workdir: "/local/fixture" },
    machine: { kind: "remote_daemon", remoteWorkdir: "/var/work/fixture" },
    dataDir: "/var/work/fixture/private-data",
  } as const;
  expect(resolveScopedWorkdir({ ...base, workdir: "receipts" })).toEqual({
    workdir: "/var/work/fixture/receipts",
  });
  for (const workdir of ["../other", "/local/fixture", "private-data", "~/other", "C:\\other"]) {
    expect(resolveScopedWorkdir({ ...base, workdir })).toHaveProperty("error");
  }
});
