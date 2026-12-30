import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, delimiter, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import {
  audit, auditPath, backupAndRemoveGraphifyIndex, changedSince, classifyNavigationError, cleanupSessionNavState,
  clearProviderOverride, confirmRecovery, drainPendingFailures, ensureFresh, getActiveRepairs, getProviderCooldown,
  getSessionNavState, isEnvironmentError, isIndexFreshAsync, isIndexFreshFast, isProviderBypassed, isRepairInFlight,
  NavigationError, recordPendingFailure, recordProviderFailure, recoveryIdentity, REPAIR_COOLDOWN_MS,
  REPAIR_TIMEOUT_MS, resolveGitMetadataAsync, rootSessionKey, setProviderBypass, startBackgroundRepair,
  subscribeRepairActivity, workspaceFingerprint, workspaceFingerprintAsync, workspaceHead,
} from "../resources/extensions/lib/navigation-state.ts";

const exec = promisify(execFile);
const isWin = process.platform === "win32";
const modulePath = resolve("resources/extensions/lib/navigation-state.ts");
const moduleUrl = pathToFileURL(modulePath).href;
const runInProcess = (code, ...args) => exec(process.execPath, ["--input-type=module", "-e", code, ...args]);
const hasKind = (kind, provider) => error =>
  error instanceof NavigationError && error.kind === kind && error.provider === provider;
const currentCrg = JSON.stringify({ built_at_commit: "head", current_sha: "head", build_incomplete: false });
const staleCrg = JSON.stringify({ built_at_commit: "old", current_sha: "head", build_incomplete: false });

