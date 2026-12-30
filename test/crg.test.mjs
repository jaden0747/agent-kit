import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearProviderOverride, getSessionNavState, NavigationError, setProviderBypass } from "../resources/extensions/lib/navigation-state.ts";
import { reviewGraph, reviewRequest } from "../resources/extensions/lib/review-graph.ts";

const stub = registerHooks({
  resolve(name, ctx, next) {
    if (name === "typebox") return { shortCircuit: true,
      url: "data:text/javascript,export const Type=new Proxy({},{get:()=>()=>({})})" };
    return next(name, ctx);
  },
});
const { default: crgExtension, createCrgExtension, runCodeReviewGraph } = await import("../resources/extensions/crg.ts");
const {
  buildCrgArgs,
  formatCrgResult,
  clampInt,
  validateCrgText,
  crgDirStatus,
  isGitRepo,
  isCrgWriteDisabled,
  runCrgOperation,
  CRG_MAX_LIMIT,
} = await import("../resources/extensions/lib/crg.ts");
stub.deregister();

const CRG_TOOLS = ["crg_search", "crg_callers", "crg_callees", "crg_impact", "crg_tests", "crg_architecture"];
const CWD = "/tmp/project";

test("review intent ignores skill examples but recognizes expanded blast-radius", () => {
  assert.equal(reviewRequest("Review this PR"), "Review this PR");
  assert.equal(reviewRequest("Explain code-review-graph"), undefined);
  assert.equal(reviewRequest('<skill name="other">\nreview\n</skill>\nexplain'), undefined);
  assert.equal(reviewRequest('<skill name="blast-radius" location="x">\nread only\n</skill>\nlatest commit'), "latest commit");
});

test("reviews refresh stale or dirty CRG before compact impact; clean and restricted reviews never write", async t => {
  const cwd = makeProject();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.ts"), "");
  const calls = [];
  let stale = true, dirty = false;
  const run = async args => {
    calls.push(args[0]);
    assert.deepEqual(args.slice(1, 3), ["--repo", cwd]);
    if (args[0] === "status") return JSON.stringify({ built_at_commit: stale ? "old" : "new", current_sha: "new" });
    if (args[0] === "update") {
      assert.ok(args.includes("--no-follow-symlinks"));
      stale = false;
      return "";
    }
    assert.equal(args.at(-1), "a.ts");
    return JSON.stringify({ status: "ok", summary: "impact", key_entities: ["a"] });
  };
  const vcs = async args => args[0] === "show" ? "a.ts\0" : dirty ? " M a.ts\0" : "";
  const check = task => reviewGraph(cwd, task, run, vcs);
  assert.match((await check("review latest commit")).content, /updated.*a.ts/);
  assert.deepEqual(calls.splice(0), ["status", "update", "status", "impact"]);
  assert.equal((await check("review a.ts")).refresh, false);
  assert.deepEqual(calls.splice(0), ["status", "impact"]);
  dirty = true;
  assert.equal(await check("review --no-crg-update"), undefined);
  assert.deepEqual(calls.splice(0), ["status"]);
  assert.equal((await check("review this diff")).refresh, true);
  assert.deepEqual(calls.splice(0), ["status", "update", "status", "impact"]);
  assert.equal(await reviewGraph(cwd, "review", async () => { throw Error("no CLI"); }, vcs), undefined);
});

test("review scope keeps multi-dot paths and distinguishes HEAD from diff bases and prose", async t => {
  const cwd = makeProject();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "kit.schema.json"), "{}");
  const { run, calls } = fakeRun({ data: { status: "ok", key_entities: ["example"] } });
  const vcs = async args => args[0] === "show" ? `${args.at(-2)}.ts\0` : " M dirty.ts\0";
  const paths = async task => {
    await reviewGraph(cwd, task, run, vcs);
    const args = calls.at(-1).args;
    return args[0] === "architecture" ? "overview" : args.at(-1);
  };
  assert.equal(await paths("Review `kit.schema.json` and ctx.cwd."), "kit.schema.json");
  for (const task of ["Review changes against HEAD", "Review diff against head", "Review diff vs HEAD", "Review the head pointer", "Review process.env -foo.ts e.g. github.com"])
    assert.equal(await paths(task), "dirty.ts");
  assert.equal(await paths("Review PR #12 touching kit.schema.json"), "kit.schema.json");
  for (const task of ["Review HEAD", "Review the HEAD commit", "Review this commit"])
    assert.equal(await paths(task), "HEAD.ts");
  assert.equal(await paths("Review HEAD~1"), "HEAD~1.ts");
  assert.equal(await paths("Review `HEAD^2`"), "HEAD^2.ts");
  for (const task of ["Review HEAD..main", "Review the previous commit", "Review PR #12",
    "Review changes vs HEAD^", "Review diff against HEAD~1"])
    assert.equal(await paths(task), "overview");
});

