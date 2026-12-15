import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { startTestServer, type TestServerHandle } from "./helpers/testServer.ts";

let server: TestServerHandle;
test.beforeAll(async () => {
  server = await startTestServer();
});
test.afterAll(async () => {
  await server?.stop();
});

function hasSavedSignIn(page: Page) {
  return page.evaluate(() => Boolean(localStorage.getItem("riftor.authToken")));
}

// A rejected upgrade produces an opaque close event; no HTTP status is exposed.
async function rejectUpgrades(page: Page) {
  await page.addInitScript(() => {
    class RefusedSocket {
      onclose: ((event: CloseEvent) => void) | null = null;
      constructor() {
        queueMicrotask(() => this.onclose?.(new CloseEvent("close", { code: 1006 })));
      }
      close() {}
    }
    Object.defineProperty(window, "WebSocket", { value: RefusedSocket });
  });
}

test("revocation clears the credential, the form and previously visible private views", async ({ page }) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\?/, (socket) => { sockets.push(socket); });
  await page.goto(server.url);
  const input = page.getByLabel("Operator or Pairing Token");
  await input.fill(server.viewerToken);
  await page.getByRole("button", { name: "Connect to Control Plane" }).click();
  const heading = page.getByRole("heading", { name: server.engagementName });
  await expect(heading).toBeVisible();
  await expect(page.getByText("Viewer · read-only").first()).toBeVisible();
  await expect.poll(() => sockets.length).toBe(1);
  await sockets[0]!.close({ code: 4001, reason: "Access token revoked" });
  await expect(page.getByRole("alert")).toContainText("revoked");
  await expect(input).toHaveValue("");
  await expect(heading).toHaveCount(0);
  expect(await hasSavedSignIn(page)).toBe(false);
});

test("a rejected upgrade followed by 401 returns to sign-in without losing navigation", async ({ page }) => {
  await rejectUpgrades(page);
  let identityChecks = 0;
  await page.route("**/api/auth/me", (route) => {
    if (++identityChecks === 1) return route.continue();
    return route.fulfill({ status: 401, body: "Unauthorized" });
  });
  await page.goto(`${server.url}/?nav_check=preserve#token=${encodeURIComponent(server.viewerToken)}`);
  await expect(page.getByRole("alert")).toContainText("Sign in again");
  expect(identityChecks).toBe(2);
  expect(await hasSavedSignIn(page)).toBe(false);
  expect(new URL(page.url()).searchParams.get("nav_check")).toBe("preserve");
  expect(new URL(page.url()).hash).toBe("");
  await expect(page.getByRole("button", { name: "Reconnect now" })).toHaveCount(0);
});

test("network errors and 403 keep the sign-in but automatic retries stop", async ({ page }) => {
  await rejectUpgrades(page);
  const start = new Date("2026-01-02T12:00:00Z");
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 60_000));
  let identityChecks = 0;
  await page.route("**/api/auth/me", (route) => {
    if (++identityChecks === 1) return route.continue();
    if (identityChecks === 2) return route.fulfill({ status: 403, json: { error: "Forbidden" } });
    return route.abort("internetdisconnected");
  });
  await page.goto(`${server.url}/#token=${encodeURIComponent(server.viewerToken)}`);
  for (let attempt = 1; attempt <= 5; attempt++) {
    await expect(page.getByText(`reconnecting (attempt ${attempt})`, { exact: false })).toBeVisible();
    await page.clock.fastForward(20_000);
  }
  await expect.poll(() => identityChecks).toBe(7);
  await expect(page.getByText("Live connection disconnected.", { exact: false })).toBeVisible();
  await page.clock.fastForward(120_000);
  expect(identityChecks).toBe(7);
  expect(await hasSavedSignIn(page)).toBe(true);
  await expect(page.getByRole("button", { name: "Reconnect now" })).toBeVisible();
});

test("another tab changing identity hides private views without deleting its replacement", async ({ page, context }) => {
  await page.goto(`${server.url}/#token=${encodeURIComponent(server.viewerToken)}`);
  const heading = page.getByRole("heading", { name: server.engagementName });
  await expect(heading).toBeVisible();
  const other = await context.newPage();
  await other.goto(`${server.url}/api/health`);
  await other.evaluate(() => localStorage.setItem("riftor.authToken", "synthetic-new-sign-in"));
  await expect(page.getByRole("alert")).toContainText("another tab");
  await expect(heading).toHaveCount(0);
  expect(await other.evaluate(() => localStorage.getItem("riftor.authToken"))).toBe("synthetic-new-sign-in");
  await other.close();
});

test("sign-in pages don't forward the query token to scripts or styles", async ({ page }) => {
  const referrers: Array<string | undefined> = [];
  page.on("request", (request) => {
    if (["script", "stylesheet"].includes(request.resourceType())) referrers.push(request.headers().referer);
  });
  const response = await page.goto(`${server.url}/?token=${encodeURIComponent(server.viewerToken)}`);
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  expect(response?.headers()["cache-control"]).toBe("no-store");
  await expect(page.getByRole("heading", { name: server.engagementName })).toBeVisible();
  expect(referrers.length).toBeGreaterThan(0);
  expect(referrers.every((value) => !value)).toBe(true);
  const plain = await page.request.get(`${server.url}/`);
  expect(plain.headers()["cache-control"]).toBe("no-cache");
});
