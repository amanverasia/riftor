import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { countRenders, installRenderProbe } from "./helpers/renderProbe.ts";
import { startTestServer, type TestServerHandle } from "./helpers/testServer.ts";

let server: TestServerHandle;
test.beforeAll(async () => {
  server = await startTestServer();
});
test.afterAll(async () => {
  await server?.stop();
});

const createdAt = "2026-01-02T12:00:00.000Z";

function session(status = "working") {
  return {
    id: "sample-stream", engagementId: server.engagementId, title: "Streaming sample",
    machineId: "mch_local", role: "operator", provider: "acp", status,
    workdir: "", costUsd: 0, createdAt, updatedAt: createdAt,
  };
}

/** Signs in on `tab` with a live connection that only says what the test sends. */
async function openWithSocket(page: Page, tab: string) {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\?/, (socket) => { sockets.push(socket); });
  await page.route("**/api/sessions/sample-stream/messages*", (route) => route.fulfill({ json: { messages: [] } }));
  await page.goto(`${server.url}/?tab=${tab}#token=${encodeURIComponent(server.operatorToken)}`);
  await expect(page.locator("aside").getByText("Live", { exact: true })).toBeVisible();
  await expect.poll(() => sockets.length).toBe(1);
  return { sockets, send: (event: unknown) => sockets.at(-1)!.send(JSON.stringify(event)) };
}

test("a streamed token renders only what displays it", async ({ page }) => {
  await installRenderProbe(page);
  const { send } = await openWithSocket(page, "dashboard");
  send({ type: "session.updated", session: session() });
  const card = page.locator('[data-node-id="sample-stream"]');
  await expect(card).toBeVisible();
  const stream = async (count: number) => {
    for (let i = 0; i < count; i++) {
      send({ type: "session.delta", sessionId: "sample-stream", kind: "text", delta: `token-${i} ` });
      await page.waitForTimeout(4);
    }
  };

  const onDashboard = await countRenders(page, () => stream(50));
  await expect(card).toContainText("token-49");
  expect(onDashboard.commits).toBeGreaterThan(0);
  // One small component per frame. Before, each token rendered the whole workspace.
  expect(onDashboard.rendered).toBeLessThanOrEqual(onDashboard.commits * 2);

  await page.locator("aside nav").getByRole("button", { name: /Findings/ }).click();
  await expect(page.getByLabel("Search findings")).toBeVisible();
  // Something unrelated may still settle meanwhile. Before, every token caused a commit.
  expect((await countRenders(page, () => stream(50))).commits).toBeLessThan(5);
});

test("the finished message takes over from its stream without a gap", async ({ page }) => {
  const { send } = await openWithSocket(page, "ops");
  send({ type: "session.updated", session: session() });
  await page.getByRole("button", { name: /Streaming sample/ }).click();
  const transcript = page.getByRole("region", { name: "Session transcript" });
  send({ type: "session.delta", sessionId: "sample-stream", kind: "text", delta: "Port 443 is open." });
  await expect(transcript).toContainText("Port 443 is open.");
  await transcript.evaluate((feed) => {
    const seen = new Set<number>();
    Object.assign(window, { __copiesSeen: seen });
    new MutationObserver(() => seen.add(feed.textContent!.split("Port 443 is open.").length - 1))
      .observe(feed, { childList: true, subtree: true, characterData: true });
  });
  send({
    type: "session.message",
    message: { id: "m1", sessionId: "sample-stream", seq: 1, role: "assistant", kind: "text", content: "Port 443 is open.", createdAt },
  });
  await expect(page.getByRole("status", { name: "Transcript updates" })).toHaveText("Transcript: 1 entry.");
  const copies = await page.evaluate(() => [...(window as unknown as { __copiesSeen: Set<number> }).__copiesSeen]);
  expect(copies).toEqual([1]);
});

