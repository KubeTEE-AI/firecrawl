/**
 * Request fields that hosted Firecrawl clients send and that this build accepts
 * and ignores (KubeTEE fork).
 *
 * firecrawl-mcp-server builds scrape options from the hosted API and tells
 * agents to send `maxAge: 0` for a live fetch. The core schemas are strict and
 * have none of these fields, so such a call would be refused. Ignoring them is
 * correct here, because the service already does what they ask:
 *
 * - `maxAge` bounds the age of a cached result. No cache engine is registered,
 *   so every scrape is a live fetch, which meets any bound.
 * - `storeInCache` controls writing the result to that cache. There is none,
 *   and every request runs with zero data retention (kubetee-zdr.ts).
 * - `toolDetail` and `domainTools` ask a scrape for matching hosted tools,
 *   which have no self-hosted equivalent; the document comes without `tools`.
 *
 * A value must still have the right type, and it is dropped while the body is
 * parsed, so nothing after the schema sees it. Fields the service cannot honour
 * stay refused, because ignoring them would misreport what happened:
 * `lockdown` and `minAge` (serve from the cache only), `redactPII`, and
 * `profile` (saved browser state).
 */
import { z } from "zod";
import type { Extension } from "./service";

/** Accepts what `schema` accepts, or nothing, and yields no value. */
function ignored(schema: z.ZodType) {
  return schema.optional().transform(() => undefined);
}

// Not declared on the request types (`ScrapeOptionsFields`): the values are
// dropped, so no code may read them.
const scrapeOptions = {
  maxAge: ignored(z.int().nonnegative()),
  storeInCache: ignored(z.boolean()),
};
const scrape = {
  toolDetail: ignored(z.enum(["compact", "summary", "full"])),
  domainTools: ignored(z.boolean()),
};

export const kubeteeClientFieldsExtension: Extension = {
  name: "kubetee-client-fields",
  request: { scrapeOptions, scrape },
};
