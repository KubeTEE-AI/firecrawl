import {
  ALLOW_TEST_SUITE_WEBSITE,
  concurrentIf,
  describeIf,
  scrapeTimeout,
  TEST_SELF_HOST,
  TEST_SUITE_WEBSITE,
} from "../lib";
import type { Identity } from "./lib";
import { idmux, scrapeRaw } from "./lib";

let identity: Identity;

beforeAll(async () => {
  identity = await idmux({
    name: "kubetee-zdr",
    concurrency: 100,
    credits: 1_000_000,
  });
}, 10_000);

describeIf(TEST_SELF_HOST)("Zero data retention (self-hosted)", () => {
  concurrentIf(ALLOW_TEST_SUITE_WEBSITE)(
    "stores no image file and adds no credits when the caller opts out",
    async () => {
      const response = await scrapeRaw(
        {
          url: TEST_SUITE_WEBSITE,
          formats: ["markdown", { type: "images", enrich: ["file"] }],
          zeroDataRetention: false,
        },
        identity,
      );

      expect(response.statusCode).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.data.warning).toContain(
        "disabled under zero data retention",
      );
      expect(JSON.stringify(response.body.data)).not.toContain("fileUrl");
      expect(response.body.data.metadata.creditsUsed).toBe(1);
    },
    scrapeTimeout,
  );
});
