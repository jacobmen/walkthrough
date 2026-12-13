import { describe, expect, test } from "bun:test";

import { Asker, type AskModel } from "./asker";
import type { DiffFile } from "./diff";
import {
  type CurrentFile,
  type EditApplication,
  Editor,
  type EditorHandlers,
  type ViewerEnv,
} from "./editor";
import { add, binaryFile, ctx, fakeUi, textFile } from "./test-fixtures";

interface AskCall {
  prompt: string;
  signal: AbortSignal;
  deltas: (text: string) => void;
  resolve: (reply: string) => void;
  reject: (error: Error) => void;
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

/** Real Asker whose model call is a pending promise the test drives by hand. */
function makeAsker() {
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
  const asker = new Asker(
    ask,
    { onStateChange: () => {}, onDelta: () => {} },
    async () => {
      await Promise.resolve();
      return "alpha\nbeta";
    },
  );
  return { asker, calls };
}

type Notifications = { message: string; type: string }[];

function stubEnv(
  overrides: {
    cwd?: string;
    notify?: ViewerEnv["notify"];
    editorCommand?: ViewerEnv["editorCommand"];
    readText?: (
      absolutePath: string,
    ) => string | undefined | Promise<string | undefined>;
    editInEditor?: (
      editor: string,
      absolutePath: string,
    ) => number | Promise<number>;
    recapture?: () => DiffFile[] | Promise<DiffFile[]>;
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
  asker: Asker,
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
  const editor = new Editor(() => current, ui, asker, env, handlers);
  return { editor, applications, removed: () => removed };
}

describe("Editor.open", () => {
  test("applies the reconciled fresh file with cursor-restore data", async () => {
    const annotated = ctx("two", 2, 2);
    annotated.comment = "c1";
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
    const { asker } = makeAsker();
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
    const { editor, applications, removed } = makeEditor(current, asker, env);

    await editor.open();

    expect(opened.path).toBe("/repo/f.ts");
    expect(removed()).toBe(0);
    expect(applications).toEqual([
      {
        fileIndex: 2,
        freshFile: fresh,
        oldToNew: [1, 2, 3, 5],
        cursorLine: annotated,
        previousCursor: 1,
      },
    ]);
    expect(fresh.hunks[0]!.lines[1]!.comment).toBe("c1");
    expect(env.notifications).toEqual([]);
  });

  test("an in-flight ask moves to the fresh line and keeps streaming", async () => {
    const annotated = add("beta", 2);
    annotated.comment = "note";
    const file = textFile("f.ts", [
      { header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), annotated] },
    ]);
    const current: CurrentFile = {
      file,
      index: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { asker, calls } = makeAsker();
    asker.ask("f.ts", annotated, "why?");
    let onDisk = "one\nbeta\n";
    const freshLine = add("beta", 3);
    const fresh = textFile("f.ts", [
      {
        header: "@@ -1,2 +1,3 @@",
        lines: [ctx("one", 1, 1), add("extra", 2), freshLine],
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
    const { editor, applications } = makeEditor(current, asker, env);

    await editor.open();
    await Promise.resolve();

    expect(calls[0]!.signal.aborted).toBe(false);

    calls[0]!.deltas("streaming");

    expect(freshLine.qa).toEqual({
      status: "asking",
      question: "why?",
      text: "streaming",
    });
    expect(annotated.qa).toBe(freshLine.qa);
    expect(applications).toHaveLength(1);
  });

  test("no change on disk skips recapture and reconcile", async () => {
    const annotated = ctx("two", 2, 2);
    annotated.comment = "c1";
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
    const { asker, calls } = makeAsker();
    asker.ask("f.ts", annotated, "why?");
    await Promise.resolve();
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
    const { editor, applications } = makeEditor(current, asker, env);

    await editor.open();

    expect(recaptures).toBe(0);
    expect(applications).toEqual([]);
    expect(calls[0]!.signal.aborted).toBe(false);
    expect(env.notifications).toEqual([]);
  });

  test("a binary file notifies and does nothing", async () => {
    const current: CurrentFile = {
      file: binaryFile("f.bin"),
      index: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { asker } = makeAsker();
    const env = stubEnv();
    const { editor } = makeEditor(current, asker, env);

    await editor.open();

    expect(env.notifications).toEqual([
      { message: "binary file — not editable", type: "info" },
    ]);
  });

  test("a file missing from disk notifies and does nothing", async () => {
    const annotated = ctx("two", 2, 2);
    annotated.comment = "c1";
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [annotated] }]),
      index: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { asker } = makeAsker();
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => {},
    });
    const { editor } = makeEditor(current, asker, env);

    await editor.open();

    expect(env.notifications).toEqual([
      { message: "f.ts is not on disk.", type: "warning" },
    ]);
  });

  test("an unset editor notifies and does nothing", async () => {
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [ctx("one", 1, 1)] }]),
      index: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { asker } = makeAsker();
    const env = stubEnv({ editorCommand: () => {} });
    const { editor } = makeEditor(current, asker, env);

    await editor.open();

