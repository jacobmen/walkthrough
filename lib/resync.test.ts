import { describe, expect, test } from "bun:test";

import type { AskingQa, DiffFile, DiffLine } from "./diff";
import {
  type CurrentFile,
  Resync,
  type ResyncHandlers,
  type ViewerEnv,
} from "./resync";
import { annotatedLines } from "./review-model";
import type { ReconcileAllOutcome } from "./sync";
import { add, binaryFile, ctx, fakeUi, textFile } from "./test-fixtures";

/** Drains microtasks until the checked state holds; the flow is promise-only. */
async function drainUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) {
    // Draining microtasks is inherently sequential
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }

  expect(check()).toBe(true);
}

/** Records every abortAsks call so tests assert which asks were killed. */
function abortSpy(): {
  abortAsks: (initials: readonly AskingQa[]) => void;
  calls: readonly (readonly AskingQa[])[];
} {
  const calls: (readonly AskingQa[])[] = [];
  return {
    abortAsks: (initials) => {
      calls.push(initials);
    },
    calls,
  };
}

type Notifications = { message: string; type: string }[];

function stubEnv(
  overrides: {
    readonly cwd?: string;
    readonly notify?: ViewerEnv["notify"];
    readonly editorCommand?: ViewerEnv["editorCommand"];
    readonly readText?: (
      absolutePath: string,
    ) => string | undefined | Promise<string | undefined>;
    readonly editInEditor?: (
      editor: string,
      absolutePath: string,
    ) => number | Promise<number>;
    readonly recapture?:
      (() => readonly DiffFile[]) | (() => Promise<readonly DiffFile[]>);
  } = {},
): ViewerEnv & { notifications: Notifications } {
  const notifications: Notifications = [];
  const env = {
    cwd: overrides.cwd ?? "/repo",
    notify:
      overrides.notify ??
      ((message: string, type?: string) => {
        notifications.push({ message, type: type ?? "info" });
      }),
    editorCommand:
      overrides.editorCommand ??
      (() => {
        throw new Error("not expected in this test");
      }),
    readText: overrides.readText
      ? async (absolutePath: string) => {
          const text = await overrides.readText!(absolutePath);
          return text;
        }
      : () => {
          throw new Error("not expected in this test");
        },
    editInEditor: overrides.editInEditor
      ? async (editor: string, absolutePath: string) => {
          const exit = await overrides.editInEditor!(editor, absolutePath);
          return exit;
        }
      : () => {
          throw new Error("not expected in this test");
        },
    recapture: overrides.recapture
      ? async () => {
          const fresh = await overrides.recapture!();
          return fresh;
        }
      : () => {
          throw new Error("not expected in this test");
        },
  } satisfies ViewerEnv;

  return { ...env, notifications };
}

/**
 * Mutable tree the harness shares with the Resync component: `apply` records
 * the outcome and installs the reconciled files, exactly like the viewer does.
 */
interface Tree {
  files: readonly DiffFile[];
  currentIndex: number;
  cursor: number;
  cursorLine: DiffLine | undefined;
}

function makeResync(
  tree: Readonly<Tree>,
  abortAsks: (initials: readonly AskingQa[]) => void,
  env: ViewerEnv,
): {
  resync: Resync;
  outcomes: ReconcileAllOutcome[];
  files: () => readonly DiffFile[];
} {
  const outcomes: ReconcileAllOutcome[] = [];
  let { files } = tree;
  const handlers: ResyncHandlers = {
    apply: (outcome) => {
      outcomes.push(outcome);
      files = [...outcome.reconciled.map((r) => r.file), ...outcome.added];
    },
  };
  const { ui } = fakeUi(40);
  const resync = new Resync(
    (): CurrentFile => ({
      file: files[tree.currentIndex]!,
      index: tree.currentIndex,
      cursor: tree.cursor,
      cursorLine: tree.cursorLine,
    }),
    () => files,
    ui,
    abortAsks,
    env,
    handlers,
  );
  return { resync, outcomes, files: () => files };
}

