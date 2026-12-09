import { type DiffFile, type DiffLine, diffLineNumber } from "./diff";

type CommentedLine = DiffLine & { comment: string };

/** `+content`/`-content`/`content` snapshot plus the ` (removed)` suffix for del lines. */
function linePointParts(line: DiffLine): { snapshot: string; removed: string } {
  const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : "";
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
    if (file.kind !== "text") continue;
    const commented: CommentedLine[] = [];
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        const comment = line.comment?.trim();
        if (comment) {
          commented.push({ ...line, comment });
        }
      }
    }
    if (commented.length === 0) continue;
    const points = commented.map((line) => {
      const { snapshot, removed } = linePointParts(line);
      return `- Line ${diffLineNumber(line)}${removed}: ${snapshot}\n  Comment: ${line.comment}`;
    });
    sections.push(`${file.path}:\n${points.join("\n")}`);
  }
  if (sections.length === 0) return "";
  return `Address each of the points below:\n\n${sections.join("\n\n")}\n`;
}

/** Builds prompt for asking session model question about diff line */
export function buildQuestionPrompt(
  path: string,
  line: DiffLine,
  question: string,
): string {
  const { snapshot, removed } = linePointParts(line);
  return `Answer this question about the tagged line of code in a few short bullet points.\n\n${path}:\n- Line ${diffLineNumber(line)}${removed}: ${snapshot}\n  Question: ${question}\n`;
}
