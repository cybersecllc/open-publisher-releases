# Keyboard & Pointer Map

What every key and pointer gesture does in the editor **today**, and the file:line that implements it.

Verified against `main` @ `75100dd` (2026-12-26), after the toolbar consolidation of #582 — the
five view flags moved inside one `View ▾` disclosure and Find, spelling, the shortcut list and the
Brand Kit inside one `Tools ▾` menu, with no binding added or removed. Earlier revisions were
derived from the source at `8f5e43c` (2026-12-22), after the text-editing overlay (`#75`) and the
insert menu (`#27`) landed; the tables are re-derived from the source rather than carried forward.
Line numbers are pinned to `75100dd`; every symbol named below is greppable, so
`grep -n "matchEditingShortcut" apps/web/src/editing/shortcuts.ts` re-derives the citation if the
lines have moved.

The `Space`+drag pan and the `Mod+G` / `Mod+Shift+G` Group / Ungroup rows are #217: same page, same
sources, with their line numbers taken from that branch rather than from `8f5e43c`.

## Cheat sheet

The one-screen version: the keys worth memorising, in five groups. Every row is copied by hand from
the detailed tables below — those rows stay the source of truth, and `tests/docs-shortcuts.test.ts`
fails if a row here stops matching one there. Pointer gestures are not repeated here; the detail
tables list them, and accessibility gaps are recorded in [`ACCESSIBILITY.md`](./ACCESSIBILITY.md).

### Edit

| Keys | Action |
| --- | --- |
| `Mod+Z` | Undo |
| `Mod+Shift+Z`, `Ctrl/Cmd+Y` | Redo |
| `Mod+C` | Copy |
| `Mod+X` | Cut |
| `Mod+V` | Paste |
| `Mod+A` | Select all objects on the page |
| `Mod+F` | Find in the document |
| `Mod+H` | Find and replace in the document |
| `Mod+D` | Duplicate in place |
| `Mod+G` | Group |
| `Mod+Shift+G` | Ungroup |
| `Delete`, `Backspace` | Delete selection |
| `Escape` | Clear the selection |
| `←` `→` `↑` `↓` | Nudge 1 pt |
| `Shift+Arrow` | Nudge 10 pt |
| `Tab`, `Shift+Tab` | Select the next / previous object on the page |
| `Enter`, `F2` | Edit the selected text frame |

### View

| Keys | Action |
| --- | --- |
| `Space`+drag | Pan |
| `Mod+=`, `Mod++` | Zoom in, stepped |
| `Mod+-` | Zoom out, stepped |
| `Mod+0` | Zoom to 100 % |
| `W` | Preview Mode: show only the page, with the editor chrome hidden |

Fit page, fit width and the preset menu are pointer-only (status-bar buttons); the zoom chords above
drive the same stops, and the detail table records each row's status.

### File

| Keys | Action |
| --- | --- |
| `Mod+O` | Open `.opub` |
| `Mod+S` | Save `.opub` |
| `Mod+Shift+S` | Save as |
| `Mod+P` | Print |
| `Escape` | Cancel the Export dialog |

### Tools

| Keys | Action |
| --- | --- |
| `Enter` or `Escape` | Leave crop mode |

### Guides

| Keys | Action |
| --- | --- |
| `Enter`, `Space` | Create a guide at the page centre |
| `←` `→` `↑` `↓` | Move the focused guide 1 pt |
| `Shift+Arrow` | Move the focused guide 10 pt |
| `Delete`, `Backspace` | Delete the focused guide |

### Text

While the caret is in a text frame — entered by double-clicking the frame, which has no chord — the
overlay `<textarea>` owns typing and the keys below. `Mod+A`, `Mod+C`, `Mod+X` and `Mod+V` stay the
browser's own text-editing keys there: the editor yields them on purpose
(`shortcuts.ts:114`).

| Keys | Action |
| --- | --- |
| `←` `→` `↑` `↓` | Move the caret |
| `Shift+Arrow` | Extend the selection |
| `Home`, `End` | Jump to line start / end |
| `Escape` | Commit the text edit |

The Insert menu (Text frame, Image, Rectangle, Ellipse, Line, Arrow, Polygon, Star, Table) is a
button on the toolbar, not a modal tool: it has no chord, and each item is a native `menuitem`
button, so `Tab` + `Enter` reaches it. Crop mode is entered from the image inspector, not by a
chord.