function annotatedFile(path: string, lines: readonly DiffLine[], text: string) {
  return textFile(path, [{ header: "@@ -1,2 +1,2 @@", lines }], text);
}

describe("Resync.openInEditor", () => {
  test("applies the reconciled outcome with cursor-restore data", async () => {
    const annotated = ctx("two", 2, 2, { comment: "c1" });
    const tree: Tree = {
      files: [
        annotatedFile(
          "f.ts",
          [ctx("one", 1, 1), annotated, ctx("three", 3, 3)],
          "one\ntwo\nthree\n",
        ),
      ],
      currentIndex: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    let onDisk = "one\ntwo\nthree\n";
    const opened: { path?: string } = {};
    const fresh = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,3 +1,4 @@",
          lines: [
            ctx("one", 1, 1),
            ctx("two", 2, 2),
            ctx("three", 3, 3),
            add("four", 4),
          ],
        },
      ],
      "one\ntwo\nthree\nfour\n",
    );
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: (p) => (p === "/repo/f.ts" ? onDisk : undefined),
      editInEditor: (_editor, p) => {
        opened.path = p;
        onDisk = "one\ntwo\nthree\nfour\n";
        return 0;
      },
      recapture: () => [fresh],
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(opened.path).toBe("/repo/f.ts");
    expect(outcomes).toHaveLength(1);
    expect(env.notifications).toEqual([
      { message: "Rescan complete — no changes.", type: "info" },
    ]);

    const applied = outcomes[0]!;

    expect(applied.reconciled).toHaveLength(1);
    expect([...applied.reconciled[0]!.lineMap]).toEqual([1, 2, 3, 5]);

    const reconciled = applied.reconciled[0]!.file;

    expect(reconciled.kind).toBe("text");

    if (reconciled.kind !== "text") {
      throw new Error("expected a text file");
    }

    expect(reconciled.hunks[0]!.lines[1]!.comment?.text).toBe("c1");
    expect(reconciled.hunks[0]!.lines[0]!).toBe(fresh.hunks[0]!.lines[0]!);
    expect(fresh.hunks[0]!.lines[1]!.comment).toBeUndefined();
    expect(calls).toEqual([[]]);
  });

  test("an in-flight ask on a surviving line is kept, not aborted", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = add("beta", 2, { comment: "note", qa });
    const tree: Tree = {
      files: [
        annotatedFile("f.ts", [ctx("one", 1, 1), annotated], "one\nbeta\n"),
      ],
      currentIndex: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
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
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\nbeta\n",
      editInEditor: () => 0,
      recapture: () => [fresh],
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(calls).toEqual([[]]);
    expect(outcomes).toHaveLength(1);

    const reconciled = outcomes[0]!.reconciled[0]!.file;

    expect(reconciled.kind).toBe("text");

    if (reconciled.kind !== "text") {
      throw new Error("expected a text file");
    }

    expect(reconciled.hunks[0]!.lines[2]!.qa).toBe(qa);
    expect(reconciled.hunks[0]!.lines[2]!.comment?.text).toBe("note");
  });

  test("an unchanged file still sweeps and reports no changes", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = ctx("two", 2, 2, { comment: "c1", qa });
    const tree: Tree = {
      files: [
        annotatedFile(
          "f.ts",
          [ctx("one", 1, 1), annotated, ctx("three", 3, 3)],
          "one\ntwo\nthree\n",
        ),
      ],
      currentIndex: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    let recaptures = 0;
    const fresh = annotatedFile(
      "f.ts",
      [ctx("one", 1, 1), ctx("two", 2, 2), ctx("three", 3, 3)],
      "one\ntwo\nthree\n",
    );
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\ntwo\nthree\n",
      editInEditor: () => 0,
      recapture: () => {
        recaptures++;
        return [fresh];
      },
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(recaptures).toBe(1);
    expect(outcomes).toHaveLength(1);
    expect(calls).toEqual([[]]);
    expect(env.notifications).toEqual([
      { message: "Rescan complete — no changes.", type: "info" },
    ]);

    const reconciled = outcomes[0]!.reconciled[0]!.file;

    expect(reconciled.kind).toBe("text");

    if (reconciled.kind !== "text") {
      throw new Error("expected a text file");
    }

    expect(reconciled.hunks[0]!.lines[1]!.comment?.text).toBe("c1");
  });

  test("a binary file notifies and does nothing", async () => {
    const tree: Tree = {
      files: [binaryFile("f.bin")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { abortAsks, calls } = abortSpy();
    const env = stubEnv();
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(env.notifications).toEqual([
      { message: "binary file — not editable", type: "info" },
    ]);
    expect(calls).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  test("a file missing from disk notifies and does nothing", async () => {
    const annotated = ctx("two", 2, 2, { comment: "c1" });
    const tree: Tree = {
      files: [annotatedFile("f.ts", [annotated], "two\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => {},
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(env.notifications).toEqual([
      { message: "f.ts is not on disk.", type: "warning" },
    ]);
    expect(calls).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  test("an unset editor notifies and does nothing", async () => {
    const tree: Tree = {
      files: [annotatedFile("f.ts", [ctx("one", 1, 1)], "one\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { abortAsks, calls } = abortSpy();
    const env = stubEnv({ editorCommand: () => {} });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(env.notifications).toEqual([
      {
        message: "Set $VISUAL or $EDITOR to edit in an external editor.",
        type: "warning",
      },
    ]);
    expect(calls).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  test("a non-zero editor exit warns but still sweeps", async () => {
    const annotated = ctx("two", 2, 2, { comment: "c1" });
    const tree: Tree = {
      files: [annotatedFile("f.ts", [annotated], "one\ntwo\nthree\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    let onDisk = "one\ntwo\nthree\n";
    const fresh = annotatedFile(
      "f.ts",
      [ctx("one", 1, 1), ctx("two", 2, 2)],
      "one\ntwo\nthree\nfour\n",
    );
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk = "one\ntwo\nthree\nfour\n";
        return 3;
      },
      recapture: () => [fresh],
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(env.notifications).toEqual([
      { message: "Editor exited with code 3.", type: "warning" },
      { message: "Rescan complete — no changes.", type: "info" },
    ]);
    expect(outcomes).toHaveLength(1);
    expect(calls).toEqual([[]]);
  });

  test("a close during the flow bails before apply", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = ctx("two", 2, 2, { comment: "c1", qa });
    const tree: Tree = {
      files: [annotatedFile("f.ts", [annotated], "one\ntwo\nthree\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    const recaptureGate = Promise.withResolvers<readonly DiffFile[]>();
    let recaptureCalled = false;
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\ntwo\nthree\n",
      editInEditor: () => 0,
      recapture: async () => {
        recaptureCalled = true;
        const fresh = await recaptureGate.promise;
        return fresh;
      },
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    // Let the flow run past the suspend so only the post-recapture
    // Checkpoint can bail; closing earlier would vacuously pass.
    const flowing = resync.openInEditor();
    await drainUntil(() => recaptureCalled);
    resync.close();
    recaptureGate.resolve([annotatedFile("f.ts", [ctx("two", 2, 2)], "two\n")]);
    await flowing;
    await Promise.resolve();

    expect(outcomes).toEqual([]);
    // Bail happens before reconcile
    expect(calls).toEqual([]);
    expect(env.notifications).toEqual([]);
  });

  test("a re-entrant open while a flow is running is ignored", async () => {
    const tree: Tree = {
      files: [annotatedFile("f.ts", [ctx("one", 1, 1)], "one\ntwo\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { abortAsks, calls } = abortSpy();
    const recaptureGate = Promise.withResolvers<readonly DiffFile[]>();
    let recaptures = 0;
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\ntwo\n",
      editInEditor: () => 0,
      recapture: async () => {
        recaptures++;
        const fresh = await recaptureGate.promise;
        return fresh;
      },
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    const first = resync.openInEditor();
    // Second call: ignored while the first is running
    await resync.openInEditor();

    recaptureGate.resolve([
      annotatedFile("f.ts", [ctx("one", 1, 1)], "one\ntwo\n"),
    ]);
    await first;
    await Promise.resolve();

    expect(recaptures).toBe(1);
    expect(outcomes).toHaveLength(1);
    expect(calls).toEqual([[]]);
    expect(env.notifications).toEqual([
      { message: "Rescan complete — no changes.", type: "info" },
    ]);
  });

  test("an open after close is ignored", async () => {
    const tree: Tree = {
      files: [annotatedFile("f.ts", [ctx("one", 1, 1)], "one\ntwo\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { abortAsks, calls } = abortSpy();
    let edits = 0;
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\ntwo\n",
      editInEditor: () => {
        edits++;
        return 0;
      },
    });
    const { resync } = makeResync(tree, abortAsks, env);

    resync.close();
    await resync.openInEditor();

    expect(edits).toBe(0);
    expect(calls).toEqual([]);
    expect(env.notifications).toEqual([]);
  });

  test("a dropped annotation count is announced", async () => {
    const survivingQa: AskingQa = {
      status: "asking",
      question: "keep?",
      text: "",
    };
    const doomedQa: AskingQa = {
      status: "asking",
      question: "drop?",
      text: "",
    };
    const surviving = ctx("two", 2, 2, { comment: "keep", qa: survivingQa });
    const doomed = add("gone", 5, { comment: "drop", qa: doomedQa });
    const tree: Tree = {
      files: [
        annotatedFile(
          "f.ts",
          [ctx("one", 1, 1), surviving, doomed],
          "one\ntwo\nthree\ngone\n",
        ),
      ],
      currentIndex: 0,
      cursor: 1,
      cursorLine: surviving,
    };
    const { abortAsks, calls } = abortSpy();
    const fresh = annotatedFile(
      "f.ts",
      [ctx("one", 1, 1), ctx("two", 2, 2)],
      "one\ntwo\nthree\ngone\nedited\n",
    );
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\ntwo\nthree\ngone\n",
      editInEditor: () => 0,
      recapture: () => [fresh],
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(env.notifications).toEqual([
      {
        message: "Dropped 1 annotation whose line is no longer present.",
        type: "warning",
      },
    ]);
    expect(outcomes).toHaveLength(1);
    expect(calls).toEqual([[doomedQa]]);
  });

  test("a plural drop count uses the plural wording", async () => {
    const first = ctx("one", 1, 1, { comment: "a" });
    const second = ctx("one", 2, 2, { comment: "b" });
    const tree: Tree = {
      files: [annotatedFile("f.ts", [first, second], "one\none\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: first,
    };
    const { abortAsks, calls } = abortSpy();
    const fresh = annotatedFile("f.ts", [ctx("unrelated", 1, 1)], "one\nX\n");
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\none\n",
      editInEditor: () => 0,
      recapture: () => [fresh],
    });
    const { resync } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(env.notifications).toEqual([
      {
        message: "Dropped 2 annotations whose lines are no longer present.",
        type: "warning",
      },
    ]);
    expect(calls).toEqual([[]]);
  });

  test("a recapture failure notifies the error and keeps the pre-edit state", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = ctx("two", 2, 2, { comment: "c1", qa });
    const tree: Tree = {
      files: [annotatedFile("f.ts", [annotated], "one\ntwo\nthree\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\ntwo\nthree\n",
      editInEditor: () => 0,
      recapture: () => {
        throw new Error("git exploded");
      },
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();
    await Promise.resolve();

    expect(env.notifications).toEqual([
      { message: "git exploded", type: "error" },
    ]);
    expect(outcomes).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("an o run reconciles the other files too: one moved, one removed, one added", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = add("beta", 2, { comment: "note" });
    const kLine = add("kline", 1, { comment: "k", qa });
    const tree: Tree = {
      files: [
        annotatedFile("f.ts", [ctx("alpha", 1, 1), annotated], "alpha\nbeta\n"),
        annotatedFile("g.ts", [ctx("gline", 1, 1)], "g\n"),
        annotatedFile("k.ts", [kLine], "k\n"),
      ],
      currentIndex: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    const freshF = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,2 +1,3 @@",
          lines: [ctx("alpha", 1, 1), add("extra", 2), add("beta", 3)],
        },
      ],
      "alpha\nextra\nbeta\n",
    );
    const freshG = annotatedFile("g.ts", [ctx("gline", 1, 1)], "g\n");
    const freshH = textFile(
      "h.ts",
      [{ header: "@@ -0,0 +1,1 @@", lines: [add("hline", 1)] }],
      "h\n",
    );
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "alpha\nbeta\n",
      editInEditor: () => 0,
      recapture: () => [freshF, freshG, freshH],
    });
    const { resync, outcomes, files } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();

    expect(outcomes).toHaveLength(1);

    const applied = outcomes[0]!;

    expect(applied.reconciled.map((r) => r.file.path)).toEqual([
      "f.ts",
      "g.ts",
    ]);
    expect(applied.removed.map((r) => r.path)).toEqual(["k.ts"]);
    expect(applied.added.map((f) => f.path)).toEqual(["h.ts"]);
    expect(applied.dropped).toEqual([]);

    expect(applied.removed[0]!.annotated).toEqual([kLine]);
    // The whole file's asks abort with its annotations.
    expect(calls).toEqual([[qa]]);

    expect(files().map((f) => f.path)).toEqual(["f.ts", "g.ts", "h.ts"]);

    const reconciled = applied.reconciled[0]!.file;

    expect(reconciled.kind).toBe("text");

    if (reconciled.kind !== "text") {
      throw new Error("expected a text file");
    }

    expect(reconciled.hunks[0]!.lines[2]!.comment?.text).toBe("note");

    expect(env.notifications).toEqual([
      {
        message:
          "1 file no longer differs — removed from the review. 1 new file added to the review.",
        type: "info",
      },
    ]);
  });

  test("a second sweep maps from post-first-sweep coordinates", async () => {
    const annotated = add("beta", 2, { comment: "c1" });
    const tree: Tree = {
      files: [
        annotatedFile("f.ts", [ctx("alpha", 1, 1), annotated], "alpha\nbeta\n"),
      ],
      currentIndex: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks } = abortSpy();
    let onDisk = "alpha\nbeta\n";
    const firstSweep = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,2 +1,3 @@",
          lines: [ctx("alpha", 1, 1), add("extra", 2), add("beta", 3)],
        },
      ],
      "alpha\nextra\nbeta\n",
    );
    const secondSweep = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,3 +1,4 @@",
          lines: [
            ctx("alpha", 1, 1),
            add("extra", 2),
            add("more", 3),
            add("beta", 4),
          ],
        },
      ],
      "alpha\nextra\nmore\nbeta\n",
    );
    const captures = [firstSweep, secondSweep];
    let captureIndex = 0;
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk =
          captureIndex === 0
            ? "alpha\nextra\nbeta\n"
            : "alpha\nextra\nmore\nbeta\n";
        return 0;
      },
      recapture: () => [captures[captureIndex++]!],
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.openInEditor();
    await resync.openInEditor();

    expect(outcomes).toHaveLength(2);

    const first = outcomes[0]!;
    const second = outcomes[1]!;

    // First sweep: beta moves from worktree line 2 to line 3.
    expect([...first.reconciled[0]!.lineMap]).toEqual([1, 3, 4]);

    const firstFile = first.reconciled[0]!.file;

    expect(firstFile.kind).toBe("text");

    if (firstFile.kind !== "text") {
      throw new Error("expected a text file");
    }

    expect(firstFile.hunks[0]!.lines[2]!.comment?.text).toBe("c1");

    // Second sweep: the annotation rides its post-first-sweep coordinates.
    expect([...second.reconciled[0]!.lineMap]).toEqual([1, 2, 4, 5]);

    const secondFile = second.reconciled[0]!.file;

    expect(secondFile.kind).toBe("text");

    if (secondFile.kind !== "text") {
      throw new Error("expected a text file");
    }

    expect(secondFile.hunks[0]!.lines[3]!.comment?.text).toBe("c1");
  });
});

describe("Resync.refresh", () => {
  test("sweeps without an editor session", async () => {
    const annotated = ctx("two", 2, 2, { comment: "c1" });
    const tree: Tree = {
      files: [
        annotatedFile(
          "f.ts",
          [ctx("one", 1, 1), annotated, ctx("three", 3, 3)],
          "one\ntwo\nthree\n",
        ),
      ],
      currentIndex: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    const fresh = textFile(
      "f.ts",
      [
        {
          header: "@@ -1,3 +1,4 @@",
          lines: [
            ctx("one", 1, 1),
            ctx("two", 2, 2),
            ctx("three", 3, 3),
            add("four", 4),
          ],
        },
      ],
      "one\ntwo\nthree\nfour\n",
    );
    const env = stubEnv({
      editorCommand: () => {
        throw new Error("not expected in this test");
      },
      readText: () => {
        throw new Error("not expected in this test");
      },
      editInEditor: () => {
        throw new Error("not expected in this test");
      },
      recapture: () => [fresh],
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    await resync.refresh();

    expect(outcomes).toHaveLength(1);
    expect([...outcomes[0]!.reconciled[0]!.lineMap]).toEqual([1, 2, 3, 5]);
    expect(env.notifications).toEqual([
      { message: "Rescan complete — no changes.", type: "info" },
    ]);
    expect(calls).toEqual([[]]);
  });

  test("a sweep with an empty capture finishes the review", async () => {
    const tree: Tree = {
      files: [annotatedFile("f.ts", [ctx("one", 1, 1)], "one\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { abortAsks } = abortSpy();
    const env = stubEnv({ recapture: () => [] });
    const { resync, outcomes, files } = makeResync(tree, abortAsks, env);

    await resync.refresh();

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.reconciled).toEqual([]);
    expect(files()).toEqual([]);
    expect(env.notifications).toEqual([
      { message: "No unstaged changes remain — finishing.", type: "info" },
    ]);
  });

  test("a second refresh while one is running is ignored", async () => {
    const tree: Tree = {
      files: [annotatedFile("f.ts", [ctx("one", 1, 1)], "one\n")],
      currentIndex: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { abortAsks, calls } = abortSpy();
    const recaptureGate = Promise.withResolvers<readonly DiffFile[]>();
    let recaptures = 0;
    const env = stubEnv({
      recapture: async () => {
        recaptures++;
        const fresh = await recaptureGate.promise;
        return fresh;
      },
    });
    const { resync, outcomes } = makeResync(tree, abortAsks, env);

    const first = resync.refresh();
    await resync.refresh();

    recaptureGate.resolve([annotatedFile("f.ts", [ctx("one", 1, 1)], "one\n")]);
    await first;
    await Promise.resolve();

    expect(recaptures).toBe(1);
    expect(outcomes).toHaveLength(1);
    expect(calls).toEqual([[]]);
  });
});

describe("removed-file annotations", () => {
  test("annotatedLines feeds removed entries", () => {
    const annotated = ctx("one", 1, 1, { comment: "note" });
    const file = annotatedFile("f.ts", [annotated], "one\n");

    expect(annotatedLines(file)).toEqual([annotated]);
  });
});
