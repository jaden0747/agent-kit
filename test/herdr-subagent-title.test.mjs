import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  createMockContext,
  createMockPi,
  installPiModuleStubs,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const {
  HERDR_PI_SOURCE,
  HERDR_SUBAGENT_METADATA_SOURCE,
  applyHerdrSubagentTitles,
  buildSubagentDisplayTitles,
  extractFirstUserPromptFromEntries,
  extractSourceRunId,
  extractTaskSummary,
  isDefaultSubagentTabLabel,
  isHerdrSubagentEnv,
  parseActiveAgentFromSystemPrompt,
  readSubagentStatusHint,
  resolveSubagentStatusPath,
  sendHerdrSocketRequest,
  truncateDisplayText,
} = await import("../resources/extensions/lib/herdr-subagent-title.ts");

const { createHerdrSubagentTitleExtension } = await import(
  "../resources/extensions/herdr-subagent-title.ts"
);

test("isHerdrSubagentEnv activates only for placed pi-subagents Herdr tabs", () => {
  const valid = {
    HERDR_ENV: "1",
    HERDR_SOCKET_PATH: "/tmp/herdr.sock",
    HERDR_TAB_ID: "w1:tE",
    PI_SUBAGENTS_HERDR_BRIDGE: "1",
  };
  assert.equal(isHerdrSubagentEnv(valid), true);
  assert.equal(isHerdrSubagentEnv({ ...valid, PI_SUBAGENTS_HERDR_BRIDGE: undefined }), false);
  assert.equal(isHerdrSubagentEnv({ ...valid, HERDR_ENV: "0" }), false);
  assert.equal(isHerdrSubagentEnv({ ...valid, HERDR_TAB_ID: "" }), false);
  assert.equal(isHerdrSubagentEnv({ ...valid, HERDR_SOCKET_PATH: "   " }), false);
});

test("isDefaultSubagentTabLabel matches only machine-generated subagent-<hex> labels", () => {
  assert.equal(isDefaultSubagentTabLabel("subagent-5ad8a4ee"), true);
  assert.equal(isDefaultSubagentTabLabel("subagent-0fc9b487"), true);
  assert.equal(isDefaultSubagentTabLabel("worker: fix auth"), false);
  assert.equal(isDefaultSubagentTabLabel("subagent-notes"), false);
  assert.equal(isDefaultSubagentTabLabel("1"), false);
  assert.equal(isDefaultSubagentTabLabel(undefined), false);
});

test("parseActiveAgentFromSystemPrompt extracts built-in and user subagent kinds", () => {
  assert.equal(
    parseActiveAgentFromSystemPrompt('Base prompt\n\n<active_agent name="worker"/>\n\nDetails'),
    "worker",
  );
  assert.equal(
    parseActiveAgentFromSystemPrompt("<active_agent name='evidence-auditor'/>"),
    "evidence-auditor",
  );
  assert.equal(
    parseActiveAgentFromSystemPrompt('<active_agent name="reporter" />'),
    "reporter",
  );
  assert.equal(parseActiveAgentFromSystemPrompt("No tag here"), undefined);
  assert.equal(parseActiveAgentFromSystemPrompt('<active_agent name="../bad"/>'), undefined);
});

test("extractSourceRunId strips safeRunId suffix and rejects traversal", () => {
  assert.equal(
    extractSourceRunId("15e95c47-39d7-4a2e-9a6b-045fefb1f7d5_9d43d9065ad8a4ee"),
    "15e95c47-39d7-4a2e-9a6b-045fefb1f7d5",
  );
  assert.equal(extractSourceRunId("not-a-safe-run-id"), undefined);
  assert.equal(extractSourceRunId("../escape_9d43d9065ad8a4ee"), undefined);
});

test("readSubagentStatusHint resolves single-step and multi-step parallel status files", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "herdr-title-test-"));
  try {
    const runId = "15e95c47-39d7-4a2e-9a6b-045fefb1f7d5_9d43d9065ad8a4ee";
    const statusPath = resolveSubagentStatusPath(runId, {
      env: { PI_SUBAGENTS_TEMP_ROOT: dir },
    });
    assert.ok(statusPath);
    mkdirSync(path.dirname(statusPath), { recursive: true });

    writeFileSync(
      statusPath,
      JSON.stringify({
        steps: [
          {
            agent: "delegate",
            label: "herdr-test-delegate",
            sessionName: "delegate: herdr-test-delegate",
            sessionFile: "/tmp/sessions/run-0/session.jsonl",
          },
        ],
      }),
    );

    assert.deepEqual(
      readSubagentStatusHint(runId, "/tmp/sessions/run-0/session.jsonl", {
        env: { PI_SUBAGENTS_TEMP_ROOT: dir },
      }),
      {
        agent: "delegate",
        label: "herdr-test-delegate",
        sessionName: "delegate: herdr-test-delegate",
      },
    );

    // Parallel multi-step status: must match exact sessionFile, never guess.
    writeFileSync(
      statusPath,
      JSON.stringify({
        steps: [
          {
            agent: "scout",
            label: "map-files",
            sessionFile: "/tmp/sessions/run-0/session.jsonl",
          },
          {
            agent: "reviewer",
            label: "[prompt redacted]",
            sessionName: "reviewer: audit diff",
            sessionFile: "/tmp/sessions/run-1/session.jsonl",
          },
        ],
      }),
    );

    assert.deepEqual(
      readSubagentStatusHint(runId, "/tmp/sessions/run-1/session.jsonl", {
        env: { PI_SUBAGENTS_TEMP_ROOT: dir },
      }),
      {
        agent: "reviewer",
        sessionName: "reviewer: audit diff",
      },
    );

    assert.equal(
      readSubagentStatusHint(runId, "/tmp/sessions/unknown/session.jsonl", {
        env: { PI_SUBAGENTS_TEMP_ROOT: dir },
      }),
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractTaskSummary cleans Task prefixes, wrapper lines, markdown, and redundant agent names", () => {
  assert.equal(
    extractTaskSummary("Task: Fix auth timeout in login flow\nAdd regression tests.", "worker"),
    "Fix auth timeout in login flow",
  );
  assert.equal(
    extractTaskSummary("[Read from: README.md]\n\nTask:\n# Architecture Overview\nDetails", "reporter"),
    "Architecture Overview",
  );
  assert.equal(
    extractTaskSummary("Task: scout - inspect kit.mjs Herdr tab setup", "scout"),
    "inspect kit.mjs Herdr tab setup",
  );
  assert.equal(extractTaskSummary("Task: \u001b[31mRedacted\u001b[0m", "worker"), "Redacted");
});

test("buildSubagentDisplayTitles formats readable tab labels with subagent kind", () => {
  const fromLabel = buildSubagentDisplayTitles({
    agentKind: "delegate",
    label: "herdr-test-delegate",
    prompt: "Task: ignore me when explicit label exists",
  });
  assert.deepEqual(fromLabel, {
    agentKind: "delegate",
    summary: "herdr-test-delegate",
    tabLabel: "delegate: herdr-test-delegate",
    paneTitle: "herdr-test-delegate",
    displayAgent: "pi:delegate",
    terminalTitle: "π delegate: herdr-test-delegate",
  });

  // Deduplicates when label repeats agentKind and falls back to task prompt.
  const deduped = buildSubagentDisplayTitles({
    agentKind: "worker",
    label: "worker",
    prompt: "Task: Fix login timeout in OAuth callback handler for local sessions",
  });
  assert.ok(deduped);
  assert.equal(deduped.displayAgent, "pi:worker");
  assert.ok(deduped.tabLabel.startsWith("worker: Fix login timeout"));
  assert.ok(Array.from(deduped.tabLabel).length <= 42);
  assert.ok(deduped.tabLabel.endsWith("…"));

  // Bare agentKind when no summary exists.
  const bare = buildSubagentDisplayTitles({ agentKind: "oracle" });
  assert.deepEqual(bare, {
    agentKind: "oracle",
    summary: "",
    tabLabel: "oracle",
    paneTitle: "oracle",
    displayAgent: "pi:oracle",
    terminalTitle: "π oracle",
  });

  assert.equal(buildSubagentDisplayTitles({ prompt: "Task: missing agent" }), undefined);
});

