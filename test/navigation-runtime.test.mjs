import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockContext, createMockPi } from "./pi-extension-harness.mjs";
import { NAV_REPAIR_FRAME_MS, NAV_REPAIR_WIDGET_KEY } from "../resources/extensions/lib/navigation-animation.ts";
import { formatConsolidatedFailureReport, formatNavStatus, getNavCompletions, normalizeProviderName, parseNavIntent } from "../resources/extensions/lib/navigation-recovery.ts";
import { registerNavigation } from "../resources/extensions/lib/navigation-runtime.ts";
import * as state from "../resources/extensions/lib/navigation-state.ts";

function setup(t, { child = false, mode = "print" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kit-nav-runtime-")));
  const cwd = join(root, "workspace");
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const env = process.env;
  process.env = { ...env, XDG_CACHE_HOME: join(root, "cache") };
  for (const name of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD", "KIT_HC_ROLE", "PI_SUBAGENT_PARENT_SESSION", "PI_SUBAGENTS_HERDR_RUN_ID"]) {
    delete process.env[name];
  }
  if (child) {
    process.env.PI_SUBAGENT_CHILD = "1";
    process.env.KIT_HC_ROLE = "scout";
  }
  t.after(() => {
    process.env = env;
    rmSync(root, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q", cwd]);
  git("config", "user.email", "navigation@example.test");
  git("config", "user.name", "Navigation Test");
  git("config", "commit.gpgsign", "false");
  const mock = createMockPi();
  const ui = createMockContext({ cwd, mode });
  const { ctx } = ui;
  ctx.sessionManager.getSessionId = () => "fixture";
  mock.pi.getActiveTools = () => ["lsp_hover", "read"];
  const logs = [], calls = [], messages = [];
  mock.pi.sendMessage = (msg, options) => messages.push({ ...msg, ...options });
  const deps = {
    ...state, formatConsolidatedFailureReport, formatNavStatus, parseNavIntent,
    audit: (_, row) => logs.push(row),
    syncLsp: async (_, stamp, tool) => { calls.push(["sync", stamp, tool]); },
    verifyLsp: async (_, file, phase) => { calls.push([phase, file]); return `Verified ${file}`; },
    ensureFresh: async (_, provider) => { calls.push(["ensureFresh", provider]); },
    startBackgroundRepair: async (_, provider) => { calls.push(["repair", provider]); },
  };
  const handle = registerNavigation(mock.pi, deps);
  const emit = (event, toolName, data) => mock.emit(event, { toolName, toolCallId: "id", ...data }, ctx);
  const navCommand = mock.commands.get("nav");
  const command = args => navCommand.handler(args, ctx);
  const input = (text, source = "interactive") => emit("input", "", { source, text });
  return { ...ui, git, emit, command, navCommand, input, handle, logs, calls, deps, messages, pi: mock.pi };
}

const content = text => [{ type: "text", text }];
const group = (provider, kind, reason, count, ...agents) => ({ provider, kind, reason, count, agents, firstAt: 0, lastAt: 0 });

test("parseNavIntent accepts clear provider decisions and rejects incidental mentions and the old protocol", () => {
  assert.equal(normalizeProviderName(" CODE_REVIEW_GRAPH "), "crg");
  assert.equal(normalizeProviderName("graph"), undefined);
  for (const text of ["Continue without graphify.", "go ahead without Graphify", "skip graphify", "ignore graphify", "bypass graphify", "don’t use graphify", "without graphify"]) {
    assert.deepEqual(parseNavIntent(text), { action: "bypass", providers: ["graphify"] }, text);
  }
  for (const text of ["retry graphify", "try graphify again", "re-run graphify", "rerun graphify", "fixed graphify"]) {
    assert.deepEqual(parseNavIntent(text), { action: "retry", providers: ["graphify"] }, text);
  }
  assert.deepEqual(parseNavIntent("Please proceed without code-review-graph, graphify and crg!"), { action: "bypass", providers: ["crg", "graphify"] });
  for (const text of ["continue without the graph", "proceed without graphs", "continue with standard tools", "proceed with standard tools", "use standard tools"]) {
    assert.deepEqual(parseNavIntent(text, ["graphify", "lsp", "crg", "graphify"]), { action: "bypass", providers: ["graphify", "crg"] }, text);
    assert.equal(parseNavIntent(text), undefined);
  }
  for (const text of ["retry the graph", "retry graphs", "try the graph again"]) {
    assert.deepEqual(parseNavIntent(text, ["lsp", "crg"]), { action: "retry", providers: ["crg"] });
    assert.equal(parseNavIntent(text, ["lsp"]), undefined);
  }
  for (const text of ["", "How does graphify work?", "Can search work without graphify?", "Do not retry graphify", "navigation graphify retry", "graphify", "retry graphify build options"]) {
    assert.equal(parseNavIntent(text, ["graphify"]), undefined, text);
  }
});

test("failure and status formatters clean errors, summarize affected subagents and hide expired cooldowns", () => {
  assert.equal(formatConsolidatedFailureReport([]), "");
  const report = formatConsolidatedFailureReport([
    group("crg", "env", "missing\u0000 binary", 2, "scout", "reviewer"),
    group("graphify", "timeout", "x".repeat(500), 1),
    group("lsp", "repair", "failed", 1, "worker"),
  ]);
  assert.match(report, /code-review-graph — environment\/install error: missing binary \(2 subagents: scout, reviewer\)/);
  assert.match(report, /graphify — timed out \(60s cap\): x{219}… \(1 subagent\)/);
  assert.match(report, /lsp — auto-repair failed/);
  assert.match(report, /closed cleanly, not paused.*continue without code-review-graph.*retry code-review-graph.*\/nav/);
  assert.match(report, /wait for the user's decision/);
  const status = formatNavStatus({
    bypasses: { lsp: { since: 0 } }, pendingFailures: [],
    cooldowns: {
      crg: { kind: "env" }, graphify: { kind: "timeout", until: 300_000 }, lsp: { kind: "repair", until: 1 },
    },
  }, [{ provider: "graphify", mode: "build" }], 50_000);
  assert.match(status, /Active repairs: Building graphify/);
  assert.match(status, /Session bypasses: lsp/);
  assert.match(status, /Active cooldowns: code-review-graph \(rest of session\), graphify \(4m 10s remaining\)/);
  assert.match(status, /\/nav status \| bypass <provider> \| retry \[provider\] \| clear \[provider\]/);
});

test("post-edit LSP sync and worker diagnostics batch target paths and shell-committed files without graph repairs", async t => {
  const { ctx, emit, git, deps, calls, pi, messages } = setup(t);
  pi.getActiveTools = () => ["kit_worker_status", "apply_patch", "lsp_diagnostics", "graphify_search", "crg_impact"];
  const edited = join(ctx.cwd, "edited.ts");
  const committed = join(ctx.cwd, "committed.ts");
  writeFileSync(edited, "export const edited = true;\n");
  writeFileSync(committed, "export const committed = false;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const since = t.mock.method(deps, "changedSince");
  await emit("tool_call", "bash");
  await emit("tool_result", "bash");
  await emit("agent_end");
  assert.deepEqual(calls, []);
  const patch = { input: { patch: "*** Update File: edited.ts\n*** Add File: README.md" } };
  assert.equal(await emit("tool_call", "apply_patch", patch), undefined);
  await emit("tool_result", "apply_patch", patch);
  await emit("tool_result", "edit", { input: { path: "edited.ts" } });
  await emit("tool_call", "exec_command");
  writeFileSync(committed, "export const committed = true;\n");
  git("add", "committed.ts");
  git("commit", "-qm", "update");
  await emit("tool_result", "exec_command", { isError: true });
  await emit("turn_end");
  await emit("agent_end");
  assert.deepEqual(since.mock.calls.map(call => call.arguments), [[ctx.cwd, base]]);
  assert.deepEqual(calls, [["sync", state.workspaceFingerprint(ctx.cwd), ""], ["diagnostics", edited], ["diagnostics", committed]]);
  assert.deepEqual(messages.map(m => m.content), [`Verified ${edited}\nVerified ${committed}`]);
});

test("LSP sync and verification failures warn and audit without blocking writes, shells or LSP calls", async t => {
  const { ctx, emit, deps, logs, calls, messages, pi, command } = setup(t);
  pi.getActiveTools = () => ["kit_worker_status", "lsp_diagnostics", "edit"];
  deps.workspaceFingerprint = () => "initial";
  assert.equal(await emit("tool_call", "lsp_hover"), undefined);
  deps.workspaceFingerprint = () => "external-edit";
  assert.equal(await emit("tool_call", "lsp_more"), undefined);
  assert.deepEqual(calls.map(call => call.slice(1)), [["initial", "lsp_hover"], ["external-edit", "lsp_more"]]);
  deps.syncLsp = async () => { throw Error("sync offline"); };
  deps.verifyLsp = async () => { throw Error("verification offline"); };
  writeFileSync(join(ctx.cwd, "file.ts"), "export {};\n");
  assert.equal(await emit("tool_call", "lsp_definition"), undefined);
  for (const tool of ["edit", "write", "apply_patch", "bash"]) {
    assert.equal(await emit("tool_call", tool, { input: { path: "file.ts" } }), undefined);
  }
  await emit("tool_result", "write", { input: { path: "file.ts" } });
  await emit("turn_end");
  assert.match(messages[0].content, /\[navigation-warning:lsp\].*sync offline/);
  assert.match(messages[0].content, /\[navigation-warning:lsp\].*verification offline/);
  assert.doesNotMatch(messages[0].content, /navigation lsp|Pause|decision/);
  assert.ok(logs.some(row => row.event === "sync_failed"));
  assert.ok(logs.some(row => row.event === "verification" && row.ok === false));
  const result = await emit("tool_result", "lsp_hover", { details: { ok: false }, content: content("unavailable") });
  assert.match(result.content.at(-1).text, /\[navigation-warning:lsp\].*continuing without blocking/);
  assert.equal(logs.findLast(row => row.event === "result").ok, false);
  const sync = t.mock.method(deps, "syncLsp");
  const verify = t.mock.method(deps, "verifyLsp");
  await command("bypass lsp");
  await emit("tool_call", "lsp_hover");
  await emit("tool_result", "write", { input: { path: "file.ts" } });
  await emit("turn_end");
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(verify.mock.callCount(), 0);
});

test("maintenance preflight warns without closing or reporting a terminated child", async t => {
  const { ctx, handle, deps, pi } = setup(t, { child: true });
  delete process.env.KIT_HC_ROLE;
  pi.getActiveTools = () => ["read", "bash", "graphify_overview", "crg_impact"];
  const pending = t.mock.method(deps, "recordPendingFailure");
  ctx.abort = ctx.shutdown = t.mock.fn();
  assert.match(handle.failure(ctx, "graphify", "repair failed"), /^\[navigation-warning:graphify\]/);
  await Promise.resolve();
  assert.equal(ctx.abort.mock.callCount(), 0);
  assert.equal(pending.mock.callCount(), 0);
  assert.ok(handle.cooldown(ctx, "graphify"));
});

test("unrecoverable child graph failure records root cooldown and pending failure, then closes immediately once", async t => {
  const { ctx, emit, handle, deps, logs } = setup(t, { child: true });
  process.env.PI_SUBAGENT_PARENT_SESSION = "root-123";
  ctx.sessionManager.getHeader = () => ({ parentSession: "child-parent-header" });
  const actions = [];
  ctx.abort = () => actions.push("abort");
  ctx.shutdown = () => actions.push("shutdown");
  await emit("session_start");
  assert.equal(handle.sessionKey(ctx), "root-123");
  assert.equal(await emit("input", "", { source: "interactive", text: "skip crg" }), undefined);
  assert.equal(handle.isBypassed(ctx, "crg"), false);
  const pending = t.mock.method(deps, "recordPendingFailure");
  const reason = "spawn code-review-graph ENOENT";
  const text = handle.failure(ctx, "crg", "fallback message", undefined, { error: new Error(reason) });
  assert.match(text, /\[navigation-closed:crg\].*\(env\).*Closing subagent/);
  const blocked = emit("tool_call", "edit");
  assert.deepEqual(actions, []);
  assert.deepEqual(await blocked, { block: true, reason: text });
  assert.deepEqual(actions, ["abort", "shutdown"]);
  assert.equal(handle.cooldown(ctx, "crg").kind, "env");
  assert.deepEqual(pending.mock.calls[0].arguments, [ctx.cwd, "root-123", "crg", "env", reason, "scout"]);
  assert.equal(await emit("tool_result", "crg_impact", { details: { failed: true, closed: true, kind: "env" }, content: content(text) }), undefined);
  assert.equal(pending.mock.callCount(), 1);
  assert.equal(logs.filter(row => row.event === "child_closed").length, 1);
  assert.deepEqual(actions, ["abort", "shutdown"]);
  delete process.env.PI_SUBAGENT_PARENT_SESSION;
  assert.equal(handle.sessionKey(ctx), "child-parent-header");
  await emit("session_start");
  assert.equal(await emit("tool_call", "read"), undefined);
});

test("a child tool's closed result triggers shutdown without recording it again", async t => {
  const { ctx, emit, deps, logs } = setup(t, { child: true });
  ctx.abort = t.mock.fn(() => { throw Error("already aborting"); });
  ctx.shutdown = t.mock.fn();
  const pending = t.mock.method(deps, "recordPendingFailure");
  const cooldown = t.mock.method(deps, "recordProviderFailure");
  await emit("tool_result", "graphify_search", { details: { failed: true, closed: true, kind: "timeout" }, content: content("already recorded") });
  assert.equal(pending.mock.callCount(), 0);
  assert.equal(cooldown.mock.callCount(), 0);
  assert.equal(ctx.abort.mock.callCount(), 1);
  assert.equal(ctx.shutdown.mock.callCount(), 1);
  assert.match((await emit("tool_call", "read")).reason, /timeout.*already recorded/);
  assert.equal(logs.find(row => row.event === "child_closed").kind, "timeout");
});

test("graph tool failures are routed only when not already handled; read-only failures skip cooldown", async t => {
  const { ctx, emit, handle, notifications } = setup(t, { mode: "tui" });
  for (const details of [{ bypassed: true }, { backgroundRepair: true }, { cooldown: { kind: "timeout" } }]) {
    assert.equal(await emit("tool_result", "graphify_search", { isError: true, details }), undefined);
  }
  assert.equal(handle.cooldown(ctx, "graphify"), undefined);
  handle.failure(ctx, "graphify", "read-only workspace");
  assert.equal(handle.cooldown(ctx, "graphify"), undefined);
  const result = await emit("tool_result", "graphify_search", { details: { failed: true }, content: content("timed out") });
  assert.match(result.content.at(-1).text, /\[navigation-warning:graphify\].*continue without graphify/);
  assert.equal(handle.cooldown(ctx, "graphify").kind, "timeout");
  assert.equal(notifications.at(-1).level, "warning");
  assert.equal(await emit("tool_call", "write"), undefined);
});

test("subagent tool results drain a single consolidated report, with turn-end fallback only for new failures", async t => {
  const { ctx, emit, handle, deps, notifications, messages } = setup(t);
  const drain = t.mock.method(deps, "drainPendingFailures");
  const key = handle.sessionKey(ctx);
  await emit("tool_call", "subagent");
  state.recordPendingFailure(ctx.cwd, key, "crg", "env", "binary absent", "scout");
  state.recordPendingFailure(ctx.cwd, key, "crg", "env", "binary absent", "reviewer");
  state.recordPendingFailure(ctx.cwd, key, "graphify", "repair", "build failed", "reviewer");
  const result = await emit("tool_result", "subagent", { content: content("original result") });
  assert.equal(drain.mock.callCount(), 1);
  assert.equal(result.content.length, 2);
  const report = result.content[1].text;
  assert.match(report, /code-review-graph.*2 subagents: scout, reviewer/);
  assert.match(report, /graphify.*1 subagent: reviewer/);
  assert.deepEqual(notifications, [{ message: report, level: "warning" }]);
  await emit("turn_end");
  assert.equal(messages.length, 0);
  assert.equal(notifications.length, 1);
  state.recordPendingFailure(ctx.cwd, key, "graphify", "timeout", "timed out", "scout");
  await emit("turn_end");
  await emit("turn_end");
  assert.equal(notifications.length, 2);
  assert.deepEqual(messages.map(({ customType, deliverAs }) => [customType, deliverAs]), [["navigation-failure-report", "steer"]]);
  assert.match(messages[0].content, /timed out \(60s cap\)/);
});

test("only interactive main-session follow-ups update bypasses and cooldowns without consuming input", async t => {
  const { ctx, handle, input, notifications, logs } = setup(t);
  const key = handle.sessionKey(ctx);
  await input("continue without graphify", "extension");
  assert.equal(handle.isBypassed(ctx, "graphify"), false);
  assert.equal(await input("continue without graphify"), undefined);
  assert.equal(handle.isBypassed(ctx, "graphify"), true);
  state.recordProviderFailure(ctx.cwd, key, "crg", "env", "absent");
  state.recordProviderFailure(ctx.cwd, key, "lsp", "timeout", "timed out");
  state.recordProviderFailure(ctx.cwd, key, "graphify", "timeout", "timed out", 1);
  await input("continue without the graph");
  assert.equal(handle.isBypassed(ctx, "crg"), true);
  assert.equal(handle.isBypassed(ctx, "lsp"), false);
  state.recordProviderFailure(ctx.cwd, key, "graphify", "repair", "failed");
  await input("retry graphify");
  assert.equal(handle.isBypassed(ctx, "graphify"), false);
  assert.equal(handle.cooldown(ctx, "graphify"), undefined);
  assert.deepEqual(logs.filter(row => row.event === "decision").map(row => [row.provider, row.action]),
    [["graphify", "bypass"], ["crg", "bypass"], ["graphify", "retry"]]);
  assert.deepEqual(notifications.map(n => n.level), ["info", "info", "info"]);
});

test("/nav reports status, validates providers, clears overrides and starts non-blocking background repair", async t => {
  const { ctx, command, deps, emit, handle, notifications } = setup(t);
  const recordFailure = t.mock.method(deps, "recordProviderFailure");
  const repairs = [];
  deps.startBackgroundRepair = (_, provider, options) => {
    repairs.push({ provider, sessionKey: options.sessionKey, complete: options.onComplete });
    return new Promise(() => {});
  };
  await command("status");
  assert.match(notifications.at(-1).message, /Active repairs: none/);
  await command("bypass not-a-provider");
  assert.equal(notifications.at(-1).level, "warning");
  await command("bypass crg");
  assert.equal(notifications.at(-1).message, "Bypassed crg for this session.");
  assert.equal(handle.isBypassed(ctx, "crg"), true);
  await command("");
  assert.match(notifications.at(-1).message, /Session bypasses: code-review-graph/);
  await command("clear");
  assert.equal(handle.isBypassed(ctx, "crg"), false);
  assert.match(notifications.at(-1).message, /Cleared navigation overrides/);
  const key = handle.sessionKey(ctx);
  state.recordProviderFailure(ctx.cwd, key, "graphify", "env", "absent");
  await command("retry graphify");
  assert.equal(handle.cooldown(ctx, "graphify"), undefined);
  assert.equal(notifications.at(-1).message, "Started background repair for graphify.");
  assert.deepEqual(repairs.map(r => [r.provider, r.sessionKey]), [["graphify", key]]);
  const count = notifications.length;
  repairs[0].complete("success");
  assert.equal(notifications.length, count);
  assert.equal(recordFailure.mock.callCount(), 0);
  await command("bypass code_review_graph");
  await command("bypass lsp");
  await command("retry");
  assert.deepEqual(repairs.map(r => [r.provider, r.sessionKey]), [["graphify", key], ["crg", key]]);
  repairs[1].complete("failure", new state.NavigationError("timeout", "crg", "unavailable"));
  assert.deepEqual(notifications.at(-1), { message: "Background repair for crg failed: unavailable", level: "warning" });
  assert.equal(recordFailure.mock.callCount(), 1);
  assert.deepEqual(recordFailure.mock.calls[0].arguments, [ctx.cwd, key, "crg", "timeout", "unavailable"]);
  assert.equal(handle.cooldown(ctx, "crg")?.kind, "timeout");
  assert.equal(handle.cooldown(ctx, "crg")?.reason, "unavailable");
  assert.equal(await emit("tool_call", "bash"), undefined);
  await command("retry lsp");
  assert.match(notifications.at(-1).message, /Cleared navigation overrides for lsp/);
  assert.equal(repairs.length, 2);
});

test("overlapping concurrent subagents buffer pending failures into one consolidated report when the batch finishes", async t => {
  const { ctx, emit, handle, deps, notifications } = setup(t);
  const drain = t.mock.method(deps, "drainPendingFailures");
  const key = handle.sessionKey(ctx);
  await emit("tool_call", "subagent", { toolCallId: "s1" });
  await emit("tool_call", "subagent", { toolCallId: "s2" });
  state.recordPendingFailure(ctx.cwd, key, "crg", "env", "binary absent", "scout");
  const first = await emit("tool_result", "subagent", { toolCallId: "s1", content: content("child 1 done") });
  assert.equal(first, undefined);
  assert.equal(drain.mock.callCount(), 0);
  assert.equal(notifications.length, 0);

  state.recordPendingFailure(ctx.cwd, key, "graphify", "timeout", "timed out", "reviewer");
  const second = await emit("tool_result", "subagent", { toolCallId: "s2", content: content("child 2 done") });
  assert.equal(drain.mock.callCount(), 1);
  assert.equal(notifications.length, 1);
  assert.equal(second.content.length, 2);
  const report = second.content[1].text;
  assert.match(report, /code-review-graph.*1 subagent: scout/);
  assert.match(report, /graphify.*1 subagent: reviewer/);
  assert.deepEqual(notifications, [{ message: report, level: "warning" }]);
});

test("fallback and skipped graph tool results log skipped: true without ok in audit", async t => {
  const { ctx, emit, logs } = setup(t);
  await emit("tool_result", "graphify_overview", { toolCallId: "a", details: { bypassed: true } });
  await emit("tool_result", "graphify_search", { toolCallId: "b", details: { backgroundRepair: true } });
  await emit("tool_result", "graphify_neighbors", { toolCallId: "c", details: { cooldown: true } });
  await emit("tool_result", "graphify_path", { toolCallId: "d", details: { readOnly: true } });
  await emit("tool_result", "crg_search", { toolCallId: "e", details: { op: "search" } });
  const results = logs.filter(row => row.event === "result");
  assert.equal(results.length, 5);
  for (const row of results.slice(0, 4)) {
    assert.equal(row.skipped, true);
    assert.equal("ok" in row, false);
  }
  assert.equal(results[4].ok, true);
  assert.equal(results[4].skipped, undefined);

  state.audit(ctx.cwd, { event: "invalidate", session: "fixture", scope: "main" });
  for (const row of results) state.audit(ctx.cwd, row);
  const table = execFileSync(process.execPath, [join(import.meta.dirname, "../scripts/navigation-audit.mjs"), ctx.cwd], {
    encoding: "utf8",
    env: process.env,
  });
  assert.match(table, /skipped/);
  // Columns: edits=1, attempts=0, graphify=0, crg=1, lsp=0, skipped=4, failed=0, blocked=0, postEdit=1
  assert.match(table, /1\s*│\s*0\s*│\s*0\s*│\s*1\s*│\s*0\s*│\s*4\s*│\s*0\s*│\s*0\s*│\s*1/);
});

test("main TUI mounts dedicated repair widget, polls active children, advances frames, and cleans up", async t => {
  const { ctx, tui, widgets, emit, deps } = setup(t, { mode: "tui" });
  const timers = new Set();
  t.mock.method(globalThis, "setInterval", (tick, delay) => {
    const timer = { tick, delay, unrefed: false, unref: () => { timer.unrefed = true; return timer; } };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", timer => timers.delete(timer));
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  let repairs = [];
  deps.getActiveRepairs = () => repairs;
  const listeners = new Set();
  deps.subscribeRepairActivity = notify => {
    listeners.add(notify);
    return () => listeners.delete(notify);
  };
  const setWidget = t.mock.method(ctx.ui, "setWidget");
  const tick = delay => {
    const timer = [...timers].find(timer => timer.delay === delay);
    assert.ok(timer?.unrefed);
    timer.tick();
  };
  await emit("session_start");
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 1);
  await emit("tool_call", "subagent");
  await emit("tool_call", "subagent_wait");
  assert.deepEqual([...timers].map(timer => timer.delay), [250]);
  repairs = [{ provider: "graphify", mode: "update", startedAt: now, pid: process.pid, cwd: ctx.cwd }];
  tick(250); // A cross-process marker appears without a local activity notification.
  assert.deepEqual(setWidget.mock.calls[0].arguments.slice(0, 1), [NAV_REPAIR_WIDGET_KEY]);
  assert.deepEqual(setWidget.mock.calls[0].arguments[2], { placement: "aboveEditor" });
  const widget = widgets.get(NAV_REPAIR_WIDGET_KEY);
  const frame = widget.render(80)[0];
  assert.match(frame, /Updating graphify/);
  now += NAV_REPAIR_FRAME_MS;
  tick(NAV_REPAIR_FRAME_MS);
  assert.notEqual(widget.render(80)[0], frame);
  assert.equal(tui.renderRequests, 1);
  assert.equal(tui.cursorToggleCalls, 0);
  repairs = [];
  tick(NAV_REPAIR_FRAME_MS);
  assert.equal(widgets.size, 0);
  await emit("tool_result", "subagent");
  assert.deepEqual([...timers].map(timer => timer.delay), [250]);
  await emit("tool_result", "subagent_wait");
  assert.equal(timers.size, 0);
  repairs = [{ provider: "crg", mode: "rebuild", startedAt: now, pid: process.pid, cwd: ctx.cwd }];
  for (const notify of listeners) notify();
  assert.equal(widgets.size, 1);
  const [oldListener] = listeners;
  await emit("session_start");
  assert.equal(listeners.size, 1);
  assert.equal(listeners.has(oldListener), false);
  assert.equal(timers.size, 2);
  await emit("session_shutdown");
  assert.equal(widgets.size, 0);
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
});

test("shutdown flushes pending worker diagnostics and clears main-session navigation state", async t => {
  const { ctx, emit, deps, pi, handle, command, calls } = setup(t);
  pi.getActiveTools = () => ["kit_worker_status", "write", "lsp_diagnostics"];
  const file = join(ctx.cwd, "file.ts");
  writeFileSync(file, "export {};\n");
  await command("bypass crg");
  await emit("tool_result", "write", { input: { path: file } });
  const cleanup = t.mock.method(deps, "cleanupSessionNavState");
  await emit("session_shutdown");
  assert.deepEqual(calls.at(-1), ["diagnostics", file]);
  assert.deepEqual(cleanup.mock.calls[0].arguments, [ctx.cwd, "fixture"]);
  assert.equal(handle.isBypassed(ctx, "crg"), false);
  ctx.cwd = undefined;
  await emit("session_shutdown");
  assert.equal(cleanup.mock.callCount(), 1);
});

test("session_start drops LSP work queued by the previous session", async t => {
  const { ctx, emit, pi, calls } = setup(t);
  pi.getActiveTools = () => ["kit_worker_status", "write", "lsp_diagnostics"];
  writeFileSync(join(ctx.cwd, "file.ts"), "export {};\n");
  await emit("tool_result", "write", { input: { path: "file.ts" } });
  await emit("session_start");
  await emit("agent_end");
  assert.deepEqual(calls, []);
});

test("subagent_reply and old navigation input are no longer part of a recovery handshake", async t => {
  const { ctx, emit, handle, input } = setup(t);
  handle.failure(ctx, "graphify", "broken");
  assert.equal(await emit("tool_call", "subagent_reply", { input: { message: "navigation graphify continue" } }), undefined);
  await input("navigation graphify continue");
  assert.equal(handle.isBypassed(ctx, "graphify"), false);
  assert.equal(handle.cooldown(ctx, "graphify").kind, "repair");
});

test("/nav registers parameter hint description and multi-step argument completions", t => {
  const { navCommand } = setup(t);
  assert.match(navCommand.description, /\/nav status \| bypass <provider> \| retry \[provider\] \| clear \[provider\]/);
  assert.equal(navCommand.getArgumentCompletions, getNavCompletions);

  const root = navCommand.getArgumentCompletions("");
  assert.deepEqual(root.map(i => [i.value, i.label]), [
    ["status", "status"],
    ["bypass ", "bypass <provider>"],
    ["retry", "retry [provider]"],
    ["clear", "clear [provider]"],
  ]);

  assert.deepEqual(getNavCompletions("b").map(i => i.value), ["bypass "]);
  assert.deepEqual(getNavCompletions("  RE").map(i => i.value), ["retry"]);
  assert.equal(getNavCompletions("unknown"), null);
  assert.equal(getNavCompletions("status "), null);
  assert.equal(getNavCompletions("unknown "), null);

  assert.deepEqual(getNavCompletions("bypass ").map(i => [i.value, i.label]), [
    ["bypass graphify", "graphify"],
    ["bypass crg", "crg"],
    ["bypass lsp", "lsp"],
  ]);
  assert.deepEqual(getNavCompletions("retry g").map(i => [i.value, i.label]), [["retry graphify", "graphify"]]);
  assert.deepEqual(getNavCompletions("clear code").map(i => [i.value, i.label]), [["clear crg", "crg"]]);
  assert.deepEqual(getNavCompletions("  BYPASS  code_review").map(i => i.value), ["bypass crg"]);
  assert.equal(getNavCompletions("bypass graphify "), null);
  assert.equal(getNavCompletions("retry nope"), null);
});
