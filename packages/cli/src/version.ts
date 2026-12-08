// The workspace root package.json is the single source of truth for the Riftor
// version. Importing it as JSON means Bun embeds the value into the standalone
// binary at build time, so `riftor --version` works both from source and from a
// compiled release binary without reading the filesystem at runtime.
import rootPackage from "../../../package.json";

export const RIFTOR_VERSION: string =
  typeof rootPackage.version === "string" && rootPackage.version.length > 0
    ? rootPackage.version
    : "0.0.0";

export function versionLine(): string {
  return `riftor ${RIFTOR_VERSION}`;
}
