import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureAgents, configureHerdrTabs, findRtkBin } from "../kit.mjs";
import { probeRtk } from "../lib/rtk.mjs";
import {
  createMockContext,
  createMockPi,
  installPiModuleStubs,
  setStubAgentDir,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { createRtkExtension } = await import("../resources/extensions/rtk.ts");
const {
  defaultStatePath,
  findRtkBinary,
  formatRtkStatus,
  isDisabledByEnv,
  loadRtkState,
  rewriteBashCommand,
  saveRtkState,
  shouldAttemptRewrite,
} = await import("../resources/extensions/lib/rtk.ts");

const isWin = process.platform === "win32";
const repoRoot = join(import.meta.dirname, "..");

function makeTempDir(t, prefix = "agent-kit-rtk-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("findRtkBinary resolves PATH, RTK_INSTALL_DIR, and platform fallbacks", () => {
  const seen = new Set(["/opt/homebrew/bin/rtk", "/custom/bin/rtk", "C:\\Users\\dev\\.cargo\\bin\\rtk.exe"]);
  const exists = (p) => seen.has(p);

  assert.equal(findRtkBinary({ PATH: "/custom/bin:/usr/bin" }, "darwin", "/Users/dev", exists), "/custom/bin/rtk");
  assert.equal(findRtkBinary({ PATH: "/usr/bin", RTK_INSTALL_DIR: "/custom/bin" }, "darwin", "/Users/dev", exists), "/custom/bin/rtk");
  assert.equal(findRtkBinary({ PATH: "/usr/bin" }, "darwin", "/Users/dev", exists), "/opt/homebrew/bin/rtk");
  assert.equal(findRtkBinary({ PATH: "" }, "win32", "C:\\Users\\dev", exists), "C:\\Users\\dev\\.cargo\\bin\\rtk.exe");
  assert.equal(findRtkBinary({ PATH: "/usr/bin" }, "linux", "/home/dev", () => false), undefined);
});

test("shouldAttemptRewrite and isDisabledByEnv skip bypasses and already-rewritten commands", () => {
  assert.equal(isDisabledByEnv({ PI_KIT_RTK: "0" }), true);
  assert.equal(isDisabledByEnv({ PI_KIT_RTK: "off" }), true);
  assert.equal(isDisabledByEnv({ RTK_DISABLED: "1" }), true);
  assert.equal(isDisabledByEnv({ RTK_BYPASS: "true" }), true);
  assert.equal(isDisabledByEnv({ PI_KIT_RTK: "1" }), false);

  assert.equal(shouldAttemptRewrite("git status", { enabled: true, env: {} }), true);
  assert.equal(shouldAttemptRewrite("   ", { enabled: true, env: {} }), false);
  assert.equal(shouldAttemptRewrite("git status", { enabled: false, env: {} }), false);
  assert.equal(shouldAttemptRewrite("git status", { enabled: true, env: { PI_KIT_RTK: "0" } }), false);
  assert.equal(shouldAttemptRewrite("rtk git status", { enabled: true, env: {} }), false);
  assert.equal(shouldAttemptRewrite("FOO=bar rtk git status", { enabled: true, env: {} }), false);
  assert.equal(shouldAttemptRewrite("/opt/homebrew/bin/rtk ls", { enabled: true, env: {} }), false);
  assert.equal(shouldAttemptRewrite("RTK_BYPASS=1 git status", { enabled: true, env: {} }), false);
});

