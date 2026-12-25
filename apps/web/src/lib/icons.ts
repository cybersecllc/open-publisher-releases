/**
 * The offline icon library behind Insert → Icon… (issue #210).
 *
 * # Why hand-authored geometry, not a downloaded icon dump
 *
 * An icon is inserted as an `image/svg+xml` asset on an image frame, so the bytes the picker writes
 * are the same bytes `@opub/pdf` sanitises and paints (`packages/pdf/src/svg.ts`). That subset is
 * deliberately small: whitelisted shapes (`rect`, `circle`, `ellipse`, `line`, `polyline`,
 * `polygon`, `path`) with **straight path segments only** — `M/m L/l H/h V/v Z/z` — plus `fill`,
 * `stroke`, `stroke-width` and the `#RGB`/`#RRGGBB` colour syntax. Curves, `style`, `transform`,
 * `stroke-linecap`/`stroke-linejoin` and every other paint attribute are *skipped per element* by
 * the exporter, so a rounded icon would look right on the canvas and vanish from the PDF. Dropping
 * in Lucide's path data wholesale would ship exactly that bug.
 *
 * Every icon below is therefore drawn a second time inside the exporter's straight-segment subset:
 * it renders identically on `PageCanvas` and in an exported PDF, with zero sanitizer warnings (pinned
 * by `tests/icon-library.test.ts` for *every* entry, so a future icon cannot regress it silently).
 * The shapes are original geometry in the Lucide 24 px / 2 px stroke idiom (Lucide is ISC-licensed);
 * this module is MIT, like the rest of the repository.
 *
 * Determinism: no clock, no network, no locale. A given icon + colour always serialises to the same
 * bytes, so the asset `sha256` is stable.
 */

/** The user-space box every bundled icon is drawn in. Square, so a frame keeps its aspect. */
export const ICON_VIEW_BOX = 24;

/** The stroke weight every bundled icon is drawn with, in the 24 px user space. */
export const ICON_STROKE_WIDTH = 2;

/** The default ink, matching the QR dialog and the app's `#111827` body colour. */
export const DEFAULT_ICON_COLOUR = "#111827";

/**
 * Colours the exporter can paint (`packages/pdf/src/svg.ts`): 3- or 6-digit hex. `#RRGGBBAA` and
 * named colours are refused or narrowed there, so the picker only offers what round-trips.
 */
export const ICON_COLOUR_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** The categories the picker groups by; `tag` is what an entry names. */
export type IconCategory = "shapes" | "ui" | "files" | "business" | "devices" | "media";

export interface IconCategoryInfo {
  readonly id: IconCategory;
  readonly label: string;
}

export const ICON_CATEGORIES: readonly IconCategoryInfo[] = [
  { id: "shapes", label: "Shapes" },
  { id: "ui", label: "Actions" },
  { id: "files", label: "Files" },
  { id: "business", label: "Business" },
  { id: "devices", label: "Devices" },
  { id: "media", label: "Media" },
];

export interface IconDefinition {
  /** Stable slug; also the asset filename stem (`calendar.svg`). */
  readonly id: string;
  /** Human label shown under the thumbnail and matched by search. */
  readonly name: string;
  readonly category: IconCategory;
  /**
   * Search keywords. The picker matches these plus the name and category, so "date" finds
   * `calendar` without a synonym table.
   */
  readonly keywords: readonly string[];
  /** Inner markup in the 24 px user space. Carries no paint attributes: the root `<svg>` sets them. */
  readonly body: string;
}

