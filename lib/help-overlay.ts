import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { padTo, sliceColumns, visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import { command, KeyTrie } from "./keymap";

export interface HelpEntry {
  readonly label: string;
  readonly description: string;
}

export interface HelpSection {
  readonly title: string;
  readonly entries: readonly HelpEntry[];
}

/** Small bordered window listing every keybinding, one per line. */
export class HelpOverlay {
  readonly width: number;
  readonly #keys: KeyTrie;
  readonly #rows: string[];

  constructor(
    theme: ExtensionTheme,
    sections: readonly HelpSection[],
    onClose: () => void,
  ) {
    let maxLabelWidth = 0;
    for (const section of sections) {
      for (const entry of section.entries) {
        maxLabelWidth = Math.max(maxLabelWidth, visibleWidth(entry.label));
      }
    }

    const rows: string[] = [];
    for (const section of sections) {
      if (section.entries.length === 0) {
        continue;
      }

      if (rows.length > 0) {
        rows.push("");
      }

      rows.push(theme.bold(section.title));
      for (const entry of section.entries) {
        const label = theme.fg("accent", entry.label.padEnd(maxLabelWidth));
        rows.push(`${label}  ${entry.description}`);
      }
    }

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
