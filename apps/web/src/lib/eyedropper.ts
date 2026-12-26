/**
 * Colour Eyedropper (#484).
 *
 * Chromium (and WebView2) expose `window.EyeDropper`, which samples the *composited screen* — i.e.
 * exactly the pixels the user is looking at. That is the property the editor needs: the sampled
 * colour comes from the rendered page (SVG, images, opacity, shadows and all), never from
 * re-resolving the document model and never by re-running layout. Where the API is missing
 * (Firefox, Safari) there is no screen sampler, so the caller hides the control rather than
 * offering a picker that cannot pick — `isEyeDropperSupported()` is that answer.
 *
 * The module keeps the DOM behind a small structural interface so the cancellation and
 * normalisation rules are unit-testable in Node.
 */

/** What the native API answers: a `#rgb`/`#rrggbb` (possibly upper-case) string. */
export interface EyeDropperResult {
  readonly sRGBHex: string;
}

/** The slice of the native `EyeDropper` this module needs. */
export interface EyeDropperLike {
  open(options?: { readonly signal?: AbortSignal }): Promise<EyeDropperResult>;
}

export interface EyeDropperConstructor {
  new (): EyeDropperLike;
}

/** The one colour format the document model accepts (`ColorSchema`): opaque `#rrggbb`. */
const HEX_COLOUR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * Normalizes whatever the platform returned to the document's `#rrggbb`, or `null` when the value
 * is not an opaque hex colour. Three-digit shorthand is expanded and case is lower-cased, so two
 * equal colours compare equal — the same rule `normalizeHexColor` applies to typed input.
 */
export function normalizePickedColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = HEX_COLOUR.exec(value.trim());
  if (match === null) return null;
  const digits = match[1]!.toLowerCase();
  const full =
    digits.length === 3
      ? digits
          .split("")
          .map((digit) => `${digit}${digit}`)
          .join("")
      : digits;
  return `#${full}`;
}

/** The platform's `EyeDropper` constructor, or `null` where the API does not exist. */
export function eyeDropperConstructor(
  scope: { readonly EyeDropper?: unknown } = globalThis as { readonly EyeDropper?: unknown },
): EyeDropperConstructor | null {
  const candidate = scope.EyeDropper;
  return typeof candidate === "function" ? (candidate as EyeDropperConstructor) : null;
}

/** True when this browser can sample the screen. The control is rendered only in that case. */
export function isEyeDropperSupported(
  scope: { readonly EyeDropper?: unknown } = globalThis as { readonly EyeDropper?: unknown },
): boolean {
  return eyeDropperConstructor(scope) !== null;
}

/**
 * Opens the OS colour picker and answers the sampled colour as `#rrggbb`.
 *
 * `null` means "no colour was chosen" in every case that is not an error: the user pressed Escape
 * (the API rejects with `AbortError`), the API is unavailable, or the platform returned something
 * that is not an opaque hex colour. Any other failure is rethrown so the caller can show it rather
 * than silently treating a broken picker as a cancelled one.
 */
export async function pickColorFromScreen(
  scope: { readonly EyeDropper?: unknown } = globalThis as { readonly EyeDropper?: unknown },
): Promise<string | null> {
  const Constructor = eyeDropperConstructor(scope);
  if (Constructor === null) return null;
  try {
    const result = await new Constructor().open();
    return normalizePickedColor(result.sRGBHex);
  } catch (error) {
    if (isAbortError(error)) return null;
    throw error;
  }
}

/** A cancellation from the native picker: the user pressed Escape or the request was aborted. */
function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}
