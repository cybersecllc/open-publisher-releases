import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertValidDocument,
  deserializeOpub,
  parseDocument,
  serializeOpub,
  sha256Hex,
  validateDocument,
} from "@opub/core";
import { FIXTURES, type FixtureName } from "./fixtures/documents.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, "fixtures");

const names = Object.keys(FIXTURES) as FixtureName[];

/**
 * sha256 of `serializeOpub` output for each fixture with the fabrication below and the fixed clock
 * (issue #53 Part A). The archive is deterministic by contract, so these are the bytes a build on
 * any OS must produce — a Windows run that differs here has a real cross-platform bug, not a
 * fixture drift. Regenerate with `UPDATE_GOLDEN=1` and update this table in the same commit.
 */
const EXPECTED_SERIALIZED_SHA256: Record<FixtureName, string> = {
  newsletter: "0bddfe062df5eb8911a21884eef9a767fd73bc8fa34cc306c7a3b2381321547c",
  brochure: "791fb46d5b482ca6f8b5d579397972f11b77f524d9a4a201b4f8a32785b24e62",
  mailMerge: "1d3e101f083362a8549536c1d9e852a60b2c0976717f872ab0638c42a0ac88f7",
  overflow: "99d4e42516dfaf084010c2fbf9b3effbd1f33df66c589af773867d15e4063d50",
};

describe("golden fixtures", () => {
  it.each(names)(
    "%s parses, satisfies every invariant and round-trips through .opub",
    async (name) => {
      const parsed = parseDocument(FIXTURES[name]);

      // Parsing applies defaults; validation is the relationship layer on top.
      expect(validateDocument(parsed)).toEqual([]);
      expect(() => assertValidDocument(parsed)).not.toThrow();

      // Fixtures declare assets; the test fabricates deterministic bytes and recomputes the digests so
      // the archive is real and the writer's sha256 verification is exercised, not bypassed.
      const assetIds = Object.keys(parsed.assets);
      const assetBytes = (id: string) => new TextEncoder().encode(`fixture-asset:${id}`);
      const assets = Object.fromEntries(assetIds.map((id) => [id, assetBytes(id)]));
      const document = {
        ...parsed,
        assets: Object.fromEntries(
          Object.entries(parsed.assets).map(([id, entry]) => [
            id,
            { ...entry, sha256: sha256Hex(assetBytes(id)) },
          ]),
        ),
      };

      const bytes = serializeOpub({
        document,
        assets,
        now: () => new Date("2026-12-21T00:00:00Z"),
      });
      const back = deserializeOpub(bytes);
      expect(back.document).toEqual(document);

      // Byte determinism across platforms: the same input and clock must hash to the committed
      // digest on every OS, so a Windows run proves byte-identical output, not just parses.
      // `UPDATE_GOLDEN=1` rewrites the artifact and prints the digest to put in the map above; the
      // assertion therefore has to come after the rewrite, or a regenerated golden can never land.
      if (process.env.UPDATE_GOLDEN === "1") {
        await mkdir(outDir, { recursive: true });
        await writeFile(path.join(outDir, `${name}.opub`), bytes);
        // eslint-disable-next-line no-console
        console.log(`UPDATE_GOLDEN ${name}: ${sha256Hex(bytes)}`);
        return;
      }
      expect(sha256Hex(bytes)).toBe(EXPECTED_SERIALIZED_SHA256[name]);

      {
        // The committed artifact must still be readable and identical in structure.
        const committed = new Uint8Array(await readFile(path.join(outDir, `${name}.opub`)));
        expect(deserializeOpub(committed).document).toEqual(document);
        // ...and byte-identical to what this build serializes.
        expect(sha256Hex(committed)).toBe(EXPECTED_SERIALIZED_SHA256[name]);
      }
    },
  );

  it("encodes the structural features each fixture exists to exercise", () => {
    const newsletter = parseDocument(FIXTURES.newsletter);
    expect(newsletter.pageSetup.facingPages).toBe(true);
    expect(newsletter.pages).toHaveLength(4);
    const firstPage = newsletter.pages[0]!;
    const secondPage = newsletter.pages[1]!;
    const head = firstPage.objects.find((object) => object.id === "tf-1");
    const tail = secondPage.objects.find((object) => object.id === "tf-2");
    expect(head?.type === "text" && head.nextFrameId).toBe("tf-2");
    expect(tail?.type === "text" && tail.prevFrameId).toBe("tf-1");
    expect(newsletter.masterPages["mp-default"]?.objects).toHaveLength(1);

    const brochure = parseDocument(FIXTURES.brochure);
    expect(brochure.pageSetup.bleedPt).toBe(9);
    expect(brochure.pages[0]?.guides).toHaveLength(2);

    const merge = parseDocument(FIXTURES.mailMerge);
    expect(merge.mailMerge?.rows).toHaveLength(3);
    expect(merge.mailMerge?.activePreviewRowIndex).toBe(1);

    const overflow = parseDocument(FIXTURES.overflow);
    const frame = overflow.pages[0]?.objects[0];
    expect(frame?.height).toBe(60);
    expect(overflow.stories["s-long"]?.paragraphs).toHaveLength(24);
  });
});
