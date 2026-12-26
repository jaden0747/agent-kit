import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export function lazyTools(pi: ExtensionAPI, loader: string, tools: string[], label: string, description: string) {
  // Leave explicit tool subsets (including restricted workers) alone.
  let deferred = false;
  let enabled = false;
  function reconcile() {
    const active = pi.getActiveTools();
    const count = tools.filter(name => active.includes(name)).length;
    if (deferred && !count && active.includes(loader)) return;
    deferred = false;
    if (count !== tools.length || enabled) {
      if (active.includes(loader)) pi.setActiveTools(active.filter(name => name !== loader));
      return;
    }
    if (!active.includes(loader) && !enabled) return;
    pi.setActiveTools([...active.filter(name => name !== loader && !tools.includes(name)), loader]);
    deferred = pi.getActiveTools().includes(loader);
    if (!deferred) pi.setActiveTools(active);
  }
  pi.on("session_start", () => {
    const reset = enabled;
    enabled = false;
    deferred = false;
    const active = pi.getActiveTools();
    if (reset && tools.every(name => active.includes(name)) && !active.includes(loader))
      pi.setActiveTools([...active, loader]);
    reconcile();
  });
  // Child runtimes can reapply their tool allowlist after session_start.
  pi.on("before_agent_start", reconcile);

  pi.registerTool({
    name: loader,
    label: `Enable ${label}`,
    description,
    parameters: Type.Object({}),
    async execute() {
      const active = pi.getActiveTools();
      if (tools.every(name => active.includes(name))) {
        deferred = false;
        if (active.includes(loader)) {
          pi.setActiveTools(active.filter(name => name !== loader));
          enabled = true;
        }
        return { content: [{ type: "text", text: `${label} already enabled.` }], details: { enabled: tools } };
      }
      if (!deferred || !active.includes(loader) || tools.some(name => active.includes(name))) {
        deferred = false;
        throw new Error(`${label} tools are unavailable or restricted.`);
      }
      deferred = false;
      pi.setActiveTools([...active.filter(name => name !== loader), ...tools]);
      if (!tools.every(name => pi.getActiveTools().includes(name))) throw new Error(`${label} activation restricted.`);
      enabled = true;
      return { content: [{ type: "text", text: `${label} enabled.` }], details: { enabled: tools } };
    },
  });
}
