import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  getAgentDir,
  renderDiff,
  VERSION,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
  type ToolRenderContext,
} from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type KeybindingsManager,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  defaultPrefsPath,
  describeToolHeader,
  detectWorkspaceContext,
  extractHeaderSessionInfo,
  extractLatestThinkingFromBranch,
  extractThinkingFromContent,
  formatDuration,
  formatHeaderMetadata,
  formatThinkingTokens,
  getThinkboxShortcutConfig,
  loadUiPolishPrefs,
  matchThinkingBoxFallbackInput,
  parseGitAheadBehind,
  parseGitChangedCount,
  parseThinkingCommandArgs,
  parseToggleMode,
  projectDisplayName,
  sanitizeInline,
  sanitizeMultiline,
  saveUiPolishPrefs,
  SLEEK_TOOLS,
  sliceThinkingWindow,
  stabilizeHardwareCursorFrame,
  summarizeToolResult,
  transformAssistantMarkdown,
  type HeaderSessionInfo,
  type UiPolishPrefs,
  type WorkspaceContextSnapshot,
} from "./lib/ui-polish.ts";
import {
  createGlowBorderPainter,
  getPromptGlowState,
  type GlowClockSnapshot,
} from "./lib/prompt-glow.ts";

const execFileAsync = promisify(execFile);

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

interface GitHeaderState {
  branch: string | null;
  dirty: boolean;
  changedCount: number;
  ahead: number;
  behind: number;
}

const EMPTY_GIT_STATE: GitHeaderState = {
  branch: null,
  dirty: false,
  changedCount: 0,
  ahead: 0,
  behind: 0,
};