function fixture(t, git = true) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-navigation-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "repo");
  const bin = join(dir, "bin");
  const calls = join(dir, "calls");
  mkdirSync(cwd);
  mkdirSync(bin);
  const env = { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, XDG_CACHE_HOME: join(dir, "cache"), NAV_TEST_CALLS: calls };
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
  console.log(${JSON.stringify(currentCrg)});
} else {
  setTimeout(() => {
    const dir = name === "graphify" ? "graphify-out" : ".code-review-graph";
    const path = dir + (name === "graphify" ? "/graph.json" : "/graph.db");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path, JSON.stringify({ nodes: [], links: [] }));
  }, 150);
}
`, { mode: 0o700 });
  }
  const makeMockRun = name => async (args, root) => {
    appendFileSync(calls, JSON.stringify([name, ...args]) + "\n");
    if (args[0] === "status") return currentCrg;
    await delay(150);
    const outDir = name === "graphify" ? "graphify-out" : ".code-review-graph";
    const outFile = join(root, outDir, name === "graphify" ? "graph.json" : "graph.db");
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, JSON.stringify({ nodes: [], links: [] }));
    return "";
  };
  return {
    cwd, source, runGit, calls, bin,
    runCrg: makeMockRun("code-review-graph"),
    runGraphify: makeMockRun("graphify"),
    log: () => readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)),
  };
}

function writeIndex(cwd, provider, content = '{"nodes":[],"links":[]}') {
  const path = join(cwd, provider === "crg" ? ".code-review-graph/graph.db" : "graphify-out/graph.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function auditLog(cwd) {
  return readFileSync(auditPath(cwd), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

function markerPath(cwd, provider) {
  return join(dirname(auditPath(cwd)), `active-repair-${provider}.json`);
}

function sessionStatePath(cwd, key) {
  return join(dirname(auditPath(cwd)), `session-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`);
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

test("ensureFresh serializes cross-process builds, recovers dead owners, and audits refreshes", async t => {
  const { cwd, source, calls, log, runCrg } = fixture(t);
  await assert.rejects(ensureFresh(cwd, "crg", true), hasKind("read_only", "crg"));
  assert.equal(existsSync(calls), false);
  assert.equal(existsSync(dirname(auditPath(cwd))), false);
  const child = await runInProcess("console.log(process.pid)");
  const abandoned = join(dirname(auditPath(cwd)), "crg.json.lock", `${child.stdout.trim()}-abcdef`);
  mkdirSync(abandoned, { recursive: true });
  const winStub = `{ runCrg: async (args, root) => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    fs.appendFileSync(process.env.NAV_TEST_CALLS, JSON.stringify(["code-review-graph", ...args]) + "\\n");
    if (args[0] === "status") return ${JSON.stringify(currentCrg)};
    await new Promise(r => setTimeout(r, 150));
    const p = path.join(root, ".code-review-graph", "graph.db");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ nodes: [], links: [] }));
    return "";
  } }`;
  const run = () => runInProcess(
    `import { ensureFresh } from ${JSON.stringify(moduleUrl)}; await ensureFresh(process.argv[1], "crg", false${isWin ? `, ${winStub}` : ""});`, cwd);
  await Promise.all([run(), run()]);
  assert.equal(existsSync(abandoned), false);
  await ensureFresh(cwd, "crg", true);
  assert.deepEqual(log().map(call => call[1]), ["build", "status"]);
  appendFileSync(source, "// changed externally\n");
  await assert.rejects(ensureFresh(cwd, "crg", true), /read-only/);
  await ensureFresh(cwd, "crg", false, isWin ? { runCrg } : undefined);
  writeFileSync(join(cwd, ".code-review-graph", "graph.db"), "externally replaced");
  await assert.rejects(ensureFresh(cwd, "crg", true), /read-only/);
  await ensureFresh(cwd, "crg", false, isWin ? { runCrg } : undefined);
  assert.deepEqual(log().map(call => call[1]), ["build", "status", "status", "update", "status", "status", "update", "status"]);
  audit(cwd, { event: "routing" });
  assert.deepEqual(auditLog(cwd).map(({ event, action, outcome }) => [event, action, outcome]),
    [["refresh", "build", "success"], ["refresh", "update", "success"], ["refresh", "update", "success"], ["routing", undefined, undefined]]);
});

for (const insideGit of [true, false]) {
  test(`ensureFresh builds missing indexes despite workspace docs (Git workspace: ${insideGit})`, async t => {
    const { cwd, log, runCrg, runGraphify } = fixture(t, insideGit);
    const mockOpts = isWin ? { runCrg, runGraphify } : undefined;
    writeFileSync(join(cwd, "AGENTS.md"), "Run `graphify update .` or `code-review-graph build`.\n");
    writeFileSync(join(cwd, "README.md"), "See `graphify update .` and `code-review-graph build`.\n");
    for (const provider of ["crg", "graphify"]) {
      assert.equal(isIndexFreshFast(cwd, provider), false);
      await ensureFresh(cwd, provider, false, mockOpts);
      assert.equal(isIndexFreshFast(cwd, provider), true);
      await ensureFresh(cwd, provider, true, mockOpts);
    }
    assert.deepEqual(log(), [
      ["code-review-graph", "build", "--repo", cwd, "--no-follow-symlinks", "--quiet"],
      ["code-review-graph", "status", "--repo", cwd, "--json"],
      ["graphify", "update", cwd],
    ]);
    assert.deepEqual(auditLog(cwd).map(({ action }) => action), ["build", "build"]);
  });
}

test("confirmRecovery rejects unchanged or invalid Graphify output", async t => {
  const { cwd, calls } = fixture(t);
  const path = writeIndex(cwd, "graphify");
  const before = recoveryIdentity(cwd, "graphify");
  const fingerprint = workspaceFingerprint(cwd);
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

test("confirmRecovery checks CRG status for external builds", async t => {
  const { cwd, log, runCrg } = fixture(t);
  const before = recoveryIdentity(cwd, "crg");
  const fingerprint = workspaceFingerprint(cwd);
  assert.equal(before, undefined);
  await assert.rejects(confirmRecovery(cwd, "crg", before, fingerprint, isWin ? { runCrg } : undefined), /did not produce an index/);
  writeIndex(cwd, "crg");
  await confirmRecovery(cwd, "crg", before, fingerprint, isWin ? { runCrg } : undefined);
  await ensureFresh(cwd, "crg", true);
  assert.deepEqual(log().map(call => call[1]), ["status"]);
});

test("legacy stamps cannot certify workspaces that were never refreshed", async t => {
  const { cwd } = fixture(t);
  const runCrg = async () => currentCrg;
  writeIndex(cwd, "crg");
  await ensureFresh(cwd, "crg", false, { runCrg });
  const path = join(dirname(auditPath(cwd)), "crg.json");
  const { index, fingerprint } = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ index, fingerprint }));
  assert.equal(isIndexFreshFast(cwd, "crg"), false);
  await assert.rejects(ensureFresh(cwd, "crg", true), hasKind("read_only", "crg"));
});

test("ensureFresh refreshes a verified current index for dirty workspaces, then reuses clean verification", async t => {
  const { cwd, source } = fixture(t);
  writeIndex(cwd, "crg");
  const calls = [];
  const runCrg = async ([action]) => { calls.push(action); return currentCrg; };
  await ensureFresh(cwd, "crg", false, { runCrg });
  assert.equal(isIndexFreshFast(cwd, "crg"), true);
  assert.equal(await isIndexFreshAsync(cwd, "crg"), true);

  const untracked = join(cwd, "new-file.txt");
  writeFileSync(untracked, "new\n");
  assert.equal(isIndexFreshFast(cwd, "crg"), false);
  assert.equal(await isIndexFreshAsync(cwd, "crg"), false);
  await ensureFresh(cwd, "crg", false, { runCrg });
  assert.deepEqual(calls.splice(0), ["status", "update", "status", "status", "update", "status"]);
  assert.equal(await isIndexFreshAsync(cwd, "crg"), true);

  appendFileSync(source, "// modified\n");
  assert.equal(await isIndexFreshAsync(cwd, "crg"), false);
  await ensureFresh(cwd, "crg", false, { runCrg });
  assert.deepEqual(calls.splice(0), ["status", "update", "status"]);

  rmSync(untracked);
  writeFileSync(source, "const a = 1;\n");
  assert.equal(await isIndexFreshAsync(cwd, "crg"), false);
  await ensureFresh(cwd, "crg", false, { runCrg });
  assert.deepEqual(calls.splice(0), ["status", "update", "status"]);
  await ensureFresh(cwd, "crg", false, { runCrg });
  assert.deepEqual(calls, []);
});

test("ensureFresh updates stale CRG in place and accepts verified unchanged index contents", async t => {
  const { cwd } = fixture(t);
  writeIndex(cwd, "crg");
  const before = recoveryIdentity(cwd, "crg");
  const calls = [];
  const runCrg = async (args, root, { timeoutMs }) => {
    calls.push(args);
    assert.equal(root, cwd);
    assert.ok(timeoutMs > 0 && timeoutMs <= REPAIR_TIMEOUT_MS);
    return calls.length === 1 ? staleCrg : currentCrg;
  };
  await ensureFresh(cwd, "crg", false, { runCrg, timeoutMs: REPAIR_TIMEOUT_MS * 2 });
  assert.equal(recoveryIdentity(cwd, "crg"), before);
  assert.deepEqual(calls, [
    ["status", "--repo", cwd, "--json"],
    ["update", "--repo", cwd, "--no-follow-symlinks", "--quiet", "--wait"],
    ["status", "--repo", cwd, "--json"],
  ]);
  assert.equal(isIndexFreshFast(cwd, "crg"), true);
  assert.equal(auditLog(cwd)[0].action, "update");
});

for (const updateFailure of ["command", "verification", "rebuild too"]) {
  test(`ensureFresh falls back once after CRG update failure (${updateFailure})`, async t => {
    const { cwd } = fixture(t);
    writeIndex(cwd, "crg");
    const calls = [];
    const budgets = [];
    const snapshots = [];
    const unsubscribe = subscribeRepairActivity(() => snapshots.push(getActiveRepairs(cwd)));
    t.after(unsubscribe);
    const runCrg = async ([action], _root, { timeoutMs }) => {
      calls.push(action);
      budgets.push(timeoutMs);
      if (action === "status") {
        if (calls.includes("build")) return currentCrg;
        return calls.length === 1 ? staleCrg : '{"build_incomplete":true}';
      }
      if (updateFailure === "command" && action === "update") throw Error("update failed");
      if (updateFailure === "rebuild too" && action === "build") throw Error("build failed");
      return "";
    };
    const repair = ensureFresh(cwd, "crg", false, { runCrg, timeoutMs: 10_000 });
    if (updateFailure === "rebuild too") {
      await assert.rejects(repair, hasKind("repair_failed", "crg"));
      assert.deepEqual(calls, ["status", "update", "status", "build"]);
      assert.equal(isIndexFreshFast(cwd, "crg"), false);
    } else {
      await repair;
      assert.deepEqual(calls, updateFailure === "command" ? ["status", "update", "build", "status"]
        : ["status", "update", "status", "build", "status"]);
      assert.equal(isIndexFreshFast(cwd, "crg"), true);
    }
    assert.ok(budgets.every((budget, i) => budget <= (budgets[i - 1] ?? 10_000)));
    assert.deepEqual(snapshots.map(entries => entries[0]?.mode), ["update", "rebuild", undefined]);
    assert.equal(snapshots[0][0].startedAt, snapshots[1][0].startedAt);
    assert.equal(existsSync(markerPath(cwd, "crg")), false);
    const { action, outcome, kind } = auditLog(cwd)[0];
    assert.deepEqual([action, outcome, kind], updateFailure === "rebuild too"
      ? ["rebuild", "failure", "repair_failed"] : ["rebuild", "success", undefined]);
  });
}

for (const staleAfterUpdate of [false, true]) {
  test(`ensureFresh updates stale Graphify and rebuilds only if needed (still stale: ${staleAfterUpdate})`, async t => {
    const { cwd } = fixture(t);
    const index = writeIndex(cwd, "graphify", '{"nodes":[],"edges":[],"built_at_commit":"old"}');
    const manifest = join(dirname(index), "manifest.json");
    writeFileSync(manifest, "{}");
    let runs = 0;
    await ensureFresh(cwd, "graphify", false, { runGraphify: async args => {
      assert.deepEqual(args, ["update", cwd]);
      runs++;
      assert.equal(existsSync(index), runs === 1);
      assert.equal(existsSync(manifest), runs === 1);
      if (!staleAfterUpdate || runs === 2) writeIndex(cwd, "graphify");
      return "";
    } });
    assert.equal(runs, staleAfterUpdate ? 2 : 1);
    assert.equal(auditLog(cwd)[0].action, staleAfterUpdate ? "rebuild" : "update");
    assert.equal(isIndexFreshFast(cwd, "graphify"), true);
  });
}

test("ensureFresh rebuilds corrupt Graphify without removing a symlinked manifest", async t => {
  const { cwd, source } = fixture(t);
  const index = writeIndex(cwd, "graphify", "{ invalid JSON");
  const manifest = join(dirname(index), "manifest.json");
  symlinkSync(source, manifest);
  let runs = 0;
  await ensureFresh(cwd, "graphify", false, { runGraphify: async () => {
    runs++;
    assert.equal(existsSync(index), false);
    assert.equal(lstatSync(manifest).isSymbolicLink(), true);
    writeIndex(cwd, "graphify");
    return "";
  } });
  assert.equal(runs, 1);
  assert.equal(auditLog(cwd)[0].action, "rebuild");
  assert.equal(readFileSync(source, "utf8"), "const a = 1;\n");
});

for (const badStatus of ["incomplete", "invalid JSON", "DB error"]) {
  test(`ensureFresh rebuilds CRG directly on ${badStatus}`, async t => {
    const { cwd } = fixture(t);
    writeIndex(cwd, "crg");
    const calls = [];
    await ensureFresh(cwd, "crg", false, { runCrg: async ([action]) => {
      calls.push(action);
      if (calls.length !== 1) return currentCrg;
      if (badStatus === "DB error") throw Error("unable to open database");
      return badStatus === "incomplete" ? '{"build_incomplete":true}' : "not JSON";
    } });
    assert.deepEqual(calls, ["status", "build", "status"]);
    assert.equal(auditLog(cwd)[0].action, "rebuild");
  });
}

test("classifyNavigationError recognizes installation, permission, unsafe, timeout, and read-only errors", () => {
  for (const error of [
    { code: "ENOENT" }, new Error("wrapper", { cause: { code: "EACCES" } }), { code: "EPERM" },
    "CLI not found on PATH", "Unsafe graphify index", "Unsafe CRG journal", "Refusing to use unsafe DB",
    "spawn graphify ENOENT", "graphify binary not found on PATH",
  ]) {
    assert.equal(isEnvironmentError(error), true);
    assert.equal(classifyNavigationError(error, "crg").kind, "env");
  }
  assert.equal(isEnvironmentError(null), false);
  for (const [message, kind] of [["time out", "timeout"], ["timed out", "timeout"], ["read-only", "read_only"], ["failed", "repair_failed"]]) {
    assert.equal(classifyNavigationError(Error(message), "crg").kind, kind);
  }
  const classified = new NavigationError("env", "graphify", "unsafe");
  assert.equal(classifyNavigationError(classified, "crg"), classified);
});

test("ensureFresh skips repair on unsafe indexes and stops on an absent CLI", async t => {
  const { cwd, bin, source } = fixture(t, false);
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  symlinkSync(git, join(bin, "git"));
  process.env.PATH = bin;
  rmSync(join(bin, "graphify"));
  await assert.rejects(ensureFresh(cwd, "graphify", false), hasKind("env", "graphify"));
  symlinkSync(dirname(source), join(cwd, "graphify-out"));
  await assert.rejects(ensureFresh(cwd, "graphify", false, {
    runGraphify: async () => assert.fail("unsafe index must not run Graphify"),
  }), hasKind("env", "graphify"));
  const db = writeIndex(cwd, "crg");
  symlinkSync(source, `${db}-wal`);
  await assert.rejects(ensureFresh(cwd, "crg", false, {
    runCrg: async () => assert.fail("unsafe journal must not run CRG"),
  }), hasKind("env", "crg"));
  rmSync(db);
  await assert.rejects(ensureFresh(cwd, "crg", false, {
    runCrg: async () => assert.fail("unsafe journal must not run CRG even if the database is missing"),
  }), hasKind("env", "crg"));
  assert.equal(isIndexFreshFast(cwd, "graphify"), false);
  assert.equal(isIndexFreshFast(cwd, "crg"), false);
  assert.deepEqual(getActiveRepairs(cwd), []);
});

for (const stage of ["status", "update"]) {
  for (const kind of ["env", "timeout"]) {
    test(`ensureFresh does not rebuild after CRG ${stage} ${kind} error`, async t => {
      const { cwd } = fixture(t);
      writeIndex(cwd, "crg");
      const calls = [];
      await assert.rejects(ensureFresh(cwd, "crg", false, { runCrg: async ([action]) => {
        calls.push(action);
        if (action === stage) throw kind === "env" ? new Error("CLI not found on PATH") : new Error("CLI timed out");
        return staleCrg;
      } }), hasKind(kind, "crg"));
      assert.deepEqual(calls, stage === "status" ? ["status"] : ["status", "update"]);
      assert.deepEqual(getActiveRepairs(cwd), []);
    });
  }
}

for (const mock of [false, true]) {
  test(`ensureFresh caps repair time at 80ms and clears activity (mock CLI: ${mock})`, async t => {
    const { cwd } = fixture(t, false);
    const activity = [];
    let mockRun;
    const stop = subscribeRepairActivity(() => activity.push(getActiveRepairs(cwd)[0]?.mode));
    t.after(stop);
    const start = performance.now();
    await assert.rejects(ensureFresh(cwd, "graphify", false, {
      timeoutMs: 80,
      ...(mock ? { runGraphify: () => (mockRun = delay(500).then(() => { throw Error("late rejection"); })) } : {}),
    }), hasKind("timeout", "graphify"));
    assert.ok(performance.now() - start < 400);
    assert.deepEqual(activity, ["build", undefined]);
    assert.deepEqual(getActiveRepairs(cwd), []);
    assert.equal(existsSync(markerPath(cwd, "graphify")), false);
    assert.equal(isRepairInFlight(cwd, "graphify"), false);
    assert.equal(auditLog(cwd)[0].kind, "timeout");
    await delay(200);
    assert.equal(existsSync(join(cwd, "graphify-out", "graph.json")), false);
    if (mockRun) await assert.rejects(mockRun, /late rejection/);
  });
}

test("ensureFresh coalesces callers by real path and exposes active repair until completion", async t => {
  const { cwd } = fixture(t);
  const alias = `${cwd}-alias`;
  symlinkSync(cwd, alias);
  const { promise: running, resolve: hasStarted } = Promise.withResolvers();
  const { promise: waiting, resolve: finish } = Promise.withResolvers();
  const activity = [];
  const stop = subscribeRepairActivity(() => activity.push(getActiveRepairs(cwd)));
  t.after(stop);
  let runs = 0;
  const runGraphify = async () => {
    runs++;
    hasStarted();
    await waiting;
    writeIndex(cwd, "graphify");
    return "";
  };
  const first = ensureFresh(cwd, "graphify", false, { runGraphify });
  const second = ensureFresh(alias, "graphify", false, { runGraphify });
  assert.equal(isRepairInFlight(cwd, "graphify"), true);
  await running;
  const [runningActivity] = getActiveRepairs(alias);
  assert.deepEqual(runningActivity, { provider: "graphify", mode: "build", cwd, startedAt: runningActivity.startedAt, pid: process.pid });
  const path = markerPath(cwd, "graphify");
  if (!isWin) assert.equal(lstatSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), runningActivity);
  assert.equal(isRepairInFlight(alias, "graphify"), true);
  assert.equal(isRepairInFlight(cwd, "crg"), false);
  await assert.rejects(ensureFresh(cwd, "graphify", true), hasKind("read_only", "graphify"));
  finish();
  await Promise.all([first, second]);
  assert.equal(runs, 1);
  assert.deepEqual(activity, [[runningActivity], []]);
  assert.equal(isRepairInFlight(cwd, "graphify"), false);
  assert.equal(existsSync(path), false);
  assert.equal(isIndexFreshFast(alias, "graphify"), true);
});

test("getActiveRepairs reads foreign markers and removes dead-PID markers", async t => {
  const { cwd } = fixture(t);
  const pid = Number((await runInProcess("console.log(process.pid)")).stdout);
  const dead = markerPath(cwd, "crg");
  const live = markerPath(cwd, "graphify");
  const liveMarker = { provider: "graphify", mode: "update", cwd, startedAt: Date.now(), pid: process.ppid };
  mkdirSync(dirname(dead), { recursive: true });
  writeFileSync(dead, JSON.stringify({ ...liveMarker, provider: "crg", pid }));
  writeFileSync(live, JSON.stringify(liveMarker));
  assert.deepEqual(getActiveRepairs(cwd), [liveMarker]);
  assert.equal(existsSync(dead), false);
  assert.equal(existsSync(live), true);
});

test("startBackgroundRepair reports completion and consumes repair and callback rejections", async t => {
  const { cwd } = fixture(t);
  const results = [];
  const unhandled = error => assert.fail(`unexpected unhandled rejection: ${error}`);
  process.on("unhandledRejection", unhandled);
  t.after(() => process.off("unhandledRejection", unhandled));
  await startBackgroundRepair(cwd, "graphify", {
    runGraphify: async () => { throw Error("build failed"); },
    onComplete: async (outcome, error) => {
      results.push([outcome, error]);
      throw Error("observer failed");
    },
  });
  assert.deepEqual(getActiveRepairs(cwd), []);
  assert.equal(existsSync(markerPath(cwd, "graphify")), false);
  assert.equal(isRepairInFlight(cwd, "graphify"), false);
  const options = {
    runGraphify: async () => { writeIndex(cwd, "graphify"); return ""; },
    onComplete: (...args) => { results.push(args); },
  };
  void startBackgroundRepair(cwd, "graphify", options);
  await startBackgroundRepair(cwd, "graphify", options);
  await delay(0);
  assert.equal(results[0][0], "failure");
  assert.ok(hasKind("repair_failed", "graphify")(results[0][1]));
  assert.deepEqual(results.slice(1), [["success"], ["success"]]);
});

test("ensureFresh does not rebuild or stamp when source changes during an incremental update", async t => {
  const { cwd, source } = fixture(t);
  writeIndex(cwd, "graphify", '{"nodes":[],"links":[],"built_at_commit":"old"}');
  let runs = 0;
  await assert.rejects(ensureFresh(cwd, "graphify", false, { runGraphify: async () => {
    runs++;
    writeIndex(cwd, "graphify");
    appendFileSync(source, "// changed during refresh\n");
    return "";
  } }), /Workspace changed/);
  assert.equal(runs, 1);
  assert.equal(isIndexFreshFast(cwd, "graphify"), false);
  assert.deepEqual(getActiveRepairs(cwd), []);
});

test("ensureFresh updates an already-current Graphify index on a dirty tree", async t => {
  const { cwd, source, log, runGraphify } = fixture(t);
  writeIndex(cwd, "graphify", JSON.stringify({ nodes: [], edges: [], built_at_commit: workspaceHead(cwd) }));
  appendFileSync(source, "// dirty\n");
  assert.equal(isIndexFreshFast(cwd, "graphify"), false);
  await assert.rejects(ensureFresh(cwd, "graphify", true), hasKind("read_only", "graphify"));
  assert.equal(existsSync(dirname(auditPath(cwd))), false);
  await ensureFresh(cwd, "graphify", false, { runGraphify });
  assert.deepEqual(log(), [["graphify", "update", cwd]]);
  if (!isWin) assert.equal(lstatSync(join(dirname(auditPath(cwd)), "graphify.json")).mode & 0o777, 0o600);
  await ensureFresh(cwd, "graphify", true);
  assert.equal(isIndexFreshFast(cwd, "graphify"), true);
  writeFileSync(join(cwd, "untracked.mjs"), "export const added = 1;");
  await assert.rejects(ensureFresh(cwd, "graphify", true), hasKind("read_only", "graphify"));
  await ensureFresh(cwd, "graphify", false, { runGraphify });
  await ensureFresh(cwd, "graphify", false, { runGraphify });
  assert.deepEqual(log(), [["graphify", "update", cwd], ["graphify", "update", cwd]]);
});

test("ensureFresh accepts an unborn CRG repository without rebuilding", async t => {
  const { cwd, runGit } = fixture(t, false);
  runGit("init", "-q");
  writeIndex(cwd, "crg");
  const calls = [];
  await ensureFresh(cwd, "crg", false, { runCrg: async ([action]) => {
    calls.push(action);
    return '{"vcs":"git","built_at_commit":null,"current_sha":"","build_incomplete":false}';
  } });
  assert.deepEqual(calls, ["status", "update", "status"]);
  assert.equal(isIndexFreshFast(cwd, "crg"), true);
});

test("rootSessionKey extracts the parent UUID and handles fallback keys", () => {
  const uuid = "abcde012-d4e5-4567-8a9b-123456789abc";
  assert.equal(rootSessionKey("child", `/sessions/2026-01-01_${uuid}.jsonl`), uuid);
  assert.equal(rootSessionKey(`timestamp_${uuid}.jsonl`), uuid);
  assert.equal(rootSessionKey("child", "  parent  "), "parent");
  assert.equal(rootSessionKey("  explicit key  "), "explicit key");
  assert.equal(rootSessionKey("child", "  "), "default");
  assert.equal(rootSessionKey(), "default");
});

test("session navigation state isolates overrides by session and expires only temporary cooldowns", t => {
  const { cwd } = fixture(t, false);
  const session = "session-a";
  const empty = { bypasses: {}, cooldowns: {}, pendingFailures: [] };
  assert.deepEqual(getSessionNavState(cwd, session), empty);
  const now = 1_000;
  assert.equal(REPAIR_COOLDOWN_MS, 300_000);
  const repair = recordProviderFailure(cwd, session, "crg", "repair", "invalid index", now);
  const timeout = recordProviderFailure(cwd, session, "lsp", "timeout", "slow", now);
  const env = recordProviderFailure(cwd, session, "graphify", "env", "not installed", now);
  assert.equal(timeout.until, now + REPAIR_COOLDOWN_MS);
  assert.deepEqual(getProviderCooldown(cwd, session, "crg", now + REPAIR_COOLDOWN_MS - 1), repair);
  assert.equal(getProviderCooldown(cwd, session, "crg", now + REPAIR_COOLDOWN_MS), undefined);
  assert.equal(getProviderCooldown(cwd, session, "lsp", now + REPAIR_COOLDOWN_MS), undefined);
  assert.deepEqual(getProviderCooldown(cwd, session, "graphify", Number.MAX_SAFE_INTEGER), env);
  assert.equal(env.until, undefined);
  recordPendingFailure(cwd, session, "crg", "repair", "invalid index");
  recordPendingFailure(cwd, session, "lsp", "timeout", "slow");
  setProviderBypass(cwd, session, "crg", "try another provider");
  assert.equal(isProviderBypassed(cwd, session, "crg"), true);
  assert.deepEqual(getSessionNavState(cwd, "session-b"), empty);
  assert.equal(getProviderCooldown(cwd, session, "crg", now), undefined);
  assert.deepEqual(getSessionNavState(cwd, session).pendingFailures.map(group => group.provider), ["lsp"]);
  const path = sessionStatePath(cwd, session);
  if (!isWin) assert.equal(lstatSync(path).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).bypasses.crg.reason, "try another provider");
  clearProviderOverride(cwd, session, "lsp");
  assert.equal(getProviderCooldown(cwd, session, "lsp", now), undefined);
  assert.deepEqual(getSessionNavState(cwd, session).pendingFailures, []);
  assert.equal(isProviderBypassed(cwd, session, "crg"), true);
  clearProviderOverride(cwd, session, "crg");
  assert.equal(isProviderBypassed(cwd, session, "crg"), false);
  clearProviderOverride(cwd, session);
  assert.deepEqual(getSessionNavState(cwd, session), empty);
  writeFileSync(path, "corrupt JSON");
  assert.deepEqual(getSessionNavState(cwd, session), empty);
  setProviderBypass(cwd, session, "graphify");
  assert.equal(isProviderBypassed(cwd, session, "graphify"), true);
  cleanupSessionNavState(cwd, session);
  cleanupSessionNavState(cwd, session);
  assert.equal(existsSync(path), false);
  assert.deepEqual(getSessionNavState(cwd, session), empty);
});

test("recordPendingFailure groups matching failures and drainPendingFailures consumes them once", async t => {
  const { cwd } = fixture(t, false);
  const session = "shared";
  setProviderBypass(cwd, session, "lsp");
  for (const [i, agent] of ["worker", "worker", "scout", "", "  "].entries()) {
    recordPendingFailure(cwd, session, "crg", "env", "not installed", agent, 100 + i);
  }
  recordPendingFailure(cwd, session, "crg", "timeout", "not installed");
  recordPendingFailure(cwd, session, "graphify", "env", "not installed");
  recordPendingFailure(cwd, session, "crg", "env", "different reason");
  const drain = () => runInProcess(
    `import { drainPendingFailures } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(drainPendingFailures(process.argv[1], process.argv[2])));`, cwd, session);
  const results = await Promise.all([drain(), drain()]);
  const groups = results.map(({ stdout }) => JSON.parse(stdout)).sort((a, b) => a.length - b.length);
  assert.deepEqual(groups[0], []);
  assert.equal(groups[1].length, 4);
  assert.deepEqual(groups[1][0], {
    provider: "crg", kind: "env", reason: "not installed", count: 5, agents: ["worker", "scout"], firstAt: 100, lastAt: 104,
  });
  assert.deepEqual(drainPendingFailures(cwd, session), []);
  assert.equal(isProviderBypassed(cwd, session, "lsp"), true);
});

test("ensureFresh restores Graphify graph.json and manifest.json when rebuild fails", async t => {
  const { cwd } = fixture(t);
  const corruptGraph = "{ corrupt graph payload";
  const originalManifest = '{"files":{"source.js":"abc123"}}';
  const index = writeIndex(cwd, "graphify", corruptGraph);
  const manifest = join(dirname(index), "manifest.json");
  writeFileSync(manifest, originalManifest);

  await assert.rejects(ensureFresh(cwd, "graphify", false, {
    runGraphify: async () => {
      assert.equal(existsSync(index), false);
      assert.equal(existsSync(manifest), false);
      const err = new Error("spawn graphify ENOENT");
      err.code = "ENOENT";
      throw err;
    },
  }), hasKind("env", "graphify"));
  assert.equal(readFileSync(index, "utf8"), corruptGraph);
  assert.equal(readFileSync(manifest, "utf8"), originalManifest);

  // Verification failure after CLI writes invalid output also restores the original files.
  await assert.rejects(ensureFresh(cwd, "graphify", false, {
    runGraphify: async () => {
      writeFileSync(index, "{}");
      return "";
    },
  }), hasKind("repair_failed", "graphify"));
  assert.equal(readFileSync(index, "utf8"), corruptGraph);
  assert.equal(readFileSync(manifest, "utf8"), originalManifest);
});

test("ensureFresh coalesces cross-process failed repairs, respects cooldown inside lock, and clears on override/success", async t => {
  const { cwd, bin, calls, log } = fixture(t);
  const cacheDirectory = dirname(auditPath(cwd));
  const lockDir = join(cacheDirectory, "graphify.json.lock");
  const owner = `${process.pid}-11111111-2222-3333-4444-555555555555`;
  const lastRepairFile = join(cacheDirectory, "graphify-last-repair.json");
  const crgLastRepairFile = join(cacheDirectory, "crg-last-repair.json");

  // 1. Lock-waiting caller consumes persisted last-repair failure with 0 CLI calls.
  mkdirSync(join(lockDir, owner), { recursive: true, mode: 0o700 });
  const fp = await workspaceFingerprintAsync(cwd);
  let cliRuns = 0;
  const waiter = ensureFresh(cwd, "graphify", false, {
    runGraphify: async () => { cliRuns++; return ""; },
  });
  await delay(60);
  writeFileSync(lastRepairFile, JSON.stringify({
    fingerprint: fp, kind: "env", message: "graphify binary not found on PATH", completedAt: Date.now() + 5,
  }), { mode: 0o600 });
  rmSync(lockDir, { recursive: true, force: true });
  await assert.rejects(waiter, error =>
    error instanceof NavigationError && error.kind === "env" && error.provider === "graphify"
    && /not found on PATH/.test(error.message));
  assert.equal(cliRuns, 0);

  // 2. clearProviderOverride removes <provider>-last-repair.json (single provider vs all).
  writeFileSync(crgLastRepairFile, JSON.stringify({
    fingerprint: fp, kind: "repair_failed", message: "crg failed", completedAt: Date.now(),
  }), { mode: 0o600 });
  clearProviderOverride(cwd, "session-1", "graphify");
  assert.equal(existsSync(lastRepairFile), false);
  assert.equal(existsSync(crgLastRepairFile), true);
  clearProviderOverride(cwd, "session-1");
  assert.equal(existsSync(crgLastRepairFile), false);

  // 3. Session cooldown checked inside the lock prevents repair without calling CLI.
  recordProviderFailure(cwd, "session-1", "graphify", "repair", "recent failure");
  await assert.rejects(ensureFresh(cwd, "graphify", false, {
    sessionKey: "session-1",
    runGraphify: async () => { cliRuns++; return ""; },
  }), error =>
    error instanceof NavigationError && error.kind === "repair_failed" && error.provider === "graphify"
    && error.message === "recent failure");
  assert.equal(cliRuns, 0);
  clearProviderOverride(cwd, "session-1", "graphify");

  // 4. Two real cross-process callers where the first fails coalesce to a single CLI call.
  writeFileSync(join(bin, "graphify"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.NAV_TEST_CALLS, JSON.stringify(["graphify", ...process.argv.slice(2)]) + "\\n");
setTimeout(() => { console.error("simulated failure"); process.exit(1); }, 150);
`, { mode: 0o700 });
  const failStub = `{ runGraphify: async args => {
    const fs = await import("node:fs");
    fs.appendFileSync(process.env.NAV_TEST_CALLS, JSON.stringify(["graphify", ...args]) + "\\n");
    await new Promise(r => setTimeout(r, 150));
    throw new Error("simulated failure");
  } }`;
  const runChild = () => runInProcess(
    `import { ensureFresh } from ${JSON.stringify(moduleUrl)};
    try { await ensureFresh(process.argv[1], "graphify", false${isWin ? `, ${failStub}` : ""}); console.log("ok"); }
    catch (err) { console.log(JSON.stringify({ kind: err.kind, provider: err.provider })); }`, cwd);
  const outcomes = (await Promise.all([runChild(), runChild()])).map(({ stdout }) => JSON.parse(stdout.trim()));
  assert.deepEqual(outcomes, [
    { kind: "repair_failed", provider: "graphify" },
    { kind: "repair_failed", provider: "graphify" },
  ]);
  assert.equal(log().length, 1);
  assert.equal(existsSync(lastRepairFile), true);
  if (!isWin) assert.equal(lstatSync(lastRepairFile).mode & 0o777, 0o600);

  // 5. Successful repair removes <provider>-last-repair.json.
  clearProviderOverride(cwd, "session-1", "graphify");
  writeFileSync(lastRepairFile, JSON.stringify({
    fingerprint: fp, kind: "repair_failed", message: "old failure", completedAt: Date.now() - 10_000,
  }), { mode: 0o600 });
  await ensureFresh(cwd, "graphify", false, {
    runGraphify: async () => { writeIndex(cwd, "graphify"); return ""; },
  });
  assert.equal(existsSync(lastRepairFile), false);
  assert.equal(existsSync(calls), true);
});

