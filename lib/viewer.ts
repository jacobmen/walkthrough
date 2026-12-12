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
} from "@oh-my-pi/pi-tui/text/width";

import { Asker, type AskModel } from "./asker";
import { type DiffFile, diffLineNumber, type LineQa } from "./diff";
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
  scrollIntoView,
} from "./review-model";
import { TextInputPopup } from "./text-input-popup";

const ANNOTATION_MARKER = "●";

const STATUS_TONE = {
  info: "dim",
  warning: "muted",
  error: "error",
} as const;

export type NonEmpty<T> = [T, ...T[]];

export function nonEmpty<T>(items: readonly T[]): items is NonEmpty<T> {
  return items.length > 0;
}

type Entry = {
  file: DiffFile;
  index: number;
  rows: Row[];
  cursorRows: CursorRow[];
  cursor: number;
  scrollOffset: number;
};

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

/** One renderable screen line. */
type ViewLine =
  | { kind: "qaLead"; qa: LineQa; text: string }
  | { kind: "qaMore"; qa: LineQa; text: string }
  | { kind: "row"; row: Exclude<Row, { kind: "qa" }> };

function expandView(rows: readonly Row[]): {
  lines: ViewLine[];
  starts: number[];
} {
  const lines: ViewLine[] = [];
  const starts: number[] = [];

  for (const row of rows) {
    starts.push(lines.length);

    if (row.kind === "qa") {
      const content = row.qa.status === "failed" ? row.qa.error : row.qa.text;
      displayLines(content).forEach((text, index) => {
        lines.push({
          kind: index === 0 ? "qaLead" : "qaMore",
          qa: row.qa,
          text,
        });
      });
    } else {
      lines.push({ kind: "row", row });
    }
  }

  return { lines, starts };
}

