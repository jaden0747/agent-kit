import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, rgbColor, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { quotaLabel, type Quota } from "./quota.ts";
import { dollars, latency } from "./session-stats.ts";
import { auroraStops, compressionPhase } from "./prompt-glow.ts";
import { sanitizeInlineText as clean } from "./terminal-text.ts";

export type Totals = { input: number; output: number; cost: number; latestCacheHit?: number | null };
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
  machineName?: string;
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
  running?: boolean;
  autoOff: boolean;
  totals: Totals;
  quotas?: Quota[];
  firstTokenMs?: number;
  tokenPulse?: { input?: number; output?: number };
  tokenEstimated?: { input?: boolean; output?: boolean };
};

const surface = rgbColor(24, 24, 24);
const sepColor = rgbColor(72, 76, 86);
const softText = rgbColor(200, 206, 218);
const muted = rgbColor(163, 169, 181);
const dimText = rgbColor(116, 122, 134);
const mint = rgbColor(113, 220, 181);
const cyan = rgbColor(126, 214, 235);
const amber = rgbColor(255, 200, 117);
const coral = rgbColor(255, 119, 106);

// BMP Nerd Font glyphs (UTF-16 length 1, terminal width 1) for compact, fast scanning.
const ICONS = {
  agents: "\uf2db", //  nf-fa-microchip
  tools: "\uf0ad", //  nf-fa-wrench
  cache: "⚡",
  quota: "\uf252", //  nf-fa-hourglass_half
  autoOff: "\uf05e", //  nf-fa-ban
  sep: "│",
  dot: "·",
  barFill: "█",
  barEmpty: "░",
} as const;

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
  sep: () => string;
  dot: () => string;
  accent: (text: string) => string;
  shimmer: (text: string) => string;
  modeBadge: (mode: VimMode, compact?: boolean) => string;
}

function createStatuslinePainter(theme: Theme, thinking: State["thinking"]): StatuslinePainter {
  const paint = (text: string, color: Color) =>
    text ? theme.style(text, { fg: color, bg: surface }) : "";
  const space = (count: number) => paint(" ".repeat(Math.max(0, count)), muted);
  const sep = () => space(1) + paint(ICONS.sep, sepColor) + space(1);
  const dot = () => paint(` ${ICONS.dot} `, sepColor);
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
  return { paint, space, sep, dot, accent, shimmer, modeBadge };
}

function composeSplitRow(
  room: number,
  pad: number,
  painter: StatuslinePainter,
  left: string,
  right: string,
): string {
  const { paint, space } = painter;
  const ellipsis = paint("…", muted);
  const leftWidth = visibleWidth(left);
  const rightWidth = visibleWidth(right);
  if (left && right) {
    const gap = room - leftWidth - rightWidth;
    if (gap >= 1) return space(pad) + left + space(gap) + right + space(pad);
    const maxLeft = room - rightWidth - 1;
    if (maxLeft >= 1) {
      const trimmedLeft = truncateToWidth(left, maxLeft, ellipsis);
      const trimmedWidth = visibleWidth(trimmedLeft);
      const nextGap = room - trimmedWidth - rightWidth;
      if (trimmedWidth > 0 && nextGap >= 1) {
        return space(pad) + trimmedLeft + space(nextGap) + right + space(pad);
      }
    }
  }
  const body = left || right;
  const clamped = visibleWidth(body) > room ? truncateToWidth(body, room, ellipsis) : body;
  const trailing = Math.max(0, room - visibleWidth(clamped));
  return space(pad) + clamped + space(pad + trailing);
}

function outcomeLabel(outcome: Outcome | undefined): string | undefined {
  if (outcome === "Done") return "✓ Done";
  if (outcome === "Error") return "✕ Error";
  if (outcome === "Stopped") return "■ Stopped";
  return undefined;
}

