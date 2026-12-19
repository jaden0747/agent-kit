import { stripVTControlCharacters } from "node:util";
import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, rgbColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type Activity = "BACKGROUND" | "READY" | "THINKING" | "GENERATING" | "TOOLS" | "WAITING" | "ERROR";
export type GlowMode = Activity | "COMPLETE" | "COMPACTING";
type Mode = GlowMode;

export interface GlowClockSnapshot {
  mode: GlowMode;
  started: number;
  elapsed: number;
  active: boolean;
}

const GLOW_STATE_SYMBOL = Symbol.for("agent-kit.promptGlowState");

function setSharedGlowState(snapshot: GlowClockSnapshot | undefined): void {
  (globalThis as Record<symbol, GlowClockSnapshot | undefined>)[GLOW_STATE_SYMBOL] = snapshot;
}

export function getPromptGlowState(): GlowClockSnapshot | undefined {
  return (globalThis as Record<symbol, GlowClockSnapshot | undefined>)[GLOW_STATE_SYMBOL];
}

// Mirrored color waves move from both edges toward the center every 2.8s.
export function compressionPhase(x: number, now: number) {
  return (1 + Math.abs(2 * x - 1) * 0.8 + (now % 2800) / 2800) % 1;
}
const pulseMs = 900;
const reduceRedraws = process.platform === "win32" || process.platform === "linux" || Boolean(process.env.TMUX);
const verbs = {
  THINKING: ["Pondering", "Musing", "Percolating", "Imagining", "Contemplating", "Noodling"],
  GENERATING: ["Conjuring", "Crafting", "Weaving", "Composing", "Sculpting", "Brewing"],
  TOOLS: ["Tinkering", "Exploring", "Investigating", "Assembling", "Fiddling", "Untangling"],
};
const wave = (cycle: number) => (1 - Math.cos(2 * Math.PI * cycle)) / 2;

export const auroraStops = [
  rgbColor(75, 146, 255), rgbColor(116, 226, 255), rgbColor(132, 116, 255),
  rgbColor(206, 108, 255), rgbColor(255, 109, 175), rgbColor(255, 172, 109),
  rgbColor(255, 132, 167), rgbColor(164, 109, 255),
];

export function isWorkingGlowMode(state: GlowMode): boolean {
  return state === "THINKING" || state === "GENERATING" || state === "TOOLS" || state === "BACKGROUND";
}

function buildColorRamp(from: Color, to: Color): Color[] {
  return Array.from({ length: 64 }, (_, i) => mixColors(from, to, i / 63, "srgb"));
}

const auroraPalette: Color[] = auroraStops.flatMap((color, i) =>
  buildColorRamp(color, auroraStops[(i + 1) % auroraStops.length]!),
);

export interface GlowBorderPainter {
  colorAt(state: GlowClockSnapshot, x: number, bottom: boolean): Color;
  paintText(text: string, state: GlowClockSnapshot, x: number, bottom: boolean): string;
  paintRule(count: number, startCol: number, totalWidth: number, state: GlowClockSnapshot, bottom: boolean): string;
}

export function createGlowBorderPainter(theme: ExtensionContext["ui"]["theme"]): GlowBorderPainter {
  const dimColor = theme.colors?.dim ?? rgbColor(134, 134, 134);
  const mintPalette = buildColorRamp(dimColor, rgbColor(115, 255, 195));
  const coralPalette = buildColorRamp(dimColor, rgbColor(255, 116, 101));

  const colorAt = (state: GlowClockSnapshot, x: number, bottom: boolean): Color => {
    const clampedX = Math.max(0, Math.min(1, x));
    if (state.mode === "COMPACTING") {
      const idx = Math.min(
        auroraPalette.length - 1,
        Math.max(0, Math.floor(compressionPhase(clampedX, state.started + state.elapsed) * auroraPalette.length)),
      );
      return auroraPalette[idx]!;
    }
    const position = bottom ? 1 - clampedX / 2 : clampedX / 2;
    if (isWorkingGlowMode(state.mode)) {
      const phase = (position + 1 - (state.elapsed % 6000) / 6000) % 1;
      const idx = Math.min(auroraPalette.length - 1, Math.max(0, Math.floor(phase * auroraPalette.length)));
      return auroraPalette[idx]!;
    }
    const pulse = state.mode === "ERROR" ? coralPalette : mintPalette;
    const progress = Math.max(0, (state.elapsed / pulseMs - Math.abs(clampedX - 0.5) * 0.4) / 0.8);
    return pulse[Math.round(63 * wave(Math.min(1, progress)))]!;
  };

  const paintText = (text: string, state: GlowClockSnapshot, x: number, bottom: boolean): string => {
    if (!text) return "";
    if (typeof theme.style === "function") {
      return theme.style(text, { fg: colorAt(state, x, bottom) });
    }
    return theme.fg("accent", text);
  };

  const paintRule = (
    count: number,
    startCol: number,
    totalWidth: number,
    state: GlowClockSnapshot,
    bottom: boolean,
  ): string => {
    if (count <= 0) return "";
    const width = Math.max(1, totalWidth);
    const step = reduceRedraws ? Math.ceil(width / 32) : 1;
    let out = "";
    for (let col = startCol; col < startCol + count;) {
      const left = col - (col % step);
      const right = Math.min(left + step, width);
      const run = Math.min(left + step - col, startCol + count - col);
      out += paintText("─".repeat(run), state, (left + right) / (2 * width), bottom);
      col += run;
    }
    return out;
  };

  return { colorAt, paintText, paintRule };
}

