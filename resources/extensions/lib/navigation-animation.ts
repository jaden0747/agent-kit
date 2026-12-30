import { truncateToWidth } from "@earendil-works/pi-tui";

export interface RepairActivityView {
  provider: "crg" | "graphify";
  mode: "build" | "update" | "rebuild";
  cwd: string;
  startedAt: number;
}

type RepairWidgetStyle = { fg?: (color: string, text: string) => string };

export const NAV_REPAIR_WIDGET_KEY = "kit-navigation-repair";
export const NAV_REPAIR_FRAME_MS = 120;
export const NAV_REPAIR_FRAMES = ["◇──◇──◇", "◈──◇──◇", "◆──◈──◇", "◈──◆──◈", "◇──◈──◆", "◇──◇──◈"] as const;

function repairFrameIndex(elapsedMs: number): number {
  return Math.floor(Math.max(0, elapsedMs) / NAV_REPAIR_FRAME_MS) % NAV_REPAIR_FRAMES.length;
}

export function navRepairFrame(elapsedMs: number): string {
  return NAV_REPAIR_FRAMES[repairFrameIndex(elapsedMs)] ?? NAV_REPAIR_FRAMES[0];
}

export function formatRepairVerb(mode: RepairActivityView["mode"]): string {
  switch (mode) {
    case "build": return "Building";
    case "update": return "Updating";
    case "rebuild": return "Rebuilding";
  }
}

export function formatProviderName(provider: RepairActivityView["provider"]): string {
  return provider === "crg" ? "code-review-graph" : "graphify";
}

function describeRepairs(repairs: readonly RepairActivityView[], nowMs: number) {
  let earliestStart = Infinity;
  const summaryKey = repairs.map(({ mode, provider, startedAt }, index) => {
    earliestStart = Math.min(earliestStart, startedAt);
    const verb = formatRepairVerb(mode);
    return `${index === 0 ? verb : verb.toLowerCase()} ${formatProviderName(provider)}`;
  }).join(", ");
  const elapsedMs = Math.max(0, nowMs - earliestStart);
  return { frameIndex: repairFrameIndex(elapsedMs), elapsedSec: Math.floor(elapsedMs / 1000), summaryKey };
}

function renderRepairStatus(
  { frameIndex, elapsedSec, summaryKey }: ReturnType<typeof describeRepairs>,
  width: number,
  style?: RepairWidgetStyle,
): string {
  const pulse = NAV_REPAIR_FRAMES[frameIndex] ?? NAV_REPAIR_FRAMES[0];
  const elapsed = `(${elapsedSec}s)`;
  const styledPulse = style?.fg?.("accent", pulse) ?? pulse;
  const styledElapsed = style?.fg?.("muted", elapsed) ?? elapsed;
  return truncateToWidth(`${styledPulse}  ${summaryKey}… ${styledElapsed}`, width, "…");
}

export function formatRepairStatusLine(
  repairs: readonly RepairActivityView[],
  nowMs: number,
  width: number,
  style?: RepairWidgetStyle,
): string {
  if (repairs.length === 0 || width <= 0) return "";
  return renderRepairStatus(describeRepairs(repairs, nowMs), width, style);
}

export interface RepairWidgetComponent {
  render(width: number): string[];
  invalidate(): void;
}

export function createRepairWidgetComponent(
  getRepairs: () => readonly RepairActivityView[],
  options?: { now?: () => number; style?: RepairWidgetStyle },
): RepairWidgetComponent {
  const now = options?.now ?? Date.now;
  let cache: (ReturnType<typeof describeRepairs> & { width: number; lines: string[] }) | undefined;

  return {
    render(width) {
      const repairs = getRepairs();
      if (repairs.length === 0 || width <= 0) {
        cache = undefined;
        return [];
      }

      const status = describeRepairs(repairs, now());
      if (cache && cache.width === width && cache.frameIndex === status.frameIndex
        && cache.elapsedSec === status.elapsedSec && cache.summaryKey === status.summaryKey) {
        return cache.lines;
      }

      const lines = [renderRepairStatus(status, width, options?.style)];
      cache = { ...status, width, lines };
      return lines;
    },
    invalidate() {
      cache = undefined;
    },
  };
}
