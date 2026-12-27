import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { DEFAULT_SPINNER_INTERVAL_MS } from "@oh-my-pi/pi-coding-agent/config/spinner-interval";
import {
  getEditorCommand,
  openEditorOnPath,
} from "@oh-my-pi/pi-coding-agent/utils/external-editor";

import type { AskModel } from "./lib/asker";
import { captureDiff, type DiffCapture, type DiffFile } from "./lib/diff";
import { startLoadingStatus } from "./lib/loading-status";
import { buildAnnotationsPrompt } from "./lib/prompt";
import type { ViewerEnv } from "./lib/resync";
import { nonEmpty, WalkthroughViewer } from "./lib/viewer";

export default function walkthrough(pi: ExtensionAPI): void {
  pi.registerCommand("walkthrough", {
    description: "Review changes file by file and collect feedback",
    handler: async (_args, ctx): Promise<void> => {
      if (!ctx.hasUI) {
        ctx.ui.notify("walkthrough requires the interactive TUI", "error");
        return;
      }

      const exec = pi.exec.bind(pi);

      async function captureFiles(): Promise<DiffCapture | undefined> {
        try {
          return await captureDiff(exec, ctx.cwd);
        } catch (error) {
          ctx.ui.notify(
            error instanceof Error ? error.message : String(error),
            "error",
          );
          return undefined;
        }
      }

      const loading = startLoadingStatus(
        (key, text) => {
          ctx.ui.setStatus(key, text);
        },
        ctx.ui.theme.symbols.spinnerFrames,
        DEFAULT_SPINNER_INTERVAL_MS,
      );

      const capture = await captureFiles().finally(() => {
        loading.stop();
      });
      if (capture === undefined) {
        return;
      }
      const { files } = capture;

      if (!nonEmpty(files)) {
        ctx.ui.notify("No unstaged changes", "info");
        return;
      }

      async function ask({
        prompt,
        signal,
        onTextDelta,
      }: Parameters<AskModel>[0]): Promise<string> {
        if (!ctx.runEphemeralTurn) {
          throw new Error("one-off questions are not supported in this host");
        }
        const result = await ctx.runEphemeralTurn({
          promptText: prompt,
          signal,
          onTextDelta,
          purpose: "walkthrough",
          replyMaxBytes: Infinity,
        });
        return result.replyText;
      }

      const env: ViewerEnv = {
        cwd: ctx.cwd,
        worktreeName: capture.worktreeName,
        notify: (message, type) => {
          ctx.ui.notify(message, type);
        },
        editorCommand: getEditorCommand,
        readText: async (p): Promise<string | undefined> => {
          try {
            return await Bun.file(p).text();
          } catch {
            return undefined;
          }
        },
        editInEditor: openEditorOnPath,
        recapture: async () => {
          const fresh = await captureDiff(exec, ctx.cwd);
          return fresh.files;
        },
      };

      const finalFiles = await ctx.ui.custom<readonly DiffFile[]>(
        (tui, theme, _keybindings, done) =>
          new WalkthroughViewer(files, tui, theme, done, ask, env),
        { overlay: true },
      );

      const prompt = buildAnnotationsPrompt(finalFiles);
      if (prompt) {
        ctx.ui.setEditorText(prompt);
      } else {
        ctx.ui.notify("No comments left — nothing to address", "info");
      }
    },
  });
}
