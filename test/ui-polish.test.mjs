import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_UI_POLISH_PREFS,
  describeToolHeader,
  extractLatestThinkingFromBranch,
  extractThinkingFromContent,
  formatDuration,
  formatHeaderMetadata,
  formatThinkingTokens,
  formatZenFooterParts,
  getThinkboxShortcutConfig,
  loadUiPolishPrefs,
  matchThinkingBoxFallbackInput,
  parseDiffStats,
  parseThinkingCommandArgs,
  parseToggleMode,
  saveUiPolishPrefs,
  shortenToolPath,
  sliceThinkingTail,
  sliceThinkingWindow,
  summarizeToolResult,
  transformAssistantMarkdown,
} from "../resources/extensions/lib/ui-polish.ts";
import {
  createMockContext,
  createMockPi,
  createMockTui,
  getWrapCallCount,
  installPiModuleStubs,
  resetWrapCallCount,
  setStubAgentDir,
  setStubMatchesKey,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();
const { default: uiPolishExtension } = await import("../resources/extensions/ui-polish.ts");

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "ui-polish-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("prefs load defaults, persist atomically, and fall back safely on corrupt JSON", (t) => {
  const dir = makeTempDir(t);
  const file = join(dir, "ui-polish.json");

  assert.deepEqual(loadUiPolishPrefs(file), DEFAULT_UI_POLISH_PREFS);

  saveUiPolishPrefs(file, { zen: true, header: false, thinkingBox: false });
  assert.deepEqual(loadUiPolishPrefs(file), { zen: true, header: false, thinkingBox: false });
  assert.deepEqual(readdirSync(dir), ["ui-polish.json"]);

  writeFileSync(file, "{ bad json");
  assert.deepEqual(loadUiPolishPrefs(file), DEFAULT_UI_POLISH_PREFS);

  // Rename failure (destination is a directory) must not leave orphaned temp files behind
  const dirTarget = join(dir, "blocked");
  mkdirSync(dirTarget);
  assert.throws(() => saveUiPolishPrefs(dirTarget, DEFAULT_UI_POLISH_PREFS));
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.includes(".tmp-")),
    [],
  );
});

test("parseToggleMode parses on, off, toggle, and rejects unknown flags", () => {
  assert.equal(parseToggleMode(""), "toggle");
  assert.equal(parseToggleMode("toggle"), "toggle");
  assert.equal(parseToggleMode("ON"), "on");
  assert.equal(parseToggleMode("off"), "off");
  assert.equal(parseToggleMode("banana"), undefined);
});

test("describeToolHeader formats paths, ranges, and commands cleanly", () => {
  assert.equal(formatDuration(42), "42ms");
  assert.equal(formatDuration(1840), "1.8s");
  assert.equal(formatDuration(72_000), "1m12s");

  assert.equal(shortenToolPath("/repo/src/core/parser.ts", "/repo"), "src/core/parser.ts");
  assert.equal(shortenToolPath("/a/b/c/d/e/file.ts"), "…/d/e/file.ts");

  assert.deepEqual(
    describeToolHeader("read", { path: "/repo/src/index.ts", offset: 10, limit: 50 }, "/repo"),
    { verb: "Read", target: "src/index.ts:10–59", meta: "" },
  );
  assert.deepEqual(
    describeToolHeader("bash", { command: "node --test\n  --watch=false", timeout: 30 }),
    { verb: "Bash", target: "node --test --watch=false", meta: "timeout 30s" },
  );
  assert.deepEqual(
    describeToolHeader("grep", { pattern: "setHeader", path: "/repo/resources" }, "/repo"),
    { verb: "Grep", target: '"setHeader" in resources', meta: "" },
  );
  assert.deepEqual(
    describeToolHeader("write", { path: "README.md", content: "a\nb\nc" }),
    { verb: "Write", target: "README.md", meta: "3 lines" },
  );
});

