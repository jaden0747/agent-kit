import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  createMockContext,
  createMockPi,
  createMockTheme,
  installPiModuleStubs,
  setStubMatchesKey,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { TokenCounter, compact, parseVimMode, renderStatusline, renderVimModeBadge } = await import(
  "../resources/extensions/lib/statusline.ts"
);
const {
  CachepointIdleTracker,
  cachepointWindow,
  effectiveRetention,
  formatIdleElapsed,
  parseCachepointMinTokens,
} = await import("../resources/extensions/lib/cachepoint-idle.ts");
const { dashboard } = await import("../resources/extensions/lib/dashboard.ts");
const {
  createGlowBorderPainter,
  getPromptGlowState,
  installGlow,
  isWorkingGlowMode,
  toolActivity,
} = await import("../resources/extensions/lib/prompt-glow.ts");
const { default: vscodePowerlineExtension } = await import("../resources/extensions/vscode-powerline.ts");

function collectTsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.startsWith("orca-")) {
      results.push(full);
    }
  }
  return results.sort();
}

test("all first-party extension TypeScript files pass Node erasable-syntax check", () => {
  const root = join(import.meta.dirname, "..", "resources", "extensions");
  const tsFiles = collectTsFiles(root);
  assert.ok(tsFiles.length >= 15, `expected at least 15 first-party TS files, found ${tsFiles.length}`);
  for (const file of tsFiles) {
    assert.doesNotThrow(
      () => execFileSync(process.execPath, ["--input-type=module", "--check"], {
        input: stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip" }),
        stdio: "pipe",
      }),
      `node --check failed for ${file}`,
    );
  }
});

test("statusline TokenCounter eases values, tracks pulse lifecycle, and compact formats counts", () => {
  assert.equal(compact(0), "0");
  assert.equal(compact(999), "999");
  assert.equal(compact(1_500), "1.5k");
  assert.equal(compact(12_400), "12k");
  assert.equal(compact(2_500_000), "2.5M");

  const counter = new TokenCounter();
  assert.equal(counter.sync(0, 1000), false);
  assert.equal(counter.value(1000), 0);
  assert.equal(counter.active(1000), false);

  assert.equal(counter.sync(1000, 1000), true);
  assert.equal(counter.active(1200), true);
  assert.ok(counter.value(1400) > 150 && counter.value(1400) < 1000);
  assert.ok(counter.pulse(1500) > 0 && counter.pulse(1500) < 1);

  assert.equal(counter.value(3000), 1000);
  assert.equal(counter.pulse(3500), undefined);
  assert.equal(counter.active(3500), false);
});

test("renderStatusline formats full, narrow, and no-model states without overflowing width", () => {
  const theme = createMockTheme();
  const baseState = {
    path: "/Users/dev/workspace/agent-kit",
    branch: "feature/clean-code",
    dirty: true,
    statuses: ["syncing"],
    elapsed: "12.4s",
    performance: "48 tok/s · 200 out",
    diff: { added: 42, removed: 7 },
    tools: 3,
    agents: 1,
    sparkline: "▁▃▅▇",
    outcome: "Done",
    idle: { text: " Compact in 45s", shortText: " 45s", tone: "amber" },
    model: "claude-sonnet-4",
    provider: "anthropic",
    thinking: "medium",
    tokens: 45_000,
    maximum: 200_000,
    percent: 22.5,
    autoOff: false,
    totals: { input: 30_000, output: 15_000, cost: 0.14, latestCacheHit: 82 },
    quotas: [{ window: "5h", remaining: 0.72, reset: Date.now() + 3_600_000 }],
    firstTokenMs: 420,
  };

  for (const width of [20, 48, 80, 120]) {
    const lines = renderStatusline(width, theme, baseState);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.ok(
        stripVTControlCharacters(line).length <= width,
        `statusline overflowed width ${width}: ${stripVTControlCharacters(line).length}`,
      );
    }
  }

  const wideText = renderStatusline(120, theme, baseState).map((l) => stripVTControlCharacters(l)).join("\n");
  assert.match(wideText, /✓ Done/);
  assert.match(wideText, /anthropic\/claude-sonnet-4/);

  const gptSolText = renderStatusline(120, theme, { ...baseState, model: "gpt-6.2-sol", provider: "devmate" })
    .map((l) => stripVTControlCharacters(l))
    .join("\n");
  assert.match(gptSolText, /devmate\/GPT-6\.2 Sol/);

  const noModelLines = renderStatusline(40, theme, { ...baseState, model: undefined });
  assert.match(stripVTControlCharacters(noModelLines[1]), /No model/);

  assert.deepEqual(renderStatusline(0, theme, baseState), ["", ""]);
});

