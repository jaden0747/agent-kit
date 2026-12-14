import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function manualSkills(pi: ExtensionAPI) {
  pi.on("before_agent_start", ({ systemPromptOptions }) => {
    // Keep /skill:name commands without advertising the catalog on every request.
    systemPromptOptions.skills = [];
  });
}
