import { describe, expect, test } from "bun:test";

import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import type { AskModel } from "./asker";
import type { DiffFile, DiffLine } from "./diff";
import type { ViewerEnv } from "./editor";
import { buildAnnotationsPrompt } from "./prompt";
import { countComments } from "./review-model";
import {
  add,
  binaryFile,
  ctx,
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
  let doneCalls = 0;

  const viewer = new WalkthroughViewer(
    files,
    ui,
    identityTheme(),
    () => {
      doneCalls++;
    },
    ask,
    env,
  );

  return {
    viewer,
    files,
    lines,
    renderCount,
    doneCalls: () => doneCalls,
  };
}

function annotate(viewer: WalkthroughViewer, text: string): void {
  viewer.handleInput("a");
  for (const ch of text) {
    viewer.handleInput(ch);
  }
  viewer.handleInput("\r");
}

describe("cursor movement and annotate", () => {
  test("j moves down; comment lands on the moved-to line", () => {
    const v = makeViewer();

    v.viewer.handleInput("j");
    annotate(v.viewer, "c1");

    expect(v.lines[1]!.comment).toBe("c1");
    expect(v.lines[0]!.comment).toBeUndefined();
  });

  test("down arrow moves down", () => {
    const v = makeViewer();

    v.viewer.handleInput("\x1B[B");
    annotate(v.viewer, "c1");

    expect(v.lines[1]!.comment).toBe("c1");
  });

  test("k moves back up; up arrow stays at the top", () => {
    const v = makeViewer();

    v.viewer.handleInput("j");
    v.viewer.handleInput("k");
    annotate(v.viewer, "top");

    expect(v.lines[0]!.comment).toBe("top");

    const w = makeViewer();

    w.viewer.handleInput("\x1B[A");
    annotate(w.viewer, "top");

    expect(w.lines[0]!.comment).toBe("top");
  });

  test("j clamps at the last line of the current file", () => {
    const v = makeViewer();

    for (let i = 0; i < 10; i++) {
      v.viewer.handleInput("j");
    }
    annotate(v.viewer, "last");

    expect(v.lines[1]!.comment).toBe("last");
    expect(v.lines[3]!.comment).toBeUndefined();
  });

  test("annotate prompt shows the target line number", () => {
    const v = makeViewer();

    // beta → L2
    v.viewer.handleInput("j");
    v.viewer.handleInput("a");

    const boxTop = v.viewer
      .render(80)
      .find((row) => row.includes("annotate L2"));

    expect(boxTop).toBeDefined();
    expect(boxTop!.includes("╭─ annotate L2")).toBe(true);
  });
});

