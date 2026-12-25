/**
 * IndexedDB lifecycle (issue #151, item 3): a connection that closed or was version-changed must be
 * forgotten so the next write reopens, and a failed write must reject rather than hang the chain.
 *
 * No browser and no `fake-indexeddb`: the factory below implements just the surface the stores use
 * (`open` → `onsuccess`, `transaction` → `objectStore` → request, then `oncomplete`). Requests and
 * transactions settle on a microtask, which is enough to prove that `transactionDone` is attached
 * *before* the request is awaited (an attach-after-await would miss `oncomplete` and hang).
 */
import { describe, expect, it } from "vitest";

import { createDebouncedAutosave } from "../../apps/web/src/io/autosave.js";
import { createIndexedDbAutosaveStore } from "../../apps/web/src/io/autosave.js";
import { createAutosaveRecord, AUTOSAVE_STORE_NAME } from "../../apps/web/src/io/autosave.js";
import { createIndexedDbCustomTemplateStore } from "../../apps/web/src/templates/customTemplates.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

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
    const key = (value as Record<string, unknown>)[this.keyPath] as string;
    this.data.set(key, value);
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }
  delete(key: string): FakeRequest {
    this.data.delete(key);
    const request = new FakeRequest(undefined);
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }
  get(key: string): FakeRequest {
    const request = new FakeRequest(this.data.get(key));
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
  constructor(
    store: FakeStore,
    readonly fail?: Error,
  ) {
    this.store = store;
  }
  objectStore(): FakeStore {
    return this.store;
  }
  /** Called by the test/fake after the request settles. */
  finish(): void {
    queueMicrotask(() => {
      if (this.fail !== undefined) {
        this.error = this.fail;
        this.onerror?.();
      } else {
        this.oncomplete?.();
      }
    });
  }
}

class FakeDatabase {
  onclose: (() => void) | null = null;
  onversionchange: (() => void) | null = null;
  closed = false;
  readonly objectStoreNames = { contains: () => true };
  readonly stores = new Map<string, FakeStore>();
  private pendingFail: Error | undefined;
  constructor(private readonly storeKeyPath: string) {}
  createObjectStore(name: string): void {
    this.stores.set(name, new FakeStore(this.storeKeyPath));
  }
  transaction(storeName: string): FakeTransaction {
    const store = this.stores.get(storeName);
    if (store === undefined) throw new Error(`no store ${storeName}`);
    const transaction = new FakeTransaction(store, this.pendingFail);
    this.pendingFail = undefined;
    // Wrap the store so each request schedules the transaction's completion.
    const originalPut = store.put.bind(store);
    const originalDelete = store.delete.bind(store);
    const originalGet = store.get.bind(store);
    const originalGetAll = store.getAll.bind(store);
    store.put = (value: unknown) => {
      const request = originalPut(value);
      transaction.finish();
      return request;
    };
    store.delete = (key: string) => {
      const request = originalDelete(key);
      transaction.finish();
      return request;
    };
    store.get = (key: string) => {
      const request = originalGet(key);
      transaction.finish();
      return request;
    };
    store.getAll = () => {
      const request = originalGetAll();
      transaction.finish();
      return request;
    };
    return transaction;
  }
  close(): void {
    this.closed = true;
  }
  /** Simulates the browser closing the connection under memory pressure. */
  simulateClose(): void {
    this.onclose?.();
  }
  simulateVersionChange(): void {
    this.onversionchange?.();
  }
  failNextTransaction(error: Error): void {
    this.pendingFail = error;
  }
}

class FakeFactory {
  openCount = 0;
  readonly database: FakeDatabase;
  constructor(storeKeyPath: string) {
    this.database = new FakeDatabase(storeKeyPath);
    this.database.createObjectStore("autosave");
    this.database.createObjectStore("templates");
  }
  open(): FakeRequest {
    this.openCount += 1;
    const request = new FakeRequest(this.database);
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }
}

const FIXED_TIME = new Date("2026-12-22T09:00:00.000Z");

describe("IndexedDB autosave connection lifecycle", () => {
  it("reopens the database after the browser closes the connection", async () => {
    const factory = new FakeFactory("key");
    const store = createIndexedDbAutosaveStore({ factory: factory as unknown as IDBFactory });
    const record = createAutosaveRecord(createStarterDocument(), {}, { now: () => FIXED_TIME });

    await store.save(record);
    expect(factory.openCount).toBe(1);
    expect(factory.database.stores.get(AUTOSAVE_STORE_NAME)?.data.has("current")).toBe(true);

    factory.database.simulateClose();
    await store.save(record);
    expect(factory.openCount).toBe(2);
  });

  it("reopens after a version-change request closes the connection", async () => {
    const factory = new FakeFactory("key");
    const store = createIndexedDbAutosaveStore({ factory: factory as unknown as IDBFactory });

    await store.save(createAutosaveRecord(createStarterDocument(), {}, { now: () => FIXED_TIME }));
    expect(factory.openCount).toBe(1);

    factory.database.simulateVersionChange();
    expect(factory.database.closed).toBe(true);
    await store.load();
    expect(factory.openCount).toBe(2);
  });

  it("rejects a failed write instead of hanging, and the chain keeps writing", async () => {
    const factory = new FakeFactory("key");
    const store = createIndexedDbAutosaveStore({ factory: factory as unknown as IDBFactory });
    const errors: unknown[] = [];
    const saved: string[] = [];
    const autosave = createDebouncedAutosave(store, {
      delayMs: 0,
      now: () => FIXED_TIME,
      onError: (error) => errors.push(error),
      onSaved: (record) => saved.push(record.savedAtIso),
    });
    const document = createStarterDocument();

    const quota = new Error("QuotaExceededError");
    factory.database.failNextTransaction(quota);
    autosave.schedule(document, {});
    await autosave.flush();

    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("QuotaExceededError");
    expect(saved).toHaveLength(0);

    // The next write still goes through: one failed transaction must not wedge the chain.
    autosave.schedule(document, {});
    await autosave.flush();
    expect(saved).toHaveLength(1);
  });
});

describe("IndexedDB custom-template connection lifecycle", () => {
  it("reopens after the browser closes the connection", async () => {
    const factory = new FakeFactory("id");
    const store = createIndexedDbCustomTemplateStore({
      factory: factory as unknown as IDBFactory,
    });
    const record = {
      schemaVersion: 1 as const,
      id: "tpl_1",
      name: "Template",
      description: "",
      savedAtIso: FIXED_TIME.toISOString(),
      document: createStarterDocument(),
      assets: {},
    };

    await store.save(record);
    expect(factory.openCount).toBe(1);

    factory.database.simulateClose();
    await store.save(record);
    expect(factory.openCount).toBe(2);
  });
});
