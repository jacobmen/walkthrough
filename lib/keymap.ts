import type { KeyId } from "@oh-my-pi/pi-coding-agent";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";

export const anyKey: unique symbol = Symbol("anyKey");

export interface KeyCommand {
  readonly kind: "command";
  readonly run: () => void;
}
export interface KeyPrefix {
  readonly kind: "prefix";
  readonly children: Keymap;
}
export interface KeyCatchAll {
  readonly kind: "catch-all";
  readonly run: (key: KeyEvent) => void;
}
export type Keymap = Readonly<
  Partial<Record<KeyId, KeyCommand | KeyPrefix>>
> & {
  readonly [anyKey]?: KeyCatchAll;
};

export function keymapOf(
  entries: readonly (readonly [KeyId, KeyCommand | KeyPrefix])[],
  fallback?: KeyCatchAll,
): Keymap {
  const keymap: Partial<Record<KeyId, KeyCommand | KeyPrefix>> = {};
  for (const [key, node] of entries) {
    keymap[key] = node;
  }
  if (fallback === undefined) {
    return keymap;
  }
  return { ...keymap, [anyKey]: fallback };
}

export function command(run: () => void): KeyCommand {
  return { kind: "command", run };
}

export function prefix(children: Keymap): KeyPrefix {
  return { kind: "prefix", children };
}

export function catchAll(run: (key: KeyEvent) => void): KeyCatchAll {
  return { kind: "catch-all", run };
}

/**
 * Key trie: owns the keymap and the held chord (a prefix key waiting for the
 * rest of its sequence).
 */
export class KeyTrie {
  readonly #root: Keymap;
  readonly #onPendingChange: (() => void) | undefined;
  #pending: { keys: KeyId[]; keymap: Keymap } | null = null;

  constructor(keymap: Keymap, onPendingChange?: () => void) {
    this.#root = keymap;
    this.#onPendingChange = onPendingChange;
  }

  get pending(): string {
    return this.#pending === null ? "" : this.#pending.keys.join("");
  }

  handleKey(key: KeyEvent): void {
    const hadPending = this.#pending !== null;
    const match = this.#match(key.id);
    if (match === undefined) {
      const fallback = (this.#pending?.keymap ?? this.#root)[anyKey];
      this.#reset();
      if (fallback !== undefined) {
        fallback.run(key);
      }
      if (hadPending) {
        this.#onPendingChange?.();
      }
      return;
    }

    if (match.node.kind === "prefix") {
      this.#pending = {
        keys: [...(this.#pending?.keys ?? []), match.key],
        keymap: match.node.children,
      };
      this.#onPendingChange?.();
      return;
    }

    this.#reset();
    match.node.run();
    if (hadPending) {
      this.#onPendingChange?.();
    }
  }

  #reset(): void {
    this.#pending = null;
  }

  #match(id: string): { key: KeyId; node: KeyCommand | KeyPrefix } | undefined {
    const keymap = this.#pending?.keymap ?? this.#root;
    if (!Object.hasOwn(keymap, id)) {
      return undefined;
    }
    const node = keymap[id as KeyId];
    if (node === undefined) {
      return undefined;
    }
    return { key: id as KeyId, node };
  }
}