describe("file switch", () => {
  test("n shows the next file's first line, p back", () => {
    const v = makeViewer();

    v.viewer.handleInput("n");
    annotate(v.viewer, "c2");

    expect(v.lines[2]!.comment).toBe("c2");

    v.viewer.handleInput("p");
    annotate(v.viewer, "c1");

    expect(v.lines[0]!.comment).toBe("c1");
    expect(v.lines[2]!.comment).toBe("c2");
  });

  test("n/p swap the rendered file", () => {
    const v = makeViewer();

    const before = v.viewer.render(80);

    expect(before[1]).toContain("[1/2] a.ts");
    expect(before.some((line) => line.includes("b.ts"))).toBe(false);

    v.viewer.handleInput("n");
    const after = v.viewer.render(80);

    expect(after[1]).toContain("[2/2] b.ts");
    expect(after.some((line) => line.includes("a.ts"))).toBe(false);

    v.viewer.handleInput("p");

    expect(v.viewer.render(80)[1]).toContain("[1/2] a.ts");
  });

  test("wraps at both ends", () => {
    const v = makeViewer();

    // a.ts → wraps to b.ts
    v.viewer.handleInput("p");

    expect(v.viewer.render(80)[1]).toContain("[2/2] b.ts");

    // Back to a.ts
    v.viewer.handleInput("n");
    // a.ts → b.ts
    v.viewer.handleInput("n");
    // Wraps to a.ts
    v.viewer.handleInput("n");

    expect(v.viewer.render(80)[1]).toContain("[1/2] a.ts");
  });

  test("first visit to a file starts at its first line", () => {
    const v = makeViewer();

    // a.ts: beta (index 1)
    v.viewer.handleInput("j");
    // b.ts: never visited, starts at gamma (index 0)
    v.viewer.handleInput("n");
    annotate(v.viewer, "g");

    expect(v.lines[2]!.comment).toBe("g");
    expect(v.lines[3]!.comment).toBeUndefined();
  });

  test("n/p on a single file do nothing and request no render", () => {
    const lines = Array.from({ length: 3 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("only.ts", [{ header: "@@", lines }]),
    ];
    const { ui, renderCount } = fakeUi(40);
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    viewer.render(80);
    // Move within the single file
    viewer.handleInput("j");
    const before = renderCount();
    viewer.handleInput("n");
    viewer.handleInput("p");

    expect(renderCount()).toBe(before);

    annotate(viewer, "c");

    // Cursor unaffected by the no-op switches
    expect(lines[1]!.comment).toBe("c");
    expect(viewer.render(80)[1]).toContain("[1/1] only.ts");
  });
});

describe("cursor position restore across file switches", () => {
  test("returning to a file restores its cursor position", () => {
    const v = makeViewer();

    // a.ts: beta
    v.viewer.handleInput("j");
    // b.ts: gamma (first visit)
    v.viewer.handleInput("n");
    annotate(v.viewer, "b");
    // Back to a.ts
    v.viewer.handleInput("p");
    annotate(v.viewer, "a");

    // beta, not alpha
    expect(v.lines[1]!.comment).toBe("a");
    // Gamma, untouched
    expect(v.lines[2]!.comment).toBe("b");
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
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    // a.ts: beta
    viewer.handleInput("j");
    // b.ts: gamma (first visit)
    viewer.handleInput("n");
    annotate(viewer, "b");
    // c.ts: epsilon (first visit)
    viewer.handleInput("n");
    annotate(viewer, "c");
    // Wraps back to a.ts
    viewer.handleInput("n");
    annotate(viewer, "a");

    // beta restored
    expect(lines[1]!.comment).toBe("a");
    expect(lines[2]!.comment).toBe("b");
    expect(lines[4]!.comment).toBe("c");
  });

  test("returning to a scrolled file restores the exact visible window", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
      textFile("small.ts", [{ header: "@@", lines: [add("small", 1)] }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    // BodyRows = 37
    viewer.render(80);
    // Cursor to row 40
    for (let i = 0; i < 40; i++) {
      viewer.handleInput("j");
    }
    // Scroll moves the offset to 4
    viewer.render(80);
    // Cursor 39; offset stays 4
    viewer.handleInput("k");
    const before = viewer.render(80);

    // small.ts: first visit, cursor 0
    viewer.handleInput("n");
    viewer.render(80);
    // Back to big.ts
    viewer.handleInput("p");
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
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    viewer.render(80);
    // a.ts: beta
    viewer.handleInput("j");
    // Logo.png: no cursor rows, cursor stays 0
    viewer.handleInput("n");
    // No-op on binary
    viewer.handleInput("j");

    const binary = viewer.render(80);

    expect(binary[1]).toContain("[2/2] logo.png");
    expect(binary[2]).toContain("binary file — not displayed");

    // Back to a.ts
    viewer.handleInput("p");
    annotate(viewer, "a");

    // beta restored
    expect(lines[1]!.comment).toBe("a");
  });
});

describe("page keys", () => {
  test("ctrl+f advances one viewport of body rows (render(80) sets 37), with a render request", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui, renderCount } = fakeUi(40);
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    // ViewportRows = 38 → bodyRows = 37
    viewer.render(80);
    const before = renderCount();
    // Ctrl+f: +37 rows
    viewer.handleInput("\u0006");

    expect(renderCount()).toBe(before + 1);

    annotate(viewer, "pd");

    expect(lines[37]!.comment).toBe("pd");
    expect(lines[37]!.newLine).toBe(38);
  });

  test("ctrl+b goes back one viewport", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    viewer.render(80);
    viewer.handleInput("\u0006");
    // Ctrl+b: -37 rows
    viewer.handleInput("\u0002");

    annotate(viewer, "pu");

    expect(lines[0]!.comment).toBe("pu");
  });

  test("ctrl+d advances half a viewport (half of 37 = 18), with a render request, and not done", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui, renderCount } = fakeUi(40);
    let doneCalls = 0;
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {
        doneCalls++;
      },
      rejectAsk(),
      stubEnv(),
    );

    // ViewportRows = 38 → bodyRows = 37, half = 18
    viewer.render(80);
    const before = renderCount();
    // Ctrl+d
    viewer.handleInput("\u0004");

    expect(renderCount()).toBe(before + 1);
    expect(doneCalls).toBe(0);

    annotate(viewer, "cd");

    expect(lines[18]!.comment).toBe("cd");
    expect(lines[18]!.newLine).toBe(19);
  });

  test("three ctrl+d scroll the content: line38 in, line0 out", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    viewer.render(80);
    viewer.handleInput("\u0004");
    viewer.handleInput("\u0004");
    viewer.handleInput("\u0004");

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
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    viewer.render(80);
    viewer.handleInput("\u0004");
    viewer.handleInput("\u0004");
    viewer.handleInput("\u0004");
    viewer.handleInput("\u0004");

    annotate(viewer, "cd");

    expect(lines[49]!.comment).toBe("cd");
  });

  test("ctrl+u scrolls back up; two presses undo two and line0 is back on screen", () => {
    const lines = Array.from({ length: 50 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    viewer.render(80);
    viewer.handleInput("\u0004");
    viewer.handleInput("\u0004");
    // Ctrl+u
    viewer.handleInput("\u0015");
    viewer.handleInput("\u0015");

    annotate(viewer, "cu");

    const out = viewer.render(80);

    expect(lines[0]!.comment).toBe("cu");
    expect(out.some((line) => line.includes("line0"))).toBe(true);
  });
});