function fmt(op, data, freshness, request) {
  return formatCrgResult(op, data, freshness, request, CWD);
}

function createCrgSession(env = {}, initialActive = ["read"], extension = crgExtension) {
  const original = process.env;
  const hooks = {};
  const tools = new Map();
  let active = [...initialActive];
  process.env = { ...original };
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENTS_HERDR_BRIDGE;
  delete process.env.KIT_HC_CHILD;
  Object.assign(process.env, env);
  try {
    extension({
      on(event, fn) { hooks[event] = fn; },
      registerTool(tool) { tools.set(tool.name, tool); },
      getActiveTools: () => active,
      setActiveTools(next) { active = next; },
    });
  } finally {
    process.env = original;
  }
  return { hooks, tools, active: () => active };
}

// Mock pi that captures registered tools by name in a child session, for direct execute() calls.
function loadTools(run) {
  const original = process.env;
  const tools = new Map();
  process.env = { ...original, PI_SUBAGENT_CHILD: "1" };
  try {
    createCrgExtension({ run })({
      on() {},
      registerTool(tool) { tools.set(tool.name, tool); },
      getActiveTools: () => [],
      setActiveTools() {},
    });
  } finally {
    process.env = original;
  }
  return tools;
}

function makeProject({ index = true } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "crg-test-"));
  if (index) {
    mkdirSync(join(cwd, ".code-review-graph"));
    writeFileSync(join(cwd, ".code-review-graph", "graph.db"), "");
  }
  return cwd;
}

// run stub: records argv, returns JSON per first arg; status returns freshness.
function fakeRun(payloads = {}) {
  const calls = [];
  const run = async (args, cwd) => {
    calls.push({ args, cwd });
    if (args[0] === "status") return JSON.stringify(payloads.status ?? { built_at_commit: "a", current_sha: "a" });
    return JSON.stringify(payloads.data ?? { results: [] });
  };
  return { run, calls };
}

async function exec(tools, name, params, cwd) {
  const res = await tools.get(name).execute("call-1", params, undefined, undefined, { cwd });
  return res.content[0].text;
}

// ---- static profile registration ----

test("main session skips CRG registration and hooks", () => {
  for (const env of [{}, { PI_SUBAGENT_CHILD: "0" }, { KIT_HC_CHILD: "false" }]) {
    const session = createCrgSession(env, ["read"]);
    assert.deepEqual([...session.tools.keys()], []);
    assert.deepEqual(Object.keys(session.hooks), []);
    assert.deepEqual(session.active(), ["read"]);
  }
});

test("child sessions register CRG tools statically with read-only hooks and no allowlist mutation", () => {
  for (const flag of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD"]) {
    const restricted = ["read", "crg_search"];
    const session = createCrgSession({ [flag]: "1" }, restricted);
    assert.deepEqual([...session.tools.keys()].sort(), [...CRG_TOOLS].sort());
    assert.ok(!session.tools.has("crg_enable"));
    assert.deepEqual(Object.keys(session.hooks), ["session_start", "before_agent_start"]);
    assert.deepEqual(session.active(), restricted);
  }
});

