import { describe, expect, test } from "bun:test";

import {
  commentFromInput,
  parseHunkHeader,
  parseTreeLocation,
  stampWorktreeTexts,
  unquoteGitPath,
} from "./diff";
import { binaryFile, ctx, textFile } from "./test-fixtures";

describe("commentFromInput", () => {
  test("trims surrounding whitespace", () => {
    expect(commentFromInput("  padded  ")?.text).toBe("padded");
  });

  test("empty and whitespace-only input → undefined", () => {
    expect(commentFromInput("")).toBeUndefined();
    expect(commentFromInput("   \t ")).toBeUndefined();
  });
});

describe("parseHunkHeader", () => {
  test("parses start-only form with count defaulting to 1", () => {
    expect(parseHunkHeader("@@ -3 +7 @@")).toEqual({
      oldStart: 3,
      oldCount: 1,
      newStart: 7,
      newCount: 1,
    });
  });

  test("parses start,count form", () => {
    expect(parseHunkHeader("@@ -1,5 +2,3 @@")).toEqual({
      oldStart: 1,
      oldCount: 5,
      newStart: 2,
      newCount: 3,
    });
  });

  test("returns null for non-hunk input", () => {
    expect(parseHunkHeader("+++ b/f.ts")).toBeNull();
  });
});

describe("unquoteGitPath", () => {
  test("leaves unquoted input untouched", () => {
    expect(unquoteGitPath("src/a.ts")).toBe("src/a.ts");
  });

  test("decodes standard escapes", () => {
    expect(unquoteGitPath(String.raw`"a\tb\nc"`)).toBe("a\tb\nc");
  });

  test("keeps a backslash before an unmapped character", () => {
    expect(unquoteGitPath(String.raw`"a\\z"`)).toBe(String.raw`a\z`);
  });

  test("decodes octal escapes capped at three digits", () => {
    expect(unquoteGitPath(String.raw`"\101\1021"`)).toBe("AB1");
  });

  test("drops a trailing backslash", () => {
    expect(unquoteGitPath(String.raw`"ab\"`)).toBe("ab");
  });
});

describe("parseTreeLocation", () => {
  test("parses worktree output", () => {
    expect(
      parseTreeLocation(
        "/repo/wt",
        "/repo/wt\n/repo/main/.git/worktrees/wt\n/repo/main/.git\n",
      ),
    ).toEqual({ kind: "worktree", worktreeRoot: "/repo/wt" });
  });

  test("parses main-checkout top", () => {
    expect(parseTreeLocation("/repo", "/repo\n.git\n.git\n")).toEqual({
      kind: "main",
      root: "/repo",
    });
  });

  test("parses main-checkout subdir", () => {
    expect(
      parseTreeLocation("/repo/sub", "/repo\n/repo/.git\n/repo/.git\n"),
    ).toEqual({ kind: "main", root: "/repo" });
  });

  test("returns null for fewer than three lines", () => {
    expect(parseTreeLocation("/repo", "/repo\n.git\n")).toBeNull();
    expect(parseTreeLocation("/repo", "/repo\n")).toBeNull();
    expect(parseTreeLocation("/repo", "")).toBeNull();
  });
});

describe("stampWorktreeTexts", () => {
  test("stamps text files with their read content", async () => {
    const a = textFile(
      "a.ts",
      [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("one", 1, 1)] }],
      "",
    );
    const b = textFile(
      "b.ts",
      [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("two", 1, 1)] }],
      "",
    );
    const readPaths: string[] = [];

    const stamped = await stampWorktreeTexts([a, b], (file) => {
      readPaths.push(file.path);
      return `${file.path} content`;
    });

    expect(readPaths).toEqual(["a.ts", "b.ts"]);

    const stampedA = stamped[0]!;
    const stampedB = stamped[1]!;

    expect(stampedA.kind).toBe("text");
    expect(stampedB.kind).toBe("text");

    if (stampedA.kind !== "text" || stampedB.kind !== "text") {
      throw new Error("expected text files");
    }

    expect(stampedA.worktreeText).toBe("a.ts content");
    expect(stampedB.worktreeText).toBe("b.ts content");
  });

  test("a failed read stamps null", async () => {
    const file = textFile(
      "gone.ts",
      [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("one", 1, 1)] }],
      "stale",
    );

    const stamped = await stampWorktreeTexts([file], () => {
      throw new Error("ENOENT");
    });

    expect(stamped[0]!.kind).toBe("text");

    if (stamped[0]!.kind !== "text") {
      throw new Error("expected a text file");
    }

    expect(stamped[0]!.worktreeText).toBe(null);
    expect(stamped[0]!.hunks).toEqual(file.hunks);
  });

  test("binary files pass through untouched", async () => {
    const file = binaryFile("f.bin");

    const stamped = await stampWorktreeTexts([file], () => {
      throw new Error("read not expected for binary files");
    });

    expect(stamped[0]).toBe(file);
  });
});