function composeRunTelemetry(budget: number, state: State, painter: StatuslinePainter): string {
  if (budget <= 0) return "";
  const { paint, space, sep, dot, shimmer } = painter;
  const { outcome, elapsed } = state;
  const label = outcomeLabel(outcome);
  const color = outcome === "Done" ? mint : outcome === "Error" ? coral : outcome ? amber : cyan;

  const fullTiming = label ? [label, elapsed].filter(Boolean).join(" · ") : state.performance ?? "";
  const shortTiming = label ?? elapsed ?? "";
  let timingText = "";
  if (fullTiming && visibleWidth(fullTiming) <= budget) timingText = fullTiming;
  else if (shortTiming && visibleWidth(shortTiming) <= budget) timingText = shortTiming;

  let run = timingText ? paint(timingText, color) : "";
  let remaining = budget - visibleWidth(run);

  // Reserve a readable cachepoint/idle badge before optional throughput extras.
  let idleBadge = "";
  if (state.idle) {
    const sepWidth = run ? 3 : 0;
    const idleBudget = remaining - sepWidth;
    const candidate = [state.idle.text, state.idle.shortText].find(
      (text) => text && visibleWidth(text) <= idleBudget,
    );
    if (candidate) {
      const colors = { muted, mint, amber, orange: rgbColor(255, 151, 80) };
      idleBadge = state.idle.tone === "aurora" ? shimmer(candidate) : paint(candidate, colors[state.idle.tone]);
      remaining -= sepWidth + visibleWidth(idleBadge);
    }
  }

  if (run && outcome === "Done" && timingText.includes(" · ") && state.performance?.includes("tok/s")) {
    const rate = state.performance.split(" · ")[0];
    const rateWidth = visibleWidth(rate) + 3;
    if (rate && rateWidth <= remaining) {
      run += dot() + paint(rate, cyan);
      remaining -= rateWidth;
    }
  }

  if (run && !outcome && timingText.includes("tok/s") && state.sparkline) {
    const sparkWidth = visibleWidth(state.sparkline) + 1;
    if (sparkWidth <= remaining) {
      run += space(1) + paint(state.sparkline, cyan);
      remaining -= sparkWidth;
    }
  }

  if (run && state.firstTokenMs != null && (!outcome || outcome === "Done")) {
    const delay = `↯ ${latency(state.firstTokenMs)}`;
    const delayWidth = visibleWidth(delay) + 3;
    if (delayWidth <= remaining) {
      run += dot() + paint(delay, muted);
      remaining -= delayWidth;
    }
  }

  if (run && idleBadge) return run + sep() + idleBadge;
  return run || idleBadge;
}

function composeContextMeter(budget: number, state: State, painter: StatuslinePainter): string {
  if (budget < 3) return "";
  const { paint, space, accent, shimmer } = painter;
  const percent = state.percent;
  const autoOffReserve = state.autoOff ? 2 : 0;
  let meter = "";

  if (percent != null && Number.isFinite(percent)) {
    const ratio = Math.max(0, Math.min(1, percent / 100));
    const pct = `${Math.round(percent)}%`;
    const sizes = state.tokens != null && state.maximum
      ? `${compact(state.tokens)}/${compact(state.maximum)} (${pct})`
      : pct;
    const value =
      visibleWidth(sizes) + autoOffReserve <= budget
        ? sizes
        : visibleWidth(pct) + autoOffReserve <= budget
          ? pct
          : visibleWidth(pct) <= budget
            ? pct
            : "";
    if (!value) return "";

    const reservedSuffix = state.autoOff && visibleWidth(value) + autoOffReserve <= budget ? autoOffReserve : 0;
    const barRoom = budget - visibleWidth(value) - reservedSuffix - 1;
    const cells = barRoom >= 10 ? 10 : barRoom >= 4 ? Math.min(6, barRoom) : 0;

    if (cells) {
      const filled = Math.min(cells, Math.max(0, Math.round(ratio * cells)));
      const filledStr = ICONS.barFill.repeat(filled);
      const emptyStr = ICONS.barEmpty.repeat(cells - filled);
      const bar = state.compacting ? shimmer(filledStr + emptyStr) : accent(filledStr + emptyStr);
      meter = bar + space(1) + accent(value);
    } else {
      meter = state.compacting ? shimmer(value) : accent(value);
    }
  } else if (state.compacting) {
    const fullLabel = "Compacting";
    const shortLabel = "Compact…";
    const label =
      visibleWidth(fullLabel) + autoOffReserve <= budget
        ? fullLabel
        : visibleWidth(shortLabel) + autoOffReserve <= budget
          ? shortLabel
          : visibleWidth(fullLabel) <= budget
            ? fullLabel
            : visibleWidth(shortLabel) <= budget
              ? shortLabel
              : "";
    if (!label) return "";
    meter = shimmer(label);
    const reservedSuffix = state.autoOff && visibleWidth(meter) + autoOffReserve <= budget ? autoOffReserve : 0;
    if (state.maximum) {
      const cap = ` ?/${compact(state.maximum)}`;
      if (visibleWidth(meter) + visibleWidth(cap) + reservedSuffix <= budget) meter += accent(cap);
    }
  } else if (state.maximum) {
    const cap = `?/${compact(state.maximum)}`;
    if (visibleWidth(cap) <= budget) meter = accent(cap);
  }

  if (meter && state.autoOff && visibleWidth(meter) + 2 <= budget) {
    meter += space(1) + paint(ICONS.autoOff, amber);
  }
  return meter;
}

