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

/** The levels that a stored value may have. */
const MAX_LEVELS = 500;

function storable(value: unknown, level: number): JsonValue | undefined {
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
  if (level === MAX_LEVELS) {
    throw new RangeError(`The value has more than ${MAX_LEVELS} levels`);
  }
  if (Array.isArray(value)) {
    return value.map(item => storable(item, level + 1));
  }
  // Parsed JSON holds no function, so this happens once for a value.
  if ("toJSON" in value && typeof value.toJSON === "function") {
    return storable(parseJsonString(JSON.stringify(value)), level);
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      toStorableText(key),
      storable(item, level + 1),
    ]),
  );
}

/**
 * What `JSON.stringify` writes for the value, with every string and key
 * storable. Throws a RangeError for a value with too many levels.
 */
export function toStorableJson(value: unknown): JsonValue | undefined {
  return storable(value, 0);
}

/** Whether PostgreSQL can store the value as JSON as it is. */
export function isStorableJson(value: unknown): boolean {
  try {
    return JSON.stringify(toStorableJson(value)) === JSON.stringify(value);
  } catch {
    return false;
  }
}
