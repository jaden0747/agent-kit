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
  const normalizedHeaders = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  if (provider === "anthropic") {
    return ["5h", "7d"].flatMap(label => {
      const key = `anthropic-ratelimit-unified-${label}`;
      const used = number(normalizedHeaders[`${key}-utilization`]);
      return windowUsage(label === "5h" ? 300 : 10080, used == null ? undefined : used * 100, normalizedHeaders[`${key}-reset`], undefined, now);
    });
  }
  return ["primary", "secondary"].flatMap(name => {
    const key = `x-codex-${name}`;
    return windowUsage(
      normalizedHeaders[`${key}-window-minutes`],
      normalizedHeaders[`${key}-used-percent`],
      normalizedHeaders[`${key}-reset-at`],
      normalizedHeaders[`${key}-reset-after-seconds`],
      now,
    );
  });
}

export function streamQuota(payload: unknown, now = Date.now()): Quota[] {
  const event = record(payload);
  if (event?.type !== "codex.rate_limits" || (event.limit_id && event.limit_id !== "codex")) return [];
  const limits = record(event.rate_limits);
  return ["primary", "secondary"].flatMap(name => {
    const windowRecord = record(limits?.[name]);
    if (!windowRecord) return [];
    const seconds = number(windowRecord.limit_window_seconds);
    return windowUsage(
      windowRecord.window_minutes ?? (seconds && seconds / 60),
      windowRecord.used_percent,
      windowRecord.reset_at,
      windowRecord.reset_after_seconds,
      now,
    );
  });
}

export function quotaLabel(quota: Quota, now: number) {
  const minutes = quota.minutes;
  const duration = minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
  const pct = quota.left > 0 && quota.left < 1 ? "<1" : quota.left < 100 && quota.left > 99 ? ">99" : Math.round(quota.left);
  const cells = Math.round(quota.left / 20);
  const meter = "▰".repeat(cells) + "▱".repeat(5 - cells);
  const remaining = quota.reset && quota.reset > now ? Math.ceil((quota.reset - now) / 60000) : 0;
  const time = remaining >= 1440 ? `${Math.floor(remaining / 1440)}d ${Math.floor(remaining % 1440 / 60)}h`
    : remaining >= 60 ? `${Math.floor(remaining / 60)}h ${remaining % 60}m` : `${remaining}m`;
  const reset = quota.left <= 20 && remaining ? ` ↻${time}` : "";
  return { duration, bar: meter, value: `${pct}%`, reset };
}
