import type { Document } from "../../../controllers/v2/types";
import { extractionProvider } from "../../../service/llm-providers";
import { installedService } from "../../../service/service";

/**
 * Whether a step that needs an LLM provider has to be left out because none is
 * configured. The page then gets a fixed warning in front of the ones it has.
 */
export function skipWithoutProvider(document: Document, step: string): boolean {
  const providers = installedService()?.llmProviders;
  if (!providers || extractionProvider(providers) !== undefined) {
    return false;
  }
  document.warning =
    `${step} was skipped because no LLM provider is configured.` +
    (document.warning ? " " + document.warning : "");
  return true;
}