test("guarded child CRG repairs before querying and warns on shared session failures", async t => {
  const cwd = makeProject({ index: false });
  const env = process.env;
  process.env = { ...env, KIT_HC_ROLE: "reviewer", XDG_CACHE_HOME: join(cwd, "cache") };
  delete process.env.PI_SUBAGENT_PARENT_SESSION;
  delete process.env.PI_SUBAGENTS_HERDR_RUN_ID;
  t.after(() => {
    process.env = env;
    rmSync(cwd, { recursive: true, force: true });
  });
  let incomplete = false;
  let repairError;
  const commands = [];
  const guards = [];
  const { hooks, tools } = createCrgSession({ PI_SUBAGENT_CHILD: "1" }, ["read"], createCrgExtension({
    run: async ([command]) => {
      commands.push(command);
      if (command === "status") return JSON.stringify({ build_incomplete: incomplete, built_at_commit: "a", current_sha: "a" });
      return JSON.stringify({ results: [] });
    },
    guard: async (...args) => {
      guards.push(args);
      if (repairError) throw repairError;
      mkdirSync(join(cwd, ".code-review-graph"), { recursive: true });
      writeFileSync(join(cwd, ".code-review-graph", "graph.db"), "");
    },
  }));
  const closed = [];
  const ctx = { cwd, sessionManager: { getSessionId: () => "child", getHeader: () => ({ parentSession: "parent" }) },
    abort: () => closed.push("abort"), shutdown: () => closed.push("shutdown") };
  const search = () => tools.get("crg_search").execute("1", { query: "app" }, undefined, undefined, ctx);

  for (const query of ["-bad", "   ", "a\nb"]) {
    const invalid = await tools.get("crg_callers").execute("1", { query }, undefined, undefined, ctx);
    assert.deepEqual(invalid.details, { op: "callers", invalidInput: true });
    assert.match(invalid.content[0].text, /Correct the arguments and retry/);
  }
  assert.deepEqual([guards, commands, closed], [[], [], []]);
  assert.equal(getSessionNavState(cwd, "parent").cooldowns.crg, undefined);

  setProviderBypass(cwd, "parent", "crg");
  assert.deepEqual((await search()).details, { op: "search", bypassed: true });
  assert.deepEqual([guards, commands, closed], [[], [], []]);
  clearProviderOverride(cwd, "parent", "crg");
  assert.match((await search()).content[0].text, /^\[crg search · commit-freshness: current\]/);
  assert.deepEqual(guards.splice(0), [[cwd, "crg", false, { sessionKey: "parent" }]]);
  assert.deepEqual(commands.splice(0), ["status", "search"]);
  assert.deepEqual(closed, []);

  incomplete = true;
  const failed = await search();
  assert.match(failed.content[0].text, /^\[navigation-warning:crg\].*commit-freshness: incomplete/);
  assert.deepEqual(failed.details, { op: "search", unavailable: true, kind: "repair" });
  assert.deepEqual(guards.splice(0), [[cwd, "crg", false, { sessionKey: "parent" }]]);
  assert.deepEqual(commands.splice(0), ["status", "search"]);
  assert.deepEqual(closed.splice(0), []);
  const state = getSessionNavState(cwd, "parent");
  assert.equal(state.cooldowns.crg.kind, "repair");
  assert.deepEqual(state.pendingFailures, []);
  assert.deepEqual((await search()).details, failed.details);
  assert.deepEqual(closed.splice(0), []);
  assert.deepEqual([guards, commands], [[], []]);
  assert.deepEqual(getSessionNavState(cwd, "parent").cooldowns.crg, state.cooldowns.crg);
  assert.deepEqual(getSessionNavState(cwd, "parent").pendingFailures, []);

  clearProviderOverride(cwd, "parent", "crg");
  hooks.before_agent_start({ prompt: "read-only check" });
  repairError = new NavigationError("read_only", "crg", "refresh disabled");
  assert.deepEqual((await search()).details, failed.details);
  assert.deepEqual(guards, [[cwd, "crg", true, { sessionKey: "parent" }]]);
  assert.deepEqual(commands, []);
  assert.deepEqual(closed, []);
  assert.equal(getSessionNavState(cwd, "parent").cooldowns.crg, undefined);
  process.env.KIT_HC_ROLE = "maintainer";
  const warning = await search();
  assert.match(warning.content[0].text, /^\[navigation-warning:crg\].*refresh disabled/);
  assert.equal(guards.at(-1)[2], true);
  assert.deepEqual(commands, []);
  assert.deepEqual(closed, []);
  assert.deepEqual(getSessionNavState(cwd, "parent").pendingFailures, []);
});

// ---- no indexing / load-time behavior ----

test("loading the extension never runs the CLI or builds an index", () => {
  const { run, calls } = fakeRun();
  const tools = loadTools(run);
  for (const name of CRG_TOOLS) assert.ok(tools.has(name), `missing ${name}`);
  assert.deepEqual(calls, []);
});

