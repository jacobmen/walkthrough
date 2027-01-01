import { describe, expect, test } from "bun:test";

import type {
  ExtensionTheme,
  ExtensionUiHost,
} from "@oh-my-pi/pi-coding-agent";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import type { AskModel } from "./asker";
import { type DiffFile, type DiffLine, diffLineNumber } from "./diff";
import { buildAnnotationsPrompt } from "./prompt";
import type { ViewerEnv } from "./resync";
import { countComments } from "./review-model";
import {
  add,
  binaryFile,
  ctx,
  del,
  fakeUi,
  identityTheme,
  textFile,
} from "./test-fixtures";
import { type NonEmpty, WalkthroughViewer } from "./viewer";

/** Ask stub for tests that never press `e`; the viewer swallows the rejection. */
function rejectAsk(): AskModel {
  return async () => {
    await Promise.reject(new Error("ask not expected in this test"));
    return "";
  };
}

const STUB_FILE_TEXT: Record<string, string> = {
  "/repo/a.ts": "alpha\nbeta",
  "/repo/b.ts": "gamma\ndelta",
};

/**
 * Env stub for tests that never press `o`; every method throws so an
 * accidental editor flow fails loudly instead of silently passing.
 * `readText` instead serves path-keyed content so ask tests read real source.
 */
function stubEnv(): ViewerEnv {
  return {
    cwd: "/repo",
    notify: () => {
      throw new Error("not expected in this test");
    },
    editorCommand: () => {
      throw new Error("not expected in this test");
    },
    readText: async (p) => {
      await Promise.resolve();
      return STUB_FILE_TEXT[p];
    },
    editInEditor: () => {
      throw new Error("not expected in this test");
    },
    recapture: () => {
      throw new Error("not expected in this test");
    },
  };
}

/**
 * Drains microtasks until the ask chain reaches the checked state; the ask
 * chain is pure promise work, so no wall-clock waiting is involved.
 */
async function drainUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) {
    // Draining microtasks is inherently sequential
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }

  expect(check()).toBe(true);
}

function flatLines(files: readonly DiffFile[]): readonly DiffLine[] {
  return files.flatMap((file) =>
    file.kind === "text" ? file.hunks.flatMap((hunk) => hunk.lines) : [],
  );
}

function lineAt(files: readonly DiffFile[], index: number): DiffLine {
  const line = flatLines(files)[index];
  if (line === undefined) {
    throw new Error(`no line at index ${index}`);
  }
  return line;
}

function lineBy(files: readonly DiffFile[], content: string): DiffLine {
  const line = flatLines(files).find(
    (candidate) => candidate.content === content,
  );
  if (line === undefined) {
    throw new Error(`no line with content ${JSON.stringify(content)}`);
  }
  return line;
}

/**
 * Drives a viewer through closures only: the viewer mutates nothing it was
 * given, so every harness consumer must re-read the tree through `files()`.
 * The viewer hands its tree over only on finish, so the first `files()` read
 * presses `d` and captures what `done` delivered.
 */
function buildHarness(options: {
  readonly files: NonEmpty<DiffFile>;
  readonly ui: ExtensionUiHost;
  readonly theme?: ExtensionTheme;
  readonly ask?: AskModel;
  readonly env?: ViewerEnv;
}) {
  const {
    files: initialFiles,
    ui,
    theme = identityTheme(),
    ask = rejectAsk(),
    env = stubEnv(),
  } = options;

  let tree: readonly DiffFile[] = initialFiles;
  let doneCalls = 0;

  const viewer = new WalkthroughViewer(
    initialFiles,
    ui,
    theme,
    (result) => {
      tree = result;
      doneCalls++;
    },
    ask,
    env,
  );

  function files(): readonly DiffFile[] {
    // The viewer hands over its tree only on finish; reading the tree
    // finishes the session (`d`) and captures what `done` delivered.
    viewer.handleInput("d");
    return tree;
  }

  return {
    press: (key: string): void => {
      viewer.handleInput(key);
    },
    render: (width: number): readonly string[] => viewer.render(width),
    annotate: (text: string): void => {
      viewer.handleInput("a");
      for (const ch of text) {
        viewer.handleInput(ch);
      }
      viewer.handleInput("\r");
    },
    askLine: (question: string): void => {
      viewer.handleInput("e");
      for (const ch of question) {
        viewer.handleInput(ch);
      }
      viewer.handleInput("\r");
    },
    helpIsOpen: (): boolean =>
      viewer.render(80).some((row) => row.includes("toggle this help")),
    files,
    lineAt: (index: number): DiffLine => lineAt(files(), index),
    lineBy: (content: string): DiffLine => lineBy(files(), content),
    doneCalls: () => doneCalls,
  };
}

/** Two text files of two `add` lines each. Cursor rows: alpha, beta, gamma, delta. */
function makeViewer(ask: AskModel = rejectAsk(), env: ViewerEnv = stubEnv()) {
  const lines = [
    add("alpha", 1),
    add("beta", 2),
    add("gamma", 1),
    add("delta", 2),
  ];
  const files: NonEmpty<DiffFile> = [
    textFile("a.ts", [{ header: "@@ -1,2 +1,2 @@", lines: lines.slice(0, 2) }]),
    textFile("b.ts", [{ header: "@@ -1,2 +1,2 @@", lines: lines.slice(2) }]),
  ];

  const { ui, renderCount } = fakeUi(40);

  return { ...buildHarness({ files, ui, ask, env }), renderCount };
}

describe("cursor movement and annotate", () => {
  test("j moves down; comment lands on the moved-to line", () => {
    const v = makeViewer();

    v.press("j");
    v.annotate("c1");

    expect(v.lineAt(1).comment?.text).toBe("c1");
    expect(v.lineAt(0).comment).toBeUndefined();
  });

  test("down arrow moves down", () => {
    const v = makeViewer();

    v.press("\x1B[B");
    v.annotate("c1");

    expect(v.lineAt(1).comment?.text).toBe("c1");
  });

  test("k moves back up; up arrow stays at the top", () => {
    const v = makeViewer();

    v.press("j");
    v.press("k");
    v.annotate("top");

    expect(v.lineAt(0).comment?.text).toBe("top");

    const w = makeViewer();

    w.press("\x1B[A");
    w.annotate("top");

    expect(w.lineAt(0).comment?.text).toBe("top");
  });

  test("j clamps at the last line of the current file", () => {
    const v = makeViewer();

    for (let i = 0; i < 10; i++) {
      v.press("j");
    }
    v.annotate("last");

    expect(v.lineAt(1).comment?.text).toBe("last");
    expect(v.lineAt(3).comment).toBeUndefined();
  });

  test("annotate prompt shows the target line number", () => {
    const v = makeViewer();

    // beta → L2
    v.press("j");
    v.press("a");

    const boxTop = v.render(80).find((row) => row.includes("annotate L2"));

    expect(boxTop).toBeDefined();
    expect(boxTop!.includes("╭─ annotate L2")).toBe(true);
  });
});

