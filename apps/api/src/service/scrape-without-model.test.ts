import { once } from "node:events";
import { createServer } from "node:http";
import express from "express";
import type { Request, Response } from "express";
import request from "supertest";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Document } from "../controllers/v2/types";
import { CostTracking } from "../lib/cost-tracking";
import { serviceConfig } from "../main";
import { startWebScraperPipeline } from "../main/runWebScraper";
import type { ScrapeJobSingleUrls } from "../types";
import { coreParts } from "./core-parts";
import type { Engine } from "./engines";
import { authenticate, openRequest } from "./http";
import type { RequestBodies } from "./request";
import { createService } from "./service";
import { withService } from "./testing";

type Kind = "scrape" | "parse" | "crawl" | "batchScrape";
type Options = {
  formats?: ReadonlyArray<unknown>;
  onlyCleanContent?: boolean;
  checkPromptInjection?: boolean;
};
type JobFields = Pick<ScrapeJobSingleUrls, "scrapeOptions"> &
  Partial<ScrapeJobSingleUrls>;

const pageUrl = "https://example.com/page";
const pdfUrl = "https://example.com/three-pages.pdf";

const scrapePage = vi.fn<Engine["scrape"]>();

/** The service of main.ts with a fixed page and no LLM provider. */
function serviceWithoutModel() {
  const { core, ...parts } = coreParts();
  const engine: Engine = {
    name: "fetch",
    quality: 1,
    features: { pdf: true },
    enabled: () => true,
    scrape: scrapePage,
  };
  return createService(serviceConfig(), {
    ...parts,
    core: { ...core, engines: [engine], llmProviders: [] },
  });
}

const requestBodies = {
  scrape: (options, url) => ({ url, ...options }),
  parse: options => options,
  crawl: (options, url) => ({ url, scrapeOptions: options }),
  batchScrape: (options, url) => ({ urls: [url], ...options }),
} satisfies Record<Kind, (options: Options, url: string) => object>;

const installed = serviceWithoutModel();
const app = express();
app.use(express.json());
const server = createServer(app);

/**
 * Admits a request, runs the job of its page, and answers with the result.
 * `toJob` gives the fields that the controller of this kind puts on the job.
 */
function route<K extends Kind>(
  kind: K,
  toJob: (body: RequestBodies[K]) => JobFields,
) {
  app.post(
    `/${kind}`,
    authenticate(kind),
    (req, _res, next) => {
      if (kind === "parse") {
        req.body.file = {
          buffer: Buffer.from("<h1>Sample page</h1>"),
          filename: "page.html",
        };
      }
      next();
    },
    openRequest(kind),
    async (req: Request, res: Response) => {
      const { ctx } = req;
      if (!ctx) {
        throw new Error("The request has no context");
      }
      const costTracking = new CostTracking();
      const data: ScrapeJobSingleUrls = {
        mode: "single_urls",
        url: pageUrl,
        origin: "api",
        team_id: ctx.teamId,
        apiKeyId: null,
        zeroDataRetention: ctx.zeroDataRetention,
        ctx,
        ...toJob(req.body),
      };
      const result = await startWebScraperPipeline({
        job: {
          id: "job-1",
          status: "active",
          createdAt: new Date(),
          priority: 0,
          data,
        },
        costTracking,
      });
      const document: Document | null = result.success ? result.document : null;
      const creditsUsed = await installed.modules.billing.charge({
        kind: "scrape",
        ctx,
        jobId: "job-1",
        options: data.scrapeOptions,
        document,
        costTracking,
        state: { error: null },
      });
      res.json({ document, creditsUsed });
    },
  );
}

route("scrape", body => ({ url: body.url, scrapeOptions: body }));
route("parse", ({ file, ...scrapeOptions }) => ({
  scrapeOptions,
  internalOptions: {
    teamId: "bypass",
    orgId: null,
    isParse: true,
    uploadedFile: file,
  },
}));
route("crawl", body => ({
  url: body.url,
  scrapeOptions: body.scrapeOptions,
  crawl_id: "crawl-1",
  crawlerOptions: {},
}));
route("batchScrape", body => ({
  url: body.urls[0],
  scrapeOptions: body,
  crawl_id: "batch-1",
  crawlerOptions: null,
}));

const send = (kind: Kind, options: Options, url = pageUrl) =>
  withService(installed, () =>
    request(server).post(`/${kind}`).send(requestBodies[kind](options, url)),
  );

const query = { type: "query", prompt: "What is this page about?" };
const question = { type: "question", question: "What is this page about?" };
const json = { type: "json", prompt: "Extract the title" };
const jsonWithSchema = {
  type: "json",
  schema: { type: "object", properties: { title: { type: "string" } } },
};

const skipped = (step: string) =>
  `${step} was skipped because no LLM provider is configured.`;
const noQuery = "Query mode is not supported with zero data retention.";

const pageKinds: Array<Kind> = ["scrape", "crawl", "batchScrape"];
const kinds: Array<Kind> = [...pageKinds, "parse"];

