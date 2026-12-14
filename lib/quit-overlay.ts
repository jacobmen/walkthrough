import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { padTo, sliceColumns, visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import { command, KeyTrie } from "./keymap";

export interface QuitCallbacks {
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

export class QuitOverlay {
  readonly #theme: ExtensionTheme;
  readonly #callbacks: QuitCallbacks;
  readonly #keys: KeyTrie;
  #active = false;

  constructor(theme: ExtensionTheme, callbacks: QuitCallbacks) {
    this.#theme = theme;
    this.#callbacks = callbacks;
    this.#keys = new KeyTrie({
      y: command(() => {
        this.#active = false;
        this.#callbacks.onConfirm();
      }),
      n: command(() => {
        this.#cancel();
      }),
      escape: command(() => {
        this.#cancel();
      }),
      "ctrl+c": command(() => {
        this.#cancel();
      }),
    });
  }

  get active(): boolean {
    return this.#active;
  }

  open(): void {
    this.#active = true;
  }

  render(width: number, commentCount: number): readonly string[] {
    const message = `Discard ${commentCount} comments? y/n`;
    const innerWidth = visibleWidth(message);
    const border = "─".repeat(innerWidth + 2);
    const rows = [
      this.#theme.fg("dim", `╭${border}╮`),
      `${this.#theme.fg("dim", "│")}${this.#theme.bg("customMessageBg", ` ${padTo(message, innerWidth)} `)}${this.#theme.fg("dim", "│")}`,
      this.#theme.fg("dim", `╰${border}╯`),
    ];
    if (width >= innerWidth + 4) {
      return rows;
    }
    return rows.map((row) => sliceColumns(row, 0, width));
  }

  handleKey(key: KeyEvent): void {
    if (!this.#active) {
      return;
    }
    this.#keys.handleKey(key);
  }

  #cancel(): void {
    this.#active = false;
    this.#callbacks.onCancel();
  }
}
