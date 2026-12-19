import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { default: vscodePowerline } = await import("../resources/extensions/vscode-powerline.ts");
const { buildDevmateNativeProvider, default: devmateSetup } = await import("../resources/extensions/devmate-setup.ts");
const { extractGatewayCost, lookupBuiltinCatalogModel, parseDevmateModelsResponse } = await import(
  "../resources/extensions/lib/devmate-models.ts"
);
const { default: pstashExtension } = await import("../resources/extensions/pstash.ts");
const { default: contextBloatExtension } = await import("../resources/extensions/context-bloat.ts");
const { installGlow } = await import("../resources/extensions/lib/prompt-glow.ts");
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

  await harness.emit("resources_discover", {}, session.ctx);
  await harness.emit("resources_discover", {}, session.ctx);
  assert.equal(session.branchListenerCount, 1);

  await harness.emit("session_shutdown", {}, session.ctx);
  assert.equal(harness.busListenerCount("task:subagent:lifecycle"), 0);
  assert.equal(harness.busListenerCount("subagent:async-started"), 0);
  assert.equal(harness.busListenerCount("subagent:async-complete"), 0);
  assert.equal(session.branchListenerCount, 0);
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

  // Immediately available in /login -> Sign in with an API key -> DevMate without running /devmate-setup
  const provider = harness.registeredProviders.get("devmate");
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

  // Fresh /login asks for API key + base URL and stores both in credential
  const prompts = [];
  const answers = ["sk-live-key", "https://devmate.example.test/api/v3/"];
  const credential = await provider.auth.apiKey.login({
    signal,
    prompt: async (prompt) => {
      prompts.push(prompt);
      return answers.shift();
    },
    notify: () => {},
  });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].type, "secret");
  assert.equal(prompts[1].type, "text");
  assert.deepEqual(credential, {
    type: "api_key",
    key: "sk-live-key",
    env: { DEVMATE_BASE_URL: "https://devmate.example.test/api/v3" },
  });

  // Stored credential resolves both apiKey and baseUrl
  const resolvedStored = await provider.auth.apiKey.resolve({ ctx: emptyEnvCtx, credential, signal });
  assert.deepEqual(resolvedStored, {
    auth: { apiKey: "sk-live-key", baseUrl: "https://devmate.example.test/api/v3" },
    env: { DEVMATE_BASE_URL: "https://devmate.example.test/api/v3" },
    source: "stored credential",
  });
  assert.deepEqual(await provider.auth.apiKey.check({ ctx: emptyEnvCtx, credential, signal }), {
    type: "api_key",
    source: "stored credential",
  });

  // Re-login with stored baseUrl allows pressing Enter to keep existing URL
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ devmate: credential }) + "\n");
  const keepUrlAnswers = ["sk-rotated-key", ""];
  const rotated = await provider.auth.apiKey.login({
    signal,
    prompt: async () => keepUrlAnswers.shift(),
    notify: () => {},
  });
  assert.deepEqual(rotated, {
    type: "api_key",
    key: "sk-rotated-key",
    env: { DEVMATE_BASE_URL: "https://devmate.example.test/api/v3" },
  });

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
    auth: { apiKey: "sk-from-env", baseUrl: "https://env.devmate.test/v3" },
    env: { DEVMATE_BASE_URL: "https://env.devmate.test/v3" },
    source: "DEVMATE_API_KEY",
  });

  // Rejects empty key and invalid base URL during login
  delete process.env.DEVMATE_BASE_URL;
  await assert.rejects(
    () => provider.auth.apiKey.login({ signal, prompt: async () => "   ", notify: () => {} }),
    /API key cannot be empty/,
  );
  const badUrlAnswers = ["sk-ok", "ftp://invalid.example.test"];
  await assert.rejects(
    () => provider.auth.apiKey.login({ signal, prompt: async () => badUrlAnswers.shift(), notify: () => {} }),
    /must use http or https/,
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
      { id: "gpt-5.4" },
      { id: "claude-opus-5-5" },
      { id: "text-embedding-3-small" },
    ],
  };

  const mockFetch = async (url, init) => {
    requests.push({ url: String(url), auth: init?.headers?.Authorization });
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

  // Phase 2: fetches live /models with Bearer token, replaces cached list, persists with pricing, keeps BYOM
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
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://devmate.example.test/api/v3/models");
  assert.equal(requests[0].auth, "Bearer sk-devmate-secret");
  assert.deepEqual(
    provider.getModels().map((model) => model.id),
    ["gpt-5.4", "claude-opus-5-5", "byom:org:team-model"],
  );
  assert.equal(provider.getModels().find((model) => model.id === "gpt-5.4")?.cost.input, 2.5);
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
    ["gpt-5.4", "claude-opus-5-5", "byom:org:team-model"],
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
    ["gpt-5.4", "claude-opus-5-5", "byom:org:team-model"],
  );
});

