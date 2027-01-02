import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMockContext, createMockPi, installPiModuleStubs, setStubAgentDir } from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
const { visibleWidth } = await import("@earendil-works/pi-tui");
const {
  AUTO_COOLDOWN_MS,
  AWAY_RECAP_WIDGET_KEY,
  DEFAULT_MIN_AWAY_MS,
  buildAwayRecapPrompt,
  defaultAwayRecapPrefsPath,
  effectiveMinAwayMs,
  formatAwayDuration,
  loadAwayRecapPrefs,
  observeTerminalFocus,
  parseAwayRecapCommand,
  renderAwayRecapLines,
  sanitizeRecapText,
  saveAwayRecapPrefs,
} = await import("../resources/extensions/lib/away-recap.ts");
const { default: awayRecapExtension } = await import("../resources/extensions/away-recap.ts");

const FOCUS_OUT = "\x1b[O";
const FOCUS_IN = "\x1b[I";
const FAST_MODEL = { provider: "test", id: "fast" };
const RESULT = "Finish the recap card. Next, run the UI checks.";
const BRANCH = [{ type: "message", message: { role: "user", content: "Implement the recap card." } }];
const flush = () => new Promise((resolve) => setImmediate(resolve));
const modelResult = (text = RESULT) => ({ stopReason: "stop", content: [{ type: "text", text }] });

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "away-recap-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function overrideProperty(t, target, key, value) {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(target, key, original);
    else delete target[key];
  });
}

function createSession(t, { fast = true, prefs, after, child = false, mode, branch = BRANCH, result = modelResult } = {}) {
  const agentDir = tempDir(t);
  const originalDir = getAgentDir();
  setStubAgentDir(agentDir);
  t.after(() => setStubAgentDir(originalDir));
  const prefsPath = defaultAwayRecapPrefsPath();
  if (prefs) saveAwayRecapPrefs(prefsPath, prefs);
  if (fast) {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ promptSuggest: { model: "test/fast" } }));
  }

  const env = {
    PI_KIT_AWAY_RECAP_AFTER: after,
    PI_SUBAGENT_CHILD: child ? "1" : undefined,
    PI_SUBAGENTS_HERDR_BRIDGE: undefined,
    KIT_HC_CHILD: undefined,
  };
  const originalEnv = Object.keys(env).map((key) => [key, process.env[key]]);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  // Use an event-only stdin so the observer does not start reading the test runner's terminal.
  const stdin = Object.assign(new EventEmitter(), { isTTY: true });
  stdin.on("data", () => {});
  overrideProperty(t, process, "stdin", stdin);
  overrideProperty(t, process.stdout, "isTTY", true);
  const listenerBaseline = process.stdin.listenerCount("data");
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);

  const calls = [];
  const modelRegistry = {
    find: (provider, id) => fast && provider === FAST_MODEL.provider && id === FAST_MODEL.id ? FAST_MODEL : undefined,
    streamSimple(model, prompt, options) {
      calls.push({ model, prompt, options });
      return { result };
    },
  };
  const context = createMockContext({ mode, branch, modelRegistry });
  const harness = createMockPi();
  awayRecapExtension(harness.pi);
  const emit = (event) => harness.emit(event, { type: event }, context.ctx);
  t.after(() => emit("session_shutdown"));
  const focusOut = () => process.stdin.emit("data", FOCUS_OUT);
  const focusIn = () => process.stdin.emit("data", Buffer.from(FOCUS_IN));
  return {
    ...context, harness, emit, calls, listenerBaseline, prefsPath, focusOut, focusIn,
    advance(ms) { now += ms; },
    async returnAfter(ms) {
      focusOut();
      now += ms;
      focusIn();
      await flush();
    },
    command: (args = "") => harness.commands.get("recap").handler(args, context.ctx),
    widget: () => context.widgets.get(AWAY_RECAP_WIDGET_KEY),
  };
}

test("parseAwayRecapCommand accepts only the supported command forms and threshold range", () => {
  for (const [args, kind] of [[" ", "manual"], ["on", "on"], ["off", "off"], ["clear", "clear"], ["dismiss", "clear"], ["status", "status"]]) {
    assert.deepEqual(parseAwayRecapCommand(args), { kind });
  }
  for (const seconds of [10, 600, 86400]) {
    assert.deepEqual(parseAwayRecapCommand(` after \t ${seconds} `), { kind: "after", seconds });
  }
  for (const args of ["after", "after 9", "after 86401", "after 1e2", "after 10.5", "after 10 extra", "on now", "wat"]) {
    assert.match(parseAwayRecapCommand(args).error, /^Usage: \/recap/);
  }
});

