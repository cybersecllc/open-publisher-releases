/**
 * The editor's print trigger (issue #38).
 *
 * Two print paths exist and this module is the only place that chooses between them, so a caller
 * never has to know whether it is running in a browser or in the Tauri window:
 *
 *   - **Desktop** — `window.opubDesktop.print()` (`apps/desktop/frontend/bridge.js`) forwards the
 *     registered Tauri command `print_window` (`apps/desktop/src-tauri/src/lib.rs`), which asks the
 *     shell's own webview to print: `window.eval("window.print()")`. It is a real IPC round-trip
 *     through `generate_handler![]`, not a CSS trick.
 *   - **Browser** — `window.print()` directly. There is no Tauri command to call and none is needed;
 *     the browser's own print dialog paginates the same document through the same stylesheet.
 *
 * Both routes end in a platform print dialog over the same DOM, and the pagination itself belongs
 * to the stylesheet (`apps/web/src/styles.css`, `@media print`): the page stack is flattened out of
 * its pan/zoom transform and each sheet is emitted at its own physical size in points, one per
 * printed page. Rust and the bridge own no layout — that is the desktop contract.
 *
 * `host` is injectable so a Node test can drive all three branches (native, browser, neither)
 * without a DOM; a browser passes nothing and `window` is discovered at call time.
 */

import { desktopBridge, type OpubDesktopBridge } from "../io/desktop.js";

/** Which path printed. Also what the tests assert on. */
export type PrintRoute = "native" | "browser";

/** The one member of `window` a print trigger needs. Structural, so a fake is trivial. */
export interface PrintHost {
  print: () => void;
}

/** Why a print request could not run: no bridge and no `window` either (Node, a worker). */
export class PrintUnavailableError extends Error {
  constructor() {
    super("No print surface: neither the desktop bridge nor window.print() is available");
    this.name = "PrintUnavailableError";
  }
}

/** A bridge with a callable `print`, or `null`. `desktopBridge()` already gates on `isDesktop`. */
function nativePrinter(bridge: OpubDesktopBridge | null): (() => Promise<void>) | null {
  if (bridge === null) return null;
  const print = bridge.print;
  if (typeof print !== "function") return null;
  return () => print.call(bridge);
}

/**
 * Prints the current document through the native shell when it is there, otherwise through the
 * browser. Resolves with the route that ran so a caller (or a test) can tell them apart.
 *
 * A bridge that exists but carries no `print` — an older bridge, or a partially stubbed one — falls
 * through to the browser path rather than failing: a print request should never dead-end because a
 * capability probe was incomplete.
 */
export async function printDocument(
  host?: PrintHost,
  bridge: OpubDesktopBridge | null = desktopBridge(),
): Promise<PrintRoute> {
  const native = nativePrinter(bridge);
  if (native !== null) {
    await native();
    return "native";
  }

  const view = host ?? (globalThis as { window?: PrintHost }).window;
  if (view === undefined || typeof view.print !== "function") throw new PrintUnavailableError();
  view.print();
  return "browser";
}
