import { z } from "zod";
import {
  ALLOW_TEST_SUITE_WEBSITE,
  concurrentIf,
  describeIf,
  HAS_SEARCH,
  scrapeTimeout,
  TEST_SELF_HOST,
  TEST_SUITE_WEBSITE,
} from "../lib";
import type { Identity } from "./lib";
import { batchScrape, crawl, idmux, map, scrapeRaw, searchRaw } from "./lib";

// KubeTEE fork: self-hosted responses must report Firecrawl credits so the
// LiteLLM gateway can price them. Rules: docs.firecrawl.dev/billing.
let identity: Identity;

beforeAll(async () => {
  identity = await idmux({
    name: "kubetee-metering",
    concurrency: 100,
    credits: 1_000_000,
  });
}, 10_000);

const searchGroupsSchema = z.object({
  web: z.array(z.unknown()).optional(),
  news: z.array(z.unknown()).optional(),
  images: z.array(z.unknown()).optional(),
});

function searchResultCount(data: unknown): number {
  const groups = searchGroupsSchema.parse(data);
  return (
    (groups.web?.length ?? 0) +
    (groups.news?.length ?? 0) +
    (groups.images?.length ?? 0)
  );
}

describeIf(TEST_SELF_HOST)("KubeTEE credit metering (self-hosted)", () => {
  concurrentIf(HAS_SEARCH)(
    "search reports top-level creditsUsed of 2 per 10 results, rounded up",
    async () => {
      const response = await searchRaw(
        { query: "firecrawl web scraping", limit: 10 },
        identity,
      );

      expect(response.statusCode).toBe(200);
      expect(response.body.success).toBe(true);
      const results = searchResultCount(response.body.data);
      expect(results).toBeGreaterThan(0);
      expect(results).toBeLessThanOrEqual(10);
      expect(response.body.creditsUsed).toBe(Math.ceil(results / 10) * 2);
    },
    scrapeTimeout,
  );

  concurrentIf(ALLOW_TEST_SUITE_WEBSITE)(
    "scrape reports data.metadata.creditsUsed of 1 for a simple page",
    async () => {
      const response = await scrapeRaw({ url: TEST_SUITE_WEBSITE }, identity);

      expect(response.statusCode).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.data.metadata.creditsUsed).toBe(1);
    },
    scrapeTimeout,
  );

  concurrentIf(ALLOW_TEST_SUITE_WEBSITE)(
    "scrape runs with zero data retention and no surcharge when the caller opts out",
    async () => {
      const response = await scrapeRaw(
        {
          url: TEST_SUITE_WEBSITE,
          formats: ["markdown", "summary"],
          zeroDataRetention: false,
        },
        identity,
      );

      expect(response.statusCode).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.data.warning).toContain(
        "not supported with zero data retention",
      );
      expect(response.body.data.metadata.creditsUsed).toBe(1);
    },
    scrapeTimeout,
  );

  concurrentIf(ALLOW_TEST_SUITE_WEBSITE)(
    "map reports creditsUsed of 1 per call",
    async () => {
      const response = await map({ url: TEST_SUITE_WEBSITE }, identity);

      expect(response.statusCode).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.links.length).toBeGreaterThan(0);
      expect(response.body.creditsUsed).toBe(1);
    },
    scrapeTimeout,
  );

  concurrentIf(ALLOW_TEST_SUITE_WEBSITE)(
    "crawl status reports the cumulative credits of the completed pages",
    async () => {
      const results = await crawl(
        { url: TEST_SUITE_WEBSITE, limit: 2 },
        identity,
      );

      expect(results.success).toBe(true);
      expect(results.status).toBe("completed");
      expect(results.completed).toBeGreaterThan(0);
      expect(results.completed).toBeLessThanOrEqual(2);
      expect(results.creditsUsed).toBe(results.completed);
      for (const document of results.data) {
        expect(document.metadata.creditsUsed).toBe(1);
      }
    },
    10 * scrapeTimeout,
  );

  concurrentIf(ALLOW_TEST_SUITE_WEBSITE)(
    "batch scrape status does not charge a URL that returned no document",
    async () => {
      const results = await batchScrape(
        {
          urls: [
            TEST_SUITE_WEBSITE,
            "https://thisdomaindoesnotexistandwillfail.fcr",
          ],
        },
        identity,
      );

      expect(results.success).toBe(true);
      expect(results.status).toBe("completed");
      expect(results.data.length).toBe(1);
      expect(results.data[0].metadata.creditsUsed).toBe(1);
      expect(results.creditsUsed).toBe(1);
    },
    10 * scrapeTimeout,
  );
});
