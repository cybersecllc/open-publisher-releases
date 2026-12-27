/**
 * Workspace theme contract (issue #205).
 *
 * The Light/Dark toggle only stays correct if three separate things agree: the shell applies a
 * `data-theme` and persists it, the toolbar exposes a control that flips it, and `styles.css`
 * defines a full semantic token set for both themes. This test reads the source for each of those
 * claims and measures the light theme's text and ring pairs against the same WCAG floors the audit
 * publishes (`docs/ACCESSIBILITY.md` §6, `tests/a11y-contrast.test.ts`) — so a token cannot be
 * added to one theme only, and the light palette cannot drift under 4.5:1 / 3:1.
 *
 * The rendered behaviour (immediate switch + persistence across reload) is proven in a real
 * browser by `tests/e2e/theme.spec.ts`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webSrc = path.join(root, "apps", "web", "src");

function read(relative: string): string {
  return readFileSync(path.join(webSrc, relative), "utf8");
}

const TEXT_MIN = 4.5;
const RING_MIN = 3;

/** Tailwind v4's neutral scale, mirrored from the palette the shell is built on. */
const NEUTRALS = ["950", "900", "800", "700", "600", "500", "400", "300", "200", "100"] as const;

/** The semantic roles both themes must define (issue #205 scope). */
const SEMANTIC_TOKENS = [
  "--opub-surface-shell",
  "--opub-surface-panel",
  "--opub-surface-raised",
  "--opub-surface-field",
  "--opub-surface-pasteboard",
  "--opub-border-subtle",
  "--opub-border",
  "--opub-border-strong",
  "--opub-text",
  "--opub-text-body",
  "--opub-text-secondary",
  "--opub-text-muted",
  "--opub-text-disabled",
  "--opub-focus-ring",
] as const;

function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map(
    (offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255,
  );
  const linear = channels.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((left, right) => right - left) as [
    number,
    number,
  ];
  return (light + 0.05) / (dark + 0.05);
}

/** The body of `[data-theme="<theme>"] { … }`, brace-matched (the blocks hold no nested rules). */
function themeBlock(theme: "dark" | "light"): string {
  const css = read("styles.css");
  const start = css.indexOf(`[data-theme="${theme}"]`);
  expect(start, `styles.css must define a [data-theme="${theme}"] block`).toBeGreaterThan(-1);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  expect(close).toBeGreaterThan(open);
  return css.slice(open, close);
}

/** Declared `--token: #hex` pairs in a theme block. `var()` refs are left out on purpose. */
function hexTokens(block: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{6})\s*;/gi)) {
    tokens.set(match[1]!, match[2]!.toLowerCase());
  }
  return tokens;
}

function declared(block: string): Set<string> {
  return new Set([...block.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]!));
}

describe("workspace theme contract", () => {
  it("defines every semantic token in both themes", () => {
    for (const theme of ["dark", "light"] as const) {
      const names = declared(themeBlock(theme));
      const missing = SEMANTIC_TOKENS.filter((token) => !names.has(token));
      expect(missing, `[data-theme="${theme}"] is missing ${missing.join(", ")}`).toEqual([]);
    }
  });

  it("remaps the whole neutral scale in the light theme", () => {
    const light = themeBlock("light");
    const dark = themeBlock("dark");
    for (const step of NEUTRALS) {
      expect(light, `light theme must remap --color-neutral-${step}`).toContain(
        `--color-neutral-${step}:`,
      );
      expect(dark, `dark theme must keep --color-neutral-${step}`).toContain(
        `--color-neutral-${step}:`,
      );
    }
  });

  it("holds the light theme's text tokens to 4.5:1 and its focus ring to 3:1", () => {
    const light = hexTokens(themeBlock("light"));
    const surface = (token: string): string => {
      const value = light.get(token);
      expect(value, `light theme must declare ${token} as a hex`).toBeDefined();
      return value!;
    };
    const pairs: [string, string, string][] = [
      ["shell text", "--opub-text", "--opub-surface-shell"],
      ["panel text", "--opub-text-body", "--opub-surface-panel"],
      ["secondary text", "--opub-text-secondary", "--opub-surface-panel"],
      ["muted text on panel", "--opub-text-muted", "--opub-surface-panel"],
      ["muted text on shell", "--opub-text-muted", "--opub-surface-shell"],
    ];
    for (const [label, fg, bg] of pairs) {
      const ratio = contrast(surface(fg), surface(bg));
      expect(ratio, `${label}: ${fg} on ${bg} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(
        TEXT_MIN,
      );
    }
    for (const bg of ["--opub-surface-shell", "--opub-surface-panel"]) {
      const ratio = contrast(surface("--opub-focus-ring"), surface(bg));
      expect(ratio, `light focus ring on ${bg} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(
        RING_MIN,
      );
    }
  });

  it("applies the theme to the shell and persists the choice", () => {
    const app = read("App.tsx");
    expect(app).toMatch(/data-testid="app-shell"/);
    expect(app).toMatch(/data-theme=\{theme\}/);
    expect(app).toMatch(/localStorage\.getItem\(THEME_STORAGE_KEY\)/);
    expect(app).toMatch(/localStorage\.setItem\(THEME_STORAGE_KEY, theme\)/);
    expect(app).toMatch(/THEME_STORAGE_KEY\s*=\s*"opub\.theme"/);
    // Light is the default when nothing is saved (#586); only an explicit "dark" wins, so a corrupt
    // or absent value is safe. Default changed on purpose — see App.tsx's `storedTheme`.
    expect(app).toMatch(/=== "dark" \? "dark" : "light"/);
  });

  it("renders a status-bar theme toggle that calls the shell's switch", () => {
    const statusBar = read("components/StatusBar.tsx");
    const button =
      statusBar.match(
        /<button[\s\S]{0,300}?data-testid="theme-toggle"[\s\S]{0,400}?<\/button>/,
      )?.[0] ?? "";
    expect(button).not.toBe("");
    expect(button).toMatch(/type="button"/);
    expect(button).toMatch(/onClick=\{onToggleTheme\}/);
    expect(statusBar).toMatch(/onToggleTheme: \(\) => void/);
  });

  it("keeps document paper white in both themes", () => {
    const pageView = read("components/PageView.tsx");
    expect(pageView).toMatch(/background: "#ffffff"/);
    expect(pageView).toMatch(/fill="#ffffff"/);
    // Paper is painted inline, never through a theme token.
    expect(pageView).not.toMatch(/var\(--opub-/);
  });
});
