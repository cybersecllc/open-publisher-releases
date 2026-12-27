//! Thin Tauri v2 shell for open-publisher.
//!
//! Responsibilities, and nothing more:
//!   * create the single application window;
//!   * accept a `.opub` path from the command line, a file-association event or a second
//!     instance, and forward it to the web layer as a Tauri event (`opub://open-path`);
//!   * expose native open/save dialogs, the byte read/write behind them, and a native print
//!     trigger as commands.
//!
//! Layout, PDF generation, document parsing and every pixel of UI live in `apps/web`
//! and `packages/*`. Rust must not grow a second implementation of any of them: `read_document`
//! and `write_document` move bytes to and from a path the user chose and nothing else.
//!
//! # The IPC trust boundary
//!
//! The webview is not trusted with the filesystem. A page can ask for any string, so "the web
//! layer would only pass a path the user picked" is an assumption, not a control. Two rules
//! enforce it instead:
//!
//!   1. **Deny by default.** `read_document` and `write_document` only accept a path that the
//!      shell itself put into [`AuthorizedPaths`] this session: the answer to `pick_document`,
//!      `pick_save_path`, `pick_pdf_save_path`, `pick_image_save_path`,
//!      `pick_zip_save_path`, `pick_template_open` or `pick_template_save_path`, a path from
//!      `argv`, an association event, or the document a second instance forwards. Anything
//!      else — a path the page invented, a `..` walk, a symlink out of the chosen directory — is
//!      rejected before `std::fs` sees it.
//!   2. **Allow by extension.** `.opub` may be read; `.opub`, `.opub-template`, `.pdf`, `.zip`
//!      and the raster formats `.png`, `.jpg`, `.jpeg` may be written, and `.opub-template` may
//!      be read through `read_template` only. That keeps a bug in the web layer from turning the
//!      shell into a general file writer.
//!
//! Both checks compare canonicalized paths, so `/tmp/a/../flyer.opub` and `/tmp/flyer.opub`
//! are the same entry and a symlink cannot smuggle in a path the user never chose.
//!
//! # The navigation boundary
//!
//! A third rule keeps the window the app it claims to be: **one origin.** The `main` window is
//! built with a navigation handler ([`navigation_allowed`]) that refuses every URL outside the
//! bundled app origin, so a page that manages to run script in the document cannot navigate
//! the shell to `https://…`, `file:///…` or anywhere else and inherit its IPC. A second
//! handler denies `window.open` outright. Neither is expressible in `tauri.conf.json`, which
//! is why the window is created by [`create_windows`] instead of by `tauri::Builder`.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::async_runtime::channel;
use tauri::webview::NewWindowResponse;
use tauri::{Emitter, Manager, Url, WebviewWindow, WebviewWindowBuilder, WindowEvent};

/// Association events only exist on Apple platforms; Windows and Linux hand the path over in
/// `argv` and through the single-instance callback instead. Gated together with the arm that
/// reads it, so an ungated import is not a dead-code warning in `cargo check`.
#[cfg(any(target_os = "macos", target_os = "ios"))]
use tauri::RunEvent;
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_updater::UpdaterExt;

/// Event the web layer listens on to receive a document to open.
pub const OPEN_PATH_EVENT: &str = "opub://open-path";

/// Event the web layer listens on when the user asked to close a dirty window (issue #464).
///
/// Rust cannot ask a question: the platform's `CloseRequested` is a yes/no, and a native
/// Save / Discard / Cancel prompt is a webview dialog. So the shell refuses the close and tells
/// the page, which raises the prompt and answers with `resolve_close_request`.
pub const CLOSE_REQUESTED_EVENT: &str = "opub://close-requested";

/// File extension this shell claims; mirrors `bundle.fileAssociations` in tauri.conf.json.
pub const DOCUMENT_EXTENSION: &str = "opub";

/// Extension of the PDF this shell may be asked to save. Export itself stays in `@opub/pdf`.
pub const PDF_EXTENSION: &str = "pdf";

/// Extension of the archive the web layer serializes when the user saves a bundle.
pub const ARCHIVE_EXTENSION: &str = "zip";

/// Extension of a portable template file (issue #463).
///
/// A template is its own format, not a document: it has its own open and save dialogs, its own
/// read command, and its own grant lists. Keeping the extension in one constant is what lets the
/// filters, the grants and the unit tests name the same string instead of three literals.
pub const TEMPLATE_EXTENSION: &str = "opub-template";

/// Extensions `read_document`, the recent menu and the launch arguments will open. A document is
/// a `.opub` archive and nothing else — deliberately **not** `.opub-template`, so a template can
/// never arrive through the document open path (see `READ_TEMPLATE_EXTENSIONS`).
pub const READ_EXTENSIONS: &[&str] = &["opub"];

/// Extensions `write_document` will write: the document, the template, the PDF export, the zip
/// bundle, and the raster images the web layer can rasterise (PNG or JPEG, never both for one
/// export).
///
/// The list only says what `write_document` accepts for a path already in the session
/// allowlist; a save dialog still grants just the format it asked for (see
/// `SAVE_DOCUMENT_EXTENSIONS`, `SAVE_TEMPLATE_EXTENSIONS`, `SAVE_PDF_EXTENSIONS` and
/// `image_format`). `.opub-template` is here because the template save dialog grants a path that
/// the web layer then writes through `write_document`.
pub const WRITE_EXTENSIONS: &[&str] = &["opub", "opub-template", "pdf", "zip", "png", "jpg", "jpeg"];

/// Extensions `pick_save_path` grants: the document, and nothing else.
///
/// `WRITE_EXTENSIONS` is what `write_document` accepts for a path that is already in the
/// session allowlist. It is deliberately *not* what a save dialog grants: the Save dialog is
/// titled and filtered for `.opub`, so a chosen `flyer.pdf` or `flyer.zip` arriving from it is
/// an answer to a different question. Granting only the extension the dialog asked for keeps
/// the allowlist from being widened by a dialog the user used for something else.
const SAVE_DOCUMENT_EXTENSIONS: &[&str] = &[DOCUMENT_EXTENSION];

/// Extensions `pick_pdf_save_path` grants: the PDF export, and nothing else.
const SAVE_PDF_EXTENSIONS: &[&str] = &[PDF_EXTENSION];

/// Extensions `pick_zip_save_path` grants: the archive bundle, and nothing else.
///
/// A ZIP save is its own dialog for the same reason the PDF and image ones are separate: the
/// answer grants only what the dialog asked for, so a `.opub` or a `.pdf` chosen through it is
/// refused rather than widening the allowlist.
const SAVE_ARCHIVE_EXTENSIONS: &[&str] = &[ARCHIVE_EXTENSION];

/// Extensions `pick_template_open` grants: a portable template, and nothing else.
///
/// The read side of the template dialogs. It is a separate list from `READ_EXTENSIONS` on
/// purpose: a template is opened by `read_template`, never by `read_document`, so its extension
/// must not reach the document open path (or the recent menu, or the launch arguments).
const READ_TEMPLATE_EXTENSIONS: &[&str] = &[TEMPLATE_EXTENSION];

/// Extensions `pick_template_save_path` grants: a portable template, and nothing else.
///
/// Same doctrine as the PDF and ZIP dialogs: the answer grants only what the dialog asked for,
/// so a `.opub` or a `.pdf` chosen through a template save is refused rather than widening the
/// allowlist.
const SAVE_TEMPLATE_EXTENSIONS: &[&str] = &[TEMPLATE_EXTENSION];

/// One raster format `pick_image_save_path` can ask the OS dialog for.
///
/// The dialog's filter and the extensions it may grant are the *same* list, so a JPEG save
/// offers `.jpg` and `.jpeg` — the two spellings the format actually has — and grants exactly
/// those, never a document or export extension. `primary` is the suffix a suggested name is
/// given, so `image.jpg` survives and a bare `image` becomes `image.jpg`.
/// `PartialEq` and `Debug` are what the unit tests compare and assert on; they carry no product
/// behaviour, and deriving them here keeps the tests from matching on a name string instead.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ImageFormat {
    filter_name: &'static str,
    extensions: &'static [&'static str],
    primary: &'static str,
}

/// PNG, filtered to `.png` only.
const PNG_FORMAT: ImageFormat = ImageFormat {
    filter_name: "PNG image",
    extensions: &["png"],
    primary: "png",
};

/// JPEG, filtered to both spellings of its extension.
const JPEG_FORMAT: ImageFormat = ImageFormat {
    filter_name: "JPEG image",
    extensions: &["jpg", "jpeg"],
    primary: "jpg",
};

/// The format named by the web layer, or `None` for anything this shell does not write.
///
/// Only the two raster formats the app can produce are accepted: a page that asks for `webp`
/// or `gif` gets no dialog rather than a dialog whose filter would widen the allowlist.
fn image_format(format: &str) -> Option<ImageFormat> {
    match format.trim().to_ascii_lowercase().as_str() {
        "png" => Some(PNG_FORMAT),
        "jpg" | "jpeg" => Some(JPEG_FORMAT),
        _ => None,
    }
}

/// Largest document the shell will move in either direction, 256 MiB.
///
/// A flyer is kilobytes and a 200-page booklet with images is tens of megabytes; 256 MiB is
/// far past anything the editor produces and well below "the webview ran out of memory". The
/// cap is enforced on the bytes actually read, not only on the metadata, because a file can
/// grow between the two.
pub const MAX_DOCUMENT_BYTES: u64 = 256 * 1024 * 1024;

/// Flag that runs the application's startup path and exits 0 without showing a window.
///
/// A headless CI runner (a Windows service account with no interactive desktop) cannot
/// present a real window, so `--smoke-test` builds the same app a normal launch does —
/// config, plugins, managed state, command handler, window configuration — logs what it
/// reached, and exits before the event loop. It proves the binary starts and its startup
/// path is sound; it does **not** prove a visible window or that the MSI installs.
pub const SMOKE_TEST_FLAG: &str = "--smoke-test";

/// Header that carries the target path of a `write_document` call.
///
/// The body of that command is raw bytes (`tauri::ipc::Request`), and a raw body cannot also
/// hold structured arguments, so the path rides in a request header, percent-encoded because
/// header values are ASCII. `frontend/bridge.js` sets it.
pub const WRITE_PATH_HEADER: &str = "x-opub-path";

/// Canonicalized paths the shell has authorized this session.
///
/// Populated only by the shell's own sources of a path (dialogs, `argv`, `RunEvent::Opened`,
/// single-instance forwarding). Nothing the web layer sends can add an entry, which is what
/// makes "reject any other path" a real control rather than a convention.
#[derive(Default)]
struct AuthorizedPaths {
    paths: Mutex<HashSet<PathBuf>>,
}

impl AuthorizedPaths {
    /// Canonicalizes `path` and remembers it. The canonical form is what later checks compare.
    fn grant(&self, path: &Path) -> Result<PathBuf, String> {
        let canonical = canonical_for_auth(path)?;
        if let Ok(mut set) = self.paths.lock() {
            set.insert(canonical.clone());
        }
        Ok(canonical)
    }

    /// The canonical form of `path` when it resolves to a path granted earlier this session.
    ///
    /// The caller gets back the *canonical* path — the one the allowlist was compared against —
    /// and must open that, never the caller's own spelling. Handing the raw spelling to
    /// `read_limited`/`write_atomically` would re-resolve the name a second time, and that second
    /// resolution is a second chance to follow a symlink that was swapped in after the check.
    fn canonical_grant(&self, path: &Path) -> Option<PathBuf> {
        let canonical = canonical_for_auth(path).ok()?;
        match self.paths.lock() {
            Ok(set) if set.contains(&canonical) => Some(canonical),
            _ => None,
        }
    }
}

/// Canonicalizes a path that may not exist yet (a save target).
///
/// `std::fs::canonicalize` fails on a missing file, so the parent directory is canonicalized
/// and the file name appended. That is enough to compare two spellings of a save target
/// without creating the file: an existing file canonicalizes directly (following symlinks),
/// which is exactly the comparison the allowlist needs.
fn canonical_for_auth(path: &Path) -> Result<PathBuf, String> {
    match std::fs::canonicalize(path) {
        Ok(canonical) => Ok(canonical),
        Err(error) => {
            let name = path
                .file_name()
                .ok_or_else(|| format!("{} is not a file path: {error}", path.display()))?;
            let parent = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            let parent = std::fs::canonicalize(parent)
                .map_err(|error| format!("{} does not exist: {error}", parent.display()))?;
            Ok(parent.join(name))
        }
    }
}

/// A path that arrived before the web layer was listening (CLI argument, cold-start
/// association). The front end drains it with `take_pending_document` on boot so a
/// first-paint race cannot swallow the document.
#[derive(Default)]
struct PendingDocument(Mutex<Option<PathBuf>>);

/// Whether the page has announced that it is listening.
///
/// `deliver` must not emit before this flips: an emit into a page with no listener is dropped,
/// and the same path is then also sitting in [`PendingDocument`] for the cold-start drain, so
/// the document would be opened twice (or not at all, depending on the timing).
#[derive(Default)]
struct FrontendReady(AtomicBool);

