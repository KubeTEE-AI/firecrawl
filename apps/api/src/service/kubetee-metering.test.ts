import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getGroup: vi.fn(),
  getGroupAnyJob: vi.fn(),
  getGroupNumericStats: vi.fn(),
  getGroupJobs: vi.fn(),
  getCrawl: vi.fn(),
  getCrawlError: vi.fn(),
  getCrawlExpiry: vi.fn(),
  getLastDoneJobTimestamp: vi.fn(),
  getCrawlRobotsBlockedCount: vi.fn(),
  getMapResults: vi.fn(),
}));

vi.mock("../lib/map-utils", () => ({ getMapResults: mocks.getMapResults }));

vi.mock("../services/worker/nuq-router", () => ({
  scrapeQueue: {
    getJob: vi.fn(),
    getJobs: vi.fn(),
    getGroupAnyJob: mocks.getGroupAnyJob,
    getGroupNumericStats: mocks.getGroupNumericStats,
    getGroupJobs: mocks.getGroupJobs,
  },
  crawlGroup: {
    getGroup: mocks.getGroup,
  },
}));

vi.mock("../lib/crawl-redis", () => ({
  getCrawl: mocks.getCrawl,
  getCrawlError: mocks.getCrawlError,
  getCrawlExpiry: mocks.getCrawlExpiry,
  getLastDoneJobTimestamp: mocks.getLastDoneJobTimestamp,
  getCrawlRobotsBlockedCount: mocks.getCrawlRobotsBlockedCount,
}));

vi.mock("../lib/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  },
}));

import { crawlStatusController } from "../controllers/v2/crawl-status";
import { mapController } from "../controllers/v2/map";
import { scrapeOptions } from "../controllers/v2/types";
import type { Document } from "../controllers/v2/types";
import { CostTracking } from "../lib/cost-tracking";
import { coreErrors } from "../lib/error-serde";
import { jsonRecordSchema } from "../lib/json-types";
import { serviceConfig } from "../main";
import { defaultModules, queueJobStore } from "./defaults";
import {
  kubeteeMeteredBilling,
  kubeteeMeteredModules,
  kubeteeUsageJobStore,
  priceChargeEvent,
  searchCredits,
} from "./kubetee-metering";
import type { CreditLedger } from "./kubetee-metering";
import type { ChargeEvent } from "./modules";
import type { RequestContext } from "./request-context";
import { createService, replaceService } from "./service";
import type { CoreParts } from "./service";
import { testService, withService } from "./testing";

type ScrapeChargeEvent = Extract<ChargeEvent, { kind: "scrape" }>;

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const CRAWL_ID = "019e6f45-7778-727d-adf0-0abe9d5062b6";

const parts: CoreParts = {
  core: { name: "core", errors: coreErrors },
  logger: { error: vi.fn() },
};

function ctx(overrides: Partial<RequestContext> = {}): RequestContext {
  return { teamId: TEAM_ID, zeroDataRetention: false, ...overrides };
}

function doc(overrides: Partial<Document> = {}): Document {
  return {
    markdown: "# ok",
    ...overrides,
    metadata: {
      statusCode: 200,
      proxyUsed: "basic",
      ...overrides.metadata,
    },
  };
}

function scrapeEvent(
  input: {
    options?: unknown;
    document?: Document | null;
    ctx?: RequestContext;
    error?: Error | null;
    costTracking?: CostTracking;
  } = {},
): ScrapeChargeEvent {
  return {
    kind: "scrape",
    ctx: input.ctx ?? ctx(),
    jobId: "job-1",
    options: scrapeOptions.parse(input.options ?? {}),
    document: input.document === undefined ? doc() : input.document,
    costTracking: input.costTracking ?? new CostTracking(),
    state: { error: input.error ?? null },
  };
}

