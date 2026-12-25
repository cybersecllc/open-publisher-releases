import type { Document } from "@opub/core";
import { parseDocument } from "@opub/core";

import { createConnectionProvider, runInTransaction } from "./idb.js";

/**
 * Crash-recovery autosave: a schema-versioned snapshot of the document + its asset bytes, written
 * through a debounced saver into IndexedDB (or an in-memory store in tests).
 *
 * Two versions are involved and they are independent:
 *   - `AUTOSAVE_SCHEMA_VERSION` versions *this* record shape (the store's own envelope). It is
 *     bumped when the envelope changes, and a record from another envelope version is discarded
 *     rather than guessed at.
 *   - `Document.schemaVersion` versions the document model itself; `reviveAutosave` runs the
 *     snapshot back through `parseDocument`, so a record whose document no longer validates is
 *     rejected too.
 *
 * The IndexedDB dependency is behind the `AutosaveStore` interface, so every rule above is unit
 * testable in Node with `createMemoryAutosaveStore()` — no browser, no fake-indexeddb package.
 */

export const AUTOSAVE_SCHEMA_VERSION = 1 as const;
export const AUTOSAVE_DB_NAME = "opub-autosave";
export const AUTOSAVE_DB_VERSION = 1;
export const AUTOSAVE_STORE_NAME = "autosave";
/** Single-slot store: the editor autosaves one document, the one that is open. */
export const AUTOSAVE_KEY = "current";
/** Quiet period after the last edit before a snapshot is written. */
export const AUTOSAVE_DELAY_MS = 800;

export interface AutosaveRecord {
  /** Version of this envelope, not of the document model. */
  schemaVersion: typeof AUTOSAVE_SCHEMA_VERSION;
  /** Fixed slot key; mirrors the IndexedDB keyPath. */
  key: typeof AUTOSAVE_KEY;
  /** When the snapshot was taken (ISO 8601). */
  savedAtIso: string;
  /** The document exactly as the editor holds it. */
  document: Document;
  /** Raw bytes of every asset the document declares, keyed by asset id. */
  assets: Record<string, Uint8Array>;
}

export type AutosaveErrorCode = "unsupported-autosave-version" | "malformed-autosave";

/** Rejection of a stored snapshot; carries a code so the caller can log it precisely. */
export class AutosaveError extends Error {
  readonly code: AutosaveErrorCode;

  constructor(code: AutosaveErrorCode, message: string) {
    super(message);
    this.name = "AutosaveError";
    this.code = code;
  }
}

export interface CreateAutosaveRecordOptions {
  /** Injectable clock; defaults to the system time. */
  now?: () => Date;
}

/**
 * Builds the snapshot written to storage. Byte arrays are adopted by reference — they are treated
 * as immutable everywhere (see `assetStore.ts`), and IndexedDB structured-clones them on write
 * anyway.
 */
export function createAutosaveRecord(
  document: Document,
  assets: Record<string, Uint8Array>,
  options: CreateAutosaveRecordOptions = {},
): AutosaveRecord {
  const now = (options.now ?? (() => new Date()))();
  return {
    schemaVersion: AUTOSAVE_SCHEMA_VERSION,
    key: AUTOSAVE_KEY,
    savedAtIso: now.toISOString(),
    document,
    assets: { ...assets },
  };
}

/** Structural check for an untrusted value read back from storage (envelope version included). */
export function isAutosaveRecord(value: unknown): value is AutosaveRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof AutosaveRecord, unknown>>;
  return (
    candidate.schemaVersion === AUTOSAVE_SCHEMA_VERSION &&
    candidate.key === AUTOSAVE_KEY &&
    typeof candidate.savedAtIso === "string" &&
    Number.isFinite(Date.parse(candidate.savedAtIso)) &&
    typeof candidate.document === "object" &&
    candidate.document !== null &&
    typeof candidate.assets === "object" &&
    candidate.assets !== null
  );
}

/**
 * Validates a stored snapshot for restore: envelope version first, then the document through the
 * real schema. Throws `AutosaveError` with a code when either gate fails; the caller drops the
 * record (and may clear it) instead of offering a restore that cannot work.
 */
