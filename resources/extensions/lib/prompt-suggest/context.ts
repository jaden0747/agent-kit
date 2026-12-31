import { MAX_CONTEXT_CHARS, MAX_MESSAGES, MAX_TOOL_TARGET_CHARS } from "./config.ts";
import { sanitizeInlineText } from "../terminal-text.ts";
import type { SuggestionContext } from "./types.ts";

export const SYSTEM_PROMPT = [
  "You are ghostwriting the USER's next message in a coding CLI chat.",
  "Write FROM the user's point of view in response to the last Assistant message.",
  "If the assistant asked a question or offered options, predict the user's concise likely answer or choice — do NOT repeat, rephrase, or quote the assistant's question or sentence.",
  "If the assistant just finished a task, predict the single most logical next request or follow-up command.",
  "Output ONLY the user's message: one short line (12 words or fewer), matching the user's language.",
  "No 'User:' prefix, no quotes, no explanations, no markdown, no code fences.",
  "If there is no clear reply, output an empty string.",
].join(" ");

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
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function truncateHeadTail(text: string, maxChars: number, headChars = 300): string {
  if (text.length <= maxChars) return text;
  const head = Math.min(headChars, Math.max(0, Math.floor(maxChars / 4)));
  const tail = Math.max(0, maxChars - head - 1);
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

function extractTextParts(content: unknown): string {
  if (typeof content === "string") return sanitizeInlineText(content);
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const part of content as ContentPart[]) {
    if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
      const clean = sanitizeInlineText(part.text);
      if (clean) chunks.push(clean);
    }
  }
  return chunks.join(" ");
}

function shortToolTarget(args: unknown): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file", "filePath", "TargetFile", "AbsolutePath", "pattern", "query", "command", "CommandLine", "url"]) {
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

function buildToolCallMap(messages: readonly MessageLike[]): Map<string, { name: string; target: string }> {
  const map = new Map<string, { name: string; target: string }>();
  for (const message of messages) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content as ContentPart[]) {
      if (part && typeof part === "object" && part.type === "toolCall" && typeof part.id === "string") {
        const name = typeof part.name === "string" ? sanitizeInlineText(part.name) : "tool";
        const target = shortToolTarget(part.arguments);
        map.set(part.id, { name, target });
      }
    }
  }
  return map;
}

function formatMessageEntry(
  message: MessageLike,
  toolCalls: Map<string, { name: string; target: string }>,
): string | undefined {
  if (!message || typeof message !== "object") return undefined;

  if (message.role === "user") {
    const text = extractTextParts(message.content);
    if (!text) return undefined;
    return `User: ${truncateText(text, 1500)}`;
  }

  if (message.role === "assistant") {
    const text = extractTextParts(message.content);
    if (!text) return undefined;
    return `Assistant: ${truncateHeadTail(text, 1500)}`;
  }

  if (message.role === "toolResult") {
    const id = typeof message.toolCallId === "string" ? message.toolCallId : "";
    const meta = id ? toolCalls.get(id) : undefined;
    const name = meta?.name || (typeof message.toolName === "string" ? sanitizeInlineText(message.toolName) : "tool");
    const target = meta?.target ? ` ${meta.target}` : "";
    const status = message.isError === true ? "err" : "ok";
    return `Tool: ${name}${target} ${status}`;
  }

  return undefined;
}

/**
 * Extract a trimmed transcript of the last 6-10 messages (~6-8k chars) plus concise tool summaries.
 * Returns undefined when no completed conversation turns exist yet.
 */
export function extractSuggestionContext(
  messages: readonly unknown[],
  maxMessages = MAX_MESSAGES,
  maxChars = MAX_CONTEXT_CHARS,
): SuggestionContext | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;

  const typed = messages as readonly MessageLike[];
  const toolCalls = buildToolCallMap(typed);
  const formatted: string[] = [];

  // Walk newest -> oldest so we keep the freshest context and compact consecutive tool summaries.
  for (let i = typed.length - 1; i >= 0 && formatted.length < maxMessages; i -= 1) {
    const line = formatMessageEntry(typed[i], toolCalls);
    if (!line) continue;
    formatted.push(line);
  }

  if (formatted.length === 0) return undefined;
  formatted.reverse();

  // Require at least one assistant reply before predicting the next user prompt.
  if (!formatted.some((line) => line.startsWith("Assistant:") || line.startsWith("Tool:"))) {
    return undefined;
  }

  const kept: string[] = [];
  let total = 0;
  for (let i = formatted.length - 1; i >= 0; i -= 1) {
    const line = formatted[i];
    const addition = kept.length === 0 ? line.length : line.length + 1;
    if (kept.length > 0 && total + addition > maxChars) break;
    kept.push(line);
    total += addition;
  }
  kept.reverse();

  const cue = "\n\nNext message the user would type (do not repeat the assistant):";
  const bodyBudget = Math.max(0, maxChars - cue.length);
  const userMessage = `${truncateText(kept.join("\n"), bodyBudget)}${cue}`;
  return {
    systemPrompt: SYSTEM_PROMPT,
    userMessage,
    messageCount: kept.length,
  };
}
