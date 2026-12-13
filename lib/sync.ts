import { diffLineRunsWithin } from "@oh-my-pi/pi-natives";

import type { DiffFile, DiffLine } from "./diff";

const MAX_EDIT_LINES = 1000;

/** Old worktree line → new worktree line, or null when deleted. */
export function mapLines(oldText: string, newText: string): (number | null)[] {
  const runs = diffLineRunsWithin(oldText, newText, MAX_EDIT_LINES);
  const oldCount = oldText.split("\n").length;
  if (runs === null) {
    return Array.from({ length: oldCount }, () => null);
  }
  const map: (number | null)[] = [];
  let newPos = 1;
  for (const run of runs) {
    if (run.added) {
      newPos += run.count;
    } else if (run.removed) {
      for (let i = 0; i < run.count; i++) {
        map.push(null);
      }
    } else {
      for (let i = 0; i < run.count; i++) {
        map.push(newPos + i);
      }
      newPos += run.count;
    }
  }
  while (map.length < oldCount) {
    map.push(null);
  }
  return map;
}

export interface LineMove {
  from: DiffLine;
  to: DiffLine;
}

export interface ReconcileOutcome {
  moves: LineMove[];
  dropped: DiffLine[];
}

/** Moves each annotation to its matching line in the fresh diff. */
export function reconcileFile(
  annotated: readonly DiffLine[],
  oldToNew: readonly (number | null)[],
  fresh: DiffFile,
): ReconcileOutcome {
  const moves: LineMove[] = [];
  const dropped: DiffLine[] = [];
  const byNewLine = new Map<number, DiffLine>();
  const byOldLine = new Map<number, DiffLine>();
  if (fresh.kind === "text") {
    for (const hunk of fresh.hunks) {
      for (const line of hunk.lines) {
        if (line.kind !== "del") {
          byNewLine.set(line.newLine, line);
        }
        if (line.kind !== "add") {
          byOldLine.set(line.oldLine, line);
        }
      }
    }
  }
  const claimed = new Set<DiffLine>();

  function matchingFreshLine(line: DiffLine): DiffLine | undefined {
    if (line.kind === "del") {
      const candidate = byOldLine.get(line.oldLine);
      return candidate?.content === line.content ? candidate : undefined;
    }
    const mapped = oldToNew[line.newLine - 1];
    const candidate =
      typeof mapped === "number" ? byNewLine.get(mapped) : undefined;
    return candidate?.content === line.content ? candidate : undefined;
  }

  for (const line of annotated) {
    const target = matchingFreshLine(line);
    if (target === undefined || claimed.has(target)) {
      dropped.push(line);
      continue;
    }
    claimed.add(target);
    if (line.comment !== undefined) {
      target.comment = line.comment;
    }
    if (line.qa !== undefined) {
      target.qa = line.qa;
    }
    moves.push({ from: line, to: target });
  }
  return { moves, dropped };
}
