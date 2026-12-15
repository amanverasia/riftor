import { expect, type Page, type Route, test } from "@playwright/test";
import { countRenders, installRenderProbe } from "./helpers/renderProbe.ts";
import { startTestServer, type TestServerHandle } from "./helpers/testServer.ts";

let server: TestServerHandle;
test.beforeAll(async () => {
  server = await startTestServer();
});
test.afterAll(async () => {
  await server?.stop();
});

// 1x1 JPEG
const pixel = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

function context(id: string, title = "Sign in") {
  return {
    contextId: id, engagementId: server.engagementId, machineId: "mch_local", kind: "interactive",
    label: `Context ${id}`, title, url: "https://app.example.test/", viewport: { width: 800, height: 500 },
    createdAt: "2026-01-02T12:00:00.000Z", lastActivityAt: new Date().toISOString(), blockedCount: 0, hasFrame: true,
  };
}

function frame(id: string, seq: number) {
  const { engagementId, machineId, url, title } = context(id);
  return {
    contextId: id, engagementId, machineId, url, title, seq, mimeType: "image/jpeg", frameBase64: pixel,
    width: 800, height: 500, capturedAt: new Date().toISOString(),
  };
}

async function openBrowserTab(page: Page, onFrame: (route: Route, id: string) => unknown) {
  await page.route("**/browser/contexts", (route) => route.fulfill({ json: { contexts: [context("one"), context("two")] } }));
  await page.route("**/browser/contexts/*/frame?*", (route) =>
    onFrame(route, /contexts\/(\w+)\/frame/.exec(route.request().url())![1]!));
  await page.goto(`${server.url}/?tab=browser#token=${encodeURIComponent(server.operatorToken)}`);
  await expect(page.getByRole("button", { name: /Context one/ })).toBeVisible();
}

test("an unchanged page costs no rendering, and a slow frame is never overtaken", async ({ page }) => {
  await installRenderProbe(page);
  let polls = 0;
  let held: Route | undefined;
  let hold = false;
  await openBrowserTab(page, (route, id) => {
    polls++;
    if (hold) held = route;
    else return route.fulfill({ json: { context: context(id), frame: frame(id, 1) } });
  });
  await expect(page.getByRole("img", { name: /Live viewport/ })).toBeVisible();
  await expect.poll(() => polls).toBeGreaterThan(1);
  const settled = polls;
  const idle = await countRenders(page, () => page.waitForTimeout(2200));
  expect(polls).toBeGreaterThan(settled);
  // Before, each poll rendered the whole workspace. The connection status may still tick.
  expect(idle.rendered).toBeLessThan(10);

  hold = true;
  await expect.poll(() => held).toBeDefined();
  const whileSlow = polls;
  await page.waitForTimeout(2200);
  expect(polls).toBe(whileSlow);
  hold = false;
  await held!.fulfill({ json: { context: context("one", "Dashboard"), frame: frame("one", 2) } });
  await expect(page.getByText("Dashboard", { exact: true }).last()).toBeVisible();
  await expect.poll(() => polls).toBeGreaterThan(whileSlow);
});

test("polling stops in a hidden tab", async ({ page }) => {
  let polls = 0;
  await openBrowserTab(page, (route, id) => {
    polls++;
    return route.fulfill({ json: { context: context(id), frame: frame(id, polls) } });
  });
  const setHidden = (hidden: boolean) => page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await expect.poll(() => polls).toBeGreaterThan(0);
  await setHidden(true);
  await page.waitForTimeout(200);
  const whenHidden = polls;
  await page.waitForTimeout(2200);
  expect(polls).toBe(whenHidden);
  await setHidden(false);
  await expect.poll(() => polls, { timeout: 500 }).toBe(whenHidden + 1);
});

test("a wheel gesture takes a few requests and keeps its full distance", async ({ page }) => {
  await openBrowserTab(page, (route, id) => route.fulfill({ json: { context: context(id), frame: frame(id, 1) } }));
  const sent: Array<{ type: string; deltaY: number }> = [];
  await page.route("**/browser/contexts/*/input", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: { context: context("one") } });
  });
  await page.getByRole("group", { name: "Interactive browser viewport" }).evaluate(async (viewport) => {
    for (let i = 0; i < 60; i++) {
      viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 4, clientX: 400, clientY: 400 }));
      await new Promise((done) => setTimeout(done, 4));
    }
  });
  const distance = () => sent.reduce((sum, event) => sum + event.deltaY, 0);
  await expect.poll(distance).toBe(240);
  expect(sent.every((event) => event.type === "scroll")).toBe(true);
  expect(sent.length).toBeLessThanOrEqual(8);
});

test("the chosen context stays selected while the list keeps changing", async ({ page }) => {
  const polled: string[] = [];
  await openBrowserTab(page, (route, id) => {
    polled.push(id);
    return route.fulfill({ json: { context: context(id, `Title ${polled.length}`), frame: frame(id, polled.length) } });
  });
  await page.getByRole("button", { name: /Context two/ }).click();
  await expect.poll(() => polled.filter((id) => id === "two").length, { timeout: 5000 }).toBeGreaterThan(2);
  expect(polled.slice(polled.indexOf("two"))).not.toContain("one");
});
