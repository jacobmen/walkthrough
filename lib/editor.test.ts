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

type AskCall = {
  prompt: string;
  signal: AbortSignal;
  deltas: (text: string) => void;
  resolve: (reply: string) => void;
  reject: (error: Error) => void;
};

/** Drains microtasks until the checked state holds; the flow is promise-only. */
async function drainUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) await Promise.resolve();
  expect(check()).toBe(true);
}

/** Real Asker whose model call is a pending promise the test drives by hand. */
function makeAsker() {
  const calls: AskCall[] = [];
  const ask: AskModel = ({ prompt, signal, onTextDelta }) => {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    calls.push({ prompt, signal, deltas: onTextDelta, resolve, reject });
    return promise;
  };
  const asker = new Asker(
    ask,
    { onStateChange: () => {}, onDelta: () => {} },
    async () => "alpha\nbeta",
  );
  return { asker, calls };
}

type Notifications = { message: string; type: string }[];

function stubEnv(
  overrides: Partial<ViewerEnv> = {},
): ViewerEnv & { notifications: Notifications } {
  const notifications: Notifications = [];
  return Object.assign(
    {
      cwd: "/repo",
      notify: (message: string, type?: string) => {
        notifications.push({ message, type: type ?? "info" });
      },
      editorCommand: () => {
        throw new Error("not expected in this test");
      },
      readText: async () => {
        throw new Error("not expected in this test");
      },
      editInEditor: async () => {
        throw new Error("not expected in this test");
      },
      recapture: async () => {
        throw new Error("not expected in this test");
      },
    } satisfies ViewerEnv,
    { notifications },
    overrides,
  ) as ViewerEnv & { notifications: Notifications };
}

function makeEditor(
  current: CurrentFile,
  asker: Asker,
  env: ViewerEnv,
): { editor: Editor; applications: EditApplication[]; removed: () => number } {
  const applications: EditApplication[] = [];
  let removed = 0;
  const handlers: EditorHandlers = {
    apply: (application) => applications.push(application),
    remove: () => removed++,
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
    let editorPath: string | undefined;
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
      readText: async (p) => (p === "/repo/f.ts" ? onDisk : undefined),
      editInEditor: async (_editor, p) => {
        editorPath = p;
        onDisk = "one\ntwo\nthree\nfour\n";
        return 0;
      },
      recapture: async () => [fresh],
    });
    const { editor, applications, removed } = makeEditor(current, asker, env);

    await editor.open();

    expect(editorPath).toBe("/repo/f.ts");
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
      readText: async () => onDisk,
      editInEditor: async () => {
        onDisk = "one\nextra\nbeta\n";
        return 0;
      },
      recapture: async () => [fresh],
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
      readText: async () => "one\ntwo\nthree\n",
      editInEditor: async () => 0,
      recapture: async () => {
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
      readText: async () => undefined,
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
    const env = stubEnv({ editorCommand: () => undefined });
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
      readText: async () => onDisk,
      editInEditor: async () => {
        onDisk = "one\ntwo\nthree\nfour\n";
        return 3;
      },
      recapture: async () => [fresh],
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
      readText: async () => onDisk,
      editInEditor: async () => {
        onDisk = "one\nbeta\nrewritten\n";
        return 0;
      },
      recapture: async () => [],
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
      readText: async () => onDisk,
      editInEditor: async () => {
        onDisk = "one\ntwo\nthree\nedited\n";
        return 0;
      },
      recapture: () => {
        recaptureCalled = true;
        return recaptureGate.promise;
      },
    });
    const { editor, applications } = makeEditor(current, asker, env);

    // Let the flow run past the suspend so only the post-recapture
    // checkpoint can bail; closing earlier would vacuously pass.
    const flowing = editor.open();
    await drainUntil(() => recaptureCalled);
    editor.close();
    recaptureGate.resolve([
      textFile("f.ts", [{ header: "@@", lines: [ctx("two", 2, 2)] }]),
    ]);
    await flowing;
    await Promise.resolve();

    expect(applications).toEqual([]);
    expect(calls[0]!.signal.aborted).toBe(false); // bail happens before reconcile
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
      readText: async () => onDisk,
      editInEditor: async () => {
        onDisk = "one\ntwo\nedited\n";
        return 0;
      },
      recapture: () => {
        recaptures++;
        return recaptureGate.promise;
      },
    });
    const { editor, applications } = makeEditor(current, asker, env);

    const first = editor.open();
    await editor.open(); // second call: ignored while the first is running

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
      readText: async () => "one\ntwo\n",
      editInEditor: async () => {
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
      readText: async () => onDisk,
      editInEditor: async () => {
        onDisk = "one\ntwo\nthree\nedited\n";
        return 0;
      },
      recapture: async () => [fresh],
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
      readText: async () => onDisk,
      editInEditor: async () => {
        onDisk = "one\nX\n";
        return 0;
      },
      recapture: async () => [fresh],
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
      readText: async () => onDisk,
      editInEditor: async () => {
        onDisk = "one\ntwo\nthree\nfour\n";
        return 0;
      },
      recapture: async () => {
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
