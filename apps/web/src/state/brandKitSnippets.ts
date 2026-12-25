/**
 * Reusable object snippets in the Brand Kit (issue #222).
 *
 * A snippet is a *detached* copy of a selection: the page objects, the stories their text frames
 * reference, and the image assets (metadata **and bytes**) they display. It is stored without any
 * reference to the document it came from, which is what makes a logo reusable across flyers, and
 * why insertion re-ids everything — two copies of the same snippet on one page must not share an
 * object id, a story id or an asset id.
 *
 * The module is split so the risky parts are testable without a browser: {@link captureSnippet}
 * and {@link instantiateSnippet} are pure (bytes are passed in / handed back), {@link
 * addSnippetCommand} builds the ordinary undoable `AddObjects` command, and the persistence layer
 * is a three-method repository with an in-memory implementation for tests and an IndexedDB
 * implementation for the browser.
 */
import {
  PageObjectSchema,
  type AddObjects,
  type AssetEntry,
  type Document,
  type PageObject,
  type Story,
} from "@opub/core";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

import { createConnectionProvider, runInTransaction } from "../io/idb.js";

/** Bumped when the stored snippet shape changes; a foreign record is ignored, not migrated. */
export const SNIPPET_SCHEMA_VERSION = 1;

/** `opub.brandKit` localStorage sibling, in IndexedDB because asset bytes do not fit a string. */
export const SNIPPET_DB_NAME = "opub-brand-kit";
export const SNIPPET_STORE_NAME = "snippets";
const SNIPPET_DB_VERSION = 1;

export interface SnippetAsset {
  readonly entry: AssetEntry;
  readonly bytes: Uint8Array;
}

/** One saved snippet, as stored. Ids are the *template* ids; insertion mints fresh ones. */
export interface BrandSnippet {
  readonly schemaVersion: typeof SNIPPET_SCHEMA_VERSION;
  readonly id: string;
  readonly name: string;
  readonly createdAtIso: string;
  readonly objects: readonly PageObject[];
  readonly stories: Readonly<Record<string, Story>>;
  readonly assets: Readonly<Record<string, SnippetAsset>>;
}

export type CaptureSnippetResult =
  | { readonly ok: true; readonly snippet: BrandSnippet }
  | { readonly ok: false; readonly error: string };

export interface CaptureSnippetOptions {
  /** The user's name for the snippet; trimmed, and must not be blank. */
  readonly name: string;
  /** Raw bytes for every asset the selection references, from `useAssetStore`. */
  readonly assetBytes: Readonly<Record<string, Uint8Array>>;
  readonly newId?: () => string;
  readonly now?: () => Date;
}

/** Fresh id source shared by capture/instantiate; mirrors `state/newDocument.ts`. */
function defaultNewId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const suffix = uuid ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `snippet_${suffix}`;
}

function collectStoryIds(objects: readonly PageObject[], into: Set<string>): void {
  for (const object of objects) {
    if (object.type === "text") into.add(object.storyId);
    else if (object.type === "group") collectStoryIds(object.children, into);
  }
}

function collectAssetIds(objects: readonly PageObject[], into: Set<string>): void {
  for (const object of objects) {
    if (object.type === "image") into.add(object.assetId);
    else if (object.type === "group") collectAssetIds(object.children, into);
  }
}

/**
 * Snapshots `objects` (already filtered to the selection) into a snippet.
 *
 * Refuses rather than saves something that would render broken later: an empty selection, a blank
 * name, a missing story, or an image whose bytes are not in the asset side-car. The caller only
 * gets a snippet that is guaranteed to insert cleanly.
 */
export function captureSnippet(
  document: Document,
  objects: readonly PageObject[],
  options: CaptureSnippetOptions,
): CaptureSnippetResult {
  if (objects.length === 0) {
    return { ok: false, error: "Select at least one object to save as a snippet." };
  }
  const name = options.name.trim();
  if (name === "") return { ok: false, error: "Give the snippet a name." };

  const storyIds = new Set<string>();
  collectStoryIds(objects, storyIds);
  const stories: Record<string, Story> = {};
  for (const storyId of storyIds) {
    const story = document.stories[storyId];
    if (story === undefined) {
      return { ok: false, error: "The selection references a missing story." };
    }
    stories[storyId] = structuredClone(story);
  }

  const assetIds = new Set<string>();
  collectAssetIds(objects, assetIds);
  const assets: Record<string, SnippetAsset> = {};
  for (const assetId of assetIds) {
    const entry = document.assets[assetId];
    if (entry === undefined) {
      return {
        ok: false,
        error: "The selection references an image that is not stored in the document.",
      };
    }
    const bytes = options.assetBytes[assetId];
    if (bytes === undefined) {
      return { ok: false, error: "The selection references an image with no stored bytes." };
    }
    assets[assetId] = { entry: structuredClone(entry), bytes: bytes.slice() };
  }

  const newId = options.newId ?? defaultNewId;
  const now = options.now ?? (() => new Date());
  return {
    ok: true,
    snippet: {
      schemaVersion: SNIPPET_SCHEMA_VERSION,
      id: newId(),
      name,
      createdAtIso: now().toISOString(),
      objects: objects.map((object) => structuredClone(object)),
      stories,
      assets,
    },
  };
}

