import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, rgbColor, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { quotaLabel, type Quota } from "./quota.ts";
import { dollars, latency } from "./session-stats.ts";
import { auroraStops, compressionPhase } from "./prompt-glow.ts";
import { sanitizeInlineText as clean } from "./terminal-text.ts";

export type Totals = { input: number; output: number; cost: number; latestCacheHit?: number };
export type Outcome = "Done" | "Stopped" | "Error";
export type VimMode =
  | "normal"
  | "insert"
  | "replace"
  | "search"
  | "visual"
  | "visual-line"
  | "visual-block";
export type IdleIndicator = {
  text: string;
  shortText?: string;
  tone: "muted" | "mint" | "amber" | "orange" | "aurora";
};

type State = {
  path: string;
  branch: string | null | undefined;
  dirty: boolean;
  statuses: string[];
  elapsed?: string;
  performance?: string;
  diff?: { added: number; removed: number };
  tools?: number;
  agents?: number;
  sparkline?: string;
  outcome?: Outcome;
  vimMode?: VimMode;
  idle?: IdleIndicator;
  model?: string;
  provider?: string;
  thinking: NonNullable<ExtensionContext["thinkingLevel"]>;
  tokens?: number | null;
  maximum?: number;
  percent?: number | null;
  compacting?: boolean;
  autoOff: boolean;
  totals: Totals;
  quotas?: Quota[];
  firstTokenMs?: number;
  tokenPulse?: { input?: number; output?: number };
  tokenEstimated?: { input?: boolean; output?: boolean };
};

const surface = rgbColor(24, 24, 24);
const muted = rgbColor(163, 169, 181);
const mint = rgbColor(113, 220, 181);
const cyan = rgbColor(126, 214, 235);
const amber = rgbColor(255, 200, 117);
const coral = rgbColor(255, 119, 106);

const VIM_MODES: Record<VimMode, { label: string; shortLabel: string }> = {
  normal: { label: "NORMAL", shortLabel: "N" },
  insert: { label: "INSERT", shortLabel: "I" },
  visual: { label: "VISUAL", shortLabel: "V" },
  "visual-line": { label: "V-LINE", shortLabel: "VL" },
  "visual-block": { label: "V-BLOCK", shortLabel: "VB" },
  replace: { label: "REPLACE", shortLabel: "R" },
  search: { label: "SEARCH", shortLabel: "/" },
};

export function parseVimMode(payload: unknown): VimMode | undefined {
  if (!payload || typeof payload !== "object" || !("mode" in payload)) return undefined;
  const { mode } = payload as { mode?: unknown };
  return typeof mode === "string" && Object.hasOwn(VIM_MODES, mode) ? (mode as VimMode) : undefined;
}

function thinkingColor(theme: Theme, thinking: State["thinking"]): Color {
  const colors = theme.colors;
  const byLevel: Record<State["thinking"], Color | undefined> = {
    off: colors?.thinkingOff,
    minimal: colors?.thinkingMinimal,
    low: colors?.thinkingLow,
    medium: colors?.thinkingMedium,
    high: colors?.thinkingHigh,
    xhigh: colors?.thinkingXhigh,
    max: colors?.thinkingMax,
  };
  return byLevel[thinking] ?? colors?.accent ?? mint;
}

export function renderVimModeBadge(
  theme: Theme,
  mode: VimMode,
  compact = false,
  thinking: State["thinking"] = "off",
): string {
  const { label, shortLabel } = VIM_MODES[mode];
  return theme.style(` ${compact ? shortLabel : label} `, {
    fg: surface,
    bg: thinkingColor(theme, thinking),
    bold: true,
  });
}

const TOKEN_ROLL_MS = 1600;
const TOKEN_PULSE_MS = 2000;

export class TokenCounter {
  private initialized = false;
  private from = 0;
  private to = 0;
  private rollAt = -Infinity;
  private pulseAt = -Infinity;

  private exact(now: number): number {
    if (!Number.isFinite(this.rollAt)) return this.to;
    const t = (now - this.rollAt) / TOKEN_ROLL_MS;
    if (t >= 1) {
      this.from = this.to;
      this.rollAt = -Infinity;
      return this.to;
    }
    const clamped = Math.max(0, t);
    const eased = 1 - (1 - clamped) ** 2;
    return this.from + (this.to - this.from) * eased;
  }

