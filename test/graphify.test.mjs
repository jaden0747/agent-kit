import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stub = registerHooks({
  resolve(name, ctx, next) {
    if (name === "typebox") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const Type=new Proxy({},{get:()=>()=>({})})",
      };
    }
    return next(name, ctx);
  },
});
const { default: graphifyExtension, createGraphifyExtension, runGraphifyCli } = await import("../resources/extensions/graphify.ts");
const {
  GRAPHIFY_INDEX_RELATIVE,
  GRAPHIFY_MANIFEST_RELATIVE,
  GRAPHIFY_REPORT_RELATIVE,
  checkGraphifyStaleness,
  clearGraphifyCache,
  graphifyDirStatus,
  isGraphifyWriteDisabled,
  runGraphifyOperation,
} = await import("../resources/extensions/lib/graphify.ts");
stub.deregister();

const GRAPHIFY_TOOLS = ["graphify_overview", "graphify_search", "graphify_neighbors", "graphify_path"];

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "graphify-test-"));
  t.after(() => {
    clearGraphifyCache();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeGraph(dir, graph, { report, manifest } = {}) {
  const out = join(dir, "graphify-out");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(dir, GRAPHIFY_INDEX_RELATIVE), JSON.stringify(graph));
  if (report !== undefined) {
    writeFileSync(join(dir, GRAPHIFY_REPORT_RELATIVE), report);
  }
  if (manifest !== undefined) {
    writeFileSync(join(dir, GRAPHIFY_MANIFEST_RELATIVE), JSON.stringify(manifest));
  }
}

function sampleGraph(overrides = {}) {
  return {
    directed: true,
    multigraph: false,
    graph: {},
    built_at_commit: "aaa1111111111111111111111111111111111111",
    nodes: [
      {
        id: "n_alpha",
        label: "Alpha",
        norm_label: "alpha",
        file_type: "code",
        _origin: "ast",
        community: 1,
        community_name: "core",
        source_file: "src/alpha.ts",
        source_location: "L10",
      },
      {
        id: "n_alpha_helper",
        label: "AlphaHelper",
        norm_label: "alphahelper",
        file_type: "code",
        _origin: "ast",
        community: 1,
        community_name: "core",
        source_file: "src/alpha-helper.ts",
        source_location: "L5",
      },
      {
        id: "n_beta",
        label: "Beta",
        norm_label: "beta",
        file_type: "code",
        _origin: "ast",
        community: 2,
        community_name: "utils",
        source_file: "src/beta.ts",
        source_location: "L1",
      },
      {
        id: "n_gamma",
        label: "Gamma",
        norm_label: "gamma",
        file_type: "document",
        _origin: "semantic",
        community: 2,
        community_name: "utils",
        source_file: "docs/gamma.md",
        source_location: "L1",
      },
      {
        id: "n_isolated",
        label: "Isolated",
        norm_label: "isolated",
        file_type: "code",
        _origin: "ast",
        community: 3,
        community_name: "extra",
        source_file: "src/isolated.ts",
        source_location: "L1",
      },
    ],
    links: [
      { source: "n_alpha", target: "n_alpha_helper", relation: "calls", confidence: "EXTRACTED", confidence_score: 1, weight: 1 },
      { source: "n_alpha_helper", target: "n_beta", relation: "imports", confidence: "EXTRACTED", confidence_score: 1, weight: 1 },
      { source: "n_gamma", target: "n_beta", relation: "documents", confidence: "INFERRED", confidence_score: 0.9, weight: 1 },
    ],
    hyperedges: [
      { id: "he_core", label: "CoreFlow", nodes: ["n_alpha", "n_alpha_helper", "n_beta"], relation: "participates", confidence: "INFERRED" },
    ],
    ...overrides,
  };
}

function createSession(env = {}, ext = graphifyExtension) {
  const original = process.env;
  const hooks = {};
  const tools = new Map();
  process.env = { ...original };
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENTS_HERDR_BRIDGE;
  delete process.env.KIT_HC_CHILD;
  Object.assign(process.env, env);
  try {
    ext({
      on(event, fn) { hooks[event] = fn; },
      registerTool(tool) { tools.set(tool.name, tool); },
    });
  } finally {
    process.env = original;
  }
  return { hooks, tools };
}

test("registers graphify tools in both parent and child sessions", () => {
  const parent = createSession();
  assert.deepEqual([...parent.tools.keys()].sort(), [...GRAPHIFY_TOOLS].sort());
  assert.deepEqual(Object.keys(parent.hooks).sort(), ["before_agent_start", "session_start"]);

  const child = createSession({ PI_SUBAGENT_CHILD: "1" });
  assert.deepEqual([...child.tools.keys()].sort(), [...GRAPHIFY_TOOLS].sort());
  assert.deepEqual(Object.keys(child.hooks).sort(), ["before_agent_start", "session_start"]);
});

test("isGraphifyWriteDisabled matches opt-out flags and read-only wording", () => {
  for (const task of [
    "explore --no-graphify",
    "check --no-graphify-update",
    "check --no-graphify-build",
    "read-only audit",
    "read only inspection",
    "no writes allowed",
    "do not update the index",
    "don't refresh graph",
    "never modify anything",
    "never build graph",
  ]) {
    assert.equal(isGraphifyWriteDisabled(task), true, task);
  }
  for (const task of ["explore architecture", "search for Alpha", "find path from A to B"]) {
    assert.equal(isGraphifyWriteDisabled(task), false, task);
  }
});

test("session_start and before_agent_start track readOnly and reset properly", async t => {
  const dir = makeTempDir(t);
  writeGraph(dir, sampleGraph());
  mkdirSync(join(dir, ".git"));
  const calls = [];
  const run = async args => { calls.push(args); return ""; };
  const { hooks, tools } = createSession({ PI_SUBAGENT_CHILD: "1" }, createGraphifyExtension({ run }));
  const ctx = { cwd: dir };
  const execOverview = () => tools.get("graphify_overview").execute("1", {}, undefined, undefined, ctx);

  // Trigger stale via manifest.json
  writeFileSync(join(dir, "src.ts"), "export const x = 1;");
  writeFileSync(join(dir, GRAPHIFY_MANIFEST_RELATIVE), JSON.stringify({ "src.ts": { mtime: 1 } }));

  const ret = hooks.before_agent_start({ prompt: "inspect --no-graphify-update" });
  assert.equal(ret, undefined);
  const blocked = await execOverview();
  assert.equal(calls.length, 0);
  assert.match(blocked.content[0].text, /freshness: stale/);

  // Normal prompt resets readOnly to false
  hooks.before_agent_start({ prompt: "inspect graph" });
  await execOverview();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["update", dir]);

  // --no-graphify disables again, then session_start resets
  hooks.before_agent_start({ prompt: "read-only check" });
  await execOverview();
  assert.equal(calls.length, 1);

  hooks.session_start();
  await execOverview();
  assert.equal(calls.length, 2);
});

