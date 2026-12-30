import { inspect } from "node:util";
import axios, { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../config";
import { logger } from "../../lib/logger";
import { searxng_search } from "./searxng";

const request = {
  url: "http://searxng.test/search",
  params: { q: "query-marker" },
  headers: new AxiosHeaders(),
};

describe("log line of searxng_search", () => {
  const endpoint = config.SEARXNG_ENDPOINT;
  const log = vi.fn();

  beforeEach(() => {
    config.SEARXNG_ENDPOINT = "http://searxng.test";
    for (const level of ["error", "warn", "info", "debug"] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: Array<unknown>) => {
        log(...args);
        return logger;
      });
    }
  });

  afterEach(() => {
    config.SEARXNG_ENDPOINT = endpoint;
    vi.restoreAllMocks();
    log.mockReset();
  });

  it.each([
    [
      "an error status",
      new AxiosError(
        "Request failed with status code 500",
        "ERR_BAD_RESPONSE",
        request,
        null,
        {
          status: 500,
          statusText: "",
          headers: {},
          config: request,
          data: "query-marker",
        },
      ),
      { status: 500, code: "ERR_BAD_RESPONSE" },
    ],
    [
      "a reset connection",
      new AxiosError("read ECONNRESET", "ECONNRESET", request),
      { status: undefined, code: "ECONNRESET" },
    ],
    [
      "another error",
      new TypeError("Invalid value: query-marker"),
      { status: undefined, code: undefined },
    ],
  ])(
    "has only the status and the code after %s",
    async (_name, error, meta) => {
      vi.spyOn(axios, "get").mockRejectedValue(error);

      await expect(
        searxng_search("query-marker", { num_results: 5 }),
      ).resolves.toEqual({});

      expect(log).toHaveBeenCalledExactlyOnceWith(
        "There was an error searching for content",
        meta,
      );
      expect(inspect(log.mock.calls, { depth: null })).not.toContain(
        "query-marker",
      );
    },
  );
});
