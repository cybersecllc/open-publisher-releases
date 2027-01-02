import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Registered commands must have a caller.
 *
 * `apps/desktop/src-tauri/src/lib.rs` binds every `#[tauri::command]` function into
 * `tauri::generate_handler![ … ]`. That list *is* the IPC surface: it ships in the installer, and a
 * command on it is reachable by any script in the webview. A registered command with no caller
 * anywhere is a shipped-but-unreachable capability — compiled, reviewed, capability-granted and
 * then never exercised, so its path handling, its errors and its dialog filters are neither tested
 * by the product nor seen by a user.
 *
 * the development repository's gate-m6 test proves a list of named commands is bound to the handler, and
 * `tests/desktop-bridge.test.ts` drives the bridge's own behaviour. Neither notices a *newly
 * registered* command that no JavaScript ever invokes — the way a command ships with no feature
 * behind it.
 *
 * For every name in the handler block, one of these must hold:
 *
 *   1. the literal name appears inside an `invoke( … )` call in `apps/desktop/frontend/bridge.js`
 *      or anywhere under `apps/web/src/`. The web layer reaches native only through the bridge
 *      (`apps/web/src/io/desktop.ts` reads `window.opubDesktop` and never calls Tauri itself), but
 *      the app is scanned too so a legitimate second entry point is not a false red; or
 *   2. the name has an entry in `NOT_CALLED_FROM_JS` below, with a one-line reason why it is driven
 *      from Rust (a menu handler, a window-event callback) rather than from JavaScript.
 *
 * A name in neither list fails the test by name. The allowlist is an explicit object in this file
 * rather than a pattern in the Rust source: adding a command with no caller is then a reviewable
 * diff line that has to state why.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The shell: where commands are defined and registered. */
const LIB_RS = "apps/desktop/src-tauri/src/lib.rs";
/** The only desktop-specific JavaScript in the product; the web layer's one IPC path. */
const BRIDGE_JS = "apps/desktop/frontend/bridge.js";
/** The editor, scanned because a command may be invoked from the app rather than the bridge. */
const WEB_SRC = "apps/web/src";

/**
 * `generate_handler![ … ]` up to the macro's closing bracket.
 *
 * `[\s\S]*?` stops at the first `]` and the block contains no other, so a command named in a later
 * `mod tests` — or in the doc comment above the builder — cannot satisfy the quote test. This is
 * the same constraint the development repository's gate-m6 test relies on.
 */
const HANDLER_BLOCK_RE = /tauri::generate_handler!\[([\s\S]*?)\]/;

/** `invoke("name"`, `invoke('name'` or an escaped template literal, with any leading whitespace. */
const INVOKE_RE = /\binvoke\(\s*["'`]([A-Za-z0-9_:-]+)["'`]/g;

/** A Tauri command name: snake_case, as Rust declares it. */
const COMMAND_NAME_RE = /^[a-z][a-z0-9_]*$/;

/**
 * Commands driven from Rust rather than from JavaScript: name -> one-line reason.
 *
 * Empty today, and that is the evidence rather than an omission: all 22 names in the handler block
 * are invoked from `apps/desktop/frontend/bridge.js`, and the shell registers no menu and no
 * command-calling window-event callback of its own — `CloseRequested` emits `opub://close-requested`,
 * which the bridge turns into `resolve_close_request`. An entry belongs here only when a Rust-side
 * caller really exists; "no caller found" is not a reason, it is a finding to report instead of a
 * map entry that would hide it.
 */
const NOT_CALLED_FROM_JS: Readonly<Record<string, string>> = {};

/**
 * The source with comments removed, so a command named in prose or inside a commented-out
 * `invoke( … )` does not count as a caller.
 *
 * Only whole-line `//` and leading-`*` lines are dropped, plus `/* … *\/` spans: stripping every
 * `//` would truncate strings that legitimately contain one (`opub://open-path`).
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .join("\n");
}

/** Reads a repo-root-relative source file as text. */
function readSource(relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

/**
 * The command names inside the handler block, in registration order.
 *
 * Throws with the file name rather than returning `[]` when the macro is not found: a regex that
 * silently matches nothing would make every assertion below vacuously true, which is the failure
 * mode this file exists to prevent.
 */
function handlerCommands(lib: string): string[] {
  const block = HANDLER_BLOCK_RE.exec(lib)?.[1];
  if (block === undefined) {
    throw new Error(`${LIB_RS} has no tauri::generate_handler![ … ] block`);
  }
  return block
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

/** Every JS/TS file under `dir`, repo-root-relative. */
async function sourceFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await sourceFiles(relative)));
      continue;
    }
    if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) found.push(relative);
  }
  return found;
}

