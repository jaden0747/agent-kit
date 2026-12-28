import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureAgents, configureHerdrTabs } from "../kit.mjs";
import parentCompaction from "../resources/extensions/parent-compaction.ts";
import { graphifyInstructions, graphifyOverview, graphRoute } from "../resources/extensions/lib/graph-intent.ts";
import { spawnSync } from "node:child_process";

test("child sessions skip prefix compaction before importing the installed plugin", async t => {
  const flags = ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD"];
  const original = process.env;
  t.after(() => { process.env = original; });
  for (const flag of flags) {
    process.env = { ...original };
    for (const key of flags) delete process.env[key];
    process.env[flag] = "1";
    const hooks = {};
    const pi = { on(name, handler) { hooks[name] = handler; } };
    await parentCompaction(pi);
    for (const reason of ["threshold", "overflow"])
      assert.deepEqual(hooks.session_before_compact({ reason }), { cancel: true });
    assert.equal(hooks.session_before_compact({ reason: "manual" }), undefined);
    assert.deepEqual(setup(t).hooks.session_before_compact({ reason: "threshold" }), { cancel: true });
  }
});

const stub = registerHooks({
  resolve(name, ctx, next) {
    if (name === "typebox") return { shortCircuit: true,
      url: "data:text/javascript,export const Type=new Proxy({},{get:()=>()=>({})})" };
    return next(name, ctx);
  },
});
const { default: workflow, registerWorkflow } = await import("../resources/extensions/workflow.ts");
const { default: lazyLsp } = await import("../resources/extensions/lsp-lazy.ts");
const { default: lazyCrg } = await import("../resources/extensions/crg-lazy.ts");
const { default: lazyOpenUI } = await import("../resources/extensions/openui-lazy.ts");
const { default: lazySubagents } = await import("../resources/extensions/subagents-lazy.ts");
stub.deregister();

test("placed code agents can activate both navigation providers after Herdr reapplies tools", async () => {
  const settings = {};
  configureAgents(settings, new Set(["pi-subagents", "pi-lsp-adapter"]), "linux");
  configureHerdrTabs(settings, "linux");
  for (const role of ["scout", "reviewer", "worker", "delegate"]) {
    const profile = settings.subagents.agentOverrides[role];
    let active = [];
    const hooks = {}, tools = {};
    const pi = {
      on(event, fn) { (hooks[event] ??= []).push(fn); },
      registerTool(tool) { tools[tool.name] = tool; },
      getActiveTools: () => active,
      setActiveTools(next) { active = next; },
    };
    lazyLsp(pi);
    lazyCrg(pi);
    for (const hook of hooks.session_start) hook();
    active = [...profile.tools];
    for (const hook of hooks.before_agent_start) hook();
    for (const loader of ["crg_enable", "lsp_enable"]) {
      assert.ok(active.includes(loader));
      await tools[loader].execute();
    }
    assert.ok(active.includes("crg_callers") && active.includes("lsp_references"));
    assert.equal(active.includes("bash"), role !== "reviewer");
  }
});

test("pi-subagents defers active tool subsets without escalating child restrictions", async () => {
  const core = ["subagent", "subagent_agents", "subagent_status", "subagent_steer",
    "subagent_resume", "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow"];
  const keep = ["read", "contact_supervisor", "tool_search"];
  const hooks = {};
  let active = [...keep, "subagents_enable", ...core], loader;
  lazySubagents({
    on(event, fn) { hooks[event] = fn; },
    registerTool(tool) { loader = tool; },
    getActiveTools: () => active,
    setActiveTools(next) { active = next; },
  });
  hooks.session_start();
  hooks.before_agent_start();
  assert.deepEqual(active, [...keep, "subagents_enable"]);
  active.push("subagent_schedule");
  await loader.execute();
  hooks.before_agent_start();
  assert.deepEqual(active, [...keep, "subagent_schedule", ...core]);
  hooks.session_start();
  assert.deepEqual(active, [...keep, "subagent_schedule", "subagents_enable"]);
  // Partial subset: defers only the present tool and never enables excluded tools.
  active = [...keep, "subagents_enable", "subagent_wait"];
  hooks.before_agent_start();
  assert.deepEqual(active, [...keep, "subagents_enable"]);
  const partialRes = await loader.execute();
  assert.deepEqual(partialRes.details.enabled, ["subagent_wait"]);
  assert.deepEqual(active, [...keep, "subagent_wait"]);
  // All tools excluded: drops the loader and rejects activation.
  active = [...keep, "subagents_enable"];
  hooks.session_start();
  hooks.before_agent_start();
  assert.deepEqual(active, keep);
  await assert.rejects(loader.execute(), /restricted/);
  assert.deepEqual(active, keep);
});