function helpEntries(bindings: readonly BindingSpec[]): HelpEntry[] {
  const entries: HelpEntry[] = [];
  for (const binding of bindings) {
    const last = entries.at(-1);
    if (last?.label === binding.label) continue;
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
      notify: (message, type) => this.#setStatus(message, type),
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
      (p) => this.#env.readText(path.resolve(this.#env.cwd, p)),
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
        apply: (application) => this.#applyEdit(application),
        remove: () => this.#removeEditedFile(),
      },
    );
    this.#quitOverlay = new QuitOverlay(theme, {
      onConfirm: () => {
        clearComments(this.#files);
        this.#rebuildRows();
        this.#finish();
      },
      onCancel: () => this.#ui.requestRender(),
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
        run: () => this.#moveCursor(1),
      },
      {
        key: "down",
        label: "j / ↓",
        description: "move cursor down",
        run: () => this.#moveCursor(1),
      },
      {
        key: "k",
        label: "k / ↑",
        description: "move cursor up",
        run: () => this.#moveCursor(-1),
      },
      {
        key: "up",
        label: "k / ↑",
        description: "move cursor up",
        run: () => this.#moveCursor(-1),
      },
      {
        key: "ctrl+f",
        label: "ctrl+f",
        description: "page down",
        run: () => this.#moveCursor(this.#lastViewportRows),
      },
      {
        key: "ctrl+b",
        label: "ctrl+b",
        description: "page up",
        run: () => this.#moveCursor(-this.#lastViewportRows),
      },
      {
        key: "ctrl+d",
        label: "ctrl+d",
        description: "half page down",
        run: () => this.#moveCursor(Math.floor(this.#lastViewportRows / 2)),
      },
      {
        key: "ctrl+u",
        label: "ctrl+u",
        description: "half page up",
        run: () => this.#moveCursor(-Math.floor(this.#lastViewportRows / 2)),
      },
      {
        key: "g",
        label: "gg",
        description: "jump to first line",
        children: { g: command(() => this.#moveCursorTo(0)) },
      },
      {
        key: "shift+g",
        label: "G",
        description: "jump to last line",
        run: () => this.#moveCursorTo(this.#current.cursorRows.length - 1),
      },
      {
        key: "n",
        label: "n",
        description: "next file",
        run: () => this.#switchFile(1),
      },
      {
        key: "p",
        label: "p",
        description: "previous file",
        run: () => this.#switchFile(-1),
      },
      {
        key: "a",
        label: "a",
        description: "annotate the cursor line",
        run: () => this.#startAnnotate(),
      },
      {
        key: "e",
        label: "e",
        description: "ask about the cursor line",
        run: () => this.#startAsk(),
      },
      {
        key: "o",
        label: "o",
        description: "open the file in your editor",
        run: () => {
          void this.#editor.open();
        },
      },
      {
        key: "d",
        label: "d",
        description: "finish and collect comments",
        run: () => this.#finish(),
      },
      {
        key: "q",
        label: "q / esc",
        description: "quit (asks when comments exist)",
        run: () => this.#quit(),
      },
      {
        key: "escape",
        label: "q / esc",
        description: "quit (asks when comments exist)",
        run: () => this.#quit(),
      },
      {
        key: "?",
        label: "?",
        description: "toggle this help",
        run: () => this.#openHelp(),
      },
    ];
    const keymap: Keymap = {};
    for (const spec of this.#bindings) {
      keymap[spec.key] =
        "children" in spec ? prefix(spec.children) : command(spec.run);
    }
    this.#keys = new KeyTrie(keymap, () => this.#ui.requestRender());
  }

  get #current(): Entry {
    return this.#entries[0];
  }

  handleInput(data: string): void {
    for (const event of decodeInput(data)) this.#onInputEvent(event);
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

    const rows: string[] = [];
    rows.push(this.#renderTitle(commentCount, width));
    rows.push(this.#renderFileHeader(this.#current, width));

    const viewportRows = Math.max(1, terminalRows - 2);
    // Pinned file header takes one row; Math.max guards tiny terminals.
    const bodyRows = Math.max(1, viewportRows - 1);
    this.#lastViewportRows = bodyRows;

    const entry = this.#current;
    const { rows: fileRows, cursorRows } = entry;
    const view = expandView(fileRows);

    const cursorEntry = cursorRows[entry.cursor];
    entry.scrollOffset = scrollIntoView(
      entry.scrollOffset,
      cursorEntry === undefined ? 0 : (view.starts[cursorEntry.rowIndex] ?? 0),
      bodyRows,
    );

    const { maxOld, maxNew } = gutterWidths(fileRows);

    const end = Math.min(view.lines.length, entry.scrollOffset + bodyRows);
    const cursorRow = cursorEntry?.row;
    for (const line of view.lines.slice(entry.scrollOffset, end)) {
      if (line.kind === "row") {
        rows.push(
          this.#renderRow(
            line.row,
            line.row === cursorRow,
            width,
            maxOld,
            maxNew,
          ),
        );
      } else {
        rows.push(this.#renderQaLine(line, width, maxOld, maxNew));
      }
    }

    // Pad the body so the overlay keeps a stable full-screen height.
    while (rows.length < terminalRows) {
      rows.push("");
    }

    if (this.#help) {
      const helpRows = this.#help.render(Math.min(width, this.#help.width));
      const start = Math.max(
        0,
        Math.floor((viewportRows - helpRows.length) / 2),
      );
      const indent = Math.max(0, Math.floor((width - this.#help.width) / 2));
      for (const [offset, helpRow] of helpRows.entries()) {
        const at = start + offset;
        if (at >= rows.length) break;
        rows[at] = overlayRow(rows[at] ?? "", helpRow, indent, width);
      }
    }

    if (this.#quitOverlay.active) {
      const box = this.#quitOverlay.render(width, commentCount);
      const boxWidth = visibleWidth(box[0] ?? "");
      const start = Math.max(0, Math.floor((rows.length - box.length) / 2));
      const indent = Math.max(0, Math.floor((width - boxWidth) / 2));
      for (const [offset, boxRow] of box.entries()) {
        const at = start + offset;
        if (at >= rows.length) break;
        rows[at] = overlayRow(rows[at] ?? "", boxRow, indent, width);
      }
    }

    if (this.#popup) {
      const box = this.#popup.render(width);
      const boxWidth = visibleWidth(box[0] ?? "");
      const start = Math.max(0, Math.floor((rows.length - box.length) / 2));
      const indent = Math.max(0, Math.floor((width - boxWidth) / 2));
      for (const [offset, boxRow] of box.entries()) {
        const at = start + offset;
        if (at >= rows.length) break;
        rows[at] = overlayRow(rows[at] ?? "", boxRow, indent, width);
      }
    }

    return rows;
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

    const right = this.#status
      ? theme.fg(
          STATUS_TONE[this.#status.type],
          singleLine(this.#status.message),
        )
      : this.#keys.pending !== ""
        ? theme.fg("accent", theme.bold(this.#keys.pending))
        : theme.fg("dim", "? for help");

    const body = truncate(title, Math.max(0, width - visibleWidth(right)));
    const gap = " ".repeat(
      Math.max(0, width - visibleWidth(body) - visibleWidth(right)),
    );
    return body + gap + right;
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

  #renderRow(
    row: Exclude<Row, { kind: "qa" }>,
    isCursor: boolean,
    width: number,
    maxOld: number,
    maxNew: number,
  ): string {
    const theme = this.#theme;
    let text: string;
    if (row.kind === "placeholder") {
      text = theme.fg("muted", "binary file — not displayed");
    } else if (row.kind === "hunkHeader") {
      text = theme.fg("dim", row.header);
    } else if (row.kind === "annotation") {
      const gutter = " ".repeat(maxOld + 1 + maxNew);
      const marked = theme.fg("accent", ANNOTATION_MARKER);
      const comment = theme.fg("accent", singleLine(row.text));
      text = `${gutter} ${marked} ${comment}`;
    } else {
      const line = row.line;
      const oldNo = line.kind === "add" ? "" : String(line.oldLine);
      const newNo = line.kind === "del" ? "" : String(line.newLine);
      const gutter = oldNo.padStart(maxOld) + " " + newNo.padStart(maxNew);
      const marker =
        line.comment !== undefined
          ? theme.fg("accent", ANNOTATION_MARKER)
          : " ";
      const prefix =
        line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
      const content = singleLine(line.content);
      const colored =
        line.kind === "add"
          ? theme.fg("success", prefix + content)
          : line.kind === "del"
            ? theme.fg("error", prefix + content)
            : prefix + content;
      text = `${gutter} ${marker} ${colored}`;
    }

    // Truncate to width first (ANSI-aware); the cursor fill pads to full width.
    let lineText = visibleWidth(text) > width ? truncate(text, width) : text;
    if (isCursor) {
      lineText = fillBackground(lineText, width, (t) =>
        theme.bg("selectedBg", t),
      );
    }
    return lineText;
  }

  #renderQaLine(
    line: { kind: "qaLead" | "qaMore"; qa: LineQa; text: string },
    width: number,
    maxOld: number,
    maxNew: number,
  ): string {
    const theme = this.#theme;
    const tone =
      line.qa.status === "asking"
        ? "muted"
        : line.qa.status === "answered"
          ? "accent"
          : "error";
    const label =
      line.qa.status === "failed" && line.kind === "qaLead" ? "error: " : "";
    const gutter = " ".repeat(maxOld + 1 + maxNew);
    const lead = line.kind === "qaLead" ? `${theme.fg(tone, "?")} ` : "  ";
    const text = `${gutter} ${lead}${theme.fg(tone, label + line.text)}`;
    return visibleWidth(text) > width ? truncate(text, width) : text;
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
    if (this.#entries.length === 1) return; // single file: nothing to switch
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
    if (entry === undefined) return;
    const line = entry.row.line;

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
    if (entry === undefined) return;
    const line = entry.row.line;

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
    const file = this.#current.file;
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
      if (entry.index > fileIndex) entry.index--;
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
    if (this.#help !== null) return;
    this.#help = new HelpOverlay(this.#theme, helpEntries(this.#bindings), () =>
      this.#closeHelp(),
    );
    this.#ui.requestRender();
  }

  #closeHelp(): void {
    this.#help = null;
    this.#ui.requestRender();
  }
}
