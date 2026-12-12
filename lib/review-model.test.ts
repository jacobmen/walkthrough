import { describe, expect, test } from "bun:test";

import type { LineQa } from "./diff";
import {
  annotatedLines,
  applyComment,
  buildRows,
  clearAnswers,
  clearComments,
  countComments,
  gutterWidths,
  moveCursor,
  restoredCursor,
  scrollIntoView,
} from "./review-model";
import { add, binaryFile, ctx, del, textFile } from "./test-fixtures";

describe("buildRows", () => {
  test("text file with two hunks → hunk headers, lines in order", () => {
    const l1 = ctx("a", 1, 1);
    const l2 = add("b", 2);
    const l3 = del("c", 3);
    const file = textFile("f.ts", [
      { header: "@@ -1,1 +1,1 @@", lines: [l1] },
      { header: "@@ -3,1 +3,1 @@", lines: [l2, l3] },
    ]);

    const { rows, cursorRows } = buildRows(file);

    expect(rows).toEqual([
      { kind: "hunkHeader", header: "@@ -1,1 +1,1 @@" },
      { kind: "diffLine", line: l1 },
      { kind: "hunkHeader", header: "@@ -3,1 +3,1 @@" },
      { kind: "diffLine", line: l2 },
      { kind: "diffLine", line: l3 },
    ]);
    expect(cursorRows).toEqual([
      { rowIndex: 1, row: { kind: "diffLine", line: l1 } },
      { rowIndex: 3, row: { kind: "diffLine", line: l2 } },
      { rowIndex: 4, row: { kind: "diffLine", line: l3 } },
    ]);
  });

  test("binary file → placeholder only, no cursor rows", () => {
    const file = binaryFile("img.png");
    const { rows, cursorRows } = buildRows(file);

    expect(rows).toEqual([{ kind: "placeholder" }]);
    expect(cursorRows).toEqual([]);
  });

  test("cursor rows point at diffLine rows", () => {
    const l1 = add("x", 1);
    const binary = binaryFile("img.png");
    const text = textFile("f.ts", [{ header: "@@", lines: [l1] }]);

    const binaryOut = buildRows(binary);
    expect(binaryOut.rows).toEqual([{ kind: "placeholder" }]);
    expect(binaryOut.cursorRows).toEqual([]);

    const textOut = buildRows(text);
    expect(textOut.rows).toEqual([
      { kind: "hunkHeader", header: "@@" },
      { kind: "diffLine", line: l1 },
    ]);
    expect(textOut.cursorRows).toEqual([
      { rowIndex: 1, row: { kind: "diffLine", line: l1 } },
    ]);
  });

  test("no comments → no annotation rows", () => {
    const file = textFile("f.ts", [
      { header: "@@", lines: [add("alpha", 1), add("beta", 2)] },
    ]);

    const { rows } = buildRows(file);

    expect(rows.some((row) => row.kind === "annotation")).toBe(false);
  });

  test("commented line → annotation row directly below it, skipped by cursor", () => {
    const l1 = add("alpha", 1);
    const l2 = add("beta", 2);
    applyComment(l1, "c1");
    const file = textFile("f.ts", [{ header: "@@", lines: [l1, l2] }]);

    const { rows, cursorRows } = buildRows(file);

    expect(rows).toEqual([
      { kind: "hunkHeader", header: "@@" },
      { kind: "diffLine", line: l1 },
      { kind: "annotation", text: "c1" },
      { kind: "diffLine", line: l2 },
    ]);
    expect(cursorRows).toEqual([
      { rowIndex: 1, row: { kind: "diffLine", line: l1 } },
      { rowIndex: 3, row: { kind: "diffLine", line: l2 } },
    ]);
  });
});

describe("moveCursor", () => {
  test("steps by delta", () => {
    expect(moveCursor(2, 1, 5)).toBe(3);
    expect(moveCursor(2, -1, 5)).toBe(1);
  });

  test("clamps at both ends", () => {
    expect(moveCursor(0, -1, 5)).toBe(0);
    expect(moveCursor(4, 1, 5)).toBe(4);
    expect(moveCursor(2, 100, 5)).toBe(4);
    expect(moveCursor(2, -100, 5)).toBe(0);
  });

  test("no cursor rows → cursor unchanged for any delta", () => {
    expect(moveCursor(0, 5, 0)).toBe(0);
    expect(moveCursor(3, -7, 0)).toBe(3);
  });
});