async function readGitState(cwd: string): Promise<GitHeaderState> {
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

function renderSleekToolCall(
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

function renderSleekToolResult(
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

interface HeaderContextSnapshot {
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

function buildHeaderComponent(
  ctx: ExtensionContext,
  theme: Theme,
  getPrefs: () => UiPolishPrefs,
  getGit: () => GitHeaderState,
  getHeaderContext: () => HeaderContextSnapshot,
): Component {
  const projectName = projectDisplayName(ctx.cwd);
  return {
    invalidate() {},
    render(width: number): string[] {
      const prefs = getPrefs();
      const git = getGit();
      const hctx = getHeaderContext();
      const hasModel = Boolean(
        ctx.model && !(ctx.model.provider === "unknown" && ctx.model.id === "unknown"),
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
      const border = (s: string) => theme.fg("border", s);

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

interface ThinkingState {
  text: string;
  streaming: boolean;
  startedAt?: number;
  durationMs?: number;
}

function wrapPlainLines(text: string, width: number): string[] {
  const wrapped: string[] = [];
  for (const raw of sanitizeMultiline(text).split("\n")) {
    if (!raw) {
      wrapped.push("");
      continue;
    }
    const chunks = wrapTextWithAnsi(raw, Math.max(8, width));
    wrapped.push(...(chunks.length > 0 ? chunks : [""]));
  }
  return wrapped;
}

interface ThinkingScrollState {
  offset: number;
  maxScroll: number;
  lastTotalLines: number;
  lastContentWidth: number;
}

interface HardwareCursorGuard {
  suppress(tui: TUI): void;
  restore(): void;
}

function buildThinkingBoxComponent(
  tui: TUI,
  theme: Theme,
  ctx: ExtensionContext,
  getState: () => ThinkingState,
  isZen: () => boolean,
  scroll: ThinkingScrollState,
  cursorGuard: HardwareCursorGuard,
  onOpenFull: () => void,
): Component {
  const frames = ["◐", "◓", "◑", "◒"];
  const painter = createGlowBorderPainter(theme);
  return {
    invalidate() {},
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (event.type === "wheel") {
        if (scroll.maxScroll <= 0) return undefined;
        const rawDelta = event.wheelDelta ?? 0;
        if (rawDelta === 0) return { handled: true };
        const step = Math.max(1, Math.abs(Math.round(rawDelta)));
        // Negative wheelDelta scrolls up (increases offset from bottom).
        const next = rawDelta < 0 ? scroll.offset + step : scroll.offset - step;
        const clamped = Math.max(0, Math.min(next, scroll.maxScroll));
        if (clamped !== scroll.offset) {
          scroll.offset = clamped;
          tui.requestRender();
        }
        return { handled: true };
      }
      if (event.type === "click" && event.button === "left" && (event.clickCount ?? 0) >= 2) {
        onOpenFull();
        return { handled: true };
      }
      return undefined;
    },
    render(width: number): string[] {
      const state = getState();
      const hasText = state.text.trim().length > 0;

      const level = ctx.thinkingLevel ?? "off";
      const borderColor = theme.getThinkingBorderColor
        ? theme.getThinkingBorderColor(level)
        : (s: string) => theme.fg("border", s);
      const pad = " ";
      const boxWidth = Math.max(24, width - 2);
      const innerWidth = boxWidth - 2;
      const contentWidth = Math.max(10, innerWidth - 2);
      const totalWidth = Math.max(width, boxWidth + 1);
      const leftCol = 1;
      const rightCol = boxWidth;

      const sharedGlow = getPromptGlowState();
      const glowState: GlowClockSnapshot | undefined = sharedGlow
        ? sharedGlow.active
          ? sharedGlow
          : undefined
        : state.streaming
          ? {
              mode: "THINKING",
              started: state.startedAt ?? Date.now(),
              elapsed: Math.max(0, Date.now() - (state.startedAt ?? Date.now())),
              active: true,
            }
          : undefined;

      // In tmux/terminals without DEC 2026 sync, redrawing animated ThinkingBox rows
      // above the editor with showHardwareCursor=true visibly jumps the hardware cursor
      // between the two boxes. Temporarily use Pi's in-band cursor while animating and
      // restore the user's hardware cursor as soon as the animation settles.
      if (glowState) cursorGuard.suppress(tui);
      else cursorGuard.restore();

      const paintGlyph = (ch: string, col: number, bottom: boolean): string =>
        glowState ? painter.paintText(ch, glowState, (col + 0.5) / totalWidth, bottom) : borderColor(ch);

      const paintRule = (count: number, startCol: number, bottom: boolean): string =>
        glowState
          ? painter.paintRule(count, startCol, totalWidth, glowState, bottom)
          : borderColor("─".repeat(Math.max(0, count)));

      const paintHeading = (text: string, startCol: number): string => {
        if (!glowState) return borderColor(text);
        let out = "";
        let col = startCol;
        for (const ch of Array.from(text)) {
          const chWidth = Math.max(1, visibleWidth(ch));
          out += painter.paintText(ch, glowState, (col + chWidth / 2) / totalWidth, false);
          col += chWidth;
        }
        return out;
      };

      const leftWall = paintGlyph("│", leftCol, false);
      const rightWall = paintGlyph("│", rightCol, false);

      const frame = (body: string): string => {
        const clipped = truncateToWidth(body, contentWidth, "…");
        const fill = Math.max(0, contentWidth - visibleWidth(clipped));
        return `${pad}${leftWall} ${clipped}${" ".repeat(fill)} ${rightWall}`;
      };

      const elapsedMs = state.streaming && state.startedAt != null
        ? Math.max(0, Date.now() - state.startedAt)
        : state.durationMs;
      const elapsedStr = formatDuration(elapsedMs);
      const tokStr = formatThinkingTokens(state.text);
      const levelStr = level && level !== "off" ? ` · ${level}` : "";

      const spinnerClock = glowState ? glowState.elapsed : Date.now();
      const spinner = state.streaming
        ? frames[Math.floor(spinnerClock / 180) % frames.length]!
        : "✦";
      const headingWord = state.streaming ? "Thinking" : hasText ? "Thought" : "Thinking";
      const leftTitle = ` ${paintHeading(`${spinner} ${headingWord}`, 4)}${levelStr ? theme.fg("dim", levelStr) : ""} `;
      const metaParts = [tokStr, elapsedStr].filter(Boolean);
      const rightTitle = metaParts.length > 0 ? ` ${theme.fg("dim", metaParts.join(" · "))} ` : "";

      const leftTitleWidth = visibleWidth(leftTitle);
      const rightTitleWidth = visibleWidth(rightTitle);
      const topFill = Math.max(1, innerWidth - leftTitleWidth - rightTitleWidth - 2);
      const topLine =
        leftTitleWidth + rightTitleWidth + 3 <= innerWidth
          ? `${pad}${paintGlyph("╭", leftCol, false)}${paintRule(1, 2, false)}${leftTitle}${paintRule(topFill, 3 + leftTitleWidth, false)}${rightTitle}${paintRule(1, 3 + leftTitleWidth + topFill + rightTitleWidth, false)}${paintGlyph("╮", rightCol, false)}`
          : `${pad}${paintGlyph("╭", leftCol, false)}${paintRule(innerWidth, 2, false)}${paintGlyph("╮", rightCol, false)}`;

      const out = [topLine];
      let hintCandidates: string[];

      const { toggleHint, scrollHint } = getThinkboxShortcutConfig();

      if (!hasText) {
        scroll.offset = 0;
        scroll.maxScroll = 0;
        scroll.lastTotalLines = 0;
        scroll.lastContentWidth = contentWidth;
        out.push(
          frame(
            theme.fg(
              "dim",
              state.streaming ? "Waiting for thoughts…" : "Idle — model thinking will stream here.",
            ),
          ),
        );
        hintCandidates = [`${toggleHint} hide`];
      } else {
        const rows = tui.terminal?.rows || 24;
        const maxBodyLines = isZen() ? 3 : rows <= 20 ? 4 : 6;
        const wrapped = wrapPlainLines(state.text, contentWidth);

        // Keep the user's scrolled reading position rock-steady as new lines stream in.
        if (
          scroll.offset > 0 &&
          scroll.lastContentWidth === contentWidth &&
          scroll.lastTotalLines > 0 &&
          wrapped.length > scroll.lastTotalLines
        ) {
          scroll.offset += wrapped.length - scroll.lastTotalLines;
        }

        const slice = sliceThinkingWindow(wrapped, maxBodyLines, scroll.offset);
        scroll.offset = slice.scrollFromBottom;
        scroll.maxScroll = slice.maxScroll;
        scroll.lastTotalLines = slice.totalLines;
        scroll.lastContentWidth = contentWidth;

        for (const line of slice.lines) {
          out.push(frame(theme.fg("thinkingText", line)));
        }

        const rangeText = `${slice.startLine}–${slice.endLine}/${slice.totalLines}`;
        hintCandidates =
          slice.maxScroll > 0
            ? slice.omittedBelow > 0
              ? [
                  `↕ ${rangeText}${state.streaming ? " (paused)" : ""} · ${scrollHint} · /thinkbox full`,
                  `↕ ${rangeText} · /thinkbox full`,
                  `↕ ${rangeText}`,
                ]
              : [
                  `↑ ${rangeText} · scroll · ${toggleHint} hide · /thinkbox full`,
                  `↑ ${rangeText} · /thinkbox full`,
                  `↑ ${rangeText}`,
                ]
            : [`${toggleHint} hide · /thinkbox full`, "/thinkbox full"];
      }

      let footerHint = "";
      let bottomFill = -1;
      for (const candidate of hintCandidates) {
        const styled = ` ${theme.fg("dim", candidate)} `;
        const fill = innerWidth - visibleWidth(styled) - 2;
        if (fill >= 2) {
          footerHint = styled;
          bottomFill = fill;
          break;
        }
      }

      const bottomLine =
        bottomFill >= 2
          ? `${pad}${paintGlyph("╰", leftCol, true)}${paintRule(bottomFill + 1, 2, true)}${footerHint}${paintRule(1, 3 + bottomFill + visibleWidth(footerHint), true)}${paintGlyph("╯", rightCol, true)}`
          : `${pad}${paintGlyph("╰", leftCol, true)}${paintRule(innerWidth, 2, true)}${paintGlyph("╯", rightCol, true)}`;
      out.push(bottomLine);

      return out;
    },
  };
}

class FullThinkingOverlay implements Component {
  capturesViewportInput = true;

  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly done: () => void;
  private readonly state: ThinkingState;
  private readonly level: NonNullable<ExtensionContext["thinkingLevel"]>;
  private scrollOffset = 0;
  private lastTotalLines = 0;
  private lastPageSize = 10;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    done: () => void,
    state: ThinkingState,
    level: NonNullable<ExtensionContext["thinkingLevel"]>,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
    this.state = state;
    this.level = level;
  }

  invalidate(): void {}

  private maxOverlayRows(): number {
    const rows = this.tui.terminal.rows || 24;
    return Math.min(Math.max(10, rows - 2), Math.max(10, Math.floor(rows * 0.84)));
  }

  handleInput(data: string): void {
    if (
      this.keybindings.matches(data, "tui.select.cancel") ||
      matchesKey(data, "escape") ||
      matchesKey(data, "enter") ||
      matchesKey(data, "ctrl+c") ||
      data === "q"
    ) {
      this.done();
      return;
    }
    const maxOffset = Math.max(0, this.lastTotalLines - this.lastPageSize);
    if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "up") || data === "k") {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.tui.requestRender();
    } else if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "down") || data === "j") {
      this.scrollOffset = Math.min(maxOffset, this.scrollOffset + 1);
      this.tui.requestRender();
    } else if (this.keybindings.matches(data, "tui.select.pageUp") || matchesKey(data, "pageUp")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - this.lastPageSize);
      this.tui.requestRender();
    } else if (this.keybindings.matches(data, "tui.select.pageDown") || matchesKey(data, "pageDown")) {
      this.scrollOffset = Math.min(maxOffset, this.scrollOffset + this.lastPageSize);
      this.tui.requestRender();
    } else if (data === "g") {
      this.scrollOffset = 0;
      this.tui.requestRender();
    } else if (data === "G") {
      this.scrollOffset = maxOffset;
      this.tui.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel") return undefined;
    const maxOffset = Math.max(0, this.lastTotalLines - this.lastPageSize);
    const delta = event.wheelDelta ?? 0;
    if (delta === 0) return { handled: true };
    const step = Math.max(1, Math.abs(Math.round(delta)));
    const next = delta < 0 ? this.scrollOffset - step : this.scrollOffset + step;
    const clamped = Math.max(0, Math.min(next, maxOffset));
    if (clamped !== this.scrollOffset) {
      this.scrollOffset = clamped;
      this.tui.requestRender();
    }
    return { handled: true };
  }

  render(width: number): string[] {
    const th = this.theme;
    const borderColor = th.getThinkingBorderColor
      ? th.getThinkingBorderColor(this.level)
      : (s: string) => th.fg("border", s);
    const boxWidth = Math.max(30, width);
    const innerWidth = boxWidth - 2;
    const contentWidth = Math.max(10, innerWidth - 2);

    const frame = (body: string): string => {
      const clipped = truncateToWidth(body, contentWidth, "…");
      const fill = Math.max(0, contentWidth - visibleWidth(clipped));
      return `${borderColor("│")} ${clipped}${" ".repeat(fill)} ${borderColor("│")}`;
    };

    const wrapped = wrapPlainLines(this.state.text, contentWidth);
    const bodyBudget = Math.max(3, this.maxOverlayRows() - 6);
    const needsStatus = wrapped.length > bodyBudget;
    const pageSize = Math.max(1, bodyBudget - (needsStatus ? 1 : 0));
    this.lastTotalLines = wrapped.length;
    this.lastPageSize = pageSize;
    const maxOffset = Math.max(0, wrapped.length - pageSize);
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxOffset));

    const tokStr = formatThinkingTokens(this.state.text);
    const durStr = formatDuration(this.state.durationMs);
    const meta = [this.level !== "off" ? this.level : "", tokStr, durStr].filter(Boolean).join(" · ");

    const lines: string[] = [];
    lines.push(borderColor(`╭${"─".repeat(innerWidth)}╮`));

    const title = th.fg("accent", th.bold("Model Thinking"));
    const badge = meta ? th.fg("dim", meta) : "";
    const gap = Math.max(1, contentWidth - visibleWidth(title) - visibleWidth(badge));
    lines.push(
      frame(badge && visibleWidth(title) + visibleWidth(badge) + 1 <= contentWidth ? `${title}${" ".repeat(gap)}${badge}` : title),
    );
    lines.push(`${borderColor("├")}${borderColor("─".repeat(innerWidth))}${borderColor("┤")}`);

    const slice = wrapped.slice(this.scrollOffset, this.scrollOffset + pageSize);
    for (const line of slice) {
      lines.push(frame(th.fg("thinkingText", line)));
    }
    if (needsStatus) {
      const start = this.scrollOffset + 1;
      const end = Math.min(wrapped.length, this.scrollOffset + pageSize);
      lines.push(frame(th.fg("dim", `Lines ${start}–${end} of ${wrapped.length}`)));
    }

    lines.push(`${borderColor("├")}${borderColor("─".repeat(innerWidth))}${borderColor("┤")}`);
    lines.push(
      frame(
        `${th.fg("accent", "↑↓")} ${th.fg("dim", "scroll")} ${th.fg("dim", "·")} ${th.fg("accent", "PgUp/Dn")} ${th.fg("dim", "page")} ${th.fg("dim", "·")} ${th.fg("accent", "g/G")} ${th.fg("dim", "top/end")} ${th.fg("dim", "·")} ${th.fg("accent", "Esc")} ${th.fg("dim", "close")}`,
      ),
    );
    lines.push(borderColor(`╰${"─".repeat(innerWidth)}╯`));
    return lines;
  }
}

