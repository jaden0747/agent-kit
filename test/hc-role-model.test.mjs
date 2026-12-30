import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createMockContext,
  createMockPi,
  installPiModuleStubs,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { default: hcRoleModel } = await import("../resources/extensions/hc-role-model.ts");

const MODELS = [
  { provider: "anthropic", id: "claude-haiku-5.5", name: "Claude Haiku 5.5", reasoning: true },
  { provider: "anthropic", id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", reasoning: true },
  { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
];

function createHarness(t, {
  env = { KIT_HC_CHILD: "1", KIT_HC_ROLE: "scout" },
  argv = ["node", "pi", "--no-session", "--thinking", "medium"],
  settings = {
    subagents: {
      agentOverrides: {
        scout: { model: "anthropic/claude-haiku-5.5" },
      },
    },
  },
  models = MODELS,
  initialThinking = "medium",
  modelDefaultThinking = "off",
  setModelImpl,
} = {}) {
  const prevEnv = {
    KIT_HC_CHILD: process.env.KIT_HC_CHILD,
    KIT_HC_ROLE: process.env.KIT_HC_ROLE,
  };
  const prevArgv = process.argv;

  delete process.env.KIT_HC_CHILD;
  delete process.env.KIT_HC_ROLE;
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value;
  }
  process.argv = [...argv];

  const harness = createMockPi();
  try {
    hcRoleModel(harness.pi);
  } finally {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.argv = prevArgv;
  }

  const mockCtx = createMockContext({
    thinkingLevel: initialThinking,
    model: { provider: "openai", id: "gpt-6.1-terra" },
  });

  let thinking = initialThinking;
  let shutdownCalls = 0;
  const setModelCalls = [];
  const thinkingCalls = [];
  const callOrder = [];

  harness.pi.getSettings = () => settings;
  harness.pi.getThinkingLevel = () => thinking;
  harness.pi.setThinkingLevel = (level) => {
    thinking = level;
    thinkingCalls.push(level);
    callOrder.push(`setThinking:${level}`);
  };
  harness.pi.setModel = async (model) => {
    setModelCalls.push(model);
    callOrder.push(`setModel:${model.provider}/${model.id}`);
    const ok = setModelImpl ? await setModelImpl(model) : true;
    if (ok) {
      // Simulate Pi AgentSession.setModel resetting thinking to model defaults.
      thinking = modelDefaultThinking;
      mockCtx.ctx.model = model;
    }
    return ok;
  };

  mockCtx.ctx.modelRegistry = {
    getAll: () => models,
  };
  mockCtx.ctx.shutdown = () => {
    shutdownCalls += 1;
  };

  return {
    ...harness,
    ...mockCtx,
    setModelCalls,
    thinkingCalls,
    callOrder,
    get thinking() {
      return thinking;
    },
    get shutdownCalls() {
      return shutdownCalls;
    },
    async start() {
      await harness.emit("session_start", { reason: "startup" }, mockCtx.ctx);
    },
    async sendInput(text = "Inspect repo") {
      return harness.emit("input", { text, source: "interactive" }, mockCtx.ctx);
    },
  };
}

test("clearing role thinking preserves session effort, unlike explicit off", async (t) => {
  for (const [thinking, expected] of [[false, "medium"], ["off", "off"]]) {
    const scout = { model: "openai/gpt-5.4", thinking };
    const h = createHarness(t, { settings: { subagents: { agentOverrides: { scout } } } });
    await h.start();
    assert.equal(h.thinking, expected);
    assert.equal(h.shutdownCalls, 0);
  }
});

function hasWarningOrError(notifications) {
  return notifications.some((n) => n.level === "warning" || n.level === "error");
}

test("resolves role model from pi.getSettings(), preserves thinking across setModel, and lifts input gate", async (t) => {
  let resolveSetModel;
  const h = createHarness(t, {
    initialThinking: "medium",
    modelDefaultThinking: "off",
    setModelImpl: () => new Promise((resolve) => { resolveSetModel = resolve; }),
  });

  assert.deepEqual(await h.sendInput(), { action: "handled" });

  const startPromise = h.start();
  // Still blocked while setModel is pending.
  assert.deepEqual(await h.sendInput(), { action: "handled" });

  resolveSetModel(true);
  await startPromise;

  assert.deepEqual(h.setModelCalls, [MODELS[0]]);
  assert.equal(h.thinking, "medium");
  assert.ok(h.callOrder.indexOf("setThinking:medium") > h.callOrder.indexOf("setModel:anthropic/claude-haiku-5.5"));
  assert.equal(h.shutdownCalls, 0);
  assert.equal(hasWarningOrError(h.notifications), false);
  assert.equal(await h.sendInput(), undefined);
});

test("applies thinking from :thinking suffix and from agentOverrides config with suffix precedence", async (t) => {
  const fromSuffix = createHarness(t, {
    env: { KIT_HC_CHILD: "1", KIT_HC_ROLE: "reviewer" },
    initialThinking: "low",
    modelDefaultThinking: "off",
    settings: {
      subagents: {
        agentOverrides: {
          reviewer: { model: "anthropic/claude-sonnet-5.5:high", thinking: "minimal" },
        },
      },
    },
  });
  await fromSuffix.start();
  assert.deepEqual(fromSuffix.setModelCalls, [MODELS[1]]);
  assert.equal(fromSuffix.thinking, "high");
  assert.ok(fromSuffix.callOrder.indexOf("setThinking:high") > fromSuffix.callOrder.indexOf("setModel:anthropic/claude-sonnet-5.5"));
  assert.equal(fromSuffix.shutdownCalls, 0);
  assert.equal(await fromSuffix.sendInput(), undefined);

  const fromConfig = createHarness(t, {
    env: { KIT_HC_CHILD: "1", KIT_HC_ROLE: "worker" },
    initialThinking: "medium",
    modelDefaultThinking: "high",
    settings: {
      subagents: {
        agentOverrides: {
          worker: { model: "openai/gpt-5.4", thinking: "low" },
        },
      },
    },
  });
  await fromConfig.start();
  assert.deepEqual(fromConfig.setModelCalls, [MODELS[2]]);
  assert.equal(fromConfig.thinking, "low");
  assert.ok(fromConfig.callOrder.indexOf("setThinking:low") > fromConfig.callOrder.indexOf("setModel:openai/gpt-5.4"));
  assert.equal(fromConfig.shutdownCalls, 0);
  assert.equal(await fromConfig.sendInput(), undefined);
});

test("bypasses resolution when CLI --model or --model= appears before --", async (t) => {
  for (const argv of [
    ["node", "pi", "--no-session", "--model", "openai/gpt-5.4"],
    ["node", "pi", "--no-session", "--model=openai/gpt-5.4"],
    ["node", "pi", "--model", "openai/gpt-5.4", "--", "task text"],
  ]) {
    const h = createHarness(t, {
      argv,
      settings: {
        subagents: {
          agentOverrides: {
            scout: { model: "inherit" },
          },
        },
      },
    });
    assert.equal(await h.sendInput(), undefined);
    await h.start();
    assert.deepEqual(h.setModelCalls, []);
    assert.equal(h.shutdownCalls, 0);
    assert.equal(h.notifications.length, 0);
    assert.equal(await h.sendInput(), undefined);
  }
});

test("does not bypass resolution when --model appears after --", async (t) => {
  for (const argv of [
    ["node", "pi", "--no-session", "--", "--model", "openai/gpt-5.4"],
    ["node", "pi", "--no-session", "--", "--model=openai/gpt-5.4"],
  ]) {
    const h = createHarness(t, { argv });
    assert.deepEqual(await h.sendInput(), { action: "handled" });
    await h.start();
    assert.deepEqual(h.setModelCalls, [MODELS[0]]);
    assert.equal(h.shutdownCalls, 0);
    assert.equal(await h.sendInput(), undefined);
  }
});

test("is a no-op outside KIT_HC_CHILD=1 or without a valid KIT_HC_ROLE", async (t) => {
  for (const env of [
    {},
    { KIT_HC_CHILD: "0", KIT_HC_ROLE: "scout" },
    { KIT_HC_CHILD: "false", KIT_HC_ROLE: "scout" },
    { KIT_HC_CHILD: "1" },
    { KIT_HC_CHILD: "1", KIT_HC_ROLE: "" },
    { KIT_HC_CHILD: "1", KIT_HC_ROLE: "../bad" },
  ]) {
    const h = createHarness(t, { env });
    assert.equal(await h.sendInput(), undefined);
    await h.start();
    assert.deepEqual(h.setModelCalls, []);
    assert.equal(h.shutdownCalls, 0);
    assert.equal(h.notifications.length, 0);
    assert.equal(await h.sendInput(), undefined);
  }
});

test("trusted project frontmatter beats the subagent default but not the role override", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hc-model-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "scout.md"), "---\nmodel: anthropic/claude-sonnet-5.5\nthinking: low\n---\n");
  for (const [trusted, override, expected] of [[false, false, 2], [true, false, 1], [true, true, 0]]) {
    const h = createHarness(t, { settings: { subagents: {
      defaultModel: "openai/gpt-5.4",
      agentOverrides: override ? { scout: { model: "anthropic/claude-haiku-5.5" } } : {},
    } } });
    h.ctx.cwd = cwd;
    h.ctx.isProjectTrusted = () => trusted;
    await h.start();
    assert.deepEqual(h.setModelCalls, [MODELS[expected]]);
    assert.equal(h.thinking, trusted ? "low" : "medium");
  }
});

