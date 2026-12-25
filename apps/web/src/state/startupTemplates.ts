/**
 * "Show templates on startup" preference (issue #220).
 *
 * The template picker is the first thing a non-technical user needs (`docs/MILESTONES.md` M5: a
 * fresh launch should offer starter designs), but it must never ambush a launch that is already
 * about a document — a fixture URL, a desktop shell that was handed a `.opub`, or a user who
 * turned the preference off. Those three exemptions live here, in one pure function, so the E2E
 * suite and the desktop shell can hold the rule to account without a browser.
 *
 * The web layer already keeps user preferences in `localStorage` under an `opub.*` key (the theme
 * in `App.tsx` is the sibling of this one), so the desktop build needs no second store: the same
 * key holds the same choice in the Tauri window. Every read is total — a missing, corrupt or
 * unreadable value resolves to the default — because a preference must never be able to break the
 * shell (Safari's private mode can throw on `localStorage` access).
 */

/** Where the choice is stored; `opub.theme` is the sibling key. */
export const SHOW_TEMPLATES_ON_STARTUP_STORAGE_KEY = "opub.showTemplatesOnStartup";

/** Values written for the two states. Anything else stored is treated as the default. */
const STORED_ON = "on";
const STORED_OFF = "off";

/** Stored strings that mean "off"; comparison is case-insensitive after trimming. */
const OFF_VALUES: ReadonlySet<string> = new Set(["off", "false", "0", "no"]);

/** Query parameter that overrides the preference either way (`?templates=1`, `?templates=0`). */
export const TEMPLATES_QUERY_PARAM = "templates";

/**
 * Query parameters that mark a launch as a fixture or a targeted view rather than a plain start:
 * `?pages=` and `?watermark=` build a specific E2E document, and `?missingImage=` is that same
 * family (`state/documentStore.ts` reads all three). A launch that asks for a document to look at
 * is never interrupted by a modal.
 */
const DOCUMENT_QUERY_PARAMS: readonly string[] = ["pages", "watermark", "missingImage"];

/** The slice of `localStorage` this module needs; the tests pass a Map-backed fake. */
export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * `localStorage`, or `null` where there is no DOM (SSR, a Node test) — or where merely touching it
 * throws, which a blocked storage API does.
 */
export function startupPreferenceStorage(): PreferenceStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * The persisted choice, defaulting to **on** — the M5 promise is that a first launch shows the
 * starter designs, so an absent or unreadable value must not read as "off".
 */
export function readShowTemplatesOnStartup(
  storage: PreferenceStorage | null = startupPreferenceStorage(),
): boolean {
  if (storage === null) return true;
  try {
    const stored = storage.getItem(SHOW_TEMPLATES_ON_STARTUP_STORAGE_KEY);
    if (stored === null) return true;
    return !OFF_VALUES.has(stored.trim().toLowerCase());
  } catch {
    return true;
  }
}

/**
 * Persists the choice. A storage that throws is a convenience lost, never a crashed toggle: the
 * checkbox's own state is what the user sees change.
 */
export function writeShowTemplatesOnStartup(
  enabled: boolean,
  storage: PreferenceStorage | null = startupPreferenceStorage(),
): void {
  if (storage === null) return;
  try {
    storage.setItem(SHOW_TEMPLATES_ON_STARTUP_STORAGE_KEY, enabled ? STORED_ON : STORED_OFF);
  } catch {
    // Persistence is a convenience; a blocked storage API must not break the checkbox.
  }
}

/** The three launch facts the startup decision needs, passed explicitly so it stays pure. */
export interface StartupLaunch {
  /** `window.location.search`, or `""` where there is no URL. */
  readonly search: string;
  /** Where the preference is read; `null` means "no persistence", which is the default (on). */
  readonly storage: PreferenceStorage | null;
  /**
   * Absolute path of the `.opub` the desktop shell opened last, if any. `bridge.js` sets it from the
   * command line / file association before the editor mounts (`frontend/bridge.js`), so a launch
   * argument shows up here.
   */
  readonly desktopDocumentPath: string | null;
}

/** Reads the three facts from the live page. Called once at startup, never on every render. */
export function startupLaunch(): StartupLaunch {
  const candidate = (globalThis as { opubDesktop?: { currentPath?: unknown } }).opubDesktop;
  const path = candidate?.currentPath;
  const search =
    typeof window === "undefined" || typeof window.location === "undefined"
      ? ""
      : window.location.search;
  return {
    search,
    storage: startupPreferenceStorage(),
    desktopDocumentPath: typeof path === "string" && path.trim().length > 0 ? path : null,
  };
}

/**
 * `?templates=` as an explicit instruction, or `null` when the parameter is absent or unrecognised.
 *
 * `?templates=1` exists so a spec (or a curious user) can prove the startup dialog without
 * depending on a stored preference; `?templates=0` is the opt-out every spec that wants an
 * untouched canvas launches with.
 */
export function templatesQueryOverride(search: string): boolean | null {
  if (search.trim().length === 0) return null;
  const raw = new URLSearchParams(search).get(TEMPLATES_QUERY_PARAM);
  if (raw === null) return null;
  const value = raw.trim().toLowerCase();
  if (value === "1" || value === "true" || value === "on") return true;
  if (value === "0" || value === "false" || value === "off") return false;
  return null;
}

/**
 * Whether the template picker should open by itself once the bundled fonts are ready.
 *
 * Order matters and is deliberate:
 *
 *   1. `?templates=` is an explicit instruction from the URL and wins over everything else;
 *   2. a launch that names a document — `?pages=`, `?watermark=`, `?missingImage=`, or a desktop
 *      `.opub` argument — is exempt, so no existing E2E fixture and no file double-click is
 *      covered by a modal;
 *   3. otherwise the persisted preference decides, and it defaults to on (M5).
 */
export function shouldShowTemplatePickerOnStartup(launch: StartupLaunch): boolean {
  const override = templatesQueryOverride(launch.search);
  if (override !== null) return override;

  if (launch.desktopDocumentPath !== null && launch.desktopDocumentPath.trim().length > 0) {
    return false;
  }

  if (launch.search.trim().length > 0) {
    const params = new URLSearchParams(launch.search);
    for (const name of DOCUMENT_QUERY_PARAMS) {
      if (params.has(name)) return false;
    }
  }

  return readShowTemplatesOnStartup(launch.storage);
}
