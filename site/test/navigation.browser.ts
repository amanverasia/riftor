import { expect, test } from "@playwright/test";

for (const [width, height] of [[320, 568], [667, 375]] as const) {
  test(`mobile menu releases keyboard focus at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    const summary = page.getByText("MENU", { exact: true });
    const nav = page.getByRole("navigation", { name: "Mobile" });
    const links = nav.getByRole("link");

    await summary.press("Enter");
    await page.keyboard.press("Tab");
    await expect(links.first()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(links.nth(1)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(nav).toBeHidden();
    await expect(summary).toBeFocused();

    await summary.press("Space");
    await expect(nav).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    await expect(nav).toBeHidden();
    await expect(summary).not.toBeFocused();

    await summary.press("Enter");
    await links.last().press("Tab");
    await expect(nav).toBeHidden();
    // The command before it wraps, so there is nothing to scroll and no extra stop.
    const copy = page.getByRole("button", { name: "Copy quick install command" });
    await expect(copy).toBeFocused();
    await expect(copy).toBeInViewport();
    await copy.click({ trial: true }); // The sticky menu must not cover the focused button.
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "GET STARTED" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(copy).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(summary).toBeFocused();
  });
}

test("changing the theme updates other tabs, including the 404 page", async ({ page, context }) => {
  const other = await context.newPage();
  const missing = await context.newPage();
  await Promise.all([page.goto("/"), other.goto("/"), missing.goto("/missing-page/")]);
  await expect(missing.getByRole("heading", { name: /404/ })).toBeVisible();
  const toggle = page.getByRole("button", { name: "Dark theme" });
  const otherToggle = other.getByRole("button", { name: "Dark theme" });
  await toggle.press("Space");
  await expect(otherToggle).toHaveAttribute("aria-pressed", "true");
  await expect(other.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(missing.locator("html")).toHaveCSS("color-scheme", "dark");

  await otherToggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(missing.locator("html")).toHaveCSS("color-scheme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  await other.evaluate(() => localStorage.clear());
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
});
