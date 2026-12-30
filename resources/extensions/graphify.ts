import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isChildSession } from "./lib/child-compaction.ts";
import { navigationChildRole, maintenanceWarning } from "./lib/navigation-runtime.ts";
import {
  classifyNavigationError, ensureFresh, getProviderCooldown, isIndexFreshAsync, isProviderBypassed,
  recordPendingFailure, recordProviderFailure, resolveGitMetadataAsync, rootSessionKey, startBackgroundRepair,
} from "./lib/navigation-state.ts";
import type { CooldownEntry, isIndexFreshFast } from "./lib/navigation-state.ts";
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

export function createGraphifyExtension(options: {
  run: GraphifyRun;
  guard?: typeof ensureFresh;
  startBackgroundRepair?: typeof startBackgroundRepair;
  isIndexFreshFast?: typeof isIndexFreshFast;
  isIndexFreshAsync?: typeof isIndexFreshAsync;
  resolveGitMetadataAsync?: typeof resolveGitMetadataAsync;
}) {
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
          const result = (text: string, details: object = {}) => ({
            content: [{ type: "text" as const, text }], details: { op, ...details },
          });
          const failed = (text: string) =>
            /^(?:No existing Graphify index|Refusing to use unsafe Graphify path|Graphify \S+ failed:|Graphify build (?:produced|did not create))/.test(text);
          const { guard } = options;
          const resolveGitMeta = options.resolveGitMetadataAsync ?? resolveGitMetadataAsync;
          let launchMainFallback: (() => ReturnType<typeof result>) | undefined;
          if (guard) {
            const sessionKey = rootSessionKey(ctx.sessionManager?.getSessionId?.(),
              process.env.PI_SUBAGENT_PARENT_SESSION ?? ctx.sessionManager?.getHeader?.()?.parentSession);
            if (isProviderBypassed(ctx.cwd, sessionKey, "graphify")) {
              return result("Graphify is bypassed for this session. Continue with standard search, read, and LSP tools.", { bypassed: true });
            }
            if (isChildSession()) {
              const closeChildFailure = (kind: CooldownEntry["kind"], message: string) => {
                const agent = navigationChildRole(ctx, pi);
                if (agent === "maintainer") return result(maintenanceWarning("graphify", message), { unavailable: true, kind });
                try { recordPendingFailure(ctx.cwd, sessionKey, "graphify", kind, message, agent); }
                catch { /* A cache write failure must not prevent the child from closing. */ }
                queueMicrotask(() => {
                  try { ctx.abort?.(); } catch { /* Still request shutdown. */ }
                  try { ctx.shutdown?.(); } catch { /* Already closing. */ }
                });
                return result(`[navigation-closed:graphify] Graphify unavailable (${kind}): ${message}. Closing subagent so the orchestrator can report this to the user.`,
                  { failed: true, closed: true, kind });
              };
              const cd = getProviderCooldown(ctx.cwd, sessionKey, "graphify");
              if (cd) return closeChildFailure(cd.kind, cd.reason);
              try {
                await guard(ctx.cwd, "graphify", readOnly, { sessionKey });
                const gitMeta = await resolveGitMeta(ctx.cwd);
                const text = await runGraphifyOperation(op, params, ctx.cwd, options.run, { readOnly: true, ...gitMeta });
                if (failed(text) || text.startsWith(`[graphify ${op} · freshness: stale]`)) throw new Error(text);
                return result(text);
              } catch (error) {
                const classified = classifyNavigationError(error, "graphify");
                const kind = classified.kind === "env" ? "env" : classified.kind === "timeout" ? "timeout" : "repair";
                if (classified.kind !== "read_only") {
                  try { recordProviderFailure(ctx.cwd, sessionKey, "graphify", kind, classified.message); }
                  catch { /* Still close the child. */ }
                }
                return closeChildFailure(kind, classified.message);
              }
            }

            const cd = getProviderCooldown(ctx.cwd, sessionKey, "graphify");
            if (cd) {
              if (ctx.hasUI) ctx.ui?.notify?.(`Graphify unavailable (${cd.kind === "env" ? "environment/install error" : cd.kind}): ${cd.reason}. Reply "continue without graphify" or run /nav.`, "warning");
              return result(`Graphify is unavailable (${cd.reason}). Continue with standard search, read, and LSP tools, or run /nav retry graphify after fixing.`,
                { cooldown: true });
            }
            launchMainFallback = () => {
              if (readOnly) {
                return result("Graphify index is missing, stale, or unverified; refresh is disabled in read-only mode. Continue with standard search, read, and LSP tools.", { readOnly: true });
              }
              const bg = options.startBackgroundRepair ?? startBackgroundRepair;
              void bg(ctx.cwd, "graphify", {
                runGraphify: options.run,
                sessionKey,
                onComplete(outcome, error) {
                  if (outcome !== "failure" || !error) return;
                  const kind = error.kind === "env" ? "env" : error.kind === "timeout" ? "timeout" : "repair";
                  if (error.kind !== "read_only") {
                    try { recordProviderFailure(ctx.cwd, sessionKey, "graphify", kind, error.message); }
                    catch { /* Still notify the user. */ }
                  }
                  if (ctx.hasUI) ctx.ui?.notify?.(`Graphify background repair failed (${kind}): ${error.message}. Reply "continue without graphify" or run /nav.`, "warning");
                },
              });
              return result("Graphify index is updating in the background; continue this turn immediately with standard search, read, and LSP tools. Subsequent calls will use the fresh graph once ready.",
                { backgroundRepair: true });
            };
            const fresh = options.isIndexFreshAsync
              ? await options.isIndexFreshAsync(ctx.cwd, "graphify")
              : options.isIndexFreshFast
                ? options.isIndexFreshFast(ctx.cwd, "graphify")
                : await isIndexFreshAsync(ctx.cwd, "graphify");
            if (!fresh) return launchMainFallback();
          }
          try {
            const gitMeta = guard ? await resolveGitMeta(ctx.cwd) : undefined;
            const text = await runGraphifyOperation(op, params, ctx.cwd, options.run, { readOnly: readOnly || !!guard, ...gitMeta });
            if (launchMainFallback && text.startsWith(`[graphify ${op} · freshness: stale]`)) {
              return launchMainFallback();
            }
            return result(text, failed(text) ? { failed: true } : undefined);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return result(`Graphify ${op} failed: ${message}`, { failed: true });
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
