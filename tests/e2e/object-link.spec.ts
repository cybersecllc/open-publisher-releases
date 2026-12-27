import { expect, test } from "@playwright/test";

import { openEditor, selectObject, undo } from "./editor-harness";

/**
 * Object hyperlinks (issue #487).
 *
 * The Inspector's Link section writes one `SetObjectLink` command through the editor's single
 * `DocumentStore`, so the link it reports back is the field the canvas and the PDF `/Link`
 * annotation read. The spec drives the visible controls only: type a URL, Apply, read the Target
 * row, then undo once and read it again — one command, one undo step, no leftover URL in the field.
 *
 * `accent-rule` is the starter document's solid rule, so the selection is an ordinary object whose
 * link the PDF exporter turns into an annotation over its bounds. A shape opens the `Style` tab
 * (#584); Link is a collapsed disclosure until the object carries a link, so the spec expands it
 * before typing and again after the undo that removes the link.
 */
test("an object link shows in the Inspector and undo removes it", async ({ page }) => {
  await openEditor(page);
  await selectObject(page, "accent-rule");

  await expect(page.getByTestId("inspector-tab-style")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("inspector-tabpanel-style")).toBeVisible();
  const linkToggle = page.getByTestId("inspector-section-toggle-link");
  await expect(linkToggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("inspector-link")).toHaveCount(0);

  await linkToggle.click();
  await expect(linkToggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("inspector-link")).toBeVisible();
  await expect(page.getByTestId("obj-link-current")).toHaveText("None");

  await page.getByTestId("obj-link-url").fill("https://example.com/x");
  await page.getByTestId("obj-link-apply").click();

  // The Inspector reads the document back: the Target row and the field both name the URL.
  await expect(page.getByTestId("obj-link-current")).toHaveText("https://example.com/x");
  await expect(page.getByTestId("obj-link-url")).toHaveValue("https://example.com/x");

  // One undo restores the object exactly: the link is gone, not merely shortened.
  await undo(page);
  await expect(page.getByTestId("inspector-section-toggle-link")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await page.getByTestId("inspector-section-toggle-link").click();
  await expect(page.getByTestId("obj-link-current")).toHaveText("None");
  await expect(page.getByTestId("obj-link-url")).toHaveValue("");
});
