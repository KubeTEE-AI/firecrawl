/**
 * Credit metering for the self-hosted API (KubeTEE fork).
 *
 * Upstream's default billing module is unmetered: a self-hosted response has
 * no `creditsUsed` and a crawl status reports -1. This module makes responses
 * report the credits a call is worth, for callers that account for usage. It
 * never debits, reserves, or calls anything: `authorize` always admits and
 * `charge` only computes the number.
 *
 * Credit rules, from Firecrawl's first-party billing page
 * (https://docs.firecrawl.dev/billing, "Credit costs per endpoint",
 * "Additional credit costs for scrape options" and "When credits are charged")
 * and search page (https://docs.firecrawl.dev/features/search, "Cost
 * Implications"), and the pricing function this repository shipped until the
 * modular-service refactor (`apps/api/src/lib/scrape-billing.ts` and
 * `apps/api/src/search/execute.ts` at the parent of commit 639bb0fb5):
 *
 * | Operation                          | Credits                                 |
 * | ---------------------------------- | --------------------------------------- |
 * | Scrape / crawl / batch-scrape page | 1 per returned document (even 403/404)  |
 * | No document returned               | 0                                       |
 * | PDF parsing                        | 1 per PDF page (pages beyond the first) |
 * | JSON format (LLM extraction)       | +4 per page                             |
 * | `question` / `query` format        | +4 per page                             |
 * | Prompt injection check             | +4 per page; 5 if the scrape then fails |
 * | Zero data retention                | +0: every request runs with it          |
 * | Lockdown cache hit / miss          | +4 per page / 1                         |
 * | Enhanced (stealth) proxy           | +0                                      |
 * | Any other format                   | +0                                      |
 * | Search                             | 2 per 10 results, rounded up            |
 * | Map                                | 1 per call                              |
 *
 * Only features that executed are charged: an LLM surcharge needs the LLM
 * output on the document, and the prompt injection fee needs a guard verdict.
 * Not priced because the self-hosted core cannot run them: threat protection
 * scans, provider-routed URLs, the `highlights`, `audio` and `video` formats,
 * PII redaction, and deterministic JSON.
 *
 * This file imports only types; the Redis ledger is loaded on first use.
 */
import type { Document, ScrapeOptions } from "../controllers/v2/types";
import type { DefaultModules } from "./defaults";
import type {
  BillingModule,
  ChargeEvent,
  JobOutcome,
  JobRecord,
  JobStoreModule,
} from "./modules";
import type { Extension } from "./service";

type ScrapeChargeEvent = Extract<ChargeEvent, { kind: "scrape" }>;

const SCRAPE_BASE_CREDITS = 1;
const PDF_PAGE_CREDITS = 1;
const LLM_FORMAT_CREDITS = 4;
const PROMPT_INJECTION_CHECK_CREDITS = 4;
const PROMPT_INJECTION_FAILED_CREDITS = 5;
const LOCKDOWN_HIT_CREDITS = 4;
const LOCKDOWN_MISS_CREDITS = 1;
const SEARCH_CREDITS_PER_BLOCK = 2;
const SEARCH_RESULTS_PER_BLOCK = 10;
const MAP_CREDITS = 1;

function wholeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Credits for a search: 2 per started block of 10 billable results. */
export function searchCredits(results: number): number {
  return (
    Math.ceil(wholeCount(results) / SEARCH_RESULTS_PER_BLOCK) *
    SEARCH_CREDITS_PER_BLOCK
  );
}

function hasFormat(formats: ReadonlyArray<unknown>, type: string): boolean {
  return formats.some(
    format =>
      format === type ||
      (typeof format === "object" &&
        format !== null &&
        "type" in format &&
        format.type === type),
  );
}

/** Mirrors `shouldParsePDF`: PDFs are parsed unless `parsers` omits "pdf". */
function parsesPdf(parsers: ReadonlyArray<unknown> | undefined): boolean {
  return parsers === undefined || hasFormat(parsers, "pdf");
}

function readsLockdown(event: ScrapeChargeEvent): boolean {
  const options: ScrapeOptions = event.options;
  return (
    event.ctx.lockdown === true ||
    ("lockdown" in options && options.lockdown === true)
  );
}

function errorCode(error: Error | null | undefined): string | undefined {
  if (error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/**
 * Whether the prompt injection guard gave the page a verdict. The guard
 * records one call per chunk, with "none" for a chunk it did not classify; a
 * detection is a verdict for the whole page.
 */
function promptInjectionVerdict(event: ScrapeChargeEvent): boolean {
  const verdicts: Array<unknown> = [];
  for (const call of event.costTracking.toJSON().calls) {
    if (
      call.metadata.module === "scrapeURL" &&
      call.metadata.method === "checkForPromptInjection"
    ) {
      verdicts.push(call.metadata.verdict);
    }
  }
  if (verdicts.includes("injection")) {
    return true;
  }
  return verdicts.length > 0 && verdicts.every(v => v === "clean");
}

function scrapeDocumentCredits(
  event: ScrapeChargeEvent,
  document: Document,
): number {
  const formats: ReadonlyArray<unknown> = event.options.formats ?? [];
  const lockdown = readsLockdown(event);
  let credits = SCRAPE_BASE_CREDITS;

  if (lockdown) {
    credits += LOCKDOWN_HIT_CREDITS;
  }
  if (hasFormat(formats, "json") && document.json !== undefined) {
    credits += LLM_FORMAT_CREDITS;
  }
  if (
    (hasFormat(formats, "question") || hasFormat(formats, "query")) &&
    document.answer !== undefined
  ) {
    credits += LLM_FORMAT_CREDITS;
  }
  if (event.options.checkPromptInjection && promptInjectionVerdict(event)) {
    credits += PROMPT_INJECTION_CHECK_CREDITS;
  }
  const pages = wholeCount(document.metadata.numPages ?? 0);
  if (parsesPdf(event.options.parsers) && pages > 1) {
    credits += PDF_PAGE_CREDITS * (pages - 1);
  }
  return credits;
}

/** Credits for one scrape job (a scrape, crawl page, batch page, or search result). */
function scrapeCredits(event: ScrapeChargeEvent): number {
  if (event.document !== null) {
    return scrapeDocumentCredits(event, event.document);
  }
  if (errorCode(event.state.error) === "SCRAPE_LOCKDOWN_CACHE_MISS") {
    return LOCKDOWN_MISS_CREDITS;
  }
  if (promptInjectionVerdict(event)) {
    return PROMPT_INJECTION_FAILED_CREDITS;
  }
  return 0;
}

/** Prices a charge event. Pure: the same event always yields the same integer. */
export function priceChargeEvent(event: ChargeEvent): number {
  switch (event.kind) {
    case "scrape":
      return scrapeCredits(event);
    case "search":
      // Scraped result documents are billed by their own scrape events.
      return searchCredits(event.results);
    case "map":
      return MAP_CREDITS;
    case "crawl":
      // Crawled pages are billed one scrape event each.
      return 0;
  }
}

/** Billing module that reports Firecrawl credits without debiting anything. */
export function kubeteeMeteredBilling(): BillingModule {
  return {
    async authorize() {
      return { ok: true };
    },
    async charge(event) {
      return priceChargeEvent(event);
    },
  };
}

/** Per-request credit totals for multi-job requests (crawl, batch scrape, search). */
export interface CreditLedger {
  /** Sets the credits of one job; writing the same job again replaces its value. */
  add(requestId: string, jobId: string, credits: number): Promise<void>;
  /** Sum of the credits recorded for a request; 0 when none are recorded. */
  total(requestId: string): Promise<number>;
}

const LEDGER_TTL_SECONDS = 7 * 24 * 60 * 60;

function ledgerKey(requestId: string): string {
  return `kubetee:credits:${requestId}`;
}

async function ledgerStore(requestId: string) {
  const { crawlStateStore } = await import("../lib/crawl-state-store.js");
  return crawlStateStore(requestId);
}

/** Ledger kept as a Redis hash of job id to credits in the crawl state store. */
function redisCreditLedger(): CreditLedger {
  return {
    async add(requestId, jobId, credits) {
      const redis = await ledgerStore(requestId);
      const key = ledgerKey(requestId);
      await redis
        .multi()
        .hset(key, jobId, String(credits))
        .expire(key, LEDGER_TTL_SECONDS)
        .exec();
    },
    async total(requestId) {
      const redis = await ledgerStore(requestId);
      let sum = 0;
      for (const value of await redis.hvals(ledgerKey(requestId))) {
        sum += wholeCount(Number(value));
      }
      return sum;
    },
  };
}

/**
 * Wraps a job store so `usage` reports the credits recorded for a request's
 * child jobs. Single scrapes report credits on their document and are not
 * tracked.
 */
export function kubeteeUsageJobStore(
  base: JobStoreModule,
  ledger: CreditLedger = redisCreditLedger(),
): JobStoreModule {
  const store: JobStoreModule = {
    register: base.register.bind(base),
    owner: base.owner.bind(base),
    read: base.read.bind(base),
    async record(job: JobRecord, outcome: JobOutcome) {
      await base.record(job, outcome);
      const credits = wholeCount(job.creditsBilled ?? 0);
      if (
        job.requestId !== undefined &&
        job.requestId !== job.id &&
        credits > 0
      ) {
        await ledger.add(job.requestId, job.id, credits);
      }
    },
    usage: requestId => ledger.total(requestId),
    remove: base.remove.bind(base),
  };
  if (base.storesResultsExternally !== undefined) {
    store.storesResultsExternally = base.storesResultsExternally.bind(base);
  }
  if (base.readMany !== undefined) {
    store.readMany = base.readMany.bind(base);
  }
  return store;
}

export interface KubeteeMeteredModulesOptions {
  ledger?: CreditLedger;
}

/** Replaces the billing and job store slots of `base` with the metered modules. */
export function kubeteeMeteredModules(
  base: DefaultModules,
  options: KubeteeMeteredModulesOptions = {},
): DefaultModules {
  return {
    ...base,
    billing: kubeteeMeteredBilling(),
    jobStore: kubeteeUsageJobStore(base.jobStore, options.ledger),
  };
}

/**
 * Reports a map's credits. Scrape, crawl and search responses already carry
 * `creditsUsed` when billing is metered; the map response has no field for it.
 */
export const kubeteeMeteringExtension: Extension = {
  name: "kubetee-metering",
  hooks: {
    "request.responding": (payload, { kind }) =>
      kind === "map" ? { ...payload, creditsUsed: MAP_CREDITS } : undefined,
  },
};