test("summarizeToolResult extracts edit diffs, bash exit codes, and read truncation", () => {
  const diff = [
    "--- a/foo.ts",
    "+++ b/foo.ts",
    "@@ -1,3 +1,4 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
  ].join("\n");

  const diffStats = parseDiffStats(diff);
  assert.equal(diffStats.added, 2);
  assert.equal(diffStats.removed, 1);

  const editSummary = summarizeToolResult("edit", { content: [], details: { diff } }, false);
  assert.equal(editSummary.badge, "+2 -1");
  assert.equal(editSummary.previewLines.length, 3);

  const bashErr = summarizeToolResult(
    "bash",
    {
      content: [{ type: "text", text: "running tests...\nAssertionError: boom\nexit code: 1" }],
      details: { exitCode: 1 },
    },
    true,
  );
  assert.match(bashErr.badge, /exit 1/);
  assert.equal(bashErr.previewLines.length, 3);

  const readTrunc = summarizeToolResult(
    "read",
    {
      content: [{ type: "text", text: "l1\nl2\nl3" }],
      details: { truncation: { truncated: true, totalLines: 200 } },
    },
    false,
  );
  assert.equal(readTrunc.badge, "3/200 lines (truncated)");
  assert.equal(readTrunc.truncated, true);
});

test("transformAssistantMarkdown enhances alerts and task checklists while preserving code fences", () => {
  const input = [
    "> [!WARNING]",
    "> Watch out for cache invalidation.",
    "",
    "> [!TIP] Use `/bloat` to inspect token usage.",
    "",
    "> Ordinary blockquote stays untouched.",
    "",
    "- [ ] Pending item",
    "- [x] Completed item",
    "  * [X] Nested done",
    "",
    "```markdown",
    "> [!NOTE]",
    "- [ ] Inside fenced code block",
    "```",
  ].join("\n");

  const output = transformAssistantMarkdown(input);
  assert.match(output, /^> \*\*▲ WARNING\*\*$/m);
  assert.match(output, /^> \*\*✦ TIP\*\* — Use `\/bloat` to inspect token usage\.$/m);
  assert.match(output, /^> Ordinary blockquote stays untouched\.$/m);
  assert.match(output, /^- ☐ Pending item$/m);
  assert.match(output, /^- ☑ Completed item$/m);
  assert.match(output, /^  \* ☑ Nested done$/m);
  assert.match(output, /```markdown\n> \[!NOTE\]\n- \[ \] Inside fenced code block\n```/);
});

test("header metadata and Zen footer parts format cleanly", () => {
  const meta = formatHeaderMetadata({
    version: "1.10.0",
    projectName: "agent-kit",
    branch: "main",
    dirty: true,
    model: "gemini-4-neon",
    thinking: "high",
    zen: false,
    commands: ["/pstash", "/bloat", "/zen"],
  });
  assert.equal(meta.titleLeft, "pi v1.10.0 · agent-kit");
  assert.equal(meta.titleRight, "main *");
  assert.equal(meta.modelSegment, "gemini-4-neon · high");
  assert.equal(meta.commandsSegment, "/pstash  /bloat  /zen");

  const zenParts = formatZenFooterParts({
    model: "gemini-4-neon",
    thinking: "medium",
    percent: 41.6,
    branch: "main",
    dirty: true,
    running: false,
  });
  assert.equal(zenParts.left, "zen · gemini-4-neon (medium)");
  assert.equal(zenParts.right, "42% ctx · main*");
});

test("thinking-box helpers parse args, extract branch thinking, format tokens, and slice tail", () => {
  assert.equal(parseThinkingCommandArgs(""), "toggle");
  assert.equal(parseThinkingCommandArgs("show"), "on");
  assert.equal(parseThinkingCommandArgs("hide"), "off");
  assert.equal(parseThinkingCommandArgs("full"), "full");
  assert.equal(parseThinkingCommandArgs("clear"), "clear");
  assert.equal(parseThinkingCommandArgs("unknown"), undefined);

  assert.equal(
    extractThinkingFromContent([
      { type: "thinking", thinking: "Step 1: inspect parser" },
      { type: "text", text: "Final answer" },
      { type: "thinking", thinking: "Step 2: verify edge cases" },
    ]),
    "Step 1: inspect parser\n\nStep 2: verify edge cases",
  );

  const latest = extractLatestThinkingFromBranch([
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "Old thought" }] } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "Next" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "Latest thought" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "No thinking here" }] } },
  ]);
  assert.equal(latest, "Latest thought");

  assert.equal(formatThinkingTokens(""), "");
  assert.equal(formatThinkingTokens("a".repeat(400)), "~100 tok");
  assert.equal(formatThinkingTokens("a".repeat(6000)), "~1.5k tok");

  const tail = sliceThinkingTail(["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8"], 5);
  assert.equal(tail.omittedAbove, 4);
  assert.deepEqual(tail.lines, ["L5", "L6", "L7", "L8"]);

  const short = sliceThinkingTail(["L1", "L2"], 5);
  assert.equal(short.omittedAbove, 0);
  assert.deepEqual(short.lines, ["L1", "L2"]);
});

