import path from "node:path";

import type {
  ExtensionRows,
  ExtensionTheme,
  ExtensionUiHost,
  KeyId,
} from "@oh-my-pi/pi-coding-agent";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { displayLines, singleLine } from "@oh-my-pi/pi-tui/text/sanitize";
import {
  sliceColumns,
  truncate,
  visibleWidth,
  wrap,
  wrapChars,
} from "@oh-my-pi/pi-tui/text/width";

import { Asker, type AskModel } from "./asker";
import {
  type AskingQa,
  commentFromInput,
  type DiffFile,
  diffLineNumber,
} from "./diff";
import { type HelpEntry, HelpOverlay, type HelpSection } from "./help-overlay";
import {
  command,
  type KeyCommand,
  type Keymap,
  keymapOf,
  type KeyPrefix,
  KeyTrie,
  prefix,
} from "./keymap";
import { fillBackground } from "./paint";
import { QuitOverlay } from "./quit-overlay";
import { Resync, type ViewerEnv } from "./resync";
import {
  buildRows,
  countComments,
  type CursorRow,
  gutterWidths,
  type LineCounts,
  moveCursor,
  restoredCursor,
  retargetQa,
  type Row,
  setComment,
  setFileComment,
  setLineQa,
  stripComments,
} from "./review-model";
import type { ReconcileAllOutcome, ReconcileOutcome } from "./sync";
import { TextInputPopup } from "./text-input-popup";

const ANNOTATION_MARKER = "●";
const WRAP_MARKER = "↪";
const PLACEHOLDER_TEXT = "binary file — not displayed";

const STATUS_TONE = {
  info: "dim",
  warning: "muted",
  error: "error",
} as const;

export type NonEmpty<T> = readonly [T, ...(readonly T[])];

export function nonEmpty<T>(items: readonly T[]): items is NonEmpty<T> {
  return items.length > 0;
}

interface Entry {
  readonly file: DiffFile;
  readonly index: number;
  readonly rows: readonly Row[];
  readonly cursorRows: readonly CursorRow[];
  readonly counts: LineCounts;
  readonly cursor: number;
  readonly scrollOffset: number;
}

function rotate(entries: NonEmpty<Entry>, direction: 1 | -1): NonEmpty<Entry> {
  const off = direction === 1 ? 1 : entries.length - 1;
  const [head, ...tail] = [...entries.slice(off), ...entries.slice(0, off)];
  if (head === undefined) {
    throw new Error("unreachable: rotation of a non-empty ring");
  }
  return [head, ...tail];
}

const HELP_SECTIONS = [
  "Navigation",
  "Annotation",
  "Files",
  "Exit",
  "Help",
] as const;

type HelpSectionTitle = (typeof HELP_SECTIONS)[number];

type BindingSpec =
  | {
      readonly key: KeyId;
      readonly section: HelpSectionTitle;
      readonly label: string;
      readonly description: string;
      readonly run: () => void;
    }
  | {
      readonly key: KeyId;
      readonly section: HelpSectionTitle;
      readonly label: string;
      readonly description: string;
      readonly children: Keymap;
    };

/** One logical row plus the screen-line chunks it renders as. */
interface ViewRow {
  readonly row: Row;
  readonly lines: NonEmpty<string>;
}

type ChunkPosition = "lead" | "continuation";

function wrapChunk(
  text: string,
  width: number,
  mode: "word" | "chars",
): NonEmpty<string> {
  const wrapped = mode === "word" ? wrap(text, width) : wrapChars(text, width);
  if (wrapped.length === 0) {
    return [""];
  }
  const [first, ...rest] = wrapped;
  return [first!, ...rest];
}

