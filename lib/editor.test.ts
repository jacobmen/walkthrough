import { describe, expect, test } from "bun:test";

import type { AskingQa, DiffFile } from "./diff";
import {
  type CurrentFile,
  type EditApplication,
  Editor,
  type EditorHandlers,
  type ViewerEnv,
} from "./editor";
import { add, binaryFile, ctx, fakeUi, textFile } from "./test-fixtures";

type TextFile = Extract<DiffFile, { kind: "text" }>;

/** Narrows a diff file so tests can read the text file's hunks. */
function asTextFile(file: DiffFile): TextFile {
  if (file.kind !== "text") {
    throw new Error("expected a text file");
  }
  return file;
}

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

function makeEditor(
  current: CurrentFile,
  abortAsks: (initials: readonly AskingQa[]) => void,
  env: ViewerEnv,
): { editor: Editor; applications: EditApplication[]; removed: () => number } {
  const applications: EditApplication[] = [];
  let removed = 0;
  const handlers: EditorHandlers = {
    apply: (application) => {
      applications.push(application);
    },
    remove: () => {
      removed++;
    },
  };
  const { ui } = fakeUi(40);
  const editor = new Editor(() => current, ui, abortAsks, env, handlers);
  return { editor, applications, removed: () => removed };
}

describe("Editor.open", () => {
  test("applies the reconciled fresh file with cursor-restore data", async () => {
    const annotated = ctx("two", 2, 2, { comment: "c1" });
    const file = textFile("f.ts", [
      {
        header: "@@ -1,3 +1,3 @@",
        lines: [ctx("one", 1, 1), annotated, ctx("three", 3, 3)],
      },
    ]);
    const current: CurrentFile = {
      file,
      index: 2,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    let onDisk = "one\ntwo\nthree\n";
    const opened: { path?: string } = {};
    const fresh = textFile("f.ts", [
      {
        header: "@@ -1,3 +1,4 @@",
        lines: [
          ctx("one", 1, 1),
          ctx("two", 2, 2),
          ctx("three", 3, 3),
          add("four", 4),
        ],
      },
    ]);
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
    const { editor, applications, removed } = makeEditor(
      current,
      abortAsks,
      env,
    );

    await editor.open();

    expect(opened.path).toBe("/repo/f.ts");
    expect(removed()).toBe(0);
    expect(applications).toHaveLength(1);

    const applied = applications[0]!;

    expect(applied.fileIndex).toBe(2);
    expect(applied.oldToNew).toEqual([1, 2, 3, 5]);
    expect(applied.cursorLine).toBe(annotated);
    expect(applied.previousCursor).toBe(1);

    const freshFile = asTextFile(applied.freshFile);

    expect(freshFile.hunks[0]!.lines[1]!.comment).toBe("c1");
    expect(freshFile.hunks[0]!.lines[0]!).toBe(fresh.hunks[0]!.lines[0]!);
    expect(fresh.hunks[0]!.lines[1]!.comment).toBeUndefined();
    expect(calls).toEqual([[]]);
    expect(env.notifications).toEqual([]);
  });

  test("an in-flight ask on a surviving line is kept, not aborted", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = add("beta", 2, { comment: "note", qa });
    const file = textFile("f.ts", [
      { header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), annotated] },
    ]);
    const current: CurrentFile = {
      file,
      index: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    let onDisk = "one\nbeta\n";
    const fresh = textFile("f.ts", [
      {
        header: "@@ -1,2 +1,3 @@",
        lines: [ctx("one", 1, 1), add("extra", 2), add("beta", 3)],
      },
    ]);
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk = "one\nextra\nbeta\n";
        return 0;
      },
      recapture: () => [fresh],
    });
    const { editor, applications } = makeEditor(current, abortAsks, env);

    await editor.open();

    expect(calls).toEqual([[]]);
    expect(applications).toHaveLength(1);

    const applied = applications[0]!;

    expect(applied.fileIndex).toBe(0);
    expect(applied.oldToNew).toEqual([1, 3, 4]);

    const freshFile = asTextFile(applied.freshFile);

    expect(freshFile.hunks[0]!.lines[2]!.qa).toBe(qa);
    expect(freshFile.hunks[0]!.lines[2]!.comment).toBe("note");
  });

  test("no change on disk skips recapture and reconcile", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = ctx("two", 2, 2, { comment: "c1", qa });
    const current: CurrentFile = {
      file: textFile("f.ts", [
        {
          header: "@@",
          lines: [ctx("one", 1, 1), annotated, ctx("three", 3, 3)],
        },
      ]),
      index: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    let recaptures = 0;
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\ntwo\nthree\n",
      editInEditor: () => 0,
      recapture: () => {
        recaptures++;
        return [];
      },
    });
    const { editor, applications } = makeEditor(current, abortAsks, env);

    await editor.open();

    expect(recaptures).toBe(0);
    expect(applications).toEqual([]);
    expect(calls).toEqual([]);
    expect(env.notifications).toEqual([]);
  });

  test("a binary file notifies and does nothing", async () => {
    const current: CurrentFile = {
      file: binaryFile("f.bin"),
      index: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { abortAsks, calls } = abortSpy();
    const env = stubEnv();
    const { editor } = makeEditor(current, abortAsks, env);

    await editor.open();

    expect(env.notifications).toEqual([
      { message: "binary file — not editable", type: "info" },
    ]);
    expect(calls).toEqual([]);
  });

  test("a file missing from disk notifies and does nothing", async () => {
    const annotated = ctx("two", 2, 2, { comment: "c1" });
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [annotated] }]),
      index: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => {},
    });
    const { editor } = makeEditor(current, abortAsks, env);

    await editor.open();

    expect(env.notifications).toEqual([
      { message: "f.ts is not on disk.", type: "warning" },
    ]);
    expect(calls).toEqual([]);
  });

  test("an unset editor notifies and does nothing", async () => {
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [ctx("one", 1, 1)] }]),
      index: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { abortAsks, calls } = abortSpy();
    const env = stubEnv({ editorCommand: () => {} });
    const { editor } = makeEditor(current, abortAsks, env);

    await editor.open();

    expect(env.notifications).toEqual([
      {
        message: "Set $VISUAL or $EDITOR to edit in an external editor.",
        type: "warning",
      },
    ]);
    expect(calls).toEqual([]);
  });

  test("a non-zero editor exit warns but still proceeds", async () => {
    const annotated = ctx("two", 2, 2, { comment: "c1" });
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [annotated] }]),
      index: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    let onDisk = "one\ntwo\nthree\n";
    const fresh = textFile("f.ts", [
      { header: "@@", lines: [ctx("one", 1, 1), ctx("two", 2, 2)] },
    ]);
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk = "one\ntwo\nthree\nfour\n";
        return 3;
      },
      recapture: () => [fresh],
    });
    const { editor, applications } = makeEditor(current, abortAsks, env);

    await editor.open();

    expect(env.notifications).toEqual([
      { message: "Editor exited with code 3.", type: "warning" },
    ]);
    expect(applications).toHaveLength(1);
    expect(calls).toEqual([[]]);
  });

  test("a vanished file aborts in-flight asks and removes it from the review", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = add("beta", 2, { comment: "note", qa });
    const file = textFile("f.ts", [
      { header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), annotated] },
    ]);
    const current: CurrentFile = {
      file,
      index: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    let onDisk = "one\nbeta\n";
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk = "one\nbeta\nrewritten\n";
        return 0;
      },
      recapture: () => [],
    });
    const { editor, applications, removed } = makeEditor(
      current,
      abortAsks,
      env,
    );

    await editor.open();

    expect(calls).toEqual([[qa]]);
    expect(removed()).toBe(1);
    expect(applications).toEqual([]);
  });

  test("a close during the flow bails before apply", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = ctx("two", 2, 2, { comment: "c1", qa });
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [annotated] }]),
      index: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    const recaptureGate = Promise.withResolvers<readonly DiffFile[]>();
    let recaptureCalled = false;
    let onDisk = "one\ntwo\nthree\n";
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk = "one\ntwo\nthree\nedited\n";
        return 0;
      },
      recapture: async () => {
        recaptureCalled = true;
        const fresh = await recaptureGate.promise;
        return fresh;
      },
    });
    const { editor, applications } = makeEditor(current, abortAsks, env);

    // Let the flow run past the suspend so only the post-recapture
    // Checkpoint can bail; closing earlier would vacuously pass.
    const flowing = editor.open();
    await drainUntil(() => recaptureCalled);
    editor.close();
    recaptureGate.resolve([
      textFile("f.ts", [{ header: "@@", lines: [ctx("two", 2, 2)] }]),
    ]);
    await flowing;
    await Promise.resolve();

    expect(applications).toEqual([]);
    // Bail happens before reconcile
    expect(calls).toEqual([]);
    expect(env.notifications).toEqual([]);
  });

  test("a re-entrant open while a flow is running is ignored", async () => {
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [ctx("one", 1, 1)] }]),
      index: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { abortAsks, calls } = abortSpy();
    const recaptureGate = Promise.withResolvers<readonly DiffFile[]>();
    let recaptures = 0;
    let onDisk = "one\ntwo\n";
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk = "one\ntwo\nedited\n";
        return 0;
      },
      recapture: async () => {
        recaptures++;
        const fresh = await recaptureGate.promise;
        return fresh;
      },
    });
    const { editor, applications } = makeEditor(current, abortAsks, env);

    const first = editor.open();
    // Second call: ignored while the first is running
    await editor.open();

    recaptureGate.resolve([
      textFile("f.ts", [{ header: "@@", lines: [ctx("one", 1, 1)] }]),
    ]);
    await first;
    await Promise.resolve();

    expect(recaptures).toBe(1);
    expect(applications).toHaveLength(1);
    expect(calls).toEqual([[]]);
    expect(env.notifications).toEqual([]);
  });

  test("an open after close is ignored", async () => {
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [ctx("one", 1, 1)] }]),
      index: 0,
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
    const { editor } = makeEditor(current, abortAsks, env);

    editor.close();
    await editor.open();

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
    const current: CurrentFile = {
      file: textFile("f.ts", [
        {
          header: "@@ -1,3 +1,3 @@",
          lines: [ctx("one", 1, 1), surviving, doomed],
        },
      ]),
      index: 0,
      cursor: 1,
      cursorLine: surviving,
    };
    const { abortAsks, calls } = abortSpy();
    const fresh = textFile("f.ts", [
      { header: "@@", lines: [ctx("one", 1, 1), ctx("two", 2, 2)] },
    ]);
    let onDisk = "one\ntwo\nthree\n";
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk = "one\ntwo\nthree\nedited\n";
        return 0;
      },
      recapture: () => [fresh],
    });
    const { editor, applications } = makeEditor(current, abortAsks, env);

    await editor.open();

    expect(env.notifications).toEqual([
      {
        message: "Dropped 1 annotation that no longer matches the edited file.",
        type: "warning",
      },
    ]);
    expect(applications).toHaveLength(1);
    expect(calls).toEqual([[doomedQa]]);
  });

  test("a plural drop count uses the plural wording", async () => {
    const first = ctx("one", 1, 1, { comment: "a" });
    const second = ctx("one", 2, 2, { comment: "b" });
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [first, second] }]),
      index: 0,
      cursor: 0,
      cursorLine: first,
    };
    const { abortAsks, calls } = abortSpy();
    const fresh = textFile("f.ts", [
      { header: "@@", lines: [ctx("unrelated", 1, 1)] },
    ]);
    let onDisk = "one\none\n";
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk = "one\nX\n";
        return 0;
      },
      recapture: () => [fresh],
    });
    const { editor } = makeEditor(current, abortAsks, env);

    await editor.open();

    expect(env.notifications).toEqual([
      {
        message: "Dropped 2 annotations that no longer match the edited file.",
        type: "warning",
      },
    ]);
    expect(calls).toEqual([[]]);
  });

  test("a recapture failure notifies the error and keeps the pre-edit state", async () => {
    const qa: AskingQa = { status: "asking", question: "why?", text: "" };
    const annotated = ctx("two", 2, 2, { comment: "c1", qa });
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [annotated] }]),
      index: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { abortAsks, calls } = abortSpy();
    let onDisk = "one\ntwo\nthree\n";
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => onDisk,
      editInEditor: () => {
        onDisk = "one\ntwo\nthree\nfour\n";
        return 0;
      },
      recapture: () => {
        throw new Error("git exploded");
      },
    });
    const { editor, applications, removed } = makeEditor(
      current,
      abortAsks,
      env,
    );

    await editor.open();
    await Promise.resolve();

    expect(env.notifications).toEqual([
      { message: "git exploded", type: "error" },
    ]);
    expect(applications).toEqual([]);
    expect(removed()).toBe(0);
    expect(calls).toEqual([]);
  });
});
