import { type DiffLine, type LineQa } from "./diff";
import { buildQuestionPrompt } from "./prompt";

export type AskModel = (options: {
  prompt: string;
  signal: AbortSignal;
  onTextDelta: (delta: string) => void;
}) => Promise<string>;

export class Asker {
  readonly #ask: AskModel;
  readonly #handlers: { onStateChange: () => void; onDelta: () => void };
  #chain: Promise<void> = Promise.resolve();
  readonly #aborters = new Set<AbortController>();

  constructor(
    ask: AskModel,
    handlers: { onStateChange: () => void; onDelta: () => void },
  ) {
    this.#ask = ask;
    this.#handlers = handlers;
  }

  ask(path: string, line: DiffLine, question: string): void {
    const state: Extract<LineQa, { status: "asking" }> = {
      status: "asking",
      question,
      text: "",
    };
    const controller = new AbortController();
    this.#aborters.add(controller);
    line.qa = state;
    const prompt = buildQuestionPrompt(path, line, question);
    this.#handlers.onStateChange();
    this.#chain = this.#chain.then(() =>
      this.#runAsk(line, state, prompt, controller),
    );
  }

  abortPending(): void {
    for (const controller of this.#aborters) controller.abort();
  }

  async #runAsk(
    line: DiffLine,
    state: Extract<LineQa, { status: "asking" }>,
    prompt: string,
    controller: AbortController,
  ): Promise<void> {
    try {
      const reply = await this.#ask({
        prompt,
        signal: controller.signal,
        onTextDelta: (delta) => {
          if (line.qa !== state) return;
          state.text += delta;
          this.#handlers.onDelta();
        },
      });
      if (line.qa !== state) return;
      const trimmed = reply.trim();
      line.qa =
        trimmed === ""
          ? {
              status: "failed",
              question: state.question,
              error: "model returned an empty answer",
            }
          : { status: "answered", question: state.question, text: trimmed };
    } catch (err) {
      if (controller.signal.aborted || line.qa !== state) return;
      line.qa = {
        status: "failed",
        question: state.question,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.#aborters.delete(controller);
    }
    this.#handlers.onStateChange();
  }
}
