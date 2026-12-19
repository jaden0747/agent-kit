import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Usage, ModelCost } from "@earendil-works/pi-ai";

// Compare cached tokens (including writes) with the same input at normal price.
// Pi records component costs even for subscriptions; this is not a billing credit.
export function cacheSavings(usage: Usage, pricing?: ModelCost): number | undefined {
  const { input, cacheRead, cacheWrite, cost } = usage;
  const cached = cacheRead + cacheWrite;
  if (!(cached > 0) || !cost || !Number.isFinite(cost.cacheRead + cost.cacheWrite)) return;
  let unit = input > 0 ? cost.input / input : 0;
  if (input === 0 && pricing) {
    let threshold = -1;
    unit = pricing.input / 1e6;
    for (const tier of pricing.tiers ?? []) {
      if (cached > tier.inputTokensAbove && tier.inputTokensAbove > threshold) {
        unit = tier.input / 1e6;
        threshold = tier.inputTokensAbove;
      }
    }
  }
  if (unit > 0 && Number.isFinite(unit)) return cached * unit - cost.cacheRead - cost.cacheWrite;
}

// A Pi turn is one assistant response, including a tool-using response. Never
// compare across model changes, compaction boundaries or a shrinking context.
export function recentGrowth(branch: SessionEntry[], provider?: string, model?: string) {
  const changes: number[] = [];
  let newer: number | undefined;
  for (let i = branch.length - 1; i >= 0 && changes.length < 6; i--) {
    const entry = branch[i]!;
    if (entry.type === "compaction") break;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const message = entry.message;
    if (message.provider !== provider || message.model !== model) break;
    if (message.stopReason === "aborted" || message.stopReason === "error") continue;
    const usage = message.usage;
    if (!usage) continue;
    const size = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    if (!(size > 0)) continue;
    if (newer !== undefined) {
      if (newer < size) break;
      changes.push(newer - size);
    }
    newer = size;
  }
  if (changes.length < 3) return;
  changes.sort((a, b) => a - b);
  return (changes[Math.floor((changes.length - 1) / 2)]! + changes[Math.floor(changes.length / 2)]!) / 2;
}

export function forecast(growth: number | undefined, context: { tokens: number | null; contextWindow: number } | undefined,
  settings: { enabled: boolean; reserveTokens: number }) {
  if (!settings.enabled || !growth || !context?.tokens || !(context.contextWindow > settings.reserveTokens)) return;
  const headroom = context.contextWindow - settings.reserveTokens - context.tokens;
  if (headroom > 0) return Math.ceil(headroom / growth);
}

export function latency(ms: number) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function dollars(amount: number) {
  return amount < 0.01 ? "<$0.01" : `$${amount.toFixed(2)}`;
}
