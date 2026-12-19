import { existsSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { sanitizeInlineText } from "../terminal-text.ts";

export interface HeaderSessionInfo {
  turns: number;
  resumed: boolean;
  forked: boolean;
  sessionName?: string;
  lastPrompt?: string;
}

export interface WorkspaceContextSnapshot {
  instructionFiles: string[];
  hasProjectConfig: boolean;
}

export interface GitHeaderSnapshot {
  branch?: string | null;
  dirty?: boolean;
  changedCount?: number;
  ahead?: number;
  behind?: number;
}

export type HeaderBadgeTone = "text" | "muted" | "warning" | "success";

export interface HeaderBadge {
  text: string;
  tone: HeaderBadgeTone;
}

export interface HeaderSnapshot {
  version: string;
  projectName: string;
  branch?: string | null;
  dirty?: boolean;
  changedCount?: number;
  ahead?: number;
  behind?: number;
  hasModel?: boolean;
  zen: boolean;
  commands: readonly string[];
  shortcutHint?: string;
  session?: HeaderSessionInfo;
  instructionFiles?: readonly string[];
  hasProjectConfig?: boolean;
  projectTrusted?: boolean;
  skillCount?: number;
  promptCount?: number;
  dynamicTools?: readonly string[];
  mcpCount?: number;
}

export function projectDisplayName(cwd: string): string {
  const name = basename(cwd.replace(/[\\/]+$/, ""));
  return name || cwd;
}

function extractUserMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as Record<string, unknown>;
    if (typed.type === "text" && typeof typed.text === "string") {
      parts.push(typed.text);
    }
  }
  return parts.join(" ");
}

function cleanUserPromptPreview(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const skillMatch = trimmed.match(/^<skill\s+name="([^"]+)"[^>]*>[\s\S]*?<\/skill>\s*([\s\S]*)$/);
  const normalized = skillMatch
    ? skillMatch[2]?.trim()
      ? `/skill:${skillMatch[1]} ${skillMatch[2].trim()}`
      : `/skill:${skillMatch[1]}`
    : trimmed;
  const inline = sanitizeInlineText(normalized);
  if (inline.length <= 96) return inline;
  return `${inline.slice(0, 95).trimEnd()}…`;
}

export function extractHeaderSessionInfo(
  branch: ReadonlyArray<{ type: string; message?: { role?: string; content?: unknown } }>,
  options: { parentSession?: string; sessionName?: string; reason?: string } = {},
): HeaderSessionInfo {
  let userTurns = 0;
  let assistantTurns = 0;
  let lastPrompt = "";

  for (const entry of branch) {
    if (!entry || entry.type !== "message") continue;
    if (entry.message?.role === "user") {
      userTurns += 1;
    } else if (entry.message?.role === "assistant") {
      assistantTurns += 1;
    }
  }

  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (!entry || entry.type !== "message" || entry.message?.role !== "user") continue;
    const preview = cleanUserPromptPreview(extractUserMessageText(entry.message.content));
    if (preview) {
      lastPrompt = preview;
      break;
    }
  }

  const turns = Math.max(userTurns, assistantTurns);
  const forked = Boolean(options.parentSession) || options.reason === "fork";
  const resumed = turns > 0 || options.reason === "resume";
  const sessionName = options.sessionName ? sanitizeInlineText(options.sessionName) : "";

  return {
    turns,
    resumed,
    forked,
    sessionName: sessionName || undefined,
    lastPrompt: lastPrompt || undefined,
  };
}

function safeExists(targetPath: string): boolean {
  try {
    return existsSync(targetPath);
  } catch {
    return false;
  }
}

