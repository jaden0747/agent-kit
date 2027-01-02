import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CACHE_PROBE_ENTRY_TYPE,
  buildCacheProbe,
  collectCacheMisses,
  findLastBranchProbe,
  hasPayloadSystem,
  hasPayloadTools,
  probesEqual,
  type CacheProbe,
} from "./lib/cache-misses.ts";
import { showCacheMisses } from "./lib/cache-misses-view.ts";
import { isChildSession } from "./lib/child-compaction.ts";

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

  if (isChildSession()) return;

  let lastProbe: CacheProbe | undefined;
  const syncBranchProbe = (ctx: ExtensionContext) => {
    try {
      lastProbe = findLastBranchProbe(ctx.sessionManager?.getBranch?.() ?? []);
    } catch {
      lastProbe = undefined;
    }
  };

  pi.on("session_start", (_event, ctx) => {
    syncBranchProbe(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    syncBranchProbe(ctx);
  });

  pi.on("before_provider_request", (event, ctx) => {
    try {
      const payload = event?.payload;
      const payloadHasTools = hasPayloadTools(payload);
      const probe = buildCacheProbe({
        payload,
        systemPrompt: hasPayloadSystem(payload) ? undefined : ctx.getSystemPrompt?.(),
        activeTools: payloadHasTools ? undefined : pi.getActiveTools?.(),
        allTools: payloadHasTools ? undefined : pi.getAllTools?.(),
        thinkingLevel: pi.getThinkingLevel?.() ?? ctx.thinkingLevel,
        modelKey: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
      });
      if (!probesEqual(lastProbe, probe)) {
        pi.appendEntry(CACHE_PROBE_ENTRY_TYPE, probe);
        lastProbe = probe;
      }
    } catch {
      // Best-effort probe recording must never fail a provider request.
    }
    return undefined;
  });
}
