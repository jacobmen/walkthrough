import { diffLineRunsWithin } from "@oh-my-pi/pi-natives";

import type { Comment, DiffFile, DiffLine, LineQa } from "./diff";
import { annotatedLines } from "./review-model";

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

declare const lineMapBrand: unique symbol;
/**
 * Old-worktree-line index → fresh-worktree-line number (null = no match).
 * Minted only by `computeLineMap` — the brand key is module-private, so no
 * other module can construct or forge one, and it can never be confused
 * with a plain array.
 */
export type LineMap = readonly (number | null)[] & {
  readonly [lineMapBrand]: true;
};

function computeLineMap(old: DiffFile, fresh: DiffFile): LineMap {
  return mapLines(
    old.kind === "text" ? (old.worktreeText ?? "") : "",
    fresh.kind === "text" ? (fresh.worktreeText ?? "") : "",
  ) as unknown as LineMap;
}

export interface ReconcileOutcome {
  readonly file: DiffFile;
  readonly lineMap: LineMap;
  readonly dropped: readonly DiffLine[];
}

/** Moves each annotation to its matching line in the fresh diff. */
export function reconcileFile(
  old: DiffFile,
  fresh: DiffFile,
): ReconcileOutcome {
  const annotated = annotatedLines(old);
  const lineMap = computeLineMap(old, fresh);
  const dropped: DiffLine[] = [];

  if (fresh.kind !== "text") {
    return {
      file:
        old.comment === undefined ? fresh : { ...fresh, comment: old.comment },
      lineMap,
      dropped: [...annotated],
    };
  }

  const carried: Extract<DiffFile, { kind: "text" }> =
    old.comment === undefined ? fresh : { ...fresh, comment: old.comment };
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
  const patches = new Map<DiffLine, { comment?: Comment; qa?: LineQa }>();

  function matchingFreshLine(line: DiffLine): DiffLine | undefined {
    if (line.kind === "del") {
      const candidate = byOldLine.get(line.oldLine);
      return candidate?.content === line.content ? candidate : undefined;
    }
    const mapped = lineMap[line.newLine - 1];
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
  }

  if (patches.size === 0) {
    return { file: carried, lineMap, dropped };
  }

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
      lines.push({ ...line, ...patch });
    }
    return hunkChanged ? { ...hunk, lines } : hunk;
  });
  return { file: { ...carried, hunks }, lineMap, dropped };
}

export interface RemovedFile {
  readonly path: string;
  readonly annotated: readonly DiffLine[];
}

export interface DroppedLine {
  readonly path: string;
  readonly line: DiffLine;
}

export interface ReconcileAllOutcome {
  readonly reconciled: readonly ReconcileOutcome[];
  readonly added: readonly DiffFile[];
  readonly removed: readonly RemovedFile[];
  readonly dropped: readonly DroppedLine[];
}

export function reconcileAll(
  current: readonly DiffFile[],
  fresh: readonly DiffFile[],
): ReconcileAllOutcome {
  const reconciled: ReconcileOutcome[] = [];
  const removed: RemovedFile[] = [];
  const dropped: DroppedLine[] = [];
  const currentPaths = new Set(current.map((file) => file.path));
  const freshByPath = new Map(fresh.map((file) => [file.path, file]));
  for (const file of current) {
    const freshFile = freshByPath.get(file.path);
    if (freshFile === undefined) {
      removed.push({ path: file.path, annotated: annotatedLines(file) });
      continue;
    }
    const outcome = reconcileFile(file, freshFile);
    reconciled.push(outcome);
    for (const line of outcome.dropped) {
      dropped.push({ path: file.path, line });
    }
  }
  const added = fresh.filter((file) => !currentPaths.has(file.path));
  return { reconciled, added, removed, dropped };
}