test("sliceThinkingWindow supports bottom-anchored scrolling and clamps bounds cleanly", () => {
  const lines = ["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8"];

  const atBottom = sliceThinkingWindow(lines, 4, 0);
  assert.deepEqual(atBottom, {
    lines: ["L5", "L6", "L7", "L8"],
    startLine: 5,
    endLine: 8,
    totalLines: 8,
    omittedAbove: 4,
    omittedBelow: 0,
    scrollFromBottom: 0,
    maxScroll: 4,
  });

  const mid = sliceThinkingWindow(lines, 4, 2);
  assert.deepEqual(mid, {
    lines: ["L3", "L4", "L5", "L6"],
    startLine: 3,
    endLine: 6,
    totalLines: 8,
    omittedAbove: 2,
    omittedBelow: 2,
    scrollFromBottom: 2,
    maxScroll: 4,
  });

  const atTop = sliceThinkingWindow(lines, 4, 99);
  assert.deepEqual(atTop, {
    lines: ["L1", "L2", "L3", "L4"],
    startLine: 1,
    endLine: 4,
    totalLines: 8,
    omittedAbove: 0,
    omittedBelow: 4,
    scrollFromBottom: 4,
    maxScroll: 4,
  });

  const negativeClamped = sliceThinkingWindow(lines, 4, -5);
  assert.equal(negativeClamped.scrollFromBottom, 0);
  assert.deepEqual(negativeClamped.lines, ["L5", "L6", "L7", "L8"]);

  const fits = sliceThinkingWindow(["A", "B"], 4, 3);
  assert.equal(fits.maxScroll, 0);
  assert.equal(fits.scrollFromBottom, 0);
  assert.deepEqual(fits.lines, ["A", "B"]);
});

