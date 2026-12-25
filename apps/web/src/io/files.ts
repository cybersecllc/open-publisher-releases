/**
 * Browser file plumbing for `.opub` open/save: a safe file name derived from the document title,
 * reading a picked or dropped `File`, and turning serialized bytes into a download.
 *
 * The name helper and the byte reader are pure (or injectable), so Vitest covers them in Node; the
 * download path touches the DOM only inside the function, behind a `typeof document` guard, so
 * importing this module in a test never requires a browser.
 */

/** Characters no common filesystem accepts in a file name. */
const UNSAFE_FILENAME = /[<>:"/\\|?*]/g;

/** Control characters become spaces (they can arrive from paste); the whitespace pass folds them. */
function stripControlCharacters(value: string): string {
  let out = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? " " : character;
  }
  return out;
}

/**
 * `Document.title` → download file name. Runs of whitespace become one space, unsafe characters
 * become `-` (repeats collapsed), leading/trailing dots, spaces and dashes are trimmed (Windows
 * silently drops dots and spaces, which would otherwise make `report..opub` collide), and the
 * `.opub` extension is added exactly once.
 */
export function opubFileName(title: string, extension = ".opub"): string {
  const base = stripControlCharacters(title)
    .replace(/\s+/g, " ")
    .replace(UNSAFE_FILENAME, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-. ]+|[-. ]+$/g, "")
    .slice(0, 120)
    .replace(/^[-. ]+|[-. ]+$/g, "");
  const stem = base.length > 0 ? base : "Untitled";
  return stem.toLowerCase().endsWith(extension) ? stem : `${stem}${extension}`;
}

/** Reads a picked/dropped `File` into bytes; the one place `File` is touched on the open path. */
export async function readFileBytes(file: Blob): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}

export interface DownloadOptions {
  /** Injectable for tests; defaults to the page's URL/anchor APIs. */
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
  click?: (anchor: HTMLAnchorElement) => void;
}

/**
 * Offers `bytes` to the user as a download. Returns `false` when there is no DOM (Node tests,
 * SSR) instead of throwing, so callers can treat "not in a browser" as a no-op.
 */
export function downloadBytes(
  bytes: Uint8Array,
  fileName: string,
  options: DownloadOptions = {},
): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") return false;

  const blob = new Blob([bytes as BlobPart], { type: "application/zip" });
  const createObjectUrl = options.createObjectUrl ?? ((value: Blob) => URL.createObjectURL(value));
  const revokeObjectUrl = options.revokeObjectUrl ?? ((url: string) => URL.revokeObjectURL(url));
  const click = options.click ?? ((anchor: HTMLAnchorElement) => anchor.click());

  const url = createObjectUrl(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.append(anchor);
  try {
    click(anchor);
  } finally {
    anchor.remove();
    // Revoked on the next task: Safari cancels a download whose object URL dies synchronously.
    setTimeout(() => revokeObjectUrl(url), 0);
  }
  return true;
}