function composePrimaryRow(room: number, state: State, painter: StatuslinePainter, rightOverride?: string): [string, string, string, string] {
  const { paint, space, sep, accent, modeBadge } = painter;

  const outcome = outcomeLabel(state.outcome);
  const minRightHint = outcome ?? state.elapsed ?? "";
  const reservedForRight = minRightHint ? Math.min(visibleWidth(minRightHint) + 2, Math.floor(room * 0.45)) : 0;

  let modePrefix = "";
  let modeWidth = 0;
  if (state.vimMode) {
    const full = modeBadge(state.vimMode, false);
    const short = modeBadge(state.vimMode, true);
    const modeRoom = room - reservedForRight;
    const picked =
      visibleWidth(full) + 8 <= modeRoom
        ? full
        : visibleWidth(short) <= room
          ? short
          : "";
    if (picked) {
      modePrefix = picked;
      modeWidth = visibleWidth(picked);
    }
  }

  const modeSep = modePrefix
    ? room - modeWidth >= 24
      ? sep()
      : room - modeWidth >= 4
        ? space(1)
        : ""
    : "";
  const afterMode = Math.max(0, room - modeWidth - visibleWidth(modeSep));

  if (!state.model) {
    const fullHint = "No model · /login or /model";
    const midHint = "No model · /login";
    const shortHint = "/login";
    const desiredLeft = Math.min(visibleWidth(fullHint), Math.floor(afterMode * 0.6));
    const rightBudget = Math.max(0, afterMode - desiredLeft - 2);
    const right = rightOverride ?? composeRunTelemetry(rightBudget, state, painter);
    const hintBudget = Math.max(0, afterMode - (right ? visibleWidth(right) + 2 : 0));
    const hint =
      hintBudget >= visibleWidth(fullHint)
        ? fullHint
        : hintBudget >= visibleWidth(midHint)
          ? midHint
          : shortHint;
    const hintStyled = hintBudget >= visibleWidth(shortHint) ? paint(hint, amber) : "";
    const left = modePrefix + (hintStyled ? modeSep + hintStyled : "");
    return [left, right, modePrefix, modeSep];
  }

  const name = modelName(state.model);
  const provider = clean(state.provider ?? "");
  const providerPrefix = provider ? `${truncateToWidth(provider, 24, "…")}/` : "";
  const level = state.thinking.replace(/^./, (char) => char.toUpperCase());
  const detail = level ? ` · ${level}` : "";

  const hasPercent = state.percent != null && Number.isFinite(state.percent);
  const autoOffExtra = state.autoOff ? 2 : 0;
  const fullIdentityLen = visibleWidth(providerPrefix) + visibleWidth(name) + visibleWidth(detail);
  const idealMeterLen = (hasPercent ? 26 : state.compacting || state.maximum ? 10 : 0) + autoOffExtra;
  const desiredLeft = Math.min(fullIdentityLen + (idealMeterLen ? idealMeterLen + 3 : 0), Math.floor(afterMode * 0.6));
  const minLeft = Math.min(Math.max(10, visibleWidth(name)), Math.floor(afterMode * 0.52));
  const rightBudget = Math.max(0, afterMode - Math.max(minLeft, desiredLeft) - 2);
  const right = rightOverride ?? composeRunTelemetry(rightBudget, state, painter);

  const leftBudget = Math.max(0, afterMode - (right ? visibleWidth(right) + 2 : 0));

  // Allocate leftBudget between model identity and context meter.
  const minIdentity = Math.min(visibleWidth(name), Math.max(8, Math.floor(leftBudget * 0.55)));
  const maxMeterBudget = leftBudget >= minIdentity + 6 ? leftBudget - minIdentity - 3 : 0;
  const preferredMeterBudget = Math.min(maxMeterBudget, Math.max(0, leftBudget - fullIdentityLen - 3));
  let meter = composeContextMeter(preferredMeterBudget, state, painter);
  if (!meter && maxMeterBudget >= 3) {
    // Reserve compact % (or Compact…) first so model + thinking level stay visible before expanding the bar.
    const minMeterSeed = hasPercent ? 4 + autoOffExtra : state.compacting ? 8 + autoOffExtra : 6;
    meter = composeContextMeter(Math.min(maxMeterBudget, minMeterSeed), state, painter);
  }

  const meterBlockWidth = meter ? visibleWidth(meter) + 3 : 0;
  const identityRoom = Math.max(0, leftBudget - meterBlockWidth);
  const baseName = truncateToWidth(name, Math.min(36, identityRoom), "…");
  const showDetail = visibleWidth(baseName) + visibleWidth(detail) <= identityRoom;
  const showProvider =
    !!providerPrefix &&
    visibleWidth(baseName) > 0 &&
    (!detail || showDetail) &&
    visibleWidth(providerPrefix) + visibleWidth(baseName) + (showDetail ? visibleWidth(detail) : 0) <= identityRoom;

  let identity =
    (showProvider ? paint(providerPrefix, muted) : "") +
    accent(baseName) +
    (showDetail ? accent(detail) : "");

  // If identity left extra room, expand the context meter before adding decorative effort pips.
  const remainingForMeter = Math.max(0, leftBudget - visibleWidth(identity) - 3);
  if (remainingForMeter > visibleWidth(meter)) {
    const expanded = composeContextMeter(Math.min(remainingForMeter, 30 + autoOffExtra), state, painter);
    if (visibleWidth(expanded) > visibleWidth(meter)) meter = expanded;
  }

  const strength = ["off", "minimal", "low", "medium", "high", "xhigh", "max"].indexOf(state.thinking);
  const fullName = visibleWidth(baseName) === visibleWidth(name);
  const usedByMeter = meter ? visibleWidth(meter) + 3 : 0;
  if (strength >= 0 && fullName && showDetail && visibleWidth(identity) + 7 + usedByMeter <= leftBudget) {
    identity += accent(` ${"▰".repeat(strength)}${"▱".repeat(6 - strength)}`);
  }

  const primaryLeft = identity && meter ? identity + sep() + meter : identity || meter;
  const left = modePrefix + (primaryLeft ? modeSep + primaryLeft : "");
  return [left, right, modePrefix, modeSep];
}

