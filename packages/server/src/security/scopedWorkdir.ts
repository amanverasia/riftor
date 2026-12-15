import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import type { Engagement, Machine, Loose } from "@riftor/contracts";

function isWithinDir(candidate: string, root: string, separator: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(separator) ? root : root + separator);
}

// Resolve existing ancestors even when the eventual working directory needs to be created.
function canonicalLocalPath(path: string): string {
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return join(canonicalLocalPath(dirname(path)), basename(path));
  }
  return realpathSync(path);
}

function expandLocalHome(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function resolveScopedWorkdir(input: Loose<{
  workdir?: string;
  engagement: Pick<Engagement, "slug" | "workdir">;
  machine: Pick<Machine, "kind" | "remoteWorkdir">;
  dataDir: string;
}>): { workdir: string } | { error: string } {
  const requested = input.workdir;
  if (requested !== undefined && (typeof requested !== "string" || !requested.trim() ||
    requested.includes("\0") || /^[A-Za-z]:/.test(requested) || requested.includes("\\"))) {
    return { error: "Forbidden: invalid workdir" };
  }
  if (requested?.split("/").includes("..")) {
    return { error: "Forbidden: workdir must not contain '..'" };
  }

  const outsideWorkspace = { error: "Forbidden: workdir is outside the engagement workspace root" };
  const protectedDirectory = { error: "Forbidden: workdir must not be under the Riftor data directory" };
  if (input.machine.kind !== "local") {
    const configuredRoot = input.machine.remoteWorkdir || `/tmp/riftor/${input.engagement.slug}`;
    if (!posix.isAbsolute(configuredRoot) || requested?.startsWith("~")) return outsideWorkspace;
    const root = posix.resolve(configuredRoot);
    const target = posix.resolve(root, requested ?? ".");
    if (isWithinDir(target, posix.resolve(input.dataDir), "/")) return protectedDirectory;
    if (!isWithinDir(target, root, "/")) return outsideWorkspace;
    return { workdir: target };
  }

  try {
    const root = resolve(expandLocalHome(input.engagement.workdir));
    const target = resolve(root, requested === undefined ? "." : expandLocalHome(requested));
    if (!isWithinDir(target, root, sep)) return outsideWorkspace;

    const canonicalRoot = canonicalLocalPath(root);
    const canonicalTarget = canonicalLocalPath(target);
    if (!isWithinDir(canonicalTarget, canonicalRoot, sep)) return outsideWorkspace;

    const dataDir = resolve(input.dataDir);
    const canonicalDataDir = canonicalLocalPath(dataDir);
    // Riftor's built-in default is a managed workspace under the data directory.
    const managedWorkspace = join("engagements", input.engagement.slug);
    const isManagedDefault = requested === undefined &&
      target === join(dataDir, managedWorkspace) &&
      canonicalTarget === join(canonicalDataDir, managedWorkspace);
    if (!isManagedDefault && (
      isWithinDir(target, dataDir, sep) || isWithinDir(canonicalTarget, canonicalDataDir, sep)
    )) return protectedDirectory;
    return { workdir: canonicalTarget };
  } catch {
    return { error: "Forbidden: workdir could not be resolved" };
  }
}
