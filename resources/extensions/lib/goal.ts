import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { sanitizeInlineText } from "./terminal-text.ts";

export const GOAL_ENTRY_TYPE = "kit-goal";
export const GOAL_NUDGE_CUSTOM_TYPE = "kit-goal-nudge";
export const DEFAULT_MAX_TURNS = 10;
export const MAX_ALLOWED_TURNS = 50;
export const MAX_CONSECUTIVE_ERRORS = 3;
export const COMPLETION_CONFIDENCE_THRESHOLD = 0.7;

const MAX_REASON_CHARS = 240;
const MAX_INSTRUCTION_CHARS = 400;

export type GoalStatus = "active" | "paused" | "completed" | "stopped";
export type GoalVerdict = "continue" | "complete" | "needs_user" | "error";

export interface GoalState {
  goal: string;
  status: GoalStatus;
  turnsUsed: number;
  maxTurns: number;
  consecutiveErrors: number;
  createdAt: number;
  updatedAt: number;
  lastReason?: string;
  lastConfidence?: number;
  lastVerdict?: GoalVerdict;
}

export interface GoalClearedEntry {
  cleared: true;
  updatedAt: number;
}

export type GoalPersistedEntry = GoalState | GoalClearedEntry;

export interface GoalEvaluation {
  complete: boolean;
  confidence: number;
  needsUser: boolean;
  reason: string;
  nextInstruction: string;
}

export type GoalCommand =
  | { action: "status" }
  | { action: "set"; goal: string; maxTurns: number }
  | { action: "pause" }
  | { action: "resume"; maxTurns?: number }
  | { action: "clear" }
  | { action: "error"; message: string };

const USAGE_TEXT =
  `Usage: /goal [status | set [--max-turns N] <condition> | pause | resume [--max-turns N] | clear] (1 <= N <= ${MAX_ALLOWED_TURNS})`;

function isGoalStatus(value: unknown): value is GoalStatus {
  return value === "active" || value === "paused" || value === "completed" || value === "stopped";
}

function isGoalVerdict(value: unknown): value is GoalVerdict {
  return value === "continue" || value === "complete" || value === "needs_user" || value === "error";
}

function isClearedEntry(data: unknown): data is GoalClearedEntry {
  return (
    Boolean(data) &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>).cleared === true
  );
}

function parseGoalState(data: unknown): GoalState | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  if (typeof record.goal !== "string" || !record.goal.trim()) return undefined;
  if (!isGoalStatus(record.status)) return undefined;
  if (typeof record.turnsUsed !== "number" || !Number.isFinite(record.turnsUsed) || record.turnsUsed < 0) return undefined;
  if (typeof record.maxTurns !== "number" || !Number.isFinite(record.maxTurns) || record.maxTurns < 1) return undefined;
  if (
    typeof record.consecutiveErrors !== "number" ||
    !Number.isFinite(record.consecutiveErrors) ||
    record.consecutiveErrors < 0
  ) {
    return undefined;
  }
  if (typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)) return undefined;
  if (typeof record.updatedAt !== "number" || !Number.isFinite(record.updatedAt)) return undefined;

  const state: GoalState = {
    goal: record.goal,
    status: record.status,
    turnsUsed: Math.floor(record.turnsUsed),
    maxTurns: Math.floor(record.maxTurns),
    consecutiveErrors: Math.floor(record.consecutiveErrors),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  if (typeof record.lastReason === "string") state.lastReason = record.lastReason;
  if (typeof record.lastConfidence === "number" && Number.isFinite(record.lastConfidence)) {
    state.lastConfidence = Math.max(0, Math.min(1, record.lastConfidence));
  }
  if (isGoalVerdict(record.lastVerdict)) state.lastVerdict = record.lastVerdict;
  return state;
}

export function rebuildGoalState(entries: readonly SessionEntry[]): GoalState | undefined {
  if (!Array.isArray(entries)) return undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || entry.type !== "custom" || entry.customType !== GOAL_ENTRY_TYPE) continue;
    if (isClearedEntry(entry.data)) return undefined;
    const state = parseGoalState(entry.data);
    if (state) return state;
  }
  return undefined;
}

