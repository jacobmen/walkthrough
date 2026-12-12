import { displayLines } from "@oh-my-pi/pi-tui/text/sanitize";

import type { DiffFile, DiffLine, LineQa } from "./diff";

/** The text a qa row renders: the answer, or the error for failed asks. */
export function qaContent(qa: LineQa): string {
  return qa.status === "failed" ? `error: ${qa.error}` : qa.text;
}

export type Row =
  | { kind: "placeholder" }
  | { kind: "hunkHeader"; header: string }
  | { kind: "diffLine"; line: DiffLine }
  | { kind: "annotation"; text: string }
  | { kind: "qa"; qa: LineQa; part: number };

/** Cursor-navigable row: its position in `rows` plus the diffLine row itself. */
export type CursorRow = {
  rowIndex: number;
  row: Extract<Row, { kind: "diffLine" }>;
};

export function buildRows(file: DiffFile): {
  rows: Row[];
  cursorRows: CursorRow[];
} {
  const rows: Row[] = [];
  if (file.kind === "binary") {
    rows.push({ kind: "placeholder" });
  } else {
    for (const hunk of file.hunks) {
      rows.push({ kind: "hunkHeader", header: hunk.header });
      for (const line of hunk.lines) {
        rows.push({ kind: "diffLine", line });
        if (line.comment !== undefined) {
          rows.push({ kind: "annotation", text: line.comment });
        }
        if (line.qa !== undefined) {
          for (const [part] of displayLines(qaContent(line.qa)).entries()) {
            rows.push({ kind: "qa", qa: line.qa, part });
          }
        }
      }
    }
  }

  const cursorRows: CursorRow[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    if (row.kind === "diffLine") cursorRows.push({ rowIndex, row });
  }
  return { rows, cursorRows };
}

export function moveCursor(
  cursor: number,
  delta: number,
  cursorRowCount: number,
): number {
  if (cursorRowCount === 0) return cursor;
  return Math.min(Math.max(cursor + delta, 0), cursorRowCount - 1);
}

export function gutterWidths(rows: readonly Row[]): {
  maxOld: number;
  maxNew: number;
} {
  let maxOld = 0;
  let maxNew = 0;
  for (const row of rows) {
    if (row.kind !== "diffLine") continue;
    const line = row.line;
    if (line.kind === "context") {
      maxOld = Math.max(maxOld, String(line.oldLine).length);
      maxNew = Math.max(maxNew, String(line.newLine).length);
    } else if (line.kind === "add") {
      maxNew = Math.max(maxNew, String(line.newLine).length);
    } else {
      maxOld = Math.max(maxOld, String(line.oldLine).length);
    }
  }
  return { maxOld, maxNew };
}

export function countComments(files: readonly DiffFile[]): number {
  let count = 0;
  for (const file of files) {
    if (file.kind !== "text") continue;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.comment !== undefined) count++;
      }
    }
  }
  return count;
}

export function applyComment(line: DiffLine, raw: string): void {
  const trimmed = raw.trim();
  if (trimmed) {
    line.comment = trimmed;
  } else {
    delete line.comment;
  }
}

export function clearComments(files: readonly DiffFile[]): void {
  for (const file of files) {
    if (file.kind !== "text") continue;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) delete line.comment;
    }
  }
}

export function clearAnswers(files: readonly DiffFile[]): void {
  for (const file of files) {
    if (file.kind !== "text") continue;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) delete line.qa;
    }
  }
}

/** Hunk-ordered lines carrying an annotation or an answer (text files only). */
export function annotatedLines(file: DiffFile): DiffLine[] {
  if (file.kind !== "text") return [];
  const out: DiffLine[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.comment !== undefined || line.qa !== undefined) out.push(line);
    }
  }
  return out;
}

/** Returns index of previous cursor line at its new position after an edit */
export function restoredCursor(
  cursorRows: readonly CursorRow[],
  cursorLine: DiffLine | undefined,
  oldToNew: readonly (number | null)[],
  previousCursor: number,
): number {
  if (cursorRows.length === 0) return 0;

  let target = -1;
  if (cursorLine !== undefined) {
    if (cursorLine.kind === "del") {
      target = cursorRows.findIndex(
        (r) =>
          r.row.line.kind === "del" &&
          r.row.line.oldLine === cursorLine.oldLine &&
          r.row.line.content === cursorLine.content,
      );
    } else {
      const mapped = oldToNew[cursorLine.newLine - 1];

      if (typeof mapped === "number") {
        target = cursorRows.findIndex(
          (r) => r.row.line.kind !== "del" && r.row.line.newLine === mapped,
        );
      }
    }
  }

  if (target < 0) {
    return Math.min(Math.max(previousCursor, 0), cursorRows.length - 1);
  }

  return target;
}

export function scrollIntoView(
  offset: number,
  cursorRowIndex: number,
  viewportRows: number,
): number {
  let next = offset;
  if (cursorRowIndex < next) {
    next = cursorRowIndex;
  } else if (cursorRowIndex >= next + viewportRows) {
    next = cursorRowIndex - viewportRows + 1;
  }
  return Math.max(0, next);
}