test("vim mode badge parses valid payloads, styles flat solid pills, and fits all widths", () => {
  const styles = [];
  const baseTheme = createMockTheme();
  const theme = {
    ...baseTheme,
    style: (text, opts) => {
      styles.push({ text, opts });
      return text;
    },
  };

  const expected = [
    ["normal", " NORMAL ", " N "],
    ["insert", " INSERT ", " I "],
    ["visual", " VISUAL ", " V "],
    ["visual-line", " V-LINE ", " VL "],
    ["visual-block", " V-BLOCK ", " VB "],
    ["replace", " REPLACE ", " R "],
    ["search", " SEARCH ", " / "],
  ];

  for (const [mode, fullLabel, shortLabel] of expected) {
    assert.equal(parseVimMode({ mode, previousMode: "insert" }), mode);
    styles.length = 0;
    assert.equal(renderVimModeBadge(theme, mode), fullLabel);
    assert.equal(styles[0].opts.bold, true);
    assert.deepEqual(styles[0].opts.fg, { r: 24, g: 24, b: 24 });
    assert.ok(styles[0].opts.bg);
    assert.equal(renderVimModeBadge(theme, mode, true), shortLabel);
  }

  // All mode badges track the active effort/thinking level theme color.
  const effortColors = {
    off: { r: 108, g: 118, b: 123 },
    minimal: { r: 104, g: 128, b: 141 },
    low: { r: 84, g: 137, b: 164 },
    medium: { r: 97, g: 133, b: 204 },
    high: { r: 151, g: 118, b: 229 },
    xhigh: { r: 222, g: 84, b: 193 },
    max: { r: 254, g: 84, b: 98 },
  };
  const effortTheme = {
    ...theme,
    colors: {
      ...theme.colors,
      thinkingOff: effortColors.off,
      thinkingMinimal: effortColors.minimal,
      thinkingLow: effortColors.low,
      thinkingMedium: effortColors.medium,
      thinkingHigh: effortColors.high,
      thinkingXhigh: effortColors.xhigh,
      thinkingMax: effortColors.max,
    },
  };
  for (const [level, expectedColor] of Object.entries(effortColors)) {
    for (const [mode] of expected) {
      styles.length = 0;
      renderVimModeBadge(effortTheme, mode, false, level);
      assert.deepEqual(styles[0].opts.bg, expectedColor, `${mode} badge should match thinking=${level}`);
    }
  }

  for (const bad of [null, undefined, "normal", {}, { mode: "command" }, { mode: 123 }, { mode: "toString" }]) {
    assert.equal(parseVimMode(bad), undefined);
  }

  const baseState = {
    path: "/Users/dev/workspace/agent-kit",
    branch: "main",
    dirty: true,
    statuses: [],
    elapsed: "4.2s",
    performance: "48 tok/s · 200 out",
    diff: { added: 12, removed: 3 },
    outcome: "Done",
    model: "claude-sonnet-4",
    provider: "anthropic",
    thinking: "medium",
    tokens: 45_000,
    maximum: 200_000,
    percent: 22.5,
    autoOff: false,
    totals: { input: 30_000, output: 15_000, cost: 0.14 },
  };

  for (const [mode, fullLabel, shortLabel] of expected) {
    const wide = stripVTControlCharacters(renderStatusline(120, theme, { ...baseState, vimMode: mode })[0]);
    assert.ok(wide.startsWith(` ${fullLabel}`), `expected top row to start with '${fullLabel}', got '${wide}'`);

    for (const width of [12, 20, 48, 80, 120]) {
      const lines = renderStatusline(width, theme, { ...baseState, vimMode: mode });
      assert.equal(lines.length, 2);
      for (const line of lines) {
        assert.ok(
          stripVTControlCharacters(line).length <= width,
          `statusline with vimMode=${mode} overflowed width ${width}: ${stripVTControlCharacters(line).length}`,
        );
      }
    }

    const narrow = stripVTControlCharacters(renderStatusline(20, theme, { ...baseState, vimMode: mode })[0]);
    assert.ok(narrow.startsWith(` ${shortLabel}`), `expected narrow top row to start with '${shortLabel}', got '${narrow}'`);
  }

  // Omitted when vimMode is undefined.
  const withoutVim = stripVTControlCharacters(renderStatusline(120, theme, baseState)[0]);
  assert.doesNotMatch(withoutVim, /NORMAL|INSERT|VISUAL|REPLACE|SEARCH/);

  // Shown even before a model is selected.
  const noModelTop = stripVTControlCharacters(
    renderStatusline(80, theme, { ...baseState, model: undefined, vimMode: "normal" })[0],
  );
  assert.ok(noModelTop.startsWith("  NORMAL "));

  // renderStatusline forwards state.thinking so the INSERT badge matches the effort color.
  styles.length = 0;
  renderStatusline(80, effortTheme, { ...baseState, thinking: "high", vimMode: "insert" });
  const insertStyle = styles.find((entry) => entry.text === " INSERT ");
  assert.ok(insertStyle, "expected INSERT badge style call");
  assert.deepEqual(insertStyle.opts.bg, effortColors.high);
});

