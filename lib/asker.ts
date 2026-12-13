import type { DiffLine, LineQa } from "./diff";
import { buildQuestionPrompt } from "./prompt";

export type ReadSource = (path: string) => Promise<string | undefined>;

export type AskModel = (options: {
  prompt: string;
  signal: AbortSignal;
  onTextDelta: (delta: string) => void;
}) => Promise<string>;

interface PendingAsk {
  line: DiffLine;
  state: Extract<LineQa, { status: "asking" }>;
}

export class Asker {
  readonly #ask: AskModel;
  readonly #readSource: ReadSource;
  readonly #handlers: { onStateChange: () => void; onDelta: () => void };
  #chain: Promise<void> = Promise.resolve();
  readonly #pending = new Map<AbortController, PendingAsk>();

  constructor(
    ask: AskModel,
    handlers: { onStateChange: () => void; onDelta: () => void },
    readSource: ReadSource,
  ) {
    this.#ask = ask;
    this.#readSource = readSource;
    this.#handlers = handlers;
  }

  ask(path: string, line: DiffLine, question: string): void {
    const state: Extract<LineQa, { status: "asking" }> = {
      status: "asking",
      question,
      text: "",
    };

    const controller = new AbortController();
    this.#pending.set(controller, { line, state });
    line.qa = state;

    this.#handlers.onStateChange();

    this.#chain = (async () => {
      await this.#chain;

      const source = await this.#tryReadSource(path);

      const live = this.#pending.get(controller);
      if (!live || live.line.qa !== state) {
        return;
      }

      if (source === undefined) {
        live.line.qa = {
          status: "failed",
          question,
          error: `could not read ${path}`,
        };
        this.#pending.delete(controller);
        this.#handlers.onStateChange();
        return;
      }

      await this.#runAsk(
        controller,
        buildQuestionPrompt(path, line, question, source),
      );
    })();
  }

  /** Swallows read errors so an unreadable source fails the ask, not the chain. */
  async #tryReadSource(path: string): Promise<string | undefined> {
    try {
      return await this.#readSource(path);
    } catch {
      return undefined;
    }
  }

  abortPending(): void {
    for (const controller of this.#pending.keys()) {
      controller.abort();
    }
  }

  /** Points an in-flight ask at the line's new position after an edit. */
  retarget(oldLine: DiffLine, newLine: DiffLine): void {
    for (const entry of this.#pending.values()) {
      if (entry.line !== oldLine) {
        continue;
      }
      entry.line = newLine;
      newLine.qa = entry.state;
    }
  }

  /** Aborts every in-flight ask attached to a dropped line. */
  abortFor(line: DiffLine): void {
    for (const [controller, entry] of this.#pending) {
      if (entry.line !== line) {
        continue;
      }
      controller.abort();
      this.#pending.delete(controller);
    }
  }

  async #runAsk(controller: AbortController, prompt: string): Promise<void> {
    const entry = this.#pending.get(controller);
    if (!entry) {
      return;
    }
    const { state } = entry;

    try {
      const reply = await this.#ask({
        prompt,
        signal: controller.signal,
        onTextDelta: (delta) => {
          const live = this.#pending.get(controller);
          if (!live || live.line.qa !== state) {
            return;
          }
          state.text += delta;
          this.#handlers.onDelta();
        },
      });

      const live = this.#pending.get(controller);
      if (!live || live.line.qa !== state) {
        return;
      }

      const trimmed = reply.trim();
      live.line.qa =
        trimmed === ""
          ? {
              status: "failed",
              question: state.question,
              error: "model returned an empty answer",
            }
          : { status: "answered", question: state.question, text: trimmed };
    } catch (error) {
      const live = this.#pending.get(controller);
      if (!live || controller.signal.aborted || live.line.qa !== state) {
        return;
      }

      live.line.qa = {
        status: "failed",
        question: state.question,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.#pending.delete(controller);
    }

    this.#handlers.onStateChange();
  }
}