describe("gutterWidths", () => {
  test("max old/new widths across line kinds", () => {
    const { rows } = buildRows(
      textFile("f.ts", [
        {
          header: "@@",
          lines: [ctx("a", 9, 10), add("b", 105), del("c", 100)],
        },
      ]),
    );

    expect(gutterWidths(rows)).toEqual({ maxOld: 3, maxNew: 3 });
  });

  test("add-only lines leave maxOld at 0", () => {
    const { rows } = buildRows(
      textFile("f.ts", [{ header: "@@", lines: [add("x", 5)] }]),
    );

    expect(gutterWidths(rows)).toEqual({ maxOld: 0, maxNew: 1 });
  });

  test("del-only lines leave maxNew at 0", () => {
    const { rows } = buildRows(
      textFile("f.ts", [{ header: "@@", lines: [del("x", 12)] }]),
    );

    expect(gutterWidths(rows)).toEqual({ maxOld: 2, maxNew: 0 });
  });

  test("empty rows → zero widths", () => {
    expect(gutterWidths([])).toEqual({ maxOld: 0, maxNew: 0 });
  });
});

describe("countComments", () => {
  test("0 on commentless files including binary", () => {
    const files = [
      textFile("a.ts", [{ header: "@@", lines: [add("x", 1)] }]),
      binaryFile("b.png"),
    ];

    expect(countComments(files)).toBe(0);
  });

  test("counts across files and hunks", () => {
    const l1 = add("x", 1);
    const l2 = del("y", 2);
    const l3 = ctx("z", 3, 3);
    applyComment(l1, "one");
    applyComment(l2, "two");

    const files = [
      textFile("a.ts", [{ header: "@@", lines: [l1] }]),
      textFile("b.ts", [
        { header: "@@", lines: [l3] },
        { header: "@@", lines: [l2] },
      ]),
      binaryFile("b.png"),
    ];

    expect(countComments(files)).toBe(2);
  });
});

describe("applyComment", () => {
  test("stores the trimmed comment", () => {
    const line = ctx("x", 1, 1);
    applyComment(line, "  hi  ");

    expect(line.comment).toBe("hi");
  });

  test("blank entry deletes an existing comment", () => {
    const line = add("x", 1);
    applyComment(line, "keep");

    expect(line.comment).toBe("keep");

    applyComment(line, "   ");

    expect(line.comment).toBeUndefined();
    expect("comment" in line).toBe(false);
  });

  test("works for every line kind", () => {
    const lines = [add("a", 1), del("b", 2), ctx("c", 3, 3)];

    for (const line of lines) {
      applyComment(line, "note");
      expect(line.comment).toBe("note");
    }
  });
});

describe("clearComments", () => {
  test("removes every comment, leaves content and numbers untouched", () => {
    const l1 = add("a", 1);
    const l2 = ctx("b", 2, 2);
    const l3 = del("c", 3);
    applyComment(l1, "one");
    applyComment(l2, "two");
    applyComment(l3, "three");

    const files = [
      textFile("a.ts", [
        { header: "@@", lines: [l1] },
        { header: "@@", lines: [l2] },
      ]),
      binaryFile("b.png"),
      textFile("c.ts", [{ header: "@@", lines: [l3] }]),
    ];

    clearComments(files);

    expect(countComments(files)).toBe(0);
    expect(l1.content).toBe("a");
    expect(l1.newLine).toBe(1);
    expect(l2.content).toBe("b");
    expect(l3.content).toBe("c");
    expect(l3.oldLine).toBe(3);
  });
});

describe("scrollIntoView", () => {
  test("cursor above the window snaps offset to it", () => {
    expect(scrollIntoView(5, 2, 10)).toBe(2);
  });

  test("cursor inside the window leaves offset unchanged", () => {
    expect(scrollIntoView(3, 7, 10)).toBe(3);
    expect(scrollIntoView(5, 14, 10)).toBe(5); // last row of the window
  });

  test("cursor below the window scrolls to put it on the last row", () => {
    expect(scrollIntoView(5, 15, 10)).toBe(6);
    expect(scrollIntoView(0, 25, 10)).toBe(16);
  });

  test("negative result clamps to 0", () => {
    expect(scrollIntoView(-3, -7, 10)).toBe(0);
  });
});