test("rewriteBashCommand handles exit codes 0, 1, 2, 3, same output, and errors", async () => {
  // Exit 0 -> rewritten
  let res = await rewriteBashCommand("git status", {
    enabled: true,
    bin: "/usr/bin/rtk",
    env: {},
    runner: async (_bin, args) => {
      assert.deepEqual(args, ["rewrite", "--", "git status"]);
      return { exitCode: 0, stdout: "rtk git status\n", stderr: "" };
    },
  });
  assert.deepEqual(res, { kind: "rewritten", command: "rtk git status", exitCode: 0 });

  // Exit 3 -> rewritten (RTK standard when no allow rules configured), ignores stderr warning
  res = await rewriteBashCommand("git log -n 5", {
    enabled: true,
    bin: "/usr/bin/rtk",
    env: {},
    runner: async () => ({
      exitCode: 3,
      stdout: "rtk git log -n 5\n",
      stderr: "[rtk] /!\\ No hook installed\n",
    }),
  });
  assert.deepEqual(res, { kind: "rewritten", command: "rtk git log -n 5", exitCode: 3 });

  // Exit 1 -> unsupported, unchanged
  res = await rewriteBashCommand("echo hello", {
    enabled: true,
    bin: "/usr/bin/rtk",
    env: {},
    runner: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
  });
  assert.deepEqual(res, { kind: "unchanged", reason: "unsupported", exitCode: 1 });

  // Exit 2 with stdout message -> blocked
  res = await rewriteBashCommand("rm -rf /", {
    enabled: true,
    bin: "/usr/bin/rtk",
    env: {},
    runner: async () => ({ exitCode: 2, stdout: "Denied by rtk pipeline rule\n", stderr: "" }),
  });
  assert.deepEqual(res, { kind: "blocked", reason: "Denied by rtk pipeline rule" });

  // Exit 2 with empty stdout -> fail-open (defer to host)
  res = await rewriteBashCommand("git push --force", {
    enabled: true,
    bin: "/usr/bin/rtk",
    env: {},
    runner: async () => ({ exitCode: 2, stdout: "", stderr: "" }),
  });
  assert.deepEqual(res, { kind: "unchanged", reason: "unsupported", exitCode: 2 });

  // Identical output -> unchanged
  res = await rewriteBashCommand("git status", {
    enabled: true,
    bin: "/usr/bin/rtk",
    env: {},
    runner: async () => ({ exitCode: 3, stdout: "git status\n", stderr: "" }),
  });
  assert.deepEqual(res, { kind: "unchanged", reason: "same", exitCode: 3 });

  // Timeout / error / thrown -> fail-open
  res = await rewriteBashCommand("git status", {
    enabled: true,
    bin: "/usr/bin/rtk",
    env: {},
    runner: async () => ({ exitCode: null, stdout: "", stderr: "ETIMEDOUT" }),
  });
  assert.deepEqual(res, { kind: "unchanged", reason: "error", exitCode: null });

  res = await rewriteBashCommand("git status", {
    enabled: true,
    bin: "/usr/bin/rtk",
    env: {},
    runner: async () => { throw new Error("boom"); },
  });
  assert.deepEqual(res, { kind: "unchanged", reason: "error" });
});

test("rtk state persists via atomic JSON and falls back cleanly on corrupt/missing files", (t) => {
  const dir = makeTempDir(t);
  const path = defaultStatePath(dir);
  assert.deepEqual(loadRtkState(path), { enabled: true });

  saveRtkState(path, { enabled: false });
  assert.deepEqual(loadRtkState(path), { enabled: false });

  writeFileSync(path, "{corrupt json", "utf8");
  assert.deepEqual(loadRtkState(path), { enabled: true });
});

