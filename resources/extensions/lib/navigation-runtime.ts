import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { isChildSession } from "./child-compaction.ts";
import { readSubagentStatusHint } from "./herdr-subagent-title.ts";
import { createRepairWidgetComponent, NAV_REPAIR_FRAME_MS, NAV_REPAIR_WIDGET_KEY } from "./navigation-animation.ts";
import { syncLsp, verifyLsp } from "./navigation-lsp.ts";
import { cleanNavigationReason, formatConsolidatedFailureReport, formatNavStatus, getNavCompletions, NAV_USAGE, normalizeProviderName, parseNavIntent } from "./navigation-recovery.ts";
import {
  audit, changedSince, classifyNavigationError, cleanupSessionNavState, clearProviderOverride,
  drainPendingFailures, getActiveRepairs, getProviderCooldown, getSessionNavState, isProviderBypassed,
  recordPendingFailure, recordProviderFailure, rootSessionKey, setProviderBypass, startBackgroundRepair,
  subscribeRepairActivity, workspaceFingerprint, workspaceHead,
} from "./navigation-state.ts";
import type { CooldownEntry, NavProvider, RepairActivity } from "./navigation-state.ts";

export interface NavigationHandle {
  failure: (ctx: ExtensionContext, provider: NavProvider, reason: string, file?: string, options?: { error?: unknown; fromCooldown?: boolean }) => string;
  sessionKey: (ctx: ExtensionContext) => string;
  isBypassed: (ctx: ExtensionContext, provider: NavProvider) => boolean;
  cooldown: (ctx: ExtensionContext, provider: NavProvider) => CooldownEntry | undefined;
}

const defaults = {
  audit, changedSince, classifyNavigationError, cleanupSessionNavState, clearProviderOverride,
  drainPendingFailures, getActiveRepairs, getProviderCooldown, getSessionNavState, isProviderBypassed,
  recordPendingFailure, recordProviderFailure, rootSessionKey, setProviderBypass, startBackgroundRepair,
  subscribeRepairActivity, workspaceFingerprint, workspaceHead, syncLsp, verifyLsp,
  formatConsolidatedFailureReport, formatNavStatus, parseNavIntent,
};
const shell = new Set(["bash", "exec_command", "write_stdin", "powershell", "shell_command"]);
const edits = new Set(["edit", "write", "apply_patch"]);
const subagentTools = new Set(["subagent", "subagent_wait"]);
const graphProviders = ["graphify", "crg"] as const;
const navigation = /^(graphify|crg|lsp)_/;
const source = (path: string) => !!extname(path) && !/\.(?:mdx?|txt|rst|lock|log|csv|svg|png|jpg|gif|pdf|woff2?|map)$/i.test(path);
type FailureKind = CooldownEntry["kind"];

function targets(cwd: string, input: Record<string, unknown>) {
  const paths = typeof input.path === "string" ? [input.path] :
    [...String(input.patch ?? "").matchAll(/^\*\*\* (?:Update File|Add File|Move to): (.+)$/gm)].map(m => m[1].trim());
  return paths.filter(source).map(path => resolve(cwd, path));
}

function parentSession(ctx: ExtensionContext) {
  return process.env.PI_SUBAGENT_PARENT_SESSION ?? ctx?.sessionManager?.getHeader?.()?.parentSession;
}

export function agentRole(ctx: ExtensionContext) {
  return isChildSession() ? navigationChildRole(ctx) : "main";
}

export function navigationChildRole(ctx: ExtensionContext, pi?: ExtensionAPI) {
  const role = readSubagentStatusHint(process.env.PI_SUBAGENTS_HERDR_RUN_ID, ctx?.sessionManager?.getSessionFile?.())?.agent
    ?? process.env.KIT_HC_ROLE;
  if (role) return role;
  // Direct Pi children can lack Herdr status. Only maintenance has both graphs and a shell.
  const tools = pi?.getActiveTools?.() ?? [];
  return tools.includes("graphify_overview") && tools.includes("crg_impact") && tools.some(t => shell.has(t))
    && !tools.some(t => edits.has(t)) ? "maintainer" : "subagent";
}

export function maintenanceWarning(provider: NavProvider, reason: string) {
  return `[navigation-warning:${provider}] ${cleanNavigationReason(reason)} Report the blocker and continue checking other requested providers.`;
}