describe("features that need a model on a server without a model", () => {
  // Requests go to 127.0.0.1. A server on all addresses may get a port that
  // another program already has on 127.0.0.1.
  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(() => {
    scrapePage.mockImplementation(async meta => ({
      url: meta.url,
      html: "<html><body><h1>Sample page</h1></body></html>",
      statusCode: 200,
      proxyUsed: "basic",
      ...(meta.url === pdfUrl && { pdfMetadata: { numPages: 3 } }),
    }));
  });

  afterEach(() => {
    scrapePage.mockReset();
  });

  describe.each(kinds)("%s", kind => {
    it.each<[string, Options, string]>([
      [
        "summary",
        { formats: ["markdown", "summary"] },
        skipped("Summary generation"),
      ],
      ["query", { formats: ["markdown", query] }, noQuery],
      ["question", { formats: ["markdown", question] }, noQuery],
      ["json", { formats: ["markdown", json] }, skipped("JSON extraction")],
      [
        "json with a schema",
        { formats: ["markdown", jsonWithSchema] },
        skipped("JSON extraction"),
      ],
      [
        "onlyCleanContent",
        { formats: ["markdown"], onlyCleanContent: true },
        skipped("Content cleaning"),
      ],
      [
        "checkPromptInjection",
        { formats: ["markdown"], checkPromptInjection: true },
        skipped("The prompt injection check"),
      ],
      [
        "onlyCleanContent and the default format",
        { onlyCleanContent: true },
        skipped("Content cleaning"),
      ],
    ])(
      "returns the page with a warning for markdown and %s",
      async (_name, options, warning) => {
        const { status, body } = await send(kind, options);
        expect(status).toBe(200);
        expect(body.document).toMatchObject({
          markdown: expect.stringContaining("Sample page"),
          warning,
        });
        for (const field of ["summary", "answer", "json", "extract"]) {
          expect(body.document).not.toHaveProperty(field);
        }
        expect(body.creditsUsed).toBe(1);
      },
    );

    it("keeps the warning of every step that is left out", async () => {
      const { status, body } = await send(kind, {
        formats: ["markdown", "summary", jsonWithSchema, query],
        onlyCleanContent: true,
        checkPromptInjection: true,
      });
      expect(status).toBe(200);
      expect(body.document.warning).toBe(
        [
          noQuery,
          skipped("Summary generation"),
          skipped("JSON extraction"),
          skipped("The prompt injection check"),
          skipped("Content cleaning"),
        ].join(" "),
      );
      expect(body.creditsUsed).toBe(1);
    });

    it.each<[string, Options]>([
      ["summary", { formats: ["summary"] }],
      ["query", { formats: [query] }],
      ["question", { formats: [question] }],
      ["json", { formats: [json] }],
      ["json with a schema", { formats: [jsonWithSchema] }],
      ["summary, query and json", { formats: ["summary", query, json] }],
      ["summary, cleaned", { formats: ["summary"], onlyCleanContent: true }],
      ["onlyCleanContent", { formats: [], onlyCleanContent: true }],
      ["checkPromptInjection", { formats: [], checkPromptInjection: true }],
    ])("refuses %s alone before a page is read", async (_name, options) => {
      const { status, body } = await send(kind, options);
      expect(status).toBe(400);
      expect(body).toEqual({
        success: false,
        code: "LLM_NOT_CONFIGURED",
        error: expect.stringContaining("requires an LLM provider"),
      });
      expect(scrapePage).not.toHaveBeenCalled();
    });
  });

  it.each(
    pageKinds.flatMap(kind => [
      { kind, options: { formats: ["markdown", "summary"] } },
      { kind, options: { formats: ["markdown", jsonWithSchema] } },
      { kind, options: { onlyCleanContent: true, checkPromptInjection: true } },
    ]),
  )(
    "$kind charges a PDF by its pages with $options",
    async ({ kind, options }) => {
      const { body } = await send(kind, options, pdfUrl);
      expect(body.document.warning).toContain("no LLM provider is configured");
      expect(body.creditsUsed).toBe(3);
    },
  );

  it("keeps the warning that the engine gave", async () => {
    scrapePage.mockImplementation(async meta => ({
      url: meta.url,
      html: "<html><body><h1>Sample page</h1></body></html>",
      statusCode: 200,
      proxyUsed: "basic",
      warning: "Earlier warning.",
    }));
    for (const [options, step] of [
      [{ formats: ["markdown", "summary"] }, "Summary generation"],
      [{ formats: ["markdown", json] }, "JSON extraction"],
      [{ onlyCleanContent: true }, "Content cleaning"],
      [{ checkPromptInjection: true }, "The prompt injection check"],
    ] as const) {
      const { body } = await send("scrape", options);
      expect(body.document.warning).toBe(`${skipped(step)} Earlier warning.`);
    }
  });

  it("refuses a request before the billing module is asked", async () => {
    const authorize = vi.fn(installed.modules.billing.authorize);
    const charge = vi.fn(installed.modules.billing.charge);
    const { core, ...parts } = coreParts();
    const metered = createService(
      {
        modules: {
          ...serviceConfig().modules,
          billing: { ...installed.modules.billing, authorize, charge },
        },
      },
      { ...parts, core: { ...core, llmProviders: [] } },
    );
    await withService(metered, async () => {
      for (const kind of kinds) {
        const body = requestBodies[kind]({ formats: ["summary"] }, pageUrl);
        const response = await request(server).post(`/${kind}`).send(body);
        expect(response.status).toBe(400);
      }
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(charge).not.toHaveBeenCalled();
  });
});
