import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  antigravityModelGroupKey,
  parseAntigravityQuota,
  parseAntigravityQuotaByGroup,
  parseCodexUsageQuota,
  parseCopilotQuota,
  type AntigravityGroupKey,
  type AntigravityModelHint,
  type Quota,
} from "../quota.ts";

const ANTIGRAVITY_QUOTA_REQUEST_CHANNEL = "antigravity-acp:quota:request";
const CLAIMED_QUOTA_REQUESTS_SYMBOL = Symbol.for("pi-antigravity-acp:quota-requests");
const DEFAULT_HTTP_COOLDOWN_MS = 15_000;
const DEFAULT_ANTIGRAVITY_COOLDOWN_MS = 60_000;
const DEFAULT_HTTP_POLL_MS = 45_000;
const DEFAULT_ANTIGRAVITY_POLL_MS = 65_000;
const DEFAULT_COPILOT_TIMEOUT_MS = 5_000;
const DEFAULT_CODEX_TIMEOUT_MS = 5_000;
const DEFAULT_BUS_CLAIMED_TIMEOUT_MS = 12_000;
const DEFAULT_BUS_UNCLAIMED_TIMEOUT_MS = 1_000;
const DEFAULT_AGY_TIMEOUT_MS = 8_000;
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const OPENAI_JWT_AUTH_CLAIM = "https://api.openai.com/auth";

const COPILOT_HEADERS = {
  Accept: "application/json",
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
} as const;

export type ActiveQuotaProvider = "openai-codex" | "github-copilot" | "antigravity-acp" | "google-antigravity";

export function isActiveQuotaProvider(provider: string | undefined): provider is ActiveQuotaProvider {
  return (
    provider === "openai-codex" ||
    provider === "github-copilot" ||
    provider === "antigravity-acp" ||
    provider === "google-antigravity"
  );
}

export function isFastHttpQuotaProvider(provider: string | undefined): provider is "openai-codex" | "github-copilot" {
  return provider === "openai-codex" || provider === "github-copilot";
}

export function defaultQuotaCooldownMs(provider: ActiveQuotaProvider): number {
  return isFastHttpQuotaProvider(provider) ? DEFAULT_HTTP_COOLDOWN_MS : DEFAULT_ANTIGRAVITY_COOLDOWN_MS;
}

export function quotaPollIntervalMs(provider: string | undefined): number | undefined {
  if (!isActiveQuotaProvider(provider)) return undefined;
  return isFastHttpQuotaProvider(provider) ? DEFAULT_HTTP_POLL_MS : DEFAULT_ANTIGRAVITY_POLL_MS;
}

function readAuthStore(agentDir: string): Record<string, unknown> | undefined {
  try {
    const raw = readFileSync(join(agentDir, "auth.json"), "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function normalizeGitHubDomain(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  try {
    const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const host = url.hostname.toLowerCase();
    return /^[a-z0-9.-]+$/.test(host) ? host : undefined;
  } catch {
    return undefined;
  }
}

export interface CopilotCredential {
  token: string;
  domain: string;
}

export function readCopilotCredential(
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
  authStore?: Record<string, unknown>,
): CopilotCredential | undefined {
  const parsed = authStore ?? readAuthStore(agentDir);
  const entry = parsed?.["github-copilot"];
  if (entry && typeof entry === "object") {
    const record = entry as Record<string, unknown>;
    const domain = normalizeGitHubDomain(record.enterpriseUrl) ?? "github.com";
    if (record.type === "oauth" && typeof record.refresh === "string" && record.refresh.trim()) {
      return { token: record.refresh.trim(), domain };
    }
    if (record.type === "api_key" && typeof record.key === "string" && record.key.trim()) {
      return { token: record.key.trim(), domain };
    }
  }

  const envToken = env.COPILOT_GITHUB_TOKEN?.trim();
  if (envToken) return { token: envToken, domain: "github.com" };
  return undefined;
}

function extractJwtAccountId(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    const claim = payload?.[OPENAI_JWT_AUTH_CLAIM];
    if (claim && typeof claim === "object") {
      const accountId = (claim as Record<string, unknown>).chatgpt_account_id;
      if (typeof accountId === "string" && accountId.trim()) return accountId.trim();
    }
  } catch {
    // Ignore malformed JWT payloads.
  }
  return undefined;
}

