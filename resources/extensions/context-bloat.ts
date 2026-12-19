import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  analyzeContextBloat,
  type BloatViewMode,
  type ProjectedEntrySnapshot,
  type SystemPromptOptionsSnapshot,
} from "./lib/context-bloat.ts";
import { ContextBloatOverlay } from "./lib/context-bloat/overlay.ts";

function parseBloatArgs(rawArgs: string): { mode: BloatViewMode; query?: string } {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { mode: "largest" };

  const [first, ...rest] = trimmed.split(/\s+/);
  const lower = first?.toLowerCase();
  if (lower === "largest" || lower === "size") {
    return { mode: "largest", query: rest.join(" ") || undefined };
  }
  if (lower === "categories" || lower === "category" || lower === "cat") {
    return { mode: "categories", query: rest.join(" ") || undefined };
  }
  if (lower === "timeline" || lower === "time" || lower === "chrono") {
    return { mode: "timeline", query: rest.join(" ") || undefined };
  }
  return { mode: "largest", query: trimmed };
}

function readSystemPromptOptions(ctx: ExtensionCommandContext): SystemPromptOptionsSnapshot | undefined {
  try {
    const opts = ctx.getSystemPromptOptions();
    if (!opts) return undefined;
    return {
      contextFiles: opts.contextFiles?.map((file) => ({ path: file.path, content: file.content })),
      activeTools: opts.activeTools,
    };
  } catch {
    return undefined;
  }
}

export default function contextBloatExtension(pi: ExtensionAPI) {
  pi.registerCommand("bloat", {
    description: "Inspect what is using context tokens in the current session",
    getArgumentCompletions(argumentPrefix: string) {
      const prefix = argumentPrefix.trim().toLowerCase();
      if (prefix.includes(" ")) return null;
      const views = [
        { value: "largest", label: "largest", description: "Sort active context items largest-first" },
        { value: "categories", label: "categories", description: "Group context usage by tool & role" },
        { value: "timeline", label: "timeline", description: "View context growth chronologically" },
      ];
      const matches = views.filter((view) => view.value.startsWith(prefix));
      return matches.length > 0 ? matches : null;
    },
    async handler(args, ctx) {
      if (!ctx.hasUI) return;

      const { mode, query } = parseBloatArgs(args);
      const projection = ctx.sessionManager.buildSessionProjection();
      const projectionEntries: ProjectedEntrySnapshot[] = projection.entries.map((entry) => ({
        sourceEntry: {
          id: entry.sourceEntry.id,
          type: entry.sourceEntry.type,
          timestamp: entry.sourceEntry.timestamp,
        },
        messages: entry.messages as unknown as ReadonlyArray<Record<string, unknown>>,
      }));

      const report = analyzeContextBloat({
        projectionEntries,
        contextUsage: ctx.getContextUsage(),
        systemPrompt: ctx.getSystemPrompt(),
        systemPromptOptions: readSystemPromptOptions(ctx),
      });

      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) =>
          new ContextBloatOverlay(tui, theme, keybindings, done, {
            report,
            initialMode: mode,
            initialQuery: query,
          }),
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "86%",
            minWidth: 50,
            maxWidth: 108,
            maxHeight: "88%",
          },
        },
      );
    },
  });
}
