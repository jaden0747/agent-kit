import { hostname } from "node:os";
import { DEFAULT_COMPACTION_SETTINGS, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type CachepointIdleTracker } from "../cachepoint-idle.ts";
import { type Quota } from "../quota.ts";
import { type RunMetrics } from "../run-metrics.ts";
import { type Outcome, renderStackedStatusline, renderStatusline, renderVimModeBadge, TokenCounter, type VimMode } from "../statusline.ts";
import { formatZenFooterParts } from "../ui-polish.ts";
import {
  collectTotals,
  compactionSettings,
  displayPath,
  type GitDiffCounts,
  selectedModel,
} from "./session-context.ts";

const machineName = hostname().split(".")[0];

export interface PowerlineFooterSnapshot {
  running: boolean;
  compacting: boolean;
  dirty: boolean;
  diff: GitDiffCounts | undefined;
  activeToolsCount: number;
  subagentsCount: number;
  metrics: RunMetrics | undefined;
  outcome: Outcome | undefined;
  vimMode: VimMode | undefined;
  idle: CachepointIdleTracker;
  cachepointLoaded: boolean;
  pendingInput: number;
  pendingOutput: number;
  zenMode: boolean;
  showQuota: boolean;
  quotasForProvider: (provider: string | undefined, model?: { id?: string; name?: string }) => Quota[];
}

export interface PowerlineFooterCallbacks {
  getSnapshot: () => PowerlineFooterSnapshot;
  onBranchChange: () => void;
  onResetPendingUsage: () => void;
  onCheckIdleTimer: (provider: string | undefined) => void;
  onDispose: () => void;
}

function renderZenFooter(
  width: number,
  theme: Parameters<typeof renderStatusline>[1],
  input: Parameters<typeof formatZenFooterParts>[0] & { thinking?: Parameters<typeof renderVimModeBadge>[3] },
  vimMode?: VimMode,
): string[] {
  const parts = formatZenFooterParts(input);
  const usable = Math.max(0, width - 2);
  let badge = "";
  let badgeGap = "";
  if (vimMode) {
    const full = renderVimModeBadge(theme, vimMode, false, input.thinking);
    const short = renderVimModeBadge(theme, vimMode, true, input.thinking);
    if (visibleWidth(full) + 6 <= usable) {
      badge = full;
      badgeGap = " ";
    } else if (visibleWidth(short) <= usable) {
      badge = short;
      badgeGap = visibleWidth(short) + 2 <= usable ? " " : "";
    }
  }
  const remaining = Math.max(0, usable - visibleWidth(badge) - visibleWidth(badgeGap));
  const leftStyled = theme.fg("dim", parts.left);
  const rightStyled = parts.right ? theme.fg("dim", parts.right) : "";
  const gap = rightStyled ? remaining - visibleWidth(leftStyled) - visibleWidth(rightStyled) : 0;
  const body =
    rightStyled && gap >= 2
      ? `${leftStyled}${" ".repeat(gap)}${rightStyled}`
      : remaining > 0
        ? truncateToWidth(leftStyled, remaining, "…")
        : "";
  return [` ${badge}${badgeGap}${body}`];
}

export class PowerlineFooterController {
  private requestRenderFn: (() => void) | undefined;
  private unsubscribeBranch: (() => void) | undefined;
  private tokenTimer: ReturnType<typeof setInterval> | undefined;

  get isAttached(): boolean {
    return this.requestRenderFn !== undefined;
  }

  requestRender(): void {
    this.requestRenderFn?.();
  }

  stopTokenTimer(): void {
    if (!this.tokenTimer) return;
    clearInterval(this.tokenTimer);
    this.tokenTimer = undefined;
  }

  dispose(): void {
    this.stopTokenTimer();
    this.unsubscribeBranch?.();
    this.unsubscribeBranch = undefined;
    this.requestRenderFn = undefined;
  }