describe("qa rows", () => {
  test("qa row sits after the annotation row when both exist", () => {
    const line = add("x", 1);
    line.comment = "note";
    const qa: LineQa = { status: "asking", question: "q", text: "" };
    line.qa = qa;

    const { rows } = buildRows(
      textFile("a.ts", [{ header: "@@", lines: [line] }]),
    );

    expect(rows).toEqual([
      { kind: "hunkHeader", header: "@@" },
      { kind: "diffLine", line },
      { kind: "annotation", text: "note" },
      { kind: "qa", qa, part: 0 },
    ]);
  });

  test("an empty answer still yields one part-0 qa row", () => {
    const line = add("x", 1);
    line.qa = { status: "asking", question: "q", text: "" };

    const { rows } = buildRows(
      textFile("a.ts", [{ header: "@@", lines: [line] }]),
    );

    expect(rows).toEqual([
      { kind: "hunkHeader", header: "@@" },
      { kind: "diffLine", line },
      { kind: "qa", qa: line.qa, part: 0 },
    ]);
  });

  test("a multi-line answer yields one qa row per display line with sequential parts", () => {
    const line = add("x", 1);
    line.qa = { status: "answered", question: "q", text: "a\nb\nc" };

    const { rows } = buildRows(
      textFile("a.ts", [{ header: "@@", lines: [line] }]),
    );

    expect(rows).toEqual([
      { kind: "hunkHeader", header: "@@" },
      { kind: "diffLine", line },
      { kind: "qa", qa: line.qa, part: 0 },
      { kind: "qa", qa: line.qa, part: 1 },
      { kind: "qa", qa: line.qa, part: 2 },
    ]);
  });

  test("qa row without a comment sits directly below the line", () => {
    const line = add("x", 1);
    line.qa = { status: "answered", question: "q", text: "a" };

    const { rows } = buildRows(
      textFile("a.ts", [{ header: "@@", lines: [line] }]),
    );

    expect(rows.map((row) => row.kind)).toEqual([
      "hunkHeader",
      "diffLine",
      "qa",
    ]);
  });

  test("answers never count as comments", () => {
    const line = add("a", 1);
    line.qa = { status: "answered", question: "q", text: "t" };

    expect(
      countComments([textFile("a.ts", [{ header: "@@", lines: [line] }])]),
    ).toBe(0);
  });
});

describe("clearAnswers", () => {
  test("deletes qa from every line and keeps comments", () => {
    const l1 = add("a", 1);
    l1.comment = "c1";
    l1.qa = { status: "failed", question: "q", error: "e" };
    const l2 = ctx("b", 1, 1);
    l2.qa = { status: "answered", question: "q", text: "t" };

    clearAnswers([
      textFile("one.ts", [{ header: "@@", lines: [l1] }]),
      textFile("two.ts", [{ header: "@@", lines: [l2] }]),
    ]);

    expect(l1.qa).toBeUndefined();
    expect(l2.qa).toBeUndefined();
    expect(l1.comment).toBe("c1");
  });
});

describe("annotatedLines", () => {
  test("returns hunk-ordered lines with a comment or an answer; skips bare lines", () => {
    const l1 = ctx("a", 1, 1);
    const l2 = add("b", 2);
    l1.comment = "c1";
    l2.qa = { status: "answered", question: "q", text: "t" };
    const l3 = ctx("c", 3, 3);

    const file = textFile("f.ts", [{ header: "@@", lines: [l1, l2, l3] }]);

    expect(annotatedLines(file)).toEqual([l1, l2]);
  });

  test("a binary file has no annotated lines", () => {
    expect(annotatedLines(binaryFile("f.bin"))).toEqual([]);
  });
});

describe("restoredCursor", () => {
  test("restores to the cursor line's new position", () => {
    const rows = buildRows(
      textFile("f.ts", [
        {
          header: "@@ -1,3 +1,3 @@",
          lines: [ctx("one", 1, 1), ctx("two", 2, 2), ctx("three", 3, 3)],
        },
      ]),
    ).cursorRows;

    expect(restoredCursor(rows, ctx("two", 2, 2), [1, 2, 3, 4], 1)).toBe(1);

    // An insertion above: the fresh rows show the line at newLine 3.
    const shifted = buildRows(
      textFile("f.ts", [
        {
          header: "@@ -1,3 +1,4 @@",
          lines: [
            ctx("zero", 1, 1),
            ctx("one", 2, 2),
            ctx("two", 3, 3),
            ctx("three", 4, 4),
          ],
        },
      ]),
    ).cursorRows;
    expect(restoredCursor(shifted, ctx("two", 2, 2), [2, 3, 4, 5], 0)).toBe(2);
  });

  test("a del cursor line re-matches by old number and content", () => {
    const rows = buildRows(
      textFile("f.ts", [
        {
          header: "@@ -2,2 +2,1 @@",
          lines: [del("gone", 2), ctx("kept", 3, 2)],
        },
      ]),
    ).cursorRows;

    expect(restoredCursor(rows, del("gone", 2), [null, 2], 0)).toBe(0);
    // Same number but different content: no match → clamp.
    expect(restoredCursor(rows, del("other", 2), [null, 2], 1)).toBe(1);
  });

  test("an unmatched line clamps the previous cursor into the rebuilt rows", () => {
    const rows = buildRows(
      textFile("f.ts", [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [ctx("one", 1, 1), ctx("two", 2, 2)],
        },
      ]),
    ).cursorRows;

    expect(restoredCursor(rows, undefined, [], 5)).toBe(1);
    expect(restoredCursor(rows, ctx("two", 2, 2), [1, null], 5)).toBe(1);
    expect(restoredCursor(rows, ctx("gone", 9, 9), [1, 2], 5)).toBe(1);
  });

  test("empty cursor rows restore to 0", () => {
    expect(restoredCursor([], ctx("one", 1, 1), [1], 3)).toBe(0);
  });
});