function formatTokenStat(
  arrow: string,
  value: number,
  pulse: number | undefined,
  accentColor: Color,
  estimated: boolean | undefined,
  paint: StatuslinePainter["paint"],
): string {
  const text = `${arrow}${estimated ? "~" : ""}${compact(value)}`;
  if (pulse === undefined || pulse >= 1) return paint(text, muted);
  const progress = Math.max(0, Math.min(1, pulse));
  // Hold crisp accent color while the counter rolls, then ease smoothly back to muted.
  const strength = progress <= 0.55 ? 1 : (1 - (progress - 0.55) / 0.45) ** 1.6;
  return paint(text, mixColors(muted, accentColor, strength, "srgb"));
}

function composeTokenFlow(state: State, painter: StatuslinePainter): string {
  const { paint, space } = painter;
  const { totals } = state;
  return [
    totals.input > 0 && formatTokenStat("↑", totals.input, state.tokenPulse?.input, cyan, state.tokenEstimated?.input, paint),
    totals.output > 0 && formatTokenStat("↓", totals.output, state.tokenPulse?.output, mint, state.tokenEstimated?.output, paint),
  ].filter(Boolean).join(space(1));
}

function composeUsageStats(budget: number, state: State, painter: StatuslinePainter): string {
  if (budget <= 0) return "";
  const { paint, dot } = painter;
  const { totals } = state;
  const stats: string[] = [];

  const hit = totals.latestCacheHit;
  if (hit === 0) stats.push(paint(`${ICONS.cache} 0%`, amber));
  else if (hit != null && Number.isFinite(hit) && hit > 0) {
    const pct = hit < 1 ? "<1" : hit > 99 && hit < 100 ? ">99" : Math.round(hit);
    stats.push(paint(`${ICONS.cache} ${pct}%`, hit >= 80 ? mint : muted));
  } else if (hit === null) {
    stats.push(paint(`${ICONS.cache} n/a`, dimText));
  }

  if (totals.cost > 0) stats.push(paint(dollars(totals.cost), muted));

  while (stats.length && visibleWidth(stats.join(dot())) > budget) stats.pop();
  return stats.join(dot());
}

