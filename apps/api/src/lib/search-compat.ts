import { ZodError, z } from "zod";
import { discardIgnoredNestedScrapeOptions } from "./scrape-compat";

/**
 * firecrawl-mcp-server (the MCP gateway's client) builds /v2/search bodies
 * from Firecrawl's SaaS search contract, which carries inputs the self-hosted
 * schema cannot express:
 *
 * - `highlights`, `toolDetail`, `domainTools`, `enterprise` — SaaS-only search
 *   features with no self-hosted equivalent (unrecognized keys).
 * - `categories` — search-result categories on the MCP side (e.g. ["news"]),
 *   while the self-hosted schema's `categories` is a PDF-content filter
 *   (["pdf"] or pdfCategoryOptions), so the values never validate.
 *
 * Its `scrapeOptions` may also carry the SaaS-only scrape options that
 * lib/scrape-compat.ts accepts and ignores (`maxAge`, `storeInCache`).
 *
 * When a body fails validation on EXACTLY those inputs, discard them and
 * re-parse, so MCP callers work against self-hosted while every other
 * validation — unknown keys, types and refinements — stays strict. Any
 * additional problem is reported untouched (the original error is rethrown
 * when nothing compat-related is involved, and the post-strip parse surfaces
 * remaining genuine failures).
 */
const SAAS_ONLY_SEARCH_KEYS = new Set([
  "highlights",
  "toolDetail",
  "domainTools",
  "enterprise",
]);

// Schema-derived boundary for untrusted request bodies (same shape the route
// uses for its raw body), so the cleanup below needs no type assertions.
const requestRecordSchema = z.record(z.string(), z.unknown());

export function parseSearchBodyWithSaaSCompat<T>(
  schema: { parse: (body: unknown) => T },
  rawBody: unknown,
): T {
  try {
    return schema.parse(rawBody);
  } catch (error) {
    if (!(error instanceof ZodError)) {
      throw error;
    }

    const record = requestRecordSchema.safeParse(rawBody);
    if (!record.success || error.issues.length === 0) {
      throw error;
    }

    const cleaned = { ...record.data };
    for (const issue of error.issues) {
      if (issue.code === "unrecognized_keys" && issue.path.length === 0) {
        for (const key of issue.keys) {
          if (typeof key === "string" && SAAS_ONLY_SEARCH_KEYS.has(key)) {
            delete cleaned[key];
          } else {
            // An unrecognized key outside the known SaaS-only set is a real
            // client error (typo, unsupported field): keep it strict.
            throw error;
          }
        }
      } else if (
        issue.code === "invalid_union" &&
        issue.path?.length === 1 &&
        issue.path[0] === "categories"
      ) {
        delete cleaned.categories;
      } else if (!discardIgnoredNestedScrapeOptions(issue, cleaned)) {
        throw error;
      }
    }

    return schema.parse(cleaned);
  }
}
