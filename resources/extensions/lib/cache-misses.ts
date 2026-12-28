import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";

const NOISE_FLOOR_TOKENS = 1024;
export const CACHE_MISS_IDLE_HINT_MS = 5 * 60_000;

type ReadRate = (provider: string, model: string) => number | undefined;
type Request = {
  tokens: number;
  modelKey: string;
  timestamp: number;
  reportedCache: boolean;
};

export type CacheMiss = {
  entryId: string;
  timestamp: number;
  modelKey: string;
  missedTokens: number;
  missedCost: number;
  idleMs: number;
  modelChanged: boolean;
};

function promptTokens(usage: Usage) {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function scanEntry(entry: SessionEntry, previous: Request | undefined, readRate: ReadRate, misses: Map<string, CacheMiss>): Request | undefined {
  if (entry.type === "compaction" || entry.type === "branch_summary") return undefined;
  if (entry.type === "usage" && entry.kind === "cache_warm") {
    const tokens = promptTokens(entry.usage);
    return tokens > 0
      ? { tokens, modelKey: `${entry.provider}/${entry.model}`, timestamp: Date.parse(entry.timestamp), reportedCache: true }
      : previous;
  }
  if (entry.type !== "message" || entry.message.role !== "assistant") return previous;

  const { usage, provider, model, responseModel, timestamp } = entry.message;
  const tokens = promptTokens(usage);
  if (tokens <= 0) return previous;

  const modelKey = `${provider}/${responseModel ?? model}`;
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
      misses.set(entry.id, {
        entryId: entry.id,
        timestamp,
        modelKey,
        missedTokens,
        missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
        idleMs: Math.max(0, timestamp - previous.timestamp),
        modelChanged: modelKey !== previous.modelKey,
      });
    }
  }
  return { tokens, modelKey, timestamp, reportedCache };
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
  const pending: { entries: SessionEntry[]; previous: Request | undefined }[] = [
    { entries: children.get(null) ?? [], previous: undefined },
  ];
  while (pending.length > 0) {
    const { entries: siblings, previous } = pending.pop()!;
    for (const entry of siblings) {
      const request = scanEntry(entry, previous, readRate, misses);
      const descendants = children.get(entry.id);
      if (descendants) pending.push({ entries: descendants, previous: request });
    }
  }
  return entries.flatMap(({ id }) => {
    const miss = misses.get(id);
    return miss ? [miss] : [];
  });
}
