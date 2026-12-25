/**
 * Startup template picker contract (issue #220).
 *
 * Two halves, because the preference can only be trusted if both hold:
 *
 *   - the rule itself: default **on**, a stored opt-out honoured, and a launch that names a
 *     document (fixture query parameter or desktop `.opub` argument) exempt. `docs/MILESTONES.md`
 *     M5 wants a non-technical user to see the starter designs, which is why "no value stored" must
 *     read as on, while every existing E2E fixture must read as off.
 *   - the wiring: `Toolbar` consults the rule once the fonts are ready, and `TemplatePicker` carries
 *     the checkbox that persists it. A rename on either side has to break this file, not silently
 *     unhook the preference.
 *
 * The rendered behaviour (dialog opens by itself, checkbox survives a reload) is a browser
 * assertion and belongs to the Playwright suite; this file is the part a Node test can hold.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  SHOW_TEMPLATES_ON_STARTUP_STORAGE_KEY,
  readShowTemplatesOnStartup,
  shouldShowTemplatePickerOnStartup,
  startupLaunch,
  templatesQueryOverride,
  writeShowTemplatesOnStartup,
  type PreferenceStorage,
  type StartupLaunch,
} from "../apps/web/src/state/startupTemplates.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webSrc = path.join(root, "apps", "web", "src");

function read(relative: string): string {
  return readFileSync(path.join(webSrc, relative), "utf8");
}

/** The `localStorage` slice, backed by a Map so a test owns every value it reads. */
class FakeStorage implements PreferenceStorage {
  private readonly entries = new Map<string, string>();

  getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.entries.set(key, value);
  }
}

/** A launch with nothing special about it: plain `/`, a storage that is empty, no shell. */
function plainLaunch(storage: PreferenceStorage | null = new FakeStorage()): StartupLaunch {
  return { search: "", storage, desktopDocumentPath: null };
}

describe("show-templates-on-startup preference", () => {
  it("defaults to on, where a launch has nothing stored", () => {
    expect(readShowTemplatesOnStartup(new FakeStorage())).toBe(true);
    // No persistence at all (a Node render, a blocked storage API) is the same default, never off.
    expect(readShowTemplatesOnStartup(null)).toBe(true);
  });

  it("treats an absent or unrecognised value as the default, not as off", () => {
    const storage = new FakeStorage();
    storage.setItem(SHOW_TEMPLATES_ON_STARTUP_STORAGE_KEY, "perhaps");
    expect(readShowTemplatesOnStartup(storage)).toBe(true);
  });

  it("honours a stored opt-out, however it was spelled", () => {
    for (const value of ["off", "false", "0", "no", " OFF "]) {
      const storage = new FakeStorage();
      storage.setItem(SHOW_TEMPLATES_ON_STARTUP_STORAGE_KEY, value);
      expect(readShowTemplatesOnStartup(storage), `stored "${value}" must read as off`).toBe(false);
    }
  });

  it("writes the choice back under the documented key", () => {
    const storage = new FakeStorage();
    writeShowTemplatesOnStartup(false, storage);
    expect(storage.getItem(SHOW_TEMPLATES_ON_STARTUP_STORAGE_KEY)).toBe("off");
    expect(readShowTemplatesOnStartup(storage)).toBe(false);

    writeShowTemplatesOnStartup(true, storage);
    expect(storage.getItem(SHOW_TEMPLATES_ON_STARTUP_STORAGE_KEY)).toBe("on");
    expect(readShowTemplatesOnStartup(storage)).toBe(true);
  });

  it("survives a storage that throws on every call", () => {
    const throwing: PreferenceStorage = {
      getItem: () => {
        throw new Error("storage is blocked");
      },
      setItem: () => {
        throw new Error("storage is blocked");
      },
    };
    // Safari's private mode can throw on access: the shell keeps its default and never crashes.
    expect(readShowTemplatesOnStartup(throwing)).toBe(true);
    expect(() => writeShowTemplatesOnStartup(false, throwing)).not.toThrow();
  });
});