describe("file switch", () => {
  test("n shows the next file's first line, p back", () => {
    const v = makeViewer();

    v.press("n");
    v.annotate("c2");
    v.press("p");
    v.annotate("c1");

    expect(v.lineAt(0).comment?.text).toBe("c1");
    expect(v.lineAt(2).comment?.text).toBe("c2");
  });

  test("n/p swap the rendered file", () => {
    const v = makeViewer();

    const before = v.render(80);

    expect(before[1]).toContain("[1/2] a.ts");
    expect(before.some((line) => line.includes("b.ts"))).toBe(false);

    v.press("n");
    const after = v.render(80);

    expect(after[1]).toContain("[2/2] b.ts");
    expect(after.some((line) => line.includes("a.ts"))).toBe(false);

    v.press("p");

    expect(v.render(80)[1]).toContain("[1/2] a.ts");
  });

  test("wraps at both ends", () => {
    const v = makeViewer();

    // a.ts → wraps to b.ts
    v.press("p");

    expect(v.render(80)[1]).toContain("[2/2] b.ts");

    // Back to a.ts
    v.press("n");
    // a.ts → b.ts
    v.press("n");
    // Wraps to a.ts
    v.press("n");

    expect(v.render(80)[1]).toContain("[1/2] a.ts");
  });

  test("first visit to a file starts at its first line", () => {
    const v = makeViewer();

    // a.ts: beta (index 1)
    v.press("j");
    // b.ts: never visited, starts at gamma (index 0)
    v.press("n");
    v.annotate("g");

    expect(v.lineAt(2).comment?.text).toBe("g");
    expect(v.lineAt(3).comment).toBeUndefined();
  });

  test("n/p on a single file do nothing and request no render", () => {
    const lines = Array.from({ length: 3 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("only.ts", [{ header: "@@", lines }]),
    ];
    const { ui, renderCount } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    viewer.render(80);
    // Move within the single file
    viewer.press("j");
    const before = renderCount();
    viewer.press("n");
    viewer.press("p");

    expect(renderCount()).toBe(before);

    viewer.annotate("c");

    // Cursor unaffected by the no-op switches
    expect(viewer.lineAt(1).comment?.text).toBe("c");
    expect(viewer.render(80)[1]).toContain("[1/1] only.ts");
  });
});

describe("cursor position restore across file switches", () => {
  test("returning to a file restores its cursor position", () => {
    const v = makeViewer();

    // a.ts: beta
    v.press("j");
    // b.ts: gamma (first visit)
    v.press("n");
    v.annotate("b");
    // Back to a.ts
    v.press("p");
    v.annotate("a");

    // beta, not alpha
    expect(v.lineAt(1).comment?.text).toBe("a");
    // Gamma, untouched
    expect(v.lineAt(2).comment?.text).toBe("b");
  });

  test("position survives several intervening switches and wraps back around", () => {
    const lines = [
      add("alpha", 1),
      add("beta", 2),
      add("gamma", 1),
      add("delta", 2),
      add("epsilon", 1),
      add("zeta", 2),
    ];
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [
        { header: "@@ -1,2 +1,2 @@", lines: lines.slice(0, 2) },
      ]),
      textFile("b.ts", [
        { header: "@@ -1,2 +1,2 @@", lines: lines.slice(2, 4) },
      ]),
      textFile("c.ts", [{ header: "@@ -1,2 +1,2 @@", lines: lines.slice(4) }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    // a.ts: beta
    viewer.press("j");
    // b.ts: gamma (first visit)
    viewer.press("n");
    viewer.annotate("b");
    // c.ts: epsilon (first visit)
    viewer.press("n");
    viewer.annotate("c");
    // Wraps back to a.ts
    viewer.press("n");
    viewer.annotate("a");

    // beta restored
    expect(viewer.lineAt(1).comment?.text).toBe("a");
    expect(viewer.lineAt(2).comment?.text).toBe("b");
    expect(viewer.lineAt(4).comment?.text).toBe("c");
  });

  test("returning to a scrolled file restores the exact visible window", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
      textFile("small.ts", [{ header: "@@", lines: [add("small", 1)] }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    // BodyRows = 37
    viewer.render(80);
    // Cursor to row 40
    for (let i = 0; i < 40; i++) {
      viewer.press("j");
    }
    // Scroll moves the offset to 4
    viewer.render(80);
    // Cursor 39; offset stays 4
    viewer.press("k");
    const before = viewer.render(80);

    // small.ts: first visit, cursor 0
    viewer.press("n");
    viewer.render(80);
    // Back to big.ts
    viewer.press("p");
    const after = viewer.render(80);

    expect(after[1]).toContain("[1/2] big.ts");
    expect(after.slice(2, 39)).toEqual(before.slice(2, 39));
    // Offset 4 kept, not recomputed from 0
    expect(after[2]).toContain("line4");
    expect(after[38]).toContain("line40");
  });

  test("binary files keep cursor 0 and do not crash when switching", () => {
    const lines = [add("alpha", 1), add("beta", 2)];
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [{ header: "@@", lines }]),
      binaryFile("logo.png"),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    viewer.render(80);
    // a.ts: beta
    viewer.press("j");
    // Logo.png: no cursor rows, cursor stays 0
    viewer.press("n");
    // No-op on binary
    viewer.press("j");

    const binary = viewer.render(80);

    expect(binary[1]).toContain("[2/2] logo.png");
    expect(binary[2]).toContain("binary file — not displayed");

    // Back to a.ts
    viewer.press("p");
    viewer.annotate("a");

    // beta restored
    expect(viewer.lineAt(1).comment?.text).toBe("a");
  });
});

describe("page keys", () => {
  test("ctrl+f advances one viewport of body rows (render(80) sets 37), with a render request", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui, renderCount } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    // ViewportRows = 38 → bodyRows = 37
    viewer.render(80);
    const before = renderCount();
    // Ctrl+f: +37 rows
    viewer.press("\u0006");

    expect(renderCount()).toBe(before + 1);

    viewer.annotate("pd");

    expect(viewer.lineAt(37).comment?.text).toBe("pd");
    expect(diffLineNumber(viewer.lineAt(37))).toBe(38);
  });

  test("ctrl+b goes back one viewport", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    viewer.render(80);
    viewer.press("\u0006");
    // Ctrl+b: -37 rows
    viewer.press("\u0002");

    viewer.annotate("pu");

    expect(viewer.lineAt(0).comment?.text).toBe("pu");
  });

  test("ctrl+d advances half a viewport (half of 37 = 18), with a render request, and not done", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui, renderCount } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    // ViewportRows = 38 → bodyRows = 37, half = 18
    viewer.render(80);
    const before = renderCount();
    // Ctrl+d
    viewer.press("\u0004");

    expect(renderCount()).toBe(before + 1);
    expect(viewer.doneCalls()).toBe(0);

    viewer.annotate("cd");

    expect(viewer.lineAt(18).comment?.text).toBe("cd");
    expect(diffLineNumber(viewer.lineAt(18))).toBe(19);
  });

  test("three ctrl+d scroll the content: line38 in, line0 out", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    viewer.render(80);
    viewer.press("\u0004");
    viewer.press("\u0004");
    viewer.press("\u0004");

    const out = viewer.render(80);

    expect(out.some((line) => line.includes("line38"))).toBe(true);
    expect(out.some((line) => line.includes("line0"))).toBe(false);
  });

  test("ctrl+d four times clamps at the last cursor row", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    viewer.render(80);
    viewer.press("\u0004");
    viewer.press("\u0004");
    viewer.press("\u0004");
    viewer.press("\u0004");

    viewer.annotate("cd");

    expect(viewer.lineAt(49).comment?.text).toBe("cd");
  });

  test("ctrl+u scrolls back up; two presses undo two and line0 is back on screen", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    viewer.render(80);
    viewer.press("\u0004");
    viewer.press("\u0004");
    // Ctrl+u
    viewer.press("\u0015");
    viewer.press("\u0015");

    viewer.annotate("cu");

    const out = viewer.render(80);

    expect(viewer.lineAt(0).comment?.text).toBe("cu");
    expect(out.some((line) => line.includes("line0"))).toBe(true);
  });
});

describe("annotate prompt lifecycle", () => {
  test("escape closes the prompt without saving", () => {
    const v = makeViewer();
    const before = v.renderCount();

    v.press("a");
    v.press("c");
    v.press("1");
    v.press("\x1B");

    expect(v.lineAt(0).comment).toBeUndefined();
    expect(v.renderCount()).toBeGreaterThan(before);

    // Prompt closed: j moves the cursor again instead of typing into the input.
    v.press("j");
    v.annotate("c2");

    expect(v.lineAt(1).comment?.text).toBe("c2");
  });

  test("annotating a commented line prefills; untouched submit keeps the comment", () => {
    const v = makeViewer();
    v.annotate("keep me");

    // Input prefilled with "keep me"
    v.press("a");

    expect(v.render(80).some((row) => row.includes("╭─ edit L1"))).toBe(true);

    // Submit untouched
    v.press("\r");

    expect(v.render(80).some((row) => row.includes("● keep me"))).toBe(true);

    v.press("x");
    v.press("a");

    expect(v.render(80).some((row) => row.includes("╭─ annotate L1"))).toBe(
      true,
    );

    v.press("\x1B");

    expect(v.lineAt(0).comment).toBeUndefined();
  });

  test("submitting an emptied value deletes an existing comment", () => {
    const v = makeViewer();
    v.annotate("keep me");

    v.press("a");
    // Backspace
    for (let i = 0; i < 10; i++) {
      v.press("\x7f");
    }
    v.press("\r");

    expect(v.lineAt(0).comment).toBeUndefined();
  });
});

describe("annotate popup", () => {
  function bigViewer(rows: number) {
    const lines = Array.from({ length: rows }, (_, i) =>
      add(`line${i}`, i + 1),
    );
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    return buildHarness({ files, ui });
  }

  test("box renders centered with a one-cell margin", () => {
    const v = makeViewer();
    v.press("a");

    const out = v.render(80);

    expect(out[18]).toContain("annotate L1");
    expect(out[18]!.startsWith(" ╭")).toBe(true);
    expect(out[19]!.startsWith(" │")).toBe(true);
    expect(out[20]!.startsWith(" ╰")).toBe(true);
  });

  test("the popup no longer shrinks the viewport", () => {
    const viewer = bigViewer(50);
    viewer.press("a");

    const out = viewer.render(80);

    expect(out.some((row) => row.includes("line35"))).toBe(true);
  });

  test("long input stays one row and scrolls horizontally at the width cap", () => {
    const viewer = bigViewer(2);
    viewer.press("a");
    for (const ch of `abcdefghij${"x".repeat(90)}`) {
      viewer.press(ch);
    }

    const boxRows = viewer.render(80).filter((row) => /[╭╰│]/u.test(row));

    expect(boxRows.length).toBe(3);

    const content = boxRows[1]!;

    expect(content).toContain("xxxxxxxxxx");
    expect(content).not.toContain("abcdefghij");
  });
});