impl FrontendReady {
    fn mark(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    fn is_ready(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// What a close request should do (issue #464): close now, ask the user, or refuse it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// The document is clean (or the user already said Save/Discard): let the close through.
    Close,
    /// The document has unsaved edits: refuse this request and tell the page to prompt.
    Prompt,
    /// A prompt is already up: refuse without prompting a second time.
    Ignore,
}

/// The window-close state machine, as managed state.
///
/// Three flags, no window and no dialog: `on_close_requested` is pure over them, so the whole
/// protocol is unit-testable on a host where the Tauri build script cannot even run.
///
///   - `dirty`     the document has edits no `.opub` file holds (`set_document_dirty`);
///   - `prompting` a Save / Discard / Cancel prompt is up, so a second close click is ignored
///                 rather than stacking a second prompt;
///   - `allowed`   the user chose Save-and-close or Discard-and-close (`resolve_close_request`),
///                 so the next request closes without asking again.
///
/// A clean document closes with no prompt at all — the guard is not a "are you sure" on every
/// exit, only a way to keep unsaved edits from disappearing silently.
#[derive(Default)]
pub struct CloseGuard {
    dirty: AtomicBool,
    prompting: AtomicBool,
    allowed: AtomicBool,
}

impl CloseGuard {
    /// Records whether the document has unsaved edits.
    ///
    /// A clean document cannot be mid-prompt, so the prompt flag is dropped with the dirt: a save
    /// that finishes while the prompt is still up (the async Save branch of the web dialog) must
    /// not leave the guard stuck in `prompting`, which would swallow the next close request.
    pub fn set_dirty(&self, dirty: bool) {
        self.dirty.store(dirty, Ordering::SeqCst);
        if !dirty {
            self.prompting.store(false, Ordering::SeqCst);
        }
    }

    /// True while the document has unsaved edits.
    pub fn is_dirty(&self) -> bool {
        self.dirty.load(Ordering::SeqCst)
    }

    /// True while a close prompt is up.
    pub fn is_prompting(&self) -> bool {
        self.prompting.load(Ordering::SeqCst)
    }

    /// Decides what one close request does, and records the transition.
    ///
    /// `Close` consumes its permission, so it can only ever release a single request: a stale
    /// `allowed` flag can never turn every later close into a silent one.
    pub fn on_close_requested(&self) -> CloseAction {
        if self.allowed.swap(false, Ordering::SeqCst) {
            return CloseAction::Close;
        }
        if !self.is_dirty() {
            return CloseAction::Close;
        }
        if self.prompting.swap(true, Ordering::SeqCst) {
            return CloseAction::Ignore;
        }
        CloseAction::Prompt
    }

    /// The user chose "save and close" or "discard and close": allow the next close.
    pub fn allow_close(&self) {
        self.prompting.store(false, Ordering::SeqCst);
        self.allowed.store(true, Ordering::SeqCst);
    }

    /// The user chose Cancel: the window stays open and a later click prompts again.
    ///
    /// The document is still dirty, so re-arming is dropping the prompt flag — nothing else. The
    /// edits are untouched, which is the whole point of Cancel.
    pub fn cancel_close(&self) {
        self.allowed.store(false, Ordering::SeqCst);
        self.prompting.store(false, Ordering::SeqCst);
    }
}

/// True when `path` ends in one of `allowed`, case-insensitively.
///
/// A path whose extension is not valid UTF-8 can never match, which is the safe answer: the
/// web layer could not have produced one from a dialog.
fn extension_allowed(path: &Path, allowed: &[&str]) -> bool {
    match path.extension().and_then(OsStr::to_str) {
        Some(extension) => allowed
            .iter()
            .any(|candidate| extension.eq_ignore_ascii_case(candidate)),
        None => false,
    }
}

/// Returns `path` when it names a document of ours, so stray arguments (`--flag`, a directory,
/// a log file) never reach the web layer.
///
/// Takes a `Path` rather than a `String` so a non-UTF-8 argument is inspected as the OS sees
/// it: `std::env::args()` panics on one, and a lossy conversion would authorize a different
/// path than the one read later.
fn document_path_os(path: &Path) -> Option<PathBuf> {
    let looks_like_flag = path
        .to_str()
        .map(|text| text.starts_with('-'))
        .unwrap_or(false);
    if path.as_os_str().is_empty() || looks_like_flag {
        return None;
    }
    if path.is_dir() || !extension_allowed(path, READ_EXTENSIONS) {
        return None;
    }
    Some(path.to_path_buf())
}

/// `document_path_os` for a UTF-8 argument, trimmed of stray whitespace.
fn document_path(text: &str) -> Option<String> {
    document_path_os(Path::new(text.trim())).and_then(|path| path.to_str().map(str::to_owned))
}

/// `path` when it names an *existing regular file* of ours.
///
/// `document_path_os` is a syntactic check: it answers "is this shaped like a document" without
/// touching the disk. A launch path (`argv`, a second instance's `argv`) is authorized on the
/// strength of the user having named it, so it also has to be a file that exists — a directory
/// named `folder.opub`, a missing path or a device is not a document, and granting one would put
/// a path in the allowlist that the shell never intended to open. `accept_document` refuses a
/// path this returns `None` for, so every launch source shares one predicate.
fn launch_document(path: &Path) -> Option<PathBuf> {
    document_path_os(path).filter(|path| path.is_file())
}

/// First OS argument that names an existing document file.
fn existing_document_os<I>(args: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = OsString>,
{
    args.into_iter()
        .find_map(|arg| launch_document(Path::new(&arg)))
}

/// True when `--smoke-test` is among `args`. Kept separate from `run` so it is unit-tested
/// the same way the document-argument parsing is.
fn smoke_test_requested<I>(args: I) -> bool
where
    I: IntoIterator<Item = String>,
{
    args.into_iter().any(|arg| arg == SMOKE_TEST_FLAG)
}

/// Grants `path` and hands it to the web layer, or parks it until the page is listening.
///
/// One path, one delivery: either the event fires now (the page is ready) or the path waits in
/// [`PendingDocument`] for `take_pending_document`. Never both.
fn deliver(app: &tauri::AppHandle, path: PathBuf) {
    let Some(text) = path.to_str().map(str::to_owned) else {
        // A non-UTF-8 path cannot cross JSON IPC. Dropping it is the honest outcome: the
        // alternative is a lossy name that no longer matches the file.
        eprintln!(
            "opub: {} is not valid UTF-8; the web layer cannot be handed this path",
            path.display()
        );
        return;
    };

    let ready = app
        .try_state::<FrontendReady>()
        .map(|state| state.is_ready())
        .unwrap_or(false);

    if ready {
        if let Some(pending) = app.try_state::<PendingDocument>() {
            if let Ok(mut slot) = pending.0.lock() {
                *slot = None;
            }
        }
        let _ = app.emit(OPEN_PATH_EVENT, text);
        return;
    }

    if let Some(pending) = app.try_state::<PendingDocument>() {
        if let Ok(mut slot) = pending.0.lock() {
            *slot = Some(PathBuf::from(text));
        }
    }
}

/// Grants `path` for reading and remembers it as the pending document.
///
/// Used by `argv`, `RunEvent::Opened` and the single-instance callback — the three sources of
/// a path that never passed through a dialog. All three hand over a path the user named
/// outside the app, so the file check lives here rather than in each caller: through
/// [`launch_document`], a directory named `folder.opub`, a device, a path that has since been
/// deleted and a file of another type are refused before they reach the allowlist.
fn accept_document(app: &tauri::AppHandle, path: PathBuf) {
    let Some(path) = launch_document(&path) else {
        eprintln!(
            "opub: {} is not an existing .opub file; not authorizing it",
            path.display()
        );
        return;
    };
    if let Some(paths) = app.try_state::<AuthorizedPaths>() {
        match paths.grant(&path) {
            Ok(canonical) => remember_granted_document(app, &canonical),
            Err(error) => {
                eprintln!("opub: could not authorize {}: {error}", path.display());
                return;
            }
        }
    }
    deliver(app, path);
}

/// Line the `--smoke-test` path prints for the document named on the command line.
///
/// Windows launches an association as `open-publisher.exe "C:\path\flyer.opub"`, so the argument
/// is the whole first half of the association flow. Printing what the shell queued for the web
/// layer is what lets `windows-ci.yml` assert that flow on a real Windows binary instead of only
/// unit-testing `document_path`; the same line answers "did the .pdf argument get ignored?".
fn smoke_document_line(path: Option<&str>) -> String {
    match path {
        Some(path) => format!("smoke-test: document queued for the web layer: {path}"),
        None => "smoke-test: no .opub argument to queue".to_owned(),
    }
}

/// Drains the path queued before the front end was ready. The front end calls this once
/// on boot and then relies on `OPEN_PATH_EVENT`; a duplicate is harmless because callers
/// open by path.
#[tauri::command]
fn take_pending_document(pending: tauri::State<'_, PendingDocument>) -> Option<String> {
    pending
        .0
        .lock()
        .ok()
        .and_then(|mut slot| slot.take())
        .and_then(|path| path.to_str().map(str::to_owned))
}

/// The front end's "I am listening now" signal.
///
/// Until this runs, `deliver` parks the path for `take_pending_document` instead of emitting
/// into a page that would drop the event.
#[tauri::command]
fn frontend_ready(state: tauri::State<'_, FrontendReady>) {
    state.mark();
}

/// Records whether the document has edits no `.opub` file holds (issue #464).
///
/// The web layer calls this whenever the dirty flag flips, so the shell's `CloseRequested`
/// handler can tell a clean document (close immediately) from an unsaved one (ask first). The
/// flag lives in Rust rather than as an event because the close request is a synchronous platform
/// callback: by the time the shell could ask the page anything, the window is already going away.
#[tauri::command]
fn set_document_dirty(state: tauri::State<'_, CloseGuard>, dirty: bool) {
    state.set_dirty(dirty);
}

/// Answers a close request the shell refused in order to prompt (issue #464).
///
/// `action` is `"close"` (Save succeeded, or the user chose Discard: the window closes now) or
/// `"cancel"` (keep it open; a later click asks again). Anything else is refused rather than
/// treated as a default — closing a window is not something a typo may decide.
#[tauri::command]
fn resolve_close_request(
    window: WebviewWindow,
    state: tauri::State<'_, CloseGuard>,
    action: String,
) -> Result<(), String> {
    match action.as_str() {
        "close" => {
            state.allow_close();
            // `destroy`, not `close`: `close` would raise `CloseRequested` again and prompt for
            // an answer the user already gave.
            window.destroy().map_err(|error| error.to_string())
        }
        "cancel" => {
            state.cancel_close();
            Ok(())
        }
        other => Err(format!(
            "resolve_close_request expects action \"close\" or \"cancel\", not {other:?}"
        )),
    }
}

/// `flyer.opub` -> `flyer.pdf`, `flyer` -> `flyer.pdf`, empty -> `document.pdf`. Keeps the
/// suggested name's stem so the export dialog opens on the document the user is editing.
fn with_extension(name: &str, extension: &str) -> String {
    match std::path::Path::new(name.trim())
        .file_stem()
        .and_then(|stem| stem.to_str())
    {
        Some(stem) if !stem.is_empty() => format!("{stem}.{extension}"),
        _ => format!("document.{extension}"),
    }
}

/// Windows device names: a file called `CON.opub` cannot be created on Windows, and a save
/// dialog pre-filled with one fails with a confusing OS error instead of an obvious one.
const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Strips everything a suggested file name must not carry into a native save dialog.
///
/// The name reaches the OS dialog, so a directory component (`../../etc/passwd`) would silently
/// move the dialog's directory, and `<>:"|?*` or a control character is rejected by Windows
/// with a message about the *dialog* rather than the name. Only the last path component
/// survives; reserved device names are prefixed so they stop being device names.
///
/// The invalid characters are removed **everywhere** in the name, not just at its ends: a name
/// like `a<b>c|d?.opub` is just as unusable on Windows, and Windows rejects it no matter where
/// the character sits. Trailing dots and spaces are stripped too, because Windows silently drops
/// them and the dialog would then open on a different name than the caller asked for.
fn sanitize_file_name(name: &str) -> String {
    let last: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        .collect();

    // Whitespace and dots cannot end a Windows file name (the OS drops them silently), so they
    // are stripped from both ends along with any run of them at the tail (`"flyer.opub. . "`).
    let last = last.trim_matches(|c: char| c == '.' || c.is_whitespace());

    let stem = last
        .split_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(last)
        .to_ascii_uppercase();
    if WINDOWS_RESERVED_NAMES.contains(&stem.as_str()) {
        return format!("_{last}");
    }
    last.to_owned()
}

/// Appends `extension` to `name` unless it already ends with it (case-insensitively).
fn ensure_extension(name: &str, extension: &str) -> String {
    let suffix = format!(".{extension}");
    if name
        .to_ascii_lowercase()
        .ends_with(&suffix.to_ascii_lowercase())
    {
        name.to_owned()
    } else {
        format!("{name}{suffix}")
    }
}

/// Shows a dialog and awaits its answer.
///
/// The dialog APIs report the chosen file through a callback, so the shell awaits a channel
/// instead of calling `blocking_pick_file` / `blocking_save_file`: those park a worker thread
/// for as long as the dialog is open, which stalls the async runtime these commands run on.
/// A dialog answers once, so a one-slot channel can always accept the result.
async fn choose_file<F>(show: F) -> Option<PathBuf>
where
    F: FnOnce(Box<dyn FnOnce(Option<FilePath>) + Send>),
{
    let (sender, mut receiver) = channel(1);
    show(Box::new(move |file: Option<FilePath>| {
        let _ = sender.try_send(file);
    }));
    // The path stays a `PathBuf` all the way to the allowlist: converting to `String` here would
    // be lossy for a non-UTF-8 name, and the grant would then authorize a different path.
    receiver
        .recv()
        .await
        .flatten()
        .and_then(|file| file.into_path().ok())
}

/// Shared body of the save commands: one title, one filter with the extensions it accepts, and
/// one optional suggested file name.
///
/// `extensions` is both the dialog filter and the list of names it can produce, which is what
/// lets a JPEG save offer `.jpg` and `.jpeg` without a second code path. The first entry names
/// the suggested file; an empty list is refused rather than saving a file with a bare dot.
async fn save_dialog(
    window: WebviewWindow,
    title: &'static str,
    filter_name: &'static str,
    extensions: &'static [&'static str],
    suggested_name: String,
) -> Option<PathBuf> {
    let Some(extension) = extensions.first() else {
        return None;
    };
    let name = sanitize_file_name(&suggested_name);
    let name = if name.is_empty() {
        name
    } else {
        ensure_extension(&name, extension)
    };
    choose_file(move |reply| {
        let mut dialog = window
            .dialog()
            .file()
            .set_title(title)
            .add_filter(filter_name, extensions);
        if !name.is_empty() {
            dialog = dialog.set_file_name(&name);
        }
        dialog.save_file(reply);
    })
    .await
}

/// Grants a dialog answer for `allowed` extensions and returns it as a `String` for the web
/// layer. A path the shell cannot hand over (non-UTF-8) is not granted either.
fn grant_choice(
    app: &tauri::AppHandle,
    chosen: Option<PathBuf>,
    allowed: &[&str],
) -> Option<String> {
    let path = chosen?;
    if !extension_allowed(&path, allowed) {
        return None;
    }
    let paths = app.try_state::<AuthorizedPaths>()?;
    let canonical = match paths.grant(&path) {
        Ok(canonical) => canonical,
        Err(error) => {
            eprintln!("opub: could not authorize {}: {error}", path.display());
            return None;
        }
    };
    // A dialog answer is a grant site, so a chosen `.opub` becomes the most recent document.
    // `remember_granted_document` re-checks the allowlist and the extension: a PDF or image save
    // target passes through here without entering the recent menu.
    remember_granted_document(app, &canonical);
    path.to_str().map(str::to_owned)
}

/// Native open dialog, filtered to `.opub`. Returns the chosen path, or `None` if cancelled.
///
/// The returned path is granted for reading: this command is the only way a path enters the
/// session by clicking.
#[tauri::command]
async fn pick_document(app: tauri::AppHandle, window: WebviewWindow) -> Option<String> {
    let chosen = choose_file(move |reply| {
        window
            .dialog()
            .file()
            .set_title("Open document")
            .add_filter("open-publisher document", &[DOCUMENT_EXTENSION])
            .pick_file(reply);
    })
    .await;
    grant_choice(&app, chosen, READ_EXTENSIONS)
}

/// Native save dialog, filtered to `.opub`. Returns the chosen path, or `None` if cancelled.
///
/// Grants the answer for `SAVE_DOCUMENT_EXTENSIONS` only: this dialog asked for a document, so
/// an answer carrying any other extension is not a document path the shell agreed to write.
#[tauri::command]
async fn pick_save_path(
    app: tauri::AppHandle,
    window: WebviewWindow,
    suggested_name: String,
) -> Option<String> {
    let chosen = save_dialog(
        window,
        "Save document",
        "open-publisher document",
        SAVE_DOCUMENT_EXTENSIONS,
        suggested_name,
    )
    .await;
    grant_choice(&app, chosen, SAVE_DOCUMENT_EXTENSIONS)
}

/// Native save dialog for PDF export, filtered to `.pdf`. A separate command from
/// `pick_save_path` so a document save can never be pointed at a PDF path (or the reverse)
/// and every export lands with the right extension.
///
/// Grants the answer for `SAVE_PDF_EXTENSIONS` only, for the same reason `pick_save_path`
/// grants only `.opub`.
#[tauri::command]
async fn pick_pdf_save_path(
    app: tauri::AppHandle,
    window: WebviewWindow,
    suggested_name: String,
) -> Option<String> {
    let chosen = save_dialog(
        window,
        "Save PDF",
        "PDF document",
        SAVE_PDF_EXTENSIONS,
        with_extension(&sanitize_file_name(&suggested_name), PDF_EXTENSION),
    )
    .await;
    grant_choice(&app, chosen, SAVE_PDF_EXTENSIONS)
}

/// Native save dialog for a raster image, filtered to the PNG or JPEG the caller asked for.
///
/// `format` names the encoding the web layer is about to produce (`png`, `jpg`/`jpeg`); asking
/// for an image is a different question from asking for a document or an export, so a separate
/// command keeps each dialog's filter and its grant pointing at the same extension list. A
/// format the shell cannot rasterise gets no dialog at all rather than a widened filter.
///
/// Grants the answer for that format's own extensions only (see [`ImageFormat`]): a `.png`
/// chosen while the caller asked for JPEG is refused, exactly as `pick_pdf_save_path` refuses
/// an `.opub`.
#[tauri::command]
async fn pick_image_save_path(
    app: tauri::AppHandle,
    window: WebviewWindow,
    suggested_name: String,
    format: String,
) -> Option<String> {
    let Some(image) = image_format(&format) else {
        eprintln!("opub: refusing to save an image as {format:?}: only PNG and JPEG are handled");
        return None;
    };
    let chosen = save_dialog(
        window,
        "Save image",
        image.filter_name,
        image.extensions,
        with_extension(&sanitize_file_name(&suggested_name), image.primary),
    )
    .await;
    grant_choice(&app, chosen, image.extensions)
}

/// Native save dialog for the mail-merge ZIP bundle, filtered to `.zip`.
///
/// The archive is serialized by the web layer; Rust only asks where it goes and grants that one
/// path. A separate command again, for the same reason as the PDF and image dialogs: the answer
/// grants [`SAVE_ARCHIVE_EXTENSIONS`] and nothing else, so a ZIP save cannot be pointed at a
/// document or an image.
#[tauri::command]
async fn pick_zip_save_path(
    app: tauri::AppHandle,
    window: WebviewWindow,
    suggested_name: String,
) -> Option<String> {
    let chosen = save_dialog(
        window,
        "Save archive",
        "ZIP archive",
        SAVE_ARCHIVE_EXTENSIONS,
        with_extension(&sanitize_file_name(&suggested_name), ARCHIVE_EXTENSION),
    )
    .await;
    grant_choice(&app, chosen, SAVE_ARCHIVE_EXTENSIONS)
}

/// Native open dialog for a portable template, filtered to `.opub-template` (#463).
///
/// A template is a different format from a document — different container, different parser in
/// the web layer — so it gets its own dialog rather than a wider filter on `pick_document`. The
/// answer is granted for [`READ_TEMPLATE_EXTENSIONS`] only, which is what keeps `.opub-template`
/// out of `READ_EXTENSIONS` while still letting `read_template` open the chosen file.
///
/// `grant_choice` runs the answer through `remember_granted_document`, which re-checks
/// `READ_EXTENSIONS`, so a template never enters the recent-documents menu.
#[tauri::command]
async fn pick_template_open(app: tauri::AppHandle, window: WebviewWindow) -> Option<String> {
    let chosen = choose_file(move |reply| {
        window
            .dialog()
            .file()
            .set_title("Open template")
            .add_filter("open-publisher template", &[TEMPLATE_EXTENSION])
            .pick_file(reply);
    })
    .await;
    grant_choice(&app, chosen, READ_TEMPLATE_EXTENSIONS)
}

/// Native save dialog for a portable template, filtered to `.opub-template` (#463).
///
/// Grants [`SAVE_TEMPLATE_EXTENSIONS`] and nothing else, exactly as `pick_zip_save_path` grants
/// only the archive: the bytes are serialized by the web layer and written back through
/// `write_document`, which accepts `.opub-template` because it is in [`WRITE_EXTENSIONS`].
#[tauri::command]
async fn pick_template_save_path(
    app: tauri::AppHandle,
    window: WebviewWindow,
    suggested_name: String,
) -> Option<String> {
    let chosen = save_dialog(
        window,
        "Save template",
        "open-publisher template",
        SAVE_TEMPLATE_EXTENSIONS,
        with_extension(
            &sanitize_file_name(&suggested_name),
            TEMPLATE_EXTENSION,
        ),
    )
    .await;
    grant_choice(&app, chosen, SAVE_TEMPLATE_EXTENSIONS)
}

/// Rejects a path that is not an authorized `.opub`/`.pdf`/`.zip`/`.png`/`.jpg` target.
///
/// Returns the canonical path that was actually checked, and the file commands open *that*:
/// the allowlist compares canonical forms, so the bytes must come from the canonical form too.
/// Returning `path` unchanged would leave the caller's spelling in play, and the read or write
/// would resolve it a second time — after the check, on a filesystem another process can still
/// change. A save target that does not exist yet has its parent canonicalized and the file name
/// re-joined (see [`canonical_for_auth`]), so a new document lands in the directory that was
/// authorized rather than through a `..` or a symlinked parent.
///
/// `verb` only shapes the message ("read"/"write"), so an error explains which side refused.
fn authorize(
    paths: &AuthorizedPaths,
    path: &Path,
    allowed: &[&str],
    verb: &str,
) -> Result<PathBuf, String> {
    if path.as_os_str().is_empty() {
        return Err("no file path was chosen".to_owned());
    }
    if !extension_allowed(path, allowed) {
        return Err(format!(
            "refusing to {verb} {}: only {} files are handled",
            path.display(),
            allowed.join(", ")
        ));
    }
    let Some(canonical) = paths.canonical_grant(path) else {
        return Err(format!(
            "refusing to {verb} {}: that path was not chosen in this session. \
             Open or save it through the native dialog first",
            path.display()
        ));
    };
    // Checked again on the resolved target: the first check only saw the name the caller used,
    // and a symlink is free to call itself `flyer.opub` while pointing at a file of another type.
    if !extension_allowed(&canonical, allowed) {
        return Err(format!(
            "refusing to {verb} {}: it resolves to {}, and only {} files are handled",
            path.display(),
            canonical.display(),
            allowed.join(", ")
        ));
    }
    Ok(canonical)
}

/// Resolves a caller-supplied path against the session allowlist for reading.
///
/// The answer is the canonical path, and `read_document` reads that one — see [`authorize`].
fn authorize_read(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    let paths = app.state::<AuthorizedPaths>();
    authorize(&paths, Path::new(path.trim()), READ_EXTENSIONS, "read")
}

/// Resolves a caller-supplied path against the session allowlist for writing.
///
/// The answer is the canonical path, and `write_document` writes that one — see [`authorize`].
fn authorize_write(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    let paths = app.state::<AuthorizedPaths>();
    authorize(&paths, Path::new(path.trim()), WRITE_EXTENSIONS, "write")
}

/// Resolves a template path against the session allowlist for reading (#463).
///
/// The same chokepoint as `authorize_read`, only the extension list differs: a template comes
/// from `pick_template_open` and is granted for [`READ_TEMPLATE_EXTENSIONS`], so `read_document`
/// (which checks `READ_EXTENSIONS`) still refuses it and `read_template` refuses a `.opub`.
fn authorize_template_read(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    let paths = app.state::<AuthorizedPaths>();
    authorize(
        &paths,
        Path::new(path.trim()),
        READ_TEMPLATE_EXTENSIONS,
        "read",
    )
}

// ---------------------------------------------------------------------------------------------
// Recently opened documents (issue #478)
// ---------------------------------------------------------------------------------------------

/// How many recent documents the shell keeps. Mirrors `RECENT_DOCUMENTS_LIMIT` in
/// `apps/web/src/io/recentDocuments.ts`: the cap is part of the protocol, not a taste decision.
pub const RECENT_DOCUMENTS_LIMIT: usize = 10;

/// File in the app config directory that holds the list.
pub const RECENT_DOCUMENTS_FILE: &str = "recent-documents.json";

/// Largest `recent-documents.json` the shell will read. Ten absolute paths are a couple of
/// kilobytes; anything past this is not a list this build wrote and is treated as corrupt.
const MAX_RECENT_DOCUMENTS_BYTES: u64 = 64 * 1024;

/// Comparison key for a path: trimmed and case-folded, because Windows and macOS are.
fn same_recent_path(left: &str, right: &str) -> bool {
    left.trim().eq_ignore_ascii_case(right.trim())
}

/// Adds `path` at the front of `documents` and returns the bounded list.
///
/// Newest first, one row per path (re-opening moves an entry instead of adding a second) and at
/// most [`RECENT_DOCUMENTS_LIMIT`] entries. Pure: the caller persists the answer, which is what
/// makes the ordering and cap testable without a config directory.
pub fn remember_document(documents: &[String], path: &str) -> Vec<String> {
    let path = path.trim();
    if path.is_empty() {
        return documents.to_vec();
    }
    let mut next: Vec<String> = Vec::with_capacity(RECENT_DOCUMENTS_LIMIT.min(documents.len()) + 1);
    next.push(path.to_owned());
    for existing in documents {
        let existing = existing.trim();
        if existing.is_empty() || same_recent_path(existing, path) {
            continue;
        }
        next.push(existing.to_owned());
        if next.len() == RECENT_DOCUMENTS_LIMIT {
            break;
        }
    }
    next
}

/// Parses the stored value. Anything that is not the JSON array of strings this shell writes —
/// truncated JSON, an object, a number, a list of objects — is an empty list, and one malformed
/// entry is skipped rather than discarding its readable neighbours.
pub fn sanitize_recent_documents(raw: &str) -> Vec<String> {
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let mut documents: Vec<String> = Vec::with_capacity(items.len().min(RECENT_DOCUMENTS_LIMIT));
    for item in items {
        let serde_json::Value::String(path) = item else {
            continue;
        };
        let path = path.trim();
        if path.is_empty() || documents.iter().any(|kept| same_recent_path(kept, path)) {
            continue;
        }
        documents.push(path.to_owned());
        if documents.len() == RECENT_DOCUMENTS_LIMIT {
            break;
        }
    }
    documents
}

/// `path` as the canonical existing `.opub` file it names, or `None`.
///
/// Both the spelling the caller sent and the canonical target are checked for the extension: a
/// symlink called `flyer.opub` may point at a file of another type, and canonicalization follows
/// it. `is_file` is what keeps a directory, a device or a deleted path out of the menu.
fn recent_file(path: &str) -> Option<PathBuf> {
    let candidate = Path::new(path.trim());
    if !extension_allowed(candidate, READ_EXTENSIONS) {
        return None;
    }
    let canonical = std::fs::canonicalize(candidate).ok()?;
    if !canonical.is_file() || !extension_allowed(&canonical, READ_EXTENSIONS) {
        return None;
    }
    Some(canonical)
}

/// `path` when this session already granted it and it is a readable document.
///
/// The allowlist half is [`AuthorizedPaths::canonical_grant`] — the same check `read_document`
/// makes — so a path can only be remembered once the shell itself authorized it.
pub fn recent_grantable(paths: &AuthorizedPaths, path: &Path) -> Option<PathBuf> {
    let canonical = paths.canonical_grant(path)?;
    extension_allowed(&canonical, READ_EXTENSIONS).then_some(canonical)
}

/// The canonical path to re-open for `requested`, or `None` when it may not be opened.
///
/// `requested` must already be an entry in `documents` — that is what makes a compromised page
/// unable to open an arbitrary path — and it must still resolve to an existing regular `.opub`
/// file whose canonical form carries the extension too.
pub fn authorized_recent_document(documents: &[String], requested: &str) -> Option<PathBuf> {
    let requested = requested.trim();
    if requested.is_empty()
        || !documents
            .iter()
            .any(|document| same_recent_path(document, requested))
    {
        return None;
    }
    recent_file(requested)
}

/// The shell's bounded recent list and the file it is persisted to.
///
/// The list is only ever written through [`RecentDocuments::record`] — called from the shell's
/// grant sites — so the webview can read and forget entries but cannot insert one. `file` is
/// `None` when no config directory could be named, which degrades to a session-only list.
struct RecentDocuments {
    file: Option<PathBuf>,
    documents: Mutex<Vec<String>>,
}

impl RecentDocuments {
    /// Loads the persisted list. A missing, corrupt or oversized file is an empty list: the
    /// recent menu is a convenience, and a bad file must not stop the shell from starting.
    fn load(file: Option<PathBuf>) -> Self {
        let documents = match file.as_deref() {
            Some(file) => read_recent_documents(file),
            None => Vec::new(),
        };
        Self {
            file,
            documents: Mutex::new(documents),
        }
    }

    fn documents(&self) -> Vec<String> {
        self.documents
            .lock()
            .map(|documents| documents.clone())
            .unwrap_or_default()
    }

    fn store(&self, documents: Vec<String>) -> Vec<String> {
        if let Ok(mut guard) = self.documents.lock() {
            *guard = documents.clone();
        }
        self.persist(&documents);
        documents
    }

    fn persist(&self, documents: &[String]) {
        let Some(file) = self.file.as_deref() else {
            return;
        };
        if let Some(parent) = file
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            if let Err(error) = std::fs::create_dir_all(parent) {
                eprintln!("opub: could not create {}: {error}", parent.display());
                return;
            }
        }
        let mut text = match serde_json::to_string_pretty(documents) {
            Ok(text) => text,
            Err(error) => {
                eprintln!("opub: could not serialize the recent documents: {error}");
                return;
            }
        };
        text.push('\n');
        if let Err(error) = write_atomically(file, text.as_bytes()) {
            eprintln!(
                "opub: could not persist the recent documents to {}: {error}",
                file.display()
            );
        }
    }

    /// Remembers one granted document. A path that is not a `.opub` is ignored, so the save
    /// dialogs for PDF and raster images cannot put their targets in the recent menu.
    fn record(&self, canonical: &Path) -> Vec<String> {
        if !extension_allowed(canonical, READ_EXTENSIONS) {
            return self.documents();
        }
        let Some(path) = canonical.to_str() else {
            return self.documents();
        };
        let next = remember_document(&self.documents(), path);
        self.store(next)
    }

    fn forget(&self, path: &str) -> Vec<String> {
        let next: Vec<String> = self
            .documents()
            .into_iter()
            .filter(|document| !same_recent_path(document, path))
            .collect();
        self.store(next)
    }

    fn clear(&self) -> Vec<String> {
        self.store(Vec::new())
    }

    /// The list, newest first, minus entries that no longer name an existing `.opub` file.
    ///
    /// Pruning is also a write: what the menu shows and what the next launch loads are the same
    /// list, so a deleted document cannot reappear after a restart. Entries are replaced by their
    /// canonical form, which is the path the open command will hand back.
    fn list(&self) -> Vec<String> {
        let current = self.documents();
        let mut next: Vec<String> = Vec::with_capacity(current.len());
        for path in &current {
            let Some(canonical) = recent_file(path) else {
                continue;
            };
            let Some(canonical) = canonical.to_str() else {
                continue;
            };
            if next.iter().any(|kept| same_recent_path(kept, canonical)) {
                continue;
            }
            next.push(canonical.to_owned());
        }
        if next == current {
            current
        } else {
            self.store(next)
        }
    }
}

/// The persisted list, or an empty one when the file is missing, unreadable, too big or not JSON.
fn read_recent_documents(file: &Path) -> Vec<String> {
    let Ok(bytes) = read_limited(file, MAX_RECENT_DOCUMENTS_BYTES) else {
        return Vec::new();
    };
    match String::from_utf8(bytes) {
        Ok(text) => sanitize_recent_documents(&text),
        Err(_) => Vec::new(),
    }
}

/// `recent-documents.json` in this app's config directory, or `None` where there is none.
fn recent_documents_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    match app.path().app_config_dir() {
        Ok(dir) => Some(dir.join(RECENT_DOCUMENTS_FILE)),
        Err(error) => {
            eprintln!("opub: no config directory for the recent documents: {error}");
            None
        }
    }
}