test("truncateDisplayText breaks at word boundaries when reasonable", () => {
  assert.equal(truncateDisplayText("short title", 20), "short title");
  assert.equal(truncateDisplayText("Fix login timeout in OAuth callback", 24), "Fix login timeout in…");
});

test("extractFirstUserPromptFromEntries reads string or text-block user prompts", () => {
  assert.equal(
    extractFirstUserPromptFromEntries([
      { type: "session" },
      { type: "message", message: { role: "assistant", content: "ignored" } },
      {
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "Task: Inspect tests" }] },
      },
    ]),
    "Task: Inspect tests",
  );
});

test("applyHerdrSubagentTitles renames default subagent tab and respects manual user renames", async () => {
  const calls = [];
  let currentTabLabel = "subagent-5ad8a4ee";
  const rpc = async (req) => {
    calls.push(req);
    if (req.method === "tab.get") {
      return { id: req.id, result: { type: "tab_info", tab: { tab_id: "w1:tE", label: currentTabLabel } } };
    }
    if (req.method === "tab.rename") {
      currentTabLabel = String(req.params.label);
      return { id: req.id, result: { type: "tab_info", tab: { tab_id: "w1:tE", label: currentTabLabel } } };
    }
    return { id: req.id, result: { ok: true } };
  };

  const titles1 = buildSubagentDisplayTitles({ agentKind: "worker" });
  assert.ok(titles1);
  const res1 = await applyHerdrSubagentTitles({
    tabId: "w1:tE",
    paneId: "w1:pE",
    titles: titles1,
    seq: 1,
    rpc,
  });
  assert.equal(res1.tabRenamed, true);
  assert.equal(res1.userRenamed, false);
  assert.equal(currentTabLabel, "worker");

  // Upgrading our own previous label succeeds.
  const titles2 = buildSubagentDisplayTitles({ agentKind: "worker", label: "fix-auth" });
  assert.ok(titles2);
  const res2 = await applyHerdrSubagentTitles({
    tabId: "w1:tE",
    paneId: "w1:pE",
    titles: titles2,
    lastAppliedTabLabel: res1.appliedTabLabel,
    seq: 2,
    rpc,
  });
  assert.equal(res2.tabRenamed, true);
  assert.equal(currentTabLabel, "worker: fix-auth");

  // Manual user rename must never be overwritten.
  currentTabLabel = "my custom tab";
  const titles3 = buildSubagentDisplayTitles({ agentKind: "worker", label: "other-task" });
  assert.ok(titles3);
  const res3 = await applyHerdrSubagentTitles({
    tabId: "w1:tE",
    paneId: "w1:pE",
    titles: titles3,
    lastAppliedTabLabel: res2.appliedTabLabel,
    seq: 3,
    rpc,
  });
  assert.equal(res3.tabRenamed, false);
  assert.equal(res3.userRenamed, true);
  assert.equal(currentTabLabel, "my custom tab");
  assert.equal(
    calls.filter((c) => c.method === "pane.report_metadata").at(-1)?.params.source,
    HERDR_SUBAGENT_METADATA_SOURCE,
  );
  assert.equal(
    calls.filter((c) => c.method === "pane.report_metadata").at(-1)?.params.applies_to_source,
    HERDR_PI_SOURCE,
  );
});

test("extension is a no-op outside placed Herdr subagents or in non-TUI mode", async () => {
  const mockNoEnv = createMockPi();
  createHerdrSubagentTitleExtension({ env: { HERDR_ENV: "1" } })(mockNoEnv.pi);
  assert.equal(mockNoEnv.eventHandlers.size, 0);

  const calls = [];
  const mockNonTui = createMockPi();
  createHerdrSubagentTitleExtension({
    env: {
      HERDR_ENV: "1",
      HERDR_SOCKET_PATH: "/tmp/herdr.sock",
      HERDR_TAB_ID: "w1:tE",
      HERDR_PANE_ID: "w1:pE",
      PI_SUBAGENTS_HERDR_BRIDGE: "1",
    },
    rpc: async (req) => {
      calls.push(req);
      return { id: req.id, result: {} };
    },
  })(mockNonTui.pi);

  const { ctx } = createMockContext({ mode: "print" });
  await mockNonTui.emit("session_start", { reason: "startup" }, ctx);
  await mockNonTui.emit("agent_start", {}, ctx);
  assert.equal(calls.length, 0);
});

