# Auto-save and crash recovery

The editor keeps one crash-recovery draft of the document that is open, in IndexedDB. It is a
working copy for a hard kill, not a file: an explicit save supersedes it and clears it, and an
untouched launch writes nothing.

## What is stored

| Piece | Where | What it holds |
| --- | --- | --- |
| database | `apps/web/src/io/autosave.ts` (`AUTOSAVE_DB_NAME = "opub-autosave"`) | one IndexedDB database, version `1` |
| object store | `apps/web/src/io/autosave.ts` (`AUTOSAVE_STORE_NAME = "autosave"`) | records keyed by `key` |
| single slot | `apps/web/src/io/autosave.ts` (`AUTOSAVE_KEY = "current"`) | exactly one record — `store.put(record)` overwrites it |
| record | `createAutosaveRecord` | envelope `schemaVersion`, `key`, `savedAtIso`, the full `Document` JSON, and raw bytes for every declared asset keyed by asset id |
| writer | `createDebouncedAutosave` in `apps/web/src/io/autosave.ts` | coalesces edits over an `800 ms` quiet period (`AUTOSAVE_DELAY_MS`), serialises writes so a slow transaction cannot be overtaken, and flushes on `pagehide` |
| lifecycle | `apps/web/src/io/session.ts` (`startAutosave`, `startAutosaveAfterRestore`, `clearAutosaveNow`) | starts after the restore probe, pauses while the restore prompt is open, writes only after a real edit (same document id), and clears the slot after an explicit save |

## Retention rule

- **One slot, one record.** Every write is a `put` at `current`; the store is never an append-only
  history of edits. 200 edits leave `keys=["current"]` and `recordCount=1`.
- **Single latest draft.** A new snapshot replaces the previous one only after the debounced quiet
  period; there is no per-edit or per-page record.
- **Bounded size.** The record grows with the document and its embedded asset bytes, not with the
  number of edits since the last write. Measured in the e2e lane on a seeded two-page `.opub`
  with one 8 × 8 PNG asset: baseline **1571 bytes** (`document=1422 + assets=74`, plus the
  envelope), after 200 edits **1572 bytes** (`document=1423 + assets=74`); 200 separate copies
  would have been ~**314 200 bytes**. The spec asserts the after size is at most the baseline plus
  1 KiB and below twice the baseline, asset bytes unchanged, and one key/one record.
- **Clean close clears it.** An explicit File → Save runs `clearAutosaveNow()` in write order, so
  a saved document leaves no stale draft and a relaunch shows no restore prompt (`restore-dialog`
  absent, title back to `Untitled`, slot not present).
- **A restore needs real interrupted work.** The prompt is offered only when the stored document
  is non-empty and differs from the document this launch started with; invalid or wrong-version
  records are discarded rather than guessed at.

## How it is verified

- `tests/e2e/autosave-restore.spec.ts` — kills a page with `runBeforeUnload: false` after the
  visible `autosave-status` marker reports the write, relaunches in the same browser context,
  restores through the keyboard-reachable `alertdialog`, and asserts the edit, page count and
  embedded asset bytes survived; the clean-save negative case; and the 200-edit bounded-store
  measurement (the measured numbers ride the assertion's failure message and are logged on pass).
- `tests/unit/io-autosave.test.ts`, `tests/unit/io-autosave-startup.test.ts` and
  `tests/unit/io-autosave-error-status.test.ts` — the store contract, envelope validation,
  debounced-writer ordering and the startup/error states without a browser.