export function detectWorkspaceContext(cwd: string): WorkspaceContextSnapshot {
  const instructionFiles: string[] = [];
  const seen = new Set<string>();
  const addFile = (label: string) => {
    if (!seen.has(label)) {
      seen.add(label);
      instructionFiles.push(label);
    }
  };

  if (safeExists(join(cwd, ".pi", "AGENTS.md"))) {
    addFile(".pi/AGENTS.md");
  }

  let dir = cwd;
  for (let depth = 0; depth < 4; depth++) {
    for (const candidate of ["AGENTS.md", "CLAUDE.md"]) {
      const full = join(dir, candidate);
      if (safeExists(full)) {
        const rel = relative(cwd, full).replaceAll("\\", "/") || candidate;
        addFile(rel);
      }
    }
    if (safeExists(join(dir, ".git"))) break;
    const parent = dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }

  const hasProjectConfig =
    safeExists(join(cwd, ".pi", "settings.json")) ||
    safeExists(join(cwd, ".pi", "extensions")) ||
    safeExists(join(cwd, ".pi", "skills")) ||
    safeExists(join(cwd, ".pi", "agents")) ||
    safeExists(join(cwd, ".mcp.json"));

  return { instructionFiles, hasProjectConfig };
}

export function formatGitHeaderBadge(git: GitHeaderSnapshot): {
  text: string;
  tone: "success" | "warning" | "muted";
} {
  const branch = git.branch ? sanitizeInlineText(git.branch) : "";
  if (!branch) return { text: "", tone: "muted" };

  const ahead = git.ahead && git.ahead > 0 ? Math.trunc(git.ahead) : 0;
  const behind = git.behind && git.behind > 0 ? Math.trunc(git.behind) : 0;
  const changed =
    git.changedCount != null && git.changedCount >= 0
      ? Math.trunc(git.changedCount)
      : git.dirty
        ? 1
        : 0;

  const parts = [branch];
  if (ahead > 0) parts.push(`↑${ahead}`);
  if (behind > 0) parts.push(`↓${behind}`);
  if (changed > 0) {
    parts.push(git.changedCount != null ? `${changed} changed` : "*");
  } else if (ahead === 0 && behind === 0) {
    parts.push("clean");
  }

  return {
    text: parts.join(" · "),
    tone: changed > 0 || behind > 0 ? "warning" : "success",
  };
}