function guardCosts(verdicts: Array<string>): CostTracking {
  const costTracking = new CostTracking();
  for (const verdict of verdicts) {
    costTracking.addCall({
      type: "other",
      metadata: {
        module: "scrapeURL",
        method: "checkForPromptInjection",
        verdict,
      },
      cost: 0,
      model: "test-model",
    });
  }
  return costTracking;
}

const jsonFormat = {
  type: "json",
  schema: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
  },
};

/** In-memory ledger with the same per-job idempotency as the Redis ledger. */
function memoryLedger(): CreditLedger & {
  entries: Map<string, Map<string, number>>;
} {
  const entries = new Map<string, Map<string, number>>();
  return {
    entries,
    async add(requestId, jobId, credits) {
      const jobs = entries.get(requestId) ?? new Map<string, number>();
      jobs.set(jobId, credits);
      entries.set(requestId, jobs);
    },
    async total(requestId) {
      let sum = 0;
      for (const credits of entries.get(requestId)?.values() ?? []) {
        sum += credits;
      }
      return sum;
    },
  };
}

describe("searchCredits", () => {
  it("charges 2 credits per started block of 10 results, rounded up", () => {
    expect(searchCredits(0)).toBe(0);
    expect(searchCredits(1)).toBe(2);
    expect(searchCredits(9)).toBe(2);
    expect(searchCredits(10)).toBe(2);
    expect(searchCredits(11)).toBe(4);
    expect(searchCredits(20)).toBe(4);
    expect(searchCredits(21)).toBe(6);
    expect(searchCredits(100)).toBe(20);
  });

  it("never returns a negative or non-integer amount for malformed counts", () => {
    expect(searchCredits(-5)).toBe(0);
    expect(searchCredits(Number.NaN)).toBe(0);
    expect(searchCredits(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("priceChargeEvent: scrape", () => {
  it("charges 1 credit for a returned document, including target error statuses", () => {
    expect(priceChargeEvent(scrapeEvent())).toBe(1);
    expect(
      priceChargeEvent(
        scrapeEvent({
          document: doc({ metadata: { statusCode: 404, proxyUsed: "basic" } }),
        }),
      ),
    ).toBe(1);
  });

  it("charges nothing when no document was returned", () => {
    expect(
      priceChargeEvent(
        scrapeEvent({ document: null, error: new Error("DNS failure") }),
      ),
    ).toBe(0);
  });

  it("adds 4 credits for JSON extraction only when it produced output", () => {
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { formats: [jsonFormat] },
          document: doc({ json: { ok: true } }),
        }),
      ),
    ).toBe(5);
    expect(
      priceChargeEvent(
        scrapeEvent({ options: { formats: [jsonFormat] }, document: doc() }),
      ),
    ).toBe(1);
  });

  it("adds 4 credits for question and query formats only when an answer was produced", () => {
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { formats: [{ type: "question", question: "What?" }] },
          document: doc({ answer: "This." }),
        }),
      ),
    ).toBe(5);
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { formats: [{ type: "query", prompt: "What?" }] },
          document: doc({ answer: "This." }),
        }),
      ),
    ).toBe(5);
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { formats: [{ type: "query", prompt: "What?" }] },
          document: doc(),
        }),
      ),
    ).toBe(1);
  });

  it("does not surcharge formats the published table does not price", () => {
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { formats: ["markdown", "summary", "links", "html"] },
          document: doc({ summary: "short" }),
        }),
      ),
    ).toBe(1);
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: {
            formats: [
              "emails",
              "phoneNumbers",
              { type: "images", detailed: true, enrich: ["dimensions"] },
              { type: "parse", rules: { title: "h1" } },
            ],
          },
          document: doc({
            emails: ["info@example.com"],
            phoneNumbers: ["+15555550100"],
            parsed: { title: "ok" },
          }),
        }),
      ),
    ).toBe(1);
  });

  it("bills one credit per parsed PDF page", () => {
    expect(
      priceChargeEvent(
        scrapeEvent({
          document: doc({
            metadata: { statusCode: 200, proxyUsed: "basic", numPages: 3 },
          }),
        }),
      ),
    ).toBe(3);
    expect(
      priceChargeEvent(
        scrapeEvent({
          document: doc({
            metadata: { statusCode: 200, proxyUsed: "basic", numPages: 1 },
          }),
        }),
      ),
    ).toBe(1);
  });

  it("does not bill PDF pages when PDF parsing was disabled", () => {
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { parsers: [] },
          document: doc({
            metadata: { statusCode: 200, proxyUsed: "basic", numPages: 3 },
          }),
        }),
      ),
    ).toBe(1);
  });

  it("prices zero data retention scrapes at the base rate, since every request runs with it", () => {
    expect(
      priceChargeEvent(scrapeEvent({ ctx: ctx({ zeroDataRetention: true }) })),
    ).toBe(priceChargeEvent(scrapeEvent()));
    expect(
      priceChargeEvent(
        scrapeEvent({
          ctx: ctx({ zeroDataRetention: true }),
          options: { formats: [jsonFormat] },
          document: doc({ json: { ok: true } }),
        }),
      ),
    ).toBe(5);
  });

  it("bills auto-escalated stealth proxy scrapes at the base rate", () => {
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { proxy: "auto" },
          document: doc({
            metadata: { statusCode: 200, proxyUsed: "stealth" },
          }),
        }),
      ),
    ).toBe(1);
  });

  it("bills lockdown cache hits at +4 without the ZDR surcharge, and misses at 1", () => {
    expect(
      priceChargeEvent(
        scrapeEvent({ ctx: ctx({ lockdown: true, zeroDataRetention: true }) }),
      ),
    ).toBe(5);
    expect(
      priceChargeEvent(
        scrapeEvent({
          ctx: ctx({ lockdown: true, zeroDataRetention: true }),
          document: null,
          error: Object.assign(new Error("cache miss"), {
            code: "SCRAPE_LOCKDOWN_CACHE_MISS",
          }),
        }),
      ),
    ).toBe(1);
  });

  it("bills the prompt injection check only when every chunk got a verdict", () => {
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { checkPromptInjection: true },
          costTracking: guardCosts(["clean", "clean"]),
        }),
      ),
    ).toBe(5);
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { checkPromptInjection: true },
          costTracking: guardCosts(["clean", "none"]),
        }),
      ),
    ).toBe(1);
    expect(
      priceChargeEvent(
        scrapeEvent({
          options: { checkPromptInjection: true },
          document: null,
          costTracking: guardCosts(["injection"]),
        }),
      ),
    ).toBe(5);
  });
});

