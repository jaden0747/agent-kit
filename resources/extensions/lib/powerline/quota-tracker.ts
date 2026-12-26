import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../atomic-json.ts";
import {
  quotaSlotKey,
  type AntigravityGroupKey,
  type AntigravityModelHint,
  type Quota,
} from "../quota.ts";

const STALE_WINDOW_MS = 30 * 60_000;
const LOW_QUOTA_THRESHOLD = 20;
const MINUTE_MS = 60_000;

export interface QuotaPrefs {
  showQuota: boolean;
}

export const DEFAULT_QUOTA_PREFS: QuotaPrefs = {
  showQuota: true,
};

export function defaultQuotaPrefsPath(agentDir: string): string {
  return join(agentDir, "powerline-quota.json");
}

export function loadQuotaPrefs(filePath: string): QuotaPrefs {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<QuotaPrefs>;
    return {
      showQuota: typeof parsed.showQuota === "boolean" ? parsed.showQuota : DEFAULT_QUOTA_PREFS.showQuota,
    };
  } catch {
    return { ...DEFAULT_QUOTA_PREFS };
  }
}

export function saveQuotaPrefs(filePath: string, prefs: QuotaPrefs): void {
  writeJsonAtomic(
    filePath,
    { version: 1, showQuota: prefs.showQuota },
    { mode: 0o600, dirMode: 0o700 },
  );
}

export interface QuotaSnapshotEntry {
  updatedAt: number;
  windows: Quota[];
}

export function defaultQuotaCachePath(agentDir: string): string {
  return join(agentDir, "powerline-quota-cache.json");
}

function sanitizeQuotaWindow(value: unknown, now: number): Quota | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  const minutes = item.minutes;
  const left = item.left;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return undefined;
  if (typeof left !== "number" || !Number.isFinite(left) || left < 0 || left > 100) return undefined;
  let reset: number | undefined;
  if (item.reset !== undefined) {
    if (typeof item.reset !== "number" || !Number.isFinite(item.reset) || item.reset <= now) return undefined;
    reset = item.reset;
  }
  const detail = typeof item.detail === "string" && item.detail.trim() ? item.detail.trim() : undefined;
  return { minutes, left, ...(reset !== undefined ? { reset } : {}), ...(detail ? { detail } : {}) };
}

