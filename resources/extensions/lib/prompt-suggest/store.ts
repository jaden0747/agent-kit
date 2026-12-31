import { isPlainObject, readJsonObject, writeJsonAtomic } from "../atomic-json.ts";
import type { PromptSuggestPrefs, PromptSuggestStats, SuggestionUsage } from "./types.ts";

export function createEmptyStats(): PromptSuggestStats {
  return {
    shown: 0,
    accepted: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    estCostUsd: 0,
  };
}

function toNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function toNonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseStats(raw: unknown): PromptSuggestStats {
  if (!isPlainObject(raw)) return createEmptyStats();
  return {
    shown: toNonNegInt(raw.shown),
    accepted: toNonNegInt(raw.accepted),
    errors: toNonNegInt(raw.errors),
    inputTokens: toNonNegInt(raw.inputTokens),
    outputTokens: toNonNegInt(raw.outputTokens),
    estCostUsd: toNonNegNumber(raw.estCostUsd),
  };
}

export function loadPrefs(filePath: string): PromptSuggestPrefs {
  try {
    const raw = readJsonObject(filePath);
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
      stats: parseStats(raw.stats),
    };
  } catch {
    return {
      enabled: true,
      stats: createEmptyStats(),
    };
  }
}

export function savePrefs(filePath: string, prefs: PromptSuggestPrefs): void {
  writeJsonAtomic(filePath, prefs, { mode: 0o600 });
}

export function addUsage(stats: PromptSuggestStats, usage: SuggestionUsage): PromptSuggestStats {
  return {
    ...stats,
    inputTokens: stats.inputTokens + toNonNegInt(usage.inputTokens),
    outputTokens: stats.outputTokens + toNonNegInt(usage.outputTokens),
    estCostUsd: stats.estCostUsd + toNonNegNumber(usage.estCostUsd),
  };
}

function formatAcceptRate(stats: PromptSuggestStats): string {
  if (stats.shown <= 0) return "0%";
  const pct = Math.round((stats.accepted / stats.shown) * 100);
  return `${pct}%`;
}

function formatCost(usd: number): string {
  if (usd <= 0) return "$0.0000";
  if (usd < 0.0001) return `<$0.0001`;
  return `$${usd.toFixed(4)}`;
}

function formatRow(label: string, stats: PromptSuggestStats): string {
  return `${label}: ${stats.shown} shown, ${stats.accepted} accepted (${formatAcceptRate(stats)}), ${stats.errors} err, ${stats.inputTokens} in / ${stats.outputTokens} out tok, ${formatCost(stats.estCostUsd)}`;
}

export function formatStatsReport(
  session: PromptSuggestStats,
  lifetime: PromptSuggestStats,
  modelRef: string | undefined,
  enabled: boolean,
): string {
  const status = !modelRef
    ? "off (set 'suggestion model' in /profile)"
    : enabled
      ? `on (${modelRef})`
      : `off (${modelRef})`;
  return [
    `Prompt suggest: ${status}`,
    formatRow("Session", session),
    formatRow("Lifetime", lifetime),
  ].join("\n");
}
