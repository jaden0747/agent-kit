import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import {
  AGENTMEMORY_PACKAGE_ENTRY,
  DEFAULT_AGENTMEMORY_URL,
  KIT_MEMORY_STATE_FILE,
  applySectionGuidance,
  extractAppendedGuidance,
  formatAgentMemoryStatus,
  isNoSessionArgv,
  normalizeToolObserve,
  resolveAgentMemoryEnabled,
  saveAgentMemoryState,
  type SystemPromptEventLike,
} from "./lib/agentmemory.ts";
import { isChildSession } from "./lib/child-compaction.ts";

export interface AgentMemoryExtensionDeps {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  statePath?: () => string;
  loadPlugin?: () => Promise<{ default: (pi: ExtensionAPI) => unknown }>;
}

const SUBCOMMANDS = [
  { value: "status", label: "status", description: "Show AgentMemory opt-in state and capture settings" },
  { value: "on", label: "on", description: "Opt in to AgentMemory for parent sessions (takes effect after /reload)" },
  { value: "off", label: "off", description: "Disable AgentMemory for parent sessions (takes effect after /reload)" },
] as const;

type BeforeAgentStartHandler = (
  event: SystemPromptEventLike & { messageType?: string },
  ctx: unknown,
) => unknown;

type BeforeAgentStartResult = {
  systemPrompt?: string;
  message?: unknown;
  [key: string]: unknown;
};

interface TurnCaptureState {
  isUserTurn: boolean;
}

function wrapBeforeAgentStart(
  handler: BeforeAgentStartHandler,
  turnState: TurnCaptureState,
): BeforeAgentStartHandler {
  return async (event, ctx) => {
    // Do not observe/recall synthetic or internal non-user triggers.
    // Track turn origin so agent_end/tool_result/tool_call/context cannot capture
    // synthetic output with a stale lastPrompt or enrich with synthetic file paths.
    turnState.isUserTurn = false;
    if (event.messageType !== "user") return undefined;
    const result = (await handler(event, ctx)) as BeforeAgentStartResult | undefined;
    turnState.isUserTurn = true;
    if (!result || result.systemPrompt === undefined) return result;
    const { systemPrompt, ...rest } = result;
    const guidance = extractAppendedGuidance(event.systemPrompt, systemPrompt);
    if (guidance) {
      const promptUpdate = applySectionGuidance(event, "agentmemory", guidance);
      if (promptUpdate) return { ...rest, ...promptUpdate };
      return Object.keys(rest).length > 0 ? rest : undefined;
    }
    if (systemPrompt === event.systemPrompt) {
      return Object.keys(rest).length > 0 ? rest : undefined;
    }
    return result;
  };
}

const TURN_GATED_EVENTS = new Set(["agent_end", "tool_result", "tool_call", "context"]);

function wrapTurnGatedHandler(
  handler: (event: unknown, ctx: unknown) => unknown,
  turnState: TurnCaptureState,
): (event: unknown, ctx: unknown) => unknown {
  return (event, ctx) => {
    if (!turnState.isUserTurn) return undefined;
    return handler(event, ctx);
  };
}

