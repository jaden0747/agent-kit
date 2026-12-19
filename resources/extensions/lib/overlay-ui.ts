import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";

import type { ShortcutHint } from "./terminal-text.ts";

export { layoutShortcutRows, previewLines, type ShortcutHint } from "./terminal-text.ts";

export interface OverlayBox {
  boxWidth: number;
  innerWidth: number;
  contentWidth: number;
  border: (text: string) => string;
  frame: (content: string) => string;
  divider: () => string;
  topBorder: () => string;
  bottomBorder: () => string;
}

export function maxOverlayRows(tui: TUI, heightFraction = 0.84, minRows = 10): number {
  const rows = tui.terminal.rows || 24;
  const usable = Math.max(minRows, rows - 2);
  return Math.min(usable, Math.max(minRows, Math.floor(rows * heightFraction)));
}

export function createOverlayBox(theme: Theme, width: number): OverlayBox {
  const boxWidth = Math.max(4, width);
  const innerWidth = boxWidth - 2;
  const contentWidth = Math.max(1, innerWidth - 2);
  const border = (str: string) => theme.fg("border", str);

  const frame = (content: string): string => {
    const body = visibleWidth(content) > contentWidth ? truncateToWidth(content, contentWidth, "…") : content;
    const pad = Math.max(0, contentWidth - visibleWidth(body));
    return `${border("│")} ${body}${" ".repeat(pad)} ${border("│")}`;
  };

  return {
    boxWidth,
    innerWidth,
    contentWidth,
    border,
    frame,
    divider: () => `${border("├")}${border("─".repeat(innerWidth))}${border("┤")}`,
    topBorder: () => border(`╭${"─".repeat(innerWidth)}╮`),
    bottomBorder: () => border(`╰${"─".repeat(innerWidth)}╯`),
  };
}

export function appendShortcutFooter(
  lines: string[],
  theme: Theme,
  box: OverlayBox,
  shortcutRows: ReadonlyArray<ReadonlyArray<ShortcutHint>>,
): void {
  lines.push(box.divider());
  const separator = theme.fg("dim", " · ");
  for (const row of shortcutRows) {
    const rendered = row
      .map((hint) => `${theme.fg("accent", hint.key)} ${theme.fg("dim", hint.label)}`)
      .join(separator);
    lines.push(box.frame(rendered));
  }
}
