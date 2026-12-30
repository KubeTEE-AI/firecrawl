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
app.use(express.json({ limit: "10mb" }));
app.post("/scrape", authenticate("scrape"), openRequest("scrape"), accept);
app.post("/crawl", authenticate("crawl"), openRequest("crawl"), accept);
app.post(
  "/batch",
  authenticate("batchScrape"),
  openRequest("batchScrape"),
  accept,
);

/** A JSON schema of `levels` levels, as text. */
const deepSchema = (levels: number) =>
  '{"type":"object","properties":{"a":'.repeat(levels / 2) +
  '{"type":"string"}' +
  "}}".repeat(levels / 2);

const service = testService(
  {},
  {
    core: { name: "core" },
    logger: { error: vi.fn() },
    buildRequestSchemas: buildV2RequestSchemas,
  },
);
const send = (path: string, body: JsonObject | string) =>
  withService(service, () => request(app).post(path).type("json").send(body));
const refusal = {
  success: false,
  code: "BAD_REQUEST",
  error:
    "The request holds a null character or an incomplete character, or it has too many levels.",
};

describe("requests that the queue cannot store", () => {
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
    expect(response.body).toEqual(refusal);
    expect(accept).not.toHaveBeenCalled();
  });

  it.each<[string, Array<number>, (options: string) => string]>([
    [
      "/crawl",
      [600, 1500, 2500, 5000, 50_000],
      options => `{"url":"${url}","scrapeOptions":{${options}}}`,
    ],
    [
      "/batch",
      [600, 1500, 2500, 5000, 50_000],
      options => `{"urls":["${url}"],${options}}`,
    ],
    ["/scrape", [5000, 50_000], options => `{"url":"${url}",${options}}`],
  ])(
    "are refused on %s: a schema with %j levels",
    async (path, sizes, toBody) => {
      for (const levels of sizes) {
        accept.mockClear();
        const response = await send(
          path,
          toBody(`"formats":[{"type":"json","schema":${deepSchema(levels)}}]`),
        );
        expect(response.status).toBe(400);
        expect(response.body).toEqual(refusal);
        expect(accept).not.toHaveBeenCalled();
      }
    },
  );

  it.each<[string, JsonObject]>([
    [
      "/crawl",
      { url, scrapeOptions: { includeTags: ["🎉", String.raw`\u0000`] } },
    ],
    ["/batch", { urls: [url], headers: { "x-name": String.raw`🎉 \u0000` } }],
  ])("do not include ordinary text on %s", async (path, body) => {
    expect((await send(path, body)).status).toBe(200);
  });

  it.each(["toJSON", "constructor", "hasOwnProperty"])(
    "do not include a field with the name %s",
    { timeout: 5000 },
    async name => {
      const headers = { [name]: "v", "x-text": "a".repeat(50_000) };
      const webhook = { url, metadata: { [name]: "v" }, headers };
      for (const [path, body] of [
        ["/crawl", { url, scrapeOptions: { headers }, webhook }],
        ["/batch", { urls: [url], headers, webhook }],
      ] as const) {
        accept.mockClear();
        expect((await send(path, body)).status).toBe(200);
        expect(accept.mock.lastCall?.[0].body).toMatchObject(body);
      }
    },
  );
});