  sync(target: number, now: number): boolean {
    const cleanTarget = Math.max(0, Math.round(target));
    if (!this.initialized) {
      this.initialized = true;
      this.from = this.to = cleanTarget;
      this.rollAt = this.pulseAt = -Infinity;
      return false;
    }
    if (cleanTarget === this.to) return false;
    const current = this.exact(now);
    // Start slightly above zero on the first tokens so the counter appears and counts up smoothly.
    this.from = current === 0 && cleanTarget > 0 ? Math.max(1, cleanTarget * 0.15) : current;
    this.to = cleanTarget;
    this.rollAt = now;
    this.pulseAt = now;
    return true;
  }

  value(now: number): number {
    return Math.round(this.exact(now));
  }

  pulse(now: number): number | undefined {
    if (!Number.isFinite(this.pulseAt)) return undefined;
    const t = (now - this.pulseAt) / TOKEN_PULSE_MS;
    if (t >= 1) {
      this.pulseAt = -Infinity;
      return undefined;
    }
    return Math.max(0, t);
  }

  active(now: number): boolean {
    const rolling = Number.isFinite(this.rollAt) && now - this.rollAt < TOKEN_ROLL_MS;
    const pulsing = Number.isFinite(this.pulseAt) && now - this.pulseAt < TOKEN_PULSE_MS;
    return rolling || pulsing;
  }
}

function tail(value: string, width: number) {
  if (width < 1) return "";
  const size = visibleWidth(value);
  if (size <= width) return value;
  return "…" + sliceByColumn(value, size - width + 1, width - 1, true);
}

export function compact(n: number) {
  if (n < 1000) return String(n);
  const scale = n < 1e6 ? 1000 : 1e6;
  return `${Number((n / scale).toFixed(n < 10 * scale ? 1 : 0))}${scale === 1000 ? "k" : "M"}`;
}

function modelName(id: string) {
  return clean(id).replace(/^gpt-([\d.]+)(?:-([a-z][a-z0-9-]*))?$/i, (_, version: string, suffix?: string) => {
    if (!suffix) return `GPT-${version}`;
    const formatted = suffix
      .split("-")
      .filter(Boolean)
      .map((part) => `${part[0]!.toUpperCase()}${part.slice(1).toLowerCase()}`)
      .join(" ");
    return formatted ? `GPT-${version} ${formatted}` : `GPT-${version}`;
  });
}

interface StatuslinePainter {
  paint: (text: string, color: Color) => string;
  space: (count: number) => string;
  accent: (text: string) => string;
  shimmer: (text: string) => string;
  modeBadge: (mode: VimMode, compact?: boolean) => string;
}

function createStatuslinePainter(theme: Theme, thinking: State["thinking"]): StatuslinePainter {
  const paint = (text: string, color: Color) => (text ? theme.style(text, { fg: color, bg: surface }) : "");
  const space = (count: number) => paint(" ".repeat(Math.max(0, count)), muted);
  const effort = theme.getThinkingBorderColor(thinking);
  const accent = (text: string) => (text ? theme.style(effort(text), { bg: surface }) : "");
  const shimmer = (text: string) => {
    const now = performance.now();
    return Array.from(text, (char, index) => {
      const phase = compressionPhase((index + 0.5) / text.length, now) * auroraStops.length;
      const stopIndex = Math.floor(phase);
      const next = auroraStops[(stopIndex + 1) % auroraStops.length]!;
      return paint(char, mixColors(auroraStops[stopIndex]!, next, phase - stopIndex, "srgb"));
    }).join("");
  };
  const modeBadge = (mode: VimMode, compact = false) => renderVimModeBadge(theme, mode, compact, thinking);
  return { paint, space, accent, shimmer, modeBadge };
}

function createRowComposer(room: number, pad: number, space: (count: number) => string) {
  return (...parts: string[]) => {
    const groups = parts.filter(Boolean);
    const gaps = Math.max(0, groups.length - 1);
    const spare = room - groups.reduce((sum, group) => sum + visibleWidth(group), 0);
    // Keep related values close together, even in a full-width terminal.
    const gap = gaps ? Math.min(3, Math.floor(spare / gaps)) : 0;
    return space(pad) + groups.join(space(gap)) + space(pad + spare - gap * gaps);
  };
}

