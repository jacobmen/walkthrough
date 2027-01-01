import { describe, expect, test } from "bun:test";

import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

import { type HelpEntry, HelpOverlay } from "./help-overlay";
import { identityTheme } from "./test-fixtures";

function overlay(entries: readonly HelpEntry[]): HelpOverlay {
  return new HelpOverlay(
    identityTheme(),
    [{ title: "Keys", entries }],
    () => {},
  );
}

const BOLD_ON = "\x1b[1m";
const BOLD_OFF = "\x1b[0m";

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

  test("sections render bold headings, blank separators, and global alignment", () => {
    const boldTheme = {
      ...identityTheme(),
      bold: (text: string) => `${BOLD_ON}${text}${BOLD_OFF}`,
    };
    const box = new HelpOverlay(
      boldTheme,
      [
        {
          title: "First",
          entries: [
            { label: "j / ↓", description: "move cursor down" },
            { label: "a", description: "annotate the cursor line" },
          ],
        },
        {
          title: "Second",
          entries: [
            {
              label: "q / esc",
              description: "quit (asks when comments exist)",
            },
          ],
        },
      ],
      () => {},
    );

    const raw = box.render(200).slice(1, -1);
    const inner = raw.map((row) =>
      row.replaceAll(BOLD_ON, "").replaceAll(BOLD_OFF, "").slice(2, -2),
    );

    expect(raw[0]).toContain(`${BOLD_ON}First${BOLD_OFF}`);
    expect(raw[4]).toContain(`${BOLD_ON}Second${BOLD_OFF}`);
    expect(inner).toHaveLength(6);
    expect(inner[0]?.trim()).toBe("First");
    expect(inner[1]?.trimStart().startsWith("j / ↓")).toBe(true);
    expect(inner[1]).toContain("move cursor down");
    expect(inner[2]?.trimStart().startsWith("a ")).toBe(true);
    expect(inner[2]).toContain("annotate the cursor line");
    expect(inner[3]?.trim()).toBe("");
    expect(inner[4]?.trim()).toBe("Second");
    expect(inner[5]?.trimStart().startsWith("q / esc")).toBe(true);
    expect(inner[5]).toContain("quit (asks when comments exist)");
    expect(inner.filter((row) => row.trim() === "")).toHaveLength(1);

    function descriptionColumn(row: string, description: string): number {
      const at = row.indexOf(description);

      expect(at).toBeGreaterThanOrEqual(0);

      return visibleWidth(row.slice(0, at));
    }

    expect(descriptionColumn(inner[1] ?? "", "move cursor down")).toBe(
      descriptionColumn(inner[5] ?? "", "quit (asks when comments exist)"),
    );
  });

  test("an empty section produces no heading or separator", () => {
    const box = new HelpOverlay(
      identityTheme(),
      [
        { title: "Empty", entries: [] },
        { title: "Keys", entries: [{ label: "a", description: "annotate" }] },
      ],
      () => {},
    );

    const inner = box
      .render(200)
      .slice(1, -1)
      .map((row) =>
        row.replaceAll(BOLD_ON, "").replaceAll(BOLD_OFF, "").slice(2, -2),
      );

    expect(inner.map((row) => row.trim())).toEqual(["Keys", "a  annotate"]);
  });
});
