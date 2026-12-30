import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isChildSession } from "./lib/child-compaction.ts";

const shellTools = ["bash", "powershell", "exec_command", "shell_command"];
const validTerminalId = /^[A-Za-z0-9_.-]+$/;

function getHerdrTerminalId(): string | undefined {
  const id = process.env.HC_TERMINAL_ID?.trim();
  return id && validTerminalId.test(id) ? id : undefined;
}

export default function subagentRouting(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user" || isChildSession()) return;

    const options = event.systemPromptOptions;
    const { selectedTools, hiddenTools, sections } = options;
    const setTransport = (guidance: string) => {
      // A preceding extension can replace the whole prompt; Pi then ignores sections.
      if (options.forceSystemPrompt !== undefined)
        return { systemPrompt: `${options.forceSystemPrompt}\n\n${guidance}` };
      sections.subagent_routing = guidance;
    };
    const visible = (name: string) => selectedTools.includes(name) && !hiddenTools.includes(name);
    const hasSubagent = visible("subagent");
    const hasShell = shellTools.some(visible);
    const hcId = getHerdrTerminalId();

    if (hcId && hasShell) {
      const isWin = process.platform === "win32";
      return setTransport([
        `Subagent transport when delegation is authorized: Herdr Core (terminal ${hcId}). Launch helpers via hc so they appear in the Herdr side panel under ${hcId}.`,
        ...(isWin
          ? [
              "On native Windows, skip sh templates. Use hc run --bg --name <name> --cwd <cwd> powershell.exe -NoProfile -Command <script>. In the script set $env:KIT_HC_CHILD='1'; $env:KIT_HC_ROLE='<role>', then launch interactive pi --no-session --exclude-tools 'subagent*,contact_supervisor,openui*,render_widget' -- <task>. Quote the task as a literal PowerShell argument; never interpolate it as code.",
              `For scouts and reviewers also exclude edit,write,apply_patch. Tell the child to report back with hc send ${hcId} '<summary>' when done or stuck.`,
              "Always use --bg. Wait with one hc wait --children all (or any) per tool call; never sleep or poll in a loop. If wait returns startup idle (turn 0) before the child starts, check hc ls --table or wait once more; if it returns reason=message, end the tool call to receive the report, or inspect with hc read <name> --lines 100.",
            ]
          : [
              `Check hc templates first (scout, worker, reviewer). Launch with: hc run --bg --name <name> --cwd <cwd> <template> "<task>". In the task, prohibit nested subagents and ask the child to report back with hc send ${hcId} '<summary>' when done or stuck.`,
              "Without a matching template, use: hc run --bg --name <name> --cwd <cwd> env KIT_HC_CHILD=1 KIT_HC_ROLE=<role> pi --no-session --exclude-tools 'subagent*,contact_supervisor,openui*,render_widget' -- \"<task>\". Also exclude edit,write,apply_patch for read-only helpers.",
              "Always use --bg and verify first_message.sent on template launches. Wait with one hc wait --children all (or any) per tool call; never sleep or poll in a loop. If wait returns reason=message, end the tool call to receive the report, or inspect with hc read <name> --lines 100.",
            ]),
        "Keep finished helpers visible in the Herdr side panel unless asked to clean them up (hc kill <t>, hc rm <t>).",
        ...(hasSubagent
          ? ["Only use pi-subagents (subagent) if the user explicitly asks for pi-subagents or antigravity-agent, or when a role needs parent-model inheritance (inherit/unset), provider-specific overrides (agentOverridesByProvider), or fork context (defaultContext: fork). Omit model unless the user explicitly requests an override."]
          : []),
      ].join(" "));
    }

    if (!hasSubagent) return;

    return setTransport(
      "Subagent transport: when delegation is authorized, call subagent directly (write agent definitions only for a persistent profile). Omit model unless the user explicitly requests an override.",
    );
  });
}
