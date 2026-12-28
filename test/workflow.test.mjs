import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import parentCompaction from "../resources/extensions/parent-compaction.ts";
import { graphifyInstructions, graphifyOverview, graphRoute } from "../resources/extensions/lib/graph-intent.ts";
import { navigationPolicy, trimMainIndex, trimSystemPrompt } from "../resources/extensions/lib/navigation.ts";
import { spawnSync } from "node:child_process";
import { createMockPi } from "./pi-extension-harness.mjs";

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
const { default: crgExtension } = await import("../resources/extensions/crg.ts");
stub.deregister();

test("crg extension registers tools statically only in child sessions", () => {
  const original = process.env;
  const crgTools = ["crg_search", "crg_callers", "crg_callees", "crg_impact", "crg_tests", "crg_architecture"];
  const runExtension = (ext, env = {}) => {
    const hooks = {}, tools = {};
    let active = ["read", "lsp_hover"];
    process.env = { ...original };
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENTS_HERDR_BRIDGE;
    delete process.env.KIT_HC_CHILD;
    Object.assign(process.env, env);
    try {
      ext({
        on(event, fn) { (hooks[event] ??= []).push(fn); },
        registerTool(tool) { tools[tool.name] = tool; },
        getActiveTools: () => active,
        setActiveTools(next) { active = next; },
      });
    } finally {
      process.env = original;
    }
    return { hooks, tools, active };
  };
  const mainCrg = runExtension(crgExtension);
  assert.deepEqual(Object.keys(mainCrg.tools), []);
  assert.deepEqual(Object.keys(mainCrg.hooks), []);
  assert.deepEqual(mainCrg.active, ["read", "lsp_hover"]);
  for (const flag of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD"]) {
    const childCrg = runExtension(crgExtension, { [flag]: "1" });
    assert.deepEqual(Object.keys(childCrg.tools).sort(), [...crgTools].sort());
    assert.equal(childCrg.tools.crg_enable, undefined);
    assert.deepEqual(Object.keys(childCrg.hooks), ["session_start", "before_agent_start"]);
    assert.deepEqual(childCrg.active, ["read", "lsp_hover"]);
  }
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
    ui: { confirm: async () => true, notify() {} }, sessionManager: {
      getBranch: () => branch,
      buildContextEntries: () => branch.slice(branch.findLastIndex(e => e.type === "compaction") + 1),
    } };
  const mock = createMockPi();
  const pi = {
    ...mock.pi,
    on: (n, f) => { hooks[n] = f; return mock.pi.on(n, f); },
    registerCommand: (n, c) => commands[n] = c, registerTool: tool => tools[tool.name] = tool,
    getActiveTools: () => [],
    appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
    getThinkingLevel: () => level, setThinkingLevel: v => level = v,
  };
  if (graphs) registerWorkflow(pi, graphs);
  else workflow(pi);
  hooks.session_start({}, ctx);
  async function startRun(prompt) {
    // Pi records the starting user message, then each before_agent_start message.
    const messages = [];
    const event = { messageType: "user", prompt, systemPrompt: "" };
    for (const handler of mock.eventHandlers.get("before_agent_start")) {
      const result = await handler(event, ctx);
      if (result?.systemPrompt !== undefined) event.systemPrompt = result.systemPrompt;
      if (result?.message) {
        const message = { role: "custom", ...result.message };
        messages.push(message);
      }
    }
    branch.push({ type: "message", message: { role: "user", content: prompt } });
    for (const { role, ...message } of messages) branch.push({ type: "custom_message", ...message });
    return messages;
  }
  function modelMessages() {
    const messages = branch.flatMap(entry => {
      if (entry.type === "message") return [entry.message];
      if (entry.type === "custom_message") {
        const { type: _, ...message } = entry;
        return [{ role: "custom", ...message }];
      }
      return [];
    });
    return hooks.context?.({ messages }, ctx)?.messages ?? messages;
  }
  return { hooks, tools, ctx, pi, branch, commands, dir, startRun, modelMessages };
}

test("two sessions merge notes and never restore cleared project memory", async t => {
  const a = setup(t);
  const notes = (session, arg) => session.commands['project-memory'].handler(arg, session.ctx);
  const injected = async session => {
    assert.deepEqual(await session.startRun("notes"), [], "project notes must not be recorded");
    return session.modelMessages().find(message => message.customType === "kit-context")?.content ?? "";
  };
  await notes(a, 'add obsolete');
  const b = setup(t, a.dir);
  await notes(a, 'clear');
  assert.equal(await injected(b), '');
  await Promise.all([notes(b, 'add beta'), notes(a, 'add alpha')]);
  for (const session of [a, b]) {
    const text = await injected(session);
    assert.doesNotMatch(text, /obsolete/);
    assert.match(text, /alpha/);
    assert.match(text, /beta/);
  }
});

