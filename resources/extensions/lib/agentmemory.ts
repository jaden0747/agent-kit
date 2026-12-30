import { readJsonObject, writeJsonAtomic } from "./atomic-json.ts";

export const KIT_MEMORY_STATE_FILE = "kit-memory.json";
export const AGENTMEMORY_PACKAGE_ENTRY = "../npm/node_modules/@agentmemory/pi/dist/index.mjs";
export const DEFAULT_TOOL_OBSERVE = "0";
export const DEFAULT_AGENTMEMORY_URL = "http://localhost:3111";

export interface AgentMemoryState {
  enabled: boolean;
}

export interface AgentMemoryResolution {
  enabled: boolean;
  source: "env" | "state" | "default";
}

export interface SystemPromptEventLike {
  systemPrompt?: string;
  systemPromptOptions?: {
    forceSystemPrompt?: string;
    sections?: Record<string, string>;
  };
}

export function isNoSessionArgv(argv: readonly string[]): boolean {
  return argv.includes("--no-session");
}

export function readAgentMemoryState(filePath: string): AgentMemoryState {
  try {
    const data = readJsonObject(filePath);
    return { enabled: data.enabled === true };
  } catch {
    return { enabled: false };
  }
}

export function saveAgentMemoryState(filePath: string, state: AgentMemoryState): void {
  writeJsonAtomic(filePath, { enabled: state.enabled }, { mode: 0o600 });
}

export function resolveAgentMemoryEnabled(
  env: NodeJS.ProcessEnv,
  stateFilePath: string,
): AgentMemoryResolution {
  if (env.KIT_AGENTMEMORY === "1") return { enabled: true, source: "env" };
  if (env.KIT_AGENTMEMORY === "0") return { enabled: false, source: "env" };
  const state = readAgentMemoryState(stateFilePath);
  return state.enabled
    ? { enabled: true, source: "state" }
    : { enabled: false, source: "default" };
}

export function normalizeToolObserve(value: string | undefined): "0" | "1" {
  return value === "1" ? "1" : DEFAULT_TOOL_OBSERVE;
}

export function extractAppendedGuidance(
  basePrompt: string | undefined,
  returnedPrompt: string | undefined,
): string | undefined {
  if (returnedPrompt === undefined) return undefined;
  const base = basePrompt ?? "";
  if (returnedPrompt === base) return undefined;
  if (!base) {
    const trimmed = returnedPrompt.trim();
    return trimmed || undefined;
  }
  const prefix = `${base}\n\n`;
  if (returnedPrompt.startsWith(prefix)) {
    const trimmed = returnedPrompt.slice(prefix.length).trim();
    return trimmed || undefined;
  }
  if (returnedPrompt.startsWith(base)) {
    const trimmed = returnedPrompt.slice(base.length).trim();
    return trimmed || undefined;
  }
  return undefined;
}

export function applySectionGuidance(
  event: SystemPromptEventLike,
  sectionKey: string,
  guidance: string,
): { systemPrompt: string } | undefined {
  const options = event.systemPromptOptions;
  if (options?.forceSystemPrompt !== undefined) {
    return { systemPrompt: `${options.forceSystemPrompt}\n\n${guidance}` };
  }
  if (options?.sections) {
    options.sections[sectionKey] = guidance;
    return undefined;
  }
  return {
    systemPrompt: event.systemPrompt ? `${event.systemPrompt}\n\n${guidance}` : guidance,
  };
}

export interface AgentMemoryStatusInfo {
  enabled: boolean;
  source: AgentMemoryResolution["source"];
  loaded: boolean;
  toolObserve: string;
  url: string;
  loadError?: string;
}

export function formatAgentMemoryStatus(info: AgentMemoryStatusInfo): string {
  const lines = [
    `AgentMemory: ${info.enabled ? "enabled" : "disabled"} (${info.source}) | loaded: ${info.loaded ? "yes" : "no"}`,
    `Tool capture (AGENTMEMORY_TOOL_OBSERVE): ${info.toolObserve} | Server: ${info.url}`,
  ];
  if (info.loadError) {
    lines.push(`Load error: ${info.loadError}`);
  }
  if (!info.enabled) {
    lines.push("Use /memory on (then /reload) or KIT_AGENTMEMORY=1 to opt in.");
  } else if (!info.loaded && !info.loadError) {
    lines.push("Run /reload or restart Pi to load AgentMemory.");
  }
  return lines.join("\n");
}