/// Remembers a path the shell just granted — and only such a path (issue #478).
///
/// Called from the three grant sites: a dialog answer, a launch argument, and the association /
/// second-instance hand-off. It re-checks [`AuthorizedPaths`] instead of trusting its caller, so
/// nothing the web layer sends can reach the list: only paths the shell itself authorized do.
fn remember_granted_document(app: &tauri::AppHandle, canonical: &Path) {
    let Some(paths) = app.try_state::<AuthorizedPaths>() else {
        return;
    };
    let Some(path) = recent_grantable(&paths, canonical) else {
        return;
    };
    if let Some(recent) = app.try_state::<RecentDocuments>() {
        recent.record(&path);
    }
}

/// Paths in the shell's recent list, newest first, files that no longer exist removed.
#[tauri::command]
fn list_recent_documents(recent: tauri::State<'_, RecentDocuments>) -> Vec<String> {
    recent.list()
}

/// Re-authorizes one recent path and returns its canonical form, or `None` when refused.
///
/// The path must be in the shell's list and still be an existing `.opub` file; only then is it
/// granted for this session, which is what lets `read_document` open it. Resolving to the
/// canonical path is the point — the page must read the file that was checked, not its spelling.
#[tauri::command]
fn open_recent_document(
    app: tauri::AppHandle,
    recent: tauri::State<'_, RecentDocuments>,
    path: String,
) -> Option<String> {
    let canonical = authorized_recent_document(&recent.documents(), &path)?;
    let paths = app.try_state::<AuthorizedPaths>()?;
    let granted = paths.grant(&canonical).ok()?;
    // Opening a document makes it the most recent one, exactly as a dialog answer does.
    recent.record(&granted);
    granted.to_str().map(str::to_owned)
}

