const parentOmissions = new Set([
  "contact_supervisor", "subagent_schedule", "subagent_mission", "subagent_lane",
  "subagent_watchdog", "subagent_agent_edit", "subagent_refine", "subagent_worktree",
  "subagent_inspector", "subagent_project", "subagent_spawn_budget", "subagent_dismiss",
]);

export function mainTools(active: string[]): string[] {
  return active.filter(name => !parentOmissions.has(name) && !/^(lsp|crg)_/.test(name));
}

// Drop only Pi's redundant stock index, not custom tools or project instructions.
export function trimMainIndex(prompt: string): string {
  return prompt.replace(/^(<tools>\n(?:- (?:read|bash|powershell|edit|write|grep|find|ls|exec_command|write_stdin|apply_patch|lsp_\w+|render_widget): [^\n]+\n)+\nAdditional tools may be available\.\n<\/tools>)(?:\n\n|$)/m, "");
}

export function graphWritesRestricted(task: string): boolean {
  // A repair request may quote a previous failed inspection. Keep all other restrictions.
  const repair = /\b(?:refresh|repair|update|rebuild) (?:the )?(?:crg|code-review-graph|graphify|graph index(?:es)?)\b/i;
  const request = repair.test(task)
    ? task
      .replace(/\bindex is missing, stale,? or unverified; refresh is disabled in read[- ]only mode\b/gi, "")
      .replace(/\b(?:was|were) (?:missing|stale|unverified)(?:[/, ]+(?:or )?(?:missing|stale|unverified))* in read[- ]only mode\b/gi, "")
    : task;
  return /\b(?:read[- ]only|no writes?|(?:don't|do not|never) (?:update|refresh|modify|build|index))\b/i.test(request);
}

export const MAIN_ROUTING_POLICY =
  "Routing: simple tasks direct; web->researcher, discovery->scout, edits and LSP checks->worker, review and impact->reviewer, decisions->oracle, graph index and language server setup/maintenance->maintainer. Pass leads; verify results. If a graph provider is unavailable, continue with permitted tools and report verification gaps.";

export const CHILD_ROUTING_POLICY =
  "Routing: child — use assigned tools only. If grep/find/ls are missing, use an available shell for search. Verify against source/tests.";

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

export function crgPriority(tools: readonly string[]): string {
  const queries = ["crg_callers", "crg_callees", "crg_impact", "crg_tests"].filter(t => tools.includes(t));
  return queries.length
    ? `For impact, dependencies, callers, callees or test coverage, run the relevant CRG queries FIRST (${queries.join(", ")}) before grep or shell searches. Verify results in source and tests.`
    : "";
}

export function navigationPolicy(child: boolean, tools: readonly string[] = []): string {
  if (!child) return MAIN_ROUTING_POLICY;
  const hasGraphify = tools.some(t => t.startsWith("graphify_"));
  const lsp = ["lsp_hover", "lsp_definition", "lsp_references"].filter(t => tools.includes(t));
  const guidance = [
    hasGraphify
      ? `Start broad or structural discovery with Graphify tools (${tools.filter(t => t.startsWith("graphify_")).join(", ")}) before shell searches, then verify leads in relevant docs, source, and tests.`
      : "For broad discovery, start verification with relevant project docs, then targeted source and tests.",
    lsp.length && `Use LSP for types/defs/refs FIRST (${lsp.join(", ")}). Locate the identifier with a numbered read or exact search; never guess its 1-based line and column. Call each relevant tool before broader searches. Check that the result names the intended symbol; correct misplaced positions and retry.`,
    tools.includes("lsp_diagnostics") && "After code edits, check diagnostics for changed files when supported.",
    crgPriority(tools),
    "Use text search for literals/paths, targeted reads, verification and gaps in tool results.",
  ].filter(Boolean);
  return `${CHILD_ROUTING_POLICY}\nNav: ${guidance.join(" ")}`;
}
