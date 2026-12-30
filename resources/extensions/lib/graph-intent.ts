import { homedir } from "node:os";
import { join } from "node:path";
import { runGraphifyOperation } from "./graphify.ts";

export const skipGraphify = /--no-graphify|\b(?:without(?: using)?|skip|avoid|do not use|don't use|no) graphify\b/i;
export const skipCrg = /--no-crg\b(?!-)|\b(?:without(?: using)?|skip|avoid|do not use|don't use|no) crg\b/i;
export const hasShell = (tools: string[]) => tools.some(t => ["bash", "exec_command", "shell_command", "powershell"].includes(t));

type Skill = { name: string; filePath: string };

export function isGraphifyScout(skills: Skill[], home = homedir()) {
  return process.env.KIT_HC_ROLE === "scout" ||
    skills.some(skill => skill.name === "graphify" && skill.filePath === join(home, ".agents", "skills", "graphify", "SKILL.md"));
}

const broadCue = /\b(?:architecture|onboarding|(?:repo(?:sitory)?|codebase|project) overview|how (?:the |this |our )?(?:repo(?:sitory)?|codebase|system|project|application|service) (?:works|fits together)|(?:explore|search|scan|inspect|map|look (?:in|through)|dig (?:into|through))\s+(?:(?:in|through|across|the|this|our|my|entire|whole|current|local)\s+)*(?:code\s*base|repo(?:sitory)?|project|source(?: code)?|code))\b/i;
const targetCue = /\b(?:find|locate) (?:the )?implementation of\s+|\b(?:search|scan|inspect|explore) (?:\w+ )*(?:repo(?:sitory)?|codebase|project|source|code) for\s+/i;
const locationCue = /\b(?:find|show|locate) where ([\w][\w -]{1,79}?) (?:is |are )?(?:implemented|defined|handled|configured|registered)\b/i;
// Literal lookups should not pay for repository-wide discovery.
const literalCue = /[`"“]|\b(?:exact(?:ly)?|literal|regex|grep)\b|(?:^|\s)(?:\.{0,2}\/|[\w.-]+\/)[\w.-]|(?:^|\s)[\w-]+\.(?:[a-z]\w{0,7})(?=$|[\s,):.])/i;

export function graphDiscovery(prompt: string): { target?: string } | undefined {
  if (/^(?:\/skill:|<skill name=")/.test(prompt) || skipGraphify.test(prompt) || literalCue.test(prompt)) return;
  const cue = targetCue.exec(prompt);
  const location = locationCue.exec(prompt);
  if (!cue && !location && !broadCue.test(prompt)) return;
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
