import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isChildSession } from "./lib/child-compaction.ts";
import { resolveFastModel, runFastModelText } from "./lib/fast-model.ts";
import {
  COMPLETION_CONFIDENCE_THRESHOLD,
  GOAL_ENTRY_TYPE,
  GOAL_NUDGE_CUSTOM_TYPE,
  MAX_CONSECUTIVE_ERRORS,
  buildGoalEvalPrompt,
  buildGoalNudgeContent,
  formatGoalStatus,
  formatGoalStatusPill,
  parseGoalCommand,
  parseGoalEvaluation,
  rebuildGoalState,
} from "./lib/goal.ts";
import type { GoalPersistedEntry, GoalState } from "./lib/goal.ts";
import { formatCompactTranscript } from "./lib/transcript-slice.ts";

const GOAL_STATUS_KEY = "kit-goal";
const EVAL_MAX_TOKENS = 256;
const EVAL_TIMEOUT_MS = 12_000;

function readTranscriptMessages(ctx: ExtensionContext): readonly unknown[] {
  const projection = ctx.sessionManager.buildSessionProjection?.();
  if (projection && Array.isArray(projection.messages)) {
    return projection.messages;
  }
  const messages: unknown[] = [];
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry && entry.type === "message" && "message" in entry && entry.message) {
      messages.push(entry.message);
    }
  }
  return messages;
}

function isLatestAssistantError(messages: readonly unknown[]): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || typeof message !== "object") continue;
    const record = message as { role?: unknown; stopReason?: unknown };
    if (record.role === "assistant") {
      return record.stopReason === "error";
    }
  }
  return false;
}

