import { expect, test, type Page } from "@playwright/test";
import { startTestServer, type TestServerHandle } from "./helpers/testServer.ts";

const SAMPLE_ENGAGEMENT_NAME = "Sample Engagement — Acme Corp";
const FAKE_BEARER = "rft_fake_bearer_token_1234567890";
const FAKE_API_KEY = "sk_test_fake_riftor_key_0001";
const FAKE_COOKIE = "riftor_sample_cookie_9f8e7d6c";
const FAKE_POC_PATH = "/Users/sample-operator/engagements/acme/poc.py";

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const dims = await page.evaluate(() => ({
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(dims.docScrollWidth).toBeLessThanOrEqual(dims.innerWidth + 1);
  expect(dims.bodyScrollWidth).toBeLessThanOrEqual(dims.innerWidth + 1);
}

async function readThemeState(page: Page) {
  return await page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const bodyStyle = getComputedStyle(document.body);
    return {
      hasDarkClass: document.documentElement.classList.contains("dark"),
      canvasVar: rootStyle.getPropertyValue("--canvas").trim(),
      surfaceVar: rootStyle.getPropertyValue("--surface").trim(),
      bodyBg: bodyStyle.backgroundColor,
      storedTheme: localStorage.getItem("riftor_theme"),
    };
  });
}

