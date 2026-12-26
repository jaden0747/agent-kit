import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { compact, type Totals } from "./statusline.ts";
import { dollars, latency } from "./session-stats.ts";
import { quotaLabel, type Quota } from "./quota.ts";
import { formatIdleElapsed } from "./cachepoint-idle.ts";

type Snapshot = {
  model?: string;
  stats: Totals & { turns: number; tools: number; compactions: number; reads: number; reuse?: number; savings?: number; speed?: number };
  turnsLeft?: number;
  auto: boolean;
  firstTokenMs?: number;
  diff?: { added: number; removed: number };
  quotas: Quota[];
};

export async function dashboard(ctx: ExtensionContext, snapshot: Snapshot) {
  const { stats, model, diff, turnsLeft, firstTokenMs } = snapshot;
  const now = Date.now();
  const start = Date.parse(ctx.sessionManager.getHeader()?.timestamp ?? "");
  const context = model ? ctx.getContextUsage() : undefined;
  const rows: [string, string][] = [];
  function add(label: string, value: string) {
    rows.push([label, stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}]/gu, "")]);
  }
  add("Model", model ?? "No model · /login");
  if (model) add("Effort", ctx.thinkingLevel ?? "off");
  if (Number.isFinite(start)) add("Session age", formatIdleElapsed(now - start));
  add("Turns / tools", `${stats.turns} / ${stats.tools}`);
  add("Input / output", `${compact(stats.input)} / ${compact(stats.output)}`);
  if (stats.speed != null) add("Avg speed", `${stats.speed.toFixed(1)} tok/s`);
  if (firstTokenMs != null) add("First token", latency(firstTokenMs));
  if (stats.cost > 0) add("Reported cost", dollars(stats.cost));
  if (stats.reuse != null) add("Cache reuse", `${stats.reuse.toFixed(1)}% · ${compact(stats.reads)} read`);
  if (stats.savings != null && stats.savings !== 0) {
    add(stats.savings > 0 ? "Est. savings" : "Est. cache premium", dollars(Math.abs(stats.savings)));
  }
  if (context?.tokens != null) add("Context", `${compact(context.tokens)} / ${compact(context.contextWindow)}`);
  add("Compactions", `${stats.compactions}${snapshot.auto ? "" : " · auto off"}`);
  if (turnsLeft) add("Until threshold", `~${turnsLeft} turn${turnsLeft === 1 ? "" : "s"}`);
  for (const quota of snapshot.quotas) {
    if (quota.reset && quota.reset <= now) continue;
    const { duration, value, bar, detail } = quotaLabel(quota, now);
    add(`${duration} left`, `${bar} ${value}${detail}${quota.reset ? ` · resets in ${formatIdleElapsed(quota.reset - now)}` : ""}`);
  }
  if (diff) add("Git vs HEAD", `+${diff.added} −${diff.removed}`);

  await ctx.ui.custom<void>((tui, theme, _kb, done) => {
    let offset = 0;
    const capacity = () => Math.max(1, tui.terminal.rows - 6);
    return {
      capturesViewportInput: true,
      invalidate() {},
      handleInput(key) {
        if (matchesKey(key, "escape") || matchesKey(key, "enter") || matchesKey(key, "ctrl+c") || key === "q") return done();
        if (matchesKey(key, "up")) offset--;
        if (matchesKey(key, "down")) offset++;
        if (matchesKey(key, "pageUp")) offset -= capacity();
        if (matchesKey(key, "pageDown")) offset += capacity();
        tui.requestRender();
      },
      render(width) {
        const count = capacity();
        offset = Math.max(0, Math.min(offset, rows.length - count));
        const clip = (text: string) => truncateToWidth(text, width, "…");
        const heading = theme.fg("accent", theme.bold("Session overview"));
        const lines = rows.slice(offset, offset + count).map(([label, value]) => {
          const gap = Math.max(1, Math.min(21, Math.floor(width * 0.42)) - visibleWidth(label));
          return clip(theme.fg("muted", label + " ".repeat(gap)) + value);
        });
        const scroll = rows.length > count ? ` · ↑↓ ${offset + 1}–${offset + count}/${rows.length}` : "";
        return [clip(heading), ...lines, clip(theme.fg("dim", `Esc close${scroll}`))];
      },
    };
  }, { overlay: true, overlayOptions: { width: 64, margin: 1 } });
}
