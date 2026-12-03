import type { SearchV2Response, WebSearchResult } from "../lib/entities";
import type { SearchQuery } from "../service/search-providers";
import { z } from "zod";
import { matchesDomains } from "./operators";

export const attestedProviderNames = [
  "tavily",
  "brave",
  "exa",
  "serper",
] as const;
export type AttestedProviderName = (typeof attestedProviderNames)[number];
export type AttestedProviderCredentials = Partial<
  Record<AttestedProviderName, string>
>;
type ProviderFileReader = (path: string) => string;
type ProviderHealth = Partial<
  Record<
    AttestedProviderName,
    { failures: number; retryAt: number; latencyMs?: number }
  >
>;
export interface AttestedSearchDependencies {
  credential: string;
  state?: ProviderHealth;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const resultRow = z.object({
  title: z.string().optional(),
  url: z.string(),
  content: z.string().optional(),
  description: z.string().optional(),
  text: z.string().optional(),
  summary: z.string().optional(),
  highlights: z.array(z.string()).optional(),
});
const tavilyResponseSchema = z.object({ results: z.array(resultRow) });
const braveResponseSchema = z.object({
  web: z.object({ results: z.array(resultRow) }),
});
const exaResponseSchema = z.object({ results: z.array(resultRow) });
const serperResponseSchema = z.object({
  organic: z.array(
    z.object({
      title: z.string().optional(),
      link: z.string(),
      snippet: z.string().optional(),
    }),
  ),
});
const providerResponseSchema = z.union([
  tavilyResponseSchema,
  braveResponseSchema,
  exaResponseSchema,
  serperResponseSchema,
]);

export function validateAttestedProviderConfig(
  selected: ReadonlyArray<AttestedProviderName>,
  directory: string,
): void {
  if (new Set(selected).size !== selected.length) {
    throw new Error("Attested search provider names must be unique.");
  }
  if (selected.length > 0 && directory !== "/secrets/providers") {
    throw new Error(
      "Attested search provider credentials require the CDH /secrets/providers directory.",
    );
  }
}

export function credentialAtPath(
  selected: ReadonlyArray<AttestedProviderName>,
  directory: string,
  readFile: ProviderFileReader,
): AttestedProviderCredentials {
  validateAttestedProviderConfig(selected, directory);
  return Object.fromEntries(
    selected.map(name => {
      let credential: string;
      try {
        credential = readFile(
          `${directory}/${name.toUpperCase()}_API_KEY`,
        ).trim();
      } catch (error) {
        throw new Error(
          `${name.toUpperCase()}_API_KEY is unavailable in attested in-guest storage.`,
          { cause: error },
        );
      }
      if (credential.length === 0) {
        throw new Error(
          `${name.toUpperCase()}_API_KEY is unavailable in attested in-guest storage.`,
        );
      }
      return [name, credential];
    }),
  );
}

function isWebOnly(query: SearchQuery): boolean {
  if (
    query.legacy ||
    query.enterprise?.some(mode => mode === "zdr" || mode === "anon")
  ) {
    return false;
  }
  const types =
    query.type === undefined
      ? ["web"]
      : Array.isArray(query.type)
        ? query.type
        : [query.type];
  return types.every(type => type === "web");
}

async function providerRequest(
  name: AttestedProviderName,
  query: SearchQuery,
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<z.infer<typeof providerResponseSchema>> {
  const controller = new AbortController();
  const timeout = Math.max(query.timeout ?? 5000, 1);
  const timer = setTimeout(() => controller.abort(), timeout);
  timer.unref();
  const signal = query.abort
    ? AbortSignal.any([controller.signal, query.abort])
    : controller.signal;
  try {
    const response = await fetchImpl(url, { ...init, signal });
    if (!response.ok) {
      throw new Error(`${name} returned HTTP ${response.status}`);
    }
    try {
      return providerResponseSchema.parse(await response.json());
    } catch (error) {
      throw new Error(`${name} returned an invalid response`, { cause: error });
    }
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(
        `${name} request failed: ${error.name === "Error" ? error.message : error.name}`,
        { cause: error },
      );
    }
    throw new Error(`${name} request failed`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

async function executeProviderRequest(
  name: AttestedProviderName,
  query: SearchQuery,
  credential: string,
  fetchImpl: typeof fetch,
): Promise<SearchV2Response> {
  const providerMaxResults = name === "tavily" || name === "brave" ? 20 : 100;
  const limit = Math.min(Math.max(query.numResults, 1), providerMaxResults);
  if (name === "tavily") {
    const body = await providerRequest(
      name,
      query,
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credential}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: query.query,
          search_depth: "fast",
          topic: "general",
          max_results: limit,
          include_domains: query.includeDomains ?? [],
          exclude_domains: query.excludeDomains ?? [],
          include_answer: false,
          include_raw_content: false,
        }),
      },
      fetchImpl,
    );
    const rows = tavilyResponseSchema.parse(body).results;
    return {
      web: rows.map(row => ({
        url: row.url,
        title: row.title ?? row.url,
        description: row.content ?? "",
      })),
    };
  }
  if (name === "brave") {
    const parameters = new URLSearchParams({
      q: query.query,
      count: String(limit),
      country: (query.country ?? "us").toUpperCase(),
      search_lang: query.lang ?? "en",
      safesearch: query.safe ? "strict" : "off",
    });
    const body = await providerRequest(
      name,
      query,
      `https://api.search.brave.com/res/v1/web/search?${parameters}`,
      {
        headers: {
          "X-Subscription-Token": credential,
          Accept: "application/json",
        },
      },
      fetchImpl,
    );
    return {
      web: braveResponseSchema.parse(body).web.results.map(row => ({
        url: row.url,
        title: row.title ?? row.url,
        description: row.description ?? "",
      })),
    };
  }
  if (name === "exa") {
    const body = await providerRequest(
      name,
      query,
      "https://api.exa.ai/search",
      {
        method: "POST",
        headers: {
          "x-api-key": credential,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: query.query,
          numResults: limit,
          type: "fast",
          includeDomains: query.includeDomains,
          excludeDomains: query.excludeDomains,
          contents: { highlights: true },
        }),
      },
      fetchImpl,
    );
    return {
      web: exaResponseSchema.parse(body).results.map(row => {
        const highlights = row.highlights?.join("\n\n").slice(0, 4000);
        return {
          url: row.url,
          title: row.title ?? row.url,
          description: highlights || row.text || row.summary || "",
        };
      }),
    };
  }
  const body = await providerRequest(
    name,
    query,
    "https://google.serper.dev/search",
    {
      method: "POST",
      headers: { "X-API-KEY": credential, "Content-Type": "application/json" },
      body: JSON.stringify({
        q: query.query,
        num: limit,
        gl: query.country ?? "us",
        hl: query.lang ?? "en",
      }),
    },
    fetchImpl,
  );
  return {
    web: serperResponseSchema.parse(body).organic.map(row => ({
      url: row.link,
      title: row.title ?? row.link,
      description: row.snippet ?? "",
    })),
  };
}