export interface CodexCredential {
  accessToken: string;
  accountId?: string;
}

export function readCodexCredential(
  agentDir: string,
  now = Date.now(),
  authStore?: Record<string, unknown>,
): CodexCredential | undefined {
  const parsed = authStore ?? readAuthStore(agentDir);
  const entry = parsed?.["openai-codex"];
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as Record<string, unknown>;
  if (record.type !== "oauth" || typeof record.access !== "string" || !record.access.trim()) return undefined;
  if (typeof record.expires === "number" && Number.isFinite(record.expires) && record.expires <= now) {
    return undefined;
  }
  const accessToken = record.access.trim();
  const accountId =
    typeof record.accountId === "string" && record.accountId.trim()
      ? record.accountId.trim()
      : extractJwtAccountId(accessToken);
  return { accessToken, ...(accountId ? { accountId } : {}) };
}

export function detectConfiguredQuotaProviders(
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): ActiveQuotaProvider[] {
  const authStore = readAuthStore(agentDir);
  const providers: ActiveQuotaProvider[] = [];
  if (readCodexCredential(agentDir, now, authStore)) {
    providers.push("openai-codex");
  }
  if (readCopilotCredential(agentDir, env, authStore)) {
    providers.push("github-copilot");
  }
  if (authStore?.["antigravity-acp"] && typeof authStore["antigravity-acp"] === "object") {
    providers.push("antigravity-acp");
  }
  return providers;
}

export type ExecCommandFn = (
  command: string,
  args: string[],
  options?: { timeout?: number },
) => Promise<{ code: number; stdout: string; stderr?: string } | undefined>;

export interface EventBusEmitter {
  emit(channel: string, data: unknown): void;
}

