import { readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

export const HERDR_SUBAGENT_METADATA_SOURCE = "agent-kit:subagent-title";
export const HERDR_PI_SOURCE = "herdr:pi";

const PROMPT_REDACTED = "[prompt redacted]";
const DEFAULT_SUBAGENT_TAB_RE = /^subagent-[0-9a-f]{6,}$/i;
const VALID_AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ACTIVE_AGENT_TAG_RE = /<active_agent\s+name=(?:"([^"]+)"|'([^']+)')\s*\/?>/u;
const SAFE_RUN_ID_SUFFIX_RE = /^(.+)_[0-9a-f]{16}$/u;
const VALID_SOURCE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const DEFAULT_MAX_TAB_CHARS = 42;
const DEFAULT_MAX_PANE_TITLE_CHARS = 48;

export interface HerdrSubagentEnv {
  HERDR_ENV?: string;
  HERDR_SOCKET_PATH?: string;
  HERDR_TAB_ID?: string;
  HERDR_PANE_ID?: string;
  PI_SUBAGENTS_HERDR_BRIDGE?: string;
  PI_SUBAGENTS_HERDR_RUN_ID?: string;
  PI_SUBAGENTS_TEMP_ROOT?: string;
  USERNAME?: string;
  USER?: string;
  LOGNAME?: string;
  USERPROFILE?: string;
  HOME?: string;
}

export interface SubagentStatusHint {
  agent?: string;
  label?: string;
  sessionName?: string;
}

export interface SubagentDisplayTitles {
  agentKind: string;
  summary: string;
  tabLabel: string;
  paneTitle: string;
  displayAgent: string;
  terminalTitle: string;
}

export interface HerdrRpcRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export type HerdrRpcCall = (request: HerdrRpcRequest) => Promise<Record<string, unknown> | undefined>;

export interface ApplyTitlesInput {
  tabId: string;
  paneId?: string;
  titles: SubagentDisplayTitles;
  lastAppliedTabLabel?: string;
  userRenamed?: boolean;
  seq: number;
  rpc: HerdrRpcCall;
}

export interface ApplyTitlesResult {
  tabRenamed: boolean;
  userRenamed: boolean;
  appliedTabLabel?: string;
}

export function isHerdrSubagentEnv(env: HerdrSubagentEnv): boolean {
  return (
    env.HERDR_ENV === "1" &&
    Boolean(env.HERDR_SOCKET_PATH?.trim()) &&
    Boolean(env.HERDR_TAB_ID?.trim()) &&
    env.PI_SUBAGENTS_HERDR_BRIDGE === "1"
  );
}

export function isDefaultSubagentTabLabel(label: string | undefined): boolean {
  return typeof label === "string" && DEFAULT_SUBAGENT_TAB_RE.test(label.trim());
}

export function parseActiveAgentFromSystemPrompt(systemPrompt: string | undefined): string | undefined {
  if (typeof systemPrompt !== "string" || !systemPrompt) return undefined;
  const match = ACTIVE_AGENT_TAG_RE.exec(systemPrompt);
  const raw = (match?.[1] ?? match?.[2] ?? "").trim();
  if (!raw || !VALID_AGENT_NAME_RE.test(raw)) return undefined;
  return raw;
}

export function extractSourceRunId(herdrRunId: string | undefined): string | undefined {
  if (typeof herdrRunId !== "string") return undefined;
  const trimmed = herdrRunId.trim();
  const match = SAFE_RUN_ID_SUFFIX_RE.exec(trimmed);
  const sourceRunId = match?.[1];
  if (!sourceRunId || !VALID_SOURCE_RUN_ID_RE.test(sourceRunId) || sourceRunId.includes("..")) {
    return undefined;
  }
  return sourceRunId;
}

function sanitizeTempScopeSegment(value: string): string {
  const normalized = value.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "");
  return normalized || "shared";
}

