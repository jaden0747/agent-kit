import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import parentCompaction from "../resources/extensions/parent-compaction.ts";
import { graphDiscovery, graphifyDiscoveryQuery, isGraphifyScout, wantsGraphOverview } from "../resources/extensions/lib/graph-intent.ts";
import { navigationPolicy, trimMainIndex, trimSystemPrompt } from "../resources/extensions/lib/navigation.ts";
import {
  auditPath, clearProviderOverride, getSessionNavState, NavigationError, recordProviderFailure, setProviderBypass,
} from "../resources/extensions/lib/navigation-state.ts";
import { reviewGraph } from "../resources/extensions/lib/review-graph.ts";
import { isCrgWriteDisabled } from "../resources/extensions/lib/crg.ts";
import { isGraphifyWriteDisabled } from "../resources/extensions/lib/graphify.ts";
import { createMockPi } from "./pi-extension-harness.mjs";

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

test("navigation emits routing policy by session type without a command", async t => {
  const { hooks, ctx, pi, commands } = setup(t);
  assert.equal(commands.navigation, undefined);
  const start = () => hooks.before_agent_start({ messageType: "user", prompt: "Locate foo", systemPrompt: "base" });
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original };
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENTS_HERDR_BRIDGE;
  delete process.env.KIT_HC_CHILD;
  assert.equal(start().systemPrompt, `base\n\n${navigationPolicy(false)}`);
  pi.getActiveTools = () => ["read", "subagent", "render_widget", "lsp_definition", "bash"];
  const main = start().systemPrompt;
  assert.doesNotMatch(main, /graphify_overview/);
  const standardTools = pi.getActiveTools();
  pi.getActiveTools = () => [...standardTools, "graphify_overview"];
  const graphMain = start().systemPrompt;
  assert.equal(graphMain, main);
  assert.equal(hooks.before_agent_start({ messageType: "user", prompt: "Explore this codebase and find the entry point", systemPrompt: "base" }, ctx).systemPrompt, graphMain);
  pi.getActiveTools = () => standardTools;
  assert.match(main, /simple tasks direct; web->researcher, discovery->scout, edits and LSP checks->worker, review and impact->reviewer, decisions->oracle/);
  assert.match(main, /setup\/maintenance->maintainer/);
  assert.match(main, /graph provider is unavailable, continue with permitted tools/);
  assert.doesNotMatch(main, /subagent_reply|group identical concurrent requests/);
  assert.doesNotMatch(main, /_enable/);
  for (const prompt of ["Review the diff", "Explore this codebase", "Search the web"]) {
    const result = await hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" }, ctx);
    assert.equal(result.systemPrompt, main);
    assert.equal(result.message, undefined);
  }
  for (const prompt of ["/skill:call-graph", '<skill name="graphify">']) {
    assert.equal(hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" }, ctx).systemPrompt, main);
  }
  pi.getActiveTools = () => ["watchdog_diff", "lsp_definition"];
  assert.equal(start().systemPrompt, `base\n\n${navigationPolicy(false)}`);
  process.env.PI_SUBAGENT_CHILD = "1";
  assert.equal(start().systemPrompt, `base\n\n${navigationPolicy(true, pi.getActiveTools())}`);
});