describe("priceChargeEvent: search, map, crawl", () => {
  it("prices search results only; scraped result documents are billed by their own scrape events", () => {
    expect(
      priceChargeEvent({
        kind: "search",
        ctx: ctx(),
        requestId: "search-1",
        results: 10,
        documents: [
          doc({
            metadata: { statusCode: 200, proxyUsed: "basic", creditsUsed: 1 },
          }),
        ],
      }),
    ).toBe(2);
    expect(
      priceChargeEvent({
        kind: "search",
        ctx: ctx(),
        requestId: "search-1",
        results: 11,
        documents: [],
        state: { enterprise: ["zdr"] },
      }),
    ).toBe(4);
  });

  it("prices map at 1 credit per call regardless of the URL count", () => {
    for (const urls of [0, 1, 5000]) {
      expect(
        priceChargeEvent({
          kind: "map",
          ctx: ctx(),
          requestId: "map-1",
          urls,
        }),
      ).toBe(1);
    }
  });

  it("prices a crawl-level event at 0 because each crawled page is billed as a scrape", () => {
    expect(
      priceChargeEvent({
        kind: "crawl",
        ctx: ctx(),
        requestId: CRAWL_ID,
        urls: 10,
      }),
    ).toBe(0);
  });
});

describe("kubeteeMeteredBilling", () => {
  it("authorizes every operation without reserving or bypassing", async () => {
    const billing = kubeteeMeteredBilling();
    for (const operation of [
      "scrape",
      "parse",
      "search",
      "map",
      "crawl",
      "batchScrape",
      "other",
    ] as const) {
      await expect(
        billing.authorize({ caller: { teamId: TEAM_ID }, operation }),
      ).resolves.toEqual({ ok: true });
    }
  });

  it("returns a non-negative integer for every charge event kind", async () => {
    const billing = kubeteeMeteredBilling();
    const events: Array<ChargeEvent> = [
      scrapeEvent(),
      scrapeEvent({ document: null }),
      {
        kind: "search",
        ctx: ctx(),
        requestId: "search-1",
        results: 7,
        documents: [],
      },
      { kind: "map", ctx: ctx(), requestId: "map-1", urls: 3 },
      { kind: "crawl", ctx: ctx(), urls: 2 },
    ];
    const charged = await Promise.all(events.map(e => billing.charge(e)));
    expect(charged).toEqual([1, 0, 2, 1, 0]);
  });
});

