import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  batchScrapeRequestSchema,
  crawlRequestSchema,
  mapRequestSchema,
  scrapeOptionsAcceptsMaxAge,
  scrapeRequestSchema,
  searchRequestSchema,
} from "../controllers/v2/types";
import type { JsonObject } from "../lib/json-types";
import { serviceConfig } from "../main";
import { coreParts } from "./core-parts";
import { createService } from "./service";

const { schemas } = createService(serviceConfig(), coreParts());
const url = "https://example.com/";

function issuesOf(schema: z.ZodType, body: JsonObject) {
  const result = schema.safeParse(body);
  return result.success ? [] : result.error.issues;
}

describe("fields of hosted clients that are accepted and ignored", () => {
  it.each([
    { maxAge: 0 },
    { maxAge: 172_800_000, storeInCache: false },
    { storeInCache: true },
    { toolDetail: "summary", domainTools: true, maxAge: 0 },
  ])("scrape drops %j", fields => {
    expect(schemas.scrape.parse({ url, ...fields })).toEqual(
      scrapeRequestSchema.parse({ url }),
    );
  });

  it("crawl, batch scrape and search drop them where scrape options go", () => {
    const options = { maxAge: 0, storeInCache: false };
    expect(schemas.crawl.parse({ url, scrapeOptions: options })).toEqual(
      crawlRequestSchema.parse({ url, scrapeOptions: {} }),
    );
    expect(schemas.batchScrape.parse({ urls: [url], ...options })).toEqual(
      batchScrapeRequestSchema.parse({ urls: [url] }),
    );
    expect(
      schemas.search.parse({ query: "q", scrapeOptions: options }),
    ).toEqual(searchRequestSchema.parse({ query: "q", scrapeOptions: {} }));
  });

  it("puts none of them on a queued job, also for the service's own fetches", () => {
    const fields = { maxAge: 5, storeInCache: true };
    expect(JSON.stringify(schemas.scrape.parse({ url, ...fields }))).toBe(
      JSON.stringify(schemas.scrape.parse({ url })),
    );
    // Sitemap and robots.txt fetches pass a maxAge when the schema has one.
    expect(scrapeOptionsAcceptsMaxAge(schemas.scrapeOptions)).toBe(true);
    expect(JSON.stringify(schemas.scrapeOptions.parse(fields))).toBe(
      JSON.stringify(schemas.scrapeOptions.parse({})),
    );
  });

  it.each([
    ["maxAge", "0"],
    ["maxAge", -1],
    ["maxAge", 1.5],
    ["storeInCache", "no"],
    ["toolDetail", "all"],
    ["domainTools", 1],
  ])("scrape refuses %s: %j, a value of the wrong type", (key, value) => {
    expect(issuesOf(schemas.scrape, { url, [key]: value })).toEqual([
      expect.objectContaining({ path: [key] }),
    ]);
  });
});

describe("everything else stays as strict as before", () => {
  it.each([
    ["lockdown", true],
    ["redactPII", true],
    ["profile", { name: "session", saveChanges: false }],
    ["minAge", 0],
    ["maxage", 0],
  ])("scrape refuses %s", (key, value) => {
    expect(issuesOf(schemas.scrape, { url, maxAge: 0, [key]: value })).toEqual([
      expect.objectContaining({ code: "unrecognized_keys", keys: [key] }),
    ]);
  });

  it("refuses the fields outside scrape options, and unknown nested ones", () => {
    for (const [schema, body, keys] of [
      [schemas.crawl, { url, maxAge: 0 }, ["maxAge"]],
      [schemas.map, { url, maxAge: 0 }, ["maxAge"]],
      [
        schemas.crawl,
        { url, scrapeOptions: { maxAge: 0, toolDetail: "full" } },
        ["toolDetail"],
      ],
    ] as const) {
      expect(issuesOf(schema, body)).toEqual([
        expect.objectContaining({ code: "unrecognized_keys", keys }),
      ]);
    }
  });

  // Contributed fields make the service build its own schemas, so check that a
  // body without them parses, or fails, exactly like the built-in ones.
  it.each([
    { formats: ["markdown", "links", "emails", "phoneNumbers"] },
    { formats: [{ type: "images", detailed: true, enrich: ["dimensions"] }] },
    { formats: [{ type: "images", enrich: ["file"] }] },
    { formats: ["network", "rawBase64"] },
    { formats: ["branding"] },
    { formats: ["markdown", "markdown"] },
    { waitFor: 20_000, timeout: 30_000 },
    { waitFor: -1 },
    { proxy: "stealth" },
    { timeout: 30_000, proxy: "auto", onlyMainContent: false },
    { parsers: [{ type: "pdf", maxPages: 2 }], headers: { "X-A": "b" } },
    { includeTags: ["main"], excludeTags: ["nav"], mobile: true },
    { formats: ["rawBase64"], checkPromptInjection: true },
  ] satisfies Array<JsonObject>)("parses %j like the core schemas", options => {
    const top = { url, ...options };
    for (const [ours, core, body] of [
      [schemas.scrape, scrapeRequestSchema, top],
      [
        schemas.scrape,
        scrapeRequestSchema,
        { ...top, zeroDataRetention: true },
      ],
      [
        schemas.crawl,
        crawlRequestSchema,
        { url, limit: 5, scrapeOptions: options },
      ],
      [
        schemas.batchScrape,
        batchScrapeRequestSchema,
        { urls: [url], ...options },
      ],
      [schemas.map, mapRequestSchema, { url, limit: 5, search: "a" }],
      [
        schemas.search,
        searchRequestSchema,
        { query: "q", scrapeOptions: options },
      ],
    ] as const) {
      const expected = core.safeParse(body);
      const actual = ours.safeParse(body);
      expect(actual.success).toBe(expected.success);
      if (expected.success) {
        expect(ours.parse(body)).toEqual(core.parse(body));
      } else {
        expect(actual.error?.issues).toEqual(expected.error.issues);
      }
    }
  });
});
