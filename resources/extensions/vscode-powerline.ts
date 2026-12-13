import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Activity, installGlow } from "./lib/prompt-glow.ts";
import { RunMetrics } from "./lib/run-metrics.ts";
import { type Outcome, renderStatusline, TokenCounter, type Totals } from "./lib/statusline.ts";


function displayPath(cwd: string) {
  const fromHome = relative(homedir(), cwd).replaceAll("\\", "/");
  if (fromHome === ".." || fromHome.startsWith("../") || isAbsolute(fromHome)) return cwd.replaceAll("\\", "/");
  return fromHome ? `~/${fromHome}` : "~";
}

function collectTotals(ctx: ExtensionContext): Totals {
  const totals: Totals = { input: 0, output: 0, cost: 0 };
  for (const entry of ctx.sessionManager.getEntries()) {
    let usage;
    if (entry.type === "message" && entry.message.role === "assistant") {
      usage = entry.message.usage;
      const cached = usage?.cacheRead ?? 0;
      const prompt = (usage?.input ?? 0) + cached + (usage?.cacheWrite ?? 0);
      totals.latestCacheHit = prompt > 0 ? (cached / prompt) * 100 : undefined;
    } else if (entry.type === "message" && entry.message.role === "toolResult") {
      usage = entry.message.usage;
    } else if (entry.type === "branch_summary" || entry.type === "compaction") {
      usage = entry.usage;
    }
    if (!usage) continue;
    totals.input += usage.input ?? 0;
    totals.output += usage.output ?? 0;
    totals.cost += usage.cost?.total ?? 0;
  }
  return totals;
}

function compactionEnabled(cwd: string, projectTrusted: boolean): boolean {
  const readSetting = (path: string): boolean | undefined => {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      return typeof parsed?.compaction?.enabled === "boolean" ? parsed.compaction.enabled : undefined;
    } catch {
      return undefined;
    }
  };
  const configRoot = process.env.PI_CODING_AGENT_DIR || resolve(homedir(), ".pi", "agent");
  const globalValue = readSetting(resolve(configRoot, "settings.json"));
  const projectValue = projectTrusted ? readSetting(resolve(cwd, CONFIG_DIR_NAME, "settings.json")) : undefined;
  return projectValue ?? globalValue ?? true;
}

