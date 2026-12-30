import path from "node:path";

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export type FileStatus = "modified" | "new" | "deleted";

export type FileKind = "text" | "binary";

export type LineQa =
  | {
      readonly status: "asking";
      readonly question: string;
      readonly text: string;
    }
  | {
      readonly status: "answered";
      readonly question: string;
      readonly text: string;
    }
  | {
      readonly status: "failed";
      readonly question: string;
      readonly error: string;
    };

export type AskingQa = Extract<LineQa, { status: "asking" }>;

declare const commentBrand: unique symbol;

export interface Comment {
  readonly text: string;
  readonly [commentBrand]: true;
}

export function commentFromInput(raw: string): Comment | undefined {
  const text = raw.trim();
  return text === "" ? undefined : ({ text } as Comment);
}

export type DiffLine =
  | {
      readonly kind: "context";
      readonly content: string;
      readonly oldLine: number;
      readonly newLine: number;
      readonly comment?: Comment;
      readonly qa?: LineQa;
    }
  | {
      readonly kind: "add";
      readonly content: string;
      readonly newLine: number;
      readonly comment?: Comment;
      readonly qa?: LineQa;
    }
  | {
      readonly kind: "del";
      readonly content: string;
      readonly oldLine: number;
      readonly comment?: Comment;
      readonly qa?: LineQa;
    };

export function diffLineNumber(line: DiffLine): number {
  return line.kind === "del" ? line.oldLine : line.newLine;
}

export interface DiffHunk {
  // Raw "@@ -10,5 +10,6 @@" text
  readonly header: string;
  readonly lines: readonly DiffLine[];
}

export type DiffFile =
  | {
      readonly kind: "text";
      readonly path: string;
      readonly status: FileStatus;
      readonly hunks: readonly DiffHunk[];
      readonly comment?: Comment;
      readonly worktreeText: string | null;
    }
  | {
      readonly kind: "binary";
      readonly path: string;
      readonly status: FileStatus;
      readonly comment?: Comment;
    };

interface HunkState {
  header: string;
  oldLine: number;
  newLine: number;
  oldLeft: number;
  newLeft: number;
  lines: DiffLine[];
}

interface PendingFile {
  readonly oldPath: string;
  readonly newPath: string;
  readonly status: FileStatus;
  readonly kind: FileKind;
  readonly hunks: readonly DiffHunk[];
}

export type TreeLocation =
  | { readonly kind: "main"; readonly root: string }
  | { readonly kind: "worktree"; readonly worktreeRoot: string };

export function parseTreeLocation(
  cwd: string,
  output: string,
): TreeLocation | null {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 3);
  if (lines.length < 3) {
    return null;
  }

  const [toplevel, gitDir, commonDir] = lines.map((line) =>
    path.resolve(cwd, line),
  ) as [string, string, string];

  if (gitDir === commonDir) {
    return { kind: "main", root: toplevel };
  }
  return { kind: "worktree", worktreeRoot: toplevel };
}

export interface DiffCapture {
  readonly files: readonly DiffFile[];
  readonly worktreeName?: string;
}

/** Capture the unstaged working-tree diff (tracked changes plus untracked files), parsed. */
export async function captureDiff(
  exec: ExtensionAPI["exec"],
  cwd: string,
): Promise<DiffCapture> {
  const probe = await exec(
    "git",
    ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
    { cwd },
  );
  if (probe.code !== 0) {
    throw new Error(`Not a git repository: ${cwd}`);
  }

  const location = parseTreeLocation(cwd, probe.stdout);
  if (location === null) {
    throw new Error(`Not a git repository: ${cwd}`);
  }

  const treeRoot =
    location.kind === "worktree" ? location.worktreeRoot : location.root;
  const worktreeName =
    location.kind === "worktree"
      ? path.basename(location.worktreeRoot)
      : undefined;

  const diffResult = await exec(
    "git",
    [
      "-C",
      treeRoot,
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-color",
      "--no-ext-diff",
    ],
    { cwd },
  );
  const parsed = await stampWorktreeTexts(
    parseDiff(diffResult.stdout, treeRoot, cwd),
    async (file) => {
      const text = await Bun.file(path.resolve(cwd, file.path)).text();
      return text;
    },
  );
  const files: DiffFile[] = [...parsed];

  const untracked = await exec(
    "git",
    [
      "-C",
      treeRoot,
      "-c",
      "core.quotePath=false",
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ],
    { cwd },
  );
  if (untracked.code === 0) {
    for (const gitPath of untracked.stdout.split("\0")) {
      if (!gitPath) {
        continue;
      }
      // Deliberately sequential: the binary-skip short-circuits before
      // reading full file text.
      // eslint-disable-next-line no-await-in-loop
      const content = await readUntrackedText(path.resolve(treeRoot, gitPath));
      if (content === null) {
        continue;
      }

      const lines = content.split("\n");
      if (lines.length > 0 && lines.at(-1) === "") {
        lines.pop();
      }
      // Empty new file — nothing to review
      if (lines.length === 0) {
        continue;
      }
      const diffLines: DiffLine[] = lines.map((lineContent, i) => ({
        kind: "add",
        content: lineContent,
        newLine: i + 1,
      }));
      files.push({
        kind: "text",
        path: displayPath(gitPath, treeRoot, cwd),
        status: "new",
        worktreeText: content,
        hunks: [
          { header: `@@ -0,0 +1,${diffLines.length} @@`, lines: diffLines },
        ],
      });
    }
  }

  return worktreeName === undefined ? { files } : { files, worktreeName };
}

