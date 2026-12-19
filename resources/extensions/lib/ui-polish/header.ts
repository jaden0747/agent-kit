import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { VERSION, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { UiPolishPrefs } from "../ui-polish.ts";
import {
  detectWorkspaceContext,
  extractHeaderSessionInfo,
  formatHeaderMetadata,
  parseGitAheadBehind,
  parseGitChangedCount,
  projectDisplayName,
  type HeaderSessionInfo,
  type WorkspaceContextSnapshot,
} from "./header-meta.ts";
import { getThinkboxShortcutConfig } from "./thinking-meta.ts";

const execFileAsync = promisify(execFile);

export interface GitHeaderState {
  branch: string | null;
  dirty: boolean;
  changedCount: number;
  ahead: number;
  behind: number;
}

export const EMPTY_GIT_STATE: GitHeaderState = {
  branch: null,
  dirty: false,
  changedCount: 0,
  ahead: 0,
  behind: 0,
};

export interface HeaderContextSnapshot {
  session: HeaderSessionInfo;
  workspace: WorkspaceContextSnapshot;
  projectTrusted?: boolean;
  skillCount: number;
  promptCount: number;
  dynamicTools: string[];
  mcpCount: number;
  commands: string[];
  shortcutHint: string;
}

export function createInitialHeaderContext(): HeaderContextSnapshot {
  return {
    session: { turns: 0, resumed: false, forked: false },
    workspace: { instructionFiles: [], hasProjectConfig: false },
    projectTrusted: undefined,
    skillCount: 0,
    promptCount: 0,
    dynamicTools: [],
    mcpCount: 0,
    commands: ["/thinkbox", "/zen"],
    shortcutHint: `${getThinkboxShortcutConfig().toggleHint} thinkbox`,
  };
}

export function collectHeaderContext(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: {
    sessionReason?: string;
    cachedWorkspace: WorkspaceContextSnapshot;
    rescanWorkspace: boolean;
  },
): HeaderContextSnapshot {
  let session: HeaderSessionInfo = { turns: 0, resumed: false, forked: false };
  try {
    const branch = (ctx.sessionManager.getBranch?.() ?? []) as ReadonlyArray<{
      type: string;
      message?: { role?: string; content?: unknown };
    }>;
    const header = ctx.sessionManager.getHeader?.();
    session = extractHeaderSessionInfo(branch, {
      parentSession: header?.parentSession,
      sessionName: ctx.sessionManager.getSessionName?.(),
      reason: options.sessionReason,
    });
  } catch {
    session = { turns: 0, resumed: false, forked: false };
  }

  let workspace = options.cachedWorkspace;
  if (options.rescanWorkspace) {
    try {
      workspace = detectWorkspaceContext(ctx.cwd);
    } catch {
      workspace = { instructionFiles: [], hasProjectConfig: false };
    }
  }

  let projectTrusted: boolean | undefined;
  try {
    projectTrusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : undefined;
  } catch {
    projectTrusted = undefined;
  }

  let skillCount = 0;
  let promptCount = 0;
  const commands: string[] = [];
  try {
    const allCommands = pi.getCommands?.() ?? [];
    const names = new Set<string>();
    for (const cmd of allCommands) {
      names.add(cmd.name);
      if (cmd.source === "skill") skillCount += 1;
      else if (cmd.source === "prompt") promptCount += 1;
    }
    for (const candidate of ["pstash", "bloat", "thinkbox", "zen"]) {
      if (names.has(candidate)) commands.push(`/${candidate}`);
    }
  } catch {
    // ignore if getCommands unavailable
  }
  if (commands.length === 0) commands.push("/thinkbox", "/zen");

  const dynamicSet = new Set<string>();
  try {
    for (const toolName of pi.getActiveTools?.() ?? []) {
      if (typeof toolName === "string" && toolName.endsWith("_enable") && toolName.length > 7) {
        dynamicSet.add(toolName.slice(0, -7));
      }
    }
  } catch {
    // ignore if getActiveTools unavailable
  }

  const mcpNames = new Set<string>();
  try {
    for (const server of pi.getMcpServers?.() ?? []) {
      if (server?.name) mcpNames.add(server.name);
    }
    for (const tool of pi.getAllTools?.() ?? []) {
      const name = tool?.name;
      if (typeof name === "string" && name.startsWith("mcp__")) {
        const second = name.indexOf("__", 5);
        if (second > 5) mcpNames.add(name.slice(5, second));
      }
    }
  } catch {
    // ignore if MCP inspection unavailable
  }

  return {
    session,
    workspace,
    projectTrusted,
    skillCount,
    promptCount,
    dynamicTools: [...dynamicSet],
    mcpCount: mcpNames.size,
    commands,
    shortcutHint: `${getThinkboxShortcutConfig().toggleHint} thinkbox`,
  };
}

export async function readGitState(cwd: string): Promise<GitHeaderState> {
  try {
    const [{ stdout: branchOut }, { stdout: statusOut }, aheadBehindRes] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 1500 }),
      execFileAsync("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd, timeout: 1500 }),
      execFileAsync("git", ["rev-list", "--left-right", "--count", "@{u}...HEAD"], { cwd, timeout: 1500 }).catch(
        () => ({ stdout: "" }),
      ),
    ]);
    const branch = branchOut.trim();
    const changedCount = parseGitChangedCount(statusOut);
    const { ahead, behind } = parseGitAheadBehind(aheadBehindRes.stdout);
    return {
      branch: branch && branch !== "HEAD" ? branch : null,
      dirty: changedCount > 0,
      changedCount,
      ahead,
      behind,
    };
  } catch {
    return { ...EMPTY_GIT_STATE };
  }
}

