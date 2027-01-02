import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { basename } from "node:path";
import { isChildSession } from "./lib/child-compaction.ts";
import { fittedAskTextOf, type ArmedAsk } from "./lib/diff/ask.ts";
import {
  defaultGitRunner,
  detectRepoRoot,
  fetchFileHunks,
  fetchWorkingDiff,
  normalizeRepoRelativePath,
  snapshotDirtyPaths,
  type DiffSnapshot,
  type GitRunner,
} from "./lib/diff/git.ts";
import { DiffOverlay, type DiffOverlayResult } from "./lib/diff/overlay.ts";
import {
  defaultDiffPrefsPath,
  getRepoBaseMode,
  isDiffBaseMode,
  saveRepoBaseMode,
  type DiffBaseMode,
} from "./lib/diff/prefs.ts";
import { extractApplyPatchPaths, extractTurnDiffs } from "./lib/diff/turns.ts";
import { sanitizeInlineText } from "./lib/terminal-text.ts";

const STATUS_KEY = "diff-armed";
const SUBCOMMANDS: readonly { value: string; description: string }[] = [
  { value: "session", description: "Compare session edits vs HEAD" },
  { value: "head", description: "Compare all uncommitted changes vs HEAD" },
  { value: "branch", description: "Compare against merge-base with default branch" },
  { value: "status", description: "Show current diff summary and armed file" },
  { value: "clear", description: "Disarm any file diff attached for the next prompt" },
];

export interface DiffExtensionDeps {
  runner?: GitRunner;
  prefsPath?: () => string;
  now?: () => number;
}

