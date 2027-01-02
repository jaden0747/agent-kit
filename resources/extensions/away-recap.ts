import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  AUTO_COOLDOWN_MS,
  AWAY_RECAP_WIDGET_KEY,
  RECAP_MAX_CHARS,
  RECAP_MAX_MESSAGES,
  RECAP_MAX_TOKENS,
  RECAP_TIMEOUT_MS,
  buildAwayRecapPrompt,
  defaultAwayRecapPrefsPath,
  effectiveMinAwayMs,
  formatAwayDuration,
  loadAwayRecapPrefs,
  observeTerminalFocus,
  parseAwayRecapCommand,
  renderAwayRecapLines,
  sanitizeRecapText,
  saveAwayRecapPrefs,
} from "./lib/away-recap.ts";
import type { AwayRecap, AwayRecapPrefs } from "./lib/away-recap.ts";
import { isChildSession } from "./lib/child-compaction.ts";
import { runFastModelText } from "./lib/fast-model.ts";
import { readSuggestionModelRef } from "./lib/prompt-suggest/config.ts";
import { formatCompactTranscript } from "./lib/transcript-slice.ts";

function canRenderWidget(ctx: ExtensionContext): boolean {
  return ctx.mode === "tui" && typeof ctx.ui?.setWidget === "function";
}

