import { sanitizeMultilineText } from "../terminal-text.ts";
import { countLines, describeToolCallTarget, formatTokens, shortenPath, singleLine } from "./format.ts";
import type {
  AnalyzeContextBloatInput,
  AssistantBreakdown,
  BloatCategory,
  BloatItem,
  BloatReport,
  ProjectedEntrySnapshot,
  SystemBreakdown,
  SystemContextFileBreakdown,
  SystemPromptOptionsSnapshot,
} from "./types.ts";

const ESTIMATED_IMAGE_CHARS = 4800;

interface ContentStats {
  text: string;
  chars: number;
  tokens: number;
  lines: number;
  images: number;
}

function inspectTextAndImageContent(content: unknown): ContentStats {
  if (typeof content === "string") {
    const clean = sanitizeMultilineText(content);
    return {
      text: clean,
      chars: content.length,
      tokens: Math.ceil(content.length / 4),
      lines: countLines(clean),
      images: 0,
    };
  }
  if (!Array.isArray(content)) {
    return { text: "", chars: 0, tokens: 0, lines: 0, images: 0 };
  }

  const textParts: string[] = [];
  let chars = 0;
  let images = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as Record<string, unknown>;
    if (typed.type === "text" && typeof typed.text === "string") {
      chars += typed.text.length;
      textParts.push(sanitizeMultilineText(typed.text));
    } else if (typed.type === "image") {
      chars += ESTIMATED_IMAGE_CHARS;
      images += 1;
    }
  }
  const joined = textParts.join("\n");
  return {
    text: joined,
    chars,
    tokens: Math.ceil(chars / 4),
    lines: countLines(joined),
    images,
  };
}

function safeJsonLength(value: unknown): number {
  if (value === undefined) return 0;
  try {
    return JSON.stringify(value).length;
  } catch {
    return String(value).length;
  }
}

export function estimateMessageTokens(message: Record<string, unknown>): number {
  const role = message.role;
  switch (role) {
    case "system": {
      let chars = inspectTextAndImageContent(message.content).chars;
      if (message.sections && typeof message.sections === "object") {
        for (const section of Object.values(message.sections as Record<string, unknown>)) {
          if (typeof section === "string") chars += section.length;
        }
      }
      if (message.toolsAdded) {
        chars += safeJsonLength(message.toolsAdded);
      }
      return Math.ceil(chars / 4);
    }
    case "user":
    case "custom":
    case "toolResult": {
      return inspectTextAndImageContent(message.content).tokens;
    }
    case "assistant": {
      let chars = 0;
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        const typed = block as Record<string, unknown>;
        if (typed.type === "text" && typeof typed.text === "string") {
          chars += typed.text.length;
        } else if (typed.type === "thinking" && typeof typed.thinking === "string") {
          chars += typed.thinking.length;
        } else if (typed.type === "toolCall") {
          const name = typeof typed.name === "string" ? typed.name : "";
          chars += name.length + safeJsonLength(typed.arguments);
        }
      }
      return Math.ceil(chars / 4);
    }
    case "bashExecution": {
      if (message.excludeFromContext) return 0;
      const command = typeof message.command === "string" ? message.command : "";
      const output = typeof message.output === "string" ? message.output : "";
      return Math.ceil((command.length + output.length) / 4);
    }
    case "branchSummary":
    case "compactionSummary": {
      const summary = typeof message.summary === "string" ? message.summary : "";
      return Math.ceil(summary.length / 4);
    }
    default:
      return 0;
  }
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function buildDetailLines(headerMeta: string[], body: string, maxLines = 160): string[] {
  const out = [...headerMeta];
  if (body.trim().length > 0) {
    if (out.length > 0) out.push("");
    const rawLines = sanitizeMultilineText(body).split("\n");
    if (rawLines.length <= maxLines) {
      out.push(...rawLines);
    } else {
      out.push(...rawLines.slice(0, maxLines));
      out.push(`… (+${rawLines.length - maxLines} more lines)`);
    }
  }
  return out;
}

type RawBloatItem = Omit<BloatItem, "percent" | "cumulativePercent">;

