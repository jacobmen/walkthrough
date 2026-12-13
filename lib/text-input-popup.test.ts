import { describe, expect, test } from "bun:test";

import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import { identityTheme } from "./test-fixtures";
import { TextInputPopup } from "./text-input-popup";

function key(id: string, text?: string): KeyEvent {
  return text === undefined
    ? { id, kind: "press", raw: id }
    : { id, kind: "press", raw: text, text };
}

function popup(initialValue = ""): {
  box: TextInputPopup;
  submitted: () => string | undefined;
  cancelled: () => number;
} {
  const captured: { submitted?: string } = {};
  let cancelled = 0;
  const box = new TextInputPopup(identityTheme(), "annotate L1", initialValue, {
    onSubmit: (value: string) => {
      captured.submitted = value;
    },
    onCancel: () => {
      cancelled++;
    },
  });
  return {
    box,
    submitted: () => captured.submitted,
    cancelled: () => cancelled,
  };
}

describe("TextInputPopup editing", () => {
  test("typing inserts at the cursor", () => {
    const { box, submitted } = popup();

    box.setValue("ab");
    box.handleKey(key("left"));
    box.handleKey(key("x", "x"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("axb");
  });

  test("uppercase text inserts its text, not its id", () => {
    const { box, submitted } = popup();

    box.setValue("a");
    box.handleKey(key("shift+b", "B"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("aB");
  });

  test("backspace deletes before the cursor", () => {
    const { box, submitted } = popup();

    box.setValue("abc");
    box.handleKey(key("backspace"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("ab");
  });

  test("delete removes the character at the cursor", () => {
    const { box, submitted } = popup();

    box.setValue("abc");
    box.handleKey(key("left"));
    box.handleKey(key("delete"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("ab");
  });

  test("home and end jump to the value edges", () => {
    const { box, submitted } = popup();

    box.setValue("bc");
    box.handleKey(key("home"));
    box.handleKey(key("a", "a"));
    box.handleKey(key("end"));
    box.handleKey(key("d", "d"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("abcd");
  });

  test("enter submits the value", () => {
    const { box, submitted } = popup();

    box.setValue("hello");
    box.handleKey(key("enter"));

    expect(submitted()).toBe("hello");
  });

  test("escape and ctrl+c fire onCancel", () => {
    const { box, cancelled } = popup();

    box.handleKey(key("escape"));
    box.handleKey(key("ctrl+c"));

    expect(cancelled()).toBe(2);
  });

  test("insertText inserts pasted text at the cursor", () => {
    const { box, submitted } = popup();

    box.setValue("ab");
    box.handleKey(key("left"));
    box.insertText("XY");
    box.handleKey(key("enter"));

    expect(submitted()).toBe("aXYb");
  });

  test("insertText turns newlines and tabs into spaces", () => {
    const { box, submitted } = popup();

    box.insertText("a\nb\r\nc\td");
    box.handleKey(key("enter"));

    expect(submitted()).toBe("a b c d");
  });

  test("render draws the cursor as inverse video", () => {
    const { box } = popup();

    box.setValue("ab");

    expect(box.render(120)[1]).toContain("ab\x1B[7m \x1B[27m");

    box.setValue("ab");
    box.handleKey(key("left"));

    expect(box.render(120)[1]).toContain("a\x1B[7mb\x1B[27m");
  });

  test("keys without text are ignored", () => {
    const { box, submitted, cancelled } = popup();

    box.setValue("ab");
    box.handleKey(key("f5"));
    box.handleKey(key("tab"));
    box.handleKey(key("pageUp"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("ab");
    expect(cancelled()).toBe(0);
  });

  test("space inserts a space", () => {
    const { box, submitted } = popup();

    box.handleKey(key("space", " "));
    box.handleKey(key("enter"));

    expect(submitted()).toBe(" ");
  });

  test("ctrl+w deletes the last word before the cursor", () => {
    const { box, submitted } = popup();

    box.setValue("one two three");
    box.handleKey(key("ctrl+w"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("one two ");
  });

  test("ctrl+w consumes trailing whitespace with the word", () => {
    const { box, submitted } = popup();

    box.setValue("one two ");
    box.handleKey(key("ctrl+w"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("one ");
  });

  test("ctrl+w stops at punctuation delimiters", () => {
    const { box, submitted } = popup();

    box.setValue("foo.bar");
    box.handleKey(key("ctrl+w"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("foo.");
  });

  test("ctrl+w with only whitespace before the cursor empties the value", () => {
    const { box, submitted } = popup();

    box.setValue("   ");
    box.handleKey(key("ctrl+w"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("");
  });

  test("ctrl+w at the start of the value is a no-op", () => {
    const { box, submitted } = popup();

    box.setValue("abc");
    box.handleKey(key("home"));
    box.handleKey(key("ctrl+w"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("abc");
  });

  test("ctrl+w mid-value kills the partial word before the cursor", () => {
    const { box, submitted } = popup();

    box.setValue("one two");
    box.handleKey(key("left"));
    box.handleKey(key("left"));
    box.handleKey(key("ctrl+w"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("one wo");
  });

  test("ctrl+u deletes everything before the cursor and moves the cursor to 0", () => {
    const { box, submitted } = popup();

    box.setValue("abcdef");
    box.handleKey(key("left"));
    box.handleKey(key("left"));
    box.handleKey(key("left"));
    box.handleKey(key("ctrl+u"));
    box.handleKey(key("x", "x"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("xdef");
  });

  test("ctrl+a jumps to the beginning", () => {
    const { box, submitted } = popup();

    box.setValue("abc");
    box.handleKey(key("left"));
    box.handleKey(key("left"));
    box.handleKey(key("ctrl+a"));
    box.handleKey(key("x", "x"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("xabc");
  });

  test("ctrl+e jumps to the end", () => {
    const { box, submitted } = popup();

    box.setValue("abc");
    box.handleKey(key("home"));
    box.handleKey(key("ctrl+e"));
    box.handleKey(key("d", "d"));
    box.handleKey(key("enter"));

    expect(submitted()).toBe("abcd");
  });
});

describe("TextInputPopup layout", () => {
  test("empty value renders a box exactly 3 rows and 80 wide in a wide terminal", () => {
    const { box } = popup();

    const rows = box.render(120);

    expect(rows.length).toBe(3);

    for (const row of rows) {
      expect(visibleWidth(row)).toBe(80);
    }
  });

  test("the box grows with the text and shrinks back, one content row throughout", () => {
    const { box } = popup();

    for (const ch of "x".repeat(90)) {
      box.insertText(ch);
    }
    let rows = box.render(120);

    expect(rows.length).toBe(3);
    expect(visibleWidth(rows[0]!)).toBe(95);

    for (let i = 0; i < 30; i++) {
      box.handleKey(key("backspace"));
    }
    rows = box.render(120);

    expect(rows.length).toBe(3);
    expect(visibleWidth(rows[0]!)).toBe(80);
  });

  test("at the width cap the box scrolls horizontally to keep the cursor visible", () => {
    const { box } = popup();

    box.setValue(`abcdefghij${"x".repeat(90)}`);
    const rows = box.render(80);

    expect(rows.length).toBe(3);
    expect(visibleWidth(rows[0]!)).toBe(78);

    const content = rows[1]!;

    expect(content).toContain("xxxxxxxxxx");
    expect(content).not.toContain("abcdefghij");

    box.handleKey(key("home"));
    const plain = box.render(80)[1]!.replaceAll(/\x1B\[[0-9;]*m/gu, ""); // eslint-disable-line no-control-regex

    expect(plain).toContain("abcdefghij");
  });

  test("all three box rows share one visible width", () => {
    const { box } = popup("a comment of some length");

    const rows = box.render(80);

    expect(new Set(rows.map((row) => visibleWidth(row))).size).toBe(1);
  });
});
