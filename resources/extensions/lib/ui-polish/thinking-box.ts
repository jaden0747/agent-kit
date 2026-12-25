import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  createGlowBorderPainter,
  getPromptGlowState,
  paintShimmerText,
  resolveEffortColor,
  starSpinnerFrame,
  type GlowClockSnapshot,
} from "../prompt-glow.ts";
import {
  formatDuration,
  formatThinkingTokens,
  getThinkboxShortcutConfig,
  sanitizeMultiline,
  sliceThinkingWindow,
} from "../ui-polish.ts";

export interface ThinkingState {
  text: string;
  streaming: boolean;
  startedAt?: number;
  durationMs?: number;
}

export interface ThinkingScrollState {
  offset: number;
  maxScroll: number;
  lastTotalLines: number;
  lastContentWidth: number;
}

export function wrapPlainLines(text: string, width: number, starts?: number[]): string[] {
  const wrapped: string[] = [];
  let base = 0;
  for (const raw of sanitizeMultiline(text).split("\n")) {
    if (!raw) {
      starts?.push(base++);
      wrapped.push("");
      continue;
    }
    const chunks = wrapTextWithAnsi(raw, Math.max(8, width));
    let cursor = 0;
    for (const chunk of chunks.length ? chunks : [""]) {
      const pos = Math.max(cursor, raw.indexOf(chunk, cursor));
      starts?.push(base + pos);
      cursor = pos + chunk.length;
      wrapped.push(chunk);
    }
    base += raw.length + 1;
  }
  return wrapped;
}

