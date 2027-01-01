import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAX_EVENTS,
  DEFAULT_TIMEOUT_MS,
  MAX_EVENTS_LIMIT,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MonitorManager,
  clampMaxEvents,
  clampTimeoutMs,
  formatDuration,
  formatEventMessage,
  formatExitMessage,
  formatMonitorStatus,
  splitCompleteLines,
} from "../resources/extensions/lib/monitor.ts";
import { createMockContext, createMockPi, installPiModuleStubs } from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { default: monitorExtension } = await import("../resources/extensions/monitor.ts");

function waitFor(predicate, timeoutMs = 4000, intervalMs = 20) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started >= timeoutMs) return reject(new Error("Timed out waiting for condition"));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function nodeCommand(code) {
  return `"${process.execPath}" -e ${JSON.stringify(code)}`;
}

test("monitor pure helpers clamp limits, split lines, sanitize ANSI, and truncate bursts", () => {
  assert.equal(clampTimeoutMs(undefined), DEFAULT_TIMEOUT_MS);
  assert.equal(clampTimeoutMs(Number.NaN), DEFAULT_TIMEOUT_MS);
  assert.equal(clampTimeoutMs(10), MIN_TIMEOUT_MS);
  assert.equal(clampTimeoutMs(999_999_999), MAX_TIMEOUT_MS);
  assert.equal(clampTimeoutMs(12_345.6), 12_346);

  assert.equal(clampMaxEvents(undefined), DEFAULT_MAX_EVENTS);
  assert.equal(clampMaxEvents(0), 1);
  assert.equal(clampMaxEvents(9999), MAX_EVENTS_LIMIT);

  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(120_000), "2m");
  assert.equal(formatDuration(125_000), "2m 5s");
  assert.equal(formatDuration(3_720_000), "1h 2m");

  assert.deepEqual(splitCompleteLines("a\nb\r\npar", ""), { lines: ["a", "b"], carry: "par" });
  assert.deepEqual(splitCompleteLines("tial\nc", "par"), { lines: ["partial"], carry: "c" });

  const formatted = formatEventMessage({
    id: "mon-1",
    description: "CI \x1b[31mwatch\x1b[0m",
    lines: ["", "\x1b[32mline-1\x1b[0m", "line-2", "line-3", "line-4"],
    maxLines: 2,
    maxChars: 100,
  });
  assert.equal(formatted.linesCount, 2);
  assert.equal(formatted.truncatedLines, 2);
  assert.match(formatted.text, /^\[Monitor mon-1: CI watch\]/);
  assert.equal(formatted.text.includes("\x1b["), false);
  assert.match(formatted.text, /\(\+2 more lines truncated\)/);

  const exitOk = formatExitMessage({
    id: "mon-1",
    description: "build",
    reason: "completed",
    exitCode: 0,
    signal: null,
    eventsSent: 1,
    maxEvents: 50,
    timeoutMs: 10_000,
    stderrTail: ["ignored warning"],
  });
  assert.equal(exitOk, "[Monitor mon-1: build] exited cleanly (code 0) after 1 event");

  const exitFail = formatExitMessage({
    id: "mon-2",
    description: "deploy",
    reason: "failed",
    exitCode: 2,
    signal: null,
    eventsSent: 0,
    maxEvents: 50,
    timeoutMs: 10_000,
    stderrTail: ["\x1b[31mboom\x1b[0m"],
  });
  assert.match(exitFail, /exited with code 2 after 0 events/);
  assert.match(exitFail, /stderr tail:\nboom$/);

  assert.equal(formatMonitorStatus([]), "No active monitors.");
  assert.match(
    formatMonitorStatus([
      {
        id: "mon-1",
        command: "tail -f app.log",
        description: "watch log",
        cwd: "/tmp",
        startedAt: 0,
        elapsedMs: 5_000,
        eventsSent: 2,
        maxEvents: 50,
        persistent: false,
        timeoutMs: 60_000,
      },
    ]),
    /mon-1: watch log \(5s elapsed, 2\/50 events, timeout 1m\)/,
  );
});