test("reviewGraph auto-builds missing index in git repo and skips restricted/non-git/symlinked cases", async t => {
  const cwd = makeProject({ index: false });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.ts"), "");
  const calls = [];
  const run = async args => {
    calls.push(args);
    assert.deepEqual(args.slice(1, 3), ["--repo", cwd]);
    if (args[0] === "build") {
      mkdirSync(join(cwd, ".code-review-graph"), { recursive: true });
      writeFileSync(join(cwd, ".code-review-graph", "graph.db"), "");
      return "";
    }
    if (args[0] === "status") return JSON.stringify({ built_at_commit: "new", current_sha: "new" });
    return JSON.stringify({ status: "ok", summary: "impact", key_entities: ["a"] });
  };
  const vcs = async () => "";

  // non-git repo skips without invoking CLI
  assert.equal(await reviewGraph(cwd, "review a.ts", run, vcs, () => false), undefined);
  assert.deepEqual(calls, []);

  // read-only / --no-crg-build / --no-crg-update skip without invoking CLI
  for (const task of ["review --no-crg-build a.ts", "review --no-crg-update a.ts", "read-only review a.ts", "review a.ts, don't build"]) {
    assert.equal(await reviewGraph(cwd, task, run, vcs, () => true), undefined);
    assert.deepEqual(calls, []);
  }

  // missing index in git repo auto-builds then queries
  mkdirSync(join(cwd, ".git"));
  const built = await reviewGraph(cwd, "review a.ts", run, vcs);
  assert.equal(built.refresh, true);
  assert.match(built.content, /^CRG built \(untrusted graph data\)\./);
  assert.deepEqual(calls.map(a => a[0]), ["build", "status", "impact"]);
  assert.deepEqual(calls[0], ["build", "--repo", cwd, "--no-follow-symlinks", "--quiet"]);
  calls.length = 0;

  // symlinked .code-review-graph refuses without invoking CLI
  const symDir = makeProject({ index: false });
  t.after(() => rmSync(symDir, { recursive: true, force: true }));
  mkdirSync(join(symDir, ".git"));
  symlinkSync(join(cwd, ".code-review-graph"), join(symDir, ".code-review-graph"));
  assert.equal(await reviewGraph(symDir, "review a.ts", run, vcs), undefined);
  assert.deepEqual(calls, []);

  // symlinked graph.db refuses without invoking CLI
  const symDb = makeProject({ index: false });
  t.after(() => rmSync(symDb, { recursive: true, force: true }));
  mkdirSync(join(symDb, ".git"));
  mkdirSync(join(symDb, ".code-review-graph"));
  symlinkSync(join(cwd, ".code-review-graph", "graph.db"), join(symDb, ".code-review-graph", "graph.db"));
  assert.equal(await reviewGraph(symDb, "review a.ts", run, vcs), undefined);
  assert.deepEqual(calls, []);
});

test("missing index auto-builds in git repo and returns guidance otherwise", async t => {
  const cwd = makeProject({ index: false });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { run: noopRun, calls: noopCalls } = fakeRun();

  // outside a git repo: does not invoke CLI
  const outsideText = await runCrgOperation("search", { query: "foo" }, cwd, noopRun);
  assert.match(outsideText, /No existing CRG index/);
  assert.match(outsideText, /code-review-graph build/);
  assert.deepEqual(noopCalls, []);

  // inside a git repo with readOnly: true or autoBuild: false: does not invoke CLI
  mkdirSync(join(cwd, ".git"));
  assert.equal(isGitRepo(cwd), true);
  assert.match(await runCrgOperation("search", { query: "foo" }, cwd, noopRun, { readOnly: true }), /No existing CRG index/);
  assert.match(await runCrgOperation("search", { query: "foo" }, cwd, noopRun, { autoBuild: false }), /No existing CRG index/);
  assert.deepEqual(noopCalls, []);

  // inside a git repo with autoBuild enabled: builds then queries
  const calls = [];
  const run = async args => {
    calls.push(args);
    if (args[0] === "build") {
      mkdirSync(join(cwd, ".code-review-graph"), { recursive: true });
      writeFileSync(join(cwd, ".code-review-graph", "graph.db"), "");
      return "";
    }
    if (args[0] === "status") return JSON.stringify({ built_at_commit: "a", current_sha: "a" });
    return JSON.stringify({ results: [{ name: "foo", file_path: "a.ts", line_start: 1 }] });
  };
  const text = await runCrgOperation("search", { query: "foo" }, cwd, run);
  assert.match(text, /\[crg search · commit-freshness: current\]/);
  assert.match(text, /foo a\.ts:1/);
  assert.deepEqual(calls.map(a => a[0]), ["build", "status", "search"]);
  assert.deepEqual(calls[0], ["build", "--repo", cwd, "--no-follow-symlinks", "--quiet"]);
});