export async function searchAttestedProvider(
  name: AttestedProviderName,
  query: SearchQuery,
  dependencies: AttestedSearchDependencies,
): Promise<SearchV2Response | null> {
  if (!isWebOnly(query)) {
    return null;
  }
  if (dependencies.credential.trim().length === 0) {
    throw new Error(`${name} has no attested search credential.`);
  }
  const state = dependencies.state ?? {};
  const now = dependencies.now ?? Date.now;
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch;
  const health = (state[name] ??= { failures: 0, retryAt: 0 });
  if (health.retryAt > now()) {
    return null;
  }
  const started = now();
  try {
    const response = await executeProviderRequest(
      name,
      query,
      dependencies.credential,
      fetchImpl,
    );
    const web: Array<WebSearchResult> = (response.web ?? [])
      .filter(row =>
        matchesDomains(row.url, query.includeDomains, query.excludeDomains),
      )
      .slice(0, Math.min(Math.max(query.numResults, 1), 100))
      .map((row, index) => ({ ...row, position: index + 1 }));
    if (web.length === 0) {
      return null;
    }
    health.failures = 0;
    health.retryAt = 0;
    health.latencyMs = now() - started;
    return { web };
  } catch (error) {
    health.failures++;
    health.retryAt =
      now() + Math.min(300_000, 1000 * 2 ** Math.min(health.failures, 8));
    query.logger?.warn(`Attested search provider failed: ${name}`, {
      error: error instanceof Error ? error.message : "request failed",
    });
    if (health.failures >= 5) {
      query.logger?.warn(`Attested search provider circuit opened: ${name}`);
    }
    return null;
  }
}