export const ICONS: readonly IconDefinition[] = [
  // ── Shapes ────────────────────────────────────────────────────────────────────────────────────
  {
    id: "square",
    name: "Square",
    category: "shapes",
    keywords: ["box", "rectangle", "block", "frame"],
    body: '<rect x="4" y="4" width="16" height="16" />',
  },
  {
    id: "circle",
    name: "Circle",
    category: "shapes",
    keywords: ["round", "dot", "ellipse", "ring"],
    body: '<circle cx="12" cy="12" r="8" />',
  },
  {
    id: "triangle",
    name: "Triangle",
    category: "shapes",
    keywords: ["delta", "arrow", "play", "shape"],
    body: '<polygon points="12 3 21 20 3 20" />',
  },
  {
    id: "diamond",
    name: "Diamond",
    category: "shapes",
    keywords: ["rhombus", "kite", "shape"],
    body: '<polygon points="12 3 21 12 12 21 3 12" />',
  },
  {
    id: "hexagon",
    name: "Hexagon",
    category: "shapes",
    keywords: ["six", "polygon", "badge"],
    body: '<polygon points="12 3 20 7.5 20 16.5 12 21 4 16.5 4 7.5" />',
  },
  {
    id: "star",
    name: "Star",
    category: "shapes",
    keywords: ["favourite", "rating", "five", "sparkle"],
    body: '<polygon points="12 3 14.2 8.9 20.6 9.2 15.6 13.2 17.3 19.3 12 15.8 6.7 19.3 8.4 13.2 3.4 9.2 9.8 8.9" />',
  },
  {
    id: "shield",
    name: "Shield",
    category: "shapes",
    keywords: ["security", "badge", "guard", "safe"],
    body: '<polygon points="12 2 21 7 12 22 3 7" />',
  },

  // ── Actions / UI ─────────────────────────────────────────────────────────────────────────────
  {
    id: "plus",
    name: "Plus",
    category: "ui",
    keywords: ["add", "new", "create", "cross"],
    body: '<path d="M12 5v14M5 12h14" />',
  },
  {
    id: "minus",
    name: "Minus",
    category: "ui",
    keywords: ["remove", "subtract", "dash"],
    body: '<path d="M5 12h14" />',
  },
  {
    id: "check",
    name: "Check",
    category: "ui",
    keywords: ["tick", "done", "approve", "confirm"],
    body: '<polyline points="4 12 9 17 20 6" />',
  },
  {
    id: "close",
    name: "Close",
    category: "ui",
    keywords: ["x", "cancel", "dismiss", "delete"],
    body: '<path d="M6 6l12 12M18 6l-12 12" />',
  },
  {
    id: "arrow-right",
    name: "Arrow right",
    category: "ui",
    keywords: ["next", "forward", "direction", "east"],
    body: '<path d="M4 12h16M14 6l6 6-6 6" />',
  },
  {
    id: "arrow-left",
    name: "Arrow left",
    category: "ui",
    keywords: ["back", "previous", "direction", "west"],
    body: '<path d="M20 12H4M10 6l-6 6 6 6" />',
  },
  {
    id: "arrow-up",
    name: "Arrow up",
    category: "ui",
    keywords: ["top", "north", "ascending", "upload"],
    body: '<path d="M12 20V4M6 10l6-6 6 6" />',
  },
  {
    id: "arrow-down",
    name: "Arrow down",
    category: "ui",
    keywords: ["bottom", "south", "descending", "download"],
    body: '<path d="M12 4v16M6 14l6 6 6-6" />',
  },
  {
    id: "chevron-right",
    name: "Chevron right",
    category: "ui",
    keywords: ["next", "expand", "caret", "more"],
    body: '<path d="M9 6l6 6-6 6" />',
  },
  {
    id: "chevron-down",
    name: "Chevron down",
    category: "ui",
    keywords: ["expand", "dropdown", "caret", "menu"],
    body: '<path d="M6 9l6 6 6-6" />',
  },
  {
    id: "menu",
    name: "Menu",
    category: "ui",
    keywords: ["hamburger", "bars", "list", "navigation"],
    body: '<path d="M4 7h16M4 12h16M4 17h16" />',
  },
  {
    id: "more-horizontal",
    name: "More",
    category: "ui",
    keywords: ["ellipsis", "dots", "overflow", "options"],
    body: '<circle cx="6" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="18" cy="12" r="1.5" />',
  },
  {
    id: "search",
    name: "Search",
    category: "ui",
    keywords: ["find", "magnifier", "lookup", "query"],
    body: '<circle cx="10.5" cy="10.5" r="6.5" /><path d="M15 15l6 6" />',
  },
  {
    id: "filter",
    name: "Filter",
    category: "ui",
    keywords: ["funnel", "sort", "refine", "narrow"],
    body: '<polygon points="3 5 21 5 13 12 13 21 10 21 10 12" />',
  },
  {
    id: "grid",
    name: "Grid",
    category: "ui",
    keywords: ["table", "cells", "layout", "spreadsheet"],
    body: '<rect x="3" y="3" width="18" height="18" /><path d="M3 9h18M3 15h18M9 3v18M15 3v18" />',
  },
  {
    id: "list",
    name: "List",
    category: "ui",
    keywords: ["rows", "items", "bullets", "index"],
    body: '<circle cx="4" cy="6" r="1" /><circle cx="4" cy="12" r="1" /><circle cx="4" cy="18" r="1" /><path d="M8 6h12M8 12h12M8 18h12" />',
  },
  {
    id: "align-left",
    name: "Align left",
    category: "ui",
    keywords: ["paragraph", "text", "indent", "lines"],
    body: '<path d="M4 6h16M4 11h10M4 16h13M4 21h7" />',
  },
  {
    id: "crosshair",
    name: "Crosshair",
    category: "ui",
    keywords: ["aim", "target", "centre", "precision"],
    body: '<circle cx="12" cy="12" r="7" /><path d="M12 2v5M12 17v5M2 12h5M17 12h5" />',
  },
  {
    id: "target",
    name: "Target",
    category: "ui",
    keywords: ["goal", "bullseye", "aim", "rings"],
    body: '<circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="4" />',
  },
  {
    id: "download",
    name: "Download",
    category: "ui",
    keywords: ["save", "arrow", "file", "receive"],
    body: '<path d="M4 21h16M12 3v12M7 10l5 5 5-5" />',
  },
  {
    id: "upload",
    name: "Upload",
    category: "ui",
    keywords: ["send", "arrow", "file", "publish"],
    body: '<path d="M4 3h16M12 21V9M7 14l5-5 5 5" />',
  },

  // ── Files ────────────────────────────────────────────────────────────────────────────────────
  {
    id: "file",
    name: "File",
    category: "files",
    keywords: ["document", "page", "paper", "sheet"],
    body: '<path d="M6 3h8l4 4v14H6Z" />',
  },
  {
    id: "file-text",
    name: "Text file",
    category: "files",
    keywords: ["document", "notes", "lines", "writing"],
    body: '<path d="M6 3h8l4 4v14H6Z" /><path d="M9 10h6M9 14h6M9 18h4" />',
  },
  {
    id: "folder",
    name: "Folder",
    category: "files",
    keywords: ["directory", "files", "archive", "group"],
    body: '<path d="M3 8h5l2 4h11v9H3Z" />',
  },
  {
    id: "clipboard",
    name: "Clipboard",
    category: "files",
    keywords: ["copy", "paste", "notes", "board"],
    body: '<rect x="5" y="4" width="14" height="18" /><rect x="8" y="2" width="8" height="5" />',
  },
  {
    id: "trash",
    name: "Trash",
    category: "files",
    keywords: ["delete", "bin", "remove", "discard"],
    body: '<path d="M4 6h16M6 6v14h12V6" /><rect x="9" y="2" width="6" height="3" />',
  },
  {
    id: "printer",
    name: "Printer",
    category: "files",
    keywords: ["print", "paper", "output", "press"],
    body: '<rect x="5" y="3" width="14" height="5" /><rect x="3" y="8" width="18" height="9" /><rect x="8" y="17" width="8" height="4" />',
  },
  {
    id: "bookmark",
    name: "Bookmark",
    category: "files",
    keywords: ["save", "ribbon", "favourite", "read"],
    body: '<path d="M6 3h12v18l-6-5-6 5V3Z" />',
  },

  // ── Business ────────────────────────────────────────────────────────────────────────────────
  {
    id: "calendar",
    name: "Calendar",
    category: "business",
    keywords: ["date", "schedule", "event", "month", "appointment"],
    body: '<rect x="3" y="5" width="18" height="16" /><path d="M3 10h18M8 3v2M16 3v2M7 14h2M11 14h2M15 14h2" />',
  },
  {
    id: "clock",
    name: "Clock",
    category: "business",
    keywords: ["time", "hour", "deadline", "schedule", "watch"],
    body: '<circle cx="12" cy="12" r="9" /><path d="M12 8v4l3 2" />',
  },
  {
    id: "mail",
    name: "Mail",
    category: "business",
    keywords: ["email", "envelope", "letter", "message", "contact"],
    body: '<rect x="3" y="6" width="18" height="13" /><polyline points="3 6 12 13 21 6" />',
  },
  {
    id: "calculator",
    name: "Calculator",
    category: "business",
    keywords: ["math", "sum", "invoice", "numbers", "budget"],
    body: '<rect x="4" y="2" width="16" height="20" /><rect x="7" y="5" width="10" height="4" /><path d="M4 13h16M4 17h16M10 13v4M14 13v4" />',
  },
  {
    id: "credit-card",
    name: "Credit card",
    category: "business",
    keywords: ["payment", "pay", "money", "bank", "purchase"],
    body: '<rect x="2" y="5" width="20" height="14" /><path d="M2 11h20" /><rect x="5" y="14" width="6" height="2" />',
  },
  {
    id: "receipt",
    name: "Receipt",
    category: "business",
    keywords: ["invoice", "bill", "tax", "order", "proof"],
    body: '<rect x="5" y="2" width="14" height="20" /><path d="M8 6h8M8 10h8M8 14h5" />',
  },
  {
    id: "tag",
    name: "Tag",
    category: "business",
    keywords: ["label", "price", "sale", "category", "keyword"],
    body: '<path d="M3 8h11l6 4-6 4H3Z" /><circle cx="7" cy="12" r="1.5" />',
  },
  {
    id: "building",
    name: "Building",
    category: "business",
    keywords: ["office", "company", "work", "city", "address"],
    body: '<rect x="5" y="4" width="14" height="17" /><path d="M5 9h14M5 14h14M9 4v2M15 4v2" />',
  },
  {
    id: "home",
    name: "Home",
    category: "business",
    keywords: ["house", "address", "start", "front", "residence"],
    body: '<path d="M3 12l9-8 9 8v9H3Z" /><rect x="10" y="14" width="4" height="7" />',
  },
  {
    id: "person",
    name: "Person",
    category: "business",
    keywords: ["user", "contact", "profile", "account", "people"],
    body: '<circle cx="12" cy="7" r="4" /><path d="M6 21v-5l6-3 6 3v5" />',
  },

  // ── Devices ────────────────────────────────────────────────────────────────────────────────
  {
    id: "phone",
    name: "Phone",
    category: "devices",
    keywords: ["mobile", "smartphone", "call", "device"],
    body: '<rect x="7" y="3" width="10" height="18" /><path d="M10 18h4" />',
  },
  {
    id: "monitor",
    name: "Monitor",
    category: "devices",
    keywords: ["screen", "desktop", "display", "computer"],
    body: '<rect x="3" y="4" width="18" height="11" /><path d="M12 18v3M9 21h6" />',
  },
  {
    id: "camera",
    name: "Camera",
    category: "devices",
    keywords: ["photo", "picture", "lens", "shoot"],
    body: '<rect x="3" y="7" width="18" height="13" /><circle cx="9" cy="13" r="3" /><rect x="14" y="9" width="5" height="3" />',
  },
  {
    id: "compass",
    name: "Compass",
    category: "devices",
    keywords: ["navigate", "direction", "map", "north"],
    body: '<circle cx="12" cy="12" r="9" /><polygon points="12 3 15 12 12 21 9 12" />',
  },
  {
    id: "map-pin",
    name: "Map pin",
    category: "devices",
    keywords: ["location", "place", "address", "map", "marker"],
    body: '<circle cx="12" cy="10" r="6" /><path d="M12 16v6" />',
  },
  {
    id: "globe",
    name: "Globe",
    category: "devices",
    keywords: ["world", "earth", "international", "web", "global"],
    body: '<circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" />',
  },
  {
    id: "sun",
    name: "Sun",
    category: "devices",
    keywords: ["light", "day", "weather", "bright", "summer"],
    body: '<circle cx="12" cy="12" r="4" /><path d="M12 2v4M12 18v4M2 12h4M18 12h4M4 4l3 3M17 17l3 3M20 4l-3 3M7 17l-3 3" />',
  },

  // ── Media ───────────────────────────────────────────────────────────────────────────────────
  {
    id: "image",
    name: "Image",
    category: "media",
    keywords: ["photo", "picture", "graphic", "art"],
    body: '<rect x="3" y="4" width="18" height="16" /><circle cx="8.5" cy="9" r="2" /><polyline points="3 17 8 11 12 14 16 9 21 15" />',
  },
  {
    id: "video",
    name: "Video",
    category: "media",
    keywords: ["film", "movie", "clip", "record", "camera"],
    body: '<rect x="3" y="5" width="18" height="14" /><polygon points="10 9 14 12 10 15" />',
  },
  {
    id: "play",
    name: "Play",
    category: "media",
    keywords: ["start", "run", "media", "begin", "triangle"],
    body: '<polygon points="6 4 20 12 6 20" />',
  },
  {
    id: "volume",
    name: "Volume",
    category: "media",
    keywords: ["speaker", "sound", "audio", "music", "loud"],
    body: '<polygon points="4 9 10 4 10 20 4 15" /><path d="M14 10v4" />',
  },
  {
    id: "chart-bar",
    name: "Bar chart",
    category: "media",
    keywords: ["graph", "stats", "data", "report", "analytics"],
    body: '<rect x="5" y="12" width="3" height="8" /><rect x="11" y="8" width="3" height="12" /><rect x="17" y="5" width="3" height="15" /><path d="M3 21h18" />',
  },
  {
    id: "chart-line",
    name: "Line chart",
    category: "media",
    keywords: ["graph", "trend", "data", "growth", "analytics"],
    body: '<polyline points="3 17 8 11 12 14 16 9 21 4" /><path d="M3 21h18M3 21v-18" />',
  },
];

