import { formatProviderName, formatRepairVerb } from "./navigation-animation.ts";
import type { NavProvider, PendingFailureGroup, RepairActivity, SessionNavState } from "./navigation-state.ts";

export type Provider = NavProvider;

export interface NavIntent {
  action: "bypass" | "retry";
  providers: NavProvider[];
}

export function normalizeProviderName(raw: string): NavProvider | undefined {
  switch (raw.trim().toLowerCase()) {
    case "graphify": return "graphify";
    case "lsp": return "lsp";
    case "crg":
    case "code-review-graph":
    case "code_review_graph": return "crg";
  }
}

const providerSeparator = /\s*(?:,\s*(?:and\s+)?|\s+and\s+)\s*/;
const bypass = /^(?:(?:(?:continue|proceed|go ahead) )?without|skip|ignore|bypass|don['’]t use|do not use) (.+)$/;
const retry = /^(?:retry|re-run|rerun|fixed) (.+)$|^try (.+) again$/;
const genericGraph = /^(?:the )?graphs?$/;

export function parseNavIntent(text: string, activeCooldownProviders: readonly NavProvider[] = []): NavIntent | undefined {
  const request = text.trim().toLowerCase().replace(/\s+/g, " ").replace(/^please,? /, "")
    .replace(/[.!]+$/, "").replace(/,? please$/, "");
  const bypassMatch = bypass.exec(request);
  const retryMatch = retry.exec(request);
  const action = bypassMatch || /^(?:(?:continue|proceed) with|use) standard tools$/.test(request) ? "bypass"
    : retryMatch ? "retry" : undefined;
  if (!action) return;
  const target = bypassMatch?.[1] ?? retryMatch?.[1] ?? retryMatch?.[2];
  const explicit = target?.split(providerSeparator).map(normalizeProviderName);
  const graphs = activeCooldownProviders.filter(provider => provider !== "lsp");
  let providers: readonly NavProvider[] = [];
  if (explicit?.every(provider => provider !== undefined)) {
    providers = explicit;
  } else if ((!target && action === "bypass") || (target && genericGraph.test(target))) {
    providers = action === "bypass" && !graphs.length ? activeCooldownProviders : graphs;
  }
  return providers.length ? { action, providers: [...new Set(providers)] } : undefined;
}

export function cleanNavigationReason(reason: string): string {
  const clean = reason.replace(/\p{Cc}/gu, " ").replace(/\s+/gu, " ").trim();
  return (clean.length > 220 ? `${clean.slice(0, 219)}…` : clean) || "No error details provided";
}

const displayProvider = (provider: NavProvider) => provider === "lsp" ? provider : formatProviderName(provider);
const failureLabels = { env: "environment/install error", timeout: "timed out (60s cap)", repair: "auto-repair failed" };

export function formatConsolidatedFailureReport(groups: readonly PendingFailureGroup[]): string {
  if (!groups.length) return "";
  const lines = groups.map(({ provider, kind, reason, count, agents }) =>
    `- ${displayProvider(provider)} — ${failureLabels[kind]}: ${cleanNavigationReason(reason)} (${count} subagent${count === 1 ? "" : "s"}${agents.length ? `: ${agents.map(cleanNavigationReason).join(", ")}` : ""})`);
  const example = displayProvider(groups[0].provider);
  return [
    "Navigation failures in subagents:", ...lines,
    `Affected subagents were closed cleanly, not paused. Reply “continue without ${example}” or “retry ${example}”, or run /nav.`,
    "Orchestrator: wait for the user's decision rather than auto-spawning replacements.",
  ].join("\n");
}

export const NAV_USAGE = "/nav status | bypass <provider> | retry [provider] | clear [provider]";

export interface NavCompletionItem {
  value: string;
  label: string;
  description?: string;
}

const NAV_SUBCOMMANDS: readonly { action: string; value: string; label: string; description: string }[] = [
  { action: "status", value: "status", label: "status", description: "Show active repairs, bypasses, and cooldowns" },
  { action: "bypass", value: "bypass ", label: "bypass <provider>", description: "Skip a provider for this session" },
  { action: "retry", value: "retry", label: "retry [provider]", description: "Clear overrides and start background repair" },
  { action: "clear", value: "clear", label: "clear [provider]", description: "Clear session bypasses and cooldowns" },
];

type NavProviderAction = "bypass" | "retry" | "clear";

const NAV_PROVIDER_COMPLETIONS: Record<
  NavProviderAction,
  readonly { provider: NavProvider; aliases: readonly string[]; description: string }[]
> = {
  bypass: [
    { provider: "graphify", aliases: ["graphify"], description: "Skip Graphify for this session" },
    { provider: "crg", aliases: ["crg", "code-review-graph", "code_review_graph"], description: "Skip code-review-graph for this session" },
    { provider: "lsp", aliases: ["lsp"], description: "Skip LSP for this session" },
  ],
  retry: [
    { provider: "graphify", aliases: ["graphify"], description: "Clear override and repair Graphify in background" },
    { provider: "crg", aliases: ["crg", "code-review-graph", "code_review_graph"], description: "Clear override and repair code-review-graph in background" },
    { provider: "lsp", aliases: ["lsp"], description: "Clear LSP session override" },
  ],
  clear: [
    { provider: "graphify", aliases: ["graphify"], description: "Clear Graphify bypass and cooldown" },
    { provider: "crg", aliases: ["crg", "code-review-graph", "code_review_graph"], description: "Clear code-review-graph bypass and cooldown" },
    { provider: "lsp", aliases: ["lsp"], description: "Clear LSP bypass and cooldown" },
  ],
};

export function getNavCompletions(argumentPrefix: string): NavCompletionItem[] | null {
  const trimmedStart = argumentPrefix.trimStart();
  const spaceIndex = trimmedStart.search(/\s/);

  if (spaceIndex === -1) {
    const query = trimmedStart.toLowerCase();
    const matches = NAV_SUBCOMMANDS
      .filter(item => item.action.startsWith(query))
      .map(({ value, label, description }) => ({ value, label, description }));
    return matches.length > 0 ? matches : null;
  }

  const action = trimmedStart.slice(0, spaceIndex).toLowerCase();
  if (action !== "bypass" && action !== "retry" && action !== "clear") return null;

  const rest = trimmedStart.slice(spaceIndex + 1).trimStart();
  if (/\s/.test(rest)) return null;

  const query = rest.toLowerCase();
  const matches = NAV_PROVIDER_COMPLETIONS[action]
    .filter(item => item.aliases.some(alias => alias.startsWith(query)))
    .map(item => ({
      value: `${action} ${item.provider}`,
      label: item.provider,
      description: item.description,
    }));
  return matches.length > 0 ? matches : null;
}

export function formatNavStatus(state: SessionNavState, activeRepairs: readonly RepairActivity[], now = Date.now()): string {
  const repairs = activeRepairs.map(({ provider, mode }) => `${formatRepairVerb(mode)} ${displayProvider(provider)}`);
  const bypasses = (Object.keys(state.bypasses) as NavProvider[]).map(displayProvider);
  const cooldowns = (Object.keys(state.cooldowns) as NavProvider[])
    .flatMap(provider => {
      const cooldown = state.cooldowns[provider];
      if (!cooldown || (cooldown.until !== undefined && cooldown.until <= now)) return [];
      const seconds = Math.ceil(((cooldown.until ?? now) - now) / 1000);
      const remaining = cooldown.kind === "env" ? "rest of session" : `${Math.floor(seconds / 60)}m ${seconds % 60}s remaining`;
      return `${displayProvider(provider)} (${remaining})`;
    });
  return [
    `Active repairs: ${repairs.join(", ") || "none"}`,
    `Session bypasses: ${bypasses.join(", ") || "none"}`,
    `Active cooldowns: ${cooldowns.join(", ") || "none"}`,
    `Usage: ${NAV_USAGE}`,
  ].join("\n");
}
