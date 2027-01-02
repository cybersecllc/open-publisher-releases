# Accessibility audit — the editor as it is

A static audit of the editor shell in `apps/web/src`, written to record what the shipped
markup **does**, not what it should do. Every claim names the file, the line and the element or
attribute it was checked against. Where the markup fails a checklist item, the item is listed under
[Open items](#open-items) until a fix lands in the same change that updates its row. The shortcut
side of keyboard access lives in [`SHORTCUTS.md`](./SHORTCUTS.md).

**Method.** Every shell component rendered by `App` was read as source: `Toolbar`, `PagesRail`,
`LayersPanel`, `Inspector`, `Pasteboard`, `PageView`, `PageCanvas`, `SelectionOverlay`, `Ruler`,
`StatusBar`, `ExportDialog`, `ErrorDialog`, `MailMergePanel`, plus `index.html` and `styles.css`.
Contrast ratios were computed with the WCAG 2.1 relative-luminance formula on the Tailwind v4 palette
hexes, because every colour in the shell comes from those utility classes. The arithmetic and the
claims that can be mechanised are guarded by the tests named in §7 — browser zoom at 200 %
(`tests/e2e/a11y-browser-zoom.spec.ts`) and at 400 % (`tests/e2e/a11y-reflow-400.spec.ts`), and an
axe-core rule pass over three shell snapshots (`tests/e2e/a11y-axe.spec.ts`). One screen-reader pass
exists too: NVDA over the installed v0.3.0 build on 2026-12-25, recorded in §8. What none of that
establishes — widths beyond the two mechanised geometries, states outside those three snapshots, and
real assistive-technology order on anything but that one run — is listed in §8.

## Result at a glance

| Checklist item | Result |
| --- | --- |
| Language and page title | Pass — `lang="en"`, a document title |
| Page heading | Pass — the shell's one `<h1>` is the document's own name (`App.tsx`), visually hidden; the product name is plain text in the toolbar |
| Named landmarks | Pass — the Pages and Inspector asides are labelled; the mail-merge aside is a named dialog |
| Skip link | Pass — first tab stop, jumps to the focusable `<main>` |
| Toolbar, Pages rail, Layers, Inspector keyboard reachability | Pass — all native buttons/selects with names |
| Page reorder by keyboard | Pass — per-row move buttons and `ArrowUp`/`ArrowDown`, both on the page-reorder command |
| Canvas gestures, rulers and guides by keyboard | Partial — objects are selectable, movable, resizeable and rotatable from the keyboard (canvas `listbox` + `Tab`/`Shift+Tab` run, A8 closed; focused handles resize and rotate, A8 handles half closed in #720), a focused ruler creates guides and a focused guide handle nudges and deletes them (A9 closed); the marquee stays pointer-only |
| Text editing: type, caret, selection, commit | Pass — transparent `<textarea aria-label="Edit text">` over the frame, painted caret/selection hidden from AT |
| Focus after a text edit is committed | Pass — the pane regains focus after a commit, so `Tab` continues from the canvas (A15) |
| Selection state on the Layers list | Pass — `aria-pressed` on each row's select button |
| Visible focus indicator | Pass — authored `:focus-visible` ring |
| Dialog focus move / trap / restore | Pass — one shared hook moves focus to the dialog's marked control, wraps `Tab`/`Shift+Tab`, and returns focus to the trigger |
| ARIA on canvas and panels | Mixed — decorative overlays correct, page is one `role="img"` node |
| Live regions | Pass — errors are `role="alert"`; export progress, export completion and the font readout are `role="status"` |
| UI text contrast (4.5:1 for 10–12 px text) | Pass — every text pair is measured in §6; the only sub-4.5:1 pairs are disabled controls, ledger E1 |
| Automated contrast + focus-ring checks | Pass — `tests/a11y-contrast.test.ts` recomputes every §6 row and enforces the exception ledger; `tests/a11y-shell.test.ts` measures the focus ring at the 3:1 floor |

## 1. Document shell

| Check | Result | Evidence |
| --- | --- | --- |
| Language declared | Pass | `<html lang="en">` — `apps/web/index.html:2` |
| Document title | Pass | `<title>Open Publisher</title>` — `apps/web/index.html:7` |
| One top-level heading | Pass — and it names the document, not the product | `<h1 className="sr-only">{documentTitle}</h1>` in `App.tsx:97` (#40, A1): the toolbar already paints the same name beside the product name, so hiding the heading leaves the visible layout alone while giving assistive tech a real page heading. The product name is a plain `<div>` (`Toolbar.tsx:908`), not a heading — `tests/a11y-shell.test.ts` asserts the `App.tsx` `h1` and that `Toolbar.tsx` contains none. Sections below start at `<h2>` (`LayersPanel.tsx:128`, `PagesRail.tsx:200`, `ExportDialog.tsx:540`, `MailMergePanel.tsx:295`) |
| Landmarks present | Pass | `<header aria-label="Toolbar">` `Toolbar.tsx:899-901`, `<main id="opub-main">` `App.tsx:115-118`, `<footer data-testid="status-bar">` `StatusBar.tsx:87-89`, and three `<aside>`s: `PagesRail.tsx:189-191`, `Inspector.tsx:1337-1342`, `MailMergePanel.tsx:287-291` |
| Landmarks named | Pass | `aria-label="Pages"` (`PagesRail.tsx:191`) and `aria-label="Inspector"` (`Inspector.tsx:1342`); the mail-merge aside is `role="dialog" aria-modal="false"` named by `aria-labelledby="mail-merge-title"` (`MailMergePanel.tsx:287-291`, heading at `:295`) |
| Skip link | Pass | `App.tsx:99-105` is the shell's first tab stop: `<a href="#opub-main" data-testid="skip-link">Skip to canvas</a>`, visible on focus, targeting `<main id="opub-main" tabIndex={-1}>` (`:115-118`) |

## 2. Keyboard reachability

The question for each control is two-part: can it be reached with Tab, and can it be operated without a
pointer?

| Surface | Reachable | Operable | Evidence |
| --- | --- | --- | --- |
| Toolbar — File ▾, Insert ▾, View ▾, Tools ▾, Mail merge…, Preflight…, Export… | Yes | Yes | Native `<button>`/`<select>` throughout. File, Insert and Tools are menu buttons sharing one `useMenuButton` hook: `aria-haspopup="menu"` + `aria-expanded` on the trigger (`Toolbar.tsx:175-178`, `:413-414`, `:705-706`), a `role="menu"` popover of `role="menuitem"` buttons (`:187-189`, `:426-428`, `:717-719`), walked per the WAI-ARIA menu button pattern (A14). **View ▾ (#582) is a disclosure, not a menu** — the five view flags used to be five buttons on the row and now sit in one popover, same `data-testid`s and handlers: `role="group" aria-label="View options"` (`:580-582`) holding `aria-pressed` toggles Spreads `:587`, Grid `:597`, Snap to grid `:607`, Flow arrows `:617`, Preview mode `:630`, plus the labelled `<select aria-label="Display units">` `:644`. **Tools ▾ (#582)** carries Find, Check spelling, Keyboard shortcuts and Brand Kit, each formerly its own button. Icon-only controls carry `aria-label` (`:978-1001` History, Undo `:982`, Redo `:993`) |
| Status bar (zoom cluster, theme toggle) | Yes | Yes | The compact zoom cluster moved here in #204: `role="group"` + `aria-label="Zoom"` with native `<button>`/`<select>` children (`StatusBar.tsx:130-133`), so `Tab` reaches every control and `Enter`/`Space` operates it; the theme toggle is a native `<button>` naming the theme it is in (`:227-234`) |
| Insert menu (Text frame, Image, Rectangle, Ellipse, Line, Arrow, Polygon, Star, Table) | Yes | Yes | A native `<button>` opening `role="menu"` with `role="menuitem"` buttons (`Toolbar.tsx:410-422`, menu `:426-428`, items from `INSERT_ITEMS` at `:333-347`), so `Tab` reaches the trigger and `Enter`/`Space` operates each item. It now shares the file menu's pattern (A14, PR #448): both menus bind the same `useMenuButton` hook, so open/close, the arrow wrap over enabled items, `Home`/`End`, roving `tabIndex` and the focus returned to the trigger are one implementation — guarded by `tests/unit/insert-menu-keyboard.test.ts` |
| Pages rail: select, add, duplicate, delete | Yes | Yes | Native buttons: thumbnails `PagesRail.tsx:224` with `aria-current="page"` (`:228`) and `aria-label="Page N"` (`:229`); add/duplicate/delete `aria-label` (`:182`, `:192`, `:202`) inside `role="group" aria-label="Page actions"` (`:179`) |
| Pages rail: reorder a page | Yes | Yes | Each row carries native "Move page N up" / "Move page N down" buttons (`PagesRail.tsx:271-290`, `aria-label` at `:273`/`:284`, disabled at the ends `:275`/`:286`) and a focused row handles `ArrowUp`/`ArrowDown` (`:156-163`, wired at `:241`). Every path calls `movePage` → `reorderPage` (`:147-150`), one `ReorderPage` command per move; the pointer drag remains (`:97-134`) |
| Layers list: select an object | Yes | Yes | Each row is an `<li>` with a native select `<button>` (`LayersPanel.tsx:219-237`), so Enter/Space selects; the button carries `aria-pressed={selected}` (`:222`), so a screen reader hears whether the object is in the selection |
| Layers list: toggle visibility | Yes | Yes | Native `<button>` (`LayersPanel.tsx:176-195`) named `<object>: visible` / `<object>: hidden` with `aria-pressed={object.visible}` (`:178-179`) — label and pressed state name the same thing |
| Inspector: image fit/scale/crop/replace | Yes | Yes | `<select>` `Inspector.tsx:128-140`, number `<input>`s `:147-161`, `:168-199`, crop toggle `<button>` with `aria-pressed` (`:201-221`), replace `<button>` (`:229-237`) driving a `display:none` `<input type="file">` (`:238-248`) |
| Inspector: geometry and document values | n/a | n/a | Read-only `<dl>`/`<dt>`/`<dd>` text (`Inspector.tsx:17-26`, `:305-331`, `:347-370`) — there is no editable field to reach |
| Canvas: select, move, delete | Yes | Yes | The page pane is a `role="listbox"` (`PageView.tsx`, `aria-multiselectable`, `aria-activedescendant` naming the selected object, `aria-describedby` → an sr-only hint, plus the selected text frame's bounded story mirror, and the selected image's alt text or table's headers, when there is one, A13), and `Tab`/`Shift+Tab` step the selection through the page's visible objects in paint order (`selection/canvasKeyboard.ts:52-73`, wired in `PageView.tsx`'s `onCanvasKeyDown`; `null` at either end returns without `preventDefault` so the pane is not a trap). `Enter`/`F2` opens the selected text frame's editor and `Delete`/`Backspace` deletes the selection, both through the existing commands. A8 closed — see `tests/a11y-canvas-keyboard.test.ts` |
| Canvas: resize, rotate | Yes | Yes | With one unlocked object selected, the eight resize `<rect>`s and the rotate `<circle>` in `apps/web/src/selection/SelectionOverlay.tsx` are real tab stops: `role="button"`, `tabIndex={0}`, and a name from `handleAccessibleName` (`Resize <object> from the bottom-right corner`, `Rotate <object>`); every other drawn element in the overlay carries `aria-hidden` now that the SVG root no longer hides the subtree. A focused handle consumes the plain arrows (`handleKeyboardOwnsKey`) and runs one `SetObjectGeometry` per press from the pure rule in `apps/web/src/selection/handleKeyboard.ts` — `Arrow` 1 pt / `Shift+Arrow` 10 pt, rotate 1° / 15°, anchored opposite edge through the same `resizeBox` the pointer drag uses; locked objects and locked-group children are refused by `assertUnlocked`. Guarded by `tests/unit/a11y-handle-keyboard.test.ts`. A8 handles half closed in #720 |
| Rulers and guides | Yes | Yes | `apps/web/src/components/Ruler.tsx` is a `Tab` stop (`role="group"` with an `aria-label` naming its page-centre drop) and creates a guide at the page centre on `Enter`/`Space`, focusing the new handle; each guide handle in `apps/web/src/components/Pasteboard.tsx` is a focusable `role="separator"` with `aria-orientation`, `aria-valuemin`/`max`/`now` in the document's unit, a `guideLabel` name and an `onKeyDown` that runs `apps/web/src/selection/guideKeyboard.ts` — `Arrow` moves 1 pt (`Shift+Arrow` 10 pt, clamped to the page), `Delete`/`Backspace` removes, and the press is consumed so the window-level nudge listener leaves the selected object alone. Pass (A9 closed), guarded by `tests/unit/a11y-guide-keyboard.test.ts` |
| Dialogs (open/cancel) | Yes | Yes | `Escape` closes the export dialog (`ExportDialog.tsx:181-190`), the alert dialogs (`ErrorDialog.tsx:29-38`) and the mail-merge panel (`MailMergePanel.tsx:127-134`). Focus *management* — move in, trap, restore — is the `useModalFocus` contract in §3 (A10) |

Text editing exists now (#28/#75): `TextEditingOverlay` places a transparent
`<textarea aria-label="Edit text">` exactly over the frame (`TextEditingOverlay.tsx:353-368`), so the
browser supplies typing, IME, `Mod+A`/`C`/`X`/`V` and the caret's screen-reader semantics, while the
painted caret and selection live in an `aria-hidden="true"` SVG (`:299-300`) — correct, they are
visual duplicates of the field's own state. `Escape` commits (`:370-375`). Committing no longer drops
focus — it returns to the page pane through the pure rule
in `apps/web/src/a11y/canvasFocus.ts`, applied by the post-commit effect in
`apps/web/src/components/PageView.tsx` (A15 closed). `apps/web/src/editing/shortcuts.ts:114` is the
rule that yields the text-editing keys to the field.

Entry into that overlay is keyboard-reachable, not pointer-only. `Enter`/`F2` on the focused page
opens the selected text frame (`apps/web/src/editing/textEditEntry.ts`), and the selected table at
its first editable cell (`tableCellEditSeedFor` in `apps/web/src/editing/tableCellEdit.ts`), with
both decisions pinned by unit tests (`tests/a11y-canvas-keyboard.test.ts`,
`tests/unit/table-cell-keyboard.test.ts`). The pane is a single tab stop, so the whole path — `Tab`
onto the canvas, `Tab`/`Shift+Tab` through the page's objects, `Enter`/`F2` to edit — needs no
pointer.

## 3. Focus

| Check | Result | Evidence |
| --- | --- | --- |
| Visible focus indicator is authored | Pass | `:focus-visible { outline: 2px solid #818cf8; outline-offset: 2px }` — `apps/web/src/styles.css:16-19`. It is the only authored focus style; indigo-400 measures 5.08:1 against the `neutral-800` panels and 6.01:1 against the `neutral-900` shell (`tests/a11y-shell.test.ts` recomputes both). The Light theme swaps the ring for indigo-700, which clears 3:1 on its white/`#f5f5f5` surfaces (`styles.css`, §6) |
| Focus moves into a modal dialog | Pass | Every modal uses `apps/web/src/a11y/dialogFocus.ts:78-111`: it records the element that opened the dialog (`:82`), then focuses the dialog's `[data-autofocus]` control or its first tabbable descendant (`:84-86`). `ExportDialog` marks its preset selector (`ExportDialog.tsx:433`, wired `:114`); `ErrorDialog`/`RestorePrompt`/`UnsavedChangesPrompt` share one `Modal` that calls `useModalFocus(true, containerRef)` (`ErrorDialog.tsx:37`) and mark OK (`:100`), "Yes, restore" (`:160`) and Save (`:231`) respectively |
| Focus is trapped in a modal dialog | Pass | The same hook listens for `Tab` in the capture phase and wraps at both ends through `nextFocusIndex`, so `Tab`/`Shift+Tab` never leave the dialog (`dialogFocus.ts:88-101`, listener at `:101`). That is the trap `aria-modal="true"` promises (`ExportDialog.tsx:409`, `ErrorDialog.tsx:59`) |
| Focus is restored on close | Pass | The hook's cleanup remembers the trigger captured at `dialogFocus.ts:82` and refocuses it one task after the dialog leaves the document (`.isConnected` guard, `:102-110`); it covers closing by Escape (`ExportDialog.tsx:181-190`), by a button or the backdrop (`:403`), and all three alert dialogs, whose single `Modal` (`ErrorDialog.tsx:37`) owns the hook |
| Tab order follows the visual order | Pass | The skip link (`App.tsx:23-30`) is the first stop, then the toolbar; DOM order is toolbar → I/O layer → pages rail → canvas → inspector → status bar (`App.tsx:23-53`). The page pane is a tab stop, and inside it `Tab`/`Shift+Tab` now step through the page's visible objects before focus leaves to the inspector (A8) |
| Non-modal panel keeps the page reachable | Pass (deliberate) | `MailMergePanel` declares `role="dialog" aria-modal="false"` (`MailMergePanel.tsx:288-291`) and closes on `Escape` (`:127-134`) — non-modal by design, not a trap failure |

## 4. ARIA attributes actually rendered

| Element | Attributes | Assessment |
| --- | --- | --- |
| Page surface, SVG | `role="img"`, `aria-label` (`PageCanvas.tsx:456-465`; fallback sheet `PageView.tsx:66-73`) | Correct as an image where the canvas is not interactive (thumbnail, preview, export). The interactive pane passes `objectSelection` and the SVG becomes `role="group"` of one labelled `option` per object, named by the pane's `aria-activedescendant` (A8). The `<text>` runs stay presentational, but document content reaches AT three ways: the page-level read of the painted layout (`data-testid="page-text"`, A13); when exactly one text frame is selected, an sr-only mirror of that frame's *story* named by the pane's `aria-describedby` (A13, #722); and when exactly one image or table is selected, a bounded sr-only region (`data-testid="canvas-object"`, A13, #727) announcing the image's `altText` or the table's leading `headerRows` and dimensions, both read from the document model. Shapes, groups and lines still describe only their kind — they have no content of their own |
| Grid overlay | `aria-hidden="true"` (`PageView.tsx:89-105`, rendered at `:168`) | Pass — decorative |
| Selection chrome | `aria-hidden="true"` moved from the overlay SVG root onto each decorative child (`activation box`, marquee rects, rotate stem, wrap outlines, transform HUD — `apps/web/src/selection/SelectionOverlay.tsx`) | Pass — the chrome stays out of the tree while the resize and rotate handles are `role="button"` tab stops with names (§2, A8 handles half) |
| Smart guides | `aria-hidden="true"` (`SmartGuidesOverlay.tsx:50`) | Pass — decorative |
| Marquee, guide draft | No role, `pointerEvents: "none"` (`Pasteboard.tsx:709-742`) | Pass — transient drag chrome, not announced |
| Guide lines | `tabIndex={0}`, `role="separator"`, `aria-orientation`, `aria-valuemin`/`aria-valuemax`/`aria-valuenow` (document unit), `aria-valuetext`, `aria-label` from `guideLabel` (`Pasteboard.tsx`, guide render) | Pass — a focused separator is a value-bearing widget, so its orientation and position are announced and `Arrow`/`Delete` operate it (A9) |
| Layers list | `<ul data-testid="layers-list" aria-label="Layers">` with `<li>` rows carrying `data-selected` (`LayersPanel.tsx:154`, `:166`) | Selection is exposed as `aria-pressed={selected}` on each row's select button (`:221-222`), so the pressed state is the multi-select membership Shift-click toggles; `data-selected` stays as the DOM hook the browser tests read |
| Layer visibility toggle | `aria-label="<object>: visible"` / `"<object>: hidden"`, `aria-pressed={object.visible}` (`LayersPanel.tsx:178-179`) | Pass — the label names the state and `aria-pressed` repeats it, so the two cannot disagree. The action lives in `title` (`:181-187`), which is a hint, not the accessible name |
| Layers headings | `<h2>` inside `<section>` (`LayersPanel.tsx:82-85`) | No `aria-labelledby` on the `<section>`, so it is not a named region; the heading text still appears in heading navigation |
| Pages rail | `role="group" aria-label="Page actions"` (`PagesRail.tsx:179`); `aria-current="page"` (`:228`); `aria-label="Page N"` (`:229`) | Pass |
| File menu | `aria-haspopup="menu"`, `aria-expanded` (`Toolbar.tsx:175-178`); `role="menu"`, `role="menuitem"` (`:187-189`); roving `tabIndex` (`MenuItemButton`, `:73-102`) | Pass (A14). The menu button pattern is implemented: `Enter`/`Space`/`ArrowDown` open on the first enabled item and `ArrowUp` on the last, the arrows wrap through enabled items (a disabled one is skipped), `Home`/`End` jump to the ends, `Escape` closes and returns focus to the trigger, `Tab` closes from the trigger, and exactly one item holds `tabIndex={0}`. The decisions live in `fileMenuKeyboard.ts` and the wiring in `useMenuButton.ts` (PR #448, shared with the Insert menu); guarded by `tests/unit/file-menu-keyboard.test.ts` |
| View/zoom groups | `role="group"` + `aria-label` (`Toolbar.tsx` History `:978`, Object tools `:1013`, the View ▾ popover `:580-582`; page navigation `StatusBar.tsx:95` and the zoom cluster `:130-133`) | Pass |
| Tools menu | `aria-haspopup="menu"`, `aria-expanded` (`Toolbar.tsx:705-706`); `role="menu" aria-label="Tools"`, four `role="menuitem"` buttons (`:717-719`, items Find `:726`, Check spelling `:734`, Keyboard shortcuts `:742`, Brand Kit `:751`) | Pass — a real menu of actions, so it binds `useMenuButton` like File and Insert (A14): arrows wrap over every item, `Home`/`End` jump to the ends, `Escape` closes and returns focus to the trigger. Guarded for File, Insert and Tools by `tests/unit/file-menu-keyboard.test.ts`, `tests/unit/insert-menu-keyboard.test.ts` and `tests/unit/tools-menu-keyboard.test.ts` — each pins the open targets, arrow wrap over enabled items, `Home`/`End`, and the close-time focus return, so a dropped binding fails the suite |
| Toggles | `aria-pressed` on Spreads/Grid/Snap/Flow/Preview inside the View ▾ popover (`Toolbar.tsx:587`, `:597`, `:607`, `:617`, `:630`) and crop (`Inspector.tsx:530`) | Pass — state and label agree here. The popover is a labelled `role="group"`, so the flag a reader is on is announced with its pressed state |
| Inspector fields | Implicit `<label>` around the control **and** an `aria-label` on it (`Inspector.tsx:126-141`, `:166-181`) | Redundant but consistent; the accessible name is stable either way |
| Dialogs | `role="dialog"`/`role="alertdialog"`, `aria-modal`, `aria-labelledby` (`ExportDialog.tsx:405-410`, `ErrorDialog.tsx:55-60`, `MailMergePanel.tsx:289-291`) | Roles and names are correct, and `aria-modal="true"` is now enforced rather than declared: the export dialog and all three alert dialogs share `useModalFocus` (§3), which traps `Tab` and restores focus |
| Alert text | `role="alert"` (`ExportDialog.tsx:349-351`, `MailMergePanel.tsx:260-268`) | Pass |
| Progress and status text | `role="status"` (`ExportDialog.tsx:336-338`, `:342-346`; `StatusBar.tsx:147-151`) | Pass — polite by construction, and each region carries a `data-testid` so a browser test can point at it |
| Eye icon, page thumb, ruler corner | `aria-hidden="true"` (`LayersPanel.tsx:39`, `:48`; `PagesRail.tsx:243-260`; `App.tsx:32-35`) | Pass — decorative, with a labelled control beside them |
| Text edit overlay | `aria-hidden="true"` on the paint SVG (`TextEditingOverlay.tsx:299-300`); `<textarea aria-label="Edit text">` with transparent text and caret colours (`:353-366`) | Pass — exactly one named `textbox` is the accessible surface; the painted caret and selection duplicate its own state and are hidden. No `aria-multiline` is needed: a `<textarea>` already maps to a multi-line textbox |

## 5. Live regions

| Check | Result | Evidence |
| --- | --- | --- |
| Errors are announced | Pass | `role="alert"` on the export error (`ExportDialog.tsx:349-351`) and the merge error (`MailMergePanel.tsx:260-268`) |
| Progress and completion are announced | Pass | `role="status"` on the export progress line (`ExportDialog.tsx:336-338`), the completion line (`:342-346`) and the status bar's font state (`StatusBar.tsx:147-151`). The master-page and page-number warnings already carried the same role (`MasterPagesPanel.tsx:175`, `PageNumbersSection.tsx:82`), so the audit's earlier claim that no `role="status"` existed anywhere in `apps/web/src` was wrong; it is corrected here rather than left standing |
| No region interrupts the user | Pass | No `aria-live` attribute and no assertive region in `apps/web/src`: `role="status"` implies polite, `role="alert"` is used only for failures (`tests/a11y-live-regions.test.ts`) |
| Page and zoom readouts | Not announced (deliberate) | `StatusBar.tsx:55-83` changes on every zoom step, so a live region there would flood. Both values are already reachable as focusable controls (the status bar's zoom cluster, `StatusBar.tsx:62-134`), which is where the state is read on demand |

## 6. Colour contrast of the UI text tokens

Method: WCAG 2.1 relative-luminance ratio on the Tailwind v4 palette values, against the surface each
token is actually painted on. Shell text is `text-xs`/`text-[11px]`/`text-[10px]` (12/11/10 px), all
below the large-text threshold, so the applicable minimum is **4.5:1**, not 3:1. Every row below is
recomputed by `tests/a11y-contrast.test.ts`, which fails if a stated ratio drifts from the arithmetic
or if a row's verdict disagrees with the 4.5:1 floor.

Both workspace themes are measured. Each theme maps the Tailwind `neutral` scale onto the semantic
surface/border/text tokens in `apps/web/src/styles.css` (issue #205). **Light is the default** on a
first launch and for any unreadable saved value (#586, `App.tsx` `storedTheme`, pinned by
`tests/web-theme.test.ts`); only an explicit `"dark"` choice keeps the shell dark, and the status-bar
toggle switches between them. The light rows below are therefore the default palette and the dark
rows the alternative. Document paper is
theme-independent (`#ffffff` inline in `PageView.tsx`), so it is not listed as a pair.

This table is the **curated summary** of the pairs the shell paints, not the whole set. The set is
derived from the source by `tests/unit/a11y-contrast-scan.test.ts`, which reads every `text-*`/
`bg-*` pair out of the JSX and holds each to 4.5:1 (3:1 for large text) with
`tests/unit/a11y-contrast-scan.ledger.json` as its exception ledger. That scan is what found the
light-theme hue defect the table had missed: the Light theme mirrored only the `neutral` scale, so
every hue ink (`amber-300`, `sky-200`, `red-200`, `indigo-200`, `emerald-200`, …) stayed light-on-light
at 1.02-3.8:1. The fix mirrors both ends of each hue in `[data-theme="light"]` — ink 100-400 → 700-950,
wash 900/950 → 100/50 — using literal `oklch()` values, because a custom property that references
another custom property on the same element resolves against the *remapped* value.

| Foreground | Background | Ratio | Verdict | Where it is used |
| --- | --- | --- | --- | --- |
| `neutral-100` `#f5f5f5` | `neutral-900` `#171717` | 16.44:1 | Pass | Shell text — `App.tsx:21` |
| `neutral-200` `#e5e5e5` | `neutral-800` `#262626` | 12.01:1 | Pass | Inspector values — `InspectorRow.tsx:18`; toolbar text — `Toolbar.tsx:136` |
| `neutral-300` `#d4d4d4` | `neutral-800` `#262626` | 10.21:1 | Pass | Document title, layer labels — `Toolbar.tsx:141`, `LayersPanel.tsx:102` |
| `indigo-200` `#c7d2fe` | `neutral-800` `#262626` | 10.15:1 | Pass | Active view toggles — `Toolbar.tsx:270`, `:284`, `:298` |
| `neutral-400` `#a3a3a3` | `neutral-800` `#262626` | 6.00:1 | Pass | **Muted token** — panel headings, definition labels, empty states, hints (`InspectorRow.tsx:18`, `LayersPanel.tsx:150`, `StatusBar.tsx:55`) |
| `neutral-400` `#a3a3a3` | `neutral-900` `#171717` | 7.11:1 | Pass | The same muted text over the shell background — `Toolbar.tsx:345` |
| `red-400` `#f87171` | `neutral-800` `#262626` | 5.47:1 | Pass | Error text — `Inspector.tsx:250` |
| `white` `#ffffff` | `brand-600` `#4f46e5` | 6.29:1 | Pass | **Brand accent** primary CTAs — export submit (`ExportDialog.tsx`), template create/save (`TemplatePicker.tsx`), toolbar Export (`Toolbar.tsx`), and every modal confirm: preflight export (`PreflightPanel.tsx`), QR insert (`QrCodeDialog.tsx`), page-setup Apply (`PageSetupDialog.tsx`), icon/border/part insert (`IconPickerPanel.tsx`, `PageBorderDialog.tsx`, `PagePartsDialog.tsx`), palette Apply (`ColorThemeLauncher.tsx`); the literal `indigo-600` skip link (`App.tsx:73`) and crash-screen backup (`AppErrorBoundary.tsx`) |
| `white` `#ffffff` | `brand-700` `#4338ca` | 7.90:1 | Pass | The same CTAs' hover fill |
| `sky-200` `#bae6fd` | `sky-950` `#082f49` | 10.46:1 | Pass | Merge token chip — `MailMergePanel.tsx:289` |
| `neutral-600` `#525252` | `neutral-800` `#262626` | 1.94:1 | Exempt (E1) | Disabled controls only — `disabled:` variants on the merge panel, the template picker and the file menu |
| `neutral-500` `#737373` | `neutral-800` `#262626` | 3.19:1 | Exempt (E1) | Disabled controls only — `disabled:text-neutral-500` on the merge panel, template picker and file menu |
| `indigo-400` `#818cf8` | `neutral-800` `#262626` | 5.07:1 | Exempt (E2) | The authored `:focus-visible` ring, measured against the 3:1 non-text floor — `styles.css:16-19` |
| `indigo-400` `#818cf8` | `neutral-900` `#171717` | 6.01:1 | Exempt (E2) | The same ring over the shell background — `styles.css:16-19` |
| `neutral-100` `#171717` | `neutral-100` `#f5f5f5` | 16.44:1 | Pass | **Light theme** shell text on the light shell — `styles.css` |
| `neutral-200` `#262626` | `white` `#ffffff` | 15.13:1 | Pass | **Light theme** panel text on the white panels — `styles.css` |
| `neutral-300` `#404040` | `white` `#ffffff` | 10.37:1 | Pass | **Light theme** document title and layer labels — `styles.css` |
| `neutral-400` `#525252` | `white` `#ffffff` | 7.81:1 | Pass | **Light theme** muted token on panels — `styles.css` |
| `neutral-400` `#525252` | `neutral-100` `#f5f5f5` | 7.17:1 | Pass | **Light theme** muted text over the shell — `styles.css` |
| `neutral-500` `#737373` | `white` `#ffffff` | 4.74:1 | Pass | **Light theme** disabled controls — `styles.css` |
| `indigo-700` `#4338ca` | `neutral-100` `#f5f5f5` | 7.25:1 | Exempt (E2) | **Light theme** focus ring on the shell — `styles.css` |
| `indigo-700` `#4338ca` | `white` `#ffffff` | 7.90:1 | Exempt (E2) | **Light theme** focus ring on panels — `styles.css` |

The rows that are not 4.5:1 text are not failures: they are held to a different rule, and the two
`Exempt` verdicts name the ledger entries that record which rule.

## Exception ledger

Every pair measured against a threshold other than 4.5:1 is listed here with the rule that governs
it. Nothing is exempt "because it is hard to fix": a pair that fails 4.5:1 and has no entry here is a
red test, not an exception.

| id | Pair | Measured | Why this is not 4.5:1 | Rule |
| --- | --- | --- | --- | --- |
| E1 | `neutral-600`/`neutral-500` on `neutral-800` | 1.94:1 / 3.19:1 | Painted only on **disabled** controls (`disabled:text-neutral-500`, `disabled` menu items, the Scale label when fit ≠ cover) | WCAG 2.1 SC 1.4.3 exempts inactive user-interface components from the text contrast minimum; the state is announced by `disabled`, not by colour alone |
| E2 | Focus ring: `indigo-400` on `neutral-800`/`neutral-900` (dark), `indigo-700` on `neutral-100`/`white` (light) | 5.07:1 / 6.01:1 dark; 7.25:1 / 7.90:1 light | A **non-text** indicator, not text | WCAG 2.1 SC 1.4.11 requires 3:1 for focus indicators; every surface clears it, and `tests/a11y-shell.test.ts` asserts the floor |

Both entries are still measured: the numbers are recomputed on every run, so an E1 pair that drifts
further down, or a ring that drops under 3:1, fails the suite rather than silently ageing.


## 7. Automated checks

Each mechanisable claim above has a test that fails when the claim stops being true. A test can
assert the markup and the arithmetic; it cannot assert that the markup is usable, which is what §8
records as out of scope.

| Claim | Test | What it asserts |
| --- | --- | --- |
| One `<h1>`, named landmarks, skip link first, authored focus ring (A1–A4) | `tests/a11y-shell.test.ts` | heading hierarchy, an `aria-label` on both asides, the skip link before the toolbar, a ring ≥ 2 px on both shell surfaces |
| Layers selection membership and state-named toggles (A6, A7) | `tests/a11y-layers.test.ts` | each row's `aria-pressed`, and the visibility/lock labels naming the state they are in |
| Page reorder by keyboard (A5) | `tests/a11y-page-reorder.test.ts` | the per-row move buttons and their position-bearing names, the edge disabling, `ArrowUp`/`ArrowDown` on a focused row, and that every path reaches `reorderPage` |
| Canvas object run by keyboard (A8) | `tests/a11y-canvas-keyboard.test.ts` | `cycleSelection`'s paint order, hidden objects skipped, `null` at both ends, the multi-selection anchor; the `MoveObjects`/`DeleteObjects` commands the keys run, each asserted on the document JSON and undone; and the source contract on `PageView.tsx`/`PageCanvas.tsx` (listbox role, `aria-activedescendant`, `objectSelection`, no second `DocumentStore`). No DOM key event is driven — the repo has no jsdom — which the test's header states |
| Modal dialog focus move, trap and restore (A10) | `tests/a11y-dialog-focus.test.ts` | the `Tab`/`Shift+Tab` wrap arithmetic and the tabbable selector, that every shell modal renders `useModalFocus` with `aria-modal="true"`, which control each alert dialog marks `data-autofocus`, the trigger-capture-then-deferred-restore order in the hook, and that `docs/ACCESSIBILITY.md` records A10 as fixed rather than open |
| Live regions (A11) | `tests/a11y-live-regions.test.ts` | `role="alert"` on failures, `role="status"` on progress and the font readout, no `aria-live` anywhere |
| Every §6 ratio and the exception ledger (A12) | `tests/a11y-contrast.test.ts` | recomputes each row from its two hexes, holds `Pass` rows to 4.5:1, requires every `Exempt` row to name a ledger entry, and fails on any `Fail` |
| Every pair the shell actually paints, in both themes | `tests/unit/a11y-contrast-scan.test.ts` | derives fg/bg pairs from the JSX and the palette (no hand-kept table), holds them to 4.5:1 / 3:1 large, and requires each sub-floor pair to name an entry in `tests/unit/a11y-contrast-scan.ledger.json` with a ratio, reason, WCAG criterion and issue; a ledger entry whose pair is fixed or gone fails too |
| Guide keyboard rule (A9) | `tests/unit/a11y-guide-keyboard.test.ts` | the axis each arrow moves, the 1 pt / 10 pt steps, no intent for `Ctrl`/`Meta`/`Alt` or a cross-axis arrow, `Delete`/`Backspace` removal, the clamp at both page edges, and that `guideCreatePosition` is the page centre |
| Menu button pattern (A14, both menus) | `tests/unit/file-menu-keyboard.test.ts`, `tests/unit/insert-menu-keyboard.test.ts` | every decision in `fileMenuKeyboard.ts`: the open target for `Enter`/`Space`/`ArrowDown` (first enabled) and `ArrowUp` (last), the wrap in both directions over enabled items only, the disabled skip including the ends `Home`/`End` land on, no action at all when a busy document disables every item, and whether each close returns focus to the trigger. It also holds the source contract on `FileMenu` (both `onKeyDown` wirings, the roving `tabIndex`, the focus-on-open effect, the unchanged `data-testid`s), so removing the wiring fails the suite. No DOM key event is driven — the repo has no jsdom |
| Reflow at 320 CSS px / 400 % zoom (WCAG 1.4.10) and the A13 page text under it | `tests/e2e/a11y-reflow-400.spec.ts` | 320x180 CSS px at `deviceScaleFactor: 4`: no horizontal scroll on `documentElement` (the same +1 px border-rounding tolerance as the 200 % spec), toolbar/status bar/zoom cluster reachable, zoom-in moving the readout, the page canvas painted, the page count equal to the same file's 100 % run, and the `sr-only` page text present with the starter document's own words. Mutation-proved: reverting the `styles.css`/`App.tsx` reflow fails `Expected: <= 321 Received: 417`, restoring passes |
| Automated rule pass over the rendered shell (axe-core) | `tests/e2e/a11y-axe.spec.ts` | three Chromium snapshots — the starter document, a selected text frame, the open Export dialog — hold to zero `serious` and zero `critical` violations, and a failure prints the rule id, impact, help and target. Three `label-content-name-mismatch` nodes are excepted by **exact `(rule, target)` pair** (below), so the same rule on another target still fails. Mutation-proved: removing the Export dialog's `aria-labelledby` fails naming `aria-dialog-name`; reverting it passes |
| Docs links resolve and the README's commands exist | `tests/docs.test.ts` | every relative link in `README.md` and `docs/`, and every `pnpm` script named in any code span |

The contrast test reads the table above instead of a second copy of the palette, so a colour change
and its row have to move in the same change; the ledger is parsed the same way, so an exception
cannot be invented in prose.

### axe rule exceptions

`tests/e2e/a11y-axe.spec.ts` is the record — its `EXCEPTIONS` array is the machine-readable list and
this table is the reason beside it, so the two are edited in the same change. Each entry names one
exact `(rule, target)` pair; the spec never disables a rule, so the same rule on a new target fails.

| Rule | Target | Why the accessible name cannot contain the visible text |
| --- | --- | --- |
| `label-content-name-mismatch` | `.text-left` — a page thumbnail in the Pages rail | the button is named by its position ("Page 1") and paints the page's own content inside it; renaming it would drop the position the rail exists to announce |
| `label-content-name-mismatch` | `#canvas-object-master-footer`, `#canvas-object-body-frame` — the starter document's two text frames (`role="option"`) | the option's name is an intentionally truncated excerpt (`Text: “…”`, capped in `objectLabels.ts`) so the announcement stays short; the painted frame holds more text than any name should |

The fourth `label-content-name-mismatch` the first run found was **fixed, not excepted**: the
numbered- and bulleted-list buttons painted `1.` and `•` while announcing "Numbered list" /
"Bulleted list", so the glyph joined the name.

## 8. Not checked

These are outside what a static source audit can establish; recording them keeps the rest honest:

- Real assistive-technology order and naming (NVDA / VoiceOver / TalkBack) — **NVDA run recorded
  2026-12-25** on the installed v0.3.0 build: the page text and the editor controls are announced in
  a usable order. VoiceOver and TalkBack remain unrun, and this was one operator pass, not a
  screen-reader certification.
- Reflow at arbitrary narrow widths beyond the two mechanised geometries below — not run.
  Browser zoom to 400 % (WCAG 1.4.10) **is** mechanised: `tests/e2e/a11y-reflow-400.spec.ts` runs the
  shell in a 320x180 CSS-pixel viewport at `deviceScaleFactor: 4` — the CSS pixel geometry of a
  1280x720 window at 400 % zoom, the 320 CSS px the criterion names — and asserts that
  `documentElement` gains no horizontal scroll (the 200 % case's +1 px border-rounding tolerance),
  that the toolbar, status bar and zoom cluster stay reachable with the zoom-in click moving the
  readout, that the page canvas paints and the page count equals the one the same file measures at
  100 %, and that the A13 `sr-only` page text still carries the starter document's own words. See
  §7.
  Browser zoom to 200 % **is** mechanised: `tests/e2e/a11y-browser-zoom.spec.ts` runs the shell in a
  640x360 CSS-pixel viewport at `deviceScaleFactor: 2` — the CSS pixel geometry of a 1280x720 window
  at 200 % zoom — and asserts that `documentElement` gains no horizontal scroll, that the toolbar,
  status bar and zoom cluster stay visible, that a zoom-in click moves the zoom readout, that the
  page canvas paints, and that the page count equals the one the same file measures at 100 %. The
  same spec also asserts A13 in the live accessibility tree: the `sr-only` page text is present with
  the starter document's own words (`toMatchAriaSnapshot` on the region, plus the page pane's
  accessible description).
- An automated rule engine covers the shell only. axe-core's default rule set runs in Chromium over
  three snapshots — the starter document, a selected text frame, the open Export dialog — and holds
  each to zero `serious`/`critical` violations (`tests/e2e/a11y-axe.spec.ts`, §7). It says nothing
  about rules it does not implement, about states those three snapshots do not reach, or about the
  real assistive-technology order; Lighthouse does not run here, so no claim is made from it.
- Contrast of the **document** content painted on the page (`PageCanvas`), which is user content with
  its own colours, not UI chrome.
- Keyboard behaviour of the desktop (Tauri) shell wrapper, which is outside `apps/web`.

## Fixes landed

These were fixed in the shell after the audit, and their rows above changed in the same change.

| id | Fix | Evidence |
| --- | --- | --- |
| A1 | The shell's `<h1>` is the **document's** name, visually hidden in `App`; the product name stayed plain text in the toolbar, so there is exactly one top-level heading and it navigates to the document | `App.tsx:97`; `Toolbar.tsx:908`; guarded by `tests/a11y-shell.test.ts` (`Toolbar.tsx` must contain no `<h1>`) |
| A2 | Pages and Inspector asides carry names; the mail-merge dialog keeps its `aria-labelledby` name | `PagesRail.tsx:191`, `Inspector.tsx:1342`, `MailMergePanel.tsx:291` |
| A3 | A skip link is the first tab stop and targets the focusable `<main>` | `App.tsx:99-105`, `:115-118` |
| A4 | One authored `:focus-visible` ring covers every control | `styles.css:16-19` |
| A5 | Page reorder is keyboard-operable: each row has named move-up/move-down buttons and handles `ArrowUp`/`ArrowDown`, both dispatching the existing `ReorderPage` command (one undo step per move) | `PagesRail.tsx:147-150`, `:156-163`, `:241`, `:267-290` |
| A10 | Every shell modal moves focus to the control it wants, traps `Tab`/`Shift+Tab` inside, and returns focus to the element that opened it: one `useModalFocus` hook serves the export dialog, the template picker and the shared alert-dialog `Modal`, and each modal marks its intended first stop with `data-autofocus` | `apps/web/src/a11y/dialogFocus.ts:78-111`; `apps/web/src/components/ExportDialog.tsx:114`, `:433`; `apps/web/src/components/ErrorDialog.tsx:37`, `:100`, `:160`, `:231`; guarded by `tests/a11y-dialog-focus.test.ts` |
| A11 | Export progress, export completion and the font readout are `role="status"`, so they are announced without interrupting; the failures stay `role="alert"` | `ExportDialog.tsx:336`, `:342`; `StatusBar.tsx:147` |
| A6 | Each layer row's select button carries `aria-pressed`, so selection membership is in the accessibility tree; the list is named | `LayersPanel.tsx:154`, `:221-222` |
| A7 | Visibility and lock toggles are named by state (`<object>: visible/hidden`, `<object>: locked/unlocked`) and their `aria-pressed` names the same state, instead of an action label contradicting the pressed state | `LayersPanel.tsx:178-179`, `:199-200` |
| A12 | Muted secondary text moved to `neutral-400` (6.00:1 on the panels, 7.11:1 on the shell); the Export submit and the template picker's primary buttons moved to `sky-700`/`indigo-700` fills with darker hovers. The only remaining sub-4.5:1 pairs are disabled controls, recorded as ledger E1 | §6 table; `tests/a11y-contrast.test.ts` |
| A16 | The shell has **one** primary accent: the `brand-600`/`brand-700` theme colour in `styles.css`, painted by the export submit, the template create/save buttons and the toolbar's Export button — previously sky-700 in one place and indigo-600 in the others | `styles.css` `@theme`; §6 rows for `brand-600`/`brand-700` |
| A9 | Rulers and guides are keyboard-operable: a focused ruler creates a guide at the page centre on `Enter`/`Space` and focuses the new handle; each handle is a focusable `role="separator"` (orientation plus position in the document's unit) whose `Arrow` moves 1 pt (`Shift+Arrow` 10 pt, clamped to the page) and whose `Delete`/`Backspace` removes it, returning focus to that axis's ruler. The window-level nudge listener ignores a press a guide already handled, so one arrow never moves the guide and the selected object | `apps/web/src/selection/guideKeyboard.ts`, `apps/web/src/components/Ruler.tsx`, `apps/web/src/components/Pasteboard.tsx`; guarded by `tests/unit/a11y-guide-keyboard.test.ts` |
| A15 | Committing a text edit (Escape, click-away or page change) unmounts the overlay field; a body focus, no focus, or a focus still inside the pane now hands focus back to the page pane, while a click-away commit leaves the control the user clicked focused. The decision is the pure `shouldRestoreCanvasFocus`, applied by the post-commit effect in `PageView` | `apps/web/src/a11y/canvasFocus.ts`; `apps/web/src/components/PageView.tsx` (`shouldRestoreCanvasFocus` effect); guarded by `tests/unit/table-cell-edit.test.ts` |
| A8 | The canvas is keyboard-operable: the page pane is a `role="listbox"` whose `Tab`/`Shift+Tab` steps a selection through the page's visible objects in paint order, with `aria-activedescendant` naming the selected object and an sr-only `aria-describedby` hint; `Enter`/`F2` edits the selected text frame and `Delete`/`Backspace` deletes the selection through the existing commands. The handles half closed in #720: with one unlocked object selected the eight resize handles and the rotate handle are named tab stops that resize (1 pt, 10 pt with `Shift`) and rotate (1°, 15° with `Shift`) through one command per press. The marquee stays pointer-only | `apps/web/src/selection/canvasKeyboard.ts:52-73`, `apps/web/src/selection/handleKeyboard.ts`, `apps/web/src/selection/SelectionOverlay.tsx`, `apps/web/src/components/PageView.tsx`, `apps/web/src/canvas/PageCanvas.tsx`; guarded by `tests/a11y-canvas-keyboard.test.ts` and `tests/unit/a11y-handle-keyboard.test.ts` |
| A17 | The **Light theme** mirrors both ends of every accent hue (ink 100-400 → 700-950, wash 900/950 → 100/50) with literal `oklch()` values, so hue text stops being light-on-light; the residual sub-floor pairs are disabled controls (ledger E1-E5) and the muted-text sites that used the border token were moved to `neutral-400` | `styles.css` `[data-theme="light"]`; §6 note; guarded by `tests/unit/a11y-contrast-scan.test.ts` |
| A14 | The File menu implements the WAI-ARIA menu button pattern its `aria-haspopup="menu"` declared: `Enter`/`Space`/`ArrowDown` open on the first enabled item and `ArrowUp` on the last; `ArrowDown`/`ArrowUp` wrap through enabled items (disabled ones are skipped), `Home`/`End` jump to the ends; `Escape` closes and returns focus to the trigger, `Tab` closes from there, and activating an item returns focus to the trigger before its action runs, so a close never drops focus on `<body>`. Exactly one item holds roving `tabIndex={0}`. The decisions are the pure `resolveMenuKey`/`menuCloseRefocusesTrigger` rules in `apps/web/src/components/fileMenuKeyboard.ts`, applied by the shared `useMenuButton` hook that `FileMenu` and `InsertMenu` both call in `Toolbar.tsx`; guarded by `tests/unit/file-menu-keyboard.test.ts` and `tests/unit/insert-menu-keyboard.test.ts` | `apps/web/src/components/fileMenuKeyboard.ts`; `apps/web/src/components/Toolbar.tsx` (`FileMenu`, `FileMenuItem`); §2 toolbar row, §4 File menu row, §7 |
| A18 | Focus-ring **coverage** is mechanised: `tests/unit/a11y-focus-ring.test.ts` walks every interactive element the shell renders and fails when one ships without an authored `:focus-visible` style, with an explicit allowlist (`tests/unit/a11y-focus-ring.allowlist.json`) for the few surfaces whose ring comes from a shared class. Landed in PR #428 | `tests/unit/a11y/focus-ring.ts`; `tests/unit/a11y-focus-ring.test.ts` |
| A13 | The page's **text is readable**: `PageView` carries the words the canvas painted in one `sr-only` region (`data-testid="page-text"`) named by the pane's `aria-describedby`, derived from the same `LayoutResult` (`apps/web/src/a11y/pageText.ts`); a linked chain reads head → tail through `prevFrameId`/`nextFrameId`, a continuation frame merges into the block its predecessor's non-null `endCursor` left open, and a hidden frame is not announced; a table's cell text is announced from `LayoutResult.tables` in the engine's own row-major order, every non-empty cell included (a cell the text also spells reads twice rather than being dropped, because an omission is the defect this region exists to prevent); and **paragraph boundaries are read from `LayoutLine.paragraphIndex`** (PR #447), the layout's own paragraph identity rather than something re-derived from spacing, indents or `endCursor` — a paragraph split across linked frames is one block, and a continuation frame that moves on to a later paragraph opens a block of its own. Documented in `docs/LAYOUT_CONTRACT.md` §4. **The selected frame is announced too (#722):** when exactly one object is selected and it is a text frame, `PageView` mounts a second `sr-only` region (`data-testid="canvas-text"`, id `canvas-text-<page>`) whose text is the frame's *story content* from the document model (`apps/web/src/a11y/canvasText.ts` → `storyText`), never the SVG `<text>` runs and never a re-measure; the pane's `aria-describedby` names it alongside the hint and page region, the region is absent for an empty, multi or non-text selection, and the memoisation is keyed on the selected story id, not `LayoutResult`, so a selection change re-lays-out nothing. **The announcement is capped at `CANVAS_TEXT_CAP` = the first 500 Unicode code points plus `…`** (code-point aware, so an emoji is never split); the full text stays reachable through `Enter`/`F2`, which opens a real `<textarea>`. **The selected image or table is announced from its own content (#727):** exactly one selected non-text object mounts a third `sr-only` region (`data-testid="canvas-object"`, id `canvas-object-<page>`), also named by the pane's `aria-describedby`; an `ImageFrame` announces its `altText` verbatim when non-empty (`Image: …`) and mounts nothing without one, while a `TableObject` announces `Table, N columns by M rows.` plus `Headers: <column labels>` taken from the leading `headerRows` cells in column order (`cell.text`, joined per column; nothing when `headerRows` is 0). It is derived from the document model only (`apps/web/src/a11y/canvasObject.ts`), reuses `CANVAS_TEXT_CAP` via `capCanvasText` rather than duplicating it, carries `data-truncated`, and mounts nothing for a shape, a group, a line, an empty or a multi selection | `apps/web/src/components/PageView.tsx`, `apps/web/src/a11y/pageText.ts`, `apps/web/src/a11y/canvasText.ts`, `apps/web/src/a11y/canvasObject.ts`; guarded by `tests/unit/page-text-a11y.test.ts`, `tests/unit/a11y-canvas-text.test.ts`, `tests/unit/a11y-canvas-object.test.ts` and `packages/layout/test/paragraph-index.test.ts` |

## Open items

None. A13 closed in three slices: the whole page read from `LayoutResult` (PR #447, guarded by
`tests/unit/page-text-a11y.test.ts`), the selected text frame's story (#722, guarded by
`tests/unit/a11y-canvas-text.test.ts`), and the selected image's alt text and table's headers
(#727, `apps/web/src/a11y/canvasObject.ts`, guarded by `tests/unit/a11y-canvas-object.test.ts`).
Shapes, groups and lines announce only their kind by design — they have no content of their own,
so there is nothing to announce and nothing invented. Extend `canvasObject.ts` when an object type
grows a content-bearing label.

## Keeping this page true

Each claim can be re-derived without a browser:

```bash
# every ARIA attribute and role the shell renders
grep -rn "aria-\|role=" apps/web/src
# tab stops — expect only the focusable <main> (tabIndex={-1})
grep -rn "tabIndex" apps/web/src
# focus styling — expect one :focus-visible rule
grep -rn "focus-visible\|:focus" apps/web/src
# live regions — errors are role="alert"; progress and status are role="status" (no aria-live)
grep -rn "aria-live\|role=\"status\"\|role=\"alert\"" apps/web/src
# contrast — the muted token is neutral-400; every neutral-500 use must be disabled: (ledger E1)
grep -rn "text-neutral-500" apps/web/src
# contrast — primary fills, measured against white text in the §6 table
grep -rn "text-white" apps/web/src
```

The §6 arithmetic is re-derived by `tests/a11y-contrast.test.ts`: run
`pnpm test tests/a11y-contrast.test.ts` after touching a palette class, and it names the row that
disagrees with its own measurement.

When a fix lands, change its row and delete its open item in the same PR. A row that still says
"open" after the fix shipped is the same defect class as `SHORTCUTS.md` advertising a key that does
nothing.