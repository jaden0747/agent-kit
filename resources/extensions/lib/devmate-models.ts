import type { Model } from "@earendil-works/pi-ai/compat";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { isPlainObject } from "./atomic-json.ts";

export const DEVMATE_PROVIDER_ID = "devmate";
export const DEVMATE_PROVIDER_NAME = "DevMate";

const MODELS_FETCH_TIMEOUT_MS = 10_000;

export const DEVMATE_BASE_URL = "https://devmate.bosch.com/api/anthropic";

function bareModelId(id: string): string {
  return id.replace(/^anthropic\./i, "").replace(/\[1m\]$/i, "");
}
const FALLBACK_CONTEXT_WINDOW = 128_000;
const FALLBACK_MAX_TOKENS = 16_384;

const PREFERRED_CATALOG_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "xai",
  "mistral",
  "groq",
  "cohere",
  "cerebras",
  "fireworks",
  "openrouter",
] as const;

const NON_CHAT_MODES = new Set([
  "embedding",
  "embeddings",
  "audio",
  "audio_transcription",
  "audio_speech",
  "transcription",
  "tts",
  "speech",
  "moderation",
  "rerank",
  "image",
  "image_generation",
  "video",
]);

const NON_CHAT_ID_PATTERN =
  /(?:^|\/)(?:(?:text-)?embedding|bge-|rerank|omni-moderation|text-moderation|whisper(?:[-_]|$)|tts[-_]|dall-e|gpt-image|imagen[-_]|veo[-_]|sora(?:[-_]|$))/i;

export type DevmateCost = Model<"anthropic-messages">["cost"];

export interface DevmateModelConfig {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost: DevmateCost;
}

export interface CatalogModelTemplate {
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost: DevmateCost;
}

