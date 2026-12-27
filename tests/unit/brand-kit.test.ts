/**
 * Brand Kit store and validation (issue #207).
 *
 * The panel is a thin render over `apps/web/src/state/brandKit.ts`, so these tests target the parts
 * that can actually lose or corrupt a user's brand settings: the hex validation an inline error
 * comes from, the 12-colour cap, and the localStorage round-trip (including a hostile/corrupt
 * record, which must degrade to defaults instead of throwing during app start). Everything runs
 * against an injected storage, so no browser and no jsdom are involved.
 */
import { describe, expect, it } from "vitest";

import {
  BRAND_KIT_STORAGE_KEY,
  DEFAULT_BRAND_KIT,
  MAX_BRAND_COLORS,
  addBrandColor,
  brandSwatches,
  canTakeBrandFill,
  createBrandKitStore,
  parseBrandColor,
  parsePersistedBrandKit,
  removeBrandColor,
  serializeBrandKit,
  type BrandKitStorage,
} from "../../apps/web/src/state/brandKit.js";

function memoryStorage(): BrandKitStorage & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe("parseBrandColor", () => {
  it("normalises six- and three-digit hex to upper-case #RRGGBB", () => {
    expect(parseBrandColor("#1f6feb")).toEqual({ ok: true, value: "#1F6FEB" });
    expect(parseBrandColor("1F6FEB")).toEqual({ ok: true, value: "#1F6FEB" });
    expect(parseBrandColor("  #abc  ")).toEqual({ ok: true, value: "#AABBCC" });
  });

  it("rejects empty, short, non-hex and alpha colours with an inline message", () => {
    for (const bad of ["", "   ", "#", "#12", "#12345", "#GGGGGG", "rebeccapurple", "#11223344"]) {
      expect(parseBrandColor(bad)).toEqual({
        ok: false,
        error: "Enter a hex color like #1F6FEB.",
      });
    }
  });
});

describe("addBrandColor / removeBrandColor", () => {
  it("caps the kit at twelve colours and refuses duplicates case-insensitively", () => {
    let kit = DEFAULT_BRAND_KIT;
    for (let index = 0; index < MAX_BRAND_COLORS; index += 1) {
      const result = addBrandColor(kit, `#${index.toString(16).padStart(2, "0")}0000`);
      expect(result.ok).toBe(true);
      if (result.ok) kit = result.kit;
    }
    expect(kit.colors).toHaveLength(MAX_BRAND_COLORS);

    const full = addBrandColor(kit, "#FFFFFF");
    expect(full).toEqual({
      ok: false,
      // Visible error copy is US spelling since #586 unified the UI's spelling.
      error: `A Brand Kit holds at most ${MAX_BRAND_COLORS} colors.`,
    });

    const duplicate = addBrandColor({ ...kit, colors: ["#1F6FEB"] }, "#1f6feb");
    expect(duplicate).toEqual({ ok: false, error: "#1F6FEB is already a brand color." });
  });

  it("removes a colour and leaves the rest in order", () => {
    const kit = { ...DEFAULT_BRAND_KIT, colors: ["#1F6FEB", "#E11D48", "#0B2A4A"] };
    expect(removeBrandColor(kit, "#E11D48").colors).toEqual(["#1F6FEB", "#0B2A4A"]);
  });

  it("exposes the persisted colours as swatches for the Inspector pickers", () => {
    expect(brandSwatches({ ...DEFAULT_BRAND_KIT, colors: ["#1F6FEB"] })).toEqual(["#1F6FEB"]);
  });
});