describe("deletion keys", () => {
  function cursorTheme(): ExtensionTheme {
    return {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      bg: (_color: string, text: string) => `[${text}]`,
      style: (_tokens: string | undefined, text: string) => text,
    } as unknown as ExtensionTheme;
  }

  function makeCursorViewer() {
    const lines = [
      add("alpha", 1),
      add("beta", 2),
      add("gamma", 1),
      add("delta", 2),
    ];
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [
        { header: "@@ -1,2 +1,2 @@", lines: lines.slice(0, 2) },
      ]),
      textFile("b.ts", [{ header: "@@ -1,2 +1,2 @@", lines: lines.slice(2) }]),
    ];
    const { ui } = fakeUi(40);
    return buildHarness({ files, ui, theme: cursorTheme() });
  }

  test("x removes only the cursor line comment while other comments survive; cursor stays", () => {
    const v = makeCursorViewer();
    v.annotate("first");
    v.press("A");
    for (const ch of "file note") {
      v.press(ch);
    }
    v.press("\r");
    v.press("j");
    v.annotate("second");

    v.press("x");

    const out = v.render(80);

    expect(out.some((row) => row.includes("[") && row.includes("beta"))).toBe(
      true,
    );
    expect(out.some((row) => row.includes("● first"))).toBe(true);
    expect(out.some((row) => row.includes("● file note"))).toBe(true);
    expect(out.some((row) => row.includes("second"))).toBe(false);

    const files = v.files();

    expect(lineBy(files, "beta").comment).toBeUndefined();
    expect(lineBy(files, "alpha").comment?.text).toBe("first");
    expect(files[0]!.comment?.text).toBe("file note");
  });

  test("x on an uncommented line is a no-op", () => {
    const v = makeViewer();
    v.annotate("alpha note");
    v.press("A");
    for (const ch of "file note") {
      v.press(ch);
    }
    v.press("\r");
    v.press("j");
    v.press("x");

    const out = v.render(80);

    expect(out.some((row) => row.includes("● alpha note"))).toBe(true);
    expect(out.some((row) => row.includes("● file note"))).toBe(true);

    const files = v.files();

    expect(lineBy(files, "beta").comment).toBeUndefined();
    expect(lineBy(files, "alpha").comment?.text).toBe("alpha note");
    expect(files[0]!.comment?.text).toBe("file note");
  });

  test("X removes only the current file comment while line comments survive", () => {
    const v = makeViewer();
    v.annotate("first line");
    v.press("A");
    for (const ch of "first file") {
      v.press(ch);
    }
    v.press("\r");
    v.press("n");
    v.annotate("second line");
    v.press("A");
    for (const ch of "second file") {
      v.press(ch);
    }
    v.press("\r");

    v.press("X");

    const out = v.render(80);

    expect(out.some((row) => row.includes("● second file"))).toBe(false);
    expect(out.some((row) => row.includes("● second line"))).toBe(true);

    const files = v.files();

    expect(files[0]!.comment?.text).toBe("first file");
    expect(files[1]!.comment).toBeUndefined();
    expect(lineBy(files, "gamma").comment?.text).toBe("second line");
    expect(lineBy(files, "alpha").comment?.text).toBe("first line");
  });

  test("X without a file comment is a no-op", () => {
    const v = makeViewer();
    v.annotate("line note");

    v.press("X");

    const out = v.render(80);

    expect(out.some((row) => row.includes("● line note"))).toBe(true);

    const files = v.files();

    expect(files[0]!.comment).toBeUndefined();
    expect(lineBy(files, "alpha").comment?.text).toBe("line note");
  });

  test("X removes a file comment on a binary file", () => {
    const files: NonEmpty<DiffFile> = [binaryFile("img.png")];
    const { ui } = fakeUi(40);
    const v = buildHarness({ files, ui });

    v.press("A");
    for (const ch of "rebuilt asset") {
      v.press(ch);
    }
    v.press("\r");
    v.press("X");

    const out = v.render(80);

    expect(out.some((row) => row.includes("●"))).toBe(false);

    expect(v.files()[0]!.comment).toBeUndefined();
  });
});

describe("file annotate (A)", () => {
  test("A opens the whole-file prompt and the text lands on the file comment", () => {
    const v = makeViewer();

    v.press("A");

    const boxTop = v.render(80).find((row) => row.includes("annotate file"));

    expect(boxTop).toBeDefined();
    expect(boxTop!.includes("╭─ annotate file")).toBe(true);

    for (const ch of "rename this module") {
      v.press(ch);
    }
    v.press("\r");

    expect(v.files()[0]!.comment?.text).toBe("rename this module");
    expect(v.files()[1]!.comment).toBeUndefined();
  });

  test("reopening A prefills the existing comment; submitting untouched keeps it", () => {
    const viewer = makeViewer();

    viewer.press("A");
    for (const ch of "keep me") {
      viewer.press(ch);
    }
    viewer.press("\r");

    // Reopen; the popup is prefilled, so submitting untouched keeps it.
    viewer.press("A");
    viewer.press("\r");

    expect(viewer.files()[0]!.comment?.text).toBe("keep me");
  });

  test("reopening A on a commented file shows edit; X returns it to annotate file", () => {
    const viewer = makeViewer();

    viewer.press("A");
    for (const ch of "keep me") {
      viewer.press(ch);
    }
    viewer.press("\r");

    viewer.press("A");

    expect(viewer.render(80).some((row) => row.includes("╭─ edit file"))).toBe(
      true,
    );

    viewer.press("\x1B");

    viewer.press("X");
    viewer.press("A");

    expect(
      viewer.render(80).some((row) => row.includes("╭─ annotate file")),
    ).toBe(true);

    viewer.press("\x1B");

    expect(viewer.files()[0]!.comment).toBeUndefined();
  });

  test("an emptied submit clears an existing file comment", () => {
    const viewer = makeViewer();

    viewer.press("A");
    for (const ch of "temporary") {
      viewer.press(ch);
    }
    viewer.press("\r");

    viewer.press("A");
    for (let i = 0; i < 12; i++) {
      viewer.press("\x7f");
    }
    viewer.press("\r");

    expect(viewer.files()[0]!.comment).toBeUndefined();
  });

  test("a file comment renders ● on the pinned header and a body row above the first hunk header", () => {
    const v = makeViewer();

    v.press("A");
    for (const ch of "file note") {
      v.press(ch);
    }
    v.press("\r");

    const out = v.render(80);

    expect(out[1]).toContain("a.ts (modified) ●");

    const hunkIndex = out.findIndex((row) => row.includes("@@ -1,2 +1,2 @@"));
    const noteIndex = out.findIndex((row) => row.includes("● file note"));

    expect(hunkIndex).toBeGreaterThan(0);
    expect(noteIndex).toBeGreaterThan(0);
    expect(noteIndex).toBeLessThan(hunkIndex);
  });

  test("A annotates a binary file: placeholder then annotation row", () => {
    const files: NonEmpty<DiffFile> = [binaryFile("img.png")];
    const { ui } = fakeUi(40);
    const v = buildHarness({ files, ui });

    v.press("A");
    for (const ch of "rebuilt asset") {
      v.press(ch);
    }
    v.press("\r");

    const out = v.render(80);

    expect(v.files()[0]!.comment?.text).toBe("rebuilt asset");

    const placeholderIndex = out.findIndex((row) =>
      row.includes("binary file — not displayed"),
    );
    const noteIndex = out.findIndex((row) => row.includes("● rebuilt asset"));

    expect(placeholderIndex).toBeGreaterThan(0);
    expect(noteIndex).toBeGreaterThan(placeholderIndex);
  });

  test("a whitespace-only submit clears the file comment", () => {
    const viewer = makeViewer();

    viewer.press("A");
    for (const ch of "temporary") {
      viewer.press(ch);
    }
    viewer.press("\r");

    viewer.press("A");
    for (let i = 0; i < 12; i++) {
      viewer.press("\x7f");
    }
    for (let i = 0; i < 3; i++) {
      viewer.press(" ");
    }
    viewer.press("\r");

    expect(viewer.files()[0]!.comment).toBeUndefined();
  });

  test("the header ● survives truncation on a long path", () => {
    const files: NonEmpty<DiffFile> = [
      textFile("a-very-long-directory-name/module-with-a-long-name.ts", [
        { header: "@@", lines: [add("x", 1)] },
      ]),
    ];
    const { ui } = fakeUi(40);
    const v = buildHarness({ files, ui });

    v.press("A");
    for (const ch of "note") {
      v.press(ch);
    }
    v.press("\r");

    const header = v.render(40)[1]!;

    expect(header).toContain("●");
    expect(visibleWidth(header)).toBeLessThanOrEqual(40);
  });
});

interface AskCall {
  prompt: string;
  signal: AbortSignal;
  deltas: (text: string) => void;
  resolve: (reply: string) => void;
  reject: (error: { readonly message: string }) => void;
}

