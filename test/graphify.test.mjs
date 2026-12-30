import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearProviderOverride, getSessionNavState, NavigationError, recordProviderFailure, setProviderBypass,
} from "../resources/extensions/lib/navigation-state.ts";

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
  validateGraphifyRequest,
} = await import("../resources/extensions/lib/graphify.ts");
stub.deregister();

const GRAPHIFY_TOOLS = ["graphify_overview", "graphify_search", "graphify_neighbors", "graphify_path"];

test("validateGraphifyRequest validates only the inputs used by each operation", () => {
  assert.doesNotThrow(() => validateGraphifyRequest("overview", {}));
  assert.doesNotThrow(() => validateGraphifyRequest("search", { query: " Alpha " }));
  assert.throws(() => validateGraphifyRequest("search", {}), /query is required/);
  assert.throws(() => validateGraphifyRequest("neighbors", { target: "  " }), /target must be 1-300 characters/);
  assert.throws(() => validateGraphifyRequest("path", { from: "Alpha" }), /to is required/);
  assert.throws(() => validateGraphifyRequest("search", { query: "bad\0query" }), /NUL bytes/);
});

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

test("guarded main Graphify queries fresh indexes and starts stale repair without waiting", async t => {
  const cwd = makeTempDir(t);
  const env = process.env;
  process.env = { ...env, XDG_CACHE_HOME: join(cwd, "cache") };
  for (const key of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD", "PI_SUBAGENT_PARENT_SESSION"]) delete process.env[key];
  t.after(() => { process.env = env; });

  let fresh = false;
  let attempts = 0;
  const repair = Promise.withResolvers();
  const run = async () => assert.fail("main session must not run a repair command");
  const { hooks, tools } = createSession({}, createGraphifyExtension({
    run,
    guard: async () => assert.fail("main session must not await the guard"),
    isIndexFreshFast(root, provider) {
      assert.deepEqual([root, provider], [cwd, "graphify"]);
      return fresh;
    },
    async startBackgroundRepair(root, provider, options) {
      attempts++;
      assert.deepEqual([root, provider, options.runGraphify, options.sessionKey], [cwd, "graphify", run, "main"]);
      await repair.promise;
      options.onComplete("failure", new NavigationError("env", "graphify", "CLI not installed"));
    },
  }));
  const notices = [];
  const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => "main" },
    ui: { notify: (...args) => notices.push(args) } };
  const overview = () => tools.get("graphify_overview").execute("1", {}, undefined, undefined, ctx);

  hooks.before_agent_start({ prompt: "read-only inspection" });
  assert.deepEqual((await overview()).details, { op: "overview", readOnly: true });
  assert.equal(attempts, 0);
  hooks.session_start();
  assert.deepEqual((await overview()).details, { op: "overview", backgroundRepair: true });
  assert.equal(attempts, 1);
  assert.deepEqual(notices, []);
  repair.resolve();
  await repair.promise;
  assert.equal(getSessionNavState(cwd, "main").cooldowns.graphify.kind, "env");
  assert.deepEqual((await overview()).details, { op: "overview", cooldown: true });
  assert.match(notices[0][0], /background repair failed \(env\): CLI not installed/);
  assert.match(notices[1][0], /unavailable \(environment\/install error\): CLI not installed/);
  assert.deepEqual(notices.map(([, level]) => level), ["warning", "warning"]);

  writeGraph(cwd, sampleGraph());
  fresh = true;
  // Active cooldown takes precedence even if the stamp looks fresh.
  assert.deepEqual((await overview()).details, { op: "overview", cooldown: true });
  clearProviderOverride(cwd, "main", "graphify");
  const query = await overview();
  assert.deepEqual(query.details, { op: "overview" });
  assert.match(query.content[0].text, /^\[graphify overview/);
  setProviderBypass(cwd, "main", "graphify");
  assert.deepEqual((await overview()).details, { op: "overview", bypassed: true });
  assert.equal(attempts, 1);
});

