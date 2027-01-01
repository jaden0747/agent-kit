import assert from "node:assert/strict";
import test from "node:test";
import { installPiModuleStubs } from "./pi-extension-harness.mjs";

installPiModuleStubs();
const { createLocalProvider } = await import("../resources/extensions/lib/local-models.ts");

const baseUrl = "https://server.example/v1";
const signal = new AbortController().signal;
const credential = { type: "api_key", key: "test-key", env: { LOCAL_BASE_URL: baseUrl } };

function catalogRefresh(provider) {
  let stored;
  return (options) => provider.refreshModels({
    credential, signal, stored, allowNetwork: true,
    async publish({ persist, update }) {
      if (persist !== undefined) stored = persist ?? undefined;
      update?.();
      return true;
    },
    ...options,
  });
}

test("Local native API-key login prompts for URL and preserves it for catalog refresh", async () => {
  const auth = createLocalProvider().auth.apiKey;
  const prompts = [];
  const stored = await auth.login({
    signal,
    async prompt({ type }) {
      prompts.push(type);
      return type === "text" ? `${baseUrl}/` : " test-key ";
    },
  });
  assert.deepEqual(prompts, ["text", "secret"]);
  assert.deepEqual(stored, credential);
  const resolved = await auth.resolve({ credential: stored, signal });
  assert.deepEqual(resolved.auth, { apiKey: "test-key", baseUrl });
  assert.deepEqual(resolved.env, credential.env);
});

test("Local discovery keeps server limits, updates models, and retains the endpoint cache on errors", async () => {
  let response;
  const provider = createLocalProvider({}, async (url, init) => {
    assert.equal(url, `${baseUrl}/models`);
    assert.equal(init.headers.Authorization, "Bearer test-key");
    assert.equal(init.redirect, "error");
    return response;
  });
  const refresh = catalogRefresh(provider);
  response = Response.json({ data: [{ id: "first", context_length: 131072, limit: { output: 131064 }, reasoning: true }] });
  await refresh();
  assert.deepEqual(provider.getModels().map(({ id, contextWindow, maxTokens }) =>
    [id, contextWindow, maxTokens]), [["first", 131072, 131064]]);
  assert.equal(provider.getModels()[0].reasoning, true);
  response = Response.json({ data: [{ id: "second", limit: { context: 32768, output: 24000 } }] });
  await refresh();
  response = new Response(null, { status: 503 });
  await assert.rejects(refresh(), /HTTP 503/);
  await refresh({ allowNetwork: false });
  assert.deepEqual(provider.getModels().map(({ id, contextWindow, maxTokens }) =>
    [id, contextWindow, maxTokens]), [["second", 32768, 24000]]);
  assert.equal(provider.getModels()[0].reasoning, false);
  await refresh({
    allowNetwork: false,
    credential: { ...credential, env: { LOCAL_BASE_URL: "https://other.example/v1" } },
  });
  assert.deepEqual(provider.getModels(), []);
});

test("Local token caps are opt-in and apply to discovered and cached catalogs", async () => {
  const provider = createLocalProvider({ contextWindow: 65536, maxTokens: 8192 }, async () =>
    Response.json({ data: [{ id: "first", max_model_len: 131072, max_output_tokens: 131064 }] }),
  );
  const refresh = catalogRefresh(provider);
  await refresh();
  for (const allowNetwork of [false, true]) {
    await refresh({ allowNetwork });
    const [model] = provider.getModels();
    assert.equal(model.contextWindow, 65536);
    assert.equal(model.maxTokens, 8192);
  }
});
