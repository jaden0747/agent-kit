import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import {
  CONFIG_DIR_NAME,
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { cacheSavings, recentGrowth } from "../session-stats.ts";
import { type Totals } from "../statusline.ts";

export interface GitDiffCounts {
  added: number;
  removed: number;
}

export interface CompactionConfig {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

export interface PendingUsageSnapshot {
  input?: number;
  output?: number;
}

// Pi 1.10 may expose a synthetic model before the first provider login.
export function selectedModel(ctx: ExtensionContext) {
  const model = ctx.model;
  return model?.provider === "unknown" && model.id === "unknown" && model.api === "unknown" ? undefined : model;
}

export function displayPath(cwd: string): string {
  const fromHome = relative(homedir(), cwd).replaceAll("\\", "/");
  if (fromHome === ".." || fromHome.startsWith("../") || isAbsolute(fromHome)) return cwd.replaceAll("\\", "/");
  return fromHome ? `~/${fromHome}` : "~";
}

export function collectTotals(ctx: ExtensionContext) {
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
      const assistantUsage = message.usage;
      turns++;
      if (message.durationMs && assistantUsage?.output > 0) {
        timedOutput += assistantUsage.output;
        timedMs += message.durationMs;
      }
      if (assistantUsage?.cacheRead > 0 || assistantUsage?.cacheWrite > 0) {
        cached++;
        const price = assistantUsage.input === 0
          ? ctx.modelRegistry?.find?.(message.provider, message.model)?.cost
          : undefined;
        const estimate = cacheSavings(assistantUsage, price);
        if (estimate !== undefined) {
          saved += estimate;
          priced++;
        }
      }
      if (assistantUsage) {
        reads += assistantUsage.cacheRead ?? 0;
        promptTokens += (assistantUsage.input ?? 0) + (assistantUsage.cacheRead ?? 0) + (assistantUsage.cacheWrite ?? 0);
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
  const last = branch.findLast(
    (entry) => entry.type === "compaction" || (entry.type === "message" && entry.message.role === "assistant"),
  );
  if (
    model &&
    last?.type === "message" &&
    last.message.role === "assistant" &&
    last.message.provider === model.provider &&
    last.message.model === model.id
  ) {
    const usage = last.message.usage;
    const read = usage?.cacheRead;
    const write = usage?.cacheWrite ?? 0;
    if (read > 0 || (read === 0 && write > 0)) {
      const denom = (usage.input ?? 0) + read + write;
      if (denom > 0) totals.latestCacheHit = (100 * read) / denom;
    } else if (usage && ((usage.input ?? 0) > 0 || (usage.output ?? 0) > 0 || (usage.totalTokens ?? 0) > 0)) {
      totals.latestCacheHit = null;
    }
  }

  return {
    ...totals,
    turns,
    tools,
    compactions,
    reads,
    reuse: cached && promptTokens ? (reads / promptTokens) * 100 : undefined,
    savings: priced && priced === cached ? saved : undefined,
    speed: timedMs ? (timedOutput * 1000) / timedMs : undefined,
    growth: recentGrowth(branch, model?.provider, model?.id),
  };
}

export function compactionSettings(cwd: string, projectTrusted: boolean): CompactionConfig {
  const readSetting = (filePath: string) => {
    try {
      return JSON.parse(readFileSync(filePath, "utf8"))?.compaction;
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

export function parseGitNumstat(stdout: string): GitDiffCounts | undefined {
  let added = 0;
  let removed = 0;
  for (const record of stdout.split("\0")) {
    const counts = /^(\d+)\t(\d+)\t/.exec(record);
    if (!counts) continue; // Binary files and rename paths have no counts.
    added += Number(counts[1]);
    removed += Number(counts[2]);
  }
  return added || removed ? { added, removed } : undefined;
}

export function formatActiveToolsLabel(labels: readonly string[]): string {
  const first = labels[0] ?? "";
  if (labels.length <= 1) return first;
  const action = first.match(/^(Reading|Editing|Writing) /)?.[1];
  return action && labels.every((label) => label.startsWith(`${action} `))
    ? `${action} ${labels.length} files`
    : `Running ${labels.length} tools`;
}

export function extractChunkUsage(
  chunk: Record<string, unknown>,
  message?: { role?: string; usage?: PendingUsageSnapshot },
): PendingUsageSnapshot | undefined {
  const fromPartial = "partial" in chunk
    ? (chunk.partial as { usage?: PendingUsageSnapshot } | undefined)?.usage
    : undefined;
  const fromMessage = "message" in chunk
    ? (chunk.message as { usage?: PendingUsageSnapshot } | undefined)?.usage
    : undefined;
  const fromError = "error" in chunk
    ? (chunk.error as { usage?: PendingUsageSnapshot } | undefined)?.usage
    : undefined;
  return fromPartial ?? fromMessage ?? fromError ?? (message?.role === "assistant" ? message.usage : undefined);
}