test("guarded main Graphify checks cooldown before isIndexFreshAsync and uses async freshness check", async t => {
  const cwd = makeTempDir(t);
  const env = process.env;
  process.env = { ...env, XDG_CACHE_HOME: join(cwd, "cache") };
  for (const key of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD", "PI_SUBAGENT_PARENT_SESSION"]) delete process.env[key];
  t.after(() => { process.env = env; });

  writeGraph(cwd, sampleGraph());
  let asyncChecks = 0;
  const { tools } = createSession({}, createGraphifyExtension({
    run: async () => assert.fail("main session must not run CLI"),
    guard: async () => assert.fail("main session must not await the guard"),
    isIndexFreshFast: () => assert.fail("must prefer isIndexFreshAsync when provided"),
    async isIndexFreshAsync(root, provider) {
      asyncChecks++;
      assert.deepEqual([root, provider], [cwd, "graphify"]);
      return true;
    },
  }));
  const notices = [];
  const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => "main-async" },
    ui: { notify: (...args) => notices.push(args) } };
  const overview = () => tools.get("graphify_overview").execute("1", {}, undefined, undefined, ctx);

  recordProviderFailure(cwd, "main-async", "graphify", "timeout", "repair timed out");
  const cooled = await overview();
  assert.deepEqual(cooled.details, { op: "overview", cooldown: true });
  assert.equal(asyncChecks, 0);
  assert.equal(notices.length, 1);
  assert.equal(notices[0][1], "warning");

  clearProviderOverride(cwd, "main-async", "graphify");
  const query = await overview();
  assert.equal(asyncChecks, 1);
  assert.deepEqual(query.details, { op: "overview" });
  assert.match(query.content[0].text, /^\[graphify overview/);
});

