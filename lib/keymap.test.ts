import { describe, expect, test } from "bun:test";

import type { KeyEvent } from "@oh-my-pi/pi-tui/events";

import { anyKey, catchAll, command, KeyTrie, prefix } from "./keymap";

function keyEvent(id: string): KeyEvent {
  return { id, kind: "press", raw: id };
}

describe("KeyTrie", () => {
  test("runs a bound command", () => {
    let runs = 0;
    const trie = new KeyTrie({
      j: command(() => {
        runs++;
      }),
    });

    trie.handleKey(keyEvent("j"));

    expect(runs).toBe(1);
  });

  test("an unbound key is ignored", () => {
    let runs = 0;
    let pendingChanges = 0;
    const trie = new KeyTrie(
      {
        j: command(() => {
          runs++;
        }),
      },
      () => {
        pendingChanges++;
      },
    );

    trie.handleKey(keyEvent("x"));

    expect(runs).toBe(0);
    expect(pendingChanges).toBe(0);
    expect(trie.pending).toBe("");
  });

  test("a prefix pends and completing the chord runs the child command", () => {
    let runs = 0;
    const trie = new KeyTrie({
      g: prefix({
        g: command(() => {
          runs++;
        }),
      }),
    });

    trie.handleKey(keyEvent("g"));

    expect(trie.pending).toBe("g");
    expect(runs).toBe(0);

    trie.handleKey(keyEvent("g"));

    expect(runs).toBe(1);
    expect(trie.pending).toBe("");
  });

  test("an unknown key after a prefix drops the chord", () => {
    let runs = 0;
    const trie = new KeyTrie({
      g: prefix({
        g: command(() => {
          runs++;
        }),
      }),
    });

    trie.handleKey(keyEvent("g"));
    trie.handleKey(keyEvent("x"));

    expect(trie.pending).toBe("");
    expect(runs).toBe(0);
  });

  test("onPendingChange fires exactly when the held chord appears and clears", () => {
    const changes: string[] = [];
    const trie = new KeyTrie({ g: prefix({ g: command(() => {}) }) }, () => {
      changes.push(trie.pending);
    });

    trie.handleKey(keyEvent("g"));

    expect(changes).toEqual(["g"]);

    trie.handleKey(keyEvent("g"));

    expect(changes).toEqual(["g", ""]);

    // Unknown key with no chord held: no callback
    trie.handleKey(keyEvent("x"));

    expect(changes).toEqual(["g", ""]);
  });

  test("a catch-all runs for keys with no exact binding and receives the event", () => {
    const seen: KeyEvent[] = [];
    const trie = new KeyTrie({
      enter: command(() => {}),
      [anyKey]: catchAll((key) => {
        seen.push(key);
      }),
    });

    // Not a KeyId: no exact binding is possible
    trie.handleKey(keyEvent("é"));

    expect(seen).toHaveLength(1);
    expect(seen[0]!.id).toBe("é");
  });

  test("exact bindings take priority over the catch-all", () => {
    let exact = 0;
    const caught: string[] = [];
    const trie = new KeyTrie({
      j: command(() => {
        exact++;
      }),
      [anyKey]: catchAll((key) => {
        caught.push(key.id);
      }),
    });

    trie.handleKey(keyEvent("j"));
    trie.handleKey(keyEvent("x"));

    expect(exact).toBe(1);
    expect(caught).toEqual(["x"]);
  });

  test("a catch-all fires while a chord is pending and drops the chord", () => {
    const caught: string[] = [];
    const changes: string[] = [];
    const trie = new KeyTrie(
      {
        g: prefix({
          g: command(() => {}),
          [anyKey]: catchAll((key) => {
            caught.push(key.id);
          }),
        }),
      },
      () => {
        changes.push(trie.pending);
      },
    );

    trie.handleKey(keyEvent("g"));

    expect(trie.pending).toBe("g");

    trie.handleKey(keyEvent("x"));

    expect(caught).toEqual(["x"]);
    expect(trie.pending).toBe("");
    expect(changes).toEqual(["g", ""]);
  });

  test("a root catch-all does not fire for a miss inside a chord", () => {
    const caught: string[] = [];
    const trie = new KeyTrie({
      g: prefix({ g: command(() => {}) }),
      [anyKey]: catchAll((key) => {
        caught.push(key.id);
      }),
    });

    trie.handleKey(keyEvent("g"));
    trie.handleKey(keyEvent("x"));

    expect(caught).toEqual([]);
    expect(trie.pending).toBe("");
  });
});
