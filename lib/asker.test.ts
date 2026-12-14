import { describe, expect, test } from "bun:test";

import { Asker, type AskModel, type ReadSource } from "./asker";
import type { AskingQa, DiffFile, DiffLine, LineQa } from "./diff";
import {
  annotatedLines,
  askingStates,
  retargetQa,
  setLineQa,
} from "./review-model";
import { add, textFile } from "./test-fixtures";

interface AskCall {
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly deltas: (text: string) => void;
  readonly resolve: (reply: string) => void;
  readonly reject: (error: { readonly message: string }) => void;
}

interface QaUpdate {
  readonly previous: LineQa;
  readonly next: LineQa;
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

/**
 * Wires the emit contract the way the viewer does: every `(previous, next)`
 * pair from `onQaUpdate` is collected and applied through the real
 * `retargetQa` against the tree. `place` is the caller-owned ask-time write
 * via `setLineQa`; the asker itself never touches the tree.
 */
function makeAsker(
  ask: AskModel,
  files: readonly DiffFile[],
  readSource: ReadSource = async () => {
    await Promise.resolve();
    return "alpha\nbeta";
  },
) {
  let tree = files;
  const updates: QaUpdate[] = [];
  const asker = new Asker(
    ask,
    {
      onQaUpdate: (previous, next) => {
        updates.push({ previous, next });
        tree = retargetQa(tree, previous, next);
      },
    },
    readSource,
  );
  return {
    asker,
    place: (line: DiffLine, qa: LineQa): void => {
      tree = setLineQa(tree, line, qa);
    },
    tree: () => tree,
    updates: () => updates,
  };
}

function fixtureFiles(
  path: string,
  lines: readonly DiffLine[],
): readonly DiffFile[] {
  return [textFile(path, [{ header: "@@ -1,1 +1,1 @@", lines }])];
}

/** First line in the named file whose content matches, hunks in order. */
function lineByContent(
  tree: readonly DiffFile[],
  path: string,
  content: string,
): DiffLine | undefined {
  for (const file of tree) {
    if (file.kind !== "text" || file.path !== path) {
      continue;
    }
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.content === content) {
          return line;
        }
      }
    }
  }
  return undefined;
}

/**
 * Drains microtasks until the ask chain reaches the checked state; the ask
 * chain is pure promise work, so no wall-clock waiting is involved.
 */
async function drainUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }

  expect(check()).toBe(true);
}