function resolveTempScopeId(env: HerdrSubagentEnv, getuid?: () => number): string {
  if (typeof getuid === "function") {
    return `uid-${getuid()}`;
  }
  for (const key of ["USERNAME", "USER", "LOGNAME"] as const) {
    const value = env[key]?.trim();
    if (value) return `user-${sanitizeTempScopeSegment(value)}`;
  }
  try {
    const username = os.userInfo().username;
    if (username) return `user-${sanitizeTempScopeSegment(username)}`;
  } catch {
    // Fall through to home fallback.
  }
  const home = env.USERPROFILE?.trim() || env.HOME?.trim();
  if (home) return `home-${sanitizeTempScopeSegment(home)}`;
  return "shared";
}

export function resolveSubagentStatusPath(
  herdrRunId: string | undefined,
  options: {
    env?: HerdrSubagentEnv;
    tmpdir?: string;
    getuid?: () => number;
  } = {},
): string | undefined {
  const sourceRunId = extractSourceRunId(herdrRunId);
  if (!sourceRunId) return undefined;
  const env = options.env ?? (process.env as HerdrSubagentEnv);
  const configuredRoot = env.PI_SUBAGENTS_TEMP_ROOT?.trim();
  const getuid = options.getuid ?? (typeof process.getuid === "function" ? process.getuid : undefined);
  const tempRoot = configuredRoot
    ? path.resolve(configuredRoot)
    : path.join(options.tmpdir ?? os.tmpdir(), `pi-subagents-${resolveTempScopeId(env, getuid)}`);
  return path.join(tempRoot, "async-subagent-runs", sourceRunId, "status.json");
}

function cleanOptionalField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === PROMPT_REDACTED) return undefined;
  return trimmed;
}

function normalizePathForCompare(filePath: string): string {
  return path.resolve(filePath);
}

export function readSubagentStatusHint(
  herdrRunId: string | undefined,
  sessionFile: string | undefined,
  options: {
    env?: HerdrSubagentEnv;
    tmpdir?: string;
    getuid?: () => number;
    readFile?: (filePath: string) => string;
  } = {},
): SubagentStatusHint | undefined {
  const statusPath = resolveSubagentStatusPath(herdrRunId, options);
  if (!statusPath) return undefined;
  let parsed: unknown;
  try {
    const raw = options.readFile ? options.readFile(statusPath) : readFileSync(statusPath, "utf8");
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const steps = (parsed as { steps?: unknown }).steps;
  if (!Array.isArray(steps) || steps.length === 0) return undefined;

  const targetSession = typeof sessionFile === "string" && sessionFile.trim()
    ? normalizePathForCompare(sessionFile.trim())
    : undefined;

  let matched: Record<string, unknown> | undefined;
  if (targetSession) {
    matched = steps.find(
      (step): step is Record<string, unknown> =>
        Boolean(step) &&
        typeof step === "object" &&
        typeof (step as { sessionFile?: unknown }).sessionFile === "string" &&
        normalizePathForCompare((step as { sessionFile: string }).sessionFile) === targetSession,
    );
  }
  if (!matched && steps.length === 1 && steps[0] && typeof steps[0] === "object") {
    matched = steps[0] as Record<string, unknown>;
  }
  if (!matched) return undefined;

  const agent = cleanOptionalField(matched.agent);
  const validAgent = agent && VALID_AGENT_NAME_RE.test(agent) ? agent : undefined;
  const label = cleanOptionalField(matched.label);
  const sessionName = cleanOptionalField(matched.sessionName);
  if (!validAgent && !label && !sessionName) return undefined;
  return {
    ...(validAgent ? { agent: validAgent } : {}),
    ...(label ? { label } : {}),
    ...(sessionName ? { sessionName } : {}),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function stripRedundantAgentPrefix(text: string, agentKind?: string): string {
  if (!agentKind) return text;
  const pattern = new RegExp(`^${escapeRegExp(agentKind)}\\s*(?::|[-–—·])\\s*`, "iu");
  return text.replace(pattern, "").trim();
}

function sanitizeSingleLine(raw: string): string {
  return stripVTControlCharacters(raw)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
}

function stripOuterQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === "`" && last === "`")) {
      return value.slice(1, -1).trim();
    }
  }
  return value;
}

