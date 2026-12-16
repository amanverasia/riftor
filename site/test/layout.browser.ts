import { expect, test } from "@playwright/test";

test("commands wrap instead of scrolling, and are copied as written", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  // 320 CSS pixels are also what is left of a 1280 pixel window at 400% zoom.
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    const cut = await page.locator(".term, .term *").evaluateAll((elements) =>
      elements.filter((el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).display !== "inline").map((el) => el.textContent),
    );
    expect(cut).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }

  await page.setViewportSize({ width: 320, height: 800 });
  await page.getByRole("button", { name: "Copy Homebrew command" }).press("Enter");
  await expect(page.getByRole("status")).toHaveText("Copied Homebrew command.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "brew tap amanverasia/riftor https://github.com/amanverasia/riftor && brew install amanverasia/riftor/riftor",
  );
});

test("the walker doesn't take clicks from the page under it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.route("https://github.com/**", (route) => route.fulfill({ body: "Repository" }));
  await page.goto("/");
  const link = page.getByRole("contentinfo").getByRole("link", { name: "github.com/amanverasia/riftor" });
  await link.evaluate((el) => {
    scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
    const walker = document.getElementById("walker")!;
    const [target, current] = [el.getBoundingClientRect(), walker.getBoundingClientRect()];
    walker.style.left = `${target.left + target.width / 2 - current.left - current.width / 2}px`;
    walker.style.bottom = `${innerHeight - target.bottom - (current.height - target.height) / 2}px`;
  });
  const walker = (await page.locator("#walker-svg").boundingBox())!;
  const target = (await link.boundingBox())!;
  const point = { x: target.x + target.width / 2, y: target.y + target.height / 2 };
  expect(point.x).toBeGreaterThan(walker.x);
  expect(point.x).toBeLessThan(walker.x + walker.width);
  expect(point.y).toBeGreaterThan(walker.y);
  expect(point.y).toBeLessThan(walker.y + walker.height);
  await page.mouse.click(point.x, point.y);
  await expect(page).toHaveURL("https://github.com/amanverasia/riftor");
});

for (const reducedMotion of ["reduce", "no-preference"] as const) {
  test(`critters only react to the pointer beside the content (motion: ${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto("/");
    for (const [width, reacting] of [[1099, 0], [1100, 0], [1359, 0], [1360, 5], [2560, 5]] as const) {
      await page.setViewportSize({ width, height: 800 });
      await expect(page.locator("#page-widgets")).toBeVisible({ visible: width >= 1100 });
      const critters = await page.evaluate(() => {
        const content = document.querySelector("#install")!;
        const { left, right } = content.getBoundingClientRect();
        const padding = Number.parseFloat(getComputedStyle(content).paddingLeft);
        const active = [...document.querySelectorAll("#page-widgets .pe")].filter((el) => getComputedStyle(el).pointerEvents === "auto");
        const beside = active.filter((el) => {
          const box = el.getBoundingClientRect();
          return box.right < left + padding || box.left > right - padding;
        });
        return { active: active.length, beside: beside.length };
      });
      expect(critters).toEqual({ active: reacting, beside: reacting });
    }
  });
}

test("columns stay side by side up to the widest screens and stack on phones", async ({ page }) => {
  await page.goto("/");
  for (const [width, columns] of [[390, false], [1440, true], [2560, true], [3840, true]] as const) {
    await page.setViewportSize({ width, height: 900 });
    const rows = await page.locator(".hero, .split").evaluateAll((elements) =>
      elements.map((el) => el.children[1]!.getBoundingClientRect().left >= el.children[0]!.getBoundingClientRect().right),
    );
    expect(rows).toEqual(Array(6).fill(columns));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

test("every animation in use is defined, and reduced motion stops them all", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const inUse = () =>
    page.evaluate(() => [
      ...new Set([...document.querySelectorAll("*")].flatMap((el) => getComputedStyle(el).animationName.split(", "))),
    ].filter((name) => name !== "none"));
  const defined = await page.evaluate(() =>
    [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]).flatMap((rule) => (rule instanceof CSSKeyframesRule ? rule.name : [])),
  );
  const names = await inUse();
  expect(names).toEqual(expect.arrayContaining(["flap", "hover"]));
  expect(names.filter((name) => !defined.includes(name))).toEqual([]);

  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await inUse()).toEqual([]);
});
