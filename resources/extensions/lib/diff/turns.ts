import type { DiffHunk } from "./ask.ts";
import { classifyFile, type DiffFileCategory } from "./classify.ts";
import { normalizeRepoRelativePath, parseUnifiedDiff } from "./git.ts";
import { sanitizeInlineText, sanitizeMultilineText } from "../terminal-text.ts";

export interface TurnFileEdit {
  path: string;
  status: "M" | "A";
  added: number;
  removed: number;
  category: DiffFileCategory;
  hunks: DiffHunk[];
  summaryNote?: string;
}

export interface TurnDiffEntry {
  turnNumber: number;
  promptPreview: string;
  files: TurnFileEdit[];
  totalAdded: number;
  totalRemoved: number;
}

export const MAX_TURN_ENTRIES = 63;

interface SessionMessageLike {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
}

interface SessionEntryLike {
  type?: string;
  message?: SessionMessageLike;
}

interface ToolCallLike {
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

const APPLY_PATCH_PATH_RE = /^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)$/gm;

/**
 * Extract all touched file paths from an `apply_patch` input payload
 * (Update/Add/Delete File and Move to headers).
 */
export function extractApplyPatchPaths(patchText: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const match of patchText.matchAll(APPLY_PATCH_PATH_RE)) {
    const filePath = match[1].trim();
    if (filePath && !seen.has(filePath)) {
      seen.add(filePath);
      paths.push(filePath);
    }
  }
  return paths;
}

function extractUserPromptText(content: unknown): string {
  if (typeof content === "string") return sanitizeInlineText(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) parts.push(text);
    }
  }
  return sanitizeInlineText(parts.join(" "));
}

function countHunkChanges(hunks: readonly DiffHunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) added += 1;
      else if (line.startsWith("-")) removed += 1;
    }
  }
  return { added, removed };
}

function looksLikeUnifiedDiff(raw: string): boolean {
  return /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(raw);
}

/**
 * Parse Pi's numbered edit-tool `details.diff` string (`+12 foo`, `-12 bar`, ` 12 ctx`, `    ...`)
 * into unified DiffHunk objects. Requires an explicit line number on every diff row so
 * unified diff lines without line numbers are never misparsed.
 */
export function parsePiEditDiff(rawDiff: string): { hunks: DiffHunk[]; added: number; removed: number } {
  const cleaned = sanitizeMultilineText(rawDiff);
  if (!cleaned.trim()) return { hunks: [], added: 0, removed: 0 };

  if (looksLikeUnifiedDiff(cleaned)) {
    const parsed = parseUnifiedDiff(cleaned);
    const counts = countHunkChanges(parsed.hunks);
    return { hunks: parsed.hunks, ...counts };
  }

  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let added = 0;
  let removed = 0;
  let lineDelta = 0;

  const flush = () => {
    if (current && current.lines.length > 0) {
      hunks.push(current);
    }
    current = undefined;
  };

  for (const rawLine of cleaned.split("\n")) {
    // Separator line emitted by Pi's edit diff ("     ...")
    if (/^\s+\.\.\.\s*$/.test(rawLine)) {
      flush();
      continue;
    }

    const match = rawLine.match(/^([+-\s])\s*(\d+)\s?(.*)$/);
    if (!match) continue;
    const prefix = match[1];
    const lineNum = Number.parseInt(match[2], 10);
    const body = match[3] ?? "";

    if (!current) {
      const oldStart = prefix === "+" ? Math.max(1, lineNum - lineDelta) : lineNum;
      const newStart = prefix === "+" ? lineNum : Math.max(1, lineNum + lineDelta);
      current = {
        header: `@@ -${oldStart} +${newStart} @@`,
        oldStart,
        oldCount: 0,
        newStart,
        newCount: 0,
        lines: [],
      };
    }

    if (prefix === "+") {
      current.lines.push(`+${body}`);
      current.newCount += 1;
      added += 1;
      lineDelta += 1;
    } else if (prefix === "-") {
      current.lines.push(`-${body}`);
      current.oldCount += 1;
      removed += 1;
      lineDelta -= 1;
    } else {
      current.lines.push(` ${body}`);
      current.oldCount += 1;
      current.newCount += 1;
    }
  }

  flush();
  for (const hunk of hunks) {
    hunk.header = `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`;
  }

  return { hunks, added, removed };
}