describe("annotate prompt lifecycle", () => {
  test("escape closes the prompt without saving", () => {
    const v = makeViewer();
    const before = v.renderCount();

    v.viewer.handleInput("a");
    v.viewer.handleInput("c");
    v.viewer.handleInput("1");
    v.viewer.handleInput("\x1B");

    expect(v.lines[0]!.comment).toBeUndefined();
    expect(v.renderCount()).toBeGreaterThan(before);

    // Prompt closed: j moves the cursor again instead of typing into the input.
    v.viewer.handleInput("j");
    annotate(v.viewer, "c2");

    expect(v.lines[1]!.comment).toBe("c2");
  });

  test("annotating a commented line prefills; untouched submit keeps the comment", () => {
    const v = makeViewer();
    annotate(v.viewer, "keep me");

    // Input prefilled with "keep me"
    v.viewer.handleInput("a");
    // Submit untouched
    v.viewer.handleInput("\r");

    expect(v.lines[0]!.comment).toBe("keep me");
  });

  test("submitting an emptied value deletes an existing comment", () => {
    const v = makeViewer();
    annotate(v.viewer, "keep me");

    v.viewer.handleInput("a");
    // Backspace
    for (let i = 0; i < 10; i++) {
      v.viewer.handleInput("\x7f");
    }
    v.viewer.handleInput("\r");

    expect(v.lines[0]!.comment).toBeUndefined();
  });
});

describe("annotate popup", () => {
  function bigViewer(rows: number): WalkthroughViewer {
    const lines = Array.from({ length: rows }, (_, i) =>
      add(`line${i}`, i + 1),
    );
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    return new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );
  }

  test("box renders centered with a one-cell margin", () => {
    const v = makeViewer();
    v.viewer.handleInput("a");

    const out = v.viewer.render(80);

    expect(out[18]).toContain("annotate L1");
    expect(out[18]!.startsWith(" ╭")).toBe(true);
    expect(out[19]!.startsWith(" │")).toBe(true);
    expect(out[20]!.startsWith(" ╰")).toBe(true);
  });

  test("the popup no longer shrinks the viewport", () => {
    const viewer = bigViewer(50);
    viewer.handleInput("a");

    const out = viewer.render(80);

    expect(out.some((row) => row.includes("line35"))).toBe(true);
  });

  test("long input stays one row and scrolls horizontally at the width cap", () => {
    const viewer = bigViewer(2);
    viewer.handleInput("a");
    for (const ch of `abcdefghij${"x".repeat(90)}`) {
      viewer.handleInput(ch);
    }

    const boxRows = viewer.render(80).filter((row) => /[╭╰│]/u.test(row));

    expect(boxRows.length).toBe(3);

    const content = boxRows[1]!;

    expect(content).toContain("xxxxxxxxxx");
    expect(content).not.toContain("abcdefghij");
  });
});

interface AskCall {
  prompt: string;
  signal: AbortSignal;
  deltas: (text: string) => void;
  resolve: (reply: string) => void;
  reject: (error: Error) => void;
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

function askLine(viewer: WalkthroughViewer, question: string): void {
  viewer.handleInput("e");
  for (const ch of question) {
    viewer.handleInput(ch);
  }
  viewer.handleInput("\r");
}

describe("ask the model", () => {
  test("e opens the popup; submit closes it and queues the ask with the exact prompt", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);

    v.viewer.handleInput("e");

    expect(v.viewer.render(80).some((row) => row.includes("ask L1"))).toBe(
      true,
    );

    for (const ch of "what does this do?") {
      v.viewer.handleInput(ch);
    }
    v.viewer.handleInput("\r");
    await drainUntil(() => calls.length === 1);

    expect(calls[0]!.prompt).toBe(
      "Answer this question about the tagged line of code in a few short bullet points.\n\na.ts:\n- Line 1: +alpha\n  Question: what does this do?\n\na.ts (current content, line numbers prepended):\n1 | alpha\n2 | beta\n",
    );

    const out = v.viewer.render(80);

    expect(out.some((row) => row.includes("ask L1"))).toBe(false);
    // Pending row directly below alpha
    expect(out[4]!.trimEnd()).toBe("   ?");
  });

  test("empty or whitespace question closes the popup without asking", () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);

    v.viewer.handleInput("e");
    v.viewer.handleInput("\r");