test("cachepoint-idle helpers and tracker model retention, windows, Codex WS, and indicators", () => {
  assert.equal(parseCachepointMinTokens(["node", "pi", "--cachepoint-min-tokens=75000"]), 75_000);
  assert.equal(parseCachepointMinTokens(["node", "pi", "--cachepoint-min-tokens", "60000"]), 60_000);
  assert.equal(parseCachepointMinTokens(["node", "pi", "--cachepoint-min-tokens", "-5"]), 50_000);

  assert.equal(effectiveRetention({ provider: "anthropic" }, { PI_CACHE_RETENTION: "long" }), "long");
  assert.equal(effectiveRetention({ provider: "openai-codex" }, { PI_CACHE_RETENTION: "long" }), "short");
  assert.equal(
    effectiveRetention({ provider: "anthropic", compat: { supportsLongCacheRetention: false } }, { PI_CACHE_RETENTION: "long" }),
    "short",
  );

  assert.deepEqual(cachepointWindow("anthropic", "short"), { ttlMs: 300_000, deadlineMs: 240_000 });
  assert.deepEqual(cachepointWindow("anthropic", "long"), { ttlMs: 3_600_000, deadlineMs: 3_300_000 });
  assert.equal(formatIdleElapsed(45_000), "45s");
  assert.equal(formatIdleElapsed(125_000), "2m 05s");
  assert.equal(formatIdleElapsed(3_720_000), "1h 02m");

  const tracker = new CachepointIdleTracker(50_000, 8192);
  const { ctx } = createMockContext({ model: { provider: "openai-codex", id: "codex-1" } });

  // Codex WS path triggers response tracking on assistant message end
  tracker.onProviderRequest("openai-codex", false, 10_000);
  tracker.onAssistantMessageEnd(ctx, { provider: "openai-codex", stopReason: "stop" }, false);
  assert.equal(tracker.shouldTick(false, false, "openai-codex", 15_000), true);

  // Summarizing status takes precedence
  const summarizing = tracker.indicator({
    installed: true,
    running: false,
    compacting: false,
    provider: "openai-codex",
    cachepointStatus: "Summarizing history",
    now: 20_000,
  });
  assert.equal(summarizing?.tone, "aurora");

  // Below minTokens shows progress
  const belowMin = tracker.indicator({
    installed: true,
    running: false,
    compacting: false,
    provider: "openai-codex",
    tokens: 20_000,
    maximum: 200_000,
    now: 20_000,
  });
  assert.match(belowMin?.text ?? "", /20k\/50k/);

  // Within final minute before deadline shows urgent/amber countdown
  const countdown = tracker.indicator({
    installed: true,
    running: false,
    compacting: false,
    provider: "openai-codex",
    tokens: 80_000,
    maximum: 200_000,
    now: 242_000,
  });
  assert.equal(countdown?.tone, "orange");

  // Compacted result badge persists until next agent start
  tracker.onCompacted(100_000, 30_000);
  const compacted = tracker.indicator({ installed: true, running: false, compacting: false, provider: "openai-codex" });
  assert.match(compacted?.text ?? "", /✓ Compacted 100k → ~30k \(-70%\)/);

  tracker.onAgentStart();
  assert.equal(tracker.indicator({ installed: false, running: false, compacting: false }), undefined);
});