test("output of a turn that ends without a message doesn't linger", async ({ page }) => {
  const { send } = await openWithSocket(page, "ops");
  send({ type: "session.updated", session: session() });
  await page.getByRole("button", { name: /Streaming sample/ }).click();
  const transcript = page.getByRole("region", { name: "Session transcript" });
  send({ type: "session.delta", sessionId: "sample-stream", kind: "thinking", delta: "Half a thought" });
  await expect(transcript).toContainText("Half a thought");
  send({ type: "session.updated", session: session("error") });
  await expect(transcript).not.toContainText("Half a thought");
  await expect(page.getByRole("status", { name: "Transcript updates" })).toHaveText("Transcript: 0 entries.");
});

test("new output keeps the transcript at the end until someone scrolls up", async ({ page }) => {
  const { send } = await openWithSocket(page, "ops");
  send({ type: "session.updated", session: session() });
  await page.getByRole("button", { name: /Streaming sample/ }).click();
  const transcript = page.getByRole("region", { name: "Session transcript" });
  const say = (seq: number) => send({
    type: "session.message",
    message: { id: `m${seq}`, sessionId: "sample-stream", seq, role: "assistant", kind: "text", content: `Entry ${seq}\n\n${"line\n\n".repeat(12)}`, createdAt },
  });
  const distanceFromEnd = () => transcript.evaluate((feed) => feed.scrollHeight - feed.scrollTop - feed.clientHeight);
  for (let seq = 1; seq <= 12; seq++) say(seq);
  await expect(transcript).toContainText("Entry 12");
  await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
  send({ type: "session.delta", sessionId: "sample-stream", kind: "text", delta: "streamed\n\n".repeat(30) });
  await expect(transcript).toContainText("streamed");
  await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);

  const jump = page.getByRole("button", { name: "Jump to latest" });
  await expect(jump).toHaveCount(0);
  await transcript.evaluate((feed) => { feed.scrollTop = 0; });
  say(13);
  await expect(jump).toBeVisible();
  expect(await transcript.evaluate((feed) => feed.scrollTop)).toBe(0);
  await jump.click();
  await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
  await expect(jump).toHaveCount(0);

  // A nudge is enough to stop following, even while output arrives every frame.
  const top = await transcript.evaluate((feed) => (feed.scrollTop -= 40));
  for (let i = 0; i < 20; i++) {
    send({ type: "session.delta", sessionId: "sample-stream", kind: "text", delta: "more\n\n" });
    await page.waitForTimeout(10);
  }
  await expect(jump).toBeVisible();
  expect(await transcript.evaluate((feed) => feed.scrollTop)).toBe(top);
});

test("a connection that goes silent is replaced and the workspace reloaded", async ({ page }) => {
  const start = new Date("2026-01-02T12:00:00Z");
  await page.clock.install({ time: start });
  let stateLoads = 0;
  await page.route("**/api/state", (route) => {
    stateLoads++;
    return route.continue();
  });
  const { sockets, send } = await openWithSocket(page, "dashboard");
  await expect.poll(() => stateLoads).toBe(1);

  // Quiet but alive: heartbeats are the only traffic for two minutes.
  for (let i = 0; i < 8; i++) {
    await page.clock.fastForward(15_000);
    send({ type: "heartbeat" });
    await page.evaluate(() => {});
  }
  expect(sockets).toHaveLength(1);
  expect(stateLoads).toBe(1);

  // Asleep: the browser still reports the socket as open, but nothing arrives.
  await page.clock.fastForward(45_000);
  await expect.poll(() => sockets.length).toBe(2);
  await expect.poll(() => stateLoads).toBe(2);
  await expect(page.locator("aside").getByText("Live", { exact: true })).toBeVisible();
});

test("returning to a tab checks the connection without waiting for a timer", async ({ page }) => {
  const { sockets } = await openWithSocket(page, "dashboard");
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 60_000;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => sockets.length).toBe(2);
});

test("the server sends heartbeats that keep a quiet connection live", async ({ page }) => {
  const frames: string[] = [];
  page.on("websocket", (socket) => socket.on("framereceived", ({ payload }) => frames.push(String(payload))));
  await page.goto(`${server.url}/#token=${encodeURIComponent(server.viewerToken)}`);
  await expect.poll(() => frames.filter((frame) => frame === '{"type":"heartbeat"}').length, { timeout: 20_000 })
    .toBeGreaterThan(0);
});
