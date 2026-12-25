/**
 * Clipboard for page objects (issue #30).
 *
 * The payload is plain `.opub` JSON — the exact object/story/asset shapes the document schema
 * defines — wrapped in a small envelope (`format`/`version`) so a paste can tell our data apart
 * from arbitrary text on the system clipboard:
 *
 * ```json
 * {
 *   "format": "opub-clipboard",
 *   "version": 1,
 *   "documentId": "doc_…",
 *   "objects": [ …PageObject… ],
 *   "stories": { "story_title": { "id": "story_title", "paragraphs": [ … ] } },
 *   "assets": { "asset_logo": { "entry": { …AssetEntry… }, "dataBase64": "…" } }
 * }
 * ```
 *
 * Everything here is pure: no DOM, no clipboard API, no store. `apps/web/src/editing/editor.ts`
 * is the only caller that touches `navigator.clipboard`, which is what lets Vitest exercise the
 * round trip — serialise, parse, paste — without a browser.
 *
 * Pasting never reuses an id blindly. Objects and stories always get fresh ids; asset ids are
 * re-keyed into the target document, reusing an existing entry when its sha256 already matches so
 * the same image is not stored twice.
 */
import {
  type AssetEntry,
  type Document,
  type PageObject,
  type Page,
  type Story,
  AssetEntrySchema,
  PageObjectSchema,
  StorySchema,
  sha256Hex,
  type AddObjects,
} from "@opub/core";

/** Envelope marker written to the clipboard. */
export const CLIPBOARD_FORMAT = "opub-clipboard";

/** Bumped whenever the payload shape changes in a way a paste must reject. */
export const CLIPBOARD_VERSION = 1;

/** Points a pasted copy is shifted by, so it is visible next to the original. */
export const PASTE_OFFSET_PT = 12;

/**
 * Largest clipboard payload accepted on paste, in UTF-16 code units (~32 MiB of ASCII JSON).
 *
 * The text arrives from an untrusted system clipboard: parsing a crafted multi-hundred-megabyte
 * string would freeze or OOM the editor before any validation could reject it, so the cap is
 * checked before `JSON.parse` and the text is dropped whole.
 */
export const MAX_CLIPBOARD_PAYLOAD_CHARS = 32 * 1024 * 1024;

/** Largest decoded byte length accepted for a single clipboard asset (16 MiB). */
export const MAX_CLIPBOARD_ASSET_BYTES = 16 * 1024 * 1024;

/** Asset bytes travel with the payload as base64, so a copy works across documents and tabs. */
export interface ClipboardAsset {
  entry: AssetEntry;
  dataBase64: string;
}

/** The JSON written by copy and read by paste. */
export interface ClipboardPayload {
  format: typeof CLIPBOARD_FORMAT;
  version: typeof CLIPBOARD_VERSION;
  /** Id of the document the objects came from (informational; never trusted). */
  documentId: string;
  objects: PageObject[];
  stories: Record<string, Story>;
  assets: Record<string, ClipboardAsset>;
}

/** Allocates ids for pasted objects/stories/assets. Injectable so tests are deterministic. */
export type IdFactory = (kind: string) => string;

/** Default id factory: a kind-scoped UUID, falling back to time + randomness without crypto. */
export function createIdFactory(): IdFactory {
  return (kind) => {
    const uuid = globalThis.crypto?.randomUUID?.();
    const suffix = uuid ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    return `${kind}_${suffix}`;
  };
}

// ---------------------------------------------------------------------------------------------
// base64 (browser + Node: btoa/atob are global in both)
// ---------------------------------------------------------------------------------------------

/** Base64-encodes bytes in chunks — a single spread of a large image would blow the stack. */
export function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return globalThis.btoa(binary);
}

