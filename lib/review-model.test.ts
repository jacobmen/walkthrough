import { describe, expect, test } from "bun:test";

import {
  type DiffFile,
  type DiffLine,
  diffLineNumber,
  type LineQa,
} from "./diff";
import {
  annotatedLines,
  askingStates,
  buildRows,
  countComments,
  gutterWidths,
  type LineCounts,
  lineCounts,
  moveCursor,
  restoredCursor,
  retargetQa,
  setComment,
  setFileComment,
  setLineQa,
  stripAnswers,
  stripComments,
} from "./review-model";
import {
  add,
  binaryFile,
  ctx,
  del,
  testComment,
  textFile,
} from "./test-fixtures";

describe("lineCounts", () => {
  function hunk(lines: readonly DiffLine[]): {
    header: string;
    lines: readonly DiffLine[];
  } {
    return { header: "@@", lines };
  }

  test("pure-add hunk → added only", () => {
    const file = textFile("f.ts", [hunk([add("a", 1), add("b", 2)])]);

    expect(lineCounts(file)).toEqual({ added: 2, modified: 0, deleted: 0 });
  });

  test("pure-delete hunk → deleted only", () => {
    const file = textFile("f.ts", [hunk([del("a", 1), del("b", 2)])]);

    expect(lineCounts(file)).toEqual({ added: 0, modified: 0, deleted: 2 });
  });

  test("balanced 2 del / 2 add → modified 2", () => {
    const file = textFile("f.ts", [
      hunk([del("a", 1), del("b", 2), add("x", 1), add("y", 2)]),
    ]);

    expect(lineCounts(file)).toEqual({ added: 0, modified: 2, deleted: 0 });
  });

  test("3 del / 1 add → modified 1, deleted 2", () => {
    const file = textFile("f.ts", [
      hunk([del("a", 1), del("b", 2), del("c", 3), add("x", 1)]),
    ]);

    expect(lineCounts(file)).toEqual({ added: 0, modified: 1, deleted: 2 });
  });

  test("1 del / 3 add → modified 1, added 2", () => {
    const file = textFile("f.ts", [
      hunk([del("a", 1), add("x", 1), add("y", 2), add("z", 3)]),
    ]);

    expect(lineCounts(file)).toEqual({ added: 2, modified: 1, deleted: 0 });
  });

  test("dels/adds separated by context still pair within one hunk", () => {
    const file = textFile("f.ts", [
      hunk([del("A", 1), ctx("c", 2, 2), del("B", 3), add("X", 3)]),
    ]);

    expect(lineCounts(file)).toEqual({ added: 0, modified: 1, deleted: 1 });
  });

  test("multiple hunks accumulate", () => {
    const file = textFile("f.ts", [
      hunk([del("a", 1), add("x", 1)]),
      hunk([add("y", 5), add("z", 6)]),
      hunk([del("b", 9), del("c", 10), add("w", 9)]),
    ]);

    expect(lineCounts(file)).toEqual({ added: 2, modified: 2, deleted: 1 });
  });

  test("binary file → zeros", () => {
    expect(lineCounts(binaryFile("img.png"))).toEqual({
      added: 0,
      modified: 0,
      deleted: 0,
    });
  });

  test("buildRows returns counts matching lineCounts", () => {
    const file = textFile("f.ts", [
      hunk([del("a", 1), ctx("c", 2, 2), add("x", 3), add("y", 4)]),
    ]);
    const expected: LineCounts = lineCounts(file);

    expect(buildRows(file).counts).toEqual(expected);
  });
});