test("extension renames sync placed Herdr tab on agent_start using active_agent + prompt", async () => {
  const calls = [];
  const terminalTitles = [];
  let tabLabel = "subagent-0fc9b487";

  const mock = createMockPi();
  createHerdrSubagentTitleExtension({
    env: {
      HERDR_ENV: "1",
      HERDR_SOCKET_PATH: "/tmp/herdr.sock",
      HERDR_TAB_ID: "w1:tM",
      HERDR_PANE_ID: "w1:pM",
      PI_SUBAGENTS_HERDR_BRIDGE: "1",
      PI_SUBAGENTS_HERDR_RUN_ID: "44236be5-9796-45a4-8210-6871dbf3e0e1_8f5336260fc9b487",
    },
    readFile: () => {
      throw new Error("ENOENT");
    },
    rpc: async (req) => {
      calls.push(req);
      if (req.method === "tab.get") {
        return { id: req.id, result: { type: "tab_info", tab: { tab_id: "w1:tM", label: tabLabel } } };
      }
      if (req.method === "tab.rename") {
        tabLabel = String(req.params.label);
        return { id: req.id, result: { type: "tab_info", tab: { tab_id: "w1:tM", label: tabLabel } } };
      }
      return { id: req.id, result: { ok: true } };
    },
  })(mock.pi);

  const { ctx } = createMockContext({
    mode: "tui",
    uiOverrides: {
      setTitle(value) {
        terminalTitles.push(value);
      },
    },
  });
  let currentSystemPrompt = "Base system prompt";
  ctx.getSystemPrompt = () => currentSystemPrompt;

  await mock.emit("session_start", { reason: "startup" }, ctx);
  assert.equal(calls.length, 0);

  await mock.emit(
    "before_agent_start",
    {
      type: "before_agent_start",
      messageType: "user",
      prompt: "Task: Review Herdr tab naming design",
      systemPrompt: currentSystemPrompt,
    },
    ctx,
  );
  currentSystemPrompt = 'System\n\n<active_agent name="oracle"/>\n\nYou are the oracle.';
  await mock.emit("agent_start", {}, ctx);

  assert.equal(tabLabel, "oracle: Review Herdr tab naming design");
  assert.deepEqual(terminalTitles, ["π oracle: Review Herdr tab naming design"]);
  const metaCall = calls.find((c) => c.method === "pane.report_metadata");
  assert.equal(metaCall?.params.display_agent, "pi:oracle");
  assert.equal(metaCall?.params.title, "Review Herdr tab naming design");
});

test("extension upgrades preliminary session_start label when prompt arrives on agent_start", async () => {
  let tabLabel = "subagent-11223344";
  const mock = createMockPi();
  createHerdrSubagentTitleExtension({
    env: {
      HERDR_ENV: "1",
      HERDR_SOCKET_PATH: "/tmp/herdr.sock",
      HERDR_TAB_ID: "w1:tK",
      HERDR_PANE_ID: "w1:pK",
      PI_SUBAGENTS_HERDR_BRIDGE: "1",
    },
    rpc: async (req) => {
      if (req.method === "tab.get") {
        return { id: req.id, result: { type: "tab_info", tab: { tab_id: "w1:tK", label: tabLabel } } };
      }
      if (req.method === "tab.rename") {
        tabLabel = String(req.params.label);
        return { id: req.id, result: { type: "tab_info", tab: { tab_id: "w1:tK", label: tabLabel } } };
      }
      return { id: req.id, result: { ok: true } };
    },
  })(mock.pi);

  const { ctx } = createMockContext({ mode: "tui" });
  ctx.getSystemPrompt = () => '<active_agent name="worker"/>';

  await mock.emit("session_start", { reason: "startup" }, ctx);
  assert.equal(tabLabel, "worker");

  await mock.emit(
    "before_agent_start",
    {
      type: "before_agent_start",
      messageType: "user",
      prompt: "Task: Add Herdr tab rename support",
      systemPrompt: '<active_agent name="worker"/>',
    },
    ctx,
  );
  await mock.emit("agent_start", {}, ctx);
  assert.equal(tabLabel, "worker: Add Herdr tab rename support");
});

