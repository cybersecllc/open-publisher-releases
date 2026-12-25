import { parseDocument, type Document } from "@opub/core";

import { createConnectionProvider, runInTransaction } from "../io/idb.js";

/**
 * "Save as template": the envelope, validation and storage for documents the user saves from the
 * editor.
 *
 * A custom template is the same document the editor holds plus the bytes its declared image assets
 * need, wrapped in its own versioned envelope. Like autosave, the envelope version is independent of
 * `Document.schemaVersion`:
 *
 *   - `CUSTOM_TEMPLATE_SCHEMA_VERSION` versions this record shape; a record from another envelope
 *     version is discarded rather than guessed at.
 *   - `reviveCustomTemplate` runs the stored document back through `parseDocument`, so a template
 *     saved by an older, incompatible build is rejected instead of opening as a corrupt document.
 *
 * Storage lives in its own IndexedDB database next to the editor's autosave database. Keeping it
 * separate means adding templates never needs a version upgrade on the autosave connection, and a
 * blocked upgrade in one cannot stall the other. The {@link CustomTemplateStore} seam makes the
 * whole round trip unit-testable in Node with {@link createMemoryCustomTemplateStore}.
 */

export const CUSTOM_TEMPLATE_SCHEMA_VERSION = 1 as const;
export const CUSTOM_TEMPLATE_DB_NAME = "opub-templates";
export const CUSTOM_TEMPLATE_DB_VERSION = 1;
export const CUSTOM_TEMPLATE_STORE_NAME = "templates";

/** A saved template as it is written to storage. */
export interface CustomTemplateRecord {
  /** Version of this envelope, not of the document model. */
  readonly schemaVersion: typeof CUSTOM_TEMPLATE_SCHEMA_VERSION;
  /** Stable template id; also the IndexedDB key. */
  readonly id: string;
  /** User-facing name shown in the picker. */
  readonly name: string;
  /** Optional user description; `""` when the user left it blank. */
  readonly description: string;
  /** When the template was saved (ISO 8601). */
  readonly savedAtIso: string;
  /** The document exactly as the editor held it. */
  readonly document: Document;
  /** Raw bytes for every asset the saved document declared. */
  readonly assets: Record<string, Uint8Array>;
}

export type CustomTemplateErrorCode =
  "empty-template-name" | "unsupported-template-version" | "malformed-template";

/** Rejection of a saved template, with a code so the caller can report it precisely. */
export class CustomTemplateError extends Error {
  readonly code: CustomTemplateErrorCode;

  constructor(code: CustomTemplateErrorCode, message: string) {
    super(message);
    this.name = "CustomTemplateError";
    this.code = code;
  }
}

function randomTemplateId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const suffix = uuid ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `tpl_${suffix}`;
}

/**
 * A fresh template id. Exported because a portable import (`.opub-template`, issue #198) must mint
 * the id before the document exists — `templateDocument` requires one — and then store the record
 * under that same id.
 */
export function newCustomTemplateId(): string {
  return randomTemplateId();
}

export interface CreateCustomTemplateOptions {
  readonly name: string;
  readonly description?: string;
  /** Injectable id (tests); defaults to a random one. */
  readonly id?: string;
  /** Injectable clock (tests); defaults to the system time. */
  readonly now?: () => Date;
}

/**
 * Builds the record written by "Save as template".
 *
 * The document is re-parsed so a template can never be stored in a state the editor would refuse to
 * open later. Asset bytes are adopted by reference, as everywhere else in the app; IndexedDB
 * structured-clones them on write.
 */
export function createCustomTemplateRecord(
  document: Document,
  assets: Readonly<Record<string, Uint8Array>>,
  options: CreateCustomTemplateOptions,
): CustomTemplateRecord {
  const name = options.name.trim();
  if (name.length === 0) {
    throw new CustomTemplateError("empty-template-name", "A template needs a name.");
  }
  const now = (options.now ?? (() => new Date()))();
  return {
    schemaVersion: CUSTOM_TEMPLATE_SCHEMA_VERSION,
    id: options.id ?? randomTemplateId(),
    name,
    description: (options.description ?? "").trim(),
    savedAtIso: now.toISOString(),
    document: parseDocument(document),
    assets: { ...assets },
  };
}

/** Structural check for an untrusted value read back from storage. */
export function isCustomTemplateRecord(value: unknown): value is CustomTemplateRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof CustomTemplateRecord, unknown>>;
  return (
    candidate.schemaVersion === CUSTOM_TEMPLATE_SCHEMA_VERSION &&
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.name === "string" &&
    candidate.name.length > 0 &&
    typeof candidate.description === "string" &&
    typeof candidate.savedAtIso === "string" &&
    Number.isFinite(Date.parse(candidate.savedAtIso)) &&
    typeof candidate.document === "object" &&
    candidate.document !== null &&
    typeof candidate.assets === "object" &&
    candidate.assets !== null
  );
}

