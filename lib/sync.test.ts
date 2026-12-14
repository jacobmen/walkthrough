import { describe, expect, test } from "bun:test";

import type { DiffFile, DiffLine, LineQa } from "./diff";
import {
  type LineMove,
  mapLines,
  reconcileFile,
  type ReconcileOutcome,
} from "./sync";
import { add, binaryFile, ctx, del, textFile } from "./test-fixtures";

type TextFile = Extract<DiffFile, { kind: "text" }>;

/** Narrows a reconcile outcome so tests can read the text file's hunks. */
function asText(outcome: ReconcileOutcome): {
  readonly reconciledFile: TextFile;
  readonly moves: readonly LineMove[];
  readonly dropped: readonly DiffLine[];
} {
  const { reconciledFile, moves, dropped } = outcome;
  if (reconciledFile.kind !== "text") {
    throw new Error("expected a text file");
  }
  return { reconciledFile, moves, dropped };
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
    const fresh = textFile("f.ts", [
      {
        header: "@@ -1,3 +1,3 @@",
        lines: [ctx("zero", 1, 1), ctx("one", 2, 2), ctx("two", 3, 3)],
      },
    ]);

    const outcome = asText(reconcileFile([line], [2, 3, 4], fresh));

    expect(outcome.dropped).toEqual([]);

    const moved = outcome.moves[0]!;

    expect(moved.from).toBe(line);
    expect(moved.to).toBe(outcome.reconciledFile.hunks[0]!.lines[1]!);
    expect(moved.to.comment).toBe("keep me");
    expect(outcome.reconciledFile.hunks[0]!.lines[0]!).toBe(
      fresh.hunks[0]!.lines[0]!,
    );
    expect(outcome.reconciledFile.hunks[0]!.lines[1]!).not.toBe(
      fresh.hunks[0]!.lines[1]!,
    );
  });

  test("a deleted annotated line drops", () => {
    const line = add("two", 2, { comment: "gone" });
    const fresh = textFile("f.ts", [
      { header: "@@ -1,2 +1,1 @@", lines: [ctx("one", 1, 1)] },
    ]);

    const outcome = reconcileFile([line], [1, null], fresh);

    expect(outcome.moves).toEqual([]);
    expect(outcome.dropped).toEqual([line]);
    expect(outcome.reconciledFile).toBe(fresh);
  });

  test("content edited in place drops", () => {
    const line = ctx("two", 2, 2, { comment: "stale" });
    const fresh = textFile("f.ts", [
      {
        header: "@@ -1,2 +1,2 @@",
        lines: [ctx("one", 1, 1), ctx("TWO", 2, 2)],
      },
    ]);

    const outcome = reconcileFile([line], [1, 2], fresh);

    expect(outcome.moves).toEqual([]);
    expect(outcome.dropped).toEqual([line]);
    expect(outcome.reconciledFile).toBe(fresh);
  });

  test("a del annotation survives a persisting deletion", () => {
    const line = del("removed", 3, { comment: "still relevant" });
    const fresh = textFile("f.ts", [
      {
        header: "@@ -3,1 +2,1 @@",
        lines: [del("removed", 3), ctx("kept", 4, 2)],
      },
    ]);

    const outcome = asText(reconcileFile([line], [null], fresh));

    expect(outcome.dropped).toEqual([]);
    expect(outcome.moves[0]!.to).toBe(
      outcome.reconciledFile.hunks[0]!.lines[0]!,
    );
    expect(outcome.reconciledFile.hunks[0]!.lines[0]!.comment).toBe(
      "still relevant",
    );
  });

  test("a del annotation reattaches to the restored context line", () => {
    const line = del("removed", 3, { comment: "back" });
    const fresh = textFile("f.ts", [
      { header: "@@ -3,1 +3,1 @@", lines: [ctx("removed", 3, 3)] },
    ]);

    const outcome = asText(reconcileFile([line], [3], fresh));

    expect(outcome.dropped).toEqual([]);
    expect(outcome.moves[0]!.to).toBe(
      outcome.reconciledFile.hunks[0]!.lines[0]!,
    );
    expect(outcome.reconciledFile.hunks[0]!.lines[0]!.comment).toBe("back");
  });

  test("a line outside all fresh hunks drops", () => {
    const line = ctx("unrelated", 40, 40, { comment: "offscreen" });
    const fresh = textFile("f.ts", [
      { header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), add("two", 2)] },
    ]);

    const outcome = reconcileFile([line], [40], fresh);

    expect(outcome.moves).toEqual([]);
    expect(outcome.dropped).toEqual([line]);
    expect(outcome.reconciledFile).toBe(fresh);
  });

  test("comment and qa travel together as one unit", () => {
    const qa: LineQa = {
      status: "answered",
      question: "why?",
      text: "because",
    };
    const line = add("beta", 2, { comment: "note", qa });
    const fresh = textFile("f.ts", [
      { header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), add("beta", 2)] },
    ]);

    const outcome = asText(reconcileFile([line], [1, 2], fresh));

    expect(outcome.dropped).toEqual([]);

    const target = outcome.moves[0]!.to;

    expect(target).toBe(outcome.reconciledFile.hunks[0]!.lines[1]!);
    expect(target.comment).toBe("note");
    expect(target.qa).toBe(qa);
  });

  test("a fresh binary file drops every annotation", () => {
    const line = ctx("one", 1, 1, { comment: "note" });
    const fresh = binaryFile("f.bin");

    const outcome = reconcileFile([line], [1], fresh);

    expect(outcome.moves).toEqual([]);
    expect(outcome.dropped).toEqual([line]);
    expect(outcome.reconciledFile).toBe(fresh);
  });

  test("duplicate content resolves by mapped position", () => {
    const first = ctx("}", 1, 1, { comment: "c1" });
    const second = ctx("}", 3, 3, { comment: "c2" });
    const fresh = textFile("f.ts", [
      {
        header: "@@ -1,4 +1,4 @@",
        lines: [ctx("}", 1, 1), ctx("b", 2, 2), ctx("}", 3, 3), ctx("d", 4, 4)],
      },
    ]);

    const outcome = asText(reconcileFile([first, second], [1, 2, 3, 4], fresh));

    expect(outcome.dropped).toEqual([]);
    expect(outcome.moves.map((m) => m.from)).toEqual([first, second]);
    expect(outcome.reconciledFile.hunks[0]!.lines[0]!.comment).toBe("c1");
    expect(outcome.reconciledFile.hunks[0]!.lines[2]!.comment).toBe("c2");
  });

  test("a contested target goes to the earlier annotation; the later drops untouched", () => {
    // Old worktree "C\nC\n": the pre-edit diff read it as del(oldLine 1) and
    // Context(oldLine 2 → newLine 1). After the edit the file is "C\nX\n", so
    // The fresh diff holds one shared context(oldLine 1, newLine 1) line.
    const first = del("C", 1, { comment: "c1" });
    const second = ctx("C", 2, 1, { comment: "c2" });
    const fresh = textFile("f.ts", [
      { header: "@@ -1,2 +1,2 @@", lines: [ctx("C", 1, 1), add("X", 2)] },
    ]);

    const outcome = asText(reconcileFile([first, second], [1, null], fresh));

    expect(outcome.moves[0]!.from).toBe(first);
    expect(outcome.moves[0]!.to).toBe(
      outcome.reconciledFile.hunks[0]!.lines[0]!,
    );
    expect(outcome.reconciledFile.hunks[0]!.lines[0]!.comment).toBe("c1");
    expect(outcome.dropped).toEqual([second]);
    expect(second.comment).toBe("c2");
    expect(outcome.reconciledFile.hunks[0]!.lines[1]!).toBe(
      fresh.hunks[0]!.lines[1]!,
    );
  });

  test("an asking qa on a moved line survives into the fresh tree", () => {
    const qa: LineQa = { status: "asking", question: "why?", text: "" };
    const line = add("beta", 2, { qa });
    const fresh = textFile("f.ts", [
      {
        header: "@@ -1,2 +1,3 @@",
        lines: [ctx("one", 1, 1), add("extra", 2), add("beta", 3)],
      },
    ]);

    const outcome = asText(reconcileFile([line], [1, 3, 4], fresh));

    expect(outcome.dropped).toEqual([]);

    const moved = outcome.moves[0]!.to;

    expect(moved).toBe(outcome.reconciledFile.hunks[0]!.lines[2]!);
    expect(moved.qa).toBe(qa);
  });
});