function expandView(rows: readonly Row[], width: number): ViewRow[] {
  const { maxOld, maxNew } = gutterWidths(rows);
  const contentWidth = Math.max(1, width - (maxOld + maxNew + 4));
  const bareWidth = Math.max(1, width);

  const viewRows: ViewRow[] = [];
  for (const row of rows) {
    if (row.kind === "diffLine") {
      let marker = " ";
      if (row.line.kind === "add") {
        marker = "+";
      } else if (row.line.kind === "del") {
        marker = "-";
      }

      viewRows.push({
        row,
        lines: wrapChunk(
          `${marker}${singleLine(row.line.content)}`,
          contentWidth,
          "chars",
        ),
      });
    } else if (row.kind === "annotation") {
      viewRows.push({
        row,
        lines: wrapChunk(singleLine(row.text), contentWidth, "word"),
      });
    } else if (row.kind === "qa") {
      const { qa } = row;
      const chunks: string[] = [];
      const source =
        qa.status === "failed" ? displayLines(qa.error) : displayLines(qa.text);

      for (const [index, text] of source.entries()) {
        const labeled =
          qa.status === "failed" && index === 0 ? `error: ${text}` : text;
        chunks.push(...wrapChunk(labeled, contentWidth, "word"));
      }

      viewRows.push({
        row,
        lines: chunks.length > 0 ? [chunks[0]!, ...chunks.slice(1)] : [""],
      });
    } else if (row.kind === "hunkHeader") {
      viewRows.push({ row, lines: wrapChunk(row.header, bareWidth, "chars") });
    } else {
      viewRows.push({
        row,
        lines: wrapChunk(PLACEHOLDER_TEXT, bareWidth, "chars"),
      });
    }
  }
  return viewRows;
}

function startOf(viewRows: readonly ViewRow[], index: number): number {
  let start = 0;
  for (let i = 0; i < index; i++) {
    start += viewRows[i]!.lines.length;
  }
  return start;
}

function scrollIntoViewRows(
  offset: number,
  firstLine: number,
  lineCount: number,
  viewportRows: number,
): number {
  const last = firstLine + lineCount - 1;

  if (lineCount <= viewportRows) {
    if (firstLine < offset) {
      return firstLine;
    } else if (last >= offset + viewportRows) {
      return Math.max(0, Math.min(firstLine, last - viewportRows + 1));
    }
    return offset;
  } else if (firstLine < offset || firstLine >= offset + viewportRows) {
    return Math.max(0, firstLine);
  }

  return offset;
}

function helpEntries(bindings: readonly BindingSpec[]): HelpEntry[] {
  const entries: HelpEntry[] = [];
  for (const binding of bindings) {
    const last = entries.at(-1);
    if (last?.label === binding.label) {
      continue;
    }
    entries.push({ label: binding.label, description: binding.description });
  }
  return entries;
}

function helpSections(bindings: readonly BindingSpec[]): HelpSection[] {
  const sections: HelpSection[] = [];
  for (const title of HELP_SECTIONS) {
    const entries = helpEntries(
      bindings.filter((binding) => binding.section === title),
    );
    if (entries.length > 0) {
      sections.push({ title, entries });
    }
  }
  return sections;
}

function overlayRow(
  row: string,
  box: string,
  indent: number,
  width: number,
): string {
  const left = sliceColumns(row, 0, indent);
  const gap = " ".repeat(Math.max(0, indent - visibleWidth(left)));
  const overlaid =
    left + gap + box + sliceColumns(row, indent + visibleWidth(box), width);
  return overlaid + " ".repeat(Math.max(0, width - visibleWidth(overlaid)));
}

export class WalkthroughViewer implements ExtensionRows {
  readonly #ui: ExtensionUiHost;
  readonly #theme: ExtensionTheme;
  readonly #done: (result: readonly DiffFile[]) => void;
  #files: readonly DiffFile[];
  #entries: NonEmpty<Entry>;
  #popup: TextInputPopup | null = null;
  #lastViewportRows = 20;
  readonly #asker: Asker;
  readonly #env: ViewerEnv;
  readonly #resync: Resync;
  readonly #bindings: readonly BindingSpec[];
  readonly #keys: KeyTrie;
  readonly #quitOverlay: QuitOverlay;
  #help: HelpOverlay | null = null;
  #status: { message: string; type: "info" | "warning" | "error" } | null =
    null;

