import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { wordStartBefore } from "@oh-my-pi/pi-tui/term/widgets/editor";
import { padTo, sliceColumns, visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import { anyKey, catchAll, command, KeyTrie } from "./keymap";

const INITIAL_WIDTH = 80;
// Two │ borders plus one padding cell on each side.
const CHROME_WIDTH = 4;

/** Bordered single-row input that floats centered over the diff. */
export class TextInputPopup {
  readonly #onSubmit: (value: string) => void;
  readonly #onCancel: () => void;
  readonly #theme: ExtensionTheme;
  readonly #label: string;
  #value = "";
  #cursor = 0;
  #scroll = 0;

  constructor(
    theme: ExtensionTheme,
    label: string,
    initialValue: string,
    handlers: {
      readonly onSubmit: (value: string) => void;
      readonly onCancel: () => void;
    },
  ) {
    this.#theme = theme;
    this.#label = label;
    this.#onSubmit = handlers.onSubmit;
    this.#onCancel = handlers.onCancel;
    this.setValue(initialValue);
  }

  setValue(value: string): void {
    this.#value = value;
    this.#cursor = value.length;
  }

  insertText(text: string): void {
    const clean = text.replaceAll(/\r\n?|\n/gu, " ").replaceAll("\t", " ");
    if (clean === "") {
      return;
    }
    this.#value =
      this.#value.slice(0, this.#cursor) +
      clean +
      this.#value.slice(this.#cursor);
    this.#cursor += clean.length;
  }

  readonly #keys = new KeyTrie({
    enter: command(() => {
      this.#onSubmit(this.#value);
    }),
    escape: command(() => {
      this.#onCancel();
    }),
    "ctrl+c": command(() => {
      this.#onCancel();
    }),
    backspace: command(() => {
      if (this.#cursor > 0) {
        this.#value =
          this.#value.slice(0, this.#cursor - 1) +
          this.#value.slice(this.#cursor);
        this.#cursor--;
      }
    }),
    delete: command(() => {
      this.#value =
        this.#value.slice(0, this.#cursor) +
        this.#value.slice(this.#cursor + 1);
    }),
    "ctrl+u": command(() => {
      this.#value = this.#value.slice(this.#cursor);
      this.#cursor = 0;
    }),
    "ctrl+w": command(() => {
      const at = wordStartBefore(this.#value, this.#cursor);
      this.#value = this.#value.slice(0, at) + this.#value.slice(this.#cursor);
      this.#cursor = at;
    }),
    left: command(() => {
      if (this.#cursor > 0) {
        this.#cursor--;
      }
    }),
    right: command(() => {
      if (this.#cursor < this.#value.length) {
        this.#cursor++;
      }
    }),
    home: command(() => {
      this.#cursor = 0;
    }),
    end: command(() => {
      this.#cursor = this.#value.length;
    }),
    "ctrl+a": command(() => {
      this.#cursor = 0;
    }),
    "ctrl+e": command(() => {
      this.#cursor = this.#value.length;
    }),
    [anyKey]: catchAll((key) => {
      if (
        key.text !== undefined &&
        !key.id.startsWith("ctrl+") &&
        !key.id.startsWith("alt+")
      ) {
        this.insertText(key.text);
      }
    }),
  });

  handleKey(key: KeyEvent): void {
    this.#keys.handleKey(key);
  }

  render(width: number): readonly string[] {
    const maxBoxWidth = Math.max(3, width - 2);
    const boxWidth = Math.min(
      maxBoxWidth,
      Math.max(
        Math.min(INITIAL_WIDTH, maxBoxWidth),
        visibleWidth(this.#value) + 1 + CHROME_WIDTH,
      ),
    );
    const innerWidth = Math.max(1, boxWidth - CHROME_WIDTH);

    const at = this.#cursor;
    const atEnd = at >= this.#value.length;
    // The cursor cell sits under the caret; past the end it is an extra cell.
    const cursorCell = atEnd ? " " : (this.#value[at] ?? "");
    const line = `${this.#value.slice(
      0,
      at,
    )}\x1b[7m${cursorCell}\x1b[27m${this.#value.slice(atEnd ? at : at + 1)}`;

    // Keep the cursor inside the window; the window holds still while the
    // Cursor moves within it.
    const cursorColumn = visibleWidth(this.#value.slice(0, at));
    if (cursorColumn < this.#scroll) {
      this.#scroll = cursorColumn;
    } else if (cursorColumn >= this.#scroll + innerWidth) {
      this.#scroll = cursorColumn - innerWidth + 1;
    }
    const windowed = sliceColumns(
      line,
      this.#scroll,
      this.#scroll + innerWidth,
    );

    const labelWidth = visibleWidth(this.#label);
    const prefixWidth = 4 + labelWidth;
    const dashes = "─".repeat(Math.max(0, boxWidth - prefixWidth - 1));
    const edge = this.#theme.fg("dim", "│");
    return [
      this.#theme.fg("dim", "╭─ ") +
        this.#theme.fg("accent", this.#label) +
        this.#theme.fg("dim", ` ${dashes}╮`),
      `${edge}${this.#theme.bg("customMessageBg", ` ${padTo(windowed, innerWidth)} `)}${edge}`,
      this.#theme.fg("dim", `╰${"─".repeat(boxWidth - 2)}╯`),
    ];
  }
}