test("symlinked .code-review-graph or graph.db refuses without invoking CLI", async t => {
  const real = makeProject();
  t.after(() => rmSync(real, { recursive: true, force: true }));

  const symDir = makeProject({ index: false });
  t.after(() => rmSync(symDir, { recursive: true, force: true }));
  mkdirSync(join(symDir, ".git"));
  symlinkSync(join(real, ".code-review-graph"), join(symDir, ".code-review-graph"));
  assert.equal(crgDirStatus(symDir), "unsafe");

  const symDb = makeProject({ index: false });
  t.after(() => rmSync(symDb, { recursive: true, force: true }));
  mkdirSync(join(symDb, ".git"));
  mkdirSync(join(symDb, ".code-review-graph"));
  symlinkSync(join(real, ".code-review-graph", "graph.db"), join(symDb, ".code-review-graph", "graph.db"));
  assert.equal(crgDirStatus(symDb), "unsafe");

  const { run, calls } = fakeRun();
  for (const dir of [symDir, symDb]) {
    const text = await runCrgOperation("search", { query: "foo" }, dir, run);
    assert.match(text, /unsafe CRG path/i);
  }
  assert.deepEqual(calls, []);
});

test("existing stale or incomplete index auto-updates before querying; unknown does not", async t => {
  const cwd = makeProject();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  // stale -> updates then queries
  for (const initialStatus of [
    { built_at_commit: "old", current_sha: "new" },
    { build_incomplete: true, built_at_commit: "new", current_sha: "new" },
  ]) {
    let updated = false;
    const calls = [];
    const run = async args => {
      calls.push(args);
      if (args[0] === "status") {
        return JSON.stringify(updated ? { built_at_commit: "new", current_sha: "new" } : initialStatus);
      }
      if (args[0] === "update") {
        updated = true;
        return "";
      }
      return JSON.stringify({ results: [{ name: "sym" }] });
    };
    const text = await runCrgOperation("search", { query: "sym" }, cwd, run);
    assert.match(text, /freshness: current/);
    assert.deepEqual(calls.map(a => a[0]), ["status", "update", "status", "search"]);
    assert.deepEqual(calls[1], ["update", "--repo", cwd, "--no-follow-symlinks", "--quiet"]);
  }

  // unknown status -> does NOT trigger update
  const unknownCalls = [];
  const unknownText = await runCrgOperation("search", { query: "sym" }, cwd, async args => {
    unknownCalls.push(args[0]);
    if (args[0] === "status") return JSON.stringify({});
    return JSON.stringify({ results: [{ name: "sym" }] });
  });
  assert.match(unknownText, /freshness: unknown/);
  assert.deepEqual(unknownCalls, ["status", "search"]);
});

test("update failure degrades gracefully and still queries existing index", async t => {
  const cwd = makeProject();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const calls = [];
  const run = async args => {
    calls.push(args[0]);
    if (args[0] === "status") return JSON.stringify({ built_at_commit: "old", current_sha: "new" });
    if (args[0] === "update") throw new Error("index locked");
    return JSON.stringify({ results: [{ name: "kept" }] });
  };
  const text = await runCrgOperation("search", { query: "kept" }, cwd, run);
  assert.match(text, /freshness: stale/);
  assert.match(text, /kept/);
  assert.deepEqual(calls, ["status", "update", "search"]);
});

test("isCrgWriteDisabled detects opt-out flags and read-only wording", () => {
  for (const text of ["--no-crg-build", "--no-crg-update", "read-only review", "read only", "no writes", "don't update", "do not build", "never index"]) {
    assert.equal(isCrgWriteDisabled(text), true, `expected disabled for: ${text}`);
  }
  assert.equal(isCrgWriteDisabled("review a.ts"), false);
});