    expect(env.notifications).toEqual([
      {
        message: "Set $VISUAL or $EDITOR to edit in an external editor.",
        type: "warning",
      },
    ]);
  });

  test("a non-zero editor exit warns but still proceeds", async () => {
    const annotated = ctx("two", 2, 2);
    annotated.comment = "c1";
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [annotated] }]),
      index: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { asker } = makeAsker();
    let onDisk = "one\ntwo\nthree\n";
    const fresh = textFile("f.ts", [
      { header: "@@", lines: [ctx("one", 1, 1), annotated] },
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
    const { editor, applications } = makeEditor(current, asker, env);

    await editor.open();

    expect(env.notifications).toEqual([
      { message: "Editor exited with code 3.", type: "warning" },
    ]);
    expect(applications).toHaveLength(1);
  });

  test("a vanished file aborts in-flight asks and removes it from the review", async () => {
    const annotated = add("beta", 2);
    annotated.comment = "note";
    const file = textFile("f.ts", [
      { header: "@@ -1,2 +1,2 @@", lines: [ctx("one", 1, 1), annotated] },
    ]);
    const current: CurrentFile = {
      file,
      index: 0,
      cursor: 1,
      cursorLine: annotated,
    };
    const { asker, calls } = makeAsker();
    asker.ask("f.ts", annotated, "why?");
    await drainUntil(() => calls.length === 1);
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
    const { editor, applications, removed } = makeEditor(current, asker, env);

    await editor.open();
    await drainUntil(() => calls.length === 1);

    expect(calls[0]!.signal.aborted).toBe(true);
    expect(removed()).toBe(1);
    expect(applications).toEqual([]);
  });

  test("a close during the flow bails before apply", async () => {
    const annotated = ctx("two", 2, 2);
    annotated.comment = "c1";
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [annotated] }]),
      index: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { asker, calls } = makeAsker();
    asker.ask("f.ts", annotated, "why?");
    await drainUntil(() => calls.length === 1);
    const recaptureGate = Promise.withResolvers<DiffFile[]>();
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
    const { editor, applications } = makeEditor(current, asker, env);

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
    expect(calls[0]!.signal.aborted).toBe(false);
    expect(env.notifications).toEqual([]);
  });

  test("a re-entrant open while a flow is running is ignored", async () => {
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [ctx("one", 1, 1)] }]),
      index: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { asker } = makeAsker();
    const recaptureGate = Promise.withResolvers<DiffFile[]>();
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
    const { editor, applications } = makeEditor(current, asker, env);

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
    expect(env.notifications).toEqual([]);
  });

  test("an open after close is ignored", async () => {
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [ctx("one", 1, 1)] }]),
      index: 0,
      cursor: 0,
      cursorLine: undefined,
    };
    const { asker } = makeAsker();
    let edits = 0;
    const env = stubEnv({
      editorCommand: () => "ed",
      readText: () => "one\ntwo\n",
      editInEditor: () => {
        edits++;
        return 0;
      },
    });
    const { editor } = makeEditor(current, asker, env);

    editor.close();
    await editor.open();

    expect(edits).toBe(0);
    expect(env.notifications).toEqual([]);
  });

  test("a dropped annotation count is announced", async () => {
    const surviving = ctx("two", 2, 2);
    surviving.comment = "keep";
    const doomed = add("gone", 5);
    doomed.comment = "drop";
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
    const { asker } = makeAsker();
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
    const { editor, applications } = makeEditor(current, asker, env);

    await editor.open();

    expect(env.notifications).toEqual([
      {
        message: "Dropped 1 annotation that no longer matches the edited file.",
        type: "warning",
      },
    ]);
    expect(applications).toHaveLength(1);
  });

  test("a plural drop count uses the plural wording", async () => {
    const first = ctx("one", 1, 1);
    first.comment = "a";
    const second = ctx("one", 2, 2);
    second.comment = "b";
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [first, second] }]),
      index: 0,
      cursor: 0,
      cursorLine: first,
    };
    const { asker } = makeAsker();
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
    const { editor } = makeEditor(current, asker, env);

    await editor.open();

    expect(env.notifications).toEqual([
      {
        message: "Dropped 2 annotations that no longer match the edited file.",
        type: "warning",
      },
    ]);
  });

  test("a recapture failure notifies the error and keeps the pre-edit state", async () => {
    const annotated = ctx("two", 2, 2);
    annotated.comment = "c1";
    const current: CurrentFile = {
      file: textFile("f.ts", [{ header: "@@", lines: [annotated] }]),
      index: 0,
      cursor: 0,
      cursorLine: annotated,
    };
    const { asker, calls } = makeAsker();
    asker.ask("f.ts", annotated, "why?");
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
    const { editor, applications, removed } = makeEditor(current, asker, env);

    await editor.open();
    await Promise.resolve();

    expect(env.notifications).toEqual([
      { message: "git exploded", type: "error" },
    ]);
    expect(applications).toEqual([]);
    expect(removed()).toBe(0);
    expect(calls[0]!.signal.aborted).toBe(false);
  });
});
