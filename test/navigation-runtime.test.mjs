import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockContext, createMockPi } from "./pi-extension-harness.mjs";
import { registerNavigation } from "../resources/extensions/lib/navigation-runtime.ts";

function setup(cwd = process.cwd()) {
  const mock = createMockPi();
  const { ctx } = createMockContext({ cwd });
  ctx.sessionManager.getSessionId = () => "fixture";
  mock.pi.getActiveTools = () => ["lsp_hover", "read"];
  const logs = [], calls = [], notices = [];
  mock.pi.sendMessage = msg => notices.push(msg.content);
  const deps = {
    providers: { crg: () => "ready", graphify: () => "ready" },
    audit: (_, row) => logs.push(row),
    workspaceFingerprint: () => "initial",
    syncLsp: async (_, stamp, tool) => calls.push([stamp, tool]),
    ensureFresh: async (_, provider) => calls.push(provider),
    findRecovery: () => [],
    recoveryIdentity: () => "original",
    workspaceHead: () => "base",
    changedSince: () => [],
    confirmRecovery: async () => {},
    verifyLsp: async (_, file, phase) => { calls.push([phase, file]); return "Verified clean"; },
  };
  registerNavigation(mock.pi, deps);
  const emit = (event, toolName, data) => mock.emit(event, { toolName, toolCallId: "id", ...data }, ctx);
  return { emit, logs, calls, deps, notices, pi: mock.pi, ctx };
}

test("post-edit refresh batches, flushes on end and respects opt-outs", async () => {
  const { emit, calls, logs } = setup();
  await emit("before_agent_start", "", { prompt: "--no-crg-update" });
  await emit("tool_result", "apply_patch");
  await emit("tool_result", "edit");
  await emit("agent_end");
  await emit("session_shutdown");
  assert.deepEqual(calls, [["initial", ""], "graphify"]);
  assert.equal(logs.filter(x => x.event === "invalidate").length, 2);
  assert.equal(logs.some(x => x.event === "attempt"), false);
});

test("unchanged shells do not refresh; partial shell writes refresh even on failure", async () => {
  const { emit, calls, deps } = setup();
  await emit("tool_call", "bash");
  await emit("tool_result", "bash");
  await emit("agent_end");
  assert.deepEqual(calls, []);
  deps.providers.graphify = () => "missing";
  await emit("tool_call", "exec_command");
  deps.workspaceFingerprint = () => "changed";
  await emit("tool_result", "exec_command", { isError: true });
  await emit("session_shutdown");
  assert.deepEqual(calls, [["changed", ""], "crg"]);
});

test("rechecks external changes before LSP and blocks sync failures; audit omits contents", async () => {
  const { emit, calls, deps, logs } = setup();
  await emit("tool_call", "lsp_hover");
  deps.workspaceFingerprint = () => "other-session";
  await emit("tool_call", "lsp_more");
  assert.deepEqual(calls, [["initial", "lsp_hover"], ["other-session", "lsp_more"]]);
  deps.syncLsp = async () => { throw Error("offline"); };
  assert.equal((await emit("tool_call", "lsp_definition")).block, true);
  await emit("tool_call", "graphify_search", { input: { query: "private" } });
  await emit("tool_result", "graphify_search", { details: { failed: true }, content: ["private"] });
  assert.equal(logs.findLast(x => x.event === "result").ok, false);
  assert.ok(logs.some(x => x.event === "blocked"));
  assert.ok(!JSON.stringify(logs).includes("private"));
});

test("LSP ok:false failures require an explicit decision, scoped to this task", async () => {
  const { emit, logs } = setup();
  const failure = { details: { ok: false }, content: [{ type: "text", text: "unavailable" }] };
  const result = await emit("tool_result", "lsp_hover", failure);
  assert.match(result.content.at(-1).text, /Ask the user/);
  assert.equal(logs.find(x => x.event === "result").ok, false);
  await emit("tool_result", "lsp_hover", failure);
  assert.equal(logs.filter(x => x.event === "decision_required").length, 1);
  assert.equal((await emit("tool_call", "write")).block, true);
  await emit("input", "", { source: "extension", text: "navigation lsp continue" });
  assert.equal((await emit("tool_call", "bash")).block, true);
  await emit("input", "", { source: "interactive", text: "navigation lsp continue" });
  assert.equal(await emit("tool_call", "write"), undefined);
  assert.equal(logs.at(-1).action, "continue");
});