test("guarded child Graphify repairs before querying and warns on failure or parent cooldown", async t => {
  const cwd = makeTempDir(t);
  const env = process.env;
  process.env = { ...env, PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_PARENT_SESSION: "parent",
    KIT_HC_ROLE: "scout", XDG_CACHE_HOME: join(cwd, "cache") };
  delete process.env.PI_SUBAGENTS_HERDR_RUN_ID;
  t.after(() => { process.env = env; });

  const attempts = [];
  let fail = false;
  const { tools } = createSession({ PI_SUBAGENT_CHILD: "1" }, createGraphifyExtension({
    run: async () => assert.fail("only the guard may repair"),
    guard: async (...args) => {
      attempts.push(args);
      if (fail) throw new NavigationError("timeout", "graphify", "repair deadline reached");
      writeGraph(cwd, sampleGraph());
    },
    isIndexFreshFast: () => assert.fail("child must use the guard"),
  }));
  const closed = [];
  const ctx = { cwd, sessionManager: { getSessionId: () => "child" },
    abort: () => closed.push("abort"), shutdown: () => closed.push("shutdown") };
  const overview = () => tools.get("graphify_overview").execute("1", {}, undefined, undefined, ctx);
  const invalid = await tools.get("graphify_search").execute("1", { query: "   " }, undefined, undefined, ctx);
  assert.deepEqual(invalid.details, { op: "search", invalidInput: true });
  assert.match(invalid.content[0].text, /Correct the arguments and retry/);
  assert.deepEqual(attempts, []);
  assert.deepEqual(closed, []);
  assert.equal(getSessionNavState(cwd, "parent").cooldowns.graphify, undefined);
  assert.match((await overview()).content[0].text, /^\[graphify overview/);
  assert.deepEqual(attempts.splice(0), [[cwd, "graphify", false, { sessionKey: "parent" }]]);
  assert.deepEqual(closed, []);

  fail = true;
  const failed = await overview();
  assert.match(failed.content[0].text, /^\[navigation-warning:graphify\].*\(timeout\): repair deadline reached/);
  assert.deepEqual(failed.details, { op: "overview", unavailable: true, kind: "timeout" });
  assert.deepEqual(closed.splice(0), []);
  const state = getSessionNavState(cwd, "parent");
  assert.equal(state.cooldowns.graphify.kind, "timeout");
  assert.deepEqual(state.pendingFailures, []);
  assert.deepEqual(attempts.splice(0), [[cwd, "graphify", false, { sessionKey: "parent" }]]);
  assert.deepEqual((await overview()).details, failed.details);
  assert.deepEqual(closed.splice(0), []);
  assert.deepEqual(attempts, []);
  assert.deepEqual(getSessionNavState(cwd, "parent").cooldowns.graphify, state.cooldowns.graphify);
  assert.deepEqual(getSessionNavState(cwd, "parent").pendingFailures, []);

  process.env.KIT_HC_ROLE = "maintainer";
  assert.match((await overview()).content[0].text, /^\[navigation-warning:graphify\].*repair deadline reached/);
  assert.deepEqual(attempts, []);
  assert.deepEqual(closed, []);
  assert.deepEqual(getSessionNavState(cwd, "parent").pendingFailures, []);

  setProviderBypass(cwd, "parent", "graphify");
  assert.deepEqual((await overview()).details, { op: "overview", bypassed: true });
  assert.deepEqual(attempts, []);
  assert.deepEqual(closed, []);
});

test("guarded Graphify awaits resolveGitMetadataAsync and passes it to runGraphifyOperation in main and child sessions", async t => {
  const cwd = makeTempDir(t);
  const env = process.env;
  process.env = { ...env, PATH: "", XDG_CACHE_HOME: join(cwd, "cache") };
  for (const key of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD", "PI_SUBAGENT_PARENT_SESSION"]) delete process.env[key];
  t.after(() => { process.env = env; });

  writeGraph(cwd, sampleGraph());
  const resolvedCwds = [];
  const resolveGitMetadataAsync = async root => {
    resolvedCwds.push(root);
    return {
      isGitRepo: () => true,
      gitHead: () => "aaa1111111111111111111111111111111111111",
    };
  };

  // Main session: awaits resolveGitMetadataAsync without needing sync git on PATH.
  const main = createSession({}, createGraphifyExtension({
    run: async () => assert.fail("main session must not run CLI"),
    guard: async () => assert.fail("main session must not await guard"),
    isIndexFreshAsync: async () => true,
    resolveGitMetadataAsync,
  }));
  const mainRes = await main.tools.get("graphify_overview").execute("1", {}, undefined, undefined, {
    cwd,
    sessionManager: { getSessionId: () => "main-git-meta" },
  });
  assert.deepEqual(mainRes.details, { op: "overview" });
  assert.match(mainRes.content[0].text, /^\[graphify overview · freshness: current\]/);
  assert.deepEqual(resolvedCwds, [cwd]);

  // Child session: also awaits resolveGitMetadataAsync after guard.
  process.env.PI_SUBAGENT_CHILD = "1";
  process.env.PI_SUBAGENT_PARENT_SESSION = "parent-git-meta";
  const child = createSession({ PI_SUBAGENT_CHILD: "1" }, createGraphifyExtension({
    run: async () => assert.fail("child query must not run CLI"),
    guard: async () => {},
    resolveGitMetadataAsync,
  }));
  const childRes = await child.tools.get("graphify_overview").execute("2", {}, undefined, undefined, {
    cwd,
    sessionManager: { getSessionId: () => "child-git-meta" },
  });
  assert.deepEqual(childRes.details, { op: "overview" });
  assert.match(childRes.content[0].text, /^\[graphify overview · freshness: current\]/);
  assert.deepEqual(resolvedCwds, [cwd, cwd]);
});

test("guarded main Graphify falls back to background repair or read-only notice on stale race after isIndexFreshAsync", async t => {
  const cwd = makeTempDir(t);
  const env = process.env;
  process.env = { ...env, XDG_CACHE_HOME: join(cwd, "cache") };
  for (const key of ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD", "PI_SUBAGENT_PARENT_SESSION"]) delete process.env[key];
  t.after(() => { process.env = env; });

  writeGraph(cwd, sampleGraph());
  let bgCalls = 0;
  let head = "aaa1111111111111111111111111111111111111";
  const { hooks, tools } = createSession({}, createGraphifyExtension({
    run: async () => assert.fail("main session must not run CLI"),
    guard: async () => assert.fail("main session must not await guard"),
    async isIndexFreshAsync() {
      // Simulate workspace advancing to a new commit right after freshness check succeeds.
      head = "bbb2222222222222222222222222222222222222";
      return true;
    },
    async resolveGitMetadataAsync() {
      return { isGitRepo: () => true, gitHead: () => head };
    },
    async startBackgroundRepair(root, provider, opts) {
      bgCalls++;
      assert.deepEqual([root, provider, opts.sessionKey], [cwd, "graphify", "main-stale-race"]);
    },
  }));
  const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => "main-stale-race" } };
  const overview = () => tools.get("graphify_overview").execute("1", {}, undefined, undefined, ctx);

  // Writable main session: must not return stale graph as success; triggers background repair instead.
  const writableRes = await overview();
  assert.deepEqual(writableRes.details, { op: "overview", backgroundRepair: true });
  assert.doesNotMatch(writableRes.content[0].text, /freshness: stale/);
  assert.equal(bgCalls, 1);

  // Read-only main session: returns readOnly fallback without starting background repair.
  hooks.before_agent_start({ prompt: "read-only inspection" });
  const readOnlyRes = await overview();
  assert.deepEqual(readOnlyRes.details, { op: "overview", readOnly: true });
  assert.doesNotMatch(readOnlyRes.content[0].text, /freshness: stale/);
  assert.equal(bgCalls, 1);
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
