import { sanitizeMultilineText, type ShortcutHint } from "../terminal-text.ts";
import type { BloatCategory, BloatViewMode } from "./types.ts";

const VIEW_MODE_ORDER: readonly BloatViewMode[] = ["largest", "categories", "timeline"];

export function formatTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1000) return `${safe}`;
  if (safe < 10_000) return `${(safe / 1000).toFixed(1)}k`;
  if (safe < 1_000_000) return `${Math.round(safe / 1000)}k`;
  return `${(safe / 1_000_000).toFixed(2)}M`;
}

export function formatPercent(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return "0%";
  if (percent < 1) return "<1%";
  return `${Math.round(percent)}%`;
}

export function countLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r\n|\r|\n/).length;
}

export function singleLine(text: string, maxChars = 120): string {
  const collapsed = sanitizeMultilineText(text).replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function shortenPath(rawPath: string): string {
  const clean = sanitizeMultilineText(rawPath).trim();
  if (!clean) return "";
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 3) return clean;
  return `…/${parts.slice(-3).join("/")}`;
}

export function describeToolCallTarget(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  const pathVal =
    typeof record.path === "string"
      ? record.path
      : typeof record.file === "string"
        ? record.file
        : typeof record.filePath === "string"
          ? record.filePath
          : undefined;

  if (name === "read" && pathVal) {
    const base = shortenPath(pathVal);
    const offset = typeof record.offset === "number" ? record.offset : undefined;
    const limit = typeof record.limit === "number" ? record.limit : undefined;
    if (offset != null && limit != null) return `${base}:${offset}-${offset + limit - 1}`;
    if (offset != null) return `${base}:${offset}+`;
    return base;
  }
  if ((name === "edit" || name === "write" || name === "ls") && pathVal) {
    return shortenPath(pathVal);
  }
  if (name === "bash" || name === "powershell") {
    const cmd = typeof record.command === "string" ? record.command : "";
    return singleLine(cmd, 80);
  }
  if (name === "grep") {
    const pattern = typeof record.pattern === "string" ? singleLine(record.pattern, 40) : "";
    const target = pathVal ? ` ${shortenPath(pathVal)}` : "";
    return pattern ? `"${pattern}"${target}` : target.trim();
  }
  if (name === "find") {
    const pattern = typeof record.pattern === "string" ? singleLine(record.pattern, 40) : "";
    const target = pathVal ? ` ${shortenPath(pathVal)}` : "";
    return `${pattern}${target}`.trim();
  }

  if (pathVal) return shortenPath(pathVal);
  for (const key of ["url", "query", "command", "pattern", "prompt", "name", "id"]) {
    if (typeof record[key] === "string" && record[key].trim()) {
      return singleLine(record[key], 70);
    }
  }
  for (const value of Object.values(record)) {
    if (typeof value === "string" && value.trim()) {
      return singleLine(value, 70);
    }
  }
  return "";
}

export function nextViewMode(mode: BloatViewMode): BloatViewMode {
  const index = VIEW_MODE_ORDER.indexOf(mode);
  return VIEW_MODE_ORDER[(index + 1) % VIEW_MODE_ORDER.length]!;
}

export function viewModeLabel(mode: BloatViewMode): string {
  return mode;
}

export function renderBar(percent: number, maxBlocks: number): string {
  if (maxBlocks <= 0) return "";
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = clamped > 0 ? Math.max(1, Math.round((clamped / 100) * maxBlocks)) : 0;
  return "█".repeat(Math.min(maxBlocks, filled));
}

export function formatCategorySummarySegments(
  categories: ReadonlyArray<BloatCategory>,
  maxSegments = 4,
): Array<{ category: string; percent: number; text: string }> {
  if (categories.length === 0) return [];
  const head = categories.slice(0, maxSegments);
  const tail = categories.slice(maxSegments);
  const result = head.map((cat) => ({
    category: cat.category,
    percent: cat.percent,
    text: `${cat.category} ${formatPercent(cat.percent)}`,
  }));
  if (tail.length > 0) {
    const otherPercent = tail.reduce((sum, entry) => sum + entry.percent, 0);
    if (otherPercent >= 1) {
      result.push({
        category: "other",
        percent: otherPercent,
        text: `other ${formatPercent(otherPercent)}`,
      });
    }
  }
  return result;
}

export function bloatShortcuts(options: {
  mode: BloatViewMode;
  expanded: boolean;
  hasSelection: boolean;
  hasFilter: boolean;
}): ShortcutHint[] {
  if (options.expanded) {
    return [
      { key: "↑↓", label: "scroll" },
      { key: "PgUp/Dn", label: "page" },
      { key: "Enter/Esc", label: "back" },
    ];
  }

  const hints: ShortcutHint[] = [{ key: "Tab", label: `view (${viewModeLabel(options.mode)})` }];
  if (options.hasSelection) {
    hints.push({ key: "↑↓", label: "move" });
    hints.push({
      key: "Enter",
      label: options.mode === "categories" ? "drill in" : "inspect",
    });
  }
  if (options.hasFilter) {
    hints.push({ key: "Ctrl+U", label: "clear filter" });
  }
  hints.push({ key: "Esc", label: "close" });
  return hints;
}
