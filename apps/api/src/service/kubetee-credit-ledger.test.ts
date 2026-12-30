import { beforeEach, describe, expect, it, vi } from "vitest";

const redis = vi.hoisted(() => {
  const hashes = new Map<string, Map<string, string>>();
  const lifetimes = new Map<string, number>();
  return {
    hashes,
    lifetimes,
    // The commands of a transaction run on exec, as in Redis.
    client: {
      multi() {
        const queued: Array<() => void> = [];
        const transaction = {
          hset(key: string, field: string, value: string) {
            queued.push(() => {
              const hash = hashes.get(key) ?? new Map<string, string>();
              hashes.set(key, hash.set(field, value));
            });
            return transaction;
          },
          expire(key: string, seconds: number) {
            queued.push(() => {
              if (hashes.has(key)) {
                lifetimes.set(key, seconds);
              }
            });
            return transaction;
          },
          async exec() {
            for (const run of queued) {
              run();
            }
          },
        };
        return transaction;
      },
      async hvals(key: string) {
        return [...(hashes.get(key)?.values() ?? [])];
      },
    },
  };
});

vi.mock("../lib/crawl-state-store", () => ({
  crawlStateStore: async () => redis.client,
}));

import { queueJobStore } from "./defaults";
import { kubeteeUsageJobStore } from "./kubetee-metering";

const DAY_SECONDS = 24 * 60 * 60;

describe("credit ledger in Redis", () => {
  const store = kubeteeUsageJobStore(queueJobStore());

  beforeEach(() => {
    redis.hashes.clear();
    redis.lifetimes.clear();
  });

  const record = (requestId: string, id: string, creditsBilled: number) =>
    store.record(
      {
        id,
        kind: "scrape",
        ctx: { teamId: "team-1", zeroDataRetention: true },
        requestId,
        creditsBilled,
      },
      {
        state: "completed",
        document: { metadata: { statusCode: 200, proxyUsed: "basic" } },
      },
    );

  it("keeps one hash per request with one field per job", async () => {
    await record("crawl-1", "job-1", 1);
    await record("crawl-1", "job-2", 5);
    await record("crawl-2", "job-3", 3);
    // A job that is recorded again replaces its own value.
    await record("crawl-1", "job-1", 2);

    await expect(store.usage("crawl-1")).resolves.toBe(7);
    await expect(store.usage("crawl-2")).resolves.toBe(3);
    await expect(store.usage("crawl-3")).resolves.toBe(0);
    expect(redis.hashes).toEqual(
      new Map([
        [
          "kubetee:credits:crawl-1",
          new Map([
            ["job-1", "2"],
            ["job-2", "5"],
          ]),
        ],
        ["kubetee:credits:crawl-2", new Map([["job-3", "3"]])],
      ]),
    );
  });

  it("keeps every hash for days, longer than a crawl's results", async () => {
    await record("crawl-1", "job-1", 1);
    await record("crawl-2", "job-2", 1);

    expect([...redis.lifetimes.keys()]).toEqual([...redis.hashes.keys()]);
    for (const seconds of redis.lifetimes.values()) {
      expect(seconds).toBeGreaterThanOrEqual(2 * DAY_SECONDS);
      expect(seconds).toBeLessThanOrEqual(30 * DAY_SECONDS);
    }
  });
});
