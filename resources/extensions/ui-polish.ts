import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, type KeyId, type TUI } from "@earendil-works/pi-tui";
import { getPromptGlowState } from "./lib/prompt-glow.ts";
import {
  defaultPrefsPath,
  extractLatestThinkingFromBranch,
  extractThinkingFromContent,
  getThinkboxShortcutConfig,
  loadUiPolishPrefs,
  matchThinkingBoxFallbackInput,
  parseThinkingCommandArgs,
  parseToggleMode,
  saveUiPolishPrefs,
  shouldUseSleekToolRenderer,
  SLEEK_TOOLS,
  transformAssistantMarkdown,
  type UiPolishPrefs,
} from "./lib/ui-polish.ts";
import {
  buildHeaderComponent,
  collectHeaderContext,
  createInitialHeaderContext,
  EMPTY_GIT_STATE,
  readGitState,
  type GitHeaderState,
  type HeaderContextSnapshot,
} from "./lib/ui-polish/header.ts";
import {
  buildThinkingBoxComponent,
  type ThinkingScrollState,
  type ThinkingState,
} from "./lib/ui-polish/thinking-box.ts";
import { FullThinkingOverlay } from "./lib/ui-polish/thinking-overlay.ts";
import { renderSleekToolCall, renderSleekToolResult, toolTitleAccentTheme } from "./lib/ui-polish/tool-cards.ts";

const THINKING_WIDGET_KEY = "ui-polish:thinking";
const ACCENT_TITLE_TOOLS = new Set(["exec_command", "write_stdin", "shell_command", "apply_patch"]);

