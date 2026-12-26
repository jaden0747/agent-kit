import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  applyHerdrSubagentTitles,
  buildSubagentDisplayTitles,
  extractFirstUserPromptFromEntries,
  isHerdrSubagentEnv,
  parseActiveAgentFromSystemPrompt,
  readSubagentStatusHint,
  sendHerdrSocketRequest,
  type HerdrRpcCall,
  type HerdrSubagentEnv,
} from "./lib/herdr-subagent-title.ts";

export interface HerdrSubagentTitleDeps {
  env?: HerdrSubagentEnv;
  rpc?: HerdrRpcCall;
  tmpdir?: string;
  getuid?: () => number;
  readFile?: (filePath: string) => string;
}

function safeSessionFile(ctx: ExtensionContext): string | undefined {
  try {
    const file = ctx.sessionManager?.getSessionFile?.();
    return typeof file === "string" && file.trim() ? file.trim() : undefined;
  } catch {
    return undefined;
  }
}

function safeSystemPrompt(ctx: ExtensionContext): string | undefined {
  try {
    const prompt = ctx.getSystemPrompt?.();
    return typeof prompt === "string" && prompt ? prompt : undefined;
  } catch {
    return undefined;
  }
}

function safeEntries(ctx: ExtensionContext): readonly unknown[] | undefined {
  try {
    const entries = ctx.sessionManager?.getEntries?.();
    return Array.isArray(entries) ? entries : undefined;
  } catch {
    return undefined;
  }
}

function safeSetTerminalTitle(ctx: ExtensionContext, title: string): void {
  try {
    const ui = ctx.ui as { setTitle?: (value: string) => void } | undefined;
    if (typeof ui?.setTitle === "function") {
      ui.setTitle(title);
    }
  } catch {
    // Ignore UI title errors if the session was replaced or closed.
  }
}

export function createHerdrSubagentTitleExtension(deps: HerdrSubagentTitleDeps = {}) {
  return function herdrSubagentTitle(pi: ExtensionAPI): void {
    const env = deps.env ?? (process.env as HerdrSubagentEnv);
    if (!isHerdrSubagentEnv(env)) return;

    const socketPath = env.HERDR_SOCKET_PATH!.trim();
    const tabId = env.HERDR_TAB_ID!.trim();
    const paneId = env.HERDR_PANE_ID?.trim() || undefined;
    const herdrRunId = env.PI_SUBAGENTS_HERDR_RUN_ID?.trim() || undefined;
    const rpc: HerdrRpcCall = deps.rpc ?? ((request) => sendHerdrSocketRequest(socketPath, request));

    let tuiActive = false;
    let capturedPrompt: string | undefined;
    let capturedAgentKind: string | undefined;
    let lastAppliedKey: string | undefined;
    let lastAppliedTabLabel: string | undefined;
    let userRenamed = false;
    let seq = Date.now() * 1000;
    let chain: Promise<void> = Promise.resolve();

    function nextSeq(): number {
      seq += 1;
      return seq;
    }

    function scheduleSync(ctx: ExtensionContext): Promise<void> {
      if (!tuiActive) return chain;

      const sessionFile = safeSessionFile(ctx);
      const hint = readSubagentStatusHint(herdrRunId, sessionFile, {
        env,
        ...(deps.tmpdir !== undefined ? { tmpdir: deps.tmpdir } : {}),
        ...(deps.getuid !== undefined ? { getuid: deps.getuid } : {}),
        ...(deps.readFile !== undefined ? { readFile: deps.readFile } : {}),
      });

      const systemAgent = parseActiveAgentFromSystemPrompt(safeSystemPrompt(ctx));
      if (systemAgent) capturedAgentKind = systemAgent;
      const agentKind = capturedAgentKind ?? hint?.agent;

      const prompt = capturedPrompt ?? extractFirstUserPromptFromEntries(safeEntries(ctx));
      const titles = buildSubagentDisplayTitles({
        agentKind,
        label: hint?.label,
        sessionName: hint?.sessionName,
        prompt,
      });
      if (!titles) return chain;

      safeSetTerminalTitle(ctx, titles.terminalTitle);

      const key = `${titles.tabLabel}\0${titles.displayAgent}\0${titles.paneTitle}`;
      if (key === lastAppliedKey) return chain;
      lastAppliedKey = key;

      const currentSeq = nextSeq();
      chain = chain
        .then(async () => {
          const result = await applyHerdrSubagentTitles({
            tabId,
            paneId,
            titles,
            lastAppliedTabLabel,
            userRenamed,
            seq: currentSeq,
            rpc,
          });
          userRenamed = result.userRenamed;
          if (result.appliedTabLabel !== undefined) {
            lastAppliedTabLabel = result.appliedTabLabel;
          }
        })
        .catch(() => {
          // Never interrupt subagent execution if Herdr socket reporting fails.
        });
      return chain;
    }

    pi.on("session_start", async (_event, ctx) => {
      tuiActive = ctx.mode === "tui";
      if (!tuiActive) return;
      capturedPrompt = undefined;
      capturedAgentKind = undefined;
      lastAppliedKey = undefined;
      await scheduleSync(ctx);
    });

    pi.on("before_agent_start", (event) => {
      if (!tuiActive) return;
      if (!capturedPrompt && event.messageType === "user" && typeof event.prompt === "string" && event.prompt.trim()) {
        capturedPrompt = event.prompt;
      }
      const promptAgent = parseActiveAgentFromSystemPrompt(event.systemPrompt);
      if (promptAgent) capturedAgentKind = promptAgent;
    });

    pi.on("agent_start", async (_event, ctx) => {
      if (!tuiActive) return;
      await scheduleSync(ctx);
    });
  };
}

export default createHerdrSubagentTitleExtension();
