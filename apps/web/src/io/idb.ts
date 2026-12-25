/**
 * IndexedDB plumbing shared by the editor's two stores (autosave and custom templates).
 *
 * Both databases need the same three rules, and getting any of them wrong is a silent data-loss
 * bug rather than a visible one, so they live here once and are unit-tested against a fake factory:
 *
 *   - **A transaction's `complete`/`error` handlers are attached before the request is awaited.**
 *     `transactionDone` must be wired up while the transaction is still open; attaching it after
 *     `requestToPromise` resolves can miss a transaction that already committed, which would hang
 *     the promise forever (or, worse, resolve before the data was durable).
 *   - **A closed connection is forgotten.** When the browser closes a connection (`onclose`, under
 *     memory pressure) or another tab asks for a version change (`onversionchange`), the memoised
 *     promise is cleared so the next call reopens instead of throwing `InvalidStateError` forever.
 *   - **Failures reject, they never hang.** Every request, transaction and open path settles.
 */

export function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

export function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/**
 * Runs one request in a fresh transaction and resolves only after that transaction commits.
 *
 * The commit wait is deliberate: callers treat `save()` resolving as "it is on disk". A request
 * that fails settles the transaction too, so the request error is re-thrown and the transaction
 * rejection is swallowed (it is the same failure, and re-raising it would be an unhandled
 * rejection).
 */
export async function runInTransaction<T>(
  database: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const transaction = database.transaction(storeName, mode);
  // Attach the completion handlers *first*: the request below may settle in the same task the
  // transaction commits in, and a handler attached afterwards could observe a closed transaction.
  const done = transactionDone(transaction);
  let result: T;
  try {
    result = await requestToPromise(run(transaction.objectStore(storeName)));
  } catch (error) {
    await done.catch(() => undefined);
    throw error;
  }
  await done;
  return result;
}

export interface ConnectionProviderOptions {
  /** Returns the factory to use, or `undefined` when IndexedDB is unavailable. */
  factory: () => IDBFactory | undefined;
  dbName: string;
  version: number;
  /** Creates the object store(s) on first open; called from `onupgradeneeded`. */
  upgrade: (database: IDBDatabase) => void;
}

/**
 * Returns a memoised `open()` for one database. The returned function reopens after the browser
 * closes the connection or another tab requests a version change, so a long editing session keeps
 * autosaving instead of failing every write once the first connection is gone.
 */
export function createConnectionProvider(
  options: ConnectionProviderOptions,
): () => Promise<IDBDatabase> {
  const { factory, dbName, version, upgrade } = options;
  let connection: Promise<IDBDatabase> | undefined;

  return () => {
    const factoryInstance = factory();
    if (factoryInstance === undefined) {
      return Promise.reject(new Error("IndexedDB is not available in this environment."));
    }
    if (connection !== undefined) return connection;

    const self = new Promise<IDBDatabase>((resolve, reject) => {
      const request = factoryInstance.open(dbName, version);
      request.onupgradeneeded = () => upgrade(request.result);
      request.onsuccess = () => {
        const database = request.result;
        // Forget this connection the moment it is closed, so the next call reopens.
        const forget = () => {
          if (connection === self) connection = undefined;
        };
        database.onclose = forget;
        database.onversionchange = () => {
          database.close();
          forget();
        };
        resolve(database);
      };
      request.onerror = () => reject(request.error ?? new Error("Could not open IndexedDB"));
      request.onblocked = () => reject(new Error("IndexedDB upgrade blocked by another tab"));
    });
    connection = self;
    self.catch(() => {
      if (connection === self) connection = undefined;
    });
    return self;
  };
}