/** Fake ask model: queued calls the test drives by hand. */
function makeAskQueue(): { ask: AskModel; calls: AskCall[] } {
  const calls: AskCall[] = [];

  async function ask({
    prompt,
    signal,
    onTextDelta,
  }: Parameters<AskModel>[0]): Promise<string> {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    calls.push({ prompt, signal, deltas: onTextDelta, resolve, reject });
    const reply = await promise;
    return reply;
  }

  return { ask, calls };
}

describe("ask the model", () => {
  test("e opens the popup; submit closes it and queues the ask with the exact prompt", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);

    v.press("e");

    expect(v.render(80).some((row) => row.includes("ask L1"))).toBe(true);

    for (const ch of "what does this do?") {
      v.press(ch);
    }
    v.press("\r");
    await drainUntil(() => calls.length === 1);

    expect(calls[0]!.prompt).toBe(
      "Answer this question about the tagged line of code in a few short bullet points.\n\na.ts:\n- Line 1: +alpha\n  Question: what does this do?\n\na.ts (current content, line numbers prepended):\n1 | alpha\n2 | beta\n",
    );

    const out = v.render(80);

    expect(out.some((row) => row.includes("ask L1"))).toBe(false);
    // Pending row directly below alpha
    expect(out[4]!.trimEnd()).toBe("   ?");
  });

  test("empty or whitespace question closes the popup without asking", () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);

    v.press("e");
    v.press("\r");

    expect(calls.length).toBe(0);
    expect(v.render(80).some((row) => row.includes("ask L1"))).toBe(false);

    v.press("e");
    for (const ch of "   ") {
      v.press(ch);
    }
    v.press("\r");

    expect(calls.length).toBe(0);
  });

  test("deltas stream live; the reply lands as an answered row under the line", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    v.askLine("why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.deltas("partial ");

    expect(v.render(80).some((row) => row.includes("partial"))).toBe(true);

    calls[0]!.deltas("answer");

    expect(v.render(80).some((row) => row.includes("partial answer"))).toBe(
      true,
    );

    const before = v.renderCount();
    calls[0]!.resolve("partial answer");
    await drainUntil(() => v.renderCount() > before);

    const out = v.render(80);
    const alphaAt = out.findIndex((row) => row.includes("alpha"));
    const qaAt = out.findIndex((row) => row.includes("partial answer"));

    expect(qaAt).toBe(alphaAt + 1);
    expect(out[qaAt]!.trimStart().startsWith("?")).toBe(true);
  });

  test("a long single-line answer wraps across rows", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    v.askLine("why?");
    await drainUntil(() => calls.length === 1);

    const answer = Array.from({ length: 40 }, (_, i) => `tok${i}`).join(" ");
    calls[0]!.resolve(answer);
    await drainUntil(() => v.render(80).some((row) => row.includes("tok0")));

    const out = v.render(80);
    const qaRows = out.filter(
      (row) => row.startsWith("   ? ") || row.startsWith("   ↪ "),
    );

    expect(qaRows.length).toBeGreaterThanOrEqual(2);
    expect(qaRows[0]!.startsWith("   ? tok0")).toBe(true);

    for (const row of qaRows) {
      expect(visibleWidth(row)).toBeLessThanOrEqual(80);
    }
    for (const row of qaRows.slice(1)) {
      expect(row.startsWith("   ↪ ")).toBe(true);
    }
  });

  test("multi-line answers render one row per answer line", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    v.askLine("why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.resolve("- one\r\n- two\r\n- three");
    await drainUntil(() => v.render(80).some((row) => row.includes("- three")));

    const out = v.render(80);
    const firstAt = out.findIndex((row) => row.startsWith("   ? - one"));

    expect(firstAt).toBeGreaterThan(-1);
    expect(out[firstAt + 1]!.startsWith("   ↪ - two")).toBe(true);
    expect(out[firstAt + 2]!.startsWith("   ↪ - three")).toBe(true);
  });

  test("rejection lands as a failed row with the error message", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    v.askLine("why?");
    await drainUntil(() => calls.length === 1);

    const before = v.renderCount();
    calls[0]!.reject(new Error("boom"));
    await drainUntil(() => v.renderCount() > before);

    expect(v.render(80).some((row) => row.includes("error: boom"))).toBe(true);
  });

  test("re-asking replaces the state; stale events from the first ask are ignored", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    v.askLine("first?");
    await drainUntil(() => calls.length === 1);

    // Re-ask the same line; the popup prefills with the first question.
    v.press("e");
    for (let i = 0; i < 10; i++) {
      v.press("\x7f");
    }
    for (const ch of "second?") {
      v.press(ch);
    }
    v.press("\r");

    // The chain serializes: the second call waits for the first to settle.
    expect(calls.length).toBe(1);

    calls[0]!.deltas("stale");

    expect(v.render(80).some((row) => row.includes("stale"))).toBe(false);

    calls[0]!.resolve("stale answer");
    await drainUntil(() => calls.length === 2);

    expect(calls[1]!.prompt).toContain("Question: second?");

    calls[1]!.deltas("fresh");

    expect(v.render(80).some((row) => row.includes("fresh"))).toBe(true);

    calls[1]!.resolve("second answer");
    await drainUntil(() =>
      v.render(80).some((row) => row.includes("second answer")),
    );

    const out = v.render(80);

    expect(out.some((row) => row.includes("second answer"))).toBe(true);
    expect(out.some((row) => row.includes("stale"))).toBe(false);
  });

  test("the second ask starts only after the first settles", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    v.askLine("q1");
    await drainUntil(() => calls.length === 1);

    // beta
    v.press("j");
    v.askLine("q2");

    expect(calls.length).toBe(1);

    calls[0]!.resolve("a1");
    await drainUntil(() => calls.length === 2);

    expect(calls[1]!.prompt).toContain("- Line 2: +beta");
    expect(calls[1]!.prompt).toContain("Question: q2");
  });

  test("d while pending finishes the viewer and aborts the in-flight ask", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    v.askLine("why?");
    await drainUntil(() => calls.length === 1);

    v.press("d");

    expect(v.doneCalls()).toBe(1);
    expect(calls[0]!.signal.aborted).toBe(true);
  });
});

describe("qa answers and the viewport", () => {
  function makeViewportViewer(ask: AskModel, lineCount: number) {
    const lines = Array.from({ length: lineCount }, (_, i) =>
      add(`added line ${i + 1}`, i + 1),
    );
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: `@@ -0,0 +1,${lineCount} @@`, lines }]),
    ];
    const { ui } = fakeUi(12);
    const env: ViewerEnv = {
      ...stubEnv(),
      readText: async () => {
        await Promise.resolve();
        return lines.map((line) => line.content).join("\n");
      },
    };
    return buildHarness({ files, ui, ask, env });
  }

  test("answer rows cannot push rows past the screen", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewportViewer(ask, 10);
    v.askLine("why?");
    await drainUntil(() => calls.length === 1);

    const answer = Array.from({ length: 6 }, (_, i) => `bullet ${i + 1}`).join(
      "\n",
    );
    calls[0]!.resolve(answer);
    await drainUntil(() =>
      v.render(80).some((row) => row.includes("bullet 1")),
    );

    const out = v.render(80);

    expect(out.length).toBeLessThanOrEqual(12);
    expect(out.some((row) => row.includes("bullet 1"))).toBe(true);
  });

  test("cursor below an answer is visible after j", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewportViewer(ask, 10);
    v.askLine("why?");
    await drainUntil(() => calls.length === 1);

    const answer = Array.from({ length: 6 }, (_, i) => `bullet ${i + 1}`).join(
      "\n",
    );
    calls[0]!.resolve(answer);
    await drainUntil(() =>
      v.render(80).some((row) => row.includes("bullet 1")),
    );

    for (let i = 0; i < 6; i++) {
      v.press("j");
    }
    const out = v.render(80);

    expect(out.length).toBeLessThanOrEqual(12);
    expect(out.slice(0, 12).some((row) => row.includes("added line 6"))).toBe(
      true,
    );
  });

  test("cursor can jump past a screen-filling answer", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewportViewer(ask, 10);
    v.askLine("why?");
    await drainUntil(() => calls.length === 1);

    const answer = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join(
      "\n",
    );
    calls[0]!.resolve(answer);
    await drainUntil(() => v.render(80).some((row) => row.includes("line 1")));

    v.press("G");
    const out = v.render(80);

    expect(out.length).toBeLessThanOrEqual(12);
    expect(out.some((row) => row.includes("added line 10"))).toBe(true);
  });
});

