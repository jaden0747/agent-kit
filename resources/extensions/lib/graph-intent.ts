export const graphIntentCue = /\b(impact|blast radius|dependencies|dependents|depends? on|dependency (graph|discovery|chain|map)|cross[- ]module|across modules)\b/i;

const overviewCue = /\b(architecture|onboarding|overview|docs|documentation|(?:explain|understand|walk me through) (?:how )?(?:the |this |our )?(?:repo(?:sitory)?|codebase|system|project|modules?|application|app|service))\b/i;
const changeCue = /\b(refactor(?:s|ing)?|review(?:s|ing)?|callers?|callees?|call chains?)\b/i;

export function graphRoute(prompt: string, crg: string, hasGraph: () => boolean) {
  const change = crg && (graphIntentCue.test(prompt) || changeCue.test(prompt));
  const overview = overviewCue.test(prompt) && !prompt.includes("--no-graphify") && hasGraph();
  if (!change && !overview) return "";
  return [
    change && `Prefer ${crg} for callers, dependencies and impact before grep.`,
    overview && "For context, consult Graphify (graphify-out/GRAPH_REPORT.md or scoped graphify-out/graph.json) only if usable.",
    change && overview && "Use both only for distinct gaps.",
  ].filter(Boolean).join(" ");
}