test("child navigation guidance reflects assigned tools", t => {
  const original = process.env;
  process.env = { ...original, PI_SUBAGENT_CHILD: "1" };
  t.after(() => { process.env = original; });
  const { hooks, pi } = setup(t);
  const start = (prompt = "Assess cross-module impact") =>
    hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" })?.systemPrompt;
  pi.getActiveTools = () => ["read"];
  const baseline = start();
  assert.match(baseline, /^base\n\nRouting:/);
  assert.match(baseline, /text search.*targeted reads/);
  assert.doesNotMatch(baseline, /\b(?:LSP|CRG|Graphify)\b/);
  pi.getActiveTools = () => ["read", "crg_callers", "lsp_definition"];
  assert.match(start("Map dependencies"), /LSP for types\/defs\/refs.*CRG queries.*text search/s);
  assert.match(start(), /FIRST \(lsp_definition\).*CRG queries FIRST \(crg_callers\)/s);
  assert.doesNotMatch(start(), /lsp_hover|crg_tests/);
  assert.doesNotMatch(start("Map dependencies --no-crg"), /crg_callers/);
  pi.getActiveTools = () => ["read", "graphify_overview"];
  assert.match(start(), /Start broad or structural discovery with Graphify tools.*verify leads in relevant docs, source, and tests/);
  assert.doesNotMatch(start("Explore this repo --no-graphify"), /\bGraphify\b/);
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

test("Scout discovery distinguishes task intent from workspace and output paths", () => {
  const cwd = "/tmp/agent-kit";
  const wrapped = task => graphDiscovery(`Task: ${task}\n\n---\n**Output:**\nWrite your findings to exactly this path: /tmp/session/context.md`, cwd);
  assert.deepEqual(wrapped(`Explore the codebase at ${cwd} for orientation. Identify directories/modules. Cite exact paths/line ranges.`), {});
  assert.deepEqual(wrapped(`Survey this codebase at ${cwd} for its overall purpose, layout, main entry points, key subsystems, and important project constraints. Use selective inspection and cite exact file paths and line ranges.`), { target: "entry point" });
  assert.deepEqual(wrapped(`Trace the connection between \`kit\` and \`nav\` in ${cwd}. Explain how it is installed/configured. Report exact paths.`), { target: "nav" });
  assert.deepEqual(wrapped("Find the relationship between kit and nav"), { target: "nav" });
  assert.deepEqual(wrapped("use scout to search for entry point"), { target: "entry point" });
  assert.deepEqual(wrapped("Find the project entry point(s) for this repository. Inspect package/scripts and source layout as needed; report exact paths/lines."), { target: "entry point" });
  assert.equal(wrapped("Find the entry point in src/main.ts"), undefined);
  assert.equal(wrapped("Search for entry points --no-graphify"), undefined);
  assert.equal(wrapped("You are reviving a previous subagent conversation.\n\nFollow-up:\nRecall your token. No tools."), undefined);
  assert.equal(wrapped("Summarize prior results without using tools."), undefined);
  assert.deepEqual(wrapped("Explore the repo; no tools are missing."), {});
  assert.equal(wrapped(`Explore this repo at ${cwd}/kit.mjs`), undefined);
  assert.equal(wrapped("Trace the connection between kit and nav --no-graphify"), undefined);
  assert.equal(wrapped("Search the repo for `runCli`"), undefined);
});

test("Scout defaults to an overview and extracts only a bounded conceptual target", t => {
  assert.deepEqual(graphDiscovery("Find callers"), {});
  assert.deepEqual(graphDiscovery("Why does startup stall?"), {});
  assert.deepEqual(graphDiscovery("Explore this codebase"), {});
  assert.deepEqual(graphDiscovery("Search the repo for settings"), { target: "settings" });
  assert.deepEqual(graphDiscovery("Find the implementation of placement and list tests"), { target: "placement" });
  for (const prompt of ["Search the web", "Explore this repo without using Graphify", "Search the codebase --no-graphify",
    "Search the repo for `runCli`", "Search the repo for an exact setting", "Explore src/main.ts in this repo"]) {
    assert.equal(graphDiscovery(prompt), undefined, prompt);
  }
  const env = process.env;
  t.after(() => { process.env = env; });
  delete process.env.KIT_HC_ROLE;
  assert.equal(isGraphifyScout(["read", "graphify_overview"], "scout"), true);
  assert.equal(isGraphifyScout(["read", "graphify_overview"], "main"), false);
  assert.equal(isGraphifyScout(["read", "graphify_overview"], "oracle"), false);
  const graphTools = ["read", "graphify_overview"];
  assert.equal(wantsGraphOverview(graphTools, "oracle", "How do these subsystems fit together?"), true);
  assert.equal(wantsGraphOverview(graphTools, "oracle", "Choose a variable name"), false);
  assert.equal(wantsGraphOverview(graphTools, "main", "Explain the architecture"), false);
  assert.equal(wantsGraphOverview([...graphTools, "bash", "lsp_diagnostics"], "subagent", "Explain the architecture"), true);
  assert.equal(wantsGraphOverview([...graphTools, "bash", "lsp_diagnostics", "crg_callers"], "subagent", "Explain the architecture"), false);
  assert.equal(wantsGraphOverview(["read"], "oracle", "Explain the architecture"), false);
  assert.equal(isGraphifyScout(["read", "graphify_overview"], "subagent"), false);
  assert.equal(isGraphifyScout(["read", "write", "graphify_overview"], "subagent"), true);
  assert.equal(isGraphifyScout(["read", "crg_callers"], "scout"), false);
  process.env.KIT_HC_ROLE = "scout";
  assert.equal(isGraphifyScout(["read", "graphify_overview"], "main"), true);
  process.env.KIT_HC_ROLE = "reviewer";
  assert.equal(isGraphifyScout(["read", "graphify_overview"], "subagent"), false);
});

test("graphifyDiscoveryQuery reads an existing graph and rejects missing or malformed graph data", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "graphify-discovery-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  await assert.rejects(graphifyDiscoveryQuery(cwd), /No existing Graphify index/);
  const dir = join(cwd, "graphify-out");
  mkdirSync(dir);
  const path = join(dir, "graph.json");
  writeFileSync(path, "invalid json");
  await assert.rejects(graphifyDiscoveryQuery(cwd), /Graphify overview failed/);
  writeFileSync(path, JSON.stringify({ nodes: [{ id: "app", label: "placement" }], links: [] }));
  assert.match(await graphifyDiscoveryQuery(cwd), /\[graphify overview/);
  assert.match(await graphifyDiscoveryQuery(cwd, "placement"), /placement/);
  rmSync(path);
  mkdirSync(path);
  await assert.rejects(graphifyDiscoveryQuery(cwd), /unsafe Graphify path/);
});

test("workflow preflights Scout and review graphs, respecting bypass and cooldown", async t => {
  const calls = [];
  let result;
  let preflightFails = false;
  const { hooks, pi, dir } = setup(t, undefined, {
    ensureFresh: async (cwd, kind, readOnly) => {
      calls.push(["preflight", cwd, kind, readOnly]);
      if (preflightFails) throw new Error("unavailable");
    },
    reviewGraph: async () => { calls.push("crg"); return result; },
    graphifyDiscoveryQuery: async (cwd, target) => { calls.push(target ?? "overview"); return target ? `matches ${target}` : "map"; },
  });
  const env = process.env;
  process.env = { ...env, KIT_HC_ROLE: "scout", XDG_CACHE_HOME: join(dir, "cache") };
  for (const key of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD", "PI_SUBAGENT_PARENT_SESSION"]) delete process.env[key];
  t.after(() => { process.env = env; });
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "fixture", getHeader: () => undefined } };
  const start = prompt => hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "" }, ctx);
  const preflight = ["preflight", dir, "crg", false];
  const graph = ["preflight", dir, "graphify", false];
  pi.getActiveTools = () => ["read", "powershell", "crg_impact", "graphify_overview", "graphify_search"];
  await start("Recall your token. No tools\r\nFollow up.");
  await start("Review this without using tools.");
  assert.deepEqual(calls, []);
  const quoted = await start("Review the prompt 'Recall your token. No tools.'");
  assert.match(quoted.systemPrompt, /Review:/);
  assert.match(quoted.systemPrompt, /\[navigation-warning:crg\].*no usable graph data/);
  assert.deepEqual(calls.splice(0), [preflight, "crg"]);
  clearProviderOverride(dir, "fixture", "crg");
  assert.match((await start("Explore this codebase")).systemPrompt, /\[navigation-warning:graphify\].*index is missing/);
  assert.deepEqual(calls.splice(0), [graph]);
  assert.match((await start("Review --no-crg")).systemPrompt, /\[navigation-warning:graphify\].*index is missing/);
  assert.deepEqual(calls, []);
  clearProviderOverride(dir, "fixture", "graphify");
  assert.match((await start("Review --no-crg")).systemPrompt, /\[navigation-warning:graphify\].*index is missing/);
  assert.deepEqual(calls.splice(0), [graph]);
  clearProviderOverride(dir, "fixture", "graphify");
  mkdirSync(join(dir, "graphify-out"));
  writeFileSync(join(dir, "graphify-out", "graph.json"), "{}");
  assert.match((await start("Review --no-crg")).message.content, /untrusted.*\nmap/);
  assert.deepEqual(calls.splice(0), [graph, "overview"]);
  result = { content: "impact", refresh: false };
  const crgReview = await start("Review this");
  assert.equal(crgReview.message.content, "impact");
  assert.match(crgReview.systemPrompt, /CRG results first.*targeted source search/);
  assert.doesNotMatch(crgReview.systemPrompt, /Graphify/);
  assert.deepEqual(calls.splice(0), [preflight, "crg"]);
  preflightFails = true;
  assert.match((await start("Review this, read-only")).systemPrompt, /\[navigation-warning:crg\].*unavailable/);
  assert.deepEqual(calls.splice(0), [["preflight", dir, "crg", true]]);
  assert.match((await start("Explore this codebase, read-only")).systemPrompt, /\[navigation-warning:graphify\].*unavailable/);
  assert.deepEqual(calls.splice(0), [["preflight", dir, "graphify", true]]);
  preflightFails = false;
  clearProviderOverride(dir, "fixture");
  assert.match((await start("Search the repo for settings")).message.content, /map\n\nmatches settings/);
  assert.deepEqual(calls.splice(0), [graph, "overview", "settings"]);
  assert.equal(start("Search the repo for `settings`").message, undefined);
  assert.equal(start("Explore this codebase --no-graphify").message, undefined);
  assert.equal((await start("Review --no-crg --no-graphify")).message, undefined);
  assert.deepEqual(calls, []);
  assert.equal(start("/skill:graphify review foo.ts"), undefined);
  assert.equal(start('<skill name="graphify" location="x">\nExplore\n</skill>\nreview foo.ts'), undefined);
  recordProviderFailure(dir, "fixture", "graphify", "env", "graphify not installed");
  assert.match((await start("Explore this codebase")).systemPrompt, /\[navigation-warning:graphify\].*\(env\): graphify not installed/);
  assert.deepEqual(calls, []);
  setProviderBypass(dir, "fixture", "graphify");
  setProviderBypass(dir, "fixture", "crg");
  process.env.PI_SUBAGENT_CHILD = "1";
  const discovery = await start("Explore this codebase");
  assert.equal(discovery.message, undefined);
  assert.doesNotMatch(discovery.systemPrompt, /\b(?:Graphify|CRG)\b|\[navigation-/);
  const bypassedReview = await start("Review this");
  assert.equal(bypassedReview.message, undefined);
  assert.match(bypassedReview.systemPrompt, /Use targeted source search/);
  assert.doesNotMatch(bypassedReview.systemPrompt, /\b(?:Graphify|CRG)\b|\[navigation-/);
  assert.deepEqual(calls, []);
  clearProviderOverride(dir, "fixture");
  pi.getActiveTools = () => ["read", "crg_callers"];
  assert.match(start("Review this").systemPrompt, /Start with compact CRG tools; verify successful results using targeted source search/);
  assert.equal(start("Explore this codebase").message, undefined);
  assert.deepEqual(calls, []);
  pi.getActiveTools = () => ["read"];
  assert.match(start("Review --no-crg --no-graphify").systemPrompt, /Use targeted source search/);
  const automatic = readFileSync(auditPath(dir), "utf8").trim().split("\n").map(JSON.parse)
    .filter(event => event.event.startsWith("auto_")).map(({ event, tool, ok }) => [event, tool, ok]);
  assert.deepEqual(automatic, [
    ["auto_attempt", "crg_review", undefined], ["auto_result", "crg_review", false],
    ["auto_attempt", "graphify_overview", undefined], ["auto_result", "graphify_overview", true],
    ["auto_attempt", "crg_review", undefined], ["auto_result", "crg_review", true],
    ["auto_attempt", "graphify_overview", undefined], ["auto_result", "graphify_overview", true],
    ["auto_attempt", "graphify_search", undefined], ["auto_result", "graphify_search", true],
  ]);
});

test("explicit graph repair can cite a previous read-only failure without overriding current restrictions", () => {
  for (const disabled of [isCrgWriteDisabled, isGraphifyWriteDisabled]) {
    const task = "Refresh CRG and Graphify. Both reviewers closed because CRG was missing/stale/unverified in read-only mode.";
    assert.equal(disabled(task), false);
    for (const request of [
      "Refresh CRG. Reviewer reported: crg index is missing, stale or unverified; refresh is disabled in read-only mode.",
      "Refresh code-review-graph. CRG was stale in read-only mode.",
      "Repair the graph index. Graphify index is missing, stale, or unverified; refresh is disabled in read-only mode.",
    ]) {
      assert.equal(disabled(request), false, request);
      assert.equal(disabled(`${request} No writes.`), true);
      assert.equal(disabled(`Read-only inspection. ${request}`), true);
    }
    assert.equal(disabled(`${task} Read-only inspection only.`), true);
    assert.equal(disabled(`${task} Do not build.`), true);
    assert.equal(disabled("Refresh CRG in read-only mode."), true);
    assert.equal(disabled("Inspect why CRG was missing in read-only mode."), true);
  }
});

test("workflow warns without closing a child on review preflight failure or inherited cooldown", async t => {
  const calls = [];
  const { hooks, pi, dir } = setup(t, undefined, {
    ensureFresh: async (...args) => {
      calls.push(args);
      throw new NavigationError("timeout", "crg", "index did not respond");
    },
    reviewGraph: async () => assert.fail("cooldown or failed preflight must skip the query"),
    graphifyDiscoveryQuery: async () => assert.fail("must not switch providers on failure"),
  });
  const env = process.env;
  process.env = { ...env, PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_PARENT_SESSION: "parent",
    KIT_HC_ROLE: "reviewer", XDG_CACHE_HOME: join(dir, "cache") };
  delete process.env.PI_SUBAGENTS_HERDR_RUN_ID;
  t.after(() => { process.env = env; });
  const closed = [];
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "child" },
    abort: () => closed.push("abort"), shutdown: () => closed.push("shutdown") };
  const start = () => hooks.before_agent_start({ messageType: "user", prompt: "Review this", systemPrompt: "" }, ctx);
  pi.getActiveTools = () => ["read", "bash", "crg_impact", "graphify_overview"];
  assert.match((await start()).systemPrompt, /\[navigation-warning:crg\].*\(timeout\): index did not respond/);
  assert.deepEqual(calls.splice(0), [[dir, "crg", false, { sessionKey: "parent" }]]);
  assert.deepEqual(closed, []);
  const state = getSessionNavState(dir, "parent");
  assert.equal(state.cooldowns.crg.kind, "timeout");
  assert.deepEqual(state.pendingFailures, []);

  // A fresh child inherits its parent's cooldown and reports the same failure without extending cooldown.
  const next = setup(t, dir, {
    ensureFresh: async () => assert.fail("must not repair during cooldown"),
    reviewGraph: async () => assert.fail("must not query during cooldown"),
    graphifyDiscoveryQuery: async () => assert.fail("must not switch providers on failure"),
  });
  next.pi.getActiveTools = pi.getActiveTools;
  assert.match((await next.hooks.before_agent_start({ messageType: "user", prompt: "Review this", systemPrompt: "" }, ctx)).systemPrompt,
    /\[navigation-warning:crg\].*\(timeout\): index did not respond/);
  assert.deepEqual(closed, []);
  assert.deepEqual(getSessionNavState(dir, "parent").cooldowns.crg, state.cooldowns.crg);
  assert.deepEqual(getSessionNavState(dir, "parent").pendingFailures, []);
});

