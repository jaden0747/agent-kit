import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isChildSession } from "./lib/child-compaction.ts";
import {
  DEFAULT_MAX_EVENTS,
  DEFAULT_TIMEOUT_MS,
  MAX_EVENTS_LIMIT,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MonitorManager,
  formatDuration,
  formatMonitorStatus,
} from "./lib/monitor.ts";
import type { MonitorEvent, MonitorSnapshot } from "./lib/monitor.ts";

const STATUS_KEY = "monitor";

export default function monitorExtension(pi: ExtensionAPI) {
  if (isChildSession()) return;

  let activeCtx: ExtensionContext | undefined;

  function updateStatus(active: readonly MonitorSnapshot[]): void {
    if (!activeCtx || activeCtx.mode !== "tui" || typeof activeCtx.ui?.setStatus !== "function") return;
    if (active.length === 0) {
      activeCtx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const label = active.length === 1 ? "◉ 1 monitor" : `◉ ${active.length} monitors`;
    activeCtx.ui.setStatus(STATUS_KEY, label);
  }

  function deliverEvent(event: MonitorEvent): void {
    pi.sendMessage(
      {
        customType: "monitor-event",
        content: event.text,
        display: true,
        details: {
          monitorId: event.monitorId,
          kind: event.kind,
          reason: event.reason,
          exitCode: event.exitCode,
          signal: event.signal,
          eventsSent: event.eventsSent,
        },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }

  const manager = new MonitorManager({
    onEvent: deliverEvent,
    onStatusChange: updateStatus,
  });

  function stopAll(): void {
    manager.stopAll();
    updateStatus([]);
  }

  pi.registerTool({
    name: "monitor",
    label: "Monitor",
    description:
      "Start a background shell command that streams stdout line events back into this conversation (coalesced into batches). Use for watching CI checks, deploys, logs, or file changes instead of polling in a loop.",
    promptSnippet: "Start a background command whose stdout lines stream back as events",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run in the background." }),
      description: Type.Optional(Type.String({ description: "Short human-readable label for this monitor." })),
      timeout_ms: Type.Optional(
        Type.Number({
          description: `Timeout in ms (default ${DEFAULT_TIMEOUT_MS}, min ${MIN_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}). Ignored when persistent is true.`,
        }),
      ),
      persistent: Type.Optional(
        Type.Boolean({ description: "If true, disable the timeout and run until stopped or session ends." }),
      ),
      max_events: Type.Optional(
        Type.Number({
          description: `Max batched events before auto-stopping (default ${DEFAULT_MAX_EVENTS}, max ${MAX_EVENTS_LIMIT}).`,
        }),
      ),
      include_stderr: Type.Optional(
        Type.Boolean({ description: "If true, stream stderr lines as events too (default false; stderr tail is still shown on non-zero exit)." }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      activeCtx = ctx;
      try {
        const snapshot = manager.start({
          command: params.command,
          description: params.description,
          cwd: ctx.cwd,
          timeoutMs: params.timeout_ms,
          persistent: params.persistent,
          maxEvents: params.max_events,
          includeStderr: params.include_stderr,
        });
        const budget = snapshot.persistent ? "persistent" : `timeout ${formatDuration(snapshot.timeoutMs)}`;
        const text = `Started monitor ${snapshot.id}: ${snapshot.description} (${budget}, max ${snapshot.maxEvents} events). Output lines will arrive as follow-up events; stop with monitor_stop.`;
        return {
          content: [{ type: "text", text }],
          details: snapshot,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Failed to start monitor: ${message}` }],
          details: { error: message },
          isError: true,
        };
      }
    },
  });

  pi.registerTool({
    name: "monitor_list",
    label: "List monitors",
    description: "List active background monitors in this session.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      activeCtx = ctx;
      const list = manager.list();
      return {
        content: [{ type: "text", text: formatMonitorStatus(list) }],
        details: { monitors: list },
      };
    },
  });

  pi.registerTool({
    name: "monitor_stop",
    label: "Stop monitor",
    description: "Stop an active background monitor by id, or pass 'all' to stop every monitor.",
    parameters: Type.Object({
      id: Type.String({ description: "Monitor id (e.g. 'mon-1') or 'all'." }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      activeCtx = ctx;
      const target = params.id.trim();
      if (target === "all") {
        const count = manager.stopAll();
        return {
          content: [{ type: "text", text: count === 0 ? "No active monitors to stop." : `Stopped ${count} monitor${count === 1 ? "" : "s"}.` }],
          details: { stopped: count },
        };
      }
      const ok = manager.stop(target);
      if (!ok) {
        return {
          content: [{ type: "text", text: `No active monitor with id '${target}'.` }],
          details: { stopped: false, id: target },
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: `Stopped monitor ${target}.` }],
        details: { stopped: true, id: target },
      };
    },
  });

  pi.registerCommand?.("monitor", {
    description: "Inspect or stop active background monitors (/monitor [list|stop <id>|stop-all])",
    getArgumentCompletions(prefix: string) {
      const trimmed = prefix.trimStart();
      if (!trimmed.includes(" ")) {
        const items = [
          { value: "list", label: "list", description: "Show active monitors" },
          { value: "stop ", label: "stop <id>", description: "Stop a specific monitor" },
          { value: "stop-all", label: "stop-all", description: "Stop all active monitors" },
        ].filter((item) => item.value.trim().startsWith(trimmed));
        return items.length > 0 ? items : null;
      }
      if (/^stop\s+/i.test(trimmed)) {
        const idPrefix = trimmed.replace(/^stop\s+/i, "");
        const items = manager
          .list()
          .filter((m) => m.id.startsWith(idPrefix))
          .map((m) => ({ value: `stop ${m.id}`, label: m.id, description: m.description }));
        return items.length > 0 ? items : null;
      }
      return null;
    },
    async handler(rawArgs, ctx) {
      activeCtx = ctx;
      const args = rawArgs.trim();
      if (!args || args === "list") {
        ctx.ui.notify(formatMonitorStatus(manager.list()), "info");
        return;
      }
      if (args === "stop-all" || args === "clear") {
        const count = manager.stopAll();
        ctx.ui.notify(count === 0 ? "No active monitors." : `Stopped ${count} monitor${count === 1 ? "" : "s"}.`, "info");
        return;
      }
      const stopMatch = /^stop\s+(\S+)$/.exec(args);
      if (stopMatch) {
        const id = stopMatch[1];
        const ok = manager.stop(id);
        ctx.ui.notify(ok ? `Stopped monitor ${id}.` : `No active monitor with id '${id}'.`, ok ? "info" : "warning");
        return;
      }
      ctx.ui.notify("Usage: /monitor [list|stop <id>|stop-all]", "warning");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    activeCtx = ctx;
    updateStatus(manager.list());
  });

  pi.on("session_before_switch", () => {
    stopAll();
  });

  pi.on("session_shutdown", () => {
    stopAll();
    activeCtx = undefined;
  });
}
