import { lstatSync } from "node:fs";
import { graphWritesRestricted } from "./navigation.ts";
import { execFile } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export type CrgRun = (args: string[], cwd: string, options?: { timeoutMs?: number }) => Promise<string>;

export const runCodeReviewGraph: CrgRun = (args, cwd, options) =>
  new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.CRG_DATA_DIR;
    const timeout = options?.timeoutMs ?? (args[0] === "build" ? 120_000 : args[0] === "update" ? 60_000 : 15_000);
    execFile("code-review-graph", args, { cwd, env, timeout, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return reject(new Error("code-review-graph CLI not found on PATH. Install code-review-graph, make sure it is on PATH, then restart Pi."));
      if (error.killed && error.signal === "SIGKILL")
        return reject(new Error(`code-review-graph timed out after ${timeout / 1000}s`));
      reject(new Error(String(stderr || error.message).trim().slice(0, 300) || "code-review-graph failed.", { cause: error }));
    });
  });

export type CrgOperation = "search" | "callers" | "callees" | "impact" | "tests" | "architecture";

export interface CrgRequest {
  query?: string;
  files?: string[];
  limit?: number;
  maxChars?: number;
  expand?: boolean;
}

export const CRG_DEFAULT_LIMIT = 10;
export const CRG_MAX_LIMIT = 50;
export const CRG_MAX_FILES = 50;
export const CRG_DEFAULT_MAX_CHARS = 4000;
export const CRG_MAX_CHARS = 20000;
export const CRG_INDEX_RELATIVE = join(".code-review-graph", "graph.db");

export function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

// Rejects empty, multi-line, NUL-containing, or option-like values so they cannot be read as CLI flags.
export function validateCrgText(value: string | undefined, label: string): string {
  if (value === undefined) throw new Error(`${label} is required.`);
  const text = value.trim();
  if (text.length === 0 || text.length > 300) throw new Error(`${label} must be 1-300 characters.`);
  if (/[\r\n\0]/.test(text)) throw new Error(`${label} must be a single line.`);
  if (text.startsWith("-")) throw new Error(`${label} must not start with "-".`);
  return text;
}

export function buildCrgArgs(op: CrgOperation, request: CrgRequest): string[] {
  const detail = request.expand ? "standard" : "minimal";
  const limit = String(clampInt(request.limit, CRG_DEFAULT_LIMIT, 1, CRG_MAX_LIMIT));
  switch (op) {
    case "search":
      return ["search", "--limit", limit, "--", validateCrgText(request.query, "query")];
    case "callers":
      return ["query", "callers_of", "--", validateCrgText(request.query, "target")];
    case "callees":
      return ["query", "callees_of", "--", validateCrgText(request.query, "target")];
    case "tests":
      return ["query", "tests_for", "--", validateCrgText(request.query, "target")];
    case "impact": {
      const args = ["impact", "--detail-level", detail, "--max-results", limit];
      if (request.files !== undefined) {
        if (request.files.length > CRG_MAX_FILES) throw new Error(`files must contain ${CRG_MAX_FILES} or fewer entries.`);
        if (request.files.length > 0) args.push("--files", ...request.files.map(file => validateCrgText(file, "file")));
      }
      return args;
    }
    case "architecture":
      return ["architecture", "--detail-level", detail];
  }
}

// Pins the CLI to the checked cwd so it cannot resolve a different repo or index.
export function withCrgRepo(args: string[], cwd: string): string[] {
  return [args[0], "--repo", cwd, ...args.slice(1)];
}

export function parseCrgJson(stdout: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("CRG returned non-JSON output.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("CRG returned unexpected JSON.");
  return parsed as Record<string, unknown>;
}

export type CrgFreshness = "current" | "stale" | "incomplete" | "unknown";

// Commit comparison only (built_at_commit vs current_sha); uncommitted working-tree changes are not checked.
export function crgFreshness(status: Record<string, unknown>): CrgFreshness {
  if (status.build_incomplete === true) return "incomplete";
  if (typeof status.built_at_commit !== "string" || typeof status.current_sha !== "string") return "unknown";
  return status.built_at_commit === status.current_sha ? "current" : "stale";
}

// Removes the checked cwd prefix so output shows repo-relative paths.
export function relativizeCrgText(text: string, cwd: string): string {
  return text.split(`${cwd}/`).join("").split(`${cwd}\\`).join("");
}

function relativePath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel.startsWith("..") ? path : rel;
}