export function reviveAutosave(value: unknown): {
  document: Document;
  assets: Record<string, Uint8Array>;
} {
  if (typeof value === "object" && value !== null) {
    const version: unknown = (value as { schemaVersion?: unknown }).schemaVersion;
    if (version !== AUTOSAVE_SCHEMA_VERSION) {
      throw new AutosaveError(
        "unsupported-autosave-version",
        `Autosave record has schemaVersion ${JSON.stringify(version)}; this build reads version ${AUTOSAVE_SCHEMA_VERSION} only.`,
      );
    }
  }
  if (!isAutosaveRecord(value)) {
    throw new AutosaveError("malformed-autosave", "Autosave record is missing required fields.");
  }

  let document: Document;
  try {
    document = parseDocument(value.document);
  } catch (err) {
    throw new AutosaveError(
      "malformed-autosave",
      `Autosave record holds an invalid document: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const assets: Record<string, Uint8Array> = {};
  for (const [assetId, bytes] of Object.entries(value.assets)) {
    if (!(bytes instanceof Uint8Array)) {
      throw new AutosaveError(
        "malformed-autosave",
        `Autosave record asset "${assetId}" is not a byte array.`,
      );
    }
    assets[assetId] = bytes;
  }
  return { document, assets };
}

// ---------------------------------------------------------------------------------------------
// Crash-recovery relevance
// ---------------------------------------------------------------------------------------------

/**
 * Canonical, id-free view of a document, used to tell a real edit from the starter shell. Document,
 * page, object and story ids are generated per launch, so two builds of the same content carry
 * different ids; references to them (`storyId`, `masterPageId`, `assetId`) go with them. Everything
 * a user can change — text, geometry, styles, asset declarations — stays in the comparison.
 */
function contentShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(contentShape);
  if (typeof value !== "object" || value === null) return value;
  const shape: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "id" || key.endsWith("Id")) continue;
    shape[key] = contentShape(entry);
  }
  return shape;
}

/**
 * True when `document` carries no content at all: no stories, no objects, and no structural work
 * — one page, no guides, no master pages (issue #238).
 *
 * Page count and guides count on purpose. "Adding a page" and "placing a guide" are real edits a
 * user makes on a still-objectless document, and an earlier predicate that only looked at objects
 * discarded exactly those snapshots — the e2e that adds a page and expects a recovery offer caught
 * it. A launch nobody touched is structurally identical to the starter document, so it still fails
 * `isSameDocumentContent` below and is never offered.
 */
export function isEmptyDocument(document: Document): boolean {
  if (Object.keys(document.stories).length > 0) return false;
  if (document.pages.length > 1) return false;
  if (Object.keys(document.masterPages).length > 0) return false;
  if (document.pages.some((page) => page.guides.length > 0)) return false;
  return !document.pages.some((page) => page.objects.length > 0);
}

/**
 * True when `document` holds the same content as `reference` apart from generated ids — e.g. the
 * starter document rebuilt in a later session, which is not interrupted work (issue #238).
 */
export function isSameDocumentContent(document: Document, reference: Document): boolean {
  return JSON.stringify(contentShape(document)) === JSON.stringify(contentShape(reference));
}

/**
 * Whether a stored snapshot is worth a crash-recovery prompt: it must carry content that differs
 * from the document this launch started with. An empty or starter-identical snapshot is not a crash,
 * and offering it back is the false recovery prompt this issue is about.
 */
export function isRecoverableAutosave(document: Document, launched: Document): boolean {
  return !isEmptyDocument(document) && !isSameDocumentContent(document, launched);
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

/** The storage seam. `undefined` from `load` means "no snapshot". */
export interface AutosaveStore {
  load: () => Promise<unknown>;
  save: (record: AutosaveRecord) => Promise<void>;
  clear: () => Promise<void>;
}

/** In-memory store with the same contract; used by tests and as a fallback when IndexedDB is absent. */
export function createMemoryAutosaveStore(): AutosaveStore & { peek: () => unknown } {
  let record: unknown;
  return {
    load: () => Promise.resolve(record),
    save: (next) => {
      record = structuredClone(next);
      return Promise.resolve();
    },
    clear: () => {
      record = undefined;
      return Promise.resolve();
    },
    peek: () => record,
  };
}

export interface IndexedDbAutosaveStoreOptions {
  /** Injectable factory (tests, or a browser without IndexedDB). Defaults to `globalThis.indexedDB`. */
  factory?: IDBFactory;
  dbName?: string;
}

/**
 * IndexedDB-backed store: one database (`opub-autosave`), one object store (`autosave`), one slot
 * (`current`). The connection is opened lazily and reopened after the browser closes it (a version
 * change or eviction under memory pressure) — autosave must never throw into the editor.
 */
export function createIndexedDbAutosaveStore(
  options: IndexedDbAutosaveStoreOptions = {},
): AutosaveStore & { available: () => boolean } {
  const factory = options.factory ?? globalThis.indexedDB;
  const dbName = options.dbName ?? AUTOSAVE_DB_NAME;
  const openDatabase = createConnectionProvider({
    factory: () => factory,
    dbName,
    version: AUTOSAVE_DB_VERSION,
    upgrade: (database) => {
      if (!database.objectStoreNames.contains(AUTOSAVE_STORE_NAME)) {
        database.createObjectStore(AUTOSAVE_STORE_NAME, { keyPath: "key" });
      }
    },
  });

  const withStore = <T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> =>
    openDatabase().then((database) => runInTransaction(database, AUTOSAVE_STORE_NAME, mode, run));

  return {
    available: () => factory !== undefined,
    load: () => withStore("readonly", (store) => store.get(AUTOSAVE_KEY)),
    save: async (record) => {
      await withStore("readwrite", (store) => store.put(record));
    },
    clear: async () => {
      await withStore("readwrite", (store) => store.delete(AUTOSAVE_KEY));
    },
  };
}

/**
 * The store the editor uses: IndexedDB when the browser provides it, memory otherwise (SSR, a
 * privacy mode that blocks storage, tests). Returning a working store keeps autosave code free of
 * feature detection.
 */
export function createDefaultAutosaveStore(): AutosaveStore {
  return globalThis.indexedDB === undefined
    ? createMemoryAutosaveStore()
    : createIndexedDbAutosaveStore();
}

// ---------------------------------------------------------------------------------------------
// Debounced writer
// ---------------------------------------------------------------------------------------------

export interface DebouncedAutosaveOptions {
  delayMs?: number;
  now?: () => Date;
  /** Called after a snapshot is stored (drives the "autosaved at …" status). */
  onSaved?: (record: AutosaveRecord) => void;
  /** Called when a write fails; autosave is best-effort and must not surface as a dialog. */
  onError?: (error: unknown) => void;
}

export interface DebouncedAutosave {
  /** Records the latest snapshot and (re)starts the quiet period. */
  schedule: (document: Document, assets: Record<string, Uint8Array>) => void;
  /** Writes a pending snapshot immediately (e.g. on `pagehide`); resolves when it is stored. */
  flush: () => Promise<void>;
  /** Drops a pending snapshot and empties the slot in write order (after an explicit save). */
  clear: () => Promise<void>;
  /** Drops a pending snapshot without writing. */
  cancel: () => void;
  /** Whether a snapshot is waiting for the quiet period to end. */
  readonly pending: boolean;
}

/**
 * Coalesces a burst of edits into one write per quiet period, and serializes writes so a slow
 * IndexedDB transaction can never be overtaken by a newer snapshot (which would resurrect older
 * content after a crash).
 */
export function createDebouncedAutosave(
  store: AutosaveStore,
  options: DebouncedAutosaveOptions = {},
): DebouncedAutosave {
  const delayMs = options.delayMs ?? AUTOSAVE_DELAY_MS;
  const now = options.now ?? (() => new Date());
  const onError = options.onError ?? (() => undefined);
  const onSaved = options.onSaved ?? (() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: AutosaveRecord | undefined;
  let chain: Promise<void> = Promise.resolve();

  const write = (record: AutosaveRecord): void => {
    chain = chain
      .then(() => store.save(record))
      .then(() => onSaved(record))
      .catch((error: unknown) => {
        onError(error);
      });
  };

  const takeWaiting = (): AutosaveRecord | undefined => {
    const record = waiting;
    waiting = undefined;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    return record;
  };

  return {
    schedule: (document, assets) => {
      waiting = createAutosaveRecord(document, assets, { now });
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        const record = takeWaiting();
        if (record !== undefined) write(record);
      }, delayMs);
    },
    flush: () => {
      const record = takeWaiting();
      if (record !== undefined) write(record);
      return chain;
    },
    clear: () => {
      takeWaiting();
      chain = chain
        .then(() => store.clear())
        .catch((error: unknown) => {
          onError(error);
        });
      return chain;
    },
    cancel: () => {
      takeWaiting();
    },
    get pending() {
      return waiting !== undefined;
    },
  };
}
