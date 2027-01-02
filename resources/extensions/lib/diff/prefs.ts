import { join } from "node:path";
import { readJsonObject, writeJsonAtomic } from "../atomic-json.ts";

export type DiffBaseMode = "session" | "head" | "branch";

export const DIFF_BASE_MODES: readonly DiffBaseMode[] = ["session", "head", "branch"] as const;

export interface DiffPrefs {
  repoBases: Record<string, DiffBaseMode>;
}

const PREFS_FILENAME = "diff-prefs.json";
const MAX_STORED_REPOS = 128;

export function isDiffBaseMode(value: unknown): value is DiffBaseMode {
  return value === "session" || value === "head" || value === "branch";
}

export function nextDiffBaseMode(current: DiffBaseMode, hasDefaultBranch: boolean): DiffBaseMode {
  if (current === "session") return "head";
  if (current === "head") return hasDefaultBranch ? "branch" : "session";
  return "session";
}

export function defaultDiffPrefsPath(agentDir: string): string {
  return join(agentDir, PREFS_FILENAME);
}

export function loadDiffPrefs(filePath: string): DiffPrefs {
  const raw = readJsonObject(filePath);
  const rawBases = raw.repoBases;
  const repoBases: Record<string, DiffBaseMode> = {};
  if (rawBases && typeof rawBases === "object" && !Array.isArray(rawBases)) {
    for (const [key, value] of Object.entries(rawBases as Record<string, unknown>)) {
      if (typeof key === "string" && key.length > 0 && isDiffBaseMode(value)) {
        repoBases[key] = value;
      }
    }
  }
  return { repoBases };
}

export function getRepoBaseMode(filePath: string, repoRoot: string): DiffBaseMode {
  try {
    const prefs = loadDiffPrefs(filePath);
    return prefs.repoBases[repoRoot] ?? "session";
  } catch {
    return "session";
  }
}

export function saveRepoBaseMode(filePath: string, repoRoot: string, mode: DiffBaseMode): void {
  let prefs: DiffPrefs;
  try {
    prefs = loadDiffPrefs(filePath);
  } catch {
    prefs = { repoBases: {} };
  }
  const entries = Object.entries(prefs.repoBases).filter(([key]) => key !== repoRoot);
  entries.push([repoRoot, mode]);
  const trimmed = entries.length > MAX_STORED_REPOS ? entries.slice(-MAX_STORED_REPOS) : entries;
  writeJsonAtomic(filePath, { repoBases: Object.fromEntries(trimmed) });
}