test("dashboard renders sanitized overview rows, scrolls, and closes on Escape", async () => {
  let overlay;
  let closed = false;
  const session = createMockContext({
    model: { provider: "anthropic", id: "claude-sonnet-4" },
    thinkingLevel: "high",
    uiOverrides: {
      async custom(factory) {
        overlay = factory(
          { terminal: { rows: 10 }, requestRender() {} },
          session.theme,
          { matches: () => false },
          () => {
            closed = true;
          },
        );
      },
    },
  });

  await dashboard(session.ctx, {
    model: "claude\x1b[31m-sonnet-4",
    stats: {
      input: 12_000,
      output: 3_400,
      cost: 0.25,
      turns: 4,
      tools: 9,
      compactions: 1,
      reads: 8_000,
      reuse: 66.7,
      savings: 0.12,
      speed: 55.2,
    },
    turnsLeft: 3,
    auto: true,
    firstTokenMs: 310,
    diff: { added: 15, removed: 4 },
    quotas: [{ window: "5h", remaining: 0.8, reset: Date.now() + 1_800_000 }],
  });

  assert.ok(overlay);
  const rendered = overlay.render(50).map((l) => stripVTControlCharacters(l));
  assert.ok(rendered.length <= 10);
  assert.match(rendered[0], /Session overview/);
  assert.ok(rendered.some((l) => l.includes("claude-sonnet-4")));
  for (const line of rendered) {
    assert.ok(line.length <= 50, `dashboard line overflowed width 50: ${line.length}`);
  }

  setStubMatchesKey((data, key) => data === "DOWN" && key === "down");
  overlay.handleInput("DOWN");
  setStubMatchesKey((data, key) => data === "ESC" && key === "escape");
  overlay.handleInput("ESC");
  assert.equal(closed, true);
  setStubMatchesKey(null);
});

test("prompt-glow classifies toolActivity safely, renders gradients, and transitions installGlow modes", () => {
  assert.equal(toolActivity("read", { path: "/tmp/secret/\x1b[31mapp.ts" }), "Reading app.ts");
  assert.equal(toolActivity("bash", { command: "node --test test/kit.test.mjs" }), "Running tests");
  assert.equal(toolActivity("bash", { command: "git status" }), "Checking Git");
  assert.equal(toolActivity("bash", { command: "rg foo" }), "Searching files");
  assert.equal(toolActivity("bash", { command: "cargo build" }), "Building project");
  assert.equal(toolActivity("subagent"), "Delegating");
  assert.equal(toolActivity("custom_tool"), "Running tool");

  assert.equal(isWorkingGlowMode("THINKING"), true);
  assert.equal(isWorkingGlowMode("READY"), false);

  const theme = createMockTheme();
  const painter = createGlowBorderPainter(theme);
  const snapshot = { mode: "THINKING", started: 0, elapsed: 100, active: true };
  assert.equal(stripVTControlCharacters(painter.paintRule(10, 0, 20, snapshot, false)).length, 10);
  assert.equal(stripVTControlCharacters(painter.paintText("hello", snapshot, 0.5, false)), "hello");

  const session = createMockContext({ thinkingLevel: "medium" });
  const setMode = installGlow(session.ctx, 100);
  assert.ok(setMode);
  for (const mode of ["THINKING", "GENERATING", "TOOLS", "COMPACTING", "WAITING", "ERROR", "READY"]) {
    setMode(mode, mode === "TOOLS" ? "Reading kit.mjs" : undefined);
    const lines = session.editorComponent.render(60);
    assert.equal(lines.length, 3);
  }
  assert.equal(getPromptGlowState()?.mode, "READY");
});