  constructor(
    files: NonEmpty<DiffFile>,
    ui: ExtensionUiHost,
    theme: ExtensionTheme,
    done: (result: readonly DiffFile[]) => void,
    ask: AskModel,
    env: ViewerEnv,
  ) {
    this.#ui = ui;
    this.#theme = theme;
    this.#done = done;
    this.#files = files;
    this.#env = {
      ...env,
      notify: (message, type) => {
        this.#setStatus(message, type);
      },
    };
    this.#asker = new Asker(
      ask,
      {
        onQaUpdate: (previous, next) => {
          this.#setFiles(retargetQa(this.#files, previous, next));
          this.#ui.requestRender();
        },
      },
      async (p) => {
        const content = await this.#env.readText(
          path.resolve(this.#env.cwd, p),
        );
        return content;
      },
    );
    this.#resync = new Resync(
      () => ({
        file: this.#current.file,
        index: this.#current.index,
        cursor: this.#current.cursor,
        cursorLine: this.#current.cursorRows[this.#current.cursor]?.row.line,
      }),
      () => this.#files,
      ui,
      (initials) => {
        this.#asker.abortAsks(initials);
      },
      this.#env,
      {
        apply: (outcome) => {
          this.#applyResync(outcome);
        },
      },
    );
    this.#quitOverlay = new QuitOverlay(theme, {
      onConfirm: () => {
        this.#setFiles(stripComments(this.#files));
        this.#finish();
      },
      onCancel: () => {
        this.#ui.requestRender();
      },
    });

    const [first, ...rest] = files;
    this.#entries = [
      {
        file: first,
        index: 0,
        cursor: 0,
        scrollOffset: 0,
        ...buildRows(first),
      },
      ...rest.map((file, index) => ({
        file,
        index: index + 1,
        cursor: 0,
        scrollOffset: 0,
        ...buildRows(file),
      })),
    ];

    this.#bindings = [
      {
        key: "j",
        section: "Navigation",
        label: "j / ↓",
        description: "move cursor down",
        run: () => {
          this.#moveCursor(1);
        },
      },
      {
        key: "down",
        section: "Navigation",
        label: "j / ↓",
        description: "move cursor down",
        run: () => {
          this.#moveCursor(1);
        },
      },
      {
        key: "k",
        section: "Navigation",
        label: "k / ↑",
        description: "move cursor up",
        run: () => {
          this.#moveCursor(-1);
        },
      },
      {
        key: "up",
        section: "Navigation",
        label: "k / ↑",
        description: "move cursor up",
        run: () => {
          this.#moveCursor(-1);
        },
      },
      {
        key: "ctrl+f",
        section: "Navigation",
        label: "ctrl+f",
        description: "page down",
        run: () => {
          this.#moveCursor(this.#lastViewportRows);
        },
      },
      {
        key: "ctrl+b",
        section: "Navigation",
        label: "ctrl+b",
        description: "page up",
        run: () => {
          this.#moveCursor(-this.#lastViewportRows);
        },
      },
      {
        key: "ctrl+d",
        section: "Navigation",
        label: "ctrl+d",
        description: "half page down",
        run: () => {
          this.#moveCursor(Math.floor(this.#lastViewportRows / 2));
        },
      },
      {
        key: "ctrl+u",
        section: "Navigation",
        label: "ctrl+u",
        description: "half page up",
        run: () => {
          this.#moveCursor(-Math.floor(this.#lastViewportRows / 2));
        },
      },
      {
        key: "g",
        section: "Navigation",
        label: "gg",
        description: "jump to first line",
        children: {
          g: command(() => {
            this.#moveCursorTo(0);
          }),
        },
      },
      {
        key: "shift+g",
        section: "Navigation",
        label: "G",
        description: "jump to last line",
        run: () => {
          this.#moveCursorTo(this.#current.cursorRows.length - 1);
        },
      },
      {
        key: "n",
        section: "Navigation",
        label: "n",
        description: "next file",
        run: () => {
          this.#switchFile(1);
        },
      },
      {
        key: "p",
        section: "Navigation",
        label: "p",
        description: "previous file",
        run: () => {
          this.#switchFile(-1);
        },
      },
      {
        key: "a",
        section: "Annotation",
        label: "a",
        description: "annotate the cursor line",
        run: () => {
          this.#startAnnotate();
        },
      },
      {
        key: "shift+a",
        section: "Annotation",
        label: "A",
        description: "annotate the whole file",
        run: () => {
          this.#startFileAnnotate();
        },
      },
      {
        key: "x",
        section: "Annotation",
        label: "x",
        description: "delete the comment under the cursor",
        run: () => {
          this.#deleteLineComment();
        },
      },
      {
        key: "shift+x",
        section: "Annotation",
        label: "X",
        description: "delete the file comment",
        run: () => {
          this.#deleteFileComment();
        },
      },
      {
        key: "e",
        section: "Annotation",
        label: "e",
        description: "ask about the cursor line",
        run: () => {
          this.#startAsk();
        },
      },
      {
        key: "o",
        section: "Files",
        label: "o",
        description: "open the file in your editor",
        run: () => {
          // Sync key handler cannot await; openInEditor() reports its own errors via notify.
          // eslint-disable-next-line no-floating-promises
          this.#resync.openInEditor();
        },
      },
      {
        key: "r",
        section: "Files",
        label: "r",
        description: "rescan the repository",
        run: () => {
          // Sync key handler cannot await; refresh() reports its own errors via notify.
          // eslint-disable-next-line no-floating-promises
          this.#resync.refresh();
        },
      },
      {
        key: "d",
        section: "Exit",
        label: "d",
        description: "finish and collect comments",
        run: () => {
          this.#finish();
        },
      },
      {
        key: "q",
        section: "Exit",
        label: "q / esc",
        description: "quit (asks when comments exist)",
        run: () => {
          this.#quit();
        },
      },
      {
        key: "escape",
        section: "Exit",
        label: "q / esc",
        description: "quit (asks when comments exist)",
        run: () => {
          this.#quit();
        },
      },
      {
        key: "?",
        section: "Help",
        label: "?",
        description: "toggle this help",
        run: () => {
          this.#openHelp();
        },
      },
    ];
    const pairs = this.#bindings.map(
      (spec): readonly [KeyId, KeyCommand | KeyPrefix] =>
        "children" in spec
          ? [spec.key, prefix(spec.children)]
          : [spec.key, command(spec.run)],
    );
    this.#keys = new KeyTrie(keymapOf(pairs), () => {
      this.#ui.requestRender();
    });
  }

  get #current(): Entry {
    return this.#entries[0];
  }

  handleInput(data: string): void {
    for (const event of decodeInput(data)) {
      this.#onInputEvent(event);
    }
  }

  #onInputEvent(event: InputEvent): void {
    if (event.type === "key") {
      this.#handleKey(event.key);
    } else if (event.type === "paste" && this.#popup) {
      this.#popup.insertText(event.paste.text);
      this.#ui.requestRender();
    }
  }

  #handleKey(key: KeyEvent): void {
    this.#status = null;
    if (this.#popup) {
      this.#popup.handleKey(key);
      this.#ui.requestRender();
      return;
    }

    if (this.#quitOverlay.active) {
      this.#quitOverlay.handleKey(key);
      return;
    }

    if (this.#help) {
      this.#help.handleKey(key);
      return;
    }

    this.#keys.handleKey(key);
  }

  render(width: number): readonly string[] {
    const { rows: terminalRows } = this.#ui.size();
    const commentCount = countComments(this.#files);

    let rows: string[] = [
      this.#renderTitle(this.#current.counts, commentCount, width),
      this.#renderFileHeader(this.#current, width),
    ];

    const viewportRows = Math.max(1, terminalRows - 2);
    // Pinned file header takes one row; Math.max guards tiny terminals.
    const bodyRows = Math.max(1, viewportRows - 1);
    this.#lastViewportRows = bodyRows;

    const entry = this.#current;
    const { rows: fileRows, cursorRows } = entry;
    const viewRows = expandView(fileRows, width);

    const cursorEntry = cursorRows[entry.cursor];
    const firstLine =
      cursorEntry === undefined ? 0 : startOf(viewRows, cursorEntry.rowIndex);
    const lineCount =
      cursorEntry === undefined
        ? 1
        : viewRows[cursorEntry.rowIndex]!.lines.length;
    const scrollOffset = scrollIntoViewRows(
      entry.scrollOffset,
      firstLine,
      lineCount,
      bodyRows,
    );
    if (scrollOffset !== entry.scrollOffset) {
      this.#entries = [{ ...entry, scrollOffset }, ...this.#entries.slice(1)];
    }

    const { maxOld, maxNew } = gutterWidths(fileRows);

    const windowEnd = scrollOffset + bodyRows;
    const cursorRow = cursorEntry?.row;

    let physical = 0;
    for (const viewRow of viewRows) {
      const count = viewRow.lines.length;
      const rowEnd = physical + count;

      if (rowEnd <= scrollOffset) {
        physical = rowEnd;
      } else if (physical >= windowEnd) {
        break;
      } else {
        for (const [chunkIndex, chunk] of viewRow.lines.entries()) {
          const at = physical + chunkIndex;

          if (at >= windowEnd) {
            break;
          } else if (at >= scrollOffset) {
            const rendered = this.#renderLine(
              viewRow.row,
              chunk,
              chunkIndex === 0 ? "lead" : "continuation",
              maxOld,
              maxNew,
            );
            rows.push(
              viewRow.row === cursorRow
                ? fillBackground(rendered, width, (t) =>
                    this.#theme.bg("selectedBg", t),
                  )
                : rendered,
            );
          }
        }
        physical = rowEnd;
      }
    }

    // Pad the body so the overlay keeps a stable full-screen height.
    while (rows.length < terminalRows) {
      rows.push("");
    }

    if (this.#help) {
      const helpRows = this.#help.render(Math.min(width, this.#help.width));
      rows = this.#overlay(
        rows,
        helpRows,
        width,
        this.#help.width,
        viewportRows,
      );
    }

    if (this.#quitOverlay.active) {
      const box = this.#quitOverlay.render(width, commentCount);
      rows = this.#overlay(
        rows,
        box,
        width,
        visibleWidth(box[0] ?? ""),
        rows.length,
      );
    }

    if (this.#popup) {
      const box = this.#popup.render(width);
      rows = this.#overlay(
        rows,
        box,
        width,
        visibleWidth(box[0] ?? ""),
        rows.length,
      );
    }

    return rows;
  }

  #overlay(
    rows: readonly string[],
    box: readonly string[],
    width: number,
    boxWidth: number,
    centerHeight: number,
  ): string[] {
    const start = Math.max(0, Math.floor((centerHeight - box.length) / 2));
    const indent = Math.max(0, Math.floor((width - boxWidth) / 2));
    const out = [...rows];
    for (const [offset, boxRow] of box.entries()) {
      const at = start + offset;
      if (at >= out.length) {
        break;
      }
      out[at] = overlayRow(out[at] ?? "", boxRow, indent, width);
    }
    return out;
  }

  #setStatus(
    message: string,
    type: "info" | "warning" | "error" = "info",
  ): void {
    this.#status = { message, type };
    this.#ui.requestRender();
  }

  #renderTitle(
    counts: LineCounts,
    commentCount: number,
    width: number,
  ): string {
    const theme = this.#theme;

    const parts: string[] = [];
    if (counts.added > 0) {
      parts.push(theme.fg("success", `+${counts.added}`));
    }
    if (counts.modified > 0) {
      parts.push(theme.fg("warning", `~${counts.modified}`));
    }
    if (counts.deleted > 0) {
      parts.push(theme.fg("error", `-${counts.deleted}`));
    }

    const countsSegment =
      parts.length === 0 ? "" : `${parts.join(" ")}${theme.fg("dim", " · ")}`;
    const worktreeSegment =
      this.#env.worktreeName === undefined
        ? ""
        : theme.fg("dim", `worktree: ${this.#env.worktreeName} · `);
    const title = `${theme.fg("dim", "walkthrough · unstaged changes · ")}${worktreeSegment}${countsSegment}${theme.fg("accent", `${commentCount} comments`)}`;

    const right = this.#titleRight();

    const body = truncate(title, Math.max(0, width - visibleWidth(right)));
    const gap = " ".repeat(
      Math.max(0, width - visibleWidth(body) - visibleWidth(right)),
    );
    return body + gap + right;
  }

  #titleRight(): string {
    const theme = this.#theme;
    if (this.#status) {
      return theme.fg(
        STATUS_TONE[this.#status.type],
        singleLine(this.#status.message),
      );
    }
    if (this.#keys.pending === "") {
      return theme.fg("dim", "? for help");
    }
    return theme.fg("accent", theme.bold(this.#keys.pending));
  }

  #renderFileHeader(entry: Entry, width: number): string {
    const theme = this.#theme;
    const pos = theme.fg(
      "dim",
      `[${entry.index + 1}/${this.#entries.length}] `,
    );

    const status = theme.fg("muted", ` (${entry.file.status})`);
    const head = pos + theme.bold(entry.file.path) + status;
    const marker =
      entry.file.comment === undefined
        ? ""
        : theme.fg("accent", ` ${ANNOTATION_MARKER}`);
    const text = head + marker;

    if (visibleWidth(text) <= width) {
      return text;
    }

    const markerWidth = visibleWidth(marker);
    return markerWidth > 0 && width > markerWidth
      ? truncate(head, width - markerWidth) + marker
      : truncate(text, width);
  }

  #renderLine(
    row: Row,
    chunk: string,
    position: ChunkPosition,
    maxOld: number,
    maxNew: number,
  ): string {
    const theme = this.#theme;
    const lead = position === "lead";
    if (row.kind === "placeholder") {
      return theme.fg("muted", chunk);
    } else if (row.kind === "hunkHeader") {
      return theme.fg("dim", chunk);
    } else if (row.kind === "annotation") {
      const gutter = " ".repeat(maxOld + 1 + maxNew);
      const marker = lead
        ? theme.fg("accent", ANNOTATION_MARKER)
        : theme.fg("dim", WRAP_MARKER);
      return `${gutter} ${marker} ${theme.fg("accent", chunk)}`;
    } else if (row.kind === "qa") {
      let tone = "error";
      if (row.qa.status === "asking") {
        tone = "muted";
      } else if (row.qa.status === "answered") {
        tone = "accent";
      }
      const gutter = " ".repeat(maxOld + 1 + maxNew);
      const marker = lead ? theme.fg(tone, "?") : theme.fg("dim", WRAP_MARKER);
      return `${gutter} ${marker} ${theme.fg(tone, chunk)}`;
    }
    const { line } = row;
    const gutter = lead
      ? `${(line.kind === "add" ? "" : String(line.oldLine)).padStart(maxOld)} ${(line.kind === "del" ? "" : String(line.newLine)).padStart(maxNew)}`
      : " ".repeat(maxOld + 1 + maxNew);
    const commentMarker =
      line.comment === undefined ? " " : theme.fg("accent", ANNOTATION_MARKER);
    const marker = lead ? commentMarker : theme.fg("dim", WRAP_MARKER);
    let colored = chunk;
    if (line.kind === "add") {
      colored = theme.fg("success", chunk);
    } else if (line.kind === "del") {
      colored = theme.fg("error", chunk);
    }
    return `${gutter} ${marker} ${colored}`;
  }

  #setFiles(files: readonly DiffFile[]): void {
    this.#files = files;
    const rebuilt = this.#entries.map((entry) => {
      const file = this.#files[entry.index]!;
      return { ...entry, file, ...buildRows(file) };
    });
    const [head, ...rest] = rebuilt;
    if (head === undefined) {
      throw new Error("unreachable: entries are never empty");
    }
    this.#entries = [head, ...rest];
  }

  #moveCursor(delta: number): void {
    const entry = this.#current;
    const next = moveCursor(entry.cursor, delta, entry.cursorRows.length);
    if (next !== entry.cursor) {
      this.#entries = [{ ...entry, cursor: next }, ...this.#entries.slice(1)];
      this.#ui.requestRender();
    }
  }

  #moveCursorTo(row: number): void {
    this.#moveCursor(row - this.#current.cursor);
  }

  #switchFile(direction: 1 | -1): void {
    // Single file: nothing to switch
    if (this.#entries.length === 1) {
      return;
    }
    this.#entries = rotate(this.#entries, direction);
    this.#ui.requestRender();
  }

  #openTextInput(
    title: string,
    initial: string,
    onSubmit: (value: string) => void,
  ): void {
    this.#popup = new TextInputPopup(this.#theme, title, initial, {
      onSubmit: (value: string) => {
        this.#popup = null;
        onSubmit(value);
        this.#ui.requestRender();
      },
      onCancel: () => {
        this.#popup = null;
        this.#ui.requestRender();
      },
    });
    this.#ui.requestRender();
  }

  #startAnnotate(): void {
    if (this.#resync.busy) {
      return;
    }
    const entry = this.#current.cursorRows[this.#current.cursor];
    if (entry === undefined) {
      return;
    }
    const { line } = entry.row;

    this.#openTextInput(
      `${line.comment === undefined ? "annotate" : "edit"} L${diffLineNumber(line)}`,
      line.comment?.text ?? "",
      (value) => {
        this.#setFiles(setComment(this.#files, line, commentFromInput(value)));
      },
    );
  }

  #startFileAnnotate(): void {
    if (this.#resync.busy) {
      return;
    }
    const { file } = this.#current;

    this.#openTextInput(
      `${file.comment === undefined ? "annotate" : "edit"} file`,
      file.comment?.text ?? "",
      (value) => {
        this.#setFiles(
          setFileComment(this.#files, file, commentFromInput(value)),
        );
      },
    );
  }

  #deleteLineComment(): void {
    if (this.#resync.busy) {
      return;
    }
    const entry = this.#current.cursorRows[this.#current.cursor];
    if (entry === undefined || entry.row.line.comment === undefined) {
      return;
    }
    this.#setFiles(setComment(this.#files, entry.row.line, undefined));
    this.#ui.requestRender();
  }

  #deleteFileComment(): void {
    if (this.#resync.busy) {
      return;
    }
    const { file } = this.#current;
    if (file.comment === undefined) {
      return;
    }
    this.#setFiles(setFileComment(this.#files, file, undefined));
    this.#ui.requestRender();
  }

  #startAsk(): void {
    if (this.#resync.busy) {
      return;
    }
    const entry = this.#current.cursorRows[this.#current.cursor];
    if (entry === undefined) {
      return;
    }
    const { line } = entry.row;

    this.#openTextInput(
      `ask L${diffLineNumber(line)}`,
      line.qa?.question ?? "",
      (value) => {
        const question = value.trim();
        if (question) {
          const initial: AskingQa = { status: "asking", question, text: "" };
          this.#setFiles(setLineQa(this.#files, line, initial));
          this.#asker.ask(this.#current.file.path, line, initial, question);
        }
      },
    );
  }

  #finish(): void {
    this.#resync.close();
    this.#asker.abortPending();
    this.#done(this.#files);
  }

  #applyResync(outcome: ReconcileAllOutcome): void {
    const previousCurrent = this.#current;
    this.#files = [...outcome.reconciled.map((r) => r.file), ...outcome.added];
    if (this.#files.length === 0) {
      this.#finish();
      return;
    }

    const reconciledByPath = new Map<string, ReconcileOutcome>(
      outcome.reconciled.map((r) => [r.file.path, r]),
    );
    const indexByPath = new Map(
      this.#files.map((file, index) => [file.path, index]),
    );
    const previousOutcome = reconciledByPath.get(previousCurrent.file.path);

    const keptEntries = this.#entries.flatMap((entry): Entry[] => {
      const survived = reconciledByPath.get(entry.file.path);
      if (survived === undefined) {
        // The file no longer differs — its entry is gone.
        return [];
      }

      const built = buildRows(survived.file);
      if (entry === previousCurrent) {
        return [
          {
            file: survived.file,
            index: indexByPath.get(survived.file.path)!,
            cursor: restoredCursor(
              built.cursorRows,
              previousCurrent.cursorRows[previousCurrent.cursor]?.row.line,
              previousOutcome!.lineMap,
              previousCurrent.cursor,
            ),
            scrollOffset: 0,
            ...built,
          },
        ];
      }

      return [
        {
          file: survived.file,
          index: indexByPath.get(survived.file.path)!,
          // A repo-wide resync rebuilds every file, so off-the-end cursors clamp.
          cursor:
            built.cursorRows.length === 0
              ? 0
              : moveCursor(entry.cursor, 0, built.cursorRows.length),
          scrollOffset: entry.scrollOffset,
          ...built,
        },
      ];
    });

    const addedEntries = outcome.added.map((file) => ({
      file,
      index: indexByPath.get(file.path)!,
      cursor: 0,
      scrollOffset: 0,
      ...buildRows(file),
    }));
    const entries = [...keptEntries, ...addedEntries];
    if (!nonEmpty(entries)) {
      throw new Error("unreachable: files remain after resync");
    }
    this.#entries = entries;

    this.#ui.requestRender();
  }

  #quit(): void {
    if (countComments(this.#files) > 0) {
      this.#quitOverlay.open();
      this.#ui.requestRender();
    } else {
      this.#finish();
    }
  }

  #openHelp(): void {
    if (this.#help !== null) {
      return;
    }
    this.#help = new HelpOverlay(
      this.#theme,
      helpSections(this.#bindings),
      () => {
        this.#closeHelp();
      },
    );
    this.#ui.requestRender();
  }

  #closeHelp(): void {
    this.#help = null;
    this.#ui.requestRender();
  }
}
