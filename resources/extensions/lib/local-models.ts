import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { openAICompletionsApi, type ApiKeyAuth, type Model, type Provider } from "@earendil-works/pi-ai/compat";

export const LOCAL_PROVIDER_ID = "local";
const BASE_URL_FIELD = "LOCAL_BASE_URL";
type LocalModel = Model<"openai-completions">;
type Limits = { contextWindow?: number; maxTokens?: number };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function positiveInteger(...values: unknown[]): number | undefined {
  return values.find((value): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

export function readLocalLimits(path: string): Limits {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const config = record(JSON.parse(raw));
  if (!config) throw new Error(`${path}: expected a JSON object.`);
  const contextWindow = positiveInteger(config.contextWindow);
  const maxTokens = positiveInteger(config.maxTokens);
  if (config.contextWindow !== undefined && (!contextWindow || contextWindow < 2)) {
    throw new Error(`${path}: contextWindow must be an integer of at least 2.`);
  }
  if (config.maxTokens !== undefined && !maxTokens) {
    throw new Error(`${path}: maxTokens must be a positive integer.`);
  }
  return { contextWindow, maxTokens };
}

function applyLimits(model: LocalModel, limits: Limits): LocalModel {
  const contextWindow = Math.min(model.contextWindow, limits.contextWindow ?? Infinity);
  return {
    ...model,
    contextWindow,
    maxTokens: Math.min(model.maxTokens, limits.maxTokens ?? Infinity, contextWindow),
  };
}

function parseCatalog(payload: unknown, baseUrl: string): LocalModel[] {
  const data = record(payload)?.data;
  if (!Array.isArray(data)) throw new Error("Local /models did not return a model list.");
  const discovered = new Map<string, LocalModel>();
  for (const item of data) {
    const row = record(item);
    if (!row || typeof row.id !== "string" || !row.id.trim() || discovered.has(row.id)) continue;
    const limit = record(row.limit);
    const meta = record(row.meta);
    const architecture = record(row.architecture);
    const outputs = architecture?.output_modalities;
    if (Array.isArray(outputs) && outputs.length && !outputs.includes("text")) continue;
    const contextWindow = Math.max(2, positiveInteger(
      row.context_length, limit?.context, meta?.n_ctx, row.max_context_length, row.max_model_len,
    ) ?? 8192);
    const outputLimit = positiveInteger(
      limit?.output, record(meta?.llamaswap)?.max_output_tokens, row.max_output_tokens,
    ) ?? contextWindow - 1;
    discovered.set(row.id, {
      id: row.id,
      name: typeof row.name === "string" && row.name.trim() ? row.name : row.id,
      provider: LOCAL_PROVIDER_ID,
      api: "openai-completions",
      baseUrl,
      reasoning: row.reasoning === true,
      input: Array.isArray(architecture?.input_modalities) && architecture.input_modalities.includes("image")
        ? ["text", "image"] : ["text"],
      contextWindow,
      maxTokens: Math.min(outputLimit, contextWindow),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    });
  }
  if (data.length && !discovered.size) throw new Error("Local /models did not return any usable chat models.");
  return [...discovered.values()];
}

const apiKeyAuth: ApiKeyAuth = {
  name: "Local API key",
  async login({ prompt, signal }) {
    signal.throwIfAborted();
    const rawUrl = await prompt({
      type: "text",
      message: "Enter the OpenAI-compatible base URL (include /v1 if required)",
    });
    signal.throwIfAborted();
    const url = URL.parse(rawUrl.trim());
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Enter an HTTP or HTTPS base URL without credentials, a query, or a fragment.");
    }
    const key = (await prompt({ type: "secret", message: "Enter the Local API key" })).trim();
    signal.throwIfAborted();
    if (!key) throw new Error("The API key cannot be empty.");
    return { type: "api_key", key, env: { [BASE_URL_FIELD]: url.href.replace(/\/+$/, "") } };
  },
  async resolve({ credential, signal }) {
    signal.throwIfAborted();
    const baseUrl = credential?.env?.[BASE_URL_FIELD];
    if (!credential?.key || !baseUrl) return undefined;
    return {
      auth: { apiKey: credential.key, baseUrl },
      // Pi passes resolved env to the network phase of refreshModels.
      env: { [BASE_URL_FIELD]: baseUrl },
      source: "stored credential",
    };
  },
};

export function createLocalProvider(limits: Limits = {}, fetchCatalog: typeof fetch = fetch): Provider<"openai-completions"> {
  const streams = openAICompletionsApi();
  let models: LocalModel[] = [];
  return {
    id: LOCAL_PROVIDER_ID,
    name: "Local",
    auth: { apiKey: apiKeyAuth },
    getModels: () => models,
    async refreshModels({ credential, stored, allowNetwork, signal, publish }) {
      const apiKey = credential?.type === "api_key" ? credential.key : undefined;
      const baseUrl = credential?.type === "api_key" ? credential.env?.[BASE_URL_FIELD] : undefined;
      if (!allowNetwork) {
        const cached = apiKey && baseUrl ? (stored?.models ?? []).filter((model): model is LocalModel =>
          model.provider === LOCAL_PROVIDER_ID && model.api === "openai-completions" && model.baseUrl === baseUrl,
        ) : [];
        await publish({ update: () => { models = cached.map((model) => applyLimits(model, limits)); } });
        return;
      }
      if (!apiKey || !baseUrl) return;
      const response = await fetchCatalog(`${baseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      });
      if (!response.ok) throw new Error(`Local /models returned HTTP ${response.status}.`);
      const discovered = parseCatalog(await response.json(), baseUrl);
      await publish({
        ...(isDeepStrictEqual(stored?.models, discovered)
          ? {}
          : { persist: { models: discovered, checkedAt: Date.now() } }),
        update: () => { models = discovered.map((model) => applyLimits(model, limits)); },
      });
    },
    stream: (model, context, options) => streams.stream(model, context, options),
    streamSimple: (model, context, options) => streams.streamSimple(model, context, options),
  };
}