test("insert wave batches borders and manages timers across mode and FPS changes", t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  const timers = new Set();
  globalThis.setInterval = (fn, delay) => {
    const timer = { fn, delay, unref() {} };
    timers.add(timer);
    return timer;
  };
  globalThis.clearInterval = timer => timers.delete(timer);
  t.after(() => { globalThis.setInterval = originalSet; globalThis.clearInterval = originalClear; });
  const session = createMockContext({ thinkingLevel: "high" });
  let calls = 0;
  session.ctx.ui.theme.style = text => { calls++; return text; };
  const glow = installGlow(session.ctx, 20);
  assert.ok(glow);
  const editor = session.editorComponent;
  const before = session.tui.renderRequests;
  glow.setInsertMode(true);
  glow.setInsertMode(true);
  assert.equal(session.tui.renderRequests, before + 1);
  assert.equal(timers.size, 1);
  assert.equal([...timers][0].delay, 50);
  const idleClock = getPromptGlowState();
  [...timers][0].fn();
  assert.equal(session.tui.renderRequests, before + 2);
  assert.equal(getPromptGlowState(), idleClock);
  assert.equal(editor.render(160)[0].length, 160);
  if (process.platform === "win32" || process.platform === "linux" || process.env.TMUX)
    assert.ok(calls <= 64, `expected batched borders, got ${calls} styles`);
  assert.equal(getPromptGlowState()?.active, false);
  glow.setFps(10);
  assert.equal(timers.size, 1);
  assert.equal([...timers][0].delay, 100);
  glow("THINKING");
  assert.equal(timers.size, 1);
  assert.equal(getPromptGlowState()?.active, true);
  const workingTimer = [...timers][0];
  glow.setInsertMode(false);
  assert.ok(timers.has(workingTimer));
  glow("WAITING");
  assert.equal(timers.size, 0);
  glow.setInsertMode(true);
  assert.equal(timers.size, 1);
  assert.equal(getPromptGlowState()?.mode, "WAITING");
  assert.equal(getPromptGlowState()?.active, false);
  for (const pulse of ["COMPLETE", "ERROR"]) {
    glow(pulse);
    glow.setInsertMode(pulse === "COMPLETE");
    assert.equal(timers.size, 1);
    now += 450;
    [...timers][0].fn();
    assert.equal(getPromptGlowState()?.mode, pulse);
    assert.equal(getPromptGlowState()?.active, true);
    now += 450;
    [...timers][0].fn();
    assert.equal(getPromptGlowState()?.mode, "READY");
    assert.equal(getPromptGlowState()?.active, false);
    assert.equal(timers.size, pulse === "COMPLETE" ? 1 : 0);
  }
  glow.setInsertMode(true);
  glow.setInsertMode(false);
  assert.equal(timers.size, 0);
  calls = 0;
  editor.render(160);
  assert.equal(calls, 0, "normal mode has no idle wave");
  glow.setInsertMode(true);
  glow.dispose();
  assert.equal(timers.size, 0);
});

test("vscode-powerline runs full lifecycle and registers commands without errors", async () => {
  const harness = createMockPi();
  vscodePowerlineExtension(harness.pi);
  for (const cmd of ["glow-fps", "toggle-quota", "auto-compact", "dashboard"]) {
    assert.ok(harness.commands.has(cmd), `expected command /${cmd}`);
  }

  const session = createMockContext({ model: { provider: "anthropic", id: "claude-sonnet-4" } });
  await harness.emit("session_start", {}, session.ctx);
  await harness.emit("resources_discover", {}, session.ctx);
  assert.ok(session.footerComponent);
  assert.ok(session.editorComponent);

  await harness.emit("agent_start", {}, session.ctx);
  await harness.emit(
    "message_update",
    { assistantMessageEvent: { type: "text_delta", delta: "hello world" } },
    session.ctx,
  );
  await harness.emit("agent_end", { messages: [] }, session.ctx);

  const footerLines = session.footerComponent.render(90);
  assert.equal(footerLines.length, 2);

  await harness.emit("session_shutdown", {}, session.ctx);
  assert.equal(harness.busListenerCount(), 0);
  assert.equal(session.branchListenerCount, 0);
});
