import { describe, expect, test } from "bun:test";

import type { KeyEvent } from "@oh-my-pi/pi-tui/events";

import { QuitOverlay } from "./quit-overlay";
import { identityTheme } from "./test-fixtures";

function key(id: string, text?: string): KeyEvent {
  return text === undefined
    ? { id, kind: "press", raw: id }
    : { id, kind: "press", raw: text, text };
}

function overlay(): {
  overlay: QuitOverlay;
  confirmed: () => number;
  cancelled: () => number;
} {
  let confirmed = 0;
  let cancelled = 0;
  const instance = new QuitOverlay(identityTheme(), {
    onConfirm: () => {
      confirmed++;
    },
    onCancel: () => {
      cancelled++;
    },
  });
  return {
    overlay: instance,
    confirmed: () => confirmed,
    cancelled: () => cancelled,
  };
}

describe("QuitOverlay", () => {
  test("starts closed: keys are ignored", () => {
    const { overlay: q, confirmed, cancelled } = overlay();

    expect(q.active).toBe(false);

    q.handleKey(key("y"));
    q.handleKey(key("n"));
    q.handleKey(key("escape"));

    expect(confirmed()).toBe(0);
    expect(cancelled()).toBe(0);
    expect(q.active).toBe(false);
  });

  test("open renders the discard prompt with the comment count", () => {
    const { overlay: q } = overlay();

    q.open();

    expect(q.active).toBe(true);

    const rows = q.render(80, 1);

    expect(rows).toHaveLength(3);
    expect(rows[1]).toContain("Discard 1 comments? y/n");
    expect(q.render(80, 2)[1]).toContain("Discard 2 comments? y/n");
  });

  test("y confirms once and closes", () => {
    const { overlay: q, confirmed, cancelled } = overlay();
    q.open();

    q.handleKey(key("y"));

    expect(confirmed()).toBe(1);
    expect(cancelled()).toBe(0);
    expect(q.active).toBe(false);
  });

  test("n cancels and closes", () => {
    const { overlay: q, confirmed, cancelled } = overlay();
    q.open();

    q.handleKey(key("n"));

    expect(cancelled()).toBe(1);
    expect(confirmed()).toBe(0);
    expect(q.active).toBe(false);
  });

  test("escape cancels and closes", () => {
    const { overlay: q, confirmed, cancelled } = overlay();
    q.open();

    q.handleKey(key("escape"));

    expect(cancelled()).toBe(1);
    expect(confirmed()).toBe(0);
    expect(q.active).toBe(false);
  });

  test("ctrl+c cancels and closes", () => {
    const { overlay: q, confirmed, cancelled } = overlay();
    q.open();

    q.handleKey(key("ctrl+c"));

    expect(cancelled()).toBe(1);
    expect(confirmed()).toBe(0);
    expect(q.active).toBe(false);
  });

  test("unbound key while open changes nothing", () => {
    const { overlay: q, confirmed, cancelled } = overlay();
    q.open();

    q.handleKey(key("x"));

    expect(confirmed()).toBe(0);
    expect(cancelled()).toBe(0);
    expect(q.active).toBe(true);
  });

  test("keys are inert after closing", () => {
    const { overlay: q, confirmed } = overlay();
    q.open();

    q.handleKey(key("n"));
    q.handleKey(key("y"));

    expect(confirmed()).toBe(0);
  });
});
