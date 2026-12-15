import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Opt-in DevMate provider. Run /devmate-setup once to add it to models.json and seed auth.json.
const PLACEHOLDER_KEY = "REPLACE_ME";

const devmateProvider = {
  baseUrl: "https://devmate.bosch.com/api/v3",
  api: "openai-completions",
  models: [
    { id: "gpt-6-luna", name: "GPT-6 Luna", reasoning: true, input: ["text", "image"], contextWindow: 1050000, maxTokens: 64000, cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", reasoning: true, input: ["text", "image"], contextWindow: 1050000, maxTokens: 64000, cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 0 } },
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, input: ["text", "image"], contextWindow: 1050000, maxTokens: 64000, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 } },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 64000, cost: { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 0 } },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 64000, cost: { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 0 } },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 64000, cost: { input: 0.13, output: 0.5, cacheRead: 0.013, cacheWrite: 0 } },
    { id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 65536, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 } },
    { id: "byom:org:6aeae28b8647d53c36e4f8e2:6b1fd343e1252d8c950ccbf4", name: "XC Deepseek 4.1 Flash", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 65536, cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } },
  ],
};

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

// Returns {} for a missing file; throws on invalid JSON so we never overwrite a broken file.
function readJsonObject(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`Expected a JSON object: ${path}`);
  return value;
}

function writeJson(path: string, value: unknown, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, mode === undefined ? undefined : { mode });
  if (mode !== undefined) chmodSync(path, mode);
}

export default function devmateSetup(pi: ExtensionAPI) {
  pi.registerCommand("devmate-setup", {
    description: "Add the DevMate provider to models.json and seed its API key placeholder in auth.json",
    handler: async (_args, ctx) => {
      const dir = agentDir();
      const modelsPath = join(dir, "models.json");
      const authPath = join(dir, "auth.json");

      const models = readJsonObject(modelsPath);
      if (models.providers !== undefined && (typeof models.providers !== "object" || Array.isArray(models.providers))) {
        throw Error(`Expected a JSON object for providers: ${modelsPath}`);
      }
      const providers = models.providers ?? {};
      const alreadyCurrent = JSON.stringify(providers.devmate) === JSON.stringify(devmateProvider);
      if (!alreadyCurrent) {
        writeJson(modelsPath, { ...models, providers: { ...providers, devmate: devmateProvider } });
      }

      const auth = readJsonObject(authPath);
      let keyNeeded = false;
      if (!Object.hasOwn(auth, "devmate")) {
        writeJson(authPath, { ...auth, devmate: { type: "api_key", key: PLACEHOLDER_KEY } }, 0o600);
        keyNeeded = true;
      } else if (auth.devmate?.key === PLACEHOLDER_KEY) {
        keyNeeded = true;
      }

      const steps = [
        alreadyCurrent ? "models.json already has the DevMate provider" : "DevMate provider written to models.json",
        keyNeeded
          ? `Replace "${PLACEHOLDER_KEY}" with your DevMate API key in ${authPath}`
          : "DevMate API key already present in auth.json (left untouched)",
        "Run /reload (or restart pi) to load the DevMate models",
      ];
      ctx.ui.notify(steps.join(". ") + ".", "info");
    },
  });
}
