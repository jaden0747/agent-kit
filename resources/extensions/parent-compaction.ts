import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardChildCompaction } from "./lib/child-compaction.ts";

export default async function parentCompaction(pi: ExtensionAPI) {
  if (guardChildCompaction(pi)) return;
  // Installed beside extensions/ in Pi's agent directory; Pi resolves SDK imports.
  const entry = "../npm/node_modules/pi-prefix-cache-compaction/src/index.ts";
  const plugin = await import(entry);
  return plugin.default(pi);
}