export interface FetchCopilotQuotaOptions {
  agentDir: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export async function fetchCopilotQuota(options: FetchCopilotQuotaOptions): Promise<Quota[]> {
  const credential = readCopilotCredential(options.agentDir, options.env);
  if (!credential) return [];
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return [];

  const timeoutMs = options.timeoutMs ?? DEFAULT_COPILOT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  try {
    const response = await fetchFn(`https://api.${credential.domain}/copilot_internal/user`, {
      headers: {
        ...COPILOT_HEADERS,
        Authorization: `token ${credential.token}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return [];
    const payload: unknown = await response.json();
    return parseCopilotQuota(payload, now());
  } catch {
    return [];
  }
}

export interface FetchCodexQuotaOptions {
  agentDir: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export async function fetchCodexQuota(options: FetchCodexQuotaOptions): Promise<Quota[]> {
  const now = options.now ?? Date.now;
  const credential = readCodexCredential(options.agentDir, now());
  if (!credential) return [];
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return [];

  const timeoutMs = options.timeoutMs ?? DEFAULT_CODEX_TIMEOUT_MS;
  try {
    const response = await fetchFn(CODEX_USAGE_URL, {
      headers: {
        Accept: "application/json",
        "User-Agent": "pi",
        Authorization: `Bearer ${credential.accessToken}`,
        ...(credential.accountId ? { "ChatGPT-Account-Id": credential.accountId } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return [];
    const payload: unknown = await response.json();
    return parseCodexUsageQuota(payload, now());
  } catch {
    return [];
  }
}

function requestAntigravityBusQuota(
  events: EventBusEmitter,
  explicitTimeoutMs?: number,
): Promise<unknown | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: unknown | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const payload = {
      reply: (result: unknown) => {
        if (result && typeof result === "object" && (result as { ok?: unknown }).ok === true) {
          finish((result as { quota?: unknown }).quota);
        } else {
          finish(undefined);
        }
      },
    };
    try {
      events.emit(ANTIGRAVITY_QUOTA_REQUEST_CHANNEL, payload);
    } catch {
      finish(undefined);
      return;
    }
    if (settled) return;
    const claimSet = (globalThis as Record<symbol, unknown>)[CLAIMED_QUOTA_REQUESTS_SYMBOL];
    const claimed = claimSet instanceof WeakSet && claimSet.has(payload);
    const timeoutMs =
      explicitTimeoutMs ?? (claimed ? DEFAULT_BUS_CLAIMED_TIMEOUT_MS : DEFAULT_BUS_UNCLAIMED_TIMEOUT_MS);
    timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref();
  });
}

export interface FetchAntigravityQuotaOptions {
  provider: "antigravity-acp" | "google-antigravity";
  model?: AntigravityModelHint;
  events?: EventBusEmitter;
  exec?: ExecCommandFn;
  allowCliFallback?: boolean;
  busTimeoutMs?: number;
  execTimeoutMs?: number;
  now?: () => number;
}

async function fetchAntigravityRawSnapshot(options: FetchAntigravityQuotaOptions): Promise<unknown | undefined> {
  if (options.provider === "antigravity-acp" && options.events) {
    const snapshot = await requestAntigravityBusQuota(options.events, options.busTimeoutMs);
    if (snapshot !== undefined) return snapshot;
  }

  if (options.allowCliFallback === false || !options.exec) return undefined;
  try {
    const result = await options.exec("agy", ["usage", "--json"], {
      timeout: options.execTimeoutMs ?? DEFAULT_AGY_TIMEOUT_MS,
    });
    if (!result || result.code !== 0 || !result.stdout.trim()) return undefined;
    return JSON.parse(result.stdout) as unknown;
  } catch {
    return undefined;
  }
}

export async function fetchAntigravityQuotaGroups(
  options: FetchAntigravityQuotaOptions,
): Promise<Partial<Record<AntigravityGroupKey, Quota[]>>> {
  const now = options.now ?? Date.now;
  const snapshot = await fetchAntigravityRawSnapshot(options);
  if (snapshot === undefined) return {};
  return parseAntigravityQuotaByGroup(snapshot, now());
}

export async function fetchAntigravityQuota(options: FetchAntigravityQuotaOptions): Promise<Quota[]> {
  const now = options.now ?? Date.now;
  const snapshot = await fetchAntigravityRawSnapshot(options);
  if (snapshot === undefined) return [];
  return parseAntigravityQuota(snapshot, options.model, now());
}

export interface ActiveQuotaControllerOptions {
  getAgentDir: () => string;
  events?: EventBusEmitter;
  exec?: ExecCommandFn;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  cooldownMs?: number;
  busTimeoutMs?: number;
  execTimeoutMs?: number;
  copilotTimeoutMs?: number;
  codexTimeoutMs?: number;
  now?: () => number;
}

export interface ActiveQuotaTarget {
  provider: string | undefined;
  model?: AntigravityModelHint;
}

export type ActiveQuotaCallback = (
  provider: ActiveQuotaProvider,
  windows: Quota[],
  allGroups?: Partial<Record<AntigravityGroupKey, Quota[]>>,
) => void;

type ActiveFetchResult = {
  windows: Quota[];
  allGroups?: Partial<Record<AntigravityGroupKey, Quota[]>>;
};

function pickAntigravityWindows(
  groups: Partial<Record<AntigravityGroupKey, Quota[]>>,
  model?: AntigravityModelHint,
): Quota[] {
  const key = antigravityModelGroupKey(model);
  return groups[key] ?? groups.default ?? groups.gemini ?? groups["3p"] ?? [];
}

export class ActiveQuotaController {
  private generation = 0;
  private readonly lastFetchedAt = new Map<ActiveQuotaProvider, number>();
  private readonly inFlight = new Map<ActiveQuotaProvider, Promise<ActiveFetchResult>>();
  private readonly options: ActiveQuotaControllerOptions;

  constructor(options: ActiveQuotaControllerOptions) {
    this.options = options;
  }

  invalidate(): void {
    this.generation++;
    this.inFlight.clear();
  }

  clearCache(): void {
    this.lastFetchedAt.clear();
  }

  markFresh(provider: string | undefined, _model?: AntigravityModelHint): void {
    if (!isActiveQuotaProvider(provider)) return;
    const nowFn = this.options.now ?? Date.now;
    this.lastFetchedAt.set(provider, nowFn());
  }

  private cooldownFor(provider: ActiveQuotaProvider): number {
    return this.options.cooldownMs ?? defaultQuotaCooldownMs(provider);
  }

  refresh(
    target: ActiveQuotaTarget,
    onQuota: ActiveQuotaCallback,
    options?: { force?: boolean; allowCliFallback?: boolean },
  ): Promise<Quota[]> {
    const provider = target.provider;
    if (!isActiveQuotaProvider(provider)) return Promise.resolve([]);

    const nowFn = this.options.now ?? Date.now;
    const cooldownMs = this.cooldownFor(provider);

    const existing = this.inFlight.get(provider);
    if (existing) {
      return existing.then((res) =>
        res.allGroups ? pickAntigravityWindows(res.allGroups, target.model) : res.windows,
      );
    }

    const last = this.lastFetchedAt.get(provider);
    if (!options?.force && last !== undefined && nowFn() - last < cooldownMs) {
      return Promise.resolve([]);
    }

    const gen = this.generation;
    const fetchPromise: Promise<ActiveFetchResult> =
      provider === "github-copilot"
        ? fetchCopilotQuota({
            agentDir: this.options.getAgentDir(),
            env: this.options.env,
            fetchImpl: this.options.fetchImpl,
            timeoutMs: this.options.copilotTimeoutMs,
            now: nowFn,
          }).then((windows) => ({ windows }))
        : provider === "openai-codex"
          ? fetchCodexQuota({
              agentDir: this.options.getAgentDir(),
              fetchImpl: this.options.fetchImpl,
              timeoutMs: this.options.codexTimeoutMs,
              now: nowFn,
            }).then((windows) => ({ windows }))
          : fetchAntigravityQuotaGroups({
              provider,
              model: target.model,
              events: this.options.events,
              exec: this.options.exec,
              allowCliFallback: options?.allowCliFallback,
              busTimeoutMs: this.options.busTimeoutMs,
              execTimeoutMs: this.options.execTimeoutMs,
              now: nowFn,
            }).then((allGroups) => ({
              windows: pickAntigravityWindows(allGroups, target.model),
              allGroups: Object.keys(allGroups).length ? allGroups : undefined,
            }));

    const request = fetchPromise
      .then((result) => {
        if (this.generation === gen) {
          this.lastFetchedAt.set(provider, nowFn());
          if (result.windows.length || result.allGroups) {
            onQuota(provider, result.windows, result.allGroups);
          }
        }
        return result;
      })
      .catch((): ActiveFetchResult => ({ windows: [] }))
      .finally(() => {
        if (this.inFlight.get(provider) === request) this.inFlight.delete(provider);
      });

    this.inFlight.set(provider, request);
    return request.then((result) =>
      result.allGroups ? pickAntigravityWindows(result.allGroups, target.model) : result.windows,
    );
  }

  prewarm(
    providers: readonly ActiveQuotaProvider[],
    onQuota: ActiveQuotaCallback,
    options?: { excludeProvider?: string },
  ): Promise<void> {
    const tasks: Promise<Quota[]>[] = [];
    for (const provider of providers) {
      if (provider === options?.excludeProvider) continue;
      tasks.push(
        this.refresh(
          { provider },
          onQuota,
          {
            // Never spawn `agy` CLI subprocesses for non-active background prewarming.
            allowCliFallback: provider !== "antigravity-acp" && provider !== "google-antigravity",
          },
        ),
      );
    }
    return Promise.all(tasks).then(() => undefined);
  }
}
