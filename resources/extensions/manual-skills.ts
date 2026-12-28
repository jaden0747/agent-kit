import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isChildSession } from "./lib/child-compaction.ts";

export default function manualSkills(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    const { systemPromptOptions } = event;
    systemPromptOptions.skills = isChildSession() && pi.getActiveTools().includes("graphify_overview")
      ? systemPromptOptions.skills.filter(skill => skill.name === "graphify") : [];

    if (event.messageType === "user" && event.prompt.startsWith('<skill name="') && event.prompt.includes("\n</skill>")) {
      systemPromptOptions.sections.loaded_skill =
        "The invoked skill's instructions are already included in this prompt. Don't reread its SKILL.md. Read referenced files or other skills only as needed.";
    }
  });
}
