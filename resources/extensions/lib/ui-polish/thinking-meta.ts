import { sanitizeMultilineText } from "../terminal-text.ts";

export interface ThinkboxShortcutConfig {
  togglePrimaryKey: "super+shift+t" | "ctrl+shift+t";
  toggleHint: string;
  toggleCommandLabel: string;
  scrollHint: string;
}

export function getThinkboxShortcutConfig(platform: NodeJS.Platform = process.platform): ThinkboxShortcutConfig {
  if (platform === "darwin") {
    return {
      togglePrimaryKey: "super+shift+t",
      toggleHint: "⌘⇧T",
      toggleCommandLabel: "⌘⇧T / ⌥T",
      scrollHint: "⌃⇧J/K",
    };
  }
  return {
    togglePrimaryKey: "ctrl+shift+t",
    toggleHint: "Alt+Shift+T",
    toggleCommandLabel: "Alt+Shift+T / Ctrl+Shift+T",
    scrollHint: "Alt+J/K",
  };
}

export type ThinkingBoxCommand = "on" | "off" | "toggle" | "full" | "clear";

export function parseThinkingCommandArgs(rawArgs: string): ThinkingBoxCommand | undefined {
  const value = rawArgs.trim().toLowerCase();
  if (!value || value === "toggle") return "toggle";
  if (value === "on" || value === "show" || value === "open") return "on";
  if (value === "off" || value === "hide" || value === "close") return "off";
  if (value === "full" || value === "view" || value === "expand") return "full";
  if (value === "clear") return "clear";
  return undefined;
}

export function extractThinkingFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const blocks: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as Record<string, unknown>;
    if (typed.type === "thinking" && typeof typed.thinking === "string") {
      const cleaned = sanitizeMultilineText(typed.thinking).trim();
      if (cleaned) blocks.push(cleaned);
    }
  }
  return blocks.join("\n\n");
}

export function extractLatestThinkingFromBranch(
  branch: ReadonlyArray<{ type: string; message?: { role?: string; content?: unknown } }>,
): string {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (!entry || entry.type !== "message") continue;
    if (entry.message?.role !== "assistant") continue;
    const text = extractThinkingFromContent(entry.message.content);
    if (text) return text;
  }
  return "";
}

export function formatThinkingTokens(text: string): string {
  const tokens = Math.ceil(text.length / 4);
  if (tokens <= 0) return "";
  if (tokens < 1000) return `~${tokens} tok`;
  return `~${(tokens / 1000).toFixed(1)}k tok`;
}

export interface ThinkingWindowSlice {
  lines: string[];
  startLine: number;
  endLine: number;
  totalLines: number;
  omittedAbove: number;
  omittedBelow: number;
  scrollFromBottom: number;
  maxScroll: number;
}

export function sliceThinkingWindow(
  wrappedLines: readonly string[],
  maxBodyLines: number,
  scrollFromBottom = 0,
): ThinkingWindowSlice {
  const totalLines = wrappedLines.length;
  const limit = Math.max(1, maxBodyLines);
  if (totalLines === 0) {
    return {
      lines: [],
      startLine: 0,
      endLine: 0,
      totalLines: 0,
      omittedAbove: 0,
      omittedBelow: 0,
      scrollFromBottom: 0,
      maxScroll: 0,
    };
  }
  if (totalLines <= limit) {
    return {
      lines: [...wrappedLines],
      startLine: 1,
      endLine: totalLines,
      totalLines,
      omittedAbove: 0,
      omittedBelow: 0,
      scrollFromBottom: 0,
      maxScroll: 0,
    };
  }
  const maxScroll = totalLines - limit;
  const clampedScroll = Math.max(0, Math.min(Math.trunc(scrollFromBottom), maxScroll));
  const startIdx = totalLines - limit - clampedScroll;
  const endIdx = startIdx + limit;
  return {
    lines: wrappedLines.slice(startIdx, endIdx),
    startLine: startIdx + 1,
    endLine: endIdx,
    totalLines,
    omittedAbove: startIdx,
    omittedBelow: clampedScroll,
    scrollFromBottom: clampedScroll,
    maxScroll,
  };
}

export type ThinkingBoxShortcutAction = "toggle" | "scrollUp" | "scrollDown";

export type ThinkingBoxFallbackKeyId =
  | "alt+t"
  | "alt+k"
  | "alt+j"
  | "alt+shift+t"
  | "alt+shift+k"
  | "alt+shift+j";

export interface ThinkingBoxFallbackOptions {
  platform: string;
  matchesKey: (terminalInput: string, keyId: ThinkingBoxFallbackKeyId) => boolean;
}

const ESC_FALLBACKS: ReadonlyArray<readonly [string, ThinkingBoxFallbackKeyId, ThinkingBoxShortcutAction]> = [
  // tmux Ext 2 converts ESC + uppercase into CSI-u with Alt but no Shift bit.
  ["\x1b[84;3u", "alt+shift+t", "toggle"],
  ["\x1b[75;3u", "alt+shift+k", "scrollUp"],
  ["\x1b[74;3u", "alt+shift+j", "scrollDown"],
  ["\x1bT", "alt+shift+t", "toggle"],
  ["\x1bt", "alt+t", "toggle"],
  ["\x1bK", "alt+shift+k", "scrollUp"],
  ["\x1bk", "alt+k", "scrollUp"],
  ["\x1bJ", "alt+shift+j", "scrollDown"],
  ["\x1bj", "alt+j", "scrollDown"],
];

// Fallback for macOS Option dead-key glyphs and legacy ESC-prefixed Alt(+Shift)+T/K/J
// when Pi's matchesKey does not recognize them (e.g. Kitty protocol on Windows Terminal/WSL2).
export function matchThinkingBoxFallbackInput(
  terminalInput: string,
  options: ThinkingBoxFallbackOptions,
): ThinkingBoxShortcutAction | undefined {
  if (options.platform === "darwin") {
    if (terminalInput === "†") return "toggle";
    if (terminalInput === "˚") return "scrollUp";
    if (terminalInput === "∆") return "scrollDown";
  }
  for (const [sequence, keyId, action] of ESC_FALLBACKS) {
    if (terminalInput === sequence && !options.matchesKey(terminalInput, keyId)) {
      return action;
    }
  }
  return undefined;
}
