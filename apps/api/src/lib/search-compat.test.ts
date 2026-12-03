import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseSearchBodyWithSaaSCompat } from "./search-compat";

// Mimics the self-hosted search schema's relevant behavior: strict keys, a
// PDF-only `categories` union, and type checks on known fields.
const schema = z.strictObject({
  query: z.string(),
  limit: z.number().optional(),
  safe: z.boolean().optional(),
  sources: z
    .union([
      z.array(z.enum(["web", "images", "news"])),
      z.array(z.object({}).passthrough()),
    ])
    .optional(),
  categories: z
    .union([z.array(z.enum(["pdf"])), z.array(z.object({ name: z.string() }))])
    .optional(),
});

const parse = (body: unknown) => parseSearchBodyWithSaaSCompat(schema, body);

describe("parseSearchBodyWithSaaSCompat", () => {
  it("passes a valid body through unchanged", () => {
    expect(parse({ query: "KubeTEE", limit: 3 })).toEqual({
      query: "KubeTEE",
      limit: 3,
    });
  });

  it("discards the SaaS-only MCP search fields and parses the rest", () => {
    expect(
      parse({
        query: "KubeTEE",
        limit: 2,
        highlights: true,
        toolDetail: "summary",
        domainTools: true,
        enterprise: false,
      }),
    ).toEqual({ query: "KubeTEE", limit: 2 });
  });

  it("drops search-result categories that the self-hosted schema cannot express", () => {
    expect(parse({ query: "KubeTEE", categories: ["news"] })).toEqual({
      query: "KubeTEE",
    });
  });

  it("keeps PDF categories that validate", () => {
    expect(parse({ query: "KubeTEE", categories: ["pdf"] })).toEqual({
      query: "KubeTEE",
      categories: ["pdf"],
    });
  });

  it("still rejects unknown keys outside the SaaS-only set", () => {
    expect(() => parse({ query: "KubeTEE", limt: 3 })).toThrow();
  });

  it("still rejects type errors on known fields", () => {
    expect(() => parse({ query: "KubeTEE", safe: "active" })).toThrow();
    expect(() => parse({ query: "KubeTEE", limit: null })).toThrow();
  });

  it("reports genuine problems even when SaaS-only fields are present", () => {
    expect(() =>
      parse({ query: "KubeTEE", safe: "active", highlights: true }),
    ).toThrow();
  });

  it("rethrows non-Zod failures untouched", () => {
    const boom = {
      parse(): never {
        throw new Error("boom");
      },
    };
    expect(() => parseSearchBodyWithSaaSCompat(boom, { query: "x" })).toThrow(
      "boom",
    );
  });
});
