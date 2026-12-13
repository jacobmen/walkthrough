import path from "node:path";

import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";

import type { Asker } from "./asker";
import type { DiffFile, DiffLine } from "./diff";
import { annotatedLines } from "./review-model";
import { mapLines, reconcileFile } from "./sync";

export interface ViewerEnv {
  cwd: string;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
  editorCommand: () => string | undefined;
  readText: (absolutePath: string) => Promise<string | undefined>;
  editInEditor: (editor: string, absolutePath: string) => Promise<number>;
  recapture: () => Promise<DiffFile[]>;
}

export interface CurrentFile {
  file: DiffFile;
  /** Position in the shared files array. */
  index: number;
  cursor: number;
  cursorLine: DiffLine | undefined;
}

export interface EditApplication {
  fileIndex: number;
  freshFile: DiffFile;
  /** Old worktree line → new worktree line */
  oldToNew: readonly (number | null)[];
  cursorLine: DiffLine | undefined;
  previousCursor: number;
}

export interface EditorHandlers {
  apply: (application: EditApplication) => void;
  remove: () => void;
}

type EditorState = "idle" | "running" | "closed";

/** Opens the file under view in the user's editor and resyncs on return. */
export class Editor {
  readonly #current: () => CurrentFile;
  readonly #ui: ExtensionUiHost;
  readonly #asker: Asker;
  readonly #env: ViewerEnv;
  readonly #handlers: EditorHandlers;
  #state: EditorState = "idle";

  constructor(
    current: () => CurrentFile,
    ui: ExtensionUiHost,
    asker: Asker,
    env: ViewerEnv,
    handlers: EditorHandlers,
  ) {
    this.#current = current;
    this.#ui = ui;
    this.#asker = asker;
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
    for (const move of outcome.moves) {
      if (move.from.qa?.status === "asking") {
        this.#asker.retarget(move.from, move.to);
      }
    }
    for (const dropped of outcome.dropped) {
      if (dropped.qa?.status === "asking") {
        this.#asker.abortFor(dropped);
      }
    }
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
      freshFile,
      oldToNew,
      cursorLine: snapshot.cursorLine,
      previousCursor: snapshot.cursor,
    });
  }

  #removeWithAnnotations(file: DiffFile): void {
    for (const line of annotatedLines(file)) {
      if (line.qa?.status === "asking") {
        this.#asker.abortFor(line);
      }
    }
    this.#handlers.remove();
  }
}
