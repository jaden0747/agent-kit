// Only retain usage numbers from normal responses. No credential lookup or polling.
export type Quota = { minutes: number; left: number; reset?: number };

function number(value: unknown) {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function windowUsage(minutes: unknown, used: unknown, reset: unknown, after: unknown, now: number): Quota[] {
  const duration = number(minutes), percent = number(used);
  if (!duration || !Number.isInteger(duration) || duration > 525600 || percent == null || percent > 100) return [];
  const at = number(reset), seconds = number(after);
  const end = at != null ? at * 1000 : seconds != null ? now + seconds * 1000 : undefined;
  if (end != null && end <= now) return [];
  return [{ minutes: duration, left: 100 - percent, reset: end && end <= now + duration * 60000 + 60000 ? end : undefined }];
}

export function headerQuota(provider: string | undefined, headers: Record<string, string>, now = Date.now()): Quota[] {
  if (!headers || (provider !== "openai-codex" && provider !== "anthropic")) return [];
  const h = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  if (provider === "anthropic") {
    return ["5h", "7d"].flatMap(label => {
      const key = `anthropic-ratelimit-unified-${label}`;
      const used = number(h[`${key}-utilization`]);
      return windowUsage(label === "5h" ? 300 : 10080, used == null ? undefined : used * 100, h[`${key}-reset`], undefined, now);
    });
  }
  return ["primary", "secondary"].flatMap(name => {
    const key = `x-codex-${name}`;
    return windowUsage(h[`${key}-window-minutes`], h[`${key}-used-percent`], h[`${key}-reset-at`], h[`${key}-reset-after-seconds`], now);
  });
}

export function streamQuota(data: unknown, now = Date.now()): Quota[] {
  const event = record(data);
  if (event?.type !== "codex.rate_limits" || (event.limit_id && event.limit_id !== "codex")) return [];
  const limits = record(event.rate_limits);
  return ["primary", "secondary"].flatMap(name => {
    const w = record(limits?.[name]);
    if (!w) return [];
    const seconds = number(w.limit_window_seconds);
    return windowUsage(w.window_minutes ?? (seconds && seconds / 60), w.used_percent, w.reset_at, w.reset_after_seconds, now);
  });
}

export function quotaLabel(q: Quota, now: number) {
  const m = q.minutes;
  const duration = m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`;
  const pct = q.left > 0 && q.left < 1 ? "<1" : q.left < 100 && q.left > 99 ? ">99" : Math.round(q.left);
  const cells = Math.round(q.left / 20);
  const bar = "▰".repeat(cells) + "▱".repeat(5 - cells);
  const remaining = q.reset && q.reset > now ? Math.ceil((q.reset - now) / 60000) : 0;
  const time = remaining >= 1440 ? `${Math.floor(remaining / 1440)}d ${Math.floor(remaining % 1440 / 60)}h`
    : remaining >= 60 ? `${Math.floor(remaining / 60)}h ${remaining % 60}m` : `${remaining}m`;
  const reset = q.left <= 20 && remaining ? ` ↻${time}` : "";
  return { duration, bar, value: `${pct}%`, reset };
}