function composeTopRow(room: number, state: State, painter: StatuslinePainter): [string, string] {
  const { paint, space, accent, shimmer, modeBadge } = painter;
  const { outcome, elapsed } = state;
  const label = outcome === "Done" ? "✓ Done" : outcome;
  const color = outcome === "Done" ? mint : outcome === "Error" ? coral : outcome ? amber : cyan;
  let timing = label ? [label, elapsed].filter(Boolean).join(" · ") : state.performance ?? "";
  if (visibleWidth(timing) + 8 > room) timing = label ?? elapsed ?? "";
  let right = paint(truncateToWidth(timing, room, ""), color);
  let available = Math.max(0, room - visibleWidth(right) - (right ? 2 : 0));
  const path = clean(state.path);

  let modePrefix = "";
  let modeHasGap = false;
  if (state.vimMode) {
    const full = modeBadge(state.vimMode, false);
    const short = modeBadge(state.vimMode, true);
    const picked =
      visibleWidth(full) + 8 <= available
        ? full
        : visibleWidth(short) <= available
          ? short
          : "";
    if (picked) {
      available -= visibleWidth(picked);
      if (path && available >= 3) {
        modePrefix = picked + space(2);
        available -= 2;
        modeHasGap = true;
      } else {
        modePrefix = picked;
      }
    }
  }

  // Reserve a readable badge before optional Git details and throughput take the space.
  const idle = state.idle;
  let badge = "";
  if (idle) {
    const budget = available - Math.min(14, visibleWidth(path)) - 2;
    const text = [idle.text, idle.shortText].find((candidate) => candidate && visibleWidth(candidate) <= budget);
    if (text) {
      const colors = { muted, mint, amber, orange: rgbColor(255, 151, 80) };
      badge = idle.tone === "aurora" ? shimmer(text) : paint(text, colors[idle.tone]);
      available -= visibleWidth(badge) + 2;
    }
  }
  if (outcome === "Done" && timing.includes(" · ") && state.performance?.includes("tok/s")) {
    const rate = state.performance.split(" · ")[0];
    const rateWidth = visibleWidth(rate) + 3;
    if (rateWidth + Math.min(14, visibleWidth(path)) <= available) {
      right += paint(` · ${rate}`, cyan);
      available -= rateWidth;
    }
  }

  const branch = clean(state.branch ?? "");
  let git = "";
  if (branch && available >= 14) {
    const suffix = state.dirty ? " ●" : "";
    const budget = Math.min(32, available - Math.min(12, Math.floor(available / 2)) - 4 - suffix.length);
    git = paint(`   ${truncateToWidth(branch, budget, "…")}${suffix}`, state.dirty ? amber : mint);
    available -= visibleWidth(git);
  }

  const folder = path && (!modePrefix || modeHasGap) ? tail(path, Math.min(available, 64)) : "";
  let left = modePrefix + accent(folder) + git;
  available -= visibleWidth(folder);
  for (const status of state.statuses) {
    const value = clean(status);
    if (value && visibleWidth(value) + 2 <= available) {
      left += paint(`  ${value}`, muted);
      available -= visibleWidth(value) + 2;
    }
  }

  // Optional badges consume only space left after the original fields fit.
  const appendBadge = (badgeText: string) => {
    const size = visibleWidth(badgeText) + 2;
    if (!badgeText || size > available) return;
    left += space(2) + badgeText;
    available -= size;
  };
  if (state.agents) appendBadge(paint(`${state.agents} agent${state.agents === 1 ? "" : "s"}`, cyan));
  if (state.tools) appendBadge(paint(`${state.tools} tool${state.tools === 1 ? "" : "s"}`, muted));
  if (state.diff) {
    const { added, removed } = state.diff;
    appendBadge(
      [added ? paint(`+${added}`, mint) : "", removed ? paint(`−${removed}`, coral) : ""].filter(Boolean).join(space(1)),
    );
  }
  if (!outcome && timing.includes("tok/s") && state.sparkline && available >= 9) {
    const sparkWidth = visibleWidth(state.sparkline) + 1;
    if (sparkWidth <= available) {
      right += paint(` ${state.sparkline}`, cyan);
      available -= sparkWidth;
    }
  }
  if (state.firstTokenMs != null && right && (!outcome || outcome === "Done")) {
    const delay = `↯ ${latency(state.firstTokenMs)}`;
    if (visibleWidth(delay) + 2 <= available) right += space(2) + paint(delay, muted);
  }
  if (badge) right += (right ? space(2) : "") + badge;
  return [left, right];
}