test("devmate-setup writes models.json atomically, keeps native provider registered, strips legacy placeholder, and rejects null providers", async (t) => {
  const dir = makeTempDir(t);
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevBaseUrl = process.env.DEVMATE_BASE_URL;
  const prevApiKey = process.env.DEVMATE_API_KEY;
  const prevByomId = process.env.DEVMATE_BYOM_MODEL_ID;
  const prevByomName = process.env.DEVMATE_BYOM_MODEL_NAME;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.DEVMATE_BASE_URL = "https://devmate.example.test/api/v3/";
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
  const command = harness.commands.get("devmate-setup");
  assert.ok(command);

  // Seed UTF-8 BOM models.json and existing auth.json key for another provider plus legacy placeholder
  writeFileSync(join(dir, "models.json"), "\uFEFF{\"providers\":{\"existing\":{\"baseUrl\":\"https://example.test\"}}}\n");
  writeFileSync(
    join(dir, "auth.json"),
    "{\"other\":{\"type\":\"api_key\",\"key\":\"keep-me\"},\"devmate\":{\"type\":\"api_key\",\"key\":\"REPLACE_ME\"}}\n",
  );

  const session = createMockContext();
  await command.handler("", session.ctx);

  const models = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
  assert.ok(models.providers.existing);
  assert.ok(models.providers.devmate);
  assert.equal(models.providers.devmate.name, "DevMate");
  assert.equal(models.providers.devmate.baseUrl, "https://devmate.example.test/api/v3");
  assert.equal(models.providers.devmate.apiKey, "$DEVMATE_API_KEY");
  assert.equal(
    models.providers.devmate.models.some((model) => model.id.startsWith("byom:")),
    false,
    "default model list must not hardcode a personal/org BYOM model ID",
  );

  // Keeps native provider registered so /login devmate retains its guided API-key flow
  const liveProvider = harness.registeredProviders.get("devmate");
  assert.equal(liveProvider?.id, "devmate");
  assert.equal(liveProvider?.name, "DevMate");
  assert.equal(typeof liveProvider?.auth?.apiKey?.login, "function");

  // Legacy REPLACE_ME placeholder is removed without touching other providers
  const auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
  assert.equal(auth.other.key, "keep-me");
  assert.equal(Object.hasOwn(auth, "devmate"), false);
  if (process.platform !== "win32") {
    assert.equal(statSync(join(dir, "auth.json")).mode & 0o777, 0o600);
  }
  assert.match(session.notifications.at(-1)?.message ?? "", /\/login devmate/);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.includes(".tmp-")),
    [],
    "no leftover temp files",
  );

  // Preserves an existing real DevMate credential in auth.json and supports BYOM models without repeating --base-url
  delete process.env.DEVMATE_BASE_URL;
  writeFileSync(
    join(dir, "auth.json"),
    JSON.stringify({
      other: { type: "api_key", key: "keep-me" },
      devmate: { type: "api_key", key: "real-key", env: { DEVMATE_BASE_URL: "https://custom.devmate.test/v3" } },
    }) + "\n",
  );
  await command.handler('--byom-id byom:org:abc --byom-name "Team Flash"', session.ctx);
  const updatedModels = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
  assert.equal(updatedModels.providers.devmate.baseUrl, "https://custom.devmate.test/v3");
  const byom = updatedModels.providers.devmate.models.find((model) => model.id === "byom:org:abc");
  assert.equal(byom?.name, "Team Flash");
  assert.ok(harness.registeredProviders.get("devmate")?.getModels().some((model) => model.id === "byom:org:abc"));
  const preservedAuth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
  assert.equal(preservedAuth.devmate.key, "real-key");
  assert.match(session.notifications.at(-1)?.message ?? "", /already configured/i);

  // Fresh setup without auth.json does not create auth.json
  const cleanDir = makeTempDir(t);
  process.env.PI_CODING_AGENT_DIR = cleanDir;
  await command.handler("--base-url https://fresh.devmate.test/v3", session.ctx);
  assert.deepEqual(readdirSync(cleanDir), ["models.json"]);

  // Missing or invalid base URL notifies cleanly without writing
  const freshDir = makeTempDir(t);
  process.env.PI_CODING_AGENT_DIR = freshDir;
  const badSession = createMockContext();
  await command.handler("", badSession.ctx);
  await command.handler("--base-url ftp://invalid.example.test", badSession.ctx);
  assert.deepEqual(readdirSync(freshDir), []);
  assert.equal(badSession.notifications.length, 2);
  assert.match(badSession.notifications[0].message, /Missing DevMate base URL/);
  assert.match(badSession.notifications[1].message, /must use http or https/);

  // Rejects providers: null cleanly
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.DEVMATE_BASE_URL = "https://devmate.example.test/api/v3";
  writeFileSync(join(dir, "models.json"), "{\"providers\":null}\n");
  await assert.rejects(() => command.handler("", session.ctx), /Expected a JSON object for providers/);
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
