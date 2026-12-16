import { expect, test } from "@playwright/test";

test("the mobile menu, homepage and 404 share a keyboard-accessible theme choice", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/guides/mission-control/");
  await page.getByRole("button", { name: "Menu", exact: true }).press("Enter");
  const themes = page.getByRole("group", { name: "Color theme" });
  const selected = themes.getByRole("button", { pressed: true });
  await themes.getByRole("button", { name: "Dark" }).press("Space");
  await expect(selected).toHaveAccessibleName("Dark");

  await page.goto("/");
  await expect(themes).toHaveCount(1);
  await expect(selected).toHaveAccessibleName("Dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await themes.getByRole("button", { name: "Light" }).press("Enter");
  await expect(selected).toHaveAccessibleName("Light");

  await page.goto("/missing-guide/");
  await expect(page.getByRole("heading", { name: "404" })).toBeVisible();
  await expect(themes).toHaveCount(1);
  await expect(selected).toHaveAccessibleName("Light");
  await themes.getByRole("button", { name: /Auto/ }).press("Space");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.setViewportSize({ width: 1024, height: 720 });
  await expect(themes).toHaveCount(1);
  await expect(selected).toHaveAccessibleName(/Auto/);
  await expect(selected).toBeInViewport();
});

test("the home link is named once, next to a visible logo", async ({ page }) => {
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    for (const path of ["/", "/guides/mission-control/"]) {
      await page.goto(path);
      const home = page.getByRole("banner").getByRole("link", { name: "Riftor Docs", exact: true });
      await expect(home).toBeVisible();
      await expect(home.getByText("Riftor Docs")).toBeVisible();
      await expect(home.locator("img")).toBeVisible();
    }
  }
});
