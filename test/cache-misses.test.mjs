import assert from "node:assert/strict";
import test from "node:test";
import { collectCacheMisses } from "../resources/extensions/lib/cache-misses.ts";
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
  cacheMissesExtension(pi);
  assert.equal(eventHandlers.size, 0);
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