describe("kubeteeUsageJobStore", () => {
  it("sums child credits per request, idempotently per job id", async () => {
    const ledger = memoryLedger();
    const store = kubeteeUsageJobStore(queueJobStore(), ledger);
    const child = (id: string, creditsBilled: number) => ({
      id,
      kind: "scrape" as const,
      ctx: ctx(),
      requestId: CRAWL_ID,
      creditsBilled,
    });

    await store.record(child("child-1", 1), {
      state: "completed",
      document: doc(),
    });
    await store.record(child("child-1", 1), {
      state: "completed",
      document: doc(),
    });
    await store.record(child("child-2", 5), {
      state: "completed",
      document: doc(),
    });
    await store.record(child("child-3", 0), {
      state: "failed",
      error: "boom",
    });

    expect(await store.usage(CRAWL_ID)).toBe(6);
    expect(await store.usage("unknown-request")).toBe(0);
  });

  it("does not track single scrapes, whose credits are on the document", async () => {
    const ledger = memoryLedger();
    const store = kubeteeUsageJobStore(queueJobStore(), ledger);
    await store.record(
      {
        id: "scrape-1",
        kind: "scrape",
        ctx: ctx(),
        requestId: "scrape-1",
        creditsBilled: 1,
      },
      { state: "completed", document: doc() },
    );
    expect(ledger.entries.size).toBe(0);
  });

  it("ignores negative or non-finite credit values", async () => {
    const ledger = memoryLedger();
    const store = kubeteeUsageJobStore(queueJobStore(), ledger);
    for (const [id, creditsBilled] of [
      ["child-1", -3],
      ["child-2", Number.NaN],
    ] as const) {
      await store.record(
        { id, kind: "scrape", ctx: ctx(), requestId: CRAWL_ID, creditsBilled },
        { state: "completed", document: doc() },
      );
    }
    expect(await store.usage(CRAWL_ID)).toBe(0);
  });
});

describe("service wiring", () => {
  it("main.ts builds every process role with the metered billing module", async () => {
    const { modules } = serviceConfig();
    await expect(modules.billing.charge(scrapeEvent())).resolves.toBe(1);
    await expect(
      modules.billing.charge({
        kind: "map",
        ctx: ctx(),
        requestId: "map-1",
        urls: 2,
      }),
    ).resolves.toBe(1);
  });
});

async function requestMap() {
  const app = express();
  app.use(express.json());
  app.post("/map", async (req, res) => {
    const authedReq = Object.assign(req, {
      auth: { team_id: TEAM_ID },
      ctx: ctx(),
    });
    await mapController(authedReq, res);
  });
  const response = await request(app)
    .post("/map")
    .send({ url: "https://example.com" });
  expect(response.status).toBe(200);
  return jsonRecordSchema.parse(response.body);
}

