import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

type Role = { model?: string; thinking?: string | false; defaultProvider?: string };
export type RoleSettings = {
  subagents?: {
    agentOverrides?: Record<string, Role>;
    agentOverridesByProvider?: Record<string, Record<string, Role>>;
    defaultModel?: string;
    defaultProvider?: string;
  };
};

export function hasModelFlag(args: string[]) {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--model" || arg.startsWith("--model=")) return true;
  }
  return false;
}

const levels: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function resolveRoleModel<T extends { provider: string; id: string }>(
  role: string, settings: RoleSettings, agent: Role, models: T[],
) {
  const config = settings.subagents;
  const override = config?.agentOverrides?.[role];
  const spec = (override?.model ?? agent.model ?? config?.defaultModel)?.trim();
  // Core launches via a daemon, not the live parent Pi session.
  const scoped = Object.values(config?.agentOverridesByProvider ?? {}).some(roles => roles[role]);
  if (!spec || spec === "inherit" || scoped) {
    throw new Error("Cannot determine the role model without the parent. Use native pi-subagents or pass --model.");
  }

  const suffix = levels.find(level => spec.endsWith(`:${level}`));
  const name = suffix ? spec.slice(0, -suffix.length - 1) : spec;
  const provider = override?.defaultProvider ?? agent.defaultProvider ?? config?.defaultProvider;
  const exact = models.find(model => `${model.provider}/${model.id}` === name);
  const matches = models.filter(model => model.id === name);
  const model = exact ?? (matches.length === 1 ? matches[0] : matches.find(m => m.provider === provider));
  if (!model) throw new Error(`Unknown or ambiguous model ${name}. Configure a provider/model ID.`);

  const value = suffix ?? override?.thinking ?? agent.thinking;
  // A false override clears the role's preset. Only "off" disables thinking.
  const thinking = levels.find(level => level === value);
  return { model, thinking };
}
