import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { lazyTools } from "./lib/lazy-tools.ts";
import { runCodeReviewGraph, runCrgOperation, type CrgOperation, type CrgRequest, type CrgRun } from "./lib/crg.ts";
export { runCodeReviewGraph };

const LIMIT = Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: "Max compact items (default 10)." }));
const MAX_CHARS = Type.Optional(Type.Number({ minimum: 500, maximum: 20000, description: "Output character budget (default 4000)." }));
const EXPAND = Type.Optional(Type.Boolean({ description: "Return full JSON records within maxChars instead of compact lines." }));

export function createCrgExtension(options: { run: CrgRun }) {
  return function crgLazy(pi: ExtensionAPI) {
    lazyTools(pi, "crg_enable", [
      "crg_search", "crg_callers", "crg_callees", "crg_impact", "crg_tests", "crg_architecture",
    ], "CRG", "Enable read-only code-review-graph search, callers, callees, impact, tests and architecture for this session. Uses existing indexes only. Available next request.");

    const register = (name: string, label: string, description: string, parameters: ReturnType<typeof Type.Object>, op: CrgOperation) => {
      pi.registerTool({
        name,
        label,
        description,
        parameters,
        async execute(_toolCallId: string, params: CrgRequest, _signal, _onUpdate, ctx) {
          try {
            const text = await runCrgOperation(op, params, ctx.cwd, options.run);
            return { content: [{ type: "text", text }], details: { op } };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { content: [{ type: "text", text: `CRG ${op} failed: ${message}` }], details: { op, failed: true } };
          }
        },
      });
    };

    const queryOf = (description: string) => Type.Object({
      query: Type.String({ description }),
      limit: LIMIT, maxChars: MAX_CHARS, expand: EXPAND,
    });

    register("crg_search", "CRG Search", "Search the existing code-review-graph index for symbols.", queryOf("Search string."), "search");
    register("crg_callers", "CRG Callers", "List callers of a function/class in the existing code-review-graph index.", queryOf("Node name or qualified name."), "callers");
    register("crg_callees", "CRG Callees", "List callees of a function/class in the existing code-review-graph index.", queryOf("Node name or qualified name."), "callees");
    register("crg_tests", "CRG Tests", "List tests covering a function/class in the existing code-review-graph index.", queryOf("Node name or qualified name."), "tests");
    register("crg_impact", "CRG Impact", "Blast radius of changed files from the existing code-review-graph index.", Type.Object({
      files: Type.Optional(Type.Array(Type.String(), { maxItems: 50, description: "Changed files, max 50; auto-detected when omitted." })),
      limit: LIMIT, maxChars: MAX_CHARS, expand: EXPAND,
    }), "impact");
    register("crg_architecture", "CRG Architecture", "Architecture overview from the existing code-review-graph index.", Type.Object({
      maxChars: MAX_CHARS, expand: EXPAND,
    }), "architecture");
  };
}

export default createCrgExtension({ run: runCodeReviewGraph });
