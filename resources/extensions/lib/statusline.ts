import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, rgbColor, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { quotaLabel, type Quota } from "./quota.ts";
import { dollars, latency } from "./session-stats.ts";
import { auroraStops, compressionPhase } from "./prompt-glow.ts";

export type Totals = { input: number; output: number; cost: number; latestCacheHit?: number };
export type Outcome = "Done" | "Stopped" | "Error";
export type IdleIndicator = {
  text: string;
  mediumText?: string;
  shortText?: string;
  tone: "muted" | "mint" | "amber" | "orange" | "aurora";
  fraction?: number;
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
  turnsLeft?: number;
  firstTokenMs?: number;
  savings?: number;
  tokenPulse?: { input?: number; output?: number };
  tokenEstimated?: { input?: boolean; output?: boolean };
};

const surface = rgbColor(24, 24, 24);
const muted = rgbColor(163, 169, 181);
const mint = rgbColor(113, 220, 181);
const cyan = rgbColor(126, 214, 235);
const amber = rgbColor(255, 200, 117);
const coral = rgbColor(255, 119, 106);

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

function clean(value: string) {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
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
  return clean(id).replace(/^gpt-([\d.]+)(?:-(luna|terra|astra))?$/i,
    (_, version, name) => `GPT-${version}${name ? ` ${name[0].toUpperCase()}${name.slice(1)}` : ""}`);
}