/**
 * Validates a stored template for use: envelope version first, then the document through the real
 * schema, then the asset bytes. Throws `CustomTemplateError` when any gate fails; the caller drops
 * the record instead of showing a template that cannot open.
 */
export function reviveCustomTemplate(value: unknown): CustomTemplateRecord {
  if (typeof value === "object" && value !== null) {
    const version: unknown = (value as { schemaVersion?: unknown }).schemaVersion;
    if (version !== CUSTOM_TEMPLATE_SCHEMA_VERSION) {
      throw new CustomTemplateError(
        "unsupported-template-version",
        `Template has schemaVersion ${JSON.stringify(version)}; this build reads version ${CUSTOM_TEMPLATE_SCHEMA_VERSION} only.`,
      );
    }
  }
  if (!isCustomTemplateRecord(value)) {
    throw new CustomTemplateError(
      "malformed-template",
      "Template record is missing required fields.",
    );
  }

  let document: Document;
  try {
    document = parseDocument(value.document);
  } catch (error) {
    throw new CustomTemplateError(
      "malformed-template",
      `Template holds an invalid document: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const assets: Record<string, Uint8Array> = {};
  for (const [assetId, bytes] of Object.entries(value.assets)) {
    if (!(bytes instanceof Uint8Array)) {
      throw new CustomTemplateError(
        "malformed-template",
        `Template asset "${assetId}" is not a byte array.`,
      );
    }
    assets[assetId] = bytes;
  }

  return { ...value, document, assets };
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

/** The storage seam. `undefined` from `get` means "no such template". */
export interface CustomTemplateStore {
  list: () => Promise<unknown[]>;
  get: (id: string) => Promise<unknown>;
  save: (record: CustomTemplateRecord) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

/** In-memory store with the same contract; used by tests and when IndexedDB is unavailable. */
export function createMemoryCustomTemplateStore(): CustomTemplateStore & {
  peek: () => ReadonlyMap<string, unknown>;
} {
  const records = new Map<string, unknown>();
  return {
    list: () => Promise.resolve([...records.values()].map((record) => structuredClone(record))),
    get: (id) => {
      const record = records.get(id);
      return Promise.resolve(record === undefined ? undefined : structuredClone(record));
    },
    save: (record) => {
      records.set(record.id, structuredClone(record));
      return Promise.resolve();
    },
    remove: (id) => {
      records.delete(id);
      return Promise.resolve();
    },
    peek: () => records,
  };
}

export interface IndexedDbCustomTemplateStoreOptions {
  /** Injectable factory (tests, or a browser without IndexedDB). Defaults to `globalThis.indexedDB`. */
  factory?: IDBFactory;
  dbName?: string;
}

/**
 * IndexedDB-backed store: one database (`opub-templates`), one object store (`templates`) keyed by
 * the template id. The connection opens lazily and is reopened once if the browser closes it, so a
 * version change under memory pressure does not poison the picker for the rest of the session.
 */
export function createIndexedDbCustomTemplateStore(
  options: IndexedDbCustomTemplateStoreOptions = {},
): CustomTemplateStore & { available: () => boolean } {
  const factory = options.factory ?? globalThis.indexedDB;
  const dbName = options.dbName ?? CUSTOM_TEMPLATE_DB_NAME;
  const openDatabase = createConnectionProvider({
    factory: () => factory,
    dbName,
    version: CUSTOM_TEMPLATE_DB_VERSION,
    upgrade: (database) => {
      if (!database.objectStoreNames.contains(CUSTOM_TEMPLATE_STORE_NAME)) {
        database.createObjectStore(CUSTOM_TEMPLATE_STORE_NAME, { keyPath: "id" });
      }
    },
  });

  const withStore = <T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> =>
    openDatabase().then((database) =>
      runInTransaction(database, CUSTOM_TEMPLATE_STORE_NAME, mode, run),
    );

  return {
    available: () => factory !== undefined,
    list: () => withStore("readonly", (store) => store.getAll()),
    get: (id) => withStore("readonly", (store) => store.get(id)),
    save: async (record) => {
      await withStore("readwrite", (store) => store.put(record));
    },
    remove: async (id) => {
      await withStore("readwrite", (store) => store.delete(id));
    },
  };
}

let customTemplateStore: CustomTemplateStore | undefined;

/** The store the picker uses: IndexedDB when available, memory otherwise (SSR, tests). */
export function getCustomTemplateStore(): CustomTemplateStore {
  customTemplateStore ??=
    globalThis.indexedDB === undefined
      ? createMemoryCustomTemplateStore()
      : createIndexedDbCustomTemplateStore();
  return customTemplateStore;
}

/** Replaces the storage (tests, or a deliberate reset). */
export function setCustomTemplateStore(store: CustomTemplateStore): void {
  customTemplateStore = store;
}

/** Test-only reset of the module singleton. */
export function resetCustomTemplateStoreForTests(): void {
  customTemplateStore = undefined;
}
