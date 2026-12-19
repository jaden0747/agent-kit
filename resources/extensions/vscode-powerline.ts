import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { CONFIG_DIR_NAME, DEFAULT_COMPACTION_SETTINGS, estimateTokens, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { completionAlerts } from "./lib/completion.ts";
import { dashboard } from "./lib/dashboard.ts";
import { CachepointIdleTracker } from "./lib/cachepoint-idle.ts";
import { type Activity, installGlow, toolActivity } from "./lib/prompt-glow.ts";
import { headerQuota, streamQuota, type Quota } from "./lib/quota.ts";
import { RunMetrics } from "./lib/run-metrics.ts";
import { cacheSavings, forecast, recentGrowth } from "./lib/session-stats.ts";
import { type Outcome, renderStatusline, TokenCounter, type Totals } from "./lib/statusline.ts";
import { defaultPrefsPath, formatZenFooterParts, loadUiPolishPrefs } from "./lib/ui-polish.ts";

// Pi 1.10 may expose a synthetic model before the first provider login.
function selectedModel(ctx: ExtensionContext) {
  const model = ctx.model;
  return model?.provider === "unknown" && model.id === "unknown" && model.api === "unknown" ? undefined : model;
}

function displayPath(cwd: string) {
  const fromHome = relative(homedir(), cwd).replaceAll("\\", "/");
  if (fromHome === ".." || fromHome.startsWith("../") || isAbsolute(fromHome)) return cwd.replaceAll("\\", "/");
  return fromHome ? `~/${fromHome}` : "~";
}

function collectTotals(ctx: ExtensionContext) {
  const totals: Totals = { input: 0, output: 0, cost: 0 };
  let turns = 0, tools = 0, compactions = 0, timedOutput = 0, timedMs = 0;
  let saved = 0, priced = 0, cached = 0;
  let reads = 0, promptTokens = 0;
  const model = selectedModel(ctx);
  const entries = ctx.sessionManager.getEntries();
  for (const entry of entries) {
    let usage;
    if (entry.type === "compaction") compactions++;
    if (entry.type === "message" && entry.message.role === "toolResult") tools++;
    if (entry.type === "message" && entry.message.role === "assistant") {
      const message = entry.message;
      const u = message.usage;
      turns++;
      if (message.durationMs && u?.output > 0) {
        timedOutput += u.output;
        timedMs += message.durationMs;
      }
      if (u?.cacheRead > 0 || u?.cacheWrite > 0) {
        cached++;
        const price = u.input === 0 ? ctx.modelRegistry?.find?.(message.provider, message.model)?.cost : undefined;
        const estimate = cacheSavings(u, price);
        if (estimate !== undefined) { saved += estimate; priced++; }
      }
      if (u) {
        reads += u.cacheRead ?? 0;
        promptTokens += (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      }
    }
    if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
      usage = entry.message.usage;
    } else if (entry.type === "branch_summary" || entry.type === "compaction") {
      usage = entry.usage;
    }
    if (!usage) continue;
    totals.input += usage.input ?? 0;
    totals.output += usage.output ?? 0;
    totals.cost += usage.cost?.total ?? 0;
  }
  // Only show reuse for the latest request on this branch and model. Some Pi
  // adapters normalize missing cache fields to zero; a write corroborates a miss.
  const branch = ctx.sessionManager.getBranch?.() ?? entries;
  const last = branch.findLast(entry => entry.type === "compaction" ||
    (entry.type === "message" && entry.message.role === "assistant"));
  if (last?.type === "message" && last.message.role === "assistant" &&
      last.message.provider === ctx.model?.provider && last.message.model === ctx.model?.id) {
    const usage = last.message.usage;
    const read = usage?.cacheRead;
    const write = usage?.cacheWrite ?? 0;
    if (read > 0 || (read === 0 && write > 0)) {
      totals.latestCacheHit = 100 * read / ((usage.input ?? 0) + read + write);
    }
  }
  return {
    ...totals, turns, tools, compactions, reads,
    reuse: cached && promptTokens ? reads / promptTokens * 100 : undefined,
    savings: priced && priced === cached ? saved : undefined,
    speed: timedMs ? timedOutput * 1000 / timedMs : undefined,
    growth: recentGrowth(branch, model?.provider, model?.id),
  };
}

function compactionSettings(cwd: string, projectTrusted: boolean) {
  const readSetting = (path: string) => {
    try {
      return JSON.parse(readFileSync(path, "utf8"))?.compaction;
    } catch {
      return undefined;
    }
  };
  const configRoot = process.env.PI_CODING_AGENT_DIR || resolve(homedir(), ".pi", "agent");
  const globalValue = readSetting(resolve(configRoot, "settings.json"));
  const projectValue = projectTrusted ? readSetting(resolve(cwd, CONFIG_DIR_NAME, "settings.json")) : undefined;
  const enabled = projectValue?.enabled ?? globalValue?.enabled;
  const reserve = projectValue?.reserveTokens ?? globalValue?.reserveTokens;
  const keep = projectValue?.keepRecentTokens ?? globalValue?.keepRecentTokens;
  return {
    enabled: enabled !== false,
    reserveTokens: Number.isInteger(reserve) && reserve >= 0 ? reserve : DEFAULT_COMPACTION_SETTINGS.reserveTokens,
    keepRecentTokens: Number.isInteger(keep) && keep >= 0 ? keep : DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
  };
}

export default function vscodePowerline(pi: ExtensionAPI) {
  let activity: Activity = "READY";
  let glow: ReturnType<typeof installGlow>;
  let metrics: RunMetrics | undefined;
  let alerts: ReturnType<typeof completionAlerts>;
  let outcome: Outcome | undefined;
  let running = false;
  let waiting = false;
  let generating = false;
  let failed = false;
  let dirty = false;
  let diff: { added: number; removed: number } | undefined;
  let gitRevision = 0;
  const subagents = new Set<string>();
  const subscriptions: Array<() => void> = [];
  let requestRender: (() => void) | undefined;
  let compacting: AbortSignal | undefined;
  let fallbackTimer: ReturnType<typeof setInterval> | undefined;
  let tokenTimer: ReturnType<typeof setInterval> | undefined;
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let quotaTimer: ReturnType<typeof setTimeout> | undefined;
  let quotas: Quota[] = [];
  let showQuota = true;
  let quotaProvider: string | undefined;
  let zenMode = loadUiPolishPrefs(defaultPrefsPath(getAgentDir())).zen;

  pi.events.on("ui-polish:zen", (payload: unknown) => {
    const next = Boolean((payload as { enabled?: boolean } | undefined)?.enabled);
    if (next !== zenMode) {
      zenMode = next;
      requestRender?.();
    }
  });

  function clearQuota() {
    clearTimeout(quotaTimer);
    quotaTimer = undefined;
    quotas = [];
    quotaProvider = undefined;
  }

  function updateQuota(provider: string | undefined, windows: Quota[]) {
    if (!windows.length || !requestRender) return;
    clearQuota();
    quotaProvider = provider;
    quotas = windows;
    // Drop old snapshots, never infer a refill when the reset time passes.
    const stale = Date.now() + 30 * 60000;
    function tick() {
      const now = Date.now();
      quotas = quotas.filter(q => now < Math.min(stale, q.reset ?? Infinity));
      if (!quotas.length) clearQuota();
      else {
        const next = Math.min(stale, ...quotas.map(q => q.reset ?? Infinity),
          ...quotas.filter(q => q.reset && q.left <= 20).map(q => now + ((q.reset! - now) % 60000 || 60000)));
        quotaTimer = setTimeout(tick, next - now);
        quotaTimer.unref();
      }
      requestRender?.();
    }
    tick();
  }
  const idle = new CachepointIdleTracker();
  let cachepointLoaded = false;
  let pendingInput = 0;
  let pendingOutput = 0;

  function stopTokenTimer() {
    if (!tokenTimer) return;
    clearInterval(tokenTimer);
    tokenTimer = undefined;
  }

  function stopIdleTimer() {
    if (!idleTimer) return;
    clearInterval(idleTimer);
    idleTimer = undefined;
  }

  function syncIdleTimer() {
    if (idle.shouldTick(running, !!compacting) && requestRender) {
      if (!idleTimer) {
        idleTimer = setInterval(() => requestRender?.(), 1000);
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
    requestRender?.();
  }

  pi.on("session_before_compact", ({ signal }, ctx) => {
    if (ctx.mode !== "tui" || signal.aborted) return;
    idle.fallback.cancel();
    stopCompaction();
    stopIdleTimer();
    compacting = signal;
    signal.addEventListener("abort", stopCompaction, { once: true });
    if (glow) glow("COMPACTING");
    else {
      // Another extension owns the editor; animate just the footer.
      fallbackTimer = setInterval(() => requestRender?.(), 50);
      fallbackTimer.unref();
    }
    requestRender?.();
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
    requestRender?.();
  });
  pi.on("session_compact_failed", () => {
    idle.clear();
    stopCompaction();
  });
  let unsubscribeBranch: (() => void) | undefined;
  const activeTools = new Map<string, string>();

  function syncToolLabel() {
    const labels = [...activeTools.values()];
    let label = labels[0] ?? "";
    if (labels.length > 1) {
      const action = label.match(/^(Reading|Editing|Writing) /)?.[1];
      label = action && labels.every(s => s.startsWith(`${action} `))
        ? `${action} ${labels.length} files` : `Running ${labels.length} tools`;
    }
    glow?.setToolLabel(label);
  }

  const updateActivity = () => {
    const next = waiting ? "WAITING" : !running && subagents.size ? "BACKGROUND" : !running ? (failed ? "ERROR" : "READY")
      : activeTools.size ? "TOOLS" : generating ? "GENERATING" : "THINKING";
    if (activity === next) return;
    activity = next;
    if (!compacting) glow?.(next);
    requestRender?.();
  };

  const refreshDirty = async () => {
    const revision = ++gitRevision;
    const git = (args: string[]) => pi.exec("git", args, { timeout: 2500 }).catch(() => undefined);
    const [status, changes] = await Promise.all([
      git(["status", "--porcelain", "--untracked-files=normal"]),
      git(["diff", "--no-ext-diff", "--numstat", "-z", "HEAD", "--"]),
    ]);
    if (revision !== gitRevision) return;
    dirty = status?.code === 0 && status.stdout.length > 0;
    diff = undefined;
    if (changes?.code === 0) {
      let added = 0, removed = 0;
      for (const record of changes.stdout.split("\0")) {
        const counts = /^(\d+)\t(\d+)\t/.exec(record);
        if (!counts) continue; // Binary files and rename paths have no counts.
        added += Number(counts[1]);
        removed += Number(counts[2]);
      }
      if (added || removed) diff = { added, removed };
    }
    requestRender?.();
  };

  function trackRun(data: unknown, started?: boolean) {
    if (!data || typeof data !== "object" || !("id" in data) || typeof data.id !== "string") return;
    const active = started ?? ("status" in data && data.status === "started");
    if (active) subagents.add(data.id);
    else subagents.delete(data.id);
    updateActivity();
    requestRender?.();
  }

  const glowRates = { low: 12.5, high: 20 };
  let glowRate: keyof typeof glowRates = "high";
  pi.registerCommand?.("glow-fps", {
    description: "Show or set prompt glow FPS (low or high, until reload)",
    async handler(args, ctx) {
      const rate = args.trim().toLowerCase();
      if (rate === "low" || rate === "high") {
        glowRate = rate;
        glow?.setFps(glowRates[rate]);
      } else if (rate) return ctx.ui.notify("Usage: /glow-fps [low|high]", "warning");
      ctx.ui.notify(`Prompt glow: ${glowRate} (${glowRates[glowRate]} FPS)`, "info");
    },
  });

  pi.registerCommand?.("toggle-quota", {
    description: "Show or hide provider quota windows in the footer",
    async handler(_args, ctx) {
      showQuota = !showQuota;
      requestRender?.();
      ctx.ui.notify(`Footer quotas ${showQuota ? "enabled" : "hidden"}`, "info");
    },
  });

  pi.registerCommand?.("auto-compact", {
    description: "Toggle five-minute idle compaction for providers outside Cachepoint (on/off, this session)",
    async handler(args, ctx) {
      const enabled = idle.fallback.toggle(args.trim().toLowerCase());
      if (enabled === undefined) return ctx.ui.notify("Usage: /auto-compact [on|off]", "warning");
      requestRender?.();
      ctx.ui.notify(`Five-minute idle fallback ${enabled ? "on for future replies" : "off"} · Cachepoint and Pi thresholds unchanged`, "info");
    },
  });

  pi.registerCommand?.("dashboard", {
    description: "Show session usage, timing, quota and context estimates",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") return;
      const stats = collectTotals(ctx);
      const model = selectedModel(ctx);
      const settings = compactionSettings(ctx.cwd, ctx.isProjectTrusted());
      await dashboard(ctx, {
        model: model && `${model.provider}/${model.id}`, stats, diff, auto: settings.enabled,
        turnsLeft: model && !compacting ? forecast(stats.growth, ctx.getContextUsage(), settings) : undefined,
        firstTokenMs: metrics?.firstTokenMs,
        quotas: model?.provider === quotaProvider ? quotas : [],
      });
    },
  });

  function enableGlow(ctx: ExtensionContext) {
    if (ctx.mode !== "tui" || glow || !selectedModel(ctx)) return;
    glow = installGlow(ctx, glowRates[glowRate]);
    if (glow) ctx.ui.setWorkingIndicator({ frames: ["✻"] });
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    clearQuota();
    alerts?.dispose();
    alerts = completionAlerts();
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    subagents.clear();
    // Keep Pi's native editor and submit handler untouched during initial login.
    enableGlow(ctx);
    subscriptions.push(
      pi.events.on("task:subagent:lifecycle", data => trackRun(data)),
      pi.events.on("subagent:async-started", data => trackRun(data, true)),
      pi.events.on("subagent:async-complete", data => trackRun(data, false)),
    );
    metrics = undefined;
    outcome = undefined;
    running = waiting = generating = failed = false;
    pendingInput = pendingOutput = 0;
    stopTokenTimer();
    stopIdleTimer();
    idle.clear();
    try {
      cachepointLoaded = pi.getCommands?.().some((cmd) => cmd.name === "cachepoint-status") ?? false;
    } catch {
      cachepointLoaded = false;
    }
    activeTools.clear();
    activity = "READY";

    // Git status is optional; never hold up first-login input waiting for it.
    if (!selectedModel(ctx)) void refreshDirty();
    else return refreshDirty();
  });

  // Other extensions install their own footers at session_start.
  pi.on("resources_discover", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setFooter((tui, theme, footerData) => {
      // Avoid copying history and reading settings on every animation frame.
      const path = displayPath(ctx.cwd);
      const inputCounter = new TokenCounter();
      const outputCounter = new TokenCounter();
      let leaf: string | null | undefined;
      let totals: ReturnType<typeof collectTotals> | undefined;
      let context: ReturnType<ExtensionContext["getContextUsage"]>;
      let contextModel: ExtensionContext["model"];
      let contextCheckedAt = -Infinity;
      let settingsCheckedAt = -Infinity;
      let compaction = { enabled: true, reserveTokens: DEFAULT_COMPACTION_SETTINGS.reserveTokens };
      requestRender = () => tui.requestRender();
      unsubscribeBranch?.();
      unsubscribeBranch = footerData.onBranchChange(() => {
        void refreshDirty();
        tui.requestRender();
      });

      return {
        invalidate() {
          tui.requestRender();
        },
        dispose() {
          stopTokenTimer();
          stopIdleTimer();
          clearQuota();
          unsubscribeBranch?.();
          unsubscribeBranch = undefined;
          requestRender = undefined;
        },
        render(width: number): string[] {
          const now = performance.now();
          const currentLeaf = ctx.sessionManager.getLeafId();
          const model = selectedModel(ctx);
          const modelChanged = contextModel !== model;
          if (currentLeaf !== leaf || modelChanged || now - contextCheckedAt >= 1000) {
            context = model ? ctx.getContextUsage() : undefined;
            contextModel = model;
            contextCheckedAt = now;
          }
          if (!totals || currentLeaf !== leaf || modelChanged) {
            totals = collectTotals(ctx);
            if (leaf !== undefined && currentLeaf !== leaf) pendingInput = pendingOutput = 0;
            leaf = currentLeaf;
          }
          const streaming = running && !!metrics?.isStreaming();
          const estimatedOutput = streaming && pendingOutput === 0 ? (metrics?.streamingTokens() ?? 0) : 0;
          const liveOutput = pendingOutput || estimatedOutput;
          const outputEstimated = pendingOutput === 0 && estimatedOutput > 0;
          inputCounter.sync(totals.input + pendingInput, now);
          outputCounter.sync(totals.output + liveOutput, now);
          const animatingTokens = inputCounter.active(now) || outputCounter.active(now);
          if (animatingTokens && !tokenTimer) {
            tokenTimer = setInterval(() => tui.requestRender(), 50);
            tokenTimer.unref();
          } else if (!animatingTokens) {
            stopTokenTimer();
          }
          if (now - settingsCheckedAt >= 2000) {
            compaction = compactionSettings(ctx.cwd, ctx.isProjectTrusted());
            settingsCheckedAt = now;
          }
          const extensionStatuses = footerData.getExtensionStatuses();
          const cachepointStatus = extensionStatuses.get("cachepoint");
          if (idleTimer && cachepointLoaded && !idle.shouldTick(running, !!compacting, ctx.model?.provider)) stopIdleTimer();
          const statuses = [...extensionStatuses.entries()]
            .filter(([key]) => key !== "vscode-powerline" && key !== "cachepoint")
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([, value]) => value);
          if (zenMode) {
            const parts = formatZenFooterParts({
              model: model?.id,
              thinking: model ? ctx.thinkingLevel ?? "off" : "off",
              percent: context?.percent,
              branch: footerData.getGitBranch(),
              dirty,
              running,
            });
            const usable = Math.max(12, width - 2);
            const leftStyled = theme.fg("dim", parts.left);
            const rightStyled = parts.right ? theme.fg("dim", parts.right) : "";
            const gap = rightStyled ? usable - visibleWidth(leftStyled) - visibleWidth(rightStyled) : 0;
            const line =
              rightStyled && gap >= 2
                ? ` ${leftStyled}${" ".repeat(gap)}${rightStyled}`
                : ` ${truncateToWidth(leftStyled, usable, "…")}`;
            return [line];
          }
          return renderStatusline(width, theme, {
            path, branch: footerData.getGitBranch(), dirty, statuses,
            elapsed: metrics?.format(false), performance: metrics?.format(), outcome,
            idle: model && idle.indicator({
              installed: cachepointLoaded || !!cachepointStatus,
              running,
              compacting: !!compacting,
              provider: model.provider,
              tokens: context?.tokens,
              maximum: context?.contextWindow ?? model.contextWindow,
              maxOutput: model.maxTokens,
              cachepointStatus,
            }),
            diff, tools: activeTools.size, agents: subagents.size, sparkline: metrics?.sparkline(),
            model: model?.id, provider: model?.provider, thinking: model ? ctx.thinkingLevel ?? "off" : "off",
            tokens: context?.tokens, maximum: context?.contextWindow ?? model?.contextWindow,
            percent: context?.percent, compacting: !!compacting, autoOff: !compaction.enabled,
            firstTokenMs: metrics?.firstTokenMs,
            totals: { ...totals, input: inputCounter.value(now), output: outputCounter.value(now) },
            quotas: showQuota && model?.provider === quotaProvider ? quotas : undefined,
            tokenPulse: { input: inputCounter.pulse(now), output: outputCounter.pulse(now) },
            tokenEstimated: outputEstimated ? { output: true } : undefined,
          });
        },
      };
    });
  });

  function applyPendingUsage(usage?: { input?: number; output?: number }, exact = false): boolean {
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

  pi.on("input", (event) => {
    if (event.source === "extension" || compacting) return;
    idle.clear();
    stopIdleTimer();
    requestRender?.();
  });

  pi.on("before_provider_request", (_event, ctx) => {
    if (running && !compacting) metrics?.providerRequest();
    idle.onProviderRequest(ctx.model?.provider, !!compacting);
  });

  pi.on("after_provider_response", (event, ctx) => {
    const provider = ctx.model?.provider;
    if (ctx.mode === "tui") updateQuota(provider, headerQuota(provider, event.headers));
    idle.onProviderResponse(ctx, event.status, !!compacting);
    syncIdleTimer();
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if (ctx.mode === "tui" && event.provider === "openai-codex" && event.provider === ctx.model?.provider) {
      updateQuota(event.provider, streamQuota(event.data));
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (!running) {
      metrics = new RunMetrics();
      glow?.beginPrompt();
    }
    idle.onAgentStart();
    stopIdleTimer();
    outcome = undefined;
    running = true;
    failed = generating = false;
    updateActivity();
  });

  pi.on("turn_start", () => {
    if (!running) return;
    metrics?.beginRequest();
    pendingInput = pendingOutput = 0;
    generating = false;
    updateActivity();
  });

  pi.on("message_start", ({ message }) => {
    if (!running || message.role !== "assistant") return;
    if (applyPendingUsage(message.usage)) requestRender?.();
  });

  pi.on("message_update", ({ message, assistantMessageEvent: chunk }) => {
    if (!running) return;
    metrics?.update(chunk);
    let tokenChanged = "delta" in chunk && chunk.delta.length > 0;
    const usage =
      ("partial" in chunk ? chunk.partial?.usage : undefined) ??
      ("message" in chunk ? chunk.message?.usage : undefined) ??
      ("error" in chunk ? chunk.error?.usage : undefined) ??
      (message?.role === "assistant" ? message.usage : undefined);
    if (applyPendingUsage(usage)) tokenChanged = true;
    if (tokenChanged) requestRender?.();
    if (chunk.type === "thinking_start" || chunk.type === "thinking_delta") generating = false;
    else if (chunk.type === "text_delta" || chunk.type === "toolcall_delta") generating = true;
    else return;
    updateActivity();
  });

  pi.on("tool_execution_start", (event) => {
    if (!running) return;
    activeTools.set(event.toolCallId, toolActivity(event.toolName, event.args));
    syncToolLabel();
    requestRender?.();
    generating = false;
    updateActivity();
  });

  pi.on("tool_execution_end", (event) => {
    if (!running) return;
    activeTools.delete(event.toolCallId);
    syncToolLabel();
    requestRender?.();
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
      if (message.usage) requestRender?.();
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
    requestRender?.();
  });

  pi.on("turn_end", () => {
    requestRender?.();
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
    idle.onSettled(ctx, !event.aborted && !failed, () =>
      !running && !waiting && !compacting && !subagents.size && settings.enabled, settings.keepRecentTokens);
    syncIdleTimer();
    updateActivity();
    requestRender?.();
    const completed = !event.aborted && !failed && !waiting && !compacting && !subagents.size;
    const finished = metrics;
    if (completed) glow?.("COMPLETE");
    await refreshDirty();
    if (completed && finished && metrics === finished && !running && !compacting && !subagents.size) {
      alerts?.completed(finished.elapsedMs(), diff);
    }
  });

  pi.on("model_select", (_event, ctx) => {
    enableGlow(ctx);
    clearQuota();
    idle.clear();
    stopIdleTimer();
    requestRender?.();
  });
  pi.on("thinking_level_select", () => {
    glow?.refreshEffort();
    requestRender?.();
  });
  pi.on("session_info_changed", async () => requestRender?.());
  pi.on("session_tree", async () => {
    idle.clear();
    stopIdleTimer();
    requestRender?.();
  });

  pi.on("session_shutdown", async () => {
    alerts?.dispose();
    alerts = undefined;
    stopCompaction();
    clearQuota();
    stopTokenTimer();
    stopIdleTimer();
    idle.clear();
    pendingInput = pendingOutput = 0;
    ++gitRevision;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    subagents.clear();
    glow?.("READY");
    glow = undefined;
    running = false;
    unsubscribeBranch?.();
    unsubscribeBranch = undefined;
    requestRender = undefined;
  });
}
