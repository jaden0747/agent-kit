import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import test from "node:test";
import {
  createMockContext,
  createMockPi,
  createMockTheme,
  installPiModuleStubs,
  setStubAgentDir,
  setStubMatchesKey,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { default: vscodePowerline } = await import("../resources/extensions/vscode-powerline.ts");
const { buildDevmateNativeProvider, default: devmateSetup } = await import("../resources/extensions/devmate-setup.ts");
const { extractGatewayCost, lookupBuiltinCatalogModel, parseDevmateModelsResponse } = await import(
  "../resources/extensions/lib/devmate-models.ts"
);
const { default: pstashExtension } = await import("../resources/extensions/pstash.ts");
const { default: contextBloatExtension } = await import("../resources/extensions/context-bloat.ts");
const { getPromptGlowState, installGlow } = await import("../resources/extensions/lib/prompt-glow.ts");
const { defaultStorePath, loadPrompts, savePrompts, upsertPrompt } = await import("../resources/extensions/lib/pstash.ts");

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-kit-stability-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function visibleLen(line) {
  return Array.from(stripVTControlCharacters(line)).length;
}

test("vscode-powerline does not leak bus or branch listeners across repeated session_start and resources_discover", async (t) => {
  setStubAgentDir(makeTempDir(t));
  const harness = createMockPi();
  vscodePowerline(harness.pi);

  const session = createMockContext();

  await harness.emit("session_start", {}, session.ctx);
  await harness.emit("session_start", {}, session.ctx);
  await harness.emit("session_start", {}, session.ctx);

  assert.equal(harness.busListenerCount("task:subagent:lifecycle"), 1);
  assert.equal(harness.busListenerCount("subagent:async-started"), 1);
  assert.equal(harness.busListenerCount("subagent:async-complete"), 1);
  assert.equal(harness.busListenerCount("vimify:ModeChanged"), 1);
  assert.equal(session.terminalInputHandlerCount, 1);

  await harness.emit("resources_discover", {}, session.ctx);
  await harness.emit("resources_discover", {}, session.ctx);
  assert.equal(session.branchListenerCount, 1);

  await harness.emit("session_shutdown", {}, session.ctx);
  assert.equal(harness.busListenerCount("task:subagent:lifecycle"), 0);
  assert.equal(harness.busListenerCount("subagent:async-started"), 0);
  assert.equal(harness.busListenerCount("subagent:async-complete"), 0);
  assert.equal(harness.busListenerCount("vimify:ModeChanged"), 0);
  assert.equal(session.terminalInputHandlerCount, 0);
  assert.equal(session.branchListenerCount, 0);
});

test("vscode-powerline shows pi-vimify mode pill in standard and zen footers", async (t) => {
  setStubAgentDir(makeTempDir(t));
  const harness = createMockPi();
  let hasVimify = false;
  harness.pi.getCommands = () => (hasVimify ? [{ name: "vimify" }] : []);
  vscodePowerline(harness.pi);

  const session = createMockContext();

  // Hidden when pi-vimify is not loaded.
  await harness.emit("session_start", {}, session.ctx);
  await harness.emit("resources_discover", {}, session.ctx);
  let top = stripVTControlCharacters(session.footerComponent.render(100)[0]);
  assert.doesNotMatch(top, /INSERT|NORMAL/);

  // Defaults to INSERT when vimify command is present.
  hasVimify = true;
  await harness.emit("session_start", {}, session.ctx);
  await harness.emit("resources_discover", {}, session.ctx);
  const borderGlows = () => {
    let styled = false;
    const original = session.theme.style;
    session.theme.style = text => { styled = true; return text; };
    try {
      session.editorComponent.render(60);
      return styled;
    } finally {
      session.theme.style = original;
    }
  };
  assert.equal(borderGlows(), true);
  top = stripVTControlCharacters(session.footerComponent.render(100)[0]);
  assert.ok(top.startsWith("  INSERT "));

  // Updates live on vimify:ModeChanged and ignores invalid payloads.
  harness.pi.events.emit("vimify:ModeChanged", { mode: "normal", previousMode: "insert" });
  assert.equal(borderGlows(), false);
  top = stripVTControlCharacters(session.footerComponent.render(100)[0]);
  assert.ok(top.startsWith("  NORMAL "));

  harness.pi.events.emit("vimify:ModeChanged", { mode: "bogus", previousMode: "normal" });
  top = stripVTControlCharacters(session.footerComponent.render(100)[0]);
  assert.ok(top.startsWith("  NORMAL "));

  // Also renders inside zen footer.
  harness.pi.events.emit("ui-polish:zen", { enabled: true });
  const zenLines = session.footerComponent.render(80);
  assert.equal(zenLines.length, 1);
  const zenText = stripVTControlCharacters(zenLines[0]);
  assert.ok(zenText.startsWith("  NORMAL  zen"), `unexpected zen footer: '${zenText}'`);

  harness.pi.events.emit("vimify:ModeChanged", { mode: "visual-block", previousMode: "normal" });
  const zenVisual = stripVTControlCharacters(session.footerComponent.render(80)[0]);
  assert.ok(zenVisual.startsWith("  V-BLOCK  zen"), `unexpected zen visual footer: '${zenVisual}'`);

  // Narrow zen footer degrades cleanly without overflowing width.
  const narrowZen = stripVTControlCharacters(session.footerComponent.render(16)[0]);
  assert.ok(narrowZen.length <= 16, `narrow zen overflowed 16: '${narrowZen}' (${narrowZen.length})`);

  harness.pi.events.emit("vimify:ModeChanged", { mode: "insert", previousMode: "visual-block" });
  assert.equal(borderGlows(), true);
  await harness.emit("session_shutdown", {}, session.ctx);
});

test("vscode-powerline exits Pi on double Ctrl+C in normal mode without breaking single Ctrl+C or other modes", async (t) => {
  setStubAgentDir(makeTempDir(t));
  let now = 1_000;
  const origNow = Date.now;
  Date.now = () => now;
  setStubMatchesKey((data, keyId) => keyId === "ctrl+c" && (data === "\x03" || data.startsWith("\x1b[99;5")));
  t.after(() => {
    Date.now = origNow;
    setStubMatchesKey(undefined);
  });

  const harness = createMockPi();
  harness.pi.getCommands = () => [{ name: "vimify" }];
  vscodePowerline(harness.pi);

  const session = createMockContext();
  let idle = true;
  const calls = [];
  session.ctx.isIdle = () => idle;
  session.ctx.abort = () => calls.push("abort");
  session.ctx.shutdown = () => calls.push("shutdown");

  await harness.emit("session_start", {}, session.ctx);

  // Double Ctrl+C in INSERT mode does not exit.
  assert.equal(session.sendTerminalInput("\x03"), undefined);
  now += 100;
  assert.equal(session.sendTerminalInput("\x03"), undefined);
  assert.deepEqual(calls, []);

  // Switch to NORMAL mode.
  harness.pi.events.emit("vimify:ModeChanged", { mode: "normal", previousMode: "insert" });

  // Kitty release and repeat events do not trigger exit on a single press.
  assert.equal(session.sendTerminalInput("\x1b[99;5u"), undefined);
  now += 50;
  assert.equal(session.sendTerminalInput("\x1b[99;5:2u"), undefined);
  now += 50;
  assert.equal(session.sendTerminalInput("\x1b[99;5:3u"), undefined);
  assert.deepEqual(calls, []);

  // An intervening key resets the sequence.
  assert.equal(session.sendTerminalInput("j"), undefined);
  now += 50;
  assert.equal(session.sendTerminalInput("\x03"), undefined);
  assert.deepEqual(calls, []);

  // A second Ctrl+C after the 500ms window does not exit.
  now += 500;
  assert.equal(session.sendTerminalInput("\x03"), undefined);
  assert.deepEqual(calls, []);

  // Switching to VISUAL resets the sequence.
  harness.pi.events.emit("vimify:ModeChanged", { mode: "visual", previousMode: "normal" });
  now += 50;
  assert.equal(session.sendTerminalInput("\x03"), undefined);
  assert.deepEqual(calls, []);

  // Back in NORMAL mode, an active UI prompt suppresses exit.
  harness.pi.events.emit("vimify:ModeChanged", { mode: "normal", previousMode: "visual" });
  await harness.emit("ui_prompt_start", {}, session.ctx);
  assert.equal(session.sendTerminalInput("\x03"), undefined);
  now += 100;
  assert.equal(session.sendTerminalInput("\x03"), undefined);
  assert.deepEqual(calls, []);
  await harness.emit("ui_prompt_end", {}, session.ctx);

  // Double Ctrl+C in NORMAL mode when idle calls shutdown without abort and consumes the 2nd press.
  assert.equal(session.sendTerminalInput("\x03"), undefined);
  now += 200;
  assert.deepEqual(session.sendTerminalInput("\x03"), { consume: true });
  assert.deepEqual(calls, ["shutdown"]);

  // Kitty release between two presses still allows double Ctrl+C to exit, and aborts when busy.
  calls.length = 0;
  idle = false;
  now += 1_000;
  assert.equal(session.sendTerminalInput("\x1b[99;5u"), undefined);
  now += 50;
  assert.equal(session.sendTerminalInput("\x1b[99;5:3u"), undefined);
  now += 100;
  assert.deepEqual(session.sendTerminalInput("\x1b[99;5u"), { consume: true });
  assert.deepEqual(calls, ["abort", "shutdown"]);

  await harness.emit("session_shutdown", {}, session.ctx);
});

test("devmate registers native API-key provider at startup for /login and resolves credentials cleanly", async (t) => {
  const dir = makeTempDir(t);
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevBaseUrl = process.env.DEVMATE_BASE_URL;
  const prevApiKey = process.env.DEVMATE_API_KEY;
  const prevByomId = process.env.DEVMATE_BYOM_MODEL_ID;
  const prevByomName = process.env.DEVMATE_BYOM_MODEL_NAME;
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.DEVMATE_BASE_URL;
  delete process.env.DEVMATE_API_KEY;
  delete process.env.DEVMATE_BYOM_MODEL_ID;
  delete process.env.DEVMATE_BYOM_MODEL_NAME;
  t.after(() => {
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevBaseUrl === undefined) delete process.env.DEVMATE_BASE_URL;
    else process.env.DEVMATE_BASE_URL = prevBaseUrl;
    if (prevApiKey === undefined) delete process.env.DEVMATE_API_KEY;
    else process.env.DEVMATE_API_KEY = prevApiKey;
    if (prevByomId === undefined) delete process.env.DEVMATE_BYOM_MODEL_ID;
    else process.env.DEVMATE_BYOM_MODEL_ID = prevByomId;
    if (prevByomName === undefined) delete process.env.DEVMATE_BYOM_MODEL_NAME;
    else process.env.DEVMATE_BYOM_MODEL_NAME = prevByomName;
  });

  const harness = createMockPi();
  devmateSetup(harness.pi);

  assert.equal(harness.commands.has("devmate-setup"), false);
  const provider = harness.registeredProviders.get("devmate");
  assert.equal(provider.baseUrl, "https://devmate.bosch.com/api/anthropic");
  assert.ok(provider);
  assert.equal(provider.id, "devmate");
  assert.equal(provider.name, "DevMate");
  assert.equal(provider.getModels().length, 7);
  assert.equal(typeof provider.auth?.apiKey?.login, "function");

  const emptyEnvCtx = { env: async () => undefined, fileExists: async () => false };
  const signal = new AbortController().signal;

  // Unconfigured initially and ignores legacy REPLACE_ME placeholder
  assert.equal(await provider.auth.apiKey.check({ ctx: emptyEnvCtx, signal }), undefined);
  assert.equal(
    await provider.auth.apiKey.resolve({
      ctx: emptyEnvCtx,
      credential: { type: "api_key", key: "REPLACE_ME", env: { DEVMATE_BASE_URL: "https://devmate.example.test/api/v3" } },
      signal,
    }),
    undefined,
  );

  // Fresh /login only asks for the API key.
  const prompts = [];
  const credential = await provider.auth.apiKey.login({
    signal,
    prompt: async (prompt) => {
      prompts.push(prompt);
      return "sk-live-key";
    },
    notify: () => {},
  });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].type, "secret");
  assert.deepEqual(credential, {
    type: "api_key",
    key: "sk-live-key",
  });

  // Stored credential resolves both apiKey and baseUrl
  const resolvedStored = await provider.auth.apiKey.resolve({ ctx: emptyEnvCtx, credential, signal });
  assert.deepEqual(resolvedStored, {
    auth: { apiKey: "sk-live-key", baseUrl: "https://devmate.bosch.com/api/anthropic" },
    source: "stored credential",
  });
  assert.deepEqual(await provider.auth.apiKey.check({ ctx: emptyEnvCtx, credential, signal }), {
    type: "api_key",
    source: "stored credential",
  });

  const legacy = { ...credential, env: { DEVMATE_BASE_URL: "https://old.example.test/api/v3" } };
  assert.deepEqual(await provider.auth.apiKey.resolve({ ctx: emptyEnvCtx, credential: legacy, signal }), resolvedStored);

  // When DEVMATE_BASE_URL is already set in env, /login only prompts for API key
  process.env.DEVMATE_BASE_URL = "https://env.devmate.test/v3/";
  const envPrompts = [];
  const envCred = await provider.auth.apiKey.login({
    signal,
    prompt: async (prompt) => {
      envPrompts.push(prompt);
      return "sk-env-url-key";
    },
    notify: () => {},
  });
  assert.equal(envPrompts.length, 1);
  assert.deepEqual(envCred, { type: "api_key", key: "sk-env-url-key" });

  // Resolves pure env vars without stored credential
  const envCtx = {
    env: async (name) =>
      name === "DEVMATE_API_KEY"
        ? "sk-from-env"
        : name === "DEVMATE_BASE_URL"
          ? "https://env.devmate.test/v3/"
          : undefined,
    fileExists: async () => false,
  };
  assert.deepEqual(await provider.auth.apiKey.resolve({ ctx: envCtx, signal }), {
    auth: { apiKey: "sk-from-env", baseUrl: "https://devmate.bosch.com/api/anthropic" },
    source: "DEVMATE_API_KEY",
  });

  // Rejects empty key during login
  delete process.env.DEVMATE_BASE_URL;
  await assert.rejects(
    () => provider.auth.apiKey.login({ signal, prompt: async () => "   ", notify: () => {} }),
    /API key cannot be empty/,
  );
});