test("graphifyDirStatus enforces symlink safety", t => {
  const dir = makeTempDir(t);
  assert.equal(graphifyDirStatus(dir), "missing");

  const realOut = join(dir, "graphify-out");
  mkdirSync(realOut);
  assert.equal(graphifyDirStatus(dir), "missing");

  const target = join(dir, "elsewhere.json");
  writeFileSync(target, "{}");
  symlinkSync(target, join(dir, GRAPHIFY_INDEX_RELATIVE));
  assert.equal(graphifyDirStatus(dir), "unsafe");

  rmSync(join(dir, GRAPHIFY_INDEX_RELATIVE));
  writeFileSync(join(dir, GRAPHIFY_INDEX_RELATIVE), "{}");
  assert.equal(graphifyDirStatus(dir), "ready");

  const symDir = makeTempDir(t);
  symlinkSync(realOut, join(symDir, "graphify-out"));
  assert.equal(graphifyDirStatus(symDir), "unsafe");
});

test("overview, search, neighbors, and path operations", async t => {
  const dir = makeTempDir(t);
  writeGraph(dir, sampleGraph(), { report: "# Graph Report\nAll systems nominal." });
  const run = async () => { throw new Error("CLI should not be called"); };
  const opts = { isGitRepo: () => true, gitHead: () => "aaa1111111111111111111111111111111111111" };

  // Overview with report
  const ov = await runGraphifyOperation("overview", {}, dir, run, opts);
  assert.match(ov, /\[graphify overview · freshness: current\]/);
  assert.match(ov, /nodes: 5 · links: 3 · hyperedges: 1 · communities: 3/);
  assert.match(ov, /semantic nodes: present/);
  assert.match(ov, /core \(2\)/);
  assert.match(ov, /All systems nominal\./);

  // Overview without report
  rmSync(join(dir, GRAPHIFY_REPORT_RELATIVE));
  const ovNoReport = await runGraphifyOperation("overview", {}, dir, run, opts);
  assert.doesNotMatch(ovNoReport, /Report excerpt:/);

  // Search ranking: exact > prefix > substring
  const search = await runGraphifyOperation("search", { query: "alpha" }, dir, run, opts);
  const searchLines = search.split("\n").slice(1);
  assert.match(searchLines[0], /^Alpha \[code\] src\/alpha\.ts:L10 \(core\)/);
  assert.match(searchLines[1], /^AlphaHelper \[code\] src\/alpha-helper\.ts:L5 \(core\)/);

  // Search fileType filter
  const docs = await runGraphifyOperation("search", { query: "gamma", fileType: "document" }, dir, run, opts);
  assert.match(docs, /Gamma \[document\] docs\/gamma\.md:L1/);
  const noCode = await runGraphifyOperation("search", { query: "gamma", fileType: "code" }, dir, run, opts);
  assert.match(noCode, /\(no matches\)/);

  // Neighbors depth=1 with hyperedges & direction
  const nb1 = await runGraphifyOperation("neighbors", { target: "Alpha", depth: 1 }, dir, run, opts);
  assert.match(nb1, /-> calls \[EXTRACTED\] AlphaHelper \[code\]/);
  assert.match(nb1, /\[hyperedge\] participates \[INFERRED\] CoreFlow \(3 nodes\)/);
  assert.doesNotMatch(nb1, /Beta \[code\]/);

  // Neighbors depth=2 reaches Beta
  const nb2 = await runGraphifyOperation("neighbors", { target: "Alpha", depth: 2 }, dir, run, opts);
  assert.match(nb2, /d2 -> imports \[EXTRACTED\] Beta \[code\]/);

  // Ambiguous target returns candidate list
  const ambig = await runGraphifyOperation("neighbors", { target: "alpha" }, dir, run, opts);
  assert.match(ambig, /Target: Alpha \[code\]/); // exact norm_label wins over prefix
  const ambig2 = await runGraphifyOperation("neighbors", { target: "alp" }, dir, run, opts);
  assert.match(ambig2, /Ambiguous target "alp" \(2 candidates\):/);
  assert.match(ambig2, /n_alpha — Alpha/);
  assert.match(ambig2, /n_alpha_helper — AlphaHelper/);

  // Path shortest undirected BFS
  const p = await runGraphifyOperation("path", { from: "Alpha", to: "Gamma", maxDepth: 4 }, dir, run, opts);
  assert.match(p, /Path \(3 hops\):/);
  assert.match(p, /-> calls \[EXTRACTED\] AlphaHelper/);
  assert.match(p, /-> imports \[EXTRACTED\] Beta/);
  assert.match(p, /<- documents \[INFERRED\] Gamma/);

  // Path respects maxDepth
  const pShort = await runGraphifyOperation("path", { from: "Alpha", to: "Gamma", maxDepth: 2 }, dir, run, opts);
  assert.match(pShort, /No path from Alpha to Gamma within maxDepth=2\./);

  // Path to isolated node
  const pNone = await runGraphifyOperation("path", { from: "Alpha", to: "Isolated" }, dir, run, opts);
  assert.match(pNone, /No path from Alpha to Isolated/);
});

