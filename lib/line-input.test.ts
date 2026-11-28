import { describe, expect, test } from "bun:test";

import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import { LineInput } from "./line-input";

function key(id: string, text?: string): KeyEvent {
  return text === undefined
    ? { id, kind: "press", raw: id }
    : { id, kind: "press", raw: text, text };
}

describe("LineInput", () => {
  test("typing inserts at the cursor", () => {
    const input = new LineInput();
    let value: string | undefined;
    input.onSubmit = (v) => {
      value = v;
    };

    input.setValue("ab");
    input.handleKey(key("left"));
    input.handleKey(key("x", "x"));
    input.handleKey(key("enter"));

    expect(value).toBe("axb");
  });

  test("uppercase text inserts its text, not its id", () => {
    const input = new LineInput();
    let value: string | undefined;
    input.onSubmit = (v) => {
      value = v;
    };

    input.setValue("a");
    input.handleKey(key("shift+b", "B"));
    input.handleKey(key("enter"));

    expect(value).toBe("aB");
  });

  test("backspace deletes before the cursor", () => {
    const input = new LineInput();
    let value: string | undefined;
    input.onSubmit = (v) => {
      value = v;
    };

    input.setValue("abc");
    input.handleKey(key("backspace"));
    input.handleKey(key("enter"));

    expect(value).toBe("ab");
  });

  test("delete removes the character at the cursor", () => {
    const input = new LineInput();
    let value: string | undefined;
    input.onSubmit = (v) => {
      value = v;
    };

    input.setValue("abc");
    input.handleKey(key("left"));
    input.handleKey(key("delete"));
    input.handleKey(key("enter"));

    expect(value).toBe("ab");
  });

  test("home and end jump to the value edges", () => {
    const input = new LineInput();
    let value: string | undefined;
    input.onSubmit = (v) => {
      value = v;
    };

    input.setValue("bc");
    input.handleKey(key("home"));
    input.handleKey(key("a", "a"));
    input.handleKey(key("end"));
    input.handleKey(key("d", "d"));
    input.handleKey(key("enter"));

    expect(value).toBe("abcd");
  });

  test("enter submits the value", () => {
    const input = new LineInput();
    let value: string | undefined;
    input.onSubmit = (v) => {
      value = v;
    };

    input.setValue("hello");
    input.handleKey(key("enter"));

    expect(value).toBe("hello");
  });

  test("escape and ctrl+c fire onEscape", () => {
    const input = new LineInput();
    let escapes = 0;
    input.onEscape = () => escapes++;

    input.handleKey(key("escape"));
    input.handleKey(key("ctrl+c"));

    expect(escapes).toBe(2);
  });

  test("insertText inserts pasted text at the cursor", () => {
    const input = new LineInput();
    let value: string | undefined;
    input.onSubmit = (v) => {
      value = v;
    };

    input.setValue("ab");
    input.handleKey(key("left"));
    input.insertText("XY");
    input.handleKey(key("enter"));

    expect(value).toBe("aXYb");
  });

  test("render draws the cursor as inverse video", () => {
    const input = new LineInput();

    input.setValue("ab");
    expect(input.render(80)).toContain("ab\x1b[7m \x1b[27m");

    input.setValue("ab");
    input.handleKey(key("left"));
    expect(input.render(80)).toContain("a\x1b[7mb\x1b[27m");
  });

  test("render shows the prompt and never exceeds width", () => {
    const input = new LineInput();
    input.prompt = "> ";
    input.setValue("0123456789");

    const line = input.render(80);
    expect(line.startsWith("> ")).toBe(true);

    expect(visibleWidth(input.render(5))).toBeLessThanOrEqual(5);
  });
});