test("devmate model parser extracts gateway pricing, resolves Pi catalog pricing/metadata, and filters non-chat models", () => {
  // Normalized built-in catalog lookups across prefixes, version separators, and date suffixes
  assert.equal(lookupBuiltinCatalogModel("anthropic/claude-opus-5-5")?.cost.input, 4);
  assert.equal(lookupBuiltinCatalogModel("claude-sonnet-5.5")?.cost.output, 10);
  assert.equal(lookupBuiltinCatalogModel("us.anthropic.claude-sonnet-5-5-20260101-v1:0")?.cost.cacheWrite, 2.5);
  assert.equal(lookupBuiltinCatalogModel("deepseek-r1")?.cost.input, 0.55);

  // Gateway pricing extraction across OpenRouter, LiteLLM per-token, per-million, and Pi cost formats
  assert.deepEqual(
    extractGatewayCost({
      pricing: {
        prompt: "0.000003",
        completion: "0.000015",
        input_cache_read: "0.0000003",
        input_cache_write: "0.00000375",
      },
    }),
    { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  );
  assert.deepEqual(
    extractGatewayCost({
      model_info: {
        input_cost_per_token: 0.0000015,
        output_cost_per_token: 0.000006,
        cache_read_input_token_cost: 0.00000015,
      },
    }),
    { input: 1.5, output: 6, cacheRead: 0.15, cacheWrite: 0 },
  );
  assert.deepEqual(
    extractGatewayCost({
      cost: { input: 2.25, output: 9, cache_read: 0.2 },
    }),
    { input: 2.25, output: 9, cacheRead: 0.2, cacheWrite: 0 },
  );

  // End-to-end /models payload parsing + non-chat filtering
  const baseUrl = "https://devmate.example.test/api/v3";
  const parsed = parseDevmateModelsResponse(
    {
      data: [
        // Plain OpenAI entry: inherits pricing (including tiers), contextWindow, maxTokens, reasoning, vision from Pi catalog
        { id: "gpt-5.4", object: "model" },
        // Provider-prefixed with gateway override pricing (gateway takes precedence over catalog)
        {
          id: "anthropic/claude-opus-5-5",
          pricing: { prompt: "0.000006", completion: "0.00003" },
          context_length: 500000,
        },
        // Zero-cost placeholder for a known paid model falls back to Pi catalog pricing
        {
          id: "claude-sonnet-5-5",
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
        // Explicit :free model preserves zero pricing
        {
          id: "deepseek-r1:free",
          pricing: { prompt: "0", completion: "0" },
        },
        // Unknown custom model with LiteLLM metadata
        {
          id: "acme-coder-v2",
          display_name: "ACME Coder v2",
          max_input_tokens: 262144,
          max_output_tokens: 32768,
          supports_reasoning: true,
          supports_vision: true,
          input_cost_per_million_tokens: 0.8,
          output_cost_per_million_tokens: 3.2,
        },
        // Non-chat models must be filtered out
        { id: "text-embedding-3-large", object: "model" },
        { id: "whisper-1", object: "model" },
        { id: "dall-e-3", object: "model" },
        { id: "omni-moderation-latest", object: "model" },
        { id: "custom-embed", mode: "embedding" },
        { id: "image-only-model", architecture: { output_modalities: ["image"] } },
      ],
    },
    { baseUrl },
  );

  assert.deepEqual(
    parsed.map((model) => model.id),
    ["gpt-5.4", "anthropic/claude-opus-5-5", "claude-sonnet-5-5", "deepseek-r1:free", "acme-coder-v2"],
  );

  const gpt54 = parsed.find((model) => model.id === "gpt-5.4");
  assert.equal(gpt54?.cost.input, 2.5);
  assert.equal(gpt54?.cost.output, 15);
  assert.equal(gpt54?.cost.tiers?.[0]?.inputTokensAbove, 272000);
  assert.equal(gpt54?.contextWindow, 272000);
  assert.equal(gpt54?.reasoning, true);
  assert.deepEqual(gpt54?.input, ["text", "image"]);

  const opus = parsed.find((model) => model.id === "anthropic/claude-opus-5-5");
  assert.equal(opus?.cost.input, 6);
  assert.equal(opus?.cost.output, 30);
  assert.equal(opus?.contextWindow, 500000);
  assert.equal(opus?.reasoning, true);

  const sonnet = parsed.find((model) => model.id === "claude-sonnet-5-5");
  assert.equal(sonnet?.cost.input, 2);
  assert.equal(sonnet?.cost.cacheWrite, 2.5);

  const freeModel = parsed.find((model) => model.id === "deepseek-r1:free");
  assert.equal(freeModel?.cost.input, 0);
  assert.equal(freeModel?.cost.output, 0);

  const custom = parsed.find((model) => model.id === "acme-coder-v2");
  assert.equal(custom?.name, "ACME Coder v2");
  assert.equal(custom?.contextWindow, 262144);
  assert.equal(custom?.maxTokens, 32768);
  assert.equal(custom?.reasoning, true);
  assert.deepEqual(custom?.input, ["text", "image"]);
  assert.equal(custom?.cost.input, 0.8);
  assert.equal(custom?.cost.output, 3.2);
});

test("devmate refreshModels restores cached models, discovers live /models with pricing, handles 404 gracefully, and keeps BYOM", async () => {
  const requests = [];
  let nextStatus = 200;
  let nextBody = {
    data: [
      { id: "anthropic.gpt-5.4[1m]" },
      { id: "claude-opus-5-5" },
      { id: "text-embedding-3-small" },
    ],
  };

  const mockFetch = async (url, init) => {
    requests.push({ url: String(url), headers: init.headers });
    if (url.endsWith("/anthropic.gpt-5.4%5B1m%5D")) return Response.json({
      id: "anthropic.gpt-5.4[1m]", display_name: "Gateway GPT", context_window: 1050000,
      max_output_tokens: 128000, capabilities: { thinking: false, vision: false },
      pricing: { input_cost_per_mtok: 2, output_cost_per_mtok: 10, cache_discount_percent: 95,
        long_context: { above_prompt_tokens: 272000, input_multiplier: 2, output_multiplier: 1.5 } },
    });
    if (url.endsWith("/claude-opus-5-5")) return new Response(null, { status: 503 });
    return {
      ok: nextStatus >= 200 && nextStatus < 300,
      status: nextStatus,
      json: async () => nextBody,
    };
  };

  const provider = buildDevmateNativeProvider({
    byomId: "byom:org:team-model",
    byomName: "Team Model",
    env: {},
    fetchImpl: mockFetch,
  });

  // Starts with baseline models (7 defaults + 1 explicit BYOM)
  assert.equal(provider.getModels().length, 8);

  // Phase 1: restores cached models offline without hitting the network
  const persisted = [];
  const cachedModel = {
    id: "cached-gemini",
    name: "Cached Gemini",
    api: "openai-completions",
    provider: "devmate",
    baseUrl: "https://devmate.example.test/api/v3",
    reasoning: true,
    input: ["text"],
    contextWindow: 1000000,
    maxTokens: 65536,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  await provider.refreshModels({
    allowNetwork: false,
    signal: new AbortController().signal,
    stored: { models: [cachedModel], checkedAt: 1000 },
    publish: async (publication) => {
      if (publication.persist) persisted.push(publication.persist);
      publication.update?.();
      return true;
    },
  });
  assert.equal(requests.length, 0);
  assert.deepEqual(
    provider.getModels().map((model) => model.id),
    ["cached-gemini", "byom:org:team-model"],
  );

  assert.equal(provider.getModels()[0].api, "anthropic-messages");
  assert.equal(provider.getModels()[0].baseUrl, "https://devmate.bosch.com/api/anthropic");
  // Phase 2: fetches list and details, replaces cached list, persists pricing, keeps BYOM
  await provider.refreshModels({
    allowNetwork: true,
    signal: new AbortController().signal,
    credential: {
      type: "api_key",
      key: "sk-devmate-secret",
      env: { DEVMATE_BASE_URL: "https://devmate.example.test/api/v3" },
    },
    publish: async (publication) => {
      if (publication.persist) persisted.push(publication.persist);
      publication.update?.();
      return true;
    },
  });
  assert.equal(requests.length, 3);
  assert.equal(requests[0].url, "https://devmate.bosch.com/api/anthropic/v1/models");
  for (const { headers } of requests) {
    assert.equal(headers["x-api-key"], "sk-devmate-secret");
    assert.equal(headers["anthropic-version"], "2023-06-01");
  }
  assert.deepEqual(
    provider.getModels().map((model) => model.id),
    ["anthropic.gpt-5.4[1m]", "claude-opus-5-5", "byom:org:team-model"],
  );
  const gpt = provider.getModels()[0];
  assert.equal(gpt.name, "Gateway GPT");
  assert.equal(gpt.reasoning, false);
  assert.deepEqual(gpt.input, ["text"]);
  assert.equal(gpt.contextWindow, 1050000);
  assert.equal(gpt.maxTokens, 128000);
  assert.equal(gpt.cost.input, 2);
  assert.equal(gpt.cost.cacheRead, 0.1);
  assert.deepEqual(gpt.cost.tiers, [{ inputTokensAbove: 272000, input: 4, output: 15,
    cacheRead: 0.2, cacheWrite: gpt.cost.cacheWrite * 2 }]);
  assert.equal(provider.getModels().find((model) => model.id === "claude-opus-5-5")?.cost.output, 20);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].models.length, 3);

  // Gateway without /models (404) keeps existing list silently without throwing
  nextStatus = 404;
  await provider.refreshModels({
    allowNetwork: true,
    signal: new AbortController().signal,
    credential: {
      type: "api_key",
      key: "sk-devmate-secret",
      env: { DEVMATE_BASE_URL: "https://devmate.example.test/api/v3" },
    },
    publish: async () => true,
  });
  assert.deepEqual(
    provider.getModels().map((model) => model.id),
    ["anthropic.gpt-5.4[1m]", "claude-opus-5-5", "byom:org:team-model"],
  );

  // Server error (500) throws so Pi surfaces warning while retaining previously discovered models
  nextStatus = 500;
  await assert.rejects(
    () =>
      provider.refreshModels({
        allowNetwork: true,
        signal: new AbortController().signal,
        credential: {
          type: "api_key",
          key: "sk-devmate-secret",
          env: { DEVMATE_BASE_URL: "https://devmate.example.test/api/v3" },
        },
        publish: async () => true,
      }),
    /500/,
  );
  assert.deepEqual(
    provider.getModels().map((model) => model.id),
    ["anthropic.gpt-5.4[1m]", "claude-opus-5-5", "byom:org:team-model"],
  );
});

test("pstash reloads disk state before saving to prevent lost updates and updates cached completions on file change", async (t) => {
  const dir = makeTempDir(t);
  setStubAgentDir(dir);
  const store = defaultStorePath(dir);

  const initial = upsertPrompt([], "alpha", "first prompt").prompts;
  savePrompts(store, initial);

  const harness = createMockPi();
  pstashExtension(harness.pi);
  const command = harness.commands.get("pstash");
  assert.ok(command);

  // Completions work and cache initial prompts
  const firstCompletions = command.getArgumentCompletions("al");
  assert.equal(firstCompletions?.some((c) => c.value === "alpha"), true);

  // Simulate another Pi session writing "concurrent" while user is editing a new prompt "beta"
  const session = createMockContext({
    uiOverrides: {
      async editor() {
        const external = upsertPrompt(loadPrompts(store), "concurrent", "from other session").prompts;
        savePrompts(store, external);
        return "beta body";
      },
    },
  });

  await command.handler("save beta", session.ctx);

  const savedNames = loadPrompts(store).map((p) => p.name).sort();
  assert.deepEqual(savedNames, ["alpha", "beta", "concurrent"], "concurrent session write must not be lost");

  // Completions see newly saved prompts after cache invalidation / mtime change
  const updatedCompletions = command.getArgumentCompletions("co");
  assert.equal(updatedCompletions?.some((c) => c.value === "concurrent"), true);
});

test("pstash never overwrites a concurrently created or changed prompt", async t => {
  const dir = makeTempDir(t);
  setStubAgentDir(dir);
  const store = defaultStorePath(dir);
  const harness = createMockPi();
  pstashExtension(harness.pi);
  const command = harness.commands.get("pstash");
  for (const action of ["save", "edit", "rename", "delete"]) {
    savePrompts(store, action === "save" ? [] : upsertPrompt([], "alpha", "before").prompts);
    const change = () => savePrompts(store, upsertPrompt(loadPrompts(store), "alpha", "newer").prompts);
    const messages = [];
    const session = createMockContext({ uiOverrides: {
      async editor() { change(); return "stale"; },
      async input() { change(); return "renamed"; },
      async confirm() { change(); return true; },
      notify(text) { messages.push(text); },
    } });
    await command.handler(`${action} alpha`, session.ctx);
    assert.deepEqual(loadPrompts(store).map(p => [p.name, p.text]), [["alpha", "newer"]]);
    assert.match(messages.join(" "), /changed in another session/);
  }
});

test("pstash insertion can paste cached text but cannot overwrite a failed reload", async t => {
  const dir = makeTempDir(t);
  setStubAgentDir(dir);
  const store = defaultStorePath(dir);
  const { prompts, entry } = upsertPrompt([], "alpha", "first prompt");
  savePrompts(store, prompts);
  const harness = createMockPi();
  pstashExtension(harness.pi);
  let pasted;
  const session = createMockContext({ uiOverrides: {
    async custom() {
      writeFileSync(store, "{broken");
      return { type: "select", prompt: entry };
    },
    setEditorText(text) { pasted = text; },
  } });
  await harness.commands.get("pstash").handler("", session.ctx);
  assert.equal(pasted, entry.text);
  assert.equal(readFileSync(store, "utf8"), "{broken");
});

test("pstash and context-bloat overlays never overflow narrow terminal widths", async (t) => {
  const dir = makeTempDir(t);
  setStubAgentDir(dir);
  const store = defaultStorePath(dir);
  savePrompts(
    store,
    upsertPrompt(
      upsertPrompt([], "very-long-prompt-name-exceeding-narrow-pane", "A long prompt body with lots of words").prompts,
      "second-prompt",
      "Second body line 1\nSecond body line 2",
    ).prompts,
  );

  // Exercise PstashPicker.render directly through /pstash browse
  const pstashHarness = createMockPi();
  pstashExtension(pstashHarness.pi);
  let pstashPicker;
  const pstashSession = createMockContext({
    uiOverrides: {
      async custom(factory) {
        pstashPicker = factory(pstashSession.tui, pstashSession.theme, { matches: () => false }, () => {});
        return { type: "cancel" };
      },
    },
  });
  await pstashHarness.commands.get("pstash").handler("", pstashSession.ctx);
  assert.ok(pstashPicker);

  for (const width of [20, 28, 40]) {
    const lines = pstashPicker.render(width);
    for (const line of lines) {
      assert.ok(visibleLen(line) <= width, `pstash line overflowed width ${width}: ${visibleLen(line)} > ${width}`);
    }
  }

  // Exercise ContextBloatOverlay.render directly through /bloat across all view modes
  const bloatHarness = createMockPi();
  contextBloatExtension(bloatHarness.pi);
  let bloatOverlay;
  const bloatSession = createMockContext({
    branch: [
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Inspect this huge repo file" }] } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "very/long/path/to/some-component.ts" } }],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "read",
          content: [{ type: "text", text: "line\n".repeat(40) }],
        },
      },
      ...Array.from({ length: 40 }, (_, i) => ({
        type: "message",
        message: { role: "user", content: `Earlier message ${i}` },
      })),
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: `Latest reply ${"x".repeat(550)} tailmarker` }] },
      },
    ],
    uiOverrides: {
      async custom(factory) {
        bloatOverlay = factory(bloatSession.tui, bloatSession.theme, { matches: () => false }, () => {});
        return undefined;
      },
    },
  });

  for (const modeArg of ["largest", "categories", "timeline"]) {
    await bloatHarness.commands.get("bloat").handler(modeArg, bloatSession.ctx);
    assert.ok(bloatOverlay);
    if (modeArg === "timeline") assert.match(bloatOverlay.render(100).join("\n"), /Latest reply/);
    for (const width of [20, 28, 40]) {
      const lines = bloatOverlay.render(width);
      for (const line of lines) {
        assert.ok(
          visibleLen(line) <= width,
          `context-bloat (${modeArg}) line overflowed width ${width}: ${visibleLen(line)} > ${width}`,
        );
      }
    }
  }
  await bloatHarness.commands.get("bloat").handler("timeline tailmarker", bloatSession.ctx);
  assert.match(bloatOverlay.render(100).join("\n"), /Latest reply/);
});

