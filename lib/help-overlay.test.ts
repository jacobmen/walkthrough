import { describe, expect, test } from "bun:test";

import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import { type HelpEntry, HelpOverlay } from "./help-overlay";
import { identityTheme } from "./test-fixtures";

function overlay(entries: readonly HelpEntry[]): HelpOverlay {
  return new HelpOverlay(identityTheme(), entries, () => {});
}

describe("HelpOverlay", () => {
  test("every row is exactly the window width", () => {
    const box = overlay([
      { label: "j / ↓", description: "move cursor down" },
      { label: "q / esc", description: "quit (asks when comments exist)" },
    ]);

    for (const row of box.render(200)) {
      expect(visibleWidth(row)).toBe(box.width);
    }
  });

  test("rows are cut to the requested width", () => {
    const box = overlay([{ label: "a", description: "annotate the line" }]);

    for (const row of box.render(10)) {
      expect(visibleWidth(row)).toBeLessThanOrEqual(10);
    }
  });

  test("q, ctrl+c, escape, and ? run onClose", () => {
    let closes = 0;
    const box = new HelpOverlay(identityTheme(), [], () => {
      closes++;
    });

    for (const id of ["q", "ctrl+c", "escape", "?"]) {
      box.handleKey({ id, kind: "press", raw: id });
    }

    expect(closes).toBe(4);
  });
});
