import { createLogger } from "winston";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchProvider, SearchQuery } from "../service/search-providers";
import {
  credentialAtPath,
  searchAttestedProvider,
  validateAttestedProviderConfig,
} from "./attested-providers";

const logger = createLogger({ silent: true });
const realFetch = globalThis.fetch;
const query = (overrides: Partial<SearchQuery> = {}): SearchQuery => ({
  query: "unchanged question?",
  numResults: 5,
  logger,
  ...overrides,
});
const realResult = (url: string, description = "Result") => ({
  url,
  title: url,
  description,
  position: 1,
});
const headersOf = (init: RequestInit | undefined) => new Headers(init?.headers);
const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe("attested provider configuration", () => {
  it("requires the measured CDH directory and unique provider names", () => {
    expect(() => validateAttestedProviderConfig([], "")).not.toThrow();
    expect(() =>
      validateAttestedProviderConfig(["tavily"], "/secrets/providers"),
    ).not.toThrow();
    expect(() => validateAttestedProviderConfig(["tavily"], "")).toThrow(/CDH/);
    expect(() => validateAttestedProviderConfig(["tavily"], "/tmp")).toThrow(
      /CDH/,
    );
    expect(() =>
      validateAttestedProviderConfig(
        ["tavily", "tavily"],
        "/secrets/providers",
      ),
    ).toThrow(/unique/);
  });

  it("loads only non-empty credentials from attested in-guest files", () => {
    expect(
      credentialAtPath(["tavily", "brave"], "/secrets/providers", path =>
        path.endsWith("TAVILY_API_KEY")
          ? "tavily-unit-secret\n"
          : "brave-unit-secret\n",
      ),
    ).toEqual({
      tavily: "tavily-unit-secret",
      brave: "brave-unit-secret",
    });
    expect(() => credentialAtPath(["tavily"], "/tmp", () => "never")).toThrow(
      /attested/i,
    );
    expect(() =>
      credentialAtPath(["exa"], "/secrets/providers", () => ""),
    ).toThrow(/EXA_API_KEY/);
  });
});

