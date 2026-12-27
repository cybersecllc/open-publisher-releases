import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Desktop M6 hardening (#146).
 *
 * The shell is the only place in the product where a webview can name a filesystem path, so
 * the trust boundary, the capability grant and the config that ships with the binary are
 * release-blocking claims, not documentation. Rust and the MSI cannot be built on a Linux
 * host (see `apps/desktop/README.md#operator-notes`); what *can* be pinned here from source is
 * that the deny-by-default code is the code that exists — an unauthorized path is not merely
 * undocumented but unreachable — and that the ship-time config carries the tightened values.
 *
 * Every assertion names the file and the rule it protects, so a regression fails on the line
 * that caused it rather than on "the desktop is broken".
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = path.join(root, "apps", "desktop");
const tauriDir = path.join(desktopDir, "src-tauri");

async function readText(...parts: string[]): Promise<string> {
  return readFile(path.join(...parts), "utf8");
}

/**
 * `lib.rs` with every full-line `//` comment removed.
 *
 * The shell's comments name the constructs they *replaced* — "`std::env::args()` panics…",
 * "this used to be `window.eval(…)`" — so an absence check against the raw file would fail on
 * its own explanation. Only the code may be the subject of a "must not contain" assertion.
 */
function codeOnly(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
}

/**
 * The `Connect-Src` tokens a single CSP directive lists.
 *
 * Splitting on `;` and then on whitespace keeps the comparison token-wise: a policy that says
 * `blob:` has to be compared with one that says `blob:`, not with a substring of a longer list.
 */
function cspSources(csp: string, directive: string): string[] {
  for (const entry of csp.split(";")) {
    const [name = "", ...sources] = entry.trim().split(/\s+/);
    if (name.toLowerCase() === directive.toLowerCase()) return sources;
  }
  return [];
}

/**
 * The `<meta http-equiv="Content-Security-Policy">` policy shipped by the web bundle.
 *
 * This is the policy the desktop build inherits through Vite; `tauri.conf.json`'s CSP is an HTTP
 * header on top of it, so anything the shell drops from `connect-src` is dropped for the app.
 */
async function webMetaCsp(): Promise<string> {
  const html = await readText(root, "apps", "web", "index.html");
  for (const match of html.matchAll(/<meta[^>]*>/g)) {
    const tag = match[0];
    if (!/http-equiv="Content-Security-Policy"/.test(tag)) continue;
    const content = /content="([^"]*)"/.exec(tag);
    const policy = content?.[1];
    if (policy !== undefined) return policy;
  }
  throw new Error("apps/web/index.html has no Content-Security-Policy meta tag");
}

describe("capabilities grant least privilege (#146)", () => {
  it("drops the blanket core:default and dialog:default grants", async () => {
    const capabilities = JSON.parse(await readText(tauriDir, "capabilities", "default.json")) as {
      permissions?: string[];
    };
    const permissions = capabilities.permissions ?? [];

    // `core:default` is every core permission Tauri ships, `dialog:default` every dialog
    // command. Dialogs are opened from Rust (`pick_document` and friends), so the webview
    // never needs the dialog plugin at all; what it needs is the event API the bridge listens on.
    expect(permissions, "core:default grants the whole core surface").not.toContain("core:default");
    expect(permissions, "dialogs are invoked from Rust, not the webview").not.toContain(
      "dialog:default",
    );
    for (const permission of permissions) {
      expect(permission, "dialog commands must not be granted to the webview").not.toMatch(
        /^dialog:/,
      );
    }
  });

  it("grants exactly the event and window permissions the bridge uses", async () => {
    const capabilities = JSON.parse(await readText(tauriDir, "capabilities", "default.json")) as {
      permissions?: string[];
    };
    const permissions = capabilities.permissions ?? [];

    expect(permissions).toContain("core:event:allow-listen");
    expect(permissions).toContain("core:event:allow-unlisten");
    expect(permissions.length, "the grant must stay a short allowlist").toBeLessThanOrEqual(4);

    // Anything outside the two namespaces the app actually touches is a broader grant than the
    // code needs (fs, shell, http, process…).
    for (const permission of permissions) {
      expect(permission, `${permission} is outside the core event/window namespaces`).toMatch(
        /^core:(event|window):allow-[a-z-]+$/,
      );
    }
  });
});

