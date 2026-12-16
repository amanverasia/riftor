import { expect, type Page, type Route, test } from "@playwright/test";
import { startTestServer, type TestServerHandle } from "./helpers/testServer.ts";

let server: TestServerHandle;
test.beforeAll(async () => {
  server = await startTestServer();
});
test.afterAll(async () => {
  await server?.stop();
});

const telemetry = "**/api/settings/telemetry";
const enabled = {
  enabled: true,
  active: true,
  reason: "enabled",
  noticeAcknowledged: false,
  endpoint: "https://usage.invalid",
};
const unavailable = { status: 503, json: { error: "Temporarily unavailable" } };

function openSettings(page: Page, token = server.masterToken) {
  return page.goto(`${server.url}/?tab=settings#token=${encodeURIComponent(token)}`);
}

test("opting out updates the usage notice and the preference together", async ({ page }) => {
  const writes: unknown[] = [];
  const off = { ...enabled, enabled: false, active: false, reason: "disabled_by_setting", noticeAcknowledged: true };
  await page.route(telemetry, (route) => {
    if (route.request().method() === "PUT") writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { status: writes.length ? off : enabled } });
  });

  await page.goto(`${server.url}/#token=${encodeURIComponent(server.masterToken)}`);
  const notice = page.getByRole("region", { name: "Usage data notice" });
  await notice.getByRole("button", { name: "Review in Settings" }).click();
  const preference = page.getByRole("switch", { name: "Send anonymous usage data" });
  await expect(preference).toBeChecked();
  await preference.click();
  await expect(preference).toHaveAccessibleDescription("Off · turned off in Settings");
  await expect(preference).not.toBeChecked();
  await expect(notice).toHaveCount(0);
  await page.getByRole("button", { name: "Dashboard", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(preference).not.toBeChecked();
  await expect(notice).toHaveCount(0);
  expect(writes).toEqual([{ enabled: false, acknowledgeNotice: true }]);
});

test("a failed notice dismissal is retryable and never changes the preference", async ({ page }) => {
  const writes: unknown[] = [];
  await page.route(telemetry, (route) => {
    if (route.request().method() === "PUT") {
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) return route.fulfill(unavailable);
    }
    return route.fulfill({ json: { status: { ...enabled, noticeAcknowledged: writes.length > 1 } } });
  });
  await openSettings(page);
  const notice = page.getByRole("region", { name: "Usage data notice" });
  const dismiss = notice.getByRole("button", { name: "Dismiss usage data notice" });
  await dismiss.click();
  await expect(notice.getByRole("alert")).toContainText("Could not save");
  await dismiss.click();
  await expect(notice).toHaveCount(0);
  await expect(page.getByRole("switch", { name: "Send anonymous usage data" })).toBeChecked();
  expect(writes).toEqual([{ acknowledgeNotice: true }, { acknowledgeNotice: true }]);
});

test("an unavailable status is distinct from off, and Retry only reads the preference", async ({ page }) => {
  const methods: string[] = [];
  await page.route(telemetry, (route) => {
    methods.push(route.request().method());
    if (methods.length === 1) return route.fulfill(unavailable);
    return route.fulfill({ json: { status: { ...enabled, noticeAcknowledged: true } } });
  });
  await openSettings(page);
  const section = page.getByRole("region", { name: "Usage data", exact: true });
  await expect(section.getByRole("alert")).toContainText("status unavailable");
  await expect(section.getByRole("switch")).toHaveCount(0);
  await section.getByRole("button", { name: "Retry" }).click();
  await expect(section.getByRole("switch")).toBeChecked();
  await expect(section.getByRole("switch")).toHaveAccessibleDescription("On · sending anonymous usage counts");
  await expect(section.getByRole("alert")).toHaveCount(0);
  expect(methods).toEqual(["GET", "GET"]);
});