export default function vscodePowerline(pi: ExtensionAPI) {
  let activity: Activity = "READY";
  let glow: ReturnType<typeof installGlow>;
  let metrics: RunMetrics | undefined;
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
  let pendingInput = 0;
  let pendingOutput = 0;

  function stopTokenTimer() {
    if (!tokenTimer) return;
    clearInterval(tokenTimer);
    tokenTimer = undefined;
  }

  function stopCompaction() {
    if (!compacting) return;
    compacting.removeEventListener("abort", stopCompaction);
    compacting = undefined;
    clearInterval(fallbackTimer);
    fallbackTimer = undefined;
    glow?.(activity === "ERROR" ? "READY" : activity);
    requestRender?.();
  }

  pi.on("session_before_compact", ({ signal }, ctx) => {
    if (ctx.mode !== "tui" || signal.aborted) return;
    stopCompaction();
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
  pi.on("session_compact", stopCompaction);
  pi.on("session_compact_failed", stopCompaction);
  let unsubscribeBranch: (() => void) | undefined;
  const activeTools = new Set<string>();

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

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    glow = installGlow(ctx);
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
    activeTools.clear();
    activity = "READY";

    if (glow) ctx.ui.setWorkingIndicator({ frames: ["✻"] });

    ctx.ui.setFooter((tui, theme, footerData) => {
      // Avoid copying history and reading settings on every animation frame.
      const path = displayPath(ctx.cwd);
      const inputCounter = new TokenCounter();
      const outputCounter = new TokenCounter();
      let leaf: string | null | undefined;
      let totals: Totals | undefined;
      let context: ReturnType<ExtensionContext["getContextUsage"]>;
      let contextModel: ExtensionContext["model"];
      let contextCheckedAt = -Infinity;
      let settingsCheckedAt = -Infinity;
      let autoOff = false;
      requestRender = () => tui.requestRender();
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
          unsubscribeBranch?.();
          unsubscribeBranch = undefined;
          requestRender = undefined;
        },
        render(width: number): string[] {
          const now = performance.now();
          const currentLeaf = ctx.sessionManager.getLeafId();
          if (currentLeaf !== leaf || contextModel !== ctx.model || now - contextCheckedAt >= 1000) {
            context = ctx.getContextUsage();
            contextModel = ctx.model;
            contextCheckedAt = now;
          }
          if (!totals || currentLeaf !== leaf) {
            totals = collectTotals(ctx);
            if (leaf !== undefined && currentLeaf !== leaf) pendingInput = pendingOutput = 0;
            leaf = currentLeaf;
          }
          inputCounter.sync(totals.input + pendingInput, now);
          outputCounter.sync(totals.output + pendingOutput, now);
          const animatingTokens = inputCounter.active(now) || outputCounter.active(now);
          if (animatingTokens && !tokenTimer) {
            tokenTimer = setInterval(() => tui.requestRender(), 50);
            tokenTimer.unref();
          } else if (!animatingTokens) {
            stopTokenTimer();
          }
          if (now - settingsCheckedAt >= 2000) {
            autoOff = !compactionEnabled(ctx.cwd, ctx.isProjectTrusted());
            settingsCheckedAt = now;
          }
          const statuses = [...footerData.getExtensionStatuses().entries()]
            .filter(([key]) => key !== "vscode-powerline")
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([, value]) => value);
          return renderStatusline(width, theme, {
            path, branch: footerData.getGitBranch(), dirty, statuses,
            elapsed: metrics?.format(false), performance: metrics?.format(), outcome,
            diff, tools: activeTools.size, agents: subagents.size, sparkline: metrics?.sparkline(),
            model: ctx.model?.id ?? "No model", thinking: ctx.thinkingLevel ?? "off",
            tokens: context?.tokens, maximum: context?.contextWindow ?? ctx.model?.contextWindow,
            percent: context?.percent, compacting: !!compacting, autoOff,
            totals: { ...totals, input: inputCounter.value(now), output: outputCounter.value(now) },
            tokenPulse: { input: inputCounter.pulse(now), output: outputCounter.pulse(now) },
          });
        },
      };
    });

    await refreshDirty();
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (!running) {
      metrics = new RunMetrics();
      glow?.beginPrompt();
    }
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

  pi.on("message_update", ({ assistantMessageEvent: chunk }) => {
    if (!running) return;
    metrics?.update(chunk);
    const usage = chunk.partial?.usage;
    if (usage) {
      const nextIn = Math.max(pendingInput, usage.input ?? 0);
      const nextOut = Math.max(pendingOutput, usage.output ?? 0);
      if (nextIn !== pendingInput || nextOut !== pendingOutput) {
        pendingInput = nextIn;
        pendingOutput = nextOut;
        requestRender?.();
      }
    }
    if (chunk.type === "thinking_start" || chunk.type === "thinking_delta") generating = false;
    else if (chunk.type === "text_delta" || chunk.type === "toolcall_delta") generating = true;
    else return;
    updateActivity();
  });

  pi.on("tool_execution_start", (event) => {
    if (!running) return;
    activeTools.add(event.toolCallId);
    requestRender?.();
    generating = false;
    updateActivity();
  });

  pi.on("tool_execution_end", (event) => {
    if (!running) return;
    activeTools.delete(event.toolCallId);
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

  pi.on("message_end", ({ message }) => {
    if (!running || message.role !== "assistant") return;
    metrics?.finishRequest(message);
    // A successful retry or follow-up can recover from an earlier error.
    failed = message.stopReason === "error" || !!message.errorMessage;
    requestRender?.();
  });

  pi.on("agent_settled", async (event) => {
    if (!running) return;
    metrics?.finish();
    running = false;
    pendingInput = pendingOutput = 0;
    activeTools.clear();
    if (event.aborted) failed = false;
    outcome = event.aborted ? "Stopped" : failed ? "Error" : "Done";
    updateActivity();
    if (!event.aborted && !failed && !waiting && !compacting && !subagents.size) glow?.("COMPLETE");
    await refreshDirty();
  });

  pi.on("model_select", async () => requestRender?.());
  pi.on("thinking_level_select", () => {
    glow?.refreshEffort();
    requestRender?.();
  });
  pi.on("session_info_changed", async () => requestRender?.());

  pi.on("session_shutdown", async () => {
    stopCompaction();
    stopTokenTimer();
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
