import { sanitizeInlineText, sanitizeMultilineText } from "./terminal-text.ts";

const DEFAULT_MAX_MESSAGES = 16;
const DEFAULT_MAX_CHARS = 8000;
const DEFAULT_MAX_ENTRY_CHARS = 1000;
const MAX_TOOL_TARGET_CHARS = 48;

interface ContentPart {
  type?: unknown;
  text?: unknown;
  name?: unknown;
  id?: unknown;
  arguments?: unknown;
}

interface MessageLike {
  role?: unknown;
  content?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  isError?: unknown;
  customType?: unknown;
  summary?: unknown;
  command?: unknown;
  output?: unknown;
  exitCode?: unknown;
  cancelled?: unknown;
  excludeFromContext?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
}

function isMessageObject(value: unknown): value is MessageLike {
  return Boolean(value) && typeof value === "object";
}

function isToolResultMessage(value: unknown): value is MessageLike {
  return isMessageObject(value) && value.role === "toolResult";
}

function isAssistantWithToolCall(value: unknown, toolCallId: string): boolean {
  if (!toolCallId || !isMessageObject(value) || value.role !== "assistant" || !Array.isArray(value.content)) {
    return false;
  }
  for (const part of value.content as ContentPart[]) {
    if (part && typeof part === "object" && part.type === "toolCall" && part.id === toolCallId) {
      return true;
    }
  }
  return false;
}

/**
 * Return up to the last `maxMessages` messages without starting on an orphaned `toolResult`.
 * When the raw cut lands on a `toolResult`, look immediately before the leading `toolResult` run
 * for the preceding `assistant` message with a matching `toolCall` id and include it if found;
 * otherwise advance past the orphaned leading `toolResult` messages.
 */
