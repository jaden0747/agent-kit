import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, rgbColor, visibleWidth } from "@earendil-works/pi-tui";

export type Activity = "BACKGROUND" | "READY" | "THINKING" | "GENERATING" | "TOOLS" | "WAITING" | "ERROR";
type Mode = Activity | "COMPLETE" | "COMPACTING";

// Mirrored color waves move from both edges toward the center every 2.8s.
export function compressionPhase(x: number, now: number) {
  return (1 + Math.abs(2 * x - 1) * 0.8 + (now % 2800) / 2800) % 1;
}
const pulseMs = 900;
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

export function installGlow(ctx: ExtensionContext) {
  if (ctx.mode !== "tui" || ctx.ui.getEditorComponent()) return;
  const { theme } = ctx.ui;
  // Cache terminal-specific colors, not full editor lines (which include live status).
  const ramp = (from: Color, to: Color) => Array.from({ length: 64 }, (_, i) =>
    theme.style("─", { fg: mixColors(from, to, i / 63, "srgb") }));
  const mint = ramp(theme.colors.dim, rgbColor(115, 255, 195));
  const coral = ramp(theme.colors.dim, rgbColor(255, 116, 101));
  const stops = auroraStops;
  const aurora = stops.flatMap((color, i) => ramp(color, stops[(i + 1) % stops.length]!));
  const frames = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
  let submittedAt = -Infinity;
  let word = "";
  function refreshEffort() {
    if (word) ctx.ui.setWorkingMessage(theme.getThinkingBorderColor(ctx.thinkingLevel ?? "off")(word));
  }
  function updateWord() {
    const list = mode === "THINKING" || mode === "GENERATING" || mode === "TOOLS" ? verbs[mode] : undefined;
    if (!list && !word) return;
    if (list) {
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
        for (let i = 0; i < rule.length; i++) result += cell((start + i + 0.5) / width, bottom);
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
      const center = (elapsed % 1800) / 1800 * (word.length + 8) - 4;
      const dotsStart = word.endsWith("...") ? word.length - 3 : word.length;
      const base = ({
        off: theme.colors.thinkingOff, minimal: theme.colors.thinkingMinimal,
        low: theme.colors.thinkingLow, medium: theme.colors.thinkingMedium,
        high: theme.colors.thinkingHigh, xhigh: theme.colors.thinkingXhigh, max: theme.colors.thinkingMax,
      })[ctx.thinkingLevel ?? "off"];
      const shaded = status.replace(word, () => Array.from(word, (char, i) => {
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

  function setMode(next: Mode) {
    if (next === mode) return;
    const continuous = isWorking(mode) && isWorking(next);
    mode = next;
    if (continuous) {
      // Change labels without resetting the aurora or shimmer clock.
      updateWord();
      return;
    }
    clearInterval(timer);
    timer = undefined;
    elapsed = 0;
    updateWord();
    if (mode !== "READY" && mode !== "WAITING") {
      started = performance.now();
      timer = setInterval(() => {
        elapsed = performance.now() - started;
        if ((mode === "COMPLETE" || mode === "ERROR") && elapsed >= pulseMs) setMode("READY");
        else repaint?.();
      }, 50);
      timer.unref();
    }
    repaint?.();
  }
  return Object.assign(setMode, {
    beginPrompt() { submittedAt = performance.now(); },
    refreshEffort,
  });
}