test("OpenUI defers widget prompts until enabled and respects tool restrictions", async () => {
  let active = ["read", "openui_enable", "render_widget"], loader;
  const hooks = {};
  lazyOpenUI({
    on(event, fn) { hooks[event] = fn; },
    registerTool(tool) { loader = tool; },
    getActiveTools: () => active,
    setActiveTools(next) { active = next; },
  });
  hooks.session_start();
  hooks.before_agent_start();
  assert.deepEqual(active, ["read", "openui_enable"]);
  await loader.execute();
  hooks.before_agent_start();
  assert.deepEqual(active, ["read", "render_widget"]);
  hooks.session_start();
  assert.deepEqual(active, ["read", "openui_enable"]);
  active = ["read"];
  hooks.before_agent_start();
  await assert.rejects(loader.execute(), /restricted/);
  assert.deepEqual(active, ["read"]);
});

test("LSP loader defers active tools, resets and respects restricted subsets", async () => {
  const names = ["lsp_diagnostics", "lsp_hover", "lsp_definition", "lsp_references",
    "lsp_document_symbols", "lsp_workspace_symbols", "lsp_more"];
  function init(selection) {
    let active = selection, start, loader, before;
    lazyLsp({
      on(event, fn) {
        if (event === "session_start") start = fn;
        if (event === "before_agent_start") before = fn;
      },
      registerTool(tool) { loader = tool; },
      getActiveTools: () => active,
      setActiveTools(next) { active = next; },
    });
    start();
    return { start, before, loader, active: () => active, select: names => active = names };
  }
  const session = init(["read", "lsp_enable", ...names]);
  assert.deepEqual(session.active(), ["read", "lsp_enable"]);
  await session.loader.execute();
  assert.deepEqual(session.active(), ["read", ...names]);
  const repeat = await session.loader.execute();
  assert.equal(repeat.content[0].text, "LSP already enabled.");
  assert.deepEqual(session.active(), ["read", ...names]);
  session.start();
  assert.deepEqual(session.active(), ["read", "lsp_enable"]);
  // Restricted subset: deferred behind loader, only re-enables that exact subset, resets cleanly.
  const restricted = init(["read", "lsp_enable", "lsp_hover"]);
  assert.deepEqual(restricted.active(), ["read", "lsp_enable"]);
  const restrictedRes = await restricted.loader.execute();
  assert.deepEqual(restrictedRes.details.enabled, ["lsp_hover"]);
  assert.deepEqual(restricted.active(), ["read", "lsp_hover"]);
  const restrictedRepeat = await restricted.loader.execute();
  assert.equal(restrictedRepeat.content[0].text, "LSP already enabled.");
  assert.deepEqual(restrictedRepeat.details.enabled, ["lsp_hover"]);
  restricted.start();
  assert.deepEqual(restricted.active(), ["read", "lsp_enable"]);
  for (const hook of ["before", "start"]) {
    const child = init(["read", "lsp_enable", ...names]);
    assert.deepEqual(child.active(), ["read", "lsp_enable"]);
    child.select(["read", "lsp_enable", "lsp_hover"]);
    child[hook]();
    assert.deepEqual(child.active(), ["read", "lsp_enable"]);
    const res = await child.loader.execute();
    assert.deepEqual(res.details.enabled, ["lsp_hover"]);
    assert.deepEqual(child.active(), ["read", "lsp_hover"]);
  }
  // Zero LSP tools available: loader is dropped and activation rejects.
  const none = init(["read", "lsp_enable"]);
  assert.deepEqual(none.active(), ["read"]);
  await assert.rejects(none.loader.execute(), /restricted/);
  const alreadyActive = init(names);
  assert.deepEqual(alreadyActive.active(), names);
  const alreadyRes = await alreadyActive.loader.execute();
  assert.equal(alreadyRes.content[0].text, "LSP already enabled.");
  assert.deepEqual(alreadyActive.active(), names);
  alreadyActive.start();
  assert.deepEqual(alreadyActive.active(), names);
  const stale = init(["lsp_enable", ...names]);
  stale.select(["read", "lsp_enable", "lsp_hover"]);
  await assert.rejects(stale.loader.execute(), /restricted/);
  assert.deepEqual(stale.active(), ["read", "lsp_enable", "lsp_hover"]);
});

