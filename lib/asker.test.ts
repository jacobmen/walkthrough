import { describe, expect, test } from "bun:test";

import { Asker, type AskModel, type ReadSource } from "./asker";
import { add } from "./test-fixtures";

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

function makeAsker(
  ask: AskModel,
  readSource: ReadSource = async () => {
    await Promise.resolve();
    return "alpha\nbeta";
  },
) {
  let stateChanges = 0;
  let deltas = 0;
  const asker = new Asker(
    ask,
    {
      onStateChange: () => {
        stateChanges++;
      },
      onDelta: () => {
        deltas++;
      },
    },
    readSource,
  );
  return { asker, stateChanges: () => stateChanges, deltas: () => deltas };
}

describe("Asker", () => {
  test("ask queues the exact prompt and sets the line to asking", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker, stateChanges, deltas } = makeAsker(ask);
    const line = add("alpha", 1);

    asker.ask("a.ts", line, "why?");

    expect(line.qa).toEqual({ status: "asking", question: "why?", text: "" });
    expect(stateChanges()).toBe(1);
    expect(deltas()).toBe(0);

    await drainUntil(() => calls.length === 1);

    expect(calls[0]!.prompt).toBe(
      "Answer this question about the tagged line of code in a few short bullet points.\n\na.ts:\n- Line 1: +alpha\n  Question: why?\n\na.ts (current content, line numbers prepended):\n1 | alpha\n2 | beta\n",
    );
  });

  test("the second ask's model call starts only after the first settles", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker } = makeAsker(ask);
    const l1 = add("alpha", 1);
    const l2 = add("beta", 2);

    asker.ask("a.ts", l1, "q1");
    await drainUntil(() => calls.length === 1);

    asker.ask("a.ts", l2, "q2");

    expect(calls.length).toBe(1);

    calls[0]!.resolve("a1");
    await drainUntil(() => calls.length === 2);

    expect(calls[1]!.prompt).toContain("Question: q2");
  });

  test("deltas grow the text and fire onDelta, not onStateChange", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker, stateChanges, deltas } = makeAsker(ask);
    const line = add("alpha", 1);

    asker.ask("a.ts", line, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.deltas("partial ");
    calls[0]!.deltas("answer");

    expect(line.qa).toEqual({
      status: "asking",
      question: "why?",
      text: "partial answer",
    });
    expect(deltas()).toBe(2);
    expect(stateChanges()).toBe(1);
  });

  test("a settled reply lands as answered with trimmed text and fires onStateChange", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker, stateChanges } = makeAsker(ask);
    const line = add("alpha", 1);

    asker.ask("a.ts", line, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.resolve("  reply  ");
    await drainUntil(() => line.qa?.status === "answered");

    expect(line.qa).toEqual({
      status: "answered",
      question: "why?",
      text: "reply",
    });
    // Queue + transition
    expect(stateChanges()).toBe(2);
  });

  test("a rejection lands as failed with the error message", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker, stateChanges } = makeAsker(ask);
    const line = add("alpha", 1);

    asker.ask("a.ts", line, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.reject(new Error("boom"));
    await drainUntil(() => line.qa?.status === "failed");

    expect(line.qa).toEqual({
      status: "failed",
      question: "why?",
      error: "boom",
    });
    expect(stateChanges()).toBe(2);
  });

  test("an empty reply lands as failed with the empty-answer error", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker } = makeAsker(ask);
    const line = add("alpha", 1);

    asker.ask("a.ts", line, "why?");
    await drainUntil(() => calls.length === 1);

    calls[0]!.resolve("   ");
    await drainUntil(() => line.qa?.status === "failed");

    expect(line.qa).toEqual({
      status: "failed",
      question: "why?",
      error: "model returned an empty answer",
    });
  });

  test("an unreadable source fails the ask without calling the model", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker } = makeAsker(ask, async () => {});
    const line = add("alpha", 1);

    asker.ask("a.ts", line, "why?");
    await drainUntil(() => line.qa?.status === "failed");

    expect(line.qa).toEqual({
      status: "failed",
      question: "why?",
      error: "could not read a.ts",
    });
    expect(calls).toHaveLength(0);
  });

  test("a throwing readSource fails the ask and does not poison the chain", async () => {
    const { ask, calls } = makeAskQueue();
    let fail = true;
    const { asker } = makeAsker(ask, async () => {
      if (fail) {
        throw new Error("disk exploded");
      }
      await Promise.resolve();
      return "alpha\nbeta";
    });
    const line = add("alpha", 1);

    asker.ask("a.ts", line, "why?");
    await drainUntil(() => line.qa?.status === "failed");

    expect(line.qa).toEqual({
      status: "failed",
      question: "why?",
      error: "could not read a.ts",
    });

    fail = false;
    const line2 = add("beta", 2);
    asker.ask("a.ts", line2, "next?");
    await drainUntil(() => calls.length === 1);

    expect(calls[0]!.prompt).toContain("2 | beta");
  });

  test("re-asking the same line ignores stale deltas and resolve", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker, stateChanges, deltas } = makeAsker(ask);
    const line = add("alpha", 1);

    asker.ask("a.ts", line, "first?");
    await drainUntil(() => calls.length === 1);

    asker.ask("a.ts", line, "second?");

    // Serialized behind the first
    expect(calls.length).toBe(1);

    calls[0]!.deltas("stale");

    expect(line.qa).toEqual({
      status: "asking",
      question: "second?",
      text: "",
    });

    calls[0]!.resolve("stale answer");
    await drainUntil(() => calls.length === 2);

    expect(line.qa).toEqual({
      status: "asking",
      question: "second?",
      text: "",
    });
    // Both queues; stale settle fired nothing
    expect(stateChanges()).toBe(2);
    expect(deltas()).toBe(0);

    calls[1]!.deltas("fresh");

    expect(line.qa).toEqual({
      status: "asking",
      question: "second?",
      text: "fresh",
    });
  });

  test("abortPending aborts the signal; a rejected settle is swallowed silently", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker, stateChanges, deltas } = makeAsker(ask);
    const line = add("alpha", 1);

    asker.ask("a.ts", line, "why?");
    await drainUntil(() => calls.length === 1);

    asker.abortPending();

    expect(calls[0]!.signal.aborted).toBe(true);

    calls[0]!.reject(new Error("aborted"));
    const line2 = add("beta", 2);
    // Chain proves call 1 settled
    asker.ask("b.ts", line2, "next?");
    await drainUntil(() => calls.length === 2);

    expect(line.qa).toEqual({ status: "asking", question: "why?", text: "" });
    expect(line2.qa).toEqual({ status: "asking", question: "next?", text: "" });
    // Both queues; aborted settle fired nothing
    expect(stateChanges()).toBe(2);
    expect(deltas()).toBe(0);
  });

  test("retarget moves a streaming answer to the new line", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker } = makeAsker(ask);
    const from = add("alpha", 1);
    const to = add("alpha", 2);

    asker.ask("a.ts", from, "why?");
    await drainUntil(() => calls.length === 1);

    asker.retarget(from, to);

    // One state object, now displayed on the new line
    expect(to.qa).toBe(from.qa);

    calls[0]!.deltas("partial");

    expect(to.qa).toEqual({
      status: "asking",
      question: "why?",
      text: "partial",
    });

    calls[0]!.resolve("done");
    await drainUntil(() => to.qa?.status === "answered");

    expect(to.qa).toEqual({
      status: "answered",
      question: "why?",
      text: "done",
    });
  });

  test("abortFor kills only that line's ask and leaves other pending asks running", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker } = makeAsker(ask);
    const dropped = add("alpha", 1);
    const kept = add("beta", 2);

    asker.ask("a.ts", dropped, "q1");
    await drainUntil(() => calls.length === 1);
    asker.ask("a.ts", kept, "q2");

    asker.abortFor(dropped);

    expect(calls[0]!.signal.aborted).toBe(true);
    // Q2 still queued behind q1
    expect(calls).toHaveLength(1);

    // The aborted model call settles
    calls[0]!.reject(new Error("aborted"));
    await drainUntil(() => calls.length === 2);

    expect(calls[1]!.signal.aborted).toBe(false);
    expect(dropped.qa).toEqual({ status: "asking", question: "q1", text: "" });
    expect(kept.qa).toEqual({ status: "asking", question: "q2", text: "" });
  });

  test("retarget after settle is a no-op", async () => {
    const { ask, calls } = makeAskQueue();
    const { asker } = makeAsker(ask);
    const from = add("alpha", 1);
    const to = add("alpha", 2);

    asker.ask("a.ts", from, "why?");
    await drainUntil(() => calls.length === 1);
    calls[0]!.resolve("done");
    await drainUntil(() => from.qa?.status === "answered");

    asker.retarget(from, to);

    expect(from.qa).toEqual({
      status: "answered",
      question: "why?",
      text: "done",
    });
    expect(to.qa).toBeUndefined();
  });
});
