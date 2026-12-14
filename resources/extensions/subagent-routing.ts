import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// A match adds guidance, never authorization or a tool invocation.
const delegationCue = /\b(?:sub[ -]?agents?|delegat(?:e|ing|ion)|(?:use|spawn|launch|run|create|ask|send)\s+(?:(?:a|an|the|some|multiple|parallel|\d+)\s+)*(?:agents?|scouts?|workers?|reviewers?|researchers?))\b/i;

export default function subagentRouting(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user" || !delegationCue.test(event.prompt)) return;

    const { selectedTools, hiddenTools, sections } = event.systemPromptOptions;
    const visible = (name: string) => selectedTools.includes(name) && !hiddenTools.includes(name);
    if (!visible("subagent") && !visible("subagents_enable")) return;

    sections.subagent_routing = [
      "Only for an authorized request to delegate work, not questions about agents or requests to configure them:",
      "Call subagent first. If unavailable, call subagents_enable first, then subagent on the next request.",
      "Use built-ins: scout for recon, worker for implementation, reviewer for review, researcher for research.",
      "Do not do the delegated work first or search docs, files or config to discover tools unless activation or launch fails.",
      "Creating an agent for a task means launching it. Only write agent definitions when explicitly asked for a persistent profile.",
    ].join(" ");
  });
}
