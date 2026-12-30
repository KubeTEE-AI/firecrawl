import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));

vi.mock("undici", async importOriginal => ({
  ...(await importOriginal<object>()),
  fetch: mocks.fetch,
}));

import { config } from "../../config";
import { logger } from "../../lib/logger";
import { ddgSearch } from "./ddgsearch";

const levels = ["error", "warn", "info", "debug"] as const;
const emptyPage = "<html><body></body></html>";
const antiBotPage = '<html><div class="anomaly-modal__modal"></div></html>';

describe("log lines of ddgSearch", () => {
  const selfHosted = config.TEST_SUITE_SELF_HOSTED;
  let calls: Array<Array<unknown>>;

  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    for (const level of levels) {
      vi.spyOn(logger, level).mockImplementation((...args: Array<unknown>) => {
        calls.push(args);
        return logger;
      });
    }
  });

  afterEach(() => {
    config.TEST_SUITE_SELF_HOSTED = selfHosted;
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.fetch.mockReset();
  });

  /** Runs one search to its end and returns the messages that it logged. */
  async function search(): Promise<Array<unknown>> {
    const settled = ddgSearch("query-marker").then(
      () => undefined,
      () => undefined,
    );
    await vi.runAllTimersAsync();
    await settled;
    expect(inspect(calls, { depth: null })).not.toContain("query-marker");
    return calls.map(([message]) => message);
  }

  it("no results", async () => {
    mocks.fetch.mockImplementation(async () => new Response(emptyPage));
    await expect(search()).resolves.toEqual(["DuckDuckGo: No results found"]);
  });

  it("anti-bot page", async () => {
    config.TEST_SUITE_SELF_HOSTED = undefined;
    mocks.fetch.mockImplementation(async () => new Response(antiBotPage));
    const messages = await search();
    expect(new Set(messages)).toEqual(
      new Set([
        "DuckDuckGo: Encountered anti-bot measures, retrying...",
        "DuckDuckGo: Blocked by anti-bot measures",
      ]),
    );
    expect(calls[0]?.[1]).toEqual({ attempt: 1 });
  });

  it("anti-bot page in the test suite", async () => {
    config.TEST_SUITE_SELF_HOSTED = true;
    mocks.fetch.mockImplementation(async () => new Response(antiBotPage));
    expect((await search()).at(-1)).toBe(
      "DuckDuckGo: Blocked by anti-bot measures, returning dummy page for test suite...",
    );
  });

  it("failed request", async () => {
    mocks.fetch.mockRejectedValue(new Error("fetch failed"));
    await expect(search()).resolves.toEqual(["DuckDuckGo search error"]);
    expect(calls[0]?.[1]).toEqual({ error: "fetch failed" });
  });
});
