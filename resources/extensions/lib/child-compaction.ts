import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function isChildSession() {
  const env = process.env;
  return env.PI_SUBAGENT_CHILD === "1" || env.PI_SUBAGENTS_HERDR_BRIDGE === "1" || env.KIT_HC_CHILD === "1";
}

export function guardChildCompaction(pi: ExtensionAPI) {
  if (!isChildSession()) return false;
  pi.on("session_before_compact", event => {
    if (event.reason !== "manual") return { cancel: true };
  });
  return true;
}
