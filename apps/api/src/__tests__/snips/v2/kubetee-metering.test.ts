import { config } from "../../../config";
import {
  ALLOW_TEST_SUITE_WEBSITE,
  concurrentIf,
  describeIf,
  HAS_AI,
  scrapeTimeout,
  TEST_SELF_HOST,
  TEST_SUITE_WEBSITE,
} from "../lib";
import type { Identity } from "./lib";
import { batchScrape, crawl, idmux, map, scrapeRaw } from "./lib";

// Self-hosted responses report the credits a call is worth. The rules are in
// service/kubetee-metering.ts.
let identity: Identity;

beforeAll(async () => {
  identity = await idmux({
    name: "kubetee-metering",
    concurrency: 100,
    credits: 1_000_000,
  });
}, 10_000);

describeIf(TEST_SELF_HOST)("Credit metering (self-hosted)", () => {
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

describeIf(TEST_SELF_HOST && !HAS_AI && !config.OPENAI_BASE_URL?.trim())(
  "Model features without an LLM provider (self-hosted)",
  () => {
    const page = {
      markdown: expect.any(String),
      warning: expect.stringContaining("no LLM provider is configured"),
      metadata: expect.objectContaining({ creditsUsed: 1 }),
    };
    const json = { type: "json" as const, schema: { type: "object" } };

    describe.each([
      ["summary", { formats: ["markdown" as const, "summary" as const] }],
      ["json", { formats: ["markdown" as const, json] }],
      ["onlyCleanContent", { onlyCleanContent: true }],
      ["checkPromptInjection", { checkPromptInjection: true }],
    ])("%s", (_name, options) => {
      concurrentIf(ALLOW_TEST_SUITE_WEBSITE)(
        "scrape returns the page with a warning",
        async () => {
          const response = await scrapeRaw(
            { url: TEST_SUITE_WEBSITE, ...options },
            identity,
          );

          expect(response.statusCode).toBe(200);
          expect(response.body.data).toMatchObject(page);
        },
        scrapeTimeout,
      );

      concurrentIf(ALLOW_TEST_SUITE_WEBSITE)(
        "crawl returns its pages with a warning",
        async () => {
          const results = await crawl(
            { url: TEST_SUITE_WEBSITE, limit: 2, scrapeOptions: options },
            identity,
          );

          expect(results.status).toBe("completed");
          expect(results.data.length).toBeGreaterThan(0);
          expect(results.creditsUsed).toBe(results.data.length);
          for (const document of results.data) {
            expect(document).toMatchObject(page);
          }
        },
        10 * scrapeTimeout,
      );

      concurrentIf(ALLOW_TEST_SUITE_WEBSITE)(
        "batch scrape returns its pages with a warning",
        async () => {
          const results = await batchScrape(
            { urls: [TEST_SUITE_WEBSITE], ...options },
            identity,
          );

          expect(results.status).toBe("completed");
          expect(results.creditsUsed).toBe(1);
          expect(results.data).toHaveLength(1);
          expect(results.data[0]).toMatchObject(page);
        },
        10 * scrapeTimeout,
      );
    });
  },
);
