import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, rgbColor, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { auroraStops, compressionPhase } from "./prompt-glow.ts";

export type Totals = { input: number; output: number; cost: number; latestCacheHit?: number };
export type Outcome = "Done" | "Stopped" | "Error";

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
  model: string;
  thinking: NonNullable<ExtensionContext["thinkingLevel"]>;
  tokens?: number | null;
  maximum?: number;
  percent?: number | null;
  compacting?: boolean;
  autoOff: boolean;
  totals: Totals;
  tokenPulse?: { input?: number; output?: number };
};

const surface = rgbColor(24, 24, 24);
const muted = rgbColor(163, 169, 181);
const mint = rgbColor(113, 220, 181);
const cyan = rgbColor(126, 214, 235);
const amber = rgbColor(255, 200, 117);
const coral = rgbColor(255, 119, 106);
const white = rgbColor(255, 255, 255);

const TOKEN_ANIM_MS = 650;

export class TokenCounter {
  private initialized = false;
  private from = 0;
  private to = 0;
  private rollAt = -Infinity;
  private pulseAt = -Infinity;

  sync(target: number, now: number): boolean {
    const cleanTarget = Math.max(0, Math.round(target));
    if (!this.initialized) {
      this.initialized = true;
      this.from = this.to = cleanTarget;
      this.rollAt = this.pulseAt = -Infinity;
      return false;
    }
    if (cleanTarget === this.to) return false;
    const current = this.value(now);
    // Start slightly above zero on the first tokens so the counter appears and counts up smoothly.
    this.from = current === 0 && cleanTarget > 0 ? Math.max(1, Math.round(cleanTarget * 0.15)) : current;
    this.to = cleanTarget;
    this.rollAt = now;
    // Let an in-progress shimmer sweep finish instead of pinning it to the first character during streaming.
    if (!Number.isFinite(this.pulseAt) || now - this.pulseAt >= TOKEN_ANIM_MS) this.pulseAt = now;
    return true;
  }

  value(now: number): number {
    if (!Number.isFinite(this.rollAt)) return this.to;
    const t = (now - this.rollAt) / TOKEN_ANIM_MS;
    if (t >= 1) {
      this.from = this.to;
      this.rollAt = -Infinity;
      return this.to;
    }
    const eased = 1 - (1 - Math.max(0, t)) ** 3;
    return Math.round(this.from + (this.to - this.from) * eased);
  }

  pulse(now: number): number | undefined {
    if (!Number.isFinite(this.pulseAt)) return undefined;
    const t = (now - this.pulseAt) / TOKEN_ANIM_MS;
    if (t >= 1) {
      this.pulseAt = -Infinity;
      return undefined;
    }
    return Math.max(0, t);
  }

  active(now: number): boolean {
    const rolling = Number.isFinite(this.rollAt) && now - this.rollAt < TOKEN_ANIM_MS;
    const pulsing = Number.isFinite(this.pulseAt) && now - this.pulseAt < TOKEN_ANIM_MS;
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

function compact(n: number) {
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
  if (outcome === "Done" && timing.includes(" · ") && state.performance?.includes("tok/s")) {
    const rate = state.performance.split(" · ")[0];
    if (visibleWidth(rate) + 3 <= available) right += paint(` · ${rate}`, cyan);
  } else if (!outcome && timing.includes("tok/s") && state.sparkline && available >= 9) {
    right += paint(` ${state.sparkline}`, cyan);
  }

  const name = modelName(state.model);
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
      const units = Math.round(ratio * cells * 8);
      const full = Math.floor(units / 8);
      const part = units % 8;
      meter = "█".repeat(full) + (part ? " ▏▎▍▌▋▊▉"[part] : "")
        + "░".repeat(cells - full - (part ? 1 : 0)) + " ";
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
  let identity = accent(truncateToWidth(name, Math.min(36, identityRoom), "…"));
  if (visibleWidth(identity) + visibleWidth(detail) <= identityRoom) identity += accent(detail);

  // Context and model come first. Add complete statistics, never clipped numbers.
  function tokenStat(arrow: string, value: number, pulse: number | undefined, accentColor: Color) {
    const text = `${arrow} ${compact(value)}`;
    if (pulse === undefined || pulse >= 1) return paint(text, muted);
    const p = Math.max(0, Math.min(1, pulse));
    const fade = (1 - p) ** 1.6;
    const center = p * (text.length + 3) - 1.5;
    const base = mixColors(muted, accentColor, fade, "srgb");
    return Array.from(text, (char, i) => {
      const gleam = Math.exp(-((i - center) ** 2) / 2.2) * (1 - p * 0.65);
      const fg = mixColors(base, white, Math.min(1, gleam * 0.85 + (i === 0 ? fade * 0.35 : 0)), "srgb");
      return paint(char, fg);
    }).join("");
  }
  const stats: string[] = [];
  const ioParts = [
    totals.input > 0 && tokenStat("↑", totals.input, state.tokenPulse?.input, cyan),
    totals.output > 0 && tokenStat("↓", totals.output, state.tokenPulse?.output, mint),
  ].filter(Boolean) as string[];
  if (ioParts.length) stats.push(ioParts.join(space(2)));
  const hit = Math.round(totals.latestCacheHit ?? 0);
  if (hit > 0) stats.push(paint(`⚡ ${hit}%`, muted));
  if (totals.cost > 0) stats.push(paint(totals.cost < 0.01 ? "<$0.01" : `$${totals.cost.toFixed(2)}`, muted));
  const free = width < 60 ? 0 : room - visibleWidth(identity) - visibleWidth(meter) - (meter ? 4 : 2);
  while (stats.length && visibleWidth(stats.join(space(2))) > free) stats.pop();
  const usage = stats.join(space(2));
  const strength = ["off", "minimal", "low", "medium", "high", "xhigh", "max"].indexOf(state.thinking);
  const remaining = free - visibleWidth(usage);
  if (strength >= 0 && remaining >= 7 && visibleWidth(identity) >= visibleWidth(name + detail)) {
    identity += accent(` ${"▰".repeat(strength)}${"▱".repeat(6 - strength)}`);
  }
  return [row(left, right), row(identity, meter, usage)];
}
