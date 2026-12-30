import { describe, expect, test } from "bun:test";

import {
  buildAnnotationsPrompt,
  buildQuestionPrompt,
  numberedSource,
} from "./prompt";
import {
  add,
  binaryFile,
  ctx,
  del,
  testComment,
  textFile,
} from "./test-fixtures";

describe("buildAnnotationsPrompt", () => {
  test("no files → empty string", () => {
    expect(buildAnnotationsPrompt([])).toBe("");
  });

  test("files without comments → empty string", () => {
    const files = [
      textFile("a.ts", [{ header: "@@", lines: [ctx("x", 1, 1)] }]),
      binaryFile("logo.png"),
    ];

    expect(buildAnnotationsPrompt(files)).toBe("");
  });

  test("commented add line reports file, line number, snapshot, and comment; binary file skipped", () => {
    const line = add("console.log(1)", 3, { comment: "fix this" });
    const files = [
      textFile("diff.ts", [{ header: "@@", lines: [line] }]),
      binaryFile("logo.png"),
    ];

    const out = buildAnnotationsPrompt(files);

    expect(out).toContain("diff.ts");
    expect(out).toContain("Line 3");
    expect(out).toContain("+console.log(1)");
    expect(out).toContain("Comment: fix this");
    expect(out).not.toContain("logo.png");
  });

  test("commented del line is marked removed with a minus snapshot", () => {
    const line = del("old text", 2, { comment: "bring back" });

    const out = buildAnnotationsPrompt([
      textFile("a.ts", [{ header: "@@", lines: [line] }]),
    ]);

    expect(out).toContain("Line 2 (removed)");
    expect(out).toContain("-old text");
  });

  test("commented context line has no snapshot prefix", () => {
    const line = ctx("kept", 1, 1, { comment: "note" });

    const out = buildAnnotationsPrompt([
      textFile("a.ts", [{ header: "@@", lines: [line] }]),
    ]);

    expect(out).toContain("Line 1: kept");
  });

  test("comments from multiple files are grouped per file", () => {
    const l1 = add("a", 1, { comment: "c1" });
    const l2 = add("b", 2, { comment: "c2" });

    const out = buildAnnotationsPrompt([
      textFile("one.ts", [{ header: "@@", lines: [l1] }]),
      textFile("two.ts", [{ header: "@@", lines: [l2] }]),
    ]);

    expect(out).toContain("one.ts");
    expect(out).toContain("two.ts");
    expect(out).toContain("c1");
    expect(out).toContain("c2");
  });

  test("file-only comment → whole-file point", () => {
    const files = [
      {
        ...textFile("a.ts", [{ header: "@@", lines: [ctx("x", 1, 1)] }]),
        comment: testComment("drop this module"),
      },
    ];

    const out = buildAnnotationsPrompt(files);

    expect(out).toContain("a.ts:\n- Whole file\n  Comment: drop this module");
    expect(out).not.toContain("- Line ");
  });

  test("whole-file point precedes the file's line points", () => {
    const line = add("x", 1, { comment: "line note" });
    const files = [
      {
        ...textFile("a.ts", [{ header: "@@", lines: [line] }]),
        comment: testComment("file note"),
      },
    ];

    const out = buildAnnotationsPrompt(files);

    expect(out.indexOf("Whole file")).toBeLessThan(out.indexOf("Line 1"));
  });

  test("binary file with a comment gets its own section with no line numbers", () => {
    const out = buildAnnotationsPrompt([
      { ...binaryFile("logo.png"), comment: testComment("regenerated") },
    ]);

    expect(out).toBe(
      "Address each of the points below:\n\nlogo.png:\n- Whole file\n  Comment: regenerated\n",
    );
  });
});

describe("buildQuestionPrompt", () => {
  test("context line: exact template", () => {
    const out = buildQuestionPrompt(
      "a.ts",
      ctx("kept", 1, 1),
      "what is this?",
      "kept\nnext",
    );

    expect(out).toBe(
      [
        "Answer this question about the tagged line of code in a few short bullet points.",
        "",
        "a.ts:",
        "- Line 1: kept",
        "  Question: what is this?",
        "",
        "a.ts (current content, line numbers prepended):",
        "1 | kept",
        "2 | next",
        "",
      ].join("\n"),
    );
  });

  test("add line: plus-prefixed snapshot", () => {
    const out = buildQuestionPrompt(
      "a.ts",
      add("x = 1", 3),
      "why?",
      "one\ntwo\nx = 1\nfour",
    );

    expect(out).toContain("a.ts:");
    expect(out).toContain("- Line 3: +x = 1");
    expect(out).toContain("  Question: why?");
    expect(out).toContain("3 | x = 1");
    expect(out.endsWith("\n")).toBe(true);
  });

  test("del line: minus-prefixed snapshot marked removed", () => {
    const out = buildQuestionPrompt(
      "a.ts",
      del("gone", 2),
      "why?",
      "gone\nnew",
    );

    expect(out).toContain("- Line 2 (removed): -gone");
    expect(out).toContain("1 | gone");
  });
});

describe("numberedSource", () => {
  test("full file within cap: every line numbered with padded width", () => {
    expect(numberedSource("a\nb", 1, 80_000)).toBe("1 | a\n2 | b");
  });

  test("symmetric window around focus omits equal counts on both sides", () => {
    const content = Array.from({ length: 49 }, (_, i) => `l${i + 1}`).join(
      "\n",
    );
    const out = numberedSource(content, 25, 200);

    expect(out).toContain("25 | l25");

    const above = /… (?<above>\d+) lines above omitted …/u.exec(out);
    const below = /… (?<below>\d+) lines below omitted …/u.exec(out);

    expect(above).not.toBeNull();
    expect(below).not.toBeNull();

    const aboveLine = above?.groups?.["above"];
    const belowLine = below?.groups?.["below"];

    expect(aboveLine).toBeDefined();
    expect(belowLine).toBeDefined();

    expect(aboveLine).toBe(belowLine);

    const markerLen = above![0].length + 1 + below![0].length + 1;

    expect(out.length - markerLen).toBeLessThanOrEqual(200);
  });

  test("edge clamp: focus near end keeps the last line", () => {
    const content = Array.from({ length: 50 }, (_, i) => `l${i + 1}`).join(
      "\n",
    );
    const out = numberedSource(content, 49, 100);

    expect(out).toContain("50 | l50");
    expect(out).toMatch(/… \d+ lines above omitted …/u);
    expect(out).not.toContain("lines below omitted");
  });

  test("empty content: single numbered empty line", () => {
    expect(numberedSource("", 1, 80_000)).toBe("1 | ");
  });

  test("cap smaller than one numbered line: focus line still kept", () => {
    expect(numberedSource("way too long for the cap", 1, 5)).toBe(
      "1 | way too long for the cap",
    );
  });
});