export interface SnippetInstance {
  /** Freshly re-ided objects, ready for `AddObjects`. */
  readonly objects: PageObject[];
  readonly stories: Record<string, Story>;
  /** Fresh asset entries, keyed by the new asset ids the objects point at. */
  readonly assets: Record<string, AssetEntry>;
  /** Bytes for the same new asset ids; register these in the asset store before executing. */
  readonly assetBytes: Record<string, Uint8Array>;
}

function remapObjectIds(
  objects: readonly PageObject[],
  idMap: Map<string, string>,
  newId: () => string,
): void {
  for (const object of objects) {
    const id = newId();
    idMap.set(object.id, id);
    object.id = id;
    if (object.type === "group") remapObjectIds(object.children, idMap, newId);
  }
}

/**
 * Turns a stored snippet into objects that can be added to a page: every object id (nested group
 * children included), story id and image asset id is replaced with a fresh one, and frame links
 * that pointed at a frame inside the snippet are re-pointed at its copy (links leaving the
 * snippet become `null`, so a pasted frame never links into an unrelated story).
 */
export function instantiateSnippet(
  snippet: BrandSnippet,
  options: { readonly newId?: () => string } = {},
): SnippetInstance {
  const newId = options.newId ?? defaultNewId;
  const objects = snippet.objects.map((object) => structuredClone(object)) as PageObject[];

  const idMap = new Map<string, string>();
  remapObjectIds(objects, idMap, newId);

  const storyMap = new Map<string, string>();
  const stories: Record<string, Story> = {};
  const assetMap = new Map<string, string>();
  const assets: Record<string, AssetEntry> = {};
  const assetBytes: Record<string, Uint8Array> = {};
  for (const [assetId, asset] of Object.entries(snippet.assets)) {
    const nextId = newId();
    assetMap.set(assetId, nextId);
    assets[nextId] = { ...structuredClone(asset.entry), id: nextId };
    assetBytes[nextId] = asset.bytes.slice();
  }

  const walk = (list: PageObject[]): void => {
    for (const object of list) {
      if (object.type === "text") {
        let nextStoryId = storyMap.get(object.storyId);
        if (nextStoryId === undefined) {
          const story = snippet.stories[object.storyId];
          if (story === undefined) {
            throw new Error(`Snippet "${snippet.name}" references an unknown story.`);
          }
          nextStoryId = newId();
          storyMap.set(object.storyId, nextStoryId);
          stories[nextStoryId] = { ...structuredClone(story), id: nextStoryId };
        }
        object.storyId = nextStoryId;
        if (object.prevFrameId !== undefined && object.prevFrameId !== null) {
          object.prevFrameId = idMap.get(object.prevFrameId) ?? null;
        }
        if (object.nextFrameId !== undefined && object.nextFrameId !== null) {
          object.nextFrameId = idMap.get(object.nextFrameId) ?? null;
        }
      } else if (object.type === "image") {
        const nextAssetId = assetMap.get(object.assetId);
        if (nextAssetId === undefined) {
          throw new Error(`Snippet "${snippet.name}" references an unknown image asset.`);
        }
        object.assetId = nextAssetId;
      } else if (object.type === "group") {
        walk(object.children);
      }
    }
  };
  walk(objects);

  return { objects, stories, assets, assetBytes };
}

/**
 * The single command that inserts a snippet copy on `pageId`. It is an ordinary `AddObjects`, so
 * the store's engine handles undo/redo, z-order and the redo stack with no special casing.
 */
export function addSnippetCommand(
  snippet: BrandSnippet,
  options: { readonly pageId: string; readonly newId?: () => string },
): { readonly command: AddObjects; readonly instance: SnippetInstance } {
  const instance = instantiateSnippet(snippet, options);
  return {
    command: {
      type: "AddObjects",
      pageId: options.pageId,
      objects: instance.objects,
      stories: instance.stories,
      assets: instance.assets,
    },
    instance,
  };
}