function itemLine(item: unknown, cwd: string): string {
  if (typeof item === "string") return relativizeCrgText(item, cwd);
  if (!item || typeof item !== "object") return String(item);
  const record = item as Record<string, unknown>;
  const name = String(record.name ?? record.qualified_name ?? "?");
  const kind = record.kind ? ` [${String(record.kind)}]` : "";
  const file = typeof record.file_path === "string"
    ? ` ${relativePath(record.file_path, cwd)}${record.line_start !== undefined ? `:${String(record.line_start)}` : ""}`
    : "";
  const size = record.size !== undefined ? ` size=${String(record.size)}` : "";
  const lang = typeof record.dominant_language === "string" ? ` lang=${record.dominant_language}` : "";
  return `${name}${kind}${file}${size}${lang}`;
}

function itemKey(item: unknown): string {
  if (typeof item === "string") return item;
  const record = (item ?? {}) as Record<string, unknown>;
  return String(record.qualified_name ?? `${String(record.file_path)}:${String(record.line_start)}:${String(record.name)}`);
}

function clipTo(text: string, maxChars: number): string {
  const marker = "\n… truncated";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}

function listFrom(data: Record<string, unknown>): unknown[] {
  if (data.status === "ambiguous" && Array.isArray(data.candidates)) {
    return data.candidates.map(candidate => candidate?.qualified_name ?? candidate);
  }
  for (const key of ["results", "candidates", "communities", "key_entities"]) {
    if (Array.isArray(data[key])) return data[key] as unknown[];
  }
  return [];
}

function factsFrom(op: CrgOperation, data: Record<string, unknown>): string[] {
  if (op === "impact") {
    const facts: string[] = [];
    if (data.risk !== undefined) facts.push(`risk: ${String(data.risk)}`);
    if (data.unresolved_call_sites !== undefined) facts.push(`unresolved call sites: ${String(data.unresolved_call_sites)}`);
    if (data.impacted_file_count !== undefined) facts.push(`impacted files: ${String(data.impacted_file_count)}`);
    return facts;
  }
  if (op === "architecture" && Array.isArray(data.communities)) {
    const communities = data.communities as Record<string, unknown>[];
    const languages = [...new Set(communities.map(c => String(c.dominant_language ?? "?")))];
    return [`communities: ${communities.length}`, `languages: ${languages.join(", ")}`];
  }
  return [];
}

// A lookup miss is not a provider outage. Keep the child alive to refine its query.
function cliProblem(data: Record<string, unknown>): string | undefined {
  if (data.status === "not_found" && data.error == null && typeof data.summary === "string" && data.summary.trim()) return undefined;
  if (data.status === "ambiguous" && Array.isArray(data.candidates) && data.candidates.length > 0) return undefined;
  if (data.status !== undefined && data.status !== "ok") {
    return String(data.error ?? data.summary ?? `status ${String(data.status)}`);
  }
  if (data.error != null) return String(data.error);
  return undefined;
}

