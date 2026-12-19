import {
  anthropicMessagesApi,
  type ApiKeyAuth,
  type ApiKeyCredential,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildByomModel,
  buildDevmateModelConfigs,
  DEVMATE_PROVIDER_ID,
  DEVMATE_PROVIDER_NAME,
  fetchDevmateModels,
  DEVMATE_BASE_URL,
  restoreStoredDevmateModels,
  type DevmateModelConfig,
} from "./lib/devmate-models.ts";

// Native DevMate provider: always available under `/login` -> "Sign in with an API key" -> DevMate.
// Automatically discovers models from `<baseUrl>/v1/models` and resolves pricing from the gateway or Pi's catalog.
const LEGACY_PLACEHOLDER_KEY = "REPLACE_ME";
const DEVMATE_API_KEY_ENV = "DEVMATE_API_KEY";
export type { DevmateModelConfig };

export interface DevmateNativeProviderOptions {
  byomId?: string;
  byomName?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

function normalizeApiKey(rawKey: string | undefined): string | undefined {
  const trimmed = rawKey?.trim();
  if (!trimmed || trimmed === LEGACY_PLACEHOLDER_KEY) return undefined;
  return trimmed;
}

export function createDevmateApiKeyAuth(): ApiKeyAuth {
  const resolve: ApiKeyAuth["resolve"] = async ({ ctx, credential, signal }) => {
    signal.throwIfAborted();
    const storedKey = normalizeApiKey(credential?.key);
    const apiKey = storedKey ?? normalizeApiKey(await ctx.env(DEVMATE_API_KEY_ENV));
    signal.throwIfAborted();
    if (!apiKey) return undefined;

    return {
      auth: { apiKey, baseUrl: DEVMATE_BASE_URL },
      source: storedKey ? "stored credential" : DEVMATE_API_KEY_ENV,
    };
  };

  return {
    name: "DevMate API key",
    login: async (interaction): Promise<ApiKeyCredential> => {
      interaction.signal.throwIfAborted();
      const rawKey = await interaction.prompt({
        type: "secret",
        message: "Enter DevMate API key",
      });
      interaction.signal.throwIfAborted();
      const key = normalizeApiKey(rawKey);
      if (!key) throw Error("DevMate API key cannot be empty.");

      return { type: "api_key", key };
    },
    check: async (input) => {
      const resolved = await resolve(input);
      return resolved ? { type: "api_key", source: resolved.source } : undefined;
    },
    resolve,
  };
}

export function buildDevmateNativeProvider(
  options?: DevmateNativeProviderOptions,
): Provider<"anthropic-messages"> {
  const envSource = options?.env ?? process.env;
  const baselineModels: Model<"anthropic-messages">[] = buildDevmateModelConfigs(options).map((model) => ({
    ...model,
    api: "anthropic-messages",
    provider: DEVMATE_PROVIDER_ID,
    baseUrl: DEVMATE_BASE_URL,
  }));

  // Live catalog discovered from `<baseUrl>/v1/models` replaces the baseline once known.
  let dynamicModels: Model<"anthropic-messages">[] | undefined;
  const streams = anthropicMessagesApi();

  return {
    id: DEVMATE_PROVIDER_ID,
    name: DEVMATE_PROVIDER_NAME,
    baseUrl: DEVMATE_BASE_URL,
    auth: { apiKey: createDevmateApiKeyAuth() },
    getModels: () => dynamicModels ?? baselineModels,
    getAllModels: () => dynamicModels ?? baselineModels,
    refreshModels: async (context) => {
      if (context.stored) {
        const storedByom = options?.byomId
          ? buildByomModel(options.byomId, options.byomName, DEVMATE_BASE_URL)
          : undefined;
        const restored = restoreStoredDevmateModels(context.stored.models, storedByom);
        if (restored.length > 0) {
          const published = await context.publish({
            update: () => {
              dynamicModels = restored;
            },
          });
          if (!published) return;
        }
      }

      if (!context.allowNetwork || context.signal.aborted) return;

      const credential = context.credential?.type === "api_key" ? context.credential : undefined;
      const apiKey = normalizeApiKey(credential?.key) ?? normalizeApiKey(envSource[DEVMATE_API_KEY_ENV]);
      if (!apiKey) return;

      const byomModel = options?.byomId ? buildByomModel(options.byomId, options.byomName, DEVMATE_BASE_URL) : undefined;
      const discovered = await fetchDevmateModels({
        apiKey,
        signal: context.signal,
        byomModel,
        fetchImpl: options?.fetchImpl,
      });
      if (!discovered || context.signal.aborted) return;

      await context.publish({
        persist: { models: discovered, checkedAt: Date.now() },
        update: () => {
          dynamicModels = discovered;
        },
      });
    },
    stream: (model, context, streamOptions) => streams.stream(model, context, streamOptions),
    streamSimple: (model, context, streamOptions) => streams.streamSimple(model, context, streamOptions),
  };
}

export default function devmateSetup(pi: ExtensionAPI) {
  const envByomId = process.env.DEVMATE_BYOM_MODEL_ID?.trim() || undefined;
  const envByomName = process.env.DEVMATE_BYOM_MODEL_NAME?.trim() || undefined;
  pi.registerProvider(
    buildDevmateNativeProvider(envByomId ? { byomId: envByomId, byomName: envByomName } : undefined),
  );
}
