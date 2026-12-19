import { isAbsolute, relative } from "node:path";
import { sanitizeInlineText, sanitizeMultilineText } from "../terminal-text.ts";

export const SLEEK_TOOLS = new Set([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

export function formatDuration(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m${secs}s`;
}

export function shortenToolPath(rawPath: string | undefined, cwd?: string): string {
  if (!rawPath) return "";
  const cleaned = sanitizeInlineText(rawPath);
  if (!cleaned) return "";

  let display = cleaned;
  if (cwd && isAbsolute(cleaned)) {
    const rel = relative(cwd, cleaned).replaceAll("\\", "/");
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      display = rel;
    }
  }

  const normalized = display.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 4) return normalized;
  return `…/${parts.slice(-3).join("/")}`;
}

export interface ToolHeaderInfo {
  verb: string;
  target: string;
  meta: string;
}

export function describeToolHeader(
  toolName: string,
  args: Record<string, unknown> | undefined,
  cwd?: string,
): ToolHeaderInfo {
  const rec = args ?? {};
  const pathArg =
    typeof rec.path === "string"
      ? rec.path
      : typeof rec.file === "string"
        ? rec.file
        : typeof rec.filePath === "string"
          ? rec.filePath
          : undefined;

  switch (toolName) {
    case "read": {
      const base = shortenToolPath(pathArg, cwd) || "file";
      const offset = typeof rec.offset === "number" ? rec.offset : undefined;
      const limit = typeof rec.limit === "number" ? rec.limit : undefined;
      let range = "";
      if (offset != null && limit != null) range = `:${offset}–${offset + limit - 1}`;
      else if (offset != null) range = `:${offset}+`;
      else if (limit != null) range = `:1–${limit}`;
      return { verb: "Read", target: `${base}${range}`, meta: "" };
    }
    case "edit": {
      const target = shortenToolPath(pathArg, cwd) || "file";
      const edits = Array.isArray(rec.edits) ? rec.edits.length : 0;
      return { verb: "Edit", target, meta: edits > 1 ? `${edits} edits` : "" };
    }
    case "write": {
      const target = shortenToolPath(pathArg, cwd) || "file";
      const content = typeof rec.content === "string" ? rec.content : "";
      const lineCount = content ? content.split(/\r\n|\r|\n/).length : 0;
      return { verb: "Write", target, meta: lineCount > 0 ? `${lineCount} lines` : "" };
    }
    case "bash":
    case "powershell": {
      const command = typeof rec.command === "string" ? sanitizeInlineText(rec.command) : "";
      const timeout = typeof rec.timeout === "number" ? `timeout ${rec.timeout}s` : "";
      return {
        verb: toolName === "powershell" ? "Pwsh" : "Bash",
        target: command || "(command)",
        meta: timeout,
      };
    }
    case "grep": {
      const pattern = typeof rec.pattern === "string" ? sanitizeInlineText(rec.pattern) : "";
      const where = pathArg ? shortenToolPath(pathArg, cwd) : "";
      const target = pattern ? `"${pattern}"${where ? ` in ${where}` : ""}` : where || "workspace";
      return { verb: "Grep", target, meta: typeof rec.glob === "string" ? rec.glob : "" };
    }
    case "find": {
      const pattern = typeof rec.pattern === "string" ? sanitizeInlineText(rec.pattern) : "*";
      const where = pathArg ? shortenToolPath(pathArg, cwd) : "";
      return { verb: "Find", target: where ? `${pattern} in ${where}` : pattern, meta: "" };
    }
    case "ls": {
      return { verb: "Ls", target: shortenToolPath(pathArg, cwd) || ".", meta: "" };
    }
    default: {
      const verb = toolName ? `${toolName[0]!.toUpperCase()}${toolName.slice(1)}` : "Tool";
      return { verb, target: pathArg ? shortenToolPath(pathArg, cwd) : "", meta: "" };
    }
  }
}

export interface DiffStats {
  added: number;
  removed: number;
  lines: string[];
  rawDiff: string;
}

export function parseDiffStats(diff: string): DiffStats {
  const clean = sanitizeMultilineText(diff);
  const lines = clean.split("\n");
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed, lines, rawDiff: clean };
}

export interface ToolResultSummary {
  badge: string;
  previewLines: string[];
  expandedLines: string[];
  diffStats?: DiffStats;
  totalLines: number;
  truncated?: boolean;
  exitCode?: number | null;
}

function extractResultTextAndImages(content: ReadonlyArray<Record<string, unknown>> | undefined): {
  text: string;
  images: number;
} {
  if (!Array.isArray(content)) return { text: "", images: 0 };
  const parts: string[] = [];
  let images = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(sanitizeMultilineText(block.text));
    } else if (block.type === "image") {
      images += 1;
    }
  }
  return { text: parts.join("\n"), images };
}

export function summarizeToolResult(
  toolName: string,
  result: { content?: ReadonlyArray<Record<string, unknown>>; details?: unknown } | undefined,
  isError: boolean,
): ToolResultSummary {
  const { text, images } = extractResultTextAndImages(result?.content);
  const details = (result?.details ?? {}) as Record<string, unknown>;
  const truncation = details.truncation as { truncated?: boolean; totalLines?: number } | undefined;
  const truncated = Boolean(truncation?.truncated);
  const rawLines = text ? text.split("\n") : [];
  const nonEmptyLines = rawLines.filter((line) => line.trim().length > 0);

  if (toolName === "edit") {
    const diff = typeof details.diff === "string" ? details.diff : "";
    if (!isError && diff) {
      const stats = parseDiffStats(diff);
      const changedPreview = stats.lines.filter(
        (line) =>
          (line.startsWith("+") && !line.startsWith("+++")) ||
          (line.startsWith("-") && !line.startsWith("---")),
      );
      return {
        badge: `+${stats.added} -${stats.removed}`,
        previewLines: (changedPreview.length > 0 ? changedPreview : stats.lines).slice(0, 4),
        expandedLines: stats.lines.slice(0, 80),
        diffStats: stats,
        totalLines: stats.lines.length,
      };
    }
    const firstLine = nonEmptyLines[0] ?? (isError ? "Edit failed" : "applied");
    return {
      badge: isError ? firstLine : "applied",
      previewLines: isError ? nonEmptyLines.slice(0, 3) : [],
      expandedLines: rawLines.slice(0, 60),
      totalLines: rawLines.length,
    };
  }

  if (toolName === "bash" || toolName === "powershell") {
    const exitMatch = text.match(/(?:exit code|exited with code)[:\s]+(\d+)/i);
    const exitCode =
      typeof details.exitCode === "number"
        ? details.exitCode
        : exitMatch
          ? Number.parseInt(exitMatch[1]!, 10)
          : isError
            ? 1
            : 0;
    const countLabel =
      nonEmptyLines.length === 0
        ? "done"
        : `${nonEmptyLines.length} ${nonEmptyLines.length === 1 ? "line" : "lines"}`;
    const badge =
      exitCode && exitCode !== 0
        ? nonEmptyLines.length > 0
          ? `exit ${exitCode} · ${countLabel}`
          : `exit ${exitCode}`
        : truncated
          ? `${countLabel} (truncated)`
          : countLabel;
    const previewLines = isError || (exitCode != null && exitCode !== 0) ? nonEmptyLines.slice(-3) : [];
    return {
      badge,
      previewLines,
      expandedLines: rawLines.slice(0, 80),
      totalLines: rawLines.length,
      truncated,
      exitCode,
    };
  }

  if (toolName === "read") {
    if (images > 0 && rawLines.length === 0) {
      return {
        badge: `${images} ${images === 1 ? "image" : "images"}`,
        previewLines: [],
        expandedLines: [],
        totalLines: 0,
      };
    }
    const total = truncation?.totalLines ?? rawLines.length;
    const noun = rawLines.length === 1 ? "line" : "lines";
    const badge = isError
      ? nonEmptyLines[0] ?? "Read failed"
      : truncated
        ? `${rawLines.length}/${total} lines (truncated)`
        : `${rawLines.length} ${noun}`;
    return {
      badge,
      previewLines: isError ? nonEmptyLines.slice(0, 2) : [],
      expandedLines: rawLines.slice(0, 60),
      totalLines: rawLines.length,
      truncated,
    };
  }

  if (toolName === "write") {
    const badge = isError ? nonEmptyLines[0] ?? "Write failed" : "written";
    return {
      badge,
      previewLines: isError ? nonEmptyLines.slice(0, 2) : [],
      expandedLines: rawLines.slice(0, 40),
      totalLines: rawLines.length,
    };
  }

  if (toolName === "grep") {
    const matchCount = nonEmptyLines.length;
    const badge = isError
      ? nonEmptyLines[0] ?? "Search failed"
      : matchCount === 0
        ? "0 matches"
        : `${matchCount} ${matchCount === 1 ? "match" : "matches"}${truncated ? "+" : ""}`;
    return {
      badge,
      previewLines: isError ? nonEmptyLines.slice(0, 2) : nonEmptyLines.slice(0, 3),
      expandedLines: rawLines.slice(0, 60),
      totalLines: rawLines.length,
      truncated,
    };
  }

  if (toolName === "find" || toolName === "ls") {
    const count = nonEmptyLines.length;
    const noun = toolName === "find" ? (count === 1 ? "file" : "files") : count === 1 ? "entry" : "entries";
    const badge = isError
      ? nonEmptyLines[0] ?? "Failed"
      : count === 0
        ? `0 ${toolName === "find" ? "files" : "entries"}`
        : `${count} ${noun}${truncated ? "+" : ""}`;
    return {
      badge,
      previewLines: isError ? nonEmptyLines.slice(0, 2) : [],
      expandedLines: rawLines.slice(0, 60),
      totalLines: rawLines.length,
      truncated,
    };
  }

  return {
    badge: isError ? nonEmptyLines[0] ?? "Error" : `${rawLines.length} lines`,
    previewLines: isError ? nonEmptyLines.slice(0, 2) : [],
    expandedLines: rawLines.slice(0, 60),
    totalLines: rawLines.length,
    truncated,
  };
}