/** Command name -> the repo-root-relative files that invoke it. */
async function webCallers(): Promise<Map<string, Set<string>>> {
  const callers = new Map<string, Set<string>>();
  for (const file of [BRIDGE_JS, ...(await sourceFiles(WEB_SRC))]) {
    const source = stripComments(await readSource(file));
    for (const match of source.matchAll(INVOKE_RE)) {
      const command = match[1] ?? "";
      const files = callers.get(command) ?? new Set<string>();
      files.add(file);
      callers.set(command, files);
    }
  }
  return callers;
}

describe("desktop command callers", () => {
  it("parses the handler block instead of matching nothing", async () => {
    const lib = await readSource(LIB_RS);
    const commands = handlerCommands(lib);

    // Non-empty is the guard against a regex that matches an empty block: every assertion below
    // is a `for` over this list, and an empty list would make all of them pass for free.
    expect(commands.length).toBeGreaterThan(0);
    // A name the parser mangled (a trailing comment, a path-qualified function) would never match
    // a caller, so the shape is asserted before the name is used as a key.
    for (const command of commands) {
      expect(command, `${LIB_RS} registers a name that is not a command: ${command}`).toMatch(
        COMMAND_NAME_RE,
      );
    }
    // Registering the same command twice is rejected by Tauri at build time; naming it here says
    // which one instead of leaving a `cargo build` error.
    expect([...new Set(commands)].length, "a command is registered twice").toBe(commands.length);
    // The count is checked against the source rather than against itself: a block with no
    // `#[tauri::command]` fn behind a name would not compile, and an annotated fn that never
    // reaches the block is the very defect this file guards (a command the page cannot reach).
    expect(
      lib.match(/#\[tauri::command\]/g)?.length ?? 0,
      `every #[tauri::command] fn in ${LIB_RS} must be registered exactly once`,
    ).toBe(commands.length);
  });

  it("every registered command has a caller, or a stated reason it does not", async () => {
    const commands = handlerCommands(await readSource(LIB_RS));
    const callers = await webCallers();

    const unreachable = commands.filter(
      (command) => !callers.has(command) && !(command in NOT_CALLED_FROM_JS),
    );
    expect(
      unreachable,
      `registered in ${LIB_RS} with no invoke( … ) call in ${BRIDGE_JS} or ${WEB_SRC}/ and no ` +
        `entry in NOT_CALLED_FROM_JS. Either wire the command to the page or give a one-line ` +
        `reason why Rust calls it; if neither is true it is a shipped-but-unreachable capability`,
    ).toEqual([]);
  });

  it("the allowlist is reasoned, one line per entry, and never stale", async () => {
    const commands = new Set(handlerCommands(await readSource(LIB_RS)));
    const callers = await webCallers();

    for (const [command, reason] of Object.entries(NOT_CALLED_FROM_JS)) {
      // A key that is not registered is a map entry guarding nothing.
      expect(
        commands.has(command),
        `NOT_CALLED_FROM_JS names an unregistered command: ${command}`,
      ).toBe(true);
      // The reason is the whole point of the entry: blank or multi-line text defeats the review.
      expect(
        reason.trim().length,
        `NOT_CALLED_FROM_JS has no reason for: ${command}`,
      ).toBeGreaterThan(0);
      expect(reason.includes("\n"), `the reason for ${command} is not one line`).toBe(false);
      // An allowlisted command the web layer *does* invoke means the entry outlived its reason:
      // the caller now proves reachability, so the exemption has to go.
      expect(
        callers.has(command),
        `${command} is allowlisted as Rust-only but ` +
          `${[...(callers.get(command) ?? [])].join(", ")} invokes it — remove the stale entry`,
      ).toBe(false);
    }
  });
});
