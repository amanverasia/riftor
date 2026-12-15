import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { startTestServer, type TestServerHandle } from "./helpers/testServer.ts";

let server: TestServerHandle;
test.beforeAll(async () => {
  server = await startTestServer();
});
test.afterAll(async () => {
  await server?.stop();
});

const createdAt = "2026-01-02T12:00:00.000Z";

/** A session whose transcript lives in the test, behind the real paging contract. */
async function openTranscript(page: Page, length: number) {
  const transcript = Array.from({ length }, (_, i) => message(i + 1));
  const sockets: WebSocketRoute[] = [];
  const requests: string[] = [];
  let failing = false;
  function message(seq: number) {
    return {
      id: `m${seq}`, sessionId: "sample-long", seq, role: "assistant", kind: "text", createdAt,
      content: `Entry ${seq} ends here.\n\n${"More detail.\n\n".repeat(seq % 4)}`,
    };
  }
  await page.routeWebSocket(/\/ws\?/, (socket) => { sockets.push(socket); });
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    state.sessions = [{
      id: "sample-long", engagementId: server.engagementId, title: "Long sample", machineId: "mch_local",
      role: "operator", provider: "acp", status: "idle", workdir: "", costUsd: 0, createdAt, updatedAt: createdAt,
    }];
    await route.fulfill({ response, json: state });
  });
  await page.route("**/api/sessions/sample-long/messages*", (route) => {
    const before = new URL(route.request().url()).searchParams.get("before");
    requests.push(before ?? "newest");
    if (failing) return route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } });
    const older = transcript.filter((m) => m.seq < Number(before ?? Infinity));
    const messages = older.slice(-200);
    return route.fulfill({ json: { messages, nextBefore: older.length > 200 ? messages[0]!.seq : undefined } });
  });
  await page.goto(`${server.url}/?tab=ops&session=sample-long#token=${encodeURIComponent(server.operatorToken)}`);
  const feed = page.getByRole("region", { name: "Session transcript" });
  return {
    feed,
    requests,
    sockets,
    earlier: feed.getByRole("button", { name: "Load earlier messages" }),
    fail: (value: boolean) => { failing = value; },
    /** Appended to the transcript. Reaches the page only if `live`. */
    say(count: number, { live }: { live: boolean }) {
      for (let i = 0; i < count; i++) {
        const next = message(transcript.length + 1);
        transcript.push(next);
        if (live) sockets.at(-1)!.send(JSON.stringify({ type: "session.message", message: next }));
      }
    },
    /** The sequence numbers on the page, in reading order. */
    shown: async () => (await feed.innerText()).match(/(?<=Entry )\d+(?= ends here)/g)?.map(Number) ?? [],
    distanceFromEnd: () => feed.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
  };
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test("a long transcript opens at its end, and loading earlier messages keeps your place", async ({ page }) => {
  const { feed, earlier, shown, distanceFromEnd, fail, requests } = await openTranscript(page, 450);
  await expect(feed).toContainText("Entry 450 ends here");
  expect(await shown()).toEqual(range(251, 450));
  expect(await distanceFromEnd()).toBeLessThanOrEqual(1);
  await expect(page.getByRole("status", { name: "Transcript updates" })).toHaveText("Transcript: 200 entries, earlier ones not loaded.");

  const reading = feed.getByText("Entry 253 ends here.", { exact: true });
  await feed.evaluate((el) => { el.scrollTop = 0; });
  const top = async () => (await reading.boundingBox())!.y;
  const before = await top();

  fail(true);
  await earlier.click();
  await expect(feed.getByRole("alert")).toHaveText("Could not load earlier messages: Temporarily unavailable");
  fail(false);
  await earlier.click();
  await expect(feed).toContainText("Entry 51 ends here");
  await expect(feed.getByRole("alert")).toHaveCount(0);
  expect(await shown()).toEqual(range(51, 450));
  expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);

  await earlier.press("Enter");
  await expect(feed).toContainText("Entry 1 ends here");
  expect(await shown()).toEqual(range(1, 450));
  await expect(earlier).toHaveCount(0);
  await expect(feed).toBeFocused();
  expect(requests).toEqual(["newest", "251", "251", "51"]);
});

test("a search says when part of the transcript isn't loaded", async ({ page }) => {
  const { feed, earlier } = await openTranscript(page, 250);
  await page.getByLabel("Search transcript, tools, and outputs").fill("Entry 7 ends");
  await expect(feed).toContainText("No loaded transcript entries match");
  await earlier.click();
  await expect(feed).toContainText("Entry 7 ends here");
  await expect(feed).not.toContainText("Entry 70 ends here");
});