function composeContextMeter(
  room: number,
  name: string,
  detail: string,
  state: State,
  painter: StatuslinePainter,
): string {
  const { paint, space, accent, shimmer } = painter;
  const percent = state.percent;
  let meter = "";
  if (percent != null && Number.isFinite(percent)) {
    const ratio = Math.max(0, Math.min(1, percent / 100));
    const pct = `${Math.round(percent)}%`;
    const sizes = state.tokens != null && state.maximum
      ? `${compact(state.tokens)}/${compact(state.maximum)} (${pct})`
      : pct;
    const budget = room - Math.min(20, visibleWidth(name + detail)) - 2;
    const value = visibleWidth(sizes) <= budget ? sizes : pct;
    const barRoom = budget - visibleWidth(value) - 1;
    const cells = barRoom >= 10 ? 10 : barRoom >= 4 ? Math.min(6, barRoom) : 0;
    if (cells) {
      const filled = Math.min(cells, Math.max(0, Math.round(ratio * cells)));
      meter = "█".repeat(filled) + "░".repeat(cells - filled) + " ";
    }
    // These labels are ASCII. Slice before styling so we never animate ANSI resets.
    const label = value.slice(0, room);
    if (!state.compacting) meter = accent(meter + label);
    else if (cells) meter = shimmer(meter.trimEnd()) + space(1) + accent(label);
    else meter = shimmer(label);
  } else if (state.compacting) {
    meter = shimmer("Compacting".slice(0, room));
    if (state.maximum && room >= 34) meter += accent(` ?/${compact(state.maximum)}`);
  } else if (state.maximum && room >= 34) {
    meter = accent(`?/${compact(state.maximum)}`);
  }
  if (state.autoOff && room - visibleWidth(meter) >= 12) meter += paint("  󰅙", amber);
  return meter;
}

function formatTokenStat(
  arrow: string,
  value: number,
  pulse: number | undefined,
  accentColor: Color,
  estimated: boolean | undefined,
  paint: StatuslinePainter["paint"],
): string {
  const text = `${arrow} ${estimated ? "~" : ""}${compact(value)}`;
  if (pulse === undefined || pulse >= 1) return paint(text, muted);
  const progress = Math.max(0, Math.min(1, pulse));
  // Hold crisp accent color while the counter rolls, then ease smoothly back to muted.
  const strength = progress <= 0.55 ? 1 : (1 - (progress - 0.55) / 0.45) ** 1.6;
  return paint(text, mixColors(muted, accentColor, strength, "srgb"));
}

function composeUsageStats(
  width: number,
  room: number,
  identityWidth: number,
  meterWidth: number,
  hasMeter: boolean,
  state: State,
  painter: StatuslinePainter,
): { usage: string; free: number } {
  const { paint, space } = painter;
  const { totals } = state;
  const stats: string[] = [];
  const tokenFlow = [
    totals.input > 0 && formatTokenStat("↑", totals.input, state.tokenPulse?.input, cyan, state.tokenEstimated?.input, paint),
    totals.output > 0 && formatTokenStat("↓", totals.output, state.tokenPulse?.output, mint, state.tokenEstimated?.output, paint),
  ].filter(Boolean).join(space(2));
  if (tokenFlow) stats.push(tokenFlow);
  const hit = totals.latestCacheHit;
  if (hit === 0) stats.push(paint("◇ Cache miss", amber));
  else if (hit != null && hit > 0) {
    const pct = hit < 1 ? "<1" : hit > 99 && hit < 100 ? ">99" : Math.round(hit);
    stats.push(paint(`⚡ ${pct}%`, hit >= 80 ? mint : muted));
  }
  if (totals.cost > 0) stats.push(paint(dollars(totals.cost), muted));
  const free = width < 60 ? 0 : room - identityWidth - meterWidth - (hasMeter ? 4 : 2);
  while (stats.length && visibleWidth(stats.join(space(2))) > free) stats.pop();
  return { usage: stats.join(space(2)), free };
}

