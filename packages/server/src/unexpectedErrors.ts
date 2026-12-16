const SOURCE_FILE = /[\\/]([A-Za-z0-9]+\.tsx?):(\d{1,7}):(\d{1,7})\)?$/;

/** Where in Riftor's code it happened. Folders are left out, because they can contain a user name. */
function sourceLocations(error: unknown): string[] {
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
  return stack
    .split("\n")
    .flatMap((line) => (line.trimStart().startsWith("at ") ? [SOURCE_FILE.exec(line.trimEnd())] : []))
    .flatMap((match) => (match ? [`${match[1]}:${match[2]}:${match[3]}`] : []))
    .slice(0, 5);
}

/**
 * Logs an error that Riftor survives although it wasn't expected. `during` says what Riftor was doing.
 * The text of the error is left out, because it can contain private data, but codes such as
 * `SQLITE_FULL` are useful.
 */
export function logUnexpectedError(during: string, error: unknown): void {
  const { name, code } = (error ?? {}) as Record<string, unknown>;
  const word = (value: unknown) => (typeof value === "string" && /^\w{1,60}$/.test(value) ? value : undefined);
  console.error(JSON.stringify({
    event: "unexpected_error",
    during: during.slice(0, 100),
    error: word(name),
    code: word(code),
    locations: sourceLocations(error),
  }));
}

/**
 * Keeps this process running if an error isn't handled anywhere. It would end all agents on this
 * machine as well. Call it after the start, so that a problem there is still reported as usual.
 */
export function surviveUnexpectedErrors(): void {
  process.on("uncaughtException", (error) => logUnexpectedError("background work", error));
  process.on("unhandledRejection", (error) => logUnexpectedError("background work", error));
}
