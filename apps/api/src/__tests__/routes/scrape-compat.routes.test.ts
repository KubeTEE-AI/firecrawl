import express from "express";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { ZodError } from "zod";

// Real v2 router, schemas and openRequest; auth is stubbed and the scrape,
// crawl and search controllers echo the body openRequest admitted, so a 200
// shows exactly what reached the controller.
vi.mock("../../routes/shared", async importOriginal => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    authMiddleware:
      () => (req: Request, _res: Response, next: NextFunction) => {
        const auth = { team_id: "team-1" };
        Object.assign(req, {
          auth,
          acuc: { flags: {} },
          caller: { teamId: "team-1", kind: "api-key", auth },
        });
        next();
      },
  };
});

function echoBody(req: Request, res: Response) {
  res.status(200).json({ body: req.body });
}

vi.mock("../../controllers/v2/scrape", () => ({ scrapeController: echoBody }));
vi.mock("../../controllers/v2/crawl", () => ({ crawlController: echoBody }));
vi.mock("../../controllers/v2/search", () => ({ searchController: echoBody }));

import { v2Router } from "../../routes/v2";
import { coreParts, createService } from "../../service";
import { replaceService } from "../../service/service";

const app = express();
app.use(express.json());
app.use("/v2", v2Router);
// The production handler (src/index.ts) answers a ZodError with a 400 that
// carries the issues; mirror its shape for the assertions below.
app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof ZodError) {
    res.status(400).json({ success: false, details: err.issues });
    return;
  }
  next(err);
});

beforeEach(() => {
  replaceService(createService({}, coreParts()));
});

afterEach(() => {
  replaceService(undefined);
});

const url = "https://example.com";

describe("SaaS-only scrape options on v2 routes", () => {
  it("scrape accepts maxAge: 0 and the controller never sees it", async () => {
    const res = await request(app)
      .post("/v2/scrape")
      .send({ url, formats: ["markdown"], maxAge: 0, storeInCache: false });

    expect(res.status).toBe(200);
    expect(res.body.body.url).toBe(url);
    expect(res.body.body).not.toHaveProperty("maxAge");
    expect(res.body.body).not.toHaveProperty("storeInCache");
  });

  it("scrape still rejects redactPII with the unrecognized-key error", async () => {
    const res = await request(app)
      .post("/v2/scrape")
      .send({ url, maxAge: 0, redactPII: true });

    expect(res.status).toBe(400);
    expect(res.body.details).toContainEqual(
      expect.objectContaining({
        code: "unrecognized_keys",
        keys: expect.arrayContaining(["redactPII"]),
      }),
    );
  });

  it("scrape still rejects lockdown", async () => {
    const res = await request(app)
      .post("/v2/scrape")
      .send({ url, lockdown: true });

    expect(res.status).toBe(400);
  });

  it("crawl accepts maxAge inside scrapeOptions", async () => {
    const res = await request(app)
      .post("/v2/crawl")
      .send({ url, limit: 2, scrapeOptions: { maxAge: 0 } });

    expect(res.status).toBe(200);
    expect(res.body.body.scrapeOptions).not.toHaveProperty("maxAge");
  });

  it("search accepts maxAge inside scrapeOptions", async () => {
    const res = await request(app)
      .post("/v2/search")
      .send({ query: "KubeTEE", limit: 2, scrapeOptions: { maxAge: 0 } });

    expect(res.status).toBe(200);
    expect(res.body.body.scrapeOptions).not.toHaveProperty("maxAge");
  });
});
