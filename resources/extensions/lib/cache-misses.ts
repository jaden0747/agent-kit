import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";

const NOISE_FLOOR_TOKENS = 1024;
export const CACHE_MISS_IDLE_HINT_MS = 5 * 60_000;
export const CACHE_PROBE_ENTRY_TYPE = "kit-cache-probe";

export type CacheProbe = {
  systemHash: string;
  systemLen: number;
  toolsHash: string;
  toolHashes: Record<string, string>;
  thinking: string;
  modelKey: string;
};

export type CacheProbeToolInfo = {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
  readonly outputSchema?: unknown;
  readonly promptGuidelines?: unknown;
};

export type CacheProbeInput = {
  payload?: unknown;
  systemPrompt?: string;
  activeTools?: readonly string[];
  allTools?: readonly CacheProbeToolInfo[];
  thinkingLevel?: string;
  modelKey?: string;
};

type ReadRate = (provider: string, model: string) => number | undefined;
type Request = {
  tokens: number;
  modelKey: string;
  timestamp: number;
  reportedCache: boolean;
  probe: CacheProbe | undefined;
};
type ScanState = {
  previous: Request | undefined;
  activeProbe: CacheProbe | undefined;
};

export type CacheMiss = {
  entryId: string;
  timestamp: number;
  modelKey: string;
  missedTokens: number;
  missedCost: number;
  idleMs: number;
  modelChanged: boolean;
  causes: string[];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalSerialize(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(String(value));
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value !== "object") return "null";

  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => (item === undefined || typeof item === "function" || typeof item === "symbol"
        ? "null"
        : canonicalSerialize(item, seen)));
      return `[${items.join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const entryValue = record[key];
      if (entryValue === undefined || typeof entryValue === "function" || typeof entryValue === "symbol") continue;
      entries.push(`${JSON.stringify(key)}:${canonicalSerialize(entryValue, seen)}`);
    }
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function sha256Hex(text: string, length: number): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

function countSystemTextChars(value: unknown): { chars: number; found: boolean } {
  if (typeof value === "string") return { chars: value.length, found: true };
  if (Array.isArray(value)) {
    let chars = 0;
    let found = false;
    for (const item of value) {
      const sub = countSystemTextChars(item);
      if (sub.found) {
        chars += sub.chars;
        found = true;
      }
    }
    return { chars, found };
  }
  if (!isPlainObject(value)) return { chars: 0, found: false };
  if (typeof value.text === "string") return { chars: value.text.length, found: true };
  if (value.parts !== undefined) return countSystemTextChars(value.parts);
  if (value.content !== undefined) return countSystemTextChars(value.content);
  return { chars: 0, found: false };
}

function findPayloadSystem(payload: Record<string, unknown>): { found: true; value: unknown } | { found: false } {
  if (payload.system !== undefined && payload.system !== null) {
    return { found: true, value: payload.system };
  }
  if (payload.instructions !== undefined && payload.instructions !== null) {
    return { found: true, value: payload.instructions };
  }
  if (payload.systemInstruction !== undefined && payload.systemInstruction !== null) {
    return { found: true, value: payload.systemInstruction };
  }
  if (payload.system_instruction !== undefined && payload.system_instruction !== null) {
    return { found: true, value: payload.system_instruction };
  }
  const config = isPlainObject(payload.config) ? payload.config : undefined;
  if (config) {
    if (config.systemInstruction !== undefined && config.systemInstruction !== null) {
      return { found: true, value: config.systemInstruction };
    }
    if (config.system_instruction !== undefined && config.system_instruction !== null) {
      return { found: true, value: config.system_instruction };
    }
  }
  if (Array.isArray(payload.messages)) {
    const leading: unknown[] = [];
    for (const message of payload.messages) {
      if (!isPlainObject(message)) break;
      const role = message.role;
      if (role === "system" || role === "developer") leading.push(message);
      else break;
    }
    if (leading.length > 0) return { found: true, value: leading };
  }
  if (Array.isArray(payload.input)) {
    const leading: unknown[] = [];
    for (const item of payload.input) {
      if (!isPlainObject(item)) break;
      if (item.type === "additional_tools") continue;
      const role = item.role;
      if (role === "system" || role === "developer") leading.push(item);
      else break;
    }
    if (leading.length > 0) return { found: true, value: leading };
  }
  return { found: false };
}

export function hasPayloadSystem(payload: unknown): boolean {
  return isPlainObject(payload) && findPayloadSystem(payload).found;
}

export function hasPayloadTools(payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  if (Array.isArray(payload.tools)) return true;
  return isPlainObject(payload.config) && Array.isArray(payload.config.tools);
}

function extractSystem(
  payload: Record<string, unknown> | undefined,
  fallback: string | undefined,
): { hashInput: string; textLen: number } {
  if (payload) {
    const found = findPayloadSystem(payload);
    if (found.found) {
      const value = found.value;
      if (typeof value === "string") return { hashInput: value, textLen: value.length };
      const hashInput = canonicalSerialize(value);
      const measured = countSystemTextChars(value);
      return { hashInput, textLen: measured.found ? measured.chars : hashInput.length };
    }
  }
  const text = fallback ?? "";
  return { hashInput: text, textLen: text.length };
}

function extractToolName(tool: unknown): string | undefined {
  if (!isPlainObject(tool)) return undefined;
  if (typeof tool.name === "string" && tool.name.length > 0) return tool.name;
  if (isPlainObject(tool.function) && typeof tool.function.name === "string" && tool.function.name.length > 0) {
    return tool.function.name;
  }
  return undefined;
}

function normalizeToolInfo(tool: CacheProbeToolInfo): Record<string, unknown> {
  const out: Record<string, unknown> = { name: tool.name };
  if (tool.description !== undefined) out.description = tool.description;
  if (tool.parameters !== undefined) out.parameters = tool.parameters;
  if (tool.outputSchema !== undefined) out.outputSchema = tool.outputSchema;
  if (tool.promptGuidelines !== undefined) out.promptGuidelines = tool.promptGuidelines;
  return out;
}

function extractTools(
  payload: Record<string, unknown> | undefined,
  activeTools: readonly string[] | undefined,
  allTools: readonly CacheProbeToolInfo[] | undefined,
): { toolsHash: string; toolHashes: Record<string, string> } {
  const entries: [string, string][] = [];
  const config = payload && isPlainObject(payload.config) ? payload.config : undefined;
  const payloadTools = payload && Array.isArray(payload.tools)
    ? payload.tools
    : config && Array.isArray(config.tools)
      ? config.tools
      : undefined;

  if (payloadTools) {
    for (let i = 0; i < payloadTools.length; i++) {
      const tool = payloadTools[i];
      const name = extractToolName(tool);
      if (name) {
        entries.push([name, sha256Hex(canonicalSerialize(tool), 8)]);
      } else if (isPlainObject(tool) && Array.isArray(tool.functionDeclarations)) {
        for (let j = 0; j < tool.functionDeclarations.length; j++) {
          const decl = tool.functionDeclarations[j];
          const declName = extractToolName(decl) ?? `tool_${i}_${j}`;
          entries.push([declName, sha256Hex(canonicalSerialize(decl), 8)]);
        }
      } else {
        entries.push([`tool_${i}`, sha256Hex(canonicalSerialize(tool), 8)]);
      }
    }
  } else if (activeTools) {
    const byName = new Map<string, CacheProbeToolInfo>();
    for (const tool of allTools ?? []) byName.set(tool.name, tool);
    for (const name of activeTools) {
      const tool = byName.get(name);
      entries.push([name, sha256Hex(canonicalSerialize(tool ? normalizeToolInfo(tool) : { name }), 8)]);
    }
  } else if (allTools) {
    for (const tool of allTools) {
      entries.push([tool.name, sha256Hex(canonicalSerialize(normalizeToolInfo(tool)), 8)]);
    }
  }

  const toolHashes: Record<string, string> = Object.create(null);
  for (const [name, hash] of entries) {
    toolHashes[name] = Object.hasOwn(toolHashes, name)
      ? sha256Hex(`${toolHashes[name]}:${hash}`, 8)
      : hash;
  }
  return {
    toolsHash: sha256Hex(canonicalSerialize(entries), 16),
    toolHashes,
  };
}

function normalizeThinkingValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed.toLowerCase() : undefined;
  }
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "number") return String(value);
  if (!isPlainObject(value)) return sha256Hex(canonicalSerialize(value), 8);

  if (typeof value.type === "string") {
    const type = value.type.toLowerCase();
    if (type === "disabled") return "off";
    if (type === "adaptive") return "adaptive";
    if (type === "enabled" && typeof value.budget_tokens === "number") {
      return `budget:${value.budget_tokens}`;
    }
    return type;
  }
  if (typeof value.enabled === "boolean") {
    return value.enabled ? "enabled" : "off";
  }
  if (typeof value.effort === "string") {
    return value.effort.trim().toLowerCase() || undefined;
  }
  if (typeof value.thinkingLevel === "string") {
    return value.thinkingLevel.trim().toLowerCase() || undefined;
  }
  if (typeof value.thinkingBudget === "number") {
    return value.thinkingBudget === 0 ? "off" : `budget:${value.thinkingBudget}`;
  }
  return sha256Hex(canonicalSerialize(value), 8);
}

function hasEffortOrBudget(value: unknown, normalized: string): boolean {
  if (normalized === "off" || normalized.startsWith("budget:")) return true;
  if (isPlainObject(value)) {
    if (typeof value.effort === "string" && value.effort.trim().length > 0) return true;
    if (typeof value.thinkingLevel === "string" && value.thinkingLevel.trim().length > 0) return true;
    if (typeof value.thinkingBudget === "number") return true;
    if (typeof value.budget_tokens === "number") return true;
  }
  return false;
}

function extractThinking(payload: Record<string, unknown> | undefined, fallback: string | undefined): string {
  if (payload) {
    const outputEffort = isPlainObject(payload.output_config)
      ? normalizeThinkingValue(payload.output_config.effort)
      : undefined;
    const reasoningEffort = normalizeThinkingValue(payload.reasoning_effort);
    const effort = outputEffort ?? reasoningEffort;
    if (payload.thinking !== undefined && payload.thinking !== null) {
      const base = normalizeThinkingValue(payload.thinking);
      if (base) return effort && !hasEffortOrBudget(payload.thinking, base) ? `${base}/${effort}` : base;
    }
    if (payload.reasoning !== undefined && payload.reasoning !== null) {
      const reasoning = normalizeThinkingValue(payload.reasoning);
      if (reasoning) return effort && !hasEffortOrBudget(payload.reasoning, reasoning) ? `${reasoning}/${effort}` : reasoning;
    }
    if (reasoningEffort) return reasoningEffort;
    if (outputEffort) return outputEffort;
    if (isPlainObject(payload.generationConfig)
      && payload.generationConfig.thinkingConfig !== undefined
      && payload.generationConfig.thinkingConfig !== null) {
      const gemini = normalizeThinkingValue(payload.generationConfig.thinkingConfig);
      if (gemini) return gemini;
    }
    const config = isPlainObject(payload.config) ? payload.config : undefined;
    if (config && config.thinkingConfig !== undefined && config.thinkingConfig !== null) {
      const gemini = normalizeThinkingValue(config.thinkingConfig);
      if (gemini) return gemini;
    }
  }
  return normalizeThinkingValue(fallback) ?? "off";
}

export function buildCacheProbe(input: CacheProbeInput): CacheProbe {
  const payload = isPlainObject(input.payload) ? input.payload : undefined;
  const { hashInput, textLen } = extractSystem(payload, input.systemPrompt);
  const { toolsHash, toolHashes } = extractTools(payload, input.activeTools, input.allTools);
  const thinking = extractThinking(payload, input.thinkingLevel);
  const modelKey = input.modelKey ?? (payload && typeof payload.model === "string" ? payload.model : "");
  return {
    systemHash: sha256Hex(hashInput, 16),
    systemLen: textLen,
    toolsHash,
    toolHashes,
    thinking,
    modelKey,
  };
}

export function parseCacheProbe(data: unknown): CacheProbe | undefined {
  if (!isPlainObject(data)) return undefined;
  const { systemHash, systemLen, toolsHash, toolHashes, thinking, modelKey } = data;
  if (typeof systemHash !== "string") return undefined;
  if (typeof systemLen !== "number" || !Number.isFinite(systemLen) || systemLen < 0) return undefined;
  if (typeof toolsHash !== "string") return undefined;
  if (!isPlainObject(toolHashes)) return undefined;
  const copiedHashes: Record<string, string> = Object.create(null);
  for (const [name, hash] of Object.entries(toolHashes)) {
    if (typeof hash !== "string") return undefined;
    copiedHashes[name] = hash;
  }
  if (typeof thinking !== "string") return undefined;
  if (typeof modelKey !== "string") return undefined;
  return { systemHash, systemLen, toolsHash, toolHashes: copiedHashes, thinking, modelKey };
}

export function probesEqual(a: CacheProbe | undefined, b: CacheProbe | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.systemHash !== b.systemHash || a.systemLen !== b.systemLen) return false;
  if (a.toolsHash !== b.toolsHash || a.thinking !== b.thinking || a.modelKey !== b.modelKey) return false;
  const aKeys = Object.keys(a.toolHashes);
  const bKeys = Object.keys(b.toolHashes);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b.toolHashes, key) || a.toolHashes[key] !== b.toolHashes[key]) return false;
  }
  return true;
}

export function findLastBranchProbe(entries: readonly SessionEntry[]): CacheProbe | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "custom" && entry.customType === CACHE_PROBE_ENTRY_TYPE) {
      const probe = parseCacheProbe(entry.data);
      if (probe) return probe;
    }
  }
  return undefined;
}

export function diffCacheProbes(prev: CacheProbe, next: CacheProbe): string[] {
  const causes: string[] = [];
  if (prev.systemHash !== next.systemHash) {
    const delta = next.systemLen - prev.systemLen;
    if (delta > 0) causes.push(`system prompt (+${delta} chars)`);
    else if (delta < 0) causes.push(`system prompt (${delta} chars)`);
    else causes.push("system prompt changed");
  }
  if (prev.toolsHash !== next.toolsHash) {
    const added: string[] = [];
    const removed: string[] = [];
    const changed: string[] = [];
    for (const [name, hash] of Object.entries(next.toolHashes)) {
      if (!Object.hasOwn(prev.toolHashes, name)) added.push(name);
      else if (prev.toolHashes[name] !== hash) changed.push(name);
    }
    for (const name of Object.keys(prev.toolHashes)) {
      if (!Object.hasOwn(next.toolHashes, name)) removed.push(name);
    }
    added.sort();
    removed.sort();
    changed.sort();
    if (added.length === 0 && removed.length === 0 && changed.length === 0) {
      causes.push("tools reordered");
    } else {
      const items = [
        ...added.slice(0, 3).map((name) => `+${name}`),
        ...removed.slice(0, 3).map((name) => `-${name}`),
        ...changed.slice(0, 3).map((name) => `~${name}`),
      ];
      const shown = items.slice(0, 4);
      const remaining = added.length + removed.length + changed.length - shown.length;
      if (remaining > 0) shown.push(`+${remaining} more`);
      causes.push(`tools ${shown.join(", ")}`);
    }
  }
  if (prev.thinking !== next.thinking) {
    causes.push(`thinking ${prev.thinking}→${next.thinking}`);
  }
  return causes;
}

function promptTokens(usage: Usage) {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function scanEntry(entry: SessionEntry, state: ScanState, readRate: ReadRate, misses: Map<string, CacheMiss>): ScanState {
  if (entry.type === "custom" && entry.customType === CACHE_PROBE_ENTRY_TYPE) {
    const probe = parseCacheProbe(entry.data);
    return probe ? { ...state, activeProbe: probe } : state;
  }
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    return { previous: undefined, activeProbe: state.activeProbe };
  }
  if (entry.type === "usage" && entry.kind === "cache_warm") {
    const tokens = promptTokens(entry.usage);
    return tokens > 0
      ? {
          ...state,
          previous: {
            tokens,
            modelKey: `${entry.provider}/${entry.model}`,
            timestamp: Date.parse(entry.timestamp),
            reportedCache: true,
            probe: state.activeProbe,
          },
        }
      : state;
  }
  if (entry.type !== "message" || entry.message.role !== "assistant") return state;

  const { usage, provider, model, responseModel, timestamp } = entry.message;
  const tokens = promptTokens(usage);
  if (tokens <= 0) return state;

  const modelKey = `${provider}/${responseModel ?? model}`;
  const { previous, activeProbe } = state;
  const reportedCache = (previous?.reportedCache ?? false) || usage.cacheRead + usage.cacheWrite > 0;
  if (previous && reportedCache) {
    // Only the overlapping portion of the two prompts could have been reused.
    const missedTokens = Math.min(previous.tokens, tokens) - usage.cacheRead;
    if (missedTokens > NOISE_FLOOR_TOKENS) {
      const paidTokens = usage.input + usage.cacheWrite;
      const paidPerToken = paidTokens > 0 ? (usage.cost.input + usage.cost.cacheWrite) / paidTokens : 0;
      const readPerToken = usage.cacheRead > 0
        ? usage.cost.cacheRead / usage.cacheRead
        : (readRate(provider, model) ?? 0) / 1_000_000;
      const causes = previous.probe && activeProbe ? diffCacheProbes(previous.probe, activeProbe) : [];
      misses.set(entry.id, {
        entryId: entry.id,
        timestamp,
        modelKey,
        missedTokens,
        missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
        idleMs: Math.max(0, timestamp - previous.timestamp),
        modelChanged: modelKey !== previous.modelKey,
        causes,
      });
    }
  }
  return {
    ...state,
    previous: { tokens, modelKey, timestamp, reportedCache, probe: activeProbe },
  };
}

/** Apply Pi 1.12's cache-waste rules once per entry, inheriting state only from its parent. */
export function collectCacheMisses(entries: readonly SessionEntry[], readRate: ReadRate): CacheMiss[] {
  const ids = new Set(entries.map((entry) => entry.id));
  const children = new Map<string | null, SessionEntry[]>();
  for (const entry of entries) {
    const parentId = entry.parentId !== null && ids.has(entry.parentId) ? entry.parentId : null;
    const siblings = children.get(parentId);
    if (siblings) siblings.push(entry);
    else children.set(parentId, [entry]);
  }

  const misses = new Map<string, CacheMiss>();
  const pending: { entries: SessionEntry[]; state: ScanState }[] = [
    { entries: children.get(null) ?? [], state: { previous: undefined, activeProbe: undefined } },
  ];
  while (pending.length > 0) {
    const { entries: siblings, state } = pending.pop()!;
    for (const entry of siblings) {
      const nextState = scanEntry(entry, state, readRate, misses);
      const descendants = children.get(entry.id);
      if (descendants) pending.push({ entries: descendants, state: nextState });
    }
  }
  return entries.flatMap(({ id }) => {
    const miss = misses.get(id);
    return miss ? [miss] : [];
  });
}
