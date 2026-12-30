import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createMockContext,
  installPiModuleStubs,
  setStubAgentDir,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const {
  INHERIT,
  NATIVE_ROLES,
  loadProfiles,
  roleEfforts,
  withRoleEffort,
  withRoleModel,
  previewProfiles,
  applyProfiles,
} = await import("../resources/extensions/lib/subagent-profiles.ts");

const FULL_THINKING_MAP = {
  off: "none",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const FIVE_RANK_MODELS = [
  {
    provider: "openai-codex",
    id: "gpt-5.4-nano",
    reasoning: true,
    thinkingLevelMap: FULL_THINKING_MAP,
  },
  {
    provider: "openai-codex",
    id: "gpt-6-luna",
    reasoning: true,
    thinkingLevelMap: FULL_THINKING_MAP,
  },
  {
    provider: "openai-codex",
    id: "gpt-6.1-terra",
    reasoning: true,
    thinkingLevelMap: FULL_THINKING_MAP,
  },
  {
    provider: "openai-codex",
    id: "gpt-6.2-sol",
    reasoning: true,
    thinkingLevelMap: FULL_THINKING_MAP,
  },
  {
    provider: "openai-codex",
    id: "gpt-6.3-astra",
    reasoning: true,
    thinkingLevelMap: FULL_THINKING_MAP,
  },
];

function createWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), "subagent-profiles-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  setStubAgentDir(agentDir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    agentDir,
    cwd,
    settingsPath: join(agentDir, "settings.json"),
    legacyPrefsPath: join(agentDir, "subagent-profiles.json"),
    projectSettingsPath: join(cwd, ".pi", "settings.json"),
  };
}

function makeCtx(options = {}) {
  const {
    cwd,
    models = FIVE_RANK_MODELS,
    thinkingLevel = undefined,
    trusted = false,
  } = options;
  const currentModel = "currentModel" in options ? options.currentModel : FIVE_RANK_MODELS[2];
  const { ctx } = createMockContext({ model: currentModel });
  ctx.cwd = cwd;
  ctx.model = currentModel;
  ctx.thinkingLevel = thinkingLevel;
  ctx.isProjectTrusted = () => trusted;
  ctx.modelRegistry = {
    getAvailable: () => models,
    getAll: () => models,
  };
  return ctx;
}

function writeJson(filePath, data) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

test("defaults all native roles to literal inherit without prefs/tiers, populates parentModel/parentThinking with 'default' fallback, and filters availableModels", async (t) => {
  const ws = createWorkspace(t);
  // Corrupt legacy prefs file on disk is completely ignored.
  writeFileSync(ws.legacyPrefsPath, "{not valid json", "utf8");

  const models = [
    ...FIVE_RANK_MODELS,
    { provider: "github-copilot", id: "claude-haiku-4.5", reasoning: true },
    { provider: "github-copilot", id: "claude-haiku-4-5-20251001", reasoning: true },
    { provider: "github-copilot", id: "claude-haiku-5.5", reasoning: true },
    { provider: "openai-codex", id: "gpt-image-1", type: "image", reasoning: false },
    { provider: "openai-codex", id: "gpt-classifier-1", type: "classifier", reasoning: false },
  ];

  const state = loadProfiles(
    makeCtx({ cwd: ws.cwd, models, currentModel: FIVE_RANK_MODELS[2], thinkingLevel: "low" }),
    "high",
  );

  assert.equal(INHERIT, "inherit");
  assert.equal(NATIVE_ROLES.length, 9);
  assert.ok(NATIVE_ROLES.includes("maintainer"));
  assert.equal("model" in state, false);
  assert.equal("defaults" in state, false);
  assert.equal("prefsPath" in state, false);
  assert.deepEqual(state.roleModels, {});
  assert.deepEqual(state.efforts, {});
  assert.equal(state.parentModel, "openai-codex/gpt-6.1-terra");
  assert.equal(state.parentThinking, "high");

  const availableRefs = state.availableModels.map((m) => m.ref);
  assert.equal(availableRefs.includes("openai-codex/gpt-image-1"), false);
  assert.equal(availableRefs.includes("openai-codex/gpt-classifier-1"), false);
  assert.equal(availableRefs.includes("github-copilot/claude-haiku-4.5"), false);
  assert.equal(availableRefs.includes("github-copilot/claude-haiku-4-5-20251001"), false);
  assert.equal(availableRefs.includes("github-copilot/claude-haiku-5.5"), true);
  assert.throws(() => withRoleModel(state, "scout", "github-copilot/claude-haiku-4.5"), /Unavailable model/);

  const entries = previewProfiles(state);
  assert.deepEqual(
    entries,
    NATIVE_ROLES.map((role) => ({ role, model: "inherit", thinking: "inherit" })),
  );

  // parentThinking ignores live ctx.thinkingLevel and resolves from defaultThinkingLevel, then 'medium'
  const fallbackBoth = loadProfiles(makeCtx({ cwd: ws.cwd, currentModel: undefined, thinkingLevel: "xhigh" }));
  assert.equal(fallbackBoth.parentModel, "default");
  assert.equal(fallbackBoth.parentThinking, "medium");

  const blankArg = loadProfiles(makeCtx({ cwd: ws.cwd, currentModel: undefined, thinkingLevel: "low" }), "   ");
  assert.equal(blankArg.parentModel, "default");
  assert.equal(blankArg.parentThinking, "medium");

  writeJson(ws.settingsPath, { defaultThinkingLevel: "low" });
  const fromGlobalDefault = loadProfiles(makeCtx({ cwd: ws.cwd, currentModel: FIVE_RANK_MODELS[0], thinkingLevel: "xhigh" }));
  assert.equal(fromGlobalDefault.parentModel, "openai-codex/gpt-5.4-nano");
  assert.equal(fromGlobalDefault.parentThinking, "low");

  writeJson(ws.projectSettingsPath, { defaultThinkingLevel: "high" });
  assert.equal(
    loadProfiles(makeCtx({ cwd: ws.cwd, thinkingLevel: "off", trusted: false })).parentThinking,
    "low",
  );
  assert.equal(
    loadProfiles(makeCtx({ cwd: ws.cwd, thinkingLevel: "off", trusted: true })).parentThinking,
    "high",
  );

  // Invalid project defaultThinkingLevel falls back to global default
  writeJson(ws.projectSettingsPath, { defaultThinkingLevel: "turbo" });
  assert.equal(
    loadProfiles(makeCtx({ cwd: ws.cwd, thinkingLevel: "off", trusted: true })).parentThinking,
    "low",
  );
  rmSync(ws.settingsPath, { force: true });
  rmSync(ws.projectSettingsPath, { force: true });

  // Empty availableModels still loads cleanly for inherit workflows
  const noModelsState = loadProfiles(makeCtx({ cwd: ws.cwd, models: [], currentModel: undefined }));
  assert.deepEqual(noModelsState.availableModels, []);
  assert.equal(noModelsState.parentModel, "default");
  assert.equal(withRoleModel(noModelsState, "scout", "inherit").roleModels.scout, "inherit");
  assert.throws(() => withRoleModel(noModelsState, "scout", "openai-codex/gpt-6-luna"), /Unavailable model/);

  // Applying with edits never writes or touches subagent-profiles.json
  const edited = withRoleModel(state, "scout", "openai-codex/gpt-6-luna");
  await applyProfiles(edited);
  assert.equal(readFileSync(ws.legacyPrefsPath, "utf8"), "{not valid json");
});