// Keep raw arguments, commands and directory names out of the prompt border.
export function toolActivity(name: string, args?: { path?: unknown; command?: unknown }) {
  const action = name === "read" ? "Reading" : name === "write" ? "Writing" : name === "edit" ? "Editing" : undefined;
  if (action) {
    const file = typeof args?.path === "string" ? stripVTControlCharacters(args.path).split(/[\\/]/).pop()?.normalize().replace(/[^\p{L}\p{N} ._()-]/gu, "").trim() : "";
    // truncateToWidth inserts ANSI resets; never animate those as individual characters.
    return `${action} ${file ? stripVTControlCharacters(truncateToWidth(file, 26, "…")) : "file"}`;
  }
  if (name === "bash" || name === "powershell") {
    const cmd = typeof args?.command === "string" ? args.command.trim() : "";
    if (/^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|vitest|jest)|(?:npx )?(?:vitest|jest|pytest)|python3? -m pytest|(?:go|cargo|dotnet) test|node --test)\b/.test(cmd)) return "Running tests";
    if (/^git (?:status|diff|log|show)\b/.test(cmd)) return "Checking Git";
    if (/^(?:rg|grep|find|fd)\b/.test(cmd)) return "Searching files";
    if (/^(?:(?:npm|pnpm|yarn|bun)(?: run)?|cargo|go|dotnet) build\b/.test(cmd)) return "Building project";
    return "Running command";
  }
  if (name === "grep" || name === "find") return "Searching files";
  if (name === "ls") return "Listing files";
  if (name === "subagent") return "Delegating";
  return "Running tool";
}

