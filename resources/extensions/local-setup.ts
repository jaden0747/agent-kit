import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLocalProvider, LOCAL_PROVIDER_ID, readLocalLimits } from "./lib/local-models.ts";

const catalogPollMs = 15_000;

export default function localSetup(pi: ExtensionAPI) {
  const limits = readLocalLimits(join(getAgentDir(), "local-models.json"));
  pi.registerProvider(createLocalProvider(limits));

  let stopPolling: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    stopPolling?.();
    if (ctx.mode !== "tui" || process.env.PI_OFFLINE !== undefined) return;

    const controller = new AbortController();
    const { signal } = controller;
    let refreshing = false;
    let warnedMissingModel: string | undefined;
    async function refresh() {
      if (signal.aborted || refreshing || !ctx.isIdle() || ctx.hasPendingMessages()
          || !ctx.modelRegistry.getProviderAuthStatus(LOCAL_PROVIDER_ID).configured) return;
      refreshing = true;
      try {
        const result = await ctx.modelRegistry.refresh({ providers: [LOCAL_PROVIDER_ID], signal });
        if (signal.aborted || result.aborted || result.errors.size) return;

        const active = ctx.model;
        if (active?.provider !== LOCAL_PROVIDER_ID) {
          warnedMissingModel = undefined;
          return;
        }
        const latest = ctx.modelRegistry.find(LOCAL_PROVIDER_ID, active.id);
        if (!latest) {
          if (warnedMissingModel !== active.id) {
            ctx.ui.notify(`${active.id} is no longer in the Local catalog. Use /model to choose another model.`, "warning");
            warnedMissingModel = active.id;
          }
          return;
        }
        warnedMissingModel = undefined;
        // Update the selected model's metadata without changing its identity or the saved default.
        if (ctx.isIdle() && !ctx.hasPendingMessages() && !isDeepStrictEqual(active, latest)) {
          const thinkingLevel = pi.getThinkingLevel();
          if (await pi.setModel(latest) && !signal.aborted && ctx.model === latest
              && pi.getThinkingLevel() !== thinkingLevel) {
            pi.setThinkingLevel(thinkingLevel);
          }
        }
      } finally {
        refreshing = false;
      }
    }
    const timer = setInterval(() => {
      // Temporary endpoint or session errors must not disrupt the running TUI.
      void refresh().catch(() => {});
    }, catalogPollMs);
    timer.unref();
    stopPolling = () => {
      clearInterval(timer);
      controller.abort();
      stopPolling = undefined;
    };
  });
  pi.on("session_shutdown", () => stopPolling?.());
}
