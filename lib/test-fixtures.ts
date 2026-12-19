import type {
  ExtensionTheme,
  ExtensionUiHost,
} from "@oh-my-pi/pi-coding-agent";

import type { DiffFile, DiffHunk, DiffLine, LineQa } from "./diff";

type ContextLine = Extract<DiffLine, { kind: "context" }>;
type AddLine = Extract<DiffLine, { kind: "add" }>;
type DelLine = Extract<DiffLine, { kind: "del" }>;

export interface LineExtras {
  readonly comment?: string;
  readonly qa?: LineQa;
}

export function ctx(
  content: string,
  oldLine: number,
  newLine: number,
  extra?: LineExtras,
): ContextLine {
  return { kind: "context", content, oldLine, newLine, ...extra };
}

export function add(
  content: string,
  newLine: number,
  extra?: LineExtras,
): AddLine {
  return { kind: "add", content, newLine, ...extra };
}

export function del(
  content: string,
  oldLine: number,
  extra?: LineExtras,
): DelLine {
  return { kind: "del", content, oldLine, ...extra };
}

export function textFile(
  path: string,
  hunks: readonly DiffHunk[],
  worktreeText: string | null = null,
): Extract<DiffFile, { kind: "text" }> {
  return { kind: "text", path, status: "modified", worktreeText, hunks };
}

export function binaryFile(
  path: string,
): Extract<DiffFile, { kind: "binary" }> {
  return { kind: "binary", path, status: "modified" };
}

/** Identity fake: every style call returns its input, so rendered text is plain. */
export function identityTheme(): ExtensionTheme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    bg: (_color: string, text: string) => text,
    style: (_tokens: string | undefined, text: string) => text,
  } as unknown as ExtensionTheme;
}

/** Headless UI fake: counts requestRender calls, exposes a fixed row count. */
export function fakeUi(rows: number): {
  ui: ExtensionUiHost;
  renderCount: () => number;
} {
  let renders = 0;
  const ui = {
    requestRender: () => {
      renders++;
    },
    size: () => ({ columns: 80, rows }),
    suspend: async (run: () => Promise<unknown>) => {
      const result = await run();
      return result;
    },
  } as unknown as ExtensionUiHost;
  return { ui, renderCount: () => renders };
}
