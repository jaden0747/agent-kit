export type BloatViewMode = "largest" | "categories" | "timeline";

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
