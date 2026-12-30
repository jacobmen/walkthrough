import { describe, expect, test } from "bun:test";

import type { DiffFile, DiffLine, LineQa } from "./diff";
import {
  type LineMap,
  mapLines,
  reconcileAll,
  reconcileFile,
  type ReconcileOutcome,
} from "./sync";
import {
  add,
  binaryFile,
  ctx,
  del,
  testComment,
  textFile,
} from "./test-fixtures";

/** Narrows a reconcile outcome so tests can read the text file's hunks. */
function asText(outcome: ReconcileOutcome): {
  readonly file: Extract<DiffFile, { kind: "text" }>;
  readonly lineMap: LineMap;
  readonly dropped: readonly DiffLine[];
} {
  if (outcome.file.kind !== "text") {
    throw new Error("expected a text file");
  }
  return {
    file: outcome.file,
    lineMap: outcome.lineMap,
    dropped: outcome.dropped,
  };
}

describe("mapLines", () => {
  test("identity edit maps every line to itself", () => {
    expect(mapLines("a\nb\n", "a\nb\n")).toEqual([1, 2, 3]);
  });

  test("insertion above shifts positions down", () => {
    expect(mapLines("one\ntwo\n", "zero\none\ntwo\n")).toEqual([2, 3, 4]);
  });

  test("deleted middle line maps to null", () => {
    // Both texts end in "\n", so the trailing "" is a common 4th line.
    expect(mapLines("one\ntwo\nthree\n", "one\nthree\n")).toEqual([
      1,
      null,
      2,
      3,
    ]);
  });

  test("edit beyond the line budget maps everything to null", () => {
    const oldText = Array.from({ length: 2000 }, () => "a").join("\n");
    const newText = Array.from({ length: 2000 }, () => "b").join("\n");

    expect(mapLines(oldText, newText)).toEqual(
      Array.from({ length: 2000 }, () => null),
    );
  });
});

