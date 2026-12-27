import path from "node:path";

import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";

import type { AskingQa, DiffFile, DiffLine } from "./diff";
import { askingStates } from "./review-model";
import { reconcileAll, type ReconcileAllOutcome } from "./sync";

export interface ViewerEnv {
  readonly cwd: string;
  readonly worktreeName?: string | undefined;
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

export interface ResyncHandlers {
  readonly apply: (outcome: ReconcileAllOutcome) => void;
}

/** Why no sweep follows the editor session. */
type SkipReason = "binary" | "no-editor" | "not-on-disk" | "interrupted";

type EditPhase =
  | { readonly kind: "edited" }
  | { readonly kind: "skipped"; readonly reason: SkipReason };

type ResyncState = "idle" | "running" | "closed";

/**
 * Opens the current file in the user's editor and rescans the repo-wide diff.
 * Both triggers share one state machine, so they exclude each other and the
 * viewer's finish flow.
 */
export class Resync {
  readonly #current: () => CurrentFile;
  readonly #files: () => readonly DiffFile[];
  readonly #ui: ExtensionUiHost;
  readonly #abortAsks: (initials: readonly AskingQa[]) => void;
  readonly #env: ViewerEnv;
  readonly #handlers: ResyncHandlers;
  #state: ResyncState = "idle";

  constructor(
    current: () => CurrentFile,
    files: () => readonly DiffFile[],
    ui: ExtensionUiHost,
    abortAsks: (initials: readonly AskingQa[]) => void,
    env: ViewerEnv,
    handlers: ResyncHandlers,
  ) {
    this.#current = current;
    this.#files = files;
    this.#ui = ui;
    this.#abortAsks = abortAsks;
    this.#env = env;
    this.#handlers = handlers;
  }

  /** True while a sweep is in flight. */
  get busy(): boolean {
    return this.#state === "running";
  }

  /** Stops the flow at its next checkpoint. */
  close(): void {
    this.#state = "closed";
  }

  async openInEditor(): Promise<void> {
    if (this.#state !== "idle") {
      return;
    }
    this.#state = "running";
    try {
      const phase = await this.#editPhase();
      if (phase.kind === "edited") {
        await this.#sweep();
      }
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

  async refresh(): Promise<void> {
    if (this.#state !== "idle") {
      return;
    }

    this.#state = "running";
    try {
      await this.#sweep();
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

  async #editPhase(): Promise<EditPhase> {
    const snapshot = this.#current();
    if (snapshot.file.kind === "binary") {
      this.#env.notify("binary file — not editable", "info");
      return { kind: "skipped", reason: "binary" };
    }

    const editor = this.#env.editorCommand();
    if (editor === undefined) {
      this.#env.notify(
        "Set $VISUAL or $EDITOR to edit in an external editor.",
        "warning",
      );
      return { kind: "skipped", reason: "no-editor" };
    }

    const absolute = path.resolve(this.#env.cwd, snapshot.file.path);
    // Disk-presence probe only: the sweep maps annotations via the captures'
    // own worktreeText, so the value itself is unused.
    if ((await this.#env.readText(absolute)) === undefined) {
      this.#env.notify(`${snapshot.file.path} is not on disk.`, "warning");
      return { kind: "skipped", reason: "not-on-disk" };
    }

    const exitCode = await this.#ui.suspend(async () => {
      const code = await this.#env.editInEditor(editor, absolute);
      return code;
    });
    if (this.#state !== "running") {
      return { kind: "skipped", reason: "interrupted" };
    }
    if (exitCode !== 0) {
      this.#env.notify(`Editor exited with code ${exitCode}.`, "warning");
    }

    return { kind: "edited" };
  }

  /** Repo-wide rescan: reconcile every current file against a fresh capture. */
  async #sweep(): Promise<void> {
    const fresh = await this.#env.recapture();
    if (this.#state !== "running") {
      return;
    }

    const outcome = reconcileAll(this.#files(), fresh);
    this.#abortAsks(
      askingStates([
        ...outcome.dropped.map((dropped) => dropped.line),
        ...outcome.removed.flatMap((removed) => removed.annotated),
      ]),
    );
    this.#notifySummary(outcome);
    this.#handlers.apply(outcome);
  }

  #notifySummary(outcome: ReconcileAllOutcome): void {
    const { reconciled, added, removed, dropped } = outcome;
    if (reconciled.length === 0 && added.length === 0) {
      this.#env.notify("No unstaged changes remain — finishing.", "info");
      return;
    }

    const parts: string[] = [];
    if (removed.length > 0) {
      parts.push(
        removed.length === 1
          ? "1 file no longer differs — removed from the review."
          : `${removed.length} files no longer differ — removed from the review.`,
      );
    }

    if (added.length > 0) {
      parts.push(
        added.length === 1
          ? "1 new file added to the review."
          : `${added.length} new files added to the review.`,
      );
    }

    if (dropped.length > 0) {
      parts.push(
        dropped.length === 1
          ? "Dropped 1 annotation whose line is no longer present."
          : `Dropped ${dropped.length} annotations whose lines are no longer present.`,
      );
    }

    if (parts.length === 0) {
      this.#env.notify("Rescan complete — no changes.", "info");
      return;
    }

    this.#env.notify(parts.join(" "), dropped.length > 0 ? "warning" : "info");
  }
}