function createAgentMemoryPiProxy(pi: ExtensionAPI, turnState: TurnCaptureState): ExtensionAPI {
  return new Proxy(pi, {
    get(target, prop, receiver) {
      if (prop === "on") {
        return (eventName: string, handler: unknown) => {
          if (eventName === "before_agent_start" && typeof handler === "function") {
            return target.on(
              eventName,
              wrapBeforeAgentStart(handler as BeforeAgentStartHandler, turnState) as never,
            );
          }
          if (TURN_GATED_EVENTS.has(eventName) && typeof handler === "function") {
            return target.on(
              eventName as never,
              wrapTurnGatedHandler(
                handler as (event: unknown, ctx: unknown) => unknown,
                turnState,
              ) as never,
            );
          }
          return target.on(eventName as never, handler as never);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function createParentAgentMemoryExtension(deps: AgentMemoryExtensionDeps = {}) {
  return async function parentAgentMemory(pi: ExtensionAPI) {
    const env = deps.env ?? process.env;
    const argv = deps.argv ?? process.argv;
    // Never load, spool, or register /memory in child or ephemeral --no-session processes.
    if (isChildSession() || isNoSessionArgv(argv)) return;

    const statePath = deps.statePath ? deps.statePath() : join(getAgentDir(), KIT_MEMORY_STATE_FILE);
    let loaded = false;
    let loadError: string | undefined;

    pi.registerCommand("memory", {
      description: "Inspect or toggle opt-in AgentMemory (/memory [status|on|off])",
      getArgumentCompletions(argumentPrefix: string) {
        const prefix = argumentPrefix.trim().toLowerCase();
        if (prefix.includes(" ")) return null;
        const matches = SUBCOMMANDS.filter((item) => item.value.startsWith(prefix));
        return matches.length > 0 ? [...matches] : null;
      },
      async handler(args, ctx) {
        const sub = args.trim().toLowerCase().split(/\s+/)[0] || "status";
        if (sub === "on" || sub === "off") {
          const next = sub === "on";
          try {
            saveAgentMemoryState(statePath, { enabled: next });
            if (ctx.hasUI) {
              const envOverride = env.KIT_AGENTMEMORY === "0" || env.KIT_AGENTMEMORY === "1";
              const note = envOverride
                ? ` Note: KIT_AGENTMEMORY=${env.KIT_AGENTMEMORY} currently overrides kit-memory.json.`
                : "";
              ctx.ui.notify(
                `AgentMemory ${next ? "enabled" : "disabled"} in ${KIT_MEMORY_STATE_FILE}. Run /reload or restart Pi to apply.${note}`,
                "info",
              );
            }
          } catch (error) {
            if (ctx.hasUI) {
              ctx.ui.notify(`Failed to save ${KIT_MEMORY_STATE_FILE}: ${(error as Error).message}`, "warning");
            }
          }
          return;
        }
        if (sub !== "status") {
          if (ctx.hasUI) ctx.ui.notify("Usage: /memory [status|on|off]", "warning");
          return;
        }
        const resolved = resolveAgentMemoryEnabled(env, statePath);
        const status = formatAgentMemoryStatus({
          enabled: resolved.enabled,
          source: resolved.source,
          loaded,
          toolObserve: normalizeToolObserve(env.AGENTMEMORY_TOOL_OBSERVE),
          url: env.AGENTMEMORY_URL ?? DEFAULT_AGENTMEMORY_URL,
          loadError,
        });
        if (ctx.hasUI) ctx.ui.notify(status, "info");
      },
    });

    const initial = resolveAgentMemoryEnabled(env, statePath);
    if (!initial.enabled) return;

    // Conservative default: disable automatic tool_result capture unless explicitly "1".
    env.AGENTMEMORY_TOOL_OBSERVE = normalizeToolObserve(env.AGENTMEMORY_TOOL_OBSERVE);

    const loadPlugin = deps.loadPlugin ?? (async () => {
      // Installed beside extensions/ in Pi's agent directory; dynamic variable keeps tsc bundler clean.
      const entry = new URL(AGENTMEMORY_PACKAGE_ENTRY, import.meta.url).href;
      return (await import(entry)) as { default: (pi: ExtensionAPI) => unknown };
    });

    const turnState: TurnCaptureState = { isUserTurn: false };
    try {
      const plugin = await loadPlugin();
      if (typeof plugin?.default !== "function") {
        throw Error("AgentMemory package did not export a default extension function.");
      }
      await plugin.default(createAgentMemoryPiProxy(pi, turnState));
      // Clear turn capture flag after all plugin agent_end handlers run and on session resets.
      pi.on("agent_end", () => {
        turnState.isUserTurn = false;
      });
      pi.on("session_start", () => {
        turnState.isUserTurn = false;
      });
      loaded = true;
    } catch (error) {
      loadError = error instanceof Error ? error.message : String(error);
      pi.on("session_start", (_event, ctx) => {
        if (ctx.hasUI) {
          ctx.ui.notify(`AgentMemory failed to load: ${loadError}`, "warning");
        }
      });
    }
  };
}

export default createParentAgentMemoryExtension();
