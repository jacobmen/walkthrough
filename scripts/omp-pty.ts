#!/usr/bin/env bun
/**
 * Drive omp (or any TUI command) in a real pty.
 *
 * Usage:
 *   bun scripts/omp-pty.ts [--cwd DIR] [--cols N] [--rows N] [--log FILE]
 *       [--steps FILE.json] [--steps-json '<json>'] [--step-timeout MS]
 *       [--deadline MS] [--end-keys KEYS] [--settle-ms MS] [--] [command args...]
 *
 * Steps: one JSON object per action.
 *   {"wait": "<substring>", "keys": "<keys>"}
 *   - `wait` is matched against ANSI-stripped stream text; keys are sent only
 *     after it matches (adaptive — avoids racing a still-booting TUI).
 *   - Keys sent before the child is ready can be lost: make the FIRST step
 *     wait for a boot/ready marker before sending anything.
 *   - `keys` alone (no `wait`): sent after `delayMs` (default 0).
 *   - `wait` alone: assertion only, nothing sent.
 *   - `type`: like `keys` but one character per write with a 20ms gap —
 *     per-key handling (slash-command autocomplete) never sees a burst, so a
 *     command sent as one write never opens its popup. Mutually exclusive
 *     with `keys`.
 *   - `delayMs`: extra settle delay after `wait` matches, before keys.
 *   - `timeoutMs`: budget for this step's `wait` (default --step-timeout).
 * On completion the final screen is printed; the raw stream (with escapes) is
 * written to --log for replay. On timeout the stripped tail is printed.
 *
 * Runs exactly one pty session per process (one Bun.Terminal per child);
 * earlier transports degraded under concurrent sessions, so drive sessions
 * serially, one CLI invocation each.
 *
 * Example (walkthrough smoke):
 *   bun scripts/omp-pty.ts --steps-json '[
 *     {"wait":"walkthrough"},
 *     {"keys":"/walkthrough","delayMs":300},
 *     {"wait":"%─","timeoutMs":20000},
 *     {"keys":"\r"},
 *     {"wait":"walkthrough · unstaged changes","keys":"d"}]'
 *
 * The "%─" wait anchors on the status-bar context indicator, which renders
 * late in boot; an Enter sent before it is swallowed by omp's bootstrap
 * submit gate. A burst-typed registered command still executes — omp's
 * sync-completion path applies it on Enter — but per-key TUI behavior such
 * as autocomplete popups needs the `type` step, which sends characters
 * individually.
 */

import { readFileSync } from "node:fs";

export interface Step {
  readonly wait?: string;
  readonly keys?: string;
  /** Sent one character per write with a 20ms gap, like a human typing. */
  readonly type?: string;
  readonly delayMs?: number;
  readonly timeoutMs?: number;
}