test("MonitorManager coalesces burst stdout, flushes trailing partial line, and sends exit event", async () => {
  const events = [];
  const statuses = [];
  const manager = new MonitorManager({
    batchMs: 120,
    onEvent: (event) => events.push(event),
    onStatusChange: (active) => statuses.push(active.length),
  });

  manager.start({
    command: nodeCommand("console.log('one'); console.log('two'); process.stdout.write('three-no-nl');"),
    description: "burst test",
    cwd: process.cwd(),
  });

  await waitFor(() => events.some((e) => e.kind === "exit"));
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, "output");
  assert.match(events[0].text, /one\ntwo\nthree-no-nl/);
  assert.equal(events[1].kind, "exit");
  assert.equal(events[1].reason, "completed");
  assert.equal(manager.list().length, 0);
  assert.deepEqual(statuses, [1, 0]);
});

test("MonitorManager handles stderr tail on failure and streams stderr when includeStderr is true", async () => {
  const eventsDefault = [];
  const mgrDefault = new MonitorManager({
    batchMs: 50,
    onEvent: (event) => eventsDefault.push(event),
  });
  mgrDefault.start({
    command: nodeCommand("console.error('fatal detail'); process.exit(3);"),
    description: "fail quiet",
    cwd: process.cwd(),
  });
  await waitFor(() => eventsDefault.some((e) => e.kind === "exit"));
  assert.equal(eventsDefault.length, 1);
  assert.equal(eventsDefault[0].reason, "failed");
  assert.match(eventsDefault[0].text, /code 3/);
  assert.match(eventsDefault[0].text, /fatal detail/);

  const eventsWithStderr = [];
  const mgrStderr = new MonitorManager({
    batchMs: 50,
    onEvent: (event) => eventsWithStderr.push(event),
  });
  mgrStderr.start({
    command: nodeCommand("console.error('warn line');"),
    description: "stderr live",
    cwd: process.cwd(),
    includeStderr: true,
  });
  await waitFor(() => eventsWithStderr.some((e) => e.kind === "exit"));
  assert.equal(eventsWithStderr.length, 2);
  assert.match(eventsWithStderr[0].text, /\[stderr\] warn line/);
});

test("MonitorManager enforces timeoutMs, maxEvents, and maxActive limits", async () => {
  const timeoutEvents = [];
  const mgrTimeout = new MonitorManager({
    batchMs: 40,
    killGraceMs: 200,
    onEvent: (event) => timeoutEvents.push(event),
  });
  mgrTimeout.start({
    command: nodeCommand("setInterval(() => {}, 1000);"),
    description: "hang",
    cwd: process.cwd(),
    timeoutMs: 1_000,
  });
  await waitFor(() => timeoutEvents.some((e) => e.kind === "exit"), 3500);
  assert.equal(timeoutEvents.at(-1).reason, "timeout");
  assert.equal(mgrTimeout.list().length, 0);

  const capEvents = [];
  const mgrCap = new MonitorManager({
    batchMs: 20,
    maxBatchLines: 1,
    killGraceMs: 200,
    onEvent: (event) => capEvents.push(event),
  });
  mgrCap.start({
    command: nodeCommand("let i = 0; setInterval(() => console.log('tick ' + (++i)), 30);"),
    description: "chatty",
    cwd: process.cwd(),
    maxEvents: 2,
  });
  await waitFor(() => capEvents.some((e) => e.kind === "exit"), 3000);
  assert.equal(capEvents.filter((e) => e.kind === "output").length, 2);
  assert.equal(capEvents.at(-1).reason, "event_limit");

  const mgrLimit = new MonitorManager({ maxActive: 1, onEvent: () => {} });
  mgrLimit.start({
    command: nodeCommand("setInterval(() => {}, 1000);"),
    cwd: process.cwd(),
    persistent: true,
  });
  assert.throws(
    () =>
      mgrLimit.start({
        command: nodeCommand("console.log('second');"),
        cwd: process.cwd(),
      }),
    /Too many active monitors/,
  );
  assert.equal(mgrLimit.stopAll(), 1);
});

