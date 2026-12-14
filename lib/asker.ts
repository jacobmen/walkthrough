import type { AskingQa, DiffLine, LineQa } from "./diff";
import { buildQuestionPrompt } from "./prompt";

export type ReadSource = (path: string) => Promise<string | undefined>;

interface AskOptions {
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly onTextDelta: (delta: string) => void;
}

export type AskModel = (options: AskOptions) => Promise<string>;

export interface AskerHandlers {
  readonly onQaUpdate: (previous: AskingQa, next: LineQa) => void;
}

interface PendingAsk {
  readonly controller: AbortController;
  readonly line: DiffLine;
  readonly question: string;
  readonly current: AskingQa;
}

export class Asker {
  readonly #ask: AskModel;
  readonly #readSource: ReadSource;
  readonly #handlers: AskerHandlers;
  #chain: Promise<void> = Promise.resolve();
  readonly #pending = new Map<AskingQa, PendingAsk>();

  constructor(ask: AskModel, handlers: AskerHandlers, readSource: ReadSource) {
    this.#ask = ask;
    this.#readSource = readSource;
    this.#handlers = handlers;
  }

  ask(path: string, line: DiffLine, initial: AskingQa, question: string): void {
    this.#pending.set(initial, {
      controller: new AbortController(),
      line,
      question,
      current: initial,
    });

    this.#chain = (async () => {
      await this.#chain;

      const source = await this.#tryReadSource(path);

      const live = this.#pending.get(initial);
      if (!live) {
        return;
      }

      if (source === undefined) {
        this.#settle(initial, live.current, {
          status: "failed",
          question,
          error: `could not read ${path}`,
        });
        return;
      }

      await this.#runAsk(
        initial,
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
    for (const entry of this.#pending.values()) {
      entry.controller.abort();
    }
  }

  /** Aborts every in-flight ask attached to one of the given tree states. */
  abortAsks(initials: readonly AskingQa[]): void {
    for (const state of initials) {
      for (const [key, entry] of this.#pending) {
        if (key !== state && entry.current !== state) {
          continue;
        }
        entry.controller.abort();
        this.#pending.delete(key);
      }
    }
  }

  async #runAsk(initial: AskingQa, prompt: string): Promise<void> {
    const entry = this.#pending.get(initial);
    if (!entry) {
      return;
    }

    try {
      const reply = await this.#ask({
        prompt,
        signal: entry.controller.signal,
        onTextDelta: (delta) => {
          const live = this.#pending.get(initial);
          if (!live) {
            return;
          }
          const previous = live.current;
          const next: AskingQa = { ...previous, text: previous.text + delta };
          this.#pending.set(initial, { ...live, current: next });
          this.#handlers.onQaUpdate(previous, next);
        },
      });

      const live = this.#pending.get(initial);
      if (!live) {
        return;
      }

      const trimmed = reply.trim();
      this.#settle(
        initial,
        live.current,
        trimmed === ""
          ? {
              status: "failed",
              question: entry.question,
              error: "model returned an empty answer",
            }
          : { status: "answered", question: entry.question, text: trimmed },
      );
    } catch (error) {
      const live = this.#pending.get(initial);
      if (!live || entry.controller.signal.aborted) {
        return;
      }

      this.#settle(initial, live.current, {
        status: "failed",
        question: entry.question,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.#pending.delete(initial);
    }
  }

  #settle(initial: AskingQa, previous: AskingQa, next: LineQa): void {
    this.#handlers.onQaUpdate(previous, next);
    this.#pending.delete(initial);
  }
}