test("workflow preflight cooldown hit does not reset or extend original cooldown expiry", async t => {
  const { hooks, pi, dir } = setup(t, undefined, {
    ensureFresh: async () => assert.fail("must not repair during cooldown"),
    reviewGraph: async () => assert.fail("must not query during cooldown"),
    graphifyDiscoveryQuery: async () => assert.fail("must not query during cooldown"),
  });
  const env = process.env;
  process.env = { ...env, KIT_HC_ROLE: "scout", XDG_CACHE_HOME: join(dir, "cache") };
  for (const key of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD", "PI_SUBAGENT_PARENT_SESSION"]) delete process.env[key];
  t.after(() => { process.env = env; });
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "fixture", getHeader: () => undefined } };
  pi.getActiveTools = () => ["read", "bash", "crg_impact", "graphify_overview"];

  const earlier = Date.now() - 60_000;
  const crgInitial = recordProviderFailure(dir, "fixture", "crg", "timeout", "crg timed out earlier", earlier);
  const graphifyInitial = recordProviderFailure(dir, "fixture", "graphify", "repair", "graphify build failed earlier", earlier);

  const crgResult = await hooks.before_agent_start({ messageType: "user", prompt: "Review this", systemPrompt: "" }, ctx);
  assert.match(crgResult.systemPrompt, /\[navigation-warning:crg\].*\(timeout\): crg timed out earlier/);
  const graphifyResult = await hooks.before_agent_start({ messageType: "user", prompt: "Explore this codebase", systemPrompt: "" }, ctx);
  assert.match(graphifyResult.systemPrompt, /\[navigation-warning:graphify\].*\(repair\): graphify build failed earlier/);

  const after = getSessionNavState(dir, "fixture");
  assert.equal(after.cooldowns.crg.until, crgInitial.until);
  assert.equal(after.cooldowns.crg.updatedAt, crgInitial.updatedAt);
  assert.equal(after.cooldowns.graphify.until, graphifyInitial.until);
  assert.equal(after.cooldowns.graphify.updatedAt, graphifyInitial.updatedAt);
});

