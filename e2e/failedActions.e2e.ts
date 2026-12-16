import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, type Page, type Route, test, type WebSocketRoute } from "@playwright/test";
import { startTestServer, type TestServerHandle } from "./helpers/testServer.ts";

let server: TestServerHandle;
test.beforeAll(async () => {
  server = await startTestServer();
});
test.afterAll(async () => {
  await server?.stop();
});

const unavailable = { status: 503, json: { error: "Temporarily unavailable" } };

/** A failed request must never surface as an unhandled rejection. */
function watchForUnhandledErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

function open(page: Page, tab = "dashboard", token = server.masterToken) {
  return page.goto(`${server.url}/?tab=${tab}#token=${encodeURIComponent(token)}`);
}

test("creating an engagement explains a failure, keeps the form and submits once", async ({ page }) => {
  const errors = watchForUnhandledErrors(page);
  const attempts: Route[] = [];
  await page.route("**/api/engagements", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    attempts.push(route);
  });
  await open(page);
  await page.getByTitle("New Engagement").click();
  await page.getByRole("button", { name: /Quick create/ }).click();
  const dialog = page.getByRole("dialog", { name: "Create Engagement" });
  const name = dialog.getByLabel("Engagement Name");
  await name.fill("Synthetic retry");
  await dialog.getByLabel(/Primary In-Scope Target/).fill("retry.example.test");
  await dialog.locator("form").evaluate((form: HTMLFormElement) => {
    form.requestSubmit();
    form.requestSubmit();
  });
  await expect(dialog.getByRole("button", { name: "Creating..." })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  expect(attempts).toHaveLength(1);
  await attempts[0]!.fulfill(unavailable);
  await expect(dialog.getByRole("alert")).toHaveText("Could not create the engagement: Temporarily unavailable");
  await expect(name).toHaveValue("Synthetic retry");

  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await attempts[1]!.continue();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Synthetic retry" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("scope and noise profile are saved in one request", async ({ page }) => {
  const errors = watchForUnhandledErrors(page);
  const writes: Array<{ method: string; body: Record<string, unknown> }> = [];
  await page.route(`**/api/engagements/${server.engagementId}**`, (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.continue();
    writes.push({ method: request.method(), body: request.postDataJSON() });
    return writes.length === 1 ? route.fulfill(unavailable) : route.continue();
  });
  await open(page, "scope", server.operatorToken);
  const form = page.locator("form").filter({ hasText: "Scope & Policy Guardrails" });
  await form.getByLabel("Noise Profile").selectOption("quiet");
  const save = form.getByRole("button", { name: "Save Scope & Noise Profile" });
  await save.click();
  await expect(form.getByRole("alert")).toHaveText("Could not save scope: Temporarily unavailable");
  await save.click();
  await expect(form.getByText("Scope & policy saved.")).toBeVisible();
  await expect(form.getByRole("alert")).toHaveCount(0);
  expect(writes.map((write) => write.method)).toEqual(["PATCH", "PATCH"]);
  expect(writes[1]!.body).toMatchObject({ noiseProfile: "quiet", scope: { mode: "strict" } });
  const { engagements } = await (await page.request.get(`${server.url}/api/engagements`, {
    headers: { Authorization: `Bearer ${server.operatorToken}` },
  })).json();
  expect(engagements[0].noiseProfile).toBe("quiet");
  expect(errors).toEqual([]);
});

test("a checklist item that can't be saved says so, and others still work", async ({ page }) => {
  const errors = watchForUnhandledErrors(page);
  let failing = true;
  await page.route("**/methodology/toggle", (route) => failing ? route.fulfill(unavailable) : route.continue());
  await open(page, "methodology", server.operatorToken);
  await page.getByRole("button", { name: /^Remaining/ }).click();
  const items = page.locator("main .grid button.flex-1");
  const first = items.first();
  const label = (await first.textContent())!;
  await first.click();
  await expect(page.getByRole("alert")).toHaveText("Not saved: Temporarily unavailable");
  failing = false;
  await first.click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(items.first()).not.toHaveText(label);
  expect(errors).toEqual([]);
});