/** The colour actually written into the SVG: a valid hex from the caller, else the default ink. */
export function normalizeIconColour(colour: string): string {
  const trimmed = colour.trim();
  return ICON_COLOUR_PATTERN.test(trimmed) ? trimmed.toLowerCase() : DEFAULT_ICON_COLOUR;
}

/**
 * The only markup an {@link IconDefinition.body} may carry: whitelisted geometry tags whose
 * attributes are geometry-only and whose values are numbers, points or straight path data.
 *
 * `body` is interpolated into the `<svg>` document, so it is held to this allowlist every time it
 * is serialised (or handed to React). That is what keeps the field from being an injection point:
 * no `<script>`, `<style>`, `<foreignObject>`, event handler (`on…`) or `transform`/`style`
 * attribute survives it, and a value can never break out of its quotes.
 */
export const ICON_BODY_PATTERN =
  /^(?:<(?:rect|circle|ellipse|line|polyline|polygon|path)(?: (?:x|y|width|height|rx|ry|cx|cy|r|x1|y1|x2|y2|points|d)="[0-9A-Za-z .,-]+")* ?\/>)+$/;

/**
 * The gate every body passes through before it becomes markup: returns it unchanged when it is
 * whitelisted geometry, refuses it otherwise.
 *
 * This is a sanitiser in the strictest form — an allowlist that fails closed. It is applied at the
 * point where a body becomes markup rather than only at definition time, so it also covers an
 * `IconDefinition` that is not one of the bundled constants.
 */
