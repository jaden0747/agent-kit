export type BloatViewMode = "largest" | "categories" | "timeline";

export interface ShortcutHint {
  key: string;
  label: string;
}

export interface AssistantBreakdown {
  textTokens: number;
  thinkingTokens: number;
  toolCallTokens: number;
  toolCalls: Array<{ name: string; target: string; tokens: number }>;
}

export interface SystemContextFileBreakdown {
  path: string;
  tokens: number;
  chars: number;
}

export interface SystemBreakdown {
  baseTokens: number;
  contextFiles: SystemContextFileBreakdown[];
  activeToolCount: number;
  unattributedTokens: number;
}

export interface BloatItem {
  id: string;
  seq: number; // 0 for system prompt, 1..N for projected session entries
  role:
    | "system"
    | "user"
    | "assistant"
    | "toolResult"
    | "bashExecution"
    | "compactionSummary"
    | "branchSummary"
    | "custom";
  category: string; // e.g. "read", "bash", "assistant", "user", "system", "compaction"
  label: string;
  tokens: number;
  percent: number; // 0..100 of estimatedTotalTokens
  cumulativePercent: number; // 0..100 along timeline
  chars: number;
  lines: number;
  images: number;
  isError?: boolean;
  timestamp?: number;
  preview: string;
  detailLines: string[];
  searchText: string;
  assistantBreakdown?: AssistantBreakdown;
  systemBreakdown?: SystemBreakdown;
}

export interface BloatCategory {
  category: string;
  tokens: number;
  percent: number;
  count: number;
  maxItemTokens: number;
  topItems: BloatItem[];
}

export interface ContextUsageSnapshot {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface SystemPromptOptionsSnapshot {
  contextFiles?: ReadonlyArray<{ path: string; content: string }>;
  activeTools?: ReadonlyArray<string>;
}

export interface ProjectedEntrySnapshot {
  sourceEntry: {
    id: string;
    type: string;
    timestamp?: string | number;
  };
  messages: ReadonlyArray<Record<string, unknown>>;
}

export interface AnalyzeContextBloatInput {
  projectionEntries: ReadonlyArray<ProjectedEntrySnapshot>;
  contextUsage?: ContextUsageSnapshot;
  systemPrompt?: string;
  systemPromptOptions?: SystemPromptOptionsSnapshot;
}

export interface BloatReport {
  items: BloatItem[]; // chronological order (seq 0..N)
  largestItems: BloatItem[]; // sorted by tokens desc, seq asc
  categories: BloatCategory[]; // sorted by tokens desc
  estimatedTotalTokens: number;
  estimatedMessageTokens: number;
  systemPromptTokens: number;
  unattributedTokens: number;
  reportedTokens: number | null;
  contextWindow: number | null;
  contextPercent: number | null;
  messageCount: number;
  compacted: boolean;
}

const ESTIMATED_IMAGE_CHARS = 4800;

export function sanitizeDisplayText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

export function formatTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1000) return `${safe}`;
  if (safe < 10_000) return `${(safe / 1000).toFixed(1)}k`;
  if (safe < 1_000_000) return `${Math.round(safe / 1000)}k`;
  return `${(safe / 1_000_000).toFixed(2)}M`;
}

export function formatPercent(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return "0%";
  if (percent < 1) return "<1%";
  return `${Math.round(percent)}%`;
}

export function countLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r\n|\r|\n/).length;
}

