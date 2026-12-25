/**
 * Local Business Information profile (issue #260).
 *
 * A small-business user types their organization, tagline, address, phone, email and website once;
 * every template that asks for those details can then be filled in with one action. Like the Brand
 * Kit (`state/brandKit.ts`), the profile belongs to the person, not the file: it lives in
 * `localStorage` under {@link BUSINESS_INFO_STORAGE_KEY} and never travels inside a `.opub` the
 * user shares.
 *
 * ## Substitution contract
 *
 * {@link applyBusinessInfo} is re-exported from `@opub/core`, which owns the placeholder grammar
 * and the pure substitution; this module is the web-side persistence and the UI's entry point. The
 * contract the editor relies on — and the one the tests in `tests/unit/business-info.test.ts`
 * pin — is:
 *
 *   1. **Pure.** The result is a function of `(document, info)` only. The input document is never
 *      mutated; a resolved document is a fresh `structuredClone` of it, and the caller's object
 *      still deep-equals the snapshot it took before the call.
 *   2. **Idempotent.** Substitution removes the `{{key}}` tokens it resolves, so applying the same
 *      profile a second time has no placeholders left to rewrite and returns the same document.
 *      Two applications produce byte-identical JSON.
 *   3. **Leave unrelated documents untouched.** A document with no business placeholders, or a
 *      profile with no non-empty field, is returned *by reference* — a template keeps its authored
 *      sample copy, and nothing about a document the profile has no fields for changes.
 *   4. **All-or-nothing.** If the document asks for a key the profile has no value for, the result
 *      is `{ ok: false, unresolved }` and the original document is unchanged. A half-filled profile
 *      would otherwise print a real phone number beside a sample address.
 *   5. **Only story run text is scanned.** Ids, geometry, styles and asset references are never
 *      touched, so a profile cannot make a document point at another asset. Mail-merge fields that
 *      are not business keys (`{{FirstName}}`) are left exactly as authored.
 *
 * Undoing an apply is the document store's job: the UI never calls `applyBusinessInfo` on the live
 * document, it issues the typed `ApplyBusinessInfo` command through `executeCommand`, whose Immer
 * patches make one undo restore the exact prior document.
 *
 * Reading the persisted record is deliberately defensive, matching the Brand Kit: the entry may be
 * absent, half-written, hand-edited or written by a build with a different schema version, and none
 * of those may stop the editor from starting. Anything that cannot be read falls back to
 * {@link EMPTY_BUSINESS_INFO}.
 */
import {
  BUSINESS_INFO_KEYS,
  EMPTY_BUSINESS_INFO,
  applyBusinessInfo,
  businessInfoPlaceholders,
  businessInfoToken,
  parseBusinessInfo,
  type BusinessInfo,
  type BusinessInfoKey,
} from "@opub/core";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

/** `localStorage` key holding the whole profile; versioned by the record's `schemaVersion`. */
export const BUSINESS_INFO_STORAGE_KEY = "opub.businessInfo";

/** Bumped when the persisted record changes shape; an older/newer record is ignored, not migrated. */
export const BUSINESS_INFO_SCHEMA_VERSION = 1;

/** What an inline error says when a field is longer than the stored limit. */
export const BUSINESS_INFO_TOO_LONG_ERROR = "Keep each field under 500 characters.";

/** The human label the form and the unresolved-field message use for each key. */
export const BUSINESS_INFO_LABELS: Readonly<Record<BusinessInfoKey, string>> = {
  organization: "Organization",
  tagline: "Tagline",
  address: "Address",
  phone: "Phone",
  email: "Email",
  website: "Website",
};

/** The form's editable draft: every key present, blank meaning "not filled in". */
export type BusinessInfoDraft = Record<BusinessInfoKey, string>;

/** The slice of `Storage` the profile needs, declared structurally so tests can inject a fake. */
export interface BusinessInfoStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

/** A blank draft: every key present, which is what a first-time user's form opens with. */
export function emptyBusinessInfoDraft(): BusinessInfoDraft {
  const draft = {} as BusinessInfoDraft;
  for (const key of BUSINESS_INFO_KEYS) draft[key] = "";
  return draft;
}

/** The saved profile as a form draft (absent fields become blank inputs). */
export function businessInfoDraft(info: BusinessInfo): BusinessInfoDraft {
  const draft = {} as BusinessInfoDraft;
  for (const key of BUSINESS_INFO_KEYS) draft[key] = info[key] ?? "";
  return draft;
}

/** True when the draft holds nothing but whitespace — the "profile not set up yet" case. */
export function isBlankBusinessInfoDraft(draft: BusinessInfoDraft): boolean {
  return BUSINESS_INFO_KEYS.every((key) => draft[key].trim() === "");
}

/**
 * The versioned record written to `localStorage`. Only non-empty fields are stored, so a saved
 * profile is the same data {@link parseBusinessInfo} would produce from the form.
 */
export function serializeBusinessInfo(info: BusinessInfo): string {
  const record: Record<string, string | number> = { schemaVersion: BUSINESS_INFO_SCHEMA_VERSION };
  for (const key of BUSINESS_INFO_KEYS) {
    const value = info[key];
    if (value !== undefined && value.trim() !== "") record[key] = value.trim();
  }
  return JSON.stringify(record);
}