test("a session that can't start reports it inside the dialog", async ({ page }) => {
  const errors = watchForUnhandledErrors(page);
  await page.route("**/api/sessions", (route) =>
    route.request().method() === "POST" ? route.fulfill(unavailable) : route.continue());
  await page.route("**/api/machines/*/models?*", (route) => route.fulfill({ json: { models: [] } }));
  await open(page, "ops", server.operatorToken);
  await page.getByRole("button", { name: "New Agent Session" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Spawn Agent Session" });
  await dialog.getByRole("button", { name: "Spawn" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Could not start the session: Temporarily unavailable");
  await expect(dialog.getByRole("button", { name: "Spawn" })).toBeEnabled();
  expect(errors).toEqual([]);
});

test("the session dialog offers what can run on the chosen machine", async ({ page }) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\?/, (socket) => { sockets.push(socket); });
  await page.route("**/api/machines/*/models?*", (route) => route.fulfill({ json: { models: [] } }));
  await open(page, "ops", server.operatorToken);
  await page.getByRole("button", { name: "New Agent Session" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Spawn Agent Session" });
  const acp = dialog.getByRole("option", { name: /^acp/ });
  await expect(acp).toBeEnabled();

  const providers = { pi: "/usr/bin/pi" };
  const capabilities = { hostname: "kali", os: "linux", isKali: true, providers, tools: [], wordlists: [], caidoDetected: false };
  const machine = { id: "mch_node", name: "kali", kind: "remote_daemon", status: "online", capabilities, createdAt: "", updatedAt: "" };
  sockets.at(-1)!.send(JSON.stringify({ type: "machine.updated", machine }));
  await dialog.getByLabel("Execution Node").selectOption("mch_node");
  await expect(acp).toBeDisabled();
  await expect(dialog.getByLabel("Provider")).toHaveValue("pi");
});

test("the delete dialog stays on its engagement when the live event arrives first", async ({ page }) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\?/, (socket) => { sockets.push(socket); });
  const created = await page.request.post(`${server.url}/api/engagements`, {
    headers: { Authorization: `Bearer ${server.masterToken}` },
    data: { name: "Synthetic disposable", scope: { target: "disposable.example.test" } },
  });
  const { engagement } = await created.json();
  const deletions: Route[] = [];
  await page.route("**/api/engagements/*", (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    deletions.push(route);
  });
  await page.goto(`${server.url}/?eng=${engagement.id}#token=${encodeURIComponent(server.masterToken)}`);
  await expect(page.getByRole("heading", { name: "Synthetic disposable" })).toBeVisible();
  await page.getByRole("button", { name: "Edit or delete engagement" }).click();
  await page.getByRole("menuitem", { name: "Delete Engagement" }).click();
  const dialog = page.getByRole("alertdialog", { name: 'Delete "Synthetic disposable"?' });
  await expect(dialog).toContainText(`stay on disk, in ${engagement.workdir}.`);
  await dialog.getByRole("button", { name: "Delete Permanently" }).click();
  await expect.poll(() => deletions.length).toBe(1);

  // The workspace moves on to another engagement while the request is still open.
  sockets[0]!.send(JSON.stringify({ type: "engagement.deleted", engagementId: engagement.id }));
  await expect(page.locator("#engagement-switcher")).not.toHaveValue(engagement.id);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Working..." })).toBeDisabled();
  await deletions[0]!.continue();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(deletions).toHaveLength(1);
});

test("Caido says why it isn't connected, but only to someone who set it up", async ({ page }) => {
  let status = 401;
  const other = createServer((_request, response) => response.writeHead(status).end("<html>")).listen(0, "127.0.0.1");
  await once(other, "listening");
  try {
    const url = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    const firstStatus = page.waitForResponse("**/api/caido/status");
    await open(page, "settings");
    await firstStatus;
    const connect = page.getByRole("button", { name: "Save & Connect" });
    await expect(connect).toBeEnabled();
    const problem = page.getByRole("alert");
    await expect(problem).toHaveCount(0);

    await page.getByLabel("Caido URL").fill(url);
    await page.getByLabel(/Bearer Token/).fill("synthetic-fixture-token");
    await connect.click();
    await expect(problem).toHaveText("Not connected: Caido refused the token (HTTP 401)");
    status = 200;
    await connect.click();
    await expect(problem).toHaveText(`Not connected: Something else than Caido answers at ${url}`);
    await page.reload();
    await expect(problem).toHaveText(`Not connected: Something else than Caido answers at ${url}`);
  } finally {
    other.close();
  }
});

test("a removed machine also disappears from other windows", async ({ page, context }) => {
  const response = await fetch(`${server.url}/api/machines`, {
    method: "POST",
    headers: { Authorization: `Bearer ${server.masterToken}` },
    body: JSON.stringify({ name: "synthetic-host", kind: "ssh", sshTarget: "nobody@host.example.test" }),
  });
  expect(response.status).toBe(201);
  const other = await context.newPage();
  await open(page, "machines");
  await open(other, "machines");
  const remove = (window: Page) => window.getByRole("button", { name: "Remove machine synthetic-host" });
  await expect(remove(other)).toBeVisible();

  await remove(page).click();
  const dialog = page.getByRole("alertdialog", { name: 'Remove machine "synthetic-host"?' });
  await expect(dialog).toContainText("Its running sessions are stopped, and can't be resumed afterwards. Nothing else changes on the machine itself.");
  await dialog.getByRole("button", { name: "Remove machine" }).click();
  await expect(dialog).toHaveCount(0);
  for (const window of [page, other]) await expect(remove(window)).toHaveCount(0);
});

test("copying works without the clipboard API, as on a plain-HTTP Tailnet address", async ({ page }) => {
  const errors = watchForUnhandledErrors(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
    document.addEventListener("copy", () => {
      const field = document.activeElement as HTMLTextAreaElement;
      Object.assign(window, { __copied: field.value });
    });
  });
  await open(page, "machines");
  await page.getByRole("button", { name: "Generate Join Token" }).click();
  const command = page.getByRole("button", { name: "Copy command" });
  await command.click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeFocused();
  expect(await page.evaluate(() => (window as unknown as { __copied: string }).__copied)).toContain("riftor node join");
  expect(errors).toEqual([]);
});
