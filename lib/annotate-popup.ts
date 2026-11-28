import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { padTo, sliceColumns, visibleWidth } from "@oh-my-pi/pi-tui/text/width";

const INITIAL_WIDTH = 80;
const CHROME_WIDTH = 4; // two │ borders plus one padding cell on each side.

/** Bordered single-row input that floats centered over the diff. */
export class AnnotatePopup {
  onSubmit: (value: string) => void = () => {};
  onCancel: () => void = () => {};
  readonly #theme: ExtensionTheme;
  readonly #label: string;
  #value = "";
  #cursor = 0;
  #scroll = 0;

  constructor(theme: ExtensionTheme, label: string, initialValue: string) {
    this.#theme = theme;
    this.#label = label;
    this.setValue(initialValue);
  }

  setValue(value: string): void {
    this.#value = value;
    this.#cursor = value.length;
  }

  insertText(text: string): void {
    const clean = text.replace(/\r\n?|\n/g, " ").replaceAll("\t", " ");
    if (clean === "") return;
    this.#value =
      this.#value.slice(0, this.#cursor) +
      clean +
      this.#value.slice(this.#cursor);
    this.#cursor += clean.length;
  }

  handleKey(key: KeyEvent): void {
    const { id } = key;
    if (id === "enter") {
      this.onSubmit(this.#value);
      return;
    }
    if (id === "escape" || id === "ctrl+c") {
      this.onCancel();
      return;
    }
    if (id === "backspace") {
      if (this.#cursor > 0) {
        this.#value =
          this.#value.slice(0, this.#cursor - 1) +
          this.#value.slice(this.#cursor);
        this.#cursor--;
      }
      return;
    }
    if (id === "delete") {
      this.#value =
        this.#value.slice(0, this.#cursor) +
        this.#value.slice(this.#cursor + 1);
      return;
    }
    if (id === "left") {
      if (this.#cursor > 0) this.#cursor--;
      return;
    }
    if (id === "right") {
      if (this.#cursor < this.#value.length) this.#cursor++;
      return;
    }
    if (id === "home") {
      this.#cursor = 0;
      return;
    }
    if (id === "end") {
      this.#cursor = this.#value.length;
      return;
    }
    if (
      key.text !== undefined &&
      !id.startsWith("ctrl+") &&
      !id.startsWith("alt+")
    ) {
      this.insertText(key.text);
    }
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
    const line =
      this.#value.slice(0, at) +
      `\x1b[7m${cursorCell}\x1b[27m` +
      this.#value.slice(atEnd ? at : at + 1);

    // Keep the cursor inside the window; the window holds still while the
    // cursor moves within it.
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
