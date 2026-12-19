import { homedir } from "node:os";
import { join } from "node:path";
import {
  openAICompletionsApi,
  type ApiKeyAuth,
  type ApiKeyCredential,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPlainObject, readJsonObject, writeJsonAtomic } from "./lib/atomic-json.ts";
import {
  buildByomModel,
  buildDevmateModelConfigs,
  DEVMATE_PROVIDER_ID,
  DEVMATE_PROVIDER_NAME,
  fetchDevmateModels,
  restoreStoredDevmateModels,
  type DevmateModelConfig,
} from "./lib/devmate-models.ts";

// Native DevMate provider: always available under `/login` -> "Sign in with an API key" -> DevMate.
// Automatically discovers models from `<baseUrl>/models` and resolves pricing from the gateway or Pi's catalog.
const LEGACY_PLACEHOLDER_KEY = "REPLACE_ME";
const DEVMATE_API_KEY_ENV = "DEVMATE_API_KEY";
const DEVMATE_BASE_URL_ENV = "DEVMATE_BASE_URL";
const PLACEHOLDER_BASE_URL = "https://devmate.invalid/api/v3";
const BASE_URL_PLACEHOLDER_HINT = "https://your-devmate-gateway/api/v3";
const USAGE =
  "Usage: /devmate-setup [--base-url <https://...>] [--byom-id <id>] [--byom-name <name>] (or run /login devmate)";

export type { DevmateModelConfig };

export interface DevmateProviderConfig {
  name: string;
  baseUrl: string;
  api: "openai-completions";
  apiKey: string;
  models: DevmateModelConfig[];
}

export interface DevmateSetupOptions {
  baseUrl: string;
  byomId?: string;
  byomName?: string;
}

export interface DevmateNativeProviderOptions {
  baseUrl?: string;
  byomId?: string;
  byomName?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

function tokenizeArgs(rawArgs: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let tokenStarted = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const char = rawArgs[i]!;
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (tokenStarted) {
        tokens.push(current);
        current = "";
        tokenStarted = false;
      }
      continue;
    }
    current += char;
    tokenStarted = true;
  }
  if (quote) throw Error("Unterminated quote in /devmate-setup arguments.");
  if (tokenStarted) tokens.push(current);
  return tokens;
}

function normalizeApiKey(rawKey: string | undefined): string | undefined {
  const trimmed = rawKey?.trim();
  if (!trimmed || trimmed === LEGACY_PLACEHOLDER_KEY) return undefined;
  return trimmed;
}

function validateBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw Error(`Missing DevMate base URL. ${USAGE}`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Error(`Invalid DevMate base URL: ${trimmed}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw Error(`DevMate base URL must use http or https: ${trimmed}`);
  }
  if (parsed.hostname === "devmate.invalid") {
    throw Error(`Invalid DevMate base URL: ${trimmed}`);
  }
  return trimmed.replace(/\/+$/, "");
}

function tryNormalizeBaseUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  try {
    return validateBaseUrl(rawUrl);
  } catch {
    return undefined;
  }
}

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function isLegacyPlaceholder(entry: unknown): boolean {
  return isPlainObject(entry) && entry.type === "api_key" && entry.key === LEGACY_PLACEHOLDER_KEY;
}

function readSavedModelsBaseUrl(): string | undefined {
  try {
    const models = readJsonObject(join(agentDir(), "models.json"));
    const providers = isPlainObject(models.providers) ? models.providers : undefined;
    const devmate = providers && isPlainObject(providers[DEVMATE_PROVIDER_ID]) ? providers[DEVMATE_PROVIDER_ID] : undefined;
    return tryNormalizeBaseUrl(devmate?.baseUrl);
  } catch {
    return undefined;
  }
}

function readStoredAuthBaseUrl(): string | undefined {
  try {
    const auth = readJsonObject(join(agentDir(), "auth.json"));
    const devmate = isPlainObject(auth[DEVMATE_PROVIDER_ID]) ? auth[DEVMATE_PROVIDER_ID] : undefined;
    const storedEnv = devmate && isPlainObject(devmate.env) ? devmate.env : undefined;
    return tryNormalizeBaseUrl(storedEnv?.[DEVMATE_BASE_URL_ENV]);
  } catch {
    return undefined;
  }
}

export function createDevmateApiKeyAuth(envSource: NodeJS.ProcessEnv = process.env): ApiKeyAuth {
  const resolve: ApiKeyAuth["resolve"] = async ({ ctx, credential, signal }) => {
    signal.throwIfAborted();
    const storedKey = normalizeApiKey(credential?.key);
    const apiKey = storedKey ?? normalizeApiKey(await ctx.env(DEVMATE_API_KEY_ENV));
    signal.throwIfAborted();
    if (!apiKey) return undefined;

    const storedBaseUrl = tryNormalizeBaseUrl(credential?.env?.[DEVMATE_BASE_URL_ENV]);
    const envBaseUrl = storedBaseUrl ? undefined : tryNormalizeBaseUrl(await ctx.env(DEVMATE_BASE_URL_ENV));
    signal.throwIfAborted();
    const baseUrl = storedBaseUrl ?? envBaseUrl ?? readSavedModelsBaseUrl();
    if (!baseUrl) return undefined;

    return {
      auth: { apiKey, baseUrl },
      env: { [DEVMATE_BASE_URL_ENV]: baseUrl },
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

      const envBaseUrl = tryNormalizeBaseUrl(envSource[DEVMATE_BASE_URL_ENV]);
      if (envBaseUrl) {
        return { type: "api_key", key };
      }

      const existingBaseUrl = readStoredAuthBaseUrl() ?? readSavedModelsBaseUrl();
      const rawBaseUrl = await interaction.prompt({
        type: "text",
        message: existingBaseUrl ? "Enter DevMate base URL (leave empty to keep current)" : "Enter DevMate base URL",
        placeholder: existingBaseUrl ?? BASE_URL_PLACEHOLDER_HINT,
      });
      interaction.signal.throwIfAborted();

      const trimmedUrl = rawBaseUrl.trim();
      const baseUrl = !trimmedUrl && existingBaseUrl ? existingBaseUrl : validateBaseUrl(trimmedUrl);
      return {
        type: "api_key",
        key,
        env: { [DEVMATE_BASE_URL_ENV]: baseUrl },
      };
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
): Provider<"openai-completions"> {
  const envSource = options?.env ?? process.env;
  const configuredBaseUrl = tryNormalizeBaseUrl(options?.baseUrl);
  const modelBaseUrl = configuredBaseUrl ?? PLACEHOLDER_BASE_URL;
  const baselineModels: Model<"openai-completions">[] = buildDevmateModelConfigs(options).map((model) => ({
    ...model,
    api: "openai-completions",
    provider: DEVMATE_PROVIDER_ID,
    baseUrl: modelBaseUrl,
  }));

  // Live catalog discovered from `<baseUrl>/models` replaces the baseline once known.
  let dynamicModels: Model<"openai-completions">[] | undefined;
  const streams = openAICompletionsApi();

  return {
    id: DEVMATE_PROVIDER_ID,
    name: DEVMATE_PROVIDER_NAME,
    ...(configuredBaseUrl ? { baseUrl: configuredBaseUrl } : {}),
    auth: { apiKey: createDevmateApiKeyAuth(envSource) },
    getModels: () => dynamicModels ?? baselineModels,
    getAllModels: () => dynamicModels ?? baselineModels,
    refreshModels: async (context) => {
      if (context.stored) {
        const storedByom = options?.byomId
          ? buildByomModel(options.byomId, options.byomName, configuredBaseUrl ?? modelBaseUrl)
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
      const baseUrl =
        tryNormalizeBaseUrl(credential?.env?.[DEVMATE_BASE_URL_ENV]) ??
        tryNormalizeBaseUrl(context.baseUrl) ??
        tryNormalizeBaseUrl(envSource[DEVMATE_BASE_URL_ENV]) ??
        configuredBaseUrl ??
        readSavedModelsBaseUrl();
      if (!apiKey || !baseUrl) return;

      const byomModel = options?.byomId ? buildByomModel(options.byomId, options.byomName, baseUrl) : undefined;
      const discovered = await fetchDevmateModels({
        baseUrl,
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

export function parseDevmateSetupConfig(
  rawArgs: string,
  env: NodeJS.ProcessEnv = process.env,
  fallbackBaseUrl?: string,
): DevmateSetupOptions {
  let baseUrl = env[DEVMATE_BASE_URL_ENV]?.trim() || fallbackBaseUrl?.trim() || "";
  let byomId = env.DEVMATE_BYOM_MODEL_ID?.trim() || undefined;
  let byomName = env.DEVMATE_BYOM_MODEL_NAME?.trim() || undefined;

  const tokens = tokenizeArgs(rawArgs);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const takeValue = (flag: string): string => {
      const next = tokens[++i];
      if (next === undefined || next.startsWith("--")) {
        throw Error(`Missing value for ${flag}. ${USAGE}`);
      }
      return next;
    };

    if (token === "--base-url") baseUrl = takeValue(token);
    else if (token.startsWith("--base-url=")) baseUrl = token.slice("--base-url=".length);
    else if (token === "--byom-id") byomId = takeValue(token).trim() || undefined;
    else if (token.startsWith("--byom-id=")) byomId = token.slice("--byom-id=".length).trim() || undefined;
    else if (token === "--byom-name") byomName = takeValue(token).trim() || undefined;
    else if (token.startsWith("--byom-name=")) byomName = token.slice("--byom-name=".length).trim() || undefined;
    else throw Error(`Unknown argument for /devmate-setup: ${token}. ${USAGE}`);
  }

  return {
    baseUrl: validateBaseUrl(baseUrl),
    ...(byomId ? { byomId, byomName: byomName || "Custom BYOM" } : {}),
  };
}

export function buildDevmateProvider(options: DevmateSetupOptions): DevmateProviderConfig {
  return {
    name: DEVMATE_PROVIDER_NAME,
    baseUrl: options.baseUrl,
    api: "openai-completions",
    apiKey: `$${DEVMATE_API_KEY_ENV}`,
    models: buildDevmateModelConfigs(options),
  };
}

export default function devmateSetup(pi: ExtensionAPI) {
  const envByomId = process.env.DEVMATE_BYOM_MODEL_ID?.trim() || undefined;
  const envByomName = process.env.DEVMATE_BYOM_MODEL_NAME?.trim() || undefined;
  pi.registerProvider(
    buildDevmateNativeProvider(envByomId ? { byomId: envByomId, byomName: envByomName } : undefined),
  );

  pi.registerCommand("devmate-setup", {
    description: "Optional: save DevMate base URL or a BYOM model to models.json (or just use /login devmate)",
    handler: async (args, ctx) => {
      let setupOptions: DevmateSetupOptions;
      try {
        const existingBaseUrl = readStoredAuthBaseUrl() ?? readSavedModelsBaseUrl();
        setupOptions = parseDevmateSetupConfig(args, process.env, existingBaseUrl);
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "warning");
        return;
      }

      const devmateProvider = buildDevmateProvider(setupOptions);
      const dir = agentDir();
      const modelsPath = join(dir, "models.json");
      const authPath = join(dir, "auth.json");

      const models = readJsonObject(modelsPath);
      if (models.providers !== undefined && !isPlainObject(models.providers)) {
        throw Error(`Expected a JSON object for providers: ${modelsPath}`);
      }
      const providers: Record<string, unknown> = isPlainObject(models.providers) ? models.providers : {};
      const alreadyCurrent = JSON.stringify(providers[DEVMATE_PROVIDER_ID]) === JSON.stringify(devmateProvider);
      if (!alreadyCurrent) {
        writeJsonAtomic(modelsPath, {
          ...models,
          providers: { ...providers, [DEVMATE_PROVIDER_ID]: devmateProvider },
        });
      }

      // Keep the native provider registered so `/login devmate` retains its guided API-key flow.
      pi.registerProvider(buildDevmateNativeProvider(setupOptions));

      const auth = readJsonObject(authPath);
      let hasStoredAuth = Object.hasOwn(auth, DEVMATE_PROVIDER_ID);
      if (hasStoredAuth && isLegacyPlaceholder(auth[DEVMATE_PROVIDER_ID])) {
        const cleanedAuth = { ...auth };
        delete cleanedAuth[DEVMATE_PROVIDER_ID];
        writeJsonAtomic(authPath, cleanedAuth, { mode: 0o600 });
        hasStoredAuth = false;
      }
      const hasEnvKey = Boolean(normalizeApiKey(process.env[DEVMATE_API_KEY_ENV]));

      const steps = [
        alreadyCurrent
          ? "DevMate provider is already up to date in models.json"
          : "DevMate provider saved to models.json and registered",
        hasStoredAuth || hasEnvKey
          ? `DevMate credentials already configured (run /login ${DEVMATE_PROVIDER_ID} to update)`
          : `Run /login ${DEVMATE_PROVIDER_ID} (or set ${DEVMATE_API_KEY_ENV}) to sign in`,
      ];
      ctx.ui.notify(steps.join(". ") + ".", "info");
    },
  });
}