test("workspaceFingerprintAsync and isIndexFreshAsync match sync format, fast-return without git, and yield in startBackgroundRepair", async t => {
  const { cwd, source, runGit, bin } = fixture(t);

  // Matches sync workspaceFingerprint across clean, dirty, staged, and untracked states.
  assert.equal(await workspaceFingerprintAsync(cwd), workspaceFingerprint(cwd));
  writeFileSync(source, "const a = 2;\n");
  assert.equal(await workspaceFingerprintAsync(cwd), workspaceFingerprint(cwd));
  runGit("add", ".");
  assert.equal(await workspaceFingerprintAsync(cwd), workspaceFingerprint(cwd));
  writeFileSync(join(cwd, "extra.js"), "export const b = 1;\n");
  assert.equal(await workspaceFingerprintAsync(cwd), workspaceFingerprint(cwd));

  // Non-Git workspace also matches sync fingerprint.
  const nonGit = fixture(t, false);
  assert.equal(await workspaceFingerprintAsync(nonGit.cwd), workspaceFingerprint(nonGit.cwd));

  // Spy on git calls to prove isIndexFreshAsync & isIndexFreshFast fast-return without spawning git
  // when the index or stamp is missing.
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const gitCalls = join(dirname(bin), "git-calls");
  writeFileSync(join(bin, "git"), `#!/usr/bin/env node
const fs = require("node:fs");
const cp = require("node:child_process");
fs.appendFileSync(${JSON.stringify(gitCalls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const res = cp.spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: "inherit" });
process.exit(res.status ?? 1);
`, { mode: 0o700 });

  assert.equal(await isIndexFreshAsync(cwd, "graphify"), false);
  assert.equal(isIndexFreshFast(cwd, "graphify"), false);
  assert.equal(existsSync(gitCalls), false);

  // Index exists, stamp still missing -> still fast-returns without spawning git.
  writeIndex(cwd, "graphify");
  assert.equal(await isIndexFreshAsync(cwd, "graphify"), false);
  assert.equal(isIndexFreshFast(cwd, "graphify"), false);
  assert.equal(existsSync(gitCalls), false);

  // After stamping, isIndexFreshAsync returns true; after workspace edits, returns false.
  await ensureFresh(cwd, "graphify", false, {
    runGraphify: async () => { writeIndex(cwd, "graphify"); return ""; },
  });
  assert.equal(await isIndexFreshAsync(cwd, "graphify"), true);
  appendFileSync(source, "// edit after stamp\n");
  assert.equal(await isIndexFreshAsync(cwd, "graphify"), false);

  // Never throws on missing cwd.
  assert.equal(await isIndexFreshAsync(join(cwd, "does-not-exist"), "graphify"), false);

  // startBackgroundRepair yields before starting lock/fingerprinting.
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const bg = startBackgroundRepair(cwd, "graphify", {
    runGraphify: async () => {
      markStarted();
      await gate;
      writeIndex(cwd, "graphify");
      return "";
    },
  });
  assert.equal(isRepairInFlight(cwd, "graphify"), false);
  await started;
  assert.equal(isRepairInFlight(cwd, "graphify"), true);
  release();
  await bg;
  assert.equal(await isIndexFreshAsync(cwd, "graphify"), true);
});

