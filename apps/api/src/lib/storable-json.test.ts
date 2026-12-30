import { describe, expect, it, vi } from "vitest";
import { parseJsonString } from "./json-types";
import {
  isStorableJson,
  toStorableJson,
  toStorableText,
} from "./storable-json";

const high = "\uD83C";
const low = "\uDF89";
const nested = (levels: number) =>
  parseJsonString(`${'{"a":['.repeat(levels / 2)}1${"]}".repeat(levels / 2)}`);

describe("toStorableText", () => {
  it.each([
    ["plain text", "plain text"],
    ["a\u0000b\u0000", "ab"],
    [`cut ${high}`, "cut \uFFFD"],
    [`${low} cut`, "\uFFFD cut"],
    [`${low}${high}`, "\uFFFD\uFFFD"],
    [`whole ${high}${low}`, "whole 🎉"],
    [String.raw`\u0000 \ud83c as text`, String.raw`\u0000 \ud83c as text`],
    ["tab\tline\nend", "tab\tline\nend"],
  ])("turns %j into %j", (text, expected) => {
    expect(toStorableText(text)).toBe(expected);
  });
});

describe("toStorableJson", () => {
  it("cleans every string and key, however deep", () => {
    expect(
      toStorableJson({
        title: "a\u0000",
        links: ["b\u0000", { text: high }],
        metadata: { "og:\u0000title": "c", nested: { deep: [[`d${low}`]] } },
      }),
    ).toEqual({
      title: "a",
      links: ["b", { text: "\uFFFD" }],
      metadata: { "og:title": "c", nested: { deep: [["d\uFFFD"]] } },
    });
  });

  it("writes the same JSON for a value that needs no change", () => {
    const value = {
      text: "🎉",
      number: 1.5,
      yes: true,
      none: null,
      missing: undefined,
      list: [1, undefined, "a"],
      date: new Date(0),
      address: new URL("https://example.com/"),
      ["__proto__"]: "own key",
    };
    expect(JSON.stringify(toStorableJson(value))).toBe(JSON.stringify(value));
    expect(isStorableJson(value)).toBe(true);
  });

  it.each([null, undefined, 0, false, ""])("keeps %j", value => {
    expect(toStorableJson(value)).toBe(value);
    expect(isStorableJson(value)).toBe(true);
  });

  it.each(["toJSON", "__proto__", "constructor", "hasOwnProperty"])(
    "takes %s as a key of the data",
    { timeout: 5000 },
    key => {
      const text = "a".repeat(200_000);
      for (const json of [
        `{"${key}":"v"}`,
        `{"page":{"${key}":{"${key}":null}}}`,
        `[1,{"${key}":["v"]}]`,
        `{"${key}":"v","text":"${text}"}`,
      ]) {
        const value: unknown = JSON.parse(json);
        expect(JSON.stringify(toStorableJson(value)) === json).toBe(true);
        expect(isStorableJson(value)).toBe(true);
      }
      expect(
        JSON.stringify(toStorableJson(JSON.parse(`{"${key}":"a\\u0000"}`))),
      ).toBe(`{"${key}":"a"}`);
    },
  );

  it("asks each object for its JSON once", () => {
    const inner = {
      toJSON: vi.fn(() => ({ toJSON: "data", text: "a\u0000" })),
    };
    const outer = { toJSON: vi.fn(() => ({ inner, toJSON: "data" })) };
    expect(JSON.stringify(toStorableJson({ list: [outer] }))).toBe(
      '{"list":[{"inner":{"toJSON":"data","text":"a"},"toJSON":"data"}]}',
    );
    expect(inner.toJSON).toHaveBeenCalledOnce();
    expect(outer.toJSON).toHaveBeenCalledOnce();
  });

  it("takes 500 levels and no more", () => {
    expect(toStorableJson(nested(500))).toEqual(nested(500));
    for (const levels of [502, 5000, 100_000]) {
      expect(() => toStorableJson(nested(levels))).toThrow(
        "The value has more than 500 levels",
      );
      expect(isStorableJson(nested(levels))).toBe(false);
    }
  });
});

describe("isStorableJson", () => {
  it.each([["\u0000"], [{ "\u0000": 1 }], [{ a: [high] }]])(
    "refuses %j",
    value => {
      expect(isStorableJson(value)).toBe(false);
    },
  );
});