test("loadAwayRecapPrefs defaults on missing or corrupt JSON; saveAwayRecapPrefs round trips", (t) => {
  const dir = tempDir(t);
  const path = defaultAwayRecapPrefsPath(join(dir, "agent"));
  assert.equal(path, join(dir, "agent", "away-recap.json"));
  assert.deepEqual(loadAwayRecapPrefs(path), { enabled: true, minAwaySeconds: 300 });
  saveAwayRecapPrefs(path, { enabled: false, minAwaySeconds: 42 });
  assert.deepEqual(loadAwayRecapPrefs(path), { enabled: false, minAwaySeconds: 42 });
  writeFileSync(path, JSON.stringify({ enabled: false, minAwaySeconds: -1 }));
  assert.deepEqual(loadAwayRecapPrefs(path), { enabled: false, minAwaySeconds: 300 });
  writeFileSync(path, "{ bad");
  assert.deepEqual(loadAwayRecapPrefs(path), { enabled: true, minAwaySeconds: 300 });
});

test("effectiveMinAwayMs applies a positive integer override or disables via 0/off", () => {
  const prefs = { enabled: true, minAwaySeconds: 42 };
  assert.equal(effectiveMinAwayMs(prefs, " 3 "), 3000);
  for (const value of ["0", "OFF"]) assert.equal(effectiveMinAwayMs(prefs, value), 0);
  for (const value of ["", "-1", "2.5", "1e2", "broken"]) assert.equal(effectiveMinAwayMs(prefs, value), 42_000);
});

test("observeTerminalFocus gates on TTY and handles only standalone, deduplicated reports", (t) => {
  overrideProperty(t, process.stdin, "isTTY", true);
  const baseline = process.stdin.listenerCount("data");
  assert.equal(observeTerminalFocus(() => {}, () => {}, undefined, { isTTY: false }), undefined);
  assert.equal(process.stdin.listenerCount("data"), baseline);
  const stream = Object.assign(new EventEmitter(), { isTTY: true });
  const events = [];
  const observer = observeTerminalFocus(() => events.push("away"), () => events.push("return"), stream, { isTTY: true });
  assert.equal(stream.listenerCount("data"), 1);
  for (const chunk of [FOCUS_IN, FOCUS_OUT + FOCUS_IN, "x" + FOCUS_OUT, "\x1b[", "abc", Buffer.from(FOCUS_OUT), FOCUS_OUT, FOCUS_IN, FOCUS_IN]) {
    stream.emit("data", chunk);
  }
  assert.deepEqual(events, ["away", "return"]);
  observer.dispose();
  assert.equal(stream.listenerCount("data"), 0);
  stream.emit("data", FOCUS_OUT);
  assert.deepEqual(events, ["away", "return"]);
});

test("observeTerminalFocus does not attach listeners on non-TTY injected input or output", () => {
  for (const [inputTTY, outputTTY] of [[false, true], [true, false]]) {
    const stream = Object.assign(new EventEmitter(), { isTTY: inputTTY });
    assert.equal(observeTerminalFocus(() => {}, () => {}, stream, { isTTY: outputTTY }), undefined);
    assert.equal(stream.listenerCount("data"), 0);
  }
});

test("buildAwayRecapPrompt requests a goal and a single next step without status fluff", () => {
  const { systemPrompt, userMessage } = buildAwayRecapPrompt("User: Build the widget.", "12m");
  assert.match(systemPrompt, /1–3 concise plain-text sentences.*320/);
  assert.match(systemPrompt, /goal.*single concrete next step/);
  assert.match(systemPrompt, /Do not recite git commits, file lists, or generic status fluff/);
  assert.match(userMessage, /Away for 12m\.\nRecent transcript:\nUser: Build the widget\./);
});

