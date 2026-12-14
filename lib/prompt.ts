import { type DiffFile, type DiffLine, diffLineNumber } from "./diff";

type CommentedLine = DiffLine & { readonly comment: string };

/** `+content`/`-content`/`content` snapshot plus the ` (removed)` suffix for del lines. */
function linePointParts(line: DiffLine): { snapshot: string; removed: string } {
  let prefix = "";
  if (line.kind === "add") {
    prefix = "+";
  } else if (line.kind === "del") {
    prefix = "-";
  }
  return {
    snapshot: prefix + line.content,
    removed: line.kind === "del" ? " (removed)" : "",
  };
}

/**
 * Build the omp prompt from commented diff lines, grouped by file in diff order.
 * Returns "" when no comments exist.
 */
export function buildAnnotationsPrompt(files: readonly DiffFile[]): string {
  const sections: string[] = [];
  for (const file of files) {
    if (file.kind !== "text") {
      continue;
    }
    const commented: CommentedLine[] = [];
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        const comment = line.comment?.trim();
        if (comment !== undefined && comment !== "") {
          commented.push({ ...line, comment });
        }
      }
    }
    if (commented.length === 0) {
      continue;
    }
    const points = commented.map((line) => {
      const { snapshot, removed } = linePointParts(line);
      return `- Line ${diffLineNumber(line)}${removed}: ${snapshot}\n  Comment: ${line.comment}`;
    });
    sections.push(`${file.path}:\n${points.join("\n")}`);
  }
  if (sections.length === 0) {
    return "";
  }
  return `Address each of the points below:\n\n${sections.join("\n\n")}\n`;
}

const MAX_SOURCE_CHARS = 80_000;

/**
 * Line-numbered view of `content` centered on `focusLine`, never longer than
 * `cap` characters (markers excepted). The focus line is always included.
 */
export function numberedSource(
  content: string,
  focusLine: number,
  cap: number,
): string {
  const lines = content.split("\n");
  const width = String(lines.length).length;
  const numbered = lines.map(
    (text, i) => `${String(i + 1).padStart(width)} | ${text}`,
  );
  const focus = Math.min(Math.max(focusLine, 1), lines.length);

  if (numbered.join("\n").length <= cap) {
    return numbered.join("\n");
  }

  let k = 0;
  while (k + 1 <= focus - 1 || k + 1 <= lines.length - focus) {
    const first = Math.max(1, focus - (k + 1));
    const last = Math.min(lines.length, focus + (k + 1));
    if (numbered.slice(first - 1, last).join("\n").length > cap) {
      break;
    }
    k++;
  }

  const firstIncluded = Math.max(1, focus - k);
  const lastIncluded = Math.min(lines.length, focus + k);
  const window = numbered.slice(firstIncluded - 1, lastIncluded).join("\n");
  const parts: string[] = [];

  if (firstIncluded > 1) {
    parts.push(`… ${firstIncluded - 1} lines above omitted …`);
  }

  parts.push(window);
  if (lastIncluded < lines.length) {
    parts.push(`… ${lines.length - lastIncluded} lines below omitted …`);
  }

  return parts.join("\n");
}

/** Builds prompt for asking session model question about diff line */
export function buildQuestionPrompt(
  path: string,
  line: DiffLine,
  question: string,
  source: string,
): string {
  const { snapshot, removed } = linePointParts(line);
  return `Answer this question about the tagged line of code in a few short bullet points.\n\n${path}:\n- Line ${diffLineNumber(line)}${removed}: ${snapshot}\n  Question: ${question}\n\n${path} (current content, line numbers prepended):\n${numberedSource(source, diffLineNumber(line), MAX_SOURCE_CHARS)}\n`;
}