export function renderStatusline(width: number, theme: Theme, state: State): string[] {
  if (width <= 0) return ["", ""];
  const pad = width >= 12 ? 1 : 0;
  const room = width - 2 * pad;
  const paint = (s: string, fg: Color) => s ? theme.style(s, { fg, bg: surface }) : "";
  const space = (n: number) => paint(" ".repeat(Math.max(0, n)), muted);
  function row(...parts: string[]) {
    const groups = parts.filter(Boolean);
    const gaps = Math.max(0, groups.length - 1);
    const spare = room - groups.reduce((sum, group) => sum + visibleWidth(group), 0);
    // Keep related values close together, even in a full-width terminal.
    const gap = gaps ? Math.min(3, Math.floor(spare / gaps)) : 0;
    return space(pad) + groups.join(space(gap)) + space(pad + spare - gap * gaps);
  }

  const { outcome, elapsed, totals } = state;
  const label = outcome === "Done" ? "✓ Done" : outcome;
  const color = outcome === "Done" ? mint : outcome === "Error" ? coral : outcome ? amber : cyan;
  let timing = label ? [label, elapsed].filter(Boolean).join(" · ") : state.performance ?? "";
  if (visibleWidth(timing) + 8 > room) timing = label ?? elapsed ?? "";
  let right = paint(truncateToWidth(timing, room, ""), color);
  let available = Math.max(0, room - visibleWidth(right) - (right ? 2 : 0));
  const path = clean(state.path);
  // Reserve a readable badge before optional Git details and throughput take the space.
  const idle = state.idle;
  let badge = "";
  if (idle) {
    const budget = available - Math.min(14, visibleWidth(path)) - 2;
    const text = [idle.text, idle.mediumText, idle.shortText].find(s => s && visibleWidth(s) <= budget);
    if (text) {
      const colors = { muted, mint, amber, orange: rgbColor(255, 151, 80) };
      const f = idle.fraction;
      if (idle.tone === "aurora") badge = shimmer(text);
      else if (f == null) badge = paint(text, colors[idle.tone]);
      else badge = paint(text, f > 0.5 ? mixColors(amber, mint, 2 * f - 1, "srgb") : mixColors(coral, amber, 2 * f, "srgb"));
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
  const folder = tail(path, Math.min(available, 64));
  const effort = theme.getThinkingBorderColor(state.thinking);
  const accent = (s: string) => s ? theme.style(effort(s), { bg: surface }) : "";
  let left = accent(folder) + git;
  available -= visibleWidth(folder);
  for (const status of state.statuses) {
    const value = clean(status);
    if (value && visibleWidth(value) + 2 <= available) {
      left += paint(`  ${value}`, muted);
      available -= visibleWidth(value) + 2;
    }
  }

  // Optional badges consume only space left after the original fields fit.
  function append(badge: string) {
    const size = visibleWidth(badge) + 2;
    if (!badge || size > available) return;
    left += space(2) + badge;
    available -= size;
  }
  if (state.agents) append(paint(`${state.agents} agent${state.agents === 1 ? "" : "s"}`, cyan));
  if (state.tools) append(paint(`${state.tools} tool${state.tools === 1 ? "" : "s"}`, muted));
  if (state.diff) {
    const { added, removed } = state.diff;
    append([added ? paint(`+${added}`, mint) : "", removed ? paint(`−${removed}`, coral) : ""].filter(Boolean).join(space(1)));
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

  if (!state.model) {
    const hint = room >= 26 ? "No model · /login or /model" : room >= 17 ? "No model · /login" : "/login";
    return [row(left, right), row(paint(truncateToWidth(hint, room, ""), amber))];
  }
  const name = modelName(state.model);
  const provider = clean(state.provider ?? "");
  const providerPrefix = provider ? `${truncateToWidth(provider, 24, "…")}/` : "";
  const level = state.thinking.replace(/^./, (c) => c.toUpperCase());
  const detail = level ? ` · ${level}` : "";
  const percent = state.percent;
  function shimmer(s: string) {
    const now = performance.now();
    return Array.from(s, (char, i) => {
      const phase = compressionPhase((i + 0.5) / s.length, now) * auroraStops.length;
      const index = Math.floor(phase);
      const next = auroraStops[(index + 1) % auroraStops.length]!;
      return paint(char, mixColors(auroraStops[index]!, next, phase - index, "srgb"));
    }).join("");
  }
  let meter = "";
  if (percent != null && Number.isFinite(percent)) {
    const ratio = Math.max(0, Math.min(1, percent / 100));
    const pct = `${Math.round(percent)}%`;
    const sizes = state.tokens != null && state.maximum
      ? `${compact(state.tokens)}/${compact(state.maximum)} (${pct})` : pct;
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
  const identityRoom = Math.max(0, room - (meter ? visibleWidth(meter) + 2 : 0));
  const baseName = truncateToWidth(name, Math.min(36, identityRoom), "…");
  const showDetail = visibleWidth(baseName) + visibleWidth(detail) <= identityRoom;
  const showProvider = !!providerPrefix && visibleWidth(baseName) > 0 && (!detail || showDetail)
    && visibleWidth(providerPrefix) + visibleWidth(baseName) + (showDetail ? visibleWidth(detail) : 0) <= identityRoom;
  let identity = (showProvider ? paint(providerPrefix, muted) : "")
    + accent(baseName)
    + (showDetail ? accent(detail) : "");

  // Context and model come first. Add complete statistics, never clipped numbers.
  function tokenStat(
    arrow: string,
    value: number,
    pulse: number | undefined,
    accentColor: Color,
    estimated?: boolean,
  ) {
    const text = `${arrow} ${estimated ? "~" : ""}${compact(value)}`;
    if (pulse === undefined || pulse >= 1) return paint(text, muted);
    const p = Math.max(0, Math.min(1, pulse));
    // Hold crisp accent color while the counter rolls, then ease smoothly back to muted.
    const strength = p <= 0.55 ? 1 : (1 - (p - 0.55) / 0.45) ** 1.6;
    return paint(text, mixColors(muted, accentColor, strength, "srgb"));
  }
  const stats: string[] = [];
  const io = [
    totals.input > 0 && tokenStat("↑", totals.input, state.tokenPulse?.input, cyan, state.tokenEstimated?.input),
    totals.output > 0 && tokenStat("↓", totals.output, state.tokenPulse?.output, mint, state.tokenEstimated?.output),
  ].filter(Boolean).join(space(2));
  if (io) stats.push(io);
  const hit = totals.latestCacheHit;
  if (hit === 0) stats.push(paint("◇ Cache miss", amber));
  else if (hit != null && hit > 0) {
    const pct = hit < 1 ? "<1" : hit > 99 && hit < 100 ? ">99" : Math.round(hit);
    stats.push(paint(`⚡ ${pct}%`, hit >= 80 ? mint : muted));
  }
  if (totals.cost > 0) stats.push(paint(dollars(totals.cost), muted));
  const free = width < 60 ? 0 : room - visibleWidth(identity) - visibleWidth(meter) - (meter ? 4 : 2);
  while (stats.length && visibleWidth(stats.join(space(2))) > free) stats.pop();
  const usage = stats.join(space(2));
  const strength = ["off", "minimal", "low", "medium", "high", "xhigh", "max"].indexOf(state.thinking);
  const remaining = free - visibleWidth(usage);
  const fullName = visibleWidth(baseName) === visibleWidth(name);
  if (strength >= 0 && remaining >= 7 && fullName && showDetail) {
    identity += accent(` ${"▰".repeat(strength)}${"▱".repeat(6 - strength)}`);
  }
  // Quotas only use spare columns; preserve token pairs and the effort meter.
  let quota = "";
  if (state.quotas?.length && width >= 60) {
    const now = Date.now();
    const windows = state.quotas.filter(q => !q.reset || q.reset > now).sort((a, b) => a.left - b.left);
    const budget = room - visibleWidth(identity + meter + usage) - 2 * [identity, meter, usage].filter(Boolean).length;
    for (let count = windows.length; count > 0 && !quota; count--) {
      const chosen = windows.slice(0, count).sort((a, b) => a.minutes - b.minutes);
      for (const style of ["bar", "reset", "compact"]) {
        const labels = chosen.map(q => {
          const { duration, bar, value, reset } = quotaLabel(q, now);
          const label = `${duration} ${style === "bar" ? bar + " " : ""}${value}${style === "compact" ? "" : reset}`;
          return paint(label, q.left <= 10 ? coral : q.left <= 25 ? amber : mint);
        });
        const text = paint("Left ", muted) + labels.join(space(2));
        if (visibleWidth(text) <= budget) { quota = text; break; }
      }
    }
  }
  // Never displace existing usage or quota fields just to show an estimate.
  const parts = [identity, meter, usage, quota].filter(Boolean);
  let spare = room - visibleWidth(parts.join("  "));
  if (state.turnsLeft && meter && width >= 60) {
    const turns = ` · ~${state.turnsLeft} turn${state.turnsLeft === 1 ? "" : "s"}`;
    if (visibleWidth(turns) <= spare) {
      meter += paint(turns, state.turnsLeft <= 3 ? amber : muted);
      spare -= visibleWidth(turns);
    }
  }
  let statsLine = usage;
  if (state.savings != null && state.savings >= 0.01 && usage) {
    const saved = `  ~${dollars(state.savings)} saved`;
    if (visibleWidth(saved) <= spare) statsLine += paint(saved, mint);
  }
  return [row(left, right), row(identity, meter, statsLine, quota)];
}