interface ProjectedItemContext {
  id: string;
  seq: number;
  tokens: number;
  timestamp: number | undefined;
}

interface IndexedToolCall {
  name: string;
  target: string;
}

function indexToolCalls(projectionEntries: ReadonlyArray<ProjectedEntrySnapshot>): Map<string, IndexedToolCall> {
  const toolCallsById = new Map<string, IndexedToolCall>();
  for (const projected of projectionEntries) {
    for (const message of projected.messages) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (!block || typeof block !== "object") continue;
        const typed = block as Record<string, unknown>;
        if (typed.type === "toolCall" && typeof typed.id === "string" && typeof typed.name === "string") {
          toolCallsById.set(typed.id, {
            name: typed.name,
            target: describeToolCallTarget(typed.name, typed.arguments),
          });
        }
      }
    }
  }
  return toolCallsById;
}

function buildToolResultItem(
  ctx: ProjectedItemContext,
  message: Record<string, unknown>,
  toolCallsById: ReadonlyMap<string, IndexedToolCall>,
): RawBloatItem {
  const stats = inspectTextAndImageContent(message.content);
  const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
  const paired = toolCallId ? toolCallsById.get(toolCallId) : undefined;
  const toolName =
    (typeof message.toolName === "string" && message.toolName.trim()) ||
    paired?.name ||
    "tool";
  const target = paired?.target || "";
  const isError = Boolean(message.isError);
  const baseLabel = target ? `${toolName} ${target}` : toolName;
  const label = isError ? `${baseLabel} [error]` : baseLabel;
  const meta: string[] = [
    `Tool: ${toolName}${target ? ` · ${target}` : ""}${isError ? " (error)" : ""}`,
    `Estimated: ${formatTokens(ctx.tokens)} tokens · ${stats.lines} lines · ${stats.chars} chars${
      stats.images > 0 ? ` · ${stats.images} image${stats.images === 1 ? "" : "s"}` : ""
    }`,
  ];
  const preview =
    stats.text || (stats.images > 0 ? `[${stats.images} image${stats.images === 1 ? "" : "s"}]` : "(empty)");
  return {
    id: ctx.id,
    seq: ctx.seq,
    role: "toolResult",
    category: toolName,
    label,
    tokens: ctx.tokens,
    chars: stats.chars,
    lines: stats.lines,
    images: stats.images,
    isError,
    timestamp: ctx.timestamp,
    preview,
    detailLines: buildDetailLines(meta, preview),
    searchText: `${toolName} toolresult ${target} ${isError ? "error" : ""} ${preview.slice(0, 600)}`.toLowerCase(),
  };
}

