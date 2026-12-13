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
import { type DiffFile, diffLineNumber } from "./diff";
import { type EditApplication, Editor, type ViewerEnv } from "./editor";
import { type HelpEntry, HelpOverlay } from "./help-overlay";
import { command, type Keymap, KeyTrie, prefix } from "./keymap";
import { fillBackground } from "./paint";
import { QuitOverlay } from "./quit-overlay";
import {
  applyComment,
  buildRows,
  clearAnswers,
  clearComments,
  countComments,
  type CursorRow,
  gutterWidths,
  moveCursor,
  restoredCursor,
  type Row,
} from "./review-model";
import { TextInputPopup } from "./text-input-popup";

const ANNOTATION_MARKER = "●";
const WRAP_MARKER = "↪";
const PLACEHOLDER_TEXT = "binary file — not displayed";

const STATUS_TONE = {
  info: "dim",
  warning: "muted",
  error: "error",
} as const;

export type NonEmpty<T> = [T, ...T[]];

export function nonEmpty<T>(items: readonly T[]): items is NonEmpty<T> {
  return items.length > 0;
}

interface Entry {
  file: DiffFile;
  index: number;
  rows: Row[];
  cursorRows: CursorRow[];
  cursor: number;
  scrollOffset: number;
}

function rotate(entries: NonEmpty<Entry>, direction: 1 | -1): NonEmpty<Entry> {
  const off = direction === 1 ? 1 : entries.length - 1;
  const [head, ...tail] = [...entries.slice(off), ...entries.slice(0, off)];
  if (head === undefined) {
    throw new Error("unreachable: rotation of a non-empty ring");
  }
  return [head, ...tail];
}

type BindingSpec =
  | { key: KeyId; label: string; description: string; run: () => void }
  | { key: KeyId; label: string; description: string; children: Keymap };

/** One logical row plus the screen-line chunks it renders as. */
interface ViewRow {
  row: Row;
  lines: NonEmpty<string>;
}

type ChunkPosition = "lead" | "continuation";

