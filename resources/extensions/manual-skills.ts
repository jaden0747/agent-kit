import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function manualSkills(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    const { systemPromptOptions } = event;
    // Advertise only Graphify so Pi can select it on demand. Keep other skills manual.
    systemPromptOptions.skills = systemPromptOptions.skills.filter(skill => skill.name === "graphify");

    if (event.messageType === "user" && event.prompt.startsWith('<skill name="') && event.prompt.includes("\n</skill>")) {
      systemPromptOptions.sections.loaded_skill =
        "The invoked skill's instructions are already included in this prompt. Don't reread its SKILL.md. Read referenced files or other skills only as needed.";
    }
  });
}
