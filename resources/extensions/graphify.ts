import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ensureFresh } from "./lib/navigation-state.ts";
import {
  isGraphifyWriteDisabled,
  runGraphifyCli,
  runGraphifyOperation,
  type GraphifyOperation,
  type GraphifyRequest,
  type GraphifyRun,
} from "./lib/graphify.ts";
export { runGraphifyCli };

const LIMIT = Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: "Max items (default 10)." }));
const MAX_CHARS = Type.Optional(Type.Number({ minimum: 500, maximum: 20000, description: "Char budget (default 4000)." }));
const EXPAND = Type.Optional(Type.Boolean({ description: "Full JSON instead of compact lines." }));

export function createGraphifyExtension(options: { run: GraphifyRun; guard?: typeof ensureFresh }) {
  return function graphify(pi: ExtensionAPI) {
    let readOnly = false;
    pi.on("session_start", () => {
      readOnly = false;
    });
    pi.on("before_agent_start", (event) => {
      readOnly = isGraphifyWriteDisabled(event && "prompt" in event && typeof event.prompt === "string" ? event.prompt : "");
      return undefined;
    });

    const register = (
      name: string,
      label: string,
      description: string,
      parameters: ReturnType<typeof Type.Object>,
      op: GraphifyOperation,
    ) => {
      pi.registerTool({
        name,
        label,
        description,
        parameters,
        async execute(_toolCallId: string, params: GraphifyRequest, _signal, _onUpdate, ctx) {
          try {
            await options.guard?.(ctx.cwd, "graphify", readOnly);
            const text = await runGraphifyOperation(op, params, ctx.cwd, options.run, { readOnly: readOnly || !!options.guard });
            if (options.guard && text.startsWith(`[graphify ${op} · freshness: stale]`)) {
              throw new Error("The Graphify index became stale; retry to check recovery instructions.");
            }
            if (/^(?:No existing Graphify index|Refusing to use unsafe Graphify path|Graphify \S+ failed:|Graphify build (?:produced|did not create))/.test(text)) {
              return { content: [{ type: "text", text }], details: { op, failed: true } };
            }
            return { content: [{ type: "text", text }], details: { op } };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { content: [{ type: "text", text: `Graphify ${op} failed: ${message}` }], details: { op, failed: true } };
          }
        },
      });
    };

    register(
      "graphify_overview",
      "Graphify Overview",
      "Graph summary, top communities, and report excerpt.",
      Type.Object({
        limit: LIMIT,
        maxChars: MAX_CHARS,
        expand: EXPAND,
      }),
      "overview",
    );

    register(
      "graphify_search",
      "Graphify Search",
      "Search nodes in the Graphify graph.",
      Type.Object({
        query: Type.String({ description: "Search text." }),
        fileType: Type.Optional(Type.String({ description: "Filter by file_type (e.g. code, document, concept)." })),
        limit: LIMIT,
        maxChars: MAX_CHARS,
        expand: EXPAND,
      }),
      "search",
    );

    register(
      "graphify_neighbors",
      "Graphify Neighbors",
      "Inspect neighbors and hyperedges around a node.",
      Type.Object({
        target: Type.String({ description: "Node id or label." }),
        depth: Type.Optional(Type.Number({ minimum: 1, maximum: 3, description: "BFS depth (default 1)." })),
        limit: LIMIT,
        maxChars: MAX_CHARS,
        expand: EXPAND,
      }),
      "neighbors",
    );

    register(
      "graphify_path",
      "Graphify Path",
      "Find shortest undirected path between two nodes.",
      Type.Object({
        from: Type.String({ description: "Source node id or label." }),
        to: Type.String({ description: "Target node id or label." }),
        maxDepth: Type.Optional(Type.Number({ minimum: 1, maximum: 6, description: "Max hops (default 4)." })),
        maxChars: MAX_CHARS,
        expand: EXPAND,
      }),
      "path",
    );
  };
}

export default createGraphifyExtension({ run: runGraphifyCli, guard: ensureFresh });