function buildAssistantItem(ctx: ProjectedItemContext, message: Record<string, unknown>): RawBloatItem {
  const blocks = Array.isArray(message.content) ? message.content : [];
  let textChars = 0;
  let thinkingChars = 0;
  let toolCallChars = 0;
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const calls: Array<{ name: string; target: string; tokens: number }> = [];

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const typed = block as Record<string, unknown>;
    if (typed.type === "text" && typeof typed.text === "string") {
      textChars += typed.text.length;
      textParts.push(sanitizeMultilineText(typed.text));
    } else if (typed.type === "thinking" && typeof typed.thinking === "string") {
      thinkingChars += typed.thinking.length;
      thinkingParts.push(sanitizeMultilineText(typed.thinking));
    } else if (typed.type === "toolCall") {
      const name = typeof typed.name === "string" ? typed.name : "tool";
      const argChars = name.length + safeJsonLength(typed.arguments);
      toolCallChars += argChars;
      calls.push({
        name,
        target: describeToolCallTarget(name, typed.arguments),
        tokens: Math.ceil(argChars / 4),
      });
    }
  }

  const breakdown: AssistantBreakdown = {
    textTokens: Math.ceil(textChars / 4),
    thinkingTokens: Math.ceil(thinkingChars / 4),
    toolCallTokens: Math.ceil(toolCallChars / 4),
    toolCalls: calls,
  };

  const joinedText = textParts.join("\n").trim();
  const joinedThinking = thinkingParts.join("\n").trim();
  const totalChars = textChars + thinkingChars + toolCallChars;

  let label: string;
  if (
    calls.length > 0 &&
    breakdown.toolCallTokens >= breakdown.textTokens &&
    breakdown.toolCallTokens >= breakdown.thinkingTokens
  ) {
    const callNames = calls
      .slice(0, 2)
      .map((call) => (call.target ? `${call.name} ${call.target}` : call.name))
      .join(", ");
    label = calls.length > 2 ? `calls: ${callNames} (+${calls.length - 2})` : `calls: ${callNames}`;
  } else if (joinedText) {
    label = singleLine(joinedText, 80);
  } else if (joinedThinking) {
    label = `thinking: ${singleLine(joinedThinking, 70)}`;
  } else if (calls.length > 0) {
    label = `calls: ${calls.map((call) => call.name).join(", ")}`;
  } else {
    label = "assistant response";
  }

  const partsMeta: string[] = [];
  if (breakdown.textTokens > 0) partsMeta.push(`text ${formatTokens(breakdown.textTokens)}`);
  if (breakdown.thinkingTokens > 0) partsMeta.push(`thinking ${formatTokens(breakdown.thinkingTokens)}`);
  if (breakdown.toolCallTokens > 0) {
    partsMeta.push(`tool args ${formatTokens(breakdown.toolCallTokens)} (${calls.length})`);
  }

  const previewSections: string[] = [];
  if (partsMeta.length > 0) previewSections.push(`Breakdown: ${partsMeta.join(" · ")}`);
  if (calls.length > 0) {
    const topCalls = [...calls]
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 5)
      .map((call) => `  • ${call.name}${call.target ? ` ${call.target}` : ""} (${formatTokens(call.tokens)} tok)`);
    previewSections.push(`Tool calls:\n${topCalls.join("\n")}`);
  }
  if (joinedText) previewSections.push(joinedText);
  else if (joinedThinking) previewSections.push(`[thinking]\n${joinedThinking}`);

  const detailMeta = [
    `Role: assistant · Estimated: ${formatTokens(ctx.tokens)} tokens`,
    ...(partsMeta.length > 0 ? [`Parts: ${partsMeta.join(" · ")}`] : []),
  ];
  const detailBodyParts: string[] = [];
  if (calls.length > 0) {
    detailBodyParts.push(
      "Tool calls:\n" +
        calls
          .map((call) => `  • ${call.name}${call.target ? ` ${call.target}` : ""} (${formatTokens(call.tokens)} tok)`)
          .join("\n"),
    );
  }
  if (joinedText) detailBodyParts.push(`Response:\n${joinedText}`);
  if (joinedThinking) detailBodyParts.push(`Thinking:\n${joinedThinking}`);

  return {
    id: ctx.id,
    seq: ctx.seq,
    role: "assistant",
    category: "assistant",
    label,
    tokens: ctx.tokens,
    chars: totalChars,
    lines: countLines(joinedText || joinedThinking),
    images: 0,
    timestamp: ctx.timestamp,
    preview: previewSections.join("\n"),
    detailLines: buildDetailLines(detailMeta, detailBodyParts.join("\n\n")),
    searchText: `assistant ${label} ${calls.map((call) => `${call.name} ${call.target}`).join(" ")} ${joinedText.slice(0, 500)}`.toLowerCase(),
    assistantBreakdown: breakdown,
  };
}

function buildUserItem(ctx: ProjectedItemContext, message: Record<string, unknown>): RawBloatItem {
  const stats = inspectTextAndImageContent(message.content);
  const label =
    stats.text.trim().length > 0
      ? singleLine(stats.text, 80)
      : stats.images > 0
        ? `[${stats.images} image${stats.images === 1 ? "" : "s"}]`
        : "user message";
  const preview = stats.text || label;
  const meta = [
    `Role: user · Estimated: ${formatTokens(ctx.tokens)} tokens · ${stats.lines} lines${
      stats.images > 0 ? ` · ${stats.images} image${stats.images === 1 ? "" : "s"}` : ""
    }`,
  ];
  return {
    id: ctx.id,
    seq: ctx.seq,
    role: "user",
    category: "user",
    label,
    tokens: ctx.tokens,
    chars: stats.chars,
    lines: stats.lines,
    images: stats.images,
    timestamp: ctx.timestamp,
    preview,
    detailLines: buildDetailLines(meta, preview),
    searchText: `user ${preview.slice(0, 600)}`.toLowerCase(),
  };
}