test("restricted review keeps CRG guidance and leaves call-graph alone", t => {
  const { hooks, pi } = setup(t);
  const cwd = mkdtempSync(join(tmpdir(), "graph-route-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const start = prompt => hooks.before_agent_start({ messageType: "user", prompt, systemPrompt: "base" }, { cwd })?.systemPrompt;
  assert.doesNotMatch(start("Explain the architecture"), /Graphify/i);
  pi.getActiveTools = () => ["read", "graphify_overview"];
  assert.doesNotMatch(start("Review the diff"), /Start with the permitted Graphify overview/);
  mkdirSync(join(cwd, "graphify-out"));
  const file = join(cwd, "graphify-out", "graph.json");
  writeFileSync(file, JSON.stringify({ nodes: [{ id: "app" }], links: [] }));
  assert.match(start("Review the diff"), /Start with the permitted Graphify overview/);
  pi.getActiveTools = () => ["read", "crg_callers", "lsp_definition"];
  assert.match(start("Review the diff"), /Start with compact CRG tools; verify successful results using targeted source search\. Do not run shell build\/update commands/);
  assert.match(start("Review the diff"), /CRG queries FIRST/);
  assert.equal(start("/skill:call-graph Review the diff"), undefined);
  assert.equal(start('<skill name="call-graph" location="x">\nReview the diff\n</skill>'), undefined);
});

test("reviewGraph uses dirty paths without refreshing again after preflight", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "preflight-review-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, ".code-review-graph"));
  writeFileSync(join(cwd, ".code-review-graph", "graph.db"), "");
  const calls = [];
  const run = async args => {
    calls.push(args);
    return JSON.stringify({ status: "ok", summary: "impact" });
  };
  const result = await reviewGraph(cwd, "Review this diff", run, async () => " M dirty.ts\0",
    undefined, { preflighted: true });
  assert.match(result.content, /Paths: dirty\.ts/);
  assert.deepEqual(calls.map(args => [args[0], args.at(-1)]), [["impact", "dirty.ts"]]);
});

test("empty LSP references prompt verification instead of discouraging a warm retry", t => {
  const { hooks, ctx } = setup(t);
  const references = text => hooks.tool_result({
    toolName: "lsp_references", input: { path: "sum.mjs", line: 1, column: 17 },
    content: [{ type: "text", text }],
  }, ctx);
  const empty = "No LSP reference locations for sum.mjs.";
  assert.match(references(empty).content[1].text, /source search.*hover.*retry once/);
  assert.equal(references("LSP references for sum.mjs (tsls):\nShowing 1-10 of 10."), undefined);
  assert.match(references(empty).content[1].text, /source search/);
});

test("navigation warns and reports worker lookup counts across requests", async t => {
  const { hooks, ctx, tools, dir } = setup(t);
  const env = process.env;
  process.env = { ...env, XDG_CACHE_HOME: join(dir, "cache") };
  t.after(() => { process.env = env; });
  const navCtx = { ...ctx, cwd: dir, sessionManager: { ...ctx.sessionManager, getSessionId: () => "fixture", getHeader: () => undefined } };
  const counts = async () => JSON.parse((await tools.kit_worker_status.execute("", {}, null, null, ctx)).content[0].text).counts;
  const result = (toolName, input = {}, text = "abcd", details) =>
    hooks.tool_result({ toolName, input, content: [{ type: "text", text }], details }, navCtx);
  assert.equal(result("read", { limit: 2 }), undefined);
  assert.match(result("read", { limit: 2 }).content[1].text, /Repeated/);
  assert.match(result("read", {}, "a".repeat(8001)).content[1].text, /offset/);
  assert.match(result("read", { limit: 200 }, "a".repeat(8001)).content[1].text, /narrower/);
  assert.match(result("lsp_hover", {}, "failed", { ok: false }).content[1].text, /\[navigation-warning:lsp\].*continuing without blocking/);
  assert.match(result("lsp_definition", {}, "No language server for this file").content[1].text, /\[navigation-warning:lsp\]/);
  assert.equal(result("lsp_references", {}, "No language server\n[navigation-warning:lsp] Continuing."), undefined);
  hooks.before_agent_start({ messageType: "user", prompt: "test" });
  assert.equal(result("read", { limit: 2 }), undefined);
  const stats = await counts();
  assert.deepEqual(stats.calls, { search: 0, targeted: 4, unbounded: 1, lsp: 3 });
  assert.deepEqual([stats.duplicates, stats.failures, stats.largeReads], [1, 3, 2]);
  hooks.session_start({}, ctx);
  assert.deepEqual((await counts()).calls, { search: 0, targeted: 0, unbounded: 0, lsp: 0 });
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
  assert.equal((await status()).navigation, undefined);
});

test("worker startup ignores legacy mode markers and reports branch usage", async t => {
  const original = process.env;
  process.env = { ...original, PI_SUBAGENT_CHILD: "1" };
  t.after(() => { process.env = original; });
  const { hooks, ctx, tools, pi, branch } = setup(t);
  const start = mode => hooks.before_agent_start({ messageType: "user", prompt: `Task:\n[kit-navigation:${mode}]\nLocate foo`, systemPrompt: "base" });
  pi.getActiveTools = () => ["kit_worker_status", "lsp_definition"];
  branch.push({ type: "message", message: { role: "assistant", usage: { input: 10, output: 5, cacheRead: 20, cacheWrite: 1 } } });
  for (const mode of ["auto", "text", "semantic", "off"]) {
    hooks.session_start({}, ctx);
    const result = start(mode);
    assert.match(result.systemPrompt, /LSP for types\/defs\/refs/);
    const status = JSON.parse((await tools.kit_worker_status.execute("", {}, null, null, ctx)).content[0].text);
    assert.equal(status.navigation, undefined);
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
