import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { CACHE_MISS_IDLE_HINT_MS, type CacheMiss } from "./cache-misses.ts";
import { dollars } from "./session-stats.ts";

const number = new Intl.NumberFormat("en-US");
const cost = (amount: number) => amount === 0 ? "$0.00" : dollars(amount);
const safeText = (text: string) => stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, "");

function missRow(miss: CacheMiss) {
  const date = new Date(miss.timestamp);
  const time = Number.isFinite(date.getTime()) ? date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "Z") : "Unknown time";
  const idle = miss.idleMs >= CACHE_MISS_IDLE_HINT_MS ? ` · ${Math.round(miss.idleMs / 60_000)}m idle gap` : "";
  const switched = miss.modelChanged ? " · model switch" : "";
  const causes = miss.causes.length > 0 ? ` · ${miss.causes.map(safeText).join(" · ")}` : "";
  return `${time} · ${number.format(miss.missedTokens)} tok · ${cost(miss.missedCost)} est. · ${safeText(miss.modelKey)} · #${safeText(miss.entryId)}${switched}${causes}${idle}`;
}

export async function showCacheMisses(ctx: ExtensionCommandContext, misses: readonly CacheMiss[], allBranches: boolean) {
  const { tokens, extraCost } = misses.reduce((total, miss) => ({
    tokens: total.tokens + miss.missedTokens,
    extraCost: total.extraCost + miss.missedCost,
  }), { tokens: 0, extraCost: 0 });
  const heading = `Cache misses · ${allBranches ? "All branches" : "Active branch"}`;
  const counts = `${number.format(misses.length)} ${misses.length === 1 ? "miss" : "misses"} · ${number.format(tokens)} tokens re-billed`;
  const estimate = `${cost(extraCost)} est. extra`;
  const summary = `${counts} · ${estimate}`;
  const rows = misses.length > 0 ? misses.map(missRow).reverse() : ["No counted cache misses."];

  await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    let offset = 0;
    let cachedWidth: number | undefined;
    let renderWidth = 0;
    let lines: string[] = [];
    let summaryLines: string[] = [];
    const viewport = () => {
      const available = Math.max(1, tui.terminal.rows - 2); // Overlay margins
      const showHeading = available >= 3;
      const showFooter = available >= 2;
      const bodyRows = available - Number(showHeading) - Number(showFooter);
      const pinSummary = bodyRows > summaryLines.length;
      const framed = showHeading && renderWidth >= 11; // Leave room for the q close label.
      return { framed, showHeading, showFooter, pinSummary, count: bodyRows - (pinSummary ? summaryLines.length : 0) };
    };
    return {
      capturesViewportInput: true,
      invalidate() { cachedWidth = undefined; },
      handleInput(key) {
        if (keybindings.matches(key, "tui.select.cancel") || keybindings.matches(key, "tui.select.confirm") || matchesKey(key, "q")) {
          done();
          return;
        }
        const { count, pinSummary } = viewport();
        const length = lines.length + (pinSummary ? 0 : summaryLines.length);
        if (keybindings.matches(key, "tui.select.up")) offset--;
        else if (keybindings.matches(key, "tui.select.down")) offset++;
        else if (keybindings.matches(key, "tui.select.pageUp")) offset -= count;
        else if (keybindings.matches(key, "tui.select.pageDown")) offset += count;
        else if (matchesKey(key, "home")) offset = 0;
        else if (matchesKey(key, "end")) offset = length;
        else return;
        offset = Math.max(0, Math.min(offset, length - count));
        tui.requestRender();
      },
      render(width) {
        renderWidth = width;
        const { framed } = viewport();
        const contentWidth = Math.max(1, width - (framed ? 2 : 0));
        if (contentWidth !== cachedWidth) {
          cachedWidth = contentWidth;
          lines = rows.flatMap((row) => wrapTextWithAnsi(row, contentWidth));
          summaryLines = visibleWidth(summary) <= contentWidth
            ? [summary]
            : [counts, estimate].flatMap((line) => wrapTextWithAnsi(line, contentWidth));
        }
        const { count, pinSummary, showHeading, showFooter } = viewport();
        const styledSummary = summaryLines.map((line) => theme.fg("muted", line));
        const body = pinSummary ? lines : [...styledSummary, ...lines];
        offset = Math.max(0, Math.min(offset, body.length - count));
        const end = Math.min(offset + count, body.length);
        const scroll = body.length > count ? ` · ${offset + 1}–${end}/${body.length}` : "";
        const footer = `q close${scroll}`;
        const content = [...(pinSummary ? styledSummary : []), ...body.slice(offset, end)];
        if (!framed) {
          return [
            ...(showHeading ? [theme.fg("accent", theme.bold(heading))] : []),
            ...content,
            ...(showFooter ? [theme.fg("dim", footer)] : []),
          ].map((line) => truncateToWidth(line, width));
        }

        const color = theme.getThinkingBorderColor(ctx.thinkingLevel ?? "off");
        const side = color("│");
        const edge = (left: string, label: string, right: string) => {
          const text = truncateToWidth(label, contentWidth - 2);
          return color(`${left} ${text} ${"─".repeat(contentWidth - 2 - visibleWidth(text))}${right}`);
        };
        return [
          edge("╭", heading, "╮"),
          ...content.map((line) => {
            const text = truncateToWidth(line, contentWidth);
            return `${side}${text}${" ".repeat(contentWidth - visibleWidth(text))}${side}`;
          }),
          edge("╰", footer, "╯"),
        ];
      },
    };
  }, { overlay: true, overlayOptions: { width: 96, margin: 1 } });
}
