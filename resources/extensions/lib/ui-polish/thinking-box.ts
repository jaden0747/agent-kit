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

export function wrapPlainLines(text: string, width: number): string[] {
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

export function buildThinkingBoxComponent(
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
  let streamingFrame: { clock: GlowClockSnapshot; layout: string; lines: string[] } | undefined;

  return {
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
      const sharedGlow = getPromptGlowState();
      const rows = tui.terminal?.rows || 24;
      const maxBodyLines = isZen() ? 3 : rows <= 20 ? 4 : 6;
      // Pi can render many token deltas between glow ticks. Keep the text,
      // counters and borders on one frame, but never defer layout or scroll changes.
      const clock = state.streaming && sharedGlow?.active ? sharedGlow : undefined;
      const layout = `${width}:${maxBodyLines}:${level}:${state.startedAt}:${scroll.offset}`;
      if (clock && streamingFrame?.clock === clock && streamingFrame.layout === layout) {
        return streamingFrame.lines.slice();
      }
      streamingFrame = undefined;
      const hasText = state.text.trim().length > 0;
      const borderColor = theme.getThinkingBorderColor
        ? theme.getThinkingBorderColor(level)
        : (str: string) => theme.fg("border", str);
      const pad = " ";
      const boxWidth = Math.max(24, width - 2);
      const innerWidth = boxWidth - 2;
      const contentWidth = Math.max(10, innerWidth - 2);
      const totalWidth = Math.max(width, boxWidth + 1);
      const leftCol = 1;
      const rightCol = boxWidth;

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

      const paintGlyph = (glyph: string, col: number, bottom: boolean): string =>
        glowState ? painter.paintText(glyph, glowState, (col + 0.5) / totalWidth, bottom) : borderColor(glyph);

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
      if (clock && hasText) streamingFrame = { clock, layout, lines: out.slice() };

      return out;
    },
  };
}
