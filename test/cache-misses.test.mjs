import assert from "node:assert/strict";
import test from "node:test";
import {
  CACHE_PROBE_ENTRY_TYPE,
  buildCacheProbe,
  collectCacheMisses,
  diffCacheProbes,
  findLastBranchProbe,
  hasPayloadSystem,
  hasPayloadTools,
  parseCacheProbe,
  probesEqual,
} from "../resources/extensions/lib/cache-misses.ts";
import { createMockContext, createMockPi, createMockTui, installPiModuleStubs, setStubMatchesKey } from "./pi-extension-harness.mjs";

installPiModuleStubs();
const { default: cacheMissesExtension } = await import("../resources/extensions/cache-misses.ts");

const epoch = Date.UTC(2026, 0, 1);
const entry = (id, parentId, type, extra = {}) => ({ id, parentId, type, timestamp: new Date(epoch).toISOString(), ...extra });
const usage = ({ input = 0, cacheRead = 0, cacheWrite = 0, output = 0, cost = {} }) => ({
  input, output, cacheRead, cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, ...cost },
});
const response = (id, parentId, tokens, extra = {}) => entry(id, parentId, "message", {
  message: {
    role: "assistant", content: [], provider: "provider", model: "configured", stopReason: "stop",
    usage: usage(tokens), timestamp: epoch, ...extra,
  },
});
const warm = (id, parentId, tokens, ms = 0) => entry(id, parentId, "usage", {
  kind: "cache_warm", provider: "provider", model: "served", usage: usage(tokens),
  timestamp: new Date(epoch + ms).toISOString(),
});
const noRate = () => undefined;
const CHILD_ENV_VARS = ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD"];
async function withChildEnv(overrides, fn) {
  const saved = Object.fromEntries(CHILD_ENV_VARS.map((key) => [key, process.env[key]]));
  try {
    for (const key of CHILD_ENV_VARS) delete process.env[key];
    for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
    return await fn();
  } finally {
    for (const key of CHILD_ENV_VARS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test("collectCacheMisses counts only overlap above the noise floor and prices actual paid buckets", () => {
  const entries = [
    response("initial", null, { input: 3072, cacheWrite: 1024, output: 90_000 }),
    response("noise", "initial", { input: 1976, cacheRead: 3072 }),
    response("miss", "noise", {
      input: 3000, cacheWrite: 1000, cacheRead: 4023, output: 90_000,
      cost: { input: 0.03, cacheWrite: 0.02, cacheRead: 0.004023, output: 99 },
    }),
    response("shrink", "miss", { input: 500, cacheRead: 1000, output: 90_000 }),
  ];
  const misses = collectCacheMisses(entries, () => assert.fail("recorded read price must win"));
  assert.equal(misses.length, 1);
  const [miss] = misses;
  assert.equal(miss.entryId, "miss");
  assert.equal(miss.missedTokens, 1025);
  assert.ok(Math.abs(miss.missedCost - 0.0117875) < 1e-12);
});

test("collectCacheMisses tracks cache reporting per path and preserves baseline through zero-prompt results", () => {
  const entries = [
    response("initial", null, { input: 4000 }),
    response("no-cache-reported", "initial", { input: 4000 }),
    response("first-report", "no-cache-reported", { cacheRead: 4000 }),
    response("error", "first-report", { output: 6000 }, { stopReason: "error", timestamp: epoch + 300_000 }),
    response("total-miss", "error", { input: 5000, cost: { input: 0.05 } }, { timestamp: epoch + 360_000 }),
    response("another-total-miss", "total-miss", { input: 5000 }, { timestamp: epoch + 350_000 }),
  ];
  const lookups = [];
  const misses = collectCacheMisses(entries, (...key) => { lookups.push(key); return 2; });
  assert.deepEqual(lookups, [["provider", "configured"], ["provider", "configured"]]);
  assert.deepEqual(misses.map(({ entryId, missedTokens, idleMs }) => [entryId, missedTokens, idleMs]), [
    ["total-miss", 4000, 360_000],
    ["another-total-miss", 5000, 0],
  ]);
  assert.ok(Math.abs(misses[0].missedCost - 0.032) < 1e-12);
  assert.equal(misses[1].missedCost, 0);
});

test("collectCacheMisses resets after summaries and compares cache warming to the served model", () => {
  const entries = [
    response("initial", null, { cacheWrite: 5000 }),
    entry("compact", "initial", "compaction", { firstKeptEntryId: "initial" }),
    response("first-compacted", "compact", { input: 5000 }),
    response("unreported-after-reset", "first-compacted", { input: 5000 }),
    entry("summary", "unreported-after-reset", "branch_summary", { fromId: "initial" }),
    response("first-summarized", "summary", { cacheWrite: 9000 }),
    warm("warm", "first-summarized", { input: 4000 }, 60_000),
    warm("empty-warm", "warm", {}, 120_000),
    entry("unrelated-usage", "empty-warm", "usage", { kind: "subagent", usage: usage({ cacheWrite: 300 }) }),
    response("after-warm", "unrelated-usage", { input: 5000 }, { responseModel: "served", timestamp: epoch + 360_000 }),
    entry("model", "after-warm", "model_change", { provider: "another", modelId: "configured" }),
    response("switched", "model", { input: 5000 }, { provider: "another", responseModel: "served", timestamp: epoch + 361_000 }),
  ];
  assert.deepEqual(collectCacheMisses(entries, noRate).map(
    ({ entryId, missedTokens, modelChanged, idleMs }) => [entryId, missedTokens, modelChanged, idleMs],
  ), [
    ["after-warm", 4000, false, 300_000],
    ["switched", 5000, true, 1000],
  ]);
});

test("collectCacheMisses isolates sibling resets and new roots and counts shared entries only once", () => {
  const shared = response("shared", null, { cacheWrite: 6000 });
  const fork = response("fork", "shared", { input: 6000 });
  const reset = entry("summary", "fork", "branch_summary", { fromId: "right" });
  const left = response("left", "summary", { input: 9000 });
  const right = response("right", "fork", { input: 3000 });
  const continuation = response("left-again", "left", { input: 9000 });
  const root = response("other-root", null, { input: 9000 });
  const rootNext = response("other-next", "other-root", { input: 9000 });
  assert.deepEqual(collectCacheMisses([shared, fork, reset, left, right, continuation, root, rootNext], noRate).map(
    ({ entryId, missedTokens }) => [entryId, missedTokens],
  ), [["fork", 6000], ["right", 3000]]);
});

test("/cache-misses opens a read-only, scrollable overlay scoped to the selected history", async () => {
  function freeze(object) {
    for (const value of Object.values(object)) if (value !== null && typeof value === "object") freeze(value);
    return Object.freeze(object);
  }
  const shared = response("shared", null, { cacheWrite: 6000 });
  const branch = freeze([shared, response("active", "shared", { input: 6000 })]);
  const entries = freeze([...branch, ...Array.from({ length: 6 }, (_, i) => response(`side-${i}`, "shared", {
    input: 3000, cost: { input: 0.03 },
  }))]);
  const reads = [];
  const tui = createMockTui({ rows: 8 });
  const components = [];
  const { ctx, notifications } = createMockContext({
    tui,
    uiOverrides: {
      async custom(factory, options) {
        assert.equal(options.overlay, true);
        const record = { closed: false };
        const remaps = { "tui.select.pageDown": "f", "tui.select.cancel": "x" };
        const keys = { matches: (data, key) => data === (remaps[key] ?? key) };
        record.component = factory(tui, ctx.ui.theme, keys, () => { record.closed = true; });
        components.push(record);
      },
    },
  });
  ctx.sessionManager = {
    getBranch() { reads.push("branch"); return branch; },
    getEntries() { reads.push("entries"); return entries; },
  };
  ctx.modelRegistry = { find: () => ({ cost: { cacheRead: 1 } }) };
  const { pi, commands, eventHandlers } = createMockPi();
  await withChildEnv({}, () => {
    cacheMissesExtension(pi);
  });
  assert.deepEqual([...eventHandlers.keys()].sort(), ["before_provider_request", "session_start", "session_tree"]);
  const command = commands.get("cache-misses");

  await command.handler("", ctx);
  const active = components.at(-1).component.render(96).join("\n");
  assert.match(active, /Active branch/);
  assert.match(active, /1 miss · 6,000 tokens re-billed/);
  assert.match(active, /#active/);
  assert.doesNotMatch(active, /#side-/);
  assert.deepEqual(reads, ["branch"]);

  await command.handler("  --all-branches  ", ctx);
  assert.deepEqual(reads, ["branch", "entries"]);
  const all = components.at(-1);
  const firstPage = all.component.render(96).join("\n");
  assert.match(firstPage, /All branches/);
  assert.match(firstPage, /7 misses · 24,000 tokens re-billed · \$0.16 est. extra/);
  assert.match(firstPage, /#side-5/);
  assert.doesNotMatch(firstPage, /#active/);
  setStubMatchesKey((data, key) => data === key);
  try {
    assert.match(firstPage, /q close/);
    assert.doesNotMatch(firstPage, /Esc|PgDn|↑↓/);
    const width38 = all.component.render(38);
    assert.match(width38[2], /^│\$0\.16 est\. extra +│$/);
    assert.match(width38[0], /^╭.*╮$/);
    assert.match(width38.at(-1), /^╰.*╯$/);
    assert.ok(width38.every((line) => Array.from(line).length <= 38));
    assert.ok(width38.length <= tui.terminal.rows - 2);
    all.component.render(96);
    all.component.handleInput("pageDown");
    assert.equal(all.component.render(96).join("\n"), firstPage);
    all.component.handleInput("f");
    assert.match(all.component.render(96).join("\n"), /#side-2/);
    all.component.handleInput("end");
    assert.match(all.component.render(96).join("\n"), /#active/);
    all.component.handleInput("home");
    assert.match(all.component.render(96).join("\n"), /#side-5/);
    const narrow = all.component.render(21);
    assert.match(narrow.join("\n"), /24,000[\s\S]*\$0\.16/);
    assert.ok(narrow.length <= tui.terminal.rows - 2);
    assert.ok(narrow.every((line) => Array.from(line).length === 21));
    tui.terminal.rows = 6;
    const short = all.component.render(21);
    assert.ok(short.length <= 4);
    assert.match(short.join("\n"), /24,000/);
    assert.match(short.at(-1), /q close/);
    all.component.handleInput("f");
    assert.match(all.component.render(21).join("\n"), /\$0\.16/);
    all.component.handleInput("f");
    assert.match(all.component.render(21).join("\n"), /\d+ tok/);
    tui.terminal.rows = 4;
    const tiny = all.component.render(21);
    assert.equal(tiny.length, 2);
    assert.doesNotMatch(tiny.join("\n"), /[╭│╰]/);
    assert.match(tiny.at(-1), /q close/);
    assert.equal(all.closed, false);
    all.component.handleInput("q");
    assert.equal(all.closed, true);

    const activeView = components[0];
    activeView.component.handleInput("escape");
    assert.equal(activeView.closed, false);
    activeView.component.handleInput("x");
    assert.equal(activeView.closed, true);
  } finally {
    setStubMatchesKey();
  }
  assert.ok(tui.renderRequests > 0);
  assert.deepEqual(notifications, []);
});

test("/cache-misses handles empty history, unknown arguments, and non-TUI mode", async () => {
  const { ctx, notifications } = createMockContext();
  const { pi, commands } = createMockPi();
  cacheMissesExtension(pi);
  const command = commands.get("cache-misses");
  let component;
  let closed = false;
  ctx.ui.custom = async (factory) => {
    component = factory(createMockTui(), ctx.ui.theme, { matches: (data, key) => data === key }, () => { closed = true; });
  };
  await command.handler("", ctx);
  assert.match(component.render(96).join("\n"), /No counted cache misses/);
  const colored = [];
  ctx.ui.theme.getThinkingBorderColor = (level) => (text) => {
    colored.push([level, text]);
    return text;
  };
  ctx.thinkingLevel = "low";
  component.render(96);
  ctx.thinkingLevel = "high";
  component.render(96);
  for (const level of ["low", "high"]) {
    const parts = colored.filter(([effort]) => effort === level).map(([, text]) => text);
    assert.ok(parts.some((text) => text.startsWith("╭") && text.endsWith("╮")));
    assert.ok(parts.includes("│"));
    assert.ok(parts.some((text) => text.startsWith("╰") && text.endsWith("╯")));
  }
  component.handleInput("tui.select.cancel");
  assert.equal(closed, true);

  ctx.ui.custom = () => assert.fail("must not open overlay");
  ctx.sessionManager = undefined;
  await command.handler("--all-branches typo", ctx);
  await command.handler("", { ...ctx, mode: "rpc" });
  assert.deepEqual(notifications, [
    { message: "Usage: /cache-misses [--all-branches]", level: "warning" },
    { message: "/cache-misses requires an interactive terminal", level: "warning" },
  ]);
});

const probeEntry = (id, parentId, data) => entry(id, parentId, "custom", {
  customType: CACHE_PROBE_ENTRY_TYPE,
  data,
});

test("buildCacheProbe extracts Anthropic, OpenAI, Gemini payloads and Pi API fallback with canonical hashes", () => {
  const anthropic = buildCacheProbe({
    payload: {
      system: [{ type: "text", text: "You are Pi." }],
      tools: [
        { name: "read", input_schema: { type: "object", properties: { path: { type: "string" } } } },
        { name: "bash", input_schema: { properties: { cmd: { type: "string" } }, type: "object" } },
      ],
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      model: "claude-opus-5-5",
    },
    modelKey: "anthropic/claude-opus-5-5",
  });
  assert.match(anthropic.systemHash, /^[0-9a-f]{16}$/);
  assert.match(anthropic.toolsHash, /^[0-9a-f]{16}$/);
  assert.match(anthropic.toolHashes.read, /^[0-9a-f]{8}$/);
  assert.match(anthropic.toolHashes.bash, /^[0-9a-f]{8}$/);
  assert.equal(anthropic.thinking, "adaptive/high");
  assert.equal(anthropic.modelKey, "anthropic/claude-opus-5-5");

  // Reordered object keys in tool schema must yield identical canonical hashes.
  const anthropicReorderedKeys = buildCacheProbe({
    payload: {
      system: [{ text: "You are Pi.", type: "text" }],
      tools: [
        { input_schema: { properties: { path: { type: "string" } }, type: "object" }, name: "read" },
        { input_schema: { type: "object", properties: { cmd: { type: "string" } } }, name: "bash" },
      ],
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      model: "claude-opus-5-5",
    },
    modelKey: "anthropic/claude-opus-5-5",
  });
  assert.equal(probesEqual(anthropic, anthropicReorderedKeys), true);

  // Anthropic string system + enabled budget + disabled thinking.
  const anthropicBudget = buildCacheProbe({
    payload: { system: "hello", thinking: { type: "enabled", budget_tokens: 10000 } },
    modelKey: "anthropic/claude-sonnet-5-5",
  });
  assert.equal(anthropicBudget.systemLen, 5);
  assert.equal(anthropicBudget.thinking, "budget:10000");

  const anthropicDisabled = buildCacheProbe({
    payload: { system: "hello", thinking: { type: "disabled" } },
  });
  assert.equal(anthropicDisabled.thinking, "off");

  // OpenAI Responses payload.
  const responses = buildCacheProbe({
    payload: {
      instructions: "Respond concisely.",
      tools: [{ type: "function", name: "grep", parameters: {} }],
      reasoning: { effort: "medium" },
      model: "gpt-5.4",
    },
  });
  assert.equal(responses.systemLen, "Respond concisely.".length);
  assert.ok(responses.toolHashes.grep);
  assert.equal(responses.thinking, "medium");
  assert.equal(responses.modelKey, "gpt-5.4");

  // OpenAI Chat payload: leading system + developer messages only, function.name tools, reasoning_effort.
  const chatA = buildCacheProbe({
    payload: {
      messages: [
        { role: "system", content: "sys" },
        { role: "developer", content: "dev" },
        { role: "user", content: "turn 1" },
        { role: "system", content: "late system should not affect prefix" },
      ],
      tools: [{ type: "function", function: { name: "edit", parameters: { a: 1 } } }],
      reasoning_effort: "low",
    },
  });
  const chatB = buildCacheProbe({
    payload: {
      messages: [
        { role: "system", content: "sys" },
        { role: "developer", content: "dev" },
        { role: "user", content: "turn 2 totally different" },
      ],
      tools: [{ type: "function", function: { name: "edit", parameters: { a: 1 } } }],
      reasoning_effort: "low",
    },
  });
  assert.equal(chatA.systemHash, chatB.systemHash);
  assert.equal(chatA.systemLen, chatB.systemLen);
  assert.ok(chatA.toolHashes.edit);
  assert.equal(chatA.thinking, "low");

  // Gemini payload (systemInstruction, system_instruction, functionDeclarations, thinkingConfig).
  const gemini = buildCacheProbe({
    payload: {
      systemInstruction: { parts: [{ text: "Help." }] },
      tools: [{ functionDeclarations: [{ name: "read", description: "r" }] }],
      generationConfig: { thinkingConfig: { thinkingBudget: 8192 } },
    },
  });
  assert.ok(gemini.toolHashes.read);
  assert.equal(gemini.thinking, "budget:8192");

  const geminiSnake = buildCacheProbe({
    payload: {
      system_instruction: { parts: [{ text: "Help." }] },
      generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
    },
  });
  assert.equal(geminiSnake.systemHash, gemini.systemHash);
  assert.equal(geminiSnake.thinking, "high");

  const geminiOff = buildCacheProbe({
    payload: { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } },
  });
  assert.equal(geminiOff.thinking, "off");

  // Pi API fallback filters & orders by activeTools and handles circular payload safely.
  const circular = {};
  circular.self = circular;
  const fallback = buildCacheProbe({
    payload: { tools: circular },
    systemPrompt: "fallback prompt",
    activeTools: ["write", "read"],
    allTools: [
      { name: "read", description: "r", parameters: { type: "object" }, sourceInfo: { path: "/a" } },
      { name: "bash", description: "b", parameters: { type: "object" } },
      { name: "write", description: "w", parameters: { type: "object" } },
    ],
    thinkingLevel: "high",
    modelKey: "anthropic/claude-sonnet-5-5",
  });
  assert.equal(fallback.systemLen, "fallback prompt".length);
  assert.deepEqual(Object.keys(fallback.toolHashes), ["write", "read"]);
  assert.equal("bash" in fallback.toolHashes, false);
  assert.equal(fallback.thinking, "high");
  assert.equal(parseCacheProbe(fallback)?.modelKey, "anthropic/claude-sonnet-5-5");
  assert.equal(parseCacheProbe({ systemHash: 123 }), undefined);
  assert.equal(parseCacheProbe({ ...fallback, toolHashes: { a: 42 } }), undefined);
});

test("diffCacheProbes formats system, tools, reorder, and thinking changes compactly", () => {
  const base = buildCacheProbe({
    systemPrompt: "abcdefghij",
    activeTools: ["a", "b"],
    allTools: [
      { name: "a", description: "1" },
      { name: "b", description: "2" },
    ],
    thinkingLevel: "medium",
    modelKey: "p/m1",
  });
  const grown = buildCacheProbe({
    systemPrompt: "abcdefghij0123456789",
    activeTools: ["a", "b"],
    allTools: [
      { name: "a", description: "1" },
      { name: "b", description: "2" },
    ],
    thinkingLevel: "high",
    modelKey: "p/m2",
  });
  assert.deepEqual(diffCacheProbes(base, grown), [
    "system prompt (+10 chars)",
    "thinking medium→high",
  ]);

  const shrunk = { ...base, systemHash: "0000000000000000", systemLen: 4 };
  assert.deepEqual(diffCacheProbes(base, shrunk), ["system prompt (-6 chars)"]);

  const sameLen = { ...base, systemHash: "1111111111111111", systemLen: base.systemLen };
  assert.deepEqual(diffCacheProbes(base, sameLen), ["system prompt changed"]);

  const reordered = buildCacheProbe({
    systemPrompt: "abcdefghij",
    activeTools: ["b", "a"],
    allTools: [
      { name: "a", description: "1" },
      { name: "b", description: "2" },
    ],
    thinkingLevel: "medium",
    modelKey: "p/m1",
  });
  assert.deepEqual(diffCacheProbes(base, reordered), ["tools reordered"]);

  const mixed = buildCacheProbe({
    systemPrompt: "abcdefghij",
    activeTools: ["a", "c"],
    allTools: [
      { name: "a", description: "changed" },
      { name: "c", description: "added" },
    ],
    thinkingLevel: "medium",
    modelKey: "p/m1",
  });
  assert.deepEqual(diffCacheProbes(base, mixed), ["tools +c, -b, ~a"]);

  const manyAdded = buildCacheProbe({
    systemPrompt: "abcdefghij",
    activeTools: ["a", "b", "n1", "n2", "n3", "n4", "n5"],
    allTools: [
      { name: "a", description: "1" },
      { name: "b", description: "2" },
      { name: "n1" }, { name: "n2" }, { name: "n3" }, { name: "n4" }, { name: "n5" },
    ],
    thinkingLevel: "medium",
    modelKey: "p/m1",
  });
  assert.deepEqual(diffCacheProbes(base, manyAdded), ["tools +n1, +n2, +n3, +2 more"]);
});

test("collectCacheMisses attributes root causes per branch and across compaction + cache_warm", () => {
  const probe1 = buildCacheProbe({
    systemPrompt: "sys1",
    activeTools: ["read", "bash"],
    allTools: [{ name: "read", description: "r" }, { name: "bash", description: "b" }],
    thinkingLevel: "medium",
    modelKey: "provider/configured",
  });
  const probe2 = buildCacheProbe({
    systemPrompt: "sys1 plus extra",
    activeTools: ["bash", "read"],
    allTools: [{ name: "read", description: "r" }, { name: "bash", description: "b" }],
    thinkingLevel: "high",
    modelKey: "provider/configured",
  });
  const probe3 = buildCacheProbe({
    systemPrompt: "sys1 plus extra",
    activeTools: ["bash", "grep"],
    allTools: [{ name: "bash", description: "b" }, { name: "grep", description: "g" }],
    thinkingLevel: "high",
    modelKey: "provider/configured",
  });

  const entries = [
    probeEntry("p1", null, probe1),
    probeEntry("bad", "p1", { invalid: true }),
    response("r1", "bad", { cacheWrite: 5000 }),
    // Sibling A sees probe2 -> miss attributed to system + reorder + thinking.
    probeEntry("p2", "r1", probe2),
    response("branchA", "p2", { input: 5000 }),
    // Sibling B has no probe change -> empty causes.
    response("branchB", "r1", { input: 5000 }),
    // Compaction resets previous, preserves activeProbe (probe2).
    entry("compact", "branchA", "compaction", { firstKeptEntryId: "branchA" }),
    warm("warm1", "compact", { input: 4000 }, 60_000),
    probeEntry("p3", "warm1", probe3),
    response("afterWarm", "p3", { input: 4000 }, { responseModel: "served", timestamp: epoch + 120_000 }),
  ];

  const byId = new Map(collectCacheMisses(entries, noRate).map((miss) => [miss.entryId, miss]));
  assert.deepEqual(byId.get("branchA")?.causes, [
    "system prompt (+11 chars)",
    "tools reordered",
    "thinking medium→high",
  ]);
  assert.deepEqual(byId.get("branchB")?.causes, []);
  assert.deepEqual(byId.get("afterWarm")?.causes, ["tools +grep, -read"]);
  assert.equal(findLastBranchProbe(entries)?.toolsHash, probe3.toolsHash);
});

test("legacy sessions without probes emit empty causes", () => {
  const misses = collectCacheMisses([
    response("a", null, { cacheWrite: 4000 }),
    response("b", "a", { input: 4000 }),
  ], noRate);
  assert.equal(misses.length, 1);
  assert.deepEqual(misses[0].causes, []);
});

test("cache-misses extension deduplicates probes, resyncs on session_tree, skips children, and stays read-only", async () => {
  await withChildEnv({}, async () => {
    const branch = [];
    const allTools = [
      { name: "read", description: "r" },
      { name: "bash", description: "b" },
    ];
    const { pi, customEntries, emit } = createMockPi({ activeTools: ["read", "bash"], allTools, thinkingLevel: "medium" });
    pi.appendEntry = (customType, data) => {
      const record = { id: `e${branch.length + 1}`, parentId: branch.at(-1)?.id ?? null, type: "custom", customType, data };
      customEntries.push(record);
      branch.push(record);
    };
    const { ctx } = createMockContext({ branch });
    cacheMissesExtension(pi);

    const payload = Object.freeze({
      system: "You are Pi.",
      tools: Object.freeze([{ name: "read", description: "r" }]),
      thinking: Object.freeze({ type: "adaptive" }),
      model: "claude-sonnet-4",
    });
    const res1 = await emit("before_provider_request", { payload }, ctx);
    const res2 = await emit("before_provider_request", { payload }, ctx);
    assert.equal(res1, undefined);
    assert.equal(res2, undefined);
    assert.equal(customEntries.length, 1);
    assert.equal(customEntries[0].customType, CACHE_PROBE_ENTRY_TYPE);

    // Changing the payload appends a second probe.
    const payload2 = Object.freeze({
      ...payload,
      system: "You are Pi with extra rules.",
    });
    await emit("before_provider_request", { payload: payload2 }, ctx);
    assert.equal(customEntries.length, 2);

    // session_tree resyncs lastProbe back to the earlier branch probe.
    const earlierBranch = [branch[0]];
    ctx.sessionManager = { ...ctx.sessionManager, getBranch: () => earlierBranch };
    await emit("session_tree", { type: "session_tree", newLeafId: earlierBranch[0].id }, ctx);
    await emit("before_provider_request", { payload }, ctx);
    assert.equal(customEntries.length, 2); // Matches earlier branch probe -> 0 writes.

    // session_start on empty branch clears lastProbe.
    ctx.sessionManager = { ...ctx.sessionManager, getBranch: () => [] };
    await emit("session_start", { type: "session_start" }, ctx);
    await emit("before_provider_request", { payload }, ctx);
    assert.equal(customEntries.length, 3);

    // Failing appendEntry is swallowed and does not advance lastProbe.
    const failingAppend = pi.appendEntry;
    pi.appendEntry = () => { throw new Error("disk full"); };
    const payload3 = Object.freeze({ ...payload, system: "changed while failing" });
    assert.equal(await emit("before_provider_request", { payload: payload3 }, ctx), undefined);
    pi.appendEntry = failingAppend;
    await emit("before_provider_request", { payload: payload3 }, ctx);
    assert.equal(customEntries.length, 4);
  });

  // Child sessions skip hook registration entirely.
  for (const key of CHILD_ENV_VARS) {
    await withChildEnv({ [key]: "1" }, () => {
      const child = createMockPi();
      cacheMissesExtension(child.pi);
      assert.equal(child.eventHandlers.size, 0, `${key}=1 must skip probe hooks`);
      assert.ok(child.commands.has("cache-misses"));
    });
  }
});

test("/cache-misses overlay renders sanitized root causes without duplicating model switch", async () => {
  const probe1 = buildCacheProbe({
    systemPrompt: "sys",
    activeTools: ["read"],
    allTools: [{ name: "read", description: "r" }],
    thinkingLevel: "medium",
    modelKey: "p/m1",
  });
  const probe2 = buildCacheProbe({
    systemPrompt: "sys + 100",
    activeTools: ["read", "\x1b[31mext\x1b[0m"],
    allTools: [{ name: "read", description: "r" }, { name: "\x1b[31mext\x1b[0m", description: "e" }],
    thinkingLevel: "high",
    modelKey: "p/m2",
  });
  const branch = [
    probeEntry("p1", null, probe1),
    response("r1", "p1", { cacheWrite: 5000 }, { provider: "p", model: "m1" }),
    probeEntry("p2", "r1", probe2),
    response("r2", "p2", { input: 5000 }, { provider: "p", model: "m2" }),
  ];
  let component;
  const { ctx } = createMockContext({
    branch,
    uiOverrides: {
      async custom(factory) {
        component = factory(createMockTui({ rows: 12 }), ctx.ui.theme, { matches: () => false }, () => {});
      },
    },
  });
  ctx.modelRegistry = { find: () => undefined };
  const { pi, commands } = createMockPi();
  cacheMissesExtension(pi);
  await commands.get("cache-misses").handler("", ctx);
  const rendered = component.render(200).join("\n");
  assert.match(rendered, /model switch/);
  assert.equal((rendered.match(/model switch/g) ?? []).length, 1);
  assert.match(rendered, /system prompt \(\+6 chars\)/);
  assert.match(rendered, /tools \+ext/);
  assert.match(rendered, /thinking medium→high/);
  assert.equal(rendered.includes("\x1b["), false);
});

test("buildCacheProbe handles Gemini/Vertex config payloads and OpenAI Responses/Codex input items", () => {
  const geminiConfig = {
    model: "gemini-2.5-pro",
    contents: [{ role: "user", parts: [{ text: "hello" }] }],
    config: {
      systemInstruction: { parts: [{ text: "Be brief.\nNo fluff." }] },
      tools: [{ functionDeclarations: [{ name: "read", description: "r" }] }],
      thinkingConfig: { thinkingBudget: 4096 },
    },
  };
  assert.equal(hasPayloadSystem(geminiConfig), true);
  assert.equal(hasPayloadTools(geminiConfig), true);
  const geminiProbe = buildCacheProbe({ payload: geminiConfig, systemPrompt: "ignored", activeTools: ["bash"] });
  assert.equal(geminiProbe.systemLen, "Be brief.\nNo fluff.".length);
  assert.deepEqual(Object.keys(geminiProbe.toolHashes), ["read"]);
  assert.equal(geminiProbe.thinking, "budget:4096");

  const geminiSnakeConfig = {
    config: {
      system_instruction: { parts: [{ text: "Be brief.\nNo fluff." }] },
      thinkingConfig: { thinkingLevel: "HIGH" },
    },
  };
  assert.equal(hasPayloadSystem(geminiSnakeConfig), true);
  assert.equal(hasPayloadTools(geminiSnakeConfig), false);
  const geminiSnakeProbe = buildCacheProbe({ payload: geminiSnakeConfig });
  assert.equal(geminiSnakeProbe.systemHash, geminiProbe.systemHash);
  assert.equal(geminiSnakeProbe.systemLen, geminiProbe.systemLen);
  assert.equal(geminiSnakeProbe.thinking, "high");

  const codexA = {
    model: "gpt-5.4",
    input: [
      { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "t1" }] },
      { role: "developer", content: "Follow rules." },
      { role: "user", content: "turn 1" },
    ],
  };
  const codexB = {
    model: "gpt-5.4",
    input: [
      { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "t2" }] },
      { role: "developer", content: "Follow rules." },
      { role: "user", content: "turn 2" },
    ],
  };
  assert.equal(hasPayloadSystem(codexA), true);
  assert.equal(hasPayloadTools(codexA), false);
  const codexProbeA = buildCacheProbe({ payload: codexA });
  const codexProbeB = buildCacheProbe({ payload: codexB });
  assert.equal(codexProbeA.systemHash, codexProbeB.systemHash);
  assert.equal(codexProbeA.systemLen, "Follow rules.".length);

  // Leading additional_tools without any system/developer message does not count as payload system.
  assert.equal(hasPayloadSystem({
    input: [
      { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "t1" }] },
      { role: "user", content: "hi" },
    ],
  }), false);
});

test("systemLen measures actual text characters across block arrays and cache_control changes", () => {
  const base = buildCacheProbe({
    payload: {
      system: [
        { type: "text", text: "Line 1\nLine 2" },
        { type: "text", text: "End." },
      ],
    },
  });
  const withCacheControl = buildCacheProbe({
    payload: {
      system: [
        { type: "text", text: "Line 1\nLine 2", cache_control: { type: "ephemeral" } },
        { type: "text", text: "End." },
      ],
    },
  });
  const grown = buildCacheProbe({
    payload: {
      system: [
        { type: "text", text: "Line 1\nLine 2\nMore" },
        { type: "text", text: "End." },
      ],
    },
  });
  assert.equal(base.systemLen, "Line 1\nLine 2".length + "End.".length);
  assert.equal(withCacheControl.systemLen, base.systemLen);
  assert.notEqual(withCacheControl.systemHash, base.systemHash);
  assert.deepEqual(diffCacheProbes(base, withCacheControl), ["system prompt changed"]);
  assert.deepEqual(diffCacheProbes(base, grown), ["system prompt (+5 chars)"]);

  // Falls back to canonical hash input length when no text strings exist.
  const noText = buildCacheProbe({ payload: { system: [{ type: "metadata", id: 1 }] } });
  assert.equal(noText.systemLen, JSON.stringify([{ id: 1, type: "metadata" }]).length);
});

test("duplicate tool names and Object.prototype keys diff accurately", () => {
  const dupOne = buildCacheProbe({
    payload: { tools: [{ name: "dup", description: "v1" }] },
  });
  const dupTwo = buildCacheProbe({
    payload: { tools: [{ name: "dup", description: "v1" }, { name: "dup", description: "v2" }] },
  });
  const dupTwoEdited = buildCacheProbe({
    payload: { tools: [{ name: "dup", description: "v1" }, { name: "dup", description: "v3" }] },
  });
  assert.deepEqual(diffCacheProbes(dupOne, dupTwo), ["tools ~dup"]);
  assert.deepEqual(diffCacheProbes(dupTwo, dupTwoEdited), ["tools ~dup"]);

  const withoutProto = buildCacheProbe({ payload: { tools: [{ name: "read", description: "r" }] } });
  const withProto = buildCacheProbe({
    payload: {
      tools: [
        { name: "read", description: "r" },
        { name: "constructor", description: "c" },
        { name: "toString", description: "s" },
      ],
    },
  });
  assert.deepEqual(diffCacheProbes(withoutProto, withProto), ["tools +constructor, +toString"]);
  assert.deepEqual(diffCacheProbes(withProto, withoutProto), ["tools -constructor, -toString"]);
  assert.equal(probesEqual(withoutProto, withProto), false);
  assert.equal(probesEqual(parseCacheProbe(withProto), withProto), true);
});

test("extractThinking combines reasoning_effort with enable-only thinking and reasoning objects", () => {
  const thinkingLow = buildCacheProbe({
    payload: { thinking: { type: "enabled" }, reasoning_effort: "low" },
  });
  const thinkingHigh = buildCacheProbe({
    payload: { thinking: { type: "enabled" }, reasoning_effort: "high" },
  });
  assert.equal(thinkingLow.thinking, "enabled/low");
  assert.equal(thinkingHigh.thinking, "enabled/high");
  assert.deepEqual(diffCacheProbes(thinkingLow, thinkingHigh), ["thinking enabled/low→enabled/high"]);

  const reasoningLow = buildCacheProbe({
    payload: { reasoning: { enabled: true }, reasoning_effort: "low" },
  });
  const reasoningHigh = buildCacheProbe({
    payload: { reasoning: { enabled: true }, reasoning_effort: "high" },
  });
  const reasoningOff = buildCacheProbe({
    payload: { reasoning: { enabled: false }, reasoning_effort: "high" },
  });
  assert.equal(reasoningLow.thinking, "enabled/low");
  assert.equal(reasoningHigh.thinking, "enabled/high");
  assert.equal(reasoningOff.thinking, "off");

  // Explicit effort/budget inside the object must not be double-appended.
  const explicitEffort = buildCacheProbe({
    payload: { reasoning: { effort: "medium" }, reasoning_effort: "high" },
  });
  const explicitBudget = buildCacheProbe({
    payload: { thinking: { type: "enabled", budget_tokens: 8000 }, reasoning_effort: "high" },
  });
  assert.equal(explicitEffort.thinking, "medium");
  assert.equal(explicitBudget.thinking, "budget:8000");
});

test("cache-misses extension skips fallback APIs when payload provides system/tools and keeps empty tools array", async () => {
  await withChildEnv({}, async () => {
    const branch = [];
    const { pi, customEntries, emit } = createMockPi({
      activeTools: ["read"],
      allTools: [{ name: "read", description: "r" }],
    });
    let toolCalls = 0;
    let sysCalls = 0;
    pi.getActiveTools = () => { toolCalls++; return ["read"]; };
    pi.getAllTools = () => { toolCalls++; return [{ name: "read", description: "r" }]; };
    pi.appendEntry = (customType, data) => {
      const record = { id: `e${branch.length + 1}`, parentId: branch.at(-1)?.id ?? null, type: "custom", customType, data };
      customEntries.push(record);
      branch.push(record);
    };
    const { ctx } = createMockContext({ branch });
    ctx.getSystemPrompt = () => { sysCalls++; return "fallback sys"; };
    cacheMissesExtension(pi);

    // Payload with explicit empty tools array and system prompt skips both fallbacks.
    await emit("before_provider_request", { payload: { system: "wire sys", tools: [] } }, ctx);
    assert.equal(sysCalls, 0);
    assert.equal(toolCalls, 0);
    assert.deepEqual(Object.keys(customEntries[0].data.toolHashes), []);

    // Payload missing tools and system invokes fallbacks.
    await emit("before_provider_request", { payload: { model: "m" } }, ctx);
    assert.equal(sysCalls, 1);
    assert.equal(toolCalls, 2);
    assert.deepEqual(Object.keys(customEntries[1].data.toolHashes), ["read"]);
  });
});

test("collectCacheMisses uses the latest valid probe when two probes precede an assistant message", () => {
  const probe1 = buildCacheProbe({ systemPrompt: "alpha", thinkingLevel: "low", modelKey: "p/m" });
  const probe2 = buildCacheProbe({ systemPrompt: "beta-1", thinkingLevel: "medium", modelKey: "p/m" });
  const probe3 = buildCacheProbe({ systemPrompt: "beta-12345", thinkingLevel: "high", modelKey: "p/m" });
  const entries = [
    probeEntry("p1", null, probe1),
    response("r1", "p1", { cacheWrite: 5000 }),
    probeEntry("p2", "r1", probe2),
    probeEntry("p3", "p2", probe3),
    response("r2", "p3", { input: 5000 }),
  ];
  const misses = collectCacheMisses(entries, noRate);
  assert.equal(misses.length, 1);
  assert.deepEqual(misses[0].causes, [
    "system prompt (+5 chars)",
    "thinking low→high",
  ]);
});