test("opening Settings refreshes the notice's status and explains a new environment override", async ({ page }) => {
  const locked = { ...enabled, active: false, reason: "disabled_by_env", envVar: "DO_NOT_TRACK" };
  let overridden = false;
  await page.route(telemetry, (route) => route.fulfill({ json: { status: overridden ? locked : enabled } }));
  await page.goto(`${server.url}/#token=${encodeURIComponent(server.masterToken)}`);
  const notice = page.getByRole("region", { name: "Usage data notice" });
  await expect(notice).toBeVisible();
  overridden = true;
  await notice.getByRole("button", { name: "Review in Settings" }).click();
  const preference = page.getByRole("switch", { name: "Send anonymous usage data" });
  await expect(preference).toBeDisabled();
  await expect(preference).not.toBeChecked();
  await expect(preference).toHaveAccessibleDescription("Off · forced off by DO_NOT_TRACK");
  await expect(notice).toHaveCount(0);
});

test("Review in Settings leads to the preference from anywhere, and changes nothing", async ({ page }) => {
  const methods = new Set<string>();
  await page.route(telemetry, (route) => {
    methods.add(route.request().method());
    return route.fulfill({ json: { status: enabled } });
  });
  await page.setViewportSize({ width: 390, height: 664 });
  await page.goto(`${server.url}/#token=${encodeURIComponent(server.masterToken)}`);
  const notice = page.getByRole("region", { name: "Usage data notice" });
  const review = notice.getByRole("button", { name: "Review in Settings" });
  const heading = page.getByRole("heading", { name: "Usage data", exact: true });
  const preference = page.getByRole("switch", { name: "Send anonymous usage data" });

  // First from the dashboard, while Settings still has to load, and then from the end of Settings.
  for (const key of ["Enter", "Space", "Enter"]) {
    await review.press(key);
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
    await expect(preference).toBeInViewport();
    await page.getByRole("main").evaluate((main) => main.scrollTo(0, main.scrollHeight));
    await expect(preference).not.toBeInViewport();
  }
  await expect(preference).toBeChecked();
  expect([...methods]).toEqual(["GET"]);

  // Opening Settings in the usual way starts at the top.
  await page.setViewportSize({ width: 1280, height: 400 });
  await page.getByRole("button", { name: "Dashboard", exact: true }).click();
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  await settings.click();
  await expect(heading).toBeAttached();
  await expect(settings).toBeFocused();
});

test("only the current usage preview can render, and retry clears only its own error", async ({ page }) => {
  const previews: Route[] = [];
  const payload = (version: string, rollupPending: boolean) => ({
    json: { heartbeat: { version }, intervalSec: 900, rollupPending, rollup: { day: "2026-01-01" } },
  });
  await page.route(telemetry, (route) => route.fulfill(
    route.request().method() === "PUT" ? unavailable : { json: { status: { ...enabled, noticeAcknowledged: true } } },
  ));
  await page.route(`${telemetry}/preview`, (route) => { previews.push(route); });
  await openSettings(page);
  const section = page.getByRole("region", { name: "Usage data", exact: true });
  const toggle = section.getByRole("button", { name: "Show exactly what's sent" });
  const heartbeat = section.locator("pre").first();
  await section.getByRole("switch").click();
  const saveError = section.getByRole("alert").filter({ hasText: "Could not save" });
  await expect(saveError).toBeVisible();

  await toggle.click();
  await expect.poll(() => previews.length).toBe(1);
  await expect(section.getByText("Loading usage data preview…")).toBeVisible();
  await toggle.click();
  await toggle.click();
  await expect.poll(() => previews.length).toBe(2);
  await previews[1]!.fulfill(payload("newer", true));
  await expect(heartbeat).toContainText("newer");
  await previews[0]!.fulfill(payload("older", false));
  await (await previews[0]!.request().response())?.finished();
  await expect(heartbeat).toContainText("newer");
  await expect(section.getByText("The next daily summary in the queue, for 2026-01-01 (UTC).")).toBeVisible();

  await toggle.click();
  await toggle.click();
  await expect.poll(() => previews.length).toBe(3);
  await previews[2]!.fulfill(unavailable);
  await expect(section.getByText("Could not load the usage data preview.")).toBeVisible();
  await expect(heartbeat).toHaveCount(0);
  await section.getByRole("button", { name: "Retry" }).click();
  await expect.poll(() => previews.length).toBe(4);
  await previews[3]!.fulfill(payload("recovered", false));
  await expect(heartbeat).toContainText("recovered");
  await expect(section.getByText("An example of a daily summary, for 2026-01-01 (UTC). None is in the queue.")).toBeVisible();
  await expect(section.getByRole("alert")).toHaveCount(1);
  await expect(saveError).toBeVisible();
});

