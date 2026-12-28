export type NavigationMode = "auto" | "text" | "semantic" | "off";

const parentOmissions = new Set([
  "contact_supervisor", "subagent_schedule", "subagent_mission", "subagent_lane",
  "subagent_watchdog", "subagent_agent_edit", "subagent_refine", "subagent_worktree",
  "subagent_inspector", "subagent_project", "subagent_spawn_budget", "subagent_dismiss",
]);

export function mainTools(active: string[]): string[] {
  return active.filter(name => !parentOmissions.has(name) && !/^(lsp|graphify|crg)_/.test(name));
}

// Drop only Pi's redundant stock index, not custom tools or project instructions.
export function trimMainIndex(prompt: string): string {
  return prompt.replace(/^(<tools>\n(?:- (?:read|bash|powershell|edit|write|grep|find|ls|exec_command|write_stdin|apply_patch|lsp_\w+|render_widget): [^\n]+\n)+\nAdditional tools may be available\.\n<\/tools>)(?:\n\n|$)/m, "");
}

export const MAIN_ROUTING_POLICY =
  "Routing: simple tasks direct; web->researcher, discovery->scout, edits and LSP checks->worker, review and impact->reviewer, decisions->oracle. Pass leads; verify results.";

export const CHILD_ROUTING_POLICY =
  "Routing: child — use assigned tools only. If grep/find/ls are missing, use an available shell for search. Verify against source/tests.";

const MODE_GUIDANCE: Record<Exclude<NavigationMode, "off">, string> = {
  auto: "Nav: auto — LSP for types/defs/refs, text search for literals/paths, targeted reads.",
  text: "Nav: text — text search and targeted reads.",
  semantic: "Nav: semantic — prefer LSP; text search on gaps/failure.",
};

// Pi joins system prompt sections with "\n\n" (pi-ai getSystemMessageText), and
// pi-lsp-adapter appends its boilerplate as its own "\n\n" paragraph. Matching whole
// paragraphs keeps project prose that merely mentions these markers untouched.
const NATIVE_DOCS_PARAGRAPH_RE = /^<docs>\nPi documentation \(read only when the user asks about the harness itself[\s\S]*\n<\/docs>$/;
const LSP_ADAPTER_PARAGRAPH =
  "LSP integration: read-only LSP tools are available for diagnostics, hover/type info, definitions, references, document symbols, and workspace symbol search. Prefer these tools when semantic code understanding would reduce guesswork; they use 1-based line/column inputs and do not mutate files. For hover, definition, and references, place the column on the identifier token itself. When an LSP result says \"More available\" and includes a resultId, use lsp_more only if you need the next sequential page; re-run the original LSP query if the resultId is missing or expired.";

function isGeneratedParagraph(paragraph: string): boolean {
  return paragraph === LSP_ADAPTER_PARAGRAPH || NATIVE_DOCS_PARAGRAPH_RE.test(paragraph);
}

export function trimSystemPrompt(systemPrompt: string | undefined): string {
  const prompt = systemPrompt ?? "";
  const paragraphs = prompt.split("\n\n");
  const kept = paragraphs.filter(paragraph => !isGeneratedParagraph(paragraph));
  return kept.length === paragraphs.length ? prompt : kept.join("\n\n");
}

export function navigationPolicy(child: boolean, mode: NavigationMode = "auto"): string {
  if (!child) return MAIN_ROUTING_POLICY;
  if (mode === "off") return CHILD_ROUTING_POLICY;
  return `${CHILD_ROUTING_POLICY}\n${MODE_GUIDANCE[mode]}`;
}