export function sliceRecentMessages(messages: readonly unknown[], maxMessages: number): unknown[] {
  if (!Array.isArray(messages) || messages.length === 0 || !Number.isFinite(maxMessages) || maxMessages <= 0) {
    return [];
  }

  let start = Math.max(0, messages.length - Math.floor(maxMessages));

  if (isToolResultMessage(messages[start])) {
    const startToolCallId =
      typeof messages[start].toolCallId === "string" ? messages[start].toolCallId : "";

    // Walk back over any contiguous toolResult messages from the same assistant turn.
    let before = start - 1;
    while (before >= 0 && isToolResultMessage(messages[before])) {
      before -= 1;
    }

    if (before >= 0 && isAssistantWithToolCall(messages[before], startToolCallId)) {
      start = before;
    } else {
      while (start < messages.length && isToolResultMessage(messages[start])) {
        start += 1;
      }
    }
  }

  return messages.slice(start);
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${text.slice(0, maxChars - 1)}…`;
}

function shortToolTarget(args: unknown): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const record = args as Record<string, unknown>;
  for (const key of [
    "path",
    "file",
    "filePath",
    "TargetFile",
    "AbsolutePath",
    "pattern",
    "query",
    "command",
    "CommandLine",
    "url",
  ]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      const clean = sanitizeInlineText(val);
      if (!clean) continue;
      if (clean.includes("/") && !clean.includes(" ")) {
        const parts = clean.split("/").filter(Boolean);
        const tail = parts.slice(-2).join("/");
        return truncateText(tail || clean, MAX_TOOL_TARGET_CHARS);
      }
      return truncateText(clean, MAX_TOOL_TARGET_CHARS);
    }
  }
  return "";
}

function extractCleanText(content: unknown): string {
  if (typeof content === "string") return sanitizeMultilineText(content).trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content as ContentPart[]) {
    if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
      const clean = sanitizeMultilineText(part.text).trim();
      if (clean) parts.push(clean);
    }
  }
  return parts.join("\n");
}

function buildToolCallMap(messages: readonly unknown[]): Map<string, { name: string; target: string }> {
  const map = new Map<string, { name: string; target: string }>();
  for (const message of messages) {
    if (!isMessageObject(message) || message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content as ContentPart[]) {
      if (part && typeof part === "object" && part.type === "toolCall" && typeof part.id === "string") {
        const name = typeof part.name === "string" ? sanitizeInlineText(part.name) || "tool" : "tool";
        const target = shortToolTarget(part.arguments);
        map.set(part.id, { name, target });
      }
    }
  }
  return map;
}

function formatEntry(
  message: unknown,
  toolCalls: Map<string, { name: string; target: string }>,
  maxEntryChars: number,
): string | undefined {
  if (!isMessageObject(message)) return undefined;

  if (message.role === "user") {
    const text = extractCleanText(message.content);
    if (!text) return undefined;
    return `User: ${truncateText(text, maxEntryChars)}`;
  }

  if (message.role === "assistant") {
    const textParts: string[] = [];
    const toolSummaries: string[] = [];

    if (typeof message.content === "string") {
      const clean = sanitizeMultilineText(message.content).trim();
      if (clean) textParts.push(clean);
    } else if (Array.isArray(message.content)) {
      for (const part of message.content as ContentPart[]) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "thinking") continue;
        if (part.type === "text" && typeof part.text === "string") {
          const clean = sanitizeMultilineText(part.text).trim();
          if (clean) textParts.push(clean);
        } else if (part.type === "toolCall") {
          const name = typeof part.name === "string" ? sanitizeInlineText(part.name) || "tool" : "tool";
          const target = shortToolTarget(part.arguments);
          toolSummaries.push(target ? `[tool:${name} ${target}]` : `[tool:${name}]`);
        }
      }
    }

    const bodyParts = [...textParts, ...toolSummaries];
    if (message.stopReason === "error" && typeof message.errorMessage === "string") {
      const errMsg = sanitizeInlineText(message.errorMessage);
      if (errMsg) bodyParts.push(`[error: ${errMsg}]`);
    }
    const body = bodyParts.join("\n");
    if (!body) return undefined;
    return `Assistant: ${truncateText(body, maxEntryChars)}`;
  }

  if (message.role === "toolResult") {
    const id = typeof message.toolCallId === "string" ? message.toolCallId : "";
    const meta = id ? toolCalls.get(id) : undefined;
    const name =
      meta?.name || (typeof message.toolName === "string" ? sanitizeInlineText(message.toolName) || "tool" : "tool");
    const status = message.isError === true ? "err" : "ok";
    const body = sanitizeInlineText(extractCleanText(message.content));
    const truncated = truncateText(body, maxEntryChars);
    return truncated ? `[toolResult:${name} ${status}] ${truncated}` : `[toolResult:${name} ${status}]`;
  }

  if (message.role === "custom") {
    const text = extractCleanText(message.content);
    if (!text) return undefined;
    const customType = typeof message.customType === "string" ? sanitizeInlineText(message.customType) : "";
    const label = customType ? `custom:${customType}` : "custom";
    return `[${label}] ${truncateText(text, maxEntryChars)}`;
  }

  if (message.role === "compactionSummary") {
    const summary = typeof message.summary === "string" ? sanitizeMultilineText(message.summary).trim() : "";
    if (!summary) return undefined;
    return `[compaction] ${truncateText(summary, maxEntryChars)}`;
  }

  if (message.role === "branchSummary") {
    const summary = typeof message.summary === "string" ? sanitizeMultilineText(message.summary).trim() : "";
    if (!summary) return undefined;
    return `[branch_summary] ${truncateText(summary, maxEntryChars)}`;
  }

  if (message.role === "bashExecution") {
    if (message.excludeFromContext === true) return undefined;
    const command = typeof message.command === "string" ? sanitizeInlineText(message.command) : "";
    const output = typeof message.output === "string" ? sanitizeMultilineText(message.output).trim() : "";
    const statusParts: string[] = [];
    if (message.cancelled === true) statusParts.push("cancelled");
    else if (typeof message.exitCode === "number" && Number.isFinite(message.exitCode)) {
      statusParts.push(`exit ${message.exitCode}`);
    }
    if (!command && !output && statusParts.length === 0) return undefined;
    const label = statusParts.length > 0 ? `bash ${statusParts.join(" ")}` : "bash";
    const header = command ? `[${label}] $ ${command}` : `[${label}]`;
    if (!output) return truncateText(header, maxEntryChars);
    const remaining = maxEntryChars - header.length - 1;
    if (remaining <= 0) return truncateText(header, maxEntryChars);
    return `${header}\n${truncateText(output, remaining)}`;
  }

  return undefined;
}

export interface FormatCompactTranscriptOptions {
  maxMessages?: number;
  maxChars?: number;
  maxEntryChars?: number;
}

/**
 * Format recent messages into a compact, control-char-safe transcript strictly bounded by `maxChars`.
 * Preserves the most recent turns when trimming.
 */
export function formatCompactTranscript(
  messages: readonly unknown[],
  options?: FormatCompactTranscriptOptions,
): string {
  const maxMessages = options?.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  const maxEntryChars = options?.maxEntryChars ?? DEFAULT_MAX_ENTRY_CHARS;

  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";

  const sliced = sliceRecentMessages(messages, maxMessages);
  if (sliced.length === 0) return "";

  const toolCalls = buildToolCallMap(sliced);
  const groups: string[] = [];
  for (let i = 0; i < sliced.length; i += 1) {
    const message = sliced[i];
    const entry = formatEntry(message, toolCalls, maxEntryChars);
    if (!entry) continue;

    const group = [entry];
    if (isMessageObject(message) && message.role === "assistant") {
      while (isToolResultMessage(sliced[i + 1])) {
        const result = formatEntry(sliced[++i], toolCalls, maxEntryChars);
        if (result) group.push(result);
      }
    }
    groups.push(group.join("\n"));
  }

  // Keep tool-call groups whole; if the newest group is oversized, keep its prefix.
  const kept: string[] = [];
  let total = 0;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const group = groups[i];
    const addition = kept.length === 0 ? group.length : group.length + 1;
    if (total + addition > maxChars) {
      if (kept.length === 0) {
        kept.push(truncateText(group, maxChars));
      }
      break;
    }
    kept.push(group);
    total += addition;
  }

  kept.reverse();
  return kept.join("\n");
}