describe("attested provider request and response contracts", () => {
  it("maps Tavily without inventing unsupported request fields", async () => {
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return jsonResponse({
        results: [
          {
            title: "Tavily",
            url: "https://example.com/t",
            content: "Result T",
          },
        ],
      });
    }) as typeof fetch;

    const result = await searchAttestedProvider(
      "tavily",
      query({
        includeDomains: ["example.com"],
        excludeDomains: ["blocked.example"],
        country: "us",
      }),
      { credential: "test-secret" },
    );

    expect(requestUrl).toBe("https://api.tavily.com/search");
    expect(JSON.parse(String(requestInit?.body))).toEqual({
      query: "unchanged question?",
      search_depth: "fast",
      topic: "general",
      max_results: 5,
      include_domains: ["example.com"],
      exclude_domains: ["blocked.example"],
      include_answer: false,
      include_raw_content: false,
    });
    expect(headersOf(requestInit).get("Authorization")).toBe(
      "Bearer test-secret",
    );
    expect(result).toEqual({
      web: [
        { ...realResult("https://example.com/t", "Result T"), title: "Tavily" },
      ],
    });
  });

  it("maps Brave's official headers, query parameters, and response", async () => {
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return jsonResponse({
        web: {
          results: [
            {
              title: "Brave",
              url: "https://example.com/b",
              description: "Result B",
            },
          ],
        },
      });
    }) as typeof fetch;

    const result = await searchAttestedProvider(
      "brave",
      query({ country: "gb", lang: "en", safe: true }),
      {
        credential: "test-secret",
      },
    );

    const url = new URL(requestUrl);
    expect(url.origin + url.pathname).toBe(
      "https://api.search.brave.com/res/v1/web/search",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: "unchanged question?",
      count: "5",
      country: "GB",
      search_lang: "en",
      safesearch: "strict",
    });
    expect(headersOf(requestInit).get("X-Subscription-Token")).toBe(
      "test-secret",
    );
    expect(result).toEqual({
      web: [
        { ...realResult("https://example.com/b", "Result B"), title: "Brave" },
      ],
    });
  });

  it.each([
    { name: "tavily", expectedLimit: 20 },
    { name: "brave", expectedLimit: 20 },
    { name: "exa", expectedLimit: 25 },
    { name: "serper", expectedLimit: 25 },
  ] as const)(
    "clamps a >20 request for $name only when its API documents that limit",
    async ({ name, expectedLimit }) => {
      let requestUrl = "";
      let requestInit: RequestInit | undefined;
      const responses = {
        tavily: {
          results: [{ url: "https://example.com/tavily", content: "Tavily" }],
        },
        brave: {
          web: {
            results: [
              { url: "https://example.com/brave", description: "Brave" },
            ],
          },
        },
        exa: {
          results: [{ url: "https://example.com/exa", text: "Exa" }],
        },
        serper: {
          organic: [{ link: "https://example.com/serper", snippet: "Serper" }],
        },
      };
      globalThis.fetch = vi.fn(async (input, init) => {
        requestUrl = String(input);
        requestInit = init;
        return jsonResponse(responses[name]);
      }) as typeof fetch;

      const result = await searchAttestedProvider(
        name,
        query({ numResults: 25 }),
        { credential: "test-secret" },
      );

      expect(result).not.toBeNull();
      if (name === "brave") {
        const parameters = new URL(requestUrl).searchParams;
        expect(parameters.get("count")).toBe(String(expectedLimit));
        expect(parameters.get("country")).toBe("US");
      } else {
        const body = JSON.parse(String(requestInit?.body));
        const field =
          name === "tavily"
            ? "max_results"
            : name === "exa"
              ? "numResults"
              : "num";
        expect(body[field]).toBe(expectedLimit);
      }
    },
  );

  it("opts into Exa highlights, maps bounded descriptions, and keeps text/summary fallbacks", async () => {
    let requestInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (_input, init) => {
      requestInit = init;
      return jsonResponse({
        results: [
          {
            title: "Exa",
            url: "https://example.com/highlights",
            highlights: ["Actual highlight", "Second highlight"],
            summary: "Do not replace highlights with this summary",
          },
          {
            title: "Text",
            url: "https://example.com/text",
            text: "Text fallback",
            summary: "Summary is secondary",
          },
          {
            title: "Summary",
            url: "https://example.com/summary",
            summary: "Summary fallback",
          },
          {
            title: "Long",
            url: "https://example.com/long",
            highlights: ["x".repeat(5000)],
          },
        ],
      });
    }) as typeof fetch;

    const result = await searchAttestedProvider(
      "exa",
      query({
        includeDomains: ["example.com"],
        excludeDomains: ["blocked.example"],
      }),
      { credential: "test-secret" },
    );

    expect(JSON.parse(String(requestInit?.body))).toEqual({
      query: "unchanged question?",
      numResults: 5,
      type: "fast",
      includeDomains: ["example.com"],
      excludeDomains: ["blocked.example"],
      contents: { highlights: true },
    });
    expect(headersOf(requestInit).get("x-api-key")).toBe("test-secret");
    expect(result).toEqual({
      web: [
        {
          ...realResult(
            "https://example.com/highlights",
            "Actual highlight\n\nSecond highlight",
          ),
          title: "Exa",
        },
        {
          ...realResult("https://example.com/text", "Text fallback"),
          title: "Text",
          position: 2,
        },
        {
          ...realResult("https://example.com/summary", "Summary fallback"),
          title: "Summary",
          position: 3,
        },
        {
          ...realResult("https://example.com/long", "x".repeat(4000)),
          title: "Long",
          position: 4,
        },
      ],
    });
  });

  it("maps Serper and filters results by domain", async () => {
    let requestInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (_input, init) => {
      requestInit = init;
      return jsonResponse({
        organic: [
          {
            title: "Keep",
            link: "https://docs.example.com/keep",
            snippet: "Keep text",
          },
          {
            title: "Drop",
            link: "https://other.net/drop",
            snippet: "Drop text",
          },
        ],
      });
    }) as typeof fetch;

    const result = await searchAttestedProvider(
      "serper",
      query({
        numResults: 2,
        country: "de",
        lang: "de",
        includeDomains: ["example.com"],
      }),
      { credential: "test-secret" },
    );

    expect(JSON.parse(String(requestInit?.body))).toEqual({
      q: "unchanged question?",
      num: 2,
      gl: "de",
      hl: "de",
    });
    expect(headersOf(requestInit).get("X-API-KEY")).toBe("test-secret");
    expect(result).toEqual({
      web: [
        {
          ...realResult("https://docs.example.com/keep", "Keep text"),
          title: "Keep",
        },
      ],
    });
  });

  it("returns null for empty, failed, or malformed responses without leaking credentials", async () => {
    const warning = vi.spyOn(logger, "warn");
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ error: "provider secret echo" }, 429),
    ) as typeof fetch;

    await expect(
      searchAttestedProvider("tavily", query(), { credential: "test-secret" }),
    ).resolves.toBeNull();
    expect(String(warning.mock.calls)).not.toContain("test-secret");

    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ invalid: true }),
    ) as typeof fetch;
    await expect(
      searchAttestedProvider("tavily", query(), { credential: "test-secret" }),
    ).resolves.toBeNull();

    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ results: [] }),
    ) as typeof fetch;
    await expect(
      searchAttestedProvider("tavily", query(), { credential: "test-secret" }),
    ).resolves.toBeNull();
  });

  it("does not use web-only providers for other sources, legacy search, ZDR, or anonymous search", async () => {
    globalThis.fetch = vi.fn() as typeof fetch;
    const parameters = [
      query({ type: "news" }),
      query({ type: ["web", "news"] }),
      query({ legacy: true }),
      query({ enterprise: ["zdr"] }),
      query({ enterprise: ["anon"] }),
    ];

    for (const parametersForCase of parameters) {
      await expect(
        searchAttestedProvider("tavily", parametersForCase, {
          credential: "test-secret",
        }),
      ).resolves.toBeNull();
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe("attested provider failover health", () => {
  it("opens a circuit after repeated failures and recovers on a half-open probe", async () => {
    let now = 10;
    const state: Parameters<typeof searchAttestedProvider>[2]["state"] = {};
    globalThis.fetch = vi.fn(async () => jsonResponse({}, 429)) as typeof fetch;

    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(
        searchAttestedProvider("tavily", query(), {
          credential: "test-secret",
          state,
          now: () => now,
        }),
      ).resolves.toBeNull();
      now = state.tavily?.retryAt ?? now;
    }
    expect(globalThis.fetch).toHaveBeenCalledTimes(5);
    const retryAt = state.tavily?.retryAt ?? 0;
    now = 10;

    await expect(
      searchAttestedProvider("tavily", query(), {
        credential: "test-secret",
        state,
        now: () => now,
      }),
    ).resolves.toBeNull();
    expect(globalThis.fetch).toHaveBeenCalledTimes(5);

    now = retryAt;
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        results: [
          {
            title: "Recovered",
            url: "https://example.com/recovered",
            content: "Healthy",
          },
        ],
      }),
    ) as typeof fetch;
    await expect(
      searchAttestedProvider("tavily", query(), {
        credential: "test-secret",
        state,
        now: () => now,
      }),
    ).resolves.toEqual({
      web: [
        {
          ...realResult("https://example.com/recovered", "Healthy"),
          title: "Recovered",
        },
      ],
    });
    expect(state.tavily).toMatchObject({ failures: 0, retryAt: 0 });
  });
});

const providerNames: Array<SearchProvider["name"]> = [
  "tavily",
  "brave",
  "exa",
  "serper",
];
describe("provider names", () => {
  it("keeps all supported adapters distinct", () => {
    expect(new Set(providerNames).size).toBe(4);
  });
});