export function registerNavigation(pi: ExtensionAPI, deps = defaults): NavigationHandle {
  const sessionKey = (ctx: ExtensionContext) => deps.rootSessionKey(ctx?.sessionManager?.getSessionId?.(), parentSession(ctx));
  const isBypassed = (ctx: ExtensionContext, provider: NavProvider) => deps.isProviderBypassed(ctx.cwd, sessionKey(ctx), provider);
  const cooldown = (ctx: ExtensionContext, provider: NavProvider) => deps.getProviderCooldown(ctx.cwd, sessionKey(ctx), provider);
  let childClosed = false;
  let closedNotice = "";
  let generation = 0;
  let activeSubagents = 0;
  let currentRepairs: RepairActivity[] = [];
  let widgetMounted = false;
  let widgetTui: { requestRender?(): void } | undefined;
  let widgetContext: ExtensionContext | undefined;
  let animTimer: NodeJS.Timeout | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let unsubscribeActivity: (() => void) | undefined;

  let synced: string | undefined;
  const before = new Map<string, { stamp: string; paths: Map<string, string>; head?: string }>();
  const changed = new Set<string>();
  const notices = new Set<string>();
  const hasLspTools = () => pi.getActiveTools().some(tool => tool.startsWith("lsp_"));
  const worker = () => {
    const tools = pi.getActiveTools();
    return process.env.KIT_HC_ROLE === "worker" || tools.includes("kit_worker_status") ||
      (tools.includes("lsp_diagnostics") && tools.some(tool => edits.has(tool)));
  };
  let timer: NodeJS.Timeout | undefined;
  let pending: (() => Promise<void>) | undefined;
  let running = Promise.resolve();

  function log(ctx: ExtensionContext, data: Record<string, unknown>) {
    if (!ctx?.cwd) return;
    deps.audit(ctx.cwd, {
      session: ctx?.sessionManager?.getSessionId?.(), scope: isChildSession() ? "child" : "main",
      parent: parentSession(ctx)?.match(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i)?.[0], ...data,
    });
  }

  function closeChild(ctx: ExtensionContext, provider: NavProvider, kind: FailureKind, reason: string) {
    if (childClosed) return;
    childClosed = true;
    const marker = `[navigation-closed:${provider}]`;
    closedNotice = reason.startsWith(marker) ? cleanNavigationReason(reason) :
      `${marker} ${provider} unavailable (${kind}): ${cleanNavigationReason(reason).replace(/\.$/, "")}. Closing subagent so the orchestrator can report this to the user.`;
    log(ctx, { event: "child_closed", provider, kind });
    queueMicrotask(() => {
      try { ctx?.abort?.(); } catch { /* Still request shutdown. */ }
      try { ctx?.shutdown?.(); } catch { /* Already closing. */ }
    });
  }

  const failure: NavigationHandle["failure"] = (ctx, provider, reason, _file, options) => {
    if (provider === "lsp") {
      log(ctx, { event: "warning", provider });
      return `[navigation-warning:lsp] ${cleanNavigationReason(reason)} (continuing without blocking).`;
    }
    if (isChildSession() && childClosed) return closedNotice;
    const classified = deps.classifyNavigationError(options?.error ?? new Error(reason), provider);
    const kind = classified.kind === "env" ? "env" : classified.kind === "timeout" ? "timeout" : "repair";
    const key = sessionKey(ctx);
    log(ctx, { event: "failure", provider, kind });
    if (!options?.fromCooldown && classified.kind !== "read_only") {
      try { deps.recordProviderFailure(ctx.cwd, key, provider, kind, classified.message); }
      catch { log(ctx, { event: "state_write_failed", provider }); }
    }
    if (isChildSession()) {
      const role = navigationChildRole(ctx, pi);
      if (role === "maintainer") return maintenanceWarning(provider, classified.message);
      try { deps.recordPendingFailure(ctx.cwd, key, provider, kind, classified.message, role); }
      catch { log(ctx, { event: "state_write_failed", provider }); }
      closeChild(ctx, provider, kind, classified.message);
      return closedNotice;
    }
    const message = cleanNavigationReason(classified.message).replace(/\.$/, "");
    const notice = `[navigation-warning:${provider}] ${provider} unavailable (${kind}): ${message}. Continue with standard search/read/LSP tools, or reply "continue without ${provider}" / "retry ${provider}".`;
    if (ctx?.hasUI) ctx.ui?.notify?.(notice, "warning");
    return notice;
  };

  function flushPendingFailures(ctx: ExtensionContext, appendToResult: boolean) {
    if (isChildSession() || !ctx?.cwd) return;
    let report: string;
    try {
      report = deps.formatConsolidatedFailureReport(deps.drainPendingFailures(ctx.cwd, sessionKey(ctx)));
    } catch {
      log(ctx, { event: "pending_failures_drain_failed" });
      return;
    }
    if (!report) return;
    ctx.ui?.notify?.(report, "warning");
    if (appendToResult) return report;
    pi.sendMessage({ customType: "navigation-failure-report", content: report, display: true }, { deliverAs: "steer" });
  }

  function unmountRepairWidget() {
    clearInterval(animTimer);
    animTimer = undefined;
    if (widgetMounted) widgetContext?.ui.setWidget(NAV_REPAIR_WIDGET_KEY, undefined);
    widgetMounted = false;
    widgetContext = undefined;
    widgetTui = undefined;
  }

  function stopRepairWidget() {
    unsubscribeActivity?.();
    unsubscribeActivity = undefined;
    clearInterval(pollTimer);
    pollTimer = undefined;
    currentRepairs = [];
    unmountRepairWidget();
  }

  function syncRepairWidget(ctx: ExtensionContext) {
    if (isChildSession() || ctx?.mode !== "tui" || !ctx.ui || !ctx.cwd) return;
    currentRepairs = deps.getActiveRepairs(ctx.cwd);
    if (!currentRepairs.length) {
      unmountRepairWidget();
    } else if (!widgetMounted) {
      widgetMounted = true;
      widgetContext = ctx;
      ctx.ui.setWidget(NAV_REPAIR_WIDGET_KEY, (tui, theme) => {
        widgetTui = tui;
        return createRepairWidgetComponent(() => currentRepairs, {
          style: { fg: (color, text) => theme?.fg ? theme.fg(color as never, text) : text },
        });
      }, { placement: "aboveEditor" });
      animTimer = setInterval(() => {
        syncRepairWidget(ctx);
        widgetTui?.requestRender?.();
      }, NAV_REPAIR_FRAME_MS).unref();
    }
    if (activeSubagents > 0 || widgetMounted) {
      pollTimer ??= setInterval(() => syncRepairWidget(ctx), 250).unref();
    } else {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  async function synchronize(ctx: ExtensionContext, tool: string, session: number) {
    try {
      const fingerprint = deps.workspaceFingerprint(ctx.cwd);
      await deps.syncLsp(ctx.cwd, fingerprint, tool);
      if (session !== generation) return;
      if (synced !== fingerprint) log(ctx, { event: "sync", provider: "lsp" });
      synced = fingerprint;
    } catch (error) {
      if (session !== generation) return;
      log(ctx, { event: "sync_failed", provider: "lsp" });
      notices.add(failure(ctx, "lsp", String(error)));
    }
  }

  function flushLsp() {
    clearTimeout(timer);
    timer = undefined;
    const job = pending;
    pending = undefined;
    if (job) running = running.then(job);
    return running;
  }

  function schedule(ctx: ExtensionContext) {
    const session = generation;
    pending = async () => {
      if (session !== generation || childClosed) return;
      const files = [...changed];
      changed.clear();
      if (isBypassed(ctx, "lsp")) return;
      if (hasLspTools()) await synchronize(ctx, "", session);
      for (const file of files) {
        if (session !== generation || childClosed || isBypassed(ctx, "lsp")) return;
        if (!existsSync(file)) continue;
        try {
          if (!pi.getActiveTools().includes("lsp_diagnostics")) throw Error("Worker LSP tools unavailable.");
          const result = await deps.verifyLsp(ctx.cwd, file, "diagnostics");
          if (session !== generation) return;
          log(ctx, { event: "verification", provider: "lsp", phase: "diagnostics", ok: true });
          if (result) notices.add(result);
        } catch (error) {
          if (session !== generation) return;
          log(ctx, { event: "verification", provider: "lsp", phase: "diagnostics", ok: false });
          notices.add(failure(ctx, "lsp", String(error)));
        }
      }
    };
    clearTimeout(timer);
    timer = setTimeout(flushLsp, 750).unref();
  }

  function resetLsp() {
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
    running = Promise.resolve();
    synced = undefined;
    before.clear();
    changed.clear();
    notices.clear();
  }

  pi.on("session_start", (_, ctx) => {
    generation++;
    resetLsp();
    stopRepairWidget();
    childClosed = false;
    closedNotice = "";
    activeSubagents = 0;
    if (!isChildSession() && ctx?.mode === "tui") {
      unsubscribeActivity = deps.subscribeRepairActivity(() => syncRepairWidget(ctx));
      syncRepairWidget(ctx);
    }
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || isChildSession()) return;
    const key = sessionKey(ctx);
    const activeCooldowns = (Object.keys(deps.getSessionNavState(ctx.cwd, key).cooldowns) as NavProvider[])
      .filter(provider => cooldown(ctx, provider));
    const intent = deps.parseNavIntent(event.text, activeCooldowns);
    if (!intent) return;
    const { action, providers } = intent;
    for (const provider of providers) {
      if (action === "bypass") deps.setProviderBypass(ctx.cwd, key, provider, "user continued without provider");
      else deps.clearProviderOverride(ctx.cwd, key, provider);
      log(ctx, { event: "decision", provider, action });
    }
    const names = providers.join(", ");
    ctx.ui?.notify?.(action === "bypass" ? `Bypassed ${names} for this session.` : `Cleared navigation overrides for ${names}.`, "info");
  });
  pi.on("before_agent_start", (_, ctx) => {
    log(ctx, { event: "turn", role: agentRole(ctx), available: pi.getActiveTools().filter(t => navigation.test(t)) });
  });
  pi.on("tool_call", async (event, ctx) => {
    if (isChildSession() && childClosed) return { block: true, reason: closedNotice };
    const { toolName: tool, toolCallId: id } = event;
    if (!isChildSession() && subagentTools.has(tool)) {
      activeSubagents++;
      syncRepairWidget(ctx);
    }
    if (shell.has(tool) && !isBypassed(ctx, "lsp") && (hasLspTools() || worker())) {
      const paths = new Map<string, string>();
      try { before.set(id, { stamp: deps.workspaceFingerprint(ctx.cwd, paths), paths, head: worker() ? deps.workspaceHead(ctx.cwd) : undefined }); }
      catch { before.delete(id); }
    }
    if (!navigation.test(tool)) return;
    log(ctx, { event: "attempt", tool, id });
    if (tool.startsWith("lsp_") && !isBypassed(ctx, "lsp")) await synchronize(ctx, tool, generation);
  });
  pi.on("tool_result", (event, ctx) => {
    const { toolName: tool, toolCallId: id } = event;
    const append = (text: string) => ({ content: [...(event.content ?? []), { type: "text" as const, text }] });
    if (!isChildSession() && subagentTools.has(tool)) {
      activeSubagents = Math.max(0, activeSubagents - 1);
      syncRepairWidget(ctx);
      if (activeSubagents === 0) {
        const report = flushPendingFailures(ctx, true);
        return report ? append(report) : undefined;
      }
      return undefined;
    }
    const provider = navigation.exec(tool)?.[1] as NavProvider | undefined;
    if (provider) {
      const details = event.details as {
        failed?: boolean; ok?: boolean; closed?: boolean; kind?: FailureKind;
        bypassed?: boolean; backgroundRepair?: boolean; cooldown?: unknown; readOnly?: boolean; unavailable?: boolean;
      } | undefined;
      const skipped = Boolean(details?.bypassed || details?.backgroundRepair || details?.cooldown || details?.readOnly);
      const failed = !!(event.isError || details?.failed || details?.unavailable || details?.ok === false);
      log(ctx, skipped ? { event: "result", tool, id, skipped: true } : { event: "result", tool, id, ok: !failed });
      const text = event.content?.filter(c => c.type === "text").map(c => c.text).join("\n") ?? "";
      if (details?.closed === true && isChildSession()) {
        closeChild(ctx, provider, details.kind ?? "repair", text);
      } else if (failed && !details?.closed && !details?.unavailable && !skipped) {
        return append(failure(ctx, provider, text));
      }
      return;
    }
    const previous = before.get(id);
    before.delete(id);
    if (childClosed || (!shell.has(tool) && !edits.has(tool)) || isBypassed(ctx, "lsp")) return;
    if (shell.has(tool)) {
      if (!previous) return;
      const paths = new Map<string, string>();
      try {
        if (previous.stamp === deps.workspaceFingerprint(ctx.cwd, paths)) return;
        if (worker()) {
          for (const file of new Set([...paths.keys(), ...previous.paths.keys()])) {
            if (source(file) && previous.paths.get(file) !== paths.get(file)) changed.add(file);
          }
          if (previous.head) for (const file of deps.changedSince(ctx.cwd, previous.head)) if (source(file)) changed.add(file);
        }
      } catch { /* A snapshot error does not block the shell or later LSP checks. */ }
    } else {
      if (event.isError) return;
      if (worker()) for (const file of targets(ctx.cwd, event.input ?? {})) changed.add(file);
    }
    log(ctx, { event: "invalidate", tool, id });
    if (changed.size || hasLspTools()) schedule(ctx);
  });
  pi.on("turn_end", async (_, ctx) => {
    flushPendingFailures(ctx, false);
    const session = generation;
    await flushLsp();
    if (session === generation && notices.size) {
      pi.sendMessage({ customType: "navigation-verification", content: [...notices].join("\n"), display: true },
        { deliverAs: "steer" });
      notices.clear();
    }
  });
  pi.on("agent_end", flushLsp);
  pi.on("session_shutdown", async (_, ctx) => {
    stopRepairWidget();
    activeSubagents = 0;
    await flushLsp();
    generation++;
    resetLsp();
    if (!isChildSession() && ctx?.cwd) {
      try {
        const key = sessionKey(ctx);
        if (key) deps.cleanupSessionNavState(ctx.cwd, key);
      } catch { /* Missing session or workspace; cleanup is best effort. */ }
    }
  });

  pi.registerCommand("nav", {
    description: `Show navigation status or manage overrides (${NAV_USAGE})`,
    getArgumentCompletions: getNavCompletions,
    handler: async (args, ctx) => {
      const [action = "status", name, ...extra] = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const provider = name ? normalizeProviderName(name) : undefined;
      if (extra.length || (name && !provider) || (action === "status" && name) || (action === "bypass" && !provider)) {
        ctx.ui.notify(`Usage: ${NAV_USAGE}`, "warning");
        return;
      }
      const key = sessionKey(ctx);
      if (action === "status") {
        ctx.ui.notify(deps.formatNavStatus(deps.getSessionNavState(ctx.cwd, key), deps.getActiveRepairs(ctx.cwd)), "info");
      } else if (action === "bypass" && provider) {
        deps.setProviderBypass(ctx.cwd, key, provider, "user continued without provider");
        ctx.ui.notify(`Bypassed ${provider} for this session.`, "info");
      } else if (action === "clear" || action === "retry") {
        const retryProviders = action === "retry" ? graphProviders.filter(p => provider
          ? p === provider : isBypassed(ctx, p) || cooldown(ctx, p)) : [];
        deps.clearProviderOverride(ctx.cwd, key, provider);
        if (!retryProviders.length) {
          ctx.ui.notify(`Cleared navigation overrides${provider ? ` for ${provider}` : ""}.`, "info");
          return;
        }
        const session = generation;
        ctx.ui.notify(`Started background repair for ${retryProviders.join(", ")}.`, "info");
        for (const p of retryProviders) {
          void deps.startBackgroundRepair(ctx.cwd, p, {
            sessionKey: key,
            onComplete(outcome, error) {
              if (outcome !== "failure" || generation !== session) return;
              if (error) {
                const kind = error.kind === "env" ? "env" : error.kind === "timeout" ? "timeout" : "repair";
                if (error.kind !== "read_only") {
                  try { deps.recordProviderFailure(ctx.cwd, key, p, kind, error.message); }
                  catch { log(ctx, { event: "state_write_failed", provider: p }); }
                }
              }
              ctx.ui.notify(`Background repair for ${p} failed: ${cleanNavigationReason(error?.message ?? "")}`, "warning");
            },
          });
        }
      } else {
        ctx.ui.notify(`Usage: ${NAV_USAGE}`, "warning");
      }
    },
  });

  return { failure, sessionKey, isBypassed, cooldown };
}
