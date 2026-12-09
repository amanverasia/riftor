import { expect, test, type Page } from "@playwright/test";
import { startTestServer, type TestServerHandle } from "./helpers/testServer.ts";

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const dims = await page.evaluate(() => ({
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(dims.docScrollWidth).toBeLessThanOrEqual(dims.innerWidth + 1);
  expect(dims.bodyScrollWidth).toBeLessThanOrEqual(dims.innerWidth + 1);
}

async function readThemeVars(page: Page) {
  return await page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    return {
      dark: document.documentElement.classList.contains("dark"),
      canvas: rootStyle.getPropertyValue("--canvas").trim(),
      surface: rootStyle.getPropertyValue("--surface").trim(),
    };
  });
}

test.describe("Unified Browser Harness E2E", () => {
  let server: TestServerHandle;

  test.beforeEach(async () => {
    server = await startTestServer();
  });

  test.afterEach(async () => {
    await server.stop();
  });

  test("desktop operator Browser tab, theme tokens, mobile 390x844 zero horizontal overflow, and viewer read-only RBAC", async ({
    page,
    browser,
  }) => {
    // 1. Desktop Operator (also verify BrowserView does not enter a re-render/fetch loop)
    let statusRequests = 0;
    const onRequest = (req: { method: () => string; url: () => string }) => {
      if (req.method() === "GET" && new URL(req.url()).pathname === "/api/browser/status") {
        statusRequests += 1;
      }
    };
    page.on("request", onRequest);

    await page.goto(`${server.url}/?eng=${encodeURIComponent(server.engagementId)}#token=${encodeURIComponent(server.operatorToken)}`);
    await page.locator("aside nav").getByRole("button", { name: /^Browser/ }).click();

    await expect(page.getByRole("heading", { name: "Browser Harness" })).toBeVisible();
    await expect(page.getByLabel("Browser host machine")).toBeVisible();
    await expect(page.getByText("Agent Sessions (Live Mirror)", { exact: true })).toBeVisible();
    await expect(page.getByText("Interactive Login Sessions", { exact: true })).toBeVisible();
    await expect(page.getByText("Auth Profiles (storageState)", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Launch Interactive Browser" })).toBeVisible();

    await page.waitForTimeout(1500);
    expect(statusRequests).toBeLessThanOrEqual(3);
    page.off("request", onRequest);

    await expect.poll(() => readThemeVars(page)).toEqual({
      dark: false,
      canvas: "#f6f3ec",
      surface: "#fcfbf8",
    });

    await page.getByRole("button", { name: "Toggle theme" }).click();
    await expect.poll(() => readThemeVars(page)).toEqual({
      dark: true,
      canvas: "#141311",
      surface: "#1f1d19",
    });
    await page.getByRole("button", { name: "Toggle theme" }).click();

    // 2. Mobile 390x844 zero horizontal overflow in both Paper Light & Warm Ink Dark
    const mobileOpContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const mPage = await mobileOpContext.newPage();
      await mPage.goto(`${server.url}/?eng=${encodeURIComponent(server.engagementId)}#token=${encodeURIComponent(server.operatorToken)}`);
      await mPage.getByRole("button", { name: "Open navigation menu" }).click();
      await mPage.locator("aside nav").getByRole("button", { name: /^Browser/ }).click();
      await expect(mPage.getByRole("heading", { name: "Browser Harness" })).toBeVisible();
      await assertNoHorizontalOverflow(mPage);

      await mPage.getByRole("button", { name: "Open navigation menu" }).click();
      await mPage.getByRole("button", { name: "Toggle theme" }).click();
      await mPage.getByRole("button", { name: "Close navigation menu" }).click();
      await expect.poll(() => mPage.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);
      await assertNoHorizontalOverflow(mPage);
    } finally {
      await mobileOpContext.close();
    }

    // 3. Viewer Read-Only RBAC (UI + HTTP 403)
    // Switching to a different token via a #token= link asks for confirmation
    // before replacing the stored operator token (#135); accept it.
    page.once("dialog", (dialog) => void dialog.accept());
    await page.goto(`${server.url}/?eng=${encodeURIComponent(server.engagementId)}#token=${encodeURIComponent(server.viewerToken)}`);
    await page.locator("aside nav").getByRole("button", { name: /^Browser/ }).click();

    await expect(page.getByRole("heading", { name: "Browser Harness" })).toBeVisible();
    await expect(page.getByText("Viewer · read-only").first()).toBeVisible();

    await expect(page.getByRole("button", { name: "Install Browser Runtime" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Launch Interactive Browser" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Capture Evidence Screenshot" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Close Context" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Type Text" })).toHaveCount(0);
    await expect(page.getByLabel("Browser URL")).toHaveCount(0);

    const viewerHeaders = { Authorization: `Bearer ${server.viewerToken}` };
    expect(
      (
        await page.request.post(`${server.url}/api/browser/install`, {
          headers: viewerHeaders,
          data: { machineId: "mch_local" },
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await page.request.post(`${server.url}/api/engagements/${server.engagementId}/browser/contexts`, {
          headers: viewerHeaders,
          data: { label: "Forbidden" },
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await page.request.delete(
          `${server.url}/api/engagements/${server.engagementId}/browser/profiles/test-profile`,
          { headers: viewerHeaders },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await page.request.post(`${server.url}/api/agent/browser/action`, {
          headers: viewerHeaders,
          data: { action: "status" },
        })
      ).status(),
    ).toBe(403);
  });
});