test("prompt-glow falls back safely when ctx.thinkingLevel is missing from theme.colors", () => {
  const minimalTheme = createMockTheme();
  minimalTheme.colors = { border: { r: 100, g: 100, b: 100 } };
  const session = createMockContext({
    theme: minimalTheme,
    thinkingLevel: "unknown-level",
  });

  const setGlow = installGlow(session.ctx, 100);
  assert.ok(setGlow);
  setGlow("THINKING");

  assert.doesNotThrow(() => {
    const lines = session.editorComponent.render(60);
    assert.equal(lines.length, 3);
  });

  // Stop the animation interval cleanly
  setGlow("READY");
});

test("vscode-powerline /glow-demo previews modes, provides completions, and cleans up cleanly", async (t) => {
  setStubAgentDir(makeTempDir(t));
  const harness = createMockPi();
  vscodePowerline(harness.pi);

  const session = createMockContext();
  await harness.emit("session_start", {}, session.ctx);
  await harness.emit("resources_discover", {}, session.ctx);

  const cmd = harness.commands.get("glow-demo");
  assert.ok(cmd, "expected /glow-demo command to be registered");

  // Argument completions include all modes plus stop
  const completions = cmd.getArgumentCompletions("");
  assert.ok(Array.isArray(completions));
  const values = completions.map((item) => item.value);
  for (const expected of ["thinking", "generating", "tools", "compacting", "background", "complete", "error", "idle", "stop"]) {
    assert.ok(values.includes(expected), `expected completion for ${expected}`);
  }
  assert.deepEqual(
    cmd.getArgumentCompletions("comp")?.map((item) => item.value),
    ["compacting", "complete"],
  );

  const progressCellColors = () => {
    const fgColors = new Set();
    const original = session.theme.style;
    session.theme.style = (text, opts) => {
      if ((text === "━" || text === "─") && opts?.fg) {
        fgColors.add(`${Math.round(opts.fg.r)},${Math.round(opts.fg.g)},${Math.round(opts.fg.b)}`);
      }
      return original(text, opts);
    };
    try {
      session.footerComponent.render(120);
      return fgColors;
    } finally {
      session.theme.style = original;
    }
  };

  // Single-mode preview activates the requested glow mode and /glow-demo stop restores READY
  await cmd.handler("tools", session.ctx);
  assert.equal(getPromptGlowState()?.mode, "TOOLS");
  assert.equal(getPromptGlowState()?.active, true);
  assert.equal(progressCellColors().size, 0, "TOOLS preview should not shimmer the context progress bar");
  assert.match(session.notifications.at(-1)?.message ?? "", /TOOLS/);

  await cmd.handler("compacting", session.ctx);
  assert.equal(getPromptGlowState()?.mode, "COMPACTING");
  assert.equal(getPromptGlowState()?.active, true);
  assert.ok(progressCellColors().size >= 3, "COMPACTING preview should shimmer the footer context progress bar");

  await cmd.handler("stop", session.ctx);
  assert.equal(getPromptGlowState()?.mode, "READY");
  assert.equal(getPromptGlowState()?.active, false);
  assert.equal(progressCellColors().size, 0, "stopping /glow-demo should restore the static context progress bar");
  assert.match(session.notifications.at(-1)?.message ?? "", /stopped/i);

  // One-shot pulse modes work and invalid arguments report usage
  await cmd.handler("complete", session.ctx);
  assert.equal(getPromptGlowState()?.mode, "COMPLETE");
  assert.equal(getPromptGlowState()?.active, true);
  await cmd.handler("stop", session.ctx);

  await cmd.handler("bogus", session.ctx);
  assert.equal(session.notifications.at(-1)?.level, "warning");
  assert.match(session.notifications.at(-1)?.message ?? "", /Usage: \/glow-demo/);

  // No-arg invocation starts the cycle on THINKING (Apple Intelligence) and calling it again toggles it off
  await cmd.handler("", session.ctx);
  assert.equal(getPromptGlowState()?.mode, "THINKING");
  assert.equal(getPromptGlowState()?.active, true);
  assert.match(session.notifications.at(-1)?.message ?? "", /Apple Intelligence/);
  await cmd.handler("", session.ctx);
  assert.equal(getPromptGlowState()?.mode, "READY");
  assert.equal(getPromptGlowState()?.active, false);

  // Real agent runs stop any active demo and block starting a demo mid-run
  await cmd.handler("background", session.ctx);
  assert.equal(getPromptGlowState()?.mode, "BACKGROUND");
  await harness.emit("agent_start", {}, session.ctx);
  assert.equal(getPromptGlowState()?.mode, "THINKING");
  await cmd.handler("tools", session.ctx);
  assert.equal(session.notifications.at(-1)?.level, "warning");
  assert.equal(getPromptGlowState()?.mode, "THINKING");

  await harness.emit("session_shutdown", {}, session.ctx);
  assert.equal(getPromptGlowState()?.active, false);
});