export function buildThinkingBoxComponent(
  tui: TUI,
  theme: Theme,
  getCtx: () => ExtensionContext,
  getState: () => ThinkingState,
  isZen: () => boolean,
  scroll: ThinkingScrollState,
  onOpenFull: () => void,
  getTasks: () => string[] = () => [],
  showThinking: () => boolean = () => true,
): Component {
  const painter = createGlowBorderPainter(theme);
  let cachedWrapText: string | undefined;
  let cachedWrapWidth = -1;
  let cachedWrappedLines: string[] = [];
  let starts: number[] = [];
  let pausedSource: number | undefined;
  let previousLimit = 0;
  let minBody = 0;
  let streamingFrame: { clock: GlowClockSnapshot; layout: string; lines: string[] } | undefined;

  let taskWidth = 0;
  let canvasWidth = 0;
  let taskHeight = 0;
  let taskStart = 0;
  let lastTasks: string[] | undefined;
  let bodyLimit = 6;
  let sharedGlow: GlowClockSnapshot | undefined;

  const thinking: Component = {
    invalidate() {
      cachedWrapText = undefined;
      streamingFrame = undefined;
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
      const level = getCtx().thinkingLevel ?? "off";
      const maxBodyLines = bodyLimit;
      // Pi can render many token deltas between glow ticks. Keep the text,
      // counters and borders on one frame, but never defer layout or scroll changes.
      const clock = state.streaming && sharedGlow?.active ? sharedGlow : undefined;
      const layout = `${canvasWidth}:${width}:${maxBodyLines}:${minBody}:${level}:${state.startedAt}:${scroll.offset}`;
      if (clock && streamingFrame?.clock === clock && streamingFrame.layout === layout) {
        return streamingFrame.lines.slice();
      }
      streamingFrame = undefined;
      const hasText = state.text.trim().length > 0;
      const borderColor = theme.getThinkingBorderColor
        ? theme.getThinkingBorderColor(level)
        : (str: string) => theme.fg("border", str);
      const pad = " ";
      const boxWidth = width - 2;
      const innerWidth = boxWidth - 2;
      const contentWidth = innerWidth - 2;
      const totalWidth = canvasWidth;
      const origin = canvasWidth - width;
      const leftCol = 1;
      const rightCol = boxWidth;

      const glowState = sharedGlow?.active ? sharedGlow : undefined;

      const paintGlyph = (glyph: string, col: number, bottom: boolean, y?: number): string =>
        glowState
          ? painter.paintText(
              glyph,
              glowState,
              (origin + col + 0.5) / totalWidth,
              bottom,
              y !== undefined ? { y } : undefined,
            )
          : borderColor(glyph);

      const paintRule = (count: number, startCol: number, bottom: boolean): string =>
        glowState
          ? painter.paintRule(count, origin + startCol, totalWidth, glowState, bottom)
          : borderColor("─".repeat(Math.max(0, count)));

      const frameRow = (body: string, y: number): string => {
        const clipped = truncateToWidth(body, contentWidth, "…");
        const fill = Math.max(0, contentWidth - visibleWidth(clipped));
        const leftWall = paintGlyph("│", leftCol, false, y);
        const rightWall = paintGlyph("│", rightCol, false, y);
        return `${pad}${leftWall} ${clipped}${" ".repeat(fill)} ${rightWall}`;
      };

      const elapsedMs = state.streaming && state.startedAt != null
        ? Math.max(0, Date.now() - state.startedAt)
        : state.durationMs;
      const elapsedStr = formatDuration(elapsedMs);
      const tokStr = formatThinkingTokens(state.text);
      const levelStr = level && level !== "off" ? ` · ${level}` : "";

      const spinnerClock = glowState ? glowState.elapsed : Date.now();
      const spinner = state.streaming ? starSpinnerFrame(spinnerClock) : "✦";
      const headingWord = state.streaming ? "Thinking" : hasText ? "Thought" : "Thinking";
      const headingText = `${spinner} ${headingWord}`;
      const styledHeading = state.streaming
        ? paintShimmerText(theme, headingText, resolveEffortColor(theme, level), spinnerClock, { periodMs: 2100 })
        : borderColor(headingText);
      const leftTitle = ` ${styledHeading}${levelStr ? theme.fg("dim", levelStr) : ""} `;
      const metaParts = [tokStr, elapsedStr].filter(Boolean);
      const rightTitle = metaParts.length > 0 ? ` ${theme.fg("dim", metaParts.join(" · "))} ` : "";

      const leftTitleWidth = visibleWidth(leftTitle);
      const rightTitleWidth = visibleWidth(rightTitle);
      const topFill = Math.max(1, innerWidth - leftTitleWidth - rightTitleWidth - 2);
      const topLine =
        leftTitleWidth + rightTitleWidth + 3 <= innerWidth
          ? `${pad}${paintGlyph("╭", leftCol, false)}${paintRule(1, 2, false)}${leftTitle}${paintRule(topFill, 3 + leftTitleWidth, false)}${rightTitle}${paintRule(1, 3 + leftTitleWidth + topFill + rightTitleWidth, false)}${paintGlyph("╮", rightCol, false)}`
          : `${pad}${paintGlyph("╭", leftCol, false)}${paintRule(innerWidth, 2, false)}${paintGlyph("╮", rightCol, false)}`;

      const bodyRows: string[] = [];
      let hintCandidates: string[];

      const { toggleHint, scrollHint } = getThinkboxShortcutConfig();

      if (!hasText) {
        pausedSource = undefined;
        scroll.offset = 0;
        scroll.maxScroll = 0;
        scroll.lastTotalLines = 0;
        scroll.lastContentWidth = contentWidth;
        bodyRows.push(
          theme.fg(
            "dim",
            state.streaming ? "Waiting for thoughts…" : "Idle — model thinking will stream here.",
          ),
        );
        hintCandidates = [`${toggleHint} hide`];
      } else {
        if (cachedWrapText !== state.text || cachedWrapWidth !== contentWidth) {
          starts = [];
          cachedWrappedLines = wrapPlainLines(state.text, contentWidth, starts);
          cachedWrapText = state.text;
          cachedWrapWidth = contentWidth;
        }
        const wrapped = cachedWrappedLines;

        // Keep the user's scrolled reading position rock-steady as new lines stream in.
        const reflow = scroll.lastContentWidth !== contentWidth || previousLimit !== maxBodyLines;
        if (scroll.offset > 0 && reflow && pausedSource !== undefined) {
          const anchor = pausedSource;
          const top = Math.max(0, starts.findLastIndex(pos => pos <= anchor));
          scroll.offset = Math.max(0, wrapped.length - maxBodyLines - top);
        } else if (
          scroll.offset > 0 &&
          scroll.lastContentWidth === contentWidth &&
          scroll.lastTotalLines > 0 &&
          wrapped.length > scroll.lastTotalLines
        ) {
          scroll.offset += wrapped.length - scroll.lastTotalLines;
        }

        const slice = sliceThinkingWindow(wrapped, maxBodyLines, scroll.offset);
        previousLimit = maxBodyLines;
        pausedSource = slice.scrollFromBottom ? starts[slice.startLine - 1] : undefined;
        scroll.offset = slice.scrollFromBottom;
        scroll.maxScroll = slice.maxScroll;
        scroll.lastTotalLines = slice.totalLines;
        scroll.lastContentWidth = contentWidth;

        for (const line of slice.lines) {
          bodyRows.push(theme.fg("thinkingText", line));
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

      while (bodyRows.length < minBody) bodyRows.push("");
      const out = [topLine];
      for (let i = 0; i < bodyRows.length; i++) {
        out.push(frameRow(bodyRows[i]!, (i + 1) / (bodyRows.length + 1)));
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
      if (clock && hasText) streamingFrame = { clock, layout, lines: out.slice() };

      return out;
    },
  };

  function renderTasks(tasks: string[], height: number): string[] {
    const inner = taskWidth - 4;
    const done = tasks.filter(t => /^\[x\]/i.test(t)).length;
    const active = tasks.findIndex(t => t.startsWith("[>]"));
    const focus = active >= 0 ? active : tasks.findIndex(t => !/^\[x\]/i.test(t));
    const maxStart = Math.max(0, tasks.length - height);
    if (tasks !== lastTasks || taskHeight !== height + 2) {
      taskStart = Math.min(maxStart, Math.max(0, focus - Math.floor(height / 2)));
      lastTasks = tasks;
    }
    taskHeight = height + 2;
    const clock = sharedGlow?.active ? sharedGlow : undefined;
    const border = theme.getThinkingBorderColor(getCtx().thinkingLevel ?? "off");
    const paint = (text: string, col: number, bottom = false, y?: number) =>
      clock
        ? painter.paintText(text, clock, (col + 0.5) / canvasWidth, bottom, y !== undefined ? { y } : undefined)
        : border(text);
    const edge = (title: string, bottom = false) => {
      const label = visibleWidth(title) <= inner - 2 ? title : "";
      const count = inner - visibleWidth(label) - 1;
      const rule = clock ? painter.paintRule(count, 3 + visibleWidth(label), canvasWidth, clock, bottom)
        : border("─".repeat(count));
      return " " + paint(bottom ? "╰" : "╭", 1, bottom) + paint("─", 2, bottom)
        + Array.from(label, (ch, i) => paint(ch, i + 3, bottom)).join("") + rule
        + paint(bottom ? "╯" : "╮", taskWidth - 2, bottom);
    };
    const lines = [edge(` Tasks ${done}/${tasks.length} `)];
    for (let i = 0; i < height; i++) {
      const y = (i + 1) / (height + 1);
      const task = tasks[taskStart + i];
      const complete = /^\[x\]/i.test(task ?? "");
      const current = taskStart + i === active;
      const icon = complete ? theme.fg("success", "✓") : current ? theme.fg("accent", "❯") : theme.fg("muted", "○");
      const text = truncateToWidth(task?.replace(/^\[[ x>]\]\s*/i, "") ?? "", inner - 4, "…");
      const body = task ? ` ${icon} ${theme.fg(complete ? "dim" : current ? "accent" : "text", text)}` : "";
      lines.push(" " + paint("│", 1, false, y) + body + " ".repeat(Math.max(0, inner - visibleWidth(body))) + paint("│", taskWidth - 2, false, y));
    }
    const percent = Math.round(done * 100 / tasks.length);
    lines.push(edge(maxStart ? ` ${percent}% · ${taskStart + 1}–${taskStart + height}/${tasks.length} ` : ` ${percent}% complete `, true));
    return lines;
  }

  return {
    invalidate() { thinking.invalidate(); },
    handleMouse(event) {
      if (taskWidth && event.x < taskWidth && event.y < taskHeight) {
        if (event.type !== "wheel") return undefined;
        const max = Math.max(0, getTasks().length - taskHeight + 2);
        if (!max) return undefined;
        taskStart = Math.max(0, Math.min(max, taskStart + Math.round(event.wheelDelta ?? 0)));
        tui.requestRender();
        return { handled: true };
      }
      if (showThinking()) return thinking.handleMouse?.(event);
      return undefined;
    },
    render(width) {
      canvasWidth = width;
      const tasks = getTasks();
      const show = showThinking();
      const split = show && tasks.length > 0 && width >= 80;
      taskWidth = tasks.length ? split ? Math.round(width * 0.3) : width : 0;
      if (width < 14) return [truncateToWidth(tasks.length ? "Tasks" : "Thinking", width, "")];
      const rows = tui.terminal?.rows || 24;
      const limit = Math.max(1, Math.min(isZen() ? 3 : rows <= 20 ? 4 : 6, rows - 9));
      const stacked = show && tasks.length > 0 && !split;
      const taskLimit = Math.min(tasks.length, stacked ? Math.max(1, Math.floor(limit / 2)) : limit);
      bodyLimit = stacked ? Math.max(1, limit - taskLimit) : limit;
      minBody = split ? taskLimit : 0;
      sharedGlow = getPromptGlowState();
      if (!sharedGlow && show && getState().streaming) {
        const now = Date.now();
        const started = getState().startedAt ?? now;
        sharedGlow = { mode: "THINKING", started, elapsed: Math.max(0, now - started), active: true };
      }
      const right = show ? thinking.render(width - (split ? taskWidth : 0)) : [];
      if (!tasks.length) return right;
      const left = renderTasks(tasks, split ? right.length - 2 : taskLimit);
      if (!split) return [...left, ...right];
      return left.map((line, i) => line + " " + right[i]);
    },
  };
}