describe("quit gating", () => {
  test("d finishes immediately even with comments", () => {
    const v = makeViewer();
    v.annotate("c1");

    v.press("d");

    expect(v.doneCalls()).toBe(1);
  });

  test("q with no comments finishes immediately", () => {
    const v = makeViewer();

    v.press("q");

    expect(v.doneCalls()).toBe(1);
  });

  test("q with comments asks; n keeps comments, y discards and finishes", () => {
    const v = makeViewer();
    v.annotate("c1");

    v.press("q");
    const rendered = v.render(80);
    const boxAt = rendered.findIndex((row) =>
      row.includes("Discard 1 comments? y/n"),
    );

    expect(boxAt).toBe(Math.floor((rendered.length - 3) / 2) + 1);

    v.press("n");

    expect(v.render(80)[0]).toContain("? for help");
    expect(countComments(v.files())).toBe(1);

    const w = makeViewer();
    w.annotate("c1");

    w.press("q");
    w.press("y");

    expect(w.doneCalls()).toBe(1);
    expect(countComments(w.files())).toBe(0);
  });
});

describe("ignored keys", () => {
  test("unbound key: no cursor move, no render", () => {
    const v = makeViewer();
    const before = v.renderCount();

    v.press("x");

    expect(v.renderCount()).toBe(before);

    // Cursor never moved off the first line
    v.annotate("c1");

    expect(v.lineAt(0).comment?.text).toBe("c1");
  });
});

describe("gg and G jumps", () => {
  test("G jumps to the last line of the current file", () => {
    const v = makeViewer();

    v.press("G");
    v.annotate("last");

    expect(v.lineAt(1).comment?.text).toBe("last");
    expect(v.lineAt(3).comment).toBeUndefined();
  });

  test("gg jumps to the first line", () => {
    const v = makeViewer();

    v.press("j");
    v.press("g");
    v.press("g");
    v.annotate("top");

    expect(v.lineAt(0).comment?.text).toBe("top");
  });

  test("lone g shows the pending indicator and requests a render", () => {
    const v = makeViewer();
    const before = v.renderCount();

    v.press("g");

    expect(v.renderCount()).toBe(before + 1);

    const out = v.render(80);

    expect(out[0]!.endsWith("g")).toBe(true);
    expect(out[0]!.length).toBe(80);

    // Dropped, resets pending; cursor never moved
    v.press("x");
    // Cursor never moved off the first line
    v.annotate("c1");

    expect(v.lineAt(0).comment?.text).toBe("c1");
  });

  test("a key after g that is not g is dropped", () => {
    const v = makeViewer();

    // beta
    v.press("j");
    v.press("g");
    // Dropped: pending reset, no annotate prompt
    v.press("a");

    expect(v.render(80).at(-2)).not.toContain("annotate L");

    // A works again after the reset
    v.annotate("c");

    expect(v.lineAt(1).comment?.text).toBe("c");
  });

  test("pending g resets after a completed sequence", () => {
    const v = makeViewer();

    v.press("j");
    v.press("g");
    // Alpha
    v.press("g");
    // beta
    v.press("j");
    v.annotate("c");

    expect(v.lineAt(1).comment?.text).toBe("c");
  });

  test("escape while pending is dropped; next escape quits", () => {
    const v = makeViewer();

    v.press("g");
    // Dropped: pending reset, no quit
    v.press("\x1B");

    expect(v.doneCalls()).toBe(0);

    // Root escape → quit (no comments)
    v.press("\u001b");

    expect(v.doneCalls()).toBe(1);
  });

  test("G and gg are no-ops on a binary file", () => {
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [{ header: "@@", lines: [add("alpha", 1)] }]),
      binaryFile("logo.png"),
    ];
    const { ui, renderCount } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    viewer.press("n");
    const before = renderCount();

    viewer.press("G");

    // Root command: nothing new to draw
    expect(renderCount()).toBe(before);

    viewer.press("g");

    // Pending indicator appears
    expect(renderCount()).toBe(before + 1);

    // Resolves to a no-op jump; only the indicator clears
    viewer.press("g");

    expect(renderCount()).toBe(before + 2);
  });
});

describe("pending key indicator", () => {
  test("pending keys render right-aligned on the title row", () => {
    const v = makeViewer();

    v.press("g");
    const out = v.render(80);

    expect(out[0]!.endsWith("g")).toBe(true);
    expect(out[0]!.length).toBe(80);
    // Rest of the layout unchanged
    expect(out[1]).toContain("[1/2] a.ts (modified)");
  });

  test("completing the chord clears the indicator", () => {
    const v = makeViewer();

    v.press("g");
    // Resolves: jump to the first line
    v.press("g");

    const out = v.render(80);

    expect(out[0]).toContain(
      "walkthrough · unstaged changes · +2 · 0 comments",
    );
    expect(out[0]!.endsWith("? for help")).toBe(true);
  });

  test("an unbound key clears the indicator", () => {
    const v = makeViewer();

    v.press("g");
    // Dropped, and the indicator goes with it
    v.press("x");

    const out = v.render(80);

    expect(out[0]).toContain(
      "walkthrough · unstaged changes · +2 · 0 comments",
    );
    expect(out[0]!.endsWith("? for help")).toBe(true);
  });
});

describe("worktree title segment", () => {
  test("renders the worktree name after the prefix", () => {
    const v = makeViewer(rejectAsk(), { ...stubEnv(), worktreeName: "wt-abc" });

    const out = v.render(80);

    expect(out[0]).toContain(
      "walkthrough · unstaged changes · worktree: wt-abc · +2 · 0 comments",
    );
    expect(out[0]!.endsWith("? for help")).toBe(true);
  });
});

describe("render shape", () => {
  test("renders only the current file's rows", () => {
    const v = makeViewer();

    const out = v.render(80);

    expect(out[0]).toContain(
      "walkthrough · unstaged changes · +2 · 0 comments",
    );
    expect(out[0]!.endsWith("? for help")).toBe(true);
    expect(out[1]).toContain("[1/2] a.ts (modified)");
    expect(out[2]).toBe("@@ -1,2 +1,2 @@");
    expect(out[3]).toContain("alpha");
    expect(out[4]).toContain("beta");
    expect(out.some((line) => line.includes("b.ts"))).toBe(false);
    expect(out.some((line) => line.includes("^f"))).toBe(false);
  });

  test("after n only the next file's rows render", () => {
    const v = makeViewer();

    v.press("n");
    const out = v.render(80);

    expect(out[1]).toContain("[2/2] b.ts (modified)");
    expect(out[2]).toBe("@@ -1,2 +1,2 @@");
    expect(out[3]).toContain("gamma");
    expect(out[4]).toContain("delta");
    expect(out.some((line) => line.includes("a.ts"))).toBe(false);
  });

  test("cursor row padded to full width; other rows shorter", () => {
    const v = makeViewer();

    const out = v.render(80);

    expect(out[3]!.length).toBe(80);
    expect(out[3]).toContain("alpha");
    expect(out[2]!.length).toBeLessThan(80);
  });

  test("header shows the live comment count", () => {
    const v = makeViewer();
    v.annotate("c1");

    expect(v.render(80)[0]).toContain("· 1 comments");
  });

  test("binary file gets its own placeholder screen", () => {
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [{ header: "@@", lines: [add("alpha", 1)] }]),
      binaryFile("logo.png"),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    const first = viewer.render(80);

    expect(first[1]).toContain("[1/2] a.ts (modified)");
    expect(first.some((line) => line.includes("logo.png"))).toBe(false);

    viewer.press("n");
    const second = viewer.render(80);

    expect(second[1]).toContain("[2/2] logo.png (modified)");
    expect(second[2]).toContain("binary file — not displayed");
    expect(second.some((line) => line.includes("alpha"))).toBe(false);

    // No cursor rows on a binary screen
    viewer.press("a");

    expect(viewer.render(80).some((line) => line.includes("annotate L"))).toBe(
      false,
    );
  });

  test("file header stays pinned after scrolling", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    viewer.render(80);
    // Clamp to last line
    for (let i = 0; i < 3; i++) {
      viewer.press("\x04");
    }
    const out = viewer.render(80);

    expect(out[1]).toContain("[1/1] big.ts (modified)");
    expect(out.some((line) => line.includes("line0"))).toBe(false);
  });

  test("annotation renders in the marker column directly below its line", () => {
    const v = makeViewer();
    v.annotate("c1");

    const out = v.render(80);

    expect(out[3]).toContain("+alpha");
    expect(out[4]).toBe("   ● c1");
    expect(out[5]).toContain("beta");
  });

  test("two annotations each render below their own line, in order", () => {
    const v = makeViewer();
    v.annotate("first");
    v.press("j");
    v.annotate("second");

    const out = v.render(80);

    expect(out[3]).toContain("alpha");
    expect(out[4]).toBe("   ● first");
    expect(out[5]).toContain("beta");
    expect(out[6]).toBe("   ● second");
    // a.ts ends after its second annotation; gamma is in b.ts
    expect(out[7]).toBe("");
  });

  test("deleting the comment removes its annotation row", () => {
    const v = makeViewer();
    v.annotate("c1");

    v.press("a");
    for (let i = 0; i < 10; i++) {
      v.press("\x7f");
    }
    v.press("\r");

    const out = v.render(80);

    expect(v.lineAt(0).comment).toBeUndefined();
    expect(out.some((line) => line.includes("c1"))).toBe(false);
    expect(out[4]).toContain("beta");
  });

  test("discarding all comments removes every annotation row", () => {
    const v = makeViewer();
    v.annotate("c1");

    v.press("q");
    v.press("y");

    const out = v.render(80);

    expect(countComments(v.files())).toBe(0);
    expect(out.some((line) => line.includes("c1"))).toBe(false);
    expect(out.some((line) => line.includes("●"))).toBe(false);
  });

  test("long annotation wraps within the viewport width", () => {
    const v = makeViewer();
    v.annotate("x".repeat(90));

    const out = v.render(80);

    expect(visibleWidth(out[4]!)).toBeLessThanOrEqual(80);
    expect(out[4]).toContain("●");
  });

  test("annotation rows are skipped by the cursor", () => {
    const v = makeViewer();
    v.annotate("first");
    v.press("j");
    v.annotate("second");

    expect(v.lineAt(0).comment?.text).toBe("first");
    expect(v.lineAt(1).comment?.text).toBe("second");
  });
});

