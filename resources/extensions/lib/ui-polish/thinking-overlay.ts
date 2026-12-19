import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type KeybindingsManager,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { maxOverlayRows } from "../overlay-ui.ts";
import { formatDuration, formatThinkingTokens } from "../ui-polish.ts";
import { wrapPlainLines, type ThinkingState } from "./thinking-box.ts";

export class FullThinkingOverlay implements Component {
  capturesViewportInput = true;

  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly done: () => void;
  private readonly state: ThinkingState;
  private readonly level: NonNullable<ExtensionContext["thinkingLevel"]>;
  private scrollOffset = 0;
  private lastTotalLines = 0;
  private lastPageSize = 10;
  private cachedWrapText: string | undefined;
  private cachedWrapWidth = -1;
  private cachedWrappedLines: string[] = [];

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    done: () => void,
    state: ThinkingState,
    level: NonNullable<ExtensionContext["thinkingLevel"]>,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
    this.state = state;
    this.level = level;
  }

  invalidate(): void {
    this.cachedWrapText = undefined;
    this.cachedWrapWidth = -1;
    this.cachedWrappedLines = [];
  }

  handleInput(terminalInput: string): void {
    if (
      this.keybindings.matches(terminalInput, "tui.select.cancel") ||
      matchesKey(terminalInput, "escape") ||
      matchesKey(terminalInput, "enter") ||
      matchesKey(terminalInput, "ctrl+c") ||
      terminalInput === "q"
    ) {
      this.done();
      return;
    }
    const maxOffset = Math.max(0, this.lastTotalLines - this.lastPageSize);
    if (this.keybindings.matches(terminalInput, "tui.select.up") || matchesKey(terminalInput, "up") || terminalInput === "k") {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.tui.requestRender();
    } else if (this.keybindings.matches(terminalInput, "tui.select.down") || matchesKey(terminalInput, "down") || terminalInput === "j") {
      this.scrollOffset = Math.min(maxOffset, this.scrollOffset + 1);
      this.tui.requestRender();
    } else if (this.keybindings.matches(terminalInput, "tui.select.pageUp") || matchesKey(terminalInput, "pageUp")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - this.lastPageSize);
      this.tui.requestRender();
    } else if (this.keybindings.matches(terminalInput, "tui.select.pageDown") || matchesKey(terminalInput, "pageDown")) {
      this.scrollOffset = Math.min(maxOffset, this.scrollOffset + this.lastPageSize);
      this.tui.requestRender();
    } else if (terminalInput === "g") {
      this.scrollOffset = 0;
      this.tui.requestRender();
    } else if (terminalInput === "G") {
      this.scrollOffset = maxOffset;
      this.tui.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel") return undefined;
    const maxOffset = Math.max(0, this.lastTotalLines - this.lastPageSize);
    const delta = event.wheelDelta ?? 0;
    if (delta === 0) return { handled: true };
    const step = Math.max(1, Math.abs(Math.round(delta)));
    const next = delta < 0 ? this.scrollOffset - step : this.scrollOffset + step;
    const clamped = Math.max(0, Math.min(next, maxOffset));
    if (clamped !== this.scrollOffset) {
      this.scrollOffset = clamped;
      this.tui.requestRender();
    }
    return { handled: true };
  }

  render(width: number): string[] {
    const theme = this.theme;
    const borderColor = theme.getThinkingBorderColor
      ? theme.getThinkingBorderColor(this.level)
      : (str: string) => theme.fg("border", str);
    const boxWidth = Math.max(30, width);
    const innerWidth = boxWidth - 2;
    const contentWidth = Math.max(10, innerWidth - 2);

    const frame = (body: string): string => {
      const clipped = truncateToWidth(body, contentWidth, "…");
      const fill = Math.max(0, contentWidth - visibleWidth(clipped));
      return `${borderColor("│")} ${clipped}${" ".repeat(fill)} ${borderColor("│")}`;
    };

    if (this.cachedWrapText !== this.state.text || this.cachedWrapWidth !== contentWidth) {
      this.cachedWrappedLines = wrapPlainLines(this.state.text, contentWidth);
      this.cachedWrapText = this.state.text;
      this.cachedWrapWidth = contentWidth;
    }
    const wrapped = this.cachedWrappedLines;
    const bodyBudget = Math.max(3, maxOverlayRows(this.tui, 0.84) - 6);
    const needsStatus = wrapped.length > bodyBudget;
    const pageSize = Math.max(1, bodyBudget - (needsStatus ? 1 : 0));
    this.lastTotalLines = wrapped.length;
    this.lastPageSize = pageSize;
    const maxOffset = Math.max(0, wrapped.length - pageSize);
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxOffset));

    const tokStr = formatThinkingTokens(this.state.text);
    const durStr = formatDuration(this.state.durationMs);
    const meta = [this.level !== "off" ? this.level : "", tokStr, durStr].filter(Boolean).join(" · ");

    const lines: string[] = [];
    lines.push(borderColor(`╭${"─".repeat(innerWidth)}╮`));

    const title = theme.fg("accent", theme.bold("Model Thinking"));
    const badge = meta ? theme.fg("dim", meta) : "";
    const gap = Math.max(1, contentWidth - visibleWidth(title) - visibleWidth(badge));
    lines.push(
      frame(badge && visibleWidth(title) + visibleWidth(badge) + 1 <= contentWidth ? `${title}${" ".repeat(gap)}${badge}` : title),
    );
    lines.push(`${borderColor("├")}${borderColor("─".repeat(innerWidth))}${borderColor("┤")}`);

    const slice = wrapped.slice(this.scrollOffset, this.scrollOffset + pageSize);
    for (const line of slice) {
      lines.push(frame(theme.fg("thinkingText", line)));
    }
    if (needsStatus) {
      const start = this.scrollOffset + 1;
      const end = Math.min(wrapped.length, this.scrollOffset + pageSize);
      lines.push(frame(theme.fg("dim", `Lines ${start}–${end} of ${wrapped.length}`)));
    }

    lines.push(`${borderColor("├")}${borderColor("─".repeat(innerWidth))}${borderColor("┤")}`);
    lines.push(
      frame(
        `${theme.fg("accent", "↑↓")} ${theme.fg("dim", "scroll")} ${theme.fg("dim", "·")} ${theme.fg("accent", "PgUp/Dn")} ${theme.fg("dim", "page")} ${theme.fg("dim", "·")} ${theme.fg("accent", "g/G")} ${theme.fg("dim", "top/end")} ${theme.fg("dim", "·")} ${theme.fg("accent", "Esc")} ${theme.fg("dim", "close")}`,
      ),
    );
    lines.push(borderColor(`╰${"─".repeat(innerWidth)}╯`));
    return lines;
  }
}