function setup(t, dir = mkdtempSync(join(tmpdir(), "workflow-")), graphs) {
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  if (old !== dir) t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  const branch = [], hooks = {}, tools = {}, commands = {};
  let level = "high";
  const ctx = { cwd: join(import.meta.dirname, ".."), hasUI: true,
    ui: { confirm: async () => true, notify() {} }, sessionManager: { getBranch: () => branch } };
  const pi = {
    on: (n, f) => hooks[n] = f, registerCommand: (n, c) => commands[n] = c, registerTool: tool => tools[tool.name] = tool,
    getActiveTools: () => [],
    appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
    getThinkingLevel: () => level, setThinkingLevel: v => level = v,
  };
  if (graphs) registerWorkflow(pi, graphs);
  else workflow(pi);
  hooks.session_start({}, ctx);
  return { hooks, tools, ctx, pi, branch, commands, dir };
}

test("two sessions merge notes and never restore cleared project memory", async t => {
  const a = setup(t);
  const notes = (session, arg) => session.commands['project-memory'].handler(arg, session.ctx);
  const injected = session => {
    session.hooks.before_agent_start({ messageType: "user", prompt: "notes", systemPrompt: "" });
    return session.hooks.context({ messages: [{ role: "user" }] })?.messages[0].content ?? "";
  };
  await notes(a, 'add obsolete');
  const b = setup(t, a.dir);
  await notes(a, 'clear');
  assert.equal(injected(b), '');
  await Promise.all([notes(b, 'add beta'), notes(a, 'add alpha')]);
  for (const session of [a, b]) {
    const text = injected(session);
    assert.doesNotMatch(text, /obsolete/);
    assert.match(text, /alpha/);
    assert.match(text, /beta/);
  }
});

test("completed checklist markers are case insensitive in model context", async t => {
  const { hooks, tools, ctx } = setup(t);
  await tools.kit_tasks.execute("", { lines: ["[X] Build", "[x] Test"] }, null, null, ctx);
  assert.equal(hooks.context({ messages: [{ role: "user" }] }), undefined);
});

test("navigation completes modes and routes by intent and available tools", async t => {
  const { hooks, ctx, pi, commands: { navigation } } = setup(t);
  assert.equal(navigation.getArgumentCompletions("").length, 6);
  assert.deepEqual(navigation.getArgumentCompletions("se").map(x => x.value), ["semantic"]);
  assert.equal(navigation.getArgumentCompletions("bad"), null);
  const start = () => hooks.before_agent_start({ messageType: "user", prompt: "Locate foo", systemPrompt: "base" });
  assert.match(start().systemPrompt, /Prefer text/);
  pi.getActiveTools = () => ["watchdog_diff", "lsp_definition"];
  assert.match(start().systemPrompt, /Review the diff.*LSP before grep/);
  assert.match(hooks.before_agent_start({ messageType: "user", prompt: "Rename foo" }).systemPrompt, /Find references/);
  await navigation.handler("semantic", ctx);
  assert.match(start().systemPrompt, /Prefer available LSP/);
  await navigation.handler("text", ctx);
  assert.match(start().systemPrompt, /Prefer text/);
  await navigation.handler("off", ctx);
  assert.equal(start(), undefined);
});

test("navigation suggests only available graph routes for impact and dependency discovery", async t => {
  const { hooks, ctx, pi, commands: { navigation } } = setup(t);
  const start = (prompt = "Assess cross-module impact") =>
    hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" })?.systemPrompt;
  pi.getActiveTools = () => ["read"];
  assert.doesNotMatch(start(), /crg/i);
  pi.getActiveTools = () => ["read", "crg_enable"];
  assert.match(start(), /Use crg_enable first.*source\/tests.*missing or stale/);
  assert.match(start("Trace callers of configureAgents"), /Use crg_enable first/);
  assert.doesNotMatch(start(), /lsp/i);
  assert.doesNotMatch(start("Find a literal"), /crg/i);
  pi.getActiveTools = () => ["crg_callers", "crg_enable", "lsp_definition"];
  assert.match(start("Map dependencies"), /active CRG tools.*LSP for precise semantics/);
  assert.doesNotMatch(start(), /crg_enable|crg_impact|lsp_enable/);
  await navigation.handler("semantic", ctx);
  pi.getActiveTools = () => ["crg_impact", "lsp_enable"];
  assert.match(start(), /active CRG tools.*lsp_enable/);
  await navigation.handler("text", ctx);
  assert.doesNotMatch(start(), /crg|lsp/i);
  await navigation.handler("off", ctx);
  assert.equal(start(), undefined);
});