function parseSessionStartMs(ctx: ExtensionContext, fallbackMs: number): number {
  try {
    const raw = ctx.sessionManager.getHeader()?.timestamp;
    if (typeof raw === "string") {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  } catch {
    // Fall back to current timestamp.
  }
  return fallbackMs;
}

function formatTextSummary(snapshot: DiffSnapshot, armed?: ArmedAsk): string {
  const lines: string[] = [
    `Diff (${snapshot.repoName} · ${snapshot.baseLabel}): +${snapshot.totalAdded} -${snapshot.totalRemoved} · ${snapshot.files.length} file(s)`,
  ];
  if (snapshot.error) {
    lines.push(`Error: ${snapshot.error}`);
  } else if (snapshot.files.length === 0) {
    lines.push("Working tree is clean.");
  } else {
    for (const file of snapshot.files.slice(0, 30)) {
      const stats = file.binary ? "binary" : `+${file.added} -${file.removed}`;
      const tags: string[] = [];
      if (file.preSession) tags.push("pre-session");
      if (file.category !== "source") tags.push(file.category);
      const suffix = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
      lines.push(`  ${file.status} ${file.path} (${stats})${suffix}`);
    }
    if (snapshot.files.length > 30) {
      lines.push(`  ... and ${snapshot.files.length - 30} more file(s)`);
    }
  }
  if (armed) {
    lines.push(`Armed for next prompt: ${armed.path} (${armed.lineCount} lines)`);
  }
  return lines.join("\n");
}

function extractRawTouchedPaths(toolName: string, input: Record<string, unknown>): string[] {
  const rawPaths: string[] = [];
  if (toolName === "apply_patch") {
    const patchPayload =
      typeof input.patch === "string"
        ? input.patch
        : typeof input.input === "string"
          ? input.input
          : undefined;
    if (patchPayload) {
      rawPaths.push(...extractApplyPatchPaths(patchPayload));
    }
  }
  const direct =
    typeof input.path === "string"
      ? input.path
      : typeof input.file_path === "string"
        ? input.file_path
        : undefined;
  if (direct) rawPaths.push(direct);
  return rawPaths;
}

export function createDiffExtension(deps: DiffExtensionDeps = {}) {
  return function diffExtension(pi: ExtensionAPI): void {
    if (isChildSession()) return;

    const runner = deps.runner ?? defaultGitRunner;
    const prefsPath = deps.prefsPath ?? (() => defaultDiffPrefsPath(getAgentDir()));
    const now = deps.now ?? (() => Date.now());

    let sessionStartMs = now();
    let activeRepoRoot: string | undefined;
    let activeCtx: ExtensionContext | undefined;
    let armedAsk: ArmedAsk | undefined;
    let overlayOpen = false;
    let sessionTouchedPaths = new Set<string>();
    let pendingTouchedPaths: Array<{ raw: string; cwd?: string }> = [];
    let preSessionPaths = new Set<string>();
    let baselineToken = 0;

    const flushPendingTouched = (repoRoot: string): void => {
      if (pendingTouchedPaths.length === 0) return;
      for (const item of pendingTouchedPaths) {
        const rel = normalizeRepoRelativePath(item.raw, repoRoot, item.cwd);
        if (rel) sessionTouchedPaths.add(rel);
      }
      pendingTouchedPaths = [];
    };

    const syncStatus = (ctx: ExtensionContext | undefined): void => {
      if (!ctx || ctx.mode !== "tui" || typeof ctx.ui?.setStatus !== "function") return;
      if (!armedAsk) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        return;
      }
      const label = sanitizeInlineText(basename(armedAsk.path) || armedAsk.path);
      ctx.ui.setStatus(STATUS_KEY, `★ diff:${label}`);
    };

    const disarm = (ctx?: ExtensionContext): void => {
      armedAsk = undefined;
      syncStatus(ctx ?? activeCtx);
    };

    const captureBaseline = (cwd: string): void => {
      const token = ++baselineToken;
      void detectRepoRoot(cwd, runner)
        .then(async (root) => {
          if (token !== baselineToken) return;
          activeRepoRoot = root;
          if (!root) return;
          flushPendingTouched(root);
          const dirty = await snapshotDirtyPaths(root, runner);
          if (token !== baselineToken) return;
          preSessionPaths = dirty;
        })
        .catch(() => {
          // Non-fatal: session-start mtime fallback still works.
        });
    };

    pi.on("session_start", (_event, ctx) => {
      activeCtx = ctx;
      sessionStartMs = parseSessionStartMs(ctx, now());
      sessionTouchedPaths = new Set();
      pendingTouchedPaths = [];
      preSessionPaths = new Set();
      activeRepoRoot = undefined;
      disarm(ctx);
      if (ctx.cwd) {
        captureBaseline(ctx.cwd);
      }
    });

    pi.on("session_shutdown", () => {
      baselineToken += 1;
      disarm(activeCtx);
      activeCtx = undefined;
      activeRepoRoot = undefined;
      sessionTouchedPaths.clear();
      pendingTouchedPaths = [];
      preSessionPaths.clear();
    });

    pi.on("tool_result", (event, ctx) => {
      if (event.isError) return;
      const toolName = String(event.toolName ?? "").toLowerCase();
      if (toolName !== "edit" && toolName !== "write" && toolName !== "apply_patch") return;
      const rawPaths = extractRawTouchedPaths(toolName, event.input ?? {});
      for (const raw of rawPaths) {
        if (activeRepoRoot) {
          const rel = normalizeRepoRelativePath(raw, activeRepoRoot, ctx.cwd);
          if (rel) sessionTouchedPaths.add(rel);
        } else {
          pendingTouchedPaths.push({ raw, cwd: ctx.cwd });
        }
      }
    });

    pi.on("before_agent_start", (event, ctx) => {
      if (event.messageType !== "user" || !armedAsk) return;
      const armed = armedAsk;
      disarm(ctx);
      const fitted = fittedAskTextOf(armed.text);
      if (!fitted) {
        ctx.ui?.notify?.(
          `Skipped armed diff of ${sanitizeInlineText(armed.path)}: diff exceeded prompt budget.`,
          "warning",
        );
        return;
      }
      return {
        message: {
          customType: "diff-ask",
          content: fitted,
          display: false,
        },
      };
    });

    const loadSnapshotForRepo = (repoRoot: string, base: DiffBaseMode): Promise<DiffSnapshot> =>
      fetchWorkingDiff(repoRoot, {
        base,
        sessionStartMs,
        sessionTouchedPaths,
        preSessionPaths,
        runner,
      });

    pi.registerCommand("diff", {
      description: "Inspect repository diffs and arm a file's hunks for your next prompt",
      getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
        const query = prefix.trim().toLowerCase();
        const matches = SUBCOMMANDS.filter((item) => !query || item.value.startsWith(query));
        if (matches.length === 0) return null;
        return matches.map((item) => ({
          value: item.value,
          label: item.value,
          description: item.description,
        }));
      },
      async handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
        activeCtx = ctx;
        const trimmed = args.trim().toLowerCase();

        if (trimmed === "clear" || trimmed === "disarm") {
          if (armedAsk) {
            const prevPath = armedAsk.path;
            disarm(ctx);
            ctx.ui.notify(`Disarmed diff of ${prevPath}.`, "info");
          } else {
            ctx.ui.notify("No diff is currently armed.", "info");
          }
          return;
        }

        const repoRoot = await detectRepoRoot(ctx.cwd, runner);
        if (!repoRoot) {
          ctx.ui.notify("Current directory is not inside a git repository.", "warning");
          return;
        }
        activeRepoRoot = repoRoot;
        flushPendingTouched(repoRoot);

        let base: DiffBaseMode = getRepoBaseMode(prefsPath(), repoRoot);
        if (trimmed && trimmed !== "status") {
          if (isDiffBaseMode(trimmed)) {
            base = trimmed;
            try {
              saveRepoBaseMode(prefsPath(), repoRoot, base);
            } catch {
              // Persist failure is non-fatal.
            }
          } else {
            ctx.ui.notify(
              `Unknown /diff argument "${args.trim()}". Use: session, head, branch, status, or clear.`,
              "warning",
            );
            return;
          }
        }

        const initialSnapshot = await loadSnapshotForRepo(repoRoot, base);

        if (trimmed === "status" || !ctx.hasUI) {
          ctx.ui.notify(formatTextSummary(initialSnapshot, armedAsk), initialSnapshot.error ? "warning" : "info");
          return;
        }

        if (overlayOpen) return;
        overlayOpen = true;
        try {
          const entries = ctx.sessionManager.getBranch();
          const turns = extractTurnDiffs(entries, repoRoot, undefined, ctx.cwd);

          const result = await ctx.ui.custom<DiffOverlayResult>(
            (tui, theme, keybindings, done) =>
              new DiffOverlay(tui, theme, keybindings, done, {
                initialSnapshot,
                turns,
                armedPath: armedAsk?.path,
                loadSnapshot: (nextBase) => loadSnapshotForRepo(repoRoot, nextBase),
                loadFileHunks: (snap, file) => fetchFileHunks(repoRoot, file, snap.baseRef, runner),
                onBaseChange: (nextBase) => {
                  try {
                    saveRepoBaseMode(prefsPath(), repoRoot, nextBase);
                  } catch {
                    // Non-fatal.
                  }
                },
                onDisarm: () => {
                  disarm(ctx);
                },
              }),
            {
              overlay: true,
              overlayOptions: { width: "86%", minWidth: 48, maxHeight: "86%", margin: 1 },
              blocked: { kind: "question", message: "Inspecting repository diff" },
            },
          );

          if (result && result.type === "arm") {
            armedAsk = result.ask;
            syncStatus(ctx);
            const isIdle = typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
            const timingNote = isIdle
              ? "for your next prompt."
              : "(attaches to your next new prompt once idle; queued steer/follow-up messages skip it).";
            ctx.ui.notify(
              `Armed diff of ${result.ask.path} (${result.ask.lineCount} lines) ${timingNote}`,
              "info",
            );
          }
        } finally {
          overlayOpen = false;
        }
      },
    });
  };
}

export default createDiffExtension();
