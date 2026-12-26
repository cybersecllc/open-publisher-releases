/**
 * `@opub/core` — document model, Zod schemas, units, command/undo engine, `.opub` I/O, mail merge.
 *
 * M1 is complete: structural Zod schema, unit conversions, the invariant validator, the typed
 * command engine (Immer patches, undo/redo, coalescing) and the `.opub` ZIP container. Mail merge,
 * the last piece of this package's scope, lands with M5 (docs/MILESTONES.md).
 */
export * from "./units.js";
export * from "./schema.js";
export * from "./invariants.js";
export * from "./image.js";
export * from "./mask.js";
export * from "./gradient.js";
export * from "./flip.js";
export * from "./styles.js";
export * from "./commands.js";
export * from "./findReplace.js";
export * from "./opub.js";
export * from "./template.js";
export * from "./mailmerge.js";
export * from "./sheetPacking.js";
export * from "./businessInfo.js";
export * from "./palette.js";
export * from "./otel-spend.js";
export * from "./importText.js";
export * from "./printPackage.js";
export * from "./pubImport.js";