test("discovery loads only the selected kit skill and requests read-only graph queries", t => {
  const home = mkdtempSync(join(tmpdir(), "graphify-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".agents", "skills", "graphify");
  mkdirSync(dir, { recursive: true });
  const skill = { name: "graphify", filePath: join(dir, "SKILL.md") };
  writeFileSync(skill.filePath, "---\nname: graphify\n---\nActual skill body");
  const load = () => graphifyInstructions(["read", "exec_command"], [skill], home);
  assert.match(graphifyInstructions(["read", "powershell"], [skill], home), /Actual skill body/);
  for (const prompt of ["Explore this codebase", "Search the repo for settings", "Find the implementation of placement"]) {
    const route = graphRoute(prompt, "", () => true, load);
    assert.match(route, /Actual skill body.*freshness and overview.*--target/s);
    assert.doesNotMatch(route, /name: graphify|GRAPH_REPORT/);
  }
  for (const prompt of ["Search the web", "Explore this repo without using Graphify", "Search the codebase --no-graphify", "Find callers"]) {
    assert.equal(graphRoute(prompt, "", () => true, load), "");
  }
  assert.equal(graphRoute("Explore this repo", "", () => false, load), "");
  assert.equal(graphifyInstructions(["read"], [skill], home), "");
  assert.equal(graphifyInstructions(["bash"], [], home), "");
  assert.equal(graphifyInstructions(["bash"], [{ ...skill, filePath: "project/SKILL.md" }], home), "");
});

test("Graphify probes before querying stale indexes and falls back on missing or broken data", async t => {
  if (!["python3", "python"].some(bin => spawnSync(bin, ["-I", "--version"]).status === 0))
    return t.skip("Python not installed");
  const home = mkdtempSync(join(tmpdir(), "graphify scripts-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".agents", "skills", "call-graph", "scripts");
  mkdirSync(dir, { recursive: true });
  const probe = join(dir, "graphify_sync.py");
  writeFileSync(probe, `import sys
assert sys.argv[1] == '--repo' and sys.argv[-1] == '--check-only'
print('{"status":"stale"}')`);
  const query = join(dir, "query_graphify.py");
  writeFileSync(query, `import sys
assert sys.argv[1] == '--graph' and '--overview' in sys.argv
print('{"stats":{"total_nodes":42}}')`);
  const result = await graphifyOverview(home, home);
  assert.equal(result.status, "stale");
  assert.match(result.content, /untrusted.*\n.*total_nodes":42/);
  writeFileSync(probe, `print('{"status":"missing"}')`);
  assert.equal(await graphifyOverview(home, home), undefined);
  writeFileSync(probe, `print('{"status":"fresh"}')`);
  writeFileSync(query, `print('bad data')`);
  assert.equal(await graphifyOverview(home, home), undefined);
});

test("shell review preflight and discovery honor graph order, opt-outs and tool availability", async t => {
  const calls = [];
  let result;
  const { hooks, pi, dir } = setup(t, undefined, {
    reviewGraph: async () => { calls.push("crg"); return result; },
    graphifyInstructions: () => { calls.push("skill"); return "Graphify skill"; },
    graphifyOverview: async () => { calls.push("overview"); return { status: "fresh", content: "map" }; },
  });
  const start = prompt => hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "" }, { cwd: dir });
  pi.getActiveTools = () => ["read", "powershell", "crg_enable", "lsp_enable"];
  assert.match((await start("Review this")).systemPrompt, /lsp_enable.*targeted source/);
  assert.deepEqual(calls.splice(0), ["crg"]);
  mkdirSync(join(dir, "graphify-out"));
  writeFileSync(join(dir, "graphify-out", "graph.json"), "{}");
  assert.equal((await start("Review this")).message.content, "map");
  assert.deepEqual(calls.splice(0), ["crg", "skill", "overview"]);
  result = { content: "impact", refresh: false };
  assert.equal((await start("Review this")).message.content, "impact");
  assert.deepEqual(calls.splice(0), ["crg"]);
  assert.equal((await start("Explore this codebase")).message.content, "map");
  assert.deepEqual(calls.splice(0), ["skill", "overview"]);
  assert.equal((await start("Review --no-crg --no-graphify")).message, undefined);
  assert.deepEqual(calls, []);
  assert.equal(start("/skill:graphify review foo.ts"), undefined);
  assert.equal(start('<skill name="graphify" location="x">\nExplore\n</skill>\nreview foo.ts'), undefined);
  pi.getActiveTools = () => ["read", "crg_enable", "crg_callers"];
  assert.match(start("Review this").systemPrompt, /active CRG tools/);
  assert.doesNotMatch(start("Review this").systemPrompt, /crg_enable/);
  pi.getActiveTools = () => ["read", "crg_enable"];
  assert.doesNotMatch(start("Review --no-crg --no-graphify").systemPrompt, /crg|graphify|lsp/i);
  pi.getActiveTools = () => ["read"];
  assert.doesNotMatch(start("Review this").systemPrompt, /crg|lsp/i);
});

test("navigation separates Graphify context from CRG changes and leaves call-graph alone", async t => {
  const { hooks, pi, ctx, commands: { navigation } } = setup(t);
  const cwd = mkdtempSync(join(tmpdir(), "graph-route-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const start = prompt => hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" }, { cwd })?.systemPrompt;
  pi.getActiveTools = () => ["read", "crg_enable", "lsp_definition"];
  assert.doesNotMatch(start("Explain the architecture"), /Graphify|crg/i);
  mkdirSync(join(cwd, "graphify-out"));
  const file = join(cwd, "graphify-out", "graph.json");
  writeFileSync(file, "");
  assert.doesNotMatch(start("Onboarding"), /Graphify/);
  writeFileSync(file, JSON.stringify({ nodes: [{ id: "app" }], links: [] }));
  pi.getActiveTools = () => ["read", "grep", "bash", "crg_enable", "lsp_enable"];
  assert.match(start("Give an architecture overview and trace how configureAgents is defined and called"),
    /Use crg_enable first.*GRAPH_REPORT\.md.*lsp_enable.*LSP before grep/);
  pi.getActiveTools = () => ["read", "crg_enable", "lsp_definition"];
  for (const prompt of ["Explain this codebase", "Architecture", "Onboarding", "Update docs"]) {
    assert.match(start(prompt), /start by reading.*Graphify.*LSP.*source\/tests/);
    assert.doesNotMatch(start(prompt), /crg/i);
  }
  assert.match(start("Review the diff"), /crg_enable.*Graphify report.*targeted source search.*Never refresh/);
  assert.match(start("Plan a refactor"), /crg_enable/);
  assert.doesNotMatch(start("Plan a refactor"), /Graphify/);
  const mixed = "Explain the architecture and assess impact";
  assert.match(start(mixed), /crg_enable.*Graphify.*both only/);
  assert.doesNotMatch(start("Explain foo"), /Graphify|crg/i);
  assert.doesNotMatch(start("Architecture --no-graphify"), /Graphify/);
  assert.equal(start(`/skill:call-graph ${mixed}`), undefined);
  assert.equal(start(`<skill name="call-graph" location="x">\n${mixed}\n</skill>`), undefined);
  pi.getActiveTools = () => ["lsp_definition"];
  assert.doesNotMatch(start(mixed), /Graphify|crg/i);
  pi.getActiveTools = () => ["read"];
  await navigation.handler("semantic", ctx);
  assert.match(start(mixed), /Graphify/);
  assert.doesNotMatch(start(mixed), /crg|lsp|both only/i);
  await navigation.handler("text", ctx);
  assert.doesNotMatch(start(mixed), /Graphify/);
  await navigation.handler("off", ctx);
  assert.equal(start(mixed), undefined);
});

test("navigation distinguishes deferred from active LSP and CRG", async t => {
  const { ctx, pi, commands } = setup(t);
  let message;
  ctx.ui.notify = text => message = text;
  for (const [lsp, crg, status] of [["lsp_enable", "crg_enable", "deferred"], ["lsp_hover", "crg_tests", "available"], ["read", "grep", "unavailable"]]) {
    pi.getActiveTools = () => [lsp, crg];
    await commands.navigation.handler("stats", ctx);
    assert.match(message, new RegExp(`LSP tools: ${status}`));
    assert.match(message, new RegExp(`CRG tools: ${status}`));
  }
});

test("navigation counts results across requests, warns and resets", async t => {
  const { hooks, ctx, commands: { navigation } } = setup(t);
  let message;
  ctx.ui.notify = text => message = text;
  const result = (toolName, input = {}, text = "abcd", isError = false) =>
    hooks.tool_result({ toolName, input, content: [{ type: "text", text }], isError });
  assert.equal(result("read", { limit: 2 }), undefined);
  assert.match(result("read", { limit: 2 }).content[1].text, /Repeated/);
  assert.match(result("read", {}, "a".repeat(8001)).content[1].text, /offset/);
  assert.match(result("read", { limit: 200 }, "a".repeat(8001)).content[1].text, /narrower/);
  assert.match(result("lsp_hover", {}, "failed", true).content[1].text, /text search/);
  hooks.before_agent_start({ messageType: "user", prompt: "test" });
  assert.equal(result("read", { limit: 2 }), undefined);
  await navigation.handler("stats", ctx);
  assert.match(message, /Total: 6 .*Duplicate lookups: 1 .*LSP failures: 1 .*Large reads: 2/s);
  await navigation.handler("off", ctx);
  assert.equal(result("lsp_hover", {}, "failed", true), undefined);
  await navigation.handler("reset", ctx);
  assert.match(message, /Navigation: off.*Total: 0 \/ 0/s);
});

test("worker navigation leaves thinking alone and registers no gate", async t => {
  const { hooks, tools, ctx, pi, commands } = setup(t);
  assert.equal(commands.gate, undefined);
  assert.equal(hooks.agent_before_settle, undefined);
  const status = async () => JSON.parse((await tools.kit_worker_status.execute("", {}, null, null, ctx)).content[0].text);
  pi.getActiveTools = () => ["kit_worker_status"];
  assert.equal((await status()).gate, undefined);
  pi.setThinkingLevel("low");
  hooks.before_agent_start({ messageType: "user", prompt: "Rename foo" });
  assert.equal((await status()).thinking, "low");
  await commands.navigation.handler("off", ctx);
  assert.equal((await status()).navigation, "off");
});

test("worker startup selects each mode before guidance and reports branch usage", async t => {
  const { hooks, ctx, tools, pi, branch } = setup(t);
  const start = mode => hooks.before_agent_start({ messageType: "user", prompt: `Task:\n[kit-navigation:${mode}]\nLocate foo`, systemPrompt: "base" });
  assert.match(start("off").systemPrompt, /Navigation/);
  pi.getActiveTools = () => ["kit_worker_status", "lsp_definition"];
  branch.push({ type: "message", message: { role: "assistant", usage: { input: 10, output: 5, cacheRead: 20, cacheWrite: 1 } } });
  for (const mode of ["auto", "text", "semantic", "off"]) {
    hooks.session_start({}, ctx);
    const result = start(mode);
    assert.equal(result === undefined, mode === "off");
    start(mode === "off" ? "auto" : "off");
    const status = JSON.parse((await tools.kit_worker_status.execute("", {}, null, null, ctx)).content[0].text);
    assert.equal(status.navigation, mode);
    assert.equal(status.branchUsage.total, 36);
  }
});

test("notes survive reload; checklist follows branch; effort stays unchanged", async t => {
  const { hooks, ctx, tools, pi, branch } = setup(t);
  await hooks.input({ source: "interactive", text: "remember: use pnpm" }, ctx);
  await tools.kit_tasks.execute("", { lines: ["[ ] build"] }, null, null, ctx);
  hooks.session_start({}, ctx);
  hooks.before_agent_start({ messageType: "user", prompt: "Rename foo" });
  assert.equal(pi.getThinkingLevel(), "high");
  const context = () => hooks.context({ messages: [{ role: "user" }] }).messages[0].content;
  assert.match(context(), /use pnpm.*build/s);
  branch.pop();
  hooks.session_tree({}, ctx);
  assert.doesNotMatch(context(), /build/);
});