    expect(calls.length).toBe(0);
    expect(v.viewer.render(80).some((row) => row.includes("ask L1"))).toBe(
      false,
    );

    v.viewer.handleInput("e");
    for (const ch of "   ") {
      v.viewer.handleInput(ch);
    }
    v.viewer.handleInput("\r");

    expect(calls.length).toBe(0);
  });

  test("deltas stream live; the reply lands as an answered row under the line", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    askLine(v.viewer, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.deltas("partial ");

    expect(v.viewer.render(80).some((row) => row.includes("partial"))).toBe(
      true,
    );

    calls[0]!.deltas("answer");

    expect(
      v.viewer.render(80).some((row) => row.includes("partial answer")),
    ).toBe(true);

    const before = v.renderCount();
    calls[0]!.resolve("partial answer");
    await drainUntil(() => v.renderCount() > before);

    const out = v.viewer.render(80);
    const lineAt = out.findIndex((row) => row.includes("alpha"));
    const qaAt = out.findIndex((row) => row.includes("partial answer"));

    expect(qaAt).toBe(lineAt + 1);
    expect(out[qaAt]!.trimStart().startsWith("?")).toBe(true);
  });

  test("a long single-line answer wraps across rows", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    askLine(v.viewer, "why?");
    await drainUntil(() => calls.length === 1);

    const answer = Array.from({ length: 40 }, (_, i) => `tok${i}`).join(" ");
    calls[0]!.resolve(answer);
    await drainUntil(() =>
      v.viewer.render(80).some((row) => row.includes("tok0")),
    );

    const out = v.viewer.render(80);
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
    askLine(v.viewer, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.resolve("- one\r\n- two\r\n- three");
    await drainUntil(() =>
      v.viewer.render(80).some((row) => row.includes("- three")),
    );

    const out = v.viewer.render(80);
    const firstAt = out.findIndex((row) => row.startsWith("   ? - one"));

    expect(firstAt).toBeGreaterThan(-1);
    expect(out[firstAt + 1]!.startsWith("   ↪ - two")).toBe(true);
    expect(out[firstAt + 2]!.startsWith("   ↪ - three")).toBe(true);
  });

  test("rejection lands as a failed row with the error message", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    askLine(v.viewer, "why?");
    await drainUntil(() => calls.length === 1);

    const before = v.renderCount();
    calls[0]!.reject(new Error("boom"));
    await drainUntil(() => v.renderCount() > before);

    expect(v.viewer.render(80).some((row) => row.includes("error: boom"))).toBe(
      true,
    );
  });

  test("re-asking replaces the state; stale events from the first ask are ignored", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    askLine(v.viewer, "first?");
    await drainUntil(() => calls.length === 1);

    // Re-ask the same line; the popup prefills with the first question.
    v.viewer.handleInput("e");
    for (let i = 0; i < 10; i++) {
      v.viewer.handleInput("\x7f");
    }
    for (const ch of "second?") {
      v.viewer.handleInput(ch);
    }
    v.viewer.handleInput("\r");

    // The chain serializes: the second call waits for the first to settle.
    expect(calls.length).toBe(1);

    calls[0]!.deltas("stale");

    expect(v.viewer.render(80).some((row) => row.includes("stale"))).toBe(
      false,
    );

    calls[0]!.resolve("stale answer");
    await drainUntil(() => calls.length === 2);

    expect(calls[1]!.prompt).toContain("Question: second?");

    calls[1]!.deltas("fresh");

    expect(v.viewer.render(80).some((row) => row.includes("fresh"))).toBe(true);

    calls[1]!.resolve("second answer");
    await drainUntil(() =>
      v.viewer.render(80).some((row) => row.includes("second answer")),
    );

    const out = v.viewer.render(80);

    expect(out.some((row) => row.includes("second answer"))).toBe(true);
    expect(out.some((row) => row.includes("stale"))).toBe(false);
  });

  test("the second ask starts only after the first settles", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    askLine(v.viewer, "q1");
    await drainUntil(() => calls.length === 1);

    // beta
    v.viewer.handleInput("j");
    askLine(v.viewer, "q2");

    expect(calls.length).toBe(1);

    calls[0]!.resolve("a1");
    await drainUntil(() => calls.length === 2);

    expect(calls[1]!.prompt).toContain("- Line 2: +beta");
    expect(calls[1]!.prompt).toContain("Question: q2");
  });

  test("d while pending finishes the viewer and aborts the in-flight ask", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewer(ask);
    askLine(v.viewer, "why?");
    await drainUntil(() => calls.length === 1);

    v.viewer.handleInput("d");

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
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      ask,
      env,
    );
    return { viewer, lines };
  }

  test("answer rows cannot push rows past the screen", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewportViewer(ask, 10);
    askLine(v.viewer, "why?");
    await drainUntil(() => calls.length === 1);

    const answer = Array.from({ length: 6 }, (_, i) => `bullet ${i + 1}`).join(
      "\n",
    );
    calls[0]!.resolve(answer);
    await drainUntil(() =>
      v.viewer.render(80).some((row) => row.includes("bullet 1")),
    );

    const out = v.viewer.render(80);

    expect(out.length).toBeLessThanOrEqual(12);
    expect(out.some((row) => row.includes("bullet 1"))).toBe(true);
  });

  test("cursor below an answer is visible after j", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewportViewer(ask, 10);
    askLine(v.viewer, "why?");
    await drainUntil(() => calls.length === 1);

    const answer = Array.from({ length: 6 }, (_, i) => `bullet ${i + 1}`).join(
      "\n",
    );
    calls[0]!.resolve(answer);
    await drainUntil(() =>
      v.viewer.render(80).some((row) => row.includes("bullet 1")),
    );

    for (let i = 0; i < 6; i++) {
      v.viewer.handleInput("j");
    }
    const out = v.viewer.render(80);

    expect(out.length).toBeLessThanOrEqual(12);
    expect(out.slice(0, 12).some((row) => row.includes("added line 6"))).toBe(
      true,
    );
  });

  test("cursor can jump past a screen-filling answer", async () => {
    const { ask, calls } = makeAskQueue();
    const v = makeViewportViewer(ask, 10);
    askLine(v.viewer, "why?");
    await drainUntil(() => calls.length === 1);

    const answer = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join(
      "\n",
    );
    calls[0]!.resolve(answer);
    await drainUntil(() =>
      v.viewer.render(80).some((row) => row.includes("line 1")),
    );

    v.viewer.handleInput("G");
    const out = v.viewer.render(80);

    expect(out.length).toBeLessThanOrEqual(12);
    expect(out.some((row) => row.includes("added line 10"))).toBe(true);
  });
});