function composeQuotaBar(budget: number, state: State, painter: StatuslinePainter): string {
  if (!state.quotas?.length || budget < 6) return "";
  const { paint, space, accent } = painter;
  const now = Date.now();
  const windows = state.quotas
    .filter(
      (item) =>
        Number.isFinite(item.minutes) &&
        item.minutes > 0 &&
        Number.isFinite(item.left) &&
        item.left >= 0 &&
        item.left <= 100 &&
        (!item.reset || item.reset > now),
    )
    .sort((a, b) => a.left - b.left);
  if (!windows.length) return "";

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
        return item.left <= 10 ? paint(label, coral) : item.left <= 25 ? paint(label, amber) : accent(label);
      });
      const text = paint(`${ICONS.quota} `, muted) + labels.join(space(2));
      if (visibleWidth(text) <= budget) return text;
    }
  }
  return "";
}

function composeWorkspaceAndQuota(room: number, leftRoom: number, width: number, state: State, painter: StatuslinePainter, tokenWidth: number): [string, string] {
  const { paint, space, sep, dot } = painter;
  const fullPath = clean(state.path);
  const path = fullPath.split(/[/\\]/).filter(Boolean).at(-1) ?? fullPath;
  const branch = clean(state.branch ?? "");

  // Reserve space for the workspace before allocating usage and quota.
  const minPathNeed = path ? Math.min(24, visibleWidth(path) + 2) : 0;
  const minBranchNeed = branch ? Math.min(20, visibleWidth(branch) + (state.dirty ? 4 : 2) + (path ? 2 : 0)) : 0;
  const leftFloor = Math.min(minPathNeed + minBranchNeed, Math.floor(room * 0.56));
  const statsBudget = width < 44 ? 0 : Math.max(0, room - leftFloor - (leftFloor ? 3 : 0));

  const usage = composeUsageStats(Math.min(statsBudget, Math.max(0, leftRoom - Math.min(leftFloor, Math.floor(leftRoom / 2)) - 3)), state, painter);
  const quotaBudget = statsBudget - tokenWidth - (usage ? visibleWidth(usage) + 2 : 0);
  const right = composeQuotaBar(quotaBudget, state, painter);
  const usageGap = usage ? sep() : "";

  let available = Math.max(0, leftRoom - visibleWidth(usage) - visibleWidth(usageGap));
  let git = "";
  const gitGap = path ? visibleWidth(dot()) : 0;
  if (branch && available >= (path ? 12 : 6)) {
    const suffix = state.dirty ? "*" : "";
    const minPathShare = path ? Math.min(visibleWidth(path) + 2, 12, Math.floor(available / 2)) : 0;
    const branchBudget = Math.min(32, available - minPathShare - gitGap - visibleWidth(suffix));
    if (branchBudget >= 3) {
      git = paint(`${truncateToWidth(branch, branchBudget, "…")}${suffix}`, state.dirty ? amber : mint);
      available -= gitGap + visibleWidth(git);
    }
  }

  let folder = "";
  if (path && available >= 3) {
    folder = paint(tail(path, Math.min(available, 64)), softText);
    available -= visibleWidth(folder);
  }
  if (git && !folder && gitGap) available += gitGap;

  let left = folder && git ? folder + dot() + git : folder || git;

  if (usage) left = left ? left + usageGap + usage : usage;

  if (state.diff) {
    const { added, removed } = state.diff;
    const diffBadge = [added ? paint(`+${added}`, mint) : "", removed ? paint(`−${removed}`, coral) : ""]
      .filter(Boolean)
      .join(space(1));
    const diffGap = left ? 2 : 0;
    if (diffBadge && visibleWidth(diffBadge) + diffGap <= available) {
      left += (diffGap ? space(diffGap) : "") + diffBadge;
      available -= visibleWidth(diffBadge) + diffGap;
    }
  }

  // Activity counters and extension statuses in a cleanly separated cluster.
  const activityItems: string[] = [];
  if (state.agents) activityItems.push(paint(`${ICONS.agents} ${state.agents}`, cyan));
  if (state.tools) activityItems.push(paint(`${ICONS.tools} ${state.tools}`, muted));
  for (const status of state.statuses) {
    const value = clean(status);
    if (value) activityItems.push(paint(value, muted));
  }

  let hasActivitySep = false;
  for (const item of activityItems) {
    const connector = !left ? "" : hasActivitySep ? space(2) : sep();
    const needed = visibleWidth(connector) + visibleWidth(item);
    if (needed <= available) {
      left += connector + item;
      available -= needed;
      hasActivitySep = true;
    }
  }

  return [left, right];
}