test("maxChars, limit, and expand formatting", async t => {
  const dir = makeTempDir(t);
  const nodes = Array.from({ length: 20 }, (_, i) => ({
    id: `n_${i}`,
    label: `Symbol${String(i).padStart(2, "0")}`,
    norm_label: `symbol${String(i).padStart(2, "0")}`,
    file_type: "code",
    _origin: "ast",
    community: 1,
    community_name: "bulk",
    source_file: `src/symbol-${i}.ts`,
    source_location: `L${i}`,
  }));
  writeGraph(dir, { nodes, edges: [] }); // also verifies links -> edges fallback
  const opts = { isGitRepo: () => false };

  const limited = await runGraphifyOperation("search", { query: "symbol", limit: 3 }, dir, async () => "", opts);
  assert.match(limited, /17 more omitted/);

  const expanded = await runGraphifyOperation("search", { query: "symbol", limit: 3, expand: true, maxChars: 500 }, dir, async () => "", opts);
  assert.ok(expanded.length <= 500);
  assert.match(expanded, /"query": "symbol"/);
});

test("cache invalidates when graph.json changes", async t => {
  const dir = makeTempDir(t);
  writeGraph(dir, sampleGraph());
  const opts = { isGitRepo: () => false };

  const first = await runGraphifyOperation("search", { query: "Delta" }, dir, async () => "", opts);
  assert.match(first, /\(no matches\)/);

  const updated = sampleGraph();
  updated.nodes.push({
    id: "n_delta",
    label: "Delta",
    norm_label: "delta",
    file_type: "code",
    _origin: "ast",
    community: 1,
    community_name: "core",
    source_file: "src/delta.ts",
    source_location: "L1",
  });
  const indexPath = join(dir, GRAPHIFY_INDEX_RELATIVE);
  writeFileSync(indexPath, JSON.stringify(updated));
  const future = new Date(Date.now() + 5000);
  utimesSync(indexPath, future, future);

  const second = await runGraphifyOperation("search", { query: "Delta" }, dir, async () => "", opts);
  assert.match(second, /Delta \[code\] src\/delta\.ts:L1/);
});

