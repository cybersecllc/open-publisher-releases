import type { BusinessInfo, Document } from "@opub/core";
import { createTemplate, type TemplateId } from "@opub/templates";

import { assetsForDocument, currentAssets, useAssetStore } from "../io/assetStore.js";
import { businessInfoStore } from "../io/businessInfo.js";
import { useDocumentStore } from "../state/documentStore.js";
import { applyBusinessInfo } from "./businessInfo.js";
import {
  CustomTemplateError,
  createCustomTemplateRecord,
  getCustomTemplateStore,
  reviveCustomTemplate,
  type CustomTemplateRecord,
} from "./customTemplates.js";
import { instantiateTemplateDocument } from "./preview.js";

/**
 * Typed commands for the template picker.
 *
 * Opening a template replaces the whole document, which is not one of `@opub/core`'s `Command`
 * kinds: those edit a document in place and travel through the undo engine. Documents arriving from
 * a `.opub` file, the autosave restore or a template all follow the same path instead — validated
 * first, then adopted with `setDocument` — and a template is no exception. The union below is
 * discriminated so the UI cannot ask for a custom template id through the built-in branch, and the
 * executor is the only place that touches the stores.
 */

export interface NewDocumentFromTemplateCommand {
  readonly type: "NewDocumentFromTemplate";
  readonly templateId: TemplateId;
  /** Optional title for the new document; defaults to the template's own title. */
  readonly title?: string;
}

export interface NewDocumentFromCustomTemplateCommand {
  readonly type: "NewDocumentFromCustomTemplate";
  readonly templateId: string;
  /** Optional title for the new document; defaults to the saved document's title. */
  readonly title?: string;
}

export interface SaveDocumentAsTemplateCommand {
  readonly type: "SaveDocumentAsTemplate";
  readonly name: string;
  readonly description?: string;
}

/** Every command the template picker can execute. */
export type TemplateCommand =
  | NewDocumentFromTemplateCommand
  | NewDocumentFromCustomTemplateCommand
  | SaveDocumentAsTemplateCommand;

/** What a command produced, so the caller can report or react to it. */
export type TemplateCommandOutcome =
  | { readonly kind: "document-created"; readonly document: Document; readonly templateId: string }
  | { readonly kind: "template-saved"; readonly record: CustomTemplateRecord };

export type TemplateCommandErrorCode =
  "unknown-template" | "missing-custom-template" | "invalid-custom-template";

/** A command that could not run; the UI shows `message` and leaves the open document alone. */
export class TemplateCommandError extends Error {
  readonly code: TemplateCommandErrorCode;

  constructor(code: TemplateCommandErrorCode, message: string) {
    super(message);
    this.name = "TemplateCommandError";
    this.code = code;
  }
}

function adoptDocument(document: Document, assets: Readonly<Record<string, Uint8Array>>): void {
  // Assets are filtered against the new document's declarations: bytes left over from the previous
  // document must not travel into a template's document (save would refuse undeclared bytes).
  useAssetStore.getState().setAssets(assetsForDocument(document, assets));
  useDocumentStore.getState().setDocument(document);
}

/**
 * Fills a new document with the saved Business Information profile.
 *
 * The document has not been opened yet, so this is a plain pure call rather than a typed command:
 * nothing live is mutated and there is nothing to undo. A blank profile leaves the template exactly
 * as authored (issue #260).
 */
function withBusinessInfo(document: Document, info: BusinessInfo): Document {
  const filled = applyBusinessInfo(document, info);
  return filled.document;
}

/** Builds a new editor document from a built-in template, without touching any store. */
export function documentFromBuiltinTemplate(
  templateId: TemplateId,
  title?: string,
  info: BusinessInfo = businessInfoStore.getState().info,
): Document {
  const template = createTemplate(templateId);
  return withBusinessInfo(instantiateTemplateDocument(template, title), info);
}

/**
 * Executes a template command. Document commands replace the open document only after the template
 * has been built and validated; a save writes the current document and its declared assets to the
 * custom-template store.
 */
export async function executeTemplateCommand(
  command: TemplateCommand,
): Promise<TemplateCommandOutcome> {
  switch (command.type) {
    case "NewDocumentFromTemplate": {
      const document = documentFromBuiltinTemplate(command.templateId, command.title);
      adoptDocument(document, {});
      return { kind: "document-created", document, templateId: command.templateId };
    }

    case "NewDocumentFromCustomTemplate": {
      const raw = await getCustomTemplateStore().get(command.templateId);
      if (raw === undefined || raw === null) {
        throw new TemplateCommandError(
          "missing-custom-template",
          "That saved template is no longer in this browser.",
        );
      }
      let record: CustomTemplateRecord;
      try {
        record = reviveCustomTemplate(raw);
      } catch (error) {
        throw new TemplateCommandError(
          "invalid-custom-template",
          error instanceof CustomTemplateError
            ? `That saved template cannot be opened: ${error.message}`
            : "That saved template cannot be opened.",
        );
      }
      const document = withBusinessInfo(
        instantiateTemplateDocument(record.document, command.title ?? record.name),
        businessInfoStore.getState().info,
      );
      adoptDocument(document, record.assets);
      return { kind: "document-created", document, templateId: record.id };
    }

    case "SaveDocumentAsTemplate": {
      const document = useDocumentStore.getState().document;
      const record = createCustomTemplateRecord(
        document,
        assetsForDocument(document, currentAssets()),
        { name: command.name, description: command.description },
      );
      await getCustomTemplateStore().save(record);
      return { kind: "template-saved", record };
    }
  }
}