test.describe("Riftor v1.3 E2E smoke suite", () => {
  let server: TestServerHandle;

  test.beforeEach(async () => {
    server = await startTestServer();
  });

  test.afterEach(async () => {
    await server.stop();
  });

  test("auth bootstrap, desktop operator review, redacted/HTML reports, and intact SHA-256 chain", async ({
    page,
  }) => {
    await page.goto(
      `${server.url}/?eng=${encodeURIComponent(server.engagementId)}&nav_check=preserve#token=${encodeURIComponent(server.operatorToken)}`,
    );

    await expect(page.getByRole("heading", { name: SAMPLE_ENGAGEMENT_NAME })).toBeVisible();

    const attentionQueue = page.getByRole("region", { name: "Attention Queue" });
    await expect(attentionQueue).toBeVisible();
    await expect(attentionQueue).toContainText("Attention Queue (1)");
    await expect(attentionQueue).toContainText("Synthetic sample: long-lived sample session token");

    const parsedUrl = new URL(page.url());
    expect(parsedUrl.hash).toBe("");
    expect(parsedUrl.searchParams.has("token")).toBe(false);
    expect(page.url()).not.toContain(server.operatorToken);
    expect(parsedUrl.searchParams.get("eng")).toBe(server.engagementId);
    expect(parsedUrl.searchParams.get("nav_check")).toBe("preserve");

    const queueBox = await attentionQueue.boundingBox();
    const attackSurfaceBox = await page.locator("main").getByRole("button", { name: /Attack Surface/i }).boundingBox();
    expect(queueBox).not.toBeNull();
    expect(attackSurfaceBox).not.toBeNull();
    expect(queueBox!.y).toBeLessThan(attackSurfaceBox!.y);

    await page.locator("aside nav").getByRole("button", { name: /Findings/ }).click();
    await expect(page.getByText(/Stored evidence chain:\s*Verified \(5 records\)/)).toBeVisible();

    await page
      .getByRole("button", { name: /Synthetic IDOR: order records visible across sample accounts/ })
      .click();
    const receipts = page.getByRole("region", { name: "Evidence receipts" });
    await expect(receipts).toContainText("Evidence receipts (3)");
    await expect(receipts).toContainText("INVENTED baseline — sample account A reads its own order");
    await expect(receipts).toContainText("INVENTED comparison — sample account B receives account A order");
    await expect(receipts).toContainText(/SHA-256 [a-f0-9]{12}/);

    await page.getByRole("button", { name: /Synthetic sample: long-lived sample session token/ }).click();
    const reviewPanel = page.getByRole("region", { name: "Human review" });
    await expect(reviewPanel).toContainText("Needs review");

    const rationale = "Approved in E2E smoke after inspecting synthetic JWT receipt.";
    await reviewPanel.getByLabel("Review decision").selectOption("approved");
    await reviewPanel.getByLabel(/Rationale/).fill(rationale);
    await reviewPanel.getByRole("button", { name: "Save review" }).click();

    await expect(reviewPanel).toContainText("Approved");
    await expect(reviewPanel).toContainText("E2E Operator");
    await expect(reviewPanel).toContainText(rationale);

    await expect.poll(() => new URL(page.url()).searchParams.get("finding")).toBe(server.findingIds.jwt);
    await page.reload();

    const restoredReview = page.getByRole("region", { name: "Human review" });
    await expect(restoredReview).toContainText("Approved");
    await expect(restoredReview).toContainText(rationale);

    await page.getByRole("button", { name: "Export report" }).click();
    const dialog = page.getByRole("dialog", { name: "Report preview" });
    await expect(dialog).toBeVisible();

    const reportContent = dialog.getByLabel("Report content");
    await expect(reportContent).toBeVisible();
    await expect(dialog.getByText(/Redacted · \d+ replacements/)).toBeVisible();

    const markdownText = await reportContent.innerText();
    expect(markdownText).toContain("[REDACTED_");
    expect(markdownText).not.toContain(FAKE_BEARER);
    expect(markdownText).not.toContain(FAKE_API_KEY);
    expect(markdownText).not.toContain(FAKE_COOKIE);
    expect(markdownText).not.toContain(FAKE_POC_PATH);

    const redactionToggle = dialog.getByRole("button", { name: "Show unredacted" });
    await redactionToggle.click();
    await dialog.getByRole("button", { name: "Cancel" }).focus();
    await page.keyboard.press("Escape");
    await expect(redactionToggle).toBeFocused();
    await expect(dialog.getByRole("button", { name: "Confirm unredacted preview" })).toHaveCount(0);

    await dialog.getByRole("button", { name: "HTML", exact: true }).click();
    const iframe = dialog.locator('iframe[title="HTML report preview"]');
    await expect(iframe).toBeVisible();
    await expect(dialog.getByRole("alert")).toHaveCount(0);

    const iframeBox = await iframe.boundingBox();
    expect(iframeBox).not.toBeNull();
    expect(iframeBox!.width).toBeGreaterThan(200);
    expect(iframeBox!.height).toBeGreaterThan(100);

    const htmlSrcDoc = await iframe.getAttribute("srcdoc");
    expect(htmlSrcDoc).toBeTruthy();
    expect(htmlSrcDoc!.toLowerCase()).toContain("<!doctype html>");
    expect(htmlSrcDoc!).toContain(server.engagementName);
    expect(htmlSrcDoc!).toContain("[REDACTED_");
    expect(htmlSrcDoc!).not.toContain(FAKE_BEARER);
    expect(htmlSrcDoc!).not.toContain(FAKE_API_KEY);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Export report" })).toBeFocused();

    const evRes = await page.request.get(`${server.url}/api/engagements/${server.engagementId}/evidence`, {
      headers: { Authorization: `Bearer ${server.operatorToken}` },
    });
    expect(evRes.status()).toBe(200);
    const evJson = (await evRes.json()) as {
      chainValid: boolean;
      brokenAtId?: string | null;
      evidence: unknown[];
    };
    expect(evJson.chainValid).toBe(true);
    expect(evJson.brokenAtId ?? null).toBeNull();
    expect(evJson.evidence).toHaveLength(5);
  });

  test("toggles Paper Light and Warm Ink Dark themes and persists across reload", async ({ page }) => {
    await page.goto(`${server.url}/#token=${encodeURIComponent(server.operatorToken)}`);
    await expect(page.getByRole("heading", { name: SAMPLE_ENGAGEMENT_NAME })).toBeVisible();

    await expect.poll(() => readThemeState(page)).toEqual({
      hasDarkClass: false,
      canvasVar: "#f6f3ec",
      surfaceVar: "#fcfbf8",
      bodyBg: "rgb(246, 243, 236)",
      storedTheme: "light",
    });

    await page.getByRole("button", { name: "Toggle theme" }).click();
    await expect.poll(() => readThemeState(page)).toEqual({
      hasDarkClass: true,
      canvasVar: "#141311",
      surfaceVar: "#1f1d19",
      bodyBg: "rgb(20, 19, 17)",
      storedTheme: "dark",
    });

    await page.reload();
    await expect(page.getByRole("heading", { name: SAMPLE_ENGAGEMENT_NAME })).toBeVisible();
    await expect.poll(() => readThemeState(page)).toEqual({
      hasDarkClass: true,
      canvasVar: "#141311",
      surfaceVar: "#1f1d19",
      bodyBg: "rgb(20, 19, 17)",
      storedTheme: "dark",
    });

    await page.getByRole("button", { name: "Toggle theme" }).click();
    await expect.poll(() => readThemeState(page)).toEqual({
      hasDarkClass: false,
      canvasVar: "#f6f3ec",
      surfaceVar: "#fcfbf8",
      bodyBg: "rgb(246, 243, 236)",
      storedTheme: "light",
    });

    await page.reload();
    await expect(page.getByRole("heading", { name: SAMPLE_ENGAGEMENT_NAME })).toBeVisible();
    await expect.poll(() => readThemeState(page)).toEqual({
      hasDarkClass: false,
      canvasVar: "#f6f3ec",
      surfaceVar: "#fcfbf8",
      bodyBg: "rgb(246, 243, 236)",
      storedTheme: "light",
    });
  });

  test("mobile layout renders without horizontal overflow in both themes and supports back-to-list navigation", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${server.url}/#token=${encodeURIComponent(server.operatorToken)}`);

    await expect(page.getByRole("heading", { name: SAMPLE_ENGAGEMENT_NAME })).toBeVisible();
    await expect(page.getByRole("region", { name: "Attention Queue" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(false);
    await assertNoHorizontalOverflow(page);

    await page.getByRole("button", { name: "Open navigation menu" }).click();
    await page.locator("aside nav").getByRole("button", { name: /Findings/ }).click();
    const idorRow = page.getByRole("button", {
      name: /Synthetic IDOR: order records visible across sample accounts/,
    });
    await expect(idorRow).toBeVisible();
    await assertNoHorizontalOverflow(page);

    await idorRow.click();
    const backBtn = page.getByRole("button", { name: "Back to Findings" });
    await expect(backBtn).toBeVisible();
    await expect(page.getByRole("region", { name: "Evidence receipts" })).toContainText("Evidence receipts (3)");
    await assertNoHorizontalOverflow(page);

    await page.getByRole("button", { name: "Open navigation menu" }).click();
    await page.getByRole("button", { name: "Toggle theme" }).click();
    await page.getByRole("button", { name: "Close navigation menu" }).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);
    await assertNoHorizontalOverflow(page);

    await backBtn.click();
    await expect(backBtn).toBeHidden();
    await expect(idorRow).toBeVisible();

    await page.getByRole("button", { name: "Open navigation menu" }).click();
    await page.locator("aside nav").getByRole("button", { name: /Dashboard/ }).click();
    await expect(page.getByRole("heading", { name: SAMPLE_ENGAGEMENT_NAME })).toBeVisible();
    await assertNoHorizontalOverflow(page);
  });

  test("keyboard focus moves into drawers and modals and Escape dismisses them cleanly", async ({ page }) => {
    await page.goto(`${server.url}/#token=${encodeURIComponent(server.operatorToken)}`);
    await expect(page.getByRole("heading", { name: SAMPLE_ENGAGEMENT_NAME })).toBeVisible();

    await page.getByRole("button", { name: /Approval Queue/ }).click();
    const drawer = page.getByRole("dialog", { name: /Pending Approvals/i });
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute("aria-modal", "true");
    await expect.poll(() => drawer.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    await page.getByRole("button", { name: "Edit / Manage" }).click();
    const editModal = page.getByRole("dialog", { name: "Edit Engagement" });
    await expect(editModal).toBeVisible();
    await expect(editModal).toHaveAttribute("aria-modal", "true");
    await expect.poll(() => editModal.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(editModal).toBeHidden();

    await page.locator("aside nav").getByRole("button", { name: /Findings/ }).click();
    await page.getByRole("button", { name: /Add Finding/i }).click();
    const addModal = page.getByRole("dialog", { name: "Add security finding" });
    await expect(addModal).toBeVisible();
    await expect(addModal).toHaveAttribute("aria-modal", "true");
    await expect.poll(() => addModal.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(addModal).toBeHidden();
  });

  test("viewer role enforces read-only UI on desktop and mobile and HTTP 403 on mutations and unredacted reports", async ({
    page,
    browser,
  }) => {
    await page.goto(`${server.url}/#token=${encodeURIComponent(server.viewerToken)}`);
    await expect(page.getByRole("heading", { name: SAMPLE_ENGAGEMENT_NAME })).toBeVisible();
    await expect(page.getByText("Viewer · read-only").first()).toBeVisible();

    await expect(page.locator('button[title="New Engagement"]')).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Edit (or delete )?engagement$/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Edit / Manage" })).toHaveCount(0);

    await page.locator("aside nav").getByRole("button", { name: /Findings/ }).click();
    await expect(page.getByText("Viewer · read-only").first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Add Finding/i })).toHaveCount(0);

    await page
      .getByRole("button", { name: /Synthetic IDOR: order records visible across sample accounts/ })
      .click();
    await expect(page.getByRole("button", { name: "Delete finding" })).toHaveCount(0);
    const reviewRegion = page.getByRole("region", { name: "Human review" });
    await expect(reviewRegion).toBeVisible();
    await expect(reviewRegion.getByLabel("Review decision")).toHaveCount(0);
    await expect(reviewRegion.getByRole("button", { name: "Save review" })).toHaveCount(0);

    await page.getByRole("button", { name: "Export report" }).click();
    const desktopDialog = page.getByRole("dialog", { name: "Report preview" });
    await expect(desktopDialog.getByLabel("Report content")).toBeVisible();
    await expect(desktopDialog.getByRole("button", { name: /Show unredacted/i })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(desktopDialog).toBeHidden();

    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const mobilePage = await mobileContext.newPage();
      await mobilePage.goto(`${server.url}/#token=${encodeURIComponent(server.viewerToken)}`);
      await expect(mobilePage.getByRole("heading", { name: SAMPLE_ENGAGEMENT_NAME })).toBeVisible();
      await expect(mobilePage.getByText("Viewer · read-only").first()).toBeVisible();
      await expect(mobilePage.getByRole("button", { name: "Edit / Manage" })).toHaveCount(0);
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.getByRole("button", { name: "Open navigation menu" }).click();
      await expect(mobilePage.locator('button[title="New Engagement"]')).toHaveCount(0);
      await expect(mobilePage.getByRole("button", { name: /^Edit (or delete )?engagement$/i })).toHaveCount(0);
      await mobilePage.locator("aside nav").getByRole("button", { name: /Findings/ }).click();
      await expect(mobilePage.getByText("Viewer · read-only").first()).toBeVisible();
      await expect(mobilePage.getByRole("button", { name: /Add Finding/i })).toHaveCount(0);

      await mobilePage
        .getByRole("button", { name: /Synthetic IDOR: order records visible across sample accounts/ })
        .click();
      await expect(mobilePage.getByRole("button", { name: "Delete finding" })).toHaveCount(0);
      await expect(
        mobilePage.getByRole("region", { name: "Human review" }).getByRole("button", { name: "Save review" }),
      ).toHaveCount(0);

      await mobilePage.getByRole("button", { name: "Export report" }).click();
      const mobileDialog = mobilePage.getByRole("dialog", { name: "Report preview" });
      await expect(mobileDialog.getByLabel("Report content")).toBeVisible();
      await expect(mobileDialog.getByRole("button", { name: /Show unredacted/i })).toHaveCount(0);
      await mobilePage.keyboard.press("Escape");
      await expect(mobileDialog).toBeHidden();
      await assertNoHorizontalOverflow(mobilePage);
    } finally {
      await mobileContext.close();
    }

    const viewerHeaders = { Authorization: `Bearer ${server.viewerToken}` };

    const patchRes = await page.request.patch(
      `${server.url}/api/engagements/${server.engagementId}/findings/${server.findingIds.jwt}`,
      {
        headers: viewerHeaders,
        data: { reviewState: "approved", reviewRationale: "Should be rejected by viewer RBAC" },
      },
    );
    expect(patchRes.status()).toBe(403);

    const postNoteRes = await page.request.post(`${server.url}/api/engagements/${server.engagementId}/notes`, {
      headers: viewerHeaders,
      data: { text: "Viewer should not be able to add notes" },
    });
    expect(postNoteRes.status()).toBe(403);

    const deleteRes = await page.request.delete(
      `${server.url}/api/engagements/${server.engagementId}/findings/${server.findingIds.idor}`,
      { headers: viewerHeaders },
    );
    expect(deleteRes.status()).toBe(403);

    const unredactedRes = await page.request.get(
      `${server.url}/api/engagements/${server.engagementId}/report?format=markdown&redacted=false`,
      { headers: viewerHeaders },
    );
    expect(unredactedRes.status()).toBe(403);

    const redactedRes = await page.request.get(
      `${server.url}/api/engagements/${server.engagementId}/report?format=markdown&redacted=true`,
      { headers: viewerHeaders },
    );
    expect(redactedRes.status()).toBe(200);
  });
});
