import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeContextBloat,
  bloatShortcuts,
  describeToolCallTarget,
  estimateMessageTokens,
  filterBloatCategories,
  filterBloatItems,
  formatCategorySummarySegments,
  formatPercent,
  formatTokens,
  layoutShortcutRows,
  nextViewMode,
  renderBar,
} from "../resources/extensions/lib/context-bloat.ts";

test("estimateMessageTokens matches Pi chars/4 and image/bash exclusion semantics", () => {
  assert.equal(
    estimateMessageTokens({ role: "user", content: [{ type: "text", text: "12345678" }] }),
    2,
  );
  assert.equal(
    estimateMessageTokens({
      role: "user",
      content: [{ type: "image", data: "abc", mimeType: "image/png" }],
    }),
    1200,
  );
  assert.equal(
    estimateMessageTokens({
      role: "bashExecution",
      command: "ls -la",
      output: "huge output".repeat(100),
      excludeFromContext: true,
    }),
    0,
  );
  assert.equal(
    estimateMessageTokens({
      role: "bashExecution",
      command: "echo hi",
      output: "hi\n",
      excludeFromContext: false,
    }),
    3,
  );
  assert.equal(
    estimateMessageTokens({
      role: "compactionSummary",
      summary: "abcd".repeat(50),
    }),
    50,
  );
});

test("describeToolCallTarget formats common tools cleanly", () => {
  assert.equal(
    describeToolCallTarget("read", { path: "/Users/phong/project/src/core/parser.ts", offset: 10, limit: 50 }),
    "…/src/core/parser.ts:10-59",
  );
  assert.equal(
    describeToolCallTarget("bash", { command: "npm test\n  -- --watch=false" }),
    "npm test -- --watch=false",
  );
  assert.equal(
    describeToolCallTarget("grep", { pattern: "SessionProjection", path: "src/core" }),
    '"SessionProjection" src/core',
  );
  assert.equal(describeToolCallTarget("write", { path: "README.md" }), "README.md");
});

test("analyzeContextBloat pairs toolResults with toolCalls, computes breakdowns, and sorts largest-first", () => {
  const hugeFile = "const x = 1;\n".repeat(400); // ~5200 chars -> 1300 tok
  const testOutput = "PASS test/a.test.mjs\n".repeat(120); // ~2520 chars -> 630 tok
  const systemPrompt = "Base prompt instructions.\n" + "AGENTS rule.\n".repeat(80);

  const report = analyzeContextBloat({
    projectionEntries: [
      {
        sourceEntry: { id: "c1", type: "compaction" },
        messages: [{ role: "compactionSummary", summary: "Previous summary text.".repeat(20) }],
      },
      {
        sourceEntry: { id: "u1", type: "message" },
        messages: [{ role: "user", content: [{ type: "text", text: "Fix the parser bug and run tests" }] }],
      },
      {
        sourceEntry: { id: "a1", type: "message" },
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Let me inspect the parser file first. ".repeat(30) },
              {
                type: "toolCall",
                id: "call_read_1",
                name: "read",
                arguments: { path: "/repo/src/core/parser.ts", offset: 1, limit: 400 },
              },
              {
                type: "toolCall",
                id: "call_bash_1",
                name: "bash",
                arguments: { command: "node --test" },
              },
            ],
          },
        ],
      },
      {
        sourceEntry: { id: "tr1", type: "message" },
        messages: [
          {
            role: "toolResult",
            toolCallId: "call_read_1",
            toolName: "read",
            content: [{ type: "text", text: hugeFile }],
            isError: false,
          },
        ],
      },
      {
        sourceEntry: { id: "tr2", type: "message" },
        messages: [
          {
            role: "toolResult",
            toolCallId: "call_bash_1",
            toolName: "bash",
            content: [{ type: "text", text: testOutput }],
            isError: true,
          },
        ],
      },
      {
        sourceEntry: { id: "b1", type: "message" },
        messages: [
          {
            role: "bashExecution",
            command: "git status",
            output: "clean",
            excludeFromContext: true,
          },
        ],
      },
    ],
    contextUsage: { tokens: 3200, contextWindow: 200_000, percent: 1.6 },
    systemPrompt,
    systemPromptOptions: {
      contextFiles: [{ path: "/repo/AGENTS.md", content: "AGENTS rule.\n".repeat(60) }],
      activeTools: ["read", "bash", "edit", "write"],
    },
  });

  assert.equal(report.compacted, true);
  assert.equal(report.reportedTokens, 3200);
  assert.equal(report.contextWindow, 200_000);
  assert.equal(report.messageCount, 5); // compaction + user + assistant + 2 toolResults (excluded bash omitted)

  // Largest item should be the huge read toolResult
  assert.equal(report.largestItems[0].category, "read");
  assert.equal(report.largestItems[0].label, "read …/src/core/parser.ts:1-400");
  assert.equal(report.largestItems[0].tokens, Math.ceil(hugeFile.length / 4));

  // Error toolResult gets tagged
  const bashItem = report.items.find((i) => i.category === "bash");
  assert.ok(bashItem);
  assert.equal(bashItem.isError, true);
  assert.match(bashItem.label, /bash node --test \[error\]/);

  // Assistant breakdown records thinking + toolCall args
  const asstItem = report.items.find((i) => i.role === "assistant");
  assert.ok(asstItem?.assistantBreakdown);
  assert.ok(asstItem.assistantBreakdown.thinkingTokens > 200);
  assert.equal(asstItem.assistantBreakdown.toolCalls.length, 2);

  // System item includes context file breakdown and sits at seq 0
  assert.equal(report.items[0].id, "__system_prompt__");
  assert.equal(report.items[0].seq, 0);
  assert.equal(report.items[0].systemBreakdown?.contextFiles.length, 1);
  assert.equal(report.items[0].systemBreakdown?.activeToolCount, 4);

  // Timeline cumulative percentage ends at 100%
  const last = report.items[report.items.length - 1];
  assert.ok(Math.abs(last.cumulativePercent - 100) < 0.001);

  // Categories are sorted descending by tokens
  assert.equal(report.categories[0].category, "read");
  for (let i = 1; i < report.categories.length; i++) {
    assert.ok(report.categories[i - 1].tokens >= report.categories[i].tokens);
  }
});

