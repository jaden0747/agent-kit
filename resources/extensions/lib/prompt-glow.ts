import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, rgbColor, visibleWidth } from "@earendil-works/pi-tui";

export type Activity = "READY" | "THINKING" | "GENERATING" | "TOOLS" | "WAITING" | "ERROR";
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
  const violet = ramp(rgbColor(91, 72, 149), rgbColor(220, 177, 255));
  const cyan = ramp(rgbColor(43, 108, 157), rgbColor(143, 255, 254));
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
      const choices = list.filter(verb => `${verb}…` !== word);
      word = choices[Math.floor(Math.random() * choices.length)] + "…";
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
    if (mode === "GENERATING") {
      const phase = (position + 1 - (elapsed % 6000) / 6000) % 1;
      return aurora[Math.floor(phase * aurora.length)]!;
    }
    if (mode === "TOOLS") {
      return cyan[Math.round(63 * wave(position - elapsed / 2300 + 0.5) ** 6)]!;
    }
    if (mode === "THINKING") {
      return violet[Math.round(42 * wave(elapsed / 2800) + 21 * wave(x))]!;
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
      return this.glow(line.replace("✻", () => effort(frames[index] ?? "✻")), width, false);
    }

    protected override renderBottomBorder(width: number, hidden: number) {
      return this.glow(super.renderBottomBorder(width, hidden), width, true);
    }
  }

  ctx.ui.setEditorComponent((tui, theme, kb) => {
    repaint = () => tui.requestRender();
    return new GlowEditor(tui, theme, kb, { embedWorkingStatus: true });
  });

  function setMode(next: Mode) {
    if (next === mode) return;
    mode = next;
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