describe("quit gating", () => {
  test("d finishes immediately even with comments", () => {
    const v = makeViewer();
    annotate(v.viewer, "c1");

    v.viewer.handleInput("d");

    expect(v.doneCalls()).toBe(1);
  });

  test("q with no comments finishes immediately", () => {
    const v = makeViewer();

    v.viewer.handleInput("q");

    expect(v.doneCalls()).toBe(1);
  });

  test("q with comments asks; n keeps comments, y discards and finishes", () => {
    const v = makeViewer();
    annotate(v.viewer, "c1");

    v.viewer.handleInput("q");
    const rendered = v.viewer.render(80);
    const boxAt = rendered.findIndex((row) =>
      row.includes("Discard 1 comments? y/n"),
    );

    expect(boxAt).toBe(Math.floor((rendered.length - 3) / 2) + 1);

    v.viewer.handleInput("n");

    expect(v.viewer.render(80)[0]).toContain("? for help");
    expect(countComments(v.files)).toBe(1);

    v.viewer.handleInput("q");
    v.viewer.handleInput("y");

    expect(v.doneCalls()).toBe(1);
    expect(countComments(v.files)).toBe(0);
  });
});

describe("ignored keys", () => {
  test("unbound key: no cursor move, no render", () => {
    const v = makeViewer();
    const before = v.renderCount();

    v.viewer.handleInput("x");

    expect(v.renderCount()).toBe(before);

    // Cursor never moved off the first line
    annotate(v.viewer, "c1");

    expect(v.lines[0]!.comment).toBe("c1");
  });
});