describe("text wrapping", () => {
  function viewerWith(lines: readonly DiffLine[]) {
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    return buildHarness({ files, ui });
  }

  test("long diff lines hard-wrap with ↪ continuations, keeping every character", () => {
    const content = `${"x".repeat(70)} ${"y".repeat(70)} ${"z".repeat(60)}`;
    const viewer = viewerWith([add(content, 1)]);

    const out = viewer.render(80);

    const leadAt = out.findIndex((row) => row.startsWith(" 1   +"));

    expect(leadAt).toBeGreaterThan(-1);

    const chunks: string[] = [];
    for (const row of out.slice(leadAt, leadAt + 3)) {
      expect(visibleWidth(row)).toBeLessThanOrEqual(80);

      chunks.push(row.slice(5));
    }

    expect(chunks.join("").trimEnd()).toBe(`+${content}`);
    expect(out[leadAt + 1]).toMatch(/^ {3}↪ \S/u);
    expect(out[leadAt + 2]).toMatch(/^ {3}↪ \S/u);
  });

  test("cursor highlight covers every physical line of a wrapped row; one j reaches the next logical row", () => {
    const content = "w".repeat(190);
    const viewer = viewerWith([add(content, 1), add("short", 2)]);

    const before = viewer.render(80);

    expect(visibleWidth(before[3]!)).toBe(80);
    expect(visibleWidth(before[4]!)).toBe(80);
    expect(visibleWidth(before[5]!)).toBe(80);
    expect(visibleWidth(before[6]!)).toBeLessThan(80);

    viewer.press("j");
    const after = viewer.render(80);

    expect(visibleWidth(after[6]!)).toBe(80);
    expect(visibleWidth(after[5]!)).toBeLessThan(80);
  });

  test("long annotation comments word-wrap between words", () => {
    const v = makeViewer();
    const text = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    v.annotate(text);

    const out = v.render(80);

    const lead = out.find((row) => row.startsWith("   ● "));

    expect(lead).toBeDefined();

    const rows = [lead!];
    for (let i = out.indexOf(lead!) + 1; i < out.length; i++) {
      if (!out[i]!.startsWith("   ↪ ")) {
        break;
      }
      rows.push(out[i]!);
    }

    expect(rows.length).toBeGreaterThanOrEqual(2);

    for (const row of rows) {
      expect(visibleWidth(row)).toBeLessThanOrEqual(80);
      expect(row.slice(5)).toMatch(/^word\d+(?<tail> word\d+)*$/u);
    }

    expect(rows.map((row) => row.slice(5)).join(" ")).toBe(text);
  });

  test("failed qa wraps with the error label on the lead row only", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    v.askLine("why?");
    await drainUntil(() => calls.length === 1);

    const before = v.renderCount();
    calls[0]!.reject(new Error(`boom ${"m".repeat(100)}`));
    await drainUntil(() => v.renderCount() > before);

    const out = v.render(80);
    const leadAt = out.findIndex((row) => row.startsWith("   ? error: "));

    expect(leadAt).toBeGreaterThan(-1);
    expect(out[leadAt]!.includes("boom")).toBe(true);

    const continuations: string[] = [];
    for (let i = leadAt + 1; i < out.length; i++) {
      if (!out[i]!.startsWith("   ↪ ")) {
        break;
      }
      continuations.push(out[i]!.slice(5));
    }

    expect(continuations.length).toBeGreaterThan(0);

    const tail = continuations.join(" ");

    expect(tail).not.toContain("error:");
    expect(tail).toContain("m".repeat(20));
  });

  test("a 5-screen-line row near the viewport bottom scrolls fully into view", () => {
    const lines = Array.from({ length: 40 }, (_, i) =>
      add(`line${i}`, (i % 9) + 1),
    );
    lines.push(add("w".repeat(374), 9));
    const viewer = viewerWith(lines);

    for (let i = 0; i < 40; i++) {
      viewer.press("j");
    }
    const out = viewer.render(80);

    const wrapped = out.filter((row) => row.includes("wwww"));

    expect(wrapped.length).toBe(5);
    expect(wrapped[0]!.includes("+")).toBe(true);

    for (const row of wrapped) {
      expect(visibleWidth(row)).toBeLessThanOrEqual(80);
    }
  });

  test("a row taller than the viewport keeps its top line visible", () => {
    const lines = Array.from({ length: 60 }, (_, i) =>
      add(`line${i}`, (i % 9) + 1),
    );
    lines.push(add("w".repeat(3000), 9));
    const viewer = viewerWith(lines);

    for (let i = 0; i < 60; i++) {
      viewer.press("j");
    }
    const out = viewer.render(80);

    expect(out[2]!.includes(`+${"w".repeat(10)}`)).toBe(true);
    expect(out[38]!.startsWith("   ↪ ")).toBe(true);
    expect(out.some((row) => row.includes("line59"))).toBe(false);
  });

  test("render(1) on a narrow terminal does not throw", () => {
    const viewer = viewerWith([add("alpha", 1), add("beta", 2)]);

    expect(() => viewer.render(1)).not.toThrow();

    const out = viewer.render(1);

    expect(out.length).toBeGreaterThan(0);
    expect(out.some((row) => row.includes("+"))).toBe(true);
  });
});

describe("integration with buildAnnotationsPrompt", () => {
  test("comments annotated through the viewer flow into buildAnnotationsPrompt", () => {
    const v = makeViewer();
    v.annotate("fix alpha");

    const prompt = buildAnnotationsPrompt(v.files());

    expect(prompt).toContain("a.ts");
    expect(prompt).toContain("fix alpha");
  });
});