/**
 * Stamps every text file with its worktree text as of this capture; a failed
 * read (deleted or unreadable file) stamps null and binary files pass through.
 */
export async function stampWorktreeTexts(
  files: readonly DiffFile[],
  read: (file: Extract<DiffFile, { kind: "text" }>) => string | Promise<string>,
): Promise<readonly DiffFile[]> {
  const stamped = await Promise.all(
    files.map(async (file) => {
      if (file.kind !== "text") {
        return file;
      }
      let text: string | null = null;
      try {
        text = await read(file);
      } catch {
        // Deleted or unreadable file — keep the null stamp.
      }
      return { ...file, worktreeText: text };
    }),
  );
  return stamped;
}

/** Full text of a new file, or null when it is binary or unreadable. */
async function readUntrackedText(abs: string): Promise<string | null> {
  try {
    const file = Bun.file(abs);
    const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
    // Binary heuristic: NUL byte in the first 8 KiB (same as git).
    if (head.includes(0)) {
      return null;
    }
    return await file.text();
  } catch {
    // Unreadable — skip
    return null;
  }
}

function parseDiff(text: string, root: string, cwd: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: PendingFile | null = null;
  let hunk: HunkState | null = null;

  function finish() {
    if (!file) {
      return;
    }
    const gitPath =
      file.newPath && file.newPath !== "/dev/null"
        ? file.newPath
        : file.oldPath;
    if (gitPath && gitPath !== "/dev/null") {
      const display = displayPath(gitPath, root, cwd);
      if (file.kind === "binary") {
        files.push({ kind: "binary", path: display, status: file.status });
      } else if (file.hunks.length > 0) {
        files.push({
          kind: "text",
          path: display,
          status: file.status,
          worktreeText: "",
          hunks: file.hunks,
        });
      }
      // Else: mode-only or empty change — skip
    }
    file = null;
    hunk = null;
  }

  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      finish();
      // Binary files have no ---/+++ lines; the diff --git line is their only path source.
      const fallback = parseDiffGitPaths(raw);
      file = {
        oldPath: fallback?.oldPath ?? "",
        newPath: fallback?.newPath ?? "",
        status: "modified",
        kind: "text",
        hunks: [],
      };
      continue;
    }
    if (!file) {
      continue;
    }

    if (raw.startsWith("@@ ")) {
      const parsed = parseHunkHeader(raw);
      if (parsed) {
        const lines: DiffLine[] = [];
        hunk = {
          header: raw,
          oldLine: parsed.oldStart,
          newLine: parsed.newStart,
          oldLeft: parsed.oldCount,
          newLeft: parsed.newCount,
          lines,
        };
        file = {
          ...file,
          hunks: [...file.hunks, { header: raw, lines }],
        };
      } else {
        hunk = null;
      }
      continue;
    }

    // Hunk content: consume while the header's counts have lines left ("\ No newline" rides along).
    if (
      hunk &&
      (hunk.oldLeft > 0 || hunk.newLeft > 0 || raw.startsWith("\\"))
    ) {
      // "\ No newline at end of file"
      if (raw.startsWith("\\")) {
        continue;
      }
      const [marker] = raw;
      if (marker === "+") {
        hunk.lines.push({
          kind: "add",
          content: raw.slice(1),
          newLine: hunk.newLine,
        });
        hunk.newLine++;
        hunk.newLeft--;
      } else if (marker === "-") {
        hunk.lines.push({
          kind: "del",
          content: raw.slice(1),
          oldLine: hunk.oldLine,
        });
        hunk.oldLine++;
        hunk.oldLeft--;
      } else if (marker === " ") {
        hunk.lines.push({
          kind: "context",
          content: raw.slice(1),
          oldLine: hunk.oldLine,
          newLine: hunk.newLine,
        });
        hunk.oldLine++;
        hunk.newLine++;
        hunk.oldLeft--;
        hunk.newLeft--;
      } else if (raw !== "") {
        // Unexpected — leave hunk-consumption mode
        hunk = null;
      }
      continue;
    }

    // File metadata.
    file = applyFileMetadata(file, raw);
    // Index / old mode / new mode / similarity / dissimilarity — skip
  }
  finish();
  return files;
}