describe("the startup decision", () => {
  it("opens the picker on a plain launch with the default preference", () => {
    expect(shouldShowTemplatePickerOnStartup(plainLaunch())).toBe(true);
  });

  it("stays closed when the user turned it off", () => {
    const storage = new FakeStorage();
    writeShowTemplatesOnStartup(false, storage);
    expect(shouldShowTemplatePickerOnStartup(plainLaunch(storage))).toBe(false);
  });

  it("is exempt for every launch that names a document to build", () => {
    for (const search of ["?pages=16", "?pages=4", "?watermark=1", "?missingImage=1"]) {
      expect(
        shouldShowTemplatePickerOnStartup({ ...plainLaunch(), search }),
        `"${search}" launches a fixture, not a fresh start`,
      ).toBe(false);
    }
  });

  it("is exempt for a desktop shell that was handed a .opub", () => {
    expect(
      shouldShowTemplatePickerOnStartup({ ...plainLaunch(), desktopDocumentPath: "/d/a.opub" }),
    ).toBe(false);
    // A blank path is not a document: it must not silence the picker on a cold start.
    expect(shouldShowTemplatePickerOnStartup({ ...plainLaunch(), desktopDocumentPath: "  " })).toBe(
      true,
    );
  });

  it("lets ?templates= override both directions", () => {
    const storage = new FakeStorage();
    writeShowTemplatesOnStartup(false, storage);
    expect(
      shouldShowTemplatePickerOnStartup({ ...plainLaunch(storage), search: "?templates=1" }),
    ).toBe(true);
    // The opt-out wins even over a fixture parameter: it is an explicit instruction from the URL.
    expect(
      shouldShowTemplatePickerOnStartup({ ...plainLaunch(), search: "?pages=4&templates=0" }),
    ).toBe(false);
    expect(templatesQueryOverride("?templates=maybe")).toBe(null);
  });

  it("reads the desktop path and the URL from the live page", () => {
    const desktop = { currentPath: "/docs/Quarterly.opub" };
    (globalThis as { opubDesktop?: unknown }).opubDesktop = desktop;
    try {
      const launch = startupLaunch();
      // Node has no `window`: no query, no storage, but the shell's path is still visible.
      expect(launch.search).toBe("");
      expect(launch.storage).toBe(null);
      expect(launch.desktopDocumentPath).toBe("/docs/Quarterly.opub");
    } finally {
      (globalThis as { opubDesktop?: unknown }).opubDesktop = undefined;
    }
    expect(startupLaunch().desktopDocumentPath).toBe(null);
  });
});

describe("the wiring", () => {
  it("shows the checkbox in the picker, next to the create button", () => {
    const picker = read("components/TemplatePicker.tsx");
    expect(picker).toMatch(/data-testid="template-picker-startup-preference"/);
    expect(picker).toMatch(/type="checkbox"/);
    expect(picker).toMatch(/checked=\{showOnStartup\}/);
    expect(picker).toMatch(/onChange=\{onToggleStartupPreference\}/);
    expect(picker).toMatch(/writeShowTemplatesOnStartup\(enabled\)/);
    expect(picker).toMatch(/readShowTemplatesOnStartup\(\)/);
  });

  it("consults the rule in the toolbar once the fonts are ready", () => {
    const toolbar = read("components/Toolbar.tsx");
    expect(toolbar).toMatch(/useFontRegistry\(\)/);
    expect(toolbar).toMatch(/shouldShowTemplatePickerOnStartup\(startupLaunch\(\)\)/);
    expect(toolbar).toMatch(/fontState\.status !== "ready"/);
    expect(toolbar).toMatch(/setTemplatePickerOpen\(true\)/);
  });

  it("keys the preference next to the theme's, under the opub.* namespace", () => {
    expect(SHOW_TEMPLATES_ON_STARTUP_STORAGE_KEY).toBe("opub.showTemplatesOnStartup");
    expect(read("App.tsx")).toMatch(/THEME_STORAGE_KEY\s*=\s*"opub\.theme"/);
  });
});
