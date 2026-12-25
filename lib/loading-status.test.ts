import { afterEach, describe, expect, test, vi } from "bun:test";

import {
  LOADING_STATUS_KEY,
  type LoadingStatusHandle,
  startLoadingStatus,
} from "./loading-status";

type Call = readonly [key: string, text: string | undefined];

const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) {
    stop();
  }
  vi.useRealTimers();
});

function start(
  frames: readonly string[],
  intervalMs: number,
): { handle: LoadingStatusHandle; calls: Call[] } {
  const calls: Call[] = [];
  const handle = startLoadingStatus(
    (key, text) => {
      calls.push([key, text]);
    },
    frames,
    intervalMs,
  );
  stops.push(() => {
    handle.stop();
  });
  return { handle, calls };
}

describe("startLoadingStatus", () => {
  test("paints frame 0 synchronously at start", () => {
    const { calls } = start(["a", "b", "c"], 1000);

    expect(calls).toEqual([[LOADING_STATUS_KEY, "a Loading…"]]);
  });

  test("advances cyclically while running", () => {
    vi.useFakeTimers();
    const { calls } = start(["a", "b", "c"], 80);
    vi.advanceTimersByTime(240);
    const texts = calls.map(([, text]) => text);

    expect(texts).toContain("a Loading…");
    expect(texts).toContain("b Loading…");
    expect(texts).toContain("c Loading…");
  });

  test("stop clears the status and halts painting", () => {
    vi.useFakeTimers();
    const { handle, calls } = start(["a", "b", "c"], 80);
    vi.advanceTimersByTime(160);
    handle.stop();
    const count = calls.length;

    expect(calls.at(-1)).toEqual([LOADING_STATUS_KEY, undefined]);

    vi.advanceTimersByTime(800);

    expect(calls.length).toBe(count);
  });

  test("empty frames degrade to a static Loading… row", () => {
    vi.useFakeTimers();
    const { handle, calls } = start([], 80);

    expect(calls[0]).toEqual([LOADING_STATUS_KEY, "Loading…"]);

    vi.advanceTimersByTime(160);
    handle.stop();
    vi.advanceTimersByTime(800);

    expect(calls.at(-1)).toEqual([LOADING_STATUS_KEY, undefined]);
  });
});
