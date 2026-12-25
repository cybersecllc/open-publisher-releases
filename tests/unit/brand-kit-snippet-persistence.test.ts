/**
 * Brand Kit snippet persistence (issue #222): the IndexedDB repository, not just the memory one.
 *
 * `brand-kit-snippets.test.ts` proves capture/instantiate against an in-memory repository, which
 * cannot show what the issue's first acceptance criterion actually needs: a saved logo still
 * carries its image bytes after a reload, when the source document is gone. These tests run the
 * real `createIndexedDbSnippetRepository` against a fake factory (same shape as
 * `io-indexeddb-lifecycle.test.ts`, no `fake-indexeddb`), open a second repository over the same
 * database to model a reload, and check that a corrupt record is dropped rather than handed to the
 * canvas. The fake settles requests on a microtask, which is enough to prove the transaction
 * handlers are attached before the request is awaited.
 */
import { parseDocument, sha256Hex, type AssetEntry, type Document } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  captureSnippet,
  createIndexedDbSnippetRepository,
  createSnippetStore,
  isBrandSnippet,
  SNIPPET_STORE_NAME,
  type BrandSnippet,
} from "../../apps/web/src/state/brandKitSnippets.js";

const LOGO_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
);

const LOGO_ASSET: AssetEntry = {
  id: "asset_logo",
  filename: "logo.svg",
  mimeType: "image/svg+xml",
  sha256: sha256Hex(LOGO_BYTES),
};

function buildDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "snip-doc",
    title: "Snippets",
    pageSetup: {
      widthPt: 400,
      heightPt: 400,
      margins: { top: 20, bottom: 20, inside: 20, outside: 20 },
    },
    assets: { asset_logo: LOGO_ASSET },
    styles: { paragraph: {}, character: {} },
    stories: {},
    pages: [
      {
        id: "page_1",
        objects: [
          {
            id: "image_logo",
            type: "image",
            x: 10,
            y: 10,
            width: 80,
            height: 80,
            assetId: "asset_logo",
            strokeWidthPt: 0,
          },
        ],
      },
    ],
  });
}

class FakeRequest {
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  result: unknown;
  error: Error | null = null;
  constructor(result: unknown) {
    this.result = result;
  }
}

class FakeStore {
  readonly data = new Map<string, unknown>();
  constructor(private readonly keyPath: string) {}
  put(value: unknown): FakeRequest {
    const request = new FakeRequest(undefined);
    this.data.set((value as Record<string, unknown>)[this.keyPath] as string, value);
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }
  delete(key: string): FakeRequest {
    this.data.delete(key);
    const request = new FakeRequest(undefined);
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }
  getAll(): FakeRequest {
    const request = new FakeRequest([...this.data.values()]);
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }
}

class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: Error | null = null;
  readonly store: FakeStore;
  constructor(store: FakeStore) {
    this.store = store;
  }
  objectStore(): FakeStore {
    return this.store;
  }
  finish(): void {
    queueMicrotask(() => this.oncomplete?.());
  }
}

class FakeDatabase {
  onclose: (() => void) | null = null;
  onversionchange: (() => void) | null = null;
  closed = false;
  /** The repository's upgrade hook is a no-op while this claims every store exists. */
  readonly objectStoreNames = { contains: () => true };
  readonly stores = new Map<string, FakeStore>();
  constructor(private readonly storeKeyPath: string) {}
  createObjectStore(name: string): void {
    this.stores.set(name, new FakeStore(this.storeKeyPath));
  }
  transaction(storeName: string): FakeTransaction {
    const store = this.stores.get(storeName);
    if (store === undefined) throw new Error(`no store ${storeName}`);
    const transaction = new FakeTransaction(store);
    // Every request settles this transaction, exactly like a one-request transaction.
    const put = store.put.bind(store);
    const remove = store.delete.bind(store);
    const getAll = store.getAll.bind(store);
    store.put = (value: unknown) => {
      const request = put(value);
      transaction.finish();
      return request;
    };
    store.delete = (key: string) => {
      const request = remove(key);
      transaction.finish();
      return request;
    };
    store.getAll = () => {
      const request = getAll();
      transaction.finish();
      return request;
    };
    return transaction;
  }
  close(): void {
    this.closed = true;
  }
  simulateClose(): void {
    this.onclose?.();
  }
}

class FakeFactory {
  openCount = 0;
  readonly database = new FakeDatabase("id");
  constructor() {
    this.database.createObjectStore(SNIPPET_STORE_NAME);
  }
  open(): FakeRequest {
    this.openCount += 1;
    const request = new FakeRequest(this.database);
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }
}

function repository(factory: FakeFactory) {
  return createIndexedDbSnippetRepository(() => factory as unknown as IDBFactory);
}

function captureLogo(): BrandSnippet {
  const document = buildDocument();
  const result = captureSnippet(document, document.pages[0]!.objects, {
    name: "Acme logo",
    assetBytes: { asset_logo: LOGO_BYTES },
    newId: () => "snippet_1",
    now: () => new Date("2026-12-22T10:00:00Z"),
  });
  if (!result.ok) throw new Error(result.error);
  return result.snippet;
}

describe("IndexedDB snippet repository", () => {
  it("returns a saved snippet with its image bytes after a reload", async () => {
    const factory = new FakeFactory();
    const snippet = captureLogo();
    await repository(factory).put(snippet);
    expect(factory.openCount).toBe(1);

    // A second repository is the reload: it reads the same database with no shared instance state.
    const reloaded = await repository(factory).list();
    expect(reloaded.map((candidate) => candidate.name)).toEqual(["Acme logo"]);
    const stored = reloaded[0]!;
    expect(isBrandSnippet(stored)).toBe(true);
    expect(stored.createdAtIso).toBe("2026-12-22T10:00:00.000Z");
    expect(stored.assets.asset_logo?.entry).toEqual(LOGO_ASSET);
    expect(new TextDecoder().decode(stored.assets.asset_logo?.bytes)).toBe(
      new TextDecoder().decode(LOGO_BYTES),
    );
  });

  it("deletes a snippet from the database, not just from the list", async () => {
    const factory = new FakeFactory();
    const snippets = repository(factory);
    await snippets.put(captureLogo());
    await snippets.delete("snippet_1");
    expect(await repository(factory).list()).toEqual([]);
  });

  it("drops a corrupt record instead of handing it to the canvas", async () => {
    const factory = new FakeFactory();
    const corrupt = { ...captureLogo(), objects: [] } as BrandSnippet;
    await repository(factory).put(corrupt);
    expect(await repository(factory).list()).toEqual([]);
  });

  it("reopens the database after the browser closes the connection", async () => {
    const factory = new FakeFactory();
    const snippets = repository(factory);
    await snippets.put(captureLogo());
    expect(factory.openCount).toBe(1);

    factory.database.simulateClose();
    expect(await snippets.list()).toHaveLength(1);
    expect(factory.openCount).toBe(2);
  });

  it("reports IndexedDB being unavailable without emptying the list", async () => {
    const store = createSnippetStore(createIndexedDbSnippetRepository(() => undefined));
    await store.getState().load();
    expect(store.getState().error).toBe("IndexedDB is not available in this environment.");
    expect(store.getState().snippets).toEqual([]);
  });
});
