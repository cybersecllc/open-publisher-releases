import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

import { FONT_READY_CEILING_MS, openEditor } from "./helpers";

interface GoldenFile {
  fontSizePt: number;
  corpus: string[];
  faces: Record<string, { advanceWidth: number; glyphCount: number }[]>;
}

const goldenPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../packages/templates/test/fixtures/advance-widths.json",
);
const PROBE_TEXT = "The quick brown fox jumps over the lazy dog";
const PROBE_KEY = "Inter|400|normal";

test("editor shell loads and bundled fonts measure identically in the browser", async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(String(error)));

  // Readiness through the shared helper, then the exact face count this spec is about (the helper
  // only requires the status to have settled, not how many faces it reports).
  await openEditor(page);
  await expect(page.getByTestId("font-status")).toHaveText("Fonts ready: 28 faces", {
    timeout: FONT_READY_CEILING_MS,
  });
  const probe = await page.getByTestId("font-probe").textContent();
  expect(probe).toBeTruthy();

  const golden = JSON.parse(await readFile(goldenPath, "utf8")) as GoldenFile;
  const index = golden.corpus.indexOf(PROBE_TEXT);
  expect(index).toBeGreaterThanOrEqual(0);
  const expected = golden.faces[PROBE_KEY]?.[index];
  expect(expected).toBeDefined();

  const measurement = JSON.parse(probe as string) as { advanceWidth: number; glyphCount: number };
  expect(measurement.advanceWidth).toBe(expected?.advanceWidth);
  expect(measurement.glyphCount).toBe(expected?.glyphCount);

  // Every bundled face, not just Inter Regular: Chromium parsed the same 28 binaries and measured
  // them exactly as Node did. A mismatch here means the browser and the exporter would break lines
  // in different places.
  const allProbe = await page.getByTestId("font-probes").textContent();
  expect(allProbe).toBeTruthy();
  const measurements = JSON.parse(allProbe as string) as Record<
    string,
    { advanceWidth: number; glyphCount: number }
  >;
  expect(Object.keys(measurements).sort()).toEqual(Object.keys(golden.faces).sort());
  for (const [key, faceMeasurements] of Object.entries(measurements)) {
    const goldenFace = golden.faces[key];
    expect(goldenFace, key).toBeDefined();
    const goldenProbe = goldenFace?.[index];
    expect(faceMeasurements.advanceWidth, key).toBe(goldenProbe?.advanceWidth);
    expect(faceMeasurements.glyphCount, key).toBe(goldenProbe?.glyphCount);
  }

  expect(consoleErrors).toEqual([]);
});
