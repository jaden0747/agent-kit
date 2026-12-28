import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Kept for compatibility with existing settings; LSP tools now follow Pi's static startup allowlist.
export default function lazyLsp(_pi: ExtensionAPI) {}