test("matchThinkingBoxFallbackInput handles macOS Option glyphs and legacy ESC+key under Kitty protocol", () => {
  const kittyActiveMatcher = () => false;
  const legacyMatcher = (data, keyId) =>
    (data === "\x1bt" && keyId === "alt+t") ||
    (data === "\x1bk" && keyId === "alt+k") ||
    (data === "\x1bj" && keyId === "alt+j");

  // Windows Terminal 1.25+ over WSL2/ConPTY: Kitty protocol is active so matchesKey
  // rejects legacy ESC-prefixed Alt+T/K/J sequences; fallback catches them.
  assert.equal(matchThinkingBoxFallbackInput("\x1bt", { platform: "linux", matchesKey: kittyActiveMatcher }), "toggle");
  assert.equal(matchThinkingBoxFallbackInput("\x1bk", { platform: "linux", matchesKey: kittyActiveMatcher }), "scrollUp");
  assert.equal(matchThinkingBoxFallbackInput("\x1bj", { platform: "linux", matchesKey: kittyActiveMatcher }), "scrollDown");

  // When matchesKey already handles legacy ESC-prefixed sequences, yield to pi.registerShortcut
  // so shortcuts never double-fire.
  assert.equal(matchThinkingBoxFallbackInput("\x1bt", { platform: "linux", matchesKey: legacyMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1bk", { platform: "linux", matchesKey: legacyMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1bj", { platform: "linux", matchesKey: legacyMatcher }), undefined);

  // Kitty CSI-u sequences and unrelated input are left to Pi's normal shortcut pipeline.
  assert.equal(matchThinkingBoxFallbackInput("\x1b[116;3u", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("t", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1b", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);

  // macOS without Option-as-Meta still matches †/˚/∆ on darwin only.
  assert.equal(matchThinkingBoxFallbackInput("†", { platform: "darwin", matchesKey: legacyMatcher }), "toggle");
  assert.equal(matchThinkingBoxFallbackInput("˚", { platform: "darwin", matchesKey: legacyMatcher }), "scrollUp");
  assert.equal(matchThinkingBoxFallbackInput("∆", { platform: "darwin", matchesKey: legacyMatcher }), "scrollDown");
  assert.equal(matchThinkingBoxFallbackInput("†", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);
});

test("getThinkboxShortcutConfig uses Cmd+Shift+T (super+shift+t) on macOS and Ctrl+Shift+T elsewhere", () => {
  assert.deepEqual(getThinkboxShortcutConfig("darwin"), {
    togglePrimaryKey: "super+shift+t",
    toggleHint: "⌘⇧T",
    toggleCommandLabel: "⌘⇧T / ⌥T",
    scrollHint: "⌃⇧J/K",
  });

  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(getThinkboxShortcutConfig(platform), {
      togglePrimaryKey: "ctrl+shift+t",
      toggleHint: "Alt+T",
      toggleCommandLabel: "Ctrl+Shift+T / Alt+T",
      scrollHint: "Alt+J/K",
    });
  }
});

test("ui-polish never mutates hardware cursor in render() or monkey-patches terminal.write", async (t) => {
  setStubAgentDir(makeTempDir(t));
  const harness = createMockPi();
  uiPolishExtension(harness.pi);

  const tui = createMockTui({ showHardwareCursor: true });
  const originalWrite = tui.terminal.write;
  const session = createMockContext({ tui, thinkingLevel: "high" });

  await harness.emit("session_start", {}, session.ctx);
  await harness.emit(
    "message_update",
    {
      message: { role: "assistant", content: [{ type: "thinking", thinking: "" }] },
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    },
    session.ctx,
  );
  await harness.emit(
    "message_update",
    {
      message: { role: "assistant", content: [{ type: "thinking", thinking: "Step 1" }] },
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Step 1" },
    },
    session.ctx,
  );

  const widget = session.widgets.get("ui-polish:thinking");
  assert.ok(widget, "thinking widget should mount");
  widget.render(80);
  widget.render(80);

  assert.equal(tui.terminal.write, originalWrite, "terminal.write must not be monkey-patched");
  assert.equal(tui.cursorToggleCalls, 0, "render() must never call setShowHardwareCursor()");
  assert.equal(tui.getShowHardwareCursor(), true);

  await harness.emit("session_shutdown", {}, session.ctx);
});

test("ui-polish memoizes thinking-box wrapping and preserves multi-block thinking_delta separators", async (t) => {
  setStubAgentDir(makeTempDir(t));
  const harness = createMockPi();
  uiPolishExtension(harness.pi);

  const session = createMockContext({ thinkingLevel: "medium" });
  await harness.emit("session_start", {}, session.ctx);

  await harness.emit(
    "message_update",
    {
      message: { role: "assistant", content: [{ type: "thinking", thinking: "" }] },
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    },
    session.ctx,
  );
  await harness.emit(
    "message_update",
    {
      message: { role: "assistant", content: [{ type: "thinking", thinking: "Block one" }] },
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Block " },
    },
    session.ctx,
  );
  await harness.emit(
    "message_update",
    {
      message: { role: "assistant", content: [{ type: "thinking", thinking: "Block one" }] },
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "one" },
    },
    session.ctx,
  );
  // Second thinking block starts empty while first block already has text
  await harness.emit(
    "message_update",
    {
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Block one" },
          { type: "thinking", thinking: "" },
        ],
      },
      assistantMessageEvent: { type: "thinking_start", contentIndex: 1 },
    },
    session.ctx,
  );
  await harness.emit(
    "message_update",
    {
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Block one" },
          { type: "thinking", thinking: "Block two" },
        ],
      },
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta: "Block two" },
    },
    session.ctx,
  );

  const widget = session.widgets.get("ui-polish:thinking");
  assert.ok(widget);

  resetWrapCallCount();
  const firstRender = widget.render(80).join("\n");
  const wrapCallsAfterFirst = getWrapCallCount();
  assert.ok(wrapCallsAfterFirst > 0, "first render wraps text");
  assert.match(firstRender, /Block one/);
  assert.match(firstRender, /Block two/);

  // Repeated renders at identical (text, width) must hit memoization cache
  widget.render(80);
  widget.render(80);
  widget.render(80);
  assert.equal(getWrapCallCount(), wrapCallsAfterFirst, "memoization avoids re-wrapping on 20 FPS ticks");

  // Width change recomputes wrap
  widget.render(60);
  assert.ok(getWrapCallCount() > wrapCallsAfterFirst, "width change invalidates wrap cache");

  await harness.emit("session_shutdown", {}, session.ctx);
});