function lineAt(
  files: readonly DiffFile[],
  fileIndex: number,
  hunkIndex: number,
  lineIndex: number,
): DiffLine {
  const file = files[fileIndex]!;
  if (file.kind !== "text") {
    throw new Error(`files[${fileIndex}] is not a text file`);
  }
  return file.hunks[hunkIndex]!.lines[lineIndex]!;
}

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
    const l1 = add("alpha", 1, { comment: "c1" });
    const l2 = add("beta", 2);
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

  test("file comment → annotation row before the first hunk header, outside the cursor", () => {
    const l1 = add("x", 1);
    const file = {
      ...textFile("f.ts", [{ header: "@@", lines: [l1] }]),
      comment: testComment("file note"),
    };

    const { rows, cursorRows } = buildRows(file);

    expect(rows).toEqual([
      { kind: "annotation", text: "file note" },
      { kind: "hunkHeader", header: "@@" },
      { kind: "diffLine", line: l1 },
    ]);
    expect(cursorRows).toEqual([
      { rowIndex: 2, row: { kind: "diffLine", line: l1 } },
    ]);
  });

  test("binary file comment → annotation row after the placeholder, no cursor rows", () => {
    const file = {
      ...binaryFile("img.png"),
      comment: testComment("rebuilt asset"),
    };

    const { rows, cursorRows } = buildRows(file);

    expect(rows).toEqual([
      { kind: "placeholder" },
      { kind: "annotation", text: "rebuilt asset" },
    ]);
    expect(cursorRows).toEqual([]);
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
    const l1 = add("x", 1, { comment: "one" });
    const l2 = del("y", 2, { comment: "two" });
    const l3 = ctx("z", 3, 3);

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

  test("file comments count for both kinds on top of line comments", () => {
    const l = add("x", 1, { comment: "line" });
    const text = {
      ...textFile("a.ts", [{ header: "@@", lines: [l] }]),
      comment: testComment("file"),
    };
    const bin = { ...binaryFile("b.png"), comment: testComment("asset") };

    expect(countComments([text, bin])).toBe(3);
  });
});

describe("setComment", () => {
  test("replaces the matched line with a commented copy", () => {
    const targets = [add("a", 1), del("b", 2), ctx("c", 3, 3)];

    for (const target of targets) {
      const files = [textFile("a.ts", [{ header: "@@", lines: [target] }])];

      const next = setComment(files, target, testComment("note"));

      expect(lineAt(next, 0, 0, 0).comment?.text).toBe("note");
    }
  });

  test("untouched lines pass through by reference; the changed line is new", () => {
    const untouched = ctx("a", 1, 1);
    const target = add("b", 2);
    const files = [
      textFile("one.ts", [{ header: "@@", lines: [untouched] }]),
      textFile("two.ts", [{ header: "@@", lines: [target] }]),
    ];

    const next = setComment(files, target, testComment("note"));
    const updated = lineAt(next, 1, 0, 0);

    expect(next[0]).toBe(files[0]);
    expect(lineAt(next, 0, 0, 0)).toBe(untouched);
    expect(updated).not.toBe(target);
    expect(updated.comment?.text).toBe("note");
  });

  test("an undefined comment omits the key entirely", () => {
    const target = ctx("a", 1, 1, { comment: "old" });
    const files = [textFile("a.ts", [{ header: "@@", lines: [target] }])];

    const next = setComment(files, target, undefined);

    const updated = lineAt(next, 0, 0, 0);

    expect(!("comment" in updated)).toBe(true);
    expect(updated.content).toBe("a");
    expect(diffLineNumber(updated)).toBe(1);
  });

  test("a line that streams a qa keeps the same qa object when commented", () => {
    const streaming: LineQa = {
      status: "asking",
      question: "why?",
      text: "par",
    };
    const target = add("a", 1, { qa: streaming });
    const files = [textFile("a.ts", [{ header: "@@", lines: [target] }])];

    const next = setComment(files, target, testComment("note"));

    const updated = lineAt(next, 0, 0, 0);

    expect(updated.comment?.text).toBe("note");
    expect(updated.qa).toBe(streaming);
  });

  test("no matching line → the input array is returned as-is", () => {
    const files = [
      textFile("a.ts", [{ header: "@@", lines: [ctx("a", 1, 1)] }]),
    ];
    const notInTree = add("absent", 1);

    expect(setComment(files, notInTree, testComment("note"))).toBe(files);
  });
});

