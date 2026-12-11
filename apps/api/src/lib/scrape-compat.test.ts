import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  crawlRequestSchema,
  scrapeRequestSchema,
  searchRequestSchema,
} from "../controllers/v2/types";
import {
  parseCrawlBodyWithSaaSCompat,
  parseScrapeBodyWithSaaSCompat,
} from "./scrape-compat";
import type { JsonObject } from "./json-types";
import { parseSearchBodyWithSaaSCompat } from "./search-compat";

const url = "https://example.com/";

const scrape = (body: JsonObject) =>
  parseScrapeBodyWithSaaSCompat(scrapeRequestSchema, { url, ...body });
const search = (body: JsonObject) =>
  parseSearchBodyWithSaaSCompat(searchRequestSchema, {
    query: "KubeTEE",
    ...body,
  });
const crawl = (body: JsonObject) =>
  parseCrawlBodyWithSaaSCompat(crawlRequestSchema, { url, ...body });

/** Asserts the original unrecognized-key error naming `key` is reported. */
function expectUnrecognizedKey(parse: () => void, key: string): void {
  let thrown: unknown;
  try {
    parse();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ZodError);
  expect(thrown instanceof ZodError ? thrown.issues : []).toContainEqual(
    expect.objectContaining({
      code: "unrecognized_keys",
      keys: expect.arrayContaining([key]),
    }),
  );
}

describe("parseScrapeBodyWithSaaSCompat", () => {
  it("parses a plain body exactly like the schema", () => {
    expect(scrape({ formats: ["markdown"] })).toEqual(
      scrapeRequestSchema.parse({ url, formats: ["markdown"] }),
    );
  });

  it("accepts maxAge: 0, the MCP server's live-fetch option, and drops it", () => {
    const parsed = scrape({ maxAge: 0 });
    expect(parsed).toEqual(scrapeRequestSchema.parse({ url }));
    expect(parsed).not.toHaveProperty("maxAge");
  });

  it("accepts a positive maxAge and storeInCache, which the deployment already satisfies", () => {
    expect(scrape({ maxAge: 172_800_000, storeInCache: false })).toEqual(
      scrapeRequestSchema.parse({ url }),
    );
    expect(scrape({ storeInCache: true })).toEqual(
      scrapeRequestSchema.parse({ url }),
    );
  });

  it("accepts the URL-mode Alexandria discovery fields and drops them", () => {
    expect(
      scrape({ toolDetail: "summary", domainTools: true, maxAge: 0 }),
    ).toEqual(scrapeRequestSchema.parse({ url }));
  });

  it("keeps the native zeroDataRetention field", () => {
    expect(scrape({ zeroDataRetention: true, maxAge: 0 })).toEqual(
      scrapeRequestSchema.parse({ url, zeroDataRetention: true }),
    );
  });

  it.each([
    ["lockdown", true],
    ["redactPII", true],
    ["profile", { name: "session", saveChanges: false }],
    ["minAge", 0],
  ])("still rejects %s, which this deployment cannot honour", (key, value) => {
    expectUnrecognizedKey(() => scrape({ [key]: value }), key);
    expectUnrecognizedKey(() => scrape({ [key]: value, maxAge: 0 }), key);
  });

  it("still rejects unknown keys and typos", () => {
    expectUnrecognizedKey(() => scrape({ maxage: 0 }), "maxage");
  });

  it("rejects ignorable keys whose value has the wrong type", () => {
    expectUnrecognizedKey(() => scrape({ maxAge: "0" }), "maxAge");
    expectUnrecognizedKey(() => scrape({ maxAge: -1 }), "maxAge");
    expectUnrecognizedKey(() => scrape({ maxAge: 1.5 }), "maxAge");
    expectUnrecognizedKey(() => scrape({ storeInCache: "no" }), "storeInCache");
    expectUnrecognizedKey(() => scrape({ toolDetail: "all" }), "toolDetail");
  });

  it("reports genuine problems even when ignorable keys are present", () => {
    expect(() => scrape({ maxAge: 0, waitFor: -1 })).toThrow(ZodError);
    expect(() => scrape({ maxAge: 0, proxy: "stealth" })).toThrow(ZodError);
    expect(() => scrape({ maxAge: 0, formats: ["branding"] })).toThrow(
      ZodError,
    );
  });

  it("rethrows non-Zod failures untouched", () => {
    const boom = {
      parse(): never {
        throw new Error("boom");
      },
    };
    expect(() => parseScrapeBodyWithSaaSCompat(boom, { url })).toThrow("boom");
  });
});

describe("nested scrapeOptions", () => {
  it("search drops maxAge and storeInCache inside scrapeOptions", () => {
    expect(
      search({ scrapeOptions: { formats: ["markdown"], maxAge: 0 } }),
    ).toEqual(
      searchRequestSchema.parse({
        query: "KubeTEE",
        scrapeOptions: { formats: ["markdown"] },
      }),
    );
    expect(
      search({
        highlights: true,
        scrapeOptions: { storeInCache: false, maxAge: 3_600_000 },
      }),
    ).toEqual(
      searchRequestSchema.parse({ query: "KubeTEE", scrapeOptions: {} }),
    );
  });

  it("search still rejects privacy and index-only options inside scrapeOptions", () => {
    expectUnrecognizedKey(
      () => search({ scrapeOptions: { maxAge: 0, redactPII: true } }),
      "redactPII",
    );
    expectUnrecognizedKey(
      () => search({ scrapeOptions: { lockdown: true } }),
      "lockdown",
    );
  });

  it("search still rejects maxAge at its top level and Alexandria fields inside scrapeOptions", () => {
    expectUnrecognizedKey(() => search({ maxAge: 0 }), "maxAge");
    expectUnrecognizedKey(
      () => search({ scrapeOptions: { toolDetail: "summary" } }),
      "toolDetail",
    );
  });

  it("crawl drops maxAge and storeInCache inside scrapeOptions", () => {
    expect(
      crawl({ limit: 5, scrapeOptions: { maxAge: 0, storeInCache: false } }),
    ).toEqual(crawlRequestSchema.parse({ url, limit: 5, scrapeOptions: {} }));
  });

  it("crawl still rejects them at its top level, and other nested options", () => {
    expectUnrecognizedKey(() => crawl({ maxAge: 0 }), "maxAge");
    expectUnrecognizedKey(
      () => crawl({ scrapeOptions: { maxAge: 0, profile: { name: "p" } } }),
      "profile",
    );
  });
});
