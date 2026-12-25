/**
 * GUARD (issue #39): a missing native canvas must be a named failure, not a quiet skip.
 *
 * `rasterisePdf` needs `@napi-rs/canvas`, which is an optional peer dependency because it ships a
 * prebuilt native binary. This test simulates the one thing that cannot be simulated on a developer
 * machine that has the binary installed — the import failing — and asserts the caller sees
 * `NoCanvasError` whose message names the package. Without this, "canvas missing" would be
 * indistinguishable from "no raster tests ran" on a machine that never had the native module.
 *
 * The mock replaces the module for this file only; every other raster test runs against the real
 * backend (see `raster.test.ts`).
 */
import { describe, expect, it, vi } from "vitest";

import { NoCanvasError, rasterisePdf } from "@opub/pdf/raster";

vi.mock("@napi-rs/canvas", () => {
  throw new Error("simulated: prebuilt native binding is not installed");
});

describe("rasterisePdf — missing native canvas", () => {
  it("throws NoCanvasError naming @napi-rs/canvas before touching the PDF", async () => {
    // Bytes are never parsed: the backend check runs first, which is the point — a missing canvas
    // must not be reported as a corrupt PDF.
    const error = await rasterisePdf(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
      dpi: 72,
      format: "png",
    }).then(
      () => undefined,
      (reason: unknown) => reason as Error,
    );

    expect(error).toBeInstanceOf(NoCanvasError);
    const canvasError = error as NoCanvasError;
    expect(canvasError.name).toBe("NoCanvasError");
    expect(canvasError.code).toBe("canvas-unavailable");
    // The message must name the package, so the failure tells a reader what to install.
    expect(canvasError.message).toContain("@napi-rs/canvas");
    expect(canvasError.message).toContain("is not importable");
  });
});