test("sanitizeRecapText removes control characters and formatting, rejecting blank or bounding long output", () => {
  assert.equal(sanitizeRecapText("\x1b[31m“# Build it.\n\n- Next:\t verify.\x00”\x1b[0m"), "Build it. Next: verify.");
  assert.equal(sanitizeRecapText("```text\n1. Finish it.\n```"), "Finish it.");
  assert.equal(sanitizeRecapText("\n\x1b[31m\x07\n```\n```"), undefined);
  const capped = sanitizeRecapText("step forward ".repeat(80));
  assert.ok(capped.length <= 400);
  assert.match(capped, /(?:step|forward)…$/);
  const emoji = sanitizeRecapText("😀".repeat(300));
  assert.equal(emoji, "😀".repeat(199) + "…");
});

test("formatAwayDuration and renderAwayRecapLines keep a compact, width-bounded card", () => {
  assert.equal(formatAwayDuration(42_000), "42s");
  assert.equal(formatAwayDuration(300_999), "5m");
  assert.equal(formatAwayDuration(4_320_000), "1h 12m");
  const recap = { text: RESULT, awayLabel: "12m", modelKey: "test/fast" };
  assert.deepEqual(renderAwayRecapLines(recap, 80), ["While you were away (12m) · /recap clear", RESULT]);
  assert.deepEqual(renderAwayRecapLines(recap, 0), []);
  for (const width of [1, 12, 20, 40]) {
    const lines = renderAwayRecapLines(recap, width, { fg: (_, text) => `\x1b[2m${text}\x1b[0m`, bold: (text) => text });
    assert.ok(lines.length >= 3 && lines.length <= 4);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
  }
  assert.match(renderAwayRecapLines(recap, 12).at(-1), /…$/);
});

test("away-recap skips child sessions entirely", async (t) => {
  const session = createSession(t, { child: true });
  await session.emit("session_start");
  assert.equal(session.harness.eventHandlers.size, 0);
  assert.equal(session.harness.commands.size, 0);
  assert.equal(session.harness.busListeners.size, 0);
  assert.equal(process.stdin.listenerCount("data"), session.listenerBaseline);
});

test("away-recap renders a bounded auto recap without any session or context writes", async (t) => {
  const session = createSession(t);
  session.ctx.sessionManager.buildSessionProjection = () => ({ messages: [...Array(40)].map((_, i) => ({
    role: "user", content: `turn ${i} ${"x".repeat(500)}`,
  })) });
  await session.emit("session_start");
  assert.equal(session.calls.length, 0);
  for (const hook of ["before_agent_start", "context"]) assert.ok(!session.harness.eventHandlers.has(hook));
  await session.returnAfter(DEFAULT_MIN_AWAY_MS - 1);
  assert.equal(session.calls.length, 0);

  session.focusOut();
  session.advance(DEFAULT_MIN_AWAY_MS);
  session.focusOut(); // Duplicates must not restart the absence clock.
  session.focusIn();
  await flush();
  assert.equal(session.calls.length, 1);
  const [{ model, prompt, options }] = session.calls;
  assert.equal(model, FAST_MODEL);
  assert.equal(options.maxTokens, 160);
  assert.equal(options.temperature, 0.2);
  const request = prompt.messages[0].content[0].text;
  assert.match(request, /Away for 5m\./);
  assert.match(request, /User: turn 39/);
  assert.doesNotMatch(request, /User: turn 0 /);
  assert.ok(request.split("Recent transcript:\n")[1].length <= 7000);
  assert.deepEqual(session.widget().render(80), ["While you were away (5m) · /recap clear", RESULT]);
  assert.equal(session.widget().render(24), session.widget().render(24), "memoizes layout for repeated widths");
  assert.deepEqual(session.harness.customEntries, []);
  assert.deepEqual(session.harness.sentMessages, []);
  assert.equal(session.tui.cursorToggleCalls, 0);
});

test("away-recap skips generation and safely dismisses when setWidget is unavailable", async (t) => {
  const session = createSession(t);
  const { setWidget } = session.ctx.ui;
  delete session.ctx.ui.setWidget;
  await session.emit("session_start");
  await session.returnAfter(DEFAULT_MIN_AWAY_MS);
  assert.deepEqual(session.notifications, [], "auto recap is silent");
  await session.command();
  assert.deepEqual(session.notifications, [{ message: "Recap widget unavailable.", level: "info" }]);
  assert.equal(session.calls.length, 0);
  assert.equal(session.widget(), undefined);

  session.ctx.ui.setWidget = setWidget;
  await session.command();
  assert.ok(session.widget(), "a widget was active before losing setWidget");
  delete session.ctx.ui.setWidget;
  await session.command("clear");
  await session.emit("input");
  await session.emit("agent_start");
  await session.emit("session_tree");
  await session.emit("session_start");
  await session.emit("session_shutdown");
  assert.equal(process.stdin.listenerCount("data"), session.listenerBaseline);
});