test("analyzeContextBloat handles empty sessions cleanly", () => {
  const report = analyzeContextBloat({
    projectionEntries: [],
    contextUsage: undefined,
    systemPrompt: "",
  });

  assert.equal(report.items.length, 0);
  assert.equal(report.largestItems.length, 0);
  assert.equal(report.categories.length, 0);
  assert.equal(report.estimatedTotalTokens, 0);
  assert.equal(report.messageCount, 0);
  assert.equal(report.compacted, false);
});

test("filtering supports multi-term queries and category drill-down", () => {
  const report = analyzeContextBloat({
    projectionEntries: [
      {
        sourceEntry: { id: "a1", type: "message" },
        messages: [
          {
            role: "assistant",
            content: [
              { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/auth/login.ts" } },
              { type: "toolCall", id: "c2", name: "read", arguments: { path: "src/ui/table.ts" } },
              { type: "toolCall", id: "c3", name: "bash", arguments: { command: "npm run lint" } },
            ],
          },
        ],
      },
      {
        sourceEntry: { id: "r1", type: "message" },
        messages: [{ role: "toolResult", toolCallId: "c1", toolName: "read", content: "export function login() {}" }],
      },
      {
        sourceEntry: { id: "r2", type: "message" },
        messages: [{ role: "toolResult", toolCallId: "c2", toolName: "read", content: "export function table() {}" }],
      },
      {
        sourceEntry: { id: "r3", type: "message" },
        messages: [{ role: "toolResult", toolCallId: "c3", toolName: "bash", content: "0 errors" }],
      },
    ],
  });

  const readOnly = filterBloatItems(report.largestItems, "", "read");
  assert.equal(readOnly.length, 2);
  assert.ok(readOnly.every((i) => i.category === "read"));

  const authReadInCategory = filterBloatItems(report.largestItems, "login", "read");
  assert.equal(authReadInCategory.length, 1);
  assert.match(authReadInCategory[0].label, /login\.ts/);

  const authReadGlobal = filterBloatItems(report.largestItems, "read login");
  assert.equal(authReadGlobal.length, 2); // assistant toolCall + toolResult

  const catMatches = filterBloatCategories(report.categories, "lint");
  assert.equal(catMatches.length, 1);
  assert.equal(catMatches[0].category, "bash");
});

test("formatting, view cycling, bars, and shortcut wrapping work across widths", () => {
  assert.equal(formatTokens(420), "420");
  assert.equal(formatTokens(1500), "1.5k");
  assert.equal(formatTokens(18400), "18k");
  assert.equal(formatPercent(0), "0%");
  assert.equal(formatPercent(0.4), "<1%");
  assert.equal(formatPercent(12.6), "13%");
  assert.equal(renderBar(50, 10), "█████");
  assert.equal(renderBar(0, 10), "");

  assert.equal(nextViewMode("largest"), "categories");
  assert.equal(nextViewMode("categories"), "timeline");
  assert.equal(nextViewMode("timeline"), "largest");

  const segs = formatCategorySummarySegments(
    [
      { category: "read", tokens: 50, percent: 50, count: 2, maxItemTokens: 30, topItems: [] },
      { category: "bash", tokens: 30, percent: 30, count: 1, maxItemTokens: 30, topItems: [] },
      { category: "user", tokens: 10, percent: 10, count: 1, maxItemTokens: 10, topItems: [] },
      { category: "system", tokens: 6, percent: 6, count: 1, maxItemTokens: 6, topItems: [] },
      { category: "custom", tokens: 4, percent: 4, count: 1, maxItemTokens: 4, topItems: [] },
    ],
    3,
  );
  assert.equal(segs.length, 4);
  assert.equal(segs[3].category, "other");
  assert.equal(segs[3].text, "other 10%");

  const hints = bloatShortcuts({
    mode: "largest",
    expanded: false,
    hasSelection: true,
    hasFilter: true,
  });
  const rows = layoutShortcutRows(hints, 36);
  assert.ok(rows.length >= 2);
  for (const row of rows) {
    const line = row.map((h) => `${h.key} ${h.label}`).join(" · ");
    assert.ok(line.length <= 36 || row.length === 1);
  }

  const expandedHints = bloatShortcuts({
    mode: "largest",
    expanded: true,
    hasSelection: true,
    hasFilter: false,
  });
  assert.deepEqual(
    expandedHints.map((h) => h.key),
    ["↑↓", "PgUp/Dn", "Enter/Esc"],
  );
});
