import { describe, expect, test } from "bun:test";

import { fillBackground } from "./paint";

function wrap(text: string) {
  return `[${text}]`;
}

describe("fillBackground", () => {
  test("plain text is padded and painted", () => {
    expect(fillBackground("abc", 6, wrap)).toBe("[abc   ]");
  });

  test("escapes pass through verbatim while runs are repainted", () => {
    expect(fillBackground("\x1B[31mab\x1B[0m", 5, wrap)).toBe(
      "\x1B[31m[ab]\x1B[0m[   ]",
    );
  });

  test("text after a mid-line reset is painted too", () => {
    expect(fillBackground("\x1B[1ma\x1B[0mb", 3, wrap)).toBe(
      "\x1B[1m[a]\x1B[0m[b ]",
    );
  });

  test("an empty line is painted to the full width", () => {
    expect(fillBackground("", 3, wrap)).toBe("[   ]");
  });
});