describe("gg and G jumps", () => {
  test("G jumps to the last line of the current file", () => {
    const v = makeViewer();

    v.viewer.handleInput("G");
    annotate(v.viewer, "last");

    expect(v.lines[1]!.comment).toBe("last");
    expect(v.lines[3]!.comment).toBeUndefined();
  });

  test("gg jumps to the first line", () => {
    const v = makeViewer();

    v.viewer.handleInput("j");
    v.viewer.handleInput("g");
    v.viewer.handleInput("g");
    annotate(v.viewer, "top");

    expect(v.lines[0]!.comment).toBe("top");
  });

  test("lone g shows the pending indicator and requests a render", () => {
    const v = makeViewer();
    const before = v.renderCount();

    v.viewer.handleInput("g");

    expect(v.renderCount()).toBe(before + 1);

    const out = v.viewer.render(80);

    expect(out[0]!.endsWith("g")).toBe(true);
    expect(out[0]!.length).toBe(80);

    // Dropped, resets pending; cursor never moved
    v.viewer.handleInput("x");
    // Cursor never moved off the first line
    annotate(v.viewer, "c1");

    expect(v.lines[0]!.comment).toBe("c1");
  });

  test("a key after g that is not g is dropped", () => {
    const v = makeViewer();

    // beta
    v.viewer.handleInput("j");
    v.viewer.handleInput("g");
    // Dropped: pending reset, no annotate prompt
    v.viewer.handleInput("a");

    expect(v.viewer.render(80).at(-2)).not.toContain("annotate L");

    // A works again after the reset
    annotate(v.viewer, "c");

    expect(v.lines[1]!.comment).toBe("c");
  });

  test("pending g resets after a completed sequence", () => {
    const v = makeViewer();

    v.viewer.handleInput("j");
    v.viewer.handleInput("g");
    // Alpha
    v.viewer.handleInput("g");
    // beta
    v.viewer.handleInput("j");
    annotate(v.viewer, "c");

    expect(v.lines[1]!.comment).toBe("c");
  });

  test("escape while pending is dropped; next escape quits", () => {
    const v = makeViewer();

    v.viewer.handleInput("g");
    // Dropped: pending reset, no quit
    v.viewer.handleInput("\x1B");

    expect(v.doneCalls()).toBe(0);

    // Root escape → quit (no comments)
    v.viewer.handleInput("\u001b");

    expect(v.doneCalls()).toBe(1);
  });

  test("G and gg are no-ops on a binary file", () => {
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [{ header: "@@", lines: [add("alpha", 1)] }]),
      binaryFile("logo.png"),
    ];
    const { ui, renderCount } = fakeUi(40);
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    viewer.handleInput("n");
    const before = renderCount();

    viewer.handleInput("G");

    // Root command: nothing new to draw
    expect(renderCount()).toBe(before);

    viewer.handleInput("g");

    // Pending indicator appears
    expect(renderCount()).toBe(before + 1);

    // Resolves to a no-op jump; only the indicator clears
    viewer.handleInput("g");

    expect(renderCount()).toBe(before + 2);
  });
});

describe("pending key indicator", () => {
  test("pending keys render right-aligned on the title row", () => {
    const v = makeViewer();

    v.viewer.handleInput("g");
    const out = v.viewer.render(80);

    expect(out[0]!.endsWith("g")).toBe(true);
    expect(out[0]!.length).toBe(80);
    // Rest of the layout unchanged
    expect(out[1]).toContain("[1/2] a.ts (modified)");
  });

  test("completing the chord clears the indicator", () => {
    const v = makeViewer();

    v.viewer.handleInput("g");
    // Resolves: jump to the first line
    v.viewer.handleInput("g");

    const out = v.viewer.render(80);

    expect(out[0]).toContain("walkthrough · unstaged changes · 0 comments");
    expect(out[0]!.endsWith("? for help")).toBe(true);
  });

  test("an unbound key clears the indicator", () => {
    const v = makeViewer();

    v.viewer.handleInput("g");
    // Dropped, and the indicator goes with it
    v.viewer.handleInput("x");

    const out = v.viewer.render(80);

    expect(out[0]).toContain("walkthrough · unstaged changes · 0 comments");
    expect(out[0]!.endsWith("? for help")).toBe(true);
  });
});

