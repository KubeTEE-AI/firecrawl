import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Document } from "../../controllers/v2/types";

const mocks = vi.hoisted(() => ({
  processJobInternal: vi.fn(),
  log: vi.fn(),
  dropped: vi.fn(),
}));

vi.mock("../../config", async importOriginal => {
  const { config } = await importOriginal<{ config: object }>();
  return {
    config: { ...config, NUQ_WORKER_PORT: 0, NUQ_RABBITMQ_URL: undefined },
  };
});

vi.mock("../../otel", () => ({
  shutdownTracing: vi.fn(async () => {}),
  shutdownLogs: vi.fn(async () => {}),
}));

vi.mock("../../lib/logger", () => {
  const logger = (log: typeof mocks.log) => ({
    error: log,
    warn: log,
    info: log,
    debug: log,
    // The logger writes no line that carries zeroDataRetention.
    child: (meta: { zeroDataRetention?: boolean }) =>
      logger(meta.zeroDataRetention ? mocks.dropped : log),
  });
  return { logger: logger(mocks.log) };
});

vi.mock("../../lib/node-runtime-metrics", () => ({
  startNodeRuntimeMetrics: vi.fn(),
}));

vi.mock("./scrape-worker", () => ({
  processJobInternal: mocks.processJobInternal,
}));

vi.mock("../../scraper/WebScraper/utils/engine-forcing", () => ({
  initializeEngineForcing: vi.fn(),
}));

import {
  applyScrapeOptionsDefaults,
  scrapeOptions,
} from "../../controllers/v2/types";
import { defaultModules } from "../../service/defaults";
import { testService, withService } from "../../service/testing";
import { runNuqWorker } from "./nuq-worker-runner";
import type { WorkerQueue } from "./nuq-worker-runner";

const NOT_STORED = "The result of this job could not be stored.";

/** An error with the fields that the PostgreSQL client gives. */
class DatabaseError extends Error {
  readonly where: string;

  constructor(
    readonly code: string,
    value: string,
  ) {
    super(`unsupported Unicode escape sequence in ${value}`);
    this.where = `JSON data, line 1: ${value}`;
  }
}

/** Refuses what PostgreSQL refuses in a jsonb column. */
function storeAsJsonb(value: unknown): void {
  const text = JSON.stringify(value) ?? "null";
  if (/(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][\da-f]{2})/.test(text)) {
    throw new DatabaseError("22P05", text);
  }
}

const jobFinish = vi.fn<WorkerQueue["jobFinish"]>();
const jobFail = vi.fn<WorkerQueue["jobFail"]>();

const page = (fields: Partial<Document>): Document => ({
  metadata: { statusCode: 200, proxyUsed: "basic" },
  ...fields,
});

/** Runs the worker for `count` jobs, then stops it as a signal would. */
async function runJobs(count = 1): Promise<void> {
  const on = vi.spyOn(process, "on").mockReturnValue(process);
  const exit = vi.fn<typeof process.exit>();
  vi.spyOn(process, "exit").mockImplementation(exit);
  let taken = 0;
  const queue: WorkerQueue = {
    async getJobToProcess() {
      if (taken === count) {
        const signal = on.mock.calls.find(([event]) => event === "SIGTERM");
        signal?.[1]("SIGTERM");
        return null;
      }
      taken += 1;
      return {
        id: `job-${taken}`,
        lock: `lock-${taken}`,
        status: "active",
        createdAt: new Date(),
        priority: 0,
        data: {
          mode: "single_urls",
          url: "https://example.com/page",
          team_id: "team-1",
          origin: "api",
          apiKeyId: null,
          zeroDataRetention: true,
          scrapeOptions: applyScrapeOptionsDefaults(scrapeOptions.parse({})),
        },
      };
    },
    renewLock: async () => true,
    jobFinish,
    jobFail,
  };
  const service = testService(defaultModules(), {
    core: { name: "core" },
    logger: { error: vi.fn() },
  });
  await withService(service, async () => {
    await runNuqWorker({
      serviceName: "nuq-test",
      queue,
      healthCheck: async () => true,
    });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });
}