describe("v2 map with metering", () => {
  beforeEach(() => {
    mocks.getMapResults.mockResolvedValue({
      job_id: "map-1",
      mapResults: [{ url: "https://example.com/a" }],
    });
  });

  it("has no creditsUsed with the upstream unmetered defaults (control)", async () => {
    await withService(testService(defaultModules(), parts), async () => {
      const body = await requestMap();
      expect(body).toMatchObject({ success: true, id: "map-1" });
      expect(body).not.toHaveProperty("creditsUsed");
    });
  });

  it("reports the credits of the call next to the unchanged response", async () => {
    await withService(createService(serviceConfig(), parts), async () => {
      expect(await requestMap()).toMatchObject({
        success: true,
        id: "map-1",
        links: [{ url: "https://example.com/a" }],
        creditsUsed: 1,
      });
    });
  });

  it("leaves the responses of other request kinds alone", async () => {
    const service = createService(serviceConfig(), parts);
    const payload = { success: true, id: CRAWL_ID };
    await expect(
      service.hooks.transform("request.responding", payload, {
        kind: "crawl",
        id: CRAWL_ID,
        ctx: ctx(),
        body: service.schemas.crawl.parse({ url: "https://example.com" }),
        documents: [],
      }),
    ).resolves.toEqual(payload);
  });
});

async function requestCrawlStatus(jobId: string) {
  const app = express();
  app.get("/crawl/:jobId", async (req, res) => {
    const authedReq = Object.assign(req, { auth: { team_id: TEAM_ID } });
    await crawlStatusController(authedReq, res);
  });
  const response = await request(app).get(`/crawl/${jobId}`);
  const body: unknown = response.body;
  return { status: response.status, body };
}

describe("v2 crawl status with metering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCrawl.mockResolvedValue({
      team_id: TEAM_ID,
      cancelled: false,
      createdAt: 1_700_000_000_000,
    });
    mocks.getGroup.mockResolvedValue({ status: "completed" });
    mocks.getGroupAnyJob.mockResolvedValue(null);
    mocks.getGroupNumericStats.mockResolvedValue({ completed: 2, active: 0 });
    mocks.getGroupJobs.mockResolvedValue([]);
    mocks.getCrawlError.mockResolvedValue(null);
    mocks.getCrawlExpiry.mockResolvedValue(new Date(0));
    mocks.getLastDoneJobTimestamp.mockResolvedValue(null);
    mocks.getCrawlRobotsBlockedCount.mockResolvedValue(0);
  });

  afterEach(() => {
    replaceService(undefined);
  });

  it("reports -1 with the upstream unmetered defaults (control)", async () => {
    await withService(testService(defaultModules(), parts), async () => {
      const out = await requestCrawlStatus(CRAWL_ID);
      expect(out.body).toMatchObject({ status: "completed", creditsUsed: -1 });
    });
  });

  it("reports the cumulative credits of the completed pages", async () => {
    const ledger = memoryLedger();
    const modules = kubeteeMeteredModules(defaultModules(), { ledger });
    await withService(testService(modules, parts), async () => {
      for (const id of ["child-1", "child-2"]) {
        await modules.jobStore.record(
          {
            id,
            kind: "scrape",
            ctx: ctx(),
            requestId: CRAWL_ID,
            creditsBilled: 1,
          },
          { state: "completed", document: doc() },
        );
      }
      const out = await requestCrawlStatus(CRAWL_ID);
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({ status: "completed", creditsUsed: 2 });
    });
  });

  it("reports 0, not -1, for a metered crawl with no billed pages yet", async () => {
    const modules = kubeteeMeteredModules(defaultModules(), {
      ledger: memoryLedger(),
    });
    mocks.getGroup.mockResolvedValue({ status: "active" });
    await withService(testService(modules, parts), async () => {
      const out = await requestCrawlStatus(CRAWL_ID);
      expect(out.body).toMatchObject({ status: "scraping", creditsUsed: 0 });
    });
  });
});
