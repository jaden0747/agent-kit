import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { readJsonObject } from "./lib/atomic-json.ts";
import { isChildSession } from "./lib/child-compaction.ts";
import {
  archiveLayerFile,
  appendEntry,
  exceedsNudgeThreshold,
  globalLayerPath,
  layerForType,
  memoryRoot,
  NUDGE_THRESHOLD_BYTES,
  parseMemoryFile,
  projectKey,
  projectLayerPath,
  scanForSecrets,
} from "./lib/auto-memory.ts";
import type { MemoryEntry, MemoryLayer, MemoryType } from "./lib/auto-memory.ts";

// Auto-memory extension (plan.md): the `remember` tool plus the `/memory`
// command. Storage/routing lives in lib/auto-memory.ts. There is no
// auto-injection (decision 6): the tool description and `/memory status` are
// the discoverability mechanism.

const MEMORY_TYPES = ["pref", "feedback", "project", "ref"] as const;

/**
 * Runtime copy of the kit.json `memory` toggle (decision 11, review R4):
 * kit.json is repo-root-only and never synced, so planInstallChanges writes
 * this file under the agent dir. Mirrors the imageGeneration pattern in
 * lib/plan.mjs: written only when the manifest defines the toggle.
 */
const MEMORY_CONFIG_FILE = "memory-config.json";

function isMemoryType(value: string): value is MemoryType {
  return (MEMORY_TYPES as readonly string[]).includes(value);
}

/**
 * Fail-closed toggle consumption: missing file, unreadable JSON, or anything
 * but an explicit `true` leaves the extension unregistered — the same opt-in
 * semantics as herdr/rtk (absent → disabled).
 */
function memoryToggleEnabled(): boolean {
  try {
    return readJsonObject(join(getAgentDir(), MEMORY_CONFIG_FILE)).memory === true;
  } catch {
    return false;
  }
}

function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], details: { error: text }, isError: true };
}

interface LayerReport {
  label: string;
  path: string;
  exists: boolean;
  entries: number;
  bytes: number;
  lastDate: string | undefined;
  readError?: string;
}

function inspectLayer(label: string, path: string): LayerReport {
  if (!existsSync(path)) return { label, path, exists: false, entries: 0, bytes: 0, lastDate: undefined };
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (err) {
    // Kit precedent (workflow.ts "Omit unreadable notes"): report the layer as
    // unreadable in status rather than throwing out of /memory status.
    const message = err instanceof Error ? err.message : String(err);
    return { label, path, exists: true, entries: 0, bytes: 0, lastDate: undefined, readError: message };
  }
  const entries = parseMemoryFile(content);
  // Append order is normally chronological, but compaction rewrites may
  // reorder, so the newest date across entries is the stable answer.
  let lastDate: string | undefined;
  for (const entry of entries) if (lastDate === undefined || entry.date > lastDate) lastDate = entry.date;
  return { label, path, exists: true, entries: entries.length, bytes: Buffer.byteLength(content), lastDate };
}

function formatStatus(reports: readonly LayerReport[]): string {
  const lines = [
    `Auto-memory layers (soft nudge threshold ${NUDGE_THRESHOLD_BYTES} B; /memory compact rewrites, never deletes):`,
  ];
  for (const report of reports) {
    if (!report.exists) {
      lines.push(`- ${report.label}: ${report.path} — no file yet`);
      continue;
    }
    if (report.readError !== undefined) {
      lines.push(`- ${report.label}: ${report.path} — file exists but is unreadable (${report.readError})`);
      continue;
    }
    const size = exceedsNudgeThreshold(report.bytes)
      ? `${report.bytes} B — above nudge threshold, consider /memory compact`
      : `${report.bytes} B`;
    lines.push(
      `- ${report.label}: ${report.path} — ${report.entries} entries, ${size}, last entry ${report.lastDate ?? "unknown"}`,
    );
  }
  return lines.join("\n");
}

/**
 * /memory status covers only the two managed layers. workflow.ts's flat
 * memory/<sha256(cwd)>.txt notes co-tenancy in the same parent and are
 * deliberately out of scope (plan.md co-tenancy note).
 */
function statusReports(cwd: string): LayerReport[] {
  const root = memoryRoot(getAgentDir());
  const key = projectKey(cwd);
  return [
    inspectLayer("global", globalLayerPath(root)),
    inspectLayer(`project (${key})`, projectLayerPath(root, key)),
  ];
}

function compactionInstructions(layers: readonly string[]): string {
  return [
    "Memory compaction requested by the user via /memory compact. The original layer files were archived to memory/_archive/ before this turn, so rewriting is safe. The user can interrupt this turn to veto.",
    "Compact these auto-memory layer files, one at a time:",
    ...layers.map(path => `- ${path}`),
    "Phase 1 (Orient): Read each existing layer file listed above; skip any layer file that does not exist.",
    "Phase 2 (Consolidate): Merge duplicate and overlapping entries. Convert relative dates (\"yesterday\", \"last week\", \"recently\") to absolute ISO dates (`YYYY-MM-DD`, anchored to each entry's recorded date). Resolve contradictions by updating or deleting superseded or contradicted facts at the source rather than appending caveats.",
    "Phase 3 (Preserve & Format): Preserve every user-stated preference and correction (`pref`/`feedback` — merge or condense only, never drop). Keep every line concise and strictly in `- [YYYY-MM-DD][type] text` format with type one of `pref | feedback | project | ref`. Never store secrets.",
    "Phase 4 (Rewrite & Report): Rewrite each existing layer file wholly with your normal file tools, then report a brief summary of what was merged, updated, or pruned.",
  ].join("\n");
}

