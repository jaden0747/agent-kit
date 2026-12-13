import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compact, type IdleIndicator } from "./statusline.ts";

const SUPPORTED_PROVIDERS = new Set(["openai", "openai-codex", "anthropic", "kimi-coding"]);
const MINUTE = 60_000;
const DEFAULT_MIN_TOKENS = 50_000;
export type CacheRetentionMode = "short" | "long";

export function isCachepointProvider(provider: string | undefined): boolean {
  return provider !== undefined && SUPPORTED_PROVIDERS.has(provider);
}

// Pi restricts getFlag() to the extension that registered the flag.
function numericFlag(name: string, fallback: number, minimum: number, argv = process.argv) {
  for (const [index, arg] of argv.entries()) {
    if (arg !== name && !arg.startsWith(`${name}=`)) continue;
    const parsed = Number(arg.split("=")[1] ?? argv[index + 1]);
    if (Number.isFinite(parsed) && parsed >= minimum) return Math.floor(parsed);
  }
  return fallback;
}

export function parseCachepointMinTokens(argv = process.argv) {
  return numericFlag("--cachepoint-min-tokens", DEFAULT_MIN_TOKENS, 1, argv);
}

export function effectiveRetention(
  model: { provider?: string; compat?: unknown } | undefined,
  env?: Record<string, string>,
): CacheRetentionMode {
  const requested = env?.PI_CACHE_RETENTION ?? process.env.PI_CACHE_RETENTION;
  if (!model || requested !== "long") return "short";
  const disablesLong = typeof model.compat === "object" && model.compat !== null &&
    (model.compat as Record<string, unknown>).supportsLongCacheRetention === false;
  if (model.provider === "openai-codex" || model.provider === "kimi-coding" || disablesLong) return "short";
  return "long";
}

// pi-cachepoint's conservative scheduling windows, not provider eviction signals.
export function cachepointWindow(provider: string | undefined, retention: CacheRetentionMode) {
  const minutes = retention === "short" ? 5 : provider === "anthropic" ? 60 : 1440;
  return { ttlMs: minutes * MINUTE, deadlineMs: (minutes - (retention === "short" ? 1 : 5)) * MINUTE };
}

export function formatIdleElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function countdown(ms: number) {
  return formatIdleElapsed(Math.ceil(ms / 1000) * 1000);
}

export class CachepointIdleTracker {
  private requestStartedAt?: number;
  private cacheActivityAt?: number;
  private idleSince?: number;
  private result?: IdleIndicator;
  private completed = false;
  private retention: CacheRetentionMode = "short";
  private version = 0;
  private readonly minTokens: number;
  private readonly summaryBudget: number;

  constructor(minTokens = parseCachepointMinTokens(), summaryBudget = numericFlag("--cachepoint-max-summary-tokens", 8192, 256)) {
    this.minTokens = minTokens;
    this.summaryBudget = summaryBudget;
  }

  clear() {
    this.version++;
    this.requestStartedAt = this.cacheActivityAt = this.idleSince = undefined;
    this.result = undefined;
    this.completed = false;
  }

  onAgentStart() {
    this.clear();
  }

  onProviderRequest(provider: string | undefined, compacting: boolean, now = Date.now()) {
    if (!isCachepointProvider(provider) || compacting) return;
    this.requestStartedAt = now;
    this.completed = false;
    this.cacheActivityAt = undefined;
  }

  onProviderResponse(ctx: ExtensionContext, status: number, compacting: boolean, now = Date.now()) {
    if (!isCachepointProvider(ctx.model?.provider) || compacting || status < 200 || status >= 300) return;
    this.cacheActivityAt = this.requestStartedAt ?? now;
    this.requestStartedAt = this.idleSince = undefined;
    this.syncRetention(ctx);
  }

  onAssistantMessageEnd(ctx: ExtensionContext, message: { provider?: string; stopReason?: string }, compacting: boolean) {
    if (compacting || message.provider !== ctx.model?.provider) return;
    this.completed = message.stopReason === "stop";
    // Codex WebSocket requests do not emit after_provider_response.
    if (message.provider !== "openai-codex" || this.requestStartedAt === undefined) return;
    if (this.completed || message.stopReason === "toolUse") this.onProviderResponse(ctx, 200, false);
    this.requestStartedAt = undefined;
  }

  onSettled(ctx: ExtensionContext, ok: boolean, now = Date.now()) {
    if (!ok) this.completed = false;
    if (this.cacheActivityAt !== undefined) this.syncRetention(ctx);
    else if (ok && !this.result) this.idleSince = now;
  }

