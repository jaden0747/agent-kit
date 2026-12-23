import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { lazyTools } from "./lib/lazy-tools.ts";

export default function lazyLsp(pi: ExtensionAPI) {
  lazyTools(pi, "lsp_enable", [
    "lsp_diagnostics", "lsp_hover", "lsp_definition", "lsp_references",
    "lsp_document_symbols", "lsp_workspace_symbols", "lsp_more",
  ], "LSP", "Enable diagnostics, hover, definitions, references and symbol search for this session. Available next request.");
}
