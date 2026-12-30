import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { audit, auditPath, changedSince, confirmRecovery, ensureFresh, recoveryIdentity, workspaceFingerprint, workspaceHead } from "../resources/extensions/lib/navigation-state.ts";
import { createCrgExtension } from "../resources/extensions/crg.ts";
import { createGraphifyExtension } from "../resources/extensions/graphify.ts";

const exec = promisify(execFile);

function fixture(t, git = true) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-navigation-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "repo");
  const bin = join(dir, "bin");
  const calls = join(dir, "calls");
  mkdirSync(cwd);
  mkdirSync(bin);
  const env = { PATH: `${bin}:${process.env.PATH}`, XDG_CACHE_HOME: join(dir, "cache"), NAV_TEST_CALLS: calls };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const runGit = (...args) => execFileSync("git", args, { cwd });
  const source = join(cwd, "source.js");
  writeFileSync(source, "const a = 1;\n");
  if (git) {
    runGit("init", "-q");
    runGit("add", ".");
    runGit("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
  }
  for (const name of ["graphify", "code-review-graph"]) {
    writeFileSync(join(bin, name), `#!/usr/bin/env node
const fs = require("node:fs");
const name = ${JSON.stringify(name)};
const args = process.argv.slice(2);
fs.appendFileSync(process.env.NAV_TEST_CALLS, JSON.stringify([name, ...args]) + "\\n");
if (args[0] === "status") {
  console.log(JSON.stringify({ built_at_commit: "head", current_sha: "head", build_incomplete: fs.existsSync("incomplete") }));
} else {
  setTimeout(() => {
    if (fs.existsSync("edit-during-refresh")) fs.appendFileSync("source.js", "// external edit\\n");
    const dir = name === "graphify" ? "graphify-out" : ".code-review-graph";
    const path = dir + (name === "graphify" ? "/graph.json" : "/graph.db");
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync("no-op")) fs.utimesSync(path, 0, 0);
    else fs.writeFileSync(path, fs.existsSync("invalid") ? "{}" : JSON.stringify({
      nodes: [], links: [], generation: fs.readFileSync(process.env.NAV_TEST_CALLS, "utf8").split("\\n").length,
    }));
  }, 150);
}
`, { mode: 0o700 });
  }
  return { cwd, source, runGit, calls, log: () => readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) };
}