test("away-recap does not mark a failed widget registration as active", async (t) => {
  const session = createSession(t);
  const setWidget = t.mock.method(session.ctx.ui, "setWidget", () => {
    throw new Error("Widget registration failed");
  });
  await session.emit("session_start");
  await session.command();
  assert.equal(setWidget.mock.callCount(), 1);
  await session.command("clear");
  assert.equal(setWidget.mock.callCount(), 1, "clear must not unregister a widget that failed registration");
});

for (const [reason, options, setup] of [
  ["prefs disabled", { prefs: { enabled: false, minAwaySeconds: 10 } }],
  ["env disabled", { after: "off" }],
  ["no configured fast model", { fast: false }],
  ["no leaf", {}, (s) => { s.ctx.sessionManager.getLeafId = () => null; }],
  ["busy", {}, (s) => s.setIdle(false)],
  ["queued messages", {}, (s) => s.setHasPendingMessages(true)],
  ["a nested UI prompt", {}, async (s) => {
    await s.emit("ui_prompt_start");
    await s.emit("ui_prompt_start");
    await s.emit("ui_prompt_end");
  }],
]) {
  test(`away-recap suppresses auto recap with ${reason}`, async (t) => {
    const session = createSession(t, options);
    await session.emit("session_start");
    await setup?.(session);
    await session.returnAfter(DEFAULT_MIN_AWAY_MS);
    assert.equal(session.calls.length, 0);
    assert.equal(session.widget(), undefined);
    assert.deepEqual(session.notifications, []);
    if (reason === "a nested UI prompt") {
      await session.emit("ui_prompt_end");
      await session.returnAfter(DEFAULT_MIN_AWAY_MS);
      assert.equal(session.calls.length, 1);
    }
  });
}

test("away-recap deduplicates unchanged leaves and enforces cooldown on changed leaves", async (t) => {
  const session = createSession(t, { after: "10" });
  await session.emit("session_start");
  await session.returnAfter(10_000);
  await session.command("status");
  assert.match(session.notifications.at(-1).message, /threshold: 10s.*fast model: test\/fast.*focused.*cooldown: 300s remaining/);
  let leaf = "leaf-2";
  session.ctx.sessionManager.getLeafId = () => leaf;
  await session.returnAfter(10_000);
  assert.equal(session.calls.length, 1, "new leaf cannot bypass cooldown");
  leaf = "leaf-1";
  await session.returnAfter(AUTO_COOLDOWN_MS);
  assert.equal(session.calls.length, 1, "same leaf cannot bypass deduplication");
  await session.emit("session_tree");
  await session.returnAfter(10_000);
  assert.equal(session.calls.length, 2, "tree navigation resets leaf deduplication");
});

test("away-recap manual command falls back to the current model and supports dismissals and prefs", async (t) => {
  const session = createSession(t, { fast: false });
  await session.emit("session_start");
  await session.command("off");
  await session.command("after 55");
  assert.deepEqual(loadAwayRecapPrefs(session.prefsPath), { enabled: false, minAwaySeconds: 55 });
  session.focusOut();
  session.advance(72_000);
  await session.command("status");
  assert.match(session.notifications.at(-1).message, /Recap: off.*threshold: 55s.*fast model: not configured.*away 1m.*cooldown: ready/);
  await session.command("on");
  assert.deepEqual(loadAwayRecapPrefs(session.prefsPath), { enabled: true, minAwaySeconds: 55 });
  await session.command("wat");
  assert.match(session.notifications.at(-1).message, /^Usage: \/recap/);

  session.ctx.sessionManager.buildSessionProjection = undefined; // Exercise legacy branch fallback.
  session.setIdle(false);
  for (const dismiss of ["input", "agent_start", "session_tree", "clear"]) {
    await session.command();
    assert.equal(session.calls.at(-1).model, session.ctx.model);
    assert.match(session.widget().render(80)[1], /Next, run the UI checks/);
    if (dismiss === "clear") await session.command("clear");
    else await session.emit(dismiss);
    assert.equal(session.widget(), undefined, dismiss);
  }
});

