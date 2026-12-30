import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "../lib/json-types";
import { buildV2RequestSchemas } from "../controllers/v2/types";
import { authenticate, openRequest } from "./http";
import { testService, withService } from "./testing";

const url = "https://example.com/page";
const accept = vi.fn((_req: express.Request, res: express.Response) => {
  res.json({ success: true });
});

const app = express();
app.use(express.json());
app.post("/crawl", authenticate("crawl"), openRequest("crawl"), accept);
app.post(
  "/batch",
  authenticate("batchScrape"),
  openRequest("batchScrape"),
  accept,
);

const service = testService(
  {},
  {
    core: { name: "core" },
    logger: { error: vi.fn() },
    buildRequestSchemas: buildV2RequestSchemas,
  },
);
const send = (path: string, body: JsonObject) =>
  withService(service, () => request(app).post(path).send(body));

describe("crawl and batch scrape requests that the queue cannot store", () => {
  it.each<[string, string, JsonObject]>([
    ["address of a crawl", "/crawl", { url: `${url}\u0000` }],
    [
      "header value of a crawl",
      "/crawl",
      { url, scrapeOptions: { headers: { "x-name": "a\u0000b" } } },
    ],
    [
      "webhook of a crawl",
      "/crawl",
      { url, webhook: { url, metadata: { name: "a\u0000b" } } },
    ],
    ["address of a batch", "/batch", { urls: [url, `${url}\u0000`] }],
    [
      "header name of a batch",
      "/batch",
      { urls: [url], headers: { "x-\u0000name": "a" } },
    ],
    ["tag of a batch", "/batch", { urls: [url], includeTags: ["a\u0000b"] }],
    ["half of an emoji", "/batch", { urls: [url], includeTags: ["\uD83C"] }],
  ])("are refused: %s", async (_name, path, body) => {
    accept.mockClear();
    const response = await send(path, body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      code: "BAD_REQUEST",
      error: "The request holds a null character or an incomplete character.",
    });
    expect(accept).not.toHaveBeenCalled();
  });

  it.each<[string, JsonObject]>([
    [
      "/crawl",
      { url, scrapeOptions: { includeTags: ["🎉", String.raw`\u0000`] } },
    ],
    ["/batch", { urls: [url], headers: { "x-name": String.raw`🎉 \u0000` } }],
  ])("do not include ordinary text on %s", async (path, body) => {
    expect((await send(path, body)).status).toBe(200);
  });
});
