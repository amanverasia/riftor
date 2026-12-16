import { expect, test, type WebSocketRoute } from "@playwright/test";
import { startTestServer, type TestServerHandle } from "./helpers/testServer.ts";

let server: TestServerHandle;
test.beforeAll(async () => {
  server = await startTestServer();
});
test.afterAll(async () => {
  await server?.stop();
});

test("the engagement menu supports keyboard navigation, tabbing out and click-away", async ({ page }) => {
  await page.goto(`${server.url}/#token=${encodeURIComponent(server.masterToken)}`);
  const select = page.getByRole("combobox", { name: /^Engagement$/i });
  await expect(select).toHaveValue(server.engagementId);
  const trigger = page.getByRole("button", { name: "Edit or delete engagement" });
  const edit = page.getByRole("menuitem", { name: "Edit Engagement" });
  const remove = page.getByRole("menuitem", { name: "Delete Engagement" });
  await expect(trigger).toHaveAttribute("aria-haspopup", "menu");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(edit).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(remove).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(edit).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(select).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  await trigger.press("ArrowUp");
  await expect(remove).toBeFocused();
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  await trigger.click();
  await expect(edit).toBeFocused();
  await page.getByRole("heading", { name: server.engagementName }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("only the top mobile layer takes focus or responds to Escape", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${server.url}/#token=${encodeURIComponent(server.operatorToken)}`);
  const opener = page.getByRole("button", { name: "Open navigation menu" });
  await opener.click();
  const nav = page.getByRole("dialog", { name: "Navigation" });
  const trigger = nav.getByRole("button", { name: "Edit engagement" });
  await trigger.press("Space");
  await expect(nav.getByRole("menuitem")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  await trigger.press("Enter");
  await expect(nav.getByRole("menuitem", { name: "Edit Engagement" })).toBeFocused();
  await page.keyboard.press("Enter");
  const edit = page.getByRole("dialog", { name: "Edit Engagement" });
  const first = edit.getByRole("textbox", { name: "Name", exact: true });
  await expect(first).toBeFocused();
  // Even a script cannot move focus to the layer under a modal.
  await page.locator("#engagement-switcher").evaluate((element) => (element as HTMLElement).focus());
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(edit.getByRole("button", { name: "Save Changes" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  const queue = nav.getByRole("button", { name: /Approval Queue/ });
  await queue.click();
  const close = page.getByRole("button", { name: "Close approvals drawer" });
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(queue).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();

  await opener.click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(nav).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit / Manage" })).toBeVisible();
});

test("a choice in the mobile menu continues in that view, and closing the menu goes back to its button", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${server.url}/#token=${encodeURIComponent(server.operatorToken)}`);
  const opener = page.getByRole("button", { name: "Open navigation menu" });
  const nav = page.getByRole("dialog", { name: "Navigation" });

  // Settings still has to load. Then choose it again while it is already open.
  for (const key of ["Enter", "Space"]) {
    await opener.press("Enter");
    await nav.getByRole("button", { name: "Settings", exact: true }).press(key);
    await expect(nav).toHaveCount(0);
    await expect(page.getByRole("main", { name: "Settings" })).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(page.getByRole("group", { name: "Appearance" }).getByRole("button").first()).toBeFocused();

  for (const close of [
    () => page.keyboard.press("Escape"),
    () => page.mouse.click(380, 400), // Beside the menu
    () => nav.getByRole("button", { name: "Close navigation menu" }).press("Enter"),
  ]) {
    await opener.press("Enter");
    await expect(nav).toBeVisible();
    await close();
    await expect(nav).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
});

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`loading and connection indicators (prefers-reduced-motion: ${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    const still = reducedMotion === "reduce";
    // Holds the workspace and every connection attempt until the test has looked at them.
    const gate = () => {
      let open!: () => void;
      return { opened: new Promise<void>((resolve) => { open = resolve; }), open };
    };
    const workspace = gate();
    await page.route("**/api/state", async (route) => {
      await workspace.opened;
      await route.continue();
    });
    const sockets: WebSocketRoute[] = [];
    let connection = gate();
    await page.routeWebSocket(/\/ws\?/, async (socket) => {
      sockets.push(socket);
      await connection.opened;
    });
    await page.goto(`${server.url}/#token=${encodeURIComponent(server.operatorToken)}`);

    const loading = page.getByText("Loading workspace…");
    await expect(loading).toBeVisible();
    await expect(loading.locator("svg")).toHaveCSS("animation-name", still ? "none" : "spin");
    const expectBadge = async (label: string) => {
      const badge = page.locator("aside").getByText(label, { exact: true });
      await expect(badge).toBeVisible();
      await expect(badge.locator("span")).toHaveCSS("animation-name", still ? "none" : "pulse");
    };
    await expectBadge("Connecting...");

    workspace.open();
    connection.open();
    await expect(page.locator("aside").getByText("Live", { exact: true })).toBeVisible();
    connection = gate();
    await sockets[0]!.close({ code: 1012 }); // The server restarts.
    await expectBadge("Reconnecting...");
    connection.open();
  });
}

test("Tab, Shift+Tab and Escape leave the viewport without sending input", async ({ page }) => {
  const context = {
    contextId: "sample-viewport", engagementId: server.engagementId, machineId: "mch_local",
    kind: "interactive", label: "Sample viewport", title: "Sample", url: "about:blank",
    viewport: { width: 800, height: 600 }, blockedCount: 0, hasFrame: false,
  };
  let forwarded = 0;
  await page.route("**/browser/contexts", (route) => route.fulfill({ json: { contexts: [context] } }));
  await page.route("**/browser/contexts/sample-viewport/frame?*", (route) => route.fulfill({ json: { context, frame: null } }));
  await page.route("**/browser/contexts/sample-viewport/input", (route) => {
    forwarded++;
    return route.abort();
  });
  await page.goto(`${server.url}/?tab=browser#token=${encodeURIComponent(server.operatorToken)}`);
  const viewport = page.getByRole("group", { name: "Interactive browser viewport" });
  await viewport.press("Tab");
  await expect(page.getByLabel("Send text to browser")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(viewport).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("button", { name: "Go", exact: true })).toBeFocused();
  await viewport.press("Escape");
  await expect(page.getByRole("button", { name: "Pause Mirror" })).toBeFocused();
  expect(forwarded).toBe(0);
});

test("the transcript has its own tab stop and announces updates without reading every token", async ({ page }) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\?/, (socket) => { sockets.push(socket); });
  await page.route("**/api/sessions/sample-reading/messages", (route) => route.fulfill({ json: { messages: [] } }));
  await page.goto(`${server.url}/#token=${encodeURIComponent(server.viewerToken)}`);
  await expect(page.getByRole("heading", { name: server.engagementName })).toBeVisible();
  await expect.poll(() => sockets.length).toBe(1);
  const socket = sockets[0]!;
  const createdAt = new Date().toISOString();
  const session = {
    id: "sample-reading", engagementId: server.engagementId, title: "Reading sample",
    machineId: "mch_local", role: "operator", provider: "acp", status: "idle",
    workdir: "", costUsd: 0, createdAt, updatedAt: createdAt,
  };
  socket.send(JSON.stringify({ type: "session.updated", session }));
  const select = page.getByRole("button", { name: session.title, exact: true });
  await select.press("Space");
  await expect(select).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: `Transcript for ${session.title}` })).toBeFocused();
  await page.keyboard.press("Enter");
  const status = page.getByRole("status", { name: "Transcript updates" });
  const transcript = page.getByRole("region", { name: "Session transcript" });
  await expect(status).toHaveAttribute("aria-live", "polite");
  await expect(status).toHaveText("Transcript: 0 entries.");
  await transcript.focus();
  for (const delta of ["Sample", " text"]) {
    socket.send(JSON.stringify({ type: "session.delta", sessionId: session.id, kind: "text", delta }));
    await expect(transcript).toContainText(delta.trim());
    await expect(status).toHaveText("Transcript updating.");
  }
  socket.send(JSON.stringify({
    type: "session.message",
    message: { id: "m1", sessionId: session.id, seq: 1, role: "assistant", kind: "text", content: "Sample text", createdAt },
  }));
  await expect(status).toHaveText("Transcript: 1 entry.");
  await expect(transcript).toBeFocused();
});