function parseTurnCount(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ALLOWED_TURNS) return undefined;
  return n;
}

function stripBalancedQuotes(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length < 2) return trimmed;
  const quote = trimmed[0];
  if ((quote !== '"' && quote !== "'") || trimmed[trimmed.length - 1] !== quote) return trimmed;
  // Only strip if there is no unescaped matching quote before the final character.
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    if (trimmed[i] === "\\" && i + 1 < trimmed.length - 1) {
      i += 1;
      continue;
    }
    if (trimmed[i] === quote) return trimmed;
  }
  return trimmed.slice(1, -1).trim();
}

function extractLeadingTurnsFlag(
  input: string,
): { ok: true; maxTurns?: number; rest: string } | { ok: false; message: string } {
  const trimmed = input.trim();
  const match = trimmed.match(/^--(max-turns|turns)(?:=(\S*)|\s+(\S+))?(?:\s+([\s\S]*))?$/i);
  if (!match) return { ok: true, rest: trimmed };
  const rawValue = match[2] ?? match[3];
  if (!rawValue) {
    return { ok: false, message: `Missing value for --${match[1]}. ${USAGE_TEXT}` };
  }
  const parsed = parseTurnCount(rawValue);
  if (parsed === undefined) {
    return { ok: false, message: `Invalid --${match[1]} value '${rawValue}'. Must be an integer from 1 to ${MAX_ALLOWED_TURNS}.` };
  }
  return { ok: true, maxTurns: parsed, rest: (match[4] ?? "").trim() };
}

export function parseGoalCommand(args: string): GoalCommand {
  const trimmed = (args ?? "").trim();
  if (!trimmed) return { action: "status" };

  const spaceIdx = trimmed.search(/\s/);
  const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (sub === "status") {
    if (rest) return { action: "error", message: USAGE_TEXT };
    return { action: "status" };
  }

  if (sub === "pause") {
    if (rest) return { action: "error", message: USAGE_TEXT };
    return { action: "pause" };
  }

  if (sub === "clear") {
    if (rest) return { action: "error", message: USAGE_TEXT };
    return { action: "clear" };
  }

  if (sub === "resume") {
    if (!rest) return { action: "resume" };
    const flag = extractLeadingTurnsFlag(rest);
    if (!flag.ok) return { action: "error", message: flag.message };
    if (flag.maxTurns === undefined || flag.rest) {
      return { action: "error", message: USAGE_TEXT };
    }
    return { action: "resume", maxTurns: flag.maxTurns };
  }

  if (sub === "set") {
    const flag = extractLeadingTurnsFlag(rest);
    if (!flag.ok) return { action: "error", message: flag.message };
    const goal = stripBalancedQuotes(flag.rest);
    if (!goal) {
      return { action: "error", message: `Missing goal condition. ${USAGE_TEXT}` };
    }
    return { action: "set", goal, maxTurns: flag.maxTurns ?? DEFAULT_MAX_TURNS };
  }

  return { action: "error", message: USAGE_TEXT };
}