describe("render shape", () => {
  test("renders only the current file's rows", () => {
    const v = makeViewer();

    const out = v.viewer.render(80);

    expect(out[0]).toContain("walkthrough · unstaged changes · 0 comments");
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

    v.viewer.handleInput("n");
    const out = v.viewer.render(80);

    expect(out[1]).toContain("[2/2] b.ts (modified)");
    expect(out[2]).toBe("@@ -1,2 +1,2 @@");
    expect(out[3]).toContain("gamma");
    expect(out[4]).toContain("delta");
    expect(out.some((line) => line.includes("a.ts"))).toBe(false);
  });

  test("cursor row padded to full width; other rows shorter", () => {
    const v = makeViewer();

    const out = v.viewer.render(80);

    expect(out[3]!.length).toBe(80);
    expect(out[3]).toContain("alpha");
    expect(out[2]!.length).toBeLessThan(80);
  });

  test("header shows the live comment count", () => {
    const v = makeViewer();
    annotate(v.viewer, "c1");

    expect(v.viewer.render(80)[0]).toContain("· 1 comments");
  });

  test("binary file gets its own placeholder screen", () => {
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [{ header: "@@", lines: [add("alpha", 1)] }]),
      binaryFile("logo.png"),
    ];
    const { ui } = fakeUi(40);
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    const first = viewer.render(80);

    expect(first[1]).toContain("[1/2] a.ts (modified)");
    expect(first.some((line) => line.includes("logo.png"))).toBe(false);

    viewer.handleInput("n");
    const second = viewer.render(80);

    expect(second[1]).toContain("[2/2] logo.png (modified)");
    expect(second[2]).toContain("binary file — not displayed");
    expect(second.some((line) => line.includes("alpha"))).toBe(false);

    // No cursor rows on a binary screen
    viewer.handleInput("a");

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
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    viewer.render(80);
    // Clamp to last line
    for (let i = 0; i < 3; i++) {
      viewer.handleInput("\x04");
    }
    const out = viewer.render(80);

    expect(out[1]).toContain("[1/1] big.ts (modified)");
    expect(out.some((line) => line.includes("line0"))).toBe(false);
  });

  test("annotation renders in the marker column directly below its line", () => {
    const v = makeViewer();
    annotate(v.viewer, "c1");

    const out = v.viewer.render(80);

    expect(out[3]).toContain("+alpha");
    expect(out[4]).toBe("   ● c1");
    expect(out[5]).toContain("beta");
  });

  test("two annotations each render below their own line, in order", () => {
    const v = makeViewer();
    annotate(v.viewer, "first");
    v.viewer.handleInput("j");
    annotate(v.viewer, "second");

    const out = v.viewer.render(80);

    expect(out[3]).toContain("alpha");
    expect(out[4]).toBe("   ● first");
    expect(out[5]).toContain("beta");
    expect(out[6]).toBe("   ● second");
    // a.ts ends after its second annotation; gamma is in b.ts
    expect(out[7]).toBe("");
  });

  test("deleting the comment removes its annotation row", () => {
    const v = makeViewer();
    annotate(v.viewer, "c1");

    v.viewer.handleInput("a");
    for (let i = 0; i < 10; i++) {
      v.viewer.handleInput("\x7f");
    }
    v.viewer.handleInput("\r");

    const out = v.viewer.render(80);

    expect(v.lines[0]!.comment).toBeUndefined();
    expect(out.some((line) => line.includes("c1"))).toBe(false);
    expect(out[4]).toContain("beta");
  });

  test("discarding all comments removes every annotation row", () => {
    const v = makeViewer();
    annotate(v.viewer, "c1");

    v.viewer.handleInput("q");
    v.viewer.handleInput("y");

    const out = v.viewer.render(80);

    expect(countComments(v.files)).toBe(0);
    expect(out.some((line) => line.includes("c1"))).toBe(false);
    expect(out.some((line) => line.includes("●"))).toBe(false);
  });

  test("long annotation wraps within the viewport width", () => {
    const v = makeViewer();
    annotate(v.viewer, "x".repeat(90));

    const out = v.viewer.render(80);

    expect(visibleWidth(out[4]!)).toBeLessThanOrEqual(80);
    expect(out[4]).toContain("●");
  });

  test("annotation rows are skipped by the cursor", () => {
    const v = makeViewer();
    annotate(v.viewer, "first");
    v.viewer.handleInput("j");
    annotate(v.viewer, "second");

    expect(v.lines[0]!.comment).toBe("first");
    expect(v.lines[1]!.comment).toBe("second");
  });
});

