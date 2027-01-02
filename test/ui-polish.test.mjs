import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import {
  DEFAULT_UI_POLISH_PREFS,
  describeToolHeader,
  detectWorkspaceContext,
  extractHeaderSessionInfo,
  extractLatestThinkingFromBranch,
  extractThinkingFromContent,
  formatDuration,
  formatGitHeaderBadge,
  formatHeaderMetadata,
  formatThinkingTokens,
  formatZenFooterParts,
  getThinkboxShortcutConfig,
  loadUiPolishPrefs,
  matchThinkingBoxFallbackInput,
  parseDiffStats,
  parseGitAheadBehind,
  parseGitChangedCount,
  parseThinkingCommandArgs,
  parseToggleMode,
  saveUiPolishPrefs,
  shortenToolPath,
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
const { createGlowBorderPainter } = await import("../resources/extensions/lib/prompt-glow.ts");
const typebox = registerHooks({
  resolve(name, ctx, next) {
    if (name === "typebox") return { shortCircuit: true,
      url: "data:text/javascript,export const Type=new Proxy({},{get:()=>()=>({})})" };
    return next(name, ctx);
  },
});
const { default: workflow } = await import("../resources/extensions/workflow.ts");
typebox.deregister();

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
  assert.deepEqual(loadUiPolishPrefs(file), { zen: true, header: false, thinkingBox: false, taskBox: true });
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
  const newMeta = formatHeaderMetadata({
    version: "1.10.0",
    projectName: "agent-kit",
    branch: "main",
    dirty: false,
    changedCount: 0,
    ahead: 0,
    behind: 0,
    hasModel: false,
    zen: false,
    commands: ["/pstash", "/bloat", "/zen"],
    shortcutHint: "Alt+Shift+T thinkbox",
    projectTrusted: false,
  });
  assert.equal(newMeta.titleLeft, "pi v1.10.0 · new session");
  assert.equal(newMeta.sessionTitle, "new session");
  assert.equal(newMeta.titleRight, "main · clean");
  assert.equal(newMeta.titleRightTone, "success");
  assert.equal(newMeta.setupWarning, "No model configured — run /login or /model");
  assert.deepEqual(newMeta.contextBadges, [{ text: "untrusted", tone: "warning" }]);
  assert.equal(newMeta.lastPromptSegment, "");
  assert.equal(newMeta.commandsSegment, "/pstash  /bloat  /zen");
  assert.equal(newMeta.shortcutHint, "Alt+Shift+T thinkbox");

  const resumedMeta = formatHeaderMetadata({
    version: "1.10.0",
    projectName: "agent-kit",
    branch: "main",
    dirty: true,
    changedCount: 3,
    ahead: 2,
    behind: 1,
    hasModel: true,
    zen: false,
    commands: ["/pstash", "/bloat", "/zen"],
    session: {
      turns: 4,
      resumed: true,
      forked: false,
      lastPrompt: "fix the header layout",
    },
    instructionFiles: ["AGENTS.md"],
    hasProjectConfig: true,
    projectTrusted: true,
    skillCount: 2,
    promptCount: 1,
    dynamicTools: ["web", "subagents"],
    mcpCount: 3,
  });
  assert.equal(resumedMeta.titleLeft, "pi v1.10.0 · resumed · 4 turns");
  assert.equal(resumedMeta.titleRight, "main · ↑2 · ↓1 · 3 changed");
  assert.equal(resumedMeta.titleRightTone, "warning");
  assert.equal(resumedMeta.setupWarning, "");
  assert.deepEqual(resumedMeta.contextBadges, [
    { text: "AGENTS.md", tone: "text" },
    { text: ".pi trusted", tone: "success" },
    { text: "2 skills", tone: "muted" },
    { text: "1 prompt", tone: "muted" },
    { text: "dynamic: web+subagents", tone: "muted" },
    { text: "3 MCP", tone: "muted" },
  ]);
  assert.equal(resumedMeta.lastPromptSegment, '"fix the header layout"');

  // Forked sessions with turns prefer "forked" over "resumed".
  const forkedMeta = formatHeaderMetadata({
    version: "1.10.0",
    projectName: "agent-kit",
    zen: false,
    commands: ["/zen"],
    session: { turns: 2, resumed: true, forked: true },
  });
  assert.equal(forkedMeta.sessionTitle, "forked · 2 turns");
  assert.equal(forkedMeta.zenSessionSuffix, "forked");
  assert.deepEqual(forkedMeta.contextBadges, [{ text: "no project instructions", tone: "muted" }]);

  const zenMeta = formatHeaderMetadata({
    version: "1.10.0",
    projectName: "agent-kit",
    branch: "feat/ui",
    dirty: true,
    zen: true,
    commands: [],
    session: { turns: 6, resumed: true, forked: false },
  });
  assert.equal(zenMeta.titleLeft, "pi · agent-kit");
  assert.equal(zenMeta.titleRight, "feat/ui · * · zen");
  assert.equal(zenMeta.zenSessionSuffix, "resumed (6t)");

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

test("startup header helpers extract session info, git deltas, and workspace context", (t) => {
  // Session info: skill-wrapped prompt, ANSI stripping, turn counting, fork detection.
  const session = extractHeaderSessionInfo(
    [
      { type: "message", message: { role: "user", content: "first prompt" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
      {
        type: "message",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: '<skill name="review">\ninstructions\n</skill>\n\x1b[32mcheck\x1b[0m\nthis PR',
            },
          ],
        },
      },
    ],
    { parentSession: "/tmp/parent.jsonl", sessionName: "  UI\nPolish  " },
  );
  assert.deepEqual(session, {
    turns: 2,
    resumed: true,
    forked: true,
    sessionName: "UI Polish",
    lastPrompt: "/skill:review check this PR",
  });

  // Git delta parsers and badge formatting.
  assert.equal(parseGitChangedCount(""), 0);
  assert.equal(parseGitChangedCount(" M a.ts\n?? b.ts\r\nA  c.ts\n"), 3);
  assert.deepEqual(parseGitAheadBehind("2\t5\n"), { behind: 2, ahead: 5 });
  assert.deepEqual(parseGitAheadBehind(""), { behind: 0, ahead: 0 });
  assert.deepEqual(formatGitHeaderBadge({ branch: null, dirty: true }), { text: "", tone: "muted" });
  assert.deepEqual(formatGitHeaderBadge({ branch: "main", ahead: 1, changedCount: 0 }), {
    text: "main · ↑1",
    tone: "success",
  });
  assert.deepEqual(formatGitHeaderBadge({ branch: "main", behind: 2, changedCount: 0 }), {
    text: "main · ↓2",
    tone: "warning",
  });

  // Workspace context stops at .git boundary and detects .pi config.
  const outer = makeTempDir(t);
  writeFileSync(join(outer, "AGENTS.md"), "# outer\n");
  const repo = join(outer, "repo");
  const nested = join(repo, "packages", "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(nested, ".pi"), { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "# repo\n");
  writeFileSync(join(nested, ".pi", "AGENTS.md"), "# local pi\n");
  writeFileSync(join(nested, "CLAUDE.md"), "# claude\n");
  writeFileSync(join(nested, ".pi", "settings.json"), "{}\n");

  const workspace = detectWorkspaceContext(nested);
  assert.deepEqual(workspace, {
    instructionFiles: [".pi/AGENTS.md", "CLAUDE.md", "../../AGENTS.md"],
    hasProjectConfig: true,
  });
});

test("thinking-box helpers parse args, extract branch thinking, and format tokens", () => {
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
  const shiftAwareMatcher = (data, keyId) =>
    legacyMatcher(data, keyId) ||
    (data === "\x1bT" && keyId === "alt+shift+t") ||
    (data === "\x1bK" && keyId === "alt+shift+k") ||
    (data === "\x1bJ" && keyId === "alt+shift+j");

  // Windows Terminal 1.25+ over WSL2/ConPTY: Kitty protocol is active so matchesKey
  // rejects legacy ESC-prefixed Alt+T/K/J sequences; fallback catches them.
  assert.equal(matchThinkingBoxFallbackInput("\x1bt", { platform: "linux", matchesKey: kittyActiveMatcher }), "toggle");
  assert.equal(matchThinkingBoxFallbackInput("\x1bk", { platform: "linux", matchesKey: kittyActiveMatcher }), "scrollUp");
  assert.equal(matchThinkingBoxFallbackInput("\x1bj", { platform: "linux", matchesKey: kittyActiveMatcher }), "scrollDown");

  // Legacy ESC-prefixed Alt+Shift+T/K/J (\x1bT/\x1bK/\x1bJ) is not matched by pi-tui even in legacy mode.
  assert.equal(matchThinkingBoxFallbackInput("\x1bT", { platform: "linux", matchesKey: legacyMatcher }), "toggle");
  assert.equal(matchThinkingBoxFallbackInput("\x1bK", { platform: "linux", matchesKey: legacyMatcher }), "scrollUp");
  assert.equal(matchThinkingBoxFallbackInput("\x1bJ", { platform: "linux", matchesKey: legacyMatcher }), "scrollDown");

  // When matchesKey already handles legacy ESC-prefixed sequences, yield to pi.registerShortcut
  // so shortcuts never double-fire.
  assert.equal(matchThinkingBoxFallbackInput("\x1bt", { platform: "linux", matchesKey: legacyMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1bk", { platform: "linux", matchesKey: legacyMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1bj", { platform: "linux", matchesKey: legacyMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1bT", { platform: "linux", matchesKey: shiftAwareMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1bK", { platform: "linux", matchesKey: shiftAwareMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1bJ", { platform: "linux", matchesKey: shiftAwareMatcher }), undefined);

  // tmux Ext 2 encodes Shift in the uppercase codepoint alone.
  const tmux = { platform: "linux", matchesKey: kittyActiveMatcher };
  assert.equal(matchThinkingBoxFallbackInput("\x1b[84;3u", tmux), "toggle");
  assert.equal(matchThinkingBoxFallbackInput("\x1b[75;3u", tmux), "scrollUp");
  assert.equal(matchThinkingBoxFallbackInput("\x1b[74;3u", tmux), "scrollDown");

  // Standard Kitty CSI-u sequences and unrelated input stay with Pi.
  assert.equal(matchThinkingBoxFallbackInput("\x1b[116;3u", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1b[116;4u", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("t", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("T", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);
  assert.equal(matchThinkingBoxFallbackInput("\x1b", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);

  // macOS without Option-as-Meta still matches †/˚/∆ on darwin only.
  assert.equal(matchThinkingBoxFallbackInput("†", { platform: "darwin", matchesKey: legacyMatcher }), "toggle");
  assert.equal(matchThinkingBoxFallbackInput("˚", { platform: "darwin", matchesKey: legacyMatcher }), "scrollUp");
  assert.equal(matchThinkingBoxFallbackInput("∆", { platform: "darwin", matchesKey: legacyMatcher }), "scrollDown");
  assert.equal(matchThinkingBoxFallbackInput("†", { platform: "linux", matchesKey: kittyActiveMatcher }), undefined);
});

test("getThinkboxShortcutConfig uses Cmd+Shift+T (super+shift+t) on macOS and Alt+Shift+T / Ctrl+Shift+T elsewhere", () => {
  assert.deepEqual(getThinkboxShortcutConfig("darwin"), {
    togglePrimaryKey: "super+shift+t",
    toggleHint: "⌘⇧T",
    toggleCommandLabel: "⌘⇧T / ⌥T",
    scrollHint: "⌃⇧J/K",
  });

  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(getThinkboxShortcutConfig(platform), {
      togglePrimaryKey: "ctrl+shift+t",
      toggleHint: "Alt+Shift+T",
      toggleCommandLabel: "Alt+Shift+T / Ctrl+Shift+T",
      scrollHint: "Alt+J/K",
    });
  }
});

test("workflow and UI restore tasks, persist visibility and preserve the paused top line", async t => {
  setStubAgentDir(makeTempDir(t));
  const branch = [];
  async function start(withUI = true) {
    const harness = createMockPi();
    const session = createMockContext({ branch });
    const tools = new Map();
    harness.pi.registerTool = tool => tools.set(tool.name, tool);
    harness.pi.appendEntry = (customType, data) => branch.push({ type: "custom", customType, data });
    workflow(harness.pi);
    if (withUI) uiPolishExtension(harness.pi);
    const emit = (name, payload = {}) => harness.emit(name, payload, session.ctx);
    await emit("session_start");
    return {
      emit, widgets: session.widgets,
      widget: () => session.widgets.get("ui-polish:thinking"),
      command: (name, args) => harness.commands.get(name).handler(args, session.ctx),
      update: lines => tools.get("kit_tasks").execute("", { lines }, null, null, session.ctx),
    };
  }
  let app = await start();
  await app.update(["[>] Test"]);
  assert.equal(app.widgets.size, 1);
  assert.equal(app.widget().render(80).length, 3);
  await app.command("thinkbox", "off");
  assert.equal(app.widget().render(80).length, 3);
  await app.command("taskbox", "off");
  assert.equal(app.widgets.size, 0);
  await app.emit("session_shutdown");
  app = await start();
  assert.equal(app.widgets.size, 0);
  await app.command("taskbox", "");
  assert.match(app.widget().render(80).join("\n"), /Test/);
  await app.command("thinkbox", "on");
  await app.update(["[X] Test"]);
  assert.doesNotMatch(app.widget().render(80).join("\n"), /Tasks/);
  const thinking = Array.from({ length: 10 }, (_, i) => `Step ${i}`).join("\n");
  await app.emit("message_end", { message: { role: "assistant", content: [{ type: "thinking", thinking }] } });
  app.widget().render(79);
  app.widget().handleMouse({ type: "wheel", x: 5, y: 1, wheelDelta: -10 });
  assert.match(app.widget().render(79)[1], /Step 0/);
  await app.update(["[>] Test", "[ ] Next", "[ ] Last"]);
  assert.match(app.widget().render(79).join("\n"), /Step 0/);
  branch.pop();
  await app.emit("session_tree");
  assert.doesNotMatch(app.widget().render(80).join("\n"), /Tasks/);
  await app.emit("session_shutdown");
  app = await start(false);
  await app.update(["[>] Fallback"]);
  assert.ok(app.widgets.has("kit-tasks"));
});

test("checklist shares the glow clock and a responsive widget with thinking", async (t) => {
  setStubAgentDir(makeTempDir(t));
  const harness = createMockPi();
  uiPolishExtension(harness.pi);
  const session = createMockContext({ thinkingLevel: "high" });
  const glow = Symbol.for("agent-kit.promptGlowState");
  const previous = globalThis[glow];
  t.after(() => { globalThis[glow] = previous; });
  const colors = [];
  session.ctx.ui.theme.style = (text, style) => {
    if (text === "╭") colors.push(style.fg);
    return text;
  };
  const lines = Array.from({ length: 10 }, (_, i) => i === 9 ? "[>] Active" : `[ ] Job ${i}`);
  harness.pi.events.emit("kit:checklist", { lines });
  await harness.emit("session_start", {}, session.ctx);
  const widget = session.widgets.get("ui-polish:thinking");
  globalThis[glow] = { active: true, mode: "TOOLS", started: 1, elapsed: 100 };
  const frame = widget.render(100);
  assert.equal(frame[0].lastIndexOf("╭"), 31);
  assert.match(frame.join("\n"), /Active/);
  assert.ok(frame.every(line => Array.from(line).length === 99));
  assert.equal(colors.length, 2);
  const painter = createGlowBorderPainter(session.ctx.ui.theme);
  assert.deepEqual(colors, [31.5, 1.5].map(col => painter.colorAt(globalThis[glow], col / 100, false)));
  globalThis[glow] = { ...globalThis[glow], elapsed: 1600 };
  widget.render(100);
  assert.notDeepEqual(colors[0], colors[2]);
  assert.notDeepEqual(colors[1], colors[3]);
  widget.handleMouse({ type: "wheel", x: 2, y: 1, wheelDelta: -10 });
  assert.match(widget.render(100).join("\n"), /Job 0/);
  for (const width of [80, 79, 40, 24, 14, 10]) {
    assert.ok(widget.render(width).every(line => Array.from(line).length <= width));
  }
  harness.pi.events.emit("kit:checklist", { lines: [] });
  assert.doesNotMatch(widget.render(100).join("\n"), /Tasks/);
  await harness.emit("session_shutdown", {}, session.ctx);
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
  const glow = Symbol.for("agent-kit.promptGlowState");
  const previous = globalThis[glow];
  t.after(() => { globalThis[glow] = previous; });
  globalThis[glow] = { active: true, mode: "THINKING", started: 1, elapsed: 60 };
  const frame = widget.render(80);
  for (const delta of [" next", " step"]) {
    await harness.emit("message_update", {
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta },
    }, session.ctx);
    assert.deepEqual(widget.render(80), frame);
  }
  globalThis[glow] = { ...globalThis[glow], elapsed: 120 };
  assert.match(widget.render(80).join("\n"), /Step 1 next step/);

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
    model: null,
    thinkingLevel: "low",
  });
  await harness.emit("session_start", {}, session.ctx);
  assert.match(
    session.headerComponent.render(110).join("\n"),
    /No model configured/,
    "header warns when no model is configured",
  );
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

  const headerLines = session.headerComponent.render(110);
  assert.equal(headerLines[1].length, 110, "header box matches full footer width");
  assert.doesNotMatch(headerLines.join("\n"), /No model configured/, "header reads live ctx.model after model_select");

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

test("thinking-box animates vertical wall rows smoothly and uses cohesive star spinner", async (t) => {
  setStubAgentDir(makeTempDir(t));
  const harness = createMockPi();
  uiPolishExtension(harness.pi);
  const session = createMockContext({ thinkingLevel: "high" });
  const glow = Symbol.for("agent-kit.promptGlowState");
  const previous = globalThis[glow];
  t.after(() => { globalThis[glow] = previous; });

  const wallColors = [];
  session.ctx.ui.theme.style = (text, style) => {
    if (text === "│") wallColors.push(style.fg);
    return text;
  };

  await harness.emit("session_start", {}, session.ctx);
  const multiLine = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5";
  await harness.emit(
    "message_update",
    {
      message: { role: "assistant", content: [{ type: "thinking", thinking: multiLine }] },
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    },
    session.ctx,
  );
  globalThis[glow] = { active: true, mode: "THINKING", started: 1, elapsed: 2000 };
  const widget = session.widgets.get("ui-polish:thinking");
  const rendered = widget.render(80);
  // Top border uses cohesive star pulse glyph instead of half-circle spinner.
  assert.match(rendered[0], /[✽✻✶✳✢] Thinking/);
  // Five body rows = 10 vertical walls (left + right per row), smoothly varying top to bottom.
  assert.equal(wallColors.length, 10);
  assert.notDeepEqual(wallColors[0], wallColors[8], "left wall should interpolate vertically across rows");
  assert.notDeepEqual(wallColors[1], wallColors[9], "right wall should interpolate vertically across rows");

  await harness.emit("session_shutdown", {}, session.ctx);
});

test("sleek tool call renders typographic tree rows with category verb colors and status background strips", async () => {
  const { renderSleekToolCall, renderSleekToolResult } = await import("../resources/extensions/lib/ui-polish/tool-cards.ts");
  const { shouldUseSleekToolRenderer, toolVerbColor } = await import("../resources/extensions/lib/ui-polish.ts");

  assert.equal(shouldUseSleekToolRenderer("read", { renderCall: () => {} }), true);
  assert.equal(shouldUseSleekToolRenderer("mcp__github__list_issues", { renderCall: () => {} }), true);
  assert.equal(shouldUseSleekToolRenderer("remember", undefined), true);
  assert.equal(shouldUseSleekToolRenderer("graphify_search", {}), true);
  assert.equal(shouldUseSleekToolRenderer("render_widget", { renderResult: () => {} }), false);
  assert.equal(shouldUseSleekToolRenderer("subagent", { renderCall: () => {} }), false);

  assert.equal(toolVerbColor("read"), "toolTitle");
  assert.equal(toolVerbColor("lsp_definition"), "toolTitle");
  assert.equal(toolVerbColor("edit"), "syntaxType");
  assert.equal(toolVerbColor("write"), "syntaxType");
  assert.equal(toolVerbColor("bash"), "syntaxFunction");
  assert.equal(toolVerbColor("monitor"), "syntaxFunction");
  assert.equal(toolVerbColor("remember"), "customMessageLabel");
  assert.equal(toolVerbColor("mcp__docs__search"), "customMessageLabel");

  const bgCalls = [];
  const fgCalls = [];
  const theme = {
    fg(token, text) {
      fgCalls.push([token, text]);
      return text;
    },
    bg(token, text) {
      if (text !== "") bgCalls.push(token);
      return text;
    },
    bold: (text) => text,
  };

  const readComp = renderSleekToolCall(
    "read",
    { path: "/repo/resources/extensions/ui-polish.ts", offset: 1, limit: 80 },
    theme,
    { cwd: "/repo", outputPad: 1, isPartial: false, isError: false },
  );
  const readLines = readComp.render(80);
  assert.equal(readLines.length, 1);
  assert.equal(readLines[0].length, 80, "tinted row pads to full terminal width");
  assert.equal(readLines[0].trimEnd(), " ● Read  resources/extensions/ui-polish.ts:1–80");
  assert.deepEqual(bgCalls, ["toolSuccessBg"], "completed sleek tool call paints toolSuccessBg strip");
  assert.ok(fgCalls.some(([token, text]) => token === "toolTitle" && text === "Read"));

  bgCalls.length = 0;
  const editComp = renderSleekToolCall(
    "edit",
    { file_path: "/repo/kit.json", edits: [{}, {}] },
    theme,
    { cwd: "/repo", outputPad: 1, isPartial: true, isError: false },
  );
  const editLines = editComp.render(80);
  assert.equal(editLines[0].length, 80);
  assert.equal(editLines[0].trimEnd(), " ◐ Edit  kit.json · 2 edits …");
  assert.ok(fgCalls.some(([token, text]) => token === "syntaxType" && text === "Edit"));
  assert.deepEqual(bgCalls, ["toolPendingBg"], "running sleek tool call paints toolPendingBg strip");

  // Rich extension, LSP, graph, CRG, and MCP headers matching actual repo schemas
  assert.deepEqual(describeToolHeader("kit_tasks", { lines: ["[>] Theme", "[ ] Tests"] }), {
    verb: "Tasks",
    target: "2 items",
    meta: "",
  });
  assert.deepEqual(describeToolHeader("remember", { text: "Prefer whisper pink", type: "preference" }), {
    verb: "Remember",
    target: "Prefer whisper pink",
    meta: "preference",
  });
  assert.deepEqual(describeToolHeader("crg_impact", { files: ["/repo/kit.mjs", "/repo/lib/plan.mjs"] }, "/repo"), {
    verb: "CRG Impact",
    target: "kit.mjs +1",
    meta: "",
  });
  assert.deepEqual(describeToolHeader("lsp_definition", { file: "/repo/kit.mjs", line: 42 }, "/repo"), {
    verb: "LSP Definition",
    target: "kit.mjs:42",
    meta: "",
  });
  assert.deepEqual(describeToolHeader("graphify_path", { from: "a", to: "b" }), {
    verb: "Graph Path",
    target: "a → b",
    meta: "",
  });
  assert.deepEqual(describeToolHeader("mcp__memory__recall", { query: "theme" }), {
    verb: "MCP",
    target: "memory/recall",
    meta: "theme",
  });

  // Collapsed bash shows badge + 1-line output tail
  bgCalls.length = 0;
  const bashResult = renderSleekToolResult(
    "bash",
    { content: [{ type: "text", text: "step 1\npass 20 / fail 0" }], details: { exitCode: 0 } },
    { expanded: false, isPartial: false },
    theme,
    {
      outputPad: 1,
      isError: false,
      durationMs: 250,
      keyHint: (_k, label) => `ctrl+o ${label}`,
    },
    () => false,
  );
  assert.deepEqual(
    bashResult.render(80).map((l) => l.trimEnd()),
    ["   ⎿  2 lines · 250ms  ctrl+o output", "      pass 20 / fail 0"],
  );
  assert.deepEqual(bgCalls, ["toolSuccessBg", "toolSuccessBg"]);

  // Streaming partial output >100 lines shows the live tail (not frozen at lines 79-80)
  bgCalls.length = 0;
  const manyLines = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n");
  const streamingResult = renderSleekToolResult(
    "bash",
    { content: [{ type: "text", text: manyLines }] },
    { expanded: false, isPartial: true },
    theme,
    { outputPad: 1, isError: false, keyHint: (_k, label) => label },
    () => false,
  );
  assert.deepEqual(
    streamingResult.render(80).map((l) => l.trimEnd()),
    ["   ⎿  line 119", "      line 120"],
  );
  assert.deepEqual(bgCalls, ["toolPendingBg", "toolPendingBg"]);

  // Narrow terminal widths never overflow requested width
  for (const w of [4, 8, 12]) {
    for (const line of readComp.render(w)) {
      assert.ok(line.length <= w, `call line (${line.length}) fits within width ${w}`);
    }
    for (const line of bashResult.render(w)) {
      assert.ok(line.length <= w, `result line (${line.length}) fits within width ${w}`);
    }
  }

  // Single-line >72-char generic/MCP result shows 1-line preview + expand hint
  const longJson = JSON.stringify({ status: "ok", items: Array.from({ length: 10 }, (_, i) => `item-${i}`) });
  assert.ok(longJson.length > 72);
  const longGeneric = renderSleekToolResult(
    "mcp__docs__fetch",
    { content: [{ type: "text", text: longJson }] },
    { expanded: false, isPartial: false },
    theme,
    { outputPad: 1, isError: false, durationMs: 18, keyHint: (_k, label) => `ctrl+o ${label}` },
    () => false,
  );
  const longGenericLines = longGeneric.render(90).map((l) => l.trimEnd());
  assert.equal(longGenericLines[0], "   ⎿  1 line · 18ms  ctrl+o output");
  assert.match(longGenericLines[1], /\{"status":"ok"/);

  // Truncated MCP result preserves (truncated) badge and shortened fullOutputPath
  const truncMcp = renderSleekToolResult(
    "mcp__github__get_pr",
    {
      content: [{ type: "text", text: "first line\nsecond line" }],
      details: { fullOutputPath: "/tmp/pi/mcp/output-123.txt" },
    },
    { expanded: false, isPartial: false },
    theme,
    { cwd: "/repo", outputPad: 1, isError: false, keyHint: (_k, label) => `ctrl+o ${label}` },
    () => false,
  );
  assert.deepEqual(
    truncMcp.render(90).map((l) => l.trimEnd()),
    [
      "   ⎿  2 lines (truncated)  ctrl+o output",
      "      first line",
      "      full output: /tmp/pi/mcp/output-123.txt",
    ],
  );

  // Collapsed error cards also surface fullOutputPath and expand hint when truncated, with toolErrorBg
  bgCalls.length = 0;
  const errTruncMcp = renderSleekToolResult(
    "mcp__github__get_pr",
    {
      content: [{ type: "text", text: "502 Bad Gateway" }],
      details: { fullOutputPath: "/tmp/pi/mcp/err-123.txt" },
    },
    { expanded: false, isPartial: false },
    theme,
    { cwd: "/repo", outputPad: 1, isError: true, keyHint: (_k, label) => `ctrl+o ${label}` },
    () => false,
  );
  assert.deepEqual(
    errTruncMcp.render(90).map((l) => l.trimEnd()),
    [
      "   ⎿  502 Bad Gateway  ctrl+o output",
      "      full output: /tmp/pi/mcp/err-123.txt",
    ],
  );
  assert.deepEqual(bgCalls, ["toolErrorBg", "toolErrorBg"]);

  // ANSI resets inside styled row fragments restore the row background so strips never break mid-line
  const ansiTheme = {
    fg: (_token, text) => `\x1b[32m${text}\x1b[0m`,
    bg: (_token, text) => `\x1b[48;2;26;42;41m${text}\x1b[49m`,
    bold: (text) => text,
  };
  const ansiBash = renderSleekToolResult(
    "bash",
    { content: [{ type: "text", text: "PASS all tests" }] },
    { expanded: true, isPartial: false },
    ansiTheme,
    { outputPad: 1, isError: false, keyHint: (_k, label) => label },
    () => false,
  );
  const ansiLines = ansiBash.render(60);
  assert.ok(
    ansiLines[1].includes("\x1b[32mPASS all tests\x1b[0m\x1b[48;2;26;42;41m"),
    "background ANSI prefix should be re-applied immediately after inner SGR reset",
  );

  // Tight-width call preserves target rather than dropping it in favor of meta
  const tightBash = renderSleekToolCall(
    "bash",
    { command: "npm run check", timeout: 30 },
    theme,
    { cwd: "/repo", outputPad: 1, isPartial: false, isError: false },
  );
  assert.match(tightBash.render(20)[0], /npm/, "tight-width call keeps command target over timeout meta");

  // Expanded non-diff output normalizes tabs to 3 spaces
  const tabbed = renderSleekToolResult(
    "read",
    { content: [{ type: "text", text: "\tfunc main() {}" }] },
    { expanded: true, isPartial: false },
    theme,
    { outputPad: 1, isError: false, keyHint: (_k, label) => label },
    () => false,
  );
  assert.deepEqual(
    tabbed.render(80).map((l) => l.trimEnd()),
    [
      "   ⎿  1 line",
      "         func main() {}",
    ],
  );

  // Grep: "No matches found" -> 0 matches; Windows drive path & unspaced timestamp preserved
  const noMatches = summarizeToolResult("grep", { content: [{ type: "text", text: "No matches found" }] }, false);
  assert.equal(noMatches.badge, "0 matches");
  assert.deepEqual(noMatches.previewLines, []);

  fgCalls.length = 0;
  const grepResult = renderSleekToolResult(
    "grep",
    {
      content: [
        {
          type: "text",
          text: [
            "kit.json:16:    \"theme\": \"vscode-dark-editorial\"",
            "C:\\repo\\app.ts:12: const ok = true;",
            "time.log:5:12:34 boot",
          ].join("\n"),
        },
      ],
    },
    { expanded: false, isPartial: false },
    theme,
    {
      outputPad: 1,
      isError: false,
      durationMs: 12,
      keyHint: (_k, label) => `ctrl+o ${label}`,
    },
    () => false,
  );
  assert.deepEqual(
    grepResult.render(90).map((l) => l.trimEnd()),
    [
      "   ⎿  3 matches · 12ms",
      "      kit.json:16  \"theme\": \"vscode-dark-editorial\"",
      "      C:\\repo\\app.ts:12  const ok = true;",
      "      time.log:5  12:34 boot",
    ],
  );
  assert.ok(fgCalls.some(([token, text]) => token === "mdLink" && text === "kit.json"));
  assert.ok(fgCalls.some(([token, text]) => token === "mdLink" && text === "C:\\repo\\app.ts"));
  assert.ok(fgCalls.some(([token, text]) => token === "mdCode" && text === "5"));
});

test("uiPolishExtension registerToolRenderer unifies built-in/MCP/plain tools and preserves custom renderers", (t) => {
  setStubAgentDir(makeTempDir(t));
  const harness = createMockPi();
  uiPolishExtension(harness.pi);
  assert.equal(harness.toolRenderers.length, 1);
  const resolver = harness.toolRenderers[0];

  const custom = { renderCall: () => ({ render: () => [] }), renderResult: () => ({ render: () => [] }) };
  assert.equal(resolver("render_widget", () => custom), custom, "custom widget renderer preserved");
  assert.equal(resolver("subagent", () => custom), custom, "custom subagent renderer preserved");

  for (const name of ["exec_command", "write_stdin", "shell_command", "apply_patch"]) {
    const calls = [];
    const existing = {
      renderCall: (_args, theme) => ({
        render: () => [theme.fg("accent", name), theme.fg("dim", "details")],
      }),
      renderResult: custom.renderResult,
    };
    const resolved = resolver(name, () => existing);
    const theme = { fg: (token, text) => { calls.push(token); return text; } };
    assert.deepEqual(resolved.renderCall({}, theme, {}).render(80), [name, "details"]);
    assert.deepEqual(calls, ["toolTitle", "dim"], `${name} uses tool title color only for accent`);
    assert.equal(resolved.renderResult, existing.renderResult, "custom result renderer preserved");
  }

  const mcpBuiltIn = { renderCall: () => ({ render: () => [] }) };
  const mcpResolved = resolver("mcp__docs__search", () => mcpBuiltIn);
  assert.equal(mcpResolved?.renderShell, "self");
  assert.notEqual(mcpResolved, mcpBuiltIn);

  const plainResolved = resolver("remember", () => undefined);
  assert.equal(plainResolved?.renderShell, "self");

  let nextCalledForRead = false;
  const readResolved = resolver("read", () => {
    nextCalledForRead = true;
    return custom;
  });
  assert.equal(readResolved?.renderShell, "self");
  assert.equal(nextCalledForRead, false, "built-in sleek tools bypass next()");
});

test("transformAssistantMarkdown supports extended alerts and active/skipped task markers", () => {
  const input = [
    "> [!SUCCESS] All checks green",
    "> [!DANGER]",
    "- [>] Working on theme",
    "- [-] Skipped legacy path",
    "```md",
    "> [!SUCCESS] untouched",
    "- [>] untouched",
    "```",
  ].join("\n");
  const out = transformAssistantMarkdown(input);
  assert.match(out, /^> \*\*✓ SUCCESS\*\* — All checks green$/m);
  assert.match(out, /^> \*\*✖ DANGER\*\*$/m);
  assert.match(out, /^- ▸ Working on theme$/m);
  assert.match(out, /^- ⊘ Skipped legacy path$/m);
  assert.match(out, /```md\n> \[!SUCCESS\] untouched\n- \[>\] untouched\n```/);
});

test("vscode-dark-editorial theme is valid, keeps header/footer tokens, and is default in kit.json", async () => {
  const { readFileSync } = await import("node:fs");
  const root = join(import.meta.dirname, "..");
  const kit = JSON.parse(readFileSync(join(root, "kit.json"), "utf8"));
  const modern = JSON.parse(readFileSync(join(root, "resources/themes/vscode-dark-modern.json"), "utf8"));
  const editorial = JSON.parse(readFileSync(join(root, "resources/themes/vscode-dark-editorial.json"), "utf8"));

  assert.equal(kit.settings.theme, "vscode-dark-editorial");
  assert.equal(modern.name, "vscode-dark-modern", "original theme remains available for /theme A/B switching");
  assert.equal(editorial.name, "vscode-dark-editorial");
  assert.equal(editorial.appearance, "dark");

  const resolveColor = (themeObj, key) => {
    const val = themeObj.colors[key];
    return typeof val === "string" && themeObj.vars?.[val] ? themeObj.vars[val] : val;
  };

  // Every color key present in vscode-dark-modern is also defined in vscode-dark-editorial
  for (const key of Object.keys(modern.colors)) {
    const resolved = resolveColor(editorial, key);
    assert.match(String(resolved), /^#[0-9A-Fa-f]{6}$/, `color ${key} resolves to a 6-digit hex color`);
  }

  // Every declared var is referenced by at least one color token
  const referencedVars = new Set(Object.values(editorial.colors));
  for (const varName of Object.keys(editorial.vars)) {
    assert.ok(referencedVars.has(varName), `theme var "${varName}" should be referenced`);
  }

  // Header & footer anchor tokens stay aligned with vscode-dark-modern
  for (const key of ["accent", "border", "borderAccent", "borderMuted"]) {
    assert.equal(resolveColor(editorial, key), resolveColor(modern, key), `${key} preserved for header/footer`);
  }

  // Editorial palette aligned with VS Code semantic colors + whisper lavender headings + ice blue code + whisper pink links
  assert.equal(resolveColor(editorial, "mdHeading"), "#C79BEF");
  assert.equal(resolveColor(editorial, "success"), "#40B355");
  assert.equal(resolveColor(editorial, "warning"), "#E2C78E");
  assert.equal(resolveColor(editorial, "error"), "#FA6962");
  assert.equal(resolveColor(editorial, "mdLink"), "#F6A8D3");
  assert.equal(resolveColor(editorial, "mdCode"), "#80C8FF");
  assert.equal(resolveColor(editorial, "mdListBullet"), "#4DD2E3");
  assert.equal(resolveColor(editorial, "mdQuoteBorder"), "#4EC9B0");
  assert.equal(resolveColor(editorial, "mdCodeBlockBorder"), "#657790");
  assert.equal(resolveColor(editorial, "toolPendingBg"), "#202A3A");
  assert.equal(resolveColor(editorial, "toolSuccessBg"), "#1A2A29");
  assert.equal(resolveColor(editorial, "toolErrorBg"), "#321F2A");
  assert.equal(resolveColor(editorial, "toolTitle"), "#80C8FF");
  assert.equal(resolveColor(editorial, "dim"), "#8693A8");
  assert.equal(resolveColor(editorial, "syntaxComment"), "#639A6C");
  assert.equal(resolveColor(editorial, "syntaxKeyword"), "#DF80DA");
  assert.equal(resolveColor(editorial, "syntaxFunction"), "#F9E2AF");
  assert.equal(resolveColor(editorial, "syntaxType"), "#4EC9B0");
  assert.equal(resolveColor(editorial, "selectedBg"), "#2A3647");
  assert.equal(resolveColor(editorial, "searchMatchBg"), "#6E3F7D");
  assert.equal(resolveColor(editorial, "thinkingLow"), "#87FDD6");
  assert.equal(resolveColor(editorial, "thinkingHigh"), "#DF80DA");
  assert.equal(resolveColor(editorial, "bashMode"), "#F9E2AF");
});
