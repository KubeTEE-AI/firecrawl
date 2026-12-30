import { describe, expect, it } from "vitest";
import {
  isStorableJson,
  toStorableJson,
  toStorableText,
} from "./storable-json";

const high = "\uD83C";
const low = "\uDF89";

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
});

describe("isStorableJson", () => {
  it.each([["\u0000"], [{ "\u0000": 1 }], [{ a: [high] }]])(
    "refuses %j",
    value => {
      expect(isStorableJson(value)).toBe(false);
    },
  );
});