test("away-recap warns manual users for an empty branch or model failure", async (t) => {
  const session = createSession(t, { branch: [], result: () => ({ stopReason: "error" }) });
  await session.emit("session_start");
  await session.returnAfter(DEFAULT_MIN_AWAY_MS);
  assert.equal(session.calls.length, 0);
  await session.command();
  assert.equal(session.notifications.at(-1).message, "Nothing to recap on this branch yet.");
  session.ctx.sessionManager.buildSessionProjection = () => ({ messages: [BRANCH[0].message] });
  await session.returnAfter(DEFAULT_MIN_AWAY_MS);
  assert.equal(session.notifications.length, 1, "auto failure is silent");
  await session.command();
  assert.deepEqual(session.notifications.at(-1), { message: "Could not generate recap.", level: "warning" });
});

test("away-recap manual generation supersedes an in-flight auto recap", async (t) => {
  const older = Promise.withResolvers();
  const newer = Promise.withResolvers();
  const requests = [older, newer];
  const session = createSession(t, { result: () => requests.shift().promise });
  await session.emit("session_start");
  await session.returnAfter(DEFAULT_MIN_AWAY_MS);
  assert.equal(session.calls.length, 1);
  const olderSignal = session.calls[0].options.signal;
  assert.equal(olderSignal.aborted, false);

  const manual = session.command();
  assert.equal(session.calls.length, 2);
  assert.equal(olderSignal.aborted, true);
  assert.equal(session.calls[1].options.signal.aborted, false);
  newer.resolve(modelResult("Use the newer recap."));
  await manual;
  const widget = session.widget();
  assert.equal(widget.render(80)[1], "Use the newer recap.");

  older.resolve(modelResult("Ignore the superseded recap."));
  await flush();
  assert.equal(session.widget(), widget);
});

for (const dismiss of ["input", "agent_start", "session_tree", "ui_prompt_start", "/recap clear"]) {
  test(`away-recap aborts an in-flight recap on ${dismiss} and ignores its late result`, async (t) => {
    const model = Promise.withResolvers();
    const session = createSession(t, { result: () => model.promise });
    await session.emit("session_start");
    const manual = session.command();
    assert.equal(session.calls.length, 1);
    const { signal } = session.calls[0].options;
    assert.equal(signal.aborted, false);

    if (dismiss === "/recap clear") await session.command("clear");
    else await session.emit(dismiss);
    assert.equal(signal.aborted, true);
    assert.equal(session.widget(), undefined);

    model.resolve(modelResult());
    await manual;
    await flush();
    assert.equal(session.widget(), undefined);
    assert.deepEqual(session.notifications, []);
  });
}

test("away-recap replaces the listener, reloads prefs, and aborts an in-flight recap on shutdown", async (t) => {
  let resolveModel;
  const session = createSession(t, { result: () => new Promise((resolve) => { resolveModel = resolve; }) });
  await session.emit("session_start");
  const first = process.stdin.listeners("data").at(-1);
  session.focusOut();
  saveAwayRecapPrefs(session.prefsPath, { enabled: true, minAwaySeconds: 10 });
  await session.emit("session_start");
  assert.equal(process.stdin.listenerCount("data"), session.listenerBaseline + 1);
  assert.ok(!process.stdin.listeners("data").includes(first));
  session.advance(DEFAULT_MIN_AWAY_MS);
  session.focusIn();
  await flush();
  assert.equal(session.calls.length, 0, "reload resets focus state");
  await session.returnAfter(10_000);
  assert.equal(session.calls.length, 1, "uses reloaded threshold");
  const signal = session.calls[0].options.signal;
  assert.equal(signal.aborted, false);
  await session.emit("session_shutdown");
  assert.equal(process.stdin.listenerCount("data"), session.listenerBaseline);
  assert.equal(signal.aborted, true);
  resolveModel(modelResult());
  await flush();
  assert.equal(session.widget(), undefined, "late model result cannot restore widget");
});