export default function uiPolishExtension(pi: ExtensionAPI) {
  let prefs: UiPolishPrefs = loadUiPolishPrefs(defaultPrefsPath(getAgentDir()));
  let gitState: GitHeaderState = { ...EMPTY_GIT_STATE };
  let sessionReason: string | undefined;
  let lastWorkspaceCwd: string | undefined;
  let headerContext: HeaderContextSnapshot = createInitialHeaderContext();
  let thinkingState: ThinkingState = { text: "", streaming: false };
  const thinkingScroll: ThinkingScrollState = {
    offset: 0,
    maxScroll: 0,
    lastTotalLines: 0,
    lastContentWidth: 0,
  };
  let thinkingWidgetMounted = false;
  let taskLines: string[] = [];
  let fullOverlayOpen = false;
  let activeUiPrompts = 0;
  let activeTui: TUI | undefined;
  let activeThinkingBlockIndex: number | undefined;
  let pendingBlockSeparator = false;
  let thinkingTimer: ReturnType<typeof setInterval> | undefined;
  let requestThinkingRedraw: (() => void) | undefined;
  let requestHeaderRedraw: (() => void) | undefined;
  let unsubscribeFallbackKeys: (() => void) | undefined;
  let lastCtx: ExtensionContext | undefined;

  const resetThinkingScroll = () => {
    thinkingScroll.offset = 0;
    thinkingScroll.maxScroll = 0;
    thinkingScroll.lastTotalLines = 0;
  };

  const resetThinkingStreamTracking = () => {
    activeThinkingBlockIndex = undefined;
    pendingBlockSeparator = false;
  };

  const scrollThinkingBox = (linesUp: number) => {
    if (!prefs.thinkingBox || !thinkingWidgetMounted || thinkingScroll.maxScroll <= 0) return;
    const next = Math.max(0, Math.min(thinkingScroll.offset + linesUp, thinkingScroll.maxScroll));
    if (next !== thinkingScroll.offset) {
      thinkingScroll.offset = next;
      requestThinkingRedraw?.();
    }
  };

  const openFullThinkingOverlay = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI || fullOverlayOpen) return;
    if (!thinkingState.text.trim()) {
      hydrateThinkingFromBranch(ctx);
    }
    if (!thinkingState.text.trim()) {
      ctx.ui.notify("No thinking trace recorded in this branch yet.", "info");
      return;
    }
    fullOverlayOpen = true;
    try {
      const snapshot = { ...thinkingState };
      const level = ctx.thinkingLevel ?? "off";
      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) => new FullThinkingOverlay(tui, theme, keybindings, done, snapshot, level),
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "84%",
            minWidth: 46,
            maxHeight: "86%",
          },
        },
      );
    } finally {
      fullOverlayOpen = false;
    }
  };

  const stopThinkingTimer = () => {
    if (thinkingTimer) {
      clearInterval(thinkingTimer);
      thinkingTimer = undefined;
    }
  };

  const startThinkingTimer = () => {
    if (thinkingTimer) return;
    // When prompt-glow is active, its animation timer already drives TUI redraws in lockstep.
    if (getPromptGlowState()?.active) return;
    thinkingTimer = setInterval(() => {
      if (!thinkingState.streaming || getPromptGlowState()?.active) {
        stopThinkingTimer();
        return;
      }
      requestThinkingRedraw?.();
    }, 60);
    thinkingTimer.unref();
  };

  const syncThinkingWidget = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    const shouldShow = prefs.thinkingBox || (prefs.taskBox && taskLines.length > 0);
    if (!shouldShow) {
      if (thinkingWidgetMounted) {
        ctx.ui.setWidget(THINKING_WIDGET_KEY, undefined);
        thinkingWidgetMounted = false;
        requestThinkingRedraw = undefined;
        activeTui = undefined;
      }
      stopThinkingTimer();
      return;
    }

    if (!thinkingWidgetMounted) {
      ctx.ui.setWidget(
        THINKING_WIDGET_KEY,
        (tui, theme) => {
          activeTui = tui;
          requestThinkingRedraw = () => tui.requestRender();
          return buildThinkingBoxComponent(
            tui,
            theme,
            () => lastCtx ?? ctx,
            () => thinkingState,
            () => prefs.zen,
            thinkingScroll,
            () => {
              void openFullThinkingOverlay(lastCtx ?? ctx);
            },
            () => prefs.taskBox ? taskLines : [],
            () => prefs.thinkingBox,
          );
        },
        { placement: "aboveEditor" },
      );
      thinkingWidgetMounted = true;
    } else {
      requestThinkingRedraw?.();
    }

    if (prefs.thinkingBox && thinkingState.streaming) startThinkingTimer();
    else stopThinkingTimer();
  };

  pi.events.on("kit:checklist", payload => {
    const update = payload as { lines: string[]; claim?: () => void };
    if (!Array.isArray(update?.lines) || !update.lines.every(line => typeof line === "string")) return;
    taskLines = update.lines;
    update.claim?.();
    // Workflow can restore the checklist before our session_start handler runs.
    if (lastCtx) syncThinkingWidget(lastCtx);
  });

  const hydrateThinkingFromBranch = (ctx: ExtensionContext) => {
    resetThinkingScroll();
    resetThinkingStreamTracking();
    try {
      const branch = ctx.sessionManager.getBranch?.() ?? [];
      const latest = extractLatestThinkingFromBranch(
        branch as ReadonlyArray<{ type: string; message?: { role?: string; content?: unknown } }>,
      );
      thinkingState = { text: latest, streaming: false };
    } catch {
      thinkingState = { text: "", streaming: false };
    }
    syncThinkingWidget(ctx);
  };

  const persistPrefs = () => {
    try {
      saveUiPolishPrefs(defaultPrefsPath(getAgentDir()), prefs);
    } catch {
      // ignore persistence errors on read-only environments
    }
  };

  const refreshHeaderContext = (ctx: ExtensionContext, opts: { reason?: string; rescanWorkspace?: boolean } = {}) => {
    if (opts.reason !== undefined) sessionReason = opts.reason;
    const rescanWorkspace = Boolean(opts.rescanWorkspace || lastWorkspaceCwd !== ctx.cwd);
    if (rescanWorkspace) lastWorkspaceCwd = ctx.cwd;
    headerContext = collectHeaderContext(pi, ctx, {
      sessionReason,
      cachedWorkspace: headerContext.workspace,
      rescanWorkspace,
    });
  };

  const installHeader = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    if (!prefs.header) {
      ctx.ui.setHeader(undefined);
      requestHeaderRedraw = undefined;
      return;
    }
    ctx.ui.setHeader((tui, theme) => {
      activeTui = tui;
      requestHeaderRedraw = () => tui.requestRender();
      return buildHeaderComponent(() => lastCtx ?? ctx, theme, () => prefs, () => gitState, () => headerContext);
    });
  };

  const applyZenState = (ctx: ExtensionContext, notify = false) => {
    pi.events.emit("ui-polish:zen", { enabled: prefs.zen });
    if (ctx.mode === "tui") {
      if (prefs.zen) {
        ctx.ui.setToolsExpanded(false);
      }
      requestHeaderRedraw?.();
      requestThinkingRedraw?.();
      if (notify) {
        ctx.ui.notify(
          prefs.zen
            ? "Zen mode enabled — compact tool breadcrumbs, minimal header & footer."
            : "Zen mode disabled — full UI restored.",
          "info",
        );
      }
    }
  };

  const toggleThinkingBox = (ctx: ExtensionContext, target: "on" | "off" | "toggle") => {
    const next = target === "toggle" ? !prefs.thinkingBox : target === "on";
    prefs = { ...prefs, thinkingBox: next };
    persistPrefs();

    if (next && !thinkingState.text.trim()) {
      hydrateThinkingFromBranch(ctx);
    } else {
      syncThinkingWidget(ctx);
    }

    if (ctx.mode === "tui") {
      ctx.ui.notify(next ? "Thinking box shown." : "Thinking box hidden.", "info");
    }
  };

  // 1. Sleek Tool Cards (Typographic tree rows for built-in, MCP, and plain extension tools)
  pi.registerToolRenderer((toolName, next) => {
    const existing = SLEEK_TOOLS.has(toolName) ? undefined : next();
    if (!shouldUseSleekToolRenderer(toolName, existing)) {
      if (ACCENT_TITLE_TOOLS.has(toolName) && existing?.renderCall) {
        const renderCall = existing.renderCall;
        return {
          ...existing,
          renderCall(args, theme, context) {
            return renderCall(args, toolTitleAccentTheme(theme), context);
          },
        };
      }
      return existing;
    }
    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        return renderSleekToolCall(toolName, args as Record<string, unknown> | undefined, theme, context);
      },
      renderResult(result, options, theme, context) {
        return renderSleekToolResult(
          toolName,
          // AgentToolResult content is (TextContent | ImageContent)[]; the summarizer reads it as plain records.
          result as unknown as { content?: ReadonlyArray<Record<string, unknown>>; details?: unknown },
          options,
          theme,
          context,
          () => prefs.zen,
        );
      },
    };
  });

  // 5. Richer Assistant Markdown
  pi.registerMarkdownTransformer(
    (markdown, { messageType }) => {
      if (messageType === "assistant-thinking") return markdown;
      return transformAssistantMarkdown(markdown);
    },
    { messageTypes: ["assistant", "custom", "summary"] },
  );

  // 3. Clean Startup / Session Header + sync initial Zen & Thinking Box state
  pi.on("session_start", (event, ctx) => {
    stopThinkingTimer();
    resetThinkingStreamTracking();
    activeUiPrompts = 0;
    fullOverlayOpen = false;
    activeTui = undefined;
    lastCtx = ctx;
    prefs = loadUiPolishPrefs(defaultPrefsPath(getAgentDir()));
    thinkingWidgetMounted = false;
    requestThinkingRedraw = undefined;
    requestHeaderRedraw = undefined;
    if (ctx.mode === "tui") {
      // Suppress Pi's inline "Thinking..." placeholder since the Thinking Box shows it.
      ctx.ui.setHiddenThinkingLabel("");

      // Fallback for terminals where Pi's matchesKey does not recognize Alt/Option+T/K/J
      // (macOS Option dead-key glyphs †/˚/∆, or legacy ESC+key under Kitty protocol such as
      // Windows Terminal 1.25+ over WSL2/ConPTY).
      unsubscribeFallbackKeys?.();
      unsubscribeFallbackKeys = undefined;
      if (typeof ctx.ui.onTerminalInput === "function") {
        unsubscribeFallbackKeys = ctx.ui.onTerminalInput((data) => {
          if (fullOverlayOpen || activeUiPrompts > 0 || activeTui?.hasOverlay?.()) {
            return undefined;
          }
          const action = matchThinkingBoxFallbackInput(data, {
            platform: process.platform,
            matchesKey,
          });
          if (action === "toggle") {
            toggleThinkingBox(lastCtx ?? ctx, "toggle");
            return { consume: true };
          }
          if (action === "scrollUp") {
            if (prefs.thinkingBox && thinkingWidgetMounted && thinkingScroll.maxScroll > 0) {
              scrollThinkingBox(3);
              return { consume: true };
            }
          }
          if (action === "scrollDown") {
            if (prefs.thinkingBox && thinkingWidgetMounted && thinkingScroll.maxScroll > 0) {
              scrollThinkingBox(-3);
              return { consume: true };
            }
          }
          return undefined;
        });
      }
    }
    refreshHeaderContext(ctx, { reason: event.reason, rescanWorkspace: true });
    installHeader(ctx);
    applyZenState(ctx, false);
    hydrateThinkingFromBranch(ctx);

    if (ctx.mode === "tui") {
      void readGitState(ctx.cwd).then((nextGit) => {
        gitState = nextGit;
        requestHeaderRedraw?.();
      });
    }
  });

  pi.on("ui_prompt_start", () => {
    activeUiPrompts += 1;
  });

  pi.on("ui_prompt_end", () => {
    activeUiPrompts = Math.max(0, activeUiPrompts - 1);
  });

  pi.on("session_tree", (_event, ctx) => {
    lastCtx = ctx;
    refreshHeaderContext(ctx);
    hydrateThinkingFromBranch(ctx);
    requestHeaderRedraw?.();
  });

  pi.on("session_info_changed", (_event, ctx) => {
    lastCtx = ctx;
    refreshHeaderContext(ctx);
    requestHeaderRedraw?.();
  });

  pi.on("model_select", (_event, ctx) => {
    lastCtx = ctx;
    requestHeaderRedraw?.();
    requestThinkingRedraw?.();
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    lastCtx = ctx;
    requestHeaderRedraw?.();
    requestThinkingRedraw?.();
  });

  // Live thinking box stream tracking
  pi.on("message_update", (event, ctx) => {
    lastCtx = ctx;
    if (ctx.mode !== "tui") return;
    const ev = event.assistantMessageEvent;
    if (!ev) return;

    if (ev.type === "thinking_start") {
      if (!thinkingState.streaming) resetThinkingScroll();
      const content = (event.message as { content?: unknown }).content;
      const existing = extractThinkingFromContent(content);
      const currentBlock = Array.isArray(content)
        ? (content[ev.contentIndex] as { thinking?: unknown } | undefined)
        : undefined;
      const currentBlockHasText =
        typeof currentBlock?.thinking === "string" && currentBlock.thinking.trim().length > 0;
      activeThinkingBlockIndex = ev.contentIndex;
      pendingBlockSeparator = existing.length > 0 && !currentBlockHasText;
      thinkingState = {
        text: existing,
        streaming: true,
        startedAt: thinkingState.streaming && thinkingState.startedAt ? thinkingState.startedAt : Date.now(),
        durationMs: undefined,
      };
      syncThinkingWidget(ctx);
      return;
    }

    if (ev.type === "thinking_delta") {
      let nextText: string;
      if (typeof ev.delta === "string" && ev.delta.length > 0) {
        const switchedBlock =
          activeThinkingBlockIndex !== undefined &&
          ev.contentIndex !== activeThinkingBlockIndex &&
          thinkingState.text.length > 0;
        const separator = (pendingBlockSeparator || switchedBlock) && thinkingState.text.length > 0 ? "\n\n" : "";
        pendingBlockSeparator = false;
        activeThinkingBlockIndex = ev.contentIndex;
        nextText = `${thinkingState.text}${separator}${ev.delta}`;
      } else {
        const fromMessage = extractThinkingFromContent((event.message as { content?: unknown }).content);
        nextText = fromMessage || thinkingState.text;
      }
      thinkingState = {
        text: nextText,
        streaming: true,
        startedAt: thinkingState.startedAt ?? Date.now(),
        durationMs: undefined,
      };
      // The shared animation timer will draw the latest accumulated text.
      if (thinkingWidgetMounted && getPromptGlowState()?.active) return;
      syncThinkingWidget(ctx);
      return;
    }

    if (ev.type === "thinking_end") {
      resetThinkingStreamTracking();
      const fromMessage = extractThinkingFromContent((event.message as { content?: unknown }).content);
      const nextText = fromMessage || ev.content || thinkingState.text;
      thinkingState = {
        text: nextText,
        streaming: false,
        startedAt: thinkingState.startedAt,
        durationMs:
          thinkingState.startedAt != null ? Math.max(0, Date.now() - thinkingState.startedAt) : thinkingState.durationMs,
      };
      syncThinkingWidget(ctx);
    }
  });

  pi.on("message_end", (event, ctx) => {
    lastCtx = ctx;
    if (ctx.mode !== "tui") return;
    const msg = event.message as { role?: string; content?: unknown };
    if (msg.role !== "assistant") return;
    resetThinkingStreamTracking();
    const extracted = extractThinkingFromContent(msg.content);
    if (extracted) {
      thinkingState = {
        text: extracted,
        streaming: false,
        startedAt: thinkingState.startedAt,
        durationMs:
          thinkingState.streaming && thinkingState.startedAt != null
            ? Math.max(0, Date.now() - thinkingState.startedAt)
            : thinkingState.durationMs,
      };
      syncThinkingWidget(ctx);
    } else if (thinkingState.streaming) {
      thinkingState = { ...thinkingState, streaming: false };
      syncThinkingWidget(ctx);
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    lastCtx = ctx;
    if (ctx.mode !== "tui") return;
    resetThinkingStreamTracking();
    if (thinkingState.streaming) {
      thinkingState = {
        ...thinkingState,
        streaming: false,
        durationMs:
          thinkingState.startedAt != null ? Math.max(0, Date.now() - thinkingState.startedAt) : thinkingState.durationMs,
      };
      syncThinkingWidget(ctx);
    }
    void readGitState(ctx.cwd).then((nextGit) => {
      if (
        nextGit.branch !== gitState.branch ||
        nextGit.dirty !== gitState.dirty ||
        nextGit.changedCount !== gitState.changedCount ||
        nextGit.ahead !== gitState.ahead ||
        nextGit.behind !== gitState.behind
      ) {
        gitState = nextGit;
        requestHeaderRedraw?.();
      }
    });
  });

  // Togglable Thinking Box command (/thinkbox) + cross-platform & macOS shortcuts
  const toggleShortcutHandler = (ctx: ExtensionContext) => {
    lastCtx = ctx;
    toggleThinkingBox(ctx, "toggle");
  };
  const scrollUpShortcutHandler = (ctx: ExtensionContext) => {
    lastCtx = ctx;
    scrollThinkingBox(3);
  };
  const scrollDownShortcutHandler = (ctx: ExtensionContext) => {
    lastCtx = ctx;
    scrollThinkingBox(-3);
  };

  const thinkboxShortcuts = getThinkboxShortcutConfig();
  const shortcutBindings: ReadonlyArray<readonly [KeyId, string, (ctx: ExtensionContext) => void]> = [
    [thinkboxShortcuts.togglePrimaryKey, "Toggle the model thinking box", toggleShortcutHandler],
    ["alt+shift+t", "Toggle the model thinking box (Alt+Shift)", toggleShortcutHandler],
    ["alt+t", "Toggle the model thinking box (Alt)", toggleShortcutHandler],
    ["ctrl+shift+k", "Scroll thinking box up", scrollUpShortcutHandler],
    ["alt+shift+k", "Scroll thinking box up (Alt+Shift)", scrollUpShortcutHandler],
    ["alt+k", "Scroll thinking box up (Alt)", scrollUpShortcutHandler],
    ["ctrl+shift+j", "Scroll thinking box down", scrollDownShortcutHandler],
    ["alt+shift+j", "Scroll thinking box down (Alt+Shift)", scrollDownShortcutHandler],
    ["alt+j", "Scroll thinking box down (Alt)", scrollDownShortcutHandler],
  ];
  for (const [key, description, handler] of shortcutBindings) {
    pi.registerShortcut(key, { description, handler });
  }

  pi.registerCommand("thinkbox", {
    description: "Toggle the live model thinking box or inspect full thinking trace",
    getArgumentCompletions(prefix: string) {
      const query = prefix.trim().toLowerCase();
      if (query.includes(" ")) return null;
      const shortcutLabel = thinkboxShortcuts.toggleCommandLabel;
      const items = [
        { value: "toggle", label: "toggle", description: `Show or hide the thinking box (${shortcutLabel})` },
        { value: "on", label: "on", description: "Show the live thinking box" },
        { value: "off", label: "off", description: "Hide the live thinking box" },
        { value: "full", label: "full", description: "Open full scrollable thinking trace" },
        { value: "clear", label: "clear", description: "Clear current thinking box text" },
      ].filter((item) => item.value.startsWith(query));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      lastCtx = ctx;
      const action = parseThinkingCommandArgs(args);
      if (!action) {
        ctx.ui.notify("Usage: /thinkbox [on|off|toggle|full|clear]", "warning");
        return;
      }

      if (action === "clear") {
        resetThinkingScroll();
        resetThinkingStreamTracking();
        thinkingState = { text: "", streaming: false };
        syncThinkingWidget(ctx);
        ctx.ui.notify("Thinking box cleared.", "info");
        return;
      }

      if (action === "full") {
        await openFullThinkingOverlay(ctx);
        return;
      }

      toggleThinkingBox(ctx, action);
    },
  });

  // 6. Compact / Zen Mode Toggle (/zen)
  pi.registerCommand("taskbox", {
    description: "Show or hide the task panel without clearing the checklist",
    getArgumentCompletions(prefix) {
      const items = ["on", "off", "toggle"].filter(value => value.startsWith(prefix.trim().toLowerCase()))
        .map(value => ({ value, label: value }));
      return items.length ? items : null;
    },
    async handler(args, ctx) {
      const mode = parseToggleMode(args);
      if (!mode) return ctx.ui.notify("Usage: /taskbox [on|off|toggle]", "warning");
      lastCtx = ctx;
      prefs = { ...prefs, taskBox: mode === "toggle" ? !prefs.taskBox : mode === "on" };
      persistPrefs();
      syncThinkingWidget(ctx);
      ctx.ui.notify(prefs.taskBox ? "Taskbox enabled for open tasks." : "Taskbox hidden.", "info");
    },
  });

  pi.registerCommand("zen", {
    description: "Toggle distraction-free Zen mode (minimal footer, header, and 1-line tool cards)",
    getArgumentCompletions(prefix: string) {
      const query = prefix.trim().toLowerCase();
      if (query.includes(" ")) return null;
      const items = [
        { value: "on", label: "on", description: "Enable compact Zen mode" },
        { value: "off", label: "off", description: "Restore full UI" },
        { value: "toggle", label: "toggle", description: "Flip Zen mode" },
      ].filter((item) => item.value.startsWith(query));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      lastCtx = ctx;
      const mode = parseToggleMode(args);
      if (!mode) {
        ctx.ui.notify("Usage: /zen [on|off|toggle]", "warning");
        return;
      }
      prefs = { ...prefs, zen: mode === "toggle" ? !prefs.zen : mode === "on" };
      persistPrefs();
      applyZenState(ctx, true);
    },
  });

  // Optional toggle for the custom header (/header)
  pi.registerCommand("header", {
    description: "Toggle the custom framed session header (or restore Pi's built-in header)",
    getArgumentCompletions(prefix: string) {
      const query = prefix.trim().toLowerCase();
      if (query.includes(" ")) return null;
      const items = [
        { value: "on", label: "on", description: "Show custom framed header" },
        { value: "off", label: "off", description: "Restore Pi's built-in header" },
        { value: "toggle", label: "toggle", description: "Switch header style" },
      ].filter((item) => item.value.startsWith(query));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      lastCtx = ctx;
      const mode = parseToggleMode(args);
      if (!mode) {
        ctx.ui.notify("Usage: /header [on|off|toggle]", "warning");
        return;
      }
      prefs = { ...prefs, header: mode === "toggle" ? !prefs.header : mode === "on" };
      persistPrefs();
      installHeader(ctx);
      ctx.ui.notify(
        prefs.header ? "Custom session header enabled." : "Built-in Pi header restored.",
        "info",
      );
    },
  });

  // Keep reference clean on shutdown
  pi.on("session_shutdown", () => {
    stopThinkingTimer();
    resetThinkingStreamTracking();
    activeUiPrompts = 0;
    fullOverlayOpen = false;
    activeTui = undefined;
    unsubscribeFallbackKeys?.();
    unsubscribeFallbackKeys = undefined;
    thinkingWidgetMounted = false;
    requestThinkingRedraw = undefined;
    requestHeaderRedraw = undefined;
    lastCtx = undefined;
    taskLines = [];
  });
}