test("backupAndRemoveGraphifyIndex rolls back graph.json when unlinking manifest.json throws", t => {
  const { cwd } = fixture(t, false);
  const originalGraph = Buffer.from('{"nodes":[{"id":"n1"}],"links":[]}\n');
  const originalManifest = Buffer.from('{"files":{"source.js":{"mtime":123}}}\n');
  const index = writeIndex(cwd, "graphify", originalGraph);
  const manifest = join(dirname(index), "manifest.json");
  writeFileSync(manifest, originalManifest);

  const unlinked = [];
  assert.throws(() => backupAndRemoveGraphifyIndex(cwd, path => {
    unlinked.push(path);
    if (path === index) {
      rmSync(path, { force: true });
      assert.equal(existsSync(index), false);
      return;
    }
    if (path === manifest) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  }), /EACCES: permission denied/);

  assert.deepEqual(unlinked, [index, manifest]);
  assert.deepEqual(readFileSync(index), originalGraph);
  assert.deepEqual(readFileSync(manifest), originalManifest);
});

test("resolveGitMetadataAsync reports repo status and HEAD asynchronously", async t => {
  const gitRepo = fixture(t, true);
  const gitMeta = await resolveGitMetadataAsync(gitRepo.cwd);
  assert.equal(gitMeta.isGitRepo(), true);
  assert.equal(gitMeta.gitHead(), workspaceHead(gitRepo.cwd));

  const nonGit = fixture(t, false);
  const nonGitMeta = await resolveGitMetadataAsync(nonGit.cwd);
  assert.equal(nonGitMeta.isGitRepo(), false);
  assert.equal(nonGitMeta.gitHead(), undefined);
});