describe("setFileComment", () => {
  test("sets the comment on the matched file by identity", () => {
    const target = textFile("a.ts", [
      { header: "@@", lines: [ctx("x", 1, 1)] },
    ]);
    const other = binaryFile("b.png");
    const files = [target, other];

    const next = setFileComment(files, target, testComment("note"));

    expect(next[0]).not.toBe(target);
    expect(next[0]!.comment?.text).toBe("note");
    expect(next[1]).toBe(other);
  });

  test("clears with undefined and omits the key entirely", () => {
    const target = {
      ...textFile("a.ts", [{ header: "@@", lines: [ctx("x", 1, 1)] }]),
      comment: testComment("old"),
    };

    const next = setFileComment([target], target, undefined);

    expect(!("comment" in next[0]!)).toBe(true);
  });

  test("a file that is not in the tree → the input array is returned as-is", () => {
    const files = [
      textFile("a.ts", [{ header: "@@", lines: [ctx("x", 1, 1)] }]),
    ];
    const stranger = textFile("absent.ts", []);

    expect(setFileComment(files, stranger, testComment("note"))).toBe(files);
  });

  test("works for binary files", () => {
    const target = binaryFile("logo.png");

    const next = setFileComment([target], target, testComment("regenerated"));

    expect(next[0]!.comment?.text).toBe("regenerated");
  });
});

describe("setLineQa", () => {
  test("replaces the matched line with a copy carrying the qa", () => {
    const target = add("a", 1);
    const files = [textFile("a.ts", [{ header: "@@", lines: [target] }])];

    const answered: LineQa = { status: "answered", question: "q", text: "t" };
    const next = setLineQa(files, target, answered);

    const updated = lineAt(next, 0, 0, 0);

    expect(updated.qa).toBe(answered);
    expect(updated).not.toBe(target);
  });

  test("an undefined qa omits the key entirely", () => {
    const target = ctx("a", 1, 1, {
      qa: { status: "failed", question: "q", error: "e" },
    });
    const files = [textFile("a.ts", [{ header: "@@", lines: [target] }])];

    const next = setLineQa(files, target, undefined);

    const updated = lineAt(next, 0, 0, 0);

    expect(!("qa" in updated)).toBe(true);
    expect(updated.content).toBe("a");
    expect(diffLineNumber(updated)).toBe(1);
  });
});

describe("retargetQa", () => {
  test("swaps a matching qa object for the next one on its line", () => {
    const stale: LineQa = { status: "asking", question: "why?", text: "par" };
    const target = add("a", 1, { qa: stale });
    const files = [textFile("a.ts", [{ header: "@@", lines: [target] }])];

    const next: LineQa = {
      status: "asking",
      question: "why?",
      text: "partial answer",
    };

    const after = retargetQa(files, stale, next);

    const updated = lineAt(after, 0, 0, 0);

    expect(updated.qa).toBe(next);
    expect(updated).not.toBe(target);
  });

  test("an unknown previous state no-ops: the input array is returned as-is", () => {
    const target = add("a", 1, {
      qa: { status: "asking", question: "why?", text: "" },
    });
    const files = [textFile("a.ts", [{ header: "@@", lines: [target] }])];

    const stranger: LineQa = {
      status: "asking",
      question: "why?",
      text: "not in the tree",
    };

    const next: LineQa = {
      status: "answered",
      question: "why?",
      text: "done",
    };

    expect(retargetQa(files, stranger, next)).toBe(files);
  });
});