describe("tauri.conf.json ships a tightened security posture (#146)", () => {
  it("locks down the CSP directives the app can do without", async () => {
    const conf = JSON.parse(await readText(tauriDir, "tauri.conf.json")) as {
      app?: { security?: { csp?: string } };
    };
    const csp = conf.app?.security?.csp ?? "";

    for (const directive of [
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
    ]) {
      expect(csp, `the CSP must contain ${directive}`).toContain(directive);
    }
    // The asset protocol is never enabled in `app.security`; advertising it in img-src widens the
    // policy for no reason.
    expect(csp, "asset: is not used by the app and must not be allowed").not.toContain("asset:");
    expect(csp, "http://asset.localhost is the asset protocol's origin").not.toContain(
      "asset.localhost",
    );
  });

  it("carries every connect-src the web policy needs, so a blob: undo survives the desktop build", async () => {
    // The shell's CSP is an HTTP header and replaces nothing in the web bundle: the desktop build
    // loads the same `index.html`, so a source the web policy allows but the shell's does not is
    // simply blocked once the app is packaged. That is exactly how `blob:` went missing: the web
    // policy admits it for the asset side-car (undo/redo of an inserted image re-fetches the bytes
    // through its Blob URL) while the shell's connect-src listed only `'self'` and the two IPC
    // origins, so undo of an inserted image failed only in the desktop build (#503).
    const conf = JSON.parse(await readText(tauriDir, "tauri.conf.json")) as {
      app?: { security?: { csp?: string } };
    };
    const shellCsp = conf.app?.security?.csp ?? "";
    const webCsp = await webMetaCsp();

    const shellSources = cspSources(shellCsp, "connect-src");
    const webSources = cspSources(webCsp, "connect-src");
    expect(webSources.length, "index.html must declare connect-src").toBeGreaterThan(0);

    // Superset, not equality: the shell adds the IPC origins the webview needs and must keep them.
    for (const source of webSources) {
      expect(
        shellSources,
        `tauri.conf.json connect-src is missing ${source} from index.html`,
      ).toContain(source);
    }
    expect(shellSources, "the IPC bridge origin must stay reachable").toContain("ipc:");
    expect(shellSources, "the IPC bridge origin must stay reachable").toContain(
      "http://ipc.localhost",
    );
    // Named separately because it is the source this regression is about.
    expect(shellSources, "blob: is what undo/redo of an inserted image fetches").toContain("blob:");
    expect(webSources, "index.html is the policy the shell has to be a superset of").toContain(
      "blob:",
    );
  });

  it("leaves drag-and-drop off until tauri://drag-drop is wired", async () => {
    const conf = JSON.parse(await readText(tauriDir, "tauri.conf.json")) as {
      app?: { windows?: { dragDropEnabled?: boolean }[] };
    };
    const window = conf.app?.windows?.[0];
    expect(window?.dragDropEnabled, "dragDropEnabled stays off until a drop handler exists").toBe(
      false,
    );
  });

  it("releases under a real version, not 0.0.0", async () => {
    const conf = JSON.parse(await readText(tauriDir, "tauri.conf.json")) as { version?: string };
    const cargo = await readText(tauriDir, "Cargo.toml");

    expect(conf.version, "an MSI upgrade needs a version a Windows installer will order").toMatch(
      /^\d+\.\d+\.\d+$/,
    );
    expect(conf.version, "0.0.0 collides with every pre-release build").not.toBe("0.0.0");
    // The crate version and the shipped bundle version must not drift apart.
    expect(cargo).toContain(`version = "${conf.version}"`);
  });
});

