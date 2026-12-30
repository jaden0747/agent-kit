import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, parseFrontmatter, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasModelFlag, resolveRoleModel, type RoleSettings } from "./lib/hc-role-model.ts";

function roleDefaults(ctx: ExtensionContext, role: string) {
  const roots = [getAgentDir()];
  if (ctx.isProjectTrusted()) roots.unshift(join(ctx.cwd, ".pi"));
  for (const root of roots) {
    const file = join(root, "agents", `${role}.md`);
    if (existsSync(file)) return parseFrontmatter(readFileSync(file, "utf8")).frontmatter;
  }
  return {};
}

export default function hcRoleModel(pi: ExtensionAPI) {
  const role = process.env.KIT_HC_ROLE;
  if (process.env.KIT_HC_CHILD !== "1" || !role || !/^[a-z0-9-]+$/.test(role) || hasModelFlag(process.argv)) return;

  // Pi can defer shutdown until after the initial prompt. Never send that prompt on the default model.
  let ready = false;
  pi.on("input", () => ready ? undefined : { action: "handled" });
  pi.on("session_start", async (_event, ctx) => {
    ready = false;
    try {
      const { model, thinking } = resolveRoleModel(
        role, pi.getSettings() as RoleSettings, roleDefaults(ctx, role), ctx.modelRegistry.getAll(),
      );
      const level = thinking ?? pi.getThinkingLevel();
      if (!await pi.setModel(model)) throw new Error(`Cannot select ${model.provider}/${model.id}. Check provider authentication.`);
      pi.setThinkingLevel(level);
      ready = true;
    } catch (error) {
      ctx.ui.notify(`Herdr ${role}: ${error instanceof Error ? error.message : String(error)}`, "error");
      ctx.shutdown();
    }
  });
}