export default function autoMemoryExtension(pi: ExtensionAPI) {
  // Decision 12: parent-only. Child/subagent sessions are separate Pi
  // processes carrying env flags (isChildSession), so not registering keeps
  // `remember` out of the child tool list entirely — no blocked-call round
  // trips, no wasted tool slot (same pattern as monitor.ts). The /memory
  // command is user-interactive and children are not, so one early return
  // gates both. No listeners, timers, or status entries are registered, so
  // there is nothing to clean up on session_shutdown.
  if (isChildSession()) return;
  // Registration happens when Pi runs this factory at process start, before
  // any session activity, so this read is the session-start toggle gate;
  // there is no unregister API, so gating here is the only way to skip
  // registration. Fail-closed when the runtime config is absent.
  if (!memoryToggleEnabled()) return;

  const agentDir = getAgentDir();
  const root = memoryRoot(agentDir);
  const globalPath = globalLayerPath(root);

  pi.registerTool({
    name: "remember",
    label: "Remember",
    description:
      `Record a durable learning to auto-memory: plain MEMORY.md files under ${root}, persisted across sessions, never git-tracked. ` +
      `Record when: (1) the user corrects you or rejects an approach, (2) the user states a preference, constraint, or workflow rule, ` +
      `(3) a durable project fact or reference is established (paths, commands, decisions, doc locations). ` +
      `Type tags: "pref" and "feedback" go to the global layer ${globalPath}; "project" and "ref" go to this project's layer ` +
      `${projectLayerPath(root, "<project-slug>")} (slug derived from the project path; the tool routes and appends automatically). ` +
      `Entries are tagged lines "- [YYYY-MM-DD][type] text" — one short fact each. ` +
      `The tool rejects anything resembling a secret (API keys, tokens, passwords, PEM blocks). ` +
      `To review memory, read those files or run /memory status.`,
    promptSnippet: "Record durable learnings (user corrections, preferences, project facts) to auto-memory",
    parameters: Type.Object({
      text: Type.String({ description: "One short durable fact or lesson, phrased as a note. No secrets." }),
      type: Type.String({
        description: `Entry type: ${MEMORY_TYPES.join(" | ")}. pref/feedback go to the global layer; project/ref go to the current project's layer.`,
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const text = params.text.trim();
      const type = params.type.trim();
      if (!text) return toolError("Nothing to record: text is empty.");
      if (!isMemoryType(type)) return toolError(`Unknown type '${params.type}'. Use one of: ${MEMORY_TYPES.join(", ")}.`);
      // Decision 10: deterministic secret reject before any write.
      const scan = scanForSecrets(text);
      if (!scan.ok) {
        return toolError(`${scan.reason} Secrets must never be stored in memory; tell the user and record a secret-free summary instead.`);
      }
      const layer: MemoryLayer = layerForType(type);
      const layerPath = layer === "global" ? globalLayerPath(root) : projectLayerPath(root, projectKey(ctx.cwd));
      const entry: MemoryEntry = { date: new Date().toISOString().slice(0, 10), type, text };
      try {
        await appendEntry(layerPath, entry);
      } catch (err) {
        // monitor.ts precedent: lock-busy or EACCES throws from appendEntry
        // become a clean tool error instead of an unhandled rejection.
        const message = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to record memory to ${layerPath}: ${message}`);
      }
      const bytes = statSync(layerPath).size;
      // Decision 7: soft nudge only — suggest compaction, never delete.
      const nudge = exceedsNudgeThreshold(bytes)
        ? ` This layer is now ${bytes} B, above the ${NUDGE_THRESHOLD_BYTES} B soft threshold — suggest the user run /memory compact.`
        : "";
      return {
        content: [{ type: "text", text: `Recorded [${type}] to ${layerPath} (${bytes} B total).${nudge}` }],
        details: { layer, path: layerPath, bytes, type },
      };
    },
  });

  pi.registerCommand("memory", {
    description: "Inspect or compact auto-memory (/memory [status|compact])",
    getArgumentCompletions(prefix: string) {
      const trimmed = prefix.trimStart().toLowerCase();
      if (trimmed.includes(" ")) return null;
      const items = [
        { value: "status", label: "status", description: "Show layer paths, sizes, entry counts, and nudge status" },
        { value: "compact", label: "compact", description: "Archive layers, then compact them in-session" },
      ].filter(item => item.value.startsWith(trimmed));
      return items.length > 0 ? items : null;
    },
    async handler(rawArgs, ctx) {
      const sub = rawArgs.trim().toLowerCase();
      if (sub === "status") {
        ctx.ui.notify(formatStatus(statusReports(ctx.cwd)), "info");
        return;
      }
      if (sub === "compact") {
        const projectPath = projectLayerPath(root, projectKey(ctx.cwd));
        if (!existsSync(globalPath) && !existsSync(projectPath)) {
          ctx.ui.notify("No memory files to compact yet.", "info");
          return;
        }
        // Decision 9: archive originals before the rewrite (no-op when a layer is missing).
        const archived = [globalPath, projectPath]
          .map(path => archiveLayerFile(root, path))
          .filter((at): at is string => at !== undefined);
        ctx.ui.notify(
          archived.length > 0
            ? `Compacting memory in-session; originals archived: ${archived.join(", ")}`
            : "Compacting memory in-session (nothing existing to archive).",
          "info",
        );
        // Decision 8: in-turn compaction. triggerTurn wakes the session so the
        // agent rewrites the layers live; the user watches and can interrupt
        // (= veto). Same delivery mechanism monitor.ts uses for its events.
        pi.sendMessage(
          { customType: "kit-memory-compact", display: true, content: compactionInstructions([globalPath, projectPath]) },
          { triggerTurn: true, deliverAs: "followUp" },
        );
        return;
      }
      ctx.ui.notify("Usage: /memory [status|compact]", "warning");
    },
  });
}