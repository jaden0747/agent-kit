import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isChildSession } from "./lib/child-compaction.ts";
import { ensureFresh } from "./lib/navigation-state.ts";
import { isCrgWriteDisabled, runCodeReviewGraph, runCrgOperation, type CrgOperation, type CrgRequest, type CrgRun } from "./lib/crg.ts";
export { runCodeReviewGraph };

const LIMIT = Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: "Max items (default 10)." }));
const MAX_CHARS = Type.Optional(Type.Number({ minimum: 500, maximum: 20000, description: "Char budget (default 4000)." }));
const EXPAND = Type.Optional(Type.Boolean({ description: "Full JSON instead of compact lines." }));

export function createCrgExtension(options: { run: CrgRun; guard?: typeof ensureFresh }) {
  return function crg(pi: ExtensionAPI) {
    if (!isChildSession()) return;

    let readOnly = false;
    pi.on("session_start", () => {
      readOnly = false;
    });
    pi.on("before_agent_start", (event) => {
      readOnly = isCrgWriteDisabled(event && "prompt" in event && typeof event.prompt === "string" ? event.prompt : "");
    });

    const register = (name: string, label: string, description: string, parameters: ReturnType<typeof Type.Object>, op: CrgOperation) => {
      pi.registerTool({
        name,
        label,
        description,
        parameters,
        async execute(_toolCallId: string, params: CrgRequest, _signal, _onUpdate, ctx) {
          try {
            await options.guard?.(ctx.cwd, "crg", readOnly);
            const text = await runCrgOperation(op, params, ctx.cwd, options.run, { readOnly: readOnly || !!options.guard });
            if (options.guard && (text.startsWith(`[crg ${op} · commit-freshness: stale]`) || text.startsWith(`[crg ${op} · commit-freshness: incomplete]`))) {
              throw new Error("The CRG index became stale or incomplete; retry to check recovery instructions.");
            }
            if (/^(?:No existing CRG index|Refusing to use unsafe CRG path|CRG \S+ failed:|CRG build (?:produced|did not create))/.test(text)) {
              return { content: [{ type: "text", text }], details: { op, failed: true } };
            }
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

    register("crg_search", "CRG Search", "Search symbols in CRG.", queryOf("Search text."), "search");
    register("crg_callers", "CRG Callers", "List symbol callers in CRG.", queryOf("Symbol name."), "callers");
    register("crg_callees", "CRG Callees", "List symbol callees in CRG.", queryOf("Symbol name."), "callees");
    register("crg_tests", "CRG Tests", "List covering tests in CRG.", queryOf("Symbol name."), "tests");
    register("crg_impact", "CRG Impact", "Impact of changed files in CRG.", Type.Object({
      files: Type.Optional(Type.Array(Type.String(), { maxItems: 50, description: "Files (auto-detected if omitted)." })),
      limit: LIMIT, maxChars: MAX_CHARS, expand: EXPAND,
    }), "impact");
    register("crg_architecture", "CRG Architecture", "Architecture overview from CRG.", Type.Object({
      maxChars: MAX_CHARS, expand: EXPAND,
    }), "architecture");
  };
}

export default createCrgExtension({ run: runCodeReviewGraph, guard: ensureFresh });
