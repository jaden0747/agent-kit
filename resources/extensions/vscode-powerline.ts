import { estimateTokens, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import { CachepointIdleTracker } from "./lib/cachepoint-idle.ts";
import { completionAlerts } from "./lib/completion.ts";
import { dashboard } from "./lib/dashboard.ts";
import { PowerlineFooterController } from "./lib/powerline/footer.ts";
import {
  ActiveQuotaController,
  detectConfiguredQuotaProviders,
  isActiveQuotaProvider,
  isFastHttpQuotaProvider,
  quotaPollIntervalMs,
  type ActiveQuotaProvider,
} from "./lib/powerline/quota-fetcher.ts";
import {
  defaultQuotaCachePath,
  defaultQuotaPrefsPath,
  loadQuotaCache,
  loadQuotaPrefs,
  QuotaTracker,
  saveQuotaCache,
  saveQuotaPrefs,
} from "./lib/powerline/quota-tracker.ts";
import {
  collectTotals,
  compactionSettings,
  extractChunkUsage,
  formatActiveToolsLabel,
  type GitDiffCounts,
  type PendingUsageSnapshot,
  parseGitNumstat,
  selectedModel,
} from "./lib/powerline/session-context.ts";
import { type Activity, type GlowMode, installGlow, toolActivity } from "./lib/prompt-glow.ts";
import { type AntigravityGroupKey, headerQuota, streamQuota, type Quota } from "./lib/quota.ts";
import { RunMetrics } from "./lib/run-metrics.ts";
import { forecast } from "./lib/session-stats.ts";
import { type Outcome, parseVimMode, type VimMode } from "./lib/statusline.ts";
import { defaultPrefsPath, loadUiPolishPrefs, parseToggleMode } from "./lib/ui-polish.ts";

const GLOW_RATES = { low: 12.5, high: 20 } as const;
const DOUBLE_CTRL_C_MS = 500;
type GlowRateName = keyof typeof GLOW_RATES;

type GlowDemoStep = {
  key: string;
  label: string;
  mode: GlowMode;
  insertMode?: boolean;
  durationMs: number;
  oneShot?: boolean;
  summary: string;
};

const GLOW_DEMO_STEPS: readonly GlowDemoStep[] = [
  { key: "thinking", label: "THINKING", mode: "THINKING", durationMs: 3600, summary: "Apple Intelligence liquid mesh" },
  { key: "generating", label: "GENERATING", mode: "GENERATING", durationMs: 3200, summary: "sky-blue → cyan stream" },
  { key: "tools", label: "TOOLS", mode: "TOOLS", durationMs: 3200, summary: "amber + teal dual comet" },
  { key: "compacting", label: "COMPACTING", mode: "COMPACTING", durationMs: 3200, summary: "Apple Intelligence inward bloom" },
  { key: "background", label: "BACKGROUND", mode: "BACKGROUND", durationMs: 3600, summary: "slow slate-cyan pulse" },
  { key: "complete", label: "COMPLETE", mode: "COMPLETE", durationMs: 1500, oneShot: true, summary: "outward mint sheen" },
  { key: "error", label: "ERROR", mode: "ERROR", durationMs: 1500, oneShot: true, summary: "outward coral sheen" },
  { key: "idle", label: "IDLE", mode: "READY", insertMode: true, durationMs: 3200, summary: "subtle resting highlight" },
];

const GLOW_DEMO_USAGE = `Usage: /glow-demo [${GLOW_DEMO_STEPS.map((s) => s.key).join("|")}|stop]`;

export default function vscodePowerline(pi: ExtensionAPI) {
  let activity: Activity = "READY";
  let glow: ReturnType<typeof installGlow>;
  let glowRate: GlowRateName = "high";
  let metrics: RunMetrics | undefined;
  let alerts: ReturnType<typeof completionAlerts>;
  let outcome: Outcome | undefined;
  let vimMode: VimMode | undefined;
  let lastNormalCtrlCAt = 0;
  let running = false;
  let waiting = false;
  let generating = false;
  let failed = false;
  let dirty = false;
  let diff: GitDiffCounts | undefined;
  let gitRevision = 0;
  let compacting: AbortSignal | undefined;
  let fallbackTimer: ReturnType<typeof setInterval> | undefined;
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let quotaPollTimer: ReturnType<typeof setInterval> | undefined;
  let quotaPollProvider: string | undefined;
  let passiveQuotaSeenThisTurn = false;
  let demoTimer: ReturnType<typeof setTimeout> | undefined;
  let demoActive = false;
  let demoCompacting = false;
  let showQuota = loadQuotaPrefs(defaultQuotaPrefsPath(getAgentDir())).showQuota;
  let zenMode = loadUiPolishPrefs(defaultPrefsPath(getAgentDir())).zen;
  let cachepointLoaded = false;
  let pendingInput = 0;
  let pendingOutput = 0;

  const subagents = new Set<string>();
  const activeTools = new Map<string, string>();
  const subscriptions: Array<() => void> = [];
  const idle = new CachepointIdleTracker();
  const quotaTracker = new QuotaTracker();
  const activeQuota = new ActiveQuotaController({
    getAgentDir,
    events: pi.events,
    exec: (command, args, options) => pi.exec(command, args, options).catch(() => undefined),
  });
  const footer = new PowerlineFooterController();

  const requestRender = () => footer.requestRender();

  pi.events.on("ui-polish:zen", (payload: unknown) => {
    const next = Boolean((payload as { enabled?: boolean } | undefined)?.enabled);
    if (next !== zenMode) {
      zenMode = next;
      requestRender();
    }
  });

  let lastSavedCacheJson = "";

  function persistQuotaCache() {
    try {
      const snapshots = quotaTracker.exportSnapshots();
      if (!Object.keys(snapshots).length) return;
      const serialized = JSON.stringify(snapshots);
      if (serialized === lastSavedCacheJson) return;
      saveQuotaCache(defaultQuotaCachePath(getAgentDir()), snapshots);
      lastSavedCacheJson = serialized;
    } catch {
      // Ignore cache write errors; in-memory tracker remains authoritative.
    }
  }

  function hydrateQuotaCache() {
    const snapshots = loadQuotaCache(defaultQuotaCachePath(getAgentDir()));
    if (quotaTracker.hydrate(snapshots, requestRender)) {
      lastSavedCacheJson = JSON.stringify(quotaTracker.exportSnapshots());
    }
  }

  function updateQuota(provider: string | undefined, windows: Quota[], model?: { id?: string; name?: string }) {
    if (!windows.length) return;
    activeQuota.markFresh(provider, model);
    quotaTracker.update(provider, windows, footer.isAttached ? requestRender : undefined, {
      model,
      notify: footer.isAttached,
    });
    persistQuotaCache();
  }

  function applyActiveQuotaResult(
    ctx: ExtensionContext,
    provider: ActiveQuotaProvider,
    windows: Quota[],
    allGroups?: Partial<Record<AntigravityGroupKey, Quota[]>>,
  ) {
    const activeModel = selectedModel(ctx);
    const isCurrentProvider = activeModel?.provider === provider;
    const renderFn = footer.isAttached ? requestRender : undefined;
    if (allGroups && (provider === "antigravity-acp" || provider === "google-antigravity")) {
      quotaTracker.updateGroupSnapshots(provider, allGroups, renderFn, { notify: isCurrentProvider && footer.isAttached });
    } else if (windows.length) {
      quotaTracker.update(provider, windows, renderFn, {
        model: isCurrentProvider ? activeModel : undefined,
        notify: isCurrentProvider && footer.isAttached,
      });
    } else {
      return;
    }
    persistQuotaCache();
  }

  function refreshActiveQuota(
    ctx: ExtensionContext,
    opts?: { force?: boolean; ignoreHidden?: boolean },
  ): Promise<Quota[]> {
    if (ctx.mode !== "tui") return Promise.resolve([]);
    if (!showQuota && !opts?.ignoreHidden) return Promise.resolve([]);
    const model = selectedModel(ctx);
    if (!model || !isActiveQuotaProvider(model.provider)) return Promise.resolve([]);
    return activeQuota.refresh(
      { provider: model.provider, model: { id: model.id, name: model.name } },
      (provider, windows, allGroups) => applyActiveQuotaResult(ctx, provider, windows, allGroups),
      { force: opts?.force },
    );
  }

  function prewarmQuotas(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui" || !showQuota) return Promise.resolve();
    const providers = detectConfiguredQuotaProviders(getAgentDir());
    if (!providers.length) return Promise.resolve();
    return activeQuota.prewarm(
      providers,
      (provider, windows, allGroups) => applyActiveQuotaResult(ctx, provider, windows, allGroups),
      { excludeProvider: selectedModel(ctx)?.provider },
    );
  }

  function stopQuotaPollTimer() {
    if (quotaPollTimer) {
      clearInterval(quotaPollTimer);
      quotaPollTimer = undefined;
    }
    quotaPollProvider = undefined;
  }

  function syncQuotaPollTimer(ctx: ExtensionContext) {
    const provider = ctx.mode === "tui" && showQuota && footer.isAttached ? selectedModel(ctx)?.provider : undefined;
    const intervalMs = quotaPollIntervalMs(provider);
    if (!provider || !intervalMs) {
      stopQuotaPollTimer();
      return;
    }
    if (quotaPollTimer && quotaPollProvider === provider) return;
    stopQuotaPollTimer();
    quotaPollProvider = provider;
    quotaPollTimer = setInterval(() => {
      if (!showQuota || !footer.isAttached || running || compacting) return;
      void refreshActiveQuota(ctx);
    }, intervalMs);
    quotaPollTimer.unref();
  }

  function stopIdleTimer() {
    if (!idleTimer) return;
    clearInterval(idleTimer);
    idleTimer = undefined;
  }

  function syncIdleTimer() {
    if (idle.shouldTick(running, !!compacting) && footer.isAttached) {
      if (!idleTimer) {
        idleTimer = setInterval(requestRender, 1000);
        idleTimer.unref();
      }
    } else {
      stopIdleTimer();
    }
  }

  function stopCompaction() {
    if (!compacting) return;
    compacting.removeEventListener("abort", stopCompaction);
    compacting = undefined;
    clearInterval(fallbackTimer);
    fallbackTimer = undefined;
    glow?.(activity === "ERROR" ? "READY" : activity);
    syncIdleTimer();
    requestRender();
  }

  function syncToolLabel() {
    glow?.setToolLabel(formatActiveToolsLabel([...activeTools.values()]));
  }

  function stopGlowDemo(opts?: { restore?: boolean; notifyCtx?: ExtensionContext; message?: string }): boolean {
    if (demoTimer) {
      clearTimeout(demoTimer);
      demoTimer = undefined;
    }
    if (!demoActive) return false;
    demoActive = false;
    demoCompacting = false;
    glow?.setInsertMode(vimMode === "insert");
    syncToolLabel();
    if (opts?.restore !== false) {
      glow?.(compacting ? "COMPACTING" : activity === "ERROR" ? "READY" : activity);
    }
    requestRender();
    if (opts?.notifyCtx && opts.message) {
      opts.notifyCtx.ui.notify(opts.message, "info");
    }
    return true;
  }

  function applyGlowDemoStep(step: GlowDemoStep) {
    if (!glow) return;
    demoCompacting = step.mode === "COMPACTING";
    if (step.insertMode) {
      glow("READY");
      glow.setInsertMode(true);
    } else {
      glow.setInsertMode(vimMode === "insert");
      if (step.mode === "TOOLS") glow.setToolLabel("Previewing glow");
      else syncToolLabel();
      if (step.oneShot) glow("READY");
      glow(step.mode);
    }
    requestRender();
  }

  function updateActivity() {
    const next: Activity = waiting
      ? "WAITING"
      : !running && subagents.size
        ? "BACKGROUND"
        : !running
          ? failed ? "ERROR" : "READY"
          : activeTools.size
            ? "TOOLS"
            : generating ? "GENERATING" : "THINKING";
    if (activity === next) return;
    activity = next;
    if (!compacting && !demoActive) glow?.(next);
    requestRender();
  }

  async function refreshDirty() {
    const revision = ++gitRevision;
    const runGit = (args: string[]) => pi.exec("git", args, { timeout: 2500 }).catch(() => undefined);
    const [status, changes] = await Promise.all([
      runGit(["status", "--porcelain", "--untracked-files=normal"]),
      runGit(["diff", "--no-ext-diff", "--numstat", "-z", "HEAD", "--"]),
    ]);
    if (revision !== gitRevision) return;
    dirty = status?.code === 0 && status.stdout.length > 0;
    diff = changes?.code === 0 ? parseGitNumstat(changes.stdout) : undefined;
    requestRender();
  }

  function trackSubagentRun(payload: unknown, started?: boolean) {
    if (!payload || typeof payload !== "object" || !("id" in payload) || typeof payload.id !== "string") return;
    const active = started ?? ("status" in payload && payload.status === "started");
    if (active) subagents.add(payload.id);
    else subagents.delete(payload.id);
    updateActivity();
    requestRender();
  }

  function applyPendingUsage(usage?: PendingUsageSnapshot, exact = false): boolean {
    if (!usage) return false;
    const reportedIn = usage.input ?? 0;
    const reportedOut = usage.output ?? 0;
    const nextIn = exact && reportedIn > 0 ? reportedIn : Math.max(pendingInput, reportedIn);
    const nextOut = exact && reportedOut > 0 ? reportedOut : Math.max(pendingOutput, reportedOut);
    if (nextIn === pendingInput && nextOut === pendingOutput) return false;
    pendingInput = nextIn;
    pendingOutput = nextOut;
    return true;
  }

  function enableGlow(ctx: ExtensionContext) {
    if (ctx.mode !== "tui" || glow || !selectedModel(ctx)) return;
    glow = installGlow(ctx, GLOW_RATES[glowRate]);
    glow?.setInsertMode(vimMode === "insert");
    if (glow) {
      ctx.ui.setWorkingIndicator({ frames: ["✻"] });
      pi.events.emit("prompt-glow:installed", { ctx });
    }
  }

  pi.registerCommand?.("glow-fps", {
    description: "Show or set prompt glow FPS (low or high, until reload)",
    async handler(args, ctx) {
      const rate = args.trim().toLowerCase();
      if (rate === "low" || rate === "high") {
        glowRate = rate;
        glow?.setFps(GLOW_RATES[rate]);
      } else if (rate) {
        return ctx.ui.notify("Usage: /glow-fps [low|high]", "warning");
      }
      ctx.ui.notify(`Prompt glow: ${glowRate} (${GLOW_RATES[glowRate]} FPS)`, "info");
    },
  });

  pi.registerCommand?.("glow-demo", {
    description: "Preview prompt & thinking box border glow animations (all modes or a single mode)",
    getArgumentCompletions(prefix: string) {
      const query = prefix.trim().toLowerCase();
      if (query.includes(" ")) return null;
      const items = [
        ...GLOW_DEMO_STEPS.map((step) => ({
          value: step.key,
          label: step.key,
          description: `${step.label} — ${step.summary}`,
        })),
        { value: "stop", label: "stop", description: "Stop an active glow animation preview" },
      ].filter((item) => item.value.startsWith(query));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      const arg = args.trim().toLowerCase();
      if (arg === "stop") {
        if (!stopGlowDemo({ notifyCtx: ctx, message: "Glow demo stopped" })) {
          ctx.ui.notify("Glow demo is not running", "info");
        }
        return;
      }

      if (!arg && demoActive) {
        stopGlowDemo({ notifyCtx: ctx, message: "Glow demo stopped" });
        return;
      }

      if (ctx.mode !== "tui") {
        ctx.ui.notify("Glow demo is only available in TUI mode.", "warning");
        return;
      }
      if (running || compacting) {
        ctx.ui.notify("Wait for the current run to finish before starting /glow-demo.", "warning");
        return;
      }
      if (!glow) enableGlow(ctx);
      if (!glow) {
        ctx.ui.notify("Prompt glow is not active in this session.", "warning");
        return;
      }

      if (arg) {
        const step = GLOW_DEMO_STEPS.find((item) => item.key === arg);
        if (!step) {
          ctx.ui.notify(GLOW_DEMO_USAGE, "warning");
          return;
        }
        stopGlowDemo({ restore: false });
        demoActive = true;
        applyGlowDemoStep(step);
        if (step.oneShot) {
          ctx.ui.notify(`Glow demo: ${step.label} (${step.summary})`, "info");
          demoTimer = setTimeout(() => {
            stopGlowDemo();
          }, step.durationMs);
          demoTimer.unref();
        } else {
          ctx.ui.notify(`Glow demo: ${step.label} (${step.summary}) · /glow-demo stop to end`, "info");
        }
        return;
      }

      stopGlowDemo({ restore: false });
      demoActive = true;
      const runStep = (index: number) => {
        if (!demoActive || !glow) return;
        const step = GLOW_DEMO_STEPS[index];
        if (!step) {
          stopGlowDemo({ notifyCtx: ctx, message: "Glow demo finished" });
          return;
        }
        applyGlowDemoStep(step);
        ctx.ui.notify(
          `Glow demo [${index + 1}/${GLOW_DEMO_STEPS.length}]: ${step.label} — ${step.summary}`,
          "info",
        );
        demoTimer = setTimeout(() => runStep(index + 1), step.durationMs);
        demoTimer.unref();
      };
      runStep(0);
    },
  });

  pi.registerCommand?.("toggle-quota", {
    description: "Show or hide provider quota windows in the footer (persisted across restarts)",
    getArgumentCompletions(prefix: string) {
      const query = prefix.trim().toLowerCase();
      if (query.includes(" ")) return null;
      const items = [
        { value: "on", label: "on", description: "Show provider quotas in the footer" },
        { value: "off", label: "off", description: "Hide provider quotas in the footer" },
      ].filter((item) => item.value.startsWith(query));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      const mode = parseToggleMode(args);
      if (!mode) {
        ctx.ui.notify("Usage: /toggle-quota [on|off]", "warning");
        return;
      }
      showQuota = mode === "toggle" ? !showQuota : mode === "on";
      try {
        saveQuotaPrefs(defaultQuotaPrefsPath(getAgentDir()), { showQuota });
      } catch {
        // Ignore persistence failures; still apply for the active session.
      }
      if (showQuota) {
        hydrateQuotaCache();
        const model = selectedModel(ctx);
        void refreshActiveQuota(ctx, { force: !quotaTracker.has(model?.provider, model) });
        void prewarmQuotas(ctx);
        syncQuotaPollTimer(ctx);
      } else {
        stopQuotaPollTimer();
        activeQuota.invalidate();
      }
      requestRender();
      ctx.ui.notify(`Footer quotas ${showQuota ? "enabled" : "hidden"}`, "info");
    },
  });

  pi.registerCommand?.("auto-compact", {
    description: "Toggle five-minute idle compaction for providers outside Cachepoint (on/off, this session)",
    async handler(args, ctx) {
      const enabled = idle.fallback.toggle(args.trim().toLowerCase());
      if (enabled === undefined) return ctx.ui.notify("Usage: /auto-compact [on|off]", "warning");
      requestRender();
      ctx.ui.notify(
        `Five-minute idle fallback ${enabled ? "on for future replies" : "off"} · Cachepoint and Pi thresholds unchanged`,
        "info",
      );
    },
  });

  pi.registerCommand?.("dashboard", {
    description: "Show session usage, timing, quota and context estimates",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") return;
      const stats = collectTotals(ctx);
      const model = selectedModel(ctx);
      if (model && isActiveQuotaProvider(model.provider)) {
        if (!quotaTracker.has(model.provider, model)) {
          await Promise.race([
            refreshActiveQuota(ctx, { force: true, ignoreHidden: true }),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 1500);
              timer.unref();
            }),
          ]);
        } else {
          void refreshActiveQuota(ctx, { ignoreHidden: true });
        }
      }
      const settings = compactionSettings(ctx.cwd, ctx.isProjectTrusted());
      await dashboard(ctx, {
        model: model && `${model.provider}/${model.id}`,
        stats,
        diff,
        auto: settings.enabled,
        turnsLeft: model && !compacting ? forecast(stats.growth, ctx.getContextUsage(), settings) : undefined,
        firstTokenMs: metrics?.firstTokenMs,
        quotas: quotaTracker.forProvider(model?.provider, model),
      });
    },
  });

  pi.on("session_before_compact", ({ signal }, ctx) => {
    if (ctx.mode !== "tui" || signal.aborted) return;
    stopGlowDemo({ restore: false });
    idle.fallback.cancel();
    stopCompaction();
    stopIdleTimer();
    compacting = signal;
    signal.addEventListener("abort", stopCompaction, { once: true });
    if (glow) {
      glow("COMPACTING");
    } else {
      // Another extension owns the editor; animate just the footer.
      fallbackTimer = setInterval(requestRender, 50);
      fallbackTimer.unref();
    }
    requestRender();
  });

  pi.on("session_compact", ({ compactionEntry }, ctx) => {
    idle.clear();
    const details = compactionEntry?.details;
    if (details && typeof details === "object" && "extension" in details && details.extension === "pi-cachepoint") {
      // Match Pi's own post-compaction estimate (not included in session_compact).
      const messages = ctx.sessionManager.buildSessionProjection?.().messages;
      const after = messages?.reduce((sum, message) => sum + estimateTokens(message), 0);
      idle.onCompacted(compactionEntry.tokensBefore, after);
      metrics = undefined;
      outcome = undefined;
    }
    stopIdleTimer();
    stopCompaction();
    requestRender();
  });

  pi.on("session_compact_failed", () => {
    idle.clear();
    stopCompaction();
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    stopGlowDemo();
    stopQuotaPollTimer();
    showQuota = loadQuotaPrefs(defaultQuotaPrefsPath(getAgentDir())).showQuota;
    activeQuota.invalidate();
    activeQuota.clearCache();
    quotaTracker.clear();
    if (showQuota) hydrateQuotaCache();
    alerts?.dispose();
    alerts = completionAlerts();
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    subagents.clear();
    // Keep Pi's native editor and submit handler untouched during initial login.
    enableGlow(ctx);
    lastNormalCtrlCAt = 0;
    subscriptions.push(
      pi.events.on("task:subagent:lifecycle", (payload) => trackSubagentRun(payload)),
      pi.events.on("subagent:async-started", (payload) => trackSubagentRun(payload, true)),
      pi.events.on("subagent:async-complete", (payload) => trackSubagentRun(payload, false)),
      pi.events.on("vimify:ModeChanged", (payload) => {
        const next = parseVimMode(payload);
        if (!next || next === vimMode) return;
        vimMode = next;
        if (next !== "normal") lastNormalCtrlCAt = 0;
        if (demoActive || !glow?.setInsertMode(next === "insert")) requestRender();
      }),
    );
    if (typeof ctx.ui.onTerminalInput === "function") {
      subscriptions.push(
        ctx.ui.onTerminalInput((data) => {
          if (isKeyRelease(data) || isKeyRepeat(data)) return undefined;
          if (vimMode !== "normal" || waiting || !matchesKey(data, "ctrl+c")) {
            lastNormalCtrlCAt = 0;
            return undefined;
          }
          const now = Date.now();
          if (lastNormalCtrlCAt > 0 && now - lastNormalCtrlCAt < DOUBLE_CTRL_C_MS) {
            lastNormalCtrlCAt = 0;
            if (typeof ctx.isIdle === "function" && !ctx.isIdle()) ctx.abort?.();
            ctx.shutdown?.();
            return { consume: true };
          }
          lastNormalCtrlCAt = now;
          return undefined;
        }),
      );
    }
    metrics = undefined;
    outcome = undefined;
    running = waiting = generating = failed = false;
    passiveQuotaSeenThisTurn = false;
    pendingInput = pendingOutput = 0;
    footer.stopTokenTimer();
    stopIdleTimer();
    idle.clear();
    try {
      const commands = pi.getCommands?.() ?? [];
      cachepointLoaded = commands.some((cmd) => cmd.name === "cachepoint-status");
      vimMode = commands.some((cmd) => cmd.name === "vimify") ? "insert" : undefined;
    } catch {
      cachepointLoaded = false;
      vimMode = undefined;
    }
    glow?.setInsertMode(vimMode === "insert");
    activeTools.clear();
    activity = "READY";

    if (footer.isAttached && showQuota) {
      void refreshActiveQuota(ctx);
      void prewarmQuotas(ctx);
      syncQuotaPollTimer(ctx);
    }

    // Git status is optional; never hold up first-login input waiting for it.
    if (!selectedModel(ctx)) void refreshDirty();
    else return refreshDirty();
  });

  // Other extensions install their own footers at session_start.
  pi.on("resources_discover", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    footer.install(ctx, {
      getSnapshot: () => ({
        running,
        compacting: !!compacting || demoCompacting,
        dirty,
        diff,
        activeToolsCount: activeTools.size,
        subagentsCount: subagents.size,
        metrics,
        outcome,
        vimMode,
        idle,
        cachepointLoaded,
        pendingInput,
        pendingOutput,
        zenMode,
        showQuota,
        quotasForProvider: (provider, model) => quotaTracker.forProvider(provider, model),
      }),
      onBranchChange: () => {
        void refreshDirty();
      },
      onResetPendingUsage: () => {
        pendingInput = pendingOutput = 0;
      },
      onCheckIdleTimer: (provider) => {
        if (idleTimer && cachepointLoaded && !idle.shouldTick(running, !!compacting, provider)) {
          stopIdleTimer();
        }
      },
      onDispose: () => {
        stopQuotaPollTimer();
        stopIdleTimer();
        activeQuota.invalidate();
        quotaTracker.clear();
      },
    });
    if (showQuota) {
      void refreshActiveQuota(ctx);
      void prewarmQuotas(ctx);
      syncQuotaPollTimer(ctx);
    }
  });

  pi.on("input", (event) => {
    if (event.source === "extension" || compacting) return;
    idle.clear();
    stopIdleTimer();
    requestRender();
  });

  pi.on("before_provider_request", (_event, ctx) => {
    if (running && !compacting) metrics?.providerRequest();
    idle.onProviderRequest(ctx.model?.provider, !!compacting);
  });

  pi.on("after_provider_response", (event, ctx) => {
    const provider = ctx.model?.provider;
    if (ctx.mode === "tui") {
      const windows = headerQuota(provider, event.headers);
      if (windows.length) {
        passiveQuotaSeenThisTurn = true;
        updateQuota(provider, windows, ctx.model);
      }
    }
    idle.onProviderResponse(ctx, event.status, !!compacting);
    syncIdleTimer();
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if (ctx.mode === "tui" && event.provider === "openai-codex" && event.provider === ctx.model?.provider) {
      const windows = streamQuota(event.data);
      if (windows.length) {
        passiveQuotaSeenThisTurn = true;
        updateQuota(event.provider, windows, ctx.model);
      }
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    stopGlowDemo({ restore: false });
    if (!running) {
      metrics = new RunMetrics();
      glow?.beginPrompt();
    }
    idle.onAgentStart();
    stopIdleTimer();
    outcome = undefined;
    running = true;
    failed = generating = false;
    passiveQuotaSeenThisTurn = false;
    updateActivity();
  });

  pi.on("turn_start", () => {
    if (!running) return;
    metrics?.beginRequest();
    pendingInput = pendingOutput = 0;
    generating = false;
    passiveQuotaSeenThisTurn = false;
    updateActivity();
  });

  pi.on("message_start", ({ message }) => {
    if (!running || message.role !== "assistant") return;
    if (applyPendingUsage(message.usage)) requestRender();
  });

  pi.on("message_update", ({ message, assistantMessageEvent: chunk }) => {
    if (!running) return;
    metrics?.update(chunk);
    let tokenChanged = "delta" in chunk && chunk.delta.length > 0;
    if (applyPendingUsage(extractChunkUsage(chunk as Record<string, unknown>, message))) {
      tokenChanged = true;
    }
    if (tokenChanged) requestRender();
    if (chunk.type === "thinking_start" || chunk.type === "thinking_delta") generating = false;
    else if (chunk.type === "text_delta" || chunk.type === "toolcall_delta") generating = true;
    else return;
    updateActivity();
  });

  pi.on("tool_execution_start", (event) => {
    if (!running) return;
    activeTools.set(event.toolCallId, toolActivity(event.toolName, event.args));
    syncToolLabel();
    requestRender();
    generating = false;
    updateActivity();
  });

  pi.on("tool_execution_end", (event) => {
    if (!running) return;
    activeTools.delete(event.toolCallId);
    syncToolLabel();
    requestRender();
    if (event.isError) failed = true;
    updateActivity();
  });

  pi.on("ui_prompt_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    waiting = true;
    updateActivity();
  });

  pi.on("ui_prompt_end", () => {
    waiting = false;
    updateActivity();
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "toolResult") {
      if (message.usage) requestRender();
      return;
    }
    if (message.role === "assistant") {
      idle.onAssistantMessageEnd(ctx, message, !!compacting);
    }
    if (!running || message.role !== "assistant") return;
    metrics?.finishRequest(message);
    applyPendingUsage(message.usage, true);
    // A successful retry or follow-up can recover from an earlier error.
    failed = message.stopReason === "error" || !!message.errorMessage;
    requestRender();
  });

  pi.on("turn_end", (_event, ctx) => {
    requestRender();
    if (showQuota && running && !passiveQuotaSeenThisTurn) {
      void refreshActiveQuota(ctx);
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!running) return;
    metrics?.finish();
    running = false;
    pendingInput = pendingOutput = 0;
    activeTools.clear();
    syncToolLabel();
    if (event.aborted) failed = false;
    outcome = event.aborted ? "Stopped" : failed ? "Error" : "Done";
    const settings = compactionSettings(ctx.cwd, ctx.isProjectTrusted());
    idle.onSettled(
      ctx,
      !event.aborted && !failed,
      () => !running && !waiting && !compacting && !subagents.size && settings.enabled,
      settings.keepRecentTokens,
    );
    syncIdleTimer();
    updateActivity();
    requestRender();
    const completed = !event.aborted && !failed && !waiting && !compacting && !subagents.size;
    const finished = metrics;
    if (completed) glow?.("COMPLETE");
    if (showQuota && !passiveQuotaSeenThisTurn) {
      const model = selectedModel(ctx);
      const force = isFastHttpQuotaProvider(model?.provider) || !quotaTracker.has(model?.provider, model);
      void refreshActiveQuota(ctx, { force });
    }
    await refreshDirty();
    if (completed && finished && metrics === finished && !running && !compacting && !subagents.size) {
      alerts?.completed(finished.elapsedMs(), diff);
    }
  });

  pi.on("model_select", (_event, ctx) => {
    enableGlow(ctx);
    idle.clear();
    stopIdleTimer();
    if (showQuota) {
      void refreshActiveQuota(ctx);
      syncQuotaPollTimer(ctx);
    }
    requestRender();
  });

  pi.on("thinking_level_select", () => {
    glow?.refreshEffort();
    requestRender();
  });

  pi.on("session_info_changed", async () => requestRender());

  pi.on("session_tree", async () => {
    idle.clear();
    stopIdleTimer();
    requestRender();
  });

  pi.on("session_shutdown", async () => {
    stopGlowDemo({ restore: false });
    stopQuotaPollTimer();
    alerts?.dispose();
    alerts = undefined;
    stopCompaction();
    activeQuota.invalidate();
    quotaTracker.clear();
    footer.dispose();
    stopIdleTimer();
    idle.clear();
    pendingInput = pendingOutput = 0;
    vimMode = undefined;
    lastNormalCtrlCAt = 0;
    ++gitRevision;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    subagents.clear();
    glow?.dispose();
    glow = undefined;
    running = false;
  });
}
