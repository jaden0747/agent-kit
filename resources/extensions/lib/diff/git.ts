import { execFile } from "node:child_process";
import { lstatSync, openSync, readSync, closeSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { DiffHunk } from "./ask.ts";
import { classifyFile, type DiffFileCategory } from "./classify.ts";
import type { DiffBaseMode } from "./prefs.ts";
import { sanitizeInlineText, sanitizeMultilineText } from "../terminal-text.ts";

export type DiffFileStatus = "M" | "A" | "D" | "R" | "?";

export interface DiffFileEntry {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  added: number;
  removed: number;
  binary: boolean;
  category: DiffFileCategory;
  preSession: boolean;
}

export interface FileDiffContent {
  path: string;
  hunks: DiffHunk[];
  binary: boolean;
  emptyReason?: string;
  truncated?: boolean;
}

export interface DiffSnapshot {
  repoRoot: string;
  repoName: string;
  base: DiffBaseMode;
  baseRef?: string;
  baseLabel: string;
  defaultBranch?: string;
  branchName?: string;
  files: DiffFileEntry[];
  totalAdded: number;
  totalRemoved: number;
  truncatedFiles?: number;
  error?: string;
  durationMs: number;
}

export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type GitRunner = (
  cwd: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<GitCommandResult>;

const DEFAULT_GIT_TIMEOUT_MS = 8_000;
const MAX_GIT_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_LISTED_FILES = 500;
const MAX_UNTRACKED_PREVIEW_BYTES = 64 * 1024;
const MAX_UNTRACKED_PREVIEW_LINES = 600;
const SAFE_GIT_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.external=",
  "-c",
  "core.pager=cat",
  "-c",
  "color.ui=false",
] as const;

export function classifyGitExecError(
  err: NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string },
  stdout: string,
  stderr: string,
): GitCommandResult {
  const maxBufferExceeded = err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
  if (maxBufferExceeded) {
    return {
      exitCode: 1,
      stdout,
      stderr: "Git diff output exceeded buffer limit.",
      timedOut: false,
    };
  }
  const timedOut = Boolean(err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT");
  const exitCode = typeof err.code === "number" ? err.code : 1;
  return {
    exitCode,
    stdout,
    stderr: stderr || err.message || "",
    timedOut,
  };
}

export const defaultGitRunner: GitRunner = (cwd, args, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) =>
  new Promise((resolvePromise) => {
    execFile(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_GIT_BUFFER_BYTES,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise({ exitCode: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string };
        resolvePromise(classifyGitExecError(execErr, String(stdout ?? ""), String(stderr ?? "")));
      },
    );
  });

/**
 * Resolve a raw file path (absolute or relative to baseCwd) into a normalized
 * POSIX path relative to repoRoot. Returns undefined if the path lies outside
 * repoRoot (while still accepting valid filenames like `..foo.ts`).
 */
export function normalizeRepoRelativePath(
  rawPath: string,
  repoRoot: string | undefined,
  baseCwd?: string,
): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  if (!repoRoot) {
    return trimmed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  }
  const resolved = isAbsolute(trimmed) ? trimmed : resolve(baseCwd ?? repoRoot, trimmed);
  const rel = relative(repoRoot, resolved).replace(/\\/g, "/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    return undefined;
  }
  return rel;
}

export async function detectRepoRoot(cwd: string, runner: GitRunner = defaultGitRunner): Promise<string | undefined> {
  const res = await runner(cwd, ["rev-parse", "--show-toplevel"], 4_000);
  if (res.exitCode !== 0) return undefined;
  const root = res.stdout.trim();
  return root || undefined;
}