  onCompacted(before: number, after?: number) {
    this.clear();
    const label = "✓ Compacted";
    let text = label;
    if (before > 0 && after != null && after > 0) {
      const change = Math.round((after / before - 1) * 100);
      text += ` ${compact(before)} → ~${compact(after)} (${change > 0 ? "+" : ""}${change}%)`;
    }
    this.result = { text, shortText: label, tone: "mint" };
  }

  private syncRetention(ctx: ExtensionContext) {
    this.retention = effectiveRetention(ctx.model);
    const model = ctx.model;
    const registry = ctx.modelRegistry;
    if (!model || !registry?.getApiKeyAndHeaders) return;
    const version = ++this.version;
    void registry.getApiKeyAndHeaders(model).then(
      (auth) => {
        if (version !== this.version) return;
        this.retention = effectiveRetention(model, auth.ok ? auth.env : undefined);
      },
      () => {},
    );
  }

  shouldTick(running: boolean, compacting: boolean, provider?: string, now = Date.now()): boolean {
    if (running || compacting) return false;
    if (this.cacheActivityAt === undefined) return this.idleSince !== undefined;
    return !provider || now - this.cacheActivityAt < cachepointWindow(provider, this.retention).ttlMs;
  }

  indicator(options: {
    installed?: boolean;
    running: boolean;
    compacting: boolean;
    provider?: string;
    tokens?: number | null;
    maximum?: number;
    maxOutput?: number;
    cachepointStatus?: string;
    now?: number;
  }): IdleIndicator | undefined {
    const status = options.cachepointStatus?.trim();
    if (this.result && !options.running && !options.compacting) return this.result;
    if (status && /summariz/i.test(status)) return { text: "✻ Compacting...", tone: "aurora" };
    if (options.compacting || options.running) return undefined;
    const now = options.now ?? Date.now();
    const elapsed = this.cacheActivityAt == null ? undefined : Math.max(0, now - this.cacheActivityAt);
    const { ttlMs, deadlineMs } = cachepointWindow(options.provider, this.retention);
    const remaining = elapsed == null ? 0 : deadlineMs - elapsed;
    const { tokens, maximum } = options;
    const budget = Math.min(this.summaryBudget, options.maxOutput || this.summaryBudget);
    const noRoom = tokens != null && !!maximum && tokens + budget + 1024 >= maximum;
    const eligible = options.installed && this.completed && tokens != null && tokens >= this.minTokens && !noRoom;
    // Prefer the extension's own countdown; don't continue a predicted one after its deadline.
    const native = status?.match(/^cachepoint in (\d+[ms](?: \d+s)?)$/i)?.[1];
    if (!noRoom && (native || (eligible && remaining > 0 && remaining <= MINUTE))) {
      const time = native ?? countdown(remaining);
      const urgent = /^(?:[0-9]|10)s$/.test(time);
      return { text: `◷ Compact in ${time}`, shortText: `◷ ${time}`, tone: urgent ? "orange" : "amber" };
    }
    if (!options.installed || !isCachepointProvider(options.provider)) {
      const start = this.idleSince ?? this.cacheActivityAt;
      return start == null ? undefined : { text: `◇ Idle ${formatIdleElapsed(now - start)}`, tone: "muted" };
    }
    if (elapsed == null) return { text: "◇ Cachepoint ready", shortText: "◇ Ready", tone: "muted" };
    if (elapsed >= ttlMs) return { text: "◇ Cache may have expired", shortText: "◇ Cache uncertain", tone: "amber" };

    const fraction = (ttlMs - elapsed) / ttlMs;
    const filled = Math.ceil(8 * fraction);
    const bar = "█".repeat(filled) + "░".repeat(8 - filled);
    const window = `~${countdown(ttlMs - elapsed)}`;
    let detail = "";
    if (tokens != null && tokens < this.minTokens) {
      const target = compact(this.minTokens);
      detail = compact(tokens) === target ? `Cachepoint <${target}` : `Cachepoint ${compact(tokens)}/${target}`;
    } else if (noRoom) detail = "No summary room";
    else if (eligible && remaining > 0) detail = `Compact ~${countdown(remaining)}`;
    const suffix = detail ? ` · ${detail}` : "";
    return {
      text: `⚡ ${bar} ${window}${suffix}`,
      mediumText: `⚡ Cache ${window}${suffix}`,
      shortText: eligible && remaining > 0 ? `◷ ${detail}` : `⚡ Cache ${window}`,
      tone: "mint", fraction,
    };
  }
}
