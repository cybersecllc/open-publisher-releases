/**
 * File layer for the editor: `.opub` open/save, the asset byte side-car, autosave to IndexedDB and
 * the plain-language error mapping. UI-free except for `downloadBytes`, so Vitest covers the rest
 * without a browser.
 */
export * from "./errors.js";
export * from "./desktop.js";
export * from "./files.js";
export * from "./assetStore.js";
export * from "./autosave.js";
export * from "./emergencyBackup.js";
export * from "./session.js";