export async function detectBranchName(repoRoot: string, runner: GitRunner = defaultGitRunner): Promise<string | undefined> {
  const res = await runner(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"], 3_000);
  if (res.exitCode !== 0) return undefined;
  const branch = res.stdout.trim();
  return branch && branch !== "HEAD" ? branch : undefined;
}

export async function hasHeadCommit(repoRoot: string, runner: GitRunner = defaultGitRunner): Promise<boolean> {
  const res = await runner(repoRoot, ["rev-parse", "--verify", "HEAD"], 3_000);
  return res.exitCode === 0;
}

export async function detectDefaultBranch(repoRoot: string, runner: GitRunner = defaultGitRunner): Promise<string | undefined> {
  const sym = await runner(repoRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], 3_000);
  if (sym.exitCode === 0) {
    const ref = sym.stdout.trim();
    if (ref) return ref;
  }
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    const check = await runner(repoRoot, ["rev-parse", "--verify", "--quiet", candidate], 3_000);
    if (check.exitCode === 0) return candidate;
  }
  return undefined;
}

export async function resolveMergeBase(
  repoRoot: string,
  defaultBranch: string,
  runner: GitRunner = defaultGitRunner,
): Promise<string | undefined> {
  const res = await runner(repoRoot, ["merge-base", "HEAD", defaultBranch], 4_000);
  if (res.exitCode !== 0) return undefined;
  const sha = res.stdout.trim();
  return sha || undefined;
}

export interface NumstatRow {
  path: string;
  oldPath?: string;
  added: number;
  removed: number;
  binary: boolean;
}

/**
 * Parse `git diff --numstat -z -M` output.
 * Normal row: `<added>\t<removed>\t<path>\0`
 * Rename row: `<added>\t<removed>\t\0<oldPath>\0<newPath>\0`
 */
export function parseNumstatZ(stdout: string): NumstatRow[] {
  if (!stdout) return [];
  const tokens = stdout.split("\0");
  const rows: NumstatRow[] = [];
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (!token) continue;

    const firstTab = token.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;

    const addedRaw = token.slice(0, firstTab);
    const removedRaw = token.slice(firstTab + 1, secondTab);
    const pathPart = token.slice(secondTab + 1);
    const binary = addedRaw === "-" || removedRaw === "-";
    const added = binary ? 0 : Math.max(0, Number.parseInt(addedRaw, 10) || 0);
    const removed = binary ? 0 : Math.max(0, Number.parseInt(removedRaw, 10) || 0);

    if (pathPart === "") {
      // Rename/copy format: next two NUL-delimited tokens are oldPath, newPath.
      const oldPath = tokens[i] ?? "";
      const newPath = tokens[i + 1] ?? "";
      i += 2;
      if (newPath) {
        rows.push({ path: newPath, oldPath: oldPath || undefined, added, removed, binary });
      }
    } else {
      rows.push({ path: pathPart, added, removed, binary });
    }
  }

  return rows;
}

export interface NameStatusRow {
  status: DiffFileStatus;
  path: string;
  oldPath?: string;
}

/**
 * Parse `git diff --name-status -z -M` output.
 */
export function parseNameStatusZ(stdout: string): Map<string, NameStatusRow> {
  const map = new Map<string, NameStatusRow>();
  if (!stdout) return map;
  const tokens = stdout.split("\0");
  let i = 0;

  while (i < tokens.length) {
    const rawStatus = tokens[i];
    i += 1;
    if (!rawStatus) continue;

    const code = rawStatus[0];
    if (code === "R" || code === "C") {
      const oldPath = tokens[i] ?? "";
      const newPath = tokens[i + 1] ?? "";
      i += 2;
      if (newPath) {
        map.set(newPath, { status: code === "R" ? "R" : "A", path: newPath, oldPath: oldPath || undefined });
      }
    } else {
      const filePath = tokens[i] ?? "";
      i += 1;
      if (filePath) {
        const status: DiffFileStatus = code === "A" ? "A" : code === "D" ? "D" : "M";
        map.set(filePath, { status, path: filePath });
      }
    }
  }

  return map;
}

/**
 * Parse a single file's unified git diff output into structured DiffHunks.
 */