describe("Asker", () => {
  test("ask queues the exact prompt and emits nothing before settling", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const { asker, tree, place, updates } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line]),
    );
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");

    expect(updates()).toHaveLength(0);
    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toBe(initial);

    await drainUntil(() => calls.length === 1);

    expect(calls[0]!.prompt).toBe(
      "Answer this question about the tagged line of code in a few short bullet points.\n\na.ts:\n- Line 1: +alpha\n  Question: why?\n\na.ts (current content, line numbers prepended):\n1 | alpha\n2 | beta\n",
    );
  });

  test("the second ask's model call starts only after the first settles", async () => {
    const { ask, calls } = makeAskQueue();
    const line1 = add("alpha", 1);
    const line2 = add("beta", 2);
    const { asker, tree, place } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line1, line2]),
    );
    const q1: AskingQa = { status: "asking", question: "q1", text: "" };
    place(line1, q1);
    asker.ask("a.ts", line1, q1, "q1");
    await drainUntil(() => calls.length === 1);

    const q2: AskingQa = { status: "asking", question: "q2", text: "" };
    place(line2, q2);
    asker.ask("a.ts", line2, q2, "q2");

    expect(calls.length).toBe(1);

    calls[0]!.resolve("a1");
    await drainUntil(() => calls.length === 2);

    expect(calls[1]!.prompt).toContain("Question: q2");
    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "answered",
      question: "q1",
      text: "a1",
    });
  });

  test("deltas stream into the tree through retargetQa", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const { asker, tree, place, updates } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line]),
    );
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.deltas("partial ");
    calls[0]!.deltas("answer");

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "asking",
      question: "why?",
      text: "partial answer",
    });
    expect(updates()).toHaveLength(2);
    expect(updates()[0]!.previous).toBe(initial);
    expect(updates()[0]!.next).toEqual({
      status: "asking",
      question: "why?",
      text: "partial ",
    });
    expect(updates()[1]!.previous).toBe(updates()[0]!.next);
  });

  test("a settled reply lands as answered with trimmed text", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const { asker, tree, place, updates } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line]),
    );
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.resolve("  reply  ");
    await drainUntil(
      () => lineByContent(tree(), "a.ts", "alpha")?.qa?.status === "answered",
    );

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "answered",
      question: "why?",
      text: "reply",
    });
    // One settle emit; the ask-time transition is the caller's place().
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!.previous).toBe(initial);
  });

  test("a rejected model call lands as failed with the error message", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const { asker, tree, place } = makeAsker(ask, fixtureFiles("a.ts", [line]));
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.reject(new Error("boom"));
    await drainUntil(
      () => lineByContent(tree(), "a.ts", "alpha")?.qa?.status === "failed",
    );

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "failed",
      question: "why?",
      error: "boom",
    });
  });

  test("an empty reply lands as failed with the empty-answer error", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const { asker, tree, place } = makeAsker(ask, fixtureFiles("a.ts", [line]));
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.resolve("   ");
    await drainUntil(
      () => lineByContent(tree(), "a.ts", "alpha")?.qa?.status === "failed",
    );

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "failed",
      question: "why?",
      error: "model returned an empty answer",
    });
  });

  test("an unreadable source fails the ask without calling the model", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const { asker, tree, place } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line]),
      async () => {},
    );
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");
    await drainUntil(
      () => lineByContent(tree(), "a.ts", "alpha")?.qa?.status === "failed",
    );

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "failed",
      question: "why?",
      error: "could not read a.ts",
    });
    expect(calls).toHaveLength(0);
  });

  test("a throwing readSource fails the ask and does not poison the chain", async () => {
    const { ask, calls } = makeAskQueue();
    let fail = true;
    const line = add("alpha", 1);
    const line2 = add("beta", 2);
    const { asker, tree, place } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line, line2]),
      async () => {
        if (fail) {
          throw new Error("disk exploded");
        }
        await Promise.resolve();
        return "alpha\nbeta";
      },
    );
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");
    await drainUntil(
      () => lineByContent(tree(), "a.ts", "alpha")?.qa?.status === "failed",
    );

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "failed",
      question: "why?",
      error: "could not read a.ts",
    });

    fail = false;
    const next: AskingQa = { status: "asking", question: "next?", text: "" };
    place(line2, next);
    asker.ask("a.ts", line2, next, "next?");
    await drainUntil(() => calls.length === 1);

    expect(calls[0]!.prompt).toContain("2 | beta");
  });

  test("a re-asked line's stale ask emits into the void", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const { asker, tree, place, updates } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line]),
    );
    const first: AskingQa = { status: "asking", question: "first?", text: "" };
    place(line, first);
    asker.ask("a.ts", line, first, "first?");
    await drainUntil(() => calls.length === 1);

    // The caller re-asks: a fresh initial replaces the first in the tree.
    const replaced = lineByContent(tree(), "a.ts", "alpha")!;
    const second: AskingQa = {
      status: "asking",
      question: "second?",
      text: "",
    };
    place(replaced, second);
    asker.ask("a.ts", replaced, second, "second?");

    expect(calls.length).toBe(1);

    calls[0]!.deltas("stale");

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "asking",
      question: "second?",
      text: "",
    });

    calls[0]!.resolve("stale answer");
    await drainUntil(() => calls.length === 2);

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "asking",
      question: "second?",
      text: "",
    });
    // Stale delta and stale settle both emitted; retargetQa no-opped each.
    expect(updates()).toHaveLength(2);

    calls[1]!.deltas("fresh");

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "asking",
      question: "second?",
      text: "fresh",
    });
  });

  test("abortPending aborts the signal; the aborted settle emits nothing", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const other = add("beta", 2);
    const { asker, tree, place, updates } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line, other]),
    );
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");
    await drainUntil(() => calls.length === 1);

    asker.abortPending();

    expect(calls[0]!.signal.aborted).toBe(true);

    calls[0]!.reject(new Error("aborted"));
    const next: AskingQa = { status: "asking", question: "next?", text: "" };
    place(other, next);
    // The follow-up ask proves the chain survived the aborted settle.
    asker.ask("a.ts", other, next, "next?");
    await drainUntil(() => calls.length === 2);

    expect(calls[1]!.signal.aborted).toBe(false);
    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toBe(initial);
    expect(lineByContent(tree(), "a.ts", "beta")?.qa).toBe(next);
    expect(updates()).toHaveLength(0);
  });

  test("abortAsks aborts a never-delta'd initial state and emits nothing", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const other = add("beta", 2);
    const { asker, tree, place, updates } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line, other]),
    );
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");
    await drainUntil(() => calls.length === 1);

    const file = tree().find((candidate) => candidate.path === "a.ts");
    const states = askingStates(annotatedLines(file!));

    expect(states).toEqual([initial]);
    // The tree still holds the very object the ask was keyed by.
    expect(states[0]).toBe(initial);

    asker.abortAsks(states);

    expect(calls[0]!.signal.aborted).toBe(true);

    calls[0]!.resolve("late");
    const fresh: AskingQa = { status: "asking", question: "fresh?", text: "" };
    place(other, fresh);
    asker.ask("a.ts", other, fresh, "fresh?");
    await drainUntil(() => calls.length === 2);

    expect(calls[1]!.signal.aborted).toBe(false);

    calls[1]!.resolve("ok");
    await drainUntil(
      () => lineByContent(tree(), "a.ts", "beta")?.qa?.status === "answered",
    );

    expect(updates()).toHaveLength(1);
    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toBe(initial);
    expect(lineByContent(tree(), "a.ts", "beta")?.qa).toEqual({
      status: "answered",
      question: "fresh?",
      text: "ok",
    });
  });

  test("abortAsks aborts a post-delta current state and emits nothing", async () => {
    const { ask, calls } = makeAskQueue();
    const line = add("alpha", 1);
    const other = add("beta", 2);
    const { asker, tree, place, updates } = makeAsker(
      ask,
      fixtureFiles("a.ts", [line, other]),
    );
    const initial: AskingQa = { status: "asking", question: "why?", text: "" };
    place(line, initial);
    asker.ask("a.ts", line, initial, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.deltas("partial");

    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "asking",
      question: "why?",
      text: "partial",
    });

    const file = tree().find((candidate) => candidate.path === "a.ts");
    const states = askingStates(annotatedLines(file!));

    // The tree state moved past the initial, so only entry.current matches.
    expect(states[0]).not.toBe(initial);
    expect(states).toEqual([
      { status: "asking", question: "why?", text: "partial" },
    ]);

    asker.abortAsks(states);

    expect(calls[0]!.signal.aborted).toBe(true);

    calls[0]!.resolve("late");
    const fresh: AskingQa = { status: "asking", question: "fresh?", text: "" };
    place(other, fresh);
    asker.ask("a.ts", other, fresh, "fresh?");
    await drainUntil(() => calls.length === 2);
    calls[1]!.resolve("ok");
    await drainUntil(
      () => lineByContent(tree(), "a.ts", "beta")?.qa?.status === "answered",
    );

    expect(updates()).toHaveLength(2);
    expect(lineByContent(tree(), "a.ts", "alpha")?.qa).toEqual({
      status: "asking",
      question: "why?",
      text: "partial",
    });
    expect(lineByContent(tree(), "a.ts", "beta")?.qa).toEqual({
      status: "answered",
      question: "fresh?",
      text: "ok",
    });
  });
});
