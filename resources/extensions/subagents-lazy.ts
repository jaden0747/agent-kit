import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { lazyTools } from "./lib/lazy-tools.ts";

export default function lazySubagents(pi: ExtensionAPI) {
  // Leave supervisor communication and Pi's searchable tools independent.
  lazyTools(pi, "subagents_enable", [
    "subagent", "subagent_agents", "subagent_status", "subagent_steer",
    "subagent_resume", "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow",
  ], "pi-subagents", "Enable pi-subagents to launch and manage agents and workflows. Available next request.");
}
