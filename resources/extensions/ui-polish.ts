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
  extractLatestThinkingFromBranch,
  extractThinkingFromContent,
  formatDuration,
  formatHeaderMetadata,
  formatThinkingTokens,
  getThinkboxShortcutConfig,
  loadUiPolishPrefs,
  matchThinkingBoxFallbackInput,
  parseThinkingCommandArgs,
  parseToggleMode,
  projectDisplayName,
  sanitizeInline,
  sanitizeMultiline,
  saveUiPolishPrefs,
  SLEEK_TOOLS,
  sliceThinkingWindow,
  summarizeToolResult,
  transformAssistantMarkdown,
  type UiPolishPrefs,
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
}

async function readGitState(cwd: string): Promise<GitHeaderState> {
  try {
    const [{ stdout: branchOut }, { stdout: statusOut }] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 1500 }),
      execFileAsync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd, timeout: 1500 }),
    ]);
    const branch = branchOut.trim();
    return {
      branch: branch && branch !== "HEAD" ? branch : null,
      dirty: statusOut.trim().length > 0,
    };
  } catch {
    return { branch: null, dirty: false };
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

function buildHeaderComponent(
  getCtx: () => ExtensionContext,
  theme: Theme,
  getPrefs: () => UiPolishPrefs,
  getGit: () => GitHeaderState,
  getCommands: () => string[],
): Component {
  return {
    invalidate() {},
    render(width: number): string[] {
      const currentCtx = getCtx();
      const projectName = projectDisplayName(currentCtx.cwd);
      const prefs = getPrefs();
      const git = getGit();
      const model =
        currentCtx.model && !(currentCtx.model.provider === "unknown" && currentCtx.model.id === "unknown")
          ? currentCtx.model.id
          : undefined;
      const meta = formatHeaderMetadata({
        version: VERSION,
        projectName,
        branch: git.branch,
        dirty: git.dirty,
        model,
        thinking: currentCtx.thinkingLevel ?? "off",
        zen: prefs.zen,
        commands: getCommands(),
      });

      const outerWidth = Math.max(24, width);

      // Zen mode: whisper-quiet single-line header
      if (prefs.zen) {
        const left = `${theme.fg("accent", theme.bold("pi"))} ${theme.fg("dim", "·")} ${theme.fg("text", projectName)}`;
        const rightParts: string[] = [];
        if (git.branch) rightParts.push(`${git.branch}${git.dirty ? "*" : ""}`);
        rightParts.push("zen");
        const right = theme.fg("dim", rightParts.join(" · "));
        const gap = Math.max(1, outerWidth - 2 - visibleWidth(left) - visibleWidth(right));
        const line =
          visibleWidth(left) + visibleWidth(right) + 1 <= outerWidth - 2
            ? ` ${left}${" ".repeat(gap)}${right}`
            : ` ${truncateToWidth(left, outerWidth - 2, "…")}`;
        return ["", line];
      }

      // Standard framed startup header
      const boxWidth = Math.min(outerWidth, 96);
      const innerWidth = Math.max(16, boxWidth - 2);
      const contentWidth = Math.max(10, innerWidth - 2);
      const border = (s: string) => theme.fg("border", s);

      // Top border with embedded title & branch badge
      const leftTitle = ` ${theme.fg("accent", theme.bold(`pi v${VERSION}`))} ${theme.fg("dim", "·")} ${theme.fg("text", theme.bold(projectName))} `;
      const rightTitle = meta.titleRight
        ? ` ${theme.fg(git.dirty ? "warning" : "success", meta.titleRight)} `
        : "";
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

      const modelBlock = `${theme.fg("muted", "Model")}  ${theme.fg("text", meta.modelSegment)}`;
      const cmdBlock = meta.commandsSegment
        ? `${theme.fg("muted", "Keys")}  ${theme.fg("dim", meta.commandsSegment)}`
        : "";

      const lines = ["", topLine];
      if (cmdBlock && visibleWidth(modelBlock) + visibleWidth(cmdBlock) + 3 <= contentWidth) {
        const gap = contentWidth - visibleWidth(modelBlock) - visibleWidth(cmdBlock);
        lines.push(frame(`${modelBlock}${" ".repeat(gap)}${cmdBlock}`));
      } else {
        lines.push(frame(modelBlock));
        if (cmdBlock) lines.push(frame(cmdBlock));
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

function buildThinkingBoxComponent(
  tui: TUI,
  theme: Theme,
  getCtx: () => ExtensionContext,
  getState: () => ThinkingState,
  isZen: () => boolean,
  scroll: ThinkingScrollState,
  onOpenFull: () => void,
): Component {
  const frames = ["◐", "◓", "◑", "◒"];
  const painter = createGlowBorderPainter(theme);
  let cachedWrapText: string | undefined;
  let cachedWrapWidth = -1;
  let cachedWrappedLines: string[] = [];

  return {
    invalidate() {
      cachedWrapText = undefined;
      cachedWrapWidth = -1;
      cachedWrappedLines = [];
    },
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

      const level = getCtx().thinkingLevel ?? "off";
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
        if (cachedWrapText !== state.text || cachedWrapWidth !== contentWidth) {
          cachedWrappedLines = wrapPlainLines(state.text, contentWidth);
          cachedWrapText = state.text;
          cachedWrapWidth = contentWidth;
        }
        const wrapped = cachedWrappedLines;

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
  private cachedWrapText: string | undefined;
  private cachedWrapWidth = -1;
  private cachedWrappedLines: string[] = [];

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

  invalidate(): void {
    this.cachedWrapText = undefined;
    this.cachedWrapWidth = -1;
    this.cachedWrappedLines = [];
  }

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

    if (this.cachedWrapText !== this.state.text || this.cachedWrapWidth !== contentWidth) {
      this.cachedWrappedLines = wrapPlainLines(this.state.text, contentWidth);
      this.cachedWrapText = this.state.text;
      this.cachedWrapWidth = contentWidth;
    }
    const wrapped = this.cachedWrappedLines;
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

export default function uiPolishExtension(pi: ExtensionAPI) {
  let prefs: UiPolishPrefs = loadUiPolishPrefs(defaultPrefsPath(getAgentDir()));
  let gitState: GitHeaderState = { branch: null, dirty: false };
  let thinkingState: ThinkingState = { text: "", streaming: false };
  const thinkingScroll: ThinkingScrollState = {
    offset: 0,
    maxScroll: 0,
    lastTotalLines: 0,
    lastContentWidth: 0,
  };
  let thinkingWidgetMounted = false;
  let fullOverlayOpen = false;
  let activeUiPrompts = 0;
  let activeTui: TUI | undefined;
  let activeThinkingBlockIndex: number | undefined;
  let pendingBlockSeparator = false;
  let thinkingTimer: ReturnType<typeof setInterval> | undefined;
  let requestThinkingRedraw: (() => void) | undefined;
  let requestHeaderRedraw: (() => void) | undefined;
  let unsubscribeFallbackKeys: (() => void) | undefined;
  let lastCtx: ExtensionContext | undefined;

  const resetThinkingScroll = () => {
    thinkingScroll.offset = 0;
    thinkingScroll.maxScroll = 0;
    thinkingScroll.lastTotalLines = 0;
  };

  const resetThinkingStreamTracking = () => {
    activeThinkingBlockIndex = undefined;
    pendingBlockSeparator = false;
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
        activeTui = undefined;
      }
      stopThinkingTimer();
      return;
    }

    if (!thinkingWidgetMounted) {
      ctx.ui.setWidget(
        THINKING_WIDGET_KEY,
        (tui, theme) => {
          activeTui = tui;
          requestThinkingRedraw = () => tui.requestRender();
          return buildThinkingBoxComponent(
            tui,
            theme,
            () => lastCtx ?? ctx,
            () => thinkingState,
            () => prefs.zen,
            thinkingScroll,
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
    resetThinkingStreamTracking();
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

  const quickCommands = (): string[] => {
    const out: string[] = [];
    try {
      const names = new Set((pi.getCommands?.() ?? []).map((c) => c.name));
      for (const candidate of ["pstash", "bloat", "thinkbox", "zen"]) {
        if (names.has(candidate)) out.push(`/${candidate}`);
      }
    } catch {
      // ignore if getCommands unavailable
    }
    if (out.length === 0) out.push("/thinkbox", "/zen");
    return out;
  };

  const installHeader = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    if (!prefs.header) {
      ctx.ui.setHeader(undefined);
      requestHeaderRedraw = undefined;
      return;
    }
    ctx.ui.setHeader((tui, theme) => {
      activeTui = tui;
      requestHeaderRedraw = () => tui.requestRender();
      return buildHeaderComponent(() => lastCtx ?? ctx, theme, () => prefs, () => gitState, quickCommands);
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
  pi.on("session_start", (_event, ctx) => {
    stopThinkingTimer();
    resetThinkingStreamTracking();
    activeUiPrompts = 0;
    fullOverlayOpen = false;
    activeTui = undefined;
    lastCtx = ctx;
    prefs = loadUiPolishPrefs(defaultPrefsPath(getAgentDir()));
    thinkingWidgetMounted = false;
    requestThinkingRedraw = undefined;
    requestHeaderRedraw = undefined;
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
          if (fullOverlayOpen || activeUiPrompts > 0 || activeTui?.hasOverlay?.()) {
            return undefined;
          }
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

  pi.on("ui_prompt_start", () => {
    activeUiPrompts += 1;
  });

  pi.on("ui_prompt_end", () => {
    activeUiPrompts = Math.max(0, activeUiPrompts - 1);
  });

  pi.on("session_tree", (_event, ctx) => {
    lastCtx = ctx;
    hydrateThinkingFromBranch(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    lastCtx = ctx;
    requestHeaderRedraw?.();
    requestThinkingRedraw?.();
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    lastCtx = ctx;
    requestHeaderRedraw?.();
    requestThinkingRedraw?.();
  });

  // Live thinking box stream tracking
  pi.on("message_update", (event, ctx) => {
    lastCtx = ctx;
    if (ctx.mode !== "tui") return;
    const ev = event.assistantMessageEvent;
    if (!ev) return;

    if (ev.type === "thinking_start") {
      if (!thinkingState.streaming) resetThinkingScroll();
      const content = (event.message as { content?: unknown }).content;
      const existing = extractThinkingFromContent(content);
      const currentBlock = Array.isArray(content)
        ? (content[ev.contentIndex] as { thinking?: unknown } | undefined)
        : undefined;
      const currentBlockHasText =
        typeof currentBlock?.thinking === "string" && currentBlock.thinking.trim().length > 0;
      activeThinkingBlockIndex = ev.contentIndex;
      pendingBlockSeparator = existing.length > 0 && !currentBlockHasText;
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
      let nextText: string;
      if (typeof ev.delta === "string" && ev.delta.length > 0) {
        const switchedBlock =
          activeThinkingBlockIndex !== undefined &&
          ev.contentIndex !== activeThinkingBlockIndex &&
          thinkingState.text.length > 0;
        const separator = (pendingBlockSeparator || switchedBlock) && thinkingState.text.length > 0 ? "\n\n" : "";
        pendingBlockSeparator = false;
        activeThinkingBlockIndex = ev.contentIndex;
        nextText = `${thinkingState.text}${separator}${ev.delta}`;
      } else {
        const fromMessage = extractThinkingFromContent((event.message as { content?: unknown }).content);
        nextText = fromMessage || thinkingState.text;
      }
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
      resetThinkingStreamTracking();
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
    lastCtx = ctx;
    if (ctx.mode !== "tui") return;
    const msg = event.message as { role?: string; content?: unknown };
    if (msg.role !== "assistant") return;
    resetThinkingStreamTracking();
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

  pi.on("agent_settled", (_event, ctx) => {
    lastCtx = ctx;
    if (ctx.mode !== "tui") return;
    resetThinkingStreamTracking();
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
      if (nextGit.branch !== gitState.branch || nextGit.dirty !== gitState.dirty) {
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
  pi.registerShortcut("alt+t", {
    description: "Toggle the model thinking box (Alt)",
    handler: toggleShortcutHandler,
  });

  pi.registerShortcut("ctrl+shift+k", {
    description: "Scroll thinking box up",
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
        resetThinkingStreamTracking();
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
    resetThinkingStreamTracking();
    activeUiPrompts = 0;
    fullOverlayOpen = false;
    activeTui = undefined;
    unsubscribeFallbackKeys?.();
    unsubscribeFallbackKeys = undefined;
    thinkingWidgetMounted = false;
    requestThinkingRedraw = undefined;
    requestHeaderRedraw = undefined;
    lastCtx = undefined;
  });
}
