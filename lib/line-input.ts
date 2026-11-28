import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { truncate } from "@oh-my-pi/pi-tui/text/width";

export class LineInput {
  prompt = "";
  onSubmit: (value: string) => void = () => {};
  onEscape: () => void = () => {};
  #value = "";
  #cursor = 0;

  setValue(value: string): void {
    this.#value = value;
    this.#cursor = value.length;
  }

  insertText(text: string): void {
    if (text === "") return;
    this.#value =
      this.#value.slice(0, this.#cursor) +
      text +
      this.#value.slice(this.#cursor);
    this.#cursor += text.length;
  }

  handleKey(key: KeyEvent): void {
    const { id } = key;
    if (id === "enter") {
      this.onSubmit(this.#value);
      return;
    }
    if (id === "escape" || id === "ctrl+c") {
      this.onEscape();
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

  render(width: number): string {
    const at = this.#cursor;
    const atEnd = at >= this.#value.length;
    // The cursor cell sits under the caret; past the end it is an extra cell.
    const cursorCell = atEnd ? " " : (this.#value[at] ?? "");
    const line =
      this.prompt +
      this.#value.slice(0, at) +
      `\x1b[7m${cursorCell}\x1b[27m` +
      this.#value.slice(atEnd ? at : at + 1);
    return truncate(line, width);
  }
}