/** Validates a value read back from storage; one malformed object drops the whole snippet. */
export function isBrandSnippet(value: unknown): value is BrandSnippet {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== SNIPPET_SCHEMA_VERSION) return false;
  if (typeof record.id !== "string" || record.id === "") return false;
  if (typeof record.name !== "string" || record.name === "") return false;
  if (typeof record.createdAtIso !== "string") return false;
  if (!Array.isArray(record.objects) || record.objects.length === 0) return false;
  if (!record.objects.every((object) => PageObjectSchema.safeParse(object).success)) return false;
  if (typeof record.stories !== "object" || record.stories === null) return false;
  if (typeof record.assets !== "object" || record.assets === null) return false;
  for (const asset of Object.values(record.assets)) {
    if (typeof asset !== "object" || asset === null) return false;
    const candidate = asset as Record<string, unknown>;
    if (!(candidate.bytes instanceof Uint8Array)) return false;
    if (typeof candidate.entry !== "object" || candidate.entry === null) return false;
  }
  return true;
}

/** The three operations the panel needs; small enough to fake in a unit test. */
export interface SnippetRepository {
  list: () => Promise<BrandSnippet[]>;
  put: (snippet: BrandSnippet) => Promise<void>;
  delete: (id: string) => Promise<void>;
}

/** Newest first, matching the panel's list order. */
function sortSnippets(snippets: BrandSnippet[]): BrandSnippet[] {
  return [...snippets].sort((left, right) => right.createdAtIso.localeCompare(left.createdAtIso));
}

export function createMemorySnippetRepository(
  initial: readonly BrandSnippet[] = [],
): SnippetRepository {
  const records = new Map(initial.map((snippet) => [snippet.id, snippet]));
  return {
    list: () => Promise.resolve(sortSnippets([...records.values()])),
    put: (snippet) => {
      records.set(snippet.id, snippet);
      return Promise.resolve();
    },
    delete: (id) => {
      records.delete(id);
      return Promise.resolve();
    },
  };
}

/**
 * Browser persistence. Asset bytes ride along in the same record (structured clone stores
 * `Uint8Array` natively), so a snippet survives a reload even after the source document is closed.
 */
export function createIndexedDbSnippetRepository(
  factory: () => IDBFactory | undefined = () => globalThis.indexedDB,
): SnippetRepository {
  const open = createConnectionProvider({
    factory,
    dbName: SNIPPET_DB_NAME,
    version: SNIPPET_DB_VERSION,
    upgrade: (database) => {
      if (!database.objectStoreNames.contains(SNIPPET_STORE_NAME)) {
        database.createObjectStore(SNIPPET_STORE_NAME, { keyPath: "id" });
      }
    },
  });

  return {
    list: async () => {
      const database = await open();
      const records = await runInTransaction<BrandSnippet[]>(
        database,
        SNIPPET_STORE_NAME,
        "readonly",
        (store) => store.getAll() as IDBRequest<BrandSnippet[]>,
      );
      return sortSnippets(records.filter(isBrandSnippet));
    },
    put: async (snippet) => {
      const database = await open();
      await runInTransaction(
        database,
        SNIPPET_STORE_NAME,
        "readwrite",
        (store) => store.put(snippet) as IDBRequest<IDBValidKey>,
      );
    },
    delete: async (id) => {
      const database = await open();
      await runInTransaction(
        database,
        SNIPPET_STORE_NAME,
        "readwrite",
        (store) => store.delete(id) as IDBRequest<undefined>,
      );
    },
  };
}

export interface SnippetStoreApi {
  snippets: BrandSnippet[];
  loading: boolean;
  error: string | null;
  load: () => Promise<void>;
  save: (snippet: BrandSnippet) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Snippet list state over a repository. A failing repository sets `error` and leaves the list
 * intact — a broken IndexedDB must not take the editor down with it — and `save`/`remove` re-read
 * the list so the panel always shows what is actually stored.
 */
export function createSnippetStore(repository: SnippetRepository) {
  return createStore<SnippetStoreApi>()((set, get) => ({
    snippets: [],
    loading: false,
    error: null,

    load: async () => {
      set({ loading: true });
      try {
        set({ snippets: await repository.list(), loading: false, error: null });
      } catch (error) {
        set({ loading: false, error: messageOf(error) });
      }
    },

    save: async (snippet) => {
      try {
        await repository.put(snippet);
      } catch (error) {
        set({ error: messageOf(error) });
        return false;
      }
      await get().load();
      return true;
    },

    remove: async (id) => {
      try {
        await repository.delete(id);
      } catch (error) {
        set({ error: messageOf(error) });
        return false;
      }
      await get().load();
      return true;
    },
  }));
}

/** The app's snippet store, backed by IndexedDB (falls back to an empty list where it is absent). */
export const snippetStore = createSnippetStore(createIndexedDbSnippetRepository());

/** React binding: `useBrandSnippetStore((state) => state.snippets)`. */
export function useBrandSnippetStore<T>(selector: (state: SnippetStoreApi) => T): T {
  return useStore(snippetStore, selector);
}