const ANSI =
  /\x1B(?:\[[0-9:;<=>?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|(?![[\]^_PX])[ -/]*[\x30-\x7E])/gu; // eslint-disable-line no-control-regex
const COMPLETE_SEQ = new RegExp(ANSI.source, "u");
const PARTIAL_SEQ = /^\x1B(?:$|[ -/]*$|\[[0-9:;<=>?]*[ -/]*$|\][^\x07\x1B]*)/u; // eslint-disable-line no-control-regex

export function stripAnsi(text: string): string {
  return text.replaceAll(ANSI, "");
}

/** Strips complete ANSI sequences, holding back a trailing partial one. */
export function stripAnsiIncremental(
  chunk: string,
  carry: string,
): { stripped: string; carry: string } {
  const joined = carry + chunk;
  const esc = joined.lastIndexOf("\x1B");
  if (esc === -1) {
    return { stripped: stripAnsi(joined), carry: "" };
  }
  const head = stripAnsi(joined.slice(0, esc));
  const tail = joined.slice(esc);
  if (COMPLETE_SEQ.test(tail)) {
    return { stripped: head + stripAnsi(tail), carry: "" };
  }
  if (PARTIAL_SEQ.test(tail)) {
    return { stripped: head, carry: tail };
  }
  return { stripped: head, carry: "" };
}

/** Terminal stream with ANSI stripped incrementally, for wait matching. */
export class StreamBuffer {
  #stripped = "";
  #carry = "";
  #raw = "";
  readonly #listeners = new Set<() => void>();

  push(chunk: string): void {
    this.#raw += chunk;
    const { stripped, carry } = stripAnsiIncremental(chunk, this.#carry);
    this.#carry = carry;
    this.#stripped += stripped;
    for (const listener of this.#listeners) {
      listener();
    }
  }

  get text(): string {
    return this.#stripped + this.#carry;
  }

  get rawText(): string {
    return this.#raw;
  }

  async waitFor(substring: string, timeoutMs: number): Promise<void> {
    if (this.text.includes(substring)) {
      return;
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const check = () => {
      if (this.text.includes(substring)) {
        clearTimeout(timer);
        this.#listeners.delete(check);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      this.#listeners.delete(check);
      reject(
        new Error(
          `timeout after ${timeoutMs}ms waiting for ${JSON.stringify(substring)}`,
        ),
      );
    }, timeoutMs);
    this.#listeners.add(check);
    await promise;
  }
}

/** Last full-frame redraw, ANSI-stripped: a readable approximation of the screen. */
export function lastFrame(raw: string, rows: number): string[] {
  const homes = [...raw.matchAll(/\x1B\[(?:1;1)?[Hf]/gu)]; // eslint-disable-line no-control-regex
  const last = homes.at(-1);
  const start = last ? last.index + last[0].length : 0;
  const lines = stripAnsi(raw.slice(start))
    .split(/\r?\n/u)
    .map((line) => line.replaceAll("\r", ""));
  while (lines.at(-1)?.trim() === "") {
    lines.pop();
  }
  return lines.slice(-rows);
}

export interface SessionOptions {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly cols?: number | undefined;
  readonly rows?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export class PtySession {
  readonly stream = new StreamBuffer();
  readonly #proc: Bun.Subprocess;
  readonly #terminal: Bun.Terminal;
  #exitCode: number | null = null;
  #exited = false;
  readonly #exitPromise: Promise<void>;
  readonly #ptyEof: Promise<void>;

  constructor(options: SessionOptions) {
    const decoder = new TextDecoder();
    const { promise: ptyEof, resolve: resolveEof } =
      Promise.withResolvers<void>();
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...options.env,
      TERM: options.env?.["TERM"] ?? "xterm-256color",
    };
    const proc = Bun.spawn([options.command, ...(options.args ?? [])], {
      cwd: options.cwd ?? process.cwd(),
      env,
      terminal: {
        cols: options.cols ?? 100,
        rows: options.rows ?? 40,
        data: (_terminal, data) => {
          this.stream.push(decoder.decode(data, { stream: true }));
        },
        exit: () => {
          this.stream.push(decoder.decode());
          resolveEof();
        },
      },
    });
    const { terminal } = proc;
    if (!terminal) {
      throw new Error("spawn did not attach a pty");
    }
    this.#proc = proc;
    this.#terminal = terminal;
    this.#ptyEof = ptyEof;
    this.#exitPromise = (async () => {
      await proc.exited;
      this.#exitCode = proc.exitCode;
      this.#exited = true;
    })();
  }

  get exited(): boolean {
    return this.#exited;
  }

  write(data: string): void {
    if (this.#terminal.closed) {
      return;
    }
    this.#terminal.write(data);
  }

  /** Waits for exit up to `graceMs`, then SIGKILLs the child. */
  async exit(graceMs = 3000): Promise<number> {
    const timer = setTimeout(() => {
      this.#proc.kill("SIGKILL");
    }, graceMs);
    try {
      await this.#exitPromise;
      // Trailing output normally precedes exit; give the pty EOF a bounded
      // Window so the final frame lands in the stream before capture.
      await Promise.race([this.#ptyEof, Bun.sleep(250)]);
    } finally {
      clearTimeout(timer);
    }
    this.#close();
    return this.#exitCode ?? -1;
  }

  kill(): void {
    if (this.#exited) {
      return;
    }
    this.#proc.kill("SIGKILL");
    this.#close();
  }

  #close(): void {
    if (!this.#terminal.closed) {
      this.#terminal.close();
    }
  }
}

export type RunOptions = SessionOptions & {
  readonly steps: readonly Step[];
  readonly stepTimeoutMs?: number | undefined;
  readonly deadlineMs?: number | undefined;
  readonly settleMs?: number | undefined;
  readonly endKeys?: string | undefined;
};

export interface RunResult {
  readonly raw: string;
  readonly screen: readonly string[];
  readonly exitCode: number;
  /** Set when a step timed out or the deadline hit; the session was killed. */
  readonly error?: string;
}

export async function runPtySession(options: RunOptions): Promise<RunResult> {
  const rows = options.rows ?? 40;
  const session = new PtySession(options);
  const runner = (async () => {
    for (const [index, step] of options.steps.entries()) {
      if (step.wait !== undefined) {
        try {
          // Steps run in order — each waits for its own screen state
          // eslint-disable-next-line no-await-in-loop
          await session.stream.waitFor(
            step.wait,
            step.timeoutMs ?? options.stepTimeoutMs ?? 15_000,
          );
        } catch (error_) {
          throw new Error(
            `step ${index}: ${error_ instanceof Error ? error_.message : String(error_)}`,
          );
        }
      }
      const delayMs = step.delayMs ?? 0;
      if (delayMs > 0) {
        // Steps run in order — delays are timing semantics
        // eslint-disable-next-line no-await-in-loop
        await Bun.sleep(delayMs);
      }
      if (step.type !== undefined) {
        // Separate writes keep each keystroke its own read chunk; a
        // Coalesced burst skips per-key handling like slash autocomplete.
        for (const ch of step.type) {
          session.write(ch);
          // Per-keystroke pacing keeps each keystroke its own read chunk
          // eslint-disable-next-line no-await-in-loop
          await Bun.sleep(20);
        }
      } else if (step.keys !== undefined) {
        session.write(step.keys);
      }
    }
    const settleMs = options.settleMs ?? 500;
    if (settleMs > 0) {
      await Bun.sleep(settleMs);
    }
    const endKeys = options.endKeys ?? "\u0003\u0003";
    if (endKeys.length > 0) {
      session.write(endKeys);
    }
  })();

  const { promise: deadline, reject: rejectDeadline } =
    Promise.withResolvers<never>();
  setTimeout(() => {
    rejectDeadline(new Error("session deadline exceeded"));
  }, options.deadlineMs ?? 120_000).unref();

  let error: string | null = null;
  try {
    await Promise.race([runner, deadline]);
  } catch (error_) {
    error = error_ instanceof Error ? error_.message : String(error_);
  }

  const exitCode = error === null ? await session.exit() : (session.kill(), -1);

  const base = {
    raw: session.stream.rawText,
    screen: lastFrame(session.stream.rawText, rows),
    exitCode,
  };
  return error === null ? base : { ...base, error };
}

const USAGE = `
Usage: bun scripts/omp-pty.ts [--cwd DIR] [--cols N] [--rows N] [--log FILE]
    [--steps FILE.json] [--steps-json '<json>'] [--step-timeout MS]
    [--deadline MS] [--end-keys KEYS] [--settle-ms MS] [--] [command args...]

Steps JSON: array of {"wait"?: string, "keys"?: string, "type"?: string, "delayMs"?: number, "timeoutMs"?: number}
Each step needs a "wait", "keys", or "type". Screen size defaults to 100x40.
`;

export function validateSteps(steps: unknown): readonly Step[] {
  if (!Array.isArray(steps)) {
    throw new TypeError("steps must be an array");
  }
  return steps.map((step, index): Step => {
    if (typeof step !== "object" || step === null) {
      throw new Error(`step ${index} must be an object`);
    }
    const fields = step as Record<string, unknown>;
    const { wait, keys, type } = fields;
    if (wait === undefined && keys === undefined && type === undefined) {
      throw new Error(`step ${index} needs "wait", "keys", or "type"`);
    }
    validateStepFields(fields, index);
    const valid = fields as Step;
    const parsed: {
      wait?: string;
      keys?: string;
      type?: string;
      delayMs?: number;
      timeoutMs?: number;
    } = {};
    if (valid.wait !== undefined) {
      parsed.wait = valid.wait;
    }
    if (valid.delayMs !== undefined) {
      parsed.delayMs = valid.delayMs;
    }
    if (valid.timeoutMs !== undefined) {
      parsed.timeoutMs = valid.timeoutMs;
    }
    if (valid.keys !== undefined) {
      parsed.keys = valid.keys;
    } else if (valid.type !== undefined) {
      parsed.type = valid.type;
    }
    return parsed;
  });
}

function validateStepFields(
  fields: Readonly<Record<string, unknown>>,
  index: number,
): void {
  const { wait, keys, type, delayMs, timeoutMs } = fields;
  if (wait !== undefined && typeof wait !== "string") {
    throw new Error(`step ${index}: "wait" must be a string`);
  }
  if (keys !== undefined && typeof keys !== "string") {
    throw new Error(`step ${index}: "keys" must be a string`);
  }
  if (type !== undefined && (typeof type !== "string" || type.length === 0)) {
    throw new Error(`step ${index}: "type" must be a non-empty string`);
  }
  if (keys !== undefined && type !== undefined) {
    throw new Error(`step ${index}: use "keys" or "type", not both`);
  }
  if (delayMs !== undefined && (typeof delayMs !== "number" || delayMs < 0)) {
    throw new Error(`step ${index}: "delayMs" must be a non-negative number`);
  }
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" || timeoutMs <= 0)
  ) {
    throw new Error(`step ${index}: "timeoutMs" must be a positive number`);
  }
}

type Config = RunOptions & { readonly logPath: string };

function number(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive number`);
  }
  return parsed;
}

function nonNegative(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${flag} must be a non-negative number`);
  }
  return parsed;
}

function parseArgs(argv: readonly string[]): Config {
  const options: {
    cwd?: string;
    cols?: number;
    rows?: number;
    logPath: string;
    steps: readonly Step[];
    stepTimeoutMs?: number;
    deadlineMs?: number;
    endKeys?: string;
    settleMs?: number;
  } = { logPath: `/tmp/omp-pty-${Date.now()}.log`, steps: [] };
  const rest: string[] = [];
  let i = 0;
  let arg = "";
  function next(): string {
    if (++i >= argv.length) {
      throw new Error(`${arg} needs a value`);
    }
    return argv[i]!;
  }
  for (; i < argv.length; i++) {
    arg = argv[i]!;
    switch (arg) {
      case "--cwd": {
        options.cwd = next();
        break;
      }
      case "--cols": {
        options.cols = number(next(), arg);
        break;
      }
      case "--rows": {
        options.rows = number(next(), arg);
        break;
      }
      case "--log": {
        options.logPath = next();
        break;
      }
      case "--steps": {
        const raw = readFileSync(next(), "utf8");
        const parsed: unknown = JSON.parse(raw);
        options.steps = validateSteps(parsed);
        break;
      }
      case "--steps-json": {
        const parsed: unknown = JSON.parse(next());
        options.steps = validateSteps(parsed);
        break;
      }
      case "--step-timeout": {
        options.stepTimeoutMs = number(next(), arg);
        break;
      }
      case "--deadline": {
        options.deadlineMs = number(next(), arg);
        break;
      }
      case "--end-keys": {
        options.endKeys = next();
        break;
      }
      case "--settle-ms": {
        options.settleMs = nonNegative(next(), arg);
        break;
      }
      case "--": {
        rest.push(...argv.slice(i + 1));
        i = argv.length;
        break;
      }
      default: {
        rest.push(arg);
      }
    }
  }
  if (options.steps.length === 0) {
    throw new Error("no steps: pass --steps or --steps-json");
  }
  const [command, ...args] = rest;
  return {
    command: command ?? "omp",
    args: command === undefined ? [] : args,
    cwd: options.cwd,
    cols: options.cols,
    rows: options.rows,
    logPath: options.logPath,
    steps: options.steps,
    stepTimeoutMs: options.stepTimeoutMs,
    deadlineMs: options.deadlineMs,
    endKeys: options.endKeys,
    settleMs: options.settleMs,
  };
}

function parseConfig(argv: readonly string[]): Config | null {
  try {
    return parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.stderr.write(USAGE);
    return null;
  }
}

async function runSession(config: Config): Promise<RunResult | null> {
  try {
    return await runPtySession(config);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return null;
  }
}

async function main(): Promise<number> {
  const config = parseConfig(process.argv.slice(2));
  if (config === null) {
    return 2;
  }

  const result = await runSession(config);
  if (result === null) {
    return 1;
  }
  await Bun.write(config.logPath, result.raw);
  if (result.error !== undefined) {
    console.error(`FAILED: ${result.error}`);
    const tail = stripAnsi(result.raw).split(/\r?\n/u).slice(-40).join("\n");
    console.error(`--- stripped tail ---\n${tail}`);
  } else if (result.exitCode > 0) {
    console.error(`command exited with code ${result.exitCode}`);
  }
  console.log(result.screen.join("\n"));
  console.error(`raw stream: ${config.logPath}`);
  return result.error === undefined ? Math.max(0, result.exitCode) : 1;
}

if (import.meta.main) {
  process.exit(await main());
}
