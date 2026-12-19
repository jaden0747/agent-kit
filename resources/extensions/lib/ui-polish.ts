import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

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

export interface UiPolishPrefs {
  zen: boolean;
  header: boolean;
  thinkingBox: boolean;
}

export const DEFAULT_UI_POLISH_PREFS: UiPolishPrefs = {
  zen: false,
  header: true,
  thinkingBox: true,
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
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const payload =
    JSON.stringify(
      { version: 1, zen: prefs.zen, header: prefs.header, thinkingBox: prefs.thinkingBox },
      null,
      2,
    ) + "\n";
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

export function parseToggleMode(rawArgs: string): "on" | "off" | "toggle" | undefined {
  const value = rawArgs.trim().toLowerCase();
  if (!value || value === "toggle") return "toggle";
  if (value === "on" || value === "true" || value === "1") return "on";
  if (value === "off" || value === "false" || value === "0") return "off";
  return undefined;
}

export function sanitizeInline(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeMultiline(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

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
  const cleaned = sanitizeInline(rawPath);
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
      const command = typeof rec.command === "string" ? sanitizeInline(rec.command) : "";
      const timeout = typeof rec.timeout === "number" ? `timeout ${rec.timeout}s` : "";
      return {
        verb: toolName === "powershell" ? "Pwsh" : "Bash",
        target: command || "(command)",
        meta: timeout,
      };
    }
    case "grep": {
      const pattern = typeof rec.pattern === "string" ? sanitizeInline(rec.pattern) : "";
      const where = pathArg ? shortenToolPath(pathArg, cwd) : "";
      const target = pattern ? `"${pattern}"${where ? ` in ${where}` : ""}` : where || "workspace";
      return { verb: "Grep", target, meta: typeof rec.glob === "string" ? rec.glob : "" };
    }
    case "find": {
      const pattern = typeof rec.pattern === "string" ? sanitizeInline(rec.pattern) : "*";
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
  const clean = sanitizeMultiline(diff);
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
      parts.push(sanitizeMultiline(block.text));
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
  const nonEmptyLines = rawLines.filter((l) => l.trim().length > 0);

  if (toolName === "edit") {
    const diff = typeof details.diff === "string" ? details.diff : "";
    if (!isError && diff) {
      const stats = parseDiffStats(diff);
      const changedPreview = stats.lines.filter(
        (l) => (l.startsWith("+") && !l.startsWith("+++")) || (l.startsWith("-") && !l.startsWith("---")),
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
    const previewLines = isError || (exitCode != null && exitCode !== 0)
      ? nonEmptyLines.slice(-3)
      : [];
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

// --- Richer Assistant Markdown Transformer ---

const ALERT_BADGES: Record<string, string> = {
  NOTE: "**ℹ NOTE**",
  TIP: "**✦ TIP**",
  IMPORTANT: "**◆ IMPORTANT**",
  WARNING: "**▲ WARNING**",
  CAUTION: "**✖ CAUTION**",
};

const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const ALERT_RE = /^([ \t]*>[ \t]*)\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(.*)$/i;
const TASK_UNCHECKED_RE = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)\[ \]([ \t]+)/;
const TASK_CHECKED_RE = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)\[[xX]\]([ \t]+)/;

export function transformAssistantMarkdown(markdown: string): string {
  if (!markdown) return markdown;

  const lines = markdown.split("\n");
  let activeFenceChar: string | null = null;
  let activeFenceLen = 0;
  let changed = false;

  const out = lines.map((line) => {
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0]!;
      if (!activeFenceChar) {
        activeFenceChar = ch;
        activeFenceLen = marker.length;
      } else if (ch === activeFenceChar && marker.length >= activeFenceLen && line.trim().length === marker.length) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      return line;
    }

    if (activeFenceChar) {
      return line;
    }

    const alertMatch = line.match(ALERT_RE);
    if (alertMatch) {
      const prefix = alertMatch[1]!;
      const kind = alertMatch[2]!.toUpperCase();
      const rest = alertMatch[3]!.trim();
      const badge = ALERT_BADGES[kind] ?? `**${kind}**`;
      changed = true;
      return rest ? `${prefix}${badge} — ${rest}` : `${prefix}${badge}`;
    }

    const uncheckedMatch = line.match(TASK_UNCHECKED_RE);
    if (uncheckedMatch) {
      changed = true;
      return `${uncheckedMatch[1]}☐${uncheckedMatch[2]}${line.slice(uncheckedMatch[0].length)}`;
    }

    const checkedMatch = line.match(TASK_CHECKED_RE);
    if (checkedMatch) {
      changed = true;
      return `${checkedMatch[1]}☑${checkedMatch[2]}${line.slice(checkedMatch[0].length)}`;
    }

    return line;
  });

  return changed ? out.join("\n") : markdown;
}

// --- Session Header Formatting ---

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
  const inline = sanitizeInline(normalized);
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

  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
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
  const sessionName = options.sessionName ? sanitizeInline(options.sessionName) : "";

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
  const branch = git.branch ? sanitizeInline(git.branch) : "";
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
  const shortcutHint = snapshot.shortcutHint ? sanitizeInline(snapshot.shortcutHint) : "";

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

// --- Thinking Box Helpers ---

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
      const cleaned = sanitizeMultiline(typed.thinking).trim();
      if (cleaned) blocks.push(cleaned);
    }
  }
  return blocks.join("\n\n");
}