export function parseGitChangedCount(porcelain: string): number {
  if (!porcelain) return 0;
  return porcelain.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

export function parseGitAheadBehind(output: string): { ahead: number; behind: number } {
  const match = output.trim().match(/^(\d+)\s+(\d+)$/);
  if (!match) return { ahead: 0, behind: 0 };
  // git rev-list --left-right --count @{u}...HEAD emits: <behind>\t<ahead>
  return {
    behind: Number.parseInt(match[1]!, 10),
    ahead: Number.parseInt(match[2]!, 10),
  };
}

function clipInline(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatHeaderMetadata(snapshot: HeaderSnapshot): {
  titleLeft: string;
  sessionTitle: string;
  titleRight: string;
  titleRightTone: "success" | "warning" | "muted";
  zenSessionSuffix: string;
  setupWarning: string;
  contextBadges: HeaderBadge[];
  lastPromptSegment: string;
  commandsSegment: string;
  shortcutHint: string;
} {
  const session = snapshot.session;
  const turnLabel = session && session.turns > 0 ? `${session.turns} ${session.turns === 1 ? "turn" : "turns"}` : "";

  let sessionTitle = "new session";
  if (session?.sessionName) {
    const quoted = `"${clipInline(session.sessionName, 26)}"`;
    sessionTitle = turnLabel ? `${quoted} · ${turnLabel}` : quoted;
  } else if (session?.forked) {
    sessionTitle = turnLabel ? `forked · ${turnLabel}` : "forked";
  } else if (session?.resumed) {
    sessionTitle = turnLabel ? `resumed · ${turnLabel}` : "resumed";
  }

  const titleLeft = snapshot.zen
    ? `pi · ${snapshot.projectName}`
    : `pi v${snapshot.version} · ${sessionTitle}`;

  const gitBadge = formatGitHeaderBadge({
    branch: snapshot.branch,
    dirty: snapshot.dirty,
    changedCount: snapshot.changedCount,
    ahead: snapshot.ahead,
    behind: snapshot.behind,
  });

  const titleRight = snapshot.zen
    ? gitBadge.text
      ? `${gitBadge.text} · zen`
      : "zen"
    : gitBadge.text;

  const zenSessionSuffix = session?.sessionName
    ? `"${clipInline(session.sessionName, 20)}"`
    : session?.forked
      ? "forked"
      : session?.resumed && session.turns > 0
        ? `resumed (${session.turns}t)`
        : "";

  const setupWarning =
    snapshot.hasModel === false ? "No model configured — run /login or /model" : "";

  const contextBadges: HeaderBadge[] = [];
  if (snapshot.instructionFiles && snapshot.instructionFiles.length > 0) {
    contextBadges.push({
      text: snapshot.instructionFiles.join(", "),
      tone: "text",
    });
  }
  if (snapshot.projectTrusted === false) {
    contextBadges.push({ text: "untrusted", tone: "warning" });
  } else if (snapshot.hasProjectConfig) {
    contextBadges.push({ text: ".pi trusted", tone: "success" });
  }
  if ((snapshot.skillCount ?? 0) > 0) {
    const count = snapshot.skillCount!;
    contextBadges.push({
      text: `${count} ${count === 1 ? "skill" : "skills"}`,
      tone: "muted",
    });
  }
  if ((snapshot.promptCount ?? 0) > 0) {
    const count = snapshot.promptCount!;
    contextBadges.push({
      text: `${count} ${count === 1 ? "prompt" : "prompts"}`,
      tone: "muted",
    });
  }
  if (snapshot.dynamicTools && snapshot.dynamicTools.length > 0) {
    contextBadges.push({
      text: `dynamic: ${snapshot.dynamicTools.join("+")}`,
      tone: "muted",
    });
  }
  if ((snapshot.mcpCount ?? 0) > 0) {
    contextBadges.push({
      text: `${snapshot.mcpCount} MCP`,
      tone: "muted",
    });
  }
  if (contextBadges.length === 0) {
    contextBadges.push({ text: "no project instructions", tone: "muted" });
  }

  const lastPromptSegment =
    session?.resumed && session.lastPrompt ? `"${session.lastPrompt}"` : "";

  const commandsSegment = snapshot.commands.join("  ");
  const shortcutHint = snapshot.shortcutHint ? sanitizeInlineText(snapshot.shortcutHint) : "";

  return {
    titleLeft,
    sessionTitle,
    titleRight,
    titleRightTone: gitBadge.tone,
    zenSessionSuffix,
    setupWarning,
    contextBadges,
    lastPromptSegment,
    commandsSegment,
    shortcutHint,
  };
}

export interface ZenFooterSnapshot {
  model?: string;
  thinking?: string;
  percent?: number | null;
  branch?: string | null;
  dirty?: boolean;
  running?: boolean;
}

export function formatZenFooterParts(snapshot: ZenFooterSnapshot): { left: string; right: string } {
  const leftParts: string[] = ["zen"];
  if (snapshot.model) {
    const think = snapshot.thinking && snapshot.thinking !== "off" ? ` (${snapshot.thinking})` : "";
    leftParts.push(`${snapshot.model}${think}`);
  }
  if (snapshot.running) {
    leftParts.push("working…");
  }

  const rightParts: string[] = [];
  if (snapshot.percent != null && Number.isFinite(snapshot.percent)) {
    rightParts.push(`${Math.round(snapshot.percent)}% ctx`);
  }
  if (snapshot.branch) {
    rightParts.push(`${snapshot.branch}${snapshot.dirty ? "*" : ""}`);
  }

  return { left: leftParts.join(" · "), right: rightParts.join(" · ") };
}
