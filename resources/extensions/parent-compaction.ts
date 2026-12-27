import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function parentCompaction(pi: ExtensionAPI) {
  const env = process.env;
  if (env.PI_SUBAGENT_CHILD === "1" || env.PI_SUBAGENTS_HERDR_BRIDGE === "1" ||
      env.KIT_HC_CHILD === "1") return;
  // Installed beside extensions/ in Pi's agent directory; Pi resolves SDK imports.
  const entry = "../npm/node_modules/pi-prefix-cache-compaction/src/index.ts";
  const plugin = await import(entry);
  return plugin.default(pi);
}