test("kit_tasks keeps model-bound history unchanged within and across user runs", async t => {
  const { tools, ctx, branch, startRun, modelMessages } = setup(t);
  const update = lines => tools.kit_tasks.execute("tasks", { lines }, null, null, ctx);
  await update(["[ ] Build", "[X] Earlier"]);
  const [snapshot] = await startRun("Finish the project");
  assert.equal(snapshot.display, false);
  assert.match(snapshot.content, /Open tasks .*:\n\[ \] Build/);
  assert.doesNotMatch(snapshot.content, /Earlier/);
  const before = structuredClone(modelMessages());

  const result = await update(["[x] Build", "[>] Test"]);
  branch.push(
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tasks", name: "kit_tasks", arguments: { lines: ["[x] Build", "[>] Test"] } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "tasks", toolName: "kit_tasks", ...result } },
  );
  const after = structuredClone(modelMessages());
  assert.deepEqual(after.slice(0, before.length), before);
  assert.equal(after.length, before.length + 2);
  const [next] = await startRun("Continue");
  assert.match(next.content, /Open tasks .*:\n\[>\] Test/);
  assert.doesNotMatch(next.content, /Build/);
  assert.deepEqual(modelMessages().slice(0, after.length), after);
  assert.deepEqual(await startRun("Continue again"), [], "unchanged checklist needs no new snapshot");

  await update(["[X] Build", "[x] Test"]);
  const [completed] = await startRun("Verify completion");
  assert.match(completed.content, /Open tasks .*:\nNone$/);
  assert.doesNotMatch(completed.content, /Build|Test/);
});

test("checklist snapshots restore open tasks after compaction without redundant empty notices", async t => {
  const { tools, ctx, branch, startRun, commands } = setup(t);
  const update = lines => tools.kit_tasks.execute("tasks", { lines }, null, null, ctx);
  await startRun("Build");
  await update(["[ ] Build"]);
  await update(["[X] Build"]);
  assert.deepEqual(await startRun("Done"), []);
  await commands.checklist.handler("clear", ctx);
  assert.deepEqual(await startRun("Continue"), []);
  await update(["[ ] Test"]);
  const [snapshot] = await startRun("Test");
  assert.match(snapshot.content, /Test/);
  branch.push({ type: "compaction" });
  assert.deepEqual(await startRun("Resume"), [snapshot]);
  await update(["[x] Test"]);
  branch.push({ type: "compaction" });
  assert.deepEqual(await startRun("Done"), []);
});