function applyFileMetadata(file: PendingFile, raw: string): PendingFile {
  if (raw.startsWith("new file mode")) {
    return { ...file, status: "new" };
  } else if (raw.startsWith("deleted file mode")) {
    return { ...file, status: "deleted" };
  } else if (raw.startsWith("rename from ")) {
    return {
      ...file,
      oldPath: unquoteGitPath(raw.slice("rename from ".length)),
    };
  } else if (raw.startsWith("rename to ")) {
    return {
      ...file,
      newPath: unquoteGitPath(raw.slice("rename to ".length)),
    };
  } else if (raw.startsWith("--- ")) {
    return { ...file, oldPath: parseDiffFilePath(raw, "--- ") };
  } else if (raw.startsWith("+++ ")) {
    return { ...file, newPath: parseDiffFilePath(raw, "+++ ") };
  } else if (
    raw.startsWith("Binary files ") ||
    raw.startsWith("GIT binary patch")
  ) {
    return { ...file, kind: "binary" };
  }
  return file;
}

/**
 * Extract `{ oldPath, newPath }` from `diff --git a/<old> b/<new>`.
 * Ambiguous with spaces in paths, so used only as a fallback when the
 * unambiguous ---/+++ lines are absent (binary files).
 */
function parseDiffGitPaths(
  raw: string,
): { oldPath: string; newPath: string } | null {
  const rest = raw.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const m =
      /^"(?<oldPath>(?:[^"\\]|\\.)*)"\s+"(?<newPath>(?:[^"\\]|\\.)*)"$/u.exec(
        rest,
      );
    if (m?.groups) {
      const { oldPath, newPath } = m.groups;
      return {
        oldPath: stripAbPrefix(unquoteGitPath(`"${oldPath}"`)),
        newPath: stripAbPrefix(unquoteGitPath(`"${newPath}"`)),
      };
    }
  }
  // Equal-path even split: rest === "a/" + P + " b/" + P.
  if (rest.startsWith("a/") && (rest.length - 5) % 2 === 0) {
    const lenP = (rest.length - 5) / 2;
    const p = rest.slice(2, 2 + lenP);
    if (rest === `a/${p} b/${p}`) {
      return { oldPath: p, newPath: p };
    }
  }
  const idx = rest.indexOf(" b/");
  if (idx > 2) {
    return { oldPath: rest.slice(2, idx), newPath: rest.slice(idx + 3) };
  }
  return null;
}

function stripAbPrefix(p: string): string {
  const two = p.slice(0, 2);
  return two === "a/" || two === "b/" ? p.slice(2) : p;
}

export function parseHunkHeader(raw: string): {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
} | null {
  const m =
    /^@@ -(?<oldStart>\d+)(?:,(?<oldCount>\d+))? \+(?<newStart>\d+)(?:,(?<newCount>\d+))? @@/u.exec(
      raw,
    );
  if (!m?.groups) {
    return null;
  }
  const { oldStart, oldCount, newStart, newCount } = m.groups;
  return {
    oldStart: Math.trunc(Number(oldStart)),
    oldCount: Math.trunc(Number(oldCount ?? 1)),
    newStart: Math.trunc(Number(newStart)),
    newCount: Math.trunc(Number(newCount ?? 1)),
  };
}

/** Parse a `--- a/<path>` / `+++ b/<path>` line into a repo-root-relative path. */
function parseDiffFilePath(raw: string, prefix: string): string {
  let rest = raw.slice(prefix.length).trim();
  if (rest.startsWith('"')) {
    rest = unquoteGitPath(rest);
  }
  const two = rest.slice(0, 2);
  if (two === "a/" || two === "b/") {
    rest = rest.slice(2);
  }
  return rest;
}

/** Undo git's C-style path quoting ("path\u00e9" etc.). Leaves unquoted input untouched. */
export function unquoteGitPath(s: string): string {
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) {
    return s;
  }
  const body = s.slice(1, -1);
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body.charAt(i);
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    const next = body.charAt(i);
    if (next === "") {
      break;
    }
    switch (next) {
      case "a": {
        out += "\x07";
        break;
      }
      case "b": {
        out += "\b";
        break;
      }
      case "f": {
        out += "\f";
        break;
      }
      case "n": {
        out += "\n";
        break;
      }
      case "r": {
        out += "\r";
        break;
      }
      case "t": {
        out += "\t";
        break;
      }
      case "v": {
        out += "\v";
        break;
      }
      default: {
        if (next >= "0" && next <= "7") {
          let oct = next;
          while (oct.length < 3) {
            const digit = body.charAt(i + 1);
            if (digit < "0" || digit > "7") {
              break;
            }
            oct += digit;
            i++;
          }
          out += String.fromCodePoint(Number.parseInt(oct, 8));
        } else {
          out += next;
        }
      }
    }
  }
  return out;
}

/** Repo-root-relative git path → cwd-relative display path. */
function displayPath(gitPath: string, root: string, cwd: string): string {
  const rel = path.relative(cwd, path.resolve(root, gitPath));
  return rel || gitPath;
}
