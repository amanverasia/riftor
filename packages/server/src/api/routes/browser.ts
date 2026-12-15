import type { BrowserInputEvent } from "@riftor/contracts";
import { errJson, json } from "../http.ts";
import { number, oneOf, readBody, requiredText, text } from "../requestBody.ts";
import type { EngagementRouteContext, RouteContext } from "./context.ts";

/** The browser runtime of each machine. */
export async function browserRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, url, path, method, principal, browserHub } = ctx;

  if (path === "/api/browser/status" && method === "GET") {
    if (!browserHub) return errJson("Browser harness unavailable", 500);
    const machineId = url.searchParams.get("machineId")?.trim() || undefined;
    const statuses = await browserHub.getStatuses({
      machineId,
      viewer: principal?.role === "viewer",
    });
    return json({ statuses });
  }
  if (path === "/api/browser/install" && method === "POST") {
    if (!browserHub) return errJson("Browser harness unavailable", 500);
    const { machineId } = await readBody(req, { machineId: requiredText });
    const status = await browserHub.installRuntime(machineId.trim());
    return json({ status });
  }

  return null;
}

/** Browser contexts and profiles of one engagement. */
export async function engagementBrowserRoutes(ctx: EngagementRouteContext): Promise<Response | null> {
  const { req, url, method, principal, sessionCtx, browserHub, engId, sub } = ctx;

  if (sub === "browser" || sub.startsWith("browser/")) {
    if (sessionCtx && !principal) {
      return errJson("Forbidden: use /api/agent/browser/action for agent browser access", 403);
    }
    if (!browserHub) return errJson("Browser harness unavailable", 500);

    if (sub === "browser/contexts" && method === "GET") {
      return json({ contexts: browserHub.listContexts(engId) });
    }
    if (sub === "browser/contexts" && method === "POST") {
      const body = await readBody(req, { machineId: text, url: text, profileName: text, label: text });
      const context = await browserHub.openInteractiveContext({
        engagementId: engId,
        machineId: body.machineId,
        url: body.url,
        profileName: body.profileName,
        label: body.label,
      });
      return json({ context }, 201);
    }

    const ctxDelMatch = sub.match(/^browser\/contexts\/([^/]+)$/);
    if (ctxDelMatch && method === "DELETE") {
      await browserHub.closeContext(engId, decodeURIComponent(ctxDelMatch[1]!));
      return json({ ok: true });
    }

    const ctxFrameMatch = sub.match(/^browser\/contexts\/([^/]+)\/frame$/);
    if (ctxFrameMatch && method === "GET") {
      const { context, frame } = await browserHub.getLiveFrame(
        engId,
        decodeURIComponent(ctxFrameMatch[1]!),
      );
      if (url.searchParams.get("format") === "json") {
        return json({ context, frame });
      }
      if (!frame) {
        return new Response(null, {
          status: 204,
          headers: {
            "Cache-Control": "no-store",
            "X-Riftor-Browser-Context": context.contextId,
            "X-Riftor-Browser-Url": encodeURIComponent(context.url),
            "X-Riftor-Browser-Blocked": String(context.blockedCount),
          },
        });
      }
      return new Response(Buffer.from(frame.frameBase64, "base64"), {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "Cache-Control": "no-store",
          "X-Riftor-Browser-Context": frame.contextId,
          "X-Riftor-Browser-Machine": frame.machineId,
          "X-Riftor-Browser-Url": encodeURIComponent(frame.url),
          "X-Riftor-Browser-Title": encodeURIComponent(frame.title),
          "X-Riftor-Browser-Seq": String(frame.seq),
          "X-Riftor-Browser-Width": String(frame.width),
          "X-Riftor-Browser-Height": String(frame.height),
          "X-Riftor-Browser-Captured-At": frame.capturedAt,
          "X-Riftor-Browser-Blocked": String(context.blockedCount),
        },
      });
    }

    const ctxInputMatch = sub.match(/^browser\/contexts\/([^/]+)\/input$/);
    if (ctxInputMatch && method === "POST") {
      const event = await readBody(req, {
        type: requiredText,
        x: number,
        y: number,
        button: oneOf(["left", "middle", "right"]),
        clickCount: number,
        text,
        key: text,
        modifiers: number,
        deltaX: number,
        deltaY: number,
        url: text,
      });
      const context = await browserHub.dispatchInput(
        engId,
        decodeURIComponent(ctxInputMatch[1]!),
        event as BrowserInputEvent,
      );
      return json({ context });
    }

    const ctxShotMatch = sub.match(/^browser\/contexts\/([^/]+)\/screenshot$/);
    if (ctxShotMatch && method === "POST") {
      const body = await readBody(req, { title: text, findingId: text, format: oneOf(["jpeg", "png"]) });
      const evidence = await browserHub.captureScreenshotEvidence({
        engagementId: engId,
        contextId: decodeURIComponent(ctxShotMatch[1]!),
        title: body.title,
        findingId: body.findingId,
        format: body.format,
        source: "manual",
      });
      return json({ evidence }, 201);
    }

    if (sub === "browser/profiles" && method === "GET") {
      return json({ profiles: browserHub.listProfiles(engId) });
    }

    const ctxSaveProfMatch = sub.match(/^browser\/contexts\/([^/]+)\/save-profile$/);
    if (ctxSaveProfMatch && method === "POST") {
      const body = await readBody(req, { name: requiredText });
      const profile = await browserHub.saveProfileFromContext(
        engId,
        decodeURIComponent(ctxSaveProfMatch[1]!),
        body.name.trim(),
      );
      return json({ profile }, 201);
    }

    const ctxLoadProfMatch = sub.match(/^browser\/contexts\/([^/]+)\/load-profile$/);
    if (ctxLoadProfMatch && method === "POST") {
      const body = await readBody(req, { name: requiredText });
      const context = await browserHub.loadProfileIntoContext(
        engId,
        decodeURIComponent(ctxLoadProfMatch[1]!),
        body.name.trim(),
      );
      return json({ context });
    }

    const profDelMatch = sub.match(/^browser\/profiles\/([^/]+)$/);
    if (profDelMatch && method === "DELETE") {
      const deleted = browserHub.deleteProfile(engId, decodeURIComponent(profDelMatch[1]!));
      if (!deleted) return errJson("Browser profile not found", 404);
      return json({ ok: true });
    }
  }

  return null;
}