test("bare model IDs use the preferred provider when ambiguous", async (t) => {
  const models = [...MODELS, { provider: "other", id: MODELS[0].id }];
  const h = createHarness(t, { models, settings: { subagents: {
    defaultProvider: "other", defaultModel: MODELS[0].id,
  } } });
  await h.start();
  assert.deepEqual(h.setModelCalls, [models.at(-1)]);
});

test("fails closed with notification, shutdown, and handled input on missing role/model, inherit, or auth failure", async (t) => {
  const cases = [
    {
      name: "missing role override",
      settings: { subagents: { agentOverrides: {} } },
      expectSetModel: false,
    },
    {
      name: "model not in registry",
      settings: { subagents: { agentOverrides: { scout: { model: "anthropic/does-not-exist" } } } },
      expectSetModel: false,
    },
    {
      name: "inherit role model",
      settings: { subagents: { agentOverrides: { scout: { model: "inherit" } } } },
      expectSetModel: false,
    },
    {
      name: "parent provider required",
      settings: { subagents: {
        agentOverridesByProvider: { openai: { scout: { model: "openai/gpt-5.4" } } },
        defaultModel: "anthropic/claude-haiku-5.5",
      } },
      expectSetModel: false,
    },
    {
      name: "setModel throws",
      settings: { subagents: { defaultModel: "openai/gpt-5.4" } },
      setModelImpl: async () => { throw new Error("authentication unavailable"); },
      expectSetModel: true,
    },
    {
      name: "setModel auth failure",
      settings: { subagents: { agentOverrides: { scout: { model: "anthropic/claude-haiku-5.5" } } } },
      setModelImpl: async () => false,
      expectSetModel: true,
    },
  ];

  for (const tc of cases) {
    const h = createHarness(t, {
      settings: tc.settings,
      setModelImpl: tc.setModelImpl,
    });
    assert.deepEqual(await h.sendInput(), { action: "handled" }, tc.name);
    await h.start();
    assert.equal(h.setModelCalls.length, tc.expectSetModel ? 1 : 0, tc.name);
    assert.equal(h.shutdownCalls, 1, tc.name);
    assert.equal(hasWarningOrError(h.notifications), true, tc.name);
    assert.deepEqual(await h.sendInput(), { action: "handled" }, tc.name);
  }
});
