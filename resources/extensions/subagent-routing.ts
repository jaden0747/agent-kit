import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { graphIntentCue } from "./lib/graph-intent.ts";

// A match adds guidance, never authorization or a tool invocation.
const delegationCue = /\b(?:sub[ -]?agents?|delegat(?:e|ing|ion)|(?:use|spawn|launch|run|create|ask|send)\s+(?:(?:a|an|the|some|multiple|parallel|several|few|two|three|four|five|herdr|\d+)\s+)*(?:agents?|scouts?|workers?|reviewers?|researchers?))\b/i;
const shellTools = ["bash", "powershell", "exec_command", "shell_command"];
const validTerminalId = /^[A-Za-z0-9_.-]+$/;

function getHerdrTerminalId(): string | undefined {
  const id = process.env.HC_TERMINAL_ID?.trim();
  return id && validTerminalId.test(id) ? id : undefined;
}

export default function subagentRouting(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user" || !delegationCue.test(event.prompt)) return;

    const { selectedTools, hiddenTools, sections } = event.systemPromptOptions;
    const visible = (name: string) => selectedTools.includes(name) && !hiddenTools.includes(name);
    const launch = visible("subagent") ? "subagent" : visible("subagents_enable") ? "subagents_enable then subagent" : undefined;
    const hasShell = shellTools.some(visible);
    const hcId = getHerdrTerminalId();
    const handoff = graphIntentCue.test(event.prompt) ? [
      "For cross-module work, pass each child a few relevant file, symbol and test leads already verified against source, including prior scout findings. Don't delay launch for a lookup.",
      "Tell children to verify leads against current source/tests without repeating discovery; use CRG only for gaps if their own tools permit it, otherwise use available search.",
    ] : [];

    if (hcId && hasShell) {
      const isWin = process.platform === "win32";
      sections.subagent_routing = [
        "Only for an authorized request to delegate work, not questions about agents or requests to configure them:",
        `You are inside Herdr Core (terminal ${hcId}). Launch subagents via hc so they appear in the Herdr side panel as helpers under ${hcId}.`,
        ...(isWin
          ? [
              "On native Windows, launch interactive pi directly (never pi -p, and skip hc templates which require sh on PATH):",
              `Scout: hc run --bg --name <name> --cwd <cwd> pi --no-session --thinking medium --exclude-tools edit,write,apply_patch,subagent,subagent_workflow "<task>. Read-only; no nested subagents. Report back with: hc send ${hcId} '<summary>' when done or stuck."`,
              `Reviewer: hc run --bg --name <name> --cwd <cwd> pi --no-session --thinking high --exclude-tools edit,write,apply_patch,subagent,subagent_workflow "<task>. Read-only review; no nested subagents. Report back with: hc send ${hcId} '<summary>' when done or stuck."`,
              `Worker: hc run --bg --name <name> --cwd <cwd> pi --no-session --exclude-tools subagent,subagent_workflow "<task>. No nested subagents. Report back with: hc send ${hcId} '<summary>' when done or stuck."`,
              "Always use --bg. Wait with one hc wait --children all (or any) per tool call; never sleep or poll in a loop. If wait returns startup idle (turn 0) before the child starts, check hc ls --table or wait once more; if it returns reason=message, end the tool call to receive the report, or inspect with hc read <name> --lines 100.",
            ]
          : [
              `Check hc templates first (scout, worker, reviewer). Launch with: hc run --bg --name <name> --cwd <cwd> <template> "<task>. No nested subagents. Report back with: hc send ${hcId} \\"<summary>\\" when done or stuck."`,
              "Without a matching template, run an interactive pi (never pi -p): hc run --bg --name <name> --cwd <cwd> pi --no-session \"<task>\".",
              "Always use --bg and verify first_message.sent on template launches. Wait with one hc wait --children all (or any) per tool call; never sleep or poll in a loop. If wait returns reason=message, end the tool call to receive the report, or inspect with hc read <name> --lines 100.",
            ]),
        "Do not do the delegated work first or search docs, files or config unless launch fails. Keep finished helpers visible in the Herdr side panel unless asked to clean them up (hc kill <t>, hc rm <t>).",
        ...handoff,
        ...(launch
          ? [`Only use pi-subagents (${launch}) if the user explicitly asks for pi-subagents or antigravity-agent.`]
          : []),
      ].join(" ");
      return;
    }

    if (!launch) return;

    sections.subagent_routing = [
      "Only for an authorized request to delegate work, not questions about agents or requests to configure them:",
      `Call ${launch} first.`,
      "Use built-ins: scout for recon, worker for implementation, reviewer for review, researcher for research.",
      "Do not do the delegated work first or search docs, files or config to discover tools unless launch fails.",
      ...handoff,
      "Creating an agent for a task means launching it. Only write agent definitions when explicitly asked for a persistent profile.",
    ].join(" ");
  });
}
