/**
 * The committed `.opub` fixtures were written before `dropCapLines` existed (#265).
 *
 * They are the real proof of backward compatibility: the schema change is additive, so an archive
 * that never mentions the field must still open, must report every paragraph as *no cap* (the
 * effective default `0`), and must survive a parse → serialize round trip byte-for-byte — a key
 * that only appears when it is authored would grow on every paragraph the moment an old file is
 * opened and saved.
 *
 * `fixtures.test.ts` owns the golden digests; this file owns the claim the drop-cap feature makes
 * about files that predate it, and reads the same committed bytes rather than a synthetic object.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { deserializeOpub, serializeOpub, sha256Hex } from "@opub/core";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(here, "fixtures");

/** Every fixture the repo ships (see `fixtures/documents.ts`). */
const FIXTURE_NAMES = ["newsletter", "brochure", "mailMerge", "overflow"] as const;

/** The clock the committed archives were written with (see `fixtures.test.ts`). */
const FIXED_CLOCK = (): Date => new Date("2026-12-21T00:00:00Z");

describe("committed .opub fixtures predate dropCapLines (#265)", () => {
  it.each(FIXTURE_NAMES)("%s opens with no paragraph carrying a drop cap", async (name) => {
    const bytes = new Uint8Array(await readFile(path.join(fixturesDir, `${name}.opub`)));
    const { document } = deserializeOpub(bytes);

    const paragraphs = Object.values(document.stories).flatMap((story) => story.paragraphs);
    expect(paragraphs.length).toBeGreaterThan(0);
    for (const paragraph of paragraphs) {
      // Absent, not 0: the default is applied by the resolver, so the field never appears in a
      // file that did not author it.
      expect(paragraph.dropCapLines).toBeUndefined();
      expect(Object.keys(paragraph)).not.toContain("dropCapLines");
    }

    // Named paragraph styles can carry the same field; an old file must not grow it there either.
    for (const style of Object.values(document.styles.paragraph)) {
      expect(Object.keys(style)).not.toContain("dropCapLines");
    }

    // The raw document JSON must not mention the key at all — the strongest form of "default 0".
    expect(JSON.stringify(document)).not.toContain("dropCapLines");
  });

  it.each(FIXTURE_NAMES)(
    "%s round-trips byte-identically without growing the key",
    async (name) => {
      const bytes = new Uint8Array(await readFile(path.join(fixturesDir, `${name}.opub`)));
      const { document, assets } = deserializeOpub(bytes);

      const written = serializeOpub({ document, assets, now: FIXED_CLOCK });
      expect(sha256Hex(written)).toBe(sha256Hex(bytes));
      expect(JSON.stringify(deserializeOpub(written).document)).toBe(JSON.stringify(document));
    },
  );
});
