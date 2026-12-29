import { stripVTControlCharacters } from "node:util";
import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, rgbColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type Activity = "BACKGROUND" | "READY" | "THINKING" | "GENERATING" | "TOOLS" | "WAITING" | "ERROR";
export type GlowMode = Activity | "COMPLETE" | "COMPACTING";
type Mode = GlowMode;

export interface GlowTransitionSnapshot {
  from: GlowMode;
  fromElapsed: number;
  progress: number;
}

export interface GlowClockSnapshot {
  mode: GlowMode;
  started: number;
  elapsed: number;
  active: boolean;
  effortColor?: Color;
  transition?: GlowTransitionSnapshot;
}

export interface GlowPaintOptions {
  y?: number;
  edgeFade?: boolean;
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
const transitionMs = 320;
const pulseTransitionMs = 200;
const RAMP_STEPS = 64;
const DIAGONAL_SLOPE = 0.18;

const verbs = {
  THINKING: ["Pondering", "Musing", "Percolating", "Imagining", "Contemplating", "Noodling"],
  GENERATING: ["Conjuring", "Crafting", "Weaving", "Composing", "Sculpting", "Brewing"],
  TOOLS: ["Tinkering", "Exploring", "Investigating", "Assembling", "Fiddling", "Untangling"],
};

const IGNITION_STAR_FRAMES = ["·", "✢", "✳", "✶", "✻"] as const;
export const STAR_PULSE_FRAMES = ["✽", "✻", "✶", "✳", "✢", "✳", "✶", "✻"] as const;

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const smoothstep = (t: number) => {
  const c = clamp01(t);
  return c * c * (3 - 2 * c);
};
const wave = (cycle: number) => (1 - Math.cos(2 * Math.PI * cycle)) / 2;

// Signed circular delta from comet head in [-0.5, 0.5]:
// d > 0 is ahead of the head (crisp leading edge), d <= 0 is the trailing tail.
function wrappedDelta(position: number, head: number): number {
  return (((position - head) % 1) + 1.5) % 1 - 0.5;
}

function comet(position: number, head: number, leadWidth: number, tailWidth: number): number {
  const d = wrappedDelta(position, head);
  const sigma = d > 0 ? leadWidth : tailWidth;
  return Math.exp(-(d * d) / (2 * sigma * sigma));
}

function edgeWeight(x: number): number {
  const dist = Math.min(x, 1 - x);
  if (dist >= 0.07) return 1;
  return 0.36 + 0.64 * smoothstep(dist / 0.07);
}

export function starSpinnerFrame(elapsedMs: number, sinceSubmitMs?: number): string {
  if (sinceSubmitMs !== undefined && sinceSubmitMs >= 0 && sinceSubmitMs < IGNITION_STAR_FRAMES.length * 90) {
    return IGNITION_STAR_FRAMES[Math.floor(sinceSubmitMs / 90)] ?? "✻";
  }
  const index = Math.floor(Math.max(0, elapsedMs) / 150) % STAR_PULSE_FRAMES.length;
  return STAR_PULSE_FRAMES[index] ?? "✻";
}

export function resolveEffortColor(
  theme: ExtensionContext["ui"]["theme"],
  level: ExtensionContext["thinkingLevel"] | string | undefined,
): Color {
  const colors = theme.colors;
  const key = level ?? "off";
  const byLevel: Record<string, Color | undefined> = {
    off: colors?.thinkingOff,
    minimal: colors?.thinkingMinimal,
    low: colors?.thinkingLow,
    medium: colors?.thinkingMedium,
    high: colors?.thinkingHigh,
    xhigh: colors?.thinkingXhigh,
    max: colors?.thinkingMax,
  };
  return byLevel[key] ?? colors?.accent ?? rgbColor(116, 226, 255);
}

export function paintShimmerText(
  theme: ExtensionContext["ui"]["theme"],
  text: string,
  baseColor: Color,
  elapsedMs: number,
  options: { animateDots?: boolean; periodMs?: number } = {},
): string {
  if (!text) return "";
  if (typeof theme.style !== "function") return theme.fg("accent", text);
  const letters = Array.from(text);
  const period = options.periodMs ?? 1900;
  const center = ((Math.max(0, elapsedMs) % period) / period) * (letters.length + 8) - 4;
  const dotsStart = options.animateDots && text.endsWith("...") ? letters.length - 3 : letters.length;
  const glint = rgbColor(246, 250, 255);
  return letters.map((char, i) => {
    const distance = Math.abs(i - center);
    const glyph = i >= dotsStart ? (distance < 0.65 ? "˙" : distance < 1.65 ? "·" : ".") : char;
    const brightness = Math.exp(-(distance * distance) / 5);
    return theme.style(glyph, { fg: mixColors(baseColor, glint, brightness * 0.82, "srgb") });
  }).join("");
}

export const auroraStops = [
  rgbColor(75, 146, 255), rgbColor(116, 226, 255), rgbColor(132, 116, 255),
  rgbColor(206, 108, 255), rgbColor(255, 109, 175), rgbColor(255, 172, 109),
  rgbColor(255, 132, 167), rgbColor(164, 109, 255),
];

export const appleIntelligenceStops = [
  rgbColor(104, 181, 255), // Sky Blue (#68B5FF)
  rgbColor(141, 153, 255), // Periwinkle (#8D99FF)
  rgbColor(188, 130, 243), // Electric Violet (#BC82F3)
  rgbColor(245, 185, 234), // Iridescent Orchid (#F5B9EA)
  rgbColor(255, 103, 120), // Coral Rose (#FF6778)
  rgbColor(255, 186, 113), // Warm Peach (#FFBA71)
  rgbColor(242, 130, 198), // Magenta Rose (#F282C6)
  rgbColor(166, 126, 255), // Royal Lavender (#A67EFF)
];

const PALETTE_STEPS = 128;

export function isWorkingGlowMode(state: GlowMode): boolean {
  return state === "THINKING" || state === "GENERATING" || state === "TOOLS" || state === "BACKGROUND";
}

function buildSpecularRamp(
  rail: Color,
  accent: Color,
  specular: Color,
  railSpace: "oklch" | "srgb" = "oklch",
): Color[] {
  const pivot = 0.72;
  return Array.from({ length: RAMP_STEPS }, (_, i) => {
    const t = i / (RAMP_STEPS - 1);
    if (t <= pivot) return mixColors(rail, accent, t / pivot, railSpace);
    return mixColors(accent, specular, (t - pivot) / (1 - pivot), "oklch");
  });
}

function buildCyclicPalette(stops: readonly Color[], space: "oklch" | "srgb" = "oklch"): Color[] {
  const count = stops.length;
  return Array.from({ length: PALETTE_STEPS }, (_, i) => {
    const pos = (i / PALETTE_STEPS) * count;
    const idx = Math.floor(pos) % count;
    const next = (idx + 1) % count;
    return mixColors(stops[idx]!, stops[next]!, pos - Math.floor(pos), space);
  });
}

function sampleRamp(ramp: readonly Color[], intensity: number): Color {
  const idx = Math.round(clamp01(intensity) * (ramp.length - 1));
  return ramp[idx]!;
}

function sampleCyclic(palette: readonly Color[], phase: number): Color {
  const wrapped = ((phase % 1) + 1) % 1;
  return palette[Math.floor(wrapped * palette.length) % palette.length]!;
}

// Organic multi-harmonic 2D liquid mesh phase inspired by Apple Intelligence's animated MeshGradient.
function appleMeshPhase(x: number, y: number, elapsedMs: number, periodMs: number): number {
  const t = elapsedMs / periodMs;
  const base = x * 0.85 + y * 0.24 - t;
  const warp1 = 0.085 * Math.sin(2 * Math.PI * (x * 1.4 + y * 0.45 + t * 0.62));
  const warp2 = 0.055 * Math.cos(2 * Math.PI * (x * 2.1 - y * 0.7 - t * 0.43));
  return (((base + warp1 + warp2) % 1) + 1) % 1;
}

function colorKey(color: Color, coarse: boolean): string {
  const c = color as unknown as Record<string, unknown>;
  if (c.kind === "oklch" && typeof c.l === "number" && typeof c.c === "number" && typeof c.h === "number") {
    const lStep = coarse ? 24 : 96;
    const cStep = coarse ? 14 : 56;
    const hStep = coarse ? 14 : 3;
    return `o:${Math.round(c.l * lStep)}:${Math.round(c.c * cStep)}:${Math.round(c.h / hStep)}`;
  }
  if (c.kind === "indexed" && typeof c.index === "number") {
    return `i:${c.index}`;
  }
  const r = typeof c.r === "number" ? c.r : 0;
  const g = typeof c.g === "number" ? c.g : 0;
  const b = typeof c.b === "number" ? c.b : 0;
  const q = coarse ? 10 : 2;
  return `r:${Math.round(r / q)}:${Math.round(g / q)}:${Math.round(b / q)}`;
}

const PEARL = rgbColor(240, 246, 255);
const APPLE_PEARL = rgbColor(250, 244, 255);
const WARM_PEARL = rgbColor(255, 246, 232);
const GENERATING_ACCENT = rgbColor(92, 212, 248);
const GENERATING_TAIL = rgbColor(116, 152, 255);
const TOOLS_AMBER = rgbColor(246, 186, 102);
const TOOLS_TEAL = rgbColor(96, 214, 206);
const BACKGROUND_ACCENT = rgbColor(112, 178, 214);
const MINT = rgbColor(112, 246, 192);
const CORAL = rgbColor(255, 118, 104);

export interface GlowBorderPainter {
  colorAt(state: GlowClockSnapshot, x: number, bottom: boolean, options?: GlowPaintOptions): Color;
  paintText(text: string, state: GlowClockSnapshot, x: number, bottom: boolean, options?: GlowPaintOptions): string;
  paintRule(
    count: number,
    startCol: number,
    totalWidth: number,
    state: GlowClockSnapshot,
    bottom: boolean,
    options?: GlowPaintOptions,
  ): string;
}

function isIdle(mode: GlowMode) {
  return mode === "READY" || mode === "WAITING";
}

export function createGlowBorderPainter(theme: ExtensionContext["ui"]["theme"], env = process.env): GlowBorderPainter {
  // Windows Terminal can render fine gradients. The 30-run cap makes wide borders visibly step.
  const reduceRedraws = Boolean(env.TMUX) ||
    (!env.WT_SESSION && (process.platform === "win32" || process.platform === "linux"));
  const dimColor = theme.colors?.dim ?? theme.colors?.border ?? rgbColor(134, 134, 134);
  const railBase = theme.colors?.borderMuted ?? mixColors(dimColor, rgbColor(36, 38, 44), 0.55, "srgb");

  const applePalette = buildCyclicPalette(appleIntelligenceStops, "oklch");

  const generatingRamp = buildSpecularRamp(
    mixColors(railBase, GENERATING_TAIL, 0.22, "srgb"),
    GENERATING_ACCENT,
    mixColors(GENERATING_ACCENT, PEARL, 0.55, "srgb"),
  );
  const toolsAmberRamp = buildSpecularRamp(
    mixColors(railBase, TOOLS_AMBER, 0.18, "srgb"),
    TOOLS_AMBER,
    mixColors(TOOLS_AMBER, WARM_PEARL, 0.52, "srgb"),
  );
  const toolsTealRamp = buildSpecularRamp(
    mixColors(railBase, TOOLS_TEAL, 0.16, "srgb"),
    TOOLS_TEAL,
    mixColors(TOOLS_TEAL, PEARL, 0.45, "srgb"),
  );
  const backgroundRamp = buildSpecularRamp(
    mixColors(railBase, BACKGROUND_ACCENT, 0.14, "srgb"),
    BACKGROUND_ACCENT,
    mixColors(BACKGROUND_ACCENT, PEARL, 0.35, "srgb"),
  );

  // Cache dynamic effort-tinted ramps so per-frame lookups stay O(1).
  let cachedEffortSource: Color | undefined;
  let cachedIdleRamp: Color[] | undefined;
  let cachedCompleteRamp: Color[] | undefined;
  let cachedErrorRamp: Color[] | undefined;
  let cachedRestColor: Color | undefined;

  const ensureEffortRamps = (effort: Color | undefined) => {
    if (
      effort === cachedEffortSource &&
      cachedIdleRamp &&
      cachedCompleteRamp &&
      cachedErrorRamp &&
      cachedRestColor
    ) {
      return;
    }
    cachedEffortSource = effort;
    const baseRest = effort ? mixColors(railBase, effort, 0.42, "srgb") : mixColors(railBase, dimColor, 0.42, "srgb");
    cachedRestColor = baseRest;

    if (effort) {
      cachedIdleRamp = buildSpecularRamp(
        mixColors(railBase, effort, 0.18, "srgb"),
        effort,
        mixColors(effort, PEARL, 0.4, "srgb"),
      );
    } else {
      cachedIdleRamp = buildSpecularRamp(
        railBase,
        dimColor,
        mixColors(dimColor, PEARL, 0.35, "srgb"),
        "srgb",
      );
    }

    // Use sRGB for cross-hue completion/error sheens so opposite hues never detour through yellow/cyan.
    cachedCompleteRamp = buildSpecularRamp(baseRest, MINT, mixColors(MINT, PEARL, 0.45, "srgb"), "srgb");
    cachedErrorRamp = buildSpecularRamp(baseRest, CORAL, mixColors(CORAL, WARM_PEARL, 0.4, "srgb"), "srgb");
  };

  type PainterState = GlowClockSnapshot & { idleColor?: Color };

  const paintAppleIridescent = (phase: number, presence: number, bloomLift: number, fade: number): Color => {
    const iridescent = sampleCyclic(applePalette, phase);
    const tinted = mixColors(railBase, iridescent, clamp01(presence * fade), "srgb");
    const lift = clamp01(bloomLift * fade);
    return lift > 0.01 ? mixColors(tinted, APPLE_PEARL, lift, "srgb") : tinted;
  };

  const sampleMode = (state: PainterState, x: number, y: number, fade: number): Color => {
    const effort = state.idleColor ?? state.effortColor;
    ensureEffortRamps(effort);
    // Unified 2D diagonal light coordinate: smooth across top, side walls, and bottom without corner snaps.
    const pos = (x + y * DIAGONAL_SLOPE) % 1;

    if (state.mode === "COMPACTING") {
      // Apple Intelligence mirrored inward compression wave converging into a soft center bloom.
      const centerDist = Math.abs(x - 0.5);
      const wavePhase = compressionPhase(clamp01(x + (y - 0.5) * 0.04), state.started + state.elapsed);
      const crest = wave(wavePhase);
      const convergence = Math.exp(-(centerDist * centerDist) / 0.024);
      const presence = 0.62 + 0.38 * crest;
      const bloom = 0.16 * crest + 0.46 * convergence * (0.65 + 0.35 * crest);
      return paintAppleIridescent(wavePhase, presence, bloom, fade);
    }

    if (state.idleColor) {
      const head = (state.elapsed % 4200) / 4200;
      const beam = comet(pos, head, 0.048, 0.16);
      const ambient = 0.08 + 0.05 * wave(pos - head);
      return sampleRamp(cachedIdleRamp!, (ambient + 0.68 * beam) * fade);
    }

    if (state.mode === "THINKING") {
      // Apple Intelligence iridescent liquid mesh glow with soft lavender-pearl bloom.
      const phase = appleMeshPhase(x, y, state.elapsed, 4400);
      const breath = 0.86 + 0.14 * Math.sin((state.elapsed / 2100) * Math.PI * 2);
      const head = (state.elapsed % 3600) / 3600;
      const bloom = comet(pos, head, 0.08, 0.22);
      const glowWave = 0.72 + 0.28 * wave(pos - head);
      return paintAppleIridescent(phase, glowWave * breath, 0.36 * bloom * breath, fade);
    }

    if (state.mode === "GENERATING") {
      const head = (state.elapsed % 2200) / 2200;
      const primary = comet(pos, head, 0.032, 0.155);
      const ambient = 0.12 + 0.08 * wave(pos - head);
      return sampleRamp(generatingRamp, (ambient + 0.88 * primary) * fade);
    }

    if (state.mode === "TOOLS") {
      const head = (state.elapsed % 2600) / 2600;
      const amberBeam = comet(pos, head, 0.034, 0.115);
      const tealBeam = comet(pos, (head + 0.48) % 1, 0.038, 0.11) * 0.62;
      const ambient = 0.1 + 0.07 * wave(pos - head);
      const amberIntensity = (ambient + 0.88 * amberBeam) * fade;
      if (tealBeam > amberBeam * 0.65) {
        const tealColor = sampleRamp(toolsTealRamp, (ambient + 0.82 * tealBeam) * fade);
        const amberColor = sampleRamp(toolsAmberRamp, amberIntensity);
        return mixColors(amberColor, tealColor, clamp01(tealBeam / (tealBeam + amberBeam + 0.08)), "srgb");
      }
      return sampleRamp(toolsAmberRamp, amberIntensity);
    }

    if (state.mode === "BACKGROUND") {
      const head = (state.elapsed % 5200) / 5200;
      const beam = comet(pos, head, 0.06, 0.18);
      const ambient = 0.08 + 0.05 * wave(pos - head);
      return sampleRamp(backgroundRamp, (ambient + 0.52 * beam) * fade);
    }

    if (isIdle(state.mode)) {
      return cachedRestColor!;
    }

    // COMPLETE / ERROR: smooth outward sheen riding on top of the resting border, settling cleanly with zero snap.
    const dist = Math.abs(x - 0.5) + y * 0.06;
    const progress = clamp01((state.elapsed / pulseMs - dist * 0.36) / 0.72);
    const envelope = Math.sin(Math.PI * progress);
    const sheen = envelope * envelope;
    const ramp = state.mode === "ERROR" ? cachedErrorRamp! : cachedCompleteRamp!;
    return sampleRamp(ramp, sheen * fade);
  };

  const colorAt = (state: PainterState, x: number, bottom: boolean, options?: GlowPaintOptions): Color => {
    const clampedX = clamp01(x);
    const y = clamp01(options?.y ?? (bottom ? 1 : 0));
    const fade = options?.edgeFade ? edgeWeight(clampedX) : 1;
    const nextColor = sampleMode(state, clampedX, y, fade);
    const tr = state.transition;
    if (tr && tr.progress < 1) {
      const prevColor = sampleMode(
        {
          ...state,
          mode: tr.from,
          elapsed: tr.fromElapsed,
          idleColor: undefined,
          transition: undefined,
        },
        clampedX,
        y,
        fade,
      );
      return mixColors(prevColor, nextColor, clamp01(tr.progress), "srgb");
    }
    return nextColor;
  };

  const styleFg = (text: string, color: Color): string => {
    if (!text) return "";
    if (typeof theme.style === "function") {
      return theme.style(text, { fg: color });
    }
    return theme.fg("accent", text);
  };

  const paintText = (
    text: string,
    state: PainterState,
    x: number,
    bottom: boolean,
    options?: GlowPaintOptions,
  ): string => {
    if (!text) return "";
    return styleFg(text, colorAt(state, x, bottom, options));
  };

  const paintRule = (
    count: number,
    startCol: number,
    totalWidth: number,
    state: PainterState,
    bottom: boolean,
    options?: GlowPaintOptions,
  ): string => {
    if (count <= 0) return "";
    const width = Math.max(1, totalWidth);
    const runs: Array<{ text: string; color: Color; key: string }> = [];
    for (let i = 0; i < count; i++) {
      const col = startCol + i;
      const color = colorAt(state, (col + 0.5) / width, bottom, options);
      const key = colorKey(color, reduceRedraws);
      const prev = runs[runs.length - 1];
      if (prev && prev.key === key) {
        prev.text += "─";
      } else {
        runs.push({ text: "─", color, key });
      }
    }
    if (reduceRedraws && runs.length > 30) {
      const stride = Math.ceil(runs.length / 30);
      let out = "";
      for (let i = 0; i < runs.length; i += stride) {
        const end = Math.min(runs.length, i + stride);
        const mid = runs[i + Math.floor((end - i) / 2)]!;
        let text = "";
        for (let j = i; j < end; j++) text += runs[j]!.text;
        out += styleFg(text, mid.color);
      }
      return out;
    }
    let out = "";
    for (const run of runs) out += styleFg(run.text, run.color);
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
  const effortColor = () => resolveEffortColor(theme, ctx.thinkingLevel);
  const painter = createGlowBorderPainter(theme);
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
  let transition: { from: GlowMode; fromElapsed: number; startedAt: number; duration: number } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let repaint: (() => void) | undefined;
  let insertMode = false;

  function activeTransition(now: number): GlowTransitionSnapshot | undefined {
    if (!transition) return undefined;
    const dt = now - transition.startedAt;
    if (dt >= transition.duration) {
      transition = undefined;
      return undefined;
    }
    return {
      from: transition.from,
      fromElapsed: transition.fromElapsed + Math.max(0, dt),
      progress: smoothstep(dt / transition.duration),
    };
  }

  function currentSnapshot(): GlowClockSnapshot {
    // The idle wave drives only the editor, never the shared working clock.
    const active = !isIdle(mode) && Boolean(timer);
    return {
      mode,
      started,
      elapsed,
      active,
      effortColor: effortColor(),
      transition: active ? activeTransition(performance.now()) : undefined,
    };
  }

  function publishGlowState() {
    setSharedGlowState(currentSnapshot());
  }
  publishGlowState();

  class GlowEditor extends CustomEditor {
    private glow(line: string, width: number, bottom: boolean): string {
      if (!timer || width <= 0) return line;
      const snapshot = isIdle(mode)
        ? { ...currentSnapshot(), elapsed: performance.now(), idleColor: effortColor(), transition: undefined }
        : currentSnapshot();
      // Keep Pi's spinner, status and scroll labels in place.
      return line.replace(/─+/g, (rule, offset) => {
        const start = visibleWidth(line.slice(0, offset));
        return painter.paintRule(rule.length, start, width, snapshot, bottom, { edgeFade: true });
      });
    }

    protected override renderTopBorder(width: number, hidden: number) {
      const line = super.renderTopBorder(width, hidden);
      if (!word) return this.glow(line, width, false);
      const now = performance.now();
      const base = effortColor();
      const glyph = starSpinnerFrame(elapsed, now - submittedAt);
      const starPulse = wave((elapsed % 1200) / 1200);
      const starColor = (mode === "THINKING" || mode === "COMPACTING") && timer
        ? mixColors(painter.colorAt(currentSnapshot(), 0.04, false), APPLE_PEARL, 0.28 + 0.42 * starPulse, "srgb")
        : mixColors(base, PEARL, 0.25 + 0.55 * starPulse, "srgb");
      const styledStar = typeof theme.style === "function"
        ? theme.style(glyph, { fg: starColor })
        : theme.getThinkingBorderColor(ctx.thinkingLevel ?? "off")(glyph);
      const status = line.replace("✻", () => styledStar);
      const shaded = status.replace(word, () =>
        paintShimmerText(theme, word, base, elapsed, { animateDots: true, periodMs: 1900 }),
      );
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

  function syncTimer() {
    if (isIdle(mode) && !insertMode) {
      clearInterval(timer);
      timer = undefined;
      return;
    }
    if (timer) return;
    timer = setInterval(() => {
      if (isIdle(mode)) return repaint?.();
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
    const prevMode = mode;
    const prevElapsed = elapsed;
    const now = performance.now();
    const continuous = isWorkingGlowMode(prevMode) && isWorkingGlowMode(next);
    mode = next;
    if (!isIdle(next)) {
      transition = {
        from: prevMode,
        fromElapsed: prevElapsed,
        startedAt: now,
        duration: next === "COMPLETE" || next === "ERROR" ? pulseTransitionMs : transitionMs,
      };
    } else {
      transition = undefined;
    }
    if (continuous) {
      // Change labels and crossfade palettes without resetting the motion clock.
      publishGlowState();
      updateWord();
      return;
    }
    elapsed = 0;
    updateWord();
    started = isIdle(mode) ? 0 : now;
    syncTimer();
    publishGlowState();
    repaint?.();
  }
  return Object.assign(setMode, {
    setFps(next: number) {
      if (fps === next) return;
      fps = next;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
        syncTimer();
      }
    },
    beginPrompt() { submittedAt = performance.now(); },
    setInsertMode(enabled: boolean) {
      if (enabled === insertMode) return false;
      insertMode = enabled;
      if (!isIdle(mode)) return false;
      syncTimer();
      repaint?.();
      return Boolean(repaint);
    },
    dispose() {
      insertMode = false;
      transition = undefined;
      setMode("READY");
      syncTimer();
      repaint = undefined;
    },
    setToolLabel(label: string) {
      if (toolLabel === label) return;
      toolLabel = label;
      if (mode === "TOOLS" && label) updateWord();
    },
    refreshEffort,
  });
}
