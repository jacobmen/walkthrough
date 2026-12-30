import type {
  AskingQa,
  Comment,
  DiffFile,
  DiffHunk,
  DiffLine,
  LineQa,
} from "./diff";

export type Row =
  | { readonly kind: "placeholder" }
  | { readonly kind: "hunkHeader"; readonly header: string }
  | { readonly kind: "diffLine"; readonly line: DiffLine }
  | { readonly kind: "annotation"; readonly text: string }
  | { readonly kind: "qa"; readonly qa: LineQa };

/** Cursor-navigable row: its position in `rows` plus the diffLine row itself. */
export interface CursorRow {
  readonly rowIndex: number;
  readonly row: Extract<Row, { kind: "diffLine" }>;
}

export interface LineCounts {
  readonly added: number;
  readonly modified: number;
  readonly deleted: number;
}

export function lineCounts(file: DiffFile): LineCounts {
  if (file.kind === "binary") {
    return { added: 0, modified: 0, deleted: 0 };
  }

  const counts = { added: 0, modified: 0, deleted: 0 };
  for (const hunk of file.hunks) {
    let adds = 0;
    let dels = 0;

    for (const line of hunk.lines) {
      if (line.kind === "add") {
        adds++;
      } else if (line.kind === "del") {
        dels++;
      }
    }

    const delta = Math.min(adds, dels);
    counts.modified += delta;
    counts.added += adds - delta;
    counts.deleted += dels - delta;
  }

  return counts;
}

export function buildRows(file: DiffFile): {
  rows: readonly Row[];
  cursorRows: readonly CursorRow[];
  counts: LineCounts;
} {
  const rows: Row[] = [];
  if (file.kind === "binary") {
    rows.push({ kind: "placeholder" });
    if (file.comment !== undefined) {
      rows.push({ kind: "annotation", text: file.comment.text });
    }
  } else {
    if (file.comment !== undefined) {
      rows.push({ kind: "annotation", text: file.comment.text });
    }
    for (const hunk of file.hunks) {
      rows.push({ kind: "hunkHeader", header: hunk.header });
      for (const line of hunk.lines) {
        rows.push({ kind: "diffLine", line });
        if (line.comment !== undefined) {
          rows.push({ kind: "annotation", text: line.comment.text });
        }
        if (line.qa !== undefined) {
          rows.push({ kind: "qa", qa: line.qa });
        }
      }
    }
  }

  const cursorRows: CursorRow[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    if (row.kind === "diffLine") {
      cursorRows.push({ rowIndex, row });
    }
  }

  return { rows, cursorRows, counts: lineCounts(file) };
}

export function moveCursor(
  cursor: number,
  delta: number,
  cursorRowCount: number,
): number {
  if (cursorRowCount === 0) {
    return cursor;
  }
  return Math.min(Math.max(cursor + delta, 0), cursorRowCount - 1);
}

export function gutterWidths(rows: readonly Row[]): {
  maxOld: number;
  maxNew: number;
} {
  let maxOld = 0;
  let maxNew = 0;
  for (const row of rows) {
    if (row.kind !== "diffLine") {
      continue;
    }
    const { line } = row;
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
    if (file.comment !== undefined) {
      count++;
    }
    if (file.kind !== "text") {
      continue;
    }
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.comment !== undefined) {
          count++;
        }
      }
    }
  }
  return count;
}

function replaceWhere<T>(
  items: readonly T[],
  matches: (item: T) => boolean,
  update: (item: T) => T,
): readonly T[] {
  let firstChanged = items.length;
  for (const [index, item] of items.entries()) {
    if (matches(item)) {
      firstChanged = index;
      break;
    }
  }
  if (firstChanged === items.length) {
    return items;
  }
  const out = [...items];
  for (const [index, item] of items.entries()) {
    if (index >= firstChanged && matches(item)) {
      out[index] = update(item);
    }
  }
  return out;
}

function updateLines(
  files: readonly DiffFile[],
  matches: (line: DiffLine) => boolean,
  update: (line: DiffLine) => DiffLine,
): readonly DiffFile[] {
  const nextFiles = files.map((file): DiffFile => {
    if (file.kind !== "text") {
      return file;
    }
    const nextHunks = file.hunks.map((hunk): DiffHunk => {
      const nextLines = replaceWhere(hunk.lines, matches, update);
      return nextLines === hunk.lines ? hunk : { ...hunk, lines: nextLines };
    });
    const unchanged = nextHunks.every(
      (hunk, index) => hunk === file.hunks[index],
    );
    return unchanged ? file : { ...file, hunks: nextHunks };
  });
  const allUnchanged = nextFiles.every((file, index) => file === files[index]);
  return allUnchanged ? files : nextFiles;
}

export function setComment(
  files: readonly DiffFile[],
  line: DiffLine,
  comment: Comment | undefined,
): readonly DiffFile[] {
  return updateLines(
    files,
    (candidate) => candidate === line,
    (target) => {
      if (comment === undefined) {
        const { comment: _comment, ...rest } = target;
        return rest;
      }
      return { ...target, comment };
    },
  );
}

export function setLineQa(
  files: readonly DiffFile[],
  line: DiffLine,
  qa: LineQa | undefined,
): readonly DiffFile[] {
  return updateLines(
    files,
    (candidate) => candidate === line,
    (target) => {
      if (qa === undefined) {
        const { qa: _qa, ...rest } = target;
        return rest;
      }
      return { ...target, qa };
    },
  );
}

/** Replaces `previous` (matched by object identity) with `next` wherever it is the line's qa. */
export function retargetQa(
  files: readonly DiffFile[],
  previous: LineQa,
  next: LineQa,
): readonly DiffFile[] {
  return updateLines(
    files,
    (line) => line.qa === previous,
    (line) => ({ ...line, qa: next }),
  );
}

export function setFileComment(
  files: readonly DiffFile[],
  file: DiffFile,
  comment: Comment | undefined,
): readonly DiffFile[] {
  return replaceWhere(
    files,
    (candidate) => candidate === file,
    (target) => {
      if (comment === undefined) {
        const { comment: _comment, ...rest } = target;
        return rest;
      }
      return { ...target, comment };
    },
  );
}

export function stripComments(files: readonly DiffFile[]): readonly DiffFile[] {
  const fileStripped = replaceWhere(
    files,
    (file) => file.comment !== undefined,
    (file) => {
      const { comment: _comment, ...rest } = file;
      return rest;
    },
  );

  return updateLines(
    fileStripped,
    (line) => line.comment !== undefined,
    (line) => {
      const { comment: _comment, ...rest } = line;
      return rest;
    },
  );
}

export function stripAnswers(files: readonly DiffFile[]): readonly DiffFile[] {
  return updateLines(
    files,
    (line) => line.qa !== undefined,
    (line) => {
      const { qa: _qa, ...rest } = line;
      return rest;
    },
  );
}

/** Hunk-ordered lines carrying an annotation or an answer (text files only). */
export function annotatedLines(file: DiffFile): readonly DiffLine[] {
  if (file.kind !== "text") {
    return [];
  }
  const out: DiffLine[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.comment !== undefined || line.qa !== undefined) {
        out.push(line);
      }
    }
  }
  return out;
}

export function askingStates(lines: readonly DiffLine[]): readonly AskingQa[] {
  const out: AskingQa[] = [];
  for (const line of lines) {
    if (line.qa?.status === "asking") {
      out.push(line.qa);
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
  if (cursorRows.length === 0) {
    return 0;
  }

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
