import { describe, expect, it } from "vitest";

import {
  eyeDropperConstructor,
  isEyeDropperSupported,
  normalizePickedColor,
  pickColorFromScreen,
} from "./eyedropper.js";

/** A stand-in for `window.EyeDropper`: `open` answers, rejects, or rejects with an AbortError. */
function fakeScope(open: () => Promise<{ sRGBHex: string }>): { EyeDropper: unknown } {
  return {
    EyeDropper: class {
      open(): Promise<{ sRGBHex: string }> {
        return open();
      }
    },
  };
}

describe("normalizePickedColor", () => {
  it("lower-cases and expands what the platform returns", () => {
    expect(normalizePickedColor("#4F46E5")).toBe("#4f46e5");
    expect(normalizePickedColor(" #ABC ")).toBe("#aabbcc");
    expect(normalizePickedColor("#f4f")).toBe("#ff44ff");
  });

  it("rejects anything that is not an opaque hex colour", () => {
    for (const value of ["", "red", "#12345", "#1234567", "rgb(1,2,3)", "#gggggg", null, 42]) {
      expect(normalizePickedColor(value)).toBeNull();
    }
  });
});

describe("eye dropper support", () => {
  it("answers null / false where the platform has no EyeDropper", () => {
    expect(eyeDropperConstructor({})).toBeNull();
    expect(isEyeDropperSupported({})).toBe(false);
    expect(isEyeDropperSupported({ EyeDropper: "nope" })).toBe(false);
  });

  it("answers the constructor where it exists", () => {
    const scope = fakeScope(async () => ({ sRGBHex: "#ffffff" }));
    expect(eyeDropperConstructor(scope)).not.toBeNull();
    expect(isEyeDropperSupported(scope)).toBe(true);
  });
});

describe("pickColorFromScreen", () => {
  it("normalizes the sampled colour", async () => {
    await expect(
      pickColorFromScreen(fakeScope(async () => ({ sRGBHex: "#4F46E5" }))),
    ).resolves.toBe("#4f46e5");
  });

  it("answers null when the API is missing instead of throwing", async () => {
    await expect(pickColorFromScreen({})).resolves.toBeNull();
  });

  it("answers null when the user cancels (AbortError)", async () => {
    const abort = Object.assign(new Error("cancelled"), { name: "AbortError" });
    await expect(
      pickColorFromScreen(fakeScope(async () => Promise.reject(abort))),
    ).resolves.toBeNull();
  });

  it("rethrows a real failure so the caller can report it", async () => {
    await expect(
      pickColorFromScreen(fakeScope(async () => Promise.reject(new Error("no screen access")))),
    ).rejects.toThrow("no screen access");
  });

  it("answers null when the platform returns a non-colour", async () => {
    await expect(
      pickColorFromScreen(fakeScope(async () => ({ sRGBHex: "red" }))),
    ).resolves.toBeNull();
  });
});