test("Appearance exposes the saved choice and the sidebar follows OS changes immediately", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openSettings(page, server.viewerToken);
  const group = page.getByRole("group", { name: "Appearance" });
  const selected = group.getByRole("button", { pressed: true });
  const quick = page.getByRole("button", { name: "Toggle theme" });
  const html = page.locator("html");
  await expect(selected).toHaveAccessibleName(/Paper Light/);
  await group.getByRole("button", { name: /Follow System/ }).press("Space");
  await expect(selected).toHaveAccessibleName(/Follow System/);
  await page.reload();
  await expect(selected).toHaveAccessibleName(/Follow System/);

  await page.emulateMedia({ colorScheme: "dark" });
  await expect(html).toHaveClass(/\bdark\b/);
  await expect(quick).toHaveAttribute("title", "Switch to Paper Light");
  await expect(selected).toHaveAccessibleName(/Follow System/);
  await quick.click();
  await expect(html).not.toHaveClass(/\bdark\b/);
  await expect(selected).toHaveAccessibleName(/Paper Light/);

  await group.getByRole("button", { name: /Follow System/ }).press("Enter");
  await expect(html).toHaveClass(/\bdark\b/);
  await page.emulateMedia({ colorScheme: "light" });
  await expect(quick).toHaveAttribute("title", "Switch to Warm Ink Dark");
  await quick.click();
  await expect(selected).toHaveAccessibleName(/Warm Ink Dark/);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.emulateMedia({ colorScheme: "light" });
  await expect(html).toHaveClass(/\bdark\b/);
});

test("theme cards keep their own colors, and the focus ring those of the page", async ({ page }) => {
  const light = { canvas: "rgb(246, 243, 236)", ink: "rgb(28, 26, 23)", accent: "rgb(43, 89, 70)" };
  const dark = { canvas: "rgb(20, 19, 17)", ink: "rgb(236, 231, 221)", accent: "rgb(114, 173, 146)" };
  await openSettings(page, server.viewerToken);
  const group = page.getByRole("group", { name: "Appearance" });

  for (const [choice, colorScheme, active] of [
    ["Paper Light", "dark", light],
    ["Warm Ink Dark", "light", dark],
    ["Follow System", "light", light],
    ["Follow System", "dark", dark],
  ] as const) {
    await page.emulateMedia({ colorScheme });
    await group.getByRole("button", { name: choice }).press("Enter");
    await expect(page.locator("body")).toHaveCSS("background-color", active.canvas);

    for (const [name, own] of [["Paper Light", light], ["Warm Ink Dark", dark]] as const) {
      const card = group.getByRole("button", { name }).locator("> span");
      await expect(card).toHaveCSS("background-color", own.canvas);
      await expect(card).toHaveCSS("color", own.ink);
      await expect(card.locator("span").last()).toHaveCSS("background-color", own.accent);
    }

    await group.getByRole("button").first().focus();
    for (const name of ["Paper Light", "Warm Ink Dark", "Follow System"]) {
      const button = group.getByRole("button", { name });
      await expect(button).toBeFocused();
      // One by one, because the order in `outline` depends on the version of Chromium.
      await expect(button).toHaveCSS("outline-color", active.accent);
      await expect(button).toHaveCSS("outline-style", "solid");
      await expect(button).toHaveCSS("outline-width", "2px");
      await page.keyboard.press("Tab");
    }
  }
});