describe("reconcileFile", () => {
  test("annotation follows its line after an insertion above", () => {
    const line = ctx("one", 1, 1, { comment: "keep me" });
    const old = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [line, ctx("two", 2, 2)],
        },
      ],
      "one\ntwo\n",
    );
    const fresh = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,3 +1,3 @@",
          lines: [ctx("zero", 1, 1), ctx("one", 2, 2), ctx("two", 3, 3)],
        },
      ],
      "zero\none\ntwo\n",
    );

    const outcome = asText(reconcileFile(old, fresh));

    expect(outcome.dropped).toEqual([]);
    expect([...outcome.lineMap]).toEqual([2, 3, 4]);

    const moved = outcome.file.hunks[0]!.lines[1]!;

    expect(moved).not.toBe(fresh.hunks[0]!.lines[1]!);
    expect(moved.comment?.text).toBe("keep me");
    expect(outcome.file.hunks[0]!.lines[0]!).toBe(fresh.hunks[0]!.lines[0]!);
  });

  test("a deleted annotated line drops", () => {
    const line = add("two", 2, { comment: "gone" });
    const old = textFile(
      "f.ts",
      [{ header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), line] }],
      "one\ntwo\n",
    );
    const fresh = textFile(
      "f.ts",
      [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("one", 1, 1)] }],
      "one\n",
    );

    const outcome = reconcileFile(old, fresh);

    expect(outcome.dropped).toEqual([line]);
    expect(outcome.file).toBe(fresh);
  });

  test("content edited in place drops", () => {
    const line = ctx("two", 2, 2, { comment: "stale" });
    const old = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [ctx("one", 1, 1), line],
        },
      ],
      "one\ntwo\n",
    );
    const fresh = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [ctx("one", 1, 1), ctx("TWO", 2, 2)],
        },
      ],
      "one\nTWO\n",
    );

    const outcome = reconcileFile(old, fresh);

    expect(outcome.dropped).toEqual([line]);
    expect(outcome.file).toBe(fresh);
  });

  test("a del annotation survives a persisting deletion", () => {
    const line = del("removed", 3, { comment: "still relevant" });
    const old = textFile(
      "f.ts",
      [
        {
          header: "@@ -4,2 +1,1 @@",
          lines: [line, ctx("kept", 4, 2)],
        },
      ],
      "one\ntwo\nkept\n",
    );
    const fresh = textFile(
      "f.ts",
      [
        {
          header: "@@ -3,1 +2,1 @@",
          lines: [del("removed", 3), ctx("kept", 4, 2)],
        },
      ],
      "one\ntwo\nkept\n",
    );

    const outcome = asText(reconcileFile(old, fresh));

    expect(outcome.dropped).toEqual([]);
    expect(outcome.file.hunks[0]!.lines[0]!).not.toBe(
      fresh.hunks[0]!.lines[0]!,
    );
    expect(outcome.file.hunks[0]!.lines[0]!.comment?.text).toBe(
      "still relevant",
    );
  });

  test("a del annotation reattaches to the restored context line", () => {
    const line = del("removed", 3, { comment: "back" });
    const old = textFile(
      "f.ts",
      [{ header: "@@ -3,1 +1,1 @@", lines: [line] }],
      "one\ntwo\n",
    );
    const fresh = textFile(
      "f.ts",
      [{ header: "@@ -3,1 +3,1 @@", lines: [ctx("removed", 3, 3)] }],
      "one\ntwo\nremoved\n",
    );

    const outcome = asText(reconcileFile(old, fresh));

    expect(outcome.dropped).toEqual([]);
    expect(outcome.file.hunks[0]!.lines[0]!.comment?.text).toBe("back");
  });

  test("a line outside all fresh hunks drops", () => {
    const line = ctx("unrelated", 40, 40, { comment: "offscreen" });
    const old = textFile(
      "f.ts",
      [{ header: "@@ -40,1 +40,1 @@", lines: [line] }],
      "unrelated\n",
    );
    const fresh = textFile(
      "f.ts",
      [{ header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), add("two", 2)] }],
      "one\ntwo\n",
    );

    const outcome = reconcileFile(old, fresh);

    expect(outcome.dropped).toEqual([line]);
    expect(outcome.file).toBe(fresh);
  });

  test("comment and qa travel together as one unit", () => {
    const qa: LineQa = {
      status: "answered",
      question: "why?",
      text: "because",
    };
    const line = add("beta", 2, { comment: "note", qa });
    const old = textFile(
      "f.ts",
      [{ header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), line] }],
      "one\nbeta\n",
    );
    const fresh = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [ctx("one", 1, 1), add("beta", 2)],
        },
      ],
      "one\nbeta\n",
    );

    const outcome = asText(reconcileFile(old, fresh));

    expect(outcome.dropped).toEqual([]);

    const target = outcome.file.hunks[0]!.lines[1]!;

    expect(target).not.toBe(fresh.hunks[0]!.lines[1]!);
    expect(target.comment?.text).toBe("note");
    expect(target.qa).toBe(qa);
  });

  test("a file comment carries onto the unchanged fresh file", () => {
    const old = {
      ...textFile(
        "f.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("one", 1, 1)] }],
        "one\n",
      ),
      comment: testComment("file note"),
    };
    const fresh = textFile(
      "f.ts",
      [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("one", 1, 1)] }],
      "one\n",
    );

    const outcome = reconcileFile(old, fresh);

    expect(outcome.file).not.toBe(fresh);
    expect(outcome.file.comment?.text).toBe("file note");
    expect(outcome.dropped).toEqual([]);
  });

  test("a file comment carries across a moved line", () => {
    const old = {
      ...textFile(
        "f.ts",
        [
          {
            header: "@@ -1,2 +1,2 @@",
            lines: [ctx("one", 1, 1), ctx("two", 2, 2)],
          },
        ],
        "one\ntwo\n",
      ),
      comment: testComment("file note"),
    };
    const fresh = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,3 +1,3 @@",
          lines: [ctx("zero", 1, 1), ctx("one", 2, 2), ctx("two", 3, 3)],
        },
      ],
      "zero\none\ntwo\n",
    );

    const outcome = reconcileFile(old, fresh);

    expect(outcome.file.comment?.text).toBe("file note");
  });

  test("a file comment survives a text-to-binary transition; line comments drop", () => {
    const line = ctx("one", 1, 1, { comment: "line note" });
    const old = {
      ...textFile(
        "f.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [line] }],
        "one\n",
      ),
      comment: testComment("file note"),
    };
    const fresh = binaryFile("f.bin");

    const outcome = reconcileFile(old, fresh);

    expect(outcome.file.kind).toBe("binary");
    expect(outcome.file.comment?.text).toBe("file note");
    expect(outcome.dropped).toEqual([line]);
  });

  test("a fresh binary file drops every annotation", () => {
    const line = ctx("one", 1, 1, { comment: "note" });
    const old = textFile(
      "f.ts",
      [{ header: "@@ -1,1 +1,1 @@", lines: [line] }],
      "one\n",
    );
    const fresh = binaryFile("f.bin");

    const outcome = reconcileFile(old, fresh);

    expect(outcome.dropped).toEqual([line]);
    expect(outcome.file).toBe(fresh);
    expect([...outcome.lineMap]).toEqual([null, 1]);
  });

  test("duplicate content resolves by mapped position", () => {
    const first = ctx("}", 1, 1, { comment: "c1" });
    const second = ctx("}", 3, 3, { comment: "c2" });
    const old = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,4 +1,4 @@",
          lines: [first, ctx("b", 2, 2), second, ctx("d", 4, 4)],
        },
      ],
      "}\nb\n}\nd\n",
    );
    const fresh = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,4 +1,4 @@",
          lines: [
            ctx("}", 1, 1),
            ctx("b", 2, 2),
            ctx("}", 3, 3),
            ctx("d", 4, 4),
          ],
        },
      ],
      "}\nb\n}\nd\n",
    );

    const outcome = asText(reconcileFile(old, fresh));

    expect(outcome.dropped).toEqual([]);
    expect(outcome.file.hunks[0]!.lines[0]!.comment?.text).toBe("c1");
    expect(outcome.file.hunks[0]!.lines[2]!.comment?.text).toBe("c2");
  });

  test("a contested target goes to the earlier annotation; the later drops untouched", () => {
    // Old worktree "C\nX\n": the pre-edit diff read it as del(oldLine 1) and
    // Context(oldLine 2 → newLine 1). After the edit the file is "C\nX\n", so
    // the fresh diff holds one shared context(oldLine 1, newLine 1) line.
    const first = del("C", 1, { comment: "c1" });
    const second = ctx("C", 2, 1, { comment: "c2" });
    const old = textFile(
      "f.ts",
      [
        {
          header: "@@ -2,3 +1,2 @@",
          lines: [first, second, add("X", 2)],
        },
      ],
      "C\nX\n",
    );
    const fresh = textFile(
      "f.ts",
      [{ header: "@@ -1,2 +1,2 @@", lines: [ctx("C", 1, 1), add("X", 2)] }],
      "C\nX\n",
    );

    const outcome = asText(reconcileFile(old, fresh));

    expect(outcome.file.hunks[0]!.lines[0]!.comment?.text).toBe("c1");
    expect(outcome.dropped).toEqual([second]);
    expect(second.comment?.text).toBe("c2");
    expect(outcome.file.hunks[0]!.lines[1]!).toBe(fresh.hunks[0]!.lines[1]!);
  });

  test("an asking qa on a moved line survives into the fresh tree", () => {
    const qa: LineQa = { status: "asking", question: "why?", text: "" };
    const line = add("beta", 2, { qa });
    const old = textFile(
      "f.ts",
      [{ header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), line] }],
      "one\nbeta\n",
    );
    const fresh = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,2 +1,3 @@",
          lines: [ctx("one", 1, 1), add("extra", 2), add("beta", 3)],
        },
      ],
      "one\nextra\nbeta\n",
    );

    const outcome = asText(reconcileFile(old, fresh));

    expect(outcome.dropped).toEqual([]);

    const moved = outcome.file.hunks[0]!.lines[2]!;

    expect(moved).not.toBe(fresh.hunks[0]!.lines[2]!);
    expect(moved.qa).toBe(qa);
    expect([...outcome.lineMap]).toEqual([1, 3, 4]);
  });

  test("empty worktree text on either side drops every annotation", () => {
    const qa: LineQa = {
      status: "answered",
      question: "why?",
      text: "because",
    };
    const annotated = ctx("one", 1, 1, { comment: "note", qa });
    const old = textFile(
      "f.ts",
      [{ header: "@@ -1,1 +1,1 @@", lines: [annotated] }],
      "",
    );
    const fresh = textFile(
      "f.ts",
      [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("one", 1, 1)] }],
      "one\n",
    );

    const outcome = reconcileFile(old, fresh);

    expect(outcome.dropped).toEqual([annotated]);
    expect(outcome.file).toBe(fresh);
    expect([...outcome.lineMap]).toEqual([2]);
  });

  test("an unannotated file still carries its line map", () => {
    const old = textFile(
      "f.ts",
      [{ header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1)] }],
      "one\ntwo\n",
    );
    const fresh = textFile(
      "f.ts",
      [{ header: "@@ -1,3 +1,3 @@", lines: [ctx("one", 1, 1), add("x", 2)] }],
      "one\ntwo\nx\n",
    );

    const outcome = reconcileFile(old, fresh);

    expect(outcome.dropped).toEqual([]);
    expect([...outcome.lineMap]).toEqual([1, 2, 4]);
  });
});

