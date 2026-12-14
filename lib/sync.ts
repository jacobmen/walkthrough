import { diffLineRunsWithin } from "@oh-my-pi/pi-natives";

import type { DiffFile, DiffLine, LineQa } from "./diff";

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
  readonly from: DiffLine;
  readonly to: DiffLine;
}

export interface ReconcileOutcome {
  readonly reconciledFile: DiffFile;
  readonly moves: readonly LineMove[];
  readonly dropped: readonly DiffLine[];
}

/** Moves each annotation to its matching line in the fresh diff. */
export function reconcileFile(
  annotated: readonly DiffLine[],
  oldToNew: readonly (number | null)[],
  fresh: DiffFile,
): ReconcileOutcome {
  const moves: LineMove[] = [];
  const dropped: DiffLine[] = [];
  if (fresh.kind !== "text") {
    return { reconciledFile: fresh, moves, dropped: [...annotated] };
  }
  const byNewLine = new Map<number, DiffLine>();
  const byOldLine = new Map<number, DiffLine>();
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
  const claimed = new Set<DiffLine>();
  const patches = new Map<DiffLine, { comment?: string; qa?: LineQa }>();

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
    const patch = patches.get(target) ?? {};
    if (line.comment !== undefined) {
      patch.comment = line.comment;
    }
    if (line.qa !== undefined) {
      patch.qa = line.qa;
    }
    patches.set(target, patch);
    moves.push({ from: line, to: target });
  }

  if (patches.size === 0) {
    return { reconciledFile: fresh, moves, dropped };
  }

  const replacements = new Map<DiffLine, DiffLine>();
  const hunks = fresh.hunks.map((hunk) => {
    const lines: DiffLine[] = [];
    let hunkChanged = false;
    for (const line of hunk.lines) {
      const patch = patches.get(line);
      if (patch === undefined) {
        lines.push(line);
        continue;
      }
      hunkChanged = true;
      const next = { ...line, ...patch };
      replacements.set(line, next);
      lines.push(next);
    }
    return hunkChanged ? { ...hunk, lines } : hunk;
  });
  const reconciledFile: DiffFile = { ...fresh, hunks };
  return {
    reconciledFile,
    moves: moves.map((move) => ({
      from: move.from,
      to: replacements.get(move.to) ?? move.to,
    })),
    dropped,
  };
}
