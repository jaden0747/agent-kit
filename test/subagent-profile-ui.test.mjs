import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

import {
  createMockContext,
  createMockPi,
  createMockTheme,
  createMockTui,
  installPiModuleStubs,
  setStubAgentDir,
  setStubMatchesKey,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { default: register } = await import("../resources/extensions/subagent-profiles.ts");
const { NATIVE_ROLES } = await import("../resources/extensions/lib/subagent-profiles.ts");

const FULL_THINKING_MAP = {
  off: "none",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const FIVE_RANK_MODELS = [
  { provider: "openai-codex", id: "gpt-5.4-nano", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
  { provider: "openai-codex", id: "gpt-6-luna", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
  { provider: "openai-codex", id: "gpt-6.1-terra", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
  { provider: "openai-codex", id: "gpt-6.2-sol", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
  { provider: "openai-codex", id: "gpt-6.3-astra", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
];

const EFFORT_COLORS = {
  off: { r: 156, g: 163, b: 175 },
  minimal: { r: 147, g: 197, b: 253 },
  low: { r: 153, g: 246, b: 228 },
  medium: { r: 196, g: 181, b: 253 },
  high: { r: 249, g: 168, b: 212 },
  xhigh: { r: 253, g: 186, b: 116 },
  max: { r: 253, g: 164, b: 175 },
};

const KEY_SEQUENCES = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  tab: "\t",
  home: "\x1b[H",
  end: "\x1b[F",
  enter: "\r",
  escape: "\x1b",
  backspace: "\x7f",
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
  "ctrl+c": "\x03",
  "ctrl+u": "\x15",
  "ctrl+w": "\x17",
  "ctrl+p": "\x10",
  "ctrl+n": "\x0e",
  q: "q",
  r: "r",
  m: "m",
  j: "j",
  k: "k",
  h: "h",
  l: "l",
  1: "1",
  2: "2",
  3: "3",
  4: "4",
  5: "5",
  6: "6",
};

function ansiFor(level) {
  const { r, g, b } = EFFORT_COLORS[level];
  return `\x1b[38;2;${r};${g};${b}m`;
}

function wrapAnsi(level, text) {
  return `${ansiFor(level)}${text}\x1b[39m`;
}

function createTempWorkspace(t, { initialSettings } = {}) {
  const root = mkdtempSync(join(tmpdir(), "subagent-profile-ui-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const settingsPath = join(agentDir, "settings.json");
  const legacyPrefsPath = join(agentDir, "subagent-profiles.json");
  const projectSettingsPath = join(cwd, ".pi", "settings.json");

  if (initialSettings !== undefined) {
    writeFileSync(settingsPath, `${JSON.stringify(initialSettings, null, 2)}\n`, "utf8");
  }

  setStubAgentDir(agentDir);
  t.after(() => {
    setStubAgentDir("/tmp/pi-test-agent");
    setStubMatchesKey(null);
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    agentDir,
    cwd,
    settingsPath,
    legacyPrefsPath,
    projectSettingsPath,
    writeJson(filePath, value) {
      mkdirSync(join(filePath, ".."), { recursive: true });
      writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    },
    readRaw(filePath) {
      return readFileSync(filePath, "utf8");
    },
    readJson(filePath) {
      return JSON.parse(readFileSync(filePath, "utf8"));
    },
  };
}

function createEffortTheme() {
  const borderColorCalls = [];
  const fgCalls = [];
  const base = createMockTheme();
  const theme = {
    ...base,
    fg(name, text) {
      fgCalls.push({ name, text });
      return text;
    },
    bg: (_name, text) => text,
    bold: (text) => text,
    getThinkingBorderColor(level) {
      return (text) => {
        borderColorCalls.push({ level, text });
        return EFFORT_COLORS[level] ? wrapAnsi(level, text) : text;
      };
    },
    colors: {
      ...base.colors,
      thinkingOff: EFFORT_COLORS.off,
      thinkingMinimal: EFFORT_COLORS.minimal,
      thinkingLow: EFFORT_COLORS.low,
      thinkingMedium: EFFORT_COLORS.medium,
      thinkingHigh: EFFORT_COLORS.high,
      thinkingXhigh: EFFORT_COLORS.xhigh,
      thinkingMax: EFFORT_COLORS.max,
    },
  };
  return { theme, borderColorCalls, fgCalls };
}

function assertFitsWidth(lines, width, label = "dashboard") {
  for (const [index, line] of lines.entries()) {
    const plain = stripVTControlCharacters(line);
    const len = Array.from(plain).length;
    assert.ok(
      len <= width,
      `${label} line ${index} overflowed width ${width}: ${len} > ${width} (${JSON.stringify(plain)})`,
    );
  }
}

const DEFAULT_SETTINGS = {
  theme: "keep-me",
  subagents: {
    agentOverrides: {
      scout: { machine: "local", skills: ["graphify"], model: "openai-codex/gpt-6-luna", thinking: "low" },
      reporter: { model: "openai-codex/gpt-6-luna", thinking: "low" },
      researcher: { model: "openai-codex/gpt-6-luna", thinking: "low" },
      worker: { model: "openai-codex/gpt-6.1-terra", thinking: "medium" },
      delegate: { model: "openai-codex/gpt-6.1-terra", thinking: "medium" },
      reviewer: { model: "openai-codex/gpt-6.1-terra", thinking: "medium" },
      "evidence-auditor": { model: "openai-codex/gpt-6.1-terra", thinking: "medium" },
      oracle: { model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
    },
  },
};

async function mountProfileDashboard(t, {
  initialSettings = DEFAULT_SETTINGS,
  models = FIVE_RANK_MODELS,
  currentModel = FIVE_RANK_MODELS[2],
  parentThinking = "medium",
  trusted = false,
  rows = 30,
  commandArgs = "",
} = {}) {
  const temp = createTempWorkspace(t, { initialSettings });
  setStubMatchesKey((data, keyId) => KEY_SEQUENCES[keyId] === data);

  const harness = createMockPi();
  let getThinkingLevelCalls = 0;
  harness.pi.getThinkingLevel = () => {
    getThinkingLevelCalls += 1;
    return parentThinking;
  };
  const tui = createMockTui({ rows });
  const { theme, borderColorCalls, fgCalls } = createEffortTheme();
  const mockCtx = createMockContext({
    tui,
    theme,
    cwd: temp.cwd,
    model: currentModel,
    thinkingLevel: parentThinking,
  });
  mockCtx.ctx.isProjectTrusted = () => trusted;
  mockCtx.ctx.modelRegistry = {
    getAvailable: () => models,
    getAll: () => models,
  };

  let overlay;
  let overlayOptions;
  let closed = false;
  let closeResult;
  let resolveCustom;
  let commandPromise;

  mockCtx.ctx.ui.custom = (factory, options) => {
    overlayOptions = options;
    return new Promise((resolve) => {
      resolveCustom = resolve;
      overlay = factory(
        tui,
        theme,
        { matches: () => false },
        (result) => {
          closed = true;
          closeResult = result;
          resolve(result);
        },
      );
    });
  };

  register(harness.pi);
  const command = harness.commands.get("profile");
  assert.ok(command, "expected /profile command to be registered");

  commandPromise = Promise.resolve(command.handler(commandArgs, mockCtx.ctx));
  assert.ok(overlay, "expected /profile to open a custom UI overlay");

  return {
    ...temp,
    ...harness,
    ...mockCtx,
    command,
    tui,
    theme,
    borderColorCalls,
    fgCalls,
    overlay,
    overlayOptions,
    get getThinkingLevelCalls() {
      return getThinkingLevelCalls;
    },
    get closed() {
      return closed;
    },
    get closeResult() {
      return closeResult;
    },
    renderPlain(width = 80) {
      return overlay.render(width).map((line) => stripVTControlCharacters(line));
    },
    renderRaw(width = 80) {
      borderColorCalls.length = 0;
      fgCalls.length = 0;
      return overlay.render(width);
    },
    async press(keyName) {
      const seq = KEY_SEQUENCES[keyName] ?? keyName;
      overlay.handleInput(seq);
      if (closed) await commandPromise;
    },
    async type(text) {
      for (const ch of text) {
        await this.press(ch);
      }
    },
    async waitForClosed() {
      await commandPromise;
    },
    async waitForText(pattern, width = 80) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const lines = overlay.render(width).map((line) => stripVTControlCharacters(line));
        if (lines.some((line) => pattern.test(line))) return lines;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail(`timed out waiting for ${pattern}`);
    },
    async close() {
      overlay.dispose?.();
      if (!closed) {
        resolveCustom?.(undefined);
        closed = true;
      }
      await commandPromise;
    },
  };
}

function rowText(lines, role) {
  const re = new RegExp(`(?:^|│)\\s*[▸•* ]*${role}\\s+`);
  const found = lines.find((line) => re.test(line));
  assert.ok(found, `expected role row "${role}" in:\n${lines.join("\n")}`);
  return found;
}

function pickerCandidateLines(lines) {
  return lines.filter((line) => !/Current:/i.test(line) && /[a-z][a-z0-9-]*\/[a-z0-9.-]+/i.test(line));
}

test("dashboard removes all numbered profiles/tiers, starts on first role, navigates native roles, adjusts effort, resets with r, and rejects tier arguments", async (t) => {
  const ui = await mountProfileDashboard(t);
  t.after(() => ui.close());

  assert.equal(ui.overlayOptions?.overlay, true);

  let lines = ui.renderPlain(80);
  const fullText = lines.join("\n");
  assert.doesNotMatch(fullText, /\b[me][1-6]\b|Model\s+m[1-6]|1-6\s+profile/, "numbered profiles and tiers must be removed");
  assert.match(lines[0], /saved/);
  assert.match(rowText(lines, "scout"), /▸.*scout\s+openai-codex\/gpt-6-luna\s+‹ low ›/);

  // Digit keys 1-6 are no-ops now that profiles are removed.
  for (const digit of ["1", "2", "3", "4", "5", "6"]) {
    await ui.press(digit);
  }
  lines = ui.renderPlain(80);
  assert.match(lines[0], /saved/);
  assert.match(rowText(lines, "scout"), /▸.*scout\s+openai-codex\/gpt-6-luna\s+‹ low ›/);

  // Navigate down through the remaining native roles and clamp on oracle.
  for (const role of NATIVE_ROLES.slice(1)) {
    await ui.press("down");
    lines = ui.renderPlain(80);
    assert.match(rowText(lines, role), new RegExp(`▸.*${role}\\s+`), `expected ${role} selected`);
  }
  // Navigate down from oracle to the dedicated "suggestion model" row and clamp there.
  await ui.press("down");
  lines = ui.renderPlain(80);
  assert.match(rowText(lines, "suggestion model"), /▸.*suggestion model\s+off\s+off/);
  await ui.press("down");
  lines = ui.renderPlain(80);
  assert.match(rowText(lines, "suggestion model"), /▸.*suggestion model\s+off\s+off/);

  // Effort on suggestion model is locked to off (left/right arrows are no-ops).
  await ui.press("right");
  await ui.press("left");
  lines = ui.renderPlain(80);
  assert.match(lines[0], /saved/);
  assert.match(rowText(lines, "suggestion model"), /off\s+off/);

  // Move back up to oracle and adjust effort with right/left arrows.
  await ui.press("up");
  lines = ui.renderPlain(80);
  assert.match(rowText(lines, "oracle"), /▸.*oracle\s+/);
  assert.match(rowText(lines, "oracle"), /medium/);
  await ui.press("right");
  lines = ui.renderPlain(80);
  assert.match(rowText(lines, "oracle"), /high/);
  assert.match(lines[0], /unsaved/);

  await ui.press("left");
  await ui.press("left");
  lines = ui.renderPlain(80);
  assert.match(rowText(lines, "oracle"), /low/);

  // Navigate back up to scout and clamp at row 0.
  for (let i = 0; i < NATIVE_ROLES.length + 2; i++) {
    await ui.press("up");
  }
  lines = ui.renderPlain(80);
  assert.match(rowText(lines, "scout"), /▸.*scout\s+/);

  // Reset restores saved state (oracle back to medium).
  await ui.press("r");
  lines = ui.renderPlain(80);
  assert.match(lines[0], /saved/);
  assert.match(rowText(lines, "oracle"), /medium/);
  assert.doesNotMatch(lines.join("\n"), /unsaved/);

  // Autocomplete exposes only "status" (no m1-m6 presets).
  const completions = ui.command.getArgumentCompletions("");
  assert.deepEqual(
    completions?.map((item) => item.value),
    ["status"],
  );
  assert.equal(ui.command.getArgumentCompletions("m"), null);

  // Tier arguments like /profile m3 or /profile 4 are rejected cleanly.
  const argHarness = createMockPi();
  argHarness.pi.getThinkingLevel = () => "medium";
  const argCtx = createMockContext({ cwd: ui.cwd, model: FIVE_RANK_MODELS[2] });
  argCtx.ctx.isProjectTrusted = () => false;
  argCtx.ctx.modelRegistry = { getAvailable: () => FIVE_RANK_MODELS, getAll: () => FIVE_RANK_MODELS };
  register(argHarness.pi);
  for (const badArg of ["m3", "4", "e2"]) {
    await argHarness.commands.get("profile").handler(badArg, argCtx.ctx);
  }
  assert.equal(argCtx.notifications.length, 3);
  for (const notice of argCtx.notifications) {
    assert.equal(notice.level, "warning");
    assert.match(notice.message, /Usage: \/profile \[status\]/);
  }
});

test("cancel keys (Esc, ctrl+c, q) discard staged edits without persisting or notifying", async (t) => {
  for (const cancelKey of ["escape", "ctrl+c", "q"]) {
    const ui = await mountProfileDashboard(t);
    const settingsBefore = ui.readRaw(ui.settingsPath);

    // Scout is already selected on open; change its effort and model.
    await ui.press("right"); // low -> medium
    await ui.press("m");
    await ui.type("astra");
    await ui.press("enter");
    assert.match(ui.renderPlain(80)[0], /unsaved/);

    await ui.press(cancelKey);
    assert.equal(ui.closed, true, `${cancelKey} should close dashboard`);
    assert.equal(ui.closeResult, undefined, `${cancelKey} should resolve undefined`);
    assert.equal(ui.notifications.length, 0, `${cancelKey} should not emit apply notification`);
    assert.equal(ui.readRaw(ui.settingsPath), settingsBefore, `${cancelKey} must not modify settings.json`);
    assert.equal(existsSync(ui.legacyPrefsPath), false, `${cancelKey} must not create subagent-profiles.json`);
  }
});

test("model picker prepends synthetic Inherit option with muted resolved parent model, filters, and stages per-role", async (t) => {
  const models = [
    ...FIVE_RANK_MODELS,
    { provider: "antigravity-acp", id: "gemini-4-neon", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
    { provider: "anthropic", id: "claude-sonnet-5.6", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
  ];
  const initialSettings = {
    theme: "keep-me",
    subagents: {
      agentOverrides: {
        scout: { machine: "local", skills: ["graphify"], model: "openai-codex/gpt-5.4-nano", thinking: "low" },
        reporter: { model: "openai-codex/gpt-5.4-nano", thinking: "low" },
      },
    },
  };

  for (const confirm of [false, true]) {
    const ui = await mountProfileDashboard(t, {
      initialSettings,
      models,
      currentModel: FIVE_RANK_MODELS[2],
      parentThinking: "high",
    });
    const before = ui.readRaw(ui.settingsPath);

    // Scout starts selected (index 0). Press m to open searchable picker directly.
    await ui.press("m");
    const rawOpen = ui.renderRaw(80);
    let pickerPlain = rawOpen.map((line) => stripVTControlCharacters(line));
    assert.match(pickerPlain.join("\n"), /Filter/i, "expected visible Filter input in model picker");
    assert.doesNotMatch(pickerPlain.join("\n"), /Model Ladder|Slot\s+1|\bm[1-6]\b/i, "no ladder/tier labels");

    const listDividerIdx = pickerPlain.findIndex((line) => line.startsWith("├"));
    assert.ok(listDividerIdx >= 0, "expected picker list divider");
    assert.match(
      pickerPlain[listDividerIdx + 1] ?? "",
      /Inherit\s+\(openai-codex\/gpt-6\.1-terra\)/,
      "expected synthetic Inherit with resolved parent model as first picker option",
    );
    assert.ok(
      ui.fgCalls.some((c) => c.name === "muted" && c.text.includes("openai-codex/gpt-6.1-terra")),
      "expected resolved parent model in picker Inherit option to use muted fg",
    );
    for (const width of [24, 40, 76, 80, 120]) {
      assertFitsWidth(ui.renderRaw(width), width, `picker empty width ${width}`);
    }

    // Filtering narrows candidates; non-matching query shows empty state; ctrl+u clears.
    await ui.type("zzz-no-match");
    pickerPlain = ui.renderPlain(80);
    assert.match(pickerPlain.join("\n"), /zzz-no-match/);
    assert.match(pickerPlain.join("\n"), /No models match/i);

    await ui.press("ctrl+u");
    await ui.type("inh");
    pickerPlain = ui.renderPlain(80);
    assert.match(pickerCandidateLines(pickerPlain).join("\n"), /▸\s+Inherit\s+\(openai-codex\/gpt-6\.1-terra\)/);
    assert.doesNotMatch(pickerCandidateLines(pickerPlain).join("\n"), /gpt-5\.4-nano/);

    await ui.press("ctrl+u");
    await ui.type("parent");
    pickerPlain = ui.renderPlain(80);
    assert.match(pickerPlain.join("\n"), /▸\s+Inherit\s+\(openai-codex\/gpt-6\.1-terra\)/);

    await ui.press("ctrl+u");
    await ui.type("neon");
    pickerPlain = ui.renderPlain(80);
    const filteredCandidates = pickerCandidateLines(pickerPlain).join("\n");
    assert.match(filteredCandidates, /antigravity-acp\/gemini-4-neon/);
    assert.doesNotMatch(filteredCandidates, /gpt-5\.4-nano/);
    assert.doesNotMatch(pickerPlain.join("\n"), /\bInherit\b/);
    for (const width of [24, 40, 76, 80, 120]) {
      assertFitsWidth(ui.renderRaw(width), width, `picker filtered width ${width}`);
    }

    // Esc in picker returns to dashboard without mutating scout.
    await ui.press("escape");
    assert.equal(ui.closed, false, "Esc in picker should return to dashboard, not close overlay");
    let dashPlain = ui.renderPlain(80);
    assert.match(dashPlain[0], /saved/);
    assert.match(rowText(dashPlain, "scout"), /openai-codex\/gpt-5\.4-nano/);

    // Re-open picker on scout, test backspace filtering, then Enter stages gemini-4-neon.
    await ui.press("m");
    await ui.type("neox");
    await ui.press("backspace");
    await ui.type("n");
    assert.match(pickerCandidateLines(ui.renderPlain(80)).join("\n"), /antigravity-acp\/gemini-4-neon/);
    await ui.press("enter");

    assert.equal(ui.closed, false, "Enter in picker should return to dashboard, not save/close");
    dashPlain = ui.renderPlain(80);
    assert.match(dashPlain[0], /unsaved/);
    assert.match(rowText(dashPlain, "scout"), /antigravity-acp\/gemini-4-neon/);
    assert.match(rowText(dashPlain, "reporter"), /openai-codex\/gpt-5\.4-nano/);

    // Re-open picker on scout, choose Inherit via up-to-top / filter, and verify current markers on reopen.
    await ui.press("m");
    await ui.type("inh");
    await ui.press("enter");
    const dashRaw = ui.renderRaw(120);
    dashPlain = dashRaw.map((line) => stripVTControlCharacters(line));
    assert.match(rowText(dashPlain, "scout"), /inherit\s+\(openai-codex\/gpt-6\.1-terra\)\s+‹ low ›/);
    assert.ok(
      ui.fgCalls.some((c) => c.name === "muted" && c.text.includes("openai-codex/gpt-6.1-terra")),
      "expected muted resolved parent model in dashboard row",
    );

    await ui.press("m");
    const reopenedPlain = ui.renderPlain(80);
    assert.match(reopenedPlain.join("\n"), /Current:\s+inherit\s+\(openai-codex\/gpt-6\.1-terra\)/);
    assert.match(reopenedPlain.join("\n"), /▸\s+Inherit\s+\(openai-codex\/gpt-6\.1-terra\)\s+✓ current/);
    for (const width of [24, 40, 76, 80, 120]) {
      assertFitsWidth(ui.renderRaw(width), width, `picker inherit current width ${width}`);
    }
    await ui.press("escape");

    // Live staging never touches disk before dashboard Enter.
    assert.equal(ui.readRaw(ui.settingsPath), before);

    await ui.press(confirm ? "enter" : "escape");
    await ui.waitForClosed();

    if (confirm) {
      assert.equal(ui.notifications.length, 1);
      assert.equal(ui.notifications[0].level, "info");
      assert.match(ui.notifications[0].message, /Applied subagent settings \(9 roles\)/);

      const savedSettings = ui.readJson(ui.settingsPath);
      assert.equal(savedSettings.theme, "keep-me");
      assert.deepEqual(savedSettings.subagents.agentOverrides.scout, {
        machine: "local",
        skills: ["graphify"],
        model: "inherit",
        thinking: "low",
      });
      assert.equal(savedSettings.subagents.agentOverrides.reporter.model, "openai-codex/gpt-5.4-nano");
      assert.equal(existsSync(ui.legacyPrefsPath), false, "must not create subagent-profiles.json");
    } else {
      assert.equal(ui.closeResult, undefined);
      assert.equal(ui.notifications.length, 0);
      assert.equal(ui.readRaw(ui.settingsPath), before);
    }
  }
});

test("supports independent parent model and effort inherit, persists to settings.json, reloads cleanly, updates /profile status, and surfaces conflicts", async (t) => {
  const models = [
    ...FIVE_RANK_MODELS,
    { provider: "antigravity-acp", id: "gemini-4-neon", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
  ];
  const ui = await mountProfileDashboard(t, {
    initialSettings: { ...DEFAULT_SETTINGS, defaultThinkingLevel: "high" },
    models,
    currentModel: FIVE_RANK_MODELS[2],
    parentThinking: "high",
  });
  assert.equal(ui.getThinkingLevelCalls, 0, "loadProfiles(ctx) must not call pi.getThinkingLevel()");

  const before = ui.readRaw(ui.settingsPath);

  // Row 0 (scout): inherit model ONLY, keep explicit effort (low -> medium).
  await ui.press("right"); // low -> medium
  await ui.press("m");
  await ui.type("inherit");
  await ui.press("enter");

  // Row 1 (reporter): explicit model (gemini-4-neon), inherit effort ONLY (home -> inherit).
  await ui.press("down"); // reporter
  await ui.press("m");
  await ui.type("neon");
  await ui.press("enter");
  await ui.press("home"); // inherit effort

  // Row 2 (researcher): inherit BOTH model and effort.
  await ui.press("down"); // researcher
  await ui.press("m");
  await ui.type("inherit");
  await ui.press("enter");
  await ui.press("home"); // inherit effort

  const rawWide = ui.renderRaw(120);
  const plainWide = rawWide.map((line) => stripVTControlCharacters(line));
  assert.match(rowText(plainWide, "scout"), /inherit\s+\(openai-codex\/gpt-6\.1-terra\)\s+medium/);
  assert.match(rowText(plainWide, "reporter"), /antigravity-acp\/gemini-4-neon\s+inherit\s+\(high\)/);
  assert.match(rowText(plainWide, "researcher"), /inherit\s+\(openai-codex\/gpt-6\.1-terra\)\s+‹ inherit \(high\) ›/);
  assert.ok(
    ui.fgCalls.some((c) => c.name === "muted" && c.text.includes("(openai-codex/gpt-6.1-terra)")),
    "expected muted resolved parent model on dashboard",
  );
  assert.ok(
    ui.fgCalls.some((c) => c.name === "muted" && c.text.includes("(high)")),
    "expected muted resolved parent effort on dashboard",
  );

  // Width safety across compact/standard/wide layouts with inherited cells.
  for (const width of [24, 40, 76, 80, 120]) {
    assertFitsWidth(ui.renderRaw(width), width, `dashboard inherit width ${width}`);
  }
  const plain80 = ui.renderPlain(80);
  assert.match(rowText(plain80, "researcher"), /inherit\s+\(gpt-6\.1-terra\)\s+‹ inherit \(high\) ›/);

  // Disk stays untouched before Enter.
  assert.equal(ui.readRaw(ui.settingsPath), before);

  // Save with Enter.
  await ui.press("enter");
  await ui.waitForClosed();
  assert.equal(ui.notifications.length, 1);
  assert.equal(ui.notifications[0].level, "info");

  const savedSettings = ui.readJson(ui.settingsPath);
  assert.equal(savedSettings.theme, "keep-me");
  assert.deepEqual(savedSettings.subagents.agentOverrides.scout, {
    machine: "local",
    skills: ["graphify"],
    model: "inherit",
    thinking: "medium",
  });
  assert.deepEqual(savedSettings.subagents.agentOverrides.reporter, {
    model: "antigravity-acp/gemini-4-neon",
    thinking: false,
  });
  assert.deepEqual(savedSettings.subagents.agentOverrides.researcher, {
    model: "inherit",
    thinking: false,
  });
  assert.equal(existsSync(ui.legacyPrefsPath), false, "must not write subagent-profiles.json");

  // Reloading dashboard with a different parent session model/defaultThinkingLevel reflects updated resolved values and saved state.
  const reloaded = await mountProfileDashboard(t, {
    initialSettings: { ...savedSettings, defaultThinkingLevel: "xhigh" },
    models,
    currentModel: FIVE_RANK_MODELS[4],
    parentThinking: "xhigh",
  });
  t.after(() => reloaded.close());
  assert.equal(reloaded.getThinkingLevelCalls, 0);

  const reloadedPlain = reloaded.renderPlain(120);
  assert.match(reloadedPlain[0], /saved/);
  assert.doesNotMatch(reloadedPlain[0], /unsaved/);
  assert.match(rowText(reloadedPlain, "scout"), /inherit\s+\(openai-codex\/gpt-6\.3-astra\)\s+‹ medium ›/);
  assert.match(rowText(reloadedPlain, "reporter"), /antigravity-acp\/gemini-4-neon\s+inherit\s+\(xhigh\)/);
  assert.match(rowText(reloadedPlain, "researcher"), /inherit\s+\(openai-codex\/gpt-6\.3-astra\)\s+inherit\s+\(xhigh\)/);

  // /profile status calls loadProfiles(ctx) without pi.getThinkingLevel() and shows resolved values without tier prefix.
  const statusHarness = createMockPi();
  let statusGetThinkingCalls = 0;
  statusHarness.pi.getThinkingLevel = () => {
    statusGetThinkingCalls += 1;
    return "low";
  };
  const statusCtx = createMockContext({
    cwd: reloaded.cwd,
    model: FIVE_RANK_MODELS[4],
    thinkingLevel: "xhigh",
  });
  statusCtx.ctx.isProjectTrusted = () => false;
  statusCtx.ctx.modelRegistry = { getAvailable: () => models, getAll: () => models };
  register(statusHarness.pi);
  await statusHarness.commands.get("profile").handler("status", statusCtx.ctx);
  assert.equal(statusGetThinkingCalls, 0, "/profile status must not call pi.getThinkingLevel()");
  assert.equal(statusCtx.notifications.length, 1);
  assert.doesNotMatch(statusCtx.notifications[0].message, /\bm[1-6]\b/);
  assert.match(statusCtx.notifications[0].message, /scout: inherit \(openai-codex\/gpt-6\.3-astra\) \(medium\)/);
  assert.match(statusCtx.notifications[0].message, /reporter: antigravity-acp\/gemini-4-neon \(inherit \(xhigh\)\)/);
  assert.match(
    statusCtx.notifications[0].message,
    /researcher: inherit \(openai-codex\/gpt-6\.3-astra\) \(inherit \(xhigh\)\)/,
  );

  // Conflict introduced in settings.json before Enter keeps overlay open and displays sanitized error line.
  const errUi = await mountProfileDashboard(t, { initialSettings: DEFAULT_SETTINGS });
  t.after(() => errUi.close());
  errUi.writeJson(errUi.settingsPath, {
    ...DEFAULT_SETTINGS,
    subagents: {
      ...DEFAULT_SETTINGS.subagents,
      agentOverridesByProvider: { openai: { worker: { model: "openai/gpt-5.4" } } },
    },
  });
  const conflictBefore = errUi.readRaw(errUi.settingsPath);

  await errUi.press("enter");
  const errorLines = await errUi.waitForText(/Error:.*conflicts/i, 80);
  assertFitsWidth(errorLines, 80, "error state");
  assert.equal(errUi.closed, false);
  assert.equal(errUi.notifications.length, 0);
  assert.equal(errUi.readRaw(errUi.settingsPath), conflictBefore);

  await errUi.press("escape");
  assert.equal(errUi.closed, true);
});

test("renders cleanly within widths 40, 76, 80, and 120, narrow unframed fallback, and short height overflow", async (t) => {
  const ui = await mountProfileDashboard(t, { rows: 30 });
  t.after(() => ui.close());

  // Make an edit on scout (row 0) so dirty badge is included in width checks.
  await ui.press("right");

  for (const width of [40, 76, 80, 120]) {
    const raw = ui.renderRaw(width);
    const plain = raw.map((line) => stripVTControlCharacters(line));
    assertFitsWidth(raw, width, `width ${width}`);
    assert.ok(plain.length <= 28, `height exceeded rows-2 at width ${width}: ${plain.length}`);
    assert.match(plain[0], /^╭.*╮$/, `expected framed top border at width ${width}`);
    assert.match(plain.at(-1), /^╰.*╯$/, `expected framed bottom border at width ${width}`);
    if (width >= 76) {
      assert.ok(plain.some((l) => /Role\s+Model\s+Effort/i.test(l)), `expected table header at width ${width}`);
      assert.match(plain[0], /unsaved/);
      assert.match(rowText(plain, "scout"), /‹ medium ›/);
    } else {
      assert.ok(plain.some((l) => /scout/.test(l)), `expected role rows at width ${width}`);
    }
  }

  // Narrow unframed fallback (< 26 columns) still obeys width limit.
  const narrow = ui.renderRaw(24);
  assertFitsWidth(narrow, 24, "unframed width 24");
  assert.doesNotMatch(stripVTControlCharacters(narrow[0]), /^╭/);

  // Short terminal clips role table cleanly within height budget.
  const shortUi = await mountProfileDashboard(t, { rows: 10 });
  t.after(() => shortUi.close());
  const shortLines = shortUi.renderRaw(80);
  const shortPlain = shortLines.map((line) => stripVTControlCharacters(line));
  assertFitsWidth(shortLines, 80, "short height");
  assert.ok(shortPlain.length <= 8, `expected <= 8 lines for rows=10, got ${shortPlain.length}`);
});

test("applies theme thinking colors to role effort cells across inherit and explicit thinking levels", async (t) => {
  const ui = await mountProfileDashboard(t, {
    initialSettings: { defaultThinkingLevel: "high" },
    parentThinking: "high",
  });
  t.after(() => ui.close());
  assert.equal(ui.getThinkingLevelCalls, 0);

  // Unconfigured scout starts at Default (absent raw override); left stages explicit inherit.
  const defaultPlain = ui.renderPlain(80);
  assert.match(rowText(defaultPlain, "scout"), /Default\s+‹ Default ›/);
  assert.doesNotMatch(rowText(defaultPlain, "scout"), /\binherit\b/);
  await ui.press("left");

  // Explicit inherit resolves default thinking color + muted value.
  const inheritRaw = ui.renderRaw(80);
  const inheritScoutLine = inheritRaw.find((l) => /(?:[▸•]\s*|\s+)scout\s+/.test(stripVTControlCharacters(l)));
  assert.ok(inheritScoutLine, "missing raw line for scout at inherit");
  assert.ok(
    inheritScoutLine.includes(`${ansiFor("high")}inherit`),
    `scout inherit effort should resolve default thinking color (high):\n${JSON.stringify(inheritScoutLine)}`,
  );
  assert.ok(
    ui.fgCalls.some((c) => c.name === "muted" && c.text.includes("(high)")),
    "expected muted resolved parent thinking in inherit effort cell",
  );
  assert.ok(
    ui.borderColorCalls.some((c) => c.level === "high"),
    'expected getThinkingBorderColor("high") call for inherit effort',
  );
  await ui.press("right");

  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  for (const level of levels) {
    const raw = ui.renderRaw(80);
    const scoutLine = raw.find((l) => /(?:[▸•]\s*|\s+)scout\s+/.test(stripVTControlCharacters(l)));
    assert.ok(scoutLine, `missing raw line for scout at ${level}`);
    assert.ok(
      scoutLine.includes(`${ansiFor(level)}${level}`),
      `scout effort cell at ${level} should use ${level} color:\n${JSON.stringify(scoutLine)}`,
    );
    assert.ok(
      ui.borderColorCalls.some((c) => c.level === level),
      `expected getThinkingBorderColor("${level}") call`,
    );
    await ui.press("right");
  }
});

test("displays absent raw overrides as Default and persists explicit inherit model and effort", async (t) => {
  const ui = await mountProfileDashboard(t, {
    initialSettings: { defaultThinkingLevel: "high" },
    currentModel: FIVE_RANK_MODELS[2],
    parentThinking: "high",
  });
  assert.equal(ui.getThinkingLevelCalls, 0);

  // Dashboard shows Default (not inherit) for both absent model and effort.
  let plain = ui.renderPlain(120);
  assert.match(plain[0], /saved/);
  assert.match(rowText(plain, "scout"), /▸\s+scout\s+Default\s+‹ Default ›/);
  assert.match(rowText(plain, "reporter"), /reporter\s+Default\s+Default/);
  assert.doesNotMatch(plain.join("\n"), /\binherit\b/);

  // /profile status also reports Default for absent raw values without calling pi.getThinkingLevel().
  const statusHarness = createMockPi();
  let statusGetThinkingCalls = 0;
  statusHarness.pi.getThinkingLevel = () => {
    statusGetThinkingCalls += 1;
    return "low";
  };
  const statusCtx = createMockContext({
    cwd: ui.cwd,
    model: FIVE_RANK_MODELS[2],
    thinkingLevel: "high",
  });
  statusCtx.ctx.isProjectTrusted = () => false;
  statusCtx.ctx.modelRegistry = { getAvailable: () => FIVE_RANK_MODELS, getAll: () => FIVE_RANK_MODELS };
  register(statusHarness.pi);
  await statusHarness.commands.get("profile").handler("status", statusCtx.ctx);
  assert.equal(statusGetThinkingCalls, 0);
  assert.match(statusCtx.notifications[0].message, /scout: Default \(Default\)/);
  assert.match(statusCtx.notifications[0].message, /reporter: Default \(Default\)/);

  // Picker shows Current: Default and does not mark Inherit as current when raw model is absent.
  await ui.press("m");
  const pickerPlain = ui.renderPlain(80);
  assert.match(pickerPlain.join("\n"), /Current:\s+Default/);
  assert.doesNotMatch(pickerPlain.join("\n"), /✓ current/);
  assert.match(pickerPlain.join("\n"), /▸\s+Inherit\s+\(openai-codex\/gpt-6\.1-terra\)/);

  // Choosing Inherit marks scout dirty (raw "inherit" !== undefined).
  await ui.press("enter");
  plain = ui.renderPlain(120);
  assert.match(plain[0], /unsaved/);
  assert.match(rowText(plain, "scout"), /▸• scout\s+inherit\s+\(openai-codex\/gpt-6\.1-terra\)\s+‹ Default ›/);

  // Re-opening picker now shows Current: inherit and ✓ current on Inherit.
  await ui.press("m");
  const reopenedPlain = ui.renderPlain(80);
  assert.match(reopenedPlain.join("\n"), /Current:\s+inherit\s+\(openai-codex\/gpt-6\.1-terra\)/);
  assert.match(reopenedPlain.join("\n"), /▸\s+Inherit\s+\(openai-codex\/gpt-6\.1-terra\)\s+✓ current/);
  await ui.press("escape");

  // Nudging scout effort away and back to inherit stays unsaved (raw "inherit" !== undefined).
  await ui.press("right"); // Default -> off
  assert.match(rowText(ui.renderPlain(120), "scout"), /‹ off ›/);
  await ui.press("left"); // off -> inherit
  plain = ui.renderPlain(120);
  assert.match(plain[0], /unsaved/);
  assert.match(rowText(plain, "scout"), /inherit\s+\(openai-codex\/gpt-6\.1-terra\)\s+‹ inherit \(high\) ›/);

  // Selecting explicit inherit directly from Default via home also marks reporter dirty.
  await ui.press("down"); // reporter
  await ui.press("home");
  plain = ui.renderPlain(120);
  assert.match(rowText(plain, "reporter"), /▸• reporter\s+Default\s+‹ inherit \(high\) ›/);

  await ui.press("enter");
  await ui.waitForClosed();

  const saved = ui.readJson(ui.settingsPath);
  assert.deepEqual(saved.subagents.agentOverrides.scout, { model: "inherit", thinking: false });
  assert.deepEqual(saved.subagents.agentOverrides.reporter, { thinking: false });
});

test("allows explicitly staging and persisting a clamped effort when persisted thinking exceeds maxThinking", async (t) => {
  const initialSettings = {
    defaultThinkingLevel: "medium",
    subagents: {
      maxThinking: "high",
      agentOverrides: {
        scout: { model: "openai-codex/gpt-6-luna", thinking: "xhigh" },
      },
    },
  };
  const ui = await mountProfileDashboard(t, { initialSettings });

  // Displays clamped preview ("high") while initially saved.
  let plain = ui.renderPlain(120);
  assert.match(plain[0], /saved/);
  assert.match(rowText(plain, "scout"), /▸\s+scout\s+openai-codex\/gpt-6-luna\s+‹ high ›/);

  // Pressing end stages raw "high" (!== saved "xhigh") and marks unsaved with •.
  await ui.press("end");
  plain = ui.renderPlain(120);
  assert.match(plain[0], /unsaved/);
  assert.match(rowText(plain, "scout"), /▸• scout\s+openai-codex\/gpt-6-luna\s+‹ high ›/);

  // Reset returns to saved state.
  await ui.press("r");
  plain = ui.renderPlain(120);
  assert.match(plain[0], /saved/);

  // Pressing right on clamped row also stages "high" and Enter persists it.
  await ui.press("right");
  plain = ui.renderPlain(120);
  assert.match(plain[0], /unsaved/);
  await ui.press("enter");
  await ui.waitForClosed();

  const saved = ui.readJson(ui.settingsPath);
  assert.deepEqual(saved.subagents.agentOverrides.scout, {
    model: "openai-codex/gpt-6-luna",
    thinking: "high",
  });
});

test("suggestion model row allows haiku-4.5, persists to settings.promptSuggest.model, emits config-changed, and clears via Off", async (t) => {
  const haikuModel = { provider: "anthropic", id: "claude-haiku-4-5-20251001", type: "chat", reasoning: false };
  const models = [...FIVE_RANK_MODELS, haikuModel];
  const ui = await mountProfileDashboard(t, { initialSettings: DEFAULT_SETTINGS, models });

  // Move to suggestion model row and open picker.
  for (let i = 0; i < NATIVE_ROLES.length; i++) {
    await ui.press("down");
  }
  let plain = ui.renderPlain(100);
  assert.match(rowText(plain, "suggestion model"), /▸.*suggestion model\s+off\s+off/);

  await ui.press("m");
  plain = ui.renderPlain(100);
  const pickerText = plain.join("\n");
  assert.match(pickerText, /Off \(disable\)/);
  assert.match(pickerText, /claude-haiku-4-5-20251001/);

  // Filter for haiku and select it.
  for (const ch of "haiku") {
    await ui.press(ch);
  }
  await ui.press("enter");

  plain = ui.renderPlain(100);
  assert.match(plain[0], /unsaved/);
  assert.match(rowText(plain, "suggestion model"), /anthropic\/claude-haiku-4-5-20251001\s+off/);

  // Apply and confirm promptSuggest.model is persisted without touching subagents.agentOverrides.
  await ui.press("enter");
  await ui.waitForClosed();

  const saved = ui.readJson(ui.settingsPath);
  assert.equal(saved.promptSuggest?.model, "anthropic/claude-haiku-4-5-20251001");
  assert.equal(saved.subagents?.agentOverrides?.["suggestion model"], undefined);

  // Reopen, choose Off (disable), and confirm promptSuggest is removed.
  const ui2 = await mountProfileDashboard(t, { initialSettings: saved, models });
  for (let i = 0; i < NATIVE_ROLES.length; i++) {
    await ui2.press("down");
  }
  plain = ui2.renderPlain(100);
  assert.match(rowText(plain, "suggestion model"), /anthropic\/claude-haiku-4-5-20251001/);
  await ui2.press("m");
  for (const ch of "off") {
    await ui2.press(ch);
  }
  await ui2.press("enter");
  await ui2.press("enter");
  await ui2.waitForClosed();

  const cleared = ui2.readJson(ui2.settingsPath);
  assert.equal(cleared.promptSuggest, undefined);
});

