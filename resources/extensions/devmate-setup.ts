import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPlainObject, readJsonObject, writeJsonAtomic } from "./lib/atomic-json.ts";

// Opt-in DevMate provider. Run /devmate-setup --base-url <url> (or set DEVMATE_BASE_URL)
// to save it to models.json and register it live for `/login devmate`.
const LEGACY_PLACEHOLDER_KEY = "REPLACE_ME";
const DEVMATE_PROVIDER_ID = "devmate";
const DEVMATE_PROVIDER_NAME = "DevMate";
const DEVMATE_API_KEY_ENV = "DEVMATE_API_KEY";
const USAGE =
  "Usage: /devmate-setup --base-url <https://...> [--byom-id <id>] [--byom-name <name>] (or set DEVMATE_BASE_URL)";

export interface DevmateModelConfig {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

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

const DEFAULT_DEVMATE_MODELS: readonly DevmateModelConfig[] = [
  { id: "gpt-6-luna", name: "GPT-6 Luna", reasoning: true, input: ["text", "image"], contextWindow: 1050000, maxTokens: 64000, cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", reasoning: true, input: ["text", "image"], contextWindow: 1050000, maxTokens: 64000, cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 0 } },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, input: ["text", "image"], contextWindow: 1050000, maxTokens: 64000, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 } },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 64000, cost: { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 0 } },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 64000, cost: { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 0 } },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 64000, cost: { input: 0.13, output: 0.5, cacheRead: 0.013, cacheWrite: 0 } },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 65536, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 } },
];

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
  return trimmed.replace(/\/+$/, "");
}

export function parseDevmateSetupConfig(
  rawArgs: string,
  env: NodeJS.ProcessEnv = process.env,
): DevmateSetupOptions {
  let baseUrl = env.DEVMATE_BASE_URL?.trim() ?? "";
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
  const models: DevmateModelConfig[] = DEFAULT_DEVMATE_MODELS.map((model) => ({
    ...model,
    input: [...model.input],
    cost: { ...model.cost },
  }));
  if (options.byomId) {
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
  return {
    name: DEVMATE_PROVIDER_NAME,
    baseUrl: options.baseUrl,
    api: "openai-completions",
    apiKey: `$${DEVMATE_API_KEY_ENV}`,
    models,
  };
}

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function isLegacyPlaceholder(entry: unknown): boolean {
  return isPlainObject(entry) && entry.type === "api_key" && entry.key === LEGACY_PLACEHOLDER_KEY;
}

export default function devmateSetup(pi: ExtensionAPI) {
  pi.registerCommand("devmate-setup", {
    description: "Save the DevMate provider to models.json and register it for /login devmate",
    handler: async (args, ctx) => {
      let setupOptions: DevmateSetupOptions;
      try {
        setupOptions = parseDevmateSetupConfig(args);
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

      // Register live so `/login devmate` works immediately without `/reload`.
      pi.registerProvider(DEVMATE_PROVIDER_ID, devmateProvider);

      const auth = readJsonObject(authPath);
      let hasStoredAuth = Object.hasOwn(auth, DEVMATE_PROVIDER_ID);
      if (hasStoredAuth && isLegacyPlaceholder(auth[DEVMATE_PROVIDER_ID])) {
        const cleanedAuth = { ...auth };
        delete cleanedAuth[DEVMATE_PROVIDER_ID];
        writeJsonAtomic(authPath, cleanedAuth, { mode: 0o600 });
        hasStoredAuth = false;
      }
      const hasEnvKey = Boolean(process.env[DEVMATE_API_KEY_ENV]?.trim());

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