  install(ctx: ExtensionContext, callbacks: PowerlineFooterCallbacks): void {
    ctx.ui.setFooter((tui, theme, footerData) => {
      // Avoid copying history and reading settings on every animation frame.
      const path = displayPath(ctx.cwd);
      const inputCounter = new TokenCounter();
      const outputCounter = new TokenCounter();
      let leaf: string | null | undefined;
      let totals: ReturnType<typeof collectTotals> | undefined;
      let context: ReturnType<ExtensionContext["getContextUsage"]>;
      let contextModel: ExtensionContext["model"];
      let contextCheckedAt = -Infinity;
      let settingsCheckedAt = -Infinity;
      let compaction = { enabled: true, reserveTokens: DEFAULT_COMPACTION_SETTINGS.reserveTokens };

      this.requestRenderFn = () => tui.requestRender();
      this.unsubscribeBranch?.();
      this.unsubscribeBranch = footerData.onBranchChange(() => {
        callbacks.onBranchChange();
        tui.requestRender();
      });

      return {
        invalidate() {
          tui.requestRender();
        },
        dispose: () => {
          this.stopTokenTimer();
          callbacks.onDispose();
          this.unsubscribeBranch?.();
          this.unsubscribeBranch = undefined;
          this.requestRenderFn = undefined;
        },
        render: (width: number): string[] => {
          const snapshot = callbacks.getSnapshot();
          const now = performance.now();
          const currentLeaf = ctx.sessionManager.getLeafId();
          const model = selectedModel(ctx);
          const modelChanged = contextModel !== model;

          if (currentLeaf !== leaf || modelChanged || now - contextCheckedAt >= 1000) {
            context = model ? ctx.getContextUsage() : undefined;
            contextModel = model;
            contextCheckedAt = now;
          }
          if (!totals || currentLeaf !== leaf || modelChanged) {
            totals = collectTotals(ctx);
            if (leaf !== undefined && currentLeaf !== leaf) callbacks.onResetPendingUsage();
            leaf = currentLeaf;
          }

          const latestSnapshot = callbacks.getSnapshot();
          const streaming = latestSnapshot.running && !!latestSnapshot.metrics?.isStreaming();
          const estimatedOutput = streaming && latestSnapshot.pendingOutput === 0
            ? (latestSnapshot.metrics?.streamingTokens() ?? 0)
            : 0;
          const liveOutput = latestSnapshot.pendingOutput || estimatedOutput;
          const outputEstimated = latestSnapshot.pendingOutput === 0 && estimatedOutput > 0;

          inputCounter.sync(totals.input + latestSnapshot.pendingInput, now);
          outputCounter.sync(totals.output + liveOutput, now);
          const animatingTokens = inputCounter.active(now) || outputCounter.active(now);
          if (animatingTokens && !this.tokenTimer) {
            this.tokenTimer = setInterval(() => tui.requestRender(), 50);
            this.tokenTimer.unref();
          } else if (!animatingTokens) {
            this.stopTokenTimer();
          }

          if (now - settingsCheckedAt >= 2000) {
            compaction = compactionSettings(ctx.cwd, ctx.isProjectTrusted());
            settingsCheckedAt = now;
          }

          const extensionStatuses = footerData.getExtensionStatuses();
          const cachepointStatus = extensionStatuses.get("cachepoint");
          callbacks.onCheckIdleTimer(ctx.model?.provider);

          const statuses = [...extensionStatuses.entries()]
            .filter(([key]) => key !== "vscode-powerline" && key !== "cachepoint" && key !== "lsp")
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([, value]) => value);

          if (snapshot.zenMode) {
            return renderZenFooter(
              width,
              theme,
              {
                model: model?.id,
                thinking: model ? ctx.thinkingLevel ?? "off" : "off",
                percent: context?.percent,
                branch: footerData.getGitBranch(),
                dirty: snapshot.dirty,
                running: snapshot.running,
              },
              snapshot.vimMode,
            );
          }

          const stacked = width < 60;
          const providerQuotas = !stacked && snapshot.showQuota ? snapshot.quotasForProvider(model?.provider, model) : [];
          return (stacked ? renderStackedStatusline : renderStatusline)(width, theme, {
            path,
            machineName,
            branch: footerData.getGitBranch(),
            dirty: snapshot.dirty,
            statuses,
            elapsed: snapshot.metrics?.format(false),
            performance: snapshot.metrics?.format(),
            outcome: snapshot.outcome,
            vimMode: snapshot.vimMode,
            idle: model && snapshot.idle.indicator({
              installed: snapshot.cachepointLoaded || !!cachepointStatus,
              running: snapshot.running,
              compacting: snapshot.compacting,
              provider: model.provider,
              tokens: context?.tokens,
              maximum: context?.contextWindow ?? model.contextWindow,
              maxOutput: model.maxTokens,
              cachepointStatus,
            }),
            diff: snapshot.diff,
            tools: snapshot.activeToolsCount,
            agents: snapshot.subagentsCount,
            sparkline: snapshot.metrics?.sparkline(),
            model: model?.id,
            provider: model?.provider,
            thinking: model ? ctx.thinkingLevel ?? "off" : "off",
            tokens: context?.tokens,
            maximum: context?.contextWindow ?? model?.contextWindow,
            percent: context?.percent,
            compacting: snapshot.compacting,
            running: snapshot.running,
            autoOff: !compaction.enabled,
            firstTokenMs: snapshot.metrics?.firstTokenMs,
            totals: { ...totals, input: inputCounter.value(now), output: outputCounter.value(now) },
            quotas: snapshot.showQuota && providerQuotas.length ? providerQuotas : undefined,
            tokenPulse: { input: inputCounter.pulse(now), output: outputCounter.pulse(now) },
            tokenEstimated: outputEstimated ? { output: true } : undefined,
          });
        },
      };
    });
  }
}
