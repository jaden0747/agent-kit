import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEBOUNCE_MS,
  MAX_OUTPUT_TOKENS,
  PROMPT_GLOW_INSTALLED_EVENT,
  PROMPT_SUGGEST_CONFIG_CHANGED_EVENT,
  TIMEOUT_MS,
  defaultPrefsPath,
  parseModelRef,
  readSuggestionModelRef,
} from "./lib/prompt-suggest/config.ts";
import { extractSuggestionContext } from "./lib/prompt-suggest/context.ts";
import { decorateEditorInPlace, isBracketedPaste } from "./lib/prompt-suggest/editor.ts";
import { filterSuggestion } from "./lib/prompt-suggest/filter.ts";
import {
  addUsage,
  createEmptyStats,
  formatStatsReport,
  loadPrefs,
  savePrefs,
} from "./lib/prompt-suggest/store.ts";
import type { EditorLike, PromptSuggestPrefs, PromptSuggestStats, SuggestionController } from "./lib/prompt-suggest/types.ts";

type EditorFactory = Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0];
type TuiLike = { requestRender(): void };

function parseToggleArg(raw: string): "toggle" | "on" | "off" | "status" | "stats" | undefined {
  const value = raw.trim().toLowerCase();
  if (!value) return "toggle";
  if (value === "on" || value === "off" || value === "status" || value === "stats") return value;
  return undefined;
}

function isAssistantErrorStop(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const record = message as { role?: unknown; stopReason?: unknown };
  return record.role === "assistant" && (record.stopReason === "error" || record.stopReason === "aborted");
}

function extractAssistantText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("");
}

function isInteractiveTui(ctx: ExtensionContext): boolean {
  return ctx.mode === "tui" && !process.env.PI_SUBAGENT_DEPTH && !process.env.PI_SUBAGENT_ROLE;
}