describe("stripComments", () => {
  test("removes every comment, leaves content and numbers untouched", () => {
    const l1 = add("a", 1, { comment: "one" });
    const l2 = ctx("b", 2, 2);
    const l3 = del("c", 3, { comment: "three" });

    const files = [
      textFile("a.ts", [
        { header: "@@", lines: [l1] },
        { header: "@@", lines: [l2] },
      ]),
      binaryFile("b.png"),
      textFile("c.ts", [{ header: "@@", lines: [l3] }]),
    ];

    const stripped = stripComments(files);
    const first = lineAt(stripped, 0, 0, 0);
    const third = lineAt(stripped, 2, 0, 0);

    expect(countComments(stripped)).toBe(0);
    expect(!("comment" in first)).toBe(true);
    expect(first.content).toBe("a");
    expect(diffLineNumber(first)).toBe(1);
    expect(lineAt(stripped, 0, 1, 0)).toBe(l2);
    expect(third.content).toBe("c");
    expect(diffLineNumber(third)).toBe(3);
  });

  test("removes file comments and line comments together", () => {
    const l = add("a", 1, { comment: "line" });
    const text = {
      ...textFile("a.ts", [{ header: "@@", lines: [l] }]),
      comment: testComment("file"),
    };
    const bin = { ...binaryFile("b.png"), comment: testComment("asset") };

    const stripped = stripComments([text, bin]);

    expect(countComments(stripped)).toBe(0);
    expect(!("comment" in stripped[0]!)).toBe(true);
    expect(!("comment" in stripped[1]!)).toBe(true);
  });
});

describe("stripAnswers", () => {
  test("deletes qa from every line and keeps comments", () => {
    const l1 = add("a", 1, {
      comment: "c1",
      qa: { status: "failed", question: "q", error: "e" },
    });
    const l2 = ctx("b", 1, 1, {
      qa: { status: "answered", question: "q", text: "t" },
    });

    const stripped = stripAnswers([
      textFile("one.ts", [{ header: "@@", lines: [l1] }]),
      textFile("two.ts", [{ header: "@@", lines: [l2] }]),
    ]);

    const first = lineAt(stripped, 0, 0, 0);
    const second = lineAt(stripped, 1, 0, 0);

    expect(!("qa" in first)).toBe(true);
    expect(first.comment?.text).toBe("c1");
    expect(!("qa" in second)).toBe(true);
  });
});

describe("qa rows", () => {
  test("qa row sits after the annotation row when both exist", () => {
    const qa: LineQa = { status: "asking", question: "q", text: "" };
    const line = add("x", 1, { comment: "note", qa });

    const { rows } = buildRows(
      textFile("a.ts", [{ header: "@@", lines: [line] }]),
    );

    expect(rows).toEqual([
      { kind: "hunkHeader", header: "@@" },
      { kind: "diffLine", line },
      { kind: "annotation", text: "note" },
      { kind: "qa", qa },
    ]);
  });

  test("qa row without a comment sits directly below the line", () => {
    const line = add("x", 1, {
      qa: { status: "answered", question: "q", text: "a" },
    });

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
    const line = add("a", 1, {
      qa: { status: "answered", question: "q", text: "t" },
    });

    expect(
      countComments([textFile("a.ts", [{ header: "@@", lines: [line] }])]),
    ).toBe(0);
  });
});

describe("annotatedLines", () => {
  test("returns hunk-ordered lines with a comment or an answer; skips bare lines", () => {
    const l1 = ctx("a", 1, 1, { comment: "c1" });
    const l2 = add("b", 2, {
      qa: { status: "answered", question: "q", text: "t" },
    });
    const l3 = ctx("c", 3, 3);

    const file = textFile("f.ts", [{ header: "@@", lines: [l1, l2, l3] }]);

    expect(annotatedLines(file)).toEqual([l1, l2]);
  });

  test("a binary file has no annotated lines", () => {
    expect(annotatedLines(binaryFile("f.bin"))).toEqual([]);
  });
});

describe("askingStates", () => {
  test("extracts only asking states in hunk order", () => {
    const first: LineQa = { status: "asking", question: "q1", text: "" };
    const answered: LineQa = {
      status: "answered",
      question: "q2",
      text: "t",
    };
    const second: LineQa = { status: "asking", question: "q3", text: "p" };
    const failed: LineQa = { status: "failed", question: "q4", error: "e" };

    const states = askingStates([
      ctx("a", 1, 1, { qa: first }),
      add("b", 2, { qa: answered }),
      add("c", 3, { qa: second }),
      del("d", 4, { qa: failed }),
      ctx("e", 5, 5),
    ]);

    expect(states).toEqual([first, second]);
    expect(states[0]).toBe(first);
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
