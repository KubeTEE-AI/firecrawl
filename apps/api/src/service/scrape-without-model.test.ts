import express from "express";
import type { Request, Response } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  scrape: (formats, url) => ({ url, formats }),
  parse: formats => ({ formats }),
  crawl: (formats, url) => ({ url, scrapeOptions: { formats } }),
  batchScrape: (formats, url) => ({ urls: [url], formats }),
} satisfies Record<Kind, (formats: Array<unknown>, url: string) => object>;

const installed = serviceWithoutModel();
const app = express();
app.use(express.json());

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

const send = (kind: Kind, formats: Array<unknown>, url = pageUrl) =>
  withService(installed, () =>
    request(app).post(`/${kind}`).send(requestBodies[kind](formats, url)),
  );

const query = { type: "query", prompt: "What is this page about?" };
const question = { type: "question", question: "What is this page about?" };

describe("model formats on a server without a model", () => {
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

  describe.each<Kind>(["scrape", "parse", "crawl", "batchScrape"])(
    "%s",
    kind => {
      it.each([
        ["summary", "summary", "no LLM provider is configured"],
        ["query", query, "Query mode is not supported"],
        ["question", question, "Query mode is not supported"],
      ])(
        "returns the page with a warning for markdown and %s",
        async (_name, format, warning) => {
          const { status, body } = await send(kind, ["markdown", format]);
          expect(status).toBe(200);
          expect(body.document).toMatchObject({
            markdown: expect.stringContaining("Sample page"),
            warning: expect.stringContaining(warning),
          });
          expect(body.document).not.toHaveProperty("summary");
          expect(body.document).not.toHaveProperty("answer");
          expect(body.creditsUsed).toBe(1);
        },
      );
    },
  );

  it.each<Kind>(["scrape", "crawl", "batchScrape"])(
    "%s charges a PDF by its pages",
    async kind => {
      const { body } = await send(kind, ["markdown", "summary"], pdfUrl);
      expect(body.document.warning).toContain("no LLM provider is configured");
      expect(body.creditsUsed).toBe(3);
    },
  );

  it.each<Kind>(["crawl", "batchScrape"])(
    "%s returns the page with a warning for summary alone",
    async kind => {
      const { body } = await send(kind, ["summary"]);
      expect(body.document).toMatchObject({
        metadata: { statusCode: 200 },
        warning: expect.stringContaining("no LLM provider is configured"),
      });
    },
  );

  it.each<[Kind, Array<unknown>]>([
    ["scrape", ["summary"]],
    ["scrape", [query]],
    ["scrape", [question]],
    ["scrape", ["summary", query]],
    ["scrape", ["markdown", "summary", "json"]],
    ["parse", ["summary"]],
    ["parse", [query]],
    ["parse", ["markdown", "json"]],
  ])("%s refuses %j before the page is read", async (kind, formats) => {
    const { status, body } = await send(kind, formats);
    expect(status).toBe(400);
    expect(body).toMatchObject({ success: false, code: "LLM_NOT_CONFIGURED" });
    expect(scrapePage).not.toHaveBeenCalled();
  });
});
