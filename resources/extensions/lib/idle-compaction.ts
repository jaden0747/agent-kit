import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isChildSession } from "./child-compaction.ts";

const SUPPORTED_PROVIDERS = new Set(["openai", "openai-codex", "anthropic", "kimi-coding"]);
const IDLE_MS = 5 * 60_000;

export function isCachepointProvider(provider: string | undefined): boolean {
  return provider !== undefined && SUPPORTED_PROVIDERS.has(provider);
}

export class IdleCompaction {
  private timer?: ReturnType<typeof setTimeout>;
  private enabled = true;
  deadline?: number;
  tooSmall = false;

  toggle(mode: string) {
    if (mode && mode !== "on" && mode !== "off") return undefined;
    this.enabled = mode ? mode === "on" : !this.enabled;
    if (!this.enabled) this.cancel();
    return this.enabled;
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.deadline = undefined;
    this.tooSmall = false;
  }

  schedule(ctx: ExtensionContext, canCompact: () => boolean, keepRecentTokens: number) {
    this.cancel();
    const provider = ctx.model?.provider;
    if (isChildSession() || !this.enabled || !provider || isCachepointProvider(provider) || !canCompact()) return;
    const tokens = ctx.getContextUsage()?.tokens;
    if (tokens == null) return;
    if (tokens <= keepRecentTokens) {
      this.tooSmall = true;
      return;
    }
    this.deadline = Date.now() + IDLE_MS;
    this.timer = setTimeout(() => {
      this.cancel();
      if (ctx.model?.provider !== provider || !ctx.isIdle() || ctx.hasPendingMessages() || !canCompact()) return;
      ctx.compact({
        onError: error => {
          // Even above the token floor, Pi may not find a valid history boundary.
          if (/nothing to compact|already compacted/i.test(error.message)) {
            ctx.ui.notify("Idle compaction skipped: no older messages to summarize.", "info");
          } else {
            ctx.ui.notify(`Idle compaction failed: ${error.message}`, "warning");
          }
        },
      });
    }, IDLE_MS);
    this.timer.unref();
  }
}