test("vscode-powerline /toggle-quota persists across restarts and supports Antigravity (5h+7d) and GitHub Copilot (30d)", async (t) => {
  const dir = makeTempDir(t);
  setStubAgentDir(dir);
  writeFileSync(
    join(dir, "auth.json"),
    JSON.stringify({
      "github-copilot": { type: "oauth", refresh: "ghu_mock_token" },
      "openai-codex": { type: "oauth", access: "codex_mock_access", accountId: "acct_123", expires: Date.now() + 3_600_000 },
    }),
    "utf8",
  );

  const originalFetch = globalThis.fetch;
  let copilotFetches = 0;
  let codexFetches = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/copilot_internal/user")) {
      copilotFetches++;
      return {
        ok: true,
        async json() {
          return {
            quota_reset_date_utc: new Date(Date.now() + 10 * 86_400_000).toISOString(),
            quota_snapshots: {
              premium_interactions: { unlimited: false, percent_remaining: 51.7, remaining: 982, entitlement: 1900 },
            },
          };
        },
      };
    }
    if (String(url).includes("/backend-api/wham/usage")) {
      codexFetches++;
      return {
        ok: true,
        async json() {
          return {
            plan_type: "plus",
            rate_limit: {
              primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 7200 },
              secondary_window: { used_percent: 64, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 86400 },
            },
          };
        },
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const harness = createMockPi();
  let antigravityRequests = 0;
  harness.pi.events.on("antigravity-acp:quota:request", ({ reply }) => {
    antigravityRequests++;
    reply({
      ok: true,
      quota: {
        at: Date.now(),
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { window: "weekly", remainingFraction: 0.75, resetTime: new Date(Date.now() + 2 * 86_400_000).toISOString() },
              { window: "5h", remainingFraction: 0.32, resetTime: new Date(Date.now() + 3_600_000).toISOString() },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              { window: "weekly", remainingFraction: 0.91 },
              { window: "5h", remainingFraction: 0.84 },
            ],
          },
        ],
      },
    });
  });

  vscodePowerline(harness.pi);
  const session = createMockContext({
    model: { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 450000, maxTokens: 65536 },
  });

  await harness.emit("session_start", {}, session.ctx);
  await harness.emit("resources_discover", {}, session.ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(antigravityRequests, 1);
  let bottom = stripVTControlCharacters(session.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 5h .*32%.*7d .*75%/, `expected Antigravity 5h+7d quotas in footer, got: ${bottom}`);

  // Switching to OpenAI Codex fetches 5h+7d usage immediately via wham/usage (even before a turn or on WebSocket).
  session.ctx.model = { provider: "openai-codex", id: "gpt-5.4", name: "GPT-5.4", contextWindow: 272000, maxTokens: 32000 };
  await harness.emit("model_select", {}, session.ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(codexFetches, 1);
  bottom = stripVTControlCharacters(session.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 5h ▰▰▰▰▰ 100%  7d ▰▰▱▱▱ 36%/, `expected Codex 5h+7d quotas in footer, got: ${bottom}`);

  // Switching to GitHub Copilot fetches 30d monthly remaining quota.
  session.ctx.model = { provider: "github-copilot", id: "gpt-5.4", name: "GPT-5.4", contextWindow: 200000, maxTokens: 32000 };
  await harness.emit("model_select", {}, session.ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(copilotFetches, 1);
  bottom = stripVTControlCharacters(session.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 30d ▰▰▰▱▱ 52% \(982\/1900\)/, `expected Copilot 30d quota with remaining count in footer, got: ${bottom}`);

  // Medium width drops the 5-cell bar first so the remaining credit count stays visible.
  const medium = stripVTControlCharacters(session.footerComponent.render(48)[1]);
  assert.match(medium, /\uf252 30d 52% \(982\/1900\)/, `expected medium Copilot footer to retain credit count, got: ${medium}`);

  // Tight width drops the credit count and falls back to the bar + percentage without clipping stats.
  const tight = stripVTControlCharacters(session.footerComponent.render(44)[1]);
  assert.match(tight, /\uf252 30d ▰▰▰▱▱ 52%/, `expected tight Copilot footer to fall back to bar + percentage, got: ${tight}`);

  // /toggle-quota off hides footer quotas, persists across restarts, and suppresses new fetches.
  const toggleCmd = harness.commands.get("toggle-quota");
  assert.ok(toggleCmd);
  assert.deepEqual(toggleCmd.getArgumentCompletions("")?.map((c) => c.value), ["on", "off"]);

  await toggleCmd.handler("off", session.ctx);
  bottom = stripVTControlCharacters(session.footerComponent.render(160)[1]);
  assert.doesNotMatch(bottom, /\uf252 30d/);

  // Simulated restart in a fresh extension instance loads persisted showQuota = false.
  await harness.emit("session_shutdown", {}, session.ctx);
  const harness2 = createMockPi();
  let restartedRequests = 0;
  harness2.pi.events.on("antigravity-acp:quota:request", ({ reply }) => {
    restartedRequests++;
    reply({
      ok: true,
      quota: {
        at: Date.now(),
        groups: [{ displayName: "Claude and GPT models", buckets: [{ window: "5h", remainingFraction: 0.84 }, { window: "weekly", remainingFraction: 0.91 }] }],
      },
    });
  });
  vscodePowerline(harness2.pi);
  const session2 = createMockContext({
    model: { provider: "antigravity-acp", id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 450000, maxTokens: 65536 },
  });
  await harness2.emit("session_start", {}, session2.ctx);
  await harness2.emit("resources_discover", {}, session2.ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(restartedRequests, 0, "persisted off state should not fetch quotas on restart");
  bottom = stripVTControlCharacters(session2.footerComponent.render(160)[1]);
  assert.doesNotMatch(bottom, /\uf252 5h/);

  // Re-enabling via bare /toggle-quota persists ON and fetches immediately.
  const toggleCmd2 = harness2.commands.get("toggle-quota");
  await toggleCmd2.handler("", session2.ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(restartedRequests, 1);
  bottom = stripVTControlCharacters(session2.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 5h .*84%.*7d .*91%/, `expected re-enabled Antigravity 5h+7d quotas, got: ${bottom}`);

  // Invalid argument reports usage warning without changing state.
  await toggleCmd2.handler("invalid", session2.ctx);
  assert.equal(session2.notifications.at(-1)?.level, "warning");
  assert.match(session2.notifications.at(-1)?.message ?? "", /Usage: \/toggle-quota/);

  await harness2.emit("session_shutdown", {}, session2.ctx);
});

test("vscode-powerline renders quotas synchronously on model switch (prewarm + multi-group), hydrates disk cache on restart, and refreshes right after turns", async (t) => {
  const dir = makeTempDir(t);
  setStubAgentDir(dir);
  writeFileSync(
    join(dir, "auth.json"),
    JSON.stringify({
      "github-copilot": { type: "oauth", refresh: "ghu_mock_token" },
      "openai-codex": { type: "oauth", access: "codex_mock_access", accountId: "acct_123", expires: Date.now() + 3_600_000 },
      "antigravity-acp": { type: "oauth", access: "agy_mock_access" },
    }),
    "utf8",
  );

  const originalFetch = globalThis.fetch;
  let copilotRemaining = 982;
  let copilotFetches = 0;
  let codexFetches = 0;
  let delayNextCopilotMs = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/copilot_internal/user")) {
      copilotFetches++;
      if (delayNextCopilotMs > 0) {
        const ms = delayNextCopilotMs;
        delayNextCopilotMs = 0;
        await new Promise((resolve) => setTimeout(resolve, ms));
      }
      const remaining = copilotRemaining;
      return {
        ok: true,
        async json() {
          return {
            quota_reset_date_utc: new Date(Date.now() + 10 * 86_400_000).toISOString(),
            quota_snapshots: {
              premium_interactions: {
                unlimited: false,
                percent_remaining: Math.round((remaining / 1900) * 1000) / 10,
                remaining,
                entitlement: 1900,
              },
            },
          };
        },
      };
    }
    if (String(url).includes("/backend-api/wham/usage")) {
      codexFetches++;
      return {
        ok: true,
        async json() {
          return {
            rate_limit: {
              primary_window: { used_percent: 5, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 7200 },
              secondary_window: { used_percent: 25, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 86400 },
            },
          };
        },
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const harness = createMockPi();
  let antigravityRequests = 0;
  harness.pi.events.on("antigravity-acp:quota:request", ({ reply }) => {
    antigravityRequests++;
    reply({
      ok: true,
      quota: {
        at: Date.now(),
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { window: "5h", remainingFraction: 0.32 },
              { window: "weekly", remainingFraction: 0.75 },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              { window: "5h", remainingFraction: 0.88 },
              { window: "weekly", remainingFraction: 0.94 },
            ],
          },
        ],
      },
    });
  });

  vscodePowerline(harness.pi);
  const session = createMockContext({
    model: { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 450000, maxTokens: 65536 },
  });

  await harness.emit("session_start", {}, session.ctx);
  await harness.emit("resources_discover", {}, session.ctx);
  await new Promise((resolve) => setTimeout(resolve, 15));

  // Startup fetched Antigravity AND prewarmed Codex + Copilot in parallel.
  assert.equal(antigravityRequests, 1);
  assert.equal(codexFetches, 1);
  assert.equal(copilotFetches, 1);

  // Switching Gemini -> Claude inside Antigravity renders synchronously (0ms) with ZERO extra requests.
  session.ctx.model = { provider: "antigravity-acp", id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 450000, maxTokens: 65536 };
  await harness.emit("model_select", {}, session.ctx);
  let bottom = stripVTControlCharacters(session.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 5h .*88%.*7d .*94%/, `expected instant Antigravity 3p group without waiting, got: ${bottom}`);
  assert.equal(antigravityRequests, 1);

  // Switching to OpenAI Codex renders synchronously (0ms) from prewarm cache with ZERO extra fetches.
  session.ctx.model = { provider: "openai-codex", id: "gpt-5.4", name: "GPT-5.4", contextWindow: 272000, maxTokens: 32000 };
  await harness.emit("model_select", {}, session.ctx);
  bottom = stripVTControlCharacters(session.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 5h .*95%.*7d .*75%/, `expected instant Codex quota from prewarm, got: ${bottom}`);
  assert.equal(codexFetches, 1);

  // Switching to GitHub Copilot renders synchronously (0ms) from prewarm cache with ZERO extra fetches.
  session.ctx.model = { provider: "github-copilot", id: "claude-sonnet-4", name: "Claude Sonnet 4", contextWindow: 200000, maxTokens: 32000 };
  await harness.emit("model_select", {}, session.ctx);
  bottom = stripVTControlCharacters(session.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 30d ▰▰▰▱▱ 52% \(982\/1900\)/, `expected instant Copilot quota from prewarm, got: ${bottom}`);
  assert.equal(copilotFetches, 1);

  // Completing a turn immediately forces a live HTTP refresh so credit count updates in near real time.
  copilotRemaining = 981;
  await harness.emit("agent_start", {}, session.ctx);
  await harness.emit("turn_start", {}, session.ctx);
  await harness.emit("turn_end", {}, session.ctx);
  await harness.emit("agent_settled", { aborted: false }, session.ctx);
  await new Promise((resolve) => setTimeout(resolve, 15));

  assert.equal(copilotFetches, 2, "agent_settled should immediately refresh Copilot quota");
  bottom = stripVTControlCharacters(session.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 30d ▰▰▰▱▱ 52% \(981\/1900\)/, `expected updated post-turn credit count, got: ${bottom}`);

  await harness.emit("session_shutdown", {}, session.ctx);

  // Simulated restart hydrates disk cache synchronously BEFORE the slow live fetch resolves, then updates live.
  copilotRemaining = 980;
  delayNextCopilotMs = 40;
  const harness2 = createMockPi();
  vscodePowerline(harness2.pi);
  const session2 = createMockContext({
    model: { provider: "github-copilot", id: "gpt-5.4", name: "GPT-5.4", contextWindow: 200000, maxTokens: 32000 },
  });
  await harness2.emit("session_start", {}, session2.ctx);
  await harness2.emit("resources_discover", {}, session2.ctx);

  // Immediately after resources_discover (before 40ms fetch finishes), disk cache already paints 981/1900!
  bottom = stripVTControlCharacters(session2.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 30d ▰▰▰▱▱ 52% \(981\/1900\)/, `expected instant disk-cached quota on restart, got: ${bottom}`);

  // Once live revalidation completes, footer updates to 980/1900.
  await new Promise((resolve) => setTimeout(resolve, 60));
  bottom = stripVTControlCharacters(session2.footerComponent.render(160)[1]);
  assert.match(bottom, /\uf252 30d ▰▰▰▱▱ 52% \(980\/1900\)/, `expected live revalidated quota after restart, got: ${bottom}`);

  await harness2.emit("session_shutdown", {}, session2.ctx);
});




