import path from "node:path";

import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";

import type { AskingQa, DiffFile, DiffLine } from "./diff";
import { annotatedLines, askingStates } from "./review-model";
import { mapLines, reconcileFile } from "./sync";

export interface ViewerEnv {
  readonly cwd: string;
  readonly notify: (
    message: string,
    type?: "info" | "warning" | "error",
  ) => void;
  readonly editorCommand: () => string | undefined;
  readonly readText: (absolutePath: string) => Promise<string | undefined>;
  readonly editInEditor: (
    editor: string,
    absolutePath: string,
  ) => Promise<number>;
  readonly recapture: () => Promise<readonly DiffFile[]>;
}

export interface CurrentFile {
  readonly file: DiffFile;
  /** Position in the shared files array. */
  readonly index: number;
  readonly cursor: number;
  readonly cursorLine: DiffLine | undefined;
}

export interface EditApplication {
  readonly fileIndex: number;
  readonly freshFile: DiffFile;
  /** Old worktree line → new worktree line */
  readonly oldToNew: readonly (number | null)[];
  readonly cursorLine: DiffLine | undefined;
  readonly previousCursor: number;
}

export interface EditorHandlers {
  readonly apply: (application: EditApplication) => void;
  readonly remove: () => void;
}

type EditorState = "idle" | "running" | "closed";

/** Opens the file under view in the user's editor and resyncs on return. */
export class Editor {
  readonly #current: () => CurrentFile;
  readonly #ui: ExtensionUiHost;
  readonly #abortAsks: (initials: readonly AskingQa[]) => void;
  readonly #env: ViewerEnv;
  readonly #handlers: EditorHandlers;
  #state: EditorState = "idle";

  constructor(
    current: () => CurrentFile,
    ui: ExtensionUiHost,
    abortAsks: (initials: readonly AskingQa[]) => void,
    env: ViewerEnv,
    handlers: EditorHandlers,
  ) {
    this.#current = current;
    this.#ui = ui;
    this.#abortAsks = abortAsks;
    this.#env = env;
    this.#handlers = handlers;
  }

  /** Stops the flow at its next checkpoint; the viewer calls this when finishing. */
  close(): void {
    this.#state = "closed";
  }

  async open(): Promise<void> {
    if (this.#state !== "idle") {
      return;
    }
    this.#state = "running";
    try {
      await this.#run();
    } catch (error) {
      this.#env.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    } finally {
      // Guard needed: state may change during the awaited call.
      // eslint-disable-next-line no-unnecessary-condition
      if (this.#state === "running") {
        this.#state = "idle";
      }
    }
  }

  async #run(): Promise<void> {
    const snapshot = this.#current();
    if (snapshot.file.kind === "binary") {
      this.#env.notify("binary file — not editable", "info");
      return;
    }

    const editor = this.#env.editorCommand();
    if (editor === undefined) {
      this.#env.notify(
        "Set $VISUAL or $EDITOR to edit in an external editor.",
        "warning",
      );
      return;
    }

    const absolute = path.resolve(this.#env.cwd, snapshot.file.path);
    const before = await this.#env.readText(absolute);
    if (before === undefined) {
      this.#env.notify(`${snapshot.file.path} is not on disk.`, "warning");
      return;
    }

    const exitCode = await this.#ui.suspend(async () => {
      const code = await this.#env.editInEditor(editor, absolute);
      return code;
    });
    if (this.#state !== "running") {
      return;
    }
    if (exitCode !== 0) {
      this.#env.notify(`Editor exited with code ${exitCode}.`, "warning");
    }

    const after = await this.#env.readText(absolute);
    if (after === before) {
      return;
    }
    const fresh = await this.#env.recapture();
    // Guard needed: state may change during the awaited call.
    // eslint-disable-next-line no-unnecessary-condition
    if (this.#state !== "running") {
      return;
    }

    const freshIndex = fresh.findIndex((f) => f.path === snapshot.file.path);
    if (freshIndex === -1) {
      this.#removeWithAnnotations(snapshot.file);
      return;
    }

    const freshFile = fresh[freshIndex]!;
    const oldToNew = mapLines(before, after ?? "");
    const outcome = reconcileFile(
      annotatedLines(snapshot.file),
      oldToNew,
      freshFile,
    );
    this.#abortAsks(askingStates(outcome.dropped));
    if (outcome.dropped.length > 0) {
      this.#env.notify(
        outcome.dropped.length === 1
          ? "Dropped 1 annotation that no longer matches the edited file."
          : `Dropped ${outcome.dropped.length} annotations that no longer match the edited file.`,
        "warning",
      );
    }

    this.#handlers.apply({
      fileIndex: snapshot.index,
      freshFile: outcome.reconciledFile,
      oldToNew,
      cursorLine: snapshot.cursorLine,
      previousCursor: snapshot.cursor,
    });
  }

  #removeWithAnnotations(file: DiffFile): void {
    this.#abortAsks(askingStates(annotatedLines(file)));
    this.#handlers.remove();
  }
}