export function singleLine(text: string, maxChars = 120): string {
  const collapsed = sanitizeDisplayText(text).replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

interface ContentStats {
  text: string;
  chars: number;
  tokens: number;
  lines: number;
  images: number;
}

function inspectTextAndImageContent(content: unknown): ContentStats {
  if (typeof content === "string") {
    const clean = sanitizeDisplayText(content);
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
      textParts.push(sanitizeDisplayText(typed.text));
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

function safeJsonLength(value: unknown): number {
  if (value === undefined) return 0;
  try {
    return JSON.stringify(value).length;
  } catch {
    return String(value).length;
  }
}

function shortenPath(rawPath: string): string {
  const clean = sanitizeDisplayText(rawPath).trim();
  if (!clean) return "";
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 3) return clean;
  return `…/${parts.slice(-3).join("/")}`;
}

export function describeToolCallTarget(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  const pathVal =
    typeof record.path === "string"
      ? record.path
      : typeof record.file === "string"
        ? record.file
        : typeof record.filePath === "string"
          ? record.filePath
          : undefined;

  if (name === "read" && pathVal) {
    const base = shortenPath(pathVal);
    const offset = typeof record.offset === "number" ? record.offset : undefined;
    const limit = typeof record.limit === "number" ? record.limit : undefined;
    if (offset != null && limit != null) return `${base}:${offset}-${offset + limit - 1}`;
    if (offset != null) return `${base}:${offset}+`;
    return base;
  }
  if ((name === "edit" || name === "write" || name === "ls") && pathVal) {
    return shortenPath(pathVal);
  }
  if (name === "bash" || name === "powershell") {
    const cmd = typeof record.command === "string" ? record.command : "";
    return singleLine(cmd, 80);
  }
  if (name === "grep") {
    const pattern = typeof record.pattern === "string" ? singleLine(record.pattern, 40) : "";
    const target = pathVal ? ` ${shortenPath(pathVal)}` : "";
    return pattern ? `"${pattern}"${target}` : target.trim();
  }
  if (name === "find") {
    const pattern = typeof record.pattern === "string" ? singleLine(record.pattern, 40) : "";
    const target = pathVal ? ` ${shortenPath(pathVal)}` : "";
    return `${pattern}${target}`.trim();
  }

  if (pathVal) return shortenPath(pathVal);
  for (const key of ["url", "query", "command", "pattern", "prompt", "name", "id"]) {
    if (typeof record[key] === "string" && record[key].trim()) {
      return singleLine(record[key], 70);
    }
  }
  for (const value of Object.values(record)) {
    if (typeof value === "string" && value.trim()) {
      return singleLine(value, 70);
    }
  }
  return "";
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
    const rawLines = sanitizeDisplayText(body).split("\n");
    if (rawLines.length <= maxLines) {
      out.push(...rawLines);
    } else {
      out.push(...rawLines.slice(0, maxLines));
      out.push(`… (+${rawLines.length - maxLines} more lines)`);
    }
  }
  return out;
}

export function analyzeContextBloat(input: AnalyzeContextBloatInput): BloatReport {
  const { projectionEntries, contextUsage, systemPrompt, systemPromptOptions } = input;

  // First pass: index tool calls so toolResult entries get human-readable labels.
  const toolCallsById = new Map<string, { name: string; target: string }>();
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

  const rawItems: Omit<BloatItem, "percent" | "cumulativePercent">[] = [];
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
        projected.messages.length > 1
          ? `${projected.sourceEntry.id}:${msgIdx}`
          : projected.sourceEntry.id;
      const timestamp = parseTimestamp(message.timestamp) ?? parseTimestamp(projected.sourceEntry.timestamp);
      const role = String(message.role ?? "custom");

      if (role === "toolResult") {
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
          `Estimated: ${formatTokens(tokens)} tokens · ${stats.lines} lines · ${stats.chars} chars${
            stats.images > 0 ? ` · ${stats.images} image${stats.images === 1 ? "" : "s"}` : ""
          }`,
        ];
        const preview =
          stats.text || (stats.images > 0 ? `[${stats.images} image${stats.images === 1 ? "" : "s"}]` : "(empty)");
        rawItems.push({
          id,
          seq,
          role: "toolResult",
          category: toolName,
          label,
          tokens,
          chars: stats.chars,
          lines: stats.lines,
          images: stats.images,
          isError,
          timestamp,
          preview,
          detailLines: buildDetailLines(meta, preview),
          searchText: `${toolName} toolresult ${target} ${isError ? "error" : ""} ${preview.slice(0, 600)}`.toLowerCase(),
        });
        continue;
      }

      if (role === "assistant") {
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
            textParts.push(sanitizeDisplayText(typed.text));
          } else if (typed.type === "thinking" && typeof typed.thinking === "string") {
            thinkingChars += typed.thinking.length;
            thinkingParts.push(sanitizeDisplayText(typed.thinking));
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
        if (calls.length > 0 && breakdown.toolCallTokens >= breakdown.textTokens && breakdown.toolCallTokens >= breakdown.thinkingTokens) {
          const callNames = calls
            .slice(0, 2)
            .map((c) => (c.target ? `${c.name} ${c.target}` : c.name))
            .join(", ");
          label = calls.length > 2 ? `calls: ${callNames} (+${calls.length - 2})` : `calls: ${callNames}`;
        } else if (joinedText) {
          label = singleLine(joinedText, 80);
        } else if (joinedThinking) {
          label = `thinking: ${singleLine(joinedThinking, 70)}`;
        } else if (calls.length > 0) {
          label = `calls: ${calls.map((c) => c.name).join(", ")}`;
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
            .map((c) => `  • ${c.name}${c.target ? ` ${c.target}` : ""} (${formatTokens(c.tokens)} tok)`);
          previewSections.push(`Tool calls:\n${topCalls.join("\n")}`);
        }
        if (joinedText) previewSections.push(joinedText);
        else if (joinedThinking) previewSections.push(`[thinking]\n${joinedThinking}`);

        const preview = previewSections.join("\n");
        const detailMeta = [
          `Role: assistant · Estimated: ${formatTokens(tokens)} tokens`,
          ...(partsMeta.length > 0 ? [`Parts: ${partsMeta.join(" · ")}`] : []),
        ];
        const detailBodyParts: string[] = [];
        if (calls.length > 0) {
          detailBodyParts.push(
            "Tool calls:\n" +
              calls
                .map((c) => `  • ${c.name}${c.target ? ` ${c.target}` : ""} (${formatTokens(c.tokens)} tok)`)
                .join("\n"),
          );
        }
        if (joinedText) detailBodyParts.push(`Response:\n${joinedText}`);
        if (joinedThinking) detailBodyParts.push(`Thinking:\n${joinedThinking}`);

        rawItems.push({
          id,
          seq,
          role: "assistant",
          category: "assistant",
          label,
          tokens,
          chars: totalChars,
          lines: countLines(joinedText || joinedThinking),
          images: 0,
          timestamp,
          preview,
          detailLines: buildDetailLines(detailMeta, detailBodyParts.join("\n\n")),
          searchText: `assistant ${label} ${calls.map((c) => `${c.name} ${c.target}`).join(" ")} ${joinedText.slice(0, 500)}`.toLowerCase(),
          assistantBreakdown: breakdown,
        });
        continue;
      }

      if (role === "user") {
        const stats = inspectTextAndImageContent(message.content);
        const label =
          stats.text.trim().length > 0
            ? singleLine(stats.text, 80)
            : stats.images > 0
              ? `[${stats.images} image${stats.images === 1 ? "" : "s"}]`
              : "user message";
        const preview = stats.text || label;
        const meta = [
          `Role: user · Estimated: ${formatTokens(tokens)} tokens · ${stats.lines} lines${
            stats.images > 0 ? ` · ${stats.images} image${stats.images === 1 ? "" : "s"}` : ""
          }`,
        ];
        rawItems.push({
          id,
          seq,
          role: "user",
          category: "user",
          label,
          tokens,
          chars: stats.chars,
          lines: stats.lines,
          images: stats.images,
          timestamp,
          preview,
          detailLines: buildDetailLines(meta, preview),
          searchText: `user ${preview.slice(0, 600)}`.toLowerCase(),
        });
        continue;
      }

      if (role === "bashExecution") {
        const command = typeof message.command === "string" ? sanitizeDisplayText(message.command) : "";
        const output = typeof message.output === "string" ? sanitizeDisplayText(message.output) : "";
        const label = `! ${singleLine(command, 76)}`;
        const preview = `$ ${command}\n${output}`.trim();
        const meta = [
          `Role: user bash (!command) · Estimated: ${formatTokens(tokens)} tokens · ${countLines(output)} output lines`,
        ];
        rawItems.push({
          id,
          seq,
          role: "bashExecution",
          category: "!bash",
          label,
          tokens,
          chars: command.length + output.length,
          lines: countLines(preview),
          images: 0,
          timestamp,
          preview,
          detailLines: buildDetailLines(meta, preview),
          searchText: `bash !bash bashexecution ${command} ${output.slice(0, 500)}`.toLowerCase(),
        });
        continue;
      }

      if (role === "compactionSummary" || role === "branchSummary") {
        const summary = typeof message.summary === "string" ? sanitizeDisplayText(message.summary) : "";
        const isCompaction = role === "compactionSummary";
        if (isCompaction) compacted = true;
        const category = isCompaction ? "compaction" : "branch";
        const label = isCompaction ? "compaction summary" : "branch summary";
        const meta = [
          `Role: ${label} · Estimated: ${formatTokens(tokens)} tokens · ${countLines(summary)} lines`,
        ];
        rawItems.push({
          id,
          seq,
          role: isCompaction ? "compactionSummary" : "branchSummary",
          category,
          label,
          tokens,
          chars: summary.length,
          lines: countLines(summary),
          images: 0,
          timestamp,
          preview: summary || label,
          detailLines: buildDetailLines(meta, summary),
          searchText: `${category} ${label} ${summary.slice(0, 500)}`.toLowerCase(),
        });
        continue;
      }

      if (role === "system") {
        const stats = inspectTextAndImageContent(message.content);
        const label = stats.text ? `system: ${singleLine(stats.text, 70)}` : "system message";
        const meta = [`Role: system message · Estimated: ${formatTokens(tokens)} tokens`];
        rawItems.push({
          id,
          seq,
          role: "system",
          category: "system",
          label,
          tokens,
          chars: stats.chars,
          lines: stats.lines,
          images: stats.images,
          timestamp,
          preview: stats.text || label,
          detailLines: buildDetailLines(meta, stats.text || label),
          searchText: `system ${stats.text.slice(0, 500)}`.toLowerCase(),
        });
        continue;
      }

      // Custom or unknown role
      const stats = inspectTextAndImageContent(message.content);
      const customType = typeof message.customType === "string" && message.customType ? message.customType : "custom";
      const label = stats.text ? `${customType}: ${singleLine(stats.text, 64)}` : customType;
      const meta = [`Role: custom (${customType}) · Estimated: ${formatTokens(tokens)} tokens`];
      rawItems.push({
        id,
        seq,
        role: "custom",
        category: "custom",
        label,
        tokens,
        chars: stats.chars,
        lines: stats.lines,
        images: stats.images,
        timestamp,
        preview: stats.text || customType,
        detailLines: buildDetailLines(meta, stats.text || customType),
        searchText: `custom ${customType} ${stats.text.slice(0, 500)}`.toLowerCase(),
      });
    }
  }

  const estimatedMessageTokens = rawItems.reduce((sum, item) => sum + item.tokens, 0);
  const systemPromptChars = typeof systemPrompt === "string" ? systemPrompt.length : 0;
  const systemPromptTokens = Math.ceil(systemPromptChars / 4);
  const reportedTokens = contextUsage?.tokens ?? null;
  const contextWindow = contextUsage?.contextWindow ?? null;
  const contextPercent = contextUsage?.percent ?? null;

  const rawUnattributed =
    reportedTokens != null ? reportedTokens - estimatedMessageTokens - systemPromptTokens : 0;
  const unattributedTokens = rawUnattributed > 0 ? rawUnattributed : 0;

  if (systemPromptTokens > 0) {
    const contextFiles: SystemContextFileBreakdown[] = (systemPromptOptions?.contextFiles ?? [])
      .map((file) => ({
        path: shortenPath(file.path),
        chars: file.content.length,
        tokens: Math.ceil(file.content.length / 4),
      }))
      .sort((a, b) => b.tokens - a.tokens);

    const contextFilesTokens = contextFiles.reduce((sum, f) => sum + f.tokens, 0);
    const baseTokens = Math.max(0, systemPromptTokens - contextFilesTokens);
    const activeToolCount = systemPromptOptions?.activeTools?.length ?? 0;

    const systemBreakdown: SystemBreakdown = {
      baseTokens,
      contextFiles,
      activeToolCount,
      unattributedTokens,
    };

    const previewLinesList: string[] = [
      `Base system prompt: ${formatTokens(baseTokens)} tok`,
    ];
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

    const cleanSystem = sanitizeDisplayText(systemPrompt ?? "");
    rawItems.unshift({
      id: "__system_prompt__",
      seq: 0,
      role: "system",
      category: "system",
      label: labelParts.join(" · "),
      tokens: systemPromptTokens,
      chars: systemPromptChars,
      lines: countLines(cleanSystem),
      images: 0,
      preview: previewLinesList.join("\n"),
      detailLines: buildDetailLines(
        [`System prompt · Estimated: ${formatTokens(systemPromptTokens)} tokens · ${countLines(cleanSystem)} lines`],
        previewLinesList.join("\n"),
      ),
      searchText: `system prompt instructions ${contextFiles.map((f) => f.path).join(" ")}`.toLowerCase(),
      systemBreakdown,
    });
  }

  const estimatedTotalTokens = rawItems.reduce((sum, item) => sum + item.tokens, 0);
  const denom = Math.max(1, estimatedTotalTokens);

  let runningTokens = 0;
  const items: BloatItem[] = rawItems.map((item) => {
    runningTokens += item.tokens;
    return {
      ...item,
      percent: (item.tokens / denom) * 100,
      cumulativePercent: (runningTokens / denom) * 100,
    };
  });

  const largestItems = [...items].sort((a, b) => {
    if (b.tokens !== a.tokens) return b.tokens - a.tokens;
    return a.seq - b.seq;
  });

  const categoryMap = new Map<string, BloatItem[]>();
  for (const item of items) {
    const list = categoryMap.get(item.category);
    if (list) list.push(item);
    else categoryMap.set(item.category, [item]);
  }

  const categories: BloatCategory[] = Array.from(categoryMap.entries())
    .map(([category, catItems]) => {
      const sorted = [...catItems].sort((a, b) => b.tokens - a.tokens || a.seq - b.seq);
      const tokens = sorted.reduce((sum, i) => sum + i.tokens, 0);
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

  return {
    items,
    largestItems,
    categories,
    estimatedTotalTokens,
    estimatedMessageTokens,
    systemPromptTokens,
    unattributedTokens,
    reportedTokens,
    contextWindow,
    contextPercent,
    messageCount: items.filter((item) => item.seq > 0).length,
    compacted,
  };
}

export function filterBloatItems(
  items: ReadonlyArray<BloatItem>,
  query: string,
  categoryFilter?: string,
): BloatItem[] {
  const byCategory = categoryFilter
    ? items.filter((item) => item.category === categoryFilter)
    : [...items];
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return byCategory;
  return byCategory.filter((item) => terms.every((term) => item.searchText.includes(term)));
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
    const haystack = `${cat.category} ${cat.topItems.map((i) => i.label).join(" ")}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export function nextViewMode(mode: BloatViewMode): BloatViewMode {
  switch (mode) {
    case "largest":
      return "categories";
    case "categories":
      return "timeline";
    case "timeline":
      return "largest";
  }
}

export function viewModeLabel(mode: BloatViewMode): string {
  switch (mode) {
    case "largest":
      return "largest";
    case "categories":
      return "categories";
    case "timeline":
      return "timeline";
  }
}

export function renderBar(percent: number, maxBlocks: number): string {
  if (maxBlocks <= 0) return "";
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = clamped > 0 ? Math.max(1, Math.round((clamped / 100) * maxBlocks)) : 0;
  return "█".repeat(Math.min(maxBlocks, filled));
}

export function formatCategorySummarySegments(
  categories: ReadonlyArray<BloatCategory>,
  maxSegments = 4,
): Array<{ category: string; percent: number; text: string }> {
  if (categories.length === 0) return [];
  const head = categories.slice(0, maxSegments);
  const tail = categories.slice(maxSegments);
  const result = head.map((cat) => ({
    category: cat.category,
    percent: cat.percent,
    text: `${cat.category} ${formatPercent(cat.percent)}`,
  }));
  if (tail.length > 0) {
    const otherPercent = tail.reduce((sum, c) => sum + c.percent, 0);
    if (otherPercent >= 1) {
      result.push({
        category: "other",
        percent: otherPercent,
        text: `other ${formatPercent(otherPercent)}`,
      });
    }
  }
  return result;
}

export function previewLines(text: string, maxLines: number): { lines: string[]; remaining: number } {
  const clean = sanitizeDisplayText(text);
  const all = clean.split("\n");
  if (all.length <= maxLines) {
    return { lines: all, remaining: 0 };
  }
  return {
    lines: all.slice(0, maxLines),
    remaining: all.length - maxLines,
  };
}

export function bloatShortcuts(options: {
  mode: BloatViewMode;
  expanded: boolean;
  hasSelection: boolean;
  hasFilter: boolean;
}): ShortcutHint[] {
  if (options.expanded) {
    return [
      { key: "↑↓", label: "scroll" },
      { key: "PgUp/Dn", label: "page" },
      { key: "Enter/Esc", label: "back" },
    ];
  }

  const hints: ShortcutHint[] = [
    { key: "Tab", label: `view (${viewModeLabel(options.mode)})` },
  ];
  if (options.hasSelection) {
    hints.push({ key: "↑↓", label: "move" });
    hints.push({
      key: "Enter",
      label: options.mode === "categories" ? "drill in" : "inspect",
    });
  }
  if (options.hasFilter) {
    hints.push({ key: "Ctrl+U", label: "clear filter" });
  }
  hints.push({ key: "Esc", label: "close" });
  return hints;
}

export function layoutShortcutRows(
  hints: readonly ShortcutHint[],
  maxWidth: number,
  measure: (text: string) => number = (s) => s.length,
  separator = " · ",
): ShortcutHint[][] {
  if (hints.length === 0) return [];
  const sepWidth = measure(separator);
  const rows: ShortcutHint[][] = [];
  let current: ShortcutHint[] = [];
  let currentWidth = 0;

  for (const hint of hints) {
    const hintWidth = measure(`${hint.key} ${hint.label}`);
    if (current.length === 0) {
      current.push(hint);
      currentWidth = hintWidth;
    } else if (currentWidth + sepWidth + hintWidth <= maxWidth) {
      current.push(hint);
      currentWidth += sepWidth + hintWidth;
    } else {
      rows.push(current);
      current = [hint];
      currentWidth = hintWidth;
    }
  }

  if (current.length > 0) rows.push(current);
  return rows;
}