test("supports independent parent model/effort inherit options, persists model: 'inherit' and thinking: false (explicit 'off' for off), and stays immutable", async (t) => {
  const ws = createWorkspace(t);
  writeJson(ws.settingsPath, {
    subagents: {
      agentOverrides: {
        scout: { machine: "local", model: "openai-codex/gpt-6-luna", thinking: "low" },
        worker: { machine: "local", model: "inherit", thinking: false },
        reviewer: { model: false, thinking: "off" },
        oracle: { model: "openai-codex/gpt-6.2-sol", thinking: "high" },
      },
    },
  });

  const state = loadProfiles(makeCtx({ cwd: ws.cwd }));
  const initial = Object.fromEntries(previewProfiles(state).map((e) => [e.role, e]));
  assert.deepEqual(initial.scout, { role: "scout", model: "openai-codex/gpt-6-luna", thinking: "low" });
  assert.deepEqual(initial.worker, { role: "worker", model: "inherit", thinking: "inherit" });
  assert.deepEqual(initial.reviewer, { role: "reviewer", model: "inherit", thinking: "off" });
  assert.deepEqual(initial.oracle, { role: "oracle", model: "openai-codex/gpt-6.2-sol", thinking: "high" });
  assert.deepEqual(initial.reporter, { role: "reporter", model: "inherit", thinking: "inherit" });

  // Edit model and effort independently without mutating previous snapshots:
  // - scout: model -> inherit (keeps thinking: low)
  // - oracle: effort -> inherit (keeps model: gpt-6.2-sol)
  // - worker: effort -> off (explicit 'off' string, keeps model: inherit)
  // - reporter: explicitly opt into inherit for both (writes model: "inherit", thinking: false to clear frontmatter)
  // - delegate: explicit model + explicit effort
  const s1 = withRoleModel(state, "scout", "inherit");
  const s2 = withRoleEffort(s1, "oracle", "inherit");
  const s3 = withRoleEffort(s2, "worker", "off");
  const s4 = withRoleEffort(withRoleModel(s3, "reporter", "inherit"), "reporter", "inherit");
  const s5 = withRoleEffort(withRoleModel(s4, "delegate", "openai-codex/gpt-6.1-terra"), "delegate", "medium");

  // Immutability check
  assert.equal(state.roleModels.scout, "openai-codex/gpt-6-luna");
  assert.equal(state.efforts.oracle, "high");
  assert.equal(state.efforts.worker, "inherit");
  assert.equal(state.roleModels.reporter, undefined);
  assert.equal(state.efforts.reporter, undefined);

  const preview = Object.fromEntries(previewProfiles(s5).map((e) => [e.role, e]));
  assert.deepEqual(preview.scout, { role: "scout", model: "inherit", thinking: "low" });
  assert.deepEqual(preview.oracle, { role: "oracle", model: "openai-codex/gpt-6.2-sol", thinking: "inherit" });
  assert.deepEqual(preview.worker, { role: "worker", model: "inherit", thinking: "off" });
  assert.deepEqual(preview.reporter, { role: "reporter", model: "inherit", thinking: "inherit" });
  assert.deepEqual(preview.delegate, { role: "delegate", model: "openai-codex/gpt-6.1-terra", thinking: "medium" });

  // Draft edits do not touch disk until applyProfiles
  assert.equal(readJson(ws.settingsPath).subagents.agentOverrides.scout.model, "openai-codex/gpt-6-luna");

  const applied = await applyProfiles(s5);
  assert.deepEqual(applied, previewProfiles(s5));

  const saved = readJson(ws.settingsPath);
  assert.deepEqual(saved.subagents.agentOverrides.scout, {
    machine: "local",
    model: "inherit",
    thinking: "low",
  });
  assert.deepEqual(saved.subagents.agentOverrides.oracle, {
    model: "openai-codex/gpt-6.2-sol",
    thinking: false,
  });
  assert.deepEqual(saved.subagents.agentOverrides.worker, {
    machine: "local",
    model: "inherit",
    thinking: "off",
  });
  assert.deepEqual(saved.subagents.agentOverrides.reporter, {
    model: "inherit",
    thinking: false,
  });
  assert.deepEqual(saved.subagents.agentOverrides.delegate, {
    model: "openai-codex/gpt-6.1-terra",
    thinking: "medium",
  });
  // Untouched roles stay untouched
  assert.deepEqual(saved.subagents.agentOverrides.reviewer, { model: false, thinking: "off" });
  assert.equal("researcher" in saved.subagents.agentOverrides, false);
  assert.equal("evidence-auditor" in saved.subagents.agentOverrides, false);

  // Round-trip reload preserves all semantics
  const reloaded = loadProfiles(makeCtx({ cwd: ws.cwd }));
  const reloadedPreview = Object.fromEntries(previewProfiles(reloaded).map((e) => [e.role, e]));
  assert.deepEqual(reloadedPreview.scout, { role: "scout", model: "inherit", thinking: "low" });
  assert.deepEqual(reloadedPreview.oracle, { role: "oracle", model: "openai-codex/gpt-6.2-sol", thinking: "inherit" });
  assert.deepEqual(reloadedPreview.worker, { role: "worker", model: "inherit", thinking: "off" });
  assert.deepEqual(reloadedPreview.reporter, { role: "reporter", model: "inherit", thinking: "inherit" });
  assert.deepEqual(reloadedPreview.delegate, { role: "delegate", model: "openai-codex/gpt-6.1-terra", thinking: "medium" });

  // Validation: invalid role, malformed ref, unavailable ref, :thinking suffix, invalid effort
  assert.throws(() => withRoleModel(state, "unknown", "openai-codex/gpt-6-luna"), /Invalid role/);
  assert.throws(() => withRoleModel(state, "scout", "just-a-model"), /provider\/model string/);
  assert.throws(() => withRoleModel(state, "scout", ""), /provider\/model string/);
  assert.throws(() => withRoleModel(state, "scout", "openai-codex/bad id"), /provider\/model string/);
  assert.throws(() => withRoleModel(state, "scout", 123), /provider\/model string/);
  assert.throws(() => withRoleModel(state, "scout", "openai-codex/does-not-exist"), /Unavailable model/);
  assert.throws(() => withRoleModel(state, "scout", "openai-codex/gpt-5.4-nano:high"), /Unavailable model/);
  assert.throws(() => withRoleEffort(state, "unknown", "low"), /Invalid role/);
  assert.throws(() => withRoleEffort(state, "scout", "turbo"), /Invalid effort/);
  assert.throws(() => roleEfforts(state, "unknown"), /Invalid role/);
});