export function loadQuotaCache(
  filePath: string,
  now = Date.now(),
): Record<string, QuotaSnapshotEntry> {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as { entries?: unknown };
    if (!parsed || typeof parsed !== "object" || !parsed.entries || typeof parsed.entries !== "object") {
      return {};
    }
    const result: Record<string, QuotaSnapshotEntry> = {};
    for (const [key, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
      if (!key || !value || typeof value !== "object") continue;
      const entry = value as { updatedAt?: unknown; windows?: unknown };
      if (typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt)) continue;
      if (now - entry.updatedAt >= STALE_WINDOW_MS || entry.updatedAt > now + MINUTE_MS) continue;
      if (!Array.isArray(entry.windows)) continue;
      const windows = entry.windows
        .map((window) => sanitizeQuotaWindow(window, now))
        .filter((window): window is Quota => window !== undefined);
      if (windows.length) {
        result[key] = { updatedAt: entry.updatedAt, windows };
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function saveQuotaCache(
  filePath: string,
  entries: Record<string, QuotaSnapshotEntry>,
): void {
  writeJsonAtomic(
    filePath,
    { version: 1, entries },
    { mode: 0o600, dirMode: 0o700 },
  );
}

interface TrackedQuotaEntry {
  windows: Quota[];
  updatedAt: number;
  staleAt: number;
}

export class QuotaTracker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private onRenderFn: (() => void) | undefined;
  private readonly entries = new Map<string, TrackedQuotaEntry>();

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.entries.clear();
  }

  has(provider: string | undefined, model?: AntigravityModelHint, now = Date.now()): boolean {
    return this.forProvider(provider, model, now).length > 0;
  }

  forProvider(provider: string | undefined, model?: AntigravityModelHint, now = Date.now()): Quota[] {
    if (!provider) return [];
    const key = quotaSlotKey(provider, model);
    if (!key) return [];
    const direct = this.readActiveEntry(key, now);
    if (direct.length) return direct;
    if (provider === "antigravity-acp" || provider === "google-antigravity") {
      const fallback = this.readActiveEntry(`${provider}:default`, now);
      if (fallback.length) return fallback;
    }
    return [];
  }

  private readActiveEntry(key: string, now: number): Quota[] {
    const entry = this.entries.get(key);
    if (!entry) return [];
    const active = entry.windows.filter((window) => now < Math.min(entry.staleAt, window.reset ?? Infinity));
    if (!active.length) {
      this.entries.delete(key);
      return [];
    }
    if (active.length !== entry.windows.length) {
      entry.windows = active;
    }
    return active;
  }

  update(
    provider: string | undefined,
    windows: Quota[],
    onRender?: () => void,
    opts?: { model?: AntigravityModelHint; updatedAt?: number; notify?: boolean },
  ): void {
    const key = quotaSlotKey(provider, opts?.model);
    if (!key || !windows.length) return;
    this.updateSlot(key, windows, onRender, opts);
  }

  updateGroupSnapshots(
    provider: "antigravity-acp" | "google-antigravity",
    groups: Partial<Record<AntigravityGroupKey, Quota[]>>,
    onRender?: () => void,
    opts?: { updatedAt?: number; notify?: boolean },
  ): void {
    let changed = false;
    const updatedAt = opts?.updatedAt ?? Date.now();
    for (const groupKey of ["gemini", "3p", "default"] as const) {
      const windows = groups[groupKey];
      if (!windows?.length) continue;
      const inserted = this.setSlot(`${provider}:${groupKey}`, windows, updatedAt);
      if (inserted) changed = true;
    }
    if (!changed) return;
    if (onRender) this.onRenderFn = onRender;
    this.scheduleNextTick();
    if (opts?.notify !== false) onRender?.();
  }

  hydrate(
    snapshots: Record<string, QuotaSnapshotEntry>,
    onRender?: () => void,
    now = Date.now(),
  ): boolean {
    let changed = false;
    for (const [key, snapshot] of Object.entries(snapshots)) {
      if (!snapshot.windows.length) continue;
      if (now - snapshot.updatedAt >= STALE_WINDOW_MS) continue;
      if (this.setSlot(key, snapshot.windows, snapshot.updatedAt, now)) {
        changed = true;
      }
    }
    if (!changed) return false;
    if (onRender) this.onRenderFn = onRender;
    this.scheduleNextTick(now);
    return true;
  }

  exportSnapshots(now = Date.now()): Record<string, QuotaSnapshotEntry> {
    const result: Record<string, QuotaSnapshotEntry> = {};
    for (const [key, entry] of this.entries.entries()) {
      const active = entry.windows.filter((window) => now < Math.min(entry.staleAt, window.reset ?? Infinity));
      if (!active.length) continue;
      result[key] = { updatedAt: entry.updatedAt, windows: active };
    }
    return result;
  }

  private updateSlot(
    key: string,
    windows: Quota[],
    onRender?: () => void,
    opts?: { updatedAt?: number; notify?: boolean },
  ): void {
    const updatedAt = opts?.updatedAt ?? Date.now();
    if (!this.setSlot(key, windows, updatedAt)) return;
    if (onRender) this.onRenderFn = onRender;
    this.scheduleNextTick();
    if (opts?.notify !== false) onRender?.();
  }

  private setSlot(key: string, windows: Quota[], updatedAt: number, now = Date.now()): boolean {
    // Drop old snapshots, never infer a refill when the reset time passes.
    const staleAt = updatedAt + STALE_WINDOW_MS;
    const active = windows.filter((window) => now < Math.min(staleAt, window.reset ?? Infinity));
    if (!active.length) {
      this.entries.delete(key);
      return false;
    }
    this.entries.set(key, { windows: active, updatedAt, staleAt });
    return true;
  }

  private scheduleNextTick(now = Date.now()): void {
    clearTimeout(this.timer);
    this.timer = undefined;

    let nextCheckAt = Infinity;
    for (const [key, entry] of this.entries.entries()) {
      entry.windows = entry.windows.filter((window) => now < Math.min(entry.staleAt, window.reset ?? Infinity));
      if (!entry.windows.length) {
        this.entries.delete(key);
        continue;
      }
      nextCheckAt = Math.min(
        nextCheckAt,
        entry.staleAt,
        ...entry.windows.map((window) => window.reset ?? Infinity),
        ...entry.windows
          .filter((window) => window.reset && window.left <= LOW_QUOTA_THRESHOLD)
          .map((window) => now + ((window.reset! - now) % MINUTE_MS || MINUTE_MS)),
      );
    }

    if (!this.entries.size || !Number.isFinite(nextCheckAt)) return;
    const delay = Math.max(10, nextCheckAt - now);
    this.timer = setTimeout(() => {
      this.scheduleNextTick();
      this.onRenderFn?.();
    }, delay);
    this.timer.unref();
  }
}
