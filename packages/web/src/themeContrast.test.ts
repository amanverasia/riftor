import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Rgb = readonly [number, number, number];
type Palette = Record<string, string>;

const css = readFileSync(join(import.meta.dir, "index.css"), "utf8");

function palette(theme: "light" | "dark"): Palette {
  const block = new RegExp(`\\.theme-${theme} \\{([^}]+)\\}`).exec(css)![1]!;
  return Object.fromEntries([...block.matchAll(/--([\w-]+): ([^;]+);/g)].map((m) => [m[1]!, m[2]!]));
}

/** Paints a `#rrggbb` or `rgba()` color over an opaque one. */
function paint(color: string, under: Rgb = [0, 0, 0]): Rgb {
  const [r, g, b, alpha = 1] = color.startsWith("#")
    ? [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16))
    : color.match(/[\d.]+/g)!.map(Number);
  return blend([r!, g!, b!], under, alpha);
}

function blend(color: Rgb, under: Rgb, alpha: number): Rgb {
  const channel = (i: 0 | 1 | 2) => color[i] * alpha + under[i] * (1 - alpha);
  return [channel(0), channel(1), channel(2)];
}

/** The contrast ratio as WCAG 2 defines it. */
function contrast(a: Rgb, b: Rgb): number {
  const luminance = (color: Rgb) => {
    const [r, g, b] = color.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light! + 0.05) / (dark! + 0.05);
}

/** Most text in Mission Control is small, so WCAG AA asks for this much. */
const MINIMUM = 4.5;
const SURFACES = ["canvas", "sidebar", "surface", "surface-raised", "surface-hover", "code-bg"];

describe.each(["light", "dark"] as const)("the %s theme has enough contrast for small text", (theme) => {
  const colors = palette(theme);
  const opaque = (name: string, under?: Rgb) => paint(colors[name]!, under);
  /** The names of the backgrounds on which the text is too faint. */
  const tooFaint = (text: string, backgrounds: Record<string, Rgb>) =>
    Object.keys(backgrounds).filter((name) => contrast(opaque(text, backgrounds[name]), backgrounds[name]!) < MINIMUM);

  test.each(["ink", "ink-2", "ink-muted", "accent", "accent-ink", "danger", "warn", "info"])("%s on every surface", (text) => {
    expect(tooFaint(text, Object.fromEntries(SURFACES.map((name) => [name, opaque(name)])))).toEqual([]);
  });

  test.each(["danger", "warn", "info"])("%s on its own tint", (status) => {
    const tint = (under: string) => [under, opaque(`${status}-surface`, opaque(under))];
    expect(tooFaint(status, Object.fromEntries(["canvas", "sidebar", "surface"].map(tint)))).toEqual([]);
  });

  test.each(["accent", "danger", "warn"])("the label of a solid %s button, also while hovered", (fill) => {
    const label = opaque(`${fill}-fg`);
    const button = opaque(fill);
    expect(contrast(label, button)).toBeGreaterThanOrEqual(MINIMUM);
    // `hover:opacity-90` lets what is behind the button shine through both.
    for (const name of ["canvas", "surface", `${fill}-surface`]) {
      const behind = opaque(name, opaque("canvas"));
      expect(contrast(blend(label, behind, 0.9), blend(button, behind, 0.9))).toBeGreaterThanOrEqual(MINIMUM);
    }
  });
});