## How to read the status column

- **Implemented** — a handler exists and the action runs.
- **Pointer only** — the capability works, but no key is bound to it.
- **Not implemented** — no handler anywhere in `apps/` or `packages/`; pressing the key does nothing
  the browser would not do anyway.

`Mod` means `Cmd` on macOS and `Ctrl` elsewhere. The matcher accepts either and never a mix
(`apps/web/src/editing/shortcuts.ts:109`).

**Text entry wins.** While focus is in a `<textarea>`, a text-ish `<input>`, a `<select>`,
a `contenteditable` or an ARIA `textbox`/`searchbox`, the editor yields the keys that field owns —
`z x c v a Backspace Delete` — so native typing, undo and selection keep working
(`shortcuts.ts:114`, `isTextEntryTarget` at `shortcuts.ts:80`). `Escape` and `Ctrl/Cmd+Y` still
reach the editor. Anything with `Alt` is left alone: menu accelerators own those
(`shortcuts.ts:112`).

There are three window-level `keydown` listeners, and they are disjoint by design:

| Listener | Mounted by | Handles |
| --- | --- | --- |
| Editing actions | `EditingLayer` (`apps/web/src/editing/EditingLayer.tsx:89`) | the `SHORTCUT_TABLE` rows below |
| File open/save/print | `OpubIo` (`apps/web/src/components/OpubIo.tsx:42`) | `Mod+O`, `Mod+S`, `Mod+Shift+S`, `Mod+P` |
| Nudge / Escape on the canvas | `Pasteboard` (`apps/web/src/components/Pasteboard.tsx:286`) | arrow keys, `Escape`, and whether `Space` is held (the pan modifier) |

`PageCanvas` adds a fourth while crop mode is active, `ExportDialog` a fifth while the dialog is
open, and `TextEditingOverlay` a sixth scoped to its `<textarea>` while a text frame is being edited
(both dialog and overlay listeners are scoped, see their rows).

## History

| Action | Binding | Status | Implementation |
| --- | --- | --- | --- |
| Undo | `Mod+Z` | Implemented | `shortcuts.ts:119` → `undo()` at `apps/web/src/editing/editor.ts:62` → `useDocumentStore.undo()` |
| Redo | `Mod+Shift+Z`, `Ctrl/Cmd+Y` | Implemented | `shortcuts.ts:117`, `shortcuts.ts:121` → `redo()` at `editor.ts:69` |
| Coalesce a drag or typing run into one undo step | — (implicit, 300 ms) | Implemented in the engine | `DEFAULT_COALESCE_WINDOW_MS` at `packages/core/src/commands.ts:1789`; every pointer-move fires one command and the engine merges the run |

## Find and replace

Find & Replace is a non-modal dialog: the page stays visible, so `Next` / `Prev` can move the view to
the page that paints the match and select the frame it is in. Only story run text is searched — never
object ids, style names or table cells — and a story painted by a locked frame (or a frame inside a
locked group) is skipped and counted in the dialog rather than silently rewritten. `{{pageNumber}}`
and `{{pageCount}}` belong to the layout engine, so a query that would land inside one of those
tokens is not a match.

| Action | Binding | Status | Implementation |
| --- | --- | --- | --- |
| Find in the document | `Mod+F` | Implemented — opens the dialog on its find field; the counter reads "n of m", and typing has no other effect on the document | `matchEditingShortcut` → `find` (`apps/web/src/editing/shortcuts.ts`), opened by `runFindAction` at `apps/web/src/editing/EditingLayer.tsx` → `openFindReplace` on `apps/web/src/state/documentStore.ts`; matching is `findDocumentMatches` in `packages/core/src/findReplace.ts`, rendered by `apps/web/src/components/FindReplaceDialog.tsx` |
| Find and replace in the document | `Mod+H` | Implemented — the same dialog on its replace field; `Replace all` is ONE undo step because every story's `UpdateText` goes through `executeBatch` | `matchEditingShortcut` → `replace` → `runFindAction` → `openFindReplace("replace")`; `replaceMatch` / `replaceAllMatches` (`packages/core/src/findReplace.ts`) → `useDocumentStore.executeBatch` → `DocumentStore.executeBatch` (`packages/core/src/commands.ts`) |
| Close the dialog | `Escape`, or its close button | Implemented (only while the dialog is open) — focus returns to the page pane, and while focus is in a text field the dialog's own inputs keep their own keys | key handler on the dialog element in `apps/web/src/components/FindReplaceDialog.tsx` |