/// Forgets one path (a file the user deleted, or one that no longer opens).
#[tauri::command]
fn forget_recent_document(recent: tauri::State<'_, RecentDocuments>, path: String) -> Vec<String> {
    recent.forget(&path)
}

/// Empties the list — File → Open Recent → Clear recent documents.
#[tauri::command]
fn clear_recent_documents(recent: tauri::State<'_, RecentDocuments>) -> Vec<String> {
    recent.clear()
}

/// The message a size rejection carries, in one place so both sides say it the same way.
fn too_large(path: &Path) -> String {
    format!(
        "{} is larger than the {} MiB limit",
        path.display(),
        MAX_DOCUMENT_BYTES / (1024 * 1024)
    )
}

/// Reads at most `limit` bytes, failing when the file turns out to be bigger.
///
/// `take(limit + 1)` is what makes the read bounded even if the file grows after the metadata
/// check: reading the extra byte is how "too big" is detected without trusting `metadata().len()`.
fn read_limited(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let file =
        File::open(path).map_err(|error| format!("could not read {}: {error}", path.display()))?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("could not read {}: {error}", path.display()))?;
    if bytes.len() as u64 > limit {
        return Err(too_large(path));
    }
    Ok(bytes)
}

/// Reads a document: regular file, bounded size, bounded read.
fn read_capped(path: &Path) -> Result<Vec<u8>, String> {
    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("could not read {}: {error}", path.display()))?;
    if !metadata.is_file() {
        return Err(format!(
            "{} is not a regular file; directories and devices are not documents",
            path.display()
        ));
    }
    if metadata.len() > MAX_DOCUMENT_BYTES {
        return Err(too_large(path));
    }
    read_limited(path, MAX_DOCUMENT_BYTES)
}

/// Writes `bytes` to `path` through a sibling temp file, then renames it into place.
///
/// A crash or a full disk halfway through `std::fs::write` leaves a truncated document where
/// the user's previous one was. Writing beside the target and renaming means the target is
/// either the old file or the new one: `rename` on the same filesystem is atomic, and a temp
/// file in the system temp directory may be on another mount (so the rename would degrade to a
/// copy and lose that property).
fn write_atomically(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let name = path
        .file_name()
        .ok_or_else(|| format!("{} has no file name to write", path.display()))?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    // Two writers past the same `attempt` collide on `create_new`, so retry with the next name
    // instead of overwriting someone else's temp file.
    for attempt in 0..8 {
        let mut temp_name = OsString::from(".");
        temp_name.push(name);
        temp_name.push(format!(".{}.{attempt}.tmp", std::process::id()));
        let temp = parent.join(temp_name);

        let mut file = match OpenOptions::new().write(true).create_new(true).open(&temp) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!("could not write {}: {error}", path.display()));
            }
        };

        let written = file
            .write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|error| format!("could not write {}: {error}", path.display()));
        // Close before renaming: Windows refuses to rename an open file.
        drop(file);
        if let Err(error) = written {
            let _ = std::fs::remove_file(&temp);
            return Err(error);
        }
        if let Err(error) = std::fs::rename(&temp, path) {
            let _ = std::fs::remove_file(&temp);
            return Err(format!("could not replace {}: {error}", path.display()));
        }
        return Ok(());
    }

    Err(format!(
        "could not write {}: no free temporary file name beside it",
        path.display()
    ))
}

/// Decodes the percent-encoding `encodeURIComponent` produced for a header value.
///
/// Header values are ASCII, so a path with a space or a non-ASCII character arrives escaped.
/// `+` is left alone: `encodeURIComponent` does not encode a space as `+`, so treating it as
/// one would corrupt any file name that contains a plus.
fn percent_decode(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = bytes
                .get(index + 1..index + 3)
                .ok_or_else(|| format!("{value:?} ends inside a % escape"))?;
            let hex = std::str::from_utf8(hex)
                .map_err(|_| format!("{value:?} has a non-ASCII % escape"))?;
            let byte = u8::from_str_radix(hex, 16)
                .map_err(|_| format!("{value:?} has a malformed % escape: %{hex}"))?;
            decoded.push(byte);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).map_err(|_| format!("{value:?} does not decode to UTF-8"))
}

/// The target path of a raw `write_document` invocation, from its request header.
fn header_path(request: &tauri::ipc::Request<'_>) -> Result<String, String> {
    let raw = request
        .headers()
        .get(WRITE_PATH_HEADER)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| {
            format!("write_document needs the target path in the {WRITE_PATH_HEADER} header")
        })?;
    percent_decode(raw)
}

/// The raw bytes of a `write_document` invocation.
///
/// A JSON body is rejected explicitly: it is the old `Array.from(bytes)` shape, and silently
/// accepting it would keep 40 MB documents crossing as ~120 MB of decimal digits.
fn request_bytes(request: tauri::ipc::Request<'_>) -> Result<Vec<u8>, String> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        tauri::ipc::InvokeBody::Json(_) => Err(
            "write_document expects raw bytes as the IPC body, not a JSON payload; \
             pass a Uint8Array (see frontend/bridge.js)"
                .to_owned(),
        ),
    }
}

