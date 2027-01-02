import { renderDiff, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import {
  describeToolHeader,
  formatDuration,
  sanitizeInline,
  shortenToolPath,
  summarizeToolResult,
  toolVerbColor,
} from "../ui-polish.ts";

// Pi 1.10.0 does not re-export ToolRenderContext from its package root.
type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
type ToolBgToken = "toolPendingBg" | "toolSuccessBg" | "toolErrorBg";

// Codex compatibility renderers use the general accent for tool-call titles.
// Keep their custom layouts while limiting the color override to those calls.
export function toolTitleAccentTheme(theme: Theme): Theme {
  return new Proxy(theme, {
    get(target, property) {
      if (property === "fg") {
        return (color: Parameters<Theme["fg"]>[0], text: string) =>
          target.fg(color === "accent" ? "toolTitle" : color, text);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const GREP_SPACED_RE = /^((?:[A-Za-z]:)?[^:\s][^:]*?):(\d+)(?::(\d+))?:\s(.*)$/;
const GREP_COMPACT_RE = /^((?:[A-Za-z]:)?[^:\s][^:]*?):(\d+):(.*)$/;
const BG_RESET_RE = /\x1b\[(?:0|49)?m/g;

function normalizeTabs(line: string): string {
  return line.replaceAll("\t", "   ");
}

function toolBgToken(isPartial: boolean, isError: boolean): ToolBgToken {
  if (isPartial) return "toolPendingBg";
  return isError ? "toolErrorBg" : "toolSuccessBg";
}

function extractBgOpen(theme: Theme, bgToken: ToolBgToken): string {
  const probe = theme.bg(bgToken, "");
  return probe.endsWith("\x1b[49m") ? probe.slice(0, -"\x1b[49m".length) : "";
}

function paintToolRow(line: string, width: number, theme: Theme, bgToken: ToolBgToken): string {
  const safeWidth = Math.max(1, width);
  const clipped = visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, "…") : line;
  const padNeeded = Math.max(0, safeWidth - visibleWidth(clipped));
  const bgOpen = extractBgOpen(theme, bgToken);
  const restored = bgOpen && clipped.includes("\x1b[")
    ? clipped.replace(BG_RESET_RE, (seq) => `${seq}${bgOpen}`)
    : clipped;
  return theme.bg(bgToken, `${restored}${" ".repeat(padNeeded)}`);
}

class StaticLinesComponent implements Component {
  private readonly renderFn: (width: number) => string[];
  private readonly cacheKeyFn?: () => string;
  private cachedWidth: number | undefined;
  private cachedKey: string | undefined;
  private cachedLines: string[] | undefined;

  constructor(renderFn: (width: number) => string[], cacheKeyFn?: () => string) {
    this.renderFn = renderFn;
    this.cacheKeyFn = cacheKeyFn;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedKey = undefined;
    this.cachedLines = undefined;
  }

  render(width: number): string[] {
    const key = this.cacheKeyFn ? this.cacheKeyFn() : "";
    if (this.cachedLines && this.cachedWidth === width && this.cachedKey === key) {
      return this.cachedLines;
    }
    this.cachedWidth = width;
    this.cachedKey = key;
    this.cachedLines = this.renderFn(width);
    return this.cachedLines;
  }
}

function styledDiffLine(rawLine: string, theme: Theme): string {
  const line = normalizeTabs(rawLine);
  if (line.startsWith("+") && !line.startsWith("+++")) return theme.fg("toolDiffAdded", line);
  if (line.startsWith("-") && !line.startsWith("---")) return theme.fg("toolDiffRemoved", line);
  if (line.startsWith("@@") || line.startsWith("+++") || line.startsWith("---")) {
    return theme.fg("accent", line);
  }
  return theme.fg("toolDiffContext", line);
}

function styledGrepPreviewLine(rawLine: string, theme: Theme): string {
  const clean = sanitizeInline(rawLine);
  const spaced = GREP_SPACED_RE.exec(clean);
  if (spaced) {
    const file = spaced[1]!;
    const lineNum = spaced[2]!;
    const col = spaced[3] ? `:${spaced[3]}` : "";
    const content = spaced[4]!.trimStart();
    const loc = `${theme.fg("mdLink", file)}${theme.fg("dim", ":")}${theme.fg("mdCode", `${lineNum}${col}`)}`;
    return content ? `${loc}${theme.fg("dim", "  ")}${theme.fg("muted", content)}` : loc;
  }
  const compact = GREP_COMPACT_RE.exec(clean);
  if (!compact) return theme.fg("dim", clean);
  const file = compact[1]!;
  const lineNum = compact[2]!;
  const content = compact[3]!.trimStart();
  const loc = `${theme.fg("mdLink", file)}${theme.fg("dim", ":")}${theme.fg("mdCode", lineNum)}`;
  return content ? `${loc}${theme.fg("dim", "  ")}${theme.fg("muted", content)}` : loc;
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
  const bgToken = toolBgToken(Boolean(context.isPartial), Boolean(context.isError));
  const statusColor = context.isPartial ? "warning" : context.isError ? "error" : "success";
  const dot = theme.fg(statusColor, context.isPartial ? "◐" : "●");
  const verbLabel = theme.fg(toolVerbColor(toolName), theme.bold(header.verb));

  return new StaticLinesComponent(
    (width) => {
      const safeWidth = Math.max(1, width);
      const rightPadWidth = safeWidth > pad.length * 2 ? pad.length : 0;
      const usable = safeWidth - pad.length - rightPadWidth;
      if (usable <= 0) {
        return [paintToolRow(truncateToWidth(`${dot} ${verbLabel}`, safeWidth, "…"), safeWidth, theme, bgToken)];
      }

      const suffixMeta = header.meta ? ` · ${header.meta}` : "";
      const runningSuffix = context.isPartial ? ` ${theme.fg("dim", "…")}` : "";
      const prefixWidth = 2 + visibleWidth(verbLabel) + 2; // "● " + verb + "  "
      const metaAndRunningWidth = visibleWidth(suffixMeta) + (context.isPartial ? 2 : 0);
      const targetBudget = Math.max(0, usable - prefixWidth - metaAndRunningWidth);

      const clippedTarget = header.target
        ? targetBudget > 0
          ? truncateToWidth(header.target, targetBudget, "…")
          : header.target
        : "";
      const argPart = clippedTarget
        ? `  ${theme.fg("text", clippedTarget)}${targetBudget > 0 && suffixMeta ? theme.fg("dim", suffixMeta) : ""}`
        : header.meta
          ? `  ${theme.fg("dim", header.meta)}`
          : "";

      const row = `${dot} ${verbLabel}${argPart}${runningSuffix}`;
      return [paintToolRow(`${pad}${truncateToWidth(row, usable, "…")}`, safeWidth, theme, bgToken)];
    },
    () => theme.bg(bgToken, ""),
  );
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
  const bgToken = toolBgToken(options.isPartial || Boolean(context.isPartial), Boolean(context.isError));
  const branchGlyph = theme.fg(context.isError ? "error" : "dim", "  ⎿  ");
  const indent = "     ";
  const duration = formatDuration(context.durationMs);
  const durationSuffix = duration ? theme.fg("dim", ` · ${duration}`) : "";

  const formatRow = (text: string, isFirst: boolean, width: number): string => {
    const safeWidth = Math.max(1, width);
    const rightPadWidth = safeWidth > pad.length * 2 ? pad.length : 0;
    const lead = isFirst ? branchGlyph : indent;
    const inner = safeWidth - pad.length - rightPadWidth - 5;
    const content = inner <= 0
      ? truncateToWidth(`${pad}${lead}${text}`, safeWidth, "…")
      : `${pad}${lead}${truncateToWidth(text, inner, "…")}`;
    return paintToolRow(content, safeWidth, theme, bgToken);
  };

  if (options.isPartial) {
    const liveTail = summary.liveTailLines;
    if (liveTail.length === 0) return new StaticLinesComponent(() => []);
    return new StaticLinesComponent(
      (width) => liveTail.map((line, idx) => formatRow(theme.fg("muted", sanitizeInline(line)), idx === 0, width)),
      () => theme.bg(bgToken, ""),
    );
  }

  const zen = isZen();

  // In Zen mode (collapsed & non-error), keep tools as a single ultra-clean breadcrumb line.
  if (zen && !options.expanded && !context.isError) {
    return new StaticLinesComponent(() => []);
  }

  return new StaticLinesComponent((width) => {
    const out: string[] = [];
    const pushLine = (text: string) => {
      out.push(formatRow(text, out.length === 0, width));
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
          pushLine(theme.fg(context.isError ? "error" : "toolOutput", normalizeTabs(line)));
        }
        const remaining = summary.totalLines - summary.expandedLines.length;
        if (remaining > 0) {
          pushLine(theme.fg("dim", `… +${remaining} more lines`));
        }
        if (summary.fullOutputPath) {
          pushLine(theme.fg("dim", `full output: ${shortenToolPath(summary.fullOutputPath, context.cwd)}`));
        }
      }
      return out;
    }

    // Collapsed normal mode
    if (context.isError) {
      const hint =
        summary.totalLines > 2 || summary.truncated
          ? `  ${theme.fg("dim", context.keyHint("app.tools.expand", "output"))}`
          : "";
      if (summary.badge) {
        pushLine(`${theme.fg("error", summary.badge)}${durationSuffix}${hint}`);
      }
      for (const line of summary.previewLines.slice(0, 2)) {
        const cleanLine = sanitizeInline(line);
        if (cleanLine && cleanLine !== summary.badge) {
          pushLine(theme.fg("muted", cleanLine));
        }
      }
      if (summary.fullOutputPath) {
        pushLine(theme.fg("dim", `full output: ${shortenToolPath(summary.fullOutputPath, context.cwd)}`));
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
        pushLine(styledGrepPreviewLine(line, theme));
      }
      return out;
    }

    if (summary.badge) {
      const isShell = toolName === "bash" || toolName === "powershell";
      const showHint =
        (summary.totalLines > 0 && (isShell || summary.truncated)) ||
        summary.previewLines.length > 0;
      const hint = showHint ? `  ${theme.fg("dim", context.keyHint("app.tools.expand", "output"))}` : "";
      pushLine(`${theme.fg("muted", summary.badge)}${durationSuffix}${hint}`);
    }

    for (const line of summary.previewLines.slice(0, 1)) {
      const cleanLine = sanitizeInline(line);
      if (cleanLine && cleanLine !== summary.badge) {
        pushLine(theme.fg("dim", cleanLine));
      }
    }

    if (summary.fullOutputPath) {
      pushLine(theme.fg("dim", `full output: ${shortenToolPath(summary.fullOutputPath, context.cwd)}`));
    }

    return out;
  }, () => theme.bg(bgToken, ""));
}