## Clipboard and objects

| Action | Binding | Status | Implementation |
| --- | --- | --- | --- |
| Copy | `Mod+C` | Implemented | `copySelection()` at `editor.ts:96`; serialization in `apps/web/src/editing/clipboard.ts:196` (`serializeObjectsForClipboard`) |
| Cut | `Mod+X` | Implemented | `cutSelection()` at `editor.ts:122` — copy, then `deleteSelection()` as one undoable command |
| Paste | `Mod+V` | Implemented | `pasteFromClipboard()` at `editor.ts:161`; parse at `clipboard.ts:224`, insert at `clipboard.ts:318` |
| Duplicate in place | `Mod+D` | Implemented | `duplicateSelection()` at `editor.ts:174` — pastes an offset copy as one `AddObjects` |
| Delete selection | `Delete`, `Backspace` | Implemented | `deleteSelection()` at `editor.ts:190` → `DeleteObjects` (`packages/core/src/commands.ts:215`) |
| Select all objects on the page | `Mod+A` | Implemented — every visible, unlocked object on the active page, topmost first; a locked object, and a child of a locked group, stay out of the run | `matchEditingShortcut` → `selectAll` (`shortcuts.ts`), run by `EditingLayer` → `selectAll()` at `apps/web/src/editing/editor.ts` → `selectAllIds` (`apps/web/src/selection/selectAll.ts`). A text field owns `Mod+A`, so the same chord selects the frame's text inside `TextEditingOverlay` (`shortcuts.ts` `TEXT_ENTRY_OWNED_KEYS`) |
| Group | `Mod+G` | Implemented | `matchEditingShortcut` → `group` (`shortcuts.ts:154`), run by `runGroupingAction` at `apps/web/src/editing/EditingLayer.tsx:20` → `groupObjectsCommand` (`apps/web/src/selection/objectActions.ts:103`) → `GroupObjects` (`packages/core/src/commands.ts:375`); the same command the Inspector's Arrange button builds (`Inspector.tsx:415-423`, `:547-558`) |
| Ungroup | `Mod+Shift+G` | Implemented | `matchEditingShortcut` → `ungroup` (`shortcuts.ts:135`), run by `runGroupingAction` → `ungroupObjectsCommand` (`objectActions.ts:109`) → `UngroupObjects` (`packages/core/src/commands.ts:390`); the new group is selected so a second press takes it apart |
| Bring to front / forward / backward / send to back, lock | no chord — the same Arrange panel | Implemented (pointer, or `Tab` + `Enter` on the buttons) | `zOrderCommand` and `setObjectLockedCommand` at `objectActions.ts:83-101`; buttons `Inspector.tsx:504-546`, handlers `:405-418`. `SetObjectLocked` at `packages/core/src/commands.ts:357`; hit-testing honours `locked` (`apps/web/src/selection/objects.ts:76`) |
| Link two text frames | no chord — the Inspector's "Link" / "Break link" buttons | Implemented | `Inspector.tsx:271-272` → `linkFrames` / `unlinkFrames` at `apps/web/src/state/documentStore.ts:511-519`, which dispatch `LinkFrames` / `UnlinkFrames` (`packages/core/src/commands.ts:385`, `:392`); the overflow badge reads `hasOverflow` off the chain's last frame (`Inspector.tsx:283-294`) |
| Create an object (text frame, image, shape, table) | no chord — the toolbar's Insert menu | Implemented (pointer, or `Tab` + `Enter` on the menu's buttons) | `INSERT_ITEMS` at `apps/web/src/components/Toolbar.tsx:333-347`; the trigger at `:410-422`, the menu at `:426-428`, and each item dispatches one `CreateObject` (`:432-447`), an image carrying its `AssetEntry` in the same command |

## Selection, transform and nudge

