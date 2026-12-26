// Quota normalization and formatting for response headers, streams, and provider snapshots.
export type Quota = { minutes: number; left: number; reset?: number; detail?: string };

const MINUTE_MS = 60_000;
const FIVE_HOUR_MINUTES = 300;
const WEEKLY_MINUTES = 10080;
const MONTHLY_MINUTES = 43200; // 30d

function number(value: unknown) {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function clampPercent(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 100) / 100;
}

function parseResetMs(value: unknown, now: number): number | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > now ? ms : undefined;
  }
  const num = number(value);
  if (num == null || num === 0) return undefined;
  const ms = num > 1e12 ? num : num * 1000;
  return Number.isFinite(ms) && ms > now ? ms : undefined;
}

function windowUsage(minutes: unknown, used: unknown, reset: unknown, after: unknown, now: number): Quota[] {
  const duration = number(minutes), percent = number(used);
  if (!duration || !Number.isInteger(duration) || duration > 525600 || percent == null || percent > 100) return [];
  const at = number(reset), seconds = number(after);
  const end = at != null ? at * 1000 : seconds != null && seconds > 0 ? now + seconds * 1000 : undefined;
  if (end != null && end <= now) return [];
  return [{ minutes: duration, left: 100 - percent, reset: end && end <= now + duration * MINUTE_MS + MINUTE_MS ? end : undefined }];
}

