import { renderDiff, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { describeToolHeader, formatDuration, sanitizeInline, summarizeToolResult } from "../ui-polish.ts";

// Pi 1.10.0 does not re-export ToolRenderContext from its package root.
type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

class StaticLinesComponent implements Component {
  private readonly renderFn: (width: number) => string[];
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(renderFn: (width: number) => string[]) {
    this.renderFn = renderFn;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }
    this.cachedWidth = width;
    this.cachedLines = this.renderFn(width);
    return this.cachedLines;
  }
}

function styledDiffLine(line: string, theme: Theme): string {
  if (line.startsWith("+") && !line.startsWith("+++")) return theme.fg("toolDiffAdded", line);
  if (line.startsWith("-") && !line.startsWith("---")) return theme.fg("toolDiffRemoved", line);
  if (line.startsWith("@@") || line.startsWith("+++") || line.startsWith("---")) {
    return theme.fg("accent", line);
  }
  return theme.fg("toolDiffContext", line);
}

function renderFormattedDiffLines(rawDiff: string, fallbackLines: string[], theme: Theme): string[] {
  try {
    const rendered = renderDiff(rawDiff);
    if (rendered) return rendered.split("\n");
  } catch {
    // Fall back to direct theme styling when Pi's global theme singleton is not initialized.
  }
  return fallbackLines.map((line) => styledDiffLine(line, theme));
}

export function renderSleekToolCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
  theme: Theme,
  context: ToolRenderContext,
): Component {
  const header = describeToolHeader(toolName, args, context.cwd);
  const pad = " ".repeat(Math.max(0, context.outputPad));
  const statusColor = context.isPartial ? "warning" : context.isError ? "error" : "success";
  const dot = theme.fg(statusColor, context.isPartial ? "◐" : "●");
  const verbPill = theme.bg("customMessageBg", theme.fg("toolTitle", theme.bold(` ${header.verb} `)));

  return new StaticLinesComponent((width) => {
    const usable = Math.max(12, width - pad.length);
    const suffixMeta = header.meta ? ` · ${header.meta}` : "";
    const runningSuffix = context.isPartial ? ` ${theme.fg("dim", "…")}` : "";
    const prefixWidth = 2 + visibleWidth(verbPill) + 1; // "● " + pill + " "
    const parensAndMetaWidth = 2 + visibleWidth(suffixMeta) + (context.isPartial ? 2 : 0);
    const targetBudget = Math.max(8, usable - prefixWidth - parensAndMetaWidth);

    const clippedTarget = header.target ? truncateToWidth(header.target, targetBudget, "…") : "";
    const argPart = clippedTarget
      ? ` ${theme.fg("dim", "(")}${theme.fg("text", clippedTarget)}${suffixMeta ? theme.fg("dim", suffixMeta) : ""}${theme.fg("dim", ")")}`
      : suffixMeta
        ? ` ${theme.fg("dim", `(${header.meta})`)}`
        : "";

    const row = `${dot} ${verbPill}${argPart}${runningSuffix}`;
    return [`${pad}${truncateToWidth(row, usable, "…")}`];
  });
}