export interface FetchDevmateModelsOptions {
  apiKey: string;
  signal?: AbortSignal;
  byomModel?: Model<"anthropic-messages">;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export const DEFAULT_DEVMATE_MODELS: readonly DevmateModelConfig[] = [
  { id: "gpt-6-luna", name: "GPT-6 Luna", reasoning: true, input: ["text", "image"], contextWindow: 1050000, maxTokens: 64000, cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", reasoning: true, input: ["text", "image"], contextWindow: 1050000, maxTokens: 64000, cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 } },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, input: ["text", "image"], contextWindow: 1050000, maxTokens: 64000, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 128000, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 128000, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 128000, cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 65536, cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 } },
];

const DEFAULT_MODEL_BY_ID = new Map<string, DevmateModelConfig>(
  DEFAULT_DEVMATE_MODELS.map((model) => [model.id.toLowerCase(), model]),
);

let cachedBuiltinIndex: Map<string, CatalogModelTemplate> | undefined;

function cloneCost(cost: DevmateCost): DevmateCost {
  return {
    input: cost.input,
    output: cost.output,
    cacheRead: cost.cacheRead,
    cacheWrite: cost.cacheWrite,
    ...(cost.imageOutput !== undefined ? { imageOutput: cost.imageOutput } : {}),
    ...(cost.tiers?.length ? { tiers: cost.tiers.map((tier) => ({ ...tier })) } : {}),
  };
}

function isZeroCost(cost: DevmateCost): boolean {
  return cost.input === 0 && cost.output === 0 && cost.cacheRead === 0 && cost.cacheWrite === 0;
}

function parseNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

function parsePositiveInt(value: unknown): number | undefined {
  const num = parseNonNegativeNumber(value);
  if (num === undefined || num <= 0) return undefined;
  return Math.floor(num);
}

function perTokenToPerMillion(ratePerToken: number): number {
  return Math.round(ratePerToken * 1_000_000 * 1_000_000) / 1_000_000;
}

function extractModalities(value: unknown): ("text" | "image")[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: ("text" | "image")[] = [];
  for (const item of value) {
    if (item === "text" || item === "image") {
      if (!result.includes(item)) result.push(item);
    }
  }
  return result.length > 0 ? result : undefined;
}

function toCatalogTemplate(model: Model<any>): CatalogModelTemplate {
  return {
    name: model.name,
    reasoning: Boolean(model.reasoning),
    input: extractModalities(model.input) ?? ["text"],
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    cost: cloneCost(model.cost),
  };
}

export function getBuiltinCatalogIndex(): Map<string, CatalogModelTemplate> {
  if (cachedBuiltinIndex) return cachedBuiltinIndex;
  const index = new Map<string, CatalogModelTemplate>();

  let providers: string[] = [];
  try {
    providers = [...getBuiltinProviders()];
  } catch {
    cachedBuiltinIndex = index;
    return index;
  }

  const orderedProviders: string[] = [];
  const seen = new Set<string>();
  for (const preferred of PREFERRED_CATALOG_PROVIDERS) {
    if (providers.includes(preferred)) {
      orderedProviders.push(preferred);
      seen.add(preferred);
    }
  }
  for (const provider of providers) {
    if (!seen.has(provider)) orderedProviders.push(provider);
  }

  for (const provider of orderedProviders) {
    let models: Model<any>[] = [];
    try {
      models = getBuiltinModels(provider as never);
    } catch {
      continue;
    }
    for (const model of models) {
      if (!model?.id) continue;
      const lowerId = model.id.toLowerCase();
      if (lowerId.startsWith("~")) continue;
      const template = toCatalogTemplate(model);
      if (!index.has(lowerId)) index.set(lowerId, template);

      const slashIndex = lowerId.lastIndexOf("/");
      if (slashIndex >= 0 && slashIndex < lowerId.length - 1) {
        const bareId = lowerId.slice(slashIndex + 1);
        if (!index.has(bareId)) index.set(bareId, template);
      }
    }
  }

  cachedBuiltinIndex = index;
  return index;
}

function buildLookupCandidates(rawId: string): string[] {
  const candidates: string[] = [];
  const add = (value: string) => {
    const normalized = value.trim().toLowerCase();
    if (normalized && !candidates.includes(normalized)) candidates.push(normalized);
  };

  add(rawId);

  const slashIndex = rawId.lastIndexOf("/");
  if (slashIndex >= 0 && slashIndex < rawId.length - 1) {
    add(rawId.slice(slashIndex + 1));
  }

  // Strip AWS Bedrock / Vertex region+vendor prefixes and version suffixes (e.g. us.anthropic.claude-...-v1:0)
  const bedrockStripped = rawId
    .replace(/^(?:(?:us|eu|ap|global)\.)?(?:anthropic|openai|google|meta|deepseek|mistral)\./i, "")
    .replace(/-v\d+:\d+$/i, "");
  add(bedrockStripped);

  // Add version dot <-> hyphen and undated variants for each base candidate
  const baseCandidates = [...candidates];
  for (const candidate of baseCandidates) {
    const dotToHyphen = candidate.replace(/(\d)\.(\d)/g, "$1-$2");
    const hyphenToDot = candidate.replace(/(\d)-(\d)/g, "$1.$2");
    add(dotToHyphen);
    add(hyphenToDot);

    for (const variant of [candidate, dotToHyphen, hyphenToDot]) {
      const undated = variant.replace(/(?:@|-)(?:20\d{6}|latest)$/i, "");
      if (undated !== variant) add(undated);
    }
  }

  return candidates;
}

export function lookupBuiltinCatalogModel(
  modelId: string,
  index: ReadonlyMap<string, CatalogModelTemplate> = getBuiltinCatalogIndex(),
): CatalogModelTemplate | undefined {
  for (const candidate of buildLookupCandidates(modelId)) {
    const match = index.get(candidate);
    if (match) return match;
  }
  return undefined;
}

export function buildDevmateModelConfigs(options?: {
  byomId?: string;
  byomName?: string;
}): DevmateModelConfig[] {
  const models: DevmateModelConfig[] = DEFAULT_DEVMATE_MODELS.map((model) => {
    const catalog = lookupBuiltinCatalogModel(model.id);
    return {
      ...model,
      input: [...(catalog?.input ?? model.input)],
      cost: cloneCost(catalog?.cost ?? model.cost),
    };
  });
  if (options?.byomId) {
    models.push({
      id: options.byomId,
      name: options.byomName || "Custom BYOM",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 65536,
      cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
    });
  }
  return models;
}

export function buildByomModel(
  byomId: string,
  byomName: string | undefined,
  baseUrl: string,
): Model<"anthropic-messages"> {
  return {
    id: byomId,
    name: byomName || "Custom BYOM",
    api: "anthropic-messages",
    provider: DEVMATE_PROVIDER_ID,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1048576,
    maxTokens: 65536,
    cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
  };
}

function readCostFromPerTokenSource(source: Record<string, unknown>): DevmateCost | undefined {
  const inputPerToken = parseNonNegativeNumber(source.input_cost_per_token);
  const outputPerToken = parseNonNegativeNumber(source.output_cost_per_token);
  if (inputPerToken === undefined || outputPerToken === undefined) return undefined;
  const cacheReadPerToken = parseNonNegativeNumber(source.cache_read_input_token_cost) ?? 0;
  const cacheWritePerToken = parseNonNegativeNumber(source.cache_creation_input_token_cost) ?? 0;
  return {
    input: perTokenToPerMillion(inputPerToken),
    output: perTokenToPerMillion(outputPerToken),
    cacheRead: perTokenToPerMillion(cacheReadPerToken),
    cacheWrite: perTokenToPerMillion(cacheWritePerToken),
  };
}

function readCostFromPerMillionSource(source: Record<string, unknown>): DevmateCost | undefined {
  const input = parseNonNegativeNumber(source.input_cost_per_million_tokens);
  const output = parseNonNegativeNumber(source.output_cost_per_million_tokens);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = parseNonNegativeNumber(source.cache_read_input_cost_per_million_tokens) ?? 0;
  const cacheWrite = parseNonNegativeNumber(source.cache_write_input_cost_per_million_tokens) ?? 0;
  return { input, output, cacheRead, cacheWrite };
}

export function extractGatewayCost(entry: Record<string, unknown>): DevmateCost | undefined {
  // 1. Direct Pi/custom per-1M `cost` object
  if (isPlainObject(entry.cost)) {
    const input = parseNonNegativeNumber(entry.cost.input);
    const output = parseNonNegativeNumber(entry.cost.output);
    if (input !== undefined && output !== undefined) {
      const cacheRead = parseNonNegativeNumber(entry.cost.cacheRead ?? entry.cost.cache_read) ?? 0;
      const cacheWrite = parseNonNegativeNumber(entry.cost.cacheWrite ?? entry.cost.cache_write) ?? 0;
      return { input, output, cacheRead, cacheWrite };
    }
  }

  // 2. LiteLLM / flat per-million or per-token fields on entry or nested `model_info`
  const infoSources = isPlainObject(entry.model_info) ? [entry, entry.model_info] : [entry];
  for (const source of infoSources) {
    const perMillion = readCostFromPerMillionSource(source);
    if (perMillion) return perMillion;
    const perToken = readCostFromPerTokenSource(source);
    if (perToken) return perToken;
  }

  // 3. OpenRouter-style `pricing` object (per-token strings/numbers under prompt/completion)
  if (isPlainObject(entry.pricing)) {
    const prompt = parseNonNegativeNumber(entry.pricing.prompt);
    const completion = parseNonNegativeNumber(entry.pricing.completion);
    if (prompt !== undefined && completion !== undefined) {
      const cacheRead = parseNonNegativeNumber(entry.pricing.input_cache_read ?? entry.pricing.cache_read) ?? 0;
      const cacheWrite = parseNonNegativeNumber(entry.pricing.input_cache_write ?? entry.pricing.cache_write) ?? 0;
      return {
        input: perTokenToPerMillion(prompt),
        output: perTokenToPerMillion(completion),
        cacheRead: perTokenToPerMillion(cacheRead),
        cacheWrite: perTokenToPerMillion(cacheWrite),
      };
    }

    // 4. Custom `pricing` object using input/output keys
    const input = parseNonNegativeNumber(entry.pricing.input);
    const output = parseNonNegativeNumber(entry.pricing.output);
    if (input !== undefined && output !== undefined) {
      const isPerToken = entry.pricing.unit === "per_token";
      const convert = isPerToken ? perTokenToPerMillion : (rate: number) => rate;
      const cacheRead = parseNonNegativeNumber(entry.pricing.cacheRead ?? entry.pricing.cache_read) ?? 0;
      const cacheWrite = parseNonNegativeNumber(entry.pricing.cacheWrite ?? entry.pricing.cache_write) ?? 0;
      return {
        input: convert(input),
        output: convert(output),
        cacheRead: convert(cacheRead),
        cacheWrite: convert(cacheWrite),
      };
    }
  }

  return undefined;
}

function firstPositiveInt(candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    const parsed = parsePositiveInt(candidate);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function extractGatewayLimits(entry: Record<string, unknown>): {
  contextWindow?: number;
  maxTokens?: number;
} {
  const topProvider = isPlainObject(entry.top_provider) ? entry.top_provider : undefined;
  const modelInfo = isPlainObject(entry.model_info) ? entry.model_info : undefined;
  return {
    contextWindow: firstPositiveInt([
      entry.context_window,
      entry.contextWindow,
      entry.context_length,
      entry.max_context_length,
      entry.max_input_tokens,
      entry.input_token_limit,
      topProvider?.context_length,
      modelInfo?.max_input_tokens,
    ]),
    maxTokens: firstPositiveInt([
      entry.max_output_tokens,
      entry.maxOutputTokens,
      entry.max_completion_tokens,
      entry.max_tokens,
      entry.maxTokens,
      entry.output_token_limit,
      topProvider?.max_completion_tokens,
      modelInfo?.max_output_tokens,
    ]),
  };
}

function extractGatewayReasoning(entry: Record<string, unknown>): boolean | undefined {
  const capabilities = isPlainObject(entry.capabilities) ? entry.capabilities : undefined;
  const modelInfo = isPlainObject(entry.model_info) ? entry.model_info : undefined;
  const candidates = [
    entry.reasoning,
    entry.supports_reasoning,
    capabilities?.reasoning,
    capabilities?.thinking,
    modelInfo?.supports_reasoning,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "boolean") return candidate;
  }
  if (Array.isArray(entry.supported_parameters)) {
    if (entry.supported_parameters.includes("reasoning") || entry.supported_parameters.includes("include_reasoning")) {
      return true;
    }
  }
  return undefined;
}

function extractGatewayInput(entry: Record<string, unknown>): ("text" | "image")[] | undefined {
  const architecture = isPlainObject(entry.architecture) ? entry.architecture : undefined;
  const capabilities = isPlainObject(entry.capabilities) ? entry.capabilities : undefined;
  const modelInfo = isPlainObject(entry.model_info) ? entry.model_info : undefined;
  const direct =
    extractModalities(entry.input) ??
    extractModalities(entry.input_modalities) ??
    extractModalities(architecture?.input_modalities);
  if (direct) return direct;

  const visionFlag = entry.supports_vision ?? capabilities?.vision ?? modelInfo?.supports_vision;
  if (typeof visionFlag === "boolean") {
    return visionFlag ? ["text", "image"] : ["text"];
  }
  return undefined;
}

export function isLikelyChatModelEntry(entry: Record<string, unknown>): boolean {
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!id) return false;

  const modelInfo = isPlainObject(entry.model_info) ? entry.model_info : undefined;
  for (const modeField of [entry.mode, entry.type, modelInfo?.mode]) {
    if (typeof modeField === "string" && NON_CHAT_MODES.has(modeField.trim().toLowerCase())) {
      return false;
    }
  }

  const architecture = isPlainObject(entry.architecture) ? entry.architecture : undefined;
  if (Array.isArray(architecture?.output_modalities) && architecture.output_modalities.length > 0) {
    const outputs = architecture.output_modalities.map((value) => String(value).toLowerCase());
    if (!outputs.includes("text")) return false;
  }

  if (NON_CHAT_ID_PATTERN.test(id)) return false;
  return true;
}

function messagesCost(pricing: unknown, fallback?: DevmateCost): DevmateCost | undefined {
  if (!isPlainObject(pricing)) return;
  const input = parseNonNegativeNumber(pricing.input_cost_per_mtok);
  const output = parseNonNegativeNumber(pricing.output_cost_per_mtok);
  if (input === undefined || output === undefined) return;
  const discount = parseNonNegativeNumber(pricing.cache_discount_percent);
  const cacheRead = parseNonNegativeNumber(pricing.cache_read_cost_per_mtok) ??
    (discount !== undefined && discount <= 100 ? input * (100 - discount) / 100 : fallback?.cacheRead ?? 0);
  const cacheWrite = parseNonNegativeNumber(pricing.cache_write_cost_per_mtok) ?? fallback?.cacheWrite ?? 0;
  const cost: DevmateCost = { input, output, cacheRead, cacheWrite };
  const tier = pricing.long_context;
  if (isPlainObject(tier)) {
    const inputTokensAbove = parsePositiveInt(tier.above_prompt_tokens);
    const im = parseNonNegativeNumber(tier.input_multiplier);
    const om = parseNonNegativeNumber(tier.output_multiplier);
    if (inputTokensAbove && im && om) {
      cost.tiers = [{
        inputTokensAbove, input: input * im, output: output * om,
        cacheRead: cacheRead * im, cacheWrite: cacheWrite * im,
      }];
    }
  }
  return cost;
}

export function resolveDevmateModel(
  entry: Record<string, unknown>,
  baseUrl: string,
  catalogIndex: ReadonlyMap<string, CatalogModelTemplate> = getBuiltinCatalogIndex(),
): Model<"anthropic-messages"> {
  const id = String(entry.id).trim();
  const bare = bareModelId(id);
  const catalog = lookupBuiltinCatalogModel(bare, catalogIndex);
  const baseline = DEFAULT_MODEL_BY_ID.get(bare.toLowerCase());

  const rawName =
    typeof entry.name === "string" && entry.name.trim()
      ? entry.name.trim()
      : typeof entry.display_name === "string" && entry.display_name.trim()
        ? entry.display_name.trim()
        : undefined;
  const name = rawName && rawName !== id ? rawName : catalog?.name ?? baseline?.name ?? id;

  const gatewayCost = extractGatewayCost(entry);
  const isExplicitFreeModel = id.toLowerCase().endsWith(":free");
  const fallbackCost = catalog?.cost ?? baseline?.cost;
  const cost = messagesCost(entry.pricing, fallbackCost) ?? (
    gatewayCost && (!isZeroCost(gatewayCost) || isExplicitFreeModel || !fallbackCost)
      ? gatewayCost
      : fallbackCost
        ? cloneCost(fallbackCost)
        : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

  const limits = extractGatewayLimits(entry);
  const contextWindow =
    limits.contextWindow ?? catalog?.contextWindow ?? baseline?.contextWindow ?? FALLBACK_CONTEXT_WINDOW;
  const maxTokens =
    limits.maxTokens ?? catalog?.maxTokens ?? baseline?.maxTokens ?? FALLBACK_MAX_TOKENS;
  const reasoning = extractGatewayReasoning(entry) ?? catalog?.reasoning ?? baseline?.reasoning ?? false;
  const input = extractGatewayInput(entry) ?? (catalog ? [...catalog.input] : baseline ? [...baseline.input] : ["text"]);

  return {
    id,
    name,
    api: "anthropic-messages",
    provider: DEVMATE_PROVIDER_ID,
    baseUrl,
    reasoning,
    input,
    cost,
    contextWindow,
    maxTokens,
  };
}

function appendByomIfMissing(
  models: Model<"anthropic-messages">[],
  byomModel?: Model<"anthropic-messages">,
): Model<"anthropic-messages">[] {
  if (!byomModel) return models;
  if (models.some((model) => bareModelId(model.id) === bareModelId(byomModel.id))) return models;
  return [...models, byomModel];
}

export function parseDevmateModelsResponse(
  payload: unknown,
  options: {
    baseUrl: string;
    byomModel?: Model<"anthropic-messages">;
    catalogIndex?: ReadonlyMap<string, CatalogModelTemplate>;
  },
): Model<"anthropic-messages">[] {
  const resolved = chatEntries(payload).map(entry =>
    resolveDevmateModel(entry, options.baseUrl, options.catalogIndex));
  return resolved.length > 0 ? appendByomIfMissing(resolved, options.byomModel) : [];
}

function chatEntries(payload: unknown): Record<string, unknown>[] {
  const rawEntries = Array.isArray(payload)
    ? payload
    : isPlainObject(payload) && Array.isArray(payload.data)
      ? payload.data
      : isPlainObject(payload) && Array.isArray(payload.models)
        ? payload.models
        : undefined;

  if (!rawEntries) {
    throw Error("Invalid DevMate /models response: expected an array or { data: [...] }.");
  }

  const seen = new Set<string>();
  const entries: Record<string, unknown>[] = [];

  for (const item of rawEntries) {
    if (!isPlainObject(item) || !isLikelyChatModelEntry(item)) continue;
    const id = String(item.id).trim();
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ ...item, id });
  }