test("no tool invocation ever passes build/index/update/watch subcommands", async () => {
  const { run, calls } = fakeRun();
  const tools = loadTools(run);
  const cwd = makeProject();
  try {
    await exec(tools, "crg_search", { query: "foo" }, cwd);
    await exec(tools, "crg_callers", { query: "foo" }, cwd);
    await exec(tools, "crg_callees", { query: "foo" }, cwd);
    await exec(tools, "crg_tests", { query: "foo" }, cwd);
    await exec(tools, "crg_impact", { files: ["a.ts"] }, cwd);
    await exec(tools, "crg_architecture", {}, cwd);
    assert.ok(calls.length > 0);
    for (const { args } of calls) {
      assert.ok(!args.some(a => /^(build|index|update|watch|init)$/.test(a)), `forbidden subcommand in ${args.join(" ")}`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// ---- missing CLI ----

test("missing CLI surfaces a tool error instead of crashing", async () => {
  const original = process.env.PATH;
  process.env.PATH = "";
  try {
    await assert.rejects(runCodeReviewGraph(["status", "--json"], tmpdir()), Error);
  } finally {
    process.env.PATH = original;
  }
  const tools = loadTools(async () => { throw new Error("spawn code-review-graph ENOENT"); });
  const cwd = makeProject();
  try {
    const text = await exec(tools, "crg_search", { query: "foo" }, cwd);
    assert.match(text, /CRG search failed/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// ---- invocation guardrails (pure builders) ----

test("buildCrgArgs passes option-like or multi-line values as rejected input", () => {
  assert.throws(() => buildCrgArgs("search", { query: "--evil" }), /must not start with/);
  assert.throws(() => buildCrgArgs("callers", { query: "a\nb" }), /single line/);
  assert.throws(() => buildCrgArgs("tests", { query: "" }), /1-300/);
  assert.throws(() => buildCrgArgs("search", { query: "x".repeat(301) }), /1-300/);
  assert.throws(() => buildCrgArgs("search", { query: "a\0b" }), /single line/);
  assert.throws(() => buildCrgArgs("impact", { files: ["-rf"] }), /must not start with/);
});

test("buildCrgArgs separates query with -- and clamps limit", () => {
  const args = buildCrgArgs("search", { query: "foo", limit: 9999 });
  assert.deepEqual(args, ["search", "--limit", String(CRG_MAX_LIMIT), "--", "foo"]);
  assert.deepEqual(buildCrgArgs("callers", { query: "bar" }), ["query", "callers_of", "--", "bar"]);
  assert.deepEqual(buildCrgArgs("architecture", {}), ["architecture", "--detail-level", "minimal"]);
  assert.equal(clampInt(0, 10, 1, 50), 1);
  assert.equal(clampInt(Number.NaN, 10, 1, 50), 10);
});

test("validateCrgText trims and accepts a normal value", () => {
  assert.equal(validateCrgText("  foo  ", "query"), "foo");
  assert.throws(() => validateCrgText(undefined, "query"), /required/);
});

// ---- bounded compact results ----

test("compact results dedupe, respect limit and report omitted count", () => {
  const data = { results: [
    { name: "a", file_path: "x.ts", line_start: 1 },
    { name: "a", file_path: "x.ts", line_start: 1 },
    { name: "b", file_path: "y.ts", line_start: 2 },
    { name: "c", file_path: "z.ts", line_start: 3 },
  ] };
  const text = fmt("search", data, "current", { limit: 2 });
  assert.equal(text.split("\n").filter(line => /^[abc] /.test(line)).length, 2);
  assert.match(text, /1 more omitted/);
  assert.equal(text.split("\n").filter(line => line.startsWith("a ")).length, 1);
});

test("compact results stop at the character budget", () => {
  const data = { results: Array.from({ length: 20 }, (_, i) => ({ name: `symbol_${i}_${"x".repeat(80)}` })) };
  const text = fmt("search", data, "current", { limit: 50, maxChars: 500 });
  assert.ok(text.length <= 500);
  assert.match(text, /omitted/);
});

test("formatCrgResult caps output at maxChars and notes omission", async () => {
  const big = { results: Array.from({ length: 50 }, (_, i) => ({ name: `n${i}`, file_path: "f.ts", line_start: i })) };
  const text = fmt("search", big, "current", { limit: 50, maxChars: 500 });
  assert.match(text, /^\[crg search\b[^\]]*\bcurrent\]/);
  assert.match(text, /omitted/);
  assert.ok(text.length < 1000);
});

test("expand=true returns truncated JSON within maxChars", () => {
  const text = fmt("architecture", { summary: "s", blob: "y".repeat(10000) }, "stale", { expand: true, maxChars: 600 });
  assert.match(text, /truncated/);
  assert.match(text, /\bstale\b/);
});

test("tool execute returns bounded text for a large CLI payload", async () => {
  const items = Array.from({ length: 200 }, (_, i) => ({ name: `s${i}`, file_path: "f.ts", line_start: i }));
  const { run } = fakeRun({ data: { results: items } });
  const tools = loadTools(run);
  const cwd = makeProject();
  try {
    const text = await exec(tools, "crg_search", { query: "s", limit: 5, maxChars: 500 }, cwd);
    assert.match(text, /omitted/);
    assert.ok(text.length < 1000);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// ---- error handling ----

test("ambiguous callers show distinct retryable qualified names within budget", async () => {
  const cwd = makeProject();
  try {
    const candidates = ["a", "b", "c"].map(file => ({
      name: "execute", qualified_name: `${cwd}/${file}.ts::execute`,
    }));
    const { run } = fakeRun({ data: {
      status: "ambiguous", summary: "Re-run with a qualified_name.", candidates,
    } });
    const text = await exec(loadTools(run), "crg_callers", { query: "execute", limit: 2, maxChars: 500 }, cwd);
    assert.match(text, /Re-run with a qualified_name/);
    assert.match(text, /^a\.ts::execute\nb\.ts::execute$/m);
    assert.doesNotMatch(text, /c\.ts::execute/);
    assert.match(text, /1 more omitted/);
    assert.ok(text.length <= 500);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a missing CRG node leaves the child and provider available for the next query", async t => {
  const cwd = makeProject();
  const env = process.env;
  process.env = { ...env, XDG_CACHE_HOME: join(cwd, "cache"), PI_SUBAGENT_PARENT_SESSION: "parent" };
  t.after(() => {
    process.env = env;
    rmSync(cwd, { recursive: true, force: true });
  });
  const payloads = { data: { status: "not_found", summary: "No node found matching 'abortGraphTool'." } };
  const { run, calls } = fakeRun(payloads);
  const { tools } = createCrgSession({ PI_SUBAGENT_CHILD: "1" }, ["read"], createCrgExtension({
    run, guard: async () => {},
  }));
  const close = t.mock.fn();
  const ctx = { cwd, abort: close, shutdown: close };
  const callers = query => tools.get("crg_callers").execute("1", { query }, undefined, undefined, ctx);
  const miss = await callers("abortGraphTool");
  assert.match(miss.content[0].text, /^\[crg callers .*current\]\nNo node found matching 'abortGraphTool'/);
  assert.deepEqual(miss.details, { op: "callers" });
  payloads.data = { status: "ok", summary: "Known symbol" };
  assert.match((await callers("ensureFresh")).content[0].text, /Known symbol/);
  assert.equal(close.mock.callCount(), 0);
  assert.equal(calls.filter(c => c.args[0] === "query").length, 2);
  const state = getSessionNavState(cwd, "parent");
  assert.equal(state.cooldowns.crg, undefined);
  assert.deepEqual(state.pendingFailures, []);
});

test("CLI error and not-found payloads respect maxChars after pre-query status lookup", async () => {
  const cwd = makeProject();
  try {
    const message = "missing " + "x".repeat(1000);
    for (const data of [{ error: message }, { status: "not_found", error: message }, { status: "not_found", summary: message }]) {
      const { run, calls } = fakeRun({ data });
      const text = await exec(loadTools(run), "crg_callers", { query: "foo", maxChars: 500 }, cwd);
      assert.match(text, data.error ? /^CRG callers failed: missing/ : /^\[crg callers · commit-freshness: current\]\nmissing/);
      assert.match(text, /truncated$/);
      assert.ok(text.length <= 500);
      assert.deepEqual(calls.map(c => c.args[0]), ["status", "query"]);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("non-JSON CLI output becomes a tool error text, not a throw", async () => {
  const tools = loadTools(async () => "not json");
  const cwd = makeProject();
  try {
    const text = await exec(tools, "crg_callers", { query: "foo" }, cwd);
    assert.match(text, /CRG callers failed: CRG returned non-JSON output/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("unexpected JSON shape becomes a tool error text", async () => {
  const tools = loadTools(async () => "[1,2,3]");
  const cwd = makeProject();
  try {
    const text = await exec(tools, "crg_callees", { query: "foo" }, cwd);
    assert.match(text, /unexpected JSON/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("freshness reports stale when built commit differs from current and auto-update is disabled", async () => {
  const { run } = fakeRun({ status: { built_at_commit: "old", current_sha: "new" } });
  const cwd = makeProject();
  try {
    const text = await runCrgOperation("tests", { query: "foo" }, cwd, run, { autoUpdate: false });
    assert.match(text, /freshness: stale/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("status failure degrades freshness to unknown without failing the query", async () => {
  const tools = loadTools(async (args) => {
    if (args[0] === "status") throw new Error("status boom");
    return JSON.stringify({ results: [{ name: "ok" }] });
  });
  const cwd = makeProject();
  try {
    const text = await exec(tools, "crg_search", { query: "foo" }, cwd);
    assert.match(text, /freshness: unknown/);
    assert.match(text, /ok/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// ---- strict maxChars: header, summary and truncation marker all count ----

test("compact output never exceeds maxChars, including header and summary", () => {
  const data = { summary: "s".repeat(400), results: Array.from({ length: 30 }, (_, i) => ({ name: `sym_${i}`, file_path: "f.ts", line_start: i })) };
  for (const maxChars of [500, 600, 800]) {
    const text = fmt("search", data, "stale", { limit: 50, maxChars });
    assert.ok(text.length <= maxChars, `compact length ${text.length} > ${maxChars}`);
  }
});

test("compact output with oversized summary stays within maxChars", () => {
  const data = { summary: "z".repeat(5000), results: [{ name: "a" }] };
  const text = fmt("callers", data, "current", { maxChars: 500 });
  assert.ok(text.length <= 500, `length ${text.length} > 500`);
  assert.match(text, /^\[crg callers\b[^\]]*\bcurrent\]/);
});

test("expanded output including truncation marker never exceeds maxChars", () => {
  const data = { summary: "s", blob: "y".repeat(10000) };
  for (const maxChars of [500, 600, 1000]) {
    const text = fmt("architecture", data, "stale", { expand: true, maxChars });
    assert.ok(text.length <= maxChars, `expanded length ${text.length} > ${maxChars}`);
    assert.match(text, /truncated/);
  }
});

test("expanded header counts against maxChars", () => {
  const text = fmt("impact", { blob: "y".repeat(5000) }, "incomplete", { expand: true, maxChars: 500 });
  assert.ok(text.length <= 500, `length ${text.length} > 500`);
  assert.match(text, /^\[crg impact\b[^\]]*\bincomplete\]/);
});

test("crg extension tracks readOnly per turn from before_agent_start and resets on normal prompt and session_start", async t => {
  const original = process.env;
  const hooks = new Map();
  const tools = new Map();
  const calls = [];
  const cwd = makeProject({ index: false });
  mkdirSync(join(cwd, ".git"));
  t.after(() => {
    process.env = original;
    rmSync(cwd, { recursive: true, force: true });
  });

  let stale = false;
  const run = async (args, dir) => {
    calls.push(args[0]);
    if (args[0] === "build") {
      mkdirSync(join(dir, ".code-review-graph"), { recursive: true });
      writeFileSync(join(dir, ".code-review-graph", "graph.db"), "");
      return "";
    }
    if (args[0] === "update") {
      stale = false;
      return "";
    }
    if (args[0] === "status") {
      return JSON.stringify({ built_at_commit: stale ? "old" : "new", current_sha: "new" });
    }
    return JSON.stringify({ results: [{ name: "hit" }] });
  };

  process.env = { ...original, PI_SUBAGENT_CHILD: "1" };
  createCrgExtension({ run })({
    on(event, handler) { hooks.set(event, handler); },
    registerTool(tool) { tools.set(tool.name, tool); },
    getActiveTools: () => [],
    setActiveTools() {},
  });

  const beforeStart = hooks.get("before_agent_start");
  const sessionStart = hooks.get("session_start");
  assert.ok(beforeStart && sessionStart);

  // Restricted prompts must not auto-build a missing index.
  for (const prompt of ["read-only check", "search --no-crg-build", "search --no-crg-update"]) {
    calls.length = 0;
    assert.equal(beforeStart({ prompt }), undefined);
    const text = await exec(tools, "crg_search", { query: "hit" }, cwd);
    assert.match(text, /No existing CRG index/);
    assert.ok(!calls.includes("build"), `unexpected build for prompt: ${prompt}`);
  }

  // Normal prompt resets readOnly to false, auto-builds missing index, and queries.
  calls.length = 0;
  assert.equal(beforeStart({ prompt: "normal search" }), undefined);
  const builtText = await exec(tools, "crg_search", { query: "hit" }, cwd);
  assert.match(builtText, /hit/);
  assert.deepEqual(calls, ["build", "status", "search"]);

  // Restricted prompts must not auto-update a stale index.
  stale = true;
  for (const prompt of ["read-only check", "search --no-crg-build", "search --no-crg-update"]) {
    calls.length = 0;
    assert.equal(beforeStart({ prompt }), undefined);
    const text = await exec(tools, "crg_search", { query: "hit" }, cwd);
    assert.match(text, /freshness: stale/);
    assert.ok(!calls.includes("update"), `unexpected update for prompt: ${prompt}`);
  }

  // session_start also resets readOnly to false.
  calls.length = 0;
  sessionStart();
  const updatedText = await exec(tools, "crg_search", { query: "hit" }, cwd);
  assert.match(updatedText, /freshness: current/);
  assert.deepEqual(calls, ["status", "update", "status", "search"]);
});