test("messages missed while offline or on another tab are filled in", async ({ page }) => {
  const { feed, say, shown, sockets, requests, fail } = await openTranscript(page, 3);
  await expect(feed).toContainText("Entry 3 ends here");

  say(2, { live: false });
  await sockets[0]!.close({ code: 1012 });
  await expect(feed).toContainText("Entry 5 ends here");
  expect(await shown()).toEqual([1, 2, 3, 4, 5]);

  const nav = page.locator("aside nav");
  await nav.getByRole("button", { name: /Findings/ }).click();
  const sofar = requests.length;
  say(2, { live: true });
  await page.waitForTimeout(200);
  expect(requests).toHaveLength(sofar);
  await nav.getByRole("button", { name: /Ops Console/ }).click();
  await expect(feed).toContainText("Entry 7 ends here");
  expect(await shown()).toEqual([1, 2, 3, 4, 5, 6, 7]);

  // Failing to catch up must not hide what is already here, or pass for complete.
  await nav.getByRole("button", { name: /Findings/ }).click();
  say(1, { live: false });
  fail(true);
  await nav.getByRole("button", { name: /Ops Console/ }).click();
  await expect(feed.getByRole("alert")).toContainText("messages may be missing: Temporarily unavailable");
  expect(await shown()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  fail(false);
  await feed.getByRole("button", { name: "Retry" }).click();
  await expect(feed.getByRole("alert")).toHaveCount(0);
  expect(await shown()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});

test("a transcript left running drops its oldest messages, but never from under a reader", async ({ page }) => {
  const { feed, earlier, say, shown, distanceFromEnd } = await openTranscript(page, 150);
  await expect(feed).toContainText("Entry 150 ends here");
  say(850, { live: true });
  await expect(feed).toContainText("Entry 1000 ends here");
  expect(await shown()).toHaveLength(1000);
  await expect(earlier).toHaveCount(0);

  await feed.evaluate((el) => { el.scrollTop = 200; });
  say(5, { live: true });
  await expect(feed).toContainText("Entry 1005 ends here");
  expect(await shown()).toHaveLength(1005);
  expect(await feed.evaluate((el) => el.scrollTop)).toBe(200);

  await page.getByRole("button", { name: "Jump to latest" }).click();
  say(1, { live: true });
  await expect.poll(async () => (await shown()).length).toBe(600);
  expect(await shown()).toEqual(range(407, 1006));
  await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
  await expect(earlier).toBeVisible();
  // Still following: the jump in height must not pass for someone scrolling up.
  say(1, { live: true });
  await expect(feed).toContainText("Entry 1007 ends here");
  await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
});

test("captured contents load only for the receipts on display", async ({ page }) => {
  const bodies: string[] = [];
  page.on("response", async (response) => {
    if (/\/(snapshot|state|evidence)(\?|$)/.test(response.url())) bodies.push(await response.text().catch(() => ""));
  });
  await page.goto(
    `${server.url}/?tab=findings&finding=${server.findingIds.idor}#token=${encodeURIComponent(server.operatorToken)}`,
  );
  const receipts = page.getByRole("region", { name: "Evidence receipts" });
  const cards = receipts.getByRole("article");
  await expect(cards).toHaveCount(3);
  for (const index of [0, 1]) await expect(cards.nth(index).getByRole("heading", { name: "Request" })).toBeVisible();
  await expect(receipts).not.toContainText("INERT SAMPLE ARTIFACT");
  expect(bodies.join()).not.toContain("INERT SAMPLE ARTIFACT");

  const open = cards.nth(2).getByRole("button", { name: "Show contents" });
  await page.route("**/evidence?ids=*", (route) => route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }));
  await open.click();
  await expect(receipts.getByRole("alert")).toContainText("Could not load the captured contents: Temporarily unavailable");
  await page.unroute("**/evidence?ids=*");
  await receipts.getByRole("button", { name: "Retry" }).click();
  await expect(cards.nth(2)).toContainText("INERT SAMPLE ARTIFACT");
  await expect(receipts.getByRole("alert")).toHaveCount(0);
  await expect(cards.nth(0).getByRole("heading", { name: "Request" })).toBeVisible();
  await cards.nth(2).getByRole("button", { name: "Hide contents" }).click();
  await expect(receipts).not.toContainText("INERT SAMPLE ARTIFACT");
});