test("auto-build runs update on missing index only in writable git repos", async t => {
  const dir = makeTempDir(t);
  const calls = [];
  const run = async args => {
    calls.push(args);
    writeGraph(dir, sampleGraph());
    return "";
  };

  // Outside git repo: skip
  const nonGit = await runGraphifyOperation("overview", {}, dir, run, { isGitRepo: () => false });
  assert.match(nonGit, /No existing Graphify index/);
  assert.equal(calls.length, 0);

  // readOnly: skip
  const ro = await runGraphifyOperation("overview", {}, dir, run, { isGitRepo: () => true, readOnly: true });
  assert.match(ro, /No existing Graphify index/);
  assert.equal(calls.length, 0);

  // autoBuild: false: skip
  const disabled = await runGraphifyOperation("overview", {}, dir, run, { isGitRepo: () => true, autoBuild: false });
  assert.match(disabled, /No existing Graphify index/);
  assert.equal(calls.length, 0);

  // Writable git repo: auto-build with ["update", cwd] (no --force)
  const built = await runGraphifyOperation("overview", {}, dir, run, { isGitRepo: () => true, gitHead: () => "aaa1111111111111111111111111111111111111" });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["update", dir]);
  assert.ok(!calls[0].includes("--force"));
  assert.match(built, /\[graphify overview · freshness: current\]/);
});