export function buildGoalEvalPrompt(
  state: GoalState,
  transcript: string,
): { systemPrompt: string; userMessage: string } {
  const systemPrompt = [
    "You evaluate whether a coding agent has satisfied the user's goal based on the recent transcript.",
    'Reply with ONLY raw JSON matching: {"complete":boolean,"confidence":number,"needsUser":boolean,"reason":string,"nextInstruction":string}',
    "No markdown, no code fences, no extra prose.",
    "Rules:",
    "- Set complete=true only with concrete evidence in the transcript (e.g., requested changes verified or tests passed).",
    "- Set needsUser=true only if blocked on a user decision, missing credentials/external input, or unresolvable ambiguity.",
    "- Otherwise set complete=false, needsUser=false, and give a concise actionable nextInstruction.",
    "- confidence is a number in [0, 1]. Keep reason and nextInstruction to one short sentence each.",
  ].join("\n");

  const userMessage = [
    `Goal: ${state.goal}`,
    `Turns used: ${state.turnsUsed}/${state.maxTurns}`,
    "",
    "Recent transcript:",
    transcript,
  ].join("\n");

  return { systemPrompt, userMessage };
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

function boundText(text: string, maxChars: number): string {
  const clean = sanitizeInlineText(text);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

function validateGoalEvaluation(parsed: unknown): GoalEvaluation | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;

  if (typeof record.complete !== "boolean") return undefined;
  if (typeof record.confidence !== "number" || !Number.isFinite(record.confidence)) return undefined;
  if (typeof record.needsUser !== "boolean") return undefined;
  if (typeof record.reason !== "string") return undefined;
  if (typeof record.nextInstruction !== "string") return undefined;

  return {
    complete: record.complete,
    confidence: Math.max(0, Math.min(1, record.confidence)),
    needsUser: record.needsUser,
    reason: boundText(record.reason, MAX_REASON_CHARS),
    nextInstruction: boundText(record.nextInstruction, MAX_INSTRUCTION_CHARS),
  };
}

function findBalancedEvaluation(text: string): GoalEvaluation | undefined {
  let i = 0;
  while (i < text.length) {
    const start = i;
    i += 1;
    if (text[start] !== "{" && text[start] !== "[") continue;

    const closing: string[] = [];
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let j = start; j < text.length; j += 1) {
      const ch = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{" || ch === "[") {
        closing.push(ch === "{" ? "}" : "]");
      } else if (ch === "}" || ch === "]") {
        if (closing.pop() !== ch) break;
        if (closing.length === 0) {
          end = j;
          break;
        }
      }
    }

    if (end === -1) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      continue;
    }
    // A parsed container is one candidate, not a source of nested verdicts.
    i = end + 1;
    if (text[start] === "{") {
      const candidate = validateGoalEvaluation(parsed);
      if (candidate) return candidate;
    }
  }
  return undefined;
}

export function parseGoalEvaluation(raw: string): GoalEvaluation | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripCodeFences(raw);
  if (!cleaned) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;

    const fenceRegex = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
    let match: RegExpExecArray | null;
    while ((match = fenceRegex.exec(raw)) !== null) {
      let fromFence: unknown;
      try {
        fromFence = JSON.parse(match[1]);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        continue;
      }
      return validateGoalEvaluation(fromFence);
    }
    return findBalancedEvaluation(raw);
  }

  return validateGoalEvaluation(parsed);
}

export function formatGoalStatus(
  state: GoalState | undefined,
  modelInfo?: { modelKey: string; source: "fast" | "current" },
): string {
  const modelLine = modelInfo
    ? `Evaluator model: ${modelInfo.modelKey} (${modelInfo.source})`
    : "Evaluator model: unavailable";

  if (!state) {
    return [`No active goal.`, modelLine, USAGE_TEXT].join("\n");
  }

  const lines = [
    `Goal [${state.status}] (${state.turnsUsed}/${state.maxTurns}): ${state.goal}`,
    modelLine,
  ];
  if (state.lastReason) {
    const conf = state.lastConfidence !== undefined ? ` (${Math.round(state.lastConfidence * 100)}%)` : "";
    lines.push(`Last: ${state.lastReason}${conf}`);
  }
  if (state.consecutiveErrors > 0) {
    lines.push(`Consecutive evaluator errors: ${state.consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}`);
  }
  return lines.join("\n");
}

export function formatGoalStatusPill(state: GoalState | undefined): string | undefined {
  if (!state) return undefined;
  if (state.status === "active") return `goal ${state.turnsUsed}/${state.maxTurns}`;
  if (state.status === "paused") return `goal paused ${state.turnsUsed}/${state.maxTurns}`;
  if (state.status === "stopped") return `goal stopped ${state.turnsUsed}/${state.maxTurns}`;
  return undefined;
}

export function buildGoalNudgeContent(state: GoalState, nextInstruction: string): string {
  const instruction = sanitizeInlineText(nextInstruction) || `Continue working toward the goal: ${sanitizeInlineText(state.goal)}`;
  return `[Goal turn ${state.turnsUsed}/${state.maxTurns}] ${instruction}\nRun /goal pause or /goal clear to stop.`;
}
