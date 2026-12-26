/**
 * Recent documents (issue #478).
 *
 * The list is a *cache with rules*: bounded, newest first, one row per file, and never a reason to
 * throw. Those rules are what the menu, the startup picker and the shell's own store all rely on,
 * so they are exercised here against a Map-backed storage instead of a browser profile.
 *
 * The last block covers the trust boundary from the web side: the shell is the authority on which
 * paths may be re-opened, so a refresh *replaces* the list rather than merging into it. A path the
 * shell stopped reporting must not survive a launch just because `localStorage` still knows it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { OpubDesktopBridge } from "./desktop.js";
import { setDesktopBridgeForTests } from "./desktop.js";
import {
  RECENT_DOCUMENTS_LIMIT,
  RECENT_DOCUMENTS_STORAGE_KEY,
  clearRecentDocuments,
  forgetRecentDocument,
  orderRecentDocuments,
  parseRecentDocuments,
  pruneRecentDocuments,
  readRecentDocuments,
  recordRecentDocument,
  refreshRecentDocumentsFromShell,
  sanitizeRecentEntry,
  useRecentDocuments,
  writeRecentDocuments,
  type RecentDocumentEntry,
  type RecentDocumentsStorage,
} from "./recentDocuments.js";

/** A `localStorage` stand-in: one Map, and a switch to make writes throw. */
function fakeStorage(): RecentDocumentsStorage & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

/** An entry at a known instant, so ordering claims are about the code, not about call speed. */
function entry(path: string, iso: string, title = path): RecentDocumentEntry {
  return { path, title, lastOpenedIso: iso };
}

const T1 = "2026-12-01T09:00:00.000Z";
const T2 = "2026-12-02T09:00:00.000Z";
const T3 = "2026-12-03T09:00:00.000Z";

afterEach(() => {
  setDesktopBridgeForTests(null);
});

describe("ordering", () => {
  it("puts the newest entry first", () => {
    const ordered = orderRecentDocuments([
      entry("C:/docs/old.opub", T1),
      entry("C:/docs/new.opub", T3),
      entry("C:/docs/middle.opub", T2),
    ]);
    expect(ordered.map((item) => item.path)).toEqual([
      "C:/docs/new.opub",
      "C:/docs/middle.opub",
      "C:/docs/old.opub",
    ]);
  });

  it("is stable for equal instants (insertion order survives)", () => {
    // Two files opened in the same millisecond: either order is honest, but it must not depend on
    // anything but the input.
    const ordered = orderRecentDocuments([entry("a.opub", T1), entry("b.opub", T1)]);
    expect(ordered.map((item) => item.path)).toEqual(["a.opub", "b.opub"]);
  });

  it("moves a re-opened file to the front instead of adding a second row", () => {
    const storage = fakeStorage();
    recordRecentDocument({ path: "C:/docs/a.opub", title: "A", lastOpenedIso: T1 }, storage);
    recordRecentDocument({ path: "C:/docs/b.opub", title: "B", lastOpenedIso: T2 }, storage);
    const after = recordRecentDocument(
      { path: "C:/docs/a.opub", title: "A again", lastOpenedIso: T3 },
      storage,
    );

    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({ path: "C:/docs/a.opub", title: "A again" });
    expect(after[1]?.path).toBe("C:/docs/b.opub");
  });

  it("deduplicates a path spelled with different case, keeping the newer record", () => {
    const storage = fakeStorage();
    recordRecentDocument({ path: "C:/Docs/A.opub", title: "upper", lastOpenedIso: T3 }, storage);
    const after = recordRecentDocument(
      { path: "c:/docs/a.opub", title: "lower", lastOpenedIso: T1 },
      storage,
    );
    expect(after).toHaveLength(1);
    expect(after[0]?.title).toBe("upper");
  });
});

describe("cap", () => {
  it("keeps at most RECENT_DOCUMENTS_LIMIT entries, dropping the oldest", () => {
    const storage = fakeStorage();
    for (let index = 0; index < RECENT_DOCUMENTS_LIMIT + 4; index += 1) {
      const minute = String(index).padStart(2, "0");
      recordRecentDocument(
        {
          path: `C:/docs/${index}.opub`,
          title: `Doc ${index}`,
          lastOpenedIso: `2026-12-01T09:${minute}:00.000Z`,
        },
        storage,
      );
    }
    const stored = readRecentDocuments(storage);
    expect(stored).toHaveLength(RECENT_DOCUMENTS_LIMIT);
    expect(stored[0]?.path).toBe(`C:/docs/${RECENT_DOCUMENTS_LIMIT + 3}.opub`);
    // The four oldest fell off the end.
    expect(stored.some((item) => item.path === "C:/docs/0.opub")).toBe(false);
  });

  it("caps a legacy/oversized stored array on read", () => {
    const storage = fakeStorage();
    const overflowing = Array.from({ length: 25 }, (_, index) =>
      entry(`C:/docs/${index}.opub`, `2026-12-01T09:${String(index).padStart(2, "0")}:00.000Z`),
    );
    storage.setItem(RECENT_DOCUMENTS_STORAGE_KEY, JSON.stringify(overflowing));
    expect(readRecentDocuments(storage)).toHaveLength(RECENT_DOCUMENTS_LIMIT);
  });
});

