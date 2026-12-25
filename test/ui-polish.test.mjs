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

