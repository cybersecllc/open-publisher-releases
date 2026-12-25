/**
 * Editing layer (issue #30): undo/redo, clipboard, duplicate/delete, selection and the keyboard
 * shortcuts that drive them.
 *
 * Pure pieces (`clipboard.ts`, `shortcuts.ts`) are DOM-free so Vitest can test them directly;
 * `editor.ts` is the store/engine bridge, and `EditingLayer` is the only React component.
 */
export * from "./clipboard.js";
export * from "./shortcuts.js";
export * from "./editor.js";
export { EditingLayer } from "./EditingLayer.js";