/** Decodes base64 back to bytes; a malformed payload throws (caught by `parseClipboard`). */
export function decodeBase64(text: string): Uint8Array {
  const binary = globalThis.atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ---------------------------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------------------------

/** Clones plain JSON so the payload can never alias (or mutate) the live document. */
function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Visits every object in a selection, including group children. */
function walkObjects(objects: readonly PageObject[], visit: (object: PageObject) => void): void {
  for (const object of objects) {
    visit(object);
    if (object.type === "group") walkObjects(object.children, visit);
  }
}

/** Finds a top-level object by id on `page`. */
export function findTopLevelObject(page: Page, id: string): PageObject | undefined {
  return page.objects.find((object) => object.id === id);
}

/** True when `object` is `id` or a group inside it contains `id`. */
function containsObjectId(object: PageObject, id: string): boolean {
  if (object.id === id) return true;
  return object.type === "group" && object.children.some((child) => containsObjectId(child, id));
}

/**
 * Resolves a clicked object id to the top-level object that owns it. The canvas paints group
 * children as their own elements, but selecting one selects its group — paste and delete treat a
 * group as a unit.
 */
export function topLevelObjectId(page: Page, objectId: string): string | null {
  const owner = page.objects.find((object) => containsObjectId(object, objectId));
  return owner?.id ?? null;
}

/**
 * Builds the clipboard payload for the selected top-level objects of `page`.
 *
 * Frame links that point outside the copied set are cut, so a copied frame never claims a
 * next/prev frame that was left behind. Returns `null` when nothing usable is selected.
 */
export function buildClipboardPayload(
  document: Document,
  pageId: string,
  objectIds: readonly string[],
  assets: Readonly<Record<string, Uint8Array>> = {},
): ClipboardPayload | null {
  const page = document.pages.find((candidate) => candidate.id === pageId);
  if (page === undefined) return null;

  const wanted = new Set(objectIds);
  const selected = page.objects.filter((object) => wanted.has(object.id));
  if (selected.length === 0) return null;

  const copied = cloneJson(selected);
  const copiedIds = new Set<string>();
  walkObjects(copied, (object) => copiedIds.add(object.id));

  const stories: Record<string, Story> = {};
  const copiedAssets: Record<string, ClipboardAsset> = {};

  walkObjects(copied, (object) => {
    if (object.type === "text") {
      if (object.nextFrameId !== undefined && !copiedIds.has(object.nextFrameId ?? "")) {
        object.nextFrameId = null;
      }
      if (object.prevFrameId !== undefined && !copiedIds.has(object.prevFrameId ?? "")) {
        object.prevFrameId = null;
      }
      const story = document.stories[object.storyId];
      if (story !== undefined) stories[object.storyId] = cloneJson(story);
    } else if (object.type === "image") {
      const entry = document.assets[object.assetId];
      if (entry !== undefined) {
        const bytes = assets[object.assetId];
        copiedAssets[object.assetId] = {
          entry: cloneJson(entry),
          dataBase64: bytes === undefined ? "" : encodeBase64(bytes),
        };
      }
    }
  });

  return {
    format: CLIPBOARD_FORMAT,
    version: CLIPBOARD_VERSION,
    documentId: document.id,
    objects: copied,
    stories,
    assets: copiedAssets,
  };
}

/** Serialises the selection for the system clipboard; `null` when nothing is selected. */
export function serializeObjectsForClipboard(
  document: Document,
  pageId: string,
  objectIds: readonly string[],
  assets: Readonly<Record<string, Uint8Array>> = {},
): string | null {
  const payload = buildClipboardPayload(document, pageId, objectIds, assets);
  return payload === null ? null : serializeClipboardPayload(payload);
}

/** `JSON.stringify` — plain JSON only, so the payload survives any text channel. */
export function serializeClipboardPayload(payload: ClipboardPayload): string {
  return JSON.stringify(payload);
}

// ---------------------------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Longest base64 string that can still decode to `MAX_CLIPBOARD_ASSET_BYTES` bytes. */
const MAX_CLIPBOARD_ASSET_BASE64_CHARS = Math.ceil(MAX_CLIPBOARD_ASSET_BYTES / 3) * 4;

/**
 * Record keys that would rewire an object's prototype instead of adding a member.
 *
 * `JSON.parse` materialises `{"__proto__": …}` as an own property, but the assignment that builds
 * the payload's `stories`/`assets` map goes through the `__proto__` setter — so a crafted payload
 * could replace the prototype of a map the editor then reads as trusted data.
 */
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** True when `key` may be used to build a record without touching its prototype chain. */
export function isSafeRecordKey(key: string): boolean {
  return !FORBIDDEN_RECORD_KEYS.has(key);
}

const CHAR_PLUS = 0x2b; // "+"
const CHAR_SLASH = 0x2f; // "/"
const CHAR_ZERO = 0x30;
const CHAR_NINE = 0x39;
const CHAR_UPPER_A = 0x41;
const CHAR_UPPER_Z = 0x5a;
const CHAR_LOWER_A = 0x61;
const CHAR_LOWER_Z = 0x7a;
const CHAR_EQUALS = 0x3d; // "="

/**
 * Well-formed, padded base64 as `encodeBase64` writes it: whole four-character groups, the standard
 * alphabet, and at most two trailing `=`.
 *
 * `atob` is deliberately lenient — it ignores whitespace and accepts unpadded groups — so the shape
 * has to be pinned here, before any decode can see the text. The check is also what keeps
 * `InvalidCharacterError` inside this module: `pasteObjectsIntoDocument` never decodes unvalidated
 * input.
 *
 * A hand-written scan, not a regular expression: a 20 MiB asset string is exactly the input this
 * guard must survive, and V8's regexp engine can blow the stack on one that large.
 */
export function isBase64Text(text: string): boolean {
  // Every base64 group is four characters, padding included.
  if (text.length % 4 !== 0) return false;
  let padding = 0;
  while (padding < text.length && text.charCodeAt(text.length - padding - 1) === CHAR_EQUALS) {
    padding += 1;
  }
  // A group pads with `=` only to fill two or three data characters, never four.
  if (padding > 2) return false;
  const bodyLength = text.length - padding;
  for (let i = 0; i < bodyLength; i += 1) {
    const code = text.charCodeAt(i);
    const isLetter =
      (code >= CHAR_UPPER_A && code <= CHAR_UPPER_Z) ||
      (code >= CHAR_LOWER_A && code <= CHAR_LOWER_Z);
    const isDigit = code >= CHAR_ZERO && code <= CHAR_NINE;
    if (!isLetter && !isDigit && code !== CHAR_PLUS && code !== CHAR_SLASH) return false;
  }
  return true;
}

/**
 * Stable codes for every reason a clipboard paste is refused.
 *
 * Parsing stays non-throwing — a paste of untrusted clipboard text must do nothing, not crash the
 * editor — so the rejection is a value the caller can inspect and the UI can explain, in the same
 * code-and-message shape the `.opub` layer uses.
 */
export type ClipboardErrorCode =
  | "clipboard-too-large"
  | "clipboard-unreadable"
  | "clipboard-malformed"
  | "clipboard-unsafe-key"
  | "clipboard-asset-too-large"
  | "clipboard-invalid-base64"
  | "clipboard-sha256-mismatch";

/** One refused paste: the stable reason plus a sentence naming the offending value. */
export interface ClipboardParseError {
  readonly code: ClipboardErrorCode;
  readonly message: string;
}

/** Result of `parseClipboardResult`: the payload, or a typed reason it was refused. */
export type ClipboardParseResult =
  | { readonly ok: true; readonly payload: ClipboardPayload }
  | { readonly ok: false; readonly error: ClipboardParseError };

function refuse(
  code: ClipboardErrorCode,
  message: string,
): { ok: false; error: ClipboardParseError } {
  return { ok: false, error: { code, message } };
}

/**
 * Bytes already decoded *and* hash-verified during `parseClipboard`, so the paste that follows does
 * not hash the same multi-megabyte asset twice. Keyed by the asset object the parse returned.
 */
const verifiedAssetBytes = new WeakMap<ClipboardAsset, Uint8Array>();

type ClipboardAssetBytes =
  | { readonly ok: true; readonly bytes: Uint8Array | null }
  | { readonly ok: false; readonly error: ClipboardParseError };

/**
 * Decodes one clipboard asset and verifies it against the entry's declared `sha256`.
 *
 * `bytes` is `null` when the asset carries no bytes at all (an empty `dataBase64`: the paste then
 * reuses a matching entry already in the document). Every other doubt is a refusal: encoded or
 * decoded size past the caps, base64 that is not well-formed, or bytes that do not hash to the
 * declared sha256. Mismatched bytes would otherwise enter the asset store and later fail the
 * `.opub` save with `asset-sha256-mismatch`, long after the paste that caused it.
 */
function readClipboardAssetBytes(asset: ClipboardAsset): ClipboardAssetBytes {
  const cached = verifiedAssetBytes.get(asset);
  if (cached !== undefined) return { ok: true, bytes: cached };
  if (asset.dataBase64.length === 0) return { ok: true, bytes: null };
  // Reject on the encoded length first: decoding a 100 MiB string just to learn it is too big
  // would already have cost the memory the cap exists to protect.
  if (asset.dataBase64.length > MAX_CLIPBOARD_ASSET_BASE64_CHARS) {
    return refuse(
      "clipboard-asset-too-large",
      `An image in the clipboard carries ${asset.dataBase64.length} characters of data, past the ` +
        `${MAX_CLIPBOARD_ASSET_BYTES}-byte limit for a pasted image.`,
    );
  }
  if (!isBase64Text(asset.dataBase64)) {
    return refuse(
      "clipboard-invalid-base64",
      `The data for image “${asset.entry.id}” in the clipboard is not valid base64.`,
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(asset.dataBase64);
  } catch {
    // Kept even though `isBase64Text` above should have caught every case: the decode is the real
    // authority, and a paste must never throw.
    return refuse(
      "clipboard-invalid-base64",
      `The data for image “${asset.entry.id}” in the clipboard could not be decoded.`,
    );
  }
  if (bytes.length > MAX_CLIPBOARD_ASSET_BYTES) {
    return refuse(
      "clipboard-asset-too-large",
      `The data for image “${asset.entry.id}” decodes to more than ` +
        `${MAX_CLIPBOARD_ASSET_BYTES} bytes, past the limit for a pasted image.`,
    );
  }
  if (sha256Hex(bytes) !== asset.entry.sha256) {
    return refuse(
      "clipboard-sha256-mismatch",
      `The data for image “${asset.entry.id}” in the clipboard does not match its recorded ` +
        `checksum, so it was refused.`,
    );
  }
  verifiedAssetBytes.set(asset, bytes);
  return { ok: true, bytes };
}

/**
 * Decodes one clipboard asset and verifies it against the entry's declared `sha256`.
 *
 * Returns `null` when the asset carries no bytes, when the base64 is malformed, when the decoded
 * bytes would exceed `MAX_CLIPBOARD_ASSET_BYTES`, or when the bytes do not hash to the declared
 * sha256 — a paste of such a payload is dropped whole rather than half-applied.
 */
export function decodeClipboardAsset(asset: ClipboardAsset): Uint8Array | null {
  const result = readClipboardAssetBytes(asset);
  return result.ok ? result.bytes : null;
}

/**
 * Parses and validates clipboard text, keeping the reason when it is refused.
 *
 * This is the full result behind `parseClipboard`; the `.opub`-style code says why (`too large`,
 * `unsafe key`, `invalid base64`, `sha256 mismatch`, …) so a paste can be explained without ever
 * throwing. Nothing is decoded before its size and base64 shape have been checked.
 */
export function parseClipboardResult(text: string): ClipboardParseResult {
  // The size guard runs before `JSON.parse`: a crafted multi-hundred-megabyte string must be
  // dropped without ever being parsed, or the parse itself is the denial of service.
  if (typeof text !== "string") {
    return refuse("clipboard-unreadable", "The clipboard did not contain text.");
  }
  if (text.length > MAX_CLIPBOARD_PAYLOAD_CHARS) {
    return refuse(
      "clipboard-too-large",
      `The clipboard holds ${text.length} characters, past the ` +
        `${MAX_CLIPBOARD_PAYLOAD_CHARS}-character limit for a paste.`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refuse("clipboard-unreadable", "The clipboard text is not a JSON payload.");
  }
  if (!isPlainObject(raw)) {
    return refuse("clipboard-unreadable", "The clipboard text is not an Open Publisher payload.");
  }
  if (raw.format !== CLIPBOARD_FORMAT || raw.version !== CLIPBOARD_VERSION) {
    return refuse(
      "clipboard-unreadable",
      "The clipboard text is not Open Publisher content from a version this editor reads.",
    );
  }
  if (!Array.isArray(raw.objects) || raw.objects.length === 0) {
    return refuse("clipboard-malformed", "The clipboard payload contains no objects.");
  }
  if (typeof raw.documentId !== "string") {
    return refuse("clipboard-malformed", "The clipboard payload has no source document id.");
  }
  if (!isPlainObject(raw.stories) || !isPlainObject(raw.assets)) {
    return refuse(
      "clipboard-malformed",
      "The clipboard payload’s stories or assets are not keyed objects.",
    );
  }

  const objects: PageObject[] = [];
  const ids = new Set<string>();
  for (const candidate of raw.objects) {
    const parsed = PageObjectSchema.safeParse(candidate);
    if (!parsed.success) {
      return refuse("clipboard-malformed", "The clipboard payload contains an invalid object.");
    }
    if (ids.has(parsed.data.id)) {
      return refuse(
        "clipboard-malformed",
        `The clipboard payload repeats the object id “${parsed.data.id}”.`,
      );
    }
    ids.add(parsed.data.id);
    objects.push(parsed.data);
  }

  const stories: Record<string, Story> = {};
  for (const [key, value] of Object.entries(raw.stories)) {
    // A prototype name would rewire `stories`' prototype instead of storing a story.
    if (!isSafeRecordKey(key)) {
      return refuse(
        "clipboard-unsafe-key",
        `The clipboard payload uses “${key}” as a story key, which is not safe to read.`,
      );
    }
    const parsed = StorySchema.safeParse(value);
    if (!parsed.success) {
      return refuse("clipboard-malformed", `The clipboard payload’s story “${key}” is invalid.`);
    }
    stories[key] = parsed.data;
  }

  const assets: Record<string, ClipboardAsset> = {};
  for (const [key, value] of Object.entries(raw.assets)) {
    if (!isSafeRecordKey(key)) {
      return refuse(
        "clipboard-unsafe-key",
        `The clipboard payload uses “${key}” as an asset key, which is not safe to read.`,
      );
    }
    if (!isPlainObject(value) || typeof value.dataBase64 !== "string") {
      return refuse("clipboard-malformed", `The clipboard payload’s asset “${key}” is invalid.`);
    }
    const parsed = AssetEntrySchema.safeParse(value.entry);
    if (!parsed.success) {
      return refuse("clipboard-malformed", `The clipboard payload’s asset “${key}” is invalid.`);
    }
    const asset: ClipboardAsset = { entry: parsed.data, dataBase64: value.dataBase64 };
    // Carried bytes must satisfy the size caps, the base64 shape and the declared sha256 here, in
    // the parser: a paste of such a payload is dropped whole rather than half-applied.
    const decoded = readClipboardAssetBytes(asset);
    if (!decoded.ok) return { ok: false, error: decoded.error };
    assets[key] = asset;
  }

  return {
    ok: true,
    payload: {
      format: CLIPBOARD_FORMAT,
      version: CLIPBOARD_VERSION,
      documentId: raw.documentId,
      objects,
      stories,
      assets,
    },
  };
}

/**
 * Parses and validates clipboard text. Anything that is not a well-formed payload of the current
 * version — someone else's clipboard contents, a truncated string, a future version — returns
 * `null` instead of throwing, so paste can simply do nothing.
 */
export function parseClipboard(text: string): ClipboardPayload | null {
  const result = parseClipboardResult(text);
  return result.ok ? result.payload : null;
}

// ---------------------------------------------------------------------------------------------
// Paste
// ---------------------------------------------------------------------------------------------

/** Bytes of an asset the paste created; the caller writes them into `useAssetStore`. */
export interface PastedAsset {
  entry: AssetEntry;
  bytes: Uint8Array;
}

export interface PasteOptions {
  /** Target page in `document`. */
  pageId: string;
  /** Offset applied to the pasted top-level geometry, in points (default 12, 12). */
  offsetX?: number;
  offsetY?: number;
  idFactory?: IdFactory;
}

/**
 * The `AddObjects` a paste builds. Unlike a hand-authored command its objects are already parsed and
 * fully populated, so it narrows `objects` to `PageObject` — `AddObjects.objects` is the *authored*
 * shape (`PageObjectInput`), which zod 4 reduces to `unknown` and would leave callers with no types.
 */
export interface PasteCommand extends AddObjects {
  objects: PageObject[];
}

/** Everything a paste needs to become one `AddObjects` command plus asset bytes. */
export interface PastePlan {
  command: PasteCommand;
  /** The top-level ids of the pasted copies, in paste order (for selecting them). */
  objectIds: string[];
  /** New asset entries' bytes, keyed by their re-keyed id. */
  assets: Record<string, PastedAsset>;
}

/**
 * Pastes `payload` into `document`'s page and returns the command that performs it — it does not
 * mutate the document, so undo/redo works exactly as for any other edit.
 *
 * - Object, story and asset ids are re-keyed so a paste never collides with existing content.
 * - An asset whose sha256 already exists in the target document is reused instead of duplicated.
 * - The pasted geometry is shifted by `PASTE_OFFSET_PT` so the copy is visible on top of the
 *   original; group children keep their group-relative coordinates.
 */
export function pasteObjectsIntoDocument(
  document: Document,
  payload: ClipboardPayload,
  options: PasteOptions,
): PastePlan | null {
  const page = document.pages.find((candidate) => candidate.id === options.pageId);
  if (page === undefined) return null;

  const factory = options.idFactory ?? createIdFactory();
  const offsetX = options.offsetX ?? PASTE_OFFSET_PT;
  const offsetY = options.offsetY ?? PASTE_OFFSET_PT;

  const copies = cloneJson(payload.objects);

  // 1. Fresh object ids (and the map that rewrites every internal pointer).
  const objectIds = new Map<string, string>();
  walkObjects(copies, (object) => {
    objectIds.set(object.id, factory(object.type));
  });

  // 2. Fresh story ids for every copied text frame.
  const storyIds = new Map<string, string>();
  const stories: Record<string, Story> = {};
  walkObjects(copies, (object) => {
    if (object.type !== "text") return;
    const story = payload.stories[object.storyId];
    if (story === undefined) return;
    let next = storyIds.get(object.storyId);
    if (next === undefined) {
      next = factory("story");
      storyIds.set(object.storyId, next);
      stories[next] = { ...cloneJson(story), id: next };
    }
  });

  // 3. Asset ids: reuse an identical asset already in the document, else copy it under a new id.
  const existingById = document.assets;
  const existingBySha = new Map<string, string>();
  for (const [id, entry] of Object.entries(existingById)) existingBySha.set(entry.sha256, id);
  const assetIds = new Map<string, string>();
  const assets: Record<string, PastedAsset> = {};
  const pastedEntries: Record<string, AssetEntry> = {};
  let rejected = false;
  walkObjects(copies, (object) => {
    if (rejected || object.type !== "image" || assetIds.has(object.assetId)) return;
    const asset = payload.assets[object.assetId];
    if (asset === undefined) return;
    const match = existingBySha.get(asset.entry.sha256);
    if (match !== undefined) {
      assetIds.set(object.assetId, match);
      return;
    }
    // No identical entry to reuse: the bytes must actually be usable, otherwise the document would
    // reference an image that cannot be stored (and would fail its sha256 check on save).
    const bytes = decodeClipboardAsset(asset);
    if (bytes === null) {
      rejected = true;
      return;
    }
    const id = factory("asset");
    assetIds.set(object.assetId, id);
    const entry: AssetEntry = { ...cloneJson(asset.entry), id };
    pastedEntries[id] = entry;
    assets[id] = { entry, bytes };
  });
  if (rejected) return null;

  // 4. Rewrite ids and pointers, offset the top-level geometry.
  const remapped = copies.map((object) => remapObject(object, objectIds, storyIds, assetIds));
  for (const object of remapped) {
    object.x += offsetX;
    object.y += offsetY;
  }

  return {
    command: {
      type: "AddObjects",
      pageId: page.id,
      objects: remapped,
      ...(Object.keys(stories).length > 0 ? { stories } : {}),
      ...(Object.keys(pastedEntries).length > 0 ? { assets: pastedEntries } : {}),
    },
    objectIds: remapped.map((object) => object.id),
    assets,
  };
}

/** Rewrites a frame link to its copy's id; a link outside the copied set is cut. */
function remapFrameLink(
  link: string | null,
  objectIds: ReadonlyMap<string, string>,
): string | null {
  return link === null ? null : (objectIds.get(link) ?? null);
}

/** Rewrites one object's id and its cross-object references; recurses into groups. */
function remapObject(
  object: PageObject,
  objectIds: ReadonlyMap<string, string>,
  storyIds: ReadonlyMap<string, string>,
  assetIds: ReadonlyMap<string, string>,
): PageObject {
  const id = objectIds.get(object.id) ?? object.id;
  switch (object.type) {
    case "text":
      // Optional links are only written when the source had them: spreading `undefined` keys onto
      // the copy would make the pasted frame differ from the original for no reason.
      return {
        ...object,
        id,
        storyId: storyIds.get(object.storyId) ?? object.storyId,
        ...(object.nextFrameId === undefined
          ? {}
          : { nextFrameId: remapFrameLink(object.nextFrameId, objectIds) }),
        ...(object.prevFrameId === undefined
          ? {}
          : { prevFrameId: remapFrameLink(object.prevFrameId, objectIds) }),
      };
    case "image":
      return { ...object, id, assetId: assetIds.get(object.assetId) ?? object.assetId };
    case "group":
      return {
        ...object,
        id,
        children: object.children.map((child) => remapObject(child, objectIds, storyIds, assetIds)),
      };
    case "shape":
    case "table":
      return { ...object, id };
  }
}
