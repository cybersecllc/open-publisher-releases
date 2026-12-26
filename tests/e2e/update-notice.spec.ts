import { expect, test, type Page } from "@playwright/test";

import { openEditor } from "./open-editor";

/**
 * The "a newer release exists" notice (issue #505, phase 1).
 *
 * The editor is a browser build here, so the desktop bridge is stubbed before the app bundle
 * runs — the same `addInitScript` ordering as `file-io.spec.ts`. Three answers are exercised:
 * a release (the banner names the version and prints the notes), `null` (nothing is painted) and
 * a rejected check (nothing is painted and no error dialog appears — a failed check is not a
 * startup failure).
 *
 * The stub counts calls on `window.__updateChecks` so "nothing appeared" is asserted only after
 * the check actually ran, rather than by sleeping and hoping.
 */

type UpdateMode =
  { readonly kind: "update" } | { readonly kind: "none" } | { readonly kind: "error" };

function installFakeUpdates(mode: UpdateMode) {
  const state = { checks: 0, enabled: true, disabled: false, dismissed: [] as string[] };
  Object.defineProperty(window, "__updateChecks", { get: () => state.checks });
  Object.defineProperty(window, "__updateSetEnabled", { get: () => state.disabled });
  Object.defineProperty(window, "__updateDismissed", { get: () => state.dismissed.join(",") });
  Object.defineProperty(window, "opubDesktop", {
    configurable: true,
    value: {
      isDesktop: false,
      updates: {
        isEnabled: () => state.enabled,
        setEnabled: (enabled: boolean) => {
          state.enabled = enabled;
          state.disabled = enabled === false;
          return state.enabled;
        },
        dismiss: (version: string) => {
          state.dismissed.push(version);
        },
        check: async () => {
          state.checks += 1;
          if (mode.kind === "none") return null;
          if (mode.kind === "error") throw new Error("endpoint unreachable");
          return {
            version: "9.9.9",
            current_version: "0.3.0",
            notes: "Test notes for the 9.9.9 release.",
          };
        },
      },
    },
  });
}

/** Waits until the startup check has run, so a "not there" assertion is about the answer. */
async function waitForCheck(page: Page): Promise<void> {
  await page.waitForFunction(
    () => (window as unknown as { __updateChecks?: number }).__updateChecks === 1,
    undefined,
    {
      timeout: 15_000,
    },
  );
}

test("a newer release paints a non-modal notice with the version and notes", async ({ page }) => {
  await page.addInitScript(installFakeUpdates, { kind: "update" } satisfies UpdateMode);
  await openEditor(page);
  await waitForCheck(page);

  const notice = page.getByTestId("update-notice");
  await expect(notice).toBeVisible();
  // Polite live region: an update is news, not an alarm, and focus must not move.
  await expect(notice).toHaveAttribute("role", "status");
  await expect(page.getByTestId("update-notice-version")).toHaveText(
    "Open Publisher 9.9.9 is available",
  );
  await expect(page.getByTestId("update-notice-notes")).toHaveText(
    "Test notes for the 9.9.9 release.",
  );
  await expect(page.getByTestId("update-notice-release-notes")).toBeVisible();
  await expect(page.getByTestId("update-notice-opt-out")).toHaveText("Don't tell me again");

  // 4 controls: hide, opt-out, release notes, and — since #458 — the explicit install path. There
  // is still no navigation: the install affordance is a button that drives the shell's updater, so
  // the app never opens a download page or a link.
  await expect(notice.getByRole("button")).toHaveCount(4);
  await expect(notice.getByRole("link")).toHaveCount(0);
  const install = page.getByTestId("update-notice-install");
  await expect(install).toBeVisible();
  await expect(install).toHaveText("Install & restart");
  // The fake bridge here exposes no install capability, so the guard disables it and says why —
  // a shell that cannot install must not offer a button that silently does nothing.
  await expect(install).toBeDisabled();
});

test("the X hides the notice for the session", async ({ page }) => {
  await page.addInitScript(installFakeUpdates, { kind: "update" } satisfies UpdateMode);
  await openEditor(page);
  await waitForCheck(page);

  await page.getByTestId("update-notice-dismiss").click();
  await expect(page.getByTestId("update-notice")).toHaveCount(0);

  // The opt-out preference was not touched — only the shell's "already seen" hint.
  expect(
    await page.evaluate(
      () => (window as unknown as { __updateSetEnabled?: boolean }).__updateSetEnabled,
    ),
  ).toBe(false);
  expect(
    await page.evaluate(
      () => (window as unknown as { __updateDismissed?: string }).__updateDismissed,
    ),
  ).toBe("9.9.9");
});

test("Don't tell me again stores the opt-out and dismisses", async ({ page }) => {
  await page.addInitScript(installFakeUpdates, { kind: "update" } satisfies UpdateMode);
  await openEditor(page);
  await waitForCheck(page);

  await page.getByTestId("update-notice-opt-out").click();
  await expect(page.getByTestId("update-notice")).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __updateSetEnabled?: boolean }).__updateSetEnabled,
    ),
  ).toBe(true);
});

test("no newer release shows nothing", async ({ page }) => {
  await page.addInitScript(installFakeUpdates, { kind: "none" } satisfies UpdateMode);
  await openEditor(page);
  await waitForCheck(page);

  await expect(page.getByTestId("update-notice")).toHaveCount(0);
});

test("a failed check shows nothing and no error UI", async ({ page }) => {
  await page.addInitScript(installFakeUpdates, { kind: "error" } satisfies UpdateMode);
  await openEditor(page);
  await waitForCheck(page);

  await expect(page.getByTestId("update-notice")).toHaveCount(0);
  await expect(page.getByTestId("error-dialog")).toHaveCount(0);
  // Boot is unaffected: the editor is still usable after the rejection.
  await expect(page.getByTestId("page-canvas").first()).toBeVisible();
});