test("MonitorManager stop() cancels buffered output and suppresses exit event", async () => {
  const events = [];
  const manager = new MonitorManager({
    batchMs: 500,
    killGraceMs: 200,
    onEvent: (event) => events.push(event),
  });
  const snap = manager.start({
    command: nodeCommand("console.log('buffered'); setInterval(() => {}, 1000);"),
    description: "stoppable",
    cwd: process.cwd(),
    persistent: true,
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(manager.stop(snap.id), true);
  assert.equal(manager.stop(snap.id), false);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(events.length, 0);
  assert.equal(manager.list().length, 0);
});

function createTestPi() {
  const mock = createMockPi();
  const tools = new Map();
  mock.pi.registerTool = (def) => {
    tools.set(def.name, def);
  };
  return { ...mock, tools };
}

test("monitor extension wires tools, /monitor command, status badge, sendMessage, and cleanup hooks", async () => {
  const { pi, emit, tools, commands } = createTestPi();
  const sentMessages = [];
  const statuses = [];
  const notices = [];
  pi.sendMessage = (message, options) => {
    sentMessages.push({ message, options });
  };

  const session = createMockContext({
    cwd: process.cwd(),
    uiOverrides: {
      setStatus: (key, value) => statuses.push({ key, value }),
      notify: (message, level) => notices.push({ message, level }),
    },
  });

  monitorExtension(pi);
  await emit("session_start", {}, session.ctx);

  assert.ok(tools.has("monitor"));
  assert.ok(tools.has("monitor_list"));
  assert.ok(tools.has("monitor_stop"));
  assert.ok(commands.has("monitor"));

  const startRes = await tools.get("monitor").execute(
    "t1",
    { command: nodeCommand("console.log('hello monitor');"), description: "greet" },
    undefined,
    undefined,
    session.ctx,
  );
  assert.match(startRes.content[0].text, /Started monitor mon-1: greet/);
  assert.equal(statuses.at(-1)?.value, "◉ 1 monitor");

  await waitFor(() => sentMessages.some((m) => m.message.details?.kind === "exit"));
  assert.equal(sentMessages[0].message.customType, "monitor-event");
  assert.equal(sentMessages[0].message.display, true);
  assert.deepEqual(sentMessages[0].options, { triggerTurn: true, deliverAs: "followUp" });
  assert.match(sentMessages[0].message.content, /hello monitor/);
  assert.equal(statuses.at(-1)?.value, undefined);

  const listEmpty = await tools.get("monitor_list").execute("t2", {}, undefined, undefined, session.ctx);
  assert.equal(listEmpty.content[0].text, "No active monitors.");

  // Start a persistent monitor, inspect via /monitor, then stop via session_before_switch.
  await tools.get("monitor").execute(
    "t3",
    { command: nodeCommand("setInterval(() => {}, 1000);"), description: "long run", persistent: true },
    undefined,
    undefined,
    session.ctx,
  );
  const completions = commands.get("monitor").getArgumentCompletions("stop m");
  assert.equal(completions?.[0]?.value, "stop mon-2");
  await commands.get("monitor").handler("list", session.ctx);
  assert.match(notices.at(-1)?.message ?? "", /mon-2: long run/);

  await emit("session_before_switch", {}, session.ctx);
  assert.equal(statuses.at(-1)?.value, undefined);

  const stopMissing = await tools.get("monitor_stop").execute("t4", { id: "mon-999" }, undefined, undefined, session.ctx);
  assert.equal(stopMissing.isError, true);

  await emit("session_shutdown", {}, session.ctx);
});

test("monitor extension skips registration inside child sessions", () => {
  const prev = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = "1";
  try {
    const { pi, tools, commands } = createTestPi();
    monitorExtension(pi);
    assert.equal(tools.size, 0);
    assert.equal(commands.size, 0);
  } finally {
    if (prev === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prev;
  }
});
