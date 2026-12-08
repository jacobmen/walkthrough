import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  getEditorCommand,
  openEditorOnPath,
} from "@oh-my-pi/pi-coding-agent/utils/external-editor";

import { type AskModel } from "./lib/asker";
import { captureDiff, type DiffFile } from "./lib/diff";
import { type ViewerEnv } from "./lib/editor";
import { buildAnnotationsPrompt } from "./lib/prompt";
import { nonEmpty, WalkthroughViewer } from "./lib/viewer";

export default function walkthrough(pi: ExtensionAPI) {
  pi.registerCommand("walkthrough", {
    description: "Review changes file by file and collect feedback",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("walkthrough requires the interactive TUI", "error");
        return;
      }

      let files: DiffFile[];
      try {
        files = await captureDiff(pi.exec, ctx.cwd);
      } catch (err) {
        ctx.ui.notify(
          err instanceof Error ? err.message : String(err),
          "error",
        );
        return;
      }

      if (!nonEmpty(files)) {
        ctx.ui.notify("No unstaged changes", "info");
        return;
      }

      const ask: AskModel = ({ prompt, signal, onTextDelta }) => {
        const run = ctx.runEphemeralTurn;
        if (!run) {
          return Promise.reject(
            new Error("one-off questions are not supported in this host"),
          );
        }
        return run({
          promptText: prompt,
          signal,
          onTextDelta,
          purpose: "walkthrough",
          replyMaxBytes: Infinity,
        }).then((result) => result.replyText);
      };

      const env: ViewerEnv = {
        cwd: ctx.cwd,
        notify: (message, type) => ctx.ui.notify(message, type),
        editorCommand: getEditorCommand,
        readText: (p) =>
          Bun.file(p)
            .text()
            .catch(() => undefined),
        editInEditor: openEditorOnPath,
        recapture: () => captureDiff(pi.exec, ctx.cwd),
      };

      await ctx.ui.custom(
        (tui, theme, _keybindings, done) =>
          new WalkthroughViewer(files, tui, theme, done, ask, env),
        { overlay: true },
      );

      const prompt = buildAnnotationsPrompt(files);
      if (prompt) {
        ctx.ui.setEditorText(prompt);
      } else {
        ctx.ui.notify("No comments left — nothing to address", "info");
      }
    },
  });
}