export function headerQuota(provider: string | undefined, headers: Record<string, string>, now = Date.now()): Quota[] {
  if (!headers || (provider !== "openai-codex" && provider !== "anthropic")) return [];
  const normalizedHeaders = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  if (provider === "anthropic") {
    return ["5h", "7d"].flatMap(label => {
      const key = `anthropic-ratelimit-unified-${label}`;
      const used = number(normalizedHeaders[`${key}-utilization`]);
      return windowUsage(label === "5h" ? FIVE_HOUR_MINUTES : WEEKLY_MINUTES, used == null ? undefined : used * 100, normalizedHeaders[`${key}-reset`], undefined, now);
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

function parseCodexWindows(limits: Record<string, unknown> | undefined, now: number): Quota[] {
  if (!limits) return [];
  return (["primary", "secondary"] as const).flatMap(name => {
    const windowRecord = record(limits[name]) ?? record(limits[`${name}_window`]);
    if (!windowRecord) return [];
    const seconds = number(windowRecord.limit_window_seconds);
    return windowUsage(
      windowRecord.window_minutes ?? windowRecord.window_duration_mins ?? (seconds && seconds / 60),
      windowRecord.used_percent,
      windowRecord.reset_at ?? windowRecord.resets_at,
      windowRecord.reset_after_seconds,
      now,
    );
  });
}

export function streamQuota(payload: unknown, now = Date.now()): Quota[] {
  const event = record(payload);
  if (event?.type !== "codex.rate_limits") return [];
  const limits = record(event.rate_limits) ?? record(event.rate_limit);
  const limitId = event.limit_id ?? limits?.limit_id;
  if (typeof limitId === "string" && limitId && limitId !== "codex") return [];
  return parseCodexWindows(limits, now);
}

export function parseCodexUsageQuota(payload: unknown, now = Date.now()): Quota[] {
  const data = record(payload);
  if (!data) return [];
  const limits = record(data.rate_limit) ?? record(data.rate_limits);
  return parseCodexWindows(limits, now);
}

function signedNumber(value: unknown) {
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function parseCopilotQuota(payload: unknown, now = Date.now()): Quota[] {
  const data = record(payload);
  if (!data) return [];

  const reset =
    parseResetMs(data.quota_reset_date_utc, now) ??
    parseResetMs(data.quota_reset_date, now) ??
    parseResetMs(data.limited_user_reset_date, now);

  const snapshots = record(data.quota_snapshots);
  const premium = record(snapshots?.premium_interactions);
  if (premium && premium.unlimited !== true) {
    const entitlement = number(premium.entitlement);
    const rawRemaining = signedNumber(premium.remaining) ?? signedNumber(premium.quota_remaining);
    const remaining = rawRemaining != null ? Math.max(0, rawRemaining) : undefined;
    const percentRemaining = number(premium.percent_remaining);
    const left =
      percentRemaining != null && percentRemaining <= 100
        ? clampPercent(percentRemaining)
        : entitlement != null && entitlement > 0 && remaining != null
          ? clampPercent((remaining / entitlement) * 100)
          : undefined;
    if (left != null) {
      const detail =
        remaining != null
          ? entitlement != null && entitlement > 0
            ? `${Math.floor(remaining)}/${Math.round(entitlement)}`
            : `${Math.floor(remaining)}`
          : undefined;
      return [{ minutes: MONTHLY_MINUTES, left, reset, ...(detail ? { detail } : {}) }];
    }
  }

  // Fallback for Copilot Free / limited plans that expose limited_user_quotas + monthly_quotas.
  const limited = record(data.limited_user_quotas);
  const monthly = record(data.monthly_quotas);
  if (limited && monthly) {
    for (const key of ["chat", "completions"] as const) {
      const rawRemaining = signedNumber(limited[key]);
      const remaining = rawRemaining != null ? Math.max(0, rawRemaining) : undefined;
      const total = number(monthly[key]);
      if (remaining != null && total != null && total > 0) {
        return [{
          minutes: MONTHLY_MINUTES,
          left: clampPercent((remaining / total) * 100),
          reset,
          detail: `${Math.floor(remaining)}/${Math.round(total)}`,
        }];
      }
    }
  }

  return [];
}

export type AntigravityModelHint = { id?: string; name?: string };
export type AntigravityGroupKey = "3p" | "gemini" | "default";

export function antigravityModelGroupKey(model?: AntigravityModelHint): AntigravityGroupKey {
  const hint = `${model?.id ?? ""} ${model?.name ?? ""}`.trim().toLowerCase();
  if (!hint) return "default";
  if (/\b(claude|gpt|openai|anthropic|opus|sonnet|haiku)\b|claude-|gpt-/i.test(hint)) return "3p";
  if (/\b(gemini|orchestrator)\b|gemini-/i.test(hint)) return "gemini";
  return "default";
}

export function quotaSlotKey(provider: string | undefined, model?: AntigravityModelHint): string | undefined {
  if (!provider) return undefined;
  if (provider === "antigravity-acp" || provider === "google-antigravity") {
    return `${provider}:${antigravityModelGroupKey(model)}`;
  }
  return provider;
}

function extractAntigravityGroups(payload: unknown): Record<string, unknown>[] {
  const root = record(payload);
  if (!root) return [];
  const directGroups = root.groups;
  if (Array.isArray(directGroups)) {
    return directGroups.map(record).filter((g): g is Record<string, unknown> => g !== undefined);
  }
  const command = record(root.command);
  const commandData = record(command?.data);
  if (Array.isArray(commandData?.groups)) {
    return commandData.groups.map(record).filter((g): g is Record<string, unknown> => g !== undefined);
  }
  return [];
}

function parseAntigravityBuckets(group: Record<string, unknown>, now: number): Quota[] {
  const rawBuckets = group.buckets;
  if (!Array.isArray(rawBuckets)) return [];
  const byMinutes = new Map<number, Quota>();
  for (const item of rawBuckets) {
    const bucket = record(item);
    if (!bucket) continue;
    const windowText = `${typeof bucket.window === "string" ? bucket.window : ""} ${typeof bucket.name === "string" ? bucket.name : ""} ${typeof bucket.id === "string" ? bucket.id : ""}`.toLowerCase();
    const minutes =
      /\b5h\b|five[\s-]*hour/i.test(windowText)
        ? FIVE_HOUR_MINUTES
        : /\bweekly\b|\b7d\b|week/i.test(windowText)
          ? WEEKLY_MINUTES
          : undefined;
    if (!minutes) continue;
    const fraction = number(bucket.remainingFraction) ?? number(bucket.remaining_fraction);
    if (fraction == null || fraction > 1) continue;
    const reset = parseResetMs(bucket.resetTime ?? bucket.reset_time, now);
    byMinutes.set(minutes, { minutes, left: clampPercent(fraction * 100), reset });
  }
  return [...byMinutes.values()].sort((a, b) => a.minutes - b.minutes);
}

type ParsedAntigravityGroup = {
  text: string;
  bucketIds: string;
  windows: Quota[];
};

function parseAntigravityGroups(payload: unknown, now: number): ParsedAntigravityGroup[] {
  const groups = extractAntigravityGroups(payload);
  if (!groups.length) return [];
  return groups
    .map((group) => ({
      text: `${typeof group.displayName === "string" ? group.displayName : ""} ${typeof group.name === "string" ? group.name : ""} ${typeof group.description === "string" ? group.description : ""}`.toLowerCase(),
      bucketIds: Array.isArray(group.buckets)
        ? group.buckets
            .map((item) => record(item)?.id)
            .filter((id): id is string => typeof id === "string")
            .join(" ")
            .toLowerCase()
        : "",
      windows: parseAntigravityBuckets(group, now),
    }))
    .filter((entry) => entry.windows.length > 0);
}

export function parseAntigravityQuotaByGroup(
  payload: unknown,
  now = Date.now(),
): Partial<Record<AntigravityGroupKey, Quota[]>> {
  const parsedGroups = parseAntigravityGroups(payload, now);
  if (!parsedGroups.length) return {};

  const result: Partial<Record<AntigravityGroupKey, Quota[]>> = {
    default: parsedGroups[0]!.windows,
  };
  const thirdParty = parsedGroups.find(
    (entry) => /claude|gpt|3p/i.test(entry.text) || /\b3p-/.test(entry.bucketIds),
  );
  if (thirdParty) result["3p"] = thirdParty.windows;
  const gemini = parsedGroups.find(
    (entry) => /gemini/i.test(entry.text) || /\bgemini-/.test(entry.bucketIds),
  );
  if (gemini) result.gemini = gemini.windows;
  return result;
}

export function parseAntigravityQuota(
  payload: unknown,
  model?: AntigravityModelHint,
  now = Date.now(),
): Quota[] {
  const parsedGroups = parseAntigravityGroups(payload, now);
  if (!parsedGroups.length) return [];

  const groupKey = antigravityModelGroupKey(model);
  if (groupKey === "3p") {
    const matched = parsedGroups.find(
      (entry) => /claude|gpt|3p/i.test(entry.text) || /\b3p-/.test(entry.bucketIds),
    );
    if (matched) return matched.windows;
  } else if (groupKey === "gemini") {
    const matched = parsedGroups.find(
      (entry) => /gemini/i.test(entry.text) || /\bgemini-/.test(entry.bucketIds),
    );
    if (matched) return matched.windows;
  }

  const modelName = model?.name?.trim().toLowerCase();
  if (modelName) {
    const matched = parsedGroups.find((entry) => entry.text.includes(modelName));
    if (matched) return matched.windows;
  }

  return parsedGroups[0]!.windows;
}

export function quotaLabel(quota: Quota, now: number) {
  const minutes = quota.minutes;
  const duration = minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
  const left = Number.isFinite(quota.left) ? Math.max(0, Math.min(100, quota.left)) : 0;
  const pct = left > 0 && left < 1 ? "<1" : left < 100 && left > 99 ? ">99" : Math.round(left);
  const cells = Math.max(0, Math.min(5, Math.round(left / 20)));
  const meter = "▰".repeat(cells) + "▱".repeat(5 - cells);
  const remaining = quota.reset && quota.reset > now ? Math.ceil((quota.reset - now) / MINUTE_MS) : 0;
  const time = remaining >= 1440 ? `${Math.floor(remaining / 1440)}d ${Math.floor(remaining % 1440 / 60)}h`
    : remaining >= 60 ? `${Math.floor(remaining / 60)}h ${remaining % 60}m` : `${remaining}m`;
  const reset = left <= 20 && remaining ? ` ↻${time}` : "";
  const detail = quota.detail ? ` (${quota.detail})` : "";
  return { duration, bar: meter, value: `${pct}%`, detail, reset };
}