test("rtk Pi extension rewrites bash tool_call, ignores powershell/user_bash, and handles /rtk commands", async (t) => {
  const agentDir = makeTempDir(t);
  setStubAgentDir(agentDir);
  const calls = [];
  const runner = async (bin, args) => {
    calls.push([bin, ...args]);
    if (args[0] === "rewrite") {
      const cmd = args[2];
      if (cmd === "git status") return { exitCode: 3, stdout: "rtk git status\n", stderr: "" };
      if (cmd === "blocked-cmd") return { exitCode: 2, stdout: "Blocked by policy\n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    if (args[0] === "--version") return { exitCode: 0, stdout: "rtk 1.4.0\n", stderr: "" };
    if (args[0] === "gain") return { exitCode: 0, stdout: "Saved 12,345 tokens (78%)\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };

  const harness = createMockPi();
  createRtkExtension({
    findBin: () => "/opt/homebrew/bin/rtk",
    runner,
    env: {},
  })(harness.pi);

  const session = createMockContext();
  await harness.emit("session_start", {}, session.ctx);

  // Bash command rewritten in place
  const bashEvent = { type: "tool_call", toolCallId: "1", toolName: "bash", input: { command: "git status" } };
  const bashResult = await harness.emit("tool_call", bashEvent, session.ctx);
  assert.equal(bashResult, undefined);
  assert.equal(bashEvent.input.command, "rtk git status");
  assert.deepEqual(session.notifications, [{ message: "Using RTK · bash", level: "info" }]);

  // PowerShell command untouched
  const psEvent = { type: "tool_call", toolCallId: "2", toolName: "powershell", input: { command: "git status" } };
  await harness.emit("tool_call", psEvent, session.ctx);
  assert.equal(psEvent.input.command, "git status");

  // Non-shell tool untouched
  const readEvent = { type: "tool_call", toolCallId: "3", toolName: "read", input: { path: "kit.json" } };
  await harness.emit("tool_call", readEvent, session.ctx);
  assert.equal(readEvent.input.path, "kit.json");

  // Deny exit code 2 with message blocks tool_call
  const denyEvent = { type: "tool_call", toolCallId: "4", toolName: "bash", input: { command: "blocked-cmd" } };
  const denyResult = await harness.emit("tool_call", denyEvent, session.ctx);
  assert.deepEqual(denyResult, { block: true, reason: "Blocked by policy" });
  for (const command of ["unsupported", "rtk git status"]) {
    await harness.emit("tool_call", { ...bashEvent, input: { command } }, session.ctx);
  }
  assert.equal(session.notifications.length, 1);

  // /rtk status reports count and version
  const cmd = harness.commands.get("rtk");
  assert.ok(cmd);
  await cmd.handler("status", session.ctx);
  assert.match(session.notifications.at(-1).message, /RTK: on \| v1\.4\.0 \(\/opt\/homebrew\/bin\/rtk\) \| rewrites this session: 1/);

  for (const [toolName, field] of [["exec_command", "cmd"], ["shell_command", "command"]]) {
    const input = { [field]: "git status", workdir: "/tmp", tty: true };
    await harness.emit("tool_call", { ...bashEvent, toolName, input }, session.ctx);
    assert.deepEqual(input, { [field]: "rtk git status", workdir: "/tmp", tty: true });
    assert.equal(session.notifications.at(-1).message, `Using RTK · ${toolName}`);
    const invalid = { [field]: ["git", "status"] };
    await harness.emit("tool_call", { ...bashEvent, toolName, input: invalid }, session.ctx);
    assert.deepEqual(invalid[field], ["git", "status"]);
  }
  await cmd.handler("status", session.ctx);
  assert.match(session.notifications.at(-1).message, /rewrites this session: 3/);

  // RTK prints text by default and rejects --text.
  await cmd.handler("gain", session.ctx);
  assert.match(session.notifications.at(-1).message, /Saved 12,345 tokens/);
  assert.ok(calls.some((c) => c[1] === "gain" && c.length === 2));

  // /rtk off disables rewriting and persists across session_start
  await cmd.handler("off", session.ctx);
  await harness.emit("session_start", {}, session.ctx);
  const pausedEvent = { type: "tool_call", toolCallId: "5", toolName: "bash", input: { command: "git status" } };
  await harness.emit("tool_call", pausedEvent, session.ctx);
  assert.equal(pausedEvent.input.command, "git status");
  assert.equal(session.notifications.filter(n => n.message.startsWith("Using RTK")).length, 3);

  // /rtk on re-enables rewriting
  await cmd.handler("on", session.ctx);
  const resumedEvent = { type: "tool_call", toolCallId: "6", toolName: "bash", input: { command: "git status" } };
  await harness.emit("tool_call", resumedEvent, session.ctx);
  assert.equal(resumedEvent.input.command, "rtk git status");
});

test("rtk extension degrades silently when rtk binary is missing", async (t) => {
  setStubAgentDir(makeTempDir(t));
  let runnerCalled = false;
  const harness = createMockPi();
  createRtkExtension({
    findBin: () => undefined,
    runner: async () => { runnerCalled = true; return { exitCode: 0, stdout: "", stderr: "" }; },
    env: {},
  })(harness.pi);

  const session = createMockContext();
  await harness.emit("session_start", {}, session.ctx);

  const bashEvent = { type: "tool_call", toolCallId: "1", toolName: "bash", input: { command: "git status" } };
  await harness.emit("tool_call", bashEvent, session.ctx);
  assert.equal(bashEvent.input.command, "git status");
  assert.equal(runnerCalled, false);
  assert.equal(session.notifications.length, 0);

  const cmd = harness.commands.get("rtk");
  await cmd.handler("status", session.ctx);
  assert.match(session.notifications.at(-1).message, /inactive \(rtk binary not found\)/);
  assert.match(
    formatRtkStatus({ enabled: true, disabledByEnv: false, bin: undefined, version: undefined, rewriteCount: 0 }),
    /inactive/,
  );
});

test("configureAgents wires rtk.ts for worker and scout on POSIX and configureHerdrTabs strips it cleanly", () => {
  const managed = new Set(["pi-subagents", "pi-lsp-adapter", "pi-openai-codex-compat"]);

  const macSettings = {};
  configureAgents(macSettings, managed, "darwin");
  const macRoles = macSettings.subagents.agentOverrides;
  assert.ok(macRoles.worker.subagentOnlyExtensions.some((p) => /extensions[/\\]rtk\.ts$/.test(p)));
  assert.ok(macRoles.scout.subagentOnlyExtensions.some((p) => /extensions[/\\]rtk\.ts$/.test(p)));
  assert.ok(!macRoles.reviewer.subagentOnlyExtensions.some((p) => /extensions[/\\]rtk\.ts$/.test(p)));

  configureHerdrTabs(macSettings, "darwin");
  assert.equal(macRoles.worker.machine, "local");
  assert.equal(macRoles.scout.machine, "local");
  assert.deepEqual(macRoles.worker.subagentOnlyExtensions, ["npm:pi-lsp-adapter", "npm:pi-openai-codex-compat"]);
  assert.deepEqual(macRoles.scout.subagentOnlyExtensions, ["npm:pi-lsp-adapter"]);

  const winSettings = {};
  configureAgents(winSettings, managed, "win32");
  const winRoles = winSettings.subagents.agentOverrides;
  assert.ok(!winRoles.worker.subagentOnlyExtensions.some((p) => p.endsWith("rtk.ts")));
  assert.ok(!winRoles.scout.subagentOnlyExtensions.some((p) => p.endsWith("rtk.ts")));
});

test("doctor checks rtk binary when kit.rtk.enabled is true", async (t) => {
  const { doctor } = await import("../doctor.mjs");
  const home = makeTempDir(t);
  const repo = makeTempDir(t);
  const agent = join(home, ".pi/agent");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [] }));
  writeFileSync(join(repo, "kit.json"), JSON.stringify({
    pi: "1.10.0",
    rtk: { enabled: true },
    settings: { packages: [] },
  }));

  const runDoc = async (findRtk) => {
    const logs = [];
    const origLog = console.log;
    const prevExit = process.exitCode;
    console.log = (...parts) => logs.push(parts.join(" "));
    process.exitCode = undefined;
    try {
      await doctor({
        args: [],
        repo,
        home,
        agent,
        roots: {},
        findRtk,
        exec: (cmd, argv) => (cmd === "/opt/homebrew/bin/rtk" ? "rtk 1.4.0" : argv[0] === "--version" ? "1.10.0" : "ready"),
        json: (p) => JSON.parse(readFileSync(p, "utf8")),
      });
    } finally {
      console.log = origLog;
      process.exitCode = prevExit;
    }
    return logs.join("\n");
  };

  assert.match(await runDoc(() => "/opt/homebrew/bin/rtk"), /\[OK\] rtk 1\.4\.0 \(\/opt\/homebrew\/bin\/rtk\)/);
  assert.match(await runDoc(() => undefined), /\[WARN\] rtk not found/);
});

test("findRtkBin and probeRtk work and dry-run reports RTK status", { skip: isWin }, (t) => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const repo = makeTempDir(t);
  for (const file of ["kit.mjs", "doctor.mjs", "update.mjs"]) {
    copyFileSync(join(repoRoot, file), join(repo, file));
  }
  cpSync(join(repoRoot, "lib"), join(repo, "lib"), { recursive: true });
  writeFileSync(join(repo, "kit.json"), JSON.stringify({
    pi: "1.10.0",
    rtk: { enabled: true },
    settings: { packages: [] },
  }, null, 2) + "\n");

  const rtkShim = join(binDir, "rtk");
  writeFileSync(rtkShim, "#!/bin/sh\necho 'rtk 1.4.0'\n", { mode: 0o755 });
  chmodSync(rtkShim, 0o755);
  assert.equal(findRtkBin(home, "darwin", { PATH: binDir }), rtkShim);
  assert.deepEqual(probeRtk({ enabled: false }), { enabled: false, skipped: false, bin: null, action: "disabled" });
  assert.equal(probeRtk({ enabled: true }, { skipRtk: true }).action, "skipped");

  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: "" };
  const outFound = execFileSync(process.execPath, [join(repo, "kit.mjs"), "install", "--dry-run"], { env, encoding: "utf8" });
  assert.match(outFound, /RTK found/);

  const outSkipped = execFileSync(process.execPath, [join(repo, "kit.mjs"), "install", "--dry-run", "--no-rtk"], { env, encoding: "utf8" });
  assert.match(outSkipped, /RTK skipped/);
});
