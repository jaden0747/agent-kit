import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { collectCacheMisses } from "./lib/cache-misses.ts";
import { showCacheMisses } from "./lib/cache-misses-view.ts";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("cache-misses", {
    description: "Inspect prompt-cache misses on the active branch (or --all-branches)",
    async handler(args, ctx) {
      const arg = args.trim();
      if (arg && arg !== "--all-branches") {
        ctx.ui.notify("Usage: /cache-misses [--all-branches]", "warning");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/cache-misses requires an interactive terminal", "warning");
        return;
      }

      const allBranches = arg === "--all-branches";
      const entries = allBranches ? ctx.sessionManager.getEntries() : ctx.sessionManager.getBranch();
      const misses = collectCacheMisses(entries, (provider, model) => ctx.modelRegistry.find(provider, model)?.cost.cacheRead);
      await showCacheMisses(ctx, misses, allBranches);
    },
  });
}
