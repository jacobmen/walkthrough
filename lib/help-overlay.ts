import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { padTo, sliceColumns, visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import { command, KeyTrie } from "./keymap";

export interface HelpEntry {
  readonly label: string;
  readonly description: string;
}

/** Small bordered window listing every keybinding, one per line. */
export class HelpOverlay {
  readonly width: number;
  readonly #keys: KeyTrie;
  readonly #rows: string[];

  constructor(
    theme: ExtensionTheme,
    entries: readonly HelpEntry[],
    onClose: () => void,
  ) {
    const maxLabelWidth = Math.max(
      0,
      ...entries.map((entry) => visibleWidth(entry.label)),
    );
    const rows = entries.map((entry) => {
      const label = theme.fg("accent", entry.label.padEnd(maxLabelWidth));
      return `${label}  ${entry.description}`;
    });
    const innerWidth = Math.max(0, ...rows.map((row) => visibleWidth(row)));
    this.width = innerWidth + 4;

    this.#keys = new KeyTrie({
      q: command(onClose),
      "ctrl+c": command(onClose),
      escape: command(onClose),
      "?": command(onClose),
    });

    const border = "─".repeat(innerWidth + 2);
    this.#rows = [
      theme.fg("dim", `╭${border}╮`),
      ...rows.map(
        (row) =>
          `${theme.fg("dim", "│")}${theme.bg("customMessageBg", ` ${padTo(row, innerWidth)} `)}${theme.fg("dim", "│")}`,
      ),
      theme.fg("dim", `╰${border}╯`),
    ];
  }

  render(width: number): readonly string[] {
    if (width >= this.width) {
      return this.#rows;
    }
    return this.#rows.map((row) => sliceColumns(row, 0, width));
  }

  handleKey(key: KeyEvent): void {
    this.#keys.handleKey(key);
  }
}
