import { ZodError, z } from "zod";

/** An ignorable field's name and the schema its value must still match. */
type IgnoredFieldSchemas = Readonly<Record<string, z.ZodType>>;

// Schema-derived boundary for untrusted request bodies, so the cleanup below
// needs no type assertions.
const requestRecordSchema = z.record(z.string(), z.unknown());
type RequestRecord = z.output<typeof requestRecordSchema>;

/**
 * firecrawl-mcp-server (the MCP gateway's client) builds scrape options from
 * Firecrawl's SaaS contract, and tells agents to send `maxAge: 0` for a live
 * fetch. Two of those options are not in the self-hosted v2 schema, yet this
 * deployment already does what they ask:
 *
 * - `maxAge` bounds the age of a cached (index) result. No cache engine is
 *   registered here, so every scrape is a live fetch, which meets any bound.
 * - `storeInCache` controls writing the result to the index. There is no
 *   index, and every request runs with zero data retention
 *   (service/kubetee-zdr.ts), so nothing is stored either way.
 *
 * They are accepted, type-checked and discarded. Options this deployment
 * cannot honour stay rejected with the usual unrecognized-key error, because
 * ignoring them would misreport what happened to the caller's data or which
 * requests were made: `lockdown` (serve from the index only, never fetch),
 * `minAge` (index only), `redactPII` and `profile` (saved browser state).
 */
const IGNORED_SCRAPE_OPTIONS = {
  maxAge: z.int().nonnegative(),
  storeInCache: z.boolean(),
} satisfies IgnoredFieldSchemas;

/**
 * Accepted and ignored at the top level of a /v2/scrape body only: SaaS
 * discovery of Alexandria tools for the page, which has no self-hosted
 * equivalent (the document is returned without `tools`).
 */
const IGNORED_SCRAPE_REQUEST_FIELDS = {
  ...IGNORED_SCRAPE_OPTIONS,
  toolDetail: z.enum(["compact", "summary", "full"]),
  domainTools: z.boolean(),
} satisfies IgnoredFieldSchemas;

type IgnoredFields = {
  /** Fields ignored at the top level of the body. */
  top?: IgnoredFieldSchemas;
  /** Fields ignored inside the body's `scrapeOptions` object. */
  scrapeOptions?: IgnoredFieldSchemas;
};

/**
 * When `issue` reports only unrecognized keys that `ignored` lists for that
 * location (the top level or `scrapeOptions`), each with a value of the
 * expected type, removes them from `cleaned` and returns true. Otherwise
 * returns false and the caller must report the original error.
 */
function discardIgnoredKeys(
  issue: ZodError["issues"][number],
  cleaned: RequestRecord,
  ignored: IgnoredFields,
): boolean {
  if (issue.code !== "unrecognized_keys") {
    return false;
  }

  let target = cleaned;
  let fields = ignored.top;
  if (issue.path.length === 1 && issue.path[0] === "scrapeOptions") {
    const nested = requestRecordSchema.safeParse(cleaned.scrapeOptions);
    if (!nested.success) {
      return false;
    }
    target = { ...nested.data };
    cleaned.scrapeOptions = target;
    fields = ignored.scrapeOptions;
  } else if (issue.path.length !== 0) {
    return false;
  }
  if (fields === undefined) {
    return false;
  }

  for (const key of issue.keys) {
    const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (field === undefined || !field.safeParse(target[key]).success) {
      return false;
    }
    delete target[key];
  }
  return true;
}

/**
 * Removes ignorable `scrapeOptions` keys reported by `issue` from `cleaned`
 * (see IGNORED_SCRAPE_OPTIONS). For bodies that nest scrape options, such as
 * /v2/search.
 */
export function discardIgnoredNestedScrapeOptions(
  issue: ZodError["issues"][number],
  cleaned: RequestRecord,
): boolean {
  return discardIgnoredKeys(issue, cleaned, {
    scrapeOptions: IGNORED_SCRAPE_OPTIONS,
  });
}

function parseIgnoringFields<T>(
  schema: { parse: (body: unknown) => T },
  rawBody: unknown,
  ignored: IgnoredFields,
): T {
  try {
    return schema.parse(rawBody);
  } catch (error) {
    if (!(error instanceof ZodError) || error.issues.length === 0) {
      throw error;
    }

    const record = requestRecordSchema.safeParse(rawBody);
    if (!record.success) {
      throw error;
    }

    const cleaned = { ...record.data };
    for (const issue of error.issues) {
      if (!discardIgnoredKeys(issue, cleaned, ignored)) {
        // Any other problem (an unknown key outside the ignorable set, a
        // wrong type, a refinement) is reported exactly as before.
        throw error;
      }
    }
    return schema.parse(cleaned);
  }
}

/** Parses a /v2/scrape body, ignoring the SaaS-only options listed above. */
export function parseScrapeBodyWithSaaSCompat<T>(
  schema: { parse: (body: unknown) => T },
  rawBody: unknown,
): T {
  return parseIgnoringFields(schema, rawBody, {
    top: IGNORED_SCRAPE_REQUEST_FIELDS,
  });
}

/** Parses a /v2/crawl body, ignoring SaaS-only keys in its `scrapeOptions`. */
export function parseCrawlBodyWithSaaSCompat<T>(
  schema: { parse: (body: unknown) => T },
  rawBody: unknown,
): T {
  return parseIgnoringFields(schema, rawBody, {
    scrapeOptions: IGNORED_SCRAPE_OPTIONS,
  });
}
