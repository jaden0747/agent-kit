export const graphIntentCue = /\b(impact|blast radius|dependencies|dependents|depends? on|dependency (graph|discovery|chain|map)|cross[- ]module|across modules)\b/i;

const overviewCue = /\b(architecture|onboarding|overview|docs|documentation|(?:explain|understand|walk me through) (?:how )?(?:the |this |our )?(?:repo(?:sitory)?|codebase|system|project|modules?|application|app|service))\b/i;
const changeCue = /\b(refactor(?:s|ing)?|review(?:s|ing)?|callers?|callees?|call chains?|called|call sites?)\b/i;

export function graphRoute(prompt: string, crg: string, hasGraph: () => boolean) {
  const change = crg && (graphIntentCue.test(prompt) || changeCue.test(prompt));
  const overview = overviewCue.test(prompt) && !prompt.includes("--no-graphify") && hasGraph();
  if (!change && !overview) return "";
  return [
    change && `Use ${crg} first for callers, dependencies and impact; do not start with grep.`,
    overview && "For architecture, start by reading the first 40 lines of the Graphify report graphify-out/GRAPH_REPORT.md (or query graphify-out/graph.json selectively if the report is missing).",
    change && overview && "Use both only for distinct gaps.",
  ].filter(Boolean).join(" ");
}