test("auto-update on stale commit/manifest, skips unknown, degrades gracefully on error", async t => {
  const dir = makeTempDir(t);
  writeGraph(dir, sampleGraph());

  // Unknown staleness does NOT trigger update
  const unknownCalls = [];
  const unknownOut = await runGraphifyOperation("overview", {}, dir, async args => {
    unknownCalls.push(args);
    return "";
  }, { isGitRepo: () => false });
  assert.match(unknownOut, /freshness: unknown/);
  assert.equal(unknownCalls.length, 0);

  // Commit mismatch triggers update + semantic-node note + graceful degradation on CLI error
  const failCalls = [];
  const degraded = await runGraphifyOperation("overview", {}, dir, async args => {
    failCalls.push(args);
    throw new Error("graphify CLI not found on PATH");
  }, { isGitRepo: () => true, gitHead: () => "bbb2222222222222222222222222222222222222" });
  assert.equal(failCalls.length, 1);
  assert.deepEqual(failCalls[0], ["update", dir]);
  assert.match(degraded, /freshness: stale/);
  assert.match(degraded, /semantic nodes preserved \(AST-only update\)/);
  assert.match(degraded, /update skipped: graphify CLI not found on PATH/);
  assert.match(degraded, /nodes: 5/);

  // Manifest mtime newer triggers stale check
  const srcFile = join(dir, "a.ts");
  writeFileSync(srcFile, "export const a = 1;");
  writeFileSync(join(dir, GRAPHIFY_MANIFEST_RELATIVE), JSON.stringify({ "a.ts": { mtime: 100 } }));
  const staleness = checkGraphifyStaleness(dir, "aaa1111111111111111111111111111111111111", {
    isGitRepo: () => true,
    gitHead: () => "aaa1111111111111111111111111111111111111",
  });
  assert.equal(staleness.freshness, "stale");
  assert.match(staleness.reasons.join(" "), /manifest stale/);
});

test("concurrent per-cwd refresh lock dedupes simultaneous update calls", async t => {
  const dir = makeTempDir(t);
  writeGraph(dir, sampleGraph());
  let updateCalls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = async args => {
    if (args[0] === "update") {
      updateCalls++;
      await gate;
    }
    return "";
  };
  const opts = { isGitRepo: () => true, gitHead: () => "bbb2222222222222222222222222222222222222" };
  const p1 = runGraphifyOperation("overview", {}, dir, run, opts);
  const p2 = runGraphifyOperation("search", { query: "Alpha" }, dir, run, opts);
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  await Promise.all([p1, p2]);
  assert.equal(updateCalls, 1);
});

test("runGraphifyCli invokes graphify directly (never uvx) and surfaces clean ENOENT", async t => {
  const source = readFileSync(join(process.cwd(), "resources/extensions/lib/graphify.ts"), "utf8");
  assert.match(source, /execFile\("graphify"/);
  assert.doesNotMatch(source, /execFile\("uvx"/);

  const dir = makeTempDir(t);
  const prevPath = process.env.PATH;
  process.env.PATH = "";
  try {
    await assert.rejects(
      () => runGraphifyCli(["update", dir], dir),
      /graphify CLI not found on PATH\. Run node kit\.mjs install-graphify, then restart Pi\./,
    );
  } finally {
    process.env.PATH = prevPath;
  }
});

test("corrupt graph.json and invalid inputs return clear errors", async t => {
  const dir = makeTempDir(t);
  mkdirSync(join(dir, "graphify-out"), { recursive: true });
  writeFileSync(join(dir, GRAPHIFY_INDEX_RELATIVE), "{not json");
  const badJson = await runGraphifyOperation("overview", {}, dir, async () => "", { isGitRepo: () => false });
  assert.match(badJson, /Invalid graph\.json/);

  writeGraph(dir, sampleGraph());
  const future = new Date(Date.now() + 5000);
  utimesSync(join(dir, GRAPHIFY_INDEX_RELATIVE), future, future);

  await assert.rejects(
    () => runGraphifyOperation("search", { query: "   " }, dir, async () => "", { isGitRepo: () => false }),
    /query must be 1-300 characters/,
  );
  await assert.rejects(
    () => runGraphifyOperation("search", { query: "bad\0query" }, dir, async () => "", { isGitRepo: () => false }),
    /NUL bytes/,
  );
});