describe("read_document / write_document are scoped to authorized paths (#146)", () => {
  it("keeps an authorized-path set populated only by the shell's own sources", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");

    expect(lib, "the session allowlist must be Rust managed state").toMatch(
      /struct AuthorizedPaths/,
    );
    expect(lib, "the allowlist must be registered with the app").toMatch(
      /manage\([^)]*AuthorizedPaths/,
    );
    // Every path the shell can hand the web layer has exactly one origin: a dialog, argv, an
    // association event, or a forwarded second instance. Each must grant before the web layer
    // can read or write it.
    for (const command of [
      "pick_document",
      "pick_save_path",
      "pick_pdf_save_path",
      "pick_image_save_path",
      // #463: a native ZIP save dialog for mail-merge and print-package exports.
      "pick_zip_save_path",
      // #463: the portable `.opub-template` open and save dialogs.
      "pick_template_open",
      "pick_template_save_path",
    ]) {
      expect(lib, `${command} must grant the path it returns`).toMatch(
        new RegExp(`fn ${command}[\\s\\S]{0,900}?grant`),
      );
    }
    // argv: `setup` grants the argument the user launched with.
    expect(lib, "the argv document must be granted at startup").toMatch(
      /initial_for_grant[\s\S]{0,400}?grant/,
    );
    // The association event and the second-instance callback share `accept_document`, which
    // grants before it delivers.
    expect(lib, "accept_document must grant before delivering").toMatch(
      /fn accept_document[\s\S]{0,500}?grant/,
    );
    expect(lib, "a second instance must accept the document it was launched with").toMatch(
      /single_instance::init[\s\S]{0,600}?accept_document/,
    );
    expect(lib, "RunEvent::Opened must accept the association path").toMatch(
      /RunEvent::Opened[\s\S]{0,600}?accept_document/,
    );
  });

  it("rejects an unauthorized path and a disallowed extension before touching the disk", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");

    // One chokepoint: `authorize` refuses a disallowed extension, then an ungranted path, and
    // both commands route through it before any `std::fs` call. Since #503 it also *returns* the
    // canonical path it compared, so the bytes move through the path that was checked rather than
    // through the caller's spelling of it.
    expect(lib, "the allowlist lookup must be the grant lookup").toMatch(
      /fn authorize\([\s\S]{0,2000}?canonical_grant\(path\)/,
    );
    expect(lib, "authorize must return the verified path, not the caller's").toMatch(
      /fn authorize\([\s\S]{0,2400}?Ok\(canonical\)/,
    );
    expect(lib, "the extension rule must run before the allowlist lookup").toMatch(
      /extension_allowed\(path, allowed\)[\s\S]{0,400}?canonical_grant\(path\)/,
    );
    expect(lib, "read_document must authorize before it reads").toMatch(
      /fn read_document\([\s\S]{0,300}?authorize_read\(/,
    );
    expect(lib, "read_document must read the path authorize returned").toMatch(
      /fn read_document\([\s\S]{0,600}?read_capped\(&target\)/,
    );
    expect(lib, "write_document must authorize before it writes").toMatch(
      /fn write_document\([\s\S]{0,300}?authorize_write\(/,
    );
    expect(lib, "write_document must write the path authorize returned").toMatch(
      /fn write_document\([\s\S]{0,900}?write_atomically\(&target/,
    );
    // `.opub` for read; `.opub`, `.opub-template`, `.pdf`, `.zip` and the raster exports
    // `.png`/`.jpg`/`.jpeg` for write — the association, the template the web layer serializes,
    // the export, the archive and the images the editor rasterises. The template is *not* in
    // READ_EXTENSIONS: it is read through `read_template` against its own grant list (#463).
    expect(lib).toMatch(/READ_EXTENSIONS: &\[&str\] = &\[\s*"opub",?\s*\]/);
    expect(lib).toMatch(
      /WRITE_EXTENSIONS: &\[&str\] = &\[\s*"opub",\s*"opub-template",\s*"pdf",\s*"zip",\s*"png",\s*"jpg",\s*"jpeg",?\s*\]/,
    );
  });

  it("caps the bytes it moves and never trusts the JSON number array", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");

    expect(lib, "a read/write cap must exist").toMatch(
      /MAX_DOCUMENT_BYTES: u64 = \d+ \* 1024 \* 1024/,
    );
    // `Read::take(MAX + 1)` is what turns a lying or growing file into a bounded read.
    expect(lib).toMatch(/\.take\(/);
    expect(lib, "the read answer crosses as a raw IPC body").toMatch(
      /read_document[\s\S]{0,400}tauri::ipc::Response/,
    );
    expect(lib, "the write takes a raw IPC request").toMatch(
      /write_document[\s\S]{0,400}tauri::ipc::Request/,
    );
    expect(lib, "a non-regular file must be rejected").toMatch(/is_file\(\)/);
  });

  it("writes through a sibling temp file and replaces atomically", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");

    expect(lib, "the bytes must be flushed to the platter before the rename").toMatch(
      /sync_all\(\)/,
    );
    expect(lib, "the replace must be a rename over the target").toMatch(/std::fs::rename\(/);
    expect(lib, "the temp file must live beside the target, not in the system temp dir").toMatch(
      /tmp|temp/,
    );
  });

  it("parses argv as OS strings, so a non-UTF-8 argument cannot panic at startup", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");

    expect(lib).toMatch(/std::env::args_os\(\)/);
    // The doc comments explain why `args()` would panic, so only the code is checked here.
    expect(codeOnly(lib), "std::env::args() panics on a non-UTF-8 argument").not.toMatch(
      /std::env::args\(\)/,
    );
    // Paths are kept as PATHs until they cross the IPC boundary; a lossy conversion first would
    // authorize one path and open another.
    expect(lib).toMatch(/fn document_path_os/);
  });

  it("prints through the webview, not by evaluating script in the page", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");
    const code = codeOnly(lib);

    expect(code, "window.print() is native in Tauri v2").toMatch(
      /fn print_window[\s\S]{0,300}?\.print\(\)/,
    );
    expect(code, "eval-ing window.print() is the thing being replaced").not.toContain(
      'eval("window.print()")',
    );
  });
});

describe("single instance and cold-start delivery (#146)", () => {
  it("registers the single-instance plugin before the rest of the builder", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");
    const cargo = await readText(tauriDir, "Cargo.toml");

    expect(cargo, "the plugin must be a dependency").toMatch(/tauri-plugin-single-instance/);
    expect(lib).toMatch(/tauri_plugin_single_instance::init/);
    // A second instance must forward its document and exit, not race the first one's autosave.
    expect(lib).toMatch(/single_instance::init[\s\S]{0,600}?accept_document/);
    // Registered before the dialog plugin: a second launch has to reach the running instance
    // before anything else in the builder can claim the process.
    const single = lib.indexOf("tauri_plugin_single_instance::init");
    expect(single).toBeGreaterThan(-1);
    expect(single).toBeLessThan(lib.indexOf("tauri_plugin_dialog::init"));
  });

  it("never emits a cold-start path the front end has not asked for yet", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");

    expect(lib, "the front end must announce readiness").toMatch(/frontend_ready/);
    expect(lib).toMatch(/AtomicBool/);
    // deliver() is only allowed to emit once the page is listening; before that the path waits
    // in the pending slot for take_pending_document.
    expect(lib).toMatch(/fn deliver[\s\S]{0,700}is_ready|is_ready[\s\S]{0,300}fn deliver/);
  });
});

describe("the window cannot leave the app origin and each dialog grants one extension (#230)", () => {
  it("grants each save dialog only the extension it asked for", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");

    // Two scoped constants instead of `WRITE_EXTENSIONS`: the Save dialog asked for a document,
    // the PDF dialog for an export, so neither answer may grant the other's extension.
    expect(lib).toMatch(/SAVE_DOCUMENT_EXTENSIONS: &\[&str\] = &\[DOCUMENT_EXTENSION\]/);
    expect(lib).toMatch(/SAVE_PDF_EXTENSIONS: &\[&str\] = &\[PDF_EXTENSION\]/);
    expect(lib, "the Save dialog must not grant the export extensions").toMatch(
      /fn pick_save_path[\s\S]{0,1200}?grant_choice\(&app, chosen, SAVE_DOCUMENT_EXTENSIONS\)/,
    );
    expect(lib, "the PDF dialog must not grant .opub or .zip").toMatch(
      /fn pick_pdf_save_path[\s\S]{0,1200}?grant_choice\(&app, chosen, SAVE_PDF_EXTENSIONS\)/,
    );
    // The image dialog grants the format's own extension list, which is also its filter — a
    // PNG save never authorizes a JPEG path, and neither grants a document or export extension.
    expect(lib, "the image dialog must grant only the format it asked for").toMatch(
      /fn pick_image_save_path[\s\S]{0,1500}?grant_choice\(&app, chosen, image\.extensions\)/,
    );
    expect(lib).toMatch(
      /PNG_FORMAT: ImageFormat = ImageFormat \{[^}]*extensions: &\["png"\][^}]*\}/,
    );
    expect(lib).toMatch(
      /JPEG_FORMAT: ImageFormat = ImageFormat \{[^}]*extensions: &\["jpg", "jpeg"\][^}]*\}/,
    );
    // #463: the template dialogs are their own pair, and the template reader is authorized
    // against READ_TEMPLATE_EXTENSIONS — never READ_EXTENSIONS, which is the list that decides
    // what a `.opub` open (and the recent menu and a launch argument) may open.
    expect(lib).toMatch(/SAVE_TEMPLATE_EXTENSIONS: &\[&str\] = &\[TEMPLATE_EXTENSION\]/);
    expect(lib).toMatch(/READ_TEMPLATE_EXTENSIONS: &\[&str\] = &\[TEMPLATE_EXTENSION\]/);
    expect(lib, "the template open dialog must grant only its own list").toMatch(
      /fn pick_template_open[\s\S]{0,900}?grant_choice\(&app, chosen, READ_TEMPLATE_EXTENSIONS\)/,
    );
    expect(lib, "the template save dialog must grant only its own list").toMatch(
      /fn pick_template_save_path[\s\S]{0,1200}?grant_choice\(&app, chosen, SAVE_TEMPLATE_EXTENSIONS\)/,
    );
    // The reader: authorized against the template list, and reading the path `authorize`
    // returned through the same capped reader `read_document` uses.
    expect(lib, "read_template must authorize against the template list").toMatch(
      /fn read_template\([\s\S]{0,300}?authorize_template_read\(/,
    );
    expect(lib, "authorize_template_read must pass READ_TEMPLATE_EXTENSIONS").toMatch(
      /fn authorize_template_read[\s\S]{0,400}?READ_TEMPLATE_EXTENSIONS/,
    );
    expect(lib, "read_template must reuse read_capped").toMatch(
      /fn read_template\([\s\S]{0,600}?read_capped\(&target\)/,
    );
  });

  it("attaches the navigation guard to every window it builds", async () => {
    const lib = await readText(tauriDir, "src", "lib.rs");

    expect(lib, "a navigation allowlist must exist").toMatch(
      /fn navigation_allowed\(url: &Url\) -> bool/,
    );
    expect(lib).toMatch(/on_navigation\(navigation_allowed\)/);
    expect(lib, "window.open must be answered with Deny").toMatch(
      /on_new_window\(\|_, _\| NewWindowResponse::Deny\)/,
    );
    // Marking the config's windows `create: false` without building them leaves the app with no
    // window at all: the handler is only attached if `create_windows` actually runs.
    expect(lib, "the configured windows must be built by create_windows").toMatch(
      /create_windows\(app\)\?/,
    );
    // Every launch path goes through the same existing-file predicate before it is granted.
    expect(lib, "accept_document must refuse a non-file through launch_document").toMatch(
      /fn accept_document[\s\S]{0,400}?launch_document\(&path\)/,
    );
  });

  it("does not leave the Tauri IPC global reachable to script that runs after the bridge", async () => {
    const conf = JSON.parse(await readText(tauriDir, "tauri.conf.json")) as {
      app?: { withGlobalTauri?: boolean };
    };
    const bridge = await readText(desktopDir, "frontend", "bridge.js");

    // `withGlobalTauri` is how the bridge gets the plugin API at all; it is not the thing being
    // tightened. What must be tightened is what the page keeps afterwards.
    expect(
      conf.app?.withGlobalTauri,
      "the bridge needs the bundle to bootstrap; it must not be switched off silently",
    ).toBe(true);

    // One capture into the closure, then the global is replaced: a later script finds neither
    // `core.invoke` nor the event API on `window.__TAURI__`.
    expect(bridge, "the bridge must capture the global exactly once").toMatch(
      /const shell = window\.__TAURI__;/,
    );
    expect(bridge, "the narrowed global must be published").toMatch(
      /Object\.defineProperty\(window, "__TAURI__", \{[\s\S]{0,200}?writable: false[\s\S]{0,120}?configurable: false/,
    );
    expect(bridge, "narrowing must run at module load, not only on a successful boot").toMatch(
      /\nnarrowGlobalTauri\(\);/,
    );
    expect(bridge, "only `window` may survive on the page-visible global").toMatch(
      /return Object\.freeze\(\{ window: windowApi \}\)/,
    );
    // The comments above name the global they replaced, so only the code may be searched for a
    // surviving read of the full API.
    const bridgeCode = bridge.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(bridgeCode, "the page code must not read invoke off the narrowed global").not.toMatch(
      /window\.__TAURI__\.(core|event)/,
    );
  });
});

describe("check-msi-association.ps1 scopes its pass criteria (#146)", () => {
  it("only accepts a hit from an association table", async () => {
    const script = await readText(desktopDir, "scripts", "check-msi-association.ps1");

    // The previous scan matched `.opub` anywhere in any table, so a stray string in Feature or
    // CustomAction could satisfy it. A row only counts when its table wires associations.
    expect(script, "the table must be classified as an association table").toMatch(
      /\$isAssociationTable = \$AssociationTables\.Contains\(\$name\)/,
    );
    expect(script, "only an association-table row may satisfy the check").toMatch(
      /if \(\$isAssociationTable\) \{[\s\S]{0,80}?\$hits\.Add/,
    );
    // A match anywhere else is recorded as a diagnostic and cannot pass the check.
    expect(script, "a non-association hit must stay a diagnostic").toMatch(
      /elseif \(\$nearMisses\.Count -lt 15\) \{/,
    );
    // Table names come from `_Tables`; interpolating one into a query unvalidated is an
    // injection into the MSI SQL parser.
    expect(script, "a table identifier must be validated before it is queried").toMatch(
      /\$TableIdentifierPattern = '\^\[A-Za-z_\]/,
    );
    expect(script, "the classification must use that pattern").toMatch(
      /\$name -notmatch \$TableIdentifierPattern/,
    );
  });

  it("asserts the upgrade code against tauri.conf.json instead of printing it", async () => {
    const script = await readText(desktopDir, "scripts", "check-msi-association.ps1");
    expect(script).toMatch(/tauri\.conf\.json/);
    expect(script, "a printed upgrade code proves nothing").toMatch(
      /UpgradeCode[\s\S]{0,600}throw|throw[\s\S]{0,600}UpgradeCode/,
    );
    // The MSI stores `{B423...}` and the config declares `b423...`, so comparing the raw
    // strings failed a correct package on Windows CI (#153). Both sides are parsed as GUIDs.
    expect(script, "the comparison must parse both sides as GUIDs").toMatch(
      /\[guid\]::TryParse\(\$text, \[ref\]\$parsed\)/,
    );
    expect(script, "the comparison must use the normalized values").toMatch(
      /\$actualGuid -ne \$expectedGuid/,
    );
  });

  it("releases the COM objects it opened", async () => {
    const script = await readText(desktopDir, "scripts", "check-msi-association.ps1");
    expect(script).toMatch(
      /finally\s*\{[\s\S]{0,800}ReleaseComObject|ReleaseComObject[\s\S]{0,800}finally/,
    );
  });
});

describe("desktop build scripts (#146)", () => {
  /** The build scripts are plain node ESM with no types; loaded by URL so tsc does not look. */
  async function loadScript<T>(name: string): Promise<T> {
    const url = pathToFileURL(path.join(desktopDir, "scripts", name)).href;
    return (await import(url)) as T;
  }

  it("injects the bridge tag once, before the last </body>", async () => {
    const { injectBridge } = await loadScript<{
      injectBridge: (html: string, tag: string) => string;
    }>("inject-bridge.mjs");
    const tag = '<script type="module" src="/bridge.js"></script>';

    const once = injectBridge("<html><body><div/></body></html>", tag);
    expect(once).toBe(`<html><body><div/>\n    ${tag}\n  </body></html>`);
    expect(injectBridge(once, tag), "a second mirror must not append a second tag").toBe(once);

    // A `</body>` inside a script string or a comment is not the document's closing tag.
    const tricky = "<html><body><script>var s = '</body>'</script></body></html>";
    const injected = injectBridge(tricky, tag);
    expect(injected.indexOf(tag)).toBeGreaterThan(injected.indexOf("var s"));
    expect(injected).toMatch(/<\/body><\/html>$/);

    expect(() => injectBridge("<html></html>", tag)).toThrow(/<\/body>/);
  });

  it("orders WiX toolset directories by version, not by name", async () => {
    const { pickNewestWixTools } = await loadScript<{
      pickNewestWixTools: (dirs: string[]) => string | undefined;
    }>("build-msi.mjs");
    // Lexicographic order puts 3.9.0 after 3.14.0; semver does not.
    expect(
      pickNewestWixTools(["/c/WixTools-3.9.0", "/c/WixTools-3.14.0", "/c/WixTools-3.10.0"]),
    ).toBe("/c/WixTools-3.14.0");
    expect(pickNewestWixTools([])).toBeUndefined();
    expect(pickNewestWixTools(["/c/not-a-toolset"])).toBeUndefined();
  });

  it("names the MSI with the architecture the bundler actually built", async () => {
    const { msiTargetName } = await loadScript<{
      msiTargetName: (
        bundle: { productName: string; version: string; language: string },
        archDir: string,
      ) => string;
    }>("build-msi.mjs");
    const bundle = { productName: "open-publisher", version: "0.1.0", language: "en-US" };

    expect(msiTargetName(bundle, "x64")).toBe("open-publisher_0.1.0_x64_en-US.msi");
    expect(msiTargetName(bundle, "arm64")).toBe("open-publisher_0.1.0_arm64_en-US.msi");
    // Unknown directory names must not silently become x64.
    expect(() => msiTargetName(bundle, "mystery")).toThrow(/architecture/i);
  });
});