test("ui-polish guards fallback terminal input during UI prompts and overlays", async (t) => {
  setStubAgentDir(makeTempDir(t));
  setStubMatchesKey(() => false);
  const harness = createMockPi();
  uiPolishExtension(harness.pi);

  const tui = createMockTui();
  const session = createMockContext({ tui });
  await harness.emit("session_start", {}, session.ctx);

  // Active ui_prompt prevents fallback shortcut consumption
  await harness.emit("ui_prompt_start", { kind: "custom" }, session.ctx);
  assert.equal(session.sendTerminalInput("\x1bt"), undefined, "yields while ui_prompt is active");
  assert.ok(session.widgets.has("ui-polish:thinking"), "thinking box not toggled while modal is open");

  await harness.emit("ui_prompt_end", { kind: "custom" }, session.ctx);

  // Active TUI overlay also prevents consumption
  tui.setOverlayOpen(true);
  assert.equal(session.sendTerminalInput("\x1bt"), undefined, "yields while TUI overlay is open");
  tui.setOverlayOpen(false);

  // Once clear, fallback toggles the thinking box cleanly
  assert.deepEqual(session.sendTerminalInput("\x1bt"), { consume: true });
  assert.equal(session.widgets.has("ui-polish:thinking"), false, "thinking box toggled off after modal closes");

  await harness.emit("session_shutdown", {}, session.ctx);
});

test("ui-polish settles thinking on agent_settled (not agent_end) and reads live ctx in header/widget", async (t) => {
  setStubAgentDir(makeTempDir(t));
  const harness = createMockPi();
  uiPolishExtension(harness.pi);

  assert.equal(harness.eventHandlers.has("agent_end"), false, "should not listen to agent_end");
  assert.equal(harness.eventHandlers.has("agent_settled"), true, "should listen to agent_settled");

  const session = createMockContext({
    model: { provider: "anthropic", id: "initial-model" },
    thinkingLevel: "low",
  });
  await harness.emit("session_start", {}, session.ctx);
  await harness.emit(
    "message_update",
    {
      message: { role: "assistant", content: [{ type: "thinking", thinking: "" }] },
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    },
    session.ctx,
  );
  await harness.emit(
    "message_update",
    {
      message: { role: "assistant", content: [{ type: "thinking", thinking: "Working..." }] },
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Working..." },
    },
    session.ctx,
  );

  // Updated context object (simulating Pi passing a fresh ctx on model/thinking changes)
  const updatedCtx = {
    ...session.ctx,
    model: { provider: "anthropic", id: "updated-model" },
    thinkingLevel: "xhigh",
  };
  await harness.emit("model_select", {}, updatedCtx);
  await harness.emit("thinking_level_select", {}, updatedCtx);

  const headerText = session.headerComponent.render(96).join("\n");
  assert.match(headerText, /updated-model/, "header reflects latest ctx.model");
  assert.match(headerText, /xhigh/, "header reflects latest ctx.thinkingLevel");

  const widget = session.widgets.get("ui-polish:thinking");
  assert.match(widget.render(80).join("\n"), /xhigh/, "thinking box reflects latest ctx.thinkingLevel");
  assert.match(widget.render(80).join("\n"), /Thinking/, "still streaming before agent_settled");

  await harness.emit("agent_settled", { aborted: false }, updatedCtx);
  assert.match(widget.render(80).join("\n"), /Thought/, "settled after agent_settled");

  // Second session_start replaces fallback listener cleanly without leaking
  await harness.emit("session_start", {}, session.ctx);
  assert.equal(session.terminalInputHandlerCount, 1, "no leaked terminal input handlers across session_start");

  await harness.emit("session_shutdown", {}, session.ctx);
  assert.equal(session.terminalInputHandlerCount, 0, "terminal input handler cleaned up on shutdown");
});



