import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export function lazyTools(pi: ExtensionAPI, loader: string, tools: string[], label: string, description: string) {
  // Defer whichever subset of tools is currently active, and only ever re-enable that exact subset.
  let deferredTools: string[] = [];
  let enabledTools: string[] = [];
  let enabled = false;
  function reconcile() {
    const active = pi.getActiveTools();
    const present = tools.filter(name => active.includes(name));
    if (deferredTools.length > 0 && present.length === 0 && active.includes(loader)) return;
    deferredTools = [];
    if (present.length === 0 || enabled) {
      if (active.includes(loader)) pi.setActiveTools(active.filter(name => name !== loader));
      return;
    }
    if (!active.includes(loader)) return;
    pi.setActiveTools([...active.filter(name => name !== loader && !present.includes(name)), loader]);
    if (pi.getActiveTools().includes(loader)) {
      deferredTools = present;
    } else {
      pi.setActiveTools(active);
    }
  }
  pi.on("session_start", () => {
    const resetTools = enabled ? enabledTools : [];
    enabled = false;
    deferredTools = [];
    enabledTools = [];
    const active = pi.getActiveTools();
    if (resetTools.length > 0 && resetTools.every(name => active.includes(name)) && !active.includes(loader))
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
      const target = enabledTools.length > 0 ? enabledTools : tools;
      if (target.length > 0 && target.every(name => active.includes(name))) {
        deferredTools = [];
        if (active.includes(loader)) {
          pi.setActiveTools(active.filter(name => name !== loader));
          enabled = true;
          enabledTools = target;
        }
        return { content: [{ type: "text", text: `${label} already enabled.` }], details: { enabled: target } };
      }
      if (deferredTools.length === 0 || !active.includes(loader) || deferredTools.some(name => active.includes(name))) {
        deferredTools = [];
        throw new Error(`${label} tools are unavailable or restricted.`);
      }
      const toEnable = deferredTools;
      deferredTools = [];
      pi.setActiveTools([...active.filter(name => name !== loader), ...toEnable]);
      if (!toEnable.every(name => pi.getActiveTools().includes(name))) throw new Error(`${label} activation restricted.`);
      enabled = true;
      enabledTools = toEnable;
      return { content: [{ type: "text", text: `${label} enabled.` }], details: { enabled: toEnable } };
    },
  });
}