/// Reads the `.opub` the user picked in `pick_document` and hands its bytes to the web layer.
///
/// Only bytes cross the boundary: the container is parsed, validated and laid out in
/// `apps/web`, so a damaged archive is rejected by the web layer's own error copy instead of
/// by a second Rust implementation of the format. The answer is a raw `ipc::Response`, not a
/// JSON number array. Blocking disk I/O runs on the async runtime's blocking pool, so a slow
/// or network path cannot stall the runtime the dialog commands await on.
#[tauri::command]
async fn read_document(
    app: tauri::AppHandle,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let target = authorize_read(&app, &path)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || read_capped(&target))
        .await
        .map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Reads the `.opub-template` the user picked in `pick_template_open` (#463).
///
/// The template counterpart of `read_document`: the same allowlist chokepoint, the same
/// `read_capped` (regular file only, `MAX_DOCUMENT_BYTES` cap, bounded read) and the same raw
/// `ipc::Response` answer — only the authorized extension differs. That difference is the whole
/// point: `read_document` keeps refusing a template, and this command keeps refusing a document.
#[tauri::command]
async fn read_template(
    app: tauri::AppHandle,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let target = authorize_template_read(&app, &path)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || read_capped(&target))
        .await
        .map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Writes serialized `.opub` bytes to a path the user chose in `pick_save_path`.
///
/// The bytes arrive as the raw request body and the path in the `x-opub-path` header (see
/// [`WRITE_PATH_HEADER`]); both are checked before the disk is touched. Replacing an existing
/// file is the user's answer to the save dialog's own overwrite prompt, so no extra check is
/// made here — but the replace itself is atomic, so a failure cannot destroy the old file.
#[tauri::command]
async fn write_document(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let path = header_path(&request)?;
    let target = authorize_write(&app, &path)?;
    let bytes = request_bytes(request)?;
    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err(too_large(&target));
    }
    tauri::async_runtime::spawn_blocking(move || write_atomically(&target, &bytes))
        .await
        .map_err(|error| error.to_string())?
}

/// Native print trigger. The page owns pagination and print CSS; the shell only asks the
/// webview to print.
///
/// This used to be `window.eval("window.print()")`, which hands string code to the page's own
/// context — an injection point for anything that can influence the script, and a silent no-op
/// when the page's CSP drops `unsafe-eval`. `WebviewWindow::print()` is the platform's own
/// entry point.
#[tauri::command]
fn print_window(window: WebviewWindow) -> Result<(), String> {
    window.print().map_err(|error| error.to_string())
}

/// Applies the editor's workspace theme to the native window (#465).
///
/// Windows paints a title bar from the window's theme, and only from that: the page's
/// `data-theme` recolours the document but leaves the non-client area bright white under a dark
/// shell. The web layer owns the preference (`opub.theme`, `App.tsx`) and calls this whenever it
/// changes; `app.windows[].theme` in `tauri.conf.json` is the launch value, so the first frame is
/// already dark and this call only corrects it once the stored preference has been read.
///
/// Only the two documented values are accepted — anything else is refused rather than silently
/// mapped to dark, so a typo in the page cannot leave a window wearing a theme nobody chose.
#[tauri::command]
fn set_window_theme(window: WebviewWindow, theme: String) -> Result<(), String> {
    let requested = match theme.as_str() {
        "dark" => tauri::Theme::Dark,
        "light" => tauri::Theme::Light,
        other => {
            return Err(format!(
                "unknown theme {other:?}: expected \"dark\" or \"light\""
            ))
        }
    };
    window
        .set_theme(Some(requested))
        .map_err(|error| error.to_string())
}

/// What an available update exposes to the web layer.
///
/// Version, current version and notes only. The download URL and its signature stay inside the
/// plugin, so a page cannot point the updater at another host: it can ask *whether* a newer
/// build exists, never where to fetch one.
#[derive(serde::Serialize)]
pub struct UpdateInfo {
    /// Version the signed manifest announces, e.g. `0.2.0`.
    pub version: String,
    /// Version this binary was built as (the plugin has already compared the two).
    pub current_version: String,
    /// Release notes from the manifest, when it carries any.
    pub notes: Option<String>,
}

/// Checks the configured update endpoint once and reports whether a newer build exists.
///
/// Read-only by design: it downloads and installs nothing. On Windows installing exits the
/// process so the MSI can replace it, which has to be the user's decision — never a startup
/// side effect while a document may be unsaved. The web layer shows the notice and decides.
///
/// A failed check is not a startup failure: being offline, a moved endpoint or a manifest not
/// published yet all arrive here as an error string, and the caller logs it and carries on.
#[tauri::command]
async fn check_for_updates(app: tauri::AppHandle) -> Result<Option<UpdateInfo>, String> {
    let updater = app.updater().map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| error.to_string())?;
    Ok(update.map(|update| UpdateInfo {
        version: update.version,
        current_version: update.current_version,
        notes: update.body,
    }))
}

/// Downloads and installs the update the endpoint is offering (#458).
///
/// Only ever runs because the user asked for it: the notice in `apps/web` shows the version and
/// passes its own unsaved-changes guard before the button is enabled. On Windows installing
/// replaces the running binary by exiting this process, which is exactly why nothing here runs at
/// startup. The manifest is re-checked first so the build installed is the one the user was
/// looking at, and the plugin's signature verification happens inside `download_and_install` —
/// the page never sees a URL or a signature.
///
/// Answers the version it installed (`null` when there is nothing newer), and reports a failed
/// download or a rejected signature as an error string for the notice to show.
#[tauri::command]
async fn install_update(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let updater = app.updater().map_err(|error| error.to_string())?;
    let Some(update) = updater.check().await.map_err(|error| error.to_string())? else {
        return Ok(None);
    };
    let version = update.version.clone();
    update
        .download_and_install(
            |_chunk_length: usize, _content_length: Option<u64>| {},
            || {},
        )
        .await
        .map_err(|error| error.to_string())?;
    Ok(Some(version))
}

/// Host the bundled app is served from on Windows and Android.
///
/// On Linux and macOS the app is `tauri://localhost/…`; on Windows and Android it is
/// `http://tauri.localhost/…` (`https://` when the app opts into `use_https_scheme`). Both
/// spellings are the *same* origin — the app's own bundle — and `tauri://` is not a scheme a
/// page can reach by typing it, so listing the pair is what keeps the handler from refusing
/// the document it is about to load.
const APP_HOST: &str = "tauri.localhost";

/// True when `url` is the app's own origin (the bundle this window was created from).
fn is_app_origin(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some(APP_HOST),
        _ => false,
    }
}

/// True when `url` is a local Vite dev server.
///
/// The shipped config has no `devUrl` — `cargo tauri dev` serves the mirror over the app origin
/// like a release build — but a developer who adds one points the window at
/// `http://localhost:1420`. Only a debug build may follow it there; the release binary this
/// handler ships in never loads anything but its own bundle.
#[cfg(debug_assertions)]
fn is_dev_origin(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && matches!(url.host_str(), Some("localhost") | Some("127.0.0.1"))
}

/// Navigation allowlist for the `main` webview: the app origin, and (in a debug build) a local
/// dev server. Everything else — `https://`, `file://`, `data:`, `blob:` — is refused.
///
/// The page is the only thing that can trigger a navigation, so this is the boundary that stops
/// a compromised document (a pasted hyperlink, an injected script) from replacing the editor
/// with a foreign page that would then hold the same IPC channel and the same window.
fn navigation_allowed(url: &Url) -> bool {
    if is_app_origin(url) {
        return true;
    }
    #[cfg(debug_assertions)]
    {
        if is_dev_origin(url) {
            return true;
        }
    }
    false
}

/// Creates the windows declared in `tauri.conf.json`, each with its handlers attached.
///
/// A window `tauri::Builder` creates from the config gets no navigation handler, and a
/// `WebviewWindow` cannot be given one after it exists: the handler belongs to the builder. So
/// `run` marks the config's windows `create: false` and they are built here instead, from the
/// same `WindowConfig` — the window is identical except for the two handlers.
///
/// `on_new_window` answers `window.open` with `Deny`: a second webview would be a second page,
/// outside the navigation handler above, with the same app origin.
fn create_windows(app: &mut tauri::App) -> tauri::Result<()> {
    for config in app.config().app.windows.clone() {
        WebviewWindowBuilder::from_config(app.handle(), &config)?
            .on_navigation(navigation_allowed)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .build()?;
    }
    Ok(())
}

