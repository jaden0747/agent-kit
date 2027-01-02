import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./atomic-json.ts";
import { sanitizeInlineText, sanitizeMultilineText } from "./terminal-text.ts";

export { sanitizeInlineText as sanitizeInline, sanitizeMultilineText as sanitizeMultiline };
export {
  SLEEK_TOOLS,
  describeToolHeader,
  formatDuration,
  parseDiffStats,
  shortenToolPath,
  shouldUseSleekToolRenderer,
  summarizeToolResult,
  toolVerbColor,
  type DiffStats,
  type ToolHeaderInfo,
  type ToolResultSummary,
} from "./ui-polish/tool-summary.ts";
export { transformAssistantMarkdown } from "./ui-polish/markdown.ts";
export {
  detectWorkspaceContext,
  extractHeaderSessionInfo,
  formatGitHeaderBadge,
  formatHeaderMetadata,
  formatZenFooterParts,
  parseGitAheadBehind,
  parseGitChangedCount,
  projectDisplayName,
  type GitHeaderSnapshot,
  type HeaderBadge,
  type HeaderBadgeTone,
  type HeaderSessionInfo,
  type HeaderSnapshot,
  type WorkspaceContextSnapshot,
  type ZenFooterSnapshot,
} from "./ui-polish/header-meta.ts";
export {
  extractLatestThinkingFromBranch,
  extractThinkingFromContent,
  formatThinkingTokens,
  getThinkboxShortcutConfig,
  matchThinkingBoxFallbackInput,
  parseThinkingCommandArgs,
  sliceThinkingWindow,
  type ThinkboxShortcutConfig,
  type ThinkingBoxCommand,
  type ThinkingBoxFallbackKeyId,
  type ThinkingBoxFallbackOptions,
  type ThinkingBoxShortcutAction,
  type ThinkingWindowSlice,
} from "./ui-polish/thinking-meta.ts";

export interface UiPolishPrefs {
  zen: boolean;
  header: boolean;
  thinkingBox: boolean;
  taskBox: boolean;
}

export const DEFAULT_UI_POLISH_PREFS: UiPolishPrefs = {
  zen: false,
  header: true,
  thinkingBox: true,
  taskBox: true,
};

export function defaultPrefsPath(agentDir: string): string {
  return join(agentDir, "ui-polish.json");
}

export function loadUiPolishPrefs(filePath: string): UiPolishPrefs {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<UiPolishPrefs>;
    return {
      zen: typeof parsed.zen === "boolean" ? parsed.zen : DEFAULT_UI_POLISH_PREFS.zen,
      header: typeof parsed.header === "boolean" ? parsed.header : DEFAULT_UI_POLISH_PREFS.header,
      taskBox: typeof parsed.taskBox === "boolean" ? parsed.taskBox : DEFAULT_UI_POLISH_PREFS.taskBox,
      thinkingBox:
        typeof parsed.thinkingBox === "boolean"
          ? parsed.thinkingBox
          : DEFAULT_UI_POLISH_PREFS.thinkingBox,
    };
  } catch {
    return { ...DEFAULT_UI_POLISH_PREFS };
  }
}

export function saveUiPolishPrefs(filePath: string, prefs: UiPolishPrefs): void {
  writeJsonAtomic(
    filePath,
    { version: 1, zen: prefs.zen, header: prefs.header, thinkingBox: prefs.thinkingBox, taskBox: prefs.taskBox },
    { mode: 0o600, dirMode: 0o700 },
  );
}

export function parseToggleMode(rawArgs: string): "on" | "off" | "toggle" | undefined {
  const value = rawArgs.trim().toLowerCase();
  if (!value || value === "toggle") return "toggle";
  if (value === "on" || value === "true" || value === "1") return "on";
  if (value === "off" || value === "false" || value === "0") return "off";
  return undefined;
}