export function renderSleekToolResult(
  toolName: string,
  result: { content?: ReadonlyArray<Record<string, unknown>>; details?: unknown },
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: ToolRenderContext,
  isZen: () => boolean,
): Component {
  const summary = summarizeToolResult(toolName, result, context.isError);
  const pad = " ".repeat(Math.max(0, context.outputPad));
  const branchGlyph = theme.fg(context.isError ? "error" : "dim", "  ⎿  ");
  const indent = "     ";
  const duration = formatDuration(context.durationMs);
  const durationSuffix = duration ? theme.fg("dim", ` · ${duration}`) : "";

  if (options.isPartial) {
    const liveTail = summary.expandedLines.filter((l) => l.trim().length > 0).slice(-2);
    if (liveTail.length === 0) return new StaticLinesComponent(() => []);
    return new StaticLinesComponent((width) => {
      const inner = Math.max(8, width - pad.length - 5);
      return liveTail.map((line, idx) => {
        const lead = idx === 0 ? branchGlyph : indent;
        return `${pad}${lead}${theme.fg("muted", truncateToWidth(sanitizeInline(line), inner, "…"))}`;
      });
    });
  }

  const zen = isZen();

  // In Zen mode (collapsed & non-error), keep tools as a single ultra-clean breadcrumb line.
  if (zen && !options.expanded && !context.isError) {
    return new StaticLinesComponent(() => []);
  }

  return new StaticLinesComponent((width) => {
    const inner = Math.max(8, width - pad.length - 5);
    const out: string[] = [];

    const pushLine = (text: string) => {
      const lead = out.length === 0 ? branchGlyph : indent;
      out.push(`${pad}${lead}${truncateToWidth(text, inner, "…")}`);
    };

    if (options.expanded) {
      if (summary.diffStats) {
        const diffBadge = `${theme.fg("toolDiffAdded", `+${summary.diffStats.added}`)} ${theme.fg("toolDiffRemoved", `-${summary.diffStats.removed}`)}`;
        pushLine(`${diffBadge}${durationSuffix}`);
        const styled = renderFormattedDiffLines(summary.diffStats.rawDiff, summary.diffStats.lines, theme);
        const visible = styled.slice(0, 80);
        for (const line of visible) {
          pushLine(line);
        }
        const remaining = styled.length - visible.length;
        if (remaining > 0) {
          pushLine(theme.fg("dim", `… +${remaining} more diff lines`));
        }
      } else {
        if (summary.badge) {
          pushLine(`${theme.fg(context.isError ? "error" : "muted", summary.badge)}${durationSuffix}`);
        }
        for (const line of summary.expandedLines) {
          pushLine(theme.fg(context.isError ? "error" : "toolOutput", line));
        }
        const remaining = summary.totalLines - summary.expandedLines.length;
        if (remaining > 0) {
          pushLine(theme.fg("dim", `… +${remaining} more lines`));
        }
      }
      return out;
    }

    // Collapsed normal mode
    if (context.isError) {
      const hint = summary.totalLines > 2 ? `  ${theme.fg("dim", context.keyHint("app.tools.expand", "output"))}` : "";
      if (summary.badge) {
        pushLine(`${theme.fg("error", summary.badge)}${durationSuffix}${hint}`);
      }
      for (const line of summary.previewLines.slice(0, 2)) {
        const cleanLine = sanitizeInline(line);
        if (cleanLine && cleanLine !== summary.badge) {
          pushLine(theme.fg("muted", cleanLine));
        }
      }
      return out;
    }

    if (toolName === "edit" && summary.diffStats) {
      const diffBadge = `${theme.fg("toolDiffAdded", `+${summary.diffStats.added}`)} ${theme.fg("toolDiffRemoved", `-${summary.diffStats.removed}`)}`;
      const hint =
        summary.totalLines > summary.previewLines.length
          ? `  ${theme.fg("dim", context.keyHint("app.tools.expand", "full diff"))}`
          : "";
      pushLine(`${diffBadge}${durationSuffix}${hint}`);
      const styledAll = renderFormattedDiffLines(summary.diffStats.rawDiff, summary.diffStats.lines, theme);
      const changedIndices: number[] = [];
      for (let i = 0; i < summary.diffStats.lines.length; i++) {
        const raw = summary.diffStats.lines[i]!;
        if ((raw.startsWith("+") && !raw.startsWith("+++")) || (raw.startsWith("-") && !raw.startsWith("---"))) {
          changedIndices.push(i);
        }
      }
      const previewRendered =
        changedIndices.length > 0
          ? changedIndices.slice(0, 4).map((idx) => styledAll[idx] ?? styledDiffLine(summary.diffStats!.lines[idx]!, theme))
          : styledAll.slice(0, 4);
      for (const line of previewRendered) {
        pushLine(line);
      }
      return out;
    }

    if (toolName === "grep") {
      if (summary.badge) {
        const hint =
          summary.totalLines > summary.previewLines.length
            ? `  ${theme.fg("dim", context.keyHint("app.tools.expand", "all"))}`
            : "";
        pushLine(`${theme.fg("muted", summary.badge)}${durationSuffix}${hint}`);
      }
      for (const line of summary.previewLines) {
        pushLine(theme.fg("dim", sanitizeInline(line)));
      }
      return out;
    }

    if (summary.badge) {
      const showHint =
        summary.totalLines > 0 && (toolName === "bash" || toolName === "powershell" || summary.truncated);
      const hint = showHint ? `  ${theme.fg("dim", context.keyHint("app.tools.expand", "output"))}` : "";
      pushLine(`${theme.fg("muted", summary.badge)}${durationSuffix}${hint}`);
    }

    return out;
  });
}
