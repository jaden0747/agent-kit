import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { lazyTools } from "./lib/lazy-tools.ts";

export default function lazyOpenUI(pi: ExtensionAPI) {
  lazyTools(pi, "openui_enable", ["render_widget"], "OpenUI",
    "Enable interactive terminal dashboards, charts, diagrams and choices. Available next request.");
}