describe("canTakeBrandFill", () => {
  it("accepts text frames and shapes with an interior", () => {
    expect(canTakeBrandFill({ type: "text" })).toBe(true);
    expect(canTakeBrandFill({ type: "shape", shapeKind: "rect" })).toBe(true);
    expect(canTakeBrandFill({ type: "shape", shapeKind: "ellipse" })).toBe(true);
  });

  it("refuses a line or arrow (no fill), and images, tables and groups (no interior)", () => {
    expect(canTakeBrandFill({ type: "shape", shapeKind: "line" })).toBe(false);
    expect(canTakeBrandFill({ type: "shape", shapeKind: "arrow" })).toBe(false);
    expect(canTakeBrandFill({ type: "image" })).toBe(false);
    expect(canTakeBrandFill({ type: "table" })).toBe(false);
    expect(canTakeBrandFill({ type: "group" })).toBe(false);
  });
});

describe("persistence", () => {
  it("round-trips colours and fonts through the versioned record", () => {
    const kit = {
      colors: ["#1F6FEB", "#E11D48"],
      headingFont: "Lora" as const,
      bodyFont: "Inter" as const,
    };
    expect(parsePersistedBrandKit(serializeBrandKit(kit))).toEqual(kit);
  });

  it("degrades a corrupt or foreign record to defaults instead of throwing", () => {
    expect(parsePersistedBrandKit(null)).toEqual(DEFAULT_BRAND_KIT);
    expect(parsePersistedBrandKit("{not json")).toEqual(DEFAULT_BRAND_KIT);
    expect(
      parsePersistedBrandKit(JSON.stringify({ schemaVersion: 99, colors: ["#1F6FEB"] })),
    ).toEqual(DEFAULT_BRAND_KIT);
  });

  it("drops invalid colours, unknown fonts, duplicates and overflow from a stale record", () => {
    const thirteen = Array.from(
      { length: 13 },
      (_, index) => `#${(index + 1).toString(16).padStart(2, "0")}00AA`,
    );
    const parsed = parsePersistedBrandKit(
      JSON.stringify({
        schemaVersion: 1,
        colors: ["#1F6FEB", "nope", "#1f6feb", ...thirteen],
        headingFont: "Comic Sans",
        bodyFont: "Lora",
      }),
    );
    expect(parsed.colors[0]).toBe("#1F6FEB");
    expect(parsed.colors).toHaveLength(MAX_BRAND_COLORS);
    expect(new Set(parsed.colors).size).toBe(MAX_BRAND_COLORS);
    expect(parsed.headingFont).toBe(DEFAULT_BRAND_KIT.headingFont);
    expect(parsed.bodyFont).toBe("Lora");
  });
});

describe("createBrandKitStore", () => {
  it("persists colours and fonts across a reload (a fresh store over the same storage)", () => {
    const storage = memoryStorage();
    const store = createBrandKitStore(storage);

    expect(store.getState().addColor("#1f6feb")).toEqual({ ok: true, value: "#1F6FEB" });
    store.getState().setHeadingFont("Merriweather");
    store.getState().setBodyFont("JetBrains Mono");

    expect(JSON.parse(storage.data.get(BRAND_KIT_STORAGE_KEY) ?? "{}").colors).toEqual(["#1F6FEB"]);

    const reloaded = createBrandKitStore(storage);
    expect(reloaded.getState().colors).toEqual(["#1F6FEB"]);
    expect(reloaded.getState().headingFont).toBe("Merriweather");
    expect(reloaded.getState().bodyFont).toBe("JetBrains Mono");
  });

  it("reports an inline error for a bad hex and leaves the kit unchanged", () => {
    const storage = memoryStorage();
    const store = createBrandKitStore(storage);
    const result = store.getState().addColor("#12345");
    expect(result.ok).toBe(false);
    expect(store.getState().colors).toEqual([]);
    // A refused colour is not written back: the persisted record never existed.
    expect(storage.data.get(BRAND_KIT_STORAGE_KEY)).toBeUndefined();
  });

  it("keeps working when storage throws (Safari private mode, quota)", () => {
    const throwing: BrandKitStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => undefined,
    };
    const store = createBrandKitStore(throwing);
    expect(store.getState().colors).toEqual([]);
    expect(store.getState().addColor("#1F6FEB").ok).toBe(true);
    expect(store.getState().colors).toEqual(["#1F6FEB"]);
  });
});