describe("help overlay", () => {
  const markers = [
    "j / ↓",
    "ctrl+f",
    "page down",
    "gg",
    "G",
    "q / esc",
    "A",
    "annotate the whole file",
    "delete the comment under the cursor",
    "delete the file comment",
    "toggle this help",
  ];

  test("? opens the help overlay and escape closes it", () => {
    const v = makeViewer();

    v.press("?");
    const open = v.render(80).join("\n");
    for (const marker of markers) {
      expect(open).toContain(marker);
    }

    v.press("\x1B");
    const closed = v.render(80).join("\n");
    for (const marker of markers) {
      expect(closed).not.toContain(marker);
    }
  });

  test("bindings are grouped under section headings in order", () => {
    const v = makeViewer();
    v.press("?");

    const rows = v.render(80);
    const indent = rows.find((row) => row.includes("╭"))?.indexOf("╭") ?? -1;

    expect(indent).toBeGreaterThanOrEqual(0);

    const boxRows = rows.map((row) => row.slice(indent));

    const groups: readonly {
      readonly heading: string;
      readonly labels: readonly string[];
    }[] = [
      {
        heading: "Navigation",
        labels: [
          "j / ↓",
          "k / ↑",
          "ctrl+f",
          "ctrl+b",
          "ctrl+d",
          "ctrl+u",
          "gg",
          "G",
          "n",
          "p",
        ],
      },
      { heading: "Annotation", labels: ["a", "A", "x", "X", "e"] },
      { heading: "Files", labels: ["o", "r"] },
      { heading: "Exit", labels: ["d", "q / esc"] },
      { heading: "Help", labels: ["?"] },
    ];

    const headingRows = groups.map(({ heading }) =>
      boxRows.findIndex((row) => row.startsWith(`│ ${heading} `)),
    );
    let previous = -1;
    for (const at of headingRows) {
      expect(at).toBeGreaterThan(previous);

      previous = at;
    }

    for (const [section, { labels }] of groups.entries()) {
      const start = headingRows[section]!;
      const end = headingRows[section + 1] ?? boxRows.length;
      for (const label of labels) {
        const at = boxRows.findIndex((row) => row.startsWith(`│ ${label} `));

        expect(at).toBeGreaterThan(start);
        expect(at).toBeLessThan(end);
      }
    }
  });

  test("diff text stays visible beside the box", () => {
    const lines = Array.from({ length: 20 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    viewer.press("?");
    const covered = viewer
      .render(80)
      .filter((row) => row.includes("│") && row.includes("+line"));

    expect(covered.length).toBeGreaterThan(0);

    for (const row of covered) {
      expect(row.indexOf("│")).toBeGreaterThan(row.indexOf("+line"));
    }
  });

  test("the window renders centered with a consistent width", () => {
    const v = makeViewer();
    v.press("?");

    const boxRows = v.render(80).filter((row) => /[│╭╰]/u.test(row));

    expect(boxRows.length).toBeGreaterThan(0);

    const contentRows = boxRows.filter((row) => row.includes("│"));

    expect(new Set(contentRows.map((row) => row.indexOf("│"))).size).toBe(1);
    expect(new Set(boxRows.map((row) => visibleWidth(row))).size).toBe(1);
  });

  test("q, ctrl+c, escape, and ? close the help overlay", () => {
    for (const key of ["q", "\u0003", "\u001b", "?"]) {
      const v = makeViewer();
      v.press("?");
      v.press(key);

      expect(v.helpIsOpen()).toBe(false);
      expect(v.doneCalls()).toBe(0);
    }
  });

  test("unhandled keys are ignored while open", () => {
    const v = makeViewer();
    v.press("?");

    v.press("x");

    expect(v.helpIsOpen()).toBe(true);
  });

  test("viewer keys work after closing", () => {
    const v = makeViewer();
    v.press("?");
    v.press("q");

    expect(v.helpIsOpen()).toBe(false);
    expect(v.lineAt(0).comment).toBeUndefined();

    v.press("j");
    v.annotate("moved");

    expect(v.lineAt(1).comment?.text).toBe("moved");
  });
});

describe("o — open in editor and resync", () => {
  /** Cursor rows get bracketed, so the highlighted line is identifiable in renders. */
  function cursorTheme(): ExtensionTheme {
    return {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      bg: (_color: string, text: string) => `[${text}]`,
      style: (_tokens: string | undefined, text: string) => text,
    } as unknown as ExtensionTheme;
  }

  test("env notify renders as a transient status message; the next key clears it", () => {
    // The host's notify does not paint inside overlays, so the viewer shows
    // Its own transient status row. The underlying notify stays uncalled.
    let underlyingNotifyCalls = 0;
    const env: ViewerEnv = {
      cwd: "/repo",
      notify: () => {
        underlyingNotifyCalls++;
      },
      editorCommand: () => {},
      readText: () => {
        throw new Error("not expected in this test");
      },
      editInEditor: () => {
        throw new Error("not expected in this test");
      },
      recapture: () => {
        throw new Error("not expected in this test");
      },
    };
    const { ui } = fakeUi(40);
    const viewer = buildHarness({
      files: [
        textFile("a.ts", [
          {
            header: "@@ -1,2 +1,2 @@",
            lines: [add("alpha", 1), add("beta", 2)],
          },
        ]),
      ],
      ui,
      env,
    });

    viewer.press("o");
    const title = viewer.render(80)[0]!;

    expect(title).toContain(
      "Set $VISUAL or $EDITOR to edit in an external editor.",
    );
    expect(underlyingNotifyCalls).toBe(0);

    viewer.press("j");

    expect(viewer.render(80)[0]).not.toContain("$VISUAL");
  });

  test("the full flow lands: annotation follows the moved line into the final tree", async () => {
    const lines = [add("alpha", 1), add("beta", 2)];
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [{ header: "@@ -1,2 +1,2 @@", lines }], "alpha\nbeta\n"),
      textFile("b.ts", [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [add("gamma", 1), add("delta", 2)],
        },
      ]),
    ];
    const fresh = textFile(
      "a.ts",
      [
        {
          header: "@@ -1,2 +1,3 @@",
          lines: [ctx("alpha", 1, 1), ctx("beta", 2, 2), add("tail", 3)],
        },
      ],
      "alpha\nbeta\ntail\n",
    );
    let onDisk = "alpha\nbeta\n";
    const env: ViewerEnv = {
      cwd: "/repo",
      notify: () => {},
      editorCommand: () => "ed",
      readText: async (p) => {
        await Promise.resolve();
        return p === "/repo/a.ts" ? onDisk : undefined;
      },
      editInEditor: async () => {
        onDisk = "alpha\nbeta\ntail\n";
        await Promise.resolve();
        return 0;
      },
      recapture: async () => {
        await Promise.resolve();
        return [fresh, files[1]!];
      },
    };

    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui, theme: cursorTheme(), env });

    viewer.press("j");
    viewer.annotate("c1");

    viewer.press("o");
    // The reconciled file replaces a.ts; its third hunk line is the signal.
    await drainUntil(() =>
      viewer.render(80).some((row) => row.includes("@@ -1,2 +1,3 @@")),
    );

    const rows = viewer.render(80);
    // The bracketed `[N/M]` file header also contains "[", so exclude it;
    // The cursor row is the only other bg-painted row.
    const cursorOn = rows.filter((r) => r.includes("[") && !r.includes("/"));

    expect(cursorOn).toHaveLength(1);
    // Cursor restored to the moved line
    expect(cursorOn[0]).toContain("beta");
    expect(rows.some((r) => r.includes("●") && r.includes("c1"))).toBe(true);

    const final = viewer.files();

    expect(final).toHaveLength(2);
    // Untouched files pass through by reference.
    expect(final[1]).toBe(files[1]);
    expect(final[0]!.path).toBe("a.ts");
    // The recaptured file landed: only the fresh tree carries "tail".
    expect(lineBy(final, "tail").kind).toBe("add");
    expect(lineBy(final, "beta").comment?.text).toBe("c1");
  });

  test("the last file reverting clears its comments and finishes", async () => {
    const lines = [ctx("one", 1, 1), add("two", 2)];
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [{ header: "@@", lines }]),
    ];
    let onDisk = "one\ntwo\n";
    const env: ViewerEnv = {
      cwd: "/repo",
      notify: () => {},
      editorCommand: () => "ed",
      readText: async () => {
        await Promise.resolve();
        return onDisk;
      },
      editInEditor: async () => {
        // Edit reverts the only change
        onDisk = "one\n";
        await Promise.resolve();
        return 0;
      },
      recapture: async () => {
        await Promise.resolve();
        return [];
      },
    };

    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui, env });

    viewer.press("j");
    viewer.annotate("c1");

    viewer.press("o");
    await drainUntil(() => viewer.doneCalls() === 1);

    expect(viewer.render(80)[0]).toContain(
      "No unstaged changes remain — finishing.",
    );

    expect(viewer.files()).toEqual([]);
  });

  test("a mid-ring removal splices the files array and renumbers entries", async () => {
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [
        { header: "@@ -1,2 +1,2 @@", lines: [add("alpha", 1), add("beta", 2)] },
      ]),
      textFile("b.ts", [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [add("gamma", 1), add("delta", 2)],
        },
      ]),
    ];
    let onDisk = "alpha\nbeta\n";
    const env: ViewerEnv = {
      cwd: "/repo",
      notify: () => {},
      editorCommand: () => "ed",
      readText: async () => {
        await Promise.resolve();
        return onDisk;
      },
      editInEditor: async () => {
        // a.ts no longer differs
        onDisk = "alpha\n";
        await Promise.resolve();
        return 0;
      },
      recapture: async () => {
        await Promise.resolve();
        return [files[1]!];
      },
    };

    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui, env });

    const before = viewer.render(80);

    expect(before.some((r) => r.includes("[1/2]"))).toBe(true);

    viewer.press("o");
    // b.ts becomes the only file; its header is the splice signal.
    await drainUntil(() => viewer.render(80).some((r) => r.includes("[1/1]")));

    const after = viewer.render(80);

    expect(after[0]).toContain(
      "1 file no longer differs — removed from the review.",
    );
    expect(after.some((r) => r.includes("[1/1]"))).toBe(true);
    expect(after.some((r) => r.includes("gamma"))).toBe(true);

    const final = viewer.files();

    expect(final).toHaveLength(1);
    expect(final[0]).toBe(files[1]);
  });
});

