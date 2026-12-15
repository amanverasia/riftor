/** The files in `routes/`. A test fails if one is missing here. */
const ROUTE_FILES = [
  "access", "agent", "assets", "browser", "context", "engagements", "findings", "integrations", "machines", "sessions", "settings", "workspace",
];
const KNOWN_FRAME_RE = new RegExp(`[\\\\/](routes\\.ts|index\\.ts|routes[\\\\/](?:${ROUTE_FILES.join("|")})\\.ts):(\\d{1,7}):(\\d{1,7})\\)?$`);

// Exception text, function names and paths can all carry private data. Retain
// only line/column references in known entry points, never the raw stack.
function sourceLocations(error: unknown): string[] {
  try {
    if (!(error instanceof Error) || typeof error.stack !== "string") return [];
    const locations: string[] = [];
    for (const frame of error.stack.split("\n").slice(1, 25)) {
      if (!frame.trimStart().startsWith("at ")) continue;
      const match = KNOWN_FRAME_RE.exec(frame);
      if (match) locations.push(`${match[1]!.replaceAll("\\", "/")}:${match[2]}:${match[3]}`);
      if (locations.length === 5) break;
    }
    return locations;
  } catch {
    // A custom stack getter should not defeat the error boundary.
    return [];
  }
}

export function internalError(req: Request, requestId: string, error?: unknown): Response {
  const method = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(req.method) ? req.method : "OTHER";
  console.error(JSON.stringify({
    event: "http.internal_error",
    requestId,
    method,
    status: 500,
    locations: sourceLocations(error),
  }));
  return Response.json(
    { error: "Internal server error", requestId },
    { status: 500, headers: { "X-Request-Id": requestId, "Cache-Control": "no-store" } },
  );
}
