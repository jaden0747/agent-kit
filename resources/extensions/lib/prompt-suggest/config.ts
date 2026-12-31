import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isPlainObject, readJsonObject } from "../atomic-json.ts";

export const DEBOUNCE_MS = 400;
export const TIMEOUT_MS = 6000;
export const MAX_OUTPUT_TOKENS = 128;
export const MIN_COLUMNS = 24;
export const MAX_MESSAGES = 10;
export const MAX_CONTEXT_CHARS = 7500;
export const MAX_TOOL_TARGET_CHARS = 48;
export const HINT_TEXT = "  [Tab]";
export const PROMPT_GLOW_INSTALLED_EVENT = "prompt-glow:installed";
export const PROMPT_SUGGEST_CONFIG_CHANGED_EVENT = "prompt-suggest:config-changed";

export function defaultPrefsPath(agentDir = getAgentDir()): string {
  return join(agentDir, "prompt-suggest.json");
}

export function defaultSettingsPath(agentDir = getAgentDir()): string {
  return join(agentDir, "settings.json");
}

export function parseModelRef(ref: string): { provider: string; id: string } | undefined {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (!trimmed || /\s/.test(trimmed) || slash <= 0 || slash === trimmed.length - 1) {
    return undefined;
  }
  return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

export function resolvePromptSuggestModelRef(settings: Record<string, unknown>): string | undefined {
  const section = settings.promptSuggest;
  if (!isPlainObject(section)) return undefined;
  const raw = section.model;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "off" || trimmed === "none") return undefined;
  return parseModelRef(trimmed) ? trimmed : undefined;
}

export function readSuggestionModelRef(agentDir?: string): string | undefined {
  try {
    const settings = readJsonObject(defaultSettingsPath(agentDir));
    return resolvePromptSuggestModelRef(settings);
  } catch {
    return undefined;
  }
}