describe("r — rescan and reconcile", () => {
  /** Cursor rows get bracketed, so the highlighted line is identifiable in renders. */
  function bracketedRows(rows: readonly string[]): readonly string[] {
    return rows.filter((r) => r.includes("[") && !r.includes("/"));
  }

  function sweepEnv(
    recapture: () => Promise<readonly DiffFile[]> | readonly DiffFile[],
  ): ViewerEnv {
    return {
      cwd: "/repo",
      notify: () => {},
      editorCommand: () => {
        throw new Error("not expected in this test");
      },
      readText: async (p) => {
        await Promise.resolve();
        return STUB_FILE_TEXT[p];
      },
      editInEditor: () => {
        throw new Error("not expected in this test");
      },
      recapture: async () => {
        const fresh = await recapture();
        return fresh;
      },
    };
  }

  function annotatedAFile(): Extract<DiffFile, { kind: "text" }> {
    return textFile(
      "a.ts",
      [{ header: "@@ -1,2 +1,2 @@", lines: [add("alpha", 1), add("beta", 2)] }],
      "alpha\nbeta\n",
    );
  }

  test("r moves an annotation, appends a file, removes a vanished one, and emits the composed status", async () => {
    const bFile = textFile(
      "b.ts",
      [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [add("gamma", 1), add("delta", 2)],
        },
      ],
      "gamma\ndelta\n",
    );
    const kFile = textFile(
      "k.ts",
      [{ header: "@@ -0,0 +1,1 @@", lines: [add("kappa", 1)] }],
      "kappa\n",
    );
    const freshA = textFile(
      "a.ts",
      [
        {
          header: "@@ -1,2 +1,3 @@",
          lines: [ctx("alpha", 1, 1), add("extra", 2), add("beta", 3)],
        },
      ],
      "alpha\nextra\nbeta\n",
    );
    const freshH = textFile(
      "h.ts",
      [{ header: "@@ -0,0 +1,1 @@", lines: [add("horizon", 1)] }],
      "horizon\n",
    );
    const env = sweepEnv(() => [freshA, bFile, freshH]);

    const { ui } = fakeUi(40);
    const viewer = buildHarness({
      files: [annotatedAFile(), bFile, kFile],
      ui,
      env,
    });

    viewer.press("j");
    viewer.annotate("c1");

    viewer.press("r");
    await drainUntil(() =>
      viewer.render(80)[0]!.includes("1 new file added to the review"),
    );

    const rows = viewer.render(80);

    expect(rows[0]).toContain("1 file no longer differs");
    expect(rows[0]).toContain("1 new file added to the review");

    const final = viewer.files();

    expect(final.map((f) => f.path)).toEqual(["a.ts", "b.ts", "h.ts"]);

    const beta = lineBy(final, "beta");
    if (beta.kind === "del") {
      throw new Error("expected a non-deleted line");
    }

    // The annotation followed beta into the shifted fresh capture.
    expect(beta.comment?.text).toBe("c1");
    expect(beta.newLine).toBe(3);

    // k.ts is gone from the tree with its annotations.
    expect(final.some((f) => f.path === "k.ts")).toBe(false);
  });

  test("a second r while the first is in flight is ignored", async () => {
    const gate = Promise.withResolvers<readonly DiffFile[]>();
    let recaptures = 0;
    const env = sweepEnv(
      (): readonly DiffFile[] | Promise<readonly DiffFile[]> => {
        recaptures++;
        return gate.promise;
      },
    );

    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files: [annotatedAFile()], ui, env });

    viewer.press("r");
    viewer.press("r");

    gate.resolve([annotatedAFile()]);
    await drainUntil(() => recaptures === 1);

    expect(recaptures).toBe(1);
  });

  test("a recapture failure leaves the tree untouched and shows the error", async () => {
    const files: NonEmpty<DiffFile> = [annotatedAFile()];
    const env = sweepEnv(() => {
      throw new Error("git exploded");
    });

    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui, env });

    viewer.press("r");
    await drainUntil(() => viewer.render(80)[0]!.includes("git exploded"));

    expect(viewer.doneCalls()).toBe(0);
    expect(viewer.files()).toBe(files);
  });

  test("an empty rescan finishes with the notice and an empty result", async () => {
    const env = sweepEnv(() => []);

    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files: [annotatedAFile()], ui, env });

    viewer.press("r");
    await drainUntil(() => viewer.doneCalls() === 1);

    expect(viewer.render(80)[0]).toContain(
      "No unstaged changes remain — finishing.",
    );
    expect(viewer.files()).toEqual([]);
  });

  test("a and e do nothing while a sweep is in flight", async () => {
    const gate = Promise.withResolvers<readonly DiffFile[]>();
    const env = sweepEnv(
      (): readonly DiffFile[] | Promise<readonly DiffFile[]> => gate.promise,
    );

    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files: [annotatedAFile()], ui, env });

    viewer.press("r");
    viewer.press("a");

    expect(viewer.render(80).some((r) => r.includes("annotate L"))).toBe(false);

    viewer.press("e");

    expect(viewer.render(80).some((r) => r.includes("ask L"))).toBe(false);

    gate.resolve([annotatedAFile()]);
    await drainUntil(() => viewer.render(80)[0]!.includes("Rescan complete"));

    viewer.press("a");

    expect(viewer.render(80).some((r) => r.includes("annotate L"))).toBe(true);
  });

  test("the current file's cursor follows the moved line; other cursors clamp", async () => {
    const cursorTheme: ExtensionTheme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      bg: (_color: string, text: string) => `[${text}]`,
      style: (_tokens: string | undefined, text: string) => text,
    } as unknown as ExtensionTheme;
    const bFile = textFile(
      "b.ts",
      [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [add("gamma", 1), add("delta", 2)],
        },
      ],
      "gamma\ndelta\n",
    );
    // b.ts lost its delta line in the fresh capture.
    const freshB = textFile(
      "b.ts",
      [{ header: "@@ -1,1 +1,1 @@", lines: [ctx("gamma", 1, 1)] }],
      "gamma\n",
    );
    const freshA = textFile(
      "a.ts",
      [
        {
          header: "@@ -1,2 +1,3 @@",
          lines: [ctx("alpha", 1, 1), add("extra", 2), add("beta", 3)],
        },
      ],
      "alpha\nextra\nbeta\n",
    );
    const env = sweepEnv(() => [freshA, freshB]);

    const { ui } = fakeUi(40);
    const viewer = buildHarness({
      files: [annotatedAFile(), bFile],
      ui,
      theme: cursorTheme,
      env,
    });

    // Move b.ts's cursor onto its last row.
    viewer.press("n");
    viewer.press("j");
    viewer.press("p");
    viewer.press("j");

    viewer.press("r");
    await drainUntil(() =>
      viewer.render(80).some((r) => r.includes("Rescan complete")),
    );

    // a.ts's cursor followed beta onto its new row.
    const onA = bracketedRows(viewer.render(80));

    expect(onA).toHaveLength(1);
    expect(onA[0]).toContain("beta");

    // b.ts's cursor clamped from delta onto gamma.
    viewer.press("n");
    const onB = bracketedRows(viewer.render(80));

    expect(onB).toHaveLength(1);
    expect(onB[0]).toContain("gamma");
  });
});

describe("title line counts", () => {
  test("title shows the current file's counts and follows n", () => {
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [
        {
          header: "@@",
          lines: [del("old", 1), ctx("keep", 2, 2), add("new", 2)],
        },
      ]),
      textFile("b.ts", [
        {
          header: "@@",
          lines: [del("gone", 1), add("gamma", 1), add("delta", 2)],
        },
      ]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    expect(viewer.render(80)[0] ?? "").toContain(
      "walkthrough · unstaged changes · ~1 · 0 comments",
    );

    viewer.press("n");

    expect(viewer.render(80)[0] ?? "").toContain(
      "walkthrough · unstaged changes · +1 ~1 · 0 comments",
    );
  });

  test("zero counts are omitted individually", () => {
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [
        {
          header: "@@",
          lines: [del("old", 1), add("alpha", 1), add("beta", 2)],
        },
      ]),
    ];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    const row = viewer.render(80)[0] ?? "";

    expect(row).toContain("+1 ~1 · 0 comments");
    expect(row).not.toContain("-0");
  });

  test("binary file title has no counts segment and no extra separator", () => {
    const files: NonEmpty<DiffFile> = [binaryFile("img.png")];
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files, ui });

    expect(viewer.render(80)[0] ?? "").toContain(
      "walkthrough · unstaged changes · 0 comments",
    );
    expect(viewer.render(80)[0] ?? "").not.toMatch(/[+~-]0/u);
  });

  test("resync refreshes the counts", async () => {
    const initial = textFile("a.ts", [
      { header: "@@", lines: [add("alpha", 1)] },
    ]);
    const fresh = textFile("a.ts", [
      { header: "@@", lines: [del("old", 1), add("alpha", 1), add("beta", 2)] },
    ]);
    const env: ViewerEnv = {
      cwd: "/repo",
      notify: () => {},
      editorCommand: () => {
        throw new Error("not expected in this test");
      },
      readText: async (p) => {
        await Promise.resolve();
        return STUB_FILE_TEXT[p];
      },
      editInEditor: () => {
        throw new Error("not expected in this test");
      },
      recapture: async () => {
        await Promise.resolve();
        return [fresh];
      },
    };
    const { ui } = fakeUi(40);
    const viewer = buildHarness({ files: [initial], ui, env });

    expect(viewer.render(80)[0] ?? "").toContain("+1 · 0 comments");

    viewer.press("r");
    await drainUntil(() =>
      (viewer.render(80)[0] ?? "").includes("+1 ~1 · 0 comments"),
    );

    expect(viewer.render(80)[0] ?? "").not.toContain("-0");
  });
});