export function extractTaskSummary(prompt: string | undefined, agentKind?: string): string {
  if (typeof prompt !== "string" || !prompt.trim()) return "";
  const lines = stripVTControlCharacters(prompt)
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  for (const rawLine of lines) {
    if (/^\[Read from:[^\]]*\]$/iu.test(rawLine)) continue;
    if (/^(?:Task|Context)\s*:$/iu.test(rawLine)) continue;
    if (/^<\/?[A-Za-z][A-Za-z0-9_-]*(?:\s[^>]*)?\/?>$/u.test(rawLine)) continue;

    let line = rawLine
      .replace(/^Task\s*:\s*/iu, "")
      .replace(/^#+\s+/u, "")
      .replace(/^>\s*/u, "")
      .replace(/^[-*•]\s+/u, "");
    line = sanitizeSingleLine(line);
    line = stripOuterQuotes(line);
    line = stripRedundantAgentPrefix(line, agentKind);
    line = stripOuterQuotes(line);
    if (line && line !== PROMPT_REDACTED) {
      return line;
    }
  }
  return "";
}

export function extractFirstUserPromptFromEntries(entries: readonly unknown[] | undefined): string | undefined {
  if (!Array.isArray(entries)) return undefined;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { type?: unknown; message?: unknown };
    if (record.type !== "message" || !record.message || typeof record.message !== "object") continue;
    const message = record.message as { role?: unknown; content?: unknown };
    if (message.role !== "user") continue;
    if (typeof message.content === "string" && message.content.trim()) {
      return message.content;
    }
    if (Array.isArray(message.content)) {
      const text = message.content
        .filter(
          (block): block is { type: string; text: string } =>
            Boolean(block) &&
            typeof block === "object" &&
            (block as { type?: unknown }).type === "text" &&
            typeof (block as { text?: unknown }).text === "string",
        )
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return undefined;
}

export function truncateDisplayText(text: string, maxChars: number): string {
  const clean = sanitizeSingleLine(text);
  const chars = Array.from(clean);
  if (maxChars <= 0) return "";
  if (chars.length <= maxChars) return clean;
  if (maxChars === 1) return "…";

  const slice = chars.slice(0, maxChars - 1).join("");
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor((maxChars - 1) * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd().replace(/[,:;—–-]+$/u, "").trimEnd()}…`;
}

function cleanCandidateSummary(raw: string | undefined, agentKind: string): string {
  if (!raw) return "";
  const cleaned = stripOuterQuotes(stripRedundantAgentPrefix(sanitizeSingleLine(raw), agentKind));
  if (!cleaned || cleaned === PROMPT_REDACTED) return "";
  if (cleaned.toLowerCase() === agentKind.toLowerCase()) return "";
  return cleaned;
}

export function buildSubagentDisplayTitles(input: {
  agentKind?: string;
  label?: string;
  sessionName?: string;
  prompt?: string;
  maxTabChars?: number;
  maxPaneTitleChars?: number;
}): SubagentDisplayTitles | undefined {
  const agentKind = input.agentKind?.trim();
  if (!agentKind || !VALID_AGENT_NAME_RE.test(agentKind)) return undefined;

  const maxTabChars = input.maxTabChars ?? DEFAULT_MAX_TAB_CHARS;
  const maxPaneTitleChars = input.maxPaneTitleChars ?? DEFAULT_MAX_PANE_TITLE_CHARS;

  const rawSummary =
    cleanCandidateSummary(input.label, agentKind) ||
    cleanCandidateSummary(input.sessionName, agentKind) ||
    cleanCandidateSummary(extractTaskSummary(input.prompt, agentKind), agentKind);

  const prefix = `${agentKind}: `;
  const summaryBudget = Math.max(12, maxTabChars - Array.from(prefix).length);
  const tabSummary = rawSummary ? truncateDisplayText(rawSummary, summaryBudget) : "";
  const tabLabel = tabSummary ? `${prefix}${tabSummary}` : agentKind;
  const paneTitle = rawSummary ? truncateDisplayText(rawSummary, maxPaneTitleChars) : agentKind;
  const displayAgent = `pi:${agentKind}`;
  const terminalTitle = `π ${tabLabel}`;

  return {
    agentKind,
    summary: tabSummary,
    tabLabel,
    paneTitle,
    displayAgent,
    terminalTitle,
  };
}

function resolveSocketEndpoint(socketPath: string): string {
  return process.platform === "win32" ? `\\\\.\\pipe\\${socketPath}` : socketPath;
}

function sendHerdrSocketRequestAttempt(
  socketPath: string,
  request: HerdrRpcRequest,
  timeoutMs: number,
): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: Record<string, unknown> | undefined) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };

    const socket = net.createConnection(resolveSocketEndpoint(socketPath));
    socket.on("error", () => finish(undefined));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) return;
      const line = buffer.slice(0, newlineIndex).trim();
      try {
        const parsed: unknown = JSON.parse(line);
        finish(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined);
      } catch {
        finish(undefined);
      }
    });
    socket.on("end", () => {
      const trimmed = buffer.trim();
      if (!trimmed) {
        finish(undefined);
        return;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        finish(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined);
      } catch {
        finish(undefined);
      }
    });

    timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
  });
}

export async function sendHerdrSocketRequest(
  socketPath: string,
  request: HerdrRpcRequest,
): Promise<Record<string, unknown> | undefined> {
  const first = await sendHerdrSocketRequestAttempt(socketPath, request, 500);
  if (first !== undefined) return first;
  return sendHerdrSocketRequestAttempt(socketPath, request, 1500);
}

function extractTabLabelFromResponse(response: Record<string, unknown> | undefined): string | undefined {
  const result = response?.result;
  if (!result || typeof result !== "object") return undefined;
  const tab = (result as { tab?: unknown }).tab;
  if (!tab || typeof tab !== "object") return undefined;
  const label = (tab as { label?: unknown }).label;
  return typeof label === "string" ? label : undefined;
}

export async function applyHerdrSubagentTitles(input: ApplyTitlesInput): Promise<ApplyTitlesResult> {
  let tabRenamed = false;
  let userRenamed = Boolean(input.userRenamed);
  let appliedTabLabel = input.lastAppliedTabLabel;

  if (!userRenamed && input.tabId) {
    const getResp = await input.rpc({
      id: `${HERDR_SUBAGENT_METADATA_SOURCE}:tab-get:${input.seq}`,
      method: "tab.get",
      params: { tab_id: input.tabId },
    });
    const currentLabel = extractTabLabelFromResponse(getResp);
    if (currentLabel !== undefined) {
      const canRename =
        isDefaultSubagentTabLabel(currentLabel) ||
        (input.lastAppliedTabLabel !== undefined && currentLabel === input.lastAppliedTabLabel);

      if (!canRename) {
        userRenamed = true;
      } else if (currentLabel !== input.titles.tabLabel) {
        const renameResp = await input.rpc({
          id: `${HERDR_SUBAGENT_METADATA_SOURCE}:tab-rename:${input.seq}`,
          method: "tab.rename",
          params: {
            tab_id: input.tabId,
            label: input.titles.tabLabel,
          },
        });
        if (renameResp && !("error" in renameResp && renameResp.error)) {
          tabRenamed = true;
          appliedTabLabel = input.titles.tabLabel;
        }
      } else {
        appliedTabLabel = currentLabel;
      }
    }
  }

  if (input.paneId) {
    await input.rpc({
      id: `${HERDR_SUBAGENT_METADATA_SOURCE}:pane-meta:${input.seq}`,
      method: "pane.report_metadata",
      params: {
        pane_id: input.paneId,
        source: HERDR_SUBAGENT_METADATA_SOURCE,
        applies_to_source: HERDR_PI_SOURCE,
        display_agent: input.titles.displayAgent,
        title: input.titles.paneTitle,
        seq: input.seq,
      },
    });
  }

  return {
    tabRenamed,
    userRenamed,
    ...(appliedTabLabel !== undefined ? { appliedTabLabel } : {}),
  };
}