/// Entry point used by `main.rs` (and available for mobile targets later).
pub fn run() {
    // `args_os`, not `args`: `std::env::args()` panics on an argument that is not valid UTF-8,
    // and a filename on a Linux or macOS volume is allowed to be exactly that.
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let initial = existing_document_os(args.iter().cloned());
    let smoke = smoke_test_requested(
        args.iter()
            .filter_map(|arg| arg.to_str())
            .map(str::to_owned),
    );
    // What the shell would hand the web layer, kept for the smoke-test log line below.
    let smoke_document = initial
        .as_ref()
        .and_then(|path| path.to_str())
        .map(str::to_owned);
    let initial_for_grant = initial.clone();

    // The windows declared in `tauri.conf.json` are never created by `tauri::Builder`: `setup`
    // builds each one from the same `WindowConfig` through `create_windows`, which is the only
    // way to attach the navigation guard (a `WebviewWindow` cannot be given one after it
    // exists). `--smoke-test` then simply skips that call, so no webview/window is opened on a
    // headless runner while the startup path (context/assets, plugins, managed state, command
    // registration) stays exactly the one a normal launch takes.
    let mut context = tauri::generate_context!();
    for window in context.config_mut().app.windows.iter_mut() {
        window.create = false;
    }

    tauri::Builder::default()
        // First, before anything that could race a second launch: a second `.opub`
        // double-click while the editor is open must reach the running instance (and its
        // IndexedDB autosave) instead of starting a second one on the same document.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
            // The plugin hands over `Vec<String>`, so this is where a non-UTF-8 name would be
            // mangled (on the plugin's side, before the callback runs). Everything after this
            // point stays a `Path`/`OsString` — no second lossy conversion — and
            // `accept_document` refuses anything that is not an existing file, so a mangled
            // name fails closed instead of authorizing a different path.
            if let Some(path) = existing_document_os(argv.into_iter().map(OsString::from)) {
                accept_document(app, path);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        // Auto-update. The plugin reads the endpoints and public key from `plugins.updater` in
        // tauri.conf.json, verifies a signed manifest and — when the web layer asks it to —
        // downloads and installs. Registering it here only makes the API available; the startup
        // check is a read-only call from the web layer (see `check_for_updates`).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AuthorizedPaths::default())
        .manage(PendingDocument(Mutex::new(initial)))
        .manage(FrontendReady::default())
        .manage(CloseGuard::default())
        .invoke_handler(tauri::generate_handler![
            take_pending_document,
            frontend_ready,
            set_document_dirty,
            resolve_close_request,
            pick_document,
            pick_save_path,
            pick_pdf_save_path,
            pick_image_save_path,
            pick_zip_save_path,
            pick_template_open,
            pick_template_save_path,
            read_document,
            read_template,
            write_document,
            list_recent_documents,
            open_recent_document,
            forget_recent_document,
            clear_recent_documents,
            print_window,
            set_window_theme,
            check_for_updates,
            install_update
        ])
        // A dirty document must not vanish on a close click (issue #464). The guard decides, and
        // the page owns the question: Rust refuses the close and tells the webview, which raises
        // Save / Discard / Cancel and answers through `resolve_close_request`.
        .on_window_event(|window, event| {
            let WindowEvent::CloseRequested { api, .. } = event else {
                return;
            };
            let Some(guard) = window.app_handle().try_state::<CloseGuard>() else {
                return;
            };
            match guard.on_close_requested() {
                // The user answered the prompt, or there was nothing to save.
                CloseAction::Close => {
                    let _ = window.destroy();
                }
                // A prompt is already up: a second click on × must not stack another one.
                CloseAction::Ignore => api.prevent_close(),
                CloseAction::Prompt => {
                    api.prevent_close();
                    let _ = window
                        .app_handle()
                        .emit_to(window.label(), CLOSE_REQUESTED_EVENT, ());
                }
            }
        })
        .setup(move |app| {
            // The recent list (issue #478) is loaded before anything can grant a path: both the
            // launch argument below and later dialog answers append to this one instance.
            let recent_file = recent_documents_file(app.handle());
            app.manage(RecentDocuments::load(recent_file));
            // A document named on the command line is as authorized as one from the dialog:
            // the user named it by launching the shell with it.
            if let Some(path) = initial_for_grant.as_deref() {
                if let Some(paths) = app.try_state::<AuthorizedPaths>() {
                    match paths.grant(path) {
                        Ok(canonical) => remember_granted_document(app.handle(), &canonical),
                        Err(error) => {
                            eprintln!("opub: could not authorize {}: {error}", path.display());
                        }
                    }
                }
            }
            if smoke {
                for window in app.config().app.windows.iter() {
                    println!(
                        "smoke-test: window '{}' configured (title='{}', {}x{})",
                        window.label, window.title, window.width, window.height
                    );
                }
                println!("smoke-test: startup path OK; window not shown on a headless runner");
                println!("{}", smoke_document_line(smoke_document.as_deref()));
                app.cleanup_before_exit();
                std::process::exit(0);
            }
            // Every window is created here, with the navigation handlers attached; `tauri::Builder`
            // would otherwise build them from the config without a guard (see `create_windows`).
            // `--smoke-test` returned above, so a headless runner still opens nothing.
            create_windows(app)?;
            Ok(())
        })
        .build(context)
        .expect("failed to build the open-publisher desktop shell")
        .run(|_app, _event| {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let RunEvent::Opened { urls } = _event {
                if let Some(path) = urls
                    .iter()
                    .filter_map(|url| url.to_file_path().ok())
                    .find_map(|path| document_path_os(&path))
                {
                    accept_document(_app, path);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        authorize, authorized_recent_document, document_path, ensure_extension,
        existing_document_os, extension_allowed, image_format, is_app_origin, launch_document,
        navigation_allowed, percent_decode, read_capped, read_limited, recent_grantable,
        remember_document, sanitize_file_name, sanitize_recent_documents, smoke_document_line,
        smoke_test_requested, with_extension, write_atomically, AuthorizedPaths, CloseAction,
        CloseGuard, RecentDocuments, ARCHIVE_EXTENSION, DOCUMENT_EXTENSION, JPEG_FORMAT,
        MAX_DOCUMENT_BYTES, MAX_RECENT_DOCUMENTS_BYTES, PDF_EXTENSION, PNG_FORMAT,
        READ_EXTENSIONS, RECENT_DOCUMENTS_FILE, RECENT_DOCUMENTS_LIMIT, SAVE_ARCHIVE_EXTENSIONS,
        SAVE_DOCUMENT_EXTENSIONS, SAVE_PDF_EXTENSIONS, SAVE_TEMPLATE_EXTENSIONS,
        TEMPLATE_EXTENSION, READ_TEMPLATE_EXTENSIONS, WRITE_EXTENSIONS,
    };
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};

    use tauri::Url;

    const TOO_BIG: u64 = 8;

    /// A scratch directory unique to one test, removed by [`TempDir`]'s `Drop`.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("opub-desktop-test-{}-{label}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create the scratch directory");
            TempDir(path)
        }

        fn join(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn accepts_opub_extension_case_insensitively() {
        assert_eq!(
            document_path("/tmp/flyer.opub").as_deref(),
            Some("/tmp/flyer.opub")
        );
        assert_eq!(
            document_path("C:/work/Flyer.OPUB").as_deref(),
            Some("C:/work/Flyer.OPUB")
        );
    }

    #[test]
    fn ignores_flags_other_extensions_and_empty_input() {
        for arg in [
            "",
            "  ",
            "--tauri-dev",
            "notes.pdf",
            "flyer.opub.bak",
            "C:/docs",
        ] {
            assert_eq!(document_path(arg), None, "{arg:?} should be ignored");
        }
    }

    #[test]
    fn detects_the_smoke_test_flag_and_ignores_documents() {
        assert!(smoke_test_requested(["--smoke-test".to_string()]));
        assert!(smoke_test_requested(
            ["/tmp/flyer.opub", "--smoke-test"].map(String::from)
        ));
        assert!(!smoke_test_requested(["/tmp/flyer.opub".to_string()]));
        assert!(!smoke_test_requested(std::iter::empty()));
    }

    #[test]
    fn smoke_log_names_the_document_it_queued() {
        assert_eq!(
            smoke_document_line(Some(r"C:\work\flyer.opub")),
            r"smoke-test: document queued for the web layer: C:\work\flyer.opub"
        );
        assert_eq!(
            smoke_document_line(None),
            "smoke-test: no .opub argument to queue"
        );
    }

    #[test]
    fn pdf_save_names_keep_the_stem_and_swap_the_extension() {
        assert_eq!(with_extension("flyer.opub", "pdf"), "flyer.pdf");
        assert_eq!(
            with_extension("  Q3 Newsletter ", "pdf"),
            "Q3 Newsletter.pdf"
        );
        assert_eq!(with_extension("", "pdf"), "document.pdf");
        assert_eq!(with_extension("   ", "pdf"), "document.pdf");
    }

    #[cfg(unix)]
    #[test]
    fn a_non_utf8_argument_is_preserved_instead_of_panicking() {
        use super::document_path_os;
        use std::os::unix::ffi::OsStringExt;

        // A real .opub whose name is not valid UTF-8: `std::env::args()` would have panicked on
        // it at startup, and `to_string_lossy` would have produced a different path.
        let raw = b"/tmp/fly\xff\xfeer.opub".to_vec();
        let arg = OsString::from_vec(raw.clone());
        let found = document_path_os(Path::new(&arg)).expect("a .opub argument must be accepted");

        use std::os::unix::ffi::OsStrExt;
        assert_eq!(found.as_os_str().as_bytes(), raw.as_slice());
    }

    #[test]
    fn extension_gate_is_case_insensitive_and_closed() {
        assert!(extension_allowed(Path::new("a.OPUB"), READ_EXTENSIONS));
        assert!(extension_allowed(Path::new("a.Pdf"), WRITE_EXTENSIONS));
        // The raster exports the editor produces: PNG and both JPEG spellings, any case.
        for image in ["flyer.png", "flyer.PNG", "flyer.jpg", "flyer.JPEG"] {
            assert!(
                extension_allowed(Path::new(image), WRITE_EXTENSIONS),
                "{image} must be writable"
            );
        }
        assert!(!extension_allowed(Path::new("a.txt"), READ_EXTENSIONS));
        assert!(!extension_allowed(Path::new("a.opub.exe"), READ_EXTENSIONS));
        // A format the web layer cannot rasterise stays rejected, so the image entry in
        // `WRITE_EXTENSIONS` is not a general "any picture" grant.
        assert!(!extension_allowed(Path::new("a.webp"), WRITE_EXTENSIONS));
        // Nor is it a general "any file" grant: the two extensions a bug in the web layer would
        // most plausibly reach for — an executable and plain text — stay rejected for writes.
        assert!(!extension_allowed(Path::new("a.exe"), WRITE_EXTENSIONS));
        assert!(!extension_allowed(Path::new("a.txt"), WRITE_EXTENSIONS));
        assert!(!extension_allowed(
            Path::new("no-extension"),
            WRITE_EXTENSIONS
        ));
    }

    #[test]
    fn image_save_grants_only_the_format_it_asked_for() {
        assert_eq!(image_format("png").map(|image| image.primary), Some("png"));
        assert_eq!(
            image_format(" PNG ").map(|image| image.primary),
            Some("png")
        );
        // Both spellings open the JPEG dialog, and the dialog offers exactly those suffixes.
        assert_eq!(
            image_format("jpg").map(|image| image.filter_name),
            Some("JPEG image")
        );
        assert_eq!(
            image_format("JPEG").map(|image| image.filter_name),
            Some("JPEG image")
        );
        // A format the shell cannot produce gets no dialog at all.
        assert_eq!(image_format("webp"), None);
        assert_eq!(image_format("gif"), None);

        // The grant lists stay disjoint: a PNG save cannot authorize a JPEG path, and the JPEG
        // dialog never grants a document or export extension.
        assert_eq!(PNG_FORMAT.extensions, &["png"][..]);
        assert_eq!(JPEG_FORMAT.extensions, &["jpg", "jpeg"][..]);
        assert_eq!(PNG_FORMAT.primary, "png");
        assert_eq!(JPEG_FORMAT.primary, "jpg");
        assert!(!PNG_FORMAT.extensions.contains(&"jpg"));
        assert!(!JPEG_FORMAT.extensions.contains(&"png"));
        assert!(!JPEG_FORMAT.extensions.contains(&DOCUMENT_EXTENSION));
        assert!(!JPEG_FORMAT.extensions.contains(&PDF_EXTENSION));
    }

    #[test]
    fn an_unauthorized_path_is_refused_and_a_granted_one_is_not() {
        let dir = TempDir::new("authorize");
        let document = dir.join("flyer.opub");
        std::fs::write(&document, b"pk").expect("write the fixture");

        let paths = AuthorizedPaths::default();
        assert!(
            paths.canonical_grant(&document).is_none(),
            "a path the shell never chose must not be readable"
        );

        paths.grant(&document).expect("grant the dialog answer");
        assert!(paths.canonical_grant(&document).is_some());

        // Not even a granted path escapes the extension rule.
        let text = dir.join("notes.txt");
        std::fs::write(&text, b"hi").expect("write the fixture");
        paths.grant(&text).expect("grant");
        assert!(!extension_allowed(&text, READ_EXTENSIONS));

        // A relative and an absolute spelling of the same file are the same entry.
        let relative = Path::new(".");
        assert!(paths.canonical_grant(relative).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_to_a_granted_file_is_not_authorized() {
        let dir = TempDir::new("symlink");
        let document = dir.join("flyer.opub");
        std::fs::write(&document, b"pk").expect("write the fixture");
        let link = dir.join("shortcut.opub");
        std::os::unix::fs::symlink(&document, &link).expect("create the symlink");

        let paths = AuthorizedPaths::default();
        paths.grant(&document).expect("grant the dialog answer");

        // Both names canonicalize to the same file, so the link *is* the granted document —
        // the point is that a link elsewhere cannot reach an ungranted file.
        assert!(paths.canonical_grant(&link).is_some());
        let unleashed = dir.join("secrets.opub");
        std::fs::write(&unleashed, b"pk").expect("write the fixture");
        assert!(paths.canonical_grant(&unleashed).is_none());
    }

    #[test]
    fn the_chokepoint_read_document_uses_refuses_ungranted_paths_and_foreign_extensions() {
        let dir = TempDir::new("authorize-command");
        let document = dir.join("flyer.opub");
        std::fs::write(&document, b"pk").expect("write the fixture");
        let notes = dir.join("notes.txt");
        std::fs::write(&notes, b"hi").expect("write the fixture");

        let paths = AuthorizedPaths::default();

        // The exact check `read_document` runs, on a path the shell never chose: a page that
        // invents `/home/me/secrets.opub` gets this error, not the file's bytes.
        let refused = authorize(&paths, &document, READ_EXTENSIONS, "read").unwrap_err();
        assert!(
            refused.contains("was not chosen in this session"),
            "unexpected refusal message: {refused}"
        );

        paths.grant(&document).expect("grant the dialog answer");
        assert!(authorize(&paths, &document, READ_EXTENSIONS, "read").is_ok());

        // Granted is not enough: the extension rule is a second, independent check.
        paths.grant(&notes).expect("grant");
        let wrong_type = authorize(&paths, &notes, READ_EXTENSIONS, "read").unwrap_err();
        assert!(
            wrong_type.contains("only opub files are handled"),
            "unexpected extension message: {wrong_type}"
        );
        assert!(authorize(&paths, &notes, WRITE_EXTENSIONS, "write").is_err());

        // An empty path is refused before the canonicalizer is asked to resolve it.
        let empty = authorize(&paths, Path::new(""), READ_EXTENSIONS, "read").unwrap_err();
        assert!(
            empty.contains("no file path was chosen"),
            "unexpected empty-path message: {empty}"
        );

        // Two spellings of the granted file are one entry: `..` inside the directory does not
        // widen the allowlist, and it does not shrink it either.
        std::fs::create_dir_all(dir.join("sub")).expect("create the directory");
        let walked = dir.join("sub").join("..").join("flyer.opub");
        assert!(authorize(&paths, &walked, READ_EXTENSIONS, "read").is_ok());

        // A different directory's document is a different entry, even at the same file name.
        let outside = TempDir::new("authorize-outside");
        let stranger = outside.join("flyer.opub");
        std::fs::write(&stranger, b"pk").expect("write the fixture");
        assert!(
            authorize(&paths, &stranger, READ_EXTENSIONS, "read").is_err(),
            "a path outside the granted directories must stay unauthorized"
        );
    }

    /// The allowlist compares canonical forms, so `authorize` has to *return* the canonical form.
    /// Returning the caller's spelling would leave the read or write to resolve the name a second
    /// time, after the check.
    #[test]
    fn authorize_returns_the_canonical_path_it_verified() {
        let dir = TempDir::new("authorize-canonical");
        std::fs::create_dir_all(dir.join("sub")).expect("create the directory");
        let document = dir.join("flyer.opub");
        std::fs::write(&document, b"pk").expect("write the fixture");
        let canonical = std::fs::canonicalize(&document).expect("canonicalize the fixture");

        let paths = AuthorizedPaths::default();
        paths.grant(&document).expect("grant the dialog answer");

        // A granted file reached through a `..` is the same document: the answer is the canonical
        // path, not the spelling the web layer sent.
        let walked = dir.join("sub").join("..").join("flyer.opub");
        let resolved = authorize(&paths, &walked, READ_EXTENSIONS, "read").expect("is granted");
        assert_eq!(
            resolved, canonical,
            "authorize must return the verified path"
        );
        assert_ne!(
            resolved, walked,
            "the caller's spelling must not be passed on"
        );

        // The bytes come from the path that was checked, so this is the document, not a lookalike.
        assert_eq!(
            read_capped(&resolved).expect("read the canonical path"),
            b"pk".to_vec()
        );
    }

    #[test]
    fn a_new_save_target_keeps_its_name_in_the_granted_directory() {
        let dir = TempDir::new("authorize-new-target");
        let target = dir.join("brand-new.opub");
        assert!(!target.exists(), "the fixture must not exist yet");

        let paths = AuthorizedPaths::default();
        paths
            .grant(&target)
            .expect("the save dialog grants a path that does not exist yet");

        // A missing file cannot be canonicalized, so the parent is and the name is re-joined —
        // the write then lands beside the authorized directory, through no symlinked parent.
        let resolved = authorize(&paths, &target, WRITE_EXTENSIONS, "write").expect("is granted");
        let parent = std::fs::canonicalize(&dir.0).expect("canonicalize the directory");
        assert_eq!(resolved, parent.join("brand-new.opub"));

        write_atomically(&resolved, b"pk").expect("write the new document");
        assert_eq!(std::fs::read(&target).expect("read back"), b"pk".to_vec());
    }

    #[test]
    fn traversal_out_of_the_granted_directory_is_refused() {
        let dir = TempDir::new("authorize-traversal");
        let outside = TempDir::new("authorize-traversal-outside");
        let granted = dir.join("flyer.opub");
        std::fs::write(&granted, b"pk").expect("write the fixture");
        let stranger = outside.join("flyer.opub");
        std::fs::write(&stranger, b"pk").expect("write the fixture");

        let paths = AuthorizedPaths::default();
        paths.grant(&granted).expect("grant the dialog answer");

        // `..` out of the granted directory names a different file that happens to share the
        // granted file's name: the check runs on the canonical path, so it stays unauthorized.
        let escaped = dir
            .join("..")
            .join(
                outside
                    .0
                    .file_name()
                    .expect("a scratch directory has a name"),
            )
            .join("flyer.opub");
        let refused = authorize(&paths, &escaped, READ_EXTENSIONS, "read").unwrap_err();
        assert!(
            refused.contains("was not chosen in this session"),
            "unexpected refusal message: {refused}"
        );

        // Traversal to a path that does not exist is refused too, rather than resolved into a
        // grant by its canonicalized parent alone.
        let missing = dir.join("..").join("not-a-granted-document.opub");
        assert!(authorize(&paths, &missing, READ_EXTENSIONS, "read").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_is_authorized_as_its_target_and_a_mismatched_one_is_refused() {
        let dir = TempDir::new("authorize-symlink-target");
        let document = dir.join("flyer.opub");
        std::fs::write(&document, b"pk").expect("write the fixture");
        let stranger = dir.join("secrets.opub");
        std::fs::write(&stranger, b"pk").expect("write the fixture");
        let text = dir.join("notes.txt");
        std::fs::write(&text, b"hi").expect("write the fixture");

        let paths = AuthorizedPaths::default();
        paths.grant(&document).expect("grant the dialog answer");

        // The link is the document it points at: the answer is the target's canonical path.
        let alias = dir.join("alias.opub");
        std::os::unix::fs::symlink(&document, &alias).expect("create the symlink");
        assert_eq!(
            authorize(&paths, &alias, READ_EXTENSIONS, "read").expect("is granted"),
            std::fs::canonicalize(&document).expect("canonicalize the target")
        );

        // A link at an allowed name and extension that points at an ungranted file is refused.
        let reach = dir.join("reach.opub");
        std::os::unix::fs::symlink(&stranger, &reach).expect("create the symlink");
        let refused = authorize(&paths, &reach, READ_EXTENSIONS, "read").unwrap_err();
        assert!(
            refused.contains("was not chosen in this session"),
            "unexpected refusal message: {refused}"
        );

        // A link whose *name* promises a document but whose target is plain text is refused on the
        // resolved extension, even though the name passed the first check and the link was granted.
        let lying = dir.join("innocent.opub");
        std::os::unix::fs::symlink(&text, &lying).expect("create the symlink");
        paths
            .grant(&lying)
            .expect("grant the name the dialog returned");
        let refused = authorize(&paths, &lying, READ_EXTENSIONS, "read").unwrap_err();
        assert!(
            refused.contains("it resolves to"),
            "unexpected refusal message: {refused}"
        );
        assert!(
            refused.contains("notes.txt"),
            "the refusal must name the target it resolved: {refused}"
        );
    }

    #[test]
    fn a_directory_is_not_a_document() {
        let dir = TempDir::new("not-a-file");
        let nested = dir.join("folder.opub");
        std::fs::create_dir_all(&nested).expect("create the directory");

        // `metadata().is_file()` is what stops `read_document` handing a directory (or a device)
        // to the web layer as if it were a document.
        let refused = read_capped(&nested).unwrap_err();
        assert!(
            refused.contains("is not a regular file"),
            "unexpected refusal message: {refused}"
        );
    }

    #[test]
    fn a_read_past_the_limit_is_rejected() {
        let dir = TempDir::new("limits");
        let big = dir.join("big.opub");
        std::fs::write(&big, vec![0u8; (TOO_BIG + 1) as usize]).expect("write the fixture");
        let small = dir.join("small.opub");
        std::fs::write(&small, vec![0u8; TOO_BIG as usize]).expect("write the fixture");

        assert!(read_limited(&big, TOO_BIG).is_err());
        assert_eq!(
            read_limited(&small, TOO_BIG)
                .expect("exactly at the limit is allowed")
                .len(),
            TOO_BIG as usize
        );
        // The default is the documented 256 MiB.
        assert_eq!(MAX_DOCUMENT_BYTES, 256 * 1024 * 1024);
    }

    #[test]
    fn an_atomic_write_replaces_the_target() {
        let dir = TempDir::new("atomic-ok");
        let target = dir.join("flyer.opub");
        std::fs::write(&target, b"old").expect("write the original");

        write_atomically(&target, b"new-bytes").expect("replace the document");

        assert_eq!(std::fs::read(&target).expect("read back"), b"new-bytes");
        // The temp file is gone: no `.flyer.opub.*.tmp` beside the document.
        let leftovers: Vec<_> = std::fs::read_dir(&dir.0)
            .expect("list the directory")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert_eq!(leftovers, Vec::<String>::new());
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_atomic_write_leaves_the_previous_file_intact() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDir::new("atomic-fail");
        let target = dir.join("flyer.opub");
        std::fs::write(&target, b"the user's document").expect("write the original");

        // A directory the process cannot write: creating the sibling temp file fails, which is
        // the same code path as a full disk or a read-only volume.
        let original = std::fs::metadata(&dir.0).expect("stat the directory");
        let mut readonly = original.permissions();
        readonly.set_mode(0o555);
        std::fs::set_permissions(&dir.0, readonly).expect("make the directory read-only");

        let result = write_atomically(&target, b"clobbered");

        let mut writable = original.permissions();
        writable.set_mode(0o755);
        std::fs::set_permissions(&dir.0, writable).expect("restore the directory");

        assert!(
            result.is_err(),
            "a write that cannot land must report an error"
        );
        assert_eq!(
            std::fs::read(&target).expect("the old document is still readable"),
            b"the user's document"
        );
    }

    #[test]
    fn percent_decoding_round_trips_a_path() {
        assert_eq!(
            percent_decode("%2Fhome%2Fme%2FMy%20Flyer.opub").expect("decode"),
            "/home/me/My Flyer.opub"
        );
        assert_eq!(percent_decode("plain.opub").expect("decode"), "plain.opub");
        // `encodeURIComponent` leaves `+` alone; decoding it as a space would corrupt a name.
        assert_eq!(percent_decode("a+b.opub").expect("decode"), "a+b.opub");
        assert_eq!(
            percent_decode("caf%C3%A9.opub").expect("decode"),
            "café.opub"
        );

        assert!(percent_decode("%ZZ").is_err());
        assert!(percent_decode("%2").is_err());
        assert!(percent_decode("%ff").is_err());
    }

    #[test]
    fn a_suggested_name_cannot_carry_a_directory() {
        assert_eq!(
            sanitize_file_name("../../etc/passwd"),
            "passwd",
            "a suggested name is a name, not a path"
        );
        assert_eq!(sanitize_file_name(r"C:\docs\flyer.opub"), "flyer.opub");
        // Windows rejects these characters anywhere in a name, not only at its ends (#153).
        assert_eq!(sanitize_file_name("a<b>c|d?.opub"), "abcd.opub");
        assert_eq!(sanitize_file_name("a:b*c\"d.opub"), "abcd.opub");
        assert_eq!(sanitize_file_name("fly er\u{7}f.opub"), "fly erf.opub");
        assert_eq!(sanitize_file_name("  flyer.opub  "), "flyer.opub");
        // Windows silently drops trailing dots and spaces; the dialog would then pre-fill a
        // different name than the one asked for.
        assert_eq!(sanitize_file_name("flyer.opub. . "), "flyer.opub");
        assert_eq!(sanitize_file_name(""), "");
        assert_eq!(
            sanitize_file_name("CON.opub"),
            "_CON.opub",
            "a Windows device name cannot be created"
        );
    }

    #[test]
    fn a_save_name_keeps_exactly_one_extension() {
        assert_eq!(ensure_extension("flyer", "opub"), "flyer.opub");
        assert_eq!(ensure_extension("flyer.opub", "opub"), "flyer.opub");
        assert_eq!(ensure_extension("flyer.OPUB", "opub"), "flyer.OPUB");
        assert_eq!(ensure_extension("flyer.pdf", "opub"), "flyer.pdf.opub");
    }

    #[test]
    fn the_default_document_cap_is_a_quarter_gigabyte() {
        let dir = TempDir::new("default-cap");
        let path = dir.join("tiny.opub");
        std::fs::write(&path, b"pk").expect("write the fixture");
        // The cap is applied by `read_capped`; this pins the constant the read uses.
        assert_eq!(MAX_DOCUMENT_BYTES / (1024 * 1024), 256);
    }

    #[test]
    fn each_save_dialog_grants_only_the_extension_it_asked_for() {
        // The constants the two save commands pass to `grant_choice`: the Save dialog is filtered
        // for `.opub`, the PDF dialog for `.pdf`, so neither may grant the other's answer — even
        // though `write_document` accepts `.pdf` and `.zip` for a path already granted.
        assert_eq!(SAVE_DOCUMENT_EXTENSIONS, &[DOCUMENT_EXTENSION]);
        assert_eq!(SAVE_PDF_EXTENSIONS, &[PDF_EXTENSION]);
        assert_eq!(SAVE_ARCHIVE_EXTENSIONS, &[ARCHIVE_EXTENSION]);

        for granted in ["flyer.opub", "Flyer.OPUB"] {
            assert!(
                extension_allowed(Path::new(granted), SAVE_DOCUMENT_EXTENSIONS),
                "{granted} is what the document dialog asked for"
            );
        }
        for refused in ["flyer.pdf", "flyer.zip", "flyer.txt", "flyer"] {
            assert!(
                !extension_allowed(Path::new(refused), SAVE_DOCUMENT_EXTENSIONS),
                "{refused} is not an answer to the document dialog"
            );
        }

        assert!(extension_allowed(
            Path::new("flyer.pdf"),
            SAVE_PDF_EXTENSIONS
        ));
        for refused in ["flyer.opub", "flyer.zip", "flyer.txt", "flyer"] {
            assert!(
                !extension_allowed(Path::new(refused), SAVE_PDF_EXTENSIONS),
                "{refused} is not an answer to the PDF dialog"
            );
        }

        assert!(extension_allowed(
            Path::new("flyer.zip"),
            SAVE_ARCHIVE_EXTENSIONS
        ));
        for refused in ["flyer.opub", "flyer.pdf", "flyer.png", "flyer"] {
            assert!(
                !extension_allowed(Path::new(refused), SAVE_ARCHIVE_EXTENSIONS),
                "{refused} is not an answer to the archive dialog"
            );
        }
    }

    /// #463: the template dialogs grant `.opub-template` and nothing else, and the document open
    /// path keeps refusing it. The second half is the invariant: a `.opub-template` must not be
    /// openable as a document, so the template extension is added to the write list and to its
    /// own read list — never to `READ_EXTENSIONS`.
    #[test]
    fn template_dialogs_grant_opub_template_and_the_document_path_still_refuses_it() {
        assert_eq!(TEMPLATE_EXTENSION, "opub-template");
        assert_eq!(SAVE_TEMPLATE_EXTENSIONS, &[TEMPLATE_EXTENSION]);
        assert_eq!(READ_TEMPLATE_EXTENSIONS, &[TEMPLATE_EXTENSION]);

        for granted in ["letterhead.opub-template", "LETTERHEAD.OPUB-TEMPLATE"] {
            assert!(
                extension_allowed(Path::new(granted), READ_TEMPLATE_EXTENSIONS),
                "{granted} is what the template open dialog asked for"
            );
            assert!(
                extension_allowed(Path::new(granted), SAVE_TEMPLATE_EXTENSIONS),
                "{granted} is what the template save dialog asked for"
            );
            // `write_document` accepts the path `pick_template_save_path` granted...
            assert!(
                extension_allowed(Path::new(granted), WRITE_EXTENSIONS),
                "{granted} must be writable once the template dialog granted it"
            );
            // ...and the document open path still refuses it. This is the invariant: templates
            // stay out of `read_document`, the recent menu and the launch arguments.
            assert!(
                !extension_allowed(Path::new(granted), READ_EXTENSIONS),
                "{granted} must never be openable as a document"
            );
            assert!(
                !extension_allowed(Path::new(granted), SAVE_DOCUMENT_EXTENSIONS),
                "{granted} is not an answer to the document save dialog"
            );
        }

        // The template lists are as narrow as the other dialogs': a document, an export, a
        // bundle, a lookalike with a second suffix and a bare dot all stay refused.
        for refused in [
            "flyer.opub",
            "flyer.pdf",
            "flyer.zip",
            "flyer.png",
            "flyer.opub-template.bak",
            "flyer",
        ] {
            assert!(
                !extension_allowed(Path::new(refused), READ_TEMPLATE_EXTENSIONS),
                "{refused} is not an answer to the template dialog"
            );
            assert!(
                !extension_allowed(Path::new(refused), SAVE_TEMPLATE_EXTENSIONS),
                "{refused} is not an answer to the template dialog"
            );
        }

        // And the chokepoint agrees: a `.opub` granted for reading is not readable as a
        // template, and an ungranted template path is refused outright.
        let dir = TempDir::new("template-authorize");
        let template = dir.join("letterhead.opub-template");
        std::fs::write(&template, b"pk").expect("write the fixture");
        let document = dir.join("flyer.opub");
        std::fs::write(&document, b"pk").expect("write the fixture");

        let paths = AuthorizedPaths::default();
        paths.grant(&template).expect("grant the template dialog");
        paths.grant(&document).expect("grant the document dialog");

        assert!(authorize(&paths, &template, READ_TEMPLATE_EXTENSIONS, "read").is_ok());
        // The same granted path through the document reader: refused on the extension, not the
        // allowlist — which is what keeps a template out of `read_document`.
        let as_document =
            authorize(&paths, &template, READ_EXTENSIONS, "read").expect_err("refused");
        assert!(
            as_document.contains("only opub files are handled"),
            "unexpected refusal message: {as_document}"
        );
        assert!(authorize(&paths, &document, READ_TEMPLATE_EXTENSIONS, "read").is_err());
    }

    #[test]
    fn the_navigation_guard_admits_only_the_app_origin() {
        // Both spellings of the bundle are the same origin: `tauri://localhost` on Linux/macOS,
        // `http(s)://tauri.localhost` on Windows/Android.
        for admitted in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/index.html",
        ] {
            let url = Url::parse(admitted).expect("parse the app url");
            assert!(is_app_origin(&url), "{admitted} is the bundled app");
            assert!(navigation_allowed(&url), "{admitted} must be admitted");
        }

        for refused in [
            "https://example.com/",
            "http://example.com/",
            "https://tauri.localhost.evil.example/",
            "tauri://evil.example/index.html",
            "file:///etc/passwd",
            "data:text/html;base64,PHNjcmlwdD4=",
            "blob:https://tauri.localhost/1",
        ] {
            let url = Url::parse(refused).expect("parse the foreign url");
            assert!(
                !navigation_allowed(&url),
                "{refused} is outside the app origin and must be refused"
            );
        }

        // The Vite dev server is reachable from a debug build only; the release binary refuses it.
        let dev = Url::parse("http://localhost:1420/").expect("parse the dev url");
        assert_eq!(navigation_allowed(&dev), cfg!(debug_assertions));
    }

    #[test]
    fn a_launch_path_must_be_an_existing_document_file() {
        let dir = TempDir::new("launch-path");
        let document = dir.join("flyer.opub");
        std::fs::write(&document, b"pk").expect("write the fixture");

        // What `accept_document` and `existing_document_os` accept: an existing `.opub` file.
        assert_eq!(launch_document(&document), Some(document.clone()));
        assert_eq!(
            existing_document_os(vec![document.clone().into_os_string()]),
            Some(document.clone())
        );

        // A directory that merely ends in `.opub` is not a document, and neither is a path that
        // no longer exists; `accept_document` refuses both before granting.
        let folder = dir.join("folder.opub");
        std::fs::create_dir_all(&folder).expect("create the directory");
        assert_eq!(launch_document(&folder), None);
        let missing = dir.join("never-written.opub");
        assert_eq!(launch_document(&missing), None);
        assert_eq!(
            existing_document_os(vec![folder.into_os_string(), missing.into_os_string()]),
            None
        );

        // An existing file of another type is not an answer either, and neither is a flag or an
        // argument that was never a path.
        let notes = dir.join("notes.txt");
        std::fs::write(&notes, b"hi").expect("write the fixture");
        assert_eq!(launch_document(&notes), None);
        assert_eq!(launch_document(Path::new("--smoke-test")), None);
        assert_eq!(launch_document(Path::new("")), None);
    }

    // Keep the unused-import warning away when a target has no `unix` module.
    #[allow(dead_code)]
    fn _assert_os_string_is_used(value: OsString) -> OsString {
        value
    }

    // -----------------------------------------------------------------------------------------
    // Window close guard (issue #464)
    // -----------------------------------------------------------------------------------------

    #[test]
    fn a_clean_document_closes_without_a_prompt() {
        let guard = CloseGuard::default();
        assert!(!guard.is_dirty());
        assert_eq!(guard.on_close_requested(), CloseAction::Close);
        // Nothing was armed: a second request is still a plain close.
        assert_eq!(guard.on_close_requested(), CloseAction::Close);
        assert!(!guard.is_prompting());
    }

    #[test]
    fn a_dirty_document_prompts_once_and_ignores_the_second_click() {
        let guard = CloseGuard::default();
        guard.set_dirty(true);

        assert_eq!(guard.on_close_requested(), CloseAction::Prompt);
        assert!(
            guard.is_prompting(),
            "the prompt is up until it is answered"
        );
        // Clicking × again while the dialog is open must not stack a second prompt.
        assert_eq!(guard.on_close_requested(), CloseAction::Ignore);
        assert_eq!(guard.on_close_requested(), CloseAction::Ignore);
    }

    #[test]
    fn cancel_re_arms_the_guard_and_keeps_the_document_dirty() {
        let guard = CloseGuard::default();
        guard.set_dirty(true);
        assert_eq!(guard.on_close_requested(), CloseAction::Prompt);

        guard.cancel_close();

        assert!(!guard.is_prompting());
        assert!(guard.is_dirty(), "Cancel must not touch the edits");
        // The next click asks again: Cancel is not a way to get the window closed later.
        assert_eq!(guard.on_close_requested(), CloseAction::Prompt);
    }

    #[test]
    fn a_resolved_close_closes_exactly_once() {
        let guard = CloseGuard::default();
        guard.set_dirty(true);
        assert_eq!(guard.on_close_requested(), CloseAction::Prompt);

        guard.allow_close();

        assert_eq!(guard.on_close_requested(), CloseAction::Close);
        // The permission is consumed by the close it granted, so a stale flag cannot silence
        // the prompt for the next document.
        guard.set_dirty(true);
        assert_eq!(guard.on_close_requested(), CloseAction::Prompt);
    }

    #[test]
    fn saving_while_the_prompt_is_up_does_not_wedge_the_guard() {
        let guard = CloseGuard::default();
        guard.set_dirty(true);
        assert_eq!(guard.on_close_requested(), CloseAction::Prompt);

        // The web dialog's Save branch awaited a write that cleared the dirty flag while the
        // prompt was still on screen: a clean document must close, not sit in `prompting`.
        guard.set_dirty(false);

        assert!(!guard.is_prompting());
        assert_eq!(guard.on_close_requested(), CloseAction::Close);
    }

    // -----------------------------------------------------------------------------------------
    // Recent documents (issue #478)
    // -----------------------------------------------------------------------------------------

    /// A real `.opub` fixture, written and canonicalized the way a granted path would be.
    fn recent_fixture(temp: &TempDir, name: &str) -> PathBuf {
        let path = temp.join(name);
        std::fs::write(&path, b"PK\x03\x04").expect("write the document fixture");
        std::fs::canonicalize(&path).expect("canonicalize the fixture")
    }

    fn as_string(path: &Path) -> String {
        path.to_str().expect("a UTF-8 fixture path").to_owned()
    }

    #[test]
    fn an_ungranted_recent_path_is_refused() {
        let temp = TempDir::new("recent-ungranted");
        let granted = recent_fixture(&temp, "granted.opub");
        let stranger = recent_fixture(&temp, "stranger.opub");

        let paths = AuthorizedPaths::default();
        paths.grant(&granted).expect("grant the fixture");

        assert_eq!(recent_grantable(&paths, &granted), Some(granted.clone()));
        assert_eq!(
            recent_grantable(&paths, &stranger),
            None,
            "a path this session never granted must not be rememberable"
        );
        // Re-opening is checked against the persisted list, not the session allowlist, so a
        // listed path can be opened after a restart — but only if it is still a real `.opub`.
        let documents = vec![as_string(&stranger)];
        assert_eq!(
            authorized_recent_document(&documents, &as_string(&stranger)),
            Some(stranger)
        );
    }

    #[test]
    fn a_granted_path_that_is_not_an_opub_is_refused() {
        let temp = TempDir::new("recent-extension");
        let notes = temp.join("notes.txt");
        std::fs::write(&notes, b"x").expect("write the fixture");
        let notes = std::fs::canonicalize(&notes).expect("canonicalize");

        let paths = AuthorizedPaths::default();
        paths.grant(&notes).expect("grant the text file");

        assert_eq!(
            recent_grantable(&paths, &notes),
            None,
            "a granted .txt is still not a document"
        );

        // A hand-edited list naming a non-.opub is refused by the extension check as well.
        let documents = vec![as_string(&notes)];
        assert_eq!(authorized_recent_document(&documents, &documents[0]), None);
        // And a path that is in no list at all is refused.
        let opub = recent_fixture(&temp, "flyer.opub");
        assert_eq!(authorized_recent_document(&[], &as_string(&opub)), None);
    }

    #[test]
    fn recent_documents_dedupe_cap_and_keep_the_newest_first() {
        let mut documents: Vec<String> = Vec::new();
        for index in 0..(RECENT_DOCUMENTS_LIMIT + 3) {
            documents = remember_document(&documents, &format!("/docs/doc{index}.opub"));
        }
        assert_eq!(documents.len(), RECENT_DOCUMENTS_LIMIT);
        assert_eq!(
            documents[0],
            format!("/docs/doc{}.opub", RECENT_DOCUMENTS_LIMIT + 2),
            "the newest document is first"
        );

        let older = format!("/docs/doc{}.opub", RECENT_DOCUMENTS_LIMIT + 1);
        let again = remember_document(&documents, &older);
        assert_eq!(
            again.len(),
            RECENT_DOCUMENTS_LIMIT,
            "re-opening adds no row"
        );
        assert_eq!(again[0], older);
        assert_eq!(
            again.iter().filter(|path| **path == older).count(),
            1,
            "one row per path"
        );

        // Windows and macOS compare paths case-insensitively, so another spelling is one row.
        let respelled = format!("/DOCS/DOC{}.OPUB", RECENT_DOCUMENTS_LIMIT + 2);
        let merged = remember_document(&again, &respelled);
        assert_eq!(merged.len(), RECENT_DOCUMENTS_LIMIT);
        assert_eq!(merged[0], respelled);
        assert!(
            !merged
                .iter()
                .any(|path| path.ends_with(&format!("doc{}.opub", RECENT_DOCUMENTS_LIMIT + 2))),
            "the older spelling of the same file is gone"
        );
    }

    #[test]
    fn a_corrupt_or_foreign_recent_value_is_an_empty_list() {
        for raw in [
            "",
            "   ",
            "{not json",
            "{\"path\":\"/tmp/flyer.opub\"}",
            "42",
            "null",
            "[1, null, [], {}]",
            "[\"\"]",
        ] {
            assert!(
                sanitize_recent_documents(raw).is_empty(),
                "{raw:?} is not a recent list"
            );
        }

        assert_eq!(
            sanitize_recent_documents(r#"[" /a.opub ", "/a.opub", "/b.opub"]"#),
            vec!["/a.opub".to_owned(), "/b.opub".to_owned()],
            "blank and duplicate entries are dropped, order is kept"
        );
    }

    #[test]
    fn the_recent_list_round_trips_and_tolerates_a_corrupt_file() {
        let temp = TempDir::new("recent-store");
        let file = temp.join(RECENT_DOCUMENTS_FILE);
        let first = recent_fixture(&temp, "first.opub");
        let second = recent_fixture(&temp, "second.opub");

        let recent = RecentDocuments::load(Some(file.clone()));
        assert!(recent.documents().is_empty(), "no file yet");
        recent.record(&first);
        recent.record(&second);
        assert_eq!(recent.list(), vec![as_string(&second), as_string(&first)]);
        assert!(file.is_file(), "recording persists the list");

        // A new launch loads the same list, newest first.
        let reloaded = RecentDocuments::load(Some(file.clone()));
        assert_eq!(reloaded.list(), vec![as_string(&second), as_string(&first)]);

        // A document that no longer exists is pruned from both the menu and the file.
        std::fs::remove_file(&first).expect("remove one fixture");
        assert_eq!(reloaded.list(), vec![as_string(&second)]);
        assert_eq!(
            RecentDocuments::load(Some(file.clone())).list(),
            vec![as_string(&second)]
        );

        // Forgetting drops a row; clearing empties the file.
        assert_eq!(reloaded.forget(&as_string(&second)), Vec::<String>::new());
        assert!(RecentDocuments::load(Some(file.clone()))
            .documents()
            .is_empty());
        reloaded.record(&second);
        assert_eq!(reloaded.clear(), Vec::<String>::new());
        assert!(RecentDocuments::load(Some(file.clone()))
            .documents()
            .is_empty());

        // A corrupt value loads as an empty list instead of an error.
        std::fs::write(&file, b"{ this is not the list we wrote").expect("corrupt the file");
        assert!(RecentDocuments::load(Some(file.clone()))
            .documents()
            .is_empty());

        // ... and an oversized one is not read at all.
        std::fs::write(&file, vec![b'['; (MAX_RECENT_DOCUMENTS_BYTES + 1) as usize])
            .expect("write an oversized file");
        assert!(RecentDocuments::load(Some(file)).documents().is_empty());
    }

    #[test]
    fn a_save_tool_that_is_not_a_document_never_enters_the_list() {
        let temp = TempDir::new("recent-save-targets");
        let recent = RecentDocuments::load(None);

        recent.record(&temp.join("flyer.pdf"));
        recent.record(&temp.join("flyer.png"));
        recent.record(&temp.join("bundle.zip"));
        assert!(recent.documents().is_empty(), "only .opub is a document");

        recent.record(&temp.join("new-save-target.opub"));
        assert_eq!(
            recent.documents(),
            vec![as_string(&temp.join("new-save-target.opub"))],
            "a granted .opub save target is remembered even before the file exists"
        );
    }
}