export default function goalExtension(pi: ExtensionAPI) {
  if (isChildSession()) return;

  let state: GoalState | undefined;
  let uiPromptDepth = 0;
  let evalGen = 0;
  let abortController: AbortController | undefined;

  function cancelEvaluation(): void {
    evalGen += 1;
    if (abortController) {
      abortController.abort();
      abortController = undefined;
    }
  }

  function syncStatusPill(ctx: ExtensionContext): void {
    ctx.ui?.setStatus?.(GOAL_STATUS_KEY, formatGoalStatusPill(state));
  }

  function persist(entry: GoalPersistedEntry): void {
    pi.appendEntry(GOAL_ENTRY_TYPE, entry);
  }

  function commitState(ctx: ExtensionContext, next: GoalState): void {
    state = next;
    persist(next);
    syncStatusPill(ctx);
  }

  function recordEvalError(ctx: ExtensionContext, reason: string): void {
    if (!state || state.status !== "active") return;
    const nextErrors = state.consecutiveErrors + 1;
    const now = Date.now();
    if (nextErrors >= MAX_CONSECUTIVE_ERRORS) {
      commitState(ctx, {
        ...state,
        status: "paused",
        consecutiveErrors: nextErrors,
        lastReason: `Auto-paused after ${nextErrors} evaluator errors: ${reason}`,
        lastConfidence: undefined,
        lastVerdict: "error",
        updatedAt: now,
      });
      ctx.ui.notify(`Goal auto-paused after ${nextErrors} evaluator errors: ${reason}`, "warning");
      return;
    }
    commitState(ctx, {
      ...state,
      consecutiveErrors: nextErrors,
      lastReason: reason,
      lastConfidence: undefined,
      lastVerdict: "error",
      updatedAt: now,
    });
  }

  async function evaluateGoal(
    ctx: ExtensionContext,
    gen: number,
    ac: AbortController,
    prompt: { systemPrompt: string; userMessage: string },
  ): Promise<void> {
    const isStale = () =>
      gen !== evalGen ||
      ac.signal.aborted ||
      !state ||
      state.status !== "active" ||
      uiPromptDepth > 0 ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages();

    try {
      // Yield one macrotask so _emitAgentSettled() finishes before model execution or pi.sendMessage.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 0);
        timer.unref?.();
      });

      if (isStale()) return;

      const res = await runFastModelText(ctx, {
        systemPrompt: prompt.systemPrompt,
        userMessage: prompt.userMessage,
        maxTokens: EVAL_MAX_TOKENS,
        temperature: 0,
        timeoutMs: EVAL_TIMEOUT_MS,
        signal: ac.signal,
        allowCurrentFallback: true,
      });

      if (isStale() || !state) return;

      if (!res.ok) {
        if (res.reason === "aborted") return;
        recordEvalError(ctx, res.error ?? res.reason);
        return;
      }

      const evaluation = parseGoalEvaluation(res.text);
      if (!evaluation) {
        recordEvalError(ctx, "Invalid JSON from goal evaluator");
        return;
      }

      const now = Date.now();
      if (evaluation.complete && evaluation.confidence >= COMPLETION_CONFIDENCE_THRESHOLD) {
        commitState(ctx, {
          ...state,
          status: "completed",
          consecutiveErrors: 0,
          lastReason: evaluation.reason,
          lastConfidence: evaluation.confidence,
          lastVerdict: "complete",
          updatedAt: now,
        });
        ctx.ui.notify(
          `Goal completed (${Math.round(evaluation.confidence * 100)}%): ${evaluation.reason || state.goal}`,
          "info",
        );
        return;
      }

      if (evaluation.needsUser) {
        commitState(ctx, {
          ...state,
          status: "paused",
          consecutiveErrors: 0,
          lastReason: evaluation.reason,
          lastConfidence: evaluation.confidence,
          lastVerdict: "needs_user",
          updatedAt: now,
        });
        ctx.ui.notify(`Goal paused (needs input): ${evaluation.reason || state.goal}`, "info");
        return;
      }

      const nextState: GoalState = {
        ...state,
        turnsUsed: state.turnsUsed + 1,
        consecutiveErrors: 0,
        lastReason: evaluation.reason,
        lastConfidence: evaluation.confidence,
        lastVerdict: "continue",
        updatedAt: now,
      };

      const instruction = evaluation.nextInstruction || `Continue working toward the goal: ${nextState.goal}`;
      const content = buildGoalNudgeContent(nextState, instruction);
      try {
        pi.sendMessage(
          {
            customType: GOAL_NUDGE_CUSTOM_TYPE,
            content,
            display: true,
            details: {
              goal: nextState.goal,
              turn: nextState.turnsUsed,
              maxTurns: nextState.maxTurns,
              reason: evaluation.reason,
            },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const reason = `Goal continuation failed to send: ${detail}`;
        recordEvalError(ctx, reason);
        ctx.ui?.notify?.(reason, "warning");
        return;
      }
      commitState(ctx, nextState);
    } catch (err) {
      try {
        if (!isStale()) {
          recordEvalError(ctx, err instanceof Error ? err.message : String(err));
        }
      } catch {
        // Never leak an unhandled rejection from fire-and-forget evaluation.
      }
    } finally {
      if (abortController === ac) abortController = undefined;
    }
  }

  pi.on("session_start", (_event, ctx) => {
    cancelEvaluation();
    uiPromptDepth = 0;
    state = rebuildGoalState(ctx.sessionManager.getBranch());
    syncStatusPill(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    cancelEvaluation();
    state = rebuildGoalState(ctx.sessionManager.getBranch());
    syncStatusPill(ctx);
  });

  pi.on("session_shutdown", () => {
    cancelEvaluation();
    uiPromptDepth = 0;
  });

  pi.on("agent_start", () => {
    cancelEvaluation();
  });

  pi.on("input", () => {
    cancelEvaluation();
  });

  pi.on("ui_prompt_start", () => {
    uiPromptDepth += 1;
    cancelEvaluation();
  });

  pi.on("ui_prompt_end", () => {
    uiPromptDepth = Math.max(0, uiPromptDepth - 1);
  });

  pi.on("agent_settled", (event, ctx) => {
    if (!state || state.status !== "active") return;

    if (event.aborted) {
      cancelEvaluation();
      commitState(ctx, {
        ...state,
        status: "paused",
        lastReason: "Paused after abort",
        lastConfidence: undefined,
        updatedAt: Date.now(),
      });
      ctx.ui.notify(`Goal paused after abort (${state.turnsUsed}/${state.maxTurns}).`, "info");
      return;
    }

    const messages = readTranscriptMessages(ctx);
    if (isLatestAssistantError(messages)) {
      cancelEvaluation();
      commitState(ctx, {
        ...state,
        status: "paused",
        lastReason: "Paused after assistant error",
        lastConfidence: undefined,
        updatedAt: Date.now(),
      });
      ctx.ui.notify(`Goal paused after assistant error (${state.turnsUsed}/${state.maxTurns}).`, "warning");
      return;
    }

    if (uiPromptDepth > 0 || !ctx.isIdle() || ctx.hasPendingMessages()) return;

    if (state.turnsUsed >= state.maxTurns) {
      cancelEvaluation();
      commitState(ctx, {
        ...state,
        status: "stopped",
        lastReason: "Turn budget reached",
        lastConfidence: undefined,
        updatedAt: Date.now(),
      });
      ctx.ui.notify(`Goal stopped: turn budget reached (${state.turnsUsed}/${state.maxTurns}).`, "warning");
      return;
    }

    const transcript = formatCompactTranscript(messages);
    if (!transcript) return;

    cancelEvaluation();
    const gen = evalGen;
    const ac = new AbortController();
    abortController = ac;
    const prompt = buildGoalEvalPrompt(state, transcript);
    void evaluateGoal(ctx, gen, ac, prompt);
  });

  pi.registerCommand("goal", {
    description: "Autonomous continuation goal (/goal [status|set|pause|resume|clear])",
    getArgumentCompletions(prefix: string) {
      const trimmed = prefix.trimStart().toLowerCase();
      if (trimmed.includes(" ")) return null;
      const items = [
        { value: "status", label: "status", description: "Show current goal status and evaluator model" },
        { value: "set", label: "set", description: "Set an active goal (/goal set [--max-turns N] <condition>)" },
        { value: "pause", label: "pause", description: "Pause the active goal" },
        { value: "resume", label: "resume", description: "Resume a paused/stopped goal (/goal resume [--max-turns N])" },
        { value: "clear", label: "clear", description: "Clear the goal from this branch" },
      ].filter((item) => item.value.startsWith(trimmed));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      const parsed = parseGoalCommand(args);
      if (parsed.action === "error") {
        ctx.ui.notify(parsed.message, "warning");
        return;
      }

      if (parsed.action === "status") {
        const resolved = resolveFastModel(ctx, { allowCurrentFallback: true });
        ctx.ui.notify(
          formatGoalStatus(state, resolved ? { modelKey: resolved.modelKey, source: resolved.source } : undefined),
          "info",
        );
        return;
      }

      if (parsed.action === "set") {
        cancelEvaluation();
        const now = Date.now();
        const next: GoalState = {
          goal: parsed.goal,
          status: "active",
          turnsUsed: 0,
          maxTurns: parsed.maxTurns,
          consecutiveErrors: 0,
          createdAt: now,
          updatedAt: now,
        };
        commitState(ctx, next);
        ctx.ui.notify(
          `Goal active (0/${next.maxTurns}): ${next.goal}. Send a message or run /goal status.`,
          "info",
        );
        return;
      }

      if (parsed.action === "pause") {
        cancelEvaluation();
        if (!state || state.status === "completed" || state.status === "stopped") {
          ctx.ui.notify("No active goal to pause.", "info");
          return;
        }
        if (state.status === "paused") {
          ctx.ui.notify("Goal is already paused.", "info");
          return;
        }
        commitState(ctx, {
          ...state,
          status: "paused",
          lastReason: "Paused by user",
          lastConfidence: undefined,
          updatedAt: Date.now(),
        });
        ctx.ui.notify(`Goal paused (${state.turnsUsed}/${state.maxTurns}): ${state.goal}`, "info");
        return;
      }

      if (parsed.action === "resume") {
        cancelEvaluation();
        if (!state) {
          ctx.ui.notify("No goal set. Use /goal set <condition>.", "info");
          return;
        }
        if (state.status === "completed") {
          ctx.ui.notify("Goal is already completed. Use /goal set <condition> to start a new one.", "info");
          return;
        }
        const nextMaxTurns = parsed.maxTurns ?? state.maxTurns;
        if (parsed.maxTurns !== undefined && nextMaxTurns <= state.turnsUsed) {
          ctx.ui.notify(
            `Cannot resume: --max-turns ${nextMaxTurns} must be greater than turns used (${state.turnsUsed}).`,
            "warning",
          );
          return;
        }
        if (state.turnsUsed >= nextMaxTurns) {
          ctx.ui.notify(
            `Turn budget reached (${state.turnsUsed}/${nextMaxTurns}). Run /goal resume --max-turns <N> to extend.`,
            "warning",
          );
          return;
        }
        commitState(ctx, {
          ...state,
          status: "active",
          maxTurns: nextMaxTurns,
          consecutiveErrors: 0,
          lastReason: undefined,
          lastConfidence: undefined,
          lastVerdict: undefined,
          updatedAt: Date.now(),
        });
        ctx.ui.notify(`Goal resumed (${state.turnsUsed}/${state.maxTurns}): ${state.goal}`, "info");
        return;
      }

      // clear
      cancelEvaluation();
      state = undefined;
      persist({ cleared: true, updatedAt: Date.now() });
      syncStatusPill(ctx);
      ctx.ui.notify("Goal cleared.", "info");
    },
  });
}
