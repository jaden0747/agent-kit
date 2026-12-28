import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewGraph, reviewRequest } from "../resources/extensions/lib/review-graph.ts";

const stub = registerHooks({
  resolve(name, ctx, next) {
    if (name === "typebox") return { shortCircuit: true,
      url: "data:text/javascript,export const Type=new Proxy({},{get:()=>()=>({})})" };
    return next(name, ctx);
  },
});
const { default: crgLazy, createCrgExtension, runCodeReviewGraph } = await import("../resources/extensions/crg-lazy.ts");
const { buildCrgArgs, formatCrgResult, clampInt, validateCrgText, CRG_MAX_LIMIT } = await import("../resources/extensions/lib/crg.ts");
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

function createLazySession(selection) {
  let active = [...selection];
  const hooks = {};
  let loader;
  crgLazy({
    on(event, fn) { hooks[event] = fn; },
    registerTool(tool) { if (tool.name === "crg_enable") loader = tool; },
    getActiveTools: () => active,
    setActiveTools(next) { active = next; },
  });
  return { hooks, loader: () => loader, active: () => active };
}

// Mock pi that captures registered tools by name, for direct execute() calls.
function loadTools(run) {
  const tools = new Map();
  createCrgExtension({ run })({
    on() {},
    registerTool(tool) { tools.set(tool.name, tool); },
    getActiveTools: () => [],
    setActiveTools() {},
  });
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

// ---- lazy registration ----

test("crg_enable registers as a lazy loader and defers all crg tools", () => {
  const session = createLazySession(["read", "crg_enable", ...CRG_TOOLS]);
  session.hooks.session_start();
  assert.deepEqual(session.active(), ["read", "crg_enable"]);
  session.hooks.before_agent_start();
  assert.deepEqual(session.active(), ["read", "crg_enable"]);
  assert.ok(session.loader(), "crg_enable tool must be registered");
});

test("crg_enable activates the deferred crg subset and reports already-enabled on repeat", async () => {
  const session = createLazySession(["read", "crg_enable", ...CRG_TOOLS]);
  session.hooks.session_start();
  const first = await session.loader().execute();
  assert.deepEqual([...session.active()].sort(), ["read", ...CRG_TOOLS].sort());
  assert.equal(typeof first.content[0].text, "string");
  const repeat = await session.loader().execute();
  assert.match(repeat.content[0].text, /already enabled/i);
  assert.deepEqual([...session.active()].sort(), ["read", ...CRG_TOOLS].sort());
});

test("crg_enable never escalates a restricted child tool set", async () => {
  const session = createLazySession(["read", "crg_enable", "crg_search"]);
  session.hooks.session_start();
  session.hooks.before_agent_start();
  const res = await session.loader().execute();
  assert.deepEqual(res.details.enabled, ["crg_search"]);
  assert.deepEqual([...session.active()].sort(), ["crg_search", "read"]);
  assert.ok(!session.active().includes("crg_callers"));
});

test("crg_enable rejects when no crg tools are allowed and drops the loader", async () => {
  const session = createLazySession(["read", "crg_enable"]);
  session.hooks.session_start();
  session.hooks.before_agent_start();
  assert.deepEqual(session.active(), ["read"]);
  await assert.rejects(session.loader().execute(), /restricted|unavailable/);
  assert.deepEqual(session.active(), ["read"]);
});

test("session_start resets enabled crg tools back to the lazy loader", async () => {
  const session = createLazySession(["read", "crg_enable", ...CRG_TOOLS]);
  session.hooks.session_start();
  await session.loader().execute();
  session.hooks.session_start();
  assert.deepEqual(session.active(), ["read", "crg_enable"]);
});

// ---- no indexing / load-time behavior ----

test("loading the extension never runs the CLI or builds an index", () => {
  const { run, calls } = fakeRun();
  const tools = loadTools(run);
  for (const name of CRG_TOOLS) assert.ok(tools.has(name), `missing ${name}`);
  assert.deepEqual(calls, []);
});

test("missing index returns guidance and never invokes the CLI", async () => {
  const { run, calls } = fakeRun();
  const tools = loadTools(run);
  const cwd = makeProject({ index: false });
  try {
    const text = await exec(tools, "crg_search", { query: "foo" }, cwd);
    assert.match(text, /No existing CRG index/);
    assert.match(text, /never indexes/);
    assert.deepEqual(calls, []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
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

test("CLI error and not-found payloads respect maxChars without a status lookup", async () => {
  const cwd = makeProject();
  try {
    const message = "missing " + "x".repeat(1000);
    for (const data of [{ error: message }, { status: "not_found", summary: message }]) {
      const { run, calls } = fakeRun({ data });
      const text = await exec(loadTools(run), "crg_callers", { query: "foo", maxChars: 500 }, cwd);
      assert.match(text, /^CRG callers failed: missing/);
      assert.match(text, /truncated$/);
      assert.ok(text.length <= 500);
      assert.equal(calls.length, 1);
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

test("freshness reports stale when built commit differs from current", async () => {
  const { run } = fakeRun({ status: { built_at_commit: "old", current_sha: "new" } });
  const tools = loadTools(run);
  const cwd = makeProject();
  try {
    const text = await exec(tools, "crg_tests", { query: "foo" }, cwd);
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