describe("storage is total", () => {
  it("reads an empty list from anything that is not the stored array", () => {
    for (const raw of [null, "", "   ", "{", "42", "{}", '"a string"', "[null]"]) {
      expect(parseRecentDocuments(raw)).toEqual([]);
    }
  });

  it("skips a malformed entry but keeps its readable neighbours", () => {
    const storage = fakeStorage();
    storage.setItem(
      RECENT_DOCUMENTS_STORAGE_KEY,
      JSON.stringify([
        entry("C:/docs/good.opub", T2),
        { path: "  ", title: "blank path", lastOpenedIso: T1 },
        { path: "C:/docs/no-date.opub", title: "broken" },
        entry("C:/docs/also-good.opub", T1),
      ]),
    );
    expect(readRecentDocuments(storage).map((item) => item.path)).toEqual([
      "C:/docs/good.opub",
      "C:/docs/also-good.opub",
    ]);
  });

  it("falls back to the file name when a stored title is missing", () => {
    expect(sanitizeRecentEntry({ path: "/docs/Q3.opub", lastOpenedIso: T1 })).toEqual({
      path: "/docs/Q3.opub",
      title: "Q3.opub",
      lastOpenedIso: T1,
    });
  });

  it("survives a storage that throws", () => {
    const hostile: RecentDocumentsStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(readRecentDocuments(hostile)).toEqual([]);
    expect(() =>
      recordRecentDocument({ path: "/docs/a.opub", title: "A", lastOpenedIso: T1 }, hostile),
    ).not.toThrow();
  });

  it("forgets one path case-insensitively and clears the rest", () => {
    const storage = fakeStorage();
    writeRecentDocuments([entry("C:/docs/a.opub", T2), entry("C:/docs/b.opub", T1)], storage);
    expect(forgetRecentDocument("c:/DOCS/A.opub", storage).map((item) => item.path)).toEqual([
      "C:/docs/b.opub",
    ]);
    expect(clearRecentDocuments(storage)).toEqual([]);
    expect(readRecentDocuments(storage)).toEqual([]);
  });

  it("prunes entries whose probe says no, or throws", async () => {
    const storage = fakeStorage();
    writeRecentDocuments(
      [entry("C:/docs/a.opub", T3), entry("C:/docs/missing.opub", T2), entry("C:/docs/c.opub", T1)],
      storage,
    );
    const kept = await pruneRecentDocuments((item) => {
      if (item.path.endsWith("missing.opub")) throw new Error("ENOENT");
      return item.path.endsWith("a.opub");
    }, storage);
    expect(kept.map((item) => item.path)).toEqual(["C:/docs/a.opub"]);
    expect(readRecentDocuments(storage)).toHaveLength(1);
  });
});

describe("the shell is the authority", () => {
  /** A bridge that satisfies `desktopBridge()` and answers the recent protocol. */
  function shellBridge(listed: string[] | null): OpubDesktopBridge {
    return {
      isDesktop: true,
      open: async () => null,
      saveAs: async () => null,
      readDocument: async () => new Uint8Array(),
      writeDocument: async () => undefined,
      listRecent: async () => listed,
      openRecent: async (path: string) => path,
      forgetRecent: async () => undefined,
      clearRecent: async () => undefined,
    };
  }

  /**
   * `refreshRecentDocumentsFromShell` deliberately reads the *default* storage, so the browser's
   * `localStorage` is faked for the duration of these cases rather than passed in.
   */
  let storage: ReturnType<typeof fakeStorage>;

  beforeEach(() => {
    storage = fakeStorage();
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    useRecentDocuments.setState({ entries: [] });
  });

  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
    useRecentDocuments.setState({ entries: [] });
  });

  it("drops a stored path the shell no longer reports", async () => {
    writeRecentDocuments([entry("C:/docs/gone.opub", T3), entry("C:/docs/kept.opub", T2)], storage);
    setDesktopBridgeForTests(shellBridge(["C:/docs/kept.opub"]));

    const refreshed = await refreshRecentDocumentsFromShell();

    expect(refreshed.map((item) => item.path)).toEqual(["C:/docs/kept.opub"]);
    expect(refreshed[0]?.lastOpenedIso).toBe(T2);
    expect(refreshed[0]?.title).toBe("C:/docs/kept.opub");
    expect(readRecentDocuments(storage).map((item) => item.path)).toEqual(["C:/docs/kept.opub"]);
  });

  it("dates a path it has never seen now, so it sorts to the top", async () => {
    writeRecentDocuments([entry("C:/docs/kept.opub", T1)], storage);
    setDesktopBridgeForTests(shellBridge(["C:/docs/new.opub", "C:/docs/kept.opub"]));

    const refreshed = await refreshRecentDocumentsFromShell();

    expect(refreshed.map((item) => item.path)).toEqual(["C:/docs/new.opub", "C:/docs/kept.opub"]);
    expect(Number.isNaN(Date.parse(refreshed[0]?.lastOpenedIso ?? ""))).toBe(false);
  });

  it("leaves the list alone in a browser, or when the shell answers nothing useful", async () => {
    const known = [entry("C:/docs/kept.opub", T1)];
    writeRecentDocuments(known, storage);
    useRecentDocuments.setState({ entries: known });

    expect((await refreshRecentDocumentsFromShell()).map((item) => item.path)).toEqual([
      "C:/docs/kept.opub",
    ]);

    setDesktopBridgeForTests(shellBridge(null));
    expect((await refreshRecentDocumentsFromShell()).map((item) => item.path)).toEqual([
      "C:/docs/kept.opub",
    ]);
  });
});
