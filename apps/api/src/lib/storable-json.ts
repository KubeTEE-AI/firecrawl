/*
 * PostgreSQL takes no null character in text or JSON, and no half of a
 * surrogate pair in JSON. JavaScript strings can hold both.
 */

import { parseJsonString } from "./json-types";
import type { JsonValue } from "./json-types";

/** The same text without null characters, and with U+FFFD for a lone surrogate. */
export function toStorableText(text: string): string {
  return text.replaceAll("\u0000", "").replaceAll(/\p{Surrogate}/gu, "\uFFFD");
}

/** What `JSON.stringify` writes for the value, with every string and key storable. */
export function toStorableJson(value: unknown): JsonValue | undefined {
  if (typeof value === "string") {
    return toStorableText(value);
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return value;
  }
  if (typeof value !== "object") {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map(toStorableJson);
  }
  if ("toJSON" in value) {
    return toStorableJson(parseJsonString(JSON.stringify(value)));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      toStorableText(key),
      toStorableJson(item),
    ]),
  );
}

/** Whether PostgreSQL can store the value as JSON as it is. */
export function isStorableJson(value: unknown): boolean {
  return JSON.stringify(toStorableJson(value)) === JSON.stringify(value);
}