function wrapChunk(
  text: string,
  width: number,
  mode: "word" | "chars",
): NonEmpty<string> {
  const wrapped = mode === "word" ? wrap(text, width) : wrapChars(text, width);
  return wrapped.length > 0 ? (wrapped as NonEmpty<string>) : [""];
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
        lines: chunks.length > 0 ? (chunks as NonEmpty<string>) : [""],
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

function overlayRow(
  row: string,
  box: string,
  indent: number,
  width: number,
): string {
  const left = sliceColumns(row, 0, indent);
  const gap = " ".repeat(Math.max(0, indent - visibleWidth(left)));
  return (
    left + gap + box + sliceColumns(row, indent + visibleWidth(box), width)
  );
}

export class WalkthroughViewer implements ExtensionRows {
  readonly #ui: ExtensionUiHost;
  readonly #theme: ExtensionTheme;
  readonly #done: (result: null) => void;
  readonly #files: DiffFile[];
  #entries: NonEmpty<Entry>;
  #popup: TextInputPopup | null = null;
  #lastViewportRows = 20;
  readonly #asker: Asker;
  readonly #env: ViewerEnv;
  readonly #editor: Editor;
  readonly #bindings: BindingSpec[];
  readonly #keys: KeyTrie;
  readonly #quitOverlay: QuitOverlay;
  #help: HelpOverlay | null = null;
  #status: { message: string; type: "info" | "warning" | "error" } | null =
    null;

  constructor(
    files: NonEmpty<DiffFile>,
    ui: ExtensionUiHost,
    theme: ExtensionTheme,
    done: (result: null) => void,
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
        onStateChange: () => {
          this.#rebuildRows();
          this.#ui.requestRender();
        },
        onDelta: () => {
          this.#rebuildRows();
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
    this.#editor = new Editor(
      () => ({
        file: this.#current.file,
        index: this.#current.index,
        cursor: this.#current.cursor,
        cursorLine: this.#current.cursorRows[this.#current.cursor]?.row.line,
      }),
      ui,
      this.#asker,
      this.#env,
      {
        apply: (application) => {
          this.#applyEdit(application);
        },
        remove: () => {
          this.#removeEditedFile();
        },
      },
    );
    this.#quitOverlay = new QuitOverlay(theme, {
      onConfirm: () => {
        clearComments(this.#files);
        this.#rebuildRows();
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
        label: "j / ↓",
        description: "move cursor down",
        run: () => {
          this.#moveCursor(1);
        },
      },
      {
        key: "down",
        label: "j / ↓",
        description: "move cursor down",
        run: () => {
          this.#moveCursor(1);
        },
      },
      {
        key: "k",
        label: "k / ↑",
        description: "move cursor up",
        run: () => {
          this.#moveCursor(-1);
        },
      },
      {
        key: "up",
        label: "k / ↑",
        description: "move cursor up",
        run: () => {
          this.#moveCursor(-1);
        },
      },
      {
        key: "ctrl+f",
        label: "ctrl+f",
        description: "page down",
        run: () => {
          this.#moveCursor(this.#lastViewportRows);
        },
      },
      {
        key: "ctrl+b",
        label: "ctrl+b",
        description: "page up",
        run: () => {
          this.#moveCursor(-this.#lastViewportRows);
        },
      },
      {
        key: "ctrl+d",
        label: "ctrl+d",
        description: "half page down",
        run: () => {
          this.#moveCursor(Math.floor(this.#lastViewportRows / 2));
        },
      },
      {
        key: "ctrl+u",
        label: "ctrl+u",
        description: "half page up",
        run: () => {
          this.#moveCursor(-Math.floor(this.#lastViewportRows / 2));
        },
      },
      {
        key: "g",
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
        label: "G",
        description: "jump to last line",
        run: () => {
          this.#moveCursorTo(this.#current.cursorRows.length - 1);
        },
      },
      {
        key: "n",
        label: "n",
        description: "next file",
        run: () => {
          this.#switchFile(1);
        },
      },
      {
        key: "p",
        label: "p",
        description: "previous file",
        run: () => {
          this.#switchFile(-1);
        },
      },
      {
        key: "a",
        label: "a",
        description: "annotate the cursor line",
        run: () => {
          this.#startAnnotate();
        },
      },
      {
        key: "e",
        label: "e",
        description: "ask about the cursor line",
        run: () => {
          this.#startAsk();
        },
      },
      {
        key: "o",
        label: "o",
        description: "open the file in your editor",
        run: () => {
          // Sync key handler cannot await; open() reports its own errors via notify.
          // eslint-disable-next-line no-floating-promises
          this.#editor.open();
        },
      },
      {
        key: "d",
        label: "d",
        description: "finish and collect comments",
        run: () => {
          this.#finish();
        },
      },
      {
        key: "q",
        label: "q / esc",
        description: "quit (asks when comments exist)",
        run: () => {
          this.#quit();
        },
      },
      {
        key: "escape",
        label: "q / esc",
        description: "quit (asks when comments exist)",
        run: () => {
          this.#quit();
        },
      },
      {
        key: "?",
        label: "?",
        description: "toggle this help",
        run: () => {
          this.#openHelp();
        },
      },
    ];
    const keymap: Keymap = {};
    for (const spec of this.#bindings) {
      keymap[spec.key] =
        "children" in spec ? prefix(spec.children) : command(spec.run);
    }
    this.#keys = new KeyTrie(keymap, () => {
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

    const rows = [
      this.#renderTitle(commentCount, width),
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
    entry.scrollOffset = scrollIntoViewRows(
      entry.scrollOffset,
      firstLine,
      lineCount,
      bodyRows,
    );

    const { maxOld, maxNew } = gutterWidths(fileRows);

    const windowEnd = entry.scrollOffset + bodyRows;
    const cursorRow = cursorEntry?.row;

    let physical = 0;
    for (const viewRow of viewRows) {
      const count = viewRow.lines.length;
      const rowEnd = physical + count;

      if (rowEnd <= entry.scrollOffset) {
        physical = rowEnd;
      } else if (physical >= windowEnd) {
        break;
      } else {
        for (const [chunkIndex, chunk] of viewRow.lines.entries()) {
          const at = physical + chunkIndex;

          if (at >= windowEnd) {
            break;
          } else if (at >= entry.scrollOffset) {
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
      this.#overlayBox(rows, helpRows, width, this.#help.width, viewportRows);
    }

    if (this.#quitOverlay.active) {
      const box = this.#quitOverlay.render(width, commentCount);
      this.#overlayBox(
        rows,
        box,
        width,
        visibleWidth(box[0] ?? ""),
        rows.length,
      );
    }

    if (this.#popup) {
      const box = this.#popup.render(width);
      this.#overlayBox(
        rows,
        box,
        width,
        visibleWidth(box[0] ?? ""),
        rows.length,
      );
    }

    return rows;
  }

  #overlayBox(
    rows: string[],
    box: readonly string[],
    width: number,
    boxWidth: number,
    centerHeight: number,
  ): void {
    const start = Math.max(0, Math.floor((centerHeight - box.length) / 2));
    const indent = Math.max(0, Math.floor((width - boxWidth) / 2));
    for (const [offset, boxRow] of box.entries()) {
      const at = start + offset;
      if (at >= rows.length) {
        break;
      }
      rows[at] = overlayRow(rows[at] ?? "", boxRow, indent, width);
    }
  }

  #setStatus(
    message: string,
    type: "info" | "warning" | "error" = "info",
  ): void {
    this.#status = { message, type };
    this.#ui.requestRender();
  }

  #renderTitle(commentCount: number, width: number): string {
    const theme = this.#theme;
    const title = `${theme.fg("dim", "walkthrough · unstaged changes · ")}${theme.fg("accent", `${commentCount} comments`)}`;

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
    const text = pos + theme.bold(entry.file.path) + status;
    return visibleWidth(text) > width ? truncate(text, width) : text;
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

  #moveCursor(delta: number): void {
    const entry = this.#current;
    const next = moveCursor(entry.cursor, delta, entry.cursorRows.length);
    if (next !== entry.cursor) {
      entry.cursor = next;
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

  #rebuildRows(): void {
    for (const entry of this.#entries) {
      Object.assign(entry, buildRows(entry.file));
    }
  }

  #startAnnotate(): void {
    const entry = this.#current.cursorRows[this.#current.cursor];
    if (entry === undefined) {
      return;
    }
    const { line } = entry.row;

    const popup = new TextInputPopup(
      this.#theme,
      `annotate L${diffLineNumber(line)}`,
      line.comment ?? "",
      {
        onSubmit: (value: string) => {
          applyComment(line, value);
          this.#rebuildRows();
          this.#popup = null;
          this.#ui.requestRender();
        },
        onCancel: () => {
          this.#popup = null;
          this.#ui.requestRender();
        },
      },
    );

    this.#popup = popup;
    this.#ui.requestRender();
  }

  #startAsk(): void {
    const entry = this.#current.cursorRows[this.#current.cursor];
    if (entry === undefined) {
      return;
    }
    const { line } = entry.row;

    const popup = new TextInputPopup(
      this.#theme,
      `ask L${diffLineNumber(line)}`,
      line.qa?.question ?? "",
      {
        onSubmit: (value: string) => {
          this.#popup = null;
          const question = value.trim();
          if (question) {
            this.#asker.ask(this.#current.file.path, line, question);
          } else {
            this.#ui.requestRender();
          }
        },
        onCancel: () => {
          this.#popup = null;
          this.#ui.requestRender();
        },
      },
    );

    this.#popup = popup;
    this.#ui.requestRender();
  }

  #finish(): void {
    this.#editor.close();
    this.#asker.abortPending();
    this.#done(null);
  }

  #applyEdit(application: EditApplication): void {
    this.#files[application.fileIndex] = application.freshFile;
    const built = buildRows(application.freshFile);

    this.#entries[0] = {
      file: application.freshFile,
      index: application.fileIndex,
      cursor: restoredCursor(
        built.cursorRows,
        application.cursorLine,
        application.oldToNew,
        application.previousCursor,
      ),
      scrollOffset: 0,
      ...built,
    };

    this.#ui.requestRender();
  }

  #removeEditedFile(): void {
    const { file } = this.#current;
    const fileIndex = this.#current.index;

    if (this.#files.length === 1) {
      clearComments([file]);
      clearAnswers([file]);
      this.#env.notify("No unstaged changes remain — finishing.", "info");
      this.#finish();
      return;
    }

    this.#files.splice(fileIndex, 1);
    this.#entries.splice(0, 1);
    for (const entry of this.#entries) {
      if (entry.index > fileIndex) {
        entry.index--;
      }
    }

    this.#env.notify(
      `${file.path} no longer differs — removed from the review.`,
      "info",
    );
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
      helpEntries(this.#bindings),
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