test("workflow leaves main tools in Pi order across session starts and excludes OpenUI from children", t => {
  const { hooks, ctx, pi } = setup(t);
  const lifecycle = ["subagent", "subagent_status", "subagent_wait", "subagent_steer", "subagent_resume", "subagent_stop", "subagent_reply"];
  const optional = ["lsp_document_symbols", "lsp_workspace_symbols", "kit_tasks"];
  let active = [...lifecycle, "contact_supervisor", "subagent_agents", "subagent_workflow", "lsp_more", "render_widget", ...optional];
  pi.getActiveTools = () => active;
  pi.setActiveTools = names => { active = names; };
  const original = process.env;
  process.env = { ...original };
  t.after(() => { process.env = original; });
  for (const name of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD"]) delete process.env[name];
  active.push("graphify_overview", "crg_impact", "lsp_definition");
  const initial = [...lifecycle, "subagent_agents", "subagent_workflow", "render_widget", "kit_tasks", "graphify_overview"];
  const event = { messageType: "user", prompt: "hello", systemPrompt: "Intro\n\n<tools>\n- read: Read file contents\n\nAdditional tools may be available.\n</tools>\n\nRules" };
  for (const reason of ["startup", "reload", "resume", "fork"]) {
    hooks.session_start({ reason }, ctx);
    active.push("subagent_schedule", "subagent_mission", "subagent_watchdog");
    assert.match(hooks.before_agent_start(event, ctx).systemPrompt, /^Intro\n\nRules/);
    hooks.before_agent_start(event, ctx);
    assert.deepEqual(active, initial, reason);
  }
  const childTools = ["read", "contact_supervisor", "lsp_more", ...optional];
  for (const name of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD"]) {
    process.env[name] = "1";
    active = [...childTools, "render_widget", "openui_draw"];
    hooks.session_start({ reason: "fork" }, ctx);
    hooks.before_agent_start(event, ctx);
    assert.deepEqual(active, childTools, name);
    delete process.env[name];
  }
});

test("main trims stock Pi tool indexes but preserves custom entries", () => {
  for (const shell of ["bash", "powershell"]) {
    const entries = ["read", shell, "edit", "write", "grep", "find", "ls"]
      .map(name => `- ${name}: description`).join("\n");
    const prompt = `<tools>\n${entries}\n\nAdditional tools may be available.\n</tools>\n\nRules`;
    assert.equal(trimMainIndex(prompt), "Rules");
    const custom = prompt.replace("- ls:", "- custom_search:");
    assert.equal(trimMainIndex(custom), custom);
  }
});

const LSP_ADAPTER_PARAGRAPH = "LSP integration: read-only LSP tools are available for diagnostics, hover/type info, definitions, references, document symbols, and workspace symbol search. Prefer these tools when semantic code understanding would reduce guesswork; they use 1-based line/column inputs and do not mutate files. For hover, definition, and references, place the column on the identifier token itself. When an LSP result says \"More available\" and includes a resultId, use lsp_more only if you need the next sequential page; re-run the original LSP query if the resultId is missing or expired.";
const NATIVE_DOCS_PARAGRAPH = `<docs>
Pi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: /opt/pi/README.md
- Additional docs: /opt/pi/docs
- Examples: /opt/pi/examples (extensions, custom tools, SDK)
- Before implementing harness changes, read the relevant docs and examples in full, following related cross-references.
</docs>`;

test("trimSystemPrompt strips only native docs and adapter LSP paragraphs, keeping other text byte-for-byte", () => {
  const rules = "<rules>\n- Keep markdown examples:\n\n```md\n<docs>\nuser guide\n</docs>\n```\n\n\n- Be concise.\n</rules>";
  const project = "Project-specific instructions and guidelines:\n\n<project_instructions path=\"AGENTS.md\">\nLSP integration: our team notes live in docs/lsp.md.\n\n\nKeep  spacing.\n</project_instructions>";
  const prompt = ["You are a coding assistant.", rules, NATIVE_DOCS_PARAGRAPH, project, "<cwd>\n/repo\n</cwd>", LSP_ADAPTER_PARAGRAPH].join("\n\n");
  const expected = ["You are a coding assistant.", rules, project, "<cwd>\n/repo\n</cwd>"].join("\n\n");
  assert.equal(trimSystemPrompt(prompt), expected);
});

test("trimSystemPrompt returns the same string when no generated block is present", () => {
  const lookalikes = [
    "Team note:\n<docs>\nPi documentation (read only when asked)\n</docs>",
    "Docs example: <docs>short</docs> stays inline.",
    "LSP integration: our own rule. Do not remove this paragraph.",
    "Mention LSP integration: read-only LSP tools are available for diagnostics in prose, not as a block.\n\nNext paragraph.",
    "Spacing kept.\n\n\n\nAfter blank lines.\n",
  ].join("\n\n");
  assert.equal(trimSystemPrompt(lookalikes), lookalikes);
  assert.equal(trimSystemPrompt(undefined), "");
});

test("trimSystemPrompt removes a generated block at the start or end without leaving stray separators", () => {
  assert.equal(trimSystemPrompt(`${NATIVE_DOCS_PARAGRAPH}\n\nbody`), "body");
  assert.equal(trimSystemPrompt(`body\n\n${LSP_ADAPTER_PARAGRAPH}`), "body");
  assert.equal(trimSystemPrompt(`${NATIVE_DOCS_PARAGRAPH}\n\n${LSP_ADAPTER_PARAGRAPH}`), "");
});

test("navigation completes modes and emits static routing policy by session type", async t => {
  const { hooks, ctx, pi, commands: { navigation } } = setup(t);
  assert.equal(navigation.getArgumentCompletions("").length, 6);
  assert.deepEqual(navigation.getArgumentCompletions("se").map(x => x.value), ["semantic"]);
  assert.equal(navigation.getArgumentCompletions("bad"), null);
  const start = () => hooks.before_agent_start({ messageType: "user", prompt: "Locate foo", systemPrompt: "base" });
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original };
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENTS_HERDR_BRIDGE;
  delete process.env.KIT_HC_CHILD;
  assert.equal(start().systemPrompt, `base\n\n${navigationPolicy(false, "auto")}`);
  pi.getActiveTools = () => ["read", "subagent", "render_widget", "lsp_definition", "bash"];
  const main = start().systemPrompt;
  assert.doesNotMatch(main, /graphify_overview/);
  const standardTools = pi.getActiveTools();
  pi.getActiveTools = () => [...standardTools, "graphify_overview"];
  const graphMain = start().systemPrompt;
  assert.equal(graphMain, main);
  assert.equal(hooks.before_agent_start({ messageType: "user", prompt: "Explore this codebase and find the entry point", systemPrompt: "base" }, ctx).systemPrompt, graphMain);
  pi.getActiveTools = () => standardTools;
  assert.match(main, /researcher.*scout.*worker.*reviewer/);
  assert.doesNotMatch(main, /_enable/);
  for (const prompt of ["Review the diff", "Explore this codebase", "Search the web"]) {
    const result = await hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" }, ctx);
    assert.equal(result.systemPrompt, main);
    assert.equal(result.message, undefined);
  }
  for (const prompt of ["/skill:call-graph", '<skill name="graphify">']) {
    assert.equal(hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" }, ctx).systemPrompt, main);
  }
  await navigation.handler("off", ctx);
  assert.equal(start(), undefined);
  await navigation.handler("auto", ctx);
  pi.getActiveTools = () => ["watchdog_diff", "lsp_definition"];
  assert.equal(start().systemPrompt, `base\n\n${navigationPolicy(false, "auto")}`);
  process.env.PI_SUBAGENT_CHILD = "1";
  assert.equal(start().systemPrompt, `base\n\n${navigationPolicy(true, "auto")}`);
  await navigation.handler("semantic", ctx);
  assert.equal(start().systemPrompt, `base\n\n${navigationPolicy(true, "semantic")}`);
  await navigation.handler("text", ctx);
  assert.equal(start().systemPrompt, `base\n\n${navigationPolicy(true, "text")}`);
  await navigation.handler("off", ctx);
  assert.equal(start(), undefined);
});

test("navigation stays static across tool selections and respects off mode", async t => {
  const original = process.env;
  process.env = { ...original, PI_SUBAGENT_CHILD: "1" };
  t.after(() => { process.env = original; });
  const { hooks, ctx, pi, commands: { navigation } } = setup(t);
  const start = (prompt = "Assess cross-module impact") =>
    hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" })?.systemPrompt;
  pi.getActiveTools = () => ["read"];
  const baseline = start();
  assert.match(baseline, /^base\n\nRouting:/);
  pi.getActiveTools = () => ["read", "crg_callers", "lsp_definition"];
  assert.equal(start("Map dependencies"), baseline);
  await navigation.handler("semantic", ctx);
  assert.equal(start(), `base\n\n${navigationPolicy(true, "semantic")}`);
  await navigation.handler("text", ctx);
  assert.equal(start(), `base\n\n${navigationPolicy(true, "text")}`);
  await navigation.handler("off", ctx);
  assert.equal(start(), undefined);
});

test("web-only child does not receive code navigation or graph guidance", t => {
  const original = process.env;
  process.env = { ...original, PI_SUBAGENT_CHILD: "1" };
  t.after(() => { process.env = original; });
  const { hooks, ctx, pi } = setup(t);
  pi.getActiveTools = () => ["read", "web_search", "fetch_content", "source_check", "contact_supervisor"];
  const start = systemPrompt => hooks.before_agent_start({ messageType: "user", prompt: "Review the evidence", systemPrompt }, ctx);
  assert.equal(start("Web specialist"), undefined);
  assert.deepEqual(start(`Web specialist\n\n${LSP_ADAPTER_PARAGRAPH}`), { systemPrompt: "Web specialist" });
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
  pi.getActiveTools = () => ["read", "powershell", "crg_impact", "graphify_overview"];
  assert.match((await start("Review this")).systemPrompt, /No usable review graph\. Use targeted source search/);
  assert.deepEqual(calls.splice(0), ["crg"]);
  mkdirSync(join(dir, "graphify-out"));
  writeFileSync(join(dir, "graphify-out", "graph.json"), "{}");
  assert.equal((await start("Review this")).message.content, "map");
  assert.deepEqual(calls.splice(0), ["crg", "skill", "overview"]);
  result = { content: "impact", refresh: false };
  const crgReview = await start("Review this");
  assert.equal(crgReview.message.content, "impact");
  assert.match(crgReview.systemPrompt, /CRG results first.*targeted source search/);
  assert.doesNotMatch(crgReview.systemPrompt, /Graphify/);
  assert.deepEqual(calls.splice(0), ["crg"]);
  assert.match((await start("Explore this codebase")).message.content, /skill[\s\S]*\n\nmap$/i);
  assert.deepEqual(calls.splice(0), ["skill", "overview"]);
  assert.equal((await start("Review --no-crg --no-graphify")).message, undefined);
  assert.deepEqual(calls, []);
  assert.equal(start("/skill:graphify review foo.ts"), undefined);
  assert.equal(start('<skill name="graphify" location="x">\nExplore\n</skill>\nreview foo.ts'), undefined);
  pi.getActiveTools = () => ["read", "crg_callers"];
  assert.match(start("Review this").systemPrompt, /Use CRG tools, then targeted source search/);
  assert.equal(start("Explore this codebase").message, undefined);
  assert.deepEqual(calls, []);
  pi.getActiveTools = () => ["read"];
  assert.match(start("Review --no-crg --no-graphify").systemPrompt, /Use targeted source search/);
});

test("restricted review keeps Graphify and CRG order and leaves call-graph alone", async t => {
  const { hooks, pi, ctx, commands: { navigation } } = setup(t);
  const cwd = mkdtempSync(join(tmpdir(), "graph-route-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const start = prompt => hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" }, { cwd })?.systemPrompt;
  pi.getActiveTools = () => ["read", "crg_callers", "lsp_definition"];
  assert.doesNotMatch(start("Explain the architecture"), /Graphify/i);
  mkdirSync(join(cwd, "graphify-out"));
  const file = join(cwd, "graphify-out", "graph.json");
  writeFileSync(file, JSON.stringify({ nodes: [{ id: "app" }], links: [] }));
  assert.match(start("Review the diff"), /Use CRG tools, then targeted source search\. Do not run shell build\/update commands/);
  assert.equal(start("/skill:call-graph Review the diff"), undefined);
  assert.equal(start('<skill name="call-graph" location="x">\nReview the diff\n</skill>'), undefined);
  await navigation.handler("text", ctx);
  assert.doesNotMatch(start("Review the diff"), /Graphify/);
  await navigation.handler("off", ctx);
  assert.equal(start("Review the diff"), undefined);
});

test("navigation reports available or unavailable LSP and CRG", async t => {
  const { ctx, pi, commands } = setup(t);
  let message;
  ctx.ui.notify = text => message = text;
  for (const [lsp, crg, status] of [["lsp_hover", "crg_tests", "available"], ["read", "grep", "unavailable"]]) {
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
  const original = process.env;
  process.env = { ...original, PI_SUBAGENT_CHILD: "1" };
  t.after(() => { process.env = original; });
  const { hooks, ctx, tools, pi, branch } = setup(t);
  const start = mode => hooks.before_agent_start({ messageType: "user", prompt: `Task:\n[kit-navigation:${mode}]\nLocate foo`, systemPrompt: "base" });
  assert.equal(start("off").systemPrompt, `base\n\n${navigationPolicy(true, "auto")}`);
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

test("checklist snapshots and widget restore the active branch on resume and tree navigation", async t => {
  const { hooks, ctx, commands, pi, branch, startRun, modelMessages } = setup(t);
  let widget;
  ctx.mode = "tui";
  ctx.ui.setWidget = (_, lines) => { widget = lines; };
  await hooks.input({ source: "interactive", text: "remember: use pnpm" }, ctx);
  const saved = { type: "custom", customType: "kit-tasks", data: ["[ ] Build", "[X] Setup"] };
  const latest = { type: "custom", customType: "kit-tasks", data: ["[>] Test"] };
  branch.push(saved, latest);
  hooks.session_start({ reason: "resume" }, ctx);
  assert.deepEqual(widget, latest.data);
  const [resumed] = await startRun("Continue");
  assert.match(resumed.content, /Open tasks .*:\n\[>\] Test/);
  assert.doesNotMatch(resumed.content, /use pnpm/);
  assert.match(modelMessages().find(message => message.customType === "kit-context").content, /use pnpm/);
  assert.equal(pi.getThinkingLevel(), "high");

  branch.splice(1);
  hooks.session_tree({}, ctx);
  assert.deepEqual(widget, saved.data);
  const [rewound] = await startRun("Continue on this branch");
  assert.match(rewound.content, /Open tasks .*:\n\[ \] Build/);
  assert.doesNotMatch(rewound.content, /Setup|Test/);

  await commands.checklist.handler("clear", ctx);
  assert.equal(widget, undefined);
  const [cleared] = await startRun("Check what is left");
  assert.match(cleared.content, /Open tasks .*:\nNone$/);
  assert.deepEqual(branch.findLast(entry => entry.customType === "kit-tasks").data, []);
  branch.length = 0;
  hooks.session_tree({}, ctx);
  assert.equal(widget, undefined);
  assert.deepEqual(await startRun("Before checklist"), []);
});