export default function awayRecapExtension(pi: ExtensionAPI) {
  if (isChildSession()) return;

  let prefs = loadAwayRecapPrefs();
  let focusObserver: { dispose(): void } | undefined;
  let awaySince: number | undefined;
  let lastAutoRecapAt = 0;
  let lastRecapLeafId: string | undefined;
  let activeRecap: AwayRecap | undefined;
  let uiPromptDepth = 0;
  let gen = 0;
  let abortController: AbortController | undefined;
  let currentCtx: ExtensionContext | undefined;

  function cancelRecap(): void {
    gen += 1;
    abortController?.abort();
    abortController = undefined;
  }

  function dismissWidget(target = currentCtx): void {
    const hadRecap = activeRecap !== undefined;
    activeRecap = undefined;
    if (hadRecap && target?.mode === "tui" && typeof target?.ui?.setWidget === "function") {
      target.ui.setWidget(AWAY_RECAP_WIDGET_KEY, undefined);
    }
  }

  function showWidget(ctx: ExtensionContext, recap: AwayRecap): void {
    ctx.ui.setWidget(AWAY_RECAP_WIDGET_KEY, (_tui, theme) => {
      let lastWidth: number | undefined;
      let lines: string[] = [];
      return {
        render(width) {
          if (lastWidth !== width) {
            lines = renderAwayRecapLines(recap, width, theme);
            lastWidth = width;
          }
          return lines;
        },
        invalidate() { lastWidth = undefined; },
      };
    });
    activeRecap = recap;
  }

  function canAutoRecap(ctx: ExtensionContext): boolean {
    return uiPromptDepth === 0 && ctx.isIdle() && !ctx.hasPendingMessages();
  }

  function cooldownRemainingMs(now: number): number {
    return lastAutoRecapAt ? Math.max(0, AUTO_COOLDOWN_MS - (now - lastAutoRecapAt)) : 0;
  }

  async function triggerRecap(
    ctx: ExtensionContext,
    { manual, awayMs }: { manual: boolean; awayMs?: number },
  ): Promise<void> {
    if (!canRenderWidget(ctx)) {
      if (manual) ctx.ui?.notify("Recap widget unavailable.", "info");
      return;
    }
    const leafId = ctx.sessionManager.getLeafId() ?? undefined;
    if (!manual) {
      const minAwayMs = effectiveMinAwayMs(prefs);
      if (!prefs.enabled || !minAwayMs || awayMs === undefined || awayMs < minAwayMs ||
          !canAutoRecap(ctx) || abortController || cooldownRemainingMs(Date.now()) > 0 ||
          !leafId || leafId === lastRecapLeafId) return;
    }

    const messages = ctx.sessionManager.buildSessionProjection?.()?.messages
      ?? ctx.sessionManager.getBranch().flatMap((entry) => entry.type === "message" ? [entry.message] : []);
    const transcript = formatCompactTranscript(messages, { maxMessages: RECAP_MAX_MESSAGES, maxChars: RECAP_MAX_CHARS });
    if (!transcript) {
      if (manual) ctx.ui.notify("Nothing to recap on this branch yet.", "info");
      return;
    }

    cancelRecap();
    const myGen = gen;
    const ac = new AbortController();
    abortController = ac;
    const awayLabel = awayMs === undefined ? undefined : formatAwayDuration(awayMs);
    try {
      const result = await runFastModelText(ctx, {
        ...buildAwayRecapPrompt(transcript, awayLabel),
        maxTokens: RECAP_MAX_TOKENS,
        temperature: 0.2,
        timeoutMs: RECAP_TIMEOUT_MS,
        signal: ac.signal,
        allowCurrentFallback: manual,
      });
      if (myGen !== gen || ac.signal.aborted || (!manual && !canAutoRecap(ctx))) return;
      if (!result.ok) {
        if (manual && result.reason !== "aborted") {
          ctx.ui.notify(result.reason === "no_model" ? "No model available for recap." : "Could not generate recap.", "warning");
        }
        return;
      }

      const text = sanitizeRecapText(result.text);
      if (!text) {
        if (manual) ctx.ui.notify("The recap model returned no text.", "warning");
        return;
      }
      showWidget(ctx, { text, awayLabel, modelKey: result.modelKey });
      lastRecapLeafId = leafId;
      if (!manual) lastAutoRecapAt = Date.now();
    } finally {
      if (abortController === ac) abortController = undefined;
    }
  }

  pi.on("session_start", (_event, ctx) => {
    focusObserver?.dispose();
    focusObserver = undefined;
    cancelRecap();
    dismissWidget(currentCtx ?? ctx);
    awaySince = undefined;
    uiPromptDepth = 0;
    lastRecapLeafId = undefined;
    lastAutoRecapAt = 0;
    prefs = loadAwayRecapPrefs();
    currentCtx = ctx;
    if (ctx.mode === "tui") {
      focusObserver = observeTerminalFocus(
        () => { awaySince = Date.now(); },
        () => {
          const since = awaySince;
          awaySince = undefined;
          if (currentCtx && since !== undefined) {
            void triggerRecap(currentCtx, { manual: false, awayMs: Date.now() - since }).catch(() => {});
          }
        },
      );
    }
  });

  function clearRecap(_event: unknown, ctx: ExtensionContext): void {
    cancelRecap();
    dismissWidget(ctx);
  }

  pi.on("session_tree", (event, ctx) => {
    clearRecap(event, ctx);
    lastRecapLeafId = undefined;
  });
  pi.on("session_shutdown", () => {
    focusObserver?.dispose();
    focusObserver = undefined;
    cancelRecap();
    dismissWidget();
    currentCtx = undefined;
    awaySince = undefined;
    uiPromptDepth = 0;
  });
  pi.on("input", clearRecap);
  pi.on("agent_start", clearRecap);
  pi.on("ui_prompt_start", () => {
    uiPromptDepth += 1;
    cancelRecap();
  });
  pi.on("ui_prompt_end", () => {
    uiPromptDepth = Math.max(0, uiPromptDepth - 1);
  });

  function updatePrefs(ctx: ExtensionContext, next: AwayRecapPrefs): boolean {
    try {
      saveAwayRecapPrefs(defaultAwayRecapPrefsPath(), next);
    } catch {
      ctx.ui.notify("Could not save recap preferences.", "warning");
      return false;
    }
    prefs = next;
    return true;
  }

  function showStatus(ctx: ExtensionContext): void {
    const now = Date.now();
    const threshold = effectiveMinAwayMs(prefs);
    const model = readSuggestionModelRef() ?? "not configured";
    const focus = awaySince === undefined ? "focused" : `away ${formatAwayDuration(now - awaySince)}`;
    const cooldownMs = cooldownRemainingMs(now);
    const cooldown = cooldownMs ? `${Math.ceil(cooldownMs / 1000)}s remaining` : "ready";
    ctx.ui.notify(
      `Recap: ${prefs.enabled ? "on" : "off"} · threshold: ${threshold ? `${threshold / 1000}s` : "disabled by env"}`
      + ` · fast model: ${model} · ${focus} · cooldown: ${cooldown}`,
      "info",
    );
  }

  pi.registerCommand("recap", {
    description: "Show or configure the While you were away recap",
    async handler(args, ctx) {
      const command = parseAwayRecapCommand(args);
      switch (command.kind) {
        case "manual":
          try {
            await triggerRecap(ctx, { manual: true });
          } catch {
            ctx.ui.notify("Could not generate recap.", "warning");
          }
          break;
        case "on":
        case "off":
          if (updatePrefs(ctx, { ...prefs, enabled: command.kind === "on" })) {
            if (command.kind === "off") cancelRecap();
            ctx.ui.notify(`Automatic recap ${command.kind}.`, "info");
          }
          break;
        case "after":
          if (updatePrefs(ctx, { ...prefs, minAwaySeconds: command.seconds })) {
            ctx.ui.notify(`Saved recap threshold: ${command.seconds}s.`, "info");
          }
          break;
        case "clear":
          clearRecap(undefined, ctx);
          break;
        case "status":
          showStatus(ctx);
          break;
        case "invalid":
          ctx.ui.notify(command.error, "warning");
          break;
      }
    },
  });
}