function writeIndex(cwd, provider, content = '{"nodes":[],"links":[]}') {
  const path = join(cwd, provider === "crg" ? ".code-review-graph/graph.db" : "graphify-out/graph.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

test("workspaceHead and changedSince detect committed paths, scoped to the working directory", t => {
  const { cwd, source, runGit } = fixture(t);
  const head = workspaceHead(cwd);
  assert.match(head, /^[0-9a-f]+$/);
  assert.deepEqual(changedSince(cwd, head), []);
  const nested = join(cwd, "nested");
  const newPath = join(nested, "file with spaces.js");
  mkdirSync(nested);
  writeFileSync(newPath, "new file");
  rmSync(source);
  runGit("add", ".");
  runGit("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "changed");
  assert.notEqual(workspaceHead(cwd), head);
  assert.deepEqual(changedSince(cwd, head).sort(), [newPath, source].sort());
  assert.deepEqual(changedSince(nested, head), [newPath]);
});

test("workspaceFingerprint detects HEAD, repeated dirty edits, staged-only changes, and untracked files", t => {
  const { cwd, source, runGit } = fixture(t);
  const snapshot = new Map();
  const clean = workspaceFingerprint(cwd, snapshot);
  assert.equal(snapshot.size, 0);
  writeFileSync(source, "const a = 2;\n");
  const blob1 = runGit("hash-object", "-w", "source.js").toString().trim();
  const dirty = workspaceFingerprint(cwd, snapshot);
  const dirtySource = snapshot.get(source);
  assert.equal(typeof dirtySource, "string");
  writeFileSync(source, "const a = 3;\n");
  const blob2 = runGit("hash-object", "-w", "source.js").toString().trim();
  const edited = workspaceFingerprint(cwd, snapshot);
  assert.notEqual(snapshot.get(source), dirtySource);
  assert.notEqual(dirty, clean);
  assert.notEqual(edited, dirty);
  runGit("add", ".");
  const staged = workspaceFingerprint(cwd);
  assert.notEqual(staged, edited);
  // Change only the staged blob while leaving the same staged status and worktree metadata.
  writeFileSync(source, "const a = 4;\n");
  runGit("update-index", "--cacheinfo", "100644", blob1, "source.js");
  const otherStage = workspaceFingerprint(cwd);
  runGit("update-index", "--cacheinfo", "100644", blob2, "source.js");
  assert.notEqual(workspaceFingerprint(cwd), otherStage);
  runGit("add", ".");
  runGit("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "changed");
  const committed = workspaceFingerprint(cwd, snapshot);
  assert.equal(snapshot.size, 0);
  assert.notEqual(committed, clean);
  writeFileSync(join(cwd, "new.js"), "new file");
  assert.notEqual(workspaceFingerprint(cwd), committed);
});

test("ensureFresh serializes cross-process updates, recovers dead owners, and audits refreshes", async t => {
  const { cwd, source, calls, log } = fixture(t);
  await assert.rejects(ensureFresh(cwd, "crg", true), /read-only/);
  assert.equal(existsSync(calls), false);
  writeIndex(cwd, "crg");
  const child = await exec(process.execPath, ["-e", "console.log(process.pid)"]);
  const abandoned = join(dirname(auditPath(cwd)), "crg.json.lock", `${child.stdout.trim()}-abcdef`);
  mkdirSync(abandoned, { recursive: true });
  const module = resolve("resources/extensions/lib/navigation-state.ts");
  const run = () => exec(process.execPath, ["--input-type=module", "-e",
    `import { ensureFresh } from ${JSON.stringify(module)}; await ensureFresh(process.argv[1], "crg", false);`, cwd]);
  await Promise.all([run(), run()]);
  assert.equal(existsSync(abandoned), false);
  await ensureFresh(cwd, "crg", true);
  assert.deepEqual(log().map(call => call[1]), ["update", "status"]);
  assert.ok(log()[0].includes("--wait"));
  appendFileSync(source, "// changed externally\n");
  await assert.rejects(ensureFresh(cwd, "crg", true), /read-only/);
  await ensureFresh(cwd, "crg", false);
  writeFileSync(join(cwd, ".code-review-graph", "graph.db"), "externally replaced");
  await assert.rejects(ensureFresh(cwd, "crg", true), /read-only/);
  await ensureFresh(cwd, "crg", false);
  assert.deepEqual(log().map(call => call[1]), ["update", "status", "update", "status", "update", "status"]);
  audit(cwd, { event: "routing" });
  assert.deepEqual(readFileSync(auditPath(cwd), "utf8").trim().split("\n").map(line => {
    const { event, action, outcome } = JSON.parse(line);
    return [event, action, outcome];
  }), [["refresh", "update", "success"], ["refresh", "update", "success"], ["refresh", "update", "success"], ["routing", undefined, undefined]]);
});

test("ensureFresh does not stamp an incomplete index or a workspace changed during Graphify refresh", async t => {
  const { cwd, log } = fixture(t);
  writeIndex(cwd, "graphify");
  const marker = join(cwd, "edit-during-refresh");
  writeFileSync(marker, "");
  await assert.rejects(ensureFresh(cwd, "graphify", false), /Workspace changed/);
  await assert.rejects(ensureFresh(cwd, "graphify", true), /read-only/);
  rmSync(marker);
  const invalid = join(cwd, "invalid");
  writeFileSync(invalid, "");
  await assert.rejects(ensureFresh(cwd, "graphify", false), /valid graph/);
  rmSync(invalid);
  await ensureFresh(cwd, "graphify", false);
  await ensureFresh(cwd, "graphify", true);
  assert.deepEqual(log(), Array.from({ length: 3 }, () => ["graphify", "update", cwd]));
  writeIndex(cwd, "crg");
  writeFileSync(join(cwd, "incomplete"), "");
  await assert.rejects(ensureFresh(cwd, "crg", false), /complete index/);
  assert.match(readFileSync(auditPath(cwd), "utf8"), /"outcome":"failure"/);
});

for (const insideGit of [true, false]) {
  test(`ensureFresh never builds a missing index (Git workspace: ${insideGit})`, async t => {
    const { cwd, calls } = fixture(t, insideGit);
    for (const provider of ["crg", "graphify"]) {
      await assert.rejects(ensureFresh(cwd, provider, false), /No existing .*Automatic builds are disabled/);
    }
    assert.equal(existsSync(calls), false);
  });
}

test("ensureFresh defers stale refresh to documented recovery and confirmRecovery rejects unchanged or invalid Graphify output", async t => {
  const { cwd, calls } = fixture(t);
  writeFileSync(join(cwd, "AGENTS.md"), "Run `graphify update .`.\n");
  writeFileSync(join(cwd, "README.md"), "Run `graphify update .` using the workspace configuration.\n");
  await assert.rejects(ensureFresh(cwd, "graphify", false), /missing.*workspace recovery instructions.*\n- AGENTS\.md:1\n- README\.md:1/);
  const path = writeIndex(cwd, "graphify");
  const before = recoveryIdentity(cwd, "graphify");
  const fingerprint = workspaceFingerprint(cwd);
  await assert.rejects(ensureFresh(cwd, "graphify", false), /stale or unverified.*workspace recovery instructions/);
  utimesSync(path, 0, 0);
  assert.equal(recoveryIdentity(cwd, "graphify"), before);
  await assert.rejects(confirmRecovery(cwd, "graphify", before, fingerprint), /did not change/);
  writeIndex(cwd, "graphify", "{}");
  await assert.rejects(confirmRecovery(cwd, "graphify", before, fingerprint), /valid graph/);
  await assert.rejects(ensureFresh(cwd, "graphify", true), /read-only/);
  writeIndex(cwd, "graphify", '{"nodes":[{"id":"new"}],"links":[]}');
  await confirmRecovery(cwd, "graphify", before, fingerprint);
  await ensureFresh(cwd, "graphify", true);
  assert.equal(existsSync(calls), false);
});

test("confirmRecovery rejects a changed workspace even if the new index is valid", async t => {
  const { cwd, source } = fixture(t);
  const fingerprint = workspaceFingerprint(cwd);
  appendFileSync(source, "// changed during recovery\n");
  writeIndex(cwd, "graphify");
  await assert.rejects(confirmRecovery(cwd, "graphify", undefined, fingerprint), /Workspace changed/);
  await assert.rejects(ensureFresh(cwd, "graphify", true), /read-only/);
});

test("recoveryIdentity includes CRG WAL contents, but not an empty journal", t => {
  const { cwd } = fixture(t);
  const index = writeIndex(cwd, "crg");
  const main = recoveryIdentity(cwd, "crg");
  writeFileSync(`${index}-wal`, "");
  assert.equal(recoveryIdentity(cwd, "crg"), main);
  writeFileSync(`${index}-wal`, "updated pages");
  const withWal = recoveryIdentity(cwd, "crg");
  assert.notEqual(withWal, main);
  utimesSync(`${index}-wal`, 0, 0);
  assert.equal(recoveryIdentity(cwd, "crg"), withWal);
});

test("confirmRecovery only checks CRG status for external builds, and ensureFresh rejects no-op refresh", async t => {
  const { cwd, log } = fixture(t);
  const before = recoveryIdentity(cwd, "crg");
  const fingerprint = workspaceFingerprint(cwd);
  assert.equal(before, undefined);
  await assert.rejects(confirmRecovery(cwd, "crg", before, fingerprint), /did not produce an index/);
  writeIndex(cwd, "crg");
  await confirmRecovery(cwd, "crg", before, fingerprint);
  await ensureFresh(cwd, "crg", true);
  writeFileSync(join(cwd, "no-op"), "");
  await assert.rejects(ensureFresh(cwd, "crg", false), /did not change/);
  await assert.rejects(ensureFresh(cwd, "crg", true), /read-only/);
  assert.deepEqual(log().map(call => call[1]), ["status", "update"]);
});

test("graph tools surface recovery instructions and read-only refusals as failures", async t => {
  const { cwd, calls } = fixture(t);
  const previous = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previous;
  });
  writeFileSync(join(cwd, "AGENTS.md"), "Run `code-review-graph build` or `graphify update .` as appropriate.\n");
  for (const [create, name] of [[createCrgExtension, "crg_search"], [createGraphifyExtension, "graphify_search"]]) {
    const tools = new Map();
    const hooks = new Map();
    let queries = 0;
    create({ guard: ensureFresh, run: async () => { queries++; throw new Error("unexpected query"); } })({
      on: (event, handler) => hooks.set(event, handler),
      registerTool: tool => tools.set(tool.name, tool),
    });
    const run = () => tools.get(name).execute("id", { query: "source" }, undefined, undefined, { cwd });
    const recovery = await run();
    assert.equal(recovery.details.failed, true);
    assert.match(recovery.content[0].text, /AGENTS\.md:1/);
    hooks.get("before_agent_start")({ prompt: "read-only search" });
    const restricted = await run();
    assert.equal(restricted.details.failed, true);
    assert.match(restricted.content[0].text, /read-only/);
    assert.equal(queries, 0);
  }
  assert.equal(existsSync(calls), false);
});
