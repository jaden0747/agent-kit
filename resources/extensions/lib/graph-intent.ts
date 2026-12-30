import { runGraphifyOperation } from "./graphify.ts";

export const skipGraphify = /--no-graphify|\b(?:without(?: using)?|skip|avoid|do not use|don't use|no) graphify\b/i;
export const skipCrg = /--no-crg\b(?!-)|\b(?:without(?: using)?|skip|avoid|do not use|don't use|no) crg\b/i;
export function skipAutomaticTools(prompt: string): boolean {
  const instructions = prompt.replace(/"[^"\r\n]*"|`[^`\r\n]*`|(?<!\w)'[^'\r\n]*'(?!\w)|“[^”\r\n]*”|‘[^’\r\n]*’/g, " ");
  return /\b(?:no (?:tool calls|tools)(?=[ \t]*(?:[.,;:!?\r\n]|$))|without (?:using )?(?:any )?tools\b|(?:do not|don't) (?:use|call) (?:any )?tools\b)/i.test(instructions);
}
export const hasShell = (tools: readonly string[]) => tools.some(t => ["bash", "exec_command", "shell_command", "powershell"].includes(t));

export function isGraphifyScout(tools: readonly string[], role: string): boolean {
  if (!tools.includes("read") || !tools.includes("graphify_overview")) return false;
  if (process.env.KIT_HC_ROLE) return process.env.KIT_HC_ROLE === "scout";
  // When placement metadata isn't ready, distinguish Scout from the read-only Oracle.
  return role === "scout" || (role === "subagent" && tools.includes("write") && !tools.includes("edit"));
}

export function wantsGraphOverview(tools: readonly string[], role: string, prompt: string): boolean {
  if (isGraphifyScout(tools, role)) return true;
  if (!tools.includes("read") || !tools.includes("graphify_overview")) return false;
  const assigned = process.env.KIT_HC_ROLE ?? role;
  const oracleProfile = assigned === "subagent" && hasShell(tools) && tools.includes("lsp_diagnostics")
    && !tools.includes("write") && !tools.includes("edit") && !tools.some(t => t.startsWith("crg_"));
  if (assigned !== "oracle" && !oracleProfile) return false;
  return /\b(?:architectur\w*|subsystems?|dependencies|relationships?|cross-module|fit together|codebase overview)\b/i.test(prompt);
}

const targetCue = /\b(?:find|locate) (?:the )?implementation of\s+|\b(?:search|scan|inspect|explore) (?:\w+ )*(?:repo(?:sitory)?|codebase|project|source|code) for\s+/i;
const locationCue = /\b(?:find|show|locate) where ([\w][\w -]{1,79}?) (?:is |are )?(?:implemented|defined|handled|configured|registered)\b/i;
// Literal lookups should not pay for repository-wide discovery.
const literalCue = /[`"“]|\b(?:exact(?:ly)?|literal|regex|grep)\b|(?:^|\s)(?:\.{0,2}\/|[\w.-]+\/)[\w.-]|(?:^|\s)[\w-]+\.(?:[a-z]\w{0,7})(?=$|[\s,):.])/i;

const relationshipCue = /\b(?:trace|find|explain|map|show) (?:the )?(?:connection|relationship|link)s? between `?[\w-]+`? and `?([\w-]+)`?(?=[\s.,?!;]|$)/i;

export function graphDiscovery(prompt: string, cwd?: string): { target?: string } | undefined {
  if (skipGraphify.test(prompt) || skipAutomaticTools(prompt)) return;
  // pi-subagents adds a destination path, not a literal search request.
  prompt = prompt.split(/\r?\n---\r?\n\*\*Output:\*\*\r?\nWrite your findings to exactly this path:/, 1)[0]
    .replace(/^Task:\s*/i, "");
  if (!prompt.trim() || /^(?:\/skill:|<skill name=")|^search the web\b/i.test(prompt)) return;
  const relationship = relationshipCue.exec(prompt);
  // Ignore workspace and citation metadata, but retain literal lookup exclusions.
  const scoped = cwd ? prompt.replaceAll(`at ${cwd}`, "at workspace").replaceAll(`in ${cwd}`, "in workspace") : prompt;
  // Later handoff prose often contains slash-separated lists (e.g. directories/modules).
  const first = scoped.split(/[.!?]\s+/, 1)[0];
  const entryPoint = /\bentry[ -]?points?\b/i.test(first);
  const intent = first.replace(relationshipCue, "")
    .replace(/\bexact (?:file )?paths?\b/gi, "");
  if (literalCue.test(intent)) return;
  if (relationship) return relationship[1].length <= 80 ? { target: relationship[1] } : {};
  const cue = targetCue.exec(prompt);
  const location = locationCue.exec(prompt);
  if (entryPoint && !cue && !location) return { target: "entry point" };
  // Every non-literal Scout task gets an overview. Cues only refine the optional search.
  const target = cue && prompt.slice(cue.index + cue[0].length)
    .split(/[.!?,;\n]|\s+(?:and|then|without|using)\s/i, 1)[0].trim().replace(/^(?:the|a|an)\s+/i, "");
  const concept = target || location?.[1];
  return concept && /^[\w][\w -]{1,79}$/.test(concept) ? { target: concept } : {};
}

export async function graphifyDiscoveryQuery(cwd: string, target?: string): Promise<string> {
  const op = target ? "search" : "overview";
  const text = await runGraphifyOperation(op, { query: target, limit: 6, maxChars: target ? 1800 : 4000 },
    cwd, undefined, { readOnly: true });
  if (!text.startsWith(`[graphify ${op} · freshness: `) || text.startsWith(`[graphify ${op} · freshness: stale]`)) {
    throw new Error(text.split("\n", 1)[0]);
  }
  return text;
}
