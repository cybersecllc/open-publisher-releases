import {
  BUNDLED_FONTS,
  createFetchFontLoader,
  loadFontRegistry,
  type FontFaceRef,
  type FontRegistry,
  type TextMeasurement,
} from "@opub/templates";
import { useSyncExternalStore } from "react";

/**
 * The bundled font registry, loaded once per page load and shared by every consumer.
 *
 * Both the status bar (which reports the probe measurement the E2E gate compares to the Node golden
 * values) and the canvas (which needs the same registry the layout engine measured with) read this
 * one store, so sixteen page canvases and the footer never trigger a second font load. The load is
 * started at app start by `main.tsx` via {@link loadFontsOnce} and is idempotent, which also means
 * React StrictMode's double effect run cannot register the same faces twice.
 */

/**
 * Probe used by the E2E gate to prove browser measurements match the Node golden values.
 * `tests/e2e/smoke.spec.ts` reads the JSON on `[data-testid="font-probe"]`, so the probe text, face
 * and size must keep matching `packages/templates/test/fixtures/advance-widths.json`.
 */
export const PROBE_TEXT = "The quick brown fox jumps over the lazy dog";
export const PROBE_FACE: FontFaceRef = { family: "Inter", weight: 400, style: "normal" };
export const PROBE_SIZE_PT = 12;

/** One face's measurement of {@link PROBE_TEXT}, keyed the way the golden fixture is. */
export interface FaceProbe {
  readonly advanceWidth: number;
  readonly glyphCount: number;
}

/** Every bundled face's probe measurement, keyed `family|weight|style`. */
export type FaceProbeMap = Readonly<Record<string, FaceProbe>>;

/** The golden-fixture key (`packages/templates/test/fixtures/advance-widths.json`) for a face. */
export function faceProbeKey(face: FontFaceRef): string {
  return `${face.family}|${face.weight}|${face.style}`;
}

/**
 * Measures {@link PROBE_TEXT} with every bundled face.
 *
 * The status bar publishes this map so the smoke E2E gate can compare all 28 faces against the Node
 * golden values, not just Inter Regular: if a browser parsed different bytes, or measured with a
 * different face than the file names, this is where it shows up.
 */
export function measureAllFaces(registry: FontRegistry): FaceProbeMap {
  return Object.fromEntries(
    BUNDLED_FONTS.map((face) => {
      const measurement = registry.measure(face, PROBE_TEXT, PROBE_SIZE_PT);
      return [
        faceProbeKey(face),
        { advanceWidth: measurement.advanceWidth, glyphCount: measurement.glyphCount },
      ] as const;
    }),
  );
}

/** What the status bar renders: the probe measurements, without the registry itself. */
export type FontState =
  | { status: "loading" }
  | { status: "ready"; faces: number; probe: TextMeasurement; probes: FaceProbeMap }
  | { status: "error"; message: string };

/** What the canvas needs: the same state plus the loaded registry. */
export type FontRegistryState =
  | { status: "loading" }
  | {
      status: "ready";
      registry: FontRegistry;
      faces: number;
      probe: TextMeasurement;
      probes: FaceProbeMap;
    }
  | { status: "error"; message: string };

let state: FontRegistryState = { status: "loading" };
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: FontRegistryState): void {
  state = next;
  for (const listener of [...listeners]) listener();
}

/** Loads the bundled registry once; later calls return the in-flight promise. */
export function loadFontsOnce(): Promise<void> {
  if (loading !== null) return loading;
  const loader = createFetchFontLoader(`${import.meta.env.BASE_URL}fonts`);
  loading = loadFontRegistry(BUNDLED_FONTS, loader).then(
    (registry) => {
      publish({
        status: "ready",
        registry,
        faces: registry.size,
        probe: registry.measure(PROBE_FACE, PROBE_TEXT, PROBE_SIZE_PT),
        probes: measureAllFaces(registry),
      });
    },
    (error: unknown) => {
      publish({
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    },
  );
  return loading;
}

/** The current snapshot, for tests and for imperative readers outside React. */
export function fontRegistrySnapshot(): FontRegistryState {
  return state;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  void loadFontsOnce();
  return () => {
    listeners.delete(listener);
  };
}

/** The shared, load-once font state including the registry. */
export function useFontRegistry(): FontRegistryState {
  return useSyncExternalStore(subscribe, fontRegistrySnapshot, fontRegistrySnapshot);
}

/** Back-compat view of {@link useFontRegistry}: the status bar's loading/ready/error state. */
export function useBundledFonts(): FontState {
  const registryState = useFontRegistry();
  if (registryState.status === "ready") {
    return {
      status: "ready",
      faces: registryState.faces,
      probe: registryState.probe,
      probes: registryState.probes,
    };
  }
  return registryState;
}