export default function promptSuggest(pi: ExtensionAPI) {
  let prefsPath = defaultPrefsPath();
  let prefs: PromptSuggestPrefs = { enabled: true, stats: createEmptyStats() };
  let sessionStats: PromptSuggestStats = createEmptyStats();
  let modelRef: string | undefined;

  let displayedGhost: string | undefined;
  let cachedGhost: string | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let abortController: AbortController | undefined;
  let requestId = 0;
  let lastTurnErrored = false;
  let activeTui: TuiLike | undefined;
  let activeEditor: EditorLike | undefined;
  let activeCtx: ExtensionContext | undefined;
  let lastOutcome = "none";

  const wrappedFactories = new WeakSet<object>();

  function persistPrefs(): void {
    try {
      savePrefs(prefsPath, prefs);
    } catch {
      // Never break the TUI on stats/prefs persistence failures.
    }
  }

  function requestRender(): void {
    activeTui?.requestRender();
  }

  function clearTimers(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
  }

  function cancelPending(): void {
    clearTimers();
    requestId += 1;
    if (abortController) {
      abortController.abort();
      abortController = undefined;
    }
  }

  function clearGhost(): void {
    const changed = Boolean(displayedGhost || cachedGhost);
    displayedGhost = undefined;
    cachedGhost = undefined;
    if (changed) requestRender();
  }

  function resetAll(): void {
    cancelPending();
    clearGhost();
    lastTurnErrored = false;
  }

  function reloadConfig(): void {
    modelRef = readSuggestionModelRef();
    if (!modelRef || !prefs.enabled) {
      cancelPending();
      clearGhost();
    }
  }

  const controller: SuggestionController = {
    getDisplayedGhost() {
      if (!prefs.enabled || !modelRef) return undefined;
      return displayedGhost;
    },
    isEnabled() {
      return prefs.enabled && Boolean(modelRef);
    },
    styleGhost(text: string) {
      const theme = activeCtx?.ui?.theme;
      if (!theme || typeof theme.getThinkingBorderColor !== "function") return text;
      return theme.getThinkingBorderColor(activeCtx?.thinkingLevel ?? "off")(text);
    },
    onAccepted(_text: string) {
      displayedGhost = undefined;
      cachedGhost = undefined;
      sessionStats = { ...sessionStats, accepted: sessionStats.accepted + 1 };
      prefs = { ...prefs, stats: { ...prefs.stats, accepted: prefs.stats.accepted + 1 } };
      persistPrefs();
      requestRender();
    },
    onBeforeInput(_editor: EditorLike, data: string) {
      if (isBracketedPaste(data)) {
        cancelPending();
        if (displayedGhost) {
          displayedGhost = undefined;
          requestRender();
        }
      }
    },
    onAfterInput(editor: EditorLike, _data: string) {
      const empty = !editor.getText();
      if (!empty) {
        cancelPending();
        if (displayedGhost) {
          displayedGhost = undefined;
          requestRender();
        }
      } else if (cachedGhost && !displayedGhost && prefs.enabled && modelRef) {
        // Restore cached ghost with zero API call when draft is cleared back to empty.
        displayedGhost = cachedGhost;
        requestRender();
      }
    },
  };

  function wrapEditorFactory(ctx: ExtensionContext): void {
    if (!isInteractiveTui(ctx)) return;
    activeCtx = ctx;
    const prev = ctx.ui.getEditorComponent?.();
    if (!prev || typeof prev !== "function" || wrappedFactories.has(prev)) return;

    const wrapped: NonNullable<EditorFactory> = (tui, theme, keybindings) => {
      activeTui = tui;
      const editor = prev(tui, theme, keybindings);
      activeEditor = editor as unknown as EditorLike;
      decorateEditorInPlace(activeEditor, controller);
      return editor;
    };
    wrappedFactories.add(wrapped);
    ctx.ui.setEditorComponent(wrapped);
  }

  function recordError(): void {
    sessionStats = { ...sessionStats, errors: sessionStats.errors + 1 };
    prefs = { ...prefs, stats: { ...prefs.stats, errors: prefs.stats.errors + 1 } };
    persistPrefs();
  }

  async function generateSuggestion(ctx: ExtensionContext, id: number): Promise<void> {
    if (!prefs.enabled || !modelRef || !isInteractiveTui(ctx)) return;
    if (activeEditor && activeEditor.getText()) return;

    const parsedRef = parseModelRef(modelRef);
    if (!parsedRef) return;

    const model = ctx.modelRegistry.find(parsedRef.provider, parsedRef.id);
    if (!model) return;

    const messages = ctx.sessionManager.buildSessionProjection?.().messages ?? [];
    const extracted = extractSuggestionContext(messages);
    if (!extracted) return;

    const ac = new AbortController();
    abortController = ac;
    timeoutTimer = setTimeout(() => {
      ac.abort();
    }, TIMEOUT_MS);
    timeoutTimer.unref?.();

    try {
      const stream = ctx.modelRegistry.streamSimple(
        model,
        {
          systemPrompt: extracted.systemPrompt,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: extracted.userMessage }],
              timestamp: Date.now(),
            },
          ],
        },
        {
          // Omitting `reasoning` disables thinking in Pi's SimpleStreamOptions contract.
          maxTokens: MAX_OUTPUT_TOKENS,
          temperature: 0.2,
          signal: ac.signal,
        },
      );
      const result = await stream.result();

      if (id !== requestId) return;

      if (result.stopReason === "error") {
        lastOutcome = "error (stopReason=error)";
        recordError();
        return;
      }
      if (result.stopReason === "aborted" || ac.signal.aborted) {
        lastOutcome = "aborted";
        return;
      }

      const usage = {
        inputTokens: result.usage?.input ?? 0,
        outputTokens: result.usage?.output ?? 0,
        estCostUsd: result.usage?.cost?.total ?? 0,
      };
      sessionStats = addUsage(sessionStats, usage);
      prefs = { ...prefs, stats: addUsage(prefs.stats, usage) };

      const rawText = extractAssistantText(result.content);
      const filtered = filterSuggestion(rawText);
      if (!filtered) {
        const types = Array.isArray(result.content)
          ? result.content
              .map((part) => (part && typeof part === "object" && "type" in part ? String(part.type) : "unknown"))
              .join(",") || "empty"
          : "none";
        const preview = JSON.stringify(rawText.slice(0, 48));
        lastOutcome = `empty/filtered (stop=${result.stopReason}, types=${types}, raw=${preview})`;
        persistPrefs();
        return;
      }

      cachedGhost = filtered;
      if (!activeEditor || !activeEditor.getText()) {
        displayedGhost = filtered;
        sessionStats = { ...sessionStats, shown: sessionStats.shown + 1 };
        prefs = { ...prefs, stats: { ...prefs.stats, shown: prefs.stats.shown + 1 } };
        lastOutcome = `shown (${JSON.stringify(filtered.slice(0, 48))})`;
      } else {
        lastOutcome = "skipped (editor non-empty)";
      }
      persistPrefs();
      requestRender();
    } catch {
      if (id !== requestId || ac.signal.aborted) return;
      lastOutcome = "error (exception)";
      recordError();
    } finally {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (abortController === ac) abortController = undefined;
    }
  }

  function scheduleSuggestion(ctx: ExtensionContext): void {
    cancelPending();
    if (!prefs.enabled || !modelRef || !isInteractiveTui(ctx)) return;
    if (activeEditor && activeEditor.getText()) return;

    const id = requestId;
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      void generateSuggestion(ctx, id);
    }, DEBOUNCE_MS);
    debounceTimer.unref?.();
  }

  // Subscribe at extension init so load order relative to vscode-powerline.ts does not matter.
  pi.events.on(PROMPT_GLOW_INSTALLED_EVENT, (payload) => {
    const candidate =
      payload && typeof payload === "object" && "ctx" in payload
        ? (payload as { ctx?: ExtensionContext }).ctx
        : undefined;
    if (candidate) wrapEditorFactory(candidate);
  });

  pi.events.on(PROMPT_SUGGEST_CONFIG_CHANGED_EVENT, () => {
    reloadConfig();
  });

  pi.registerCommand?.("prompt-suggest", {
    description: "Toggle inline prompt suggestions or view stats (/prompt-suggest [on|off|status|stats])",
    getArgumentCompletions(prefix: string) {
      const query = prefix.trim().toLowerCase();
      if (query.includes(" ")) return null;
      const items = [
        { value: "on", label: "on", description: "Enable inline prompt suggestions" },
        { value: "off", label: "off", description: "Disable inline prompt suggestions" },
        { value: "status", label: "status", description: "Show current status and configured model" },
        { value: "stats", label: "stats", description: "Show session and lifetime usage/cost stats" },
      ].filter((item) => item.value.startsWith(query));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      const mode = parseToggleArg(args);
      if (!mode) {
        ctx.ui.notify("Usage: /prompt-suggest [on|off|status|stats]", "warning");
        return;
      }

      if (mode === "stats") {
        ctx.ui.notify(formatStatsReport(sessionStats, prefs.stats, modelRef, prefs.enabled), "info");
        return;
      }

      if (mode === "status") {
        const modelLabel = modelRef ? modelRef : "not configured — set 'suggestion model' in /profile";
        const editorState = activeEditor ? "attached" : "not attached";
        ctx.ui.notify(
          `Prompt suggest: ${prefs.enabled ? "enabled" : "disabled"} · model: ${modelLabel} · editor: ${editorState} · last: ${lastOutcome}`,
          "info",
        );
        return;
      }

      const nextEnabled = mode === "toggle" ? !prefs.enabled : mode === "on";
      prefs = { ...prefs, enabled: nextEnabled };
      persistPrefs();
      if (!nextEnabled) {
        cancelPending();
        clearGhost();
      }
      const hint = !modelRef ? " (set 'suggestion model' in /profile to activate)" : ` (${modelRef})`;
      ctx.ui.notify(`Prompt suggestions ${nextEnabled ? "enabled" : "disabled"}${hint}`, "info");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    prefsPath = defaultPrefsPath();
    prefs = loadPrefs(prefsPath);
    sessionStats = createEmptyStats();
    modelRef = readSuggestionModelRef();
    activeCtx = ctx;
    resetAll();
    if (isInteractiveTui(ctx)) {
      wrapEditorFactory(ctx);
    }
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    activeCtx = ctx;
    if (displayedGhost) requestRender();
  });

  pi.on("before_agent_start", () => {
    resetAll();
  });

  pi.on("turn_start", () => {
    cancelPending();
    clearGhost();
  });

  pi.on("message_end", (event) => {
    if (event.message && typeof event.message === "object" && (event.message as { role?: unknown }).role === "assistant") {
      lastTurnErrored = isAssistantErrorStop(event.message);
    }
  });

  pi.on("agent_settled", (event, ctx) => {
    activeCtx = ctx;
    if (event.aborted || lastTurnErrored) {
      lastTurnErrored = false;
      cancelPending();
      clearGhost();
      return;
    }
    scheduleSuggestion(ctx);
  });

  pi.on("session_before_switch", () => {
    resetAll();
  });

  pi.on("session_tree", () => {
    resetAll();
  });

  pi.on("session_shutdown", () => {
    resetAll();
    activeTui = undefined;
    activeEditor = undefined;
    activeCtx = undefined;
  });
}