export function extractLatestThinkingFromBranch(
  branch: ReadonlyArray<{ type: string; message?: { role?: string; content?: unknown } }>,
): string {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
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

export function sliceThinkingTail(
  wrappedLines: readonly string[],
  maxBodyLines: number,
): { lines: string[]; omittedAbove: number } {
  const limit = Math.max(1, maxBodyLines);
  if (wrappedLines.length <= limit) {
    return { lines: [...wrappedLines], omittedAbove: 0 };
  }
  const keep = limit > 1 ? limit - 1 : 1;
  const omittedAbove = wrappedLines.length - keep;
  return {
    lines: wrappedLines.slice(wrappedLines.length - keep),
    omittedAbove,
  };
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

const SYNC_BEGIN = "\x1b[?2026h";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

/**
 * In fullscreen mode (especially inside tmux with showHardwareCursor enabled),
 * Pi's alt-screen renderer moves the hardware cursor across updated rows without
 * hiding it first. Injecting DECTCEM hide right after BSU (when the frame itself
 * explicitly restores cursor visibility at the end) keeps the cursor locked in
 * the prompt editor instead of visibly jumping into animated widgets above it.
 */
export function stabilizeHardwareCursorFrame(chunk: string): string {
  if (!chunk.startsWith(SYNC_BEGIN)) return chunk;
  if (chunk.startsWith(`${SYNC_BEGIN}${HIDE_CURSOR}`)) return chunk;
  if (!chunk.includes(SHOW_CURSOR) && !chunk.includes(HIDE_CURSOR)) return chunk;
  return `${SYNC_BEGIN}${HIDE_CURSOR}${chunk.slice(SYNC_BEGIN.length)}`;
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
  matchesKey: (data: string, keyId: ThinkingBoxFallbackKeyId) => boolean;
}

/**
 * Resolve raw terminal input for Thinking Box shortcuts that Pi's `matchesKey`
 * does not match:
 * - macOS Option+T/K/J without Option-as-Meta (`†` / `˚` / `∆`).
 * - Legacy ESC-prefixed Alt+Shift+T/K/J (`\x1bT` / `\x1bK` / `\x1bJ`), which
 *   `pi-tui` does not map in legacy mode.
 * - Legacy ESC-prefixed Alt+T/K/J (`\x1bt` / `\x1bk` / `\x1bj`) when `pi-tui`
 *   negotiates the Kitty keyboard protocol (e.g. Windows Terminal 1.25+ over
 *   WSL2/ConPTY) and therefore rejects legacy `\x1b<key>` sequences.
 */
export function matchThinkingBoxFallbackInput(
  data: string,
  options: ThinkingBoxFallbackOptions,
): ThinkingBoxShortcutAction | undefined {
  if (options.platform === "darwin") {
    if (data === "†") return "toggle";
    if (data === "˚") return "scrollUp";
    if (data === "∆") return "scrollDown";
  }
  if (data === "\x1bT" && !options.matchesKey(data, "alt+shift+t")) return "toggle";
  if (data === "\x1bt" && !options.matchesKey(data, "alt+t")) return "toggle";
  if (data === "\x1bK" && !options.matchesKey(data, "alt+shift+k")) return "scrollUp";
  if (data === "\x1bk" && !options.matchesKey(data, "alt+k")) return "scrollUp";
  if (data === "\x1bJ" && !options.matchesKey(data, "alt+shift+j")) return "scrollDown";
  if (data === "\x1bj" && !options.matchesKey(data, "alt+j")) return "scrollDown";
  return undefined;
}



