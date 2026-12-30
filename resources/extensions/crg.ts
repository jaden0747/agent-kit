import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isChildSession } from "./lib/child-compaction.ts";
import { navigationChildRole, maintenanceWarning } from "./lib/navigation-runtime.ts";
import {
  classifyNavigationError, ensureFresh, getProviderCooldown, isProviderBypassed,
  recordPendingFailure, recordProviderFailure, rootSessionKey,
} from "./lib/navigation-state.ts";
import type { CooldownEntry } from "./lib/navigation-state.ts";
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
          const result = (text: string, details: object = {}) => ({
            content: [{ type: "text" as const, text }], details: { op, ...details },
          });
          const failed = (text: string) =>
            /^(?:No existing CRG index|Refusing to use unsafe CRG path|CRG \S+ failed:|CRG build (?:produced|did not create))/.test(text);
          const { guard } = options;
          if (guard) {
            const sessionKey = rootSessionKey(ctx.sessionManager?.getSessionId?.(),
              process.env.PI_SUBAGENT_PARENT_SESSION ?? ctx.sessionManager?.getHeader?.()?.parentSession);
            if (isProviderBypassed(ctx.cwd, sessionKey, "crg")) {
              return result("code-review-graph is bypassed for this session. Continue with standard search, read, and LSP tools.", { bypassed: true });
            }
            const closeChildFailure = (kind: CooldownEntry["kind"], message: string) => {
              const agent = navigationChildRole(ctx, pi);
              if (agent === "maintainer") return result(maintenanceWarning("crg", message), { unavailable: true, kind });
              try { recordPendingFailure(ctx.cwd, sessionKey, "crg", kind, message, agent); }
              catch { /* A cache write failure must not prevent the child from closing. */ }
              queueMicrotask(() => {
                try { ctx.abort?.(); } catch { /* Still request shutdown. */ }
                try { ctx.shutdown?.(); } catch { /* Already closing. */ }
              });
              return result(`[navigation-closed:crg] code-review-graph unavailable (${kind}): ${message}. Closing subagent so the orchestrator can report this to the user.`,
                { failed: true, closed: true, kind });
            };
            const cd = getProviderCooldown(ctx.cwd, sessionKey, "crg");
            if (cd) return closeChildFailure(cd.kind, cd.reason);
            try {
              await guard(ctx.cwd, "crg", readOnly, { sessionKey });
              const text = await runCrgOperation(op, params, ctx.cwd, options.run, { readOnly: true });
              if (failed(text) || text.startsWith(`[crg ${op} · commit-freshness: stale]`)
                || text.startsWith(`[crg ${op} · commit-freshness: incomplete]`)) throw new Error(text);
              return result(text);
            } catch (error) {
              const classified = classifyNavigationError(error, "crg");
              const kind = classified.kind === "env" ? "env" : classified.kind === "timeout" ? "timeout" : "repair";
              if (classified.kind !== "read_only") {
                try { recordProviderFailure(ctx.cwd, sessionKey, "crg", kind, classified.message); }
                catch { /* Still close the child. */ }
              }
              return closeChildFailure(kind, classified.message);
            }
          }
          try {
            const text = await runCrgOperation(op, params, ctx.cwd, options.run, { readOnly });
            return result(text, failed(text) ? { failed: true } : undefined);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return result(`CRG ${op} failed: ${message}`, { failed: true });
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