function composeQuotaBar(
  width: number,
  room: number,
  state: State,
  leadingParts: readonly string[],
  painter: StatuslinePainter,
): string {
  if (!state.quotas?.length || width < 60) return "";
  const { paint, space } = painter;
  const now = Date.now();
  const windows = state.quotas.filter((item) => !item.reset || item.reset > now).sort((a, b) => a.left - b.left);
  const nonEmptyCount = leadingParts.filter(Boolean).length;
  const budget = room - visibleWidth(leadingParts.join("")) - 2 * nonEmptyCount;
  for (let count = windows.length; count > 0; count--) {
    const chosen = windows.slice(0, count).sort((a, b) => a.minutes - b.minutes);
    const hasDetail = chosen.some((item) => Boolean(item.detail));
    const styles = hasDetail
      ? (["bar-detail", "detail", "bar", "reset", "compact"] as const)
      : (["bar", "reset", "compact"] as const);
    for (const style of styles) {
      const labels = chosen.map((item) => {
        const { duration, bar, value, detail, reset } = quotaLabel(item, now);
        const showBar = style === "bar-detail" || style === "bar";
        const showDetail = style === "bar-detail" || style === "detail";
        const showReset = style !== "compact";
        const label = `${duration} ${showBar ? bar + " " : ""}${value}${showDetail ? detail : ""}${showReset ? reset : ""}`;
        return paint(label, item.left <= 10 ? coral : item.left <= 25 ? amber : mint);
      });
      const text = paint("Left ", muted) + labels.join(space(2));
      if (visibleWidth(text) <= budget) return text;
    }
  }
  return "";
}

export function renderStatusline(width: number, theme: Theme, state: State): string[] {
  if (width <= 0) return ["", ""];
  const pad = width >= 12 ? 1 : 0;
  const room = width - 2 * pad;
  const painter = createStatuslinePainter(theme, state.thinking);
  const row = createRowComposer(room, pad, painter.space);
  const [left, right] = composeTopRow(room, state, painter);

  if (!state.model) {
    const hint = room >= 26 ? "No model · /login or /model" : room >= 17 ? "No model · /login" : "/login";
    return [row(left, right), row(painter.paint(truncateToWidth(hint, room, ""), amber))];
  }

  const name = modelName(state.model);
  const provider = clean(state.provider ?? "");
  const providerPrefix = provider ? `${truncateToWidth(provider, 24, "…")}/` : "";
  const level = state.thinking.replace(/^./, (char) => char.toUpperCase());
  const detail = level ? ` · ${level}` : "";

  const meter = composeContextMeter(room, name, detail, state, painter);
  const meterWidth = visibleWidth(meter);
  const identityRoom = Math.max(0, room - (meter ? meterWidth + 2 : 0));
  const baseName = truncateToWidth(name, Math.min(36, identityRoom), "…");
  const showDetail = visibleWidth(baseName) + visibleWidth(detail) <= identityRoom;
  const showProvider =
    !!providerPrefix &&
    visibleWidth(baseName) > 0 &&
    (!detail || showDetail) &&
    visibleWidth(providerPrefix) + visibleWidth(baseName) + (showDetail ? visibleWidth(detail) : 0) <= identityRoom;
  let identity =
    (showProvider ? painter.paint(providerPrefix, muted) : "") +
    painter.accent(baseName) +
    (showDetail ? painter.accent(detail) : "");

  // Context and model come first. Add complete statistics, never clipped numbers.
  const { usage, free } = composeUsageStats(width, room, visibleWidth(identity), meterWidth, Boolean(meter), state, painter);
  const strength = ["off", "minimal", "low", "medium", "high", "xhigh", "max"].indexOf(state.thinking);
  const remaining = free - visibleWidth(usage);
  const fullName = visibleWidth(baseName) === visibleWidth(name);
  if (strength >= 0 && remaining >= 7 && fullName && showDetail) {
    identity += painter.accent(` ${"▰".repeat(strength)}${"▱".repeat(6 - strength)}`);
  }

  // Quotas only use spare columns; preserve token pairs and the effort meter.
  const quota = composeQuotaBar(width, room, state, [identity, meter, usage], painter);
  return [row(left, right), row(identity, meter, usage, quota)];
}
