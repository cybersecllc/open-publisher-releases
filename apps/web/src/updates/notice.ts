/**
 * What the app should say about an update check (issue #505, phase 1).
 *
 * The shell (`apps/desktop/frontend/bridge.js`) answers `updates.check()` with
 * `{ version, current_version, notes }` or `null`. This module turns that answer, plus the
 * user's opt-out, into exactly one of two outcomes: `silent` (say nothing) or `available` (show
 * the notice). It is pure — no DOM, no timers, no storage — so every branch is unit-tested in
 * `notice.test.ts` rather than through a browser.
 *
 * The notice is a NOTICE. Nothing here resumes, downloads or installs an update: the install
 * half is phase 2 and stays out of the web layer, because installing on Windows exits the
 * process and must never happen while a document may be unsaved.
 */

/** What `check_for_updates` / the bridge resolves to; every field is untrusted input. */
export interface UpdateAnswer {
  readonly version: string;
  readonly current_version?: string;
  readonly notes?: string;
}

/** The outcome of one `updates.check()` call, before any decision is made. */
export type UpdateOutcome =
  | { readonly status: "ok"; readonly update: unknown }
  | { readonly status: "error"; readonly error: unknown };

/** `silent` means "render nothing"; `available` carries what the notice prints. */
export type UpdateNotice =
  | { readonly kind: "silent"; readonly reason: "disabled" | "no-update" | "error" }
  | { readonly kind: "available"; readonly version: string; readonly notes: string | null };

/**
 * Decides the notice.
 *
 * `disabled` wins over everything: a user who opted out is not told about updates even if a
 * result somehow arrives (a scheduled check that fired before the opt-out, say). An error is
 * always silent — a failed check is not a startup failure and never becomes an error UI. A
 * result without a usable `version` is treated as "no update" rather than rendering
 * `Open Publisher  is available`.
 */
export function noticeFor(enabled: boolean, outcome: UpdateOutcome): UpdateNotice {
  if (!enabled) return { kind: "silent", reason: "disabled" };
  if (outcome.status === "error") return { kind: "silent", reason: "error" };
  const update = parseUpdate(outcome.update);
  if (update === null) return { kind: "silent", reason: "no-update" };
  return { kind: "available", version: update.version, notes: update.notes ?? null };
}

/**
 * Narrows the shell's answer to an {@link UpdateAnswer}.
 *
 * Only a non-blank `version` string counts; `notes` is kept only when it is a string with real
 * content, so an empty manifest note renders no paragraph instead of an empty one.
 */
export function parseUpdate(value: unknown): UpdateAnswer | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as { version?: unknown; current_version?: unknown; notes?: unknown };
  if (typeof candidate.version !== "string" || candidate.version.trim().length === 0) return null;
  const notes =
    typeof candidate.notes === "string" && candidate.notes.trim().length > 0
      ? candidate.notes.trim()
      : undefined;
  return {
    version: candidate.version.trim(),
    current_version:
      typeof candidate.current_version === "string" ? candidate.current_version : undefined,
    notes,
  };
}

/** The public release page for a version; the notice's `Release notes` action opens this. */
export function releaseNotesUrl(version: string): string {
  return `https://github.com/cybersecllc/open-publisher-releases/releases/tag/v${encodeURIComponent(
    version,
  )}`;
}

/**
 * The new-version line the notice prints, e.g. `Open Publisher 0.4.0 is available`.
 *
 * Kept here so the copy is asserted by a unit test instead of drifting between the component
 * and its tests.
 */
export function availabilityMessage(version: string): string {
  return `Open Publisher ${version} is available`;
}

/**
 * Logs the first failed check only.
 *
 * The shell can re-check daily and on focus; a dead endpoint would otherwise fill the console
 * with the same line for the life of the session. Later failures stay silent for the same reason
 * the notice does: the user did not ask for this check and cannot act on a stack trace.
 */
let errorLogged = false;

export function logUpdateErrorOnce(
  error: unknown,
  warn: (message: string, detail: unknown) => void = console.warn,
): void {
  if (errorLogged) return;
  errorLogged = true;
  warn("opub: update check failed; no notice shown", error);
}

/** Test hook: lets one spec prove the "once" rule without leaking state into another. */
export function resetUpdateErrorLogForTests(): void {
  errorLogged = false;
}