export function buildHeaderComponent(
  getCtx: () => ExtensionContext,
  theme: Theme,
  getPrefs: () => UiPolishPrefs,
  getGit: () => GitHeaderState,
  getHeaderContext: () => HeaderContextSnapshot,
): Component {
  return {
    invalidate() {},
    render(width: number): string[] {
      const currentCtx = getCtx();
      const projectName = projectDisplayName(currentCtx.cwd);
      const prefs = getPrefs();
      const git = getGit();
      const hctx = getHeaderContext();
      const hasModel = Boolean(
        currentCtx.model && !(currentCtx.model.provider === "unknown" && currentCtx.model.id === "unknown"),
      );
      const meta = formatHeaderMetadata({
        version: VERSION,
        projectName,
        branch: git.branch,
        dirty: git.dirty,
        changedCount: git.changedCount,
        ahead: git.ahead,
        behind: git.behind,
        hasModel,
        zen: prefs.zen,
        commands: hctx.commands,
        shortcutHint: hctx.shortcutHint,
        session: hctx.session,
        instructionFiles: hctx.workspace.instructionFiles,
        hasProjectConfig: hctx.workspace.hasProjectConfig,
        projectTrusted: hctx.projectTrusted,
        skillCount: hctx.skillCount,
        promptCount: hctx.promptCount,
        dynamicTools: hctx.dynamicTools,
        mcpCount: hctx.mcpCount,
      });

      const outerWidth = Math.max(24, width);

      // Zen mode: whisper-quiet single-line header
      if (prefs.zen) {
        const sessionSuffix = meta.zenSessionSuffix ? ` ${theme.fg("dim", `· ${meta.zenSessionSuffix}`)}` : "";
        const left = `${theme.fg("accent", theme.bold("pi"))} ${theme.fg("dim", "·")} ${theme.fg("text", projectName)}${sessionSuffix}`;
        const right = theme.fg("dim", meta.titleRight);
        const gap = Math.max(1, outerWidth - 2 - visibleWidth(left) - visibleWidth(right));
        const line =
          visibleWidth(left) + visibleWidth(right) + 1 <= outerWidth - 2
            ? ` ${left}${" ".repeat(gap)}${right}`
            : ` ${truncateToWidth(left, outerWidth - 2, "…")}`;
        return ["", line];
      }

      // Standard framed startup header (match full footer width)
      const boxWidth = outerWidth;
      const innerWidth = Math.max(16, boxWidth - 2);
      const contentWidth = Math.max(10, innerWidth - 2);
      const border = (str: string) => theme.fg("border", str);

      // Top border with embedded version, session state & git delta badge
      const sessionTone =
        hctx.session.sessionName || hctx.session.resumed || hctx.session.forked ? "text" : "muted";
      const sessionLabel =
        sessionTone === "text" ? theme.fg("text", theme.bold(meta.sessionTitle)) : theme.fg("muted", meta.sessionTitle);
      const leftTitle = ` ${theme.fg("accent", theme.bold(`pi v${VERSION}`))} ${theme.fg("dim", "·")} ${sessionLabel} `;
      const rightTitle = meta.titleRight ? ` ${theme.fg(meta.titleRightTone, meta.titleRight)} ` : "";
      const titleFill = Math.max(1, innerWidth - visibleWidth(leftTitle) - visibleWidth(rightTitle) - 2);
      const topLine =
        visibleWidth(leftTitle) + visibleWidth(rightTitle) + 3 <= innerWidth
          ? `${border("╭─")}${leftTitle}${border("─".repeat(titleFill))}${rightTitle}${border("─╮")}`
          : `${border("╭")}${border("─".repeat(innerWidth))}${border("╮")}`;

      const frame = (body: string): string => {
        const clipped = truncateToWidth(body, contentWidth, "…");
        const pad = Math.max(0, contentWidth - visibleWidth(clipped));
        return `${border("│")} ${clipped}${" ".repeat(pad)} ${border("│")}`;
      };

      const lines = ["", topLine];

      if (meta.setupWarning) {
        lines.push(frame(`${theme.fg("muted", "Setup  ")}  ${theme.fg("warning", meta.setupWarning)}`));
      }

      const badgesText = meta.contextBadges
        .map((badge) => theme.fg(badge.tone, badge.text))
        .join(theme.fg("dim", " · "));
      lines.push(frame(`${theme.fg("muted", "Context")}  ${badgesText}`));

      if (meta.lastPromptSegment) {
        lines.push(frame(`${theme.fg("muted", "Last   ")}  ${theme.fg("dim", meta.lastPromptSegment)}`));
      }

      if (meta.commandsSegment) {
        const cmdBlock = `${theme.fg("muted", "Cmds   ")}  ${theme.fg("dim", meta.commandsSegment)}`;
        const hintBlock = meta.shortcutHint ? theme.fg("dim", meta.shortcutHint) : "";
        if (hintBlock && visibleWidth(cmdBlock) + visibleWidth(hintBlock) + 3 <= contentWidth) {
          const gap = contentWidth - visibleWidth(cmdBlock) - visibleWidth(hintBlock);
          lines.push(frame(`${cmdBlock}${" ".repeat(gap)}${hintBlock}`));
        } else {
          lines.push(frame(cmdBlock));
        }
      }

      lines.push(`${border("╰")}${border("─".repeat(innerWidth))}${border("╯")}`);
      return lines;
    },
  };
}
