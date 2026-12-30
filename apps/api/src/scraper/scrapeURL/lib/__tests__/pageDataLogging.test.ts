import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../../../lib/logger";
import { extractImageCandidates } from "../extractImages";
import { extractLinks, extractLinksWithText } from "../extractLinks";

const levels = ["error", "warn", "info", "debug"] as const;
const pageUrl = "https://page-marker.example/";

// These helpers write to the shared logger, not to the logger of a request, so
// their lines must not carry anything from the page.
describe("page data in the log lines of the extractors", () => {
  let calls: Array<Array<unknown>>;

  beforeEach(() => {
    calls = [];
    for (const level of levels) {
      vi.spyOn(logger, level).mockImplementation((...args: Array<unknown>) => {
        calls.push(args);
        return logger;
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** All that the lines hold; an Error only shows its own keys to JSON. */
  function written(): string {
    return inspect(calls, { depth: null });
  }

  it("a malformed link is skipped without its value or the page address", async () => {
    const html = '<a href="//[link-marker">a</a><a href="/ok">b</a>';
    await expect(extractLinks(html, pageUrl)).resolves.toEqual([
      `${pageUrl}ok`,
    ]);
    expect(extractLinksWithText(html, pageUrl)).toEqual([
      { url: `${pageUrl}ok`, text: "b" },
    ]);
    expect(calls).not.toEqual([]);
    expect(written()).not.toMatch(/link-marker|page-marker/);
  });

  it("a malformed image address is skipped the same way", () => {
    const html = '<img src="http:image-marker:x"><img src="/ok.png">';
    expect(extractImageCandidates(html, pageUrl).map(({ url }) => url)).toEqual(
      [`${pageUrl}ok.png`],
    );
    expect(calls).not.toEqual([]);
    expect(written()).not.toMatch(/image-marker|page-marker/);
  });
});