test("extension renames async placed Herdr tab immediately on session_start from status.json", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "herdr-title-ext-"));
  try {
    const runId = "15e95c47-39d7-4a2e-9a6b-045fefb1f7d5_9d43d9065ad8a4ee";
    const sessionFile = path.join(dir, "session.jsonl");
    const statusPath = resolveSubagentStatusPath(runId, {
      env: { PI_SUBAGENTS_TEMP_ROOT: dir },
    });
    assert.ok(statusPath);
    mkdirSync(path.dirname(statusPath), { recursive: true });
    writeFileSync(
      statusPath,
      JSON.stringify({
        steps: [
          {
            agent: "scout",
            label: "inspect-herdr-tabs",
            sessionName: "scout: inspect-herdr-tabs",
            sessionFile,
          },
        ],
      }),
    );

    let tabLabel = "subagent-5ad8a4ee";
    const calls = [];
    const terminalTitles = [];
    const mock = createMockPi();
    createHerdrSubagentTitleExtension({
      env: {
        HERDR_ENV: "1",
        HERDR_SOCKET_PATH: "/tmp/herdr.sock",
        HERDR_TAB_ID: "w1:tE",
        HERDR_PANE_ID: "w1:pE",
        PI_SUBAGENTS_HERDR_BRIDGE: "1",
        PI_SUBAGENTS_HERDR_RUN_ID: runId,
        PI_SUBAGENTS_TEMP_ROOT: dir,
      },
      rpc: async (req) => {
        calls.push(req);
        if (req.method === "tab.get") {
          return { id: req.id, result: { type: "tab_info", tab: { tab_id: "w1:tE", label: tabLabel } } };
        }
        if (req.method === "tab.rename") {
          tabLabel = String(req.params.label);
          return { id: req.id, result: { type: "tab_info", tab: { tab_id: "w1:tE", label: tabLabel } } };
        }
        return { id: req.id, result: { ok: true } };
      },
    })(mock.pi);

    const { ctx } = createMockContext({
      mode: "tui",
      uiOverrides: {
        setTitle(value) {
          terminalTitles.push(value);
        },
      },
    });
    ctx.sessionManager.getSessionFile = () => sessionFile;

    await mock.emit("session_start", { reason: "startup" }, ctx);
    assert.equal(tabLabel, "scout: inspect-herdr-tabs");
    const rpcCountAfterStart = calls.length;

    await mock.emit("agent_start", {}, ctx);
    assert.equal(calls.length, rpcCountAfterStart);
    assert.deepEqual(terminalTitles, ["π scout: inspect-herdr-tabs", "π scout: inspect-herdr-tabs"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sendHerdrSocketRequest exchanges newline-delimited JSON over socket/pipe", async () => {
  const isWin = process.platform === "win32";
  const dir = isWin ? undefined : mkdtempSync(path.join(os.tmpdir(), "herdr-sock-"));
  const socketPath = isWin
    ? `herdr-sock-${process.pid}-${Date.now()}`
    : path.join(dir, "herdr.sock");
  const listenPath = isWin ? `\\\\.\\pipe\\${socketPath}` : socketPath;
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const req = JSON.parse(buf.slice(0, nl));
        socket.end(
          `${JSON.stringify({
            id: req.id,
            result: { type: "tab_info", tab: { tab_id: req.params.tab_id, label: "subagent-12345678" } },
          })}\n`,
        );
      }
    });
  });

  await new Promise((resolve) => server.listen(listenPath, resolve));
  try {
    const resp = await sendHerdrSocketRequest(socketPath, {
      id: "req-1",
      method: "tab.get",
      params: { tab_id: "w1:t9" },
    });
    assert.deepEqual(resp, {
      id: "req-1",
      result: { type: "tab_info", tab: { tab_id: "w1:t9", label: "subagent-12345678" } },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});