describe("text wrapping", () => {
  function viewerWith(lines: DiffLine[]): WalkthroughViewer {
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    return new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );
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

    viewer.handleInput("j");
    const after = viewer.render(80);

    expect(visibleWidth(after[6]!)).toBe(80);
    expect(visibleWidth(after[5]!)).toBeLessThan(80);
  });

  test("long annotation comments word-wrap between words", () => {
    const v = makeViewer();
    const text = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    annotate(v.viewer, text);

    const out = v.viewer.render(80);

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
    askLine(v.viewer, "why?");
    await drainUntil(() => calls.length === 1);

    const before = v.renderCount();
    calls[0]!.reject(new Error(`boom ${"m".repeat(100)}`));
    await drainUntil(() => v.renderCount() > before);

    const out = v.viewer.render(80);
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
      viewer.handleInput("j");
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
      viewer.handleInput("j");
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
    annotate(v.viewer, "fix alpha");

    const prompt = buildAnnotationsPrompt(v.files);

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
    "toggle this help",
  ];

  function helpIsOpen(viewer: WalkthroughViewer): boolean {
    return viewer.render(80).some((row) => row.includes("toggle this help"));
  }

  test("? opens the help overlay and escape closes it", () => {
    const v = makeViewer();

    v.viewer.handleInput("?");
    const open = v.viewer.render(80).join("\n");
    for (const marker of markers) {
      expect(open).toContain(marker);
    }

    v.viewer.handleInput("\x1B");
    const closed = v.viewer.render(80).join("\n");
    for (const marker of markers) {
      expect(closed).not.toContain(marker);
    }
  });

  test("diff text stays visible beside the box", () => {
    const lines = Array.from({ length: 20 }, (_, i) => add(`line${i}`, i + 1));
    const files: NonEmpty<DiffFile> = [
      textFile("big.ts", [{ header: "@@", lines }]),
    ];
    const { ui } = fakeUi(40);
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      stubEnv(),
    );

    viewer.handleInput("?");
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
    v.viewer.handleInput("?");

    const boxRows = v.viewer.render(80).filter((row) => /[│╭╰]/u.test(row));

    expect(boxRows.length).toBeGreaterThan(0);

    const contentRows = boxRows.filter((row) => row.includes("│"));

    expect(new Set(contentRows.map((row) => row.indexOf("│"))).size).toBe(1);
    expect(new Set(boxRows.map((row) => visibleWidth(row))).size).toBe(1);
  });

  test("q, ctrl+c, escape, and ? close the help overlay", () => {
    for (const key of ["q", "\u0003", "\u001b", "?"]) {
      const v = makeViewer();
      v.viewer.handleInput("?");
      v.viewer.handleInput(key);

      expect(helpIsOpen(v.viewer)).toBe(false);
      expect(v.doneCalls()).toBe(0);
    }
  });

  test("unhandled keys are ignored while open", () => {
    const v = makeViewer();
    v.viewer.handleInput("?");

    v.viewer.handleInput("x");

    expect(helpIsOpen(v.viewer)).toBe(true);
  });

  test("viewer keys work after closing", () => {
    const v = makeViewer();
    v.viewer.handleInput("?");
    v.viewer.handleInput("q");

    expect(helpIsOpen(v.viewer)).toBe(false);
    expect(v.lines[0]!.comment).toBeUndefined();

    v.viewer.handleInput("j");
    annotate(v.viewer, "moved");

    expect(v.lines[1]!.comment).toBe("moved");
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
    const viewer = new WalkthroughViewer(
      [
        textFile("a.ts", [
          {
            header: "@@ -1,2 +1,2 @@",
            lines: [add("alpha", 1), add("beta", 2)],
          },
        ]),
      ],
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      env,
    );

    viewer.handleInput("o");
    const title = viewer.render(80)[0]!;

    expect(title).toContain(
      "Set $VISUAL or $EDITOR to edit in an external editor.",
    );
    expect(underlyingNotifyCalls).toBe(0);

    viewer.handleInput("j");

    expect(viewer.render(80)[0]).not.toContain("$VISUAL");
  });

  test("the full flow lands: annotation follows the moved line, files mutated in place", async () => {
    const lines = [add("alpha", 1), add("beta", 2)];
    const files: NonEmpty<DiffFile> = [
      textFile("a.ts", [{ header: "@@ -1,2 +1,2 @@", lines }]),
      textFile("b.ts", [
        {
          header: "@@ -1,2 +1,2 @@",
          lines: [add("gamma", 1), add("delta", 2)],
        },
      ]),
    ];
    const fresh = textFile("a.ts", [
      {
        header: "@@ -1,2 +1,3 @@",
        lines: [ctx("alpha", 1, 1), ctx("beta", 2, 2), add("tail", 3)],
      },
    ]);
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
    const viewer = new WalkthroughViewer(
      files,
      ui,
      cursorTheme(),
      () => {},
      rejectAsk(),
      env,
    );

    viewer.handleInput("j");
    annotate(viewer, "c1");

    expect(lines[1]!.comment).toBe("c1");

    viewer.handleInput("o");
    await drainUntil(() => files[0] === fresh);

    expect(files[0]).toBe(fresh);
    expect(files).toHaveLength(2);
    expect(files[1]!.path).toBe("b.ts");
    expect(fresh.hunks[0]!.lines[1]!.comment).toBe("c1");

    const rows = viewer.render(80);
    // The bracketed `[N/M]` file header also contains "[", so exclude it;
    // The cursor row is the only other bg-painted row.
    const cursorOn = rows.filter((r) => r.includes("[") && !r.includes("/"));

    expect(cursorOn).toHaveLength(1);
    // Cursor restored to the moved line
    expect(cursorOn[0]).toContain("beta");
    expect(rows.some((r) => r.includes("●") && r.includes("c1"))).toBe(true);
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
    let doneCalls = 0;
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {
        doneCalls++;
      },
      rejectAsk(),
      env,
    );

    viewer.handleInput("j");
    annotate(viewer, "c1");

    expect(lines[1]!.comment).toBe("c1");

    viewer.handleInput("o");
    await drainUntil(() => doneCalls === 1);

    // ClearComments saw the annotation
    expect(lines[1]!.comment).toBeUndefined();
    expect(viewer.render(80)[0]).toContain(
      "No unstaged changes remain — finishing.",
    );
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
    const viewer = new WalkthroughViewer(
      files,
      ui,
      identityTheme(),
      () => {},
      rejectAsk(),
      env,
    );

    const before = viewer.render(80);

    expect(before.some((r) => r.includes("[1/2]"))).toBe(true);

    viewer.handleInput("o");
    await drainUntil(() => files.length === 1);

    expect(files[0].path).toBe("b.ts");

    const after = viewer.render(80);

    expect(after[0]).toContain(
      "a.ts no longer differs — removed from the review.",
    );
    expect(after.some((r) => r.includes("[1/1]"))).toBe(true);
    expect(after.some((r) => r.includes("gamma"))).toBe(true);
  });
});