function buildBashExecutionItem(ctx: ProjectedItemContext, message: Record<string, unknown>): RawBloatItem {
  const command = typeof message.command === "string" ? sanitizeMultilineText(message.command) : "";
  const output = typeof message.output === "string" ? sanitizeMultilineText(message.output) : "";
  const label = `! ${singleLine(command, 76)}`;
  const preview = `$ ${command}\n${output}`.trim();
  const meta = [
    `Role: user bash (!command) · Estimated: ${formatTokens(ctx.tokens)} tokens · ${countLines(output)} output lines`,
  ];
  return {
    id: ctx.id,
    seq: ctx.seq,
    role: "bashExecution",
    category: "!bash",
    label,
    tokens: ctx.tokens,
    chars: command.length + output.length,
    lines: countLines(preview),
    images: 0,
    timestamp: ctx.timestamp,
    preview,
    detailLines: buildDetailLines(meta, preview),
    searchText: `bash !bash bashexecution ${command} ${output.slice(0, 500)}`.toLowerCase(),
  };
}

function buildSummaryItem(
  ctx: ProjectedItemContext,
  message: Record<string, unknown>,
  isCompaction: boolean,
): RawBloatItem {
  const summary = typeof message.summary === "string" ? sanitizeMultilineText(message.summary) : "";
  const category = isCompaction ? "compaction" : "branch";
  const label = isCompaction ? "compaction summary" : "branch summary";
  const meta = [
    `Role: ${label} · Estimated: ${formatTokens(ctx.tokens)} tokens · ${countLines(summary)} lines`,
  ];
  return {
    id: ctx.id,
    seq: ctx.seq,
    role: isCompaction ? "compactionSummary" : "branchSummary",
    category,
    label,
    tokens: ctx.tokens,
    chars: summary.length,
    lines: countLines(summary),
    images: 0,
    timestamp: ctx.timestamp,
    preview: summary || label,
    detailLines: buildDetailLines(meta, summary),
    searchText: `${category} ${label} ${summary.slice(0, 500)}`.toLowerCase(),
  };
}

function buildSystemMessageItem(ctx: ProjectedItemContext, message: Record<string, unknown>): RawBloatItem {
  const stats = inspectTextAndImageContent(message.content);
  const label = stats.text ? `system: ${singleLine(stats.text, 70)}` : "system message";
  const meta = [`Role: system message · Estimated: ${formatTokens(ctx.tokens)} tokens`];
  return {
    id: ctx.id,
    seq: ctx.seq,
    role: "system",
    category: "system",
    label,
    tokens: ctx.tokens,
    chars: stats.chars,
    lines: stats.lines,
    images: stats.images,
    timestamp: ctx.timestamp,
    preview: stats.text || label,
    detailLines: buildDetailLines(meta, stats.text || label),
    searchText: `system ${stats.text.slice(0, 500)}`.toLowerCase(),
  };
}

function buildCustomItem(ctx: ProjectedItemContext, message: Record<string, unknown>): RawBloatItem {
  const stats = inspectTextAndImageContent(message.content);
  const customType = typeof message.customType === "string" && message.customType ? message.customType : "custom";
  const label = stats.text ? `${customType}: ${singleLine(stats.text, 64)}` : customType;
  const meta = [`Role: custom (${customType}) · Estimated: ${formatTokens(ctx.tokens)} tokens`];
  return {
    id: ctx.id,
    seq: ctx.seq,
    role: "custom",
    category: "custom",
    label,
    tokens: ctx.tokens,
    chars: stats.chars,
    lines: stats.lines,
    images: stats.images,
    timestamp: ctx.timestamp,
    preview: stats.text || customType,
    detailLines: buildDetailLines(meta, stats.text || customType),
    searchText: `custom ${customType} ${stats.text.slice(0, 500)}`.toLowerCase(),
  };
}