describe("results of the NuQ worker", () => {
  beforeEach(() => {
    jobFinish.mockImplementation(async (_id, _lock, value) => {
      storeAsJsonb(value);
      return true;
    });
    jobFail.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const mock of Object.values(mocks)) {
      mock.mockReset();
    }
    jobFinish.mockReset();
    jobFail.mockReset();
  });

  it("stores a PDF whose title holds a null character", async () => {
    const document = page({ markdown: "Hello page" });
    document.metadata.title = "Annual\u0000 report";
    mocks.processJobInternal.mockResolvedValue(document);

    await runJobs();

    expect(jobFinish).toHaveBeenCalledExactlyOnceWith(
      "job-1",
      "lock-1",
      {
        markdown: "Hello page",
        metadata: { ...document.metadata, title: "Annual report" },
      },
      expect.anything(),
    );
    expect(jobFail).not.toHaveBeenCalled();
  });

  it("stores a page whose text ends in the middle of an emoji", async () => {
    mocks.processJobInternal.mockResolvedValue(
      page({
        rawHtml: `<p>party ${"🎉".slice(0, 1)}</p>`,
        markdown: "party 🎉",
      }),
    );

    await runJobs();

    expect(jobFinish.mock.calls.map(call => call[2])).toEqual([
      page({ rawHtml: "<p>party \uFFFD</p>", markdown: "party 🎉" }),
    ]);
    expect(jobFail).not.toHaveBeenCalled();
  });

  it(
    "stores a page with metadata of the name toJSON",
    { timeout: 10_000 },
    async () => {
      const document = page({ markdown: "Hello page" });
      document.metadata.description = "a".repeat(200_000);
      Object.assign(document.metadata, {
        toJSON: "v",
        jsonLd: [{ toJSON: "v" }],
      });
      mocks.processJobInternal.mockResolvedValue(document);

      await runJobs();

      expect(jobFinish.mock.calls.map(call => call[2])).toEqual([document]);
      expect(jobFail).not.toHaveBeenCalled();
    },
  );

  it("marks a page of 5,000 levels failed, and goes on", async () => {
    const deep = page({ markdown: "page-marker" });
    deep.json = JSON.parse(`${"[".repeat(5000)}${"]".repeat(5000)}`);
    mocks.processJobInternal.mockResolvedValueOnce(deep);
    mocks.processJobInternal.mockResolvedValue(page({ markdown: "Next" }));

    await runJobs(2);

    expect(jobFail).toHaveBeenCalledExactlyOnceWith(
      "job-1",
      "lock-1",
      NOT_STORED,
      expect.anything(),
    );
    expect(jobFinish.mock.calls.map(call => call[2])).toEqual([
      page({ markdown: "Next" }),
    ]);
    expect(inspect(mocks.log.mock.calls, { depth: null })).not.toContain(
      "page-marker",
    );
  });

  it("stores no result for a job that has none", async () => {
    mocks.processJobInternal.mockResolvedValue(null);
    await runJobs();
    expect(jobFinish.mock.calls.map(call => call[2])).toEqual([null]);
  });

  it("marks the job failed when its result cannot be stored, and goes on", async () => {
    mocks.processJobInternal.mockResolvedValue(
      page({ markdown: "page-marker" }),
    );
    jobFinish.mockRejectedValueOnce(new DatabaseError("54000", "page-marker"));

    await runJobs(2);

    expect(jobFail).toHaveBeenCalledExactlyOnceWith(
      "job-1",
      "lock-1",
      NOT_STORED,
      expect.anything(),
    );
    expect(jobFinish).toHaveBeenLastCalledWith(
      "job-2",
      "lock-2",
      page({ markdown: "page-marker" }),
      expect.anything(),
    );
    expect(mocks.log).toHaveBeenCalledWith("Could not store the job result", {
      module: "nuq-test",
      code: "54000",
    });
    expect(inspect(mocks.log.mock.calls, { depth: null })).not.toContain(
      "page-marker",
    );
  });

  it("marks the job failed when its failure reason cannot be stored", async () => {
    mocks.processJobInternal.mockRejectedValue(new Error("reason-marker"));
    jobFail.mockRejectedValueOnce(new DatabaseError("22021", "reason-marker"));

    await runJobs();

    expect(jobFail.mock.calls.map(call => call[2])).toEqual([
      "reason-marker",
      NOT_STORED,
    ]);
    expect(mocks.log).toHaveBeenCalledWith("Could not store the job result", {
      module: "nuq-test",
      code: "22021",
    });
    expect(inspect(mocks.log.mock.calls, { depth: null })).not.toContain(
      "reason-marker",
    );
  });

  it("goes on when the job cannot be marked failed either", async () => {
    mocks.processJobInternal.mockResolvedValue(
      page({ markdown: "page-marker" }),
    );
    jobFinish.mockRejectedValueOnce(new DatabaseError("08006", "page-marker"));
    jobFail.mockRejectedValueOnce(new DatabaseError("08006", "page-marker"));

    await runJobs(2);

    expect(jobFinish).toHaveBeenCalledTimes(2);
    expect(mocks.log).toHaveBeenCalledWith("Could not mark the job as failed", {
      module: "nuq-test",
      code: "08006",
    });
    expect(inspect(mocks.log.mock.calls, { depth: null })).not.toContain(
      "page-marker",
    );
  });

  it("removes a null character from a failure reason", async () => {
    mocks.processJobInternal.mockRejectedValue(new Error("Bad\u0000 address"));
    await runJobs();
    expect(jobFail.mock.calls.map(call => call[2])).toEqual(["Bad address"]);
  });
});