export function sanitizeIconBody(body: string): string {
  if (!ICON_BODY_PATTERN.test(body)) {
    throw new Error(`icon body is not whitelisted geometry: ${JSON.stringify(body.slice(0, 60))}`);
  }
  return body;
}

/**
 * Serialises one icon to a complete SVG document.
 *
 * Paint lives on the root `<svg>`, which `@opub/pdf` treats as a real inherited style context — the
 * body stays geometry-only, so an icon can never smuggle a paint attribute past the exporter.
 *
 * Neither interpolation is attacker-controlled: `body` is put through {@link sanitizeIconBody}, a
 * fail-closed geometry allowlist, and `stroke` is a regex-validated `#rgb`/`#rrggbb`. `ICONS` are
 * module constants, so no request data reaches this string.
 */
export function iconSvg(icon: IconDefinition, colour: string = DEFAULT_ICON_COLOUR): string {
  const stroke = normalizeIconColour(colour);
  const body = sanitizeIconBody(icon.body);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ICON_VIEW_BOX} ${ICON_VIEW_BOX}" ` +
    `fill="none" stroke="${stroke}" stroke-width="${ICON_STROKE_WIDTH}">${body}</svg>`
  );
}

/** UTF-8 bytes of {@link iconSvg}: what an image frame's asset stores. */
export function iconSvgBytes(
  icon: IconDefinition,
  colour: string = DEFAULT_ICON_COLOUR,
): Uint8Array {
  return new TextEncoder().encode(iconSvg(icon, colour));
}

/** Case-insensitive match over the name, keywords and category; empty query matches everything. */
export function matchesIcon(icon: IconDefinition, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  if (icon.name.toLowerCase().includes(needle)) return true;
  if (icon.category.includes(needle)) return true;
  return icon.keywords.some((keyword) => keyword.includes(needle));
}

/** The picker's list: category filter plus the text query, alphabetical by name. */
export function filterIcons(
  icons: readonly IconDefinition[],
  query: string,
  category: IconCategory | null,
): readonly IconDefinition[] {
  return icons
    .filter((icon) => (category === null || icon.category === category) && matchesIcon(icon, query))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Look one icon up by slug; `undefined` for an unknown id (a stale asset reference, say). */
export function findIcon(id: string): IconDefinition | undefined {
  return ICONS.find((icon) => icon.id === id);
}