function buildWriteHunks(content: string): { hunks: DiffHunk[]; added: number } {
  const cleaned = sanitizeMultilineText(content);
  const withoutTrailingNewline = cleaned.endsWith("\n") ? cleaned.slice(0, -1) : cleaned;
  const rawLines = withoutTrailingNewline.length === 0 ? [] : withoutTrailingNewline.split("\n");
  const capped = rawLines.slice(0, 400);
  const hunk: DiffHunk = {
    header: `@@ -0,0 +1,${rawLines.length} @@`,
    oldStart: 0,
    oldCount: 0,
    newStart: 1,
    newCount: rawLines.length,
    lines: capped.map((line) => `+${line}`),
  };
  return { hunks: capped.length > 0 ? [hunk] : [], added: rawLines.length };
}

function buildSimpleEditHunks(oldText: string, newText: string): { hunks: DiffHunk[]; added: number; removed: number } {
  const cleanOld = sanitizeMultilineText(oldText);
  const cleanNew = sanitizeMultilineText(newText);
  const oldLines = (cleanOld.endsWith("\n") ? cleanOld.slice(0, -1) : cleanOld).split("\n");
  const newLines = (cleanNew.endsWith("\n") ? cleanNew.slice(0, -1) : cleanNew).split("\n");
  const lines = [
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ];
  return {
    hunks: [
      {
        header: `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
        oldStart: 1,
        oldCount: oldLines.length,
        newStart: 1,
        newCount: newLines.length,
        lines,
      },
    ],
    added: newLines.length,
    removed: oldLines.length,
  };
}

function parsePatchForFile(
  details: Record<string, unknown> | undefined,
): { hunks: DiffHunk[]; added: number; removed: number } | undefined {
  if (!details) return undefined;
  if (typeof details.patch === "string" && details.patch.trim()) {
    const parsed = parseUnifiedDiff(details.patch);
    if (parsed.hunks.length > 0) {
      return { hunks: parsed.hunks, ...countHunkChanges(parsed.hunks) };
    }
  }
  if (typeof details.diff === "string" && details.diff.trim()) {
    const parsed = parsePiEditDiff(details.diff);
    if (parsed.hunks.length > 0) return parsed;
  }
  return undefined;
}

function splitMultiFileUnifiedDiff(rawDiff: string): Array<{ path: string; hunks: DiffHunk[]; added: number; removed: number }> {
  const cleaned = sanitizeMultilineText(rawDiff);
  if (!/^diff --git /m.test(cleaned)) return [];

  const sections = cleaned.split(/(?=^diff --git )/m).filter((s) => s.trim().length > 0);
  const results: Array<{ path: string; hunks: DiffHunk[]; added: number; removed: number }> = [];
  for (const section of sections) {
    const headerMatch = section.match(/^diff --git a\/.+ b\/(.+)$/m) ?? section.match(/^\+\+\+ b\/(.+)$/m);
    const filePath = headerMatch?.[1]?.trim();
    if (!filePath) continue;
    const parsed = parseUnifiedDiff(section);
    const counts = countHunkChanges(parsed.hunks);
    results.push({ path: filePath, hunks: parsed.hunks, ...counts });
  }
  return results;
}

function extractToolCalls(content: unknown): ToolCallLike[] {
  if (!Array.isArray(content)) return [];
  const calls: ToolCallLike[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type === "toolCall" && typeof item.name === "string") {
      calls.push({
        id: typeof item.id === "string" ? item.id : undefined,
        name: item.name,
        arguments:
          item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)
            ? (item.arguments as Record<string, unknown>)
            : undefined,
      });
    }
  }
  return calls;
}

/**
 * Extract per-turn edit summaries from Pi session entries, newest turn first.
 */
export function extractTurnDiffs(
  entries: readonly unknown[],
  repoRoot?: string,
  maxTurns = MAX_TURN_ENTRIES,
  baseCwd?: string,
): TurnDiffEntry[] {
  const turns: TurnDiffEntry[] = [];
  let turnNumber = 0;
  let activePrompt = "";
  let pendingCalls = new Map<string, ToolCallLike>();
  let activeFiles = new Map<string, TurnFileEdit>();

  const flushTurn = () => {
    if (activeFiles.size === 0) return;
    const files = [...activeFiles.values()];
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const file of files) {
      totalAdded += file.added;
      totalRemoved += file.removed;
    }
    turns.push({
      turnNumber,
      promptPreview: activePrompt || `Turn ${turnNumber}`,
      files,
      totalAdded,
      totalRemoved,
    });
  };

  const recordFileEdit = (
    rawPath: string,
    status: "M" | "A",
    hunks: DiffHunk[],
    added: number,
    removed: number,
    summaryNote?: string,
  ) => {
    const normalized = normalizeRepoRelativePath(rawPath, repoRoot, baseCwd);
    const path = normalized ?? (repoRoot ? undefined : rawPath.trim().replace(/\\/g, "/"));
    if (!path) return;
    const existing = activeFiles.get(path);
    if (existing) {
      existing.hunks.push(...hunks);
      existing.added += added;
      existing.removed += removed;
      if (summaryNote) existing.summaryNote = summaryNote;
      return;
    }
    activeFiles.set(path, {
      path,
      status,
      added,
      removed,
      category: classifyFile(path),
      hunks: [...hunks],
      summaryNote,
    });
  };

  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entry = rawEntry as SessionEntryLike;
    if (entry.type !== "message" || !entry.message) continue;
    const msg = entry.message;

    if (msg.role === "user") {
      flushTurn();
      turnNumber += 1;
      activePrompt = extractUserPromptText(msg.content);
      pendingCalls = new Map();
      activeFiles = new Map();
      continue;
    }

    if (msg.role === "assistant") {
      for (const call of extractToolCalls(msg.content)) {
        if (call.id) pendingCalls.set(call.id, call);
      }
      continue;
    }

    if (msg.role === "toolResult") {
      if (msg.isError) continue;
      const call = msg.toolCallId ? pendingCalls.get(msg.toolCallId) : undefined;
      const toolName = (msg.toolName ?? call?.name ?? "").toLowerCase();
      if (toolName !== "edit" && toolName !== "write" && toolName !== "apply_patch") continue;

      const args = call?.arguments ?? {};
      const details =
        msg.details && typeof msg.details === "object" && !Array.isArray(msg.details)
          ? (msg.details as Record<string, unknown>)
          : undefined;
      const rawPath =
        typeof args.path === "string"
          ? args.path
          : typeof args.file_path === "string"
            ? args.file_path
            : typeof details?.path === "string"
              ? details.path
              : undefined;

      if (toolName === "edit" && rawPath) {
        const parsed = parsePatchForFile(details);
        if (parsed) {
          recordFileEdit(rawPath, "M", parsed.hunks, parsed.added, parsed.removed);
        } else if (Array.isArray(args.edits)) {
          for (const item of args.edits) {
            if (!item || typeof item !== "object") continue;
            const e = item as Record<string, unknown>;
            if (typeof e.oldText === "string" && typeof e.newText === "string") {
              const built = buildSimpleEditHunks(e.oldText, e.newText);
              recordFileEdit(rawPath, "M", built.hunks, built.added, built.removed);
            }
          }
        } else if (typeof args.oldText === "string" && typeof args.newText === "string") {
          const built = buildSimpleEditHunks(args.oldText, args.newText);
          recordFileEdit(rawPath, "M", built.hunks, built.added, built.removed);
        }
      } else if (toolName === "write" && rawPath) {
        const content = typeof args.content === "string" ? args.content : "";
        const built = buildWriteHunks(content);
        recordFileEdit(rawPath, "A", built.hunks, built.added, 0);
      } else if (toolName === "apply_patch") {
        const patchPayload =
          typeof args.patch === "string"
            ? args.patch
            : typeof args.input === "string"
              ? args.input
              : undefined;
        const rawDiffText =
          typeof details?.patch === "string" && details.patch.trim()
            ? details.patch
            : typeof details?.diff === "string" && details.diff.trim()
              ? details.diff
              : undefined;
        const multiFile = rawDiffText ? splitMultiFileUnifiedDiff(rawDiffText) : [];
        if (multiFile.length > 0) {
          for (const item of multiFile) {
            recordFileEdit(item.path, "M", item.hunks, item.added, item.removed);
          }
        } else {
          const parsed = rawDiffText ? parsePatchForFile(details) : undefined;
          const patchPaths = patchPayload ? extractApplyPatchPaths(patchPayload) : [];
          if (parsed) {
            const patchPath = rawPath ?? patchPaths[0] ?? "(apply_patch)";
            recordFileEdit(patchPath, "M", parsed.hunks, parsed.added, parsed.removed);
          } else if (patchPaths.length > 0) {
            for (const p of patchPaths) {
              recordFileEdit(p, "M", [], 0, 0, "patched via apply_patch");
            }
          }
        }
      }
    }
  }

  flushTurn();
  return turns.reverse().slice(0, maxTurns);
}