function buildProjectedItem(
  ctx: ProjectedItemContext,
  message: Record<string, unknown>,
  toolCallsById: ReadonlyMap<string, IndexedToolCall>,
): RawBloatItem {
  const role = String(message.role ?? "custom");
  switch (role) {
    case "toolResult":
      return buildToolResultItem(ctx, message, toolCallsById);
    case "assistant":
      return buildAssistantItem(ctx, message);
    case "user":
      return buildUserItem(ctx, message);
    case "bashExecution":
      return buildBashExecutionItem(ctx, message);
    case "compactionSummary":
      return buildSummaryItem(ctx, message, true);
    case "branchSummary":
      return buildSummaryItem(ctx, message, false);
    case "system":
      return buildSystemMessageItem(ctx, message);
    default:
      return buildCustomItem(ctx, message);
  }
}

function buildSystemPromptItem(
  systemPrompt: string,
  systemPromptTokens: number,
  unattributedTokens: number,
  systemPromptOptions?: SystemPromptOptionsSnapshot,
): RawBloatItem {
  const contextFiles: SystemContextFileBreakdown[] = (systemPromptOptions?.contextFiles ?? [])
    .map((file) => ({
      path: shortenPath(file.path),
      chars: file.content.length,
      tokens: Math.ceil(file.content.length / 4),
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const contextFilesTokens = contextFiles.reduce((sum, file) => sum + file.tokens, 0);
  const baseTokens = Math.max(0, systemPromptTokens - contextFilesTokens);
  const activeToolCount = systemPromptOptions?.activeTools?.length ?? 0;

  const systemBreakdown: SystemBreakdown = {
    baseTokens,
    contextFiles,
    activeToolCount,
    unattributedTokens,
  };

  const previewLinesList: string[] = [`Base system prompt: ${formatTokens(baseTokens)} tok`];
  if (activeToolCount > 0) {
    previewLinesList.push(`Active tools: ${activeToolCount}`);
  }
  if (contextFiles.length > 0) {
    previewLinesList.push(
      `Context files (${contextFiles.length}):`,
      ...contextFiles.map((file) => `  • ${file.path} (${formatTokens(file.tokens)} tok)`),
    );
  }
  if (unattributedTokens > 0) {
    previewLinesList.push(
      `Tool schemas / tokenizer delta: ~${formatTokens(unattributedTokens)} tok (difference vs reported usage)`,
    );
  }

  const labelParts = ["system prompt"];
  if (contextFiles.length > 0) {
    labelParts.push(`${contextFiles.length} context ${contextFiles.length === 1 ? "file" : "files"}`);
  }
  if (activeToolCount > 0) {
    labelParts.push(`${activeToolCount} tools`);
  }

  const cleanSystem = sanitizeMultilineText(systemPrompt);
  return {
    id: "__system_prompt__",
    seq: 0,
    role: "system",
    category: "system",
    label: labelParts.join(" · "),
    tokens: systemPromptTokens,
    chars: systemPrompt.length,
    lines: countLines(cleanSystem),
    images: 0,
    preview: previewLinesList.join("\n"),
    detailLines: buildDetailLines(
      [`System prompt · Estimated: ${formatTokens(systemPromptTokens)} tokens · ${countLines(cleanSystem)} lines`],
      previewLinesList.join("\n"),
    ),
    searchText: `system prompt instructions ${contextFiles.map((file) => file.path).join(" ")}`.toLowerCase(),
    systemBreakdown,
  };
}

function buildBloatCategories(items: ReadonlyArray<BloatItem>, denom: number): BloatCategory[] {
  const categoryMap = new Map<string, BloatItem[]>();
  for (const entry of items) {
    const list = categoryMap.get(entry.category);
    if (list) list.push(entry);
    else categoryMap.set(entry.category, [entry]);
  }

  return Array.from(categoryMap.entries())
    .map(([category, catItems]) => {
      const sorted = [...catItems].sort((a, b) => b.tokens - a.tokens || a.seq - b.seq);
      const tokens = sorted.reduce((sum, entry) => sum + entry.tokens, 0);
      return {
        category,
        tokens,
        percent: (tokens / denom) * 100,
        count: sorted.length,
        maxItemTokens: sorted[0]?.tokens ?? 0,
        topItems: sorted.slice(0, 6),
      };
    })
    .sort((a, b) => b.tokens - a.tokens || a.category.localeCompare(b.category));
}

export function analyzeContextBloat(input: AnalyzeContextBloatInput): BloatReport {
  const { projectionEntries, contextUsage, systemPrompt, systemPromptOptions } = input;
  const toolCallsById = indexToolCalls(projectionEntries);

  const rawItems: RawBloatItem[] = [];
  let seq = 0;
  let compacted = false;

  for (const projected of projectionEntries) {
    if (projected.sourceEntry.type === "compaction") {
      compacted = true;
    }

    for (let msgIdx = 0; msgIdx < projected.messages.length; msgIdx++) {
      const message = projected.messages[msgIdx]!;
      const tokens = estimateMessageTokens(message);
      if (tokens <= 0) continue;

      seq += 1;
      const id =
        projected.messages.length > 1 ? `${projected.sourceEntry.id}:${msgIdx}` : projected.sourceEntry.id;
      const timestamp = parseTimestamp(message.timestamp) ?? parseTimestamp(projected.sourceEntry.timestamp);
      if (message.role === "compactionSummary") compacted = true;

      rawItems.push(buildProjectedItem({ id, seq, tokens, timestamp }, message, toolCallsById));
    }
  }

  const estimatedMessageTokens = rawItems.reduce((sum, entry) => sum + entry.tokens, 0);
  const systemPromptChars = typeof systemPrompt === "string" ? systemPrompt.length : 0;
  const systemPromptTokens = Math.ceil(systemPromptChars / 4);
  const reportedTokens = contextUsage?.tokens ?? null;
  const contextWindow = contextUsage?.contextWindow ?? null;
  const contextPercent = contextUsage?.percent ?? null;

  const rawUnattributed =
    reportedTokens != null ? reportedTokens - estimatedMessageTokens - systemPromptTokens : 0;
  const unattributedTokens = rawUnattributed > 0 ? rawUnattributed : 0;

  if (systemPromptTokens > 0) {
    rawItems.unshift(
      buildSystemPromptItem(systemPrompt ?? "", systemPromptTokens, unattributedTokens, systemPromptOptions),
    );
  }

  const estimatedTotalTokens = rawItems.reduce((sum, entry) => sum + entry.tokens, 0);
  const denom = Math.max(1, estimatedTotalTokens);

  let runningTokens = 0;
  const items: BloatItem[] = rawItems.map((entry) => {
    runningTokens += entry.tokens;
    return {
      ...entry,
      percent: (entry.tokens / denom) * 100,
      cumulativePercent: (runningTokens / denom) * 100,
    };
  });

  const largestItems = [...items].sort((a, b) => {
    if (b.tokens !== a.tokens) return b.tokens - a.tokens;
    return a.seq - b.seq;
  });

  return {
    items,
    largestItems,
    categories: buildBloatCategories(items, denom),
    estimatedTotalTokens,
    estimatedMessageTokens,
    systemPromptTokens,
    unattributedTokens,
    reportedTokens,
    contextWindow,
    contextPercent,
    messageCount: items.filter((entry) => entry.seq > 0).length,
    compacted,
  };
}

export function filterBloatItems(
  items: ReadonlyArray<BloatItem>,
  query: string,
  categoryFilter?: string,
): BloatItem[] {
  const byCategory = categoryFilter ? items.filter((entry) => entry.category === categoryFilter) : [...items];
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return byCategory;
  return byCategory.filter((entry) => terms.every((term) => entry.searchText.includes(term)));
}

export function filterBloatCategories(
  categories: ReadonlyArray<BloatCategory>,
  query: string,
): BloatCategory[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return [...categories];
  return categories.filter((cat) => {
    const haystack = `${cat.category} ${cat.topItems.map((entry) => entry.label).join(" ")}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