export function installGlow(ctx: ExtensionContext, fps: number) {
  if (ctx.mode !== "tui" || ctx.ui.getEditorComponent()) return;
  const { theme } = ctx.ui;
  // Cache terminal-specific colors, not full editor lines (which include live status).
  const ramp = (from: Color, to: Color) => Array.from({ length: 64 }, (_, i) =>
    theme.style("─", { fg: mixColors(from, to, i / 63, "srgb") }));
  const dimColor = theme.colors.dim ?? theme.colors.border ?? rgbColor(120, 120, 120);
  const mint = ramp(dimColor, rgbColor(115, 255, 195));
  const coral = ramp(dimColor, rgbColor(255, 116, 101));
  const stops = auroraStops;
  const aurora = stops.flatMap((color, i) => ramp(color, stops[(i + 1) % stops.length]!));
  const frames = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
  let submittedAt = -Infinity;
  let word = "";
  let toolLabel = "";
  function refreshEffort() {
    if (word) ctx.ui.setWorkingMessage(theme.getThinkingBorderColor(ctx.thinkingLevel ?? "off")(word));
  }
  function updateWord() {
    const list = mode === "THINKING" || mode === "GENERATING" || mode === "TOOLS" ? verbs[mode] : undefined;
    if (!list && !word) return;
    if (mode === "TOOLS" && toolLabel) word = `${toolLabel}...`;
    else if (list) {
      const choices = list.filter(verb => `${verb}...` !== word);
      word = choices[Math.floor(Math.random() * choices.length)] + "...";
    } else word = "";
    if (word) refreshEffort();
    else ctx.ui.setWorkingMessage();
  }
  let mode: Mode = "READY";
  let started = 0;
  let elapsed = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let repaint: (() => void) | undefined;

  function publishGlowState() {
    setSharedGlowState({ mode, started, elapsed, active: Boolean(timer) });
  }
  publishGlowState();

  function cell(x: number, bottom: boolean) {
    if (mode === "COMPACTING") {
      return aurora[Math.floor(compressionPhase(x, started + elapsed) * aurora.length)]!;
    }
    const position = bottom ? 1 - x / 2 : x / 2;
    if (isWorking(mode)) {
      const phase = (position + 1 - (elapsed % 6000) / 6000) % 1;
      return aurora[Math.floor(phase * aurora.length)]!;
    }
    const pulse = mode === "ERROR" ? coral : mint;
    const progress = Math.max(0, (elapsed / pulseMs - Math.abs(x - 0.5) * 0.4) / 0.8);
    return pulse[Math.round(63 * wave(Math.min(1, progress)))]!;
  }

  class GlowEditor extends CustomEditor {
    private glow(line: string, width: number, bottom: boolean): string {
      if (!timer || width <= 0) return line;
      // Keep Pi's spinner, status and scroll labels in place.
      return line.replace(/─+/g, (rule, offset) => {
        const start = visibleWidth(line.slice(0, offset));
        let result = "";
        // Limit terminal output. Anchor color runs to columns so
        // changing status labels don't shift the rest of the gradient.
        const step = reduceRedraws ? Math.ceil(width / 32) : 1;
        for (let col = start; col < start + rule.length;) {
          const left = col - col % step;
          const right = Math.min(left + step, width);
          const count = Math.min(left + step - col, start + rule.length - col);
          const color = cell((left + right) / (2 * width), bottom);
          result += count === 1 ? color : color.replace("─", "─".repeat(count));
          col += count;
        }
        return result;
      });
    }

    protected override renderTopBorder(width: number, hidden: number) {
      const line = super.renderTopBorder(width, hidden);
      if (!word) return this.glow(line, width, false);
      // Reuse the glow clock; native Pi has a static star, not a looping loader.
      const index = Math.floor((performance.now() - submittedAt) / 100);
      const effort = theme.getThinkingBorderColor(ctx.thinkingLevel ?? "off");
      const status = line.replace("✻", () => effort(frames[index] ?? "✻"));
      // Sweep a soft highlight across the word and lift the trailing dots like a wave.
      const letters = Array.from(word);
      const center = (elapsed % 1800) / 1800 * (letters.length + 8) - 4;
      const dotsStart = word.endsWith("...") ? letters.length - 3 : letters.length;
      const base = ({
        off: theme.colors.thinkingOff, minimal: theme.colors.thinkingMinimal,
        low: theme.colors.thinkingLow, medium: theme.colors.thinkingMedium,
        high: theme.colors.thinkingHigh, xhigh: theme.colors.thinkingXhigh, max: theme.colors.thinkingMax,
      })[ctx.thinkingLevel ?? "off"] ?? theme.colors.accent ?? rgbColor(116, 226, 255);
      const shaded = status.replace(word, () => letters.map((char, i) => {
        const distance = Math.abs(i - center);
        const glyph = i >= dotsStart ? (distance < 0.65 ? "˙" : distance < 1.65 ? "·" : ".") : char;
        const brightness = Math.exp(-(distance ** 2) / 5);
        return theme.style(glyph, { fg: mixColors(base, rgbColor(255, 255, 255), brightness * 0.85, "srgb") });
      }).join(""));
      return this.glow(shaded, width, false);
    }

    protected override renderBottomBorder(width: number, hidden: number) {
      return this.glow(super.renderBottomBorder(width, hidden), width, true);
    }
  }

  ctx.ui.setEditorComponent((tui, theme, kb) => {
    repaint = () => tui.requestRender();
    return new GlowEditor(tui, theme, kb, { embedWorkingStatus: true });
  });

  function isWorking(state: Mode) {
    return state === "THINKING" || state === "GENERATING" || state === "TOOLS" || state === "BACKGROUND";
  }

  function startTimer() {
    timer = setInterval(() => {
      elapsed = performance.now() - started;
      if ((mode === "COMPLETE" || mode === "ERROR") && elapsed >= pulseMs) {
        setMode("READY");
      } else {
        publishGlowState();
        repaint?.();
      }
    }, 1000 / fps);
    timer.unref();
  }

  function setMode(next: Mode) {
    if (next === mode) return;
    const continuous = isWorking(mode) && isWorking(next);
    mode = next;
    if (continuous) {
      // Change labels without resetting the aurora or shimmer clock.
      publishGlowState();
      updateWord();
      return;
    }
    clearInterval(timer);
    timer = undefined;
    elapsed = 0;
    updateWord();
    if (mode !== "READY" && mode !== "WAITING") {
      started = performance.now();
      startTimer();
    }
    publishGlowState();
    repaint?.();
  }
  return Object.assign(setMode, {
    setFps(next: number) {
      if (fps === next) return;
      fps = next;
      if (timer) {
        clearInterval(timer);
        startTimer();
      }
    },
    beginPrompt() { submittedAt = performance.now(); },
    setToolLabel(label: string) {
      if (toolLabel === label) return;
      toolLabel = label;
      if (mode === "TOOLS" && label) updateWord();
    },
    refreshEffort,
  });
}