test("documented graph recovery requires verification, not just a successful shell exit", async () => {
  const { emit, deps, logs } = setup();
  deps.findRecovery = () => ["AGENTS.md:23"];
  const result = await emit("tool_result", "crg_impact", { details: { failed: true } });
  assert.match(result.content.at(-1).text, /AGENTS.md:23/);
  assert.equal((await emit("tool_call", "bash", { input: { command: "make crg-update" } })).block, true);
  await emit("tool_result", "read", { input: { path: "AGENTS.md" }, content: [{ type: "text", text: "Use `make crg-update`" }] });
  assert.equal((await emit("tool_call", "bash", { input: { command: "make crg-update; echo unrelated" } })).block, true);
  const recovery = { input: { command: "make crg-update" } };
  assert.equal(await emit("tool_call", "bash", recovery), undefined);
  await emit("tool_result", "bash");
  assert.equal((await emit("tool_call", "edit")).block, true);
  assert.equal((await emit("tool_call", "bash", recovery)).block, true);
  await emit("input", "", { source: "interactive", text: "navigation crg retry" });
  assert.equal((await emit("tool_call", "edit")).block, true);
  assert.equal(await emit("tool_call", "bash", recovery), undefined);
  deps.recoveryIdentity = () => "updated";
  await emit("tool_result", "bash");
  assert.equal(await emit("tool_call", "edit"), undefined);
  assert.ok(logs.some(x => x.event === "recovered"));
});

test("worker preflights existing files, follows documented recovery and batches diagnostics", async () => {
  const { emit, calls, deps, notices, pi } = setup();
  pi.getActiveTools = () => ["kit_worker_status", "apply_patch", "lsp_diagnostics"];
  const patch = { input: { patch: "*** Begin Patch\n*** Update File: kit.mjs\n*** End Patch" } };
  deps.findRecovery = () => ["docs/lsp.md"];
  const verify = deps.verifyLsp;
  deps.verifyLsp = async () => { throw Error("missing server"); };
  const blocked = await emit("tool_call", "apply_patch", patch);
  assert.match(blocked.reason, /docs\/lsp\.md/);
  await emit("input", "", { source: "interactive", text: "navigation lsp retry" });
  assert.equal((await emit("tool_call", "apply_patch", patch)).block, true);
  await emit("turn_end");
  assert.match(notices.pop(), /unavailable/);
  deps.verifyLsp = verify;
  await emit("tool_result", "read", { input: { path: "docs/lsp.md" }, content: [{ type: "text", text: "make lsp-setup" }] });
  assert.equal(await emit("tool_call", "bash", { input: { command: "make lsp-setup" } }), undefined);
  await emit("tool_result", "bash");
  assert.equal(await emit("tool_call", "apply_patch", patch), undefined);
  await emit("tool_result", "apply_patch", patch);
  await emit("tool_result", "apply_patch", patch);
  await emit("turn_end");
  assert.equal(calls.filter(c => c[0] === "diagnostics").length, 1);
  assert.deepEqual(notices, ["Verified clean"]);
});

test("checks files committed entirely inside a shell call", async () => {
  const { emit, calls, deps, pi } = setup();
  pi.getActiveTools = () => ["kit_worker_status", "lsp_diagnostics"];
  deps.changedSince = () => [`${process.cwd()}/kit.mjs`];
  await emit("tool_call", "exec_command");
  deps.workspaceFingerprint = () => "after";
  await emit("tool_result", "exec_command");
  await emit("turn_end");
  assert.ok(calls.some(c => c[0] === "diagnostics" && c[1].endsWith("kit.mjs")));
});

test("user decisions can be relayed but not invented", async () => {
  const { emit } = setup();
  const input = { message: "navigation lsp continue" };
  assert.equal((await emit("tool_call", "subagent_reply", { input })).block, true);
  await emit("input", "", { source: "interactive", text: input.message });
  assert.equal(await emit("tool_call", "subagent_reply", { input }), undefined);
});

test("Herdr Core children without a supervisor accept direct interactive decisions", async t => {
  const saved = process.env.KIT_HC_CHILD;
  process.env.KIT_HC_CHILD = "1";
  t.after(() => { if (saved) process.env.KIT_HC_CHILD = saved; else delete process.env.KIT_HC_CHILD; });
  const { emit } = setup();
  const failure = await emit("tool_result", "lsp_hover", { isError: true });
  assert.match(failure.content.at(-1).text, /Ask the user directly/);
  await emit("input", "", { source: "interactive", text: "navigation lsp continue" });
  assert.equal(await emit("tool_call", "write"), undefined);
});

test("readDocs resolves repo-root recovery instructions from a subdirectory", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kit-nav-reporoot-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const subdir = join(root, "packages", "app");
  mkdirSync(join(root, ".git"));
  mkdirSync(subdir, { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), "Run `make crg-update`\n");
  writeFileSync(join(subdir, "AGENTS.md"), "Run `make crg-update`\n");
  const { emit, deps, logs } = setup(subdir);
  deps.findRecovery = () => ["AGENTS.md:1"];
  await emit("tool_result", "crg_impact", { details: { failed: true } });
  const recovery = { input: { command: "make crg-update" } };
  await emit("tool_result", "read", { input: { path: "AGENTS.md" }, content: [{ type: "text", text: "Run `make crg-update`" }] });
  assert.equal(logs.some(x => x.event === "recovery_read"), false);
  assert.equal((await emit("tool_call", "bash", recovery)).block, true);
  await emit("tool_result", "read", { input: { path: "../../AGENTS.md" }, content: [{ type: "text", text: "Run `make crg-update`" }] });
  assert.equal(logs.some(x => x.event === "recovery_read"), true);
  assert.equal(await emit("tool_call", "bash", recovery), undefined);
});