  return entries;
}

export function restoreStoredDevmateModels(
  storedModels: readonly unknown[],
  byomModel?: Model<"anthropic-messages">,
): Model<"anthropic-messages">[] {
  const restored: Model<"anthropic-messages">[] = [];
  for (const candidate of storedModels) {
    if (!isPlainObject(candidate)) continue;
    if (candidate.provider !== DEVMATE_PROVIDER_ID) continue;
    if (candidate.type !== undefined && candidate.type !== "chat") continue;
    if (typeof candidate.id !== "string" || !candidate.id.trim()) continue;
    if (candidate.api !== "anthropic-messages" && candidate.api !== "openai-completions") continue;
    restored.push({
      ...candidate, api: "anthropic-messages", baseUrl: DEVMATE_BASE_URL,
    } as unknown as Model<"anthropic-messages">);
  }
  return restored.length > 0 ? appendByomIfMissing(restored, byomModel) : [];
}

export async function fetchDevmateModels(
  options: FetchDevmateModelsOptions,
): Promise<Model<"anthropic-messages">[] | undefined> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? MODELS_FETCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  const baseUrl = DEVMATE_BASE_URL;
  const url = `${baseUrl}/v1/models`;
  const get = (endpoint: string) => fetchFn(endpoint, {
    redirect: "error",
    headers: {
      "x-api-key": options.apiKey,
      "anthropic-version": "2023-06-01",
      Accept: "application/json",
    },
    signal,
  });
  const response = await get(url);

  // Gateways that do not expose `/models` silently keep cached or baseline models.
  if (response.status === 404 || response.status === 501) {
    return undefined;
  }
  if (!response.ok) {
    throw Error(`DevMate /models request failed (${response.status})`);
  }

  const entries = chatEntries(await response.json());
  if (!entries.length) return;
  // Bound concurrent detail requests and keep list/catalog metadata on partial failure.
  const pending = entries.values();
  async function enrich() {
    for (const model of pending) {
      if (signal.aborted) return;
      try {
        const detail = await get(`${url}/${encodeURIComponent(String(model.id))}`);
        if (!detail.ok) continue;
        const entry = await detail.json();
        if (!isPlainObject(entry) || entry.id !== model.id) continue;
        Object.assign(model, entry);
      } catch {
        options.signal?.throwIfAborted();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, enrich));
  options.signal?.throwIfAborted();
  const discovered = entries.map(entry => resolveDevmateModel(entry, baseUrl));
  return appendByomIfMissing(discovered, options.byomModel);
}