export function parseUnifiedDiff(rawDiff: string): { hunks: DiffHunk[]; binary: boolean } {
  const cleaned = sanitizeMultilineText(rawDiff);
  if (!cleaned.trim()) return { hunks: [], binary: false };

  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let binary = false;

  for (const line of cleaned.split("\n")) {
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      binary = true;
      continue;
    }

    const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (hunkMatch) {
      if (current) hunks.push(current);
      const oldStart = Number.parseInt(hunkMatch[1], 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3], 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      current = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      continue;
    }

    if (!current) continue;
    if (line.startsWith("diff --git ")) {
      hunks.push(current);
      current = undefined;
      continue;
    }
    if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.startsWith("\\")) {
      current.lines.push(line);
    }
  }

  if (current) hunks.push(current);
  return { hunks, binary };
}

function readFilePreviewSafe(fullPath: string): {
  binary: boolean;
  lines: string[];
  totalLines: number;
  truncated: boolean;
  emptyReason?: string;
} {
  let stat;
  try {
    stat = lstatSync(fullPath);
  } catch {
    return { binary: false, lines: [], totalLines: 0, truncated: false, emptyReason: "File not readable" };
  }
  if (stat.isSymbolicLink()) {
    return { binary: false, lines: [], totalLines: 0, truncated: false, emptyReason: "Symbolic link" };
  }
  if (!stat.isFile()) {
    return { binary: false, lines: [], totalLines: 0, truncated: false, emptyReason: "Not a regular file" };
  }
  if (stat.size === 0) {
    return { binary: false, lines: [], totalLines: 0, truncated: false, emptyReason: "Empty file" };
  }

  const readLen = Math.min(stat.size, MAX_UNTRACKED_PREVIEW_BYTES);
  const buf = Buffer.allocUnsafe(readLen);
  let bytesRead = 0;
  let fd: number | undefined;
  try {
    fd = openSync(fullPath, "r");
    bytesRead = readSync(fd, buf, 0, readLen, 0);
  } catch {
    return { binary: false, lines: [], totalLines: 0, truncated: false, emptyReason: "Unable to read file" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const slice = buf.subarray(0, bytesRead);
  // NUL byte check for binary files (matches git's heuristic on first 8 KiB).
  const probeLen = Math.min(bytesRead, 8192);
  for (let i = 0; i < probeLen; i += 1) {
    if (slice[i] === 0) {
      return { binary: true, lines: [], totalLines: 0, truncated: false, emptyReason: "Binary file" };
    }
  }

  const text = sanitizeMultilineText(slice.toString("utf8"));
  const allLines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  const truncatedByBytes = stat.size > MAX_UNTRACKED_PREVIEW_BYTES;
  const truncatedByLines = allLines.length > MAX_UNTRACKED_PREVIEW_LINES;
  const kept = truncatedByLines ? allLines.slice(0, MAX_UNTRACKED_PREVIEW_LINES) : allLines;
  return {
    binary: false,
    lines: kept,
    totalLines: allLines.length,
    truncated: truncatedByBytes || truncatedByLines,
  };
}

function fileMtimeMsSafe(fullPath: string): number | undefined {
  try {
    const st = lstatSync(fullPath);
    return st.mtimeMs;
  } catch {
    return undefined;
  }
}

export interface FetchWorkingDiffOptions {
  base: DiffBaseMode;
  sessionStartMs: number;
  sessionTouchedPaths?: ReadonlySet<string>;
  preSessionPaths?: ReadonlySet<string>;
  runner?: GitRunner;
}

export async function fetchWorkingDiff(
  repoRoot: string,
  options: FetchWorkingDiffOptions,
): Promise<DiffSnapshot> {
  const startMs = Date.now();
  const runner = options.runner ?? defaultGitRunner;
  const repoName = basename(repoRoot) || repoRoot;

  const [branchName, headExists, defaultBranch] = await Promise.all([
    detectBranchName(repoRoot, runner),
    hasHeadCommit(repoRoot, runner),
    detectDefaultBranch(repoRoot, runner),
  ]);

  let effectiveBase: DiffBaseMode = options.base;
  let baseRef: string | undefined;
  let baseLabel = "session vs HEAD";

  if (!headExists) {
    baseRef = undefined;
    baseLabel = "unborn HEAD";
  } else if (effectiveBase === "branch") {
    if (defaultBranch) {
      const mergeBase = await resolveMergeBase(repoRoot, defaultBranch, runner);
      if (mergeBase) {
        baseRef = mergeBase;
        baseLabel = `merge-base (${defaultBranch})`;
      } else {
        effectiveBase = "head";
        baseRef = "HEAD";
        baseLabel = "HEAD";
      }
    } else {
      effectiveBase = "head";
      baseRef = "HEAD";
      baseLabel = "HEAD";
    }
  } else if (effectiveBase === "head") {
    baseRef = "HEAD";
    baseLabel = "HEAD";
  } else {
    baseRef = "HEAD";
    baseLabel = "session vs HEAD";
  }

  const diffBaseArgs = baseRef ? [baseRef] : ["--cached"];

  const [numstatRes, statusRes, untrackedRes] = await Promise.all([
    runner(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "-M", ...diffBaseArgs]),
    runner(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", "-M", ...diffBaseArgs]),
    runner(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);

  if (numstatRes.timedOut || statusRes.timedOut || untrackedRes.timedOut) {
    return {
      repoRoot,
      repoName,
      base: effectiveBase,
      baseRef,
      baseLabel,
      defaultBranch,
      branchName,
      files: [],
      totalAdded: 0,
      totalRemoved: 0,
      error: "Git timed out while reading repository diff.",
      durationMs: Date.now() - startMs,
    };
  }

  // `git diff --cached` exits 0 even on unborn HEAD, so any non-zero exit here
  // is a genuine git failure and must not be masked as a clean tree.
  if (numstatRes.exitCode !== 0 || statusRes.exitCode !== 0) {
    const rawErr = numstatRes.exitCode !== 0 ? numstatRes.stderr : statusRes.stderr;
    return {
      repoRoot,
      repoName,
      base: effectiveBase,
      baseRef,
      baseLabel,
      defaultBranch,
      branchName,
      files: [],
      totalAdded: 0,
      totalRemoved: 0,
      error: sanitizeInlineText(rawErr) || "Unable to read git diff.",
      durationMs: Date.now() - startMs,
    };
  }

  const statusMap = parseNameStatusZ(statusRes.stdout);
  const numstatRows = parseNumstatZ(numstatRes.stdout);
  const seenPaths = new Set<string>();
  const allEntries: DiffFileEntry[] = [];

  const isPreSession = (relPath: string): boolean => {
    if (effectiveBase !== "session") return false;
    if (options.sessionTouchedPaths?.has(relPath)) return false;
    if (options.preSessionPaths?.has(relPath)) {
      const mtime = fileMtimeMsSafe(join(repoRoot, relPath));
      if (mtime !== undefined && options.sessionStartMs > 0 && mtime >= options.sessionStartMs) {
        return false;
      }
      return true;
    }
    if (options.sessionStartMs <= 0) return false;
    const mtime = fileMtimeMsSafe(join(repoRoot, relPath));
    return mtime !== undefined && mtime < options.sessionStartMs;
  };

  for (const row of numstatRows) {
    if (seenPaths.has(row.path)) continue;
    seenPaths.add(row.path);
    const meta = statusMap.get(row.path);
    allEntries.push({
      path: row.path,
      oldPath: row.oldPath ?? meta?.oldPath,
      status: meta?.status ?? "M",
      added: row.added,
      removed: row.removed,
      binary: row.binary,
      category: classifyFile(row.path),
      preSession: isPreSession(row.path),
    });
  }

  // Also include tracked status rows without numstat (e.g. empty file creation or mode-only change).
  for (const [path, meta] of statusMap.entries()) {
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    allEntries.push({
      path,
      oldPath: meta.oldPath,
      status: meta.status,
      added: 0,
      removed: 0,
      binary: false,
      category: classifyFile(path),
      preSession: isPreSession(path),
    });
  }

  const untrackedPaths = untrackedRes.exitCode === 0
    ? untrackedRes.stdout.split("\0").filter((p) => p.length > 0)
    : [];

  let omittedCount = 0;
  for (const relPath of untrackedPaths) {
    if (seenPaths.has(relPath)) continue;
    seenPaths.add(relPath);
    if (allEntries.length >= MAX_LISTED_FILES) {
      omittedCount += 1;
      continue;
    }
    const preview = readFilePreviewSafe(join(repoRoot, relPath));
    allEntries.push({
      path: relPath,
      status: "?",
      added: preview.binary ? 0 : preview.totalLines,
      removed: 0,
      binary: preview.binary,
      category: classifyFile(relPath),
      preSession: isPreSession(relPath),
    });
  }

  let files = allEntries;
  if (files.length > MAX_LISTED_FILES) {
    omittedCount += files.length - MAX_LISTED_FILES;
    files = files.slice(0, MAX_LISTED_FILES);
  }
  const truncatedFiles = omittedCount > 0 ? omittedCount : undefined;

  files.sort((a, b) => a.path.localeCompare(b.path));

  let totalAdded = 0;
  let totalRemoved = 0;
  for (const file of files) {
    totalAdded += file.added;
    totalRemoved += file.removed;
  }

  return {
    repoRoot,
    repoName,
    base: effectiveBase,
    baseRef,
    baseLabel,
    defaultBranch,
    branchName,
    files,
    totalAdded,
    totalRemoved,
    truncatedFiles,
    durationMs: Date.now() - startMs,
  };
}

export async function fetchFileHunks(
  repoRoot: string,
  file: DiffFileEntry,
  baseRef: string | undefined,
  runner: GitRunner = defaultGitRunner,
): Promise<FileDiffContent> {
  if (file.status === "?") {
    const preview = readFilePreviewSafe(join(repoRoot, file.path));
    if (preview.binary) {
      return { path: file.path, hunks: [], binary: true, emptyReason: "Binary file" };
    }
    if (preview.lines.length === 0) {
      return {
        path: file.path,
        hunks: [],
        binary: false,
        emptyReason: preview.emptyReason ?? "Empty untracked file",
      };
    }
    return {
      path: file.path,
      hunks: [
        {
          header: `@@ -0,0 +1,${preview.totalLines} @@`,
          oldStart: 0,
          oldCount: 0,
          newStart: 1,
          newCount: preview.totalLines,
          lines: preview.lines.map((line) => `+${line}`),
        },
      ],
      binary: false,
      truncated: preview.truncated,
    };
  }

  const diffArgs = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "-U3",
    "-M",
    ...(baseRef ? [baseRef] : ["--cached"]),
    "--",
    ...(file.oldPath ? [file.oldPath, file.path] : [file.path]),
  ];

  const res = await runner(repoRoot, diffArgs);
  if (res.timedOut) {
    return { path: file.path, hunks: [], binary: false, emptyReason: "Git timed out loading file diff" };
  }
  if (res.exitCode !== 0) {
    return {
      path: file.path,
      hunks: [],
      binary: false,
      emptyReason: sanitizeInlineText(res.stderr) || "Unable to load file diff",
    };
  }

  const parsed = parseUnifiedDiff(res.stdout);
  if (parsed.binary) {
    return { path: file.path, hunks: [], binary: true, emptyReason: "Binary file" };
  }
  if (parsed.hunks.length === 0) {
    return {
      path: file.path,
      hunks: [],
      binary: false,
      emptyReason: file.status === "R" ? "Pure rename (no content changes)" : "No textual diff",
    };
  }
  return { path: file.path, hunks: parsed.hunks, binary: false };
}

/**
 * Capture the set of currently dirty repo-relative paths (tracked + untracked,
 * including individual files inside untracked directories via `-uall`) for
 * accurate pre-session classification on startup.
 */
export async function snapshotDirtyPaths(
  repoRoot: string,
  runner: GitRunner = defaultGitRunner,
): Promise<Set<string>> {
  const res = await runner(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"], 4_000);
  const paths = new Set<string>();
  if (res.exitCode !== 0 || !res.stdout) return paths;

  const tokens = res.stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i];
    i += 1;
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) paths.add(filePath);
    if (status.includes("R") || status.includes("C")) {
      const oldPath = tokens[i];
      i += 1;
      if (oldPath) paths.add(oldPath);
    }
  }
  return paths;
}