| Action | Binding | Status | Implementation |
| --- | --- | --- | --- |
| Nudge 1 pt | `←` `→` `↑` `↓` | Implemented | `Pasteboard.tsx:263` with the step from `nudgeStep()` (`apps/web/src/selection/geometry.ts:254`) |
| Nudge 10 pt | `Shift+Arrow` | Implemented | Same listener; `nudgeStep(true)` returns 10 (`geometry.ts:254-256`) |
| Select the next / previous object on the page | `Tab`, `Shift+Tab` | Implemented — steps the page's visible objects in paint order; a press at either end leaves the pane so it is not a trap | `cycleSelection` at `apps/web/src/selection/canvasKeyboard.ts:52-73`, branch in `PageView.tsx`'s `onCanvasKeyDown`, active only while the canvas pane has focus and no text session is open (#40 A8) |
| Edit the selected text frame | `Enter`, `F2` | Implemented | `TEXT_EDIT_KEYS` branch in `PageView.tsx`'s `onCanvasKeyDown` → `beginTextEdit` |
| Click to select, `Shift`+click to toggle | left click / `Shift`+left click | Implemented | `Pasteboard.tsx:391-397` |
| Marquee (rubber-band) select | left-drag on empty page space | Implemented; `Shift` unions with the current selection | Start `Pasteboard.tsx:415-429`, draw `:456-472`, commit `:574-583` |
| Move an object (or the whole selection) | left-drag on a selected object | Implemented, snapped | `Pasteboard.tsx:483-508`; smart guides from `apps/web/src/selection/snapping.ts` |
| Resize from a handle | left-drag a `data-selection-handle` | Implemented | `Pasteboard.tsx:362-378` and `:510-538`; handles drawn in `apps/web/src/selection/SelectionOverlay.tsx:105-116` |
| Constrain resize to the aspect ratio | `Shift` while dragging a handle | Implemented | `resizeFrame(inner, point, event.shiftKey)` at `Pasteboard.tsx:511` |
| Rotate | left-drag `data-selection-rotate` | Implemented; `Shift` snaps | `Pasteboard.tsx:381-389` and `:541` |
| Resize from the keyboard | focus a handle with `Tab`, then `←` `→` `↑` `↓` (1 pt) or `Shift+Arrow` (10 pt) | Implemented — one `SetObjectGeometry` per press; the opposite edge is anchored | pure rule `apps/web/src/selection/handleKeyboard.ts`, wired by `SelectionOverlay.tsx` (#720 A8 handles half) |
| Rotate from the keyboard | focus the rotate handle with `Tab`, then `←`/`→` (1°) or `Shift+←`/`Shift+→` (15°) | Implemented — same command, wrapped into `(-180, 180]` | `nextRotationDeg` in `apps/web/src/selection/handleKeyboard.ts` (#720) |
| Cancel snapping for one gesture | hold `Ctrl`/`Cmd` while dragging | Implemented | `snapDuringDrag(..., event.ctrlKey \|\| event.metaKey)` at `Pasteboard.tsx`; `Alt`-drag duplicates instead (#272) |
| Duplicate an object and drag the copy | `Alt`+left-drag on a selected object | Implemented | `Pasteboard.tsx` duplicate gesture; one `AddObjects` at pointer-up (#272) |
| Clear the selection | `Escape` | Implemented | `clearSelection()` at `editor.ts:203`; `Pasteboard.tsx:258-261` does the same when the canvas has focus |
| Right-click context menu | secondary click | Implemented; `↑`/`↓`/`Home`/`End` walk the items, `Enter` runs one, `Escape` or a click away closes it | `onContextMenu` in `apps/web/src/components/Pasteboard.tsx` selects an unselected object first and opens `CanvasContextMenu.tsx`. Items call the same helpers as the toolbar and shortcuts — `duplicateSelection` / `deleteSelection` / clipboard in `apps/web/src/editing/editor.ts`, `zOrderCommand` / `groupObjectsCommand` / `ungroupObjectsCommand` / `setObjectLockedCommand` in `apps/web/src/selection/objectActions.ts` — so each is one undoable command. Enablement (Group 2+, Ungroup on a group, Replace image on an image, no edits when locked or inside a locked group) is `contextMenuAvailability` in `apps/web/src/selection/contextMenu.ts` (#201) |

## View: zoom and pan

| Action | Binding | Status | Implementation |
| --- | --- | --- | --- |
| Zoom in / out, continuous | `Mod`+wheel (or trackpad pinch) | Implemented, anchored at the cursor | `Pasteboard.tsx:232-234` |
| Zoom in, stepped | `Mod+=`, `Mod++` | Implemented — one stop up, the same step the status bar's `+` button takes; the listener's `preventDefault` keeps the browser/WebView2 page zoom out of it | `matchEditingShortcut` → `zoomIn` (`shortcuts.ts`), run by `runViewAction` in `EditingLayer.tsx` → `useDocumentStore.zoomIn()` (`apps/web/src/state/documentStore.ts`) |
| Zoom out, stepped | `Mod+-` | Implemented — the mirror row; `Shift+=` and `Shift+-` (`+` / `_`) match the same chords on a US layout | `matchEditingShortcut` → `zoomOut` → `runViewAction` → `zoomOut()` |
| Zoom to 100 % | `Mod+0` | Implemented — the `zoom-100` button's handler, not a fit | `matchEditingShortcut` → `zoomReset` → `runViewAction` → `setZoom(1)` |
| Preview Mode: show only the page, with the editor chrome hidden | `W` | Implemented — a plain-key view toggle that yields while a text field has focus; it hides the toolbar, rails, inspector, rulers, guides, grid, selection handles, fold labels and flow arrows, and clips each sheet to its trim box. No command, no dirty flag and no `layoutDocument`; `Escape`, `W` again or the floating exit control leave it | `matchEditingShortcut` → `togglePreview` (`apps/web/src/editing/shortcuts.ts`), run by `runViewAction` → `togglePreviewMode()` (`apps/web/src/state/documentStore.ts`); the chrome is unmounted in `apps/web/src/components/PageView.tsx` and hidden by the `[data-preview="on"]` block in `apps/web/src/styles.css`; leaving is `leavePreviewMode()` in `apps/web/src/editing/EditingLayer.tsx` |
| Fit page | — (**no keyboard chord**) | Pointer only | `zoom-fit-page` button, `StatusBar.tsx:118-124` → `zoomToFitPage()` in `apps/web/src/state/documentStore.ts:571` |
| Fit width | — (**no keyboard chord**) | Pointer only | `zoom-fit-width` button, `StatusBar.tsx:127-133` → `zoomToFitWidth()` |
| Zoom range | — | 10 %–800 % | `ZOOM_MIN` / `ZOOM_MAX` at `documentStore.ts:29-30`, stops at `:44` |
| Pan | middle-button drag | Implemented | `PAN_BUTTON` gesture at `Pasteboard.tsx:330-342` |
| Pan | `Space`+drag | Implemented — the left button pans, and no marquee starts | `spaceHeld` tracked at `Pasteboard.tsx:190` / `:326-354`, press branch at `Pasteboard.tsx:417-434`, move at `:627-633` |
| Pan / scroll the pasteboard | two-finger scroll, wheel | Implemented | `store.panBy(...)` at `Pasteboard.tsx:235-237`; the wheel listener is non-passive so the page never scrolls |

## Guides

| Action | Binding | Status | Implementation |
| --- | --- | --- | --- |
| Create a guide | drag out of a ruler onto the page | Implemented | `apps/web/src/components/Ruler.tsx:80-97` → `addGuide` |
| Create a guide at the page centre | `Enter`, `Space` | Implemented (ruler focused) | `guideCreatePosition` at `apps/web/src/selection/guideKeyboard.ts`; key handler in `Ruler.tsx`, which also focuses the new handle |
| Move the focused guide 1 pt | `←` `→` `↑` `↓` | Implemented | `guideKeyboardIntent` at `apps/web/src/selection/guideKeyboard.ts` → `setGuidePosition`; the handle's `onKeyDown` in `Pasteboard.tsx` |
| Move the focused guide 10 pt | `Shift+Arrow` | Implemented | Same rule (`GUIDE_NUDGE_LARGE_PT`); the move is clamped to the page's extent |
| Delete the focused guide | `Delete`, `Backspace` | Implemented | `guideKeyboardIntent` → `removeGuide`, both in `guideKeyboard.ts` and the handle's `onKeyDown` in `Pasteboard.tsx`; focus returns to that axis's ruler |
| Move a guide | left-drag the guide line | Implemented | `Pasteboard.tsx:303-320` and `:440-446` |
| Delete a guide | drag it off the page, or double-click it | Implemented | Off-page release at `Pasteboard.tsx:559-571`; double-click at `:588-605` |
| Toggle grid / snap-to-grid / spreads, flow arrows, preview mode | — (**no keyboard chord**) | Pointer only — the five toggles live in the toolbar's `View ▾` disclosure (#582), except Preview Mode, whose `W` chord is in the View table above | `ViewMenu` in `apps/web/src/components/Toolbar.tsx:510-660` (`toggle-spreads` `:587`, `toggle-grid` `:597`, `toggle-snap-grid` `:607`, `toggle-flow` `:617`, `toggle-preview` `:630`) |

## Image crop

There is no chord to enter crop mode, and the spec does not define one: crop is a control in the
image inspector, not a mode you key into.

| Action | Binding | Status | Implementation |
| --- | --- | --- | --- |
| Enter / leave crop mode | Inspector button | Implemented (pointer only) | `apps/web/src/components/Inspector.tsx:205` → `setCropObject` |
| Pan the image inside its frame | left-drag while cropping | Implemented | `PageCanvas.tsx:195-222`, committed as `SetImageCrop` (`Pasteboard.tsx:170-184`) |
| Zoom the image (cover scale) | wheel / pinch while cropping | Implemented | `PageCanvas.tsx:181-193`, committed as `SetImageFit` (`Pasteboard.tsx:186-199`) |
| Leave crop mode | `Enter` or `Escape` | Implemented (only while cropping) | `PageCanvas.tsx:434-444` |

## File and export

| Action | Binding | Status | Implementation |
| --- | --- | --- | --- |
| Open `.opub` | `Mod+O` | Implemented | `OpubIo.tsx:48-50` → `requestOpenFilePicker()` → `openOpubFile()` at `apps/web/src/io/session.ts:133` |
| Open `.opub` | drag a file anywhere onto the window | Implemented | `OpubIo.tsx:59-101` |
| Save `.opub` | `Mod+S` | Implemented — serializes and downloads `<title>.opub`; there is no current path to overwrite | `OpubIo.tsx:45-47` → `saveDocument()` at `session.ts:154` |
| Print | `Mod+P` | Implemented — runs the environment's print path (browser print in the web app, the shell's print trigger in the desktop build) | `matchDocumentShortcut()` in `apps/web/src/editing/shortcuts.ts` → `printDocument()` at `apps/web/src/print/printDocument.ts` |
| Save as | `Mod+Shift+S` | Implemented — `saveDocumentAs()`: in the desktop shell it always opens the native Save As dialog, even when a path is tracked; the browser download is already an explicit save | `matchDocumentShortcut()` in `apps/web/src/editing/shortcuts.ts` → `"saveAs"` → `saveDocumentAs()` at `apps/web/src/io/session.ts:529`, dispatched by `OpubIo.tsx` |
| Export PDF | no chord — the Export dialog is the entry point | Implemented | `Toolbar.tsx:1108-1118` (`data-testid="export-open"`) opens `apps/web/src/components/ExportDialog.tsx`; render at `ExportDialog.tsx:96-122` → `runExport()` in `apps/web/src/export/runExport.ts` |
| Export modes | — | Standard, booklet, N-up (rows/cols/range/bleed/crop marks) | `ExportDialog.tsx:152-240`; request building in `apps/web/src/export/request.ts` |
| Raster (PNG/JPEG) page export | — | **Not in the UI** — library only | `rasterisePdf()` at `packages/pdf/src/raster.ts:315`, reached through the `@opub/pdf/raster` subpath; no dialog option calls it |
| Cancel the Export dialog | `Escape` | Implemented (only while the dialog is open) | `ExportDialog.tsx:63-67` |
| Autosave to IndexedDB | — (not a shortcut) | Implemented, 800 ms quiet period | `startAutosave()` at `session.ts:197`; `AUTOSAVE_DELAY_MS` at `apps/web/src/io/autosave.ts:29` |
| Crash recovery | — | Implemented — Restore / Discard prompt on load | `probeAutosaveForRestore()` at `session.ts:246`, `restoreAutosave()` at `:279` |

## Text editing

Implemented by the overlay pair `TextEditingOverlay.tsx` + `textEdit.ts`: a transparent `<textarea>`
sits exactly over the frame, so the browser's typing, selection and IME handling do the input work,
and the painted caret and selection are drawn from the same `LayoutResult` the canvas uses. Nothing
measures text through the DOM, which is why the caret cannot drift from the painted glyphs (§5.3 of
[`ARCHITECTURE.md`](./ARCHITECTURE.md)).

Text editing is reachable without a pointer since #40 A8: with the canvas pane focused, `Tab`/
`Shift+Tab` selects an object and `Enter`/`F2` opens the overlay on the selected text frame (a
double-click still opens it too, and places the caret where it landed). Resize and rotate reach the
keyboard too: with one object selected, `Tab` walks on from the object into its eight resize handles
and its rotate handle, and the arrows resize or turn it (see the table above; #720 closed the
handles half of A8, recorded in [`ACCESSIBILITY.md`](./ACCESSIBILITY.md)).

| Action | Binding | Status | Implementation |
| --- | --- | --- | --- |
| Enter text editing (place the caret where the double-click landed) | double-click a text frame, or `Enter`/`F2` on the selected frame from the canvas `Tab` run | Implemented | `PageCanvas.tsx:486-524` fires `onTextDoubleClick` → `beginTextEdit` at `PageView.tsx:143-167`; the overlay focuses its field at `TextEditingOverlay.tsx:205-215` |
| Type into the frame | any character key | Implemented — native `<textarea>` input, committed as `UpdateText` in 300 ms coalesced slices | `TextEditingOverlay.tsx:353-368`; `flush` at `:166-176`, `TYPING_COALESCE_WINDOW_MS` at `textEdit.ts:69` |
| Move the caret | `←` `→` `↑` `↓` | Implemented — computed from the layout model, not the textarea's own wrapping | `CARET_KEYS` at `:270-276`, applied by `applyKey` (`:257-269`) → `moveSelection` (`textEdit.ts:741`) |
| Extend the selection | `Shift+Arrow` | Implemented — anchor stays fixed while the focus end moves | `applyKey(move, event.shiftKey)` at `:268`; `selectionRects` at `textEdit.ts:759` |
| Jump to line start / end | `Home`, `End` | Implemented | same `CARET_KEYS` map, `:270-276` |
| Select all / copy / cut / paste in the frame | `Mod+A`, `Mod+C`, `Mod+X`, `Mod+V` | Implemented — the browser's own textarea behaviour; the editor deliberately yields these keys | `TEXT_ENTRY_OWNED_KEYS` at `shortcuts.ts:51-59`, yield at `shortcuts.ts:114` |
| Undo a typing run | `Mod+Z` while the caret is in the frame | Implemented — the textarea's native undo; document-level undo resumes once the edit is committed | yield at `shortcuts.ts:114`; slices are already merged by the same 300 ms window |
| Commit the text edit | `Escape` | Implemented | `TextEditingOverlay.tsx:370-375` → `commit()` (`:177-186`) |
| Commit by leaving | click outside the frame, change page, or unmount | Implemented | capture-phase `pointerdown` at `:221-235`; pending flush on unmount at `:194-201` |

`Alt`/`Mod` combinations inside the frame are not the overlay's: it returns early so word jumps and
the browser's own undo keep working (`:377-383`).

## Keeping this page true

Each claim above can be re-derived in one command:

```bash
# every keyboard listener the app installs
grep -rn "addEventListener(\"keydown\"" apps/web/src
# the editing matcher and its table
sed -n '39,139p' apps/web/src/editing/shortcuts.ts
# the actions those keys run
grep -n "^export function\|^export async function" apps/web/src/editing/editor.ts
# the command kinds the engine actually offers
grep -n 'type: "' packages/core/src/commands.ts
# the text overlay's own key handling and its commit path
grep -n "CARET_KEYS\|onKeyDown\|commit" apps/web/src/editing/TextEditingOverlay.tsx
# the Insert menu's item list
grep -n "INSERT_ITEMS" apps/web/src/components/Toolbar.tsx
```

When a handler lands, change its row in the same PR: move the file:line into the evidence column and
drop the "not implemented" text. A row that still says "not implemented" after the handler ships is
the same defect class as a dead link — this page carried four of them (#27's Insert menu and Arrange
panel, #28's text overlay, #29's frame linking) until the pass that made this table version of the
text section.