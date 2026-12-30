import { describe, expect, it, vi } from "vitest";
import { serviceConfig } from "../main";
import { coreParts } from "./core-parts";
import { defaultModules } from "./defaults";
import { kubeteeZeroDataRetentionModules } from "./kubetee-zdr";
import type { PolicyModule } from "./modules";
import { requestKinds } from "./request";
import type { RequestBodies, RequestKind } from "./request";
import { createService } from "./service";
// Registers the request schemas that service.schemas is built from.
import "../controllers/v2/types";

const caller = { teamId: "team-1" };
const url = "https://example.com";

const service = createService(serviceConfig(), coreParts());
const { policy } = service.modules;

/** One body per request kind, each asking for retention where it can. */
const bodies: RequestBodies = {
  scrape: service.schemas.scrape.parse({ url, zeroDataRetention: false }),
  parse: service.schemas.parse.parse({
    file: { buffer: Buffer.from("<p>ok</p>"), filename: "a.html" },
    zeroDataRetention: false,
  }),
  crawl: service.schemas.crawl.parse({ url, zeroDataRetention: false }),
  batchScrape: service.schemas.batchScrape.parse({
    urls: [url],
    zeroDataRetention: false,
  }),
  map: service.schemas.map.parse({ url }),
  search: service.schemas.search.parse({ query: "q" }),
};

async function admittedRetention<K extends RequestKind>(
  kind: K,
): Promise<boolean | undefined> {
  const admission = await policy.admit({ kind, caller, body: bodies[kind] });
  return admission.ok ? admission.ctx.zeroDataRetention : undefined;
}

describe("zero data retention for every request", () => {
  it.each(requestKinds)(
    "admits a %s with it, even when the caller opts out",
    async kind => {
      await expect(admittedRetention(kind)).resolves.toBe(true);
    },
  );

  it("covers work the service starts itself", () => {
    expect(policy.system("robots-txt").zeroDataRetention).toBe(true);
    expect(
      policy.system("sitemap", { ...caller, zeroDataRetention: false })
        .zeroDataRetention,
    ).toBe(true);
  });

  it("covers the auxiliary routes, such as crawl status", async () => {
    const resolved = await policy.context?.({ route: "crawl-status", caller });
    expect(resolved).toMatchObject({
      ok: true,
      ctx: { teamId: "team-1", zeroDataRetention: true },
    });
  });

  it("keeps the other terms of a request", async () => {
    expect(
      policy.system("robots-txt", {
        ...caller,
        zeroDataRetention: false,
        usOnly: true,
        dataPolicy: { region: "us" },
      }),
    ).toMatchObject({ usOnly: true, dataPolicy: { region: "us" } });
    await expect(
      policy.admit({
        kind: "crawl",
        caller,
        body: { ...bodies.crawl, ignoreRobotsTxt: true },
      }),
    ).resolves.toMatchObject({ ok: true, ctx: { ignoreRobotsTxt: true } });
  });

  it("keeps the check of discovered URLs of the policy that it wraps", async () => {
    const base = defaultModules();
    const admitScrapeUrl = vi.fn<NonNullable<PolicyModule["admitScrapeUrl"]>>(
      ({ url: candidate }) => candidate === url,
    );
    const wrapped = kubeteeZeroDataRetentionModules({
      ...base,
      policy: { ...base.policy, admitScrapeUrl },
    }).policy;
    const input = { ctx: { ...caller, zeroDataRetention: true }, url };

    expect(await wrapped.admitScrapeUrl?.(input)).toBe(true);
    expect(
      await wrapped.admitScrapeUrl?.({ ...input, url: `${url}/other` }),
    ).toBe(false);
    expect(admitScrapeUrl).toHaveBeenCalledWith(input);

    // Without such a check there is none to call.
    expect(kubeteeZeroDataRetentionModules(base).policy).not.toHaveProperty(
      "admitScrapeUrl",
    );
  });
});