describe("reconcileAll", () => {
  test("missing fresh file lands in removed with its annotated lines", () => {
    const line = ctx("k", 1, 1, { comment: "note" });
    const current = [
      textFile("a.ts", [{ header: "@@ -1,1 +1,1 @@", lines: [line] }], "k\n"),
      textFile(
        "b.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("m", 1, 1)] }],
        "m\n",
      ),
    ];
    const fresh = [
      textFile(
        "b.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("m", 1, 1)] }],
        "m\n",
      ),
    ];

    const outcome = reconcileAll(current, fresh);

    expect(outcome.reconciled.map((r) => r.file.path)).toEqual(["b.ts"]);
    expect(outcome.removed).toEqual([{ path: "a.ts", annotated: [line] }]);
    expect(outcome.added).toEqual([]);
    expect(outcome.dropped).toEqual([]);
  });

  test("a file comment carries onto the reconciled file", () => {
    const old = {
      ...textFile(
        "a.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("k", 1, 1)] }],
        "k\n",
      ),
      comment: testComment("file note"),
    };
    const fresh = [
      textFile(
        "a.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("k", 1, 1)] }],
        "k\n",
      ),
    ];

    const outcome = reconcileAll([old], fresh);

    expect(outcome.reconciled[0]!.file.comment?.text).toBe("file note");
  });

  test("fresh-only file lands in added and dropped lines carry their path", () => {
    const stale = ctx("k", 1, 1, { comment: "note" });
    const current = [
      textFile("a.ts", [{ header: "@@ -1,1 +1,1 @@", lines: [stale] }], "k\n"),
    ];
    const fresh = [
      textFile(
        "a.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("Z", 1, 1)] }],
        "Z\n",
      ),
      textFile(
        "new.ts",
        [{ header: "@@ -0,0 +1,1 @@", lines: [add("brand new", 1)] }],
        "brand new\n",
      ),
    ];

    const outcome = reconcileAll(current, fresh);

    expect(outcome.added.map((f) => f.path)).toEqual(["new.ts"]);
    expect(outcome.removed).toEqual([]);
    expect(outcome.dropped).toEqual([{ path: "a.ts", line: stale }]);
  });

  test("reconciled keeps current order and pairs each file with its map", () => {
    const current = [
      textFile(
        "a.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("a1", 1, 1)] }],
        "a1\n",
      ),
      textFile(
        "b.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("b1", 1, 1)] }],
        "b1\n",
      ),
    ];
    const fresh = [
      textFile(
        "b.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("b1", 1, 1)] }],
        "b1\n",
      ),
      textFile(
        "a.ts",
        [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("a1", 1, 1)] }],
        "a1\n",
      ),
    ];

    const outcome = reconcileAll(current, fresh);

    expect(outcome.reconciled.map((r) => r.file.path)).toEqual([
      "a.ts",
      "b.ts",
    ]);

    for (const r of outcome.reconciled) {
      expect(r.lineMap.length).toBeGreaterThan(0);
    }
  });
});