const THINKING_WIDGET_KEY = "ui-polish:thinking";
const CURSOR_STABILIZER_KEY = Symbol.for("agent-kit.cursorStabilizer");

function installCursorStabilizer(tui: TUI): () => void {
  const terminal = (tui as unknown as {
    terminal?: {
      write?: (data: string) => void;
      [CURSOR_STABILIZER_KEY]?: () => void;
    };
  }).terminal;
  if (!terminal || typeof terminal.write !== "function") return () => {};
  if (terminal[CURSOR_STABILIZER_KEY]) return terminal[CURSOR_STABILIZER_KEY]!;

  const hadOwnWrite = Object.prototype.hasOwnProperty.call(terminal, "write");
  const originalWrite = terminal.write;
  terminal.write = function stabilizedWrite(data: string) {
    return originalWrite.call(this, typeof data === "string" ? stabilizeHardwareCursorFrame(data) : data);
  };

  const restore = () => {
    if (hadOwnWrite) {
      terminal.write = originalWrite;
    } else {
      delete terminal.write;
    }
    delete terminal[CURSOR_STABILIZER_KEY];
  };
  terminal[CURSOR_STABILIZER_KEY] = restore;
  return restore;
}

export default function uiPolishExtension(pi: ExtensionAPI) {
  let prefs: UiPolishPrefs = loadUiPolishPrefs(defaultPrefsPath(getAgentDir()));
  let gitState: GitHeaderState = { ...EMPTY_GIT_STATE };
  let sessionReason: string | undefined;
  let lastWorkspaceCwd: string | undefined;
  let headerContext: HeaderContextSnapshot = {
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
  let thinkingState: ThinkingState = { text: "", streaming: false };
  const thinkingScroll: ThinkingScrollState = {
    offset: 0,
    maxScroll: 0,
    lastTotalLines: 0,
    lastContentWidth: 0,
  };
  let thinkingWidgetMounted = false;
  let fullOverlayOpen = false;
  let thinkingTimer: ReturnType<typeof setInterval> | undefined;
  let requestThinkingRedraw: (() => void) | undefined;
  let requestHeaderRedraw: (() => void) | undefined;
  let restoreCursorStabilizer: (() => void) | undefined;
  let unsubscribeFallbackKeys: (() => void) | undefined;
  let lastCtx: ExtensionContext | undefined;

  let cursorSuppressedTui: TUI | undefined;
  const cursorGuard: HardwareCursorGuard = {
    suppress(tui: TUI) {
      if (cursorSuppressedTui) return;
      const typed = tui as TUI & {
        getShowHardwareCursor?: () => boolean;
        setShowHardwareCursor?: (enabled: boolean) => void;
      };
      if (typed.getShowHardwareCursor?.() === true) {
        cursorSuppressedTui = tui;
        typed.setShowHardwareCursor?.(false);
      }
    },
    restore() {
      if (!cursorSuppressedTui) return;
      const target = cursorSuppressedTui as TUI & {
        setShowHardwareCursor?: (enabled: boolean) => void;
      };
      cursorSuppressedTui = undefined;
      target.setShowHardwareCursor?.(true);
    },
  };

  const resetThinkingScroll = () => {
    thinkingScroll.offset = 0;
    thinkingScroll.maxScroll = 0;
    thinkingScroll.lastTotalLines = 0;
  };

  const scrollThinkingBox = (linesUp: number) => {
    if (!thinkingWidgetMounted || thinkingScroll.maxScroll <= 0) return;
    const next = Math.max(0, Math.min(thinkingScroll.offset + linesUp, thinkingScroll.maxScroll));
    if (next !== thinkingScroll.offset) {
      thinkingScroll.offset = next;
      requestThinkingRedraw?.();
    }
  };

  const openFullThinkingOverlay = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI || fullOverlayOpen) return;
    if (!thinkingState.text.trim()) {
      hydrateThinkingFromBranch(ctx);
    }
    if (!thinkingState.text.trim()) {
      ctx.ui.notify("No thinking trace recorded in this branch yet.", "info");
      return;
    }
    fullOverlayOpen = true;
    try {
      const snapshot = { ...thinkingState };
      const level = ctx.thinkingLevel ?? "off";
      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) => new FullThinkingOverlay(tui, theme, keybindings, done, snapshot, level),
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "84%",
            minWidth: 46,
            maxWidth: 104,
            maxHeight: "86%",
          },
        },
      );
    } finally {
      fullOverlayOpen = false;
    }
  };

  const stopThinkingTimer = () => {
    if (thinkingTimer) {
      clearInterval(thinkingTimer);
      thinkingTimer = undefined;
    }
  };

  const startThinkingTimer = () => {
    if (thinkingTimer) return;
    // When prompt-glow is active, its animation timer already drives TUI redraws in lockstep.
    if (getPromptGlowState()?.active) return;
    thinkingTimer = setInterval(() => {
      if (!thinkingState.streaming || getPromptGlowState()?.active) {
        stopThinkingTimer();
        return;
      }
      requestThinkingRedraw?.();
    }, 60);
    thinkingTimer.unref();
  };

  const syncThinkingWidget = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    const shouldShow = prefs.thinkingBox;
    if (!shouldShow) {
      if (thinkingWidgetMounted) {
        ctx.ui.setWidget(THINKING_WIDGET_KEY, undefined);
        thinkingWidgetMounted = false;
        requestThinkingRedraw = undefined;
      }
      cursorGuard.restore();
      stopThinkingTimer();
      return;
    }

    if (!thinkingWidgetMounted) {
      ctx.ui.setWidget(
        THINKING_WIDGET_KEY,
        (tui, theme) => {
          restoreCursorStabilizer = installCursorStabilizer(tui);
          requestThinkingRedraw = () => tui.requestRender();
          return buildThinkingBoxComponent(
            tui,
            theme,
            ctx,
            () => thinkingState,
            () => prefs.zen,
            thinkingScroll,
            cursorGuard,
            () => {
              void openFullThinkingOverlay(lastCtx ?? ctx);
            },
          );
        },
        { placement: "aboveEditor" },
      );
      thinkingWidgetMounted = true;
    } else {
      requestThinkingRedraw?.();
    }

    if (thinkingState.streaming) startThinkingTimer();
    else stopThinkingTimer();
  };

  const hydrateThinkingFromBranch = (ctx: ExtensionContext) => {
    resetThinkingScroll();
    try {
      const branch = ctx.sessionManager.getBranch?.() ?? [];
      const latest = extractLatestThinkingFromBranch(
        branch as ReadonlyArray<{ type: string; message?: { role?: string; content?: unknown } }>,
      );
      thinkingState = { text: latest, streaming: false };
    } catch {
      thinkingState = { text: "", streaming: false };
    }
    syncThinkingWidget(ctx);
  };

  const persistPrefs = () => {
    try {
      saveUiPolishPrefs(defaultPrefsPath(getAgentDir()), prefs);
    } catch {
      // ignore persistence errors on read-only environments
    }
  };

  const refreshHeaderContext = (ctx: ExtensionContext, opts: { reason?: string; rescanWorkspace?: boolean } = {}) => {
    if (opts.reason !== undefined) sessionReason = opts.reason;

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
        reason: sessionReason,
      });
    } catch {
      session = { turns: 0, resumed: false, forked: false };
    }

    let workspace = headerContext.workspace;
    if (opts.rescanWorkspace || lastWorkspaceCwd !== ctx.cwd) {
      lastWorkspaceCwd = ctx.cwd;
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

    headerContext = {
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
  };

  const installHeader = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    if (!prefs.header) {
      ctx.ui.setHeader(undefined);
      requestHeaderRedraw = undefined;
      return;
    }
    ctx.ui.setHeader((tui, theme) => {
      requestHeaderRedraw = () => tui.requestRender();
      return buildHeaderComponent(ctx, theme, () => prefs, () => gitState, () => headerContext);
    });
  };

  const applyZenState = (ctx: ExtensionContext, notify = false) => {
    pi.events.emit("ui-polish:zen", { enabled: prefs.zen });
    if (ctx.mode === "tui") {
      if (prefs.zen) {
        ctx.ui.setToolsExpanded(false);
      }
      requestHeaderRedraw?.();
      requestThinkingRedraw?.();
      if (notify) {
        ctx.ui.notify(
          prefs.zen
            ? "Zen mode enabled — compact tool breadcrumbs, minimal header & footer."
            : "Zen mode disabled — full UI restored.",
          "info",
        );
      }
    }
  };

  const toggleThinkingBox = (ctx: ExtensionContext, target: "on" | "off" | "toggle") => {
    const next = target === "toggle" ? !prefs.thinkingBox : target === "on";
    prefs = { ...prefs, thinkingBox: next };
    persistPrefs();

    if (next && !thinkingState.text.trim()) {
      hydrateThinkingFromBranch(ctx);
    } else {
      syncThinkingWidget(ctx);
    }

    if (ctx.mode === "tui") {
      ctx.ui.notify(next ? "Thinking box shown." : "Thinking box hidden.", "info");
    }
  };

  // 1. Sleek Tool Cards (Option A: Tree Bullet with highlighted tool name)
  pi.registerToolRenderer((toolName, next) => {
    if (!SLEEK_TOOLS.has(toolName)) return next();
    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        return renderSleekToolCall(toolName, args as Record<string, unknown> | undefined, theme, context);
      },
      renderResult(result, options, theme, context) {
        return renderSleekToolResult(
          toolName,
          result as { content?: ReadonlyArray<Record<string, unknown>>; details?: unknown },
          options,
          theme,
          context,
          () => prefs.zen,
        );
      },
    };
  });

  // 5. Richer Assistant Markdown
  pi.registerMarkdownTransformer(
    (markdown, { messageType }) => {
      if (messageType === "assistant-thinking") return markdown;
      return transformAssistantMarkdown(markdown);
    },
    { messageTypes: ["assistant", "custom", "summary"] },
  );

  // 3. Clean Startup / Session Header + sync initial Zen & Thinking Box state
  pi.on("session_start", (event, ctx) => {
    lastCtx = ctx;
    prefs = loadUiPolishPrefs(defaultPrefsPath(getAgentDir()));
    thinkingWidgetMounted = false;
    requestThinkingRedraw = undefined;
    if (ctx.mode === "tui") {
      // Suppress Pi's inline "Thinking..." placeholder since the Thinking Box shows it.
      ctx.ui.setHiddenThinkingLabel("");

      // Fallback for terminals where Pi's matchesKey does not recognize Alt/Option+T/K/J
      // (macOS Option dead-key glyphs †/˚/∆, or legacy ESC+key under Kitty protocol such as
      // Windows Terminal 1.25+ over WSL2/ConPTY).
      unsubscribeFallbackKeys?.();
      unsubscribeFallbackKeys = undefined;
      if (typeof ctx.ui.onTerminalInput === "function") {
        unsubscribeFallbackKeys = ctx.ui.onTerminalInput((data) => {
          if (fullOverlayOpen) return undefined;
          const action = matchThinkingBoxFallbackInput(data, {
            platform: process.platform,
            matchesKey,
          });
          if (action === "toggle") {
            toggleThinkingBox(lastCtx ?? ctx, "toggle");
            return { consume: true };
          }
          if (action === "scrollUp") {
            if (thinkingWidgetMounted && thinkingScroll.maxScroll > 0) {
              scrollThinkingBox(3);
              return { consume: true };
            }
          }
          if (action === "scrollDown") {
            if (thinkingWidgetMounted && thinkingScroll.maxScroll > 0) {
              scrollThinkingBox(-3);
              return { consume: true };
            }
          }
          return undefined;
        });
      }
    }
    refreshHeaderContext(ctx, { reason: event.reason, rescanWorkspace: true });
    installHeader(ctx);
    applyZenState(ctx, false);
    hydrateThinkingFromBranch(ctx);

    if (ctx.mode === "tui") {
      void readGitState(ctx.cwd).then((nextGit) => {
        gitState = nextGit;
        requestHeaderRedraw?.();
      });
    }
  });

  pi.on("session_tree", (_event, ctx) => {
    refreshHeaderContext(ctx);
    hydrateThinkingFromBranch(ctx);
    requestHeaderRedraw?.();
  });

  pi.on("session_info_changed", (_event, ctx) => {
    refreshHeaderContext(ctx);
    requestHeaderRedraw?.();
  });

  pi.on("model_select", () => {
    requestHeaderRedraw?.();
    requestThinkingRedraw?.();
  });

  pi.on("thinking_level_select", () => {
    requestHeaderRedraw?.();
    requestThinkingRedraw?.();
  });

  // Live thinking box stream tracking
  pi.on("message_update", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    const ev = event.assistantMessageEvent;
    if (!ev) return;

    if (ev.type === "thinking_start") {
      if (!thinkingState.streaming) resetThinkingScroll();
      const existing = extractThinkingFromContent((event.message as { content?: unknown }).content);
      thinkingState = {
        text: existing,
        streaming: true,
        startedAt: thinkingState.streaming && thinkingState.startedAt ? thinkingState.startedAt : Date.now(),
        durationMs: undefined,
      };
      syncThinkingWidget(ctx);
      return;
    }

    if (ev.type === "thinking_delta") {
      const fromMessage = extractThinkingFromContent((event.message as { content?: unknown }).content);
      const nextText = fromMessage || `${thinkingState.text}${ev.delta}`;
      thinkingState = {
        text: nextText,
        streaming: true,
        startedAt: thinkingState.startedAt ?? Date.now(),
        durationMs: undefined,
      };
      syncThinkingWidget(ctx);
      return;
    }

    if (ev.type === "thinking_end") {
      const fromMessage = extractThinkingFromContent((event.message as { content?: unknown }).content);
      const nextText = fromMessage || ev.content || thinkingState.text;
      thinkingState = {
        text: nextText,
        streaming: false,
        startedAt: thinkingState.startedAt,
        durationMs:
          thinkingState.startedAt != null ? Math.max(0, Date.now() - thinkingState.startedAt) : thinkingState.durationMs,
      };
      syncThinkingWidget(ctx);
    }
  });

  pi.on("message_end", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    const msg = event.message as { role?: string; content?: unknown };
    if (msg.role !== "assistant") return;
    const extracted = extractThinkingFromContent(msg.content);
    if (extracted) {
      thinkingState = {
        text: extracted,
        streaming: false,
        startedAt: thinkingState.startedAt,
        durationMs:
          thinkingState.streaming && thinkingState.startedAt != null
            ? Math.max(0, Date.now() - thinkingState.startedAt)
            : thinkingState.durationMs,
      };
      syncThinkingWidget(ctx);
    } else if (thinkingState.streaming) {
      thinkingState = { ...thinkingState, streaming: false };
      syncThinkingWidget(ctx);
    }
  });

  pi.on("agent_end", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (thinkingState.streaming) {
      thinkingState = {
        ...thinkingState,
        streaming: false,
        durationMs:
          thinkingState.startedAt != null ? Math.max(0, Date.now() - thinkingState.startedAt) : thinkingState.durationMs,
      };
      syncThinkingWidget(ctx);
    }
    void readGitState(ctx.cwd).then((nextGit) => {
      if (
        nextGit.branch !== gitState.branch ||
        nextGit.dirty !== gitState.dirty ||
        nextGit.changedCount !== gitState.changedCount ||
        nextGit.ahead !== gitState.ahead ||
        nextGit.behind !== gitState.behind
      ) {
        gitState = nextGit;
        requestHeaderRedraw?.();
      }
    });
  });

  // Togglable Thinking Box command (/thinkbox) + cross-platform & macOS shortcuts
  const toggleShortcutHandler = (ctx: ExtensionContext) => {
    lastCtx = ctx;
    toggleThinkingBox(ctx, "toggle");
  };
  const scrollUpShortcutHandler = (ctx: ExtensionContext) => {
    lastCtx = ctx;
    scrollThinkingBox(3);
  };
  const scrollDownShortcutHandler = (ctx: ExtensionContext) => {
    lastCtx = ctx;
    scrollThinkingBox(-3);
  };

  const thinkboxShortcuts = getThinkboxShortcutConfig();
  pi.registerShortcut(thinkboxShortcuts.togglePrimaryKey, {
    description: "Toggle the model thinking box",
    handler: toggleShortcutHandler,
  });
  pi.registerShortcut("alt+shift+t", {
    description: "Toggle the model thinking box (Alt+Shift)",
    handler: toggleShortcutHandler,
  });
  pi.registerShortcut("alt+t", {
    description: "Toggle the model thinking box (Alt)",
    handler: toggleShortcutHandler,
  });

  pi.registerShortcut("ctrl+shift+k", {
    description: "Scroll thinking box up",
    handler: scrollUpShortcutHandler,
  });
  pi.registerShortcut("alt+shift+k", {
    description: "Scroll thinking box up (Alt+Shift)",
    handler: scrollUpShortcutHandler,
  });
  pi.registerShortcut("alt+k", {
    description: "Scroll thinking box up (Alt)",
    handler: scrollUpShortcutHandler,
  });

  pi.registerShortcut("ctrl+shift+j", {
    description: "Scroll thinking box down",
    handler: scrollDownShortcutHandler,
  });
  pi.registerShortcut("alt+shift+j", {
    description: "Scroll thinking box down (Alt+Shift)",
    handler: scrollDownShortcutHandler,
  });
  pi.registerShortcut("alt+j", {
    description: "Scroll thinking box down (Alt)",
    handler: scrollDownShortcutHandler,
  });

  pi.registerCommand("thinkbox", {
    description: "Toggle the live model thinking box or inspect full thinking trace",
    getArgumentCompletions(prefix: string) {
      const p = prefix.trim().toLowerCase();
      if (p.includes(" ")) return null;
      const shortcutLabel = thinkboxShortcuts.toggleCommandLabel;
      const items = [
        { value: "toggle", label: "toggle", description: `Show or hide the thinking box (${shortcutLabel})` },
        { value: "on", label: "on", description: "Show the live thinking box" },
        { value: "off", label: "off", description: "Hide the live thinking box" },
        { value: "full", label: "full", description: "Open full scrollable thinking trace" },
        { value: "clear", label: "clear", description: "Clear current thinking box text" },
      ].filter((item) => item.value.startsWith(p));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      lastCtx = ctx;
      const action = parseThinkingCommandArgs(args);
      if (!action) {
        ctx.ui.notify("Usage: /thinkbox [on|off|toggle|full|clear]", "warning");
        return;
      }

      if (action === "clear") {
        resetThinkingScroll();
        thinkingState = { text: "", streaming: false };
        syncThinkingWidget(ctx);
        ctx.ui.notify("Thinking box cleared.", "info");
        return;
      }

      if (action === "full") {
        await openFullThinkingOverlay(ctx);
        return;
      }

      toggleThinkingBox(ctx, action);
    },
  });

  // 6. Compact / Zen Mode Toggle (/zen)
  pi.registerCommand("zen", {
    description: "Toggle distraction-free Zen mode (minimal footer, header, and 1-line tool cards)",
    getArgumentCompletions(prefix: string) {
      const p = prefix.trim().toLowerCase();
      if (p.includes(" ")) return null;
      const items = [
        { value: "on", label: "on", description: "Enable compact Zen mode" },
        { value: "off", label: "off", description: "Restore full UI" },
        { value: "toggle", label: "toggle", description: "Flip Zen mode" },
      ].filter((item) => item.value.startsWith(p));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      lastCtx = ctx;
      const mode = parseToggleMode(args);
      if (!mode) {
        ctx.ui.notify("Usage: /zen [on|off|toggle]", "warning");
        return;
      }
      prefs = { ...prefs, zen: mode === "toggle" ? !prefs.zen : mode === "on" };
      persistPrefs();
      applyZenState(ctx, true);
    },
  });

  // Optional toggle for the custom header (/header)
  pi.registerCommand("header", {
    description: "Toggle the custom framed session header (or restore Pi's built-in header)",
    getArgumentCompletions(prefix: string) {
      const p = prefix.trim().toLowerCase();
      if (p.includes(" ")) return null;
      const items = [
        { value: "on", label: "on", description: "Show custom framed header" },
        { value: "off", label: "off", description: "Restore Pi's built-in header" },
        { value: "toggle", label: "toggle", description: "Switch header style" },
      ].filter((item) => item.value.startsWith(p));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      lastCtx = ctx;
      const mode = parseToggleMode(args);
      if (!mode) {
        ctx.ui.notify("Usage: /header [on|off|toggle]", "warning");
        return;
      }
      prefs = { ...prefs, header: mode === "toggle" ? !prefs.header : mode === "on" };
      persistPrefs();
      installHeader(ctx);
      ctx.ui.notify(
        prefs.header ? "Custom session header enabled." : "Built-in Pi header restored.",
        "info",
      );
    },
  });

  // Keep reference clean on shutdown
  pi.on("session_shutdown", () => {
    stopThinkingTimer();
    cursorGuard.restore();
    restoreCursorStabilizer?.();
    restoreCursorStabilizer = undefined;
    unsubscribeFallbackKeys?.();
    unsubscribeFallbackKeys = undefined;
    thinkingWidgetMounted = false;
    requestThinkingRedraw = undefined;
    requestHeaderRedraw = undefined;
    lastCtx = undefined;
  });
}