export function formatCrgResult(op: CrgOperation, data: Record<string, unknown>, freshness: CrgFreshness, request: CrgRequest, cwd: string): string {
  const limit = clampInt(request.limit, CRG_DEFAULT_LIMIT, 1, CRG_MAX_LIMIT);
  const maxChars = clampInt(request.maxChars, CRG_DEFAULT_MAX_CHARS, 500, CRG_MAX_CHARS);
  const header = `[crg ${op} · commit-freshness: ${freshness}]`;
  const summary = typeof data.summary === "string" ? relativizeCrgText(data.summary, cwd) : "";
  const lead = [header, summary, ...factsFrom(op, data)].filter(part => part.length > 0).join("\n");

  if (request.expand) {
    return clipTo(`${lead}\n${relativizeCrgText(JSON.stringify(data, null, 1), cwd)}`, maxChars);
  }

  const items = listFrom(data);
  const seen = new Set<string>();
  const unique = items.filter(item => {
    const key = itemKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const tailFor = (omitted: number) => omitted > 0 ? `\n… ${omitted} more omitted; raise limit/maxChars or set expand=true` : "";
  // Reserve room for the widest possible tail so the final text never exceeds maxChars.
  const reserve = tailFor(unique.length).length + 1;
  const lines: string[] = [];
  let used = lead.length;
  for (const item of unique) {
    if (lines.length >= limit) break;
    const room = maxChars - used - 1 - reserve;
    if (room < 8) break;
    const line = itemLine(item, cwd);
    if (data.status === "ambiguous" && line.length > room) break;
    const fitted = line.length <= room ? line : `${line.slice(0, room - 1)}…`;
    lines.push(fitted);
    used += fitted.length + 1;
  }
  const omitted = unique.length - lines.length;
  let body: string;
  if (unique.length === 0) body = "(no matches)";
  else if (lines.length === 0) body = "(output budget too small for any item; raise maxChars)";
  else body = lines.join("\n");
  return clipTo(`${lead}\n${body}${tailFor(omitted)}`, maxChars);
}

export type CrgDirStatus = "missing" | "ready" | "unsafe";

export function crgDirStatus(cwd: string): CrgDirStatus {
  let dirStat;
  try {
    dirStat = lstatSync(join(cwd, ".code-review-graph"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return "unsafe";
  let dbStat;
  try {
    dbStat = lstatSync(join(cwd, CRG_INDEX_RELATIVE));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) return "unsafe";
  return "ready";
}

export function crgIndexExists(cwd: string): boolean {
  return crgDirStatus(cwd) === "ready";
}

export function isGitRepo(cwd: string): boolean {
  let dir = resolve(cwd);
  while (true) {
    try {
      const stat = lstatSync(join(dir, ".git"));
      if (stat.isDirectory() || stat.isFile()) return true;
    } catch {
      // continue walking up
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export function isCrgWriteDisabled(task: string): boolean {
  return /--no-crg-(?:update|build)/i.test(task) || graphWritesRestricted(task);
}

export interface CrgOperationOptions {
  autoBuild?: boolean;
  autoUpdate?: boolean;
  readOnly?: boolean;
  isGitRepo?: (cwd: string) => boolean;
}

export async function runCrgOperation(
  op: CrgOperation,
  request: CrgRequest,
  cwd: string,
  run: CrgRun,
  options?: CrgOperationOptions,
): Promise<string> {
  const maxChars = clampInt(request.maxChars, CRG_DEFAULT_MAX_CHARS, 500, CRG_MAX_CHARS);
  const initialStatus = crgDirStatus(cwd);
  if (initialStatus === "unsafe") {
    return clipTo(`Refusing to use unsafe CRG path at ${join(cwd, ".code-review-graph")} (must be a real directory containing a regular graph.db file).`, maxChars);
  }
  if (initialStatus === "missing") {
    if (!options?.readOnly && options?.autoBuild !== false && (options?.isGitRepo ?? isGitRepo)(cwd)) {
      try {
        await run(withCrgRepo(["build", "--no-follow-symlinks", "--quiet"], cwd), cwd);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return clipTo(`CRG build failed: ${relativizeCrgText(msg, cwd)}`, maxChars);
      }
      const afterBuild = crgDirStatus(cwd);
      if (afterBuild !== "ready") {
        return clipTo(
          afterBuild === "unsafe"
            ? `CRG build produced an unsafe path at ${join(cwd, ".code-review-graph")}.`
            : `CRG build did not create index at ${join(cwd, CRG_INDEX_RELATIVE)}.`,
          maxChars,
        );
      }
    } else {
      return `No existing CRG index at ${join(cwd, CRG_INDEX_RELATIVE)}. Build it manually with code-review-graph build.`;
    }
  }

  const readFreshness = async (): Promise<CrgFreshness> => {
    try {
      return crgFreshness(parseCrgJson(await run(withCrgRepo(["status", "--json"], cwd), cwd)));
    } catch {
      return "unknown";
    }
  };

  let freshness = await readFreshness();
  if (initialStatus !== "missing" && (freshness === "stale" || freshness === "incomplete") && !options?.readOnly && options?.autoUpdate !== false) {
    try {
      await run(withCrgRepo(["update", "--no-follow-symlinks", "--quiet"], cwd), cwd);
      freshness = await readFreshness();
    } catch {
      // Degrade gracefully on lock/timeout/failure and query the existing index.
    }
  }

  const args = withCrgRepo(buildCrgArgs(op, request), cwd);
  const data = parseCrgJson(await run(args, cwd));
  const problem = cliProblem(data);
  if (problem !== undefined) {
    return clipTo(`CRG ${op} failed: ${relativizeCrgText(problem, cwd)}`, maxChars);
  }
  return formatCrgResult(op, data, freshness, request, cwd);
}
