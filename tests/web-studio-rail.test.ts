/**
 * Studio rail tab state (#269).
 *
 * The rail is a 48px icon column plus a 220px drawer that shows one destination at a time. Two
 * behaviours are worth pinning without a browser: clicking a different icon switches destination
 * with the drawer open, and clicking the icon that is already active is the collapse/expand
 * gesture — the destination must survive the collapse so reopening returns to it instead of
 * resetting to Pages.
 *
 * The shell wiring (mounting `LeftStudioRail` instead of the stacked `PagesRail`) is asserted from
 * source here; `tests/e2e/studio-rail.spec.ts` proves the same behaviour in a real browser.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  INITIAL_STUDIO_RAIL,
  STUDIO_PAGES_SECTIONS,
  STUDIO_TABS,
  isStudioTabShowing,
  studioRailAfterClick,
} from "../apps/web/src/components/studioRail.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(source: string): string {
  return readFileSync(path.join(root, "apps", "web", "src", source), "utf8");
}

describe("studio rail tab state", () => {
  it("opens on Pages with the drawer showing", () => {
    expect(INITIAL_STUDIO_RAIL).toEqual({ tab: "pages", drawerOpen: true });
    expect(isStudioTabShowing(INITIAL_STUDIO_RAIL, "pages")).toBe(true);
    expect(isStudioTabShowing(INITIAL_STUDIO_RAIL, "layers")).toBe(false);
  });

  it("names the four destinations, Pages first, and the two Pages sub-sections", () => {
    expect(STUDIO_TABS).toEqual(["pages", "elements", "brand", "layers"]);
    expect(STUDIO_PAGES_SECTIONS).toEqual(["pages", "masters"]);
  });

  it("switches destination with the drawer open when another icon is clicked", () => {
    for (const tab of STUDIO_TABS) {
      const next = studioRailAfterClick({ tab: "pages", drawerOpen: false }, tab);
      expect(next).toEqual({ tab, drawerOpen: true });
    }
  });

  it("collapses the drawer on a second click of the active icon and keeps the destination", () => {
    const collapsed = studioRailAfterClick({ tab: "layers", drawerOpen: true }, "layers");
    expect(collapsed).toEqual({ tab: "layers", drawerOpen: false });
    expect(isStudioTabShowing(collapsed, "layers")).toBe(false);
  });

  it("expands back onto the same destination", () => {
    const expanded = studioRailAfterClick({ tab: "layers", drawerOpen: false }, "layers");
    expect(expanded).toEqual({ tab: "layers", drawerOpen: true });
    expect(isStudioTabShowing(expanded, "layers")).toBe(true);
  });
});

describe("studio rail shell wiring", () => {
  it("mounts the rail in the app shell in place of the stacked Pages column", () => {
    const app = read("App.tsx");
    expect(app).toMatch(/import \{ LeftStudioRail \} from "\.\/components\/LeftStudioRail"/);
    expect(app).toMatch(/<LeftStudioRail \/>/);
    // The cramped 176px column that stacked Pages, Layers and Master Pages is gone from the shell.
    expect(app).not.toMatch(/<PagesRail/);
  });

  it("gives the rail buttons and the drawer their documented hooks", () => {
    const rail = read("components/LeftStudioRail.tsx");
    for (const tab of STUDIO_TABS) {
      expect(rail, `no rail-tab-${tab} button`).toContain("data-testid={`rail-tab-${tab}`}");
    }
    expect(rail).toMatch(/data-testid="studio-drawer"/);
  });
});