/**
 * Reads a persisted profile defensively.
 *
 * Absent, invalid JSON, a non-object, a foreign schema version, and a record whose fields fail
 * validation (a value longer than the stored limit, which `parseBusinessInfo` rejects with a
 * `ZodError`) all fall back to {@link EMPTY_BUSINESS_INFO}. Individual unexpected fields are
 * dropped by `parseBusinessInfo`, so a hand-edited entry costs a re-type, never a crash.
 */
export function parsePersistedBusinessInfo(raw: string | null): BusinessInfo {
  if (raw === null) return EMPTY_BUSINESS_INFO;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return EMPTY_BUSINESS_INFO;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return EMPTY_BUSINESS_INFO;
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== BUSINESS_INFO_SCHEMA_VERSION) return EMPTY_BUSINESS_INFO;
  try {
    return parseBusinessInfo(record);
  } catch {
    return EMPTY_BUSINESS_INFO;
  }
}

/** Reads the profile, treating an unavailable or hostile storage as "no profile yet". */
export function loadBusinessInfo(storage: BusinessInfoStorage | null): BusinessInfo {
  if (storage === null) return EMPTY_BUSINESS_INFO;
  try {
    return parsePersistedBusinessInfo(storage.getItem(BUSINESS_INFO_STORAGE_KEY));
  } catch {
    return EMPTY_BUSINESS_INFO;
  }
}

/** Writes the profile; a quota or private-mode failure is swallowed (the in-memory profile works). */
export function saveBusinessInfo(storage: BusinessInfoStorage | null, info: BusinessInfo): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(BUSINESS_INFO_STORAGE_KEY, serializeBusinessInfo(info));
    return true;
  } catch {
    return false;
  }
}

/** True when two profiles hold the same values (used to avoid a redundant write and a dirty form). */
export function sameBusinessInfo(left: BusinessInfo, right: BusinessInfo): boolean {
  return BUSINESS_INFO_KEYS.every((key) => (left[key] ?? "") === (right[key] ?? ""));
}

/** Validates a draft, trims it and drops blanks — what the settings form stores. */
export function draftToBusinessInfo(draft: BusinessInfoDraft): BusinessInfo {
  return parseBusinessInfo(draft);
}

/** True when the draft would save to `info` unchanged (i.e. the form has no unsaved edits). */
export function businessInfoDraftMatches(draft: BusinessInfoDraft, info: BusinessInfo): boolean {
  try {
    return sameBusinessInfo(draftToBusinessInfo(draft), info);
  } catch {
    return false;
  }
}

export type SaveBusinessInfoResult =
  | { readonly ok: true; readonly info: BusinessInfo }
  | { readonly ok: false; readonly error: string };

/** What the panel and the template picker read. */
export interface BusinessInfoApi {
  /** The saved profile, or `{}` before one is saved. */
  info: BusinessInfo;
  /** Validates, trims and persists a draft; the in-memory profile changes only on success. */
  save: (draft: BusinessInfoDraft) => SaveBusinessInfoResult;
  /** Forgets the profile on this machine. */
  clear: () => void;
  /** Replaces the whole profile (used when another tab's change is adopted, or by tests). */
  replace: (info: BusinessInfo) => void;
  /** Re-reads storage, picking up a change made by another tab. */
  reload: () => void;
}

/**
 * Builds a profile store over `storage`. Like the Brand Kit, no React is involved, so a test can
 * build an isolated store on a fake storage and prove persistence across a simulated reload.
 */
export function createBusinessInfoStore(storage: BusinessInfoStorage | null) {
  const initial = loadBusinessInfo(storage);
  return createStore<BusinessInfoApi>()((set, get) => {
    const commit = (info: BusinessInfo): void => {
      set({ info });
      saveBusinessInfo(storage, info);
    };
    return {
      info: initial,

      save: (draft) => {
        let info: BusinessInfo;
        try {
          info = draftToBusinessInfo(draft);
        } catch {
          return { ok: false, error: BUSINESS_INFO_TOO_LONG_ERROR };
        }
        if (!sameBusinessInfo(info, get().info)) commit(info);
        return { ok: true, info };
      },

      clear: () => {
        set({ info: EMPTY_BUSINESS_INFO });
        if (storage === null) return;
        try {
          storage.removeItem(BUSINESS_INFO_STORAGE_KEY);
        } catch {
          // A blocked storage is already reflected by the in-memory clear.
        }
      },

      replace: (info) => {
        let normalized: BusinessInfo;
        try {
          normalized = parseBusinessInfo(info);
        } catch {
          return;
        }
        if (sameBusinessInfo(normalized, get().info)) return;
        commit(normalized);
      },

      reload: () => {
        const next = loadBusinessInfo(storage);
        if (!sameBusinessInfo(next, get().info)) set({ info: next });
      },
    };
  });
}

/** `localStorage`, or nothing where there is no DOM (SSR, a Node test, a blocked storage). */
function browserStorage(): BusinessInfoStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The app's single profile store — loaded once at module import, so the first paint already has it. */
export const businessInfoStore = createBusinessInfoStore(browserStorage());

/** React binding over {@link businessInfoStore}: `useBusinessInfoStore((state) => state.info)`. */
export function useBusinessInfoStore<T>(selector: (state: BusinessInfoApi) => T): T {
  return useStore(businessInfoStore, selector);
}

// The substitution itself is the core's pure function; re-exported here so the web layer imports
// the store, the form labels and the helper from one module.
export {
  applyBusinessInfo,
  businessInfoPlaceholders,
  businessInfoToken,
  EMPTY_BUSINESS_INFO,
  BUSINESS_INFO_KEYS,
  type BusinessInfo,
  type BusinessInfoKey,
};