export function renderStackedStatusline(width: number, theme: Theme, state: State): string[] {
  if (width < 2) return [""];
  const usable = width - 1;
  const join = (parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");
  const activity = state.compacting ? "Compacting" : state.running ? "Running" : state.outcome ?? "Idle";
  const badge = state.vimMode ? renderVimModeBadge(theme, state.vimMode, width < 24, state.thinking) : "";
  const model = clean(state.model ?? "") || "No model";
  const thinking = state.thinking !== "off" ? state.thinking : undefined;
  const count = (n: number | null | undefined) =>
    n != null && Number.isFinite(n) && n >= 0 ? n.toLocaleString("en-US") : undefined;
  const used = count(state.tokens);
  const max = count(state.maximum);
  const counts = used && max ? `${used} / ${max}` : used ? `${used} used` : max ? `${max} max` : undefined;
  const pct = state.percent != null && Number.isFinite(state.percent) ? `${Math.round(state.percent)}%` : undefined;
  const context = [
    counts && `ctx ${counts}${pct ? ` (${pct})` : ""}`,
    counts && `ctx ${counts}`,
    counts,
    pct && `ctx ${pct}`,
    pct,
  ].find((text) => text && visibleWidth(text) <= usable);
  const header = `${badge ? `${badge} ` : ""}${activity}`;
  const fullHeader = join([header, model, thinking]);
  const modelHeader = join([header, model]);
  const title = [fullHeader, modelHeader].find((text) => visibleWidth(text) <= usable) ?? modelHeader;
  const diff = state.diff ? `+${state.diff.added} −${state.diff.removed}` : undefined;
  const branch = clean(state.branch ?? "");
  const repo = join([clean(state.path), branch ? `${branch}${state.dirty ? "*" : ""}` : undefined, diff]);
  const fit = (row: string) => truncateToWidth(row, usable, "…");
  const rows = [` ${fit(title)}`];
  if (context) rows.push(` ${theme.fg("accent", context)}`);
  if (width >= 24 && repo) rows.push(` ${theme.fg("dim", fit(repo))}`);
  return rows;
}

export function renderStatusline(width: number, theme: Theme, state: State): string[] {
  if (width <= 0) return ["", ""];
  const pad = width >= 12 ? 1 : 0;
  const room = width - 2 * pad;
  const painter = createStatuslinePainter(theme, state.thinking);
  const [, telemetry, mode, modeSep] = composePrimaryRow(room, state, painter);
  const workspaceRoom = Math.max(0, room - visibleWidth(mode + modeSep) - (telemetry ? visibleWidth(telemetry) + 2 : 0));
  const machineName = clean(state.machineName ?? "");
  const machineBudget = Math.min(20, Math.floor(workspaceRoom / 4));
  const machine = machineName && clean(state.path) && machineBudget >= 4
    ? painter.paint(truncateToWidth(machineName, machineBudget, "…"), muted) + painter.sep()
    : "";
  const tokenFlow = composeTokenFlow(state, painter);
  const tokenGap = painter.sep();
  const tokenWidth = tokenFlow ? visibleWidth(tokenGap + tokenFlow) : 0;
  const [workspace, quota] = composeWorkspaceAndQuota(room, workspaceRoom - visibleWidth(machine), width, state, painter, tokenWidth);
  const topLeft = workspace ? machine + workspace : "";
  const identityRoom = room - (quota ? visibleWidth(quota) + 2 : 0);
  const showTokens = !!tokenFlow && identityRoom - tokenWidth >= 28;
  const [identity] = composePrimaryRow(room - (showTokens ? tokenWidth : 0), { ...state, vimMode: undefined }, painter, quota);
  const bottomLeft = showTokens ? identity + (identity ? tokenGap : "") + tokenFlow : identity;
  return [
    composeSplitRow(room, pad, painter, mode + (topLeft ? modeSep + topLeft : ""), telemetry),
    composeSplitRow(room, pad, painter, bottomLeft, quota),
  ];
}
