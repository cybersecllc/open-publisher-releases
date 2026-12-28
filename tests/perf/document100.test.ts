/**
 * Determinism and shape contract for the 100-page perf fixture (issue #651).
 *
 * A fixture is a measurement input: if it is not the same document on every run, every budget
 * derived from it is a number about a different document. This file pins what makes it reusable —
 * the counts, the words, the PNG bytes and the `.opub` container bytes — and nothing about time, so
 * it belongs in the parallel unit lane. The timing guards live in
 * `tests/perf/document-100-performance.test.ts`, which CI runs isolated.
 */
import { describe, expect, it } from "vitest";

import { deserializeOpub, sha256Hex } from "@opub/core";

import {
  buildDocument100,
  buildOpub100,
  countFixture,
  editOneParagraph,
  FIXTURE_CHAIN_PAGES,
  FIXTURE_IMAGE_ASSETS,
  FIXTURE_IMAGE_FRAMES,
  FIXTURE_PAGE_COUNT,
  FIXTURE_PAGE_PART_PAGES,
  FIXTURE_TABLES,
  FIXTURE_TEXT_FRAMES,
  fixtureImageBytes,
} from "./document100.js";

describe("100-page perf fixture", () => {
  it("builds the shape the issue asks for", () => {
    const counts = countFixture(buildDocument100());
    expect(counts.pages).toBe(FIXTURE_PAGE_COUNT);
    // 500 page-level frames plus the 40 page-part caption frames inside groups.
    expect(counts.textFrames).toBe(FIXTURE_TEXT_FRAMES + FIXTURE_PAGE_PART_PAGES);
    expect(counts.imageFrames).toBe(FIXTURE_IMAGE_FRAMES);
    expect(counts.tables).toBe(FIXTURE_TABLES);
    expect(counts.pagePartPages).toBe(FIXTURE_PAGE_PART_PAGES);
    expect(counts.chainFrames).toBe(FIXTURE_CHAIN_PAGES);
    expect(counts.stories).toBeGreaterThan(FIXTURE_PAGE_COUNT * 5);
  });

  it("is deterministic: two builds serialize to the same JSON bytes", () => {
    const first = JSON.stringify(buildDocument100());
    const second = JSON.stringify(buildDocument100());
    expect(second).toBe(first);
    // Guard the guard: a builder that silently returned an empty document would also be stable.
    expect(first.length).toBeGreaterThan(500_000);
  });

  it("is deterministic at the container level: same .opub bytes from the same seed", () => {
    const first = buildOpub100();
    const second = buildOpub100();
    expect(second.bytes.length).toBe(first.bytes.length);
    expect(sha256Hex(second.bytes)).toBe(sha256Hex(first.bytes));
  });

  it("round-trips through .opub with the same document and every asset digest intact", () => {
    const { document, assets, bytes } = buildOpub100();
    const restored = deserializeOpub(bytes);
    expect(JSON.stringify(restored.document)).toBe(JSON.stringify(document));
    expect(Object.keys(restored.assets).sort()).toEqual(Object.keys(assets).sort());
    for (const [assetId, data] of Object.entries(assets)) {
      expect(sha256Hex(restored.assets[assetId] as Uint8Array)).toBe(
        document.assets[assetId]!.sha256,
      );
      expect(sha256Hex(data)).toBe(document.assets[assetId]!.sha256);
    }
  });

  it("embeds real, distinct PNGs", () => {
    const assets = fixtureImageBytes();
    expect(Object.keys(assets)).toHaveLength(FIXTURE_IMAGE_ASSETS);
    const digests = new Set<string>();
    for (const bytes of Object.values(assets)) {
      expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      digests.add(sha256Hex(bytes));
    }
    // Distinct assets, so the exporter's embed cache is exercised rather than a single repeated id.
    expect(digests.size).toBe(FIXTURE_IMAGE_ASSETS);
  });

  it("applies one edit without disturbing the rest of the document", () => {
    const document = buildDocument100();
    const edited = editOneParagraph(document);
    expect(edited).not.toBe(document);
    expect(JSON.stringify(edited)).not.toBe(JSON.stringify(document));
    expect(edited.pages).toHaveLength(document.pages.length);
    expect(Object.keys(edited.stories)).toHaveLength(Object.keys(document.stories).length);
    // The edit is confined to a story; page geometry is untouched.
    expect(JSON.stringify(edited.pages.map((page) => page.objects))).toBe(
      JSON.stringify(document.pages.map((page) => page.objects)),
    );
  });
});