test("lists roleEfforts with 'inherit' first (Option A for inherit models), updates on model edits, and clamps to model capabilities and maxThinking", async (t) => {
  const ws = createWorkspace(t);
  const models = [
    { provider: "p", id: "m-nano", reasoning: false },
    { provider: "p", id: "m-mini", reasoning: true }, // no thinkingLevelMap -> off..high
    {
      provider: "p",
      id: "m-terra",
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    },
    { provider: "p", id: "m-sol", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", off: null } },
    { provider: "p", id: "m-astra", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
  ];

  writeJson(ws.settingsPath, {
    subagents: {
      agentOverrides: {
        scout: { model: "p/m-nano", thinking: "xhigh" },
        reporter: { model: "p/m-mini", thinking: "xhigh" },
        worker: { model: "p/m-terra", thinking: "off" },
        reviewer: { model: "p/m-sol", thinking: "off" },
        oracle: { model: "p/m-astra", thinking: "max" },
        // delegate has no model override -> inherits parent model (Option A)
      },
    },
  });

  const state = loadProfiles(makeCtx({ cwd: ws.cwd, models, currentModel: models[0] }));
  assert.deepEqual(roleEfforts(state, "scout"), ["inherit", "off"]);
  assert.deepEqual(roleEfforts(state, "reporter"), ["inherit", "off", "minimal", "low", "medium", "high"]);
  assert.deepEqual(roleEfforts(state, "worker"), ["inherit", "low", "medium", "high"]);
  assert.deepEqual(roleEfforts(state, "reviewer"), ["inherit", "minimal", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(roleEfforts(state, "oracle"), ["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  // Option A: inherit model exposes all levels regardless of current ctx.model (models[0] is non-reasoning!)
  assert.deepEqual(roleEfforts(state, "delegate"), [
    "inherit",
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);

  // Preview clamping for persisted explicit efforts outside model capabilities
  const preview = Object.fromEntries(previewProfiles(state).map((e) => [e.role, e.thinking]));
  assert.equal(preview.scout, "off"); // reasoning: false
  assert.equal(preview.reporter, "high"); // m-mini lacks xhigh -> high
  assert.equal(preview.worker, "low"); // m-terra has off/minimal: null -> clamps up to low
  assert.equal(preview.reviewer, "minimal"); // m-sol has off: null -> clamps up to minimal
  assert.equal(preview.oracle, "max");
  assert.equal(preview.delegate, "inherit");

  // withRoleEffort enforces capability but always allows 'inherit'
  assert.throws(() => withRoleEffort(state, "scout", "low"), /Unsupported effort for scout: low/);
  assert.throws(() => withRoleEffort(state, "reporter", "xhigh"), /Unsupported effort for reporter: xhigh/);
  assert.throws(() => withRoleEffort(state, "worker", "off"), /Unsupported effort for worker: off/);
  assert.throws(() => withRoleEffort(state, "reviewer", "max"), /Unsupported effort for reviewer: max/);
  assert.equal(withRoleEffort(state, "scout", "inherit").efforts.scout, "inherit");
  assert.equal(withRoleEffort(state, "delegate", "max").efforts.delegate, "max");

  // Direct role model downgrade clamps existing explicit thinking immediately and writes clamped value on apply
  const downgradedOracle = withRoleModel(state, "oracle", "p/m-nano");
  assert.deepEqual(roleEfforts(downgradedOracle, "oracle"), ["inherit", "off"]);
  assert.equal(previewProfiles(downgradedOracle).find((e) => e.role === "oracle")?.thinking, "off");
  await applyProfiles(downgradedOracle);
  assert.deepEqual(readJson(ws.settingsPath).subagents.agentOverrides.oracle, {
    model: "p/m-nano",
    thinking: "off",
  });

  // Switching an explicit model to 'inherit' opens full Option A effort range
  const inheritScout = withRoleModel(state, "scout", "inherit");
  assert.deepEqual(roleEfforts(inheritScout, "scout"), [
    "inherit",
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.equal(withRoleEffort(inheritScout, "scout", "xhigh").efforts.scout, "xhigh");

  // Global maxThinking caps both explicit and inherit models, never removes 'inherit'
  writeJson(ws.settingsPath, {
    subagents: {
      maxThinking: "medium",
      agentOverrides: {
        delegate: { model: "inherit", thinking: "xhigh" },
        oracle: { model: "p/m-astra", thinking: "max" },
        researcher: { model: "inherit", thinking: false },
      },
    },
  });
  const capped = loadProfiles(makeCtx({ cwd: ws.cwd, models, currentModel: models[4] }));
  assert.deepEqual(roleEfforts(capped, "delegate"), ["inherit", "off", "minimal", "low", "medium"]);
  assert.deepEqual(roleEfforts(capped, "oracle"), ["inherit", "off", "minimal", "low", "medium"]);
  assert.throws(() => withRoleEffort(capped, "delegate", "high"), /Unsupported effort for delegate: high/);
  assert.throws(() => withRoleEffort(capped, "oracle", "high"), /Unsupported effort for oracle: high/);
  const cappedPreview = Object.fromEntries(previewProfiles(capped).map((e) => [e.role, e.thinking]));
  assert.equal(cappedPreview.delegate, "medium");
  assert.equal(cappedPreview.oracle, "medium");
  assert.equal(cappedPreview.researcher, "inherit");

  // Trusted project maxThinking overrides global maxThinking
  writeJson(ws.projectSettingsPath, { subagents: { maxThinking: "low" } });
  const projectCapped = loadProfiles(makeCtx({ cwd: ws.cwd, models, currentModel: models[4], trusted: true }));
  assert.deepEqual(roleEfforts(projectCapped, "delegate"), ["inherit", "off", "minimal", "low"]);
  assert.deepEqual(roleEfforts(projectCapped, "oracle"), ["inherit", "off", "minimal", "low"]);
  assert.throws(() => withRoleEffort(projectCapped, "delegate", "medium"), /Unsupported effort for delegate: medium/);
  assert.equal(previewProfiles(projectCapped).find((e) => e.role === "delegate")?.thinking, "low");
  assert.equal(previewProfiles(projectCapped).find((e) => e.role === "researcher")?.thinking, "inherit");
});

test("preserves untouched overrides/defaults, non-native roles, and unavailable untouched models; no-op apply leaves settings untouched", async (t) => {
  const ws = createWorkspace(t);
  const initialSettings = {
    theme: "vscode-dark-modern",
    defaultProvider: "openai-codex",
    subagents: {
      defaultModel: "openai-codex/gpt-6.1-terra",
      defaultThinking: "medium",
      agentOverridesByProvider: {
        anthropic: {
          "custom-agent": { model: "anthropic/claude-sonnet-5.5" },
        },
      },
      agentOverrides: {
        scout: {
          machine: "local",
          tools: ["read", "bash"],
          skills: ["graphify"],
          model: "openai-codex/gpt-6-luna",
          thinking: "low",
        },
        worker: {
          machine: "local",
        },
        reviewer: {
          machine: "local",
          model: "old-provider/gone-model",
          thinking: "high",
        },
        "claude-code": { skills: [] },
      },
    },
  };
  writeJson(ws.settingsPath, initialSettings);

  const state = loadProfiles(makeCtx({ cwd: ws.cwd }));
  // Unavailable saved model on reviewer stays inspectable in picker with ["inherit", "off"]
  // while previewProfiles preserves its persisted thinking (instead of clamping to "off").
  assert.deepEqual(roleEfforts(state, "reviewer"), ["inherit", "off"]);
  assert.deepEqual(
    previewProfiles(state).find((e) => e.role === "reviewer"),
    { role: "reviewer", model: "old-provider/gone-model", thinking: "high" },
  );

  // No-op apply leaves settings.json untouched
  const rawBefore = readFileSync(ws.settingsPath, "utf8");
  await applyProfiles(state);
  assert.equal(readFileSync(ws.settingsPath, "utf8"), rawBefore);

  // Edit ONLY scout's model; everything else (including scout.thinking, worker, unavailable reviewer, defaults, non-native roles) is preserved
  const edited = withRoleModel(state, "scout", "openai-codex/gpt-6.3-astra");
  await applyProfiles(edited);

  const saved = readJson(ws.settingsPath);
  assert.equal(saved.theme, "vscode-dark-modern");
  assert.equal(saved.defaultProvider, "openai-codex");
  assert.equal(saved.subagents.defaultModel, "openai-codex/gpt-6.1-terra");
  assert.equal(saved.subagents.defaultThinking, "medium");
  assert.deepEqual(saved.subagents.agentOverridesByProvider, {
    anthropic: { "custom-agent": { model: "anthropic/claude-sonnet-5.5" } },
  });
  assert.deepEqual(saved.subagents.agentOverrides["claude-code"], { skills: [] });
  assert.deepEqual(saved.subagents.agentOverrides.scout, {
    machine: "local",
    tools: ["read", "bash"],
    skills: ["graphify"],
    model: "openai-codex/gpt-6.3-astra",
    thinking: "low",
  });
  assert.deepEqual(saved.subagents.agentOverrides.worker, { machine: "local" });
  assert.deepEqual(saved.subagents.agentOverrides.reviewer, {
    machine: "local",
    model: "old-provider/gone-model",
    thinking: "high",
  });
  assert.equal("oracle" in saved.subagents.agentOverrides, false);
  assert.equal("reporter" in saved.subagents.agentOverrides, false);

  if (process.platform !== "win32") {
    assert.equal(statSync(ws.settingsPath).mode & 0o777, 0o600);
  }
  assert.equal(existsSync(ws.legacyPrefsPath), false);

  // Replacing reviewer's unavailable model succeeds and restores full effort options
  const reloaded = loadProfiles(makeCtx({ cwd: ws.cwd }));
  const fixedReviewer = withRoleModel(reloaded, "reviewer", "openai-codex/gpt-6.2-sol");
  assert.deepEqual(roleEfforts(fixedReviewer, "reviewer"), [
    "inherit",
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  await applyProfiles(fixedReviewer);
  assert.equal(readJson(ws.settingsPath).subagents.agentOverrides.reviewer.model, "openai-codex/gpt-6.2-sol");
  assert.equal(readJson(ws.settingsPath).subagents.agentOverrides.reviewer.thinking, "high");
});

test("rejects conflicts, invalid settings values, concurrent role mutations, and corrupt settings without silent overwrites", async (t) => {
  const ws = createWorkspace(t);

  // Invalid thinking in settings.json (including literal "inherit" which pi-subagents rejects)
  for (const badThinking of ["inherit", "turbo", 123, true]) {
    writeJson(ws.settingsPath, {
      subagents: { agentOverrides: { worker: { thinking: badThinking } } },
    });
    assert.throws(() => loadProfiles(makeCtx({ cwd: ws.cwd })), /agentOverrides\.worker\.thinking/);
  }

  // Invalid model in settings.json
  writeJson(ws.settingsPath, {
    subagents: { agentOverrides: { worker: { model: 123 } } },
  });
  assert.throws(() => loadProfiles(makeCtx({ cwd: ws.cwd })), /agentOverrides\.worker\.model/);

  // Global agentOverridesByProvider conflict on native role
  writeJson(ws.settingsPath, {
    subagents: { agentOverridesByProvider: { openai: { worker: { model: "openai/gpt-5.4" } } } },
  });
  assert.throws(() => loadProfiles(makeCtx({ cwd: ws.cwd })), /agentOverridesByProvider\.openai\.worker/);

  // Clean global settings, test project conflicts (trusted vs untrusted)
  writeJson(ws.settingsPath, { theme: "keep-me" });
  writeJson(ws.projectSettingsPath, {
    subagents: { agentOverrides: { reviewer: { model: "openai/gpt-5.4", thinking: "high" } } },
  });
  assert.doesNotThrow(() => loadProfiles(makeCtx({ cwd: ws.cwd, trusted: false })));
  assert.throws(
    () => loadProfiles(makeCtx({ cwd: ws.cwd, trusted: true })),
    /agentOverrides\.reviewer\.model/,
  );

  // Project override without model/thinking is allowed
  writeJson(ws.projectSettingsPath, { subagents: { agentOverrides: { reviewer: { tools: ["read"] } } } });
  const trustedState = loadProfiles(makeCtx({ cwd: ws.cwd, trusted: true }));

  // Concurrent project conflict introduced before applyProfiles fails without modifying settings.json
  writeJson(ws.projectSettingsPath, { subagents: { agentOverrides: { oracle: { thinking: "high" } } } });
  await assert.rejects(
    () => applyProfiles(withRoleEffort(trustedState, "oracle", "high")),
    /agentOverrides\.oracle\.thinking/,
  );
  assert.deepEqual(readJson(ws.settingsPath), { theme: "keep-me" });

  // Concurrent unrelated global setting and tightened maxThinking are preserved/respected on apply
  writeJson(ws.projectSettingsPath, { subagents: { maxThinking: "medium" } });
  writeJson(ws.settingsPath, { theme: "concurrent-theme" });
  const highDraft = withRoleModel(
    withRoleEffort(withRoleEffort(trustedState, "worker", "high"), "oracle", "xhigh"),
    "scout",
    "openai-codex/gpt-6.3-astra",
  );
  const applied = await applyProfiles(highDraft);
  const saved = readJson(ws.settingsPath);
  assert.equal(saved.theme, "concurrent-theme");
  assert.equal(applied.find((entry) => entry.role === "scout")?.model, "openai-codex/gpt-6.3-astra");
  assert.equal(applied.find((entry) => entry.role === "worker")?.thinking, "medium");
  assert.equal(applied.find((entry) => entry.role === "oracle")?.thinking, "medium");
  assert.equal(saved.subagents.agentOverrides.oracle.thinking, "medium");
  assert.equal(saved.subagents.agentOverrides.worker.thinking, "medium");
  assert.equal(saved.subagents.agentOverrides.scout.model, "openai-codex/gpt-6.3-astra");
  assert.equal("thinking" in saved.subagents.agentOverrides.scout, false);

  // Concurrent effort change in settings.json before applyProfiles is rejected without modifying settings.json
  const staleEffortState = loadProfiles(makeCtx({ cwd: ws.cwd }));
  writeJson(ws.settingsPath, {
    theme: "concurrent-theme",
    subagents: {
      agentOverrides: {
        scout: { model: "openai-codex/gpt-6.3-astra", thinking: "high" },
        worker: { thinking: "medium" },
        oracle: { thinking: "medium" },
      },
    },
  });
  const effortSnapshot = readFileSync(ws.settingsPath, "utf8");
  await assert.rejects(
    () => applyProfiles(withRoleEffort(staleEffortState, "worker", "low")),
    /Profile efforts changed/,
  );
  assert.equal(readFileSync(ws.settingsPath, "utf8"), effortSnapshot);

  // Concurrent roleModels change in settings.json before applyProfiles is rejected without modifying settings.json
  const staleModelState = loadProfiles(makeCtx({ cwd: ws.cwd }));
  writeJson(ws.settingsPath, {
    theme: "concurrent-theme",
    subagents: {
      agentOverrides: {
        scout: { model: "openai-codex/gpt-6.2-sol", thinking: "high" },
        worker: { thinking: "medium" },
        oracle: { thinking: "medium" },
      },
    },
  });
  const modelSnapshot = readFileSync(ws.settingsPath, "utf8");
  await assert.rejects(
    () => applyProfiles(withRoleModel(staleModelState, "worker", "openai-codex/gpt-6-luna")),
    /Role models changed/,
  );
  assert.equal(readFileSync(ws.settingsPath, "utf8"), modelSnapshot);

  // Corrupt global settings throws on load and rejects on apply without overwriting
  const baseState = loadProfiles(makeCtx({ cwd: ws.cwd }));
  writeFileSync(ws.settingsPath, "[]", "utf8");
  assert.throws(() => loadProfiles(makeCtx({ cwd: ws.cwd })), /Expected a JSON object/);
  await assert.rejects(() => applyProfiles(baseState), /Expected a JSON object/);
  assert.equal(readFileSync(ws.settingsPath, "utf8"), "[]");
});

test("handles persisted provider/model:thinking suffixes, suffix precedence, stripping on edit, and unavailable model clamping", async (t) => {
  const ws = createWorkspace(t);
  const models = [
    ...FIVE_RANK_MODELS,
    { provider: "p", id: "m-nano", reasoning: false },
    { provider: "ollama", id: "llama3:8b", reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
  ];

  // Invalid thinking is still rejected even when model carries a :thinking suffix.
  writeJson(ws.settingsPath, {
    subagents: { agentOverrides: { scout: { model: "openai-codex/gpt-6-luna:high", thinking: "turbo" } } },
  });
  assert.throws(() => loadProfiles(makeCtx({ cwd: ws.cwd, models })), /agentOverrides\.scout\.thinking/);

  writeJson(ws.settingsPath, {
    subagents: {
      agentOverrides: {
        scout: { machine: "local", model: "openai-codex/gpt-6-luna:high", thinking: "low" },
        worker: { model: "openai-codex/gpt-6.1-terra:medium" },
        reviewer: { model: "openai-codex/gpt-6.2-sol:xhigh" },
        oracle: { model: "openai-codex/gpt-6.3-astra:max" },
        delegate: { model: "ollama/llama3:8b", thinking: "low" },
        reporter: { model: "gone-provider/missing-model:xhigh" },
      },
    },
  });

  const state = loadProfiles(makeCtx({ cwd: ws.cwd, models }));

  // Raw unset vs explicit: researcher is absent, scout/worker/reviewer/oracle reflect stripped model and suffix thinking
  assert.equal(state.roleModels.researcher, undefined);
  assert.equal(state.efforts.researcher, undefined);
  assert.equal(state.roleModels.scout, "openai-codex/gpt-6-luna");
  assert.equal(state.efforts.scout, "high"); // suffix takes precedence over thinking: "low"
  assert.equal(state.roleModels.worker, "openai-codex/gpt-6.1-terra");
  assert.equal(state.efforts.worker, "medium");
  assert.equal(state.roleModels.delegate, "ollama/llama3:8b"); // non-thinking colon tag is preserved
  assert.equal(state.efforts.delegate, "low");
  assert.equal(state.roleModels.reporter, "gone-provider/missing-model");
  assert.equal(state.efforts.reporter, "xhigh");

  // Available suffixed models retain full capabilities instead of falling back to reasoning: false
  assert.deepEqual(roleEfforts(state, "scout"), [
    "inherit",
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.deepEqual(
    previewProfiles(state).find((e) => e.role === "scout"),
    { role: "scout", model: "openai-codex/gpt-6-luna", thinking: "high" },
  );
  // Unavailable suffixed model keeps its persisted effort in preview and ["inherit", "off"] in roleEfforts
  assert.deepEqual(roleEfforts(state, "reporter"), ["inherit", "off"]);
  assert.deepEqual(
    previewProfiles(state).find((e) => e.role === "reporter"),
    { role: "reporter", model: "gone-provider/missing-model", thinking: "xhigh" },
  );

  // No-op apply leaves settings.json untouched byte-for-byte
  const rawBefore = readFileSync(ws.settingsPath, "utf8");
  await applyProfiles(state);
  assert.equal(readFileSync(ws.settingsPath, "utf8"), rawBefore);

  // Apply edits:
  // - scout: effort only (high -> low) strips :high from model and writes thinking: "low"
  // - worker: effort -> inherit strips :medium from model and writes thinking: false
  // - reviewer: model only (gpt-6.2-sol -> gpt-6-luna) preserves displayed thinking: "xhigh"
  // - oracle: model downgrade (gpt-6.3-astra -> p/m-nano) strips suffix and clamps thinking to "off"
  // - researcher: unset -> explicit inherit for both
  const edited = withRoleEffort(
    withRoleModel(
      withRoleModel(
        withRoleEffort(withRoleEffort(state, "scout", "low"), "worker", "inherit"),
        "reviewer",
        "openai-codex/gpt-6-luna",
      ),
      "oracle",
      "p/m-nano",
    ),
    "researcher",
    "inherit",
  );
  const editedWithResearcherModel = withRoleModel(edited, "researcher", "inherit");
  await applyProfiles(editedWithResearcherModel);

  const saved = readJson(ws.settingsPath);
  assert.deepEqual(saved.subagents.agentOverrides.scout, {
    machine: "local",
    model: "openai-codex/gpt-6-luna",
    thinking: "low",
  });
  assert.deepEqual(saved.subagents.agentOverrides.worker, {
    model: "openai-codex/gpt-6.1-terra",
    thinking: false,
  });
  assert.deepEqual(saved.subagents.agentOverrides.reviewer, {
    model: "openai-codex/gpt-6-luna",
    thinking: "xhigh",
  });
  assert.deepEqual(saved.subagents.agentOverrides.oracle, {
    model: "p/m-nano",
    thinking: "off",
  });
  assert.deepEqual(saved.subagents.agentOverrides.researcher, {
    model: "inherit",
    thinking: false,
  });
  // Untouched roles stay untouched
  assert.deepEqual(saved.subagents.agentOverrides.delegate, {
    model: "ollama/llama3:8b",
    thinking: "low",
  });
  assert.deepEqual(saved.subagents.agentOverrides.reporter, {
    model: "gone-provider/missing-model:xhigh",
  });

  // Model-only edit on shadowed suffix replaces shadowed thinking with displayed suffix thinking
  writeJson(ws.settingsPath, {
    subagents: {
      agentOverrides: {
        scout: { model: "openai-codex/gpt-6-luna:high", thinking: "low" },
      },
    },
  });
  const shadowedState = loadProfiles(makeCtx({ cwd: ws.cwd, models }));
  await applyProfiles(withRoleModel(shadowedState, "scout", "openai-codex/gpt-6.2-sol"));
  assert.deepEqual(readJson(ws.settingsPath).subagents.agentOverrides.scout, {
    model: "openai-codex/gpt-6.2-sol",
    thinking: "high",
  });

  // Concurrent suffix removal rejects apply without overwriting disk
  writeJson(ws.settingsPath, {
    subagents: { agentOverrides: { scout: { model: "openai-codex/gpt-6-luna:high" } } },
  });
  const beforeRace = loadProfiles(makeCtx({ cwd: ws.cwd, models }));
  writeJson(ws.settingsPath, {
    subagents: { agentOverrides: { scout: { model: "openai-codex/gpt-6-luna" } } },
  });
  const raceSnapshot = readFileSync(ws.settingsPath, "utf8");
  await assert.rejects(
    () => applyProfiles(withRoleEffort(beforeRace, "scout", "medium")),
    /Profile efforts changed/,
  );
  assert.equal(readFileSync(ws.settingsPath, "utf8"), raceSnapshot);

  // Unavailable model still respects maxThinking cap in previewProfiles
  writeJson(ws.settingsPath, {
    subagents: {
      maxThinking: "medium",
      agentOverrides: {
        reporter: { model: "gone-provider/missing-model", thinking: "xhigh" },
        oracle: { model: "gone-provider/missing-model:high" },
      },
    },
  });
  const cappedUnavailable = loadProfiles(makeCtx({ cwd: ws.cwd, models }));
  assert.equal(previewProfiles(cappedUnavailable).find((e) => e.role === "reporter")?.thinking, "medium");
  assert.equal(previewProfiles(cappedUnavailable).find((e) => e.role === "oracle")?.thinking, "medium");
});

test("walks upward to trusted ancestor .pi/settings.json, stops before HOME, and ignores untrusted ancestors", async (t) => {
  const ws = createWorkspace(t);
  const subCwd = join(ws.cwd, "packages", "app");
  mkdirSync(subCwd, { recursive: true });

  writeJson(ws.settingsPath, { defaultThinkingLevel: "low" });
  writeJson(ws.projectSettingsPath, {
    defaultThinkingLevel: "high",
    subagents: { maxThinking: "medium" },
  });

  // Untrusted subdir ignores ancestor .pi/settings.json
  const untrusted = loadProfiles(makeCtx({ cwd: subCwd, trusted: false, thinkingLevel: "xhigh" }));
  assert.equal(untrusted.projectSettingsPath, null);
  assert.equal(untrusted.maxThinking, null);
  assert.equal(untrusted.parentThinking, "low");

  // Trusted subdir discovers ancestor .pi/settings.json for maxThinking, defaultThinkingLevel, and conflicts
  const trusted = loadProfiles(makeCtx({ cwd: subCwd, trusted: true, thinkingLevel: "xhigh" }));
  assert.equal(trusted.projectSettingsPath, ws.projectSettingsPath);
  assert.equal(trusted.maxThinking, "medium");
  assert.equal(trusted.parentThinking, "high");

  // Conflict introduced in ancestor .pi/settings.json blocks apply from subdir
  writeJson(ws.projectSettingsPath, {
    subagents: { agentOverrides: { worker: { thinking: "high" } } },
  });
  assert.throws(
    () => loadProfiles(makeCtx({ cwd: subCwd, trusted: true })),
    /agentOverrides\.worker\.thinking/,
  );
  await assert.rejects(
    () => applyProfiles(withRoleEffort(trusted, "worker", "low")),
    /agentOverrides\.worker\.thinking/,
  );

  // Nearer nested .pi/settings.json wins over ancestor
  const nestedSettingsPath = join(subCwd, ".pi", "settings.json");
  writeJson(nestedSettingsPath, {
    defaultThinkingLevel: "minimal",
    subagents: { maxThinking: "low" },
  });
  const nested = loadProfiles(makeCtx({ cwd: subCwd, trusted: true }));
  assert.equal(nested.projectSettingsPath, nestedSettingsPath);
  assert.equal(nested.maxThinking, "low");
  assert.equal(nested.parentThinking, "minimal");

  // Stops before HOME so ~/.pi/settings.json is never treated as a project settings file
  const fakeHome = join(ws.root, "fake-home");
  const insideHome = join(fakeHome, "work", "scratch");
  mkdirSync(insideHome, { recursive: true });
  writeJson(join(fakeHome, ".pi", "settings.json"), {
    subagents: {
      maxThinking: "off",
      agentOverrides: { scout: { model: "openai-codex/gpt-6-luna" } },
    },
  });
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });

  const homeBounded = loadProfiles(makeCtx({ cwd: insideHome, trusted: true }));
  assert.equal(homeBounded.projectSettingsPath, null);
  assert.equal(homeBounded.maxThinking, null);
  assert.equal(homeBounded.parentThinking, "low");
});
