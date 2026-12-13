import type {
  ExtensionTheme,
  ExtensionUiHost,
} from "@oh-my-pi/pi-coding-agent";

import type { DiffFile, DiffHunk, DiffLine } from "./diff";

type ContextLine = Extract<DiffLine, { kind: "context" }>;
type AddLine = Extract<DiffLine, { kind: "add" }>;
type DelLine = Extract<DiffLine, { kind: "del" }>;

export function ctx(
  content: string,
  oldLine: number,
  newLine: number,
): ContextLine {
  return { kind: "context", content, oldLine, newLine };
}

export function add(content: string, newLine: number): AddLine {
  return { kind: "add", content, newLine };
}

export function del(content: string, oldLine: number): DelLine {
  return { kind: "del", content, oldLine };
}

export function textFile(
  path: string,
  hunks: DiffHunk[],
): Extract<DiffFile, { kind: "text" }> {
  return { kind: "text", path, status: "modified", hunks };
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
