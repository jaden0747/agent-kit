import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isPlainObject, readJsonObject, writeJsonAtomic } from "./atomic-json.ts";
import { CRG_INDEX_RELATIVE, crgDirStatus, crgFreshness, parseCrgJson, runCodeReviewGraph, withCrgRepo } from "./crg.ts";
import type { CrgRun } from "./crg.ts";
import { GRAPHIFY_INDEX_RELATIVE, GRAPHIFY_MANIFEST_RELATIVE, checkGraphifyStaleness, graphifyDirStatus, runGraphifyCli } from "./graphify.ts";
import type { GraphifyRun } from "./graphify.ts";

export type GraphProvider = "crg" | "graphify";
export type NavProvider = GraphProvider | "lsp";
export type RepairMode = "build" | "update" | "rebuild";
export type NavigationErrorKind = "env" | "timeout" | "repair_failed" | "read_only";

export interface RepairActivity {
  provider: GraphProvider;
  mode: RepairMode;
  cwd: string;
  startedAt: number;
  pid: number;
}

type FailureKind = "env" | "repair" | "timeout";

export interface CooldownEntry {
  kind: FailureKind;
  until?: number;
  reason: string;
  updatedAt: number;
}

export interface PendingFailureGroup {
  provider: NavProvider;
  kind: FailureKind;
  reason: string;
  count: number;
  agents: string[];
  firstAt: number;
  lastAt: number;
}

export interface SessionNavState {
  bypasses: Partial<Record<NavProvider, { since: number; reason?: string }>>;
  cooldowns: Partial<Record<NavProvider, CooldownEntry>>;
  pendingFailures: PendingFailureGroup[];
}

export interface EnsureFreshOptions {
  timeoutMs?: number;
  runGraphify?: GraphifyRun;
  runCrg?: CrgRun;
  sessionKey?: string;
}

interface LastRepairFailure {
  fingerprint: string;
  kind: NavigationErrorKind;
  message: string;
  completedAt: number;
}

export class NavigationError extends Error {
  readonly kind: NavigationErrorKind;
  readonly provider: GraphProvider;

  constructor(kind: NavigationErrorKind, provider: GraphProvider, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NavigationError";
    this.kind = kind;
    this.provider = provider;
  }
}

export const REPAIR_TIMEOUT_MS = 60_000;
export const REPAIR_COOLDOWN_MS = 5 * 60_000;

const execFileAsync = promisify(execFile);
const graphProviders = ["crg", "graphify"] as const;
const navProviders = [...graphProviders, "lsp"] as const;
const repairModes = ["build", "update", "rebuild"] as const;
const failureKinds = ["env", "repair", "timeout"] as const;
const navigationErrorKinds = ["env", "timeout", "repair_failed", "read_only"] as const;
const inFlightRepairs = new Map<string, Promise<void>>();
const activeRepairs = new Map<string, RepairActivity>();
const localLastRepairs = new Map<string, LastRepairFailure & { perf: number }>();
const activityListeners = new Set<() => void>();

const errorMessage = (error: unknown) =>
  isPlainObject(error) && typeof error.message === "string" ? error.message : String(error);
const errorCode = (error: unknown) => isPlainObject(error) ? error.code : undefined;

export function isEnvironmentError(error: unknown): boolean {
  return [error, isPlainObject(error) ? error.cause : undefined].some(cause =>
    ["ENOENT", "EACCES", "EPERM"].some(code => errorCode(cause) === code)
    || /unsafe .* index|unsafe CRG journal|refusing to use unsafe|spawn .* ENOENT|not found on PATH/i.test(errorMessage(cause)));
}

export function classifyNavigationError(error: unknown, provider: GraphProvider): NavigationError {
  if (error instanceof NavigationError) return error;
  const message = errorMessage(error);
  const kind = isEnvironmentError(error) ? "env" : /timed? out/i.test(message) ? "timeout"
    : /read-only/i.test(message) ? "read_only" : "repair_failed";
  return new NavigationError(kind, provider, message, { cause: error });
}

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const missing = (error: unknown) => errorCode(error) === "ENOENT";
function canonicalPath(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if (!missing(error) || dirname(path) === path) throw error;
    return join(canonicalPath(dirname(path)), basename(path));
  }
}

const cacheRoot = () => canonicalPath(resolve(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi-navigation"));
const cacheDir = (cwd: string) => join(cacheRoot(), digest(cwd));
const generated = new Set([".git", ".code-review-graph", "graphify-out"]);

type RemainingMs = () => number;

function git(cwd: string, args: string[], absentStatus?: number, remainingMs?: RemainingMs): Buffer | undefined {
  const result = spawnSync("git", args, {
    cwd, timeout: Math.min(15_000, remainingMs?.() ?? 15_000), killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (errorCode(result.error) === "ETIMEDOUT") throw new Error(`git ${args[0]} timed out.`, { cause: result.error });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (result.status === absentStatus) return undefined;
  throw new Error(`Could not fingerprint workspace: git ${args[0]} failed (${result.stderr.toString().trim()}).`);
}

async function gitAsync(cwd: string, args: string[], absentStatus?: number, remainingMs?: RemainingMs): Promise<Buffer | undefined> {
  const timeout = Math.min(15_000, remainingMs?.() ?? 15_000);
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd, encoding: "buffer", timeout, killSignal: "SIGKILL",
      maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout;
  } catch (error) {
    const killed = isPlainObject(error) && error.killed === true;
    const code = errorCode(error);
    if (killed || code === "ETIMEDOUT") throw new Error(`git ${args[0]} timed out.`, { cause: error });
    if (absentStatus !== undefined && code === absentStatus) return undefined;
    if (typeof code === "number") {
      const stderr = isPlainObject(error) && (Buffer.isBuffer(error.stderr) || typeof error.stderr === "string")
        ? error.stderr.toString().trim() : errorMessage(error);
      throw new Error(`Could not fingerprint workspace: git ${args[0]} failed (${stderr}).`, { cause: error });
    }
    throw error;
  }
}

function* workspacePaths(cwd: string, cache: string): Generator<string> {
  const home = canonicalPath(homedir());
  if (cwd === home || home.startsWith(cwd === sep ? cwd : `${cwd}${sep}`)) {
    throw new Error("Refusing to fingerprint a non-Git workspace at or above the home directory.");
  }
  const dirs = [""];
  let visited = 0;
  while (dirs.length) {
    const relative = dirs.pop()!;
    for (const entry of readdirSync(join(cwd, relative), { withFileTypes: true })) {
      if (++visited > 10_000) throw new Error("Non-Git workspace is too large to fingerprint.");
      const path = join(relative, entry.name);
      if (generated.has(entry.name) || join(cwd, path) === cache) continue;
      if (entry.isDirectory()) dirs.push(path);
      else yield path;
    }
  }
}

async function workspacePathsAsync(cwd: string, cache: string, remainingMs?: RemainingMs): Promise<string[]> {
  const home = canonicalPath(homedir());
  if (cwd === home || home.startsWith(cwd === sep ? cwd : `${cwd}${sep}`)) {
    throw new Error("Refusing to fingerprint a non-Git workspace at or above the home directory.");
  }
  const dirs = [""];
  const paths: string[] = [];
  let visited = 0;
  while (dirs.length) {
    remainingMs?.();
    const relative = dirs.pop()!;
    for (const entry of await readdir(join(cwd, relative), { withFileTypes: true })) {
      if (++visited > 10_000) throw new Error("Non-Git workspace is too large to fingerprint.");
      const path = join(relative, entry.name);
      if (generated.has(entry.name) || join(cwd, path) === cache) continue;
      if (entry.isDirectory()) dirs.push(path);
      else paths.push(path);
    }
  }
  return paths;
}

const isGitWorkspace = (cwd: string, remainingMs?: RemainingMs) =>
  git(cwd, ["rev-parse", "--is-inside-work-tree"], 128, remainingMs)?.toString().trim() === "true";
const isGitWorkspaceAsync = async (cwd: string, remainingMs?: RemainingMs) =>
  (await gitAsync(cwd, ["rev-parse", "--is-inside-work-tree"], 128, remainingMs))?.toString().trim() === "true";
const metadata = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const gitHead = (cwd: string, remainingMs?: RemainingMs) =>
  git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], 1, remainingMs)?.toString().trim();
const gitHeadAsync = async (cwd: string, remainingMs?: RemainingMs) =>
  (await gitAsync(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], 1, remainingMs))?.toString().trim();

export function workspaceHead(cwd: string): string | undefined {
  cwd = realpathSync(cwd);
  return isGitWorkspace(cwd) ? gitHead(cwd) : undefined;
}

export async function resolveGitMetadataAsync(cwd: string): Promise<{
  isGitRepo: () => boolean;
  gitHead: () => string | undefined;
}> {
  const insideGit = await isGitWorkspaceAsync(cwd);
  const head = insideGit ? await gitHeadAsync(cwd) : undefined;
  return { isGitRepo: () => insideGit, gitHead: () => head };
}

/** Return absolute paths changed between the supplied commit and the workspace's current HEAD. */
export function changedSince(cwd: string, head: string): string[] {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new Error("Expected a Git commit ID.");
  cwd = realpathSync(cwd);
  const current = workspaceHead(cwd);
  if (!current || current === head) return [];
  const changes = git(cwd, ["diff", "--name-only", "-z", "--no-renames", "--relative", head, current, "--", "."])!;
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(changes)
    .split("\0").filter(Boolean).map(path => join(cwd, path));
}

function fingerprint(cwd: string, insideGit: boolean, snapshot?: Map<string, string>, remainingMs?: RemainingMs): string {
  const cache = cacheRoot();
  const head = insideGit ? gitHead(cwd, remainingMs) : undefined;
  const prefix = insideGit ? git(cwd, ["rev-parse", "--show-prefix"], undefined, remainingMs)!.toString().replace(/\n$/, "") : "";
  const hash = createHash("sha256").update(JSON.stringify([insideGit, head]));
  const dirty = insideGit
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none", "--", "."], undefined, remainingMs)!)
      .split("\0").filter(Boolean)
    : [...workspacePaths(cwd, cache)].sort().map(path => `?? ${path}`);
  if (insideGit && dirty.some(entry => entry[0] !== " " && entry[0] !== "?")) {
    hash.update(git(cwd, ["diff", "--cached", "--raw", "--no-abbrev", "-z", "--no-renames", "--", "."], undefined, remainingMs)!);
  }
  snapshot?.clear();
  for (const entry of dirty.sort()) {
    remainingMs?.();
    const listedPath = entry.slice(3);
    if (!listedPath.startsWith(prefix)) continue;
    const path = listedPath.slice(prefix.length);
    if (path.split("/").some(part => generated.has(part))) continue;
    const absolute = join(cwd, path);
    if (absolute === cache || absolute.startsWith(`${cache}${sep}`)) continue;
    let identity: string;
    try {
      identity = metadata(lstatSync(absolute, { bigint: true }));
    } catch (error) {
      if (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      identity = "missing";
    }
    snapshot?.set(absolute, identity);
    hash.update(JSON.stringify([entry, identity]));
  }
  return hash.digest("hex");
}

async function fingerprintAsync(cwd: string, insideGit: boolean, snapshot?: Map<string, string>, remainingMs?: RemainingMs): Promise<string> {
  const cache = cacheRoot();
  const [head, prefixRaw] = insideGit
    ? await Promise.all([
      gitHeadAsync(cwd, remainingMs),
      gitAsync(cwd, ["rev-parse", "--show-prefix"], undefined, remainingMs),
    ])
    : [undefined, undefined];
  const prefix = insideGit ? prefixRaw!.toString().replace(/\n$/, "") : "";
  const hash = createHash("sha256").update(JSON.stringify([insideGit, head]));
  const dirty = insideGit
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode((await gitAsync(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none", "--", "."], undefined, remainingMs))!)
      .split("\0").filter(Boolean)
    : (await workspacePathsAsync(cwd, cache, remainingMs)).sort().map(path => `?? ${path}`);
  if (insideGit && dirty.some(entry => entry[0] !== " " && entry[0] !== "?")) {
    hash.update((await gitAsync(cwd, ["diff", "--cached", "--raw", "--no-abbrev", "-z", "--no-renames", "--", "."], undefined, remainingMs))!);
  }
  snapshot?.clear();
  for (const entry of dirty.sort()) {
    remainingMs?.();
    const listedPath = entry.slice(3);
    if (!listedPath.startsWith(prefix)) continue;
    const path = listedPath.slice(prefix.length);
    if (path.split("/").some(part => generated.has(part))) continue;
    const absolute = join(cwd, path);
    if (absolute === cache || absolute.startsWith(`${cache}${sep}`)) continue;
    let identity: string;
    try {
      identity = metadata(await lstat(absolute, { bigint: true }));
    } catch (error) {
      if (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      identity = "missing";
    }
    snapshot?.set(absolute, identity);
    hash.update(JSON.stringify([entry, identity]));
  }
  return hash.digest("hex");
}

/** Fingerprint HEAD and changes, optionally collecting absolute dirty worktree path identities. */
export function workspaceFingerprint(cwd: string, snapshot?: Map<string, string>): string {
  cwd = realpathSync(cwd);
  return fingerprint(cwd, isGitWorkspace(cwd), snapshot);
}

/** Async non-blocking variant of workspaceFingerprint producing the exact same digest. */
export async function workspaceFingerprintAsync(cwd: string, insideGit?: boolean, snapshot?: Map<string, string>): Promise<string> {
  cwd = await realpath(cwd);
  const inGit = insideGit ?? await isGitWorkspaceAsync(cwd);
  return fingerprintAsync(cwd, inGit, snapshot);
}

/** Append an audit event outside the workspace; logging never blocks navigation. */
export function audit(cwd: string, data: Record<string, unknown>): void {
  try {
    const path = auditPath(cwd);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify({ ...data, timestamp: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch {
    // Cache logging is best effort.
  }
}

export function auditPath(cwd: string): string {
  return join(cacheDir(realpathSync(cwd)), "audit.jsonl");
}

export function indexIdentity(cwd: string, provider: GraphProvider): string | undefined {
  const index = join(cwd, provider === "crg" ? CRG_INDEX_RELATIVE : GRAPHIFY_INDEX_RELATIVE);
  const status = provider === "crg" ? crgDirStatus(cwd) : graphifyDirStatus(cwd);
  if (status === "unsafe") throw new Error(`Unsafe ${provider} index at ${index}.`);
  const identity = status === "ready" ? metadata(lstatSync(index, { bigint: true })) : undefined;
  if (provider !== "crg") return identity;
  try {
    const wal = lstatSync(`${index}-wal`, { bigint: true });
    if (!wal.isFile()) throw new Error(`Unsafe CRG journal at ${index}-wal.`);
    if (identity && wal.size) return `${identity}/${metadata(wal)}`;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  return identity;
}

function fileDigest(path: string, optional = false): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (optional && missing(error)) return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Unsafe navigation index file at ${path}.`);
    if (optional && stat.size === 0) return undefined;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (let count; (count = readSync(fd, buffer)) !== 0;) hash.update(buffer.subarray(0, count));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** Capture index contents for recovery; metadata-only changes do not count. */
export function recoveryIdentity(cwd: string, provider: GraphProvider): string | undefined {
  const before = indexIdentity(cwd, provider);
  if (!before) return undefined;
  const path = join(cwd, provider === "crg" ? CRG_INDEX_RELATIVE : GRAPHIFY_INDEX_RELATIVE);
  const main = fileDigest(path);
  const wal = provider === "crg" ? fileDigest(`${path}-wal`, true) : undefined;
  if (indexIdentity(cwd, provider) !== before) throw new Error(`${provider} index changed while reading recovery identity.`);
  return wal ? `${main}/${wal}` : main;
}

// Unversioned stamps could be issued from HEAD alone, without indexing local changes.
const STAMP_VERSION = 2;

function readStamp(state: string): { fingerprint: string; index: string } | undefined {
  try {
    const stamp = readJsonObject(state);
    if (stamp.version === STAMP_VERSION && typeof stamp.fingerprint === "string" && typeof stamp.index === "string") {
      return { fingerprint: stamp.fingerprint, index: stamp.index };
    }
  } catch { /* Treat missing or corrupt stamps as absent. */ }
  return undefined;
}

function isVerified(state: string, fingerprint: string, index: string | undefined): boolean {
  if (index === undefined) return false;
  const stamp = readStamp(state);
  return stamp !== undefined && stamp.fingerprint === fingerprint && stamp.index === index;
}

export function isIndexFreshFast(cwd: string, provider: GraphProvider): boolean {
  try {
    cwd = realpathSync(cwd);
    const index = indexIdentity(cwd, provider);
    if (index === undefined) return false;
    const state = stampPath(cwd, provider);
    const stamp = readStamp(state);
    if (!stamp || stamp.index !== index) return false;
    return isVerified(state, fingerprint(cwd, isGitWorkspace(cwd)), index);
  } catch {
    return false;
  }
}

export async function isIndexFreshAsync(cwd: string, provider: GraphProvider): Promise<boolean> {
  try {
    cwd = await realpath(cwd);
    const index = indexIdentity(cwd, provider);
    if (index === undefined) return false;
    const state = stampPath(cwd, provider);
    const stamp = readStamp(state);
    if (!stamp || stamp.index !== index) return false;
    const fp = await workspaceFingerprintAsync(cwd);
    return isVerified(state, fp, index);
  } catch {
    return false;
  }
}

const stampPath = (cwd: string, provider: GraphProvider) => join(cacheDir(cwd), `${provider}.json`);
const lastRepairPath = (cwd: string, provider: GraphProvider) => join(cacheDir(cwd), `${provider}-last-repair.json`);
const repairKey = (cwd: string, provider: GraphProvider) => `${cwd}:${provider}`;
const activityPath = (cwd: string, provider: GraphProvider) => join(cacheDir(cwd), `active-repair-${provider}.json`);
const deadPid = (pid: number) => {
  try { process.kill(pid, 0); }
  catch (error) { return errorCode(error) === "ESRCH"; }
  return false;
};

function readLastRepairFailure(cwd: string, provider: GraphProvider): LastRepairFailure | undefined {
  try {
    const data = readJsonObject(lastRepairPath(cwd, provider));
    if (typeof data.fingerprint === "string" && isOneOf(data.kind, navigationErrorKinds)
      && typeof data.message === "string" && isTimestamp(data.completedAt)) {
      return { fingerprint: data.fingerprint, kind: data.kind, message: data.message, completedAt: data.completedAt };
    }
  } catch { /* Treat missing or corrupt last-repair state as absent. */ }
  return undefined;
}

function clearLastRepairFailure(cwd: string, provider: GraphProvider): void {
  localLastRepairs.delete(repairKey(cwd, provider));
  try { rmSync(lastRepairPath(cwd, provider), { force: true }); }
  catch { /* Best effort. */ }
}

function lockAttempt(lock: string) {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = `${lock}-${owner}`;
  mkdirSync(join(candidate, owner), { recursive: true, mode: 0o700 });
  return {
    tryAcquire(): (() => void) | undefined {
      let epermMisses = 0;
      for (;;) {
        try {
          // Rename acquires the lock atomically; an occupied lock is nonempty.
          renameSync(candidate, lock);
          return () => {
            rmdirSync(join(lock, owner));
            try { rmdirSync(lock); }
            catch (error) {
              if (!missing(error) && errorCode(error) !== "ENOTEMPTY") throw error;
            }
          };
        } catch (error) {
          const code = errorCode(error);
          const winOccupied = process.platform === "win32" && code === "EPERM";
          if (code !== "EEXIST" && code !== "ENOTEMPTY" && !winOccupied) throw error;
          let owners: string[];
          try { owners = readdirSync(lock); }
          catch (readError) {
            if (!missing(readError)) throw readError;
            if (winOccupied && ++epermMisses >= 5) throw error;
            continue;
          }
          if (owners.length === 0) {
            if (!winOccupied) return undefined;
            // Windows cannot rename a directory onto an existing empty directory.
            try { rmdirSync(lock); }
            catch (rmError) {
              if (errorCode(rmError) === "EPERM") return undefined;
              if (!missing(rmError) && errorCode(rmError) !== "ENOTEMPTY") throw rmError;
            }
            continue;
          }
          const abandoned = owners.length === 1 && /^([1-9]\d*)-[\da-f-]+$/.exec(owners[0]);
          if (!abandoned || !deadPid(Number(abandoned[1]))) return undefined;
          // Remove only this unique owner, never another process's lock.
          try { rmdirSync(join(lock, abandoned[0])); }
          catch (rmError) { if (!missing(rmError)) throw rmError; }
        }
      }
    },
    dispose: () => rmSync(candidate, { recursive: true, force: true }),
  };
}

async function lockRefresh(lock: string, remainingMs?: RemainingMs): Promise<{ unlock: () => void; waited: boolean }> {
  const attempt = lockAttempt(lock);
  const deadline = performance.now() + 150_000;
  let waited = false;
  try {
    for (;;) {
      const remaining = remainingMs?.();
      const unlock = attempt.tryAcquire();
      if (unlock) return { unlock, waited };
      if (performance.now() >= deadline) throw new Error(`Navigation refresh lock is busy: ${lock}.`);
      waited = true;
      await delay(Math.min(50, remaining ?? 50));
    }
  } finally {
    attempt.dispose();
  }
}

function timeoutError(provider: GraphProvider, timeoutMs: number): NavigationError {
  return new NavigationError("timeout", provider, `${provider} repair timed out after ${timeoutMs}ms.`);
}

function repairBudget(provider: GraphProvider, timeoutMs = REPAIR_TIMEOUT_MS): RemainingMs {
  timeoutMs = Number.isNaN(timeoutMs) ? REPAIR_TIMEOUT_MS : Math.min(REPAIR_TIMEOUT_MS, timeoutMs);
  const deadline = performance.now() + timeoutMs;
  return () => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw timeoutError(provider, timeoutMs);
    return remaining;
  };
}

async function withDeadline<T>(promise: Promise<T>, remainingMs: number, provider: GraphProvider): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(timeoutError(provider, remainingMs)), remainingMs).unref();
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
}

async function runBounded(run: CrgRun | GraphifyRun, args: string[], cwd: string, provider: GraphProvider, remainingMs: RemainingMs) {
  const remaining = remainingMs();
  const result = await withDeadline(run(args, cwd, { timeoutMs: remaining }), remaining, provider);
  remainingMs();
  return result;
}

function readGraphifyCommit(cwd: string): string | undefined {
  const graph = readJsonObject(join(cwd, GRAPHIFY_INDEX_RELATIVE));
  if (!Array.isArray(graph.nodes) || (!Array.isArray(graph.links) && !Array.isArray(graph.edges))) {
    throw new Error("Graphify did not produce a valid graph.");
  }
  return typeof graph.built_at_commit === "string" ? graph.built_at_commit : undefined;
}

async function graphifyFreshness(cwd: string, commit: string | undefined, remainingMs: RemainingMs) {
  const insideGit = await isGitWorkspaceAsync(cwd, remainingMs);
  const head = insideGit ? await gitHeadAsync(cwd, remainingMs) : undefined;
  return checkGraphifyStaleness(cwd, commit, {
    isGitRepo: () => insideGit,
    gitHead: () => head,
  }).freshness;
}

async function readCrgFreshness(cwd: string, runCrg: CrgRun, remainingMs: RemainingMs) {
  const status = parseCrgJson(await runBounded(runCrg, withCrgRepo(["status", "--json"], cwd), cwd, "crg", remainingMs));
  const unborn = status.vcs === "git" && status.built_at_commit === null && status.current_sha === ""
    && status.build_incomplete === false && !(await gitHeadAsync(cwd, remainingMs));
  return unborn ? "current" : crgFreshness(status);
}

async function verifyIndex(cwd: string, provider: GraphProvider, runCrg: CrgRun, remainingMs: RemainingMs): Promise<void> {
  if (provider === "graphify") {
    if (await graphifyFreshness(cwd, readGraphifyCommit(cwd), remainingMs) === "stale") {
      throw new Error("Graphify still reports stale inputs after recovery.");
    }
    return;
  }
  if (await readCrgFreshness(cwd, runCrg, remainingMs) !== "current") {
    throw new Error("CRG did not report a current, complete index.");
  }
}

async function confirmFingerprint(cwd: string, before: string, remainingMs: RemainingMs) {
  const after = await fingerprintAsync(cwd, await isGitWorkspaceAsync(cwd, remainingMs), undefined, remainingMs);
  if (after !== before) throw new Error("Workspace changed during navigation refresh; retry.");
  return after;
}

async function stampCurrentIndex(cwd: string, provider: GraphProvider, state: string, before: string, index: string, remainingMs: RemainingMs) {
  const after = await confirmFingerprint(cwd, before, remainingMs);
  if (indexIdentity(cwd, provider) !== index) throw new Error(`${provider} index changed during refresh verification.`);
  remainingMs();
  writeJsonAtomic(state, { version: STAMP_VERSION, fingerprint: after, index }, { mode: 0o600 });
  clearLastRepairFailure(cwd, provider);
}

async function verifyAndStamp(cwd: string, provider: GraphProvider, state: string, before: string, options: {
  requireChange: boolean;
  beforeIndex?: string;
  runCrg: CrgRun;
  remainingMs: RemainingMs;
}) {
  const { requireChange, beforeIndex, runCrg, remainingMs } = options;
  await confirmFingerprint(cwd, before, remainingMs);
  const index = indexIdentity(cwd, provider);
  if (!index) throw new Error(`${provider} did not produce an index.`);
  if (requireChange) {
    if (recoveryIdentity(cwd, provider) === beforeIndex) throw new Error(`${provider} index contents did not change; cannot verify recovery.`);
    rmSync(state, { force: true });
  }
  await verifyIndex(cwd, provider, runCrg, remainingMs);
  await stampCurrentIndex(cwd, provider, state, before, index, remainingMs);
}

/** Verify an index updated outside the guard using the pre-recovery digest and workspace fingerprint. */
export async function confirmRecovery(
  cwd: string,
  provider: GraphProvider,
  beforeIndex: string | undefined,
  beforeFingerprint: string,
  options: { runCrg?: CrgRun } = {},
): Promise<void> {
  cwd = realpathSync(cwd);
  const state = stampPath(cwd, provider);
  const { unlock } = await lockRefresh(`${state}.lock`);
  try {
    await verifyAndStamp(cwd, provider, state, beforeFingerprint, {
      requireChange: true, beforeIndex, runCrg: options.runCrg ?? runCodeReviewGraph, remainingMs: repairBudget(provider),
    });
    audit(cwd, { event: "refresh", provider, action: "recovery", outcome: "success" });
  } catch (error) {
    audit(cwd, { event: "refresh", provider, action: "recovery", outcome: "failure" });
    throw error;
  } finally {
    unlock();
  }
}

function notifyRepairActivity() {
  for (const listener of activityListeners) {
    try { listener(); }
    catch { /* Observers must not interrupt repair. */ }
  }
}

function setActiveRepair(cwd: string, provider: GraphProvider, mode: RepairMode) {
  const key = repairKey(cwd, provider);
  const startedAt = activeRepairs.get(key)?.startedAt ?? Date.now();
  const activity = { provider, mode, cwd, startedAt, pid: process.pid };
  writeJsonAtomic(activityPath(cwd, provider), activity, { mode: 0o600 });
  activeRepairs.set(key, activity);
  notifyRepairActivity();
}

function clearActiveRepair(cwd: string, provider: GraphProvider) {
  if (!activeRepairs.delete(repairKey(cwd, provider))) return;
  try {
    rmSync(activityPath(cwd, provider), { force: true });
  } catch { /* Keep in-process activity accurate even if the cache is unavailable. */ }
  notifyRepairActivity();
}

export function backupAndRemoveGraphifyIndex(
  cwd: string,
  unlinkFile: (path: string) => void = (path: string) => rmSync(path, { force: true }),
): () => void {
  const outDir = join(cwd, "graphify-out");
  const dir = lstatSync(outDir, { throwIfNoEntry: false });
  if (!dir) return () => {};
  if (dir.isSymbolicLink() || !dir.isDirectory()) {
    throw new NavigationError("env", "graphify", "Unsafe graphify index directory.");
  }
  const backups: Array<{ path: string; data: Buffer; mode: number }> = [];
  for (const relative of [GRAPHIFY_INDEX_RELATIVE, GRAPHIFY_MANIFEST_RELATIVE]) {
    const path = join(cwd, relative);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) continue;
      backups.push({ path, data: readFileSync(fd), mode: fdStat.mode & 0o777 });
    } finally {
      closeSync(fd);
    }
  }
  const restore = () => {
    if (backups.length === 0) return;
    try {
      const currentDir = lstatSync(outDir, { throwIfNoEntry: false });
      if (currentDir && (currentDir.isSymbolicLink() || !currentDir.isDirectory())) return;
      if (!currentDir) mkdirSync(outDir, { recursive: true });
      for (const { path, data, mode } of backups) {
        const existing = lstatSync(path, { throwIfNoEntry: false });
        if (existing && (existing.isSymbolicLink() || !existing.isFile())) continue;
        const tempPath = `${path}.restore-${process.pid}-${randomUUID()}`;
        try {
          writeFileSync(tempPath, data, { flag: "wx", mode });
          renameSync(tempPath, path);
        } catch {
          try { rmSync(tempPath, { force: true }); } catch { /* ignore temp cleanup */ }
        }
      }
    } catch { /* Best-effort restore; never mask the original failure. */ }
  };
  try {
    for (const { path } of backups) unlinkFile(path);
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

async function inspectIndex(cwd: string, provider: GraphProvider, runCrg: CrgRun, remainingMs: RemainingMs): Promise<RepairMode | "current"> {
  if (provider === "graphify") {
    let commit: string | undefined;
    try { commit = readGraphifyCommit(cwd); }
    catch { return "rebuild"; }
    return (await graphifyFreshness(cwd, commit, remainingMs)) === "current" ? "current" : "update";
  }
  try {
    const freshness = await readCrgFreshness(cwd, runCrg, remainingMs);
    return freshness === "current" ? "current" : freshness === "stale" ? "update" : "rebuild";
  } catch (error) {
    const classified = classifyNavigationError(error, provider);
    if (classified.kind === "env" || classified.kind === "timeout") throw classified;
    return "rebuild";
  }
}

async function refresh(cwd: string, provider: GraphProvider, options?: EnsureFreshOptions): Promise<void> {
  const remainingMs = repairBudget(provider, options?.timeoutMs);
  const state = stampPath(cwd, provider);
  const enteredAt = Date.now();
  const enteredPerf = performance.now();
  const { unlock, waited } = await lockRefresh(`${state}.lock`, remainingMs);
  const runGraphify = options?.runGraphify ?? runGraphifyCli;
  const runCrg = options?.runCrg ?? runCodeReviewGraph;
  let mode: RepairMode | undefined;
  let before: string | undefined;
  let persistFailure = true;
  try {
    const index = indexIdentity(cwd, provider);
    before = await fingerprintAsync(cwd, await isGitWorkspaceAsync(cwd, remainingMs), undefined, remainingMs);
    remainingMs();
    if (isVerified(state, before, index)) return;
    const lastRepair = readLastRepairFailure(cwd, provider);
    const local = localLastRepairs.get(repairKey(cwd, provider));
    const sameProcessPrior = !waited
      && local !== undefined
      && local.perf < enteredPerf
      && lastRepair !== undefined
      && local.completedAt === lastRepair.completedAt
      && local.fingerprint === lastRepair.fingerprint
      && local.kind === lastRepair.kind
      && local.message === lastRepair.message;
    if (lastRepair && !sameProcessPrior && lastRepair.completedAt >= enteredAt && lastRepair.fingerprint === before) {
      persistFailure = false;
      throw new NavigationError(lastRepair.kind, provider, lastRepair.message);
    }
    if (options?.sessionKey) {
      const cd = getProviderCooldown(cwd, options.sessionKey, provider);
      if (cd) {
        persistFailure = false;
        throw new NavigationError(cd.kind === "env" ? "env" : cd.kind === "timeout" ? "timeout" : "repair_failed", provider, cd.reason);
      }
    }
    if (index) {
      const inspection = await inspectIndex(cwd, provider, runCrg, remainingMs);
      // Matching commits don't cover local edits, new files, or reverted changes.
      mode = inspection === "current" ? "update" : inspection;
    } else {
      mode = "build";
    }

    const runRepairAction = async (action: RepairMode) => {
      remainingMs();
      // Recheck safety after CLI inspection and before a fallback touches the index.
      indexIdentity(cwd, provider);
      setActiveRepair(cwd, provider, action);
      let restoreGraphify: (() => void) | undefined;
      try {
        if (provider === "graphify") {
          if (action === "rebuild") restoreGraphify = backupAndRemoveGraphifyIndex(cwd);
          await runBounded(runGraphify, ["update", cwd], cwd, provider, remainingMs);
        } else {
          const args = action === "update" ? ["update", "--no-follow-symlinks", "--quiet", "--wait"]
            : ["build", "--no-follow-symlinks", "--quiet"];
          await runBounded(runCrg, withCrgRepo(args, cwd), cwd, provider, remainingMs);
        }
        await verifyAndStamp(cwd, provider, state, before!, { requireChange: false, runCrg, remainingMs });
        restoreGraphify = undefined;
      } catch (error) {
        restoreGraphify?.();
        throw error;
      }
    };

    rmSync(state, { force: true });
    try {
      await runRepairAction(mode);
    } catch (error) {
      const classified = classifyNavigationError(error, provider);
      if (mode !== "update" || classified.kind === "env" || classified.kind === "timeout"
        || /Workspace changed/i.test(classified.message)) throw classified;
      remainingMs();
      // A failed CLI command may have edited sources as well as its index.
      await confirmFingerprint(cwd, before, remainingMs);
      mode = "rebuild";
      await runRepairAction(mode);
    }
    audit(cwd, { event: "refresh", provider, action: mode, outcome: "success" });
  } catch (error) {
    const classified = classifyNavigationError(error, provider);
    if (persistFailure && before !== undefined && classified.kind !== "read_only") {
      const failure: LastRepairFailure = {
        fingerprint: before,
        kind: classified.kind,
        message: classified.message,
        completedAt: Date.now(),
      };
      try {
        writeJsonAtomic(lastRepairPath(cwd, provider), failure, { mode: 0o600 });
        localLastRepairs.set(repairKey(cwd, provider), { ...failure, perf: performance.now() });
      } catch { /* Best-effort failure coalescing persistence. */ }
    }
    audit(cwd, { event: "refresh", provider, action: mode, outcome: "failure", kind: classified.kind });
    throw classified;
  } finally {
    clearActiveRepair(cwd, provider);
    unlock();
  }
}

/** Resolve only for a verified index. Read-only requests never refresh or write cache state. */
export async function ensureFresh(cwd: string, provider: GraphProvider, readOnly: boolean, options?: EnsureFreshOptions): Promise<void> {
  if (readOnly) {
    if (await isIndexFreshAsync(cwd, provider)) return;
    throw new NavigationError("read_only", provider, `${provider} index is missing, stale or unverified; refresh is disabled in read-only mode.`);
  }
  try {
    cwd = realpathSync(cwd);
    const key = repairKey(cwd, provider);
    const existing = inFlightRepairs.get(key);
    if (existing) return await existing;
    const repair = refresh(cwd, provider, options).finally(() => inFlightRepairs.delete(key));
    inFlightRepairs.set(key, repair);
    await repair;
  } catch (error) {
    throw classifyNavigationError(error, provider);
  }
}

export async function startBackgroundRepair(cwd: string, provider: GraphProvider, options?: EnsureFreshOptions & {
  onComplete?: (outcome: "success" | "failure", error?: NavigationError) => void;
}): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
  let error: NavigationError | undefined;
  try { await ensureFresh(cwd, provider, false, options); }
  catch (failure) { error = classifyNavigationError(failure, provider); }
  try {
    await Promise.resolve(error ? options?.onComplete?.("failure", error) : options?.onComplete?.("success"));
  } catch { /* Background observers cannot reject the repair task. */ }
}

export function isRepairInFlight(cwd: string, provider: GraphProvider): boolean {
  try { return inFlightRepairs.has(repairKey(realpathSync(cwd), provider)); }
  catch { return false; }
}

export function getActiveRepairs(cwd: string): RepairActivity[] {
  try { cwd = realpathSync(cwd); }
  catch { return []; }
  return graphProviders.flatMap(provider => {
    const activity = activeRepairs.get(repairKey(cwd, provider));
    if (activity) return [{ ...activity }];
    try {
      const path = activityPath(cwd, provider);
      const marker = readJsonObject(path);
      const { mode, startedAt, pid } = marker;
      if (marker.cwd !== cwd || marker.provider !== provider || !isOneOf(mode, repairModes)
        || !isTimestamp(startedAt) || typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return [];
      if (!deadPid(pid)) return [{ provider, mode, cwd, startedAt, pid }];
      // Use the refresh lock before unlinking so a new repair's marker cannot be removed.
      const attempt = lockAttempt(`${stampPath(cwd, provider)}.lock`);
      try {
        const unlock = attempt.tryAcquire();
        if (unlock) {
          try {
            const current = readJsonObject(path);
            if (current.pid === pid && current.startedAt === startedAt) rmSync(path, { force: true });
          } finally { unlock(); }
        }
      } finally { attempt.dispose(); }
    } catch { /* Missing or invalid markers do not represent activity. */ }
    return [];
  });
}

export function subscribeRepairActivity(listener: () => void): () => void {
  activityListeners.add(listener);
  return () => { activityListeners.delete(listener); };
}

const isOneOf = <T extends string>(value: unknown, choices: readonly T[]): value is T =>
  choices.some(choice => choice === value);
const isTimestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const emptySessionState = (): SessionNavState => ({ bypasses: {}, cooldowns: {}, pendingFailures: [] });
const sessionPath = (cwd: string, sessionKey: string) =>
  join(cacheDir(realpathSync(cwd)), `session-${digest(sessionKey).slice(0, 16)}.json`);

export function rootSessionKey(sessionId?: string, parentSession?: string): string {
  const key = (parentSession ?? sessionId)?.trim();
  return key?.match(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i)?.[0] ?? (key || "default");
}

function isPendingFailure(value: unknown): value is PendingFailureGroup {
  return isPlainObject(value) && isOneOf(value.provider, navProviders) && isOneOf(value.kind, failureKinds)
    && typeof value.reason === "string" && typeof value.count === "number" && Number.isSafeInteger(value.count) && value.count > 0
    && Array.isArray(value.agents) && value.agents.every(agent => typeof agent === "string" && agent.trim())
    && isTimestamp(value.firstAt) && isTimestamp(value.lastAt);
}

function readSessionState(path: string): SessionNavState {
  const state = emptySessionState();
  try {
    const { bypasses, cooldowns, pendingFailures } = readJsonObject(path);
    if (!isPlainObject(bypasses) || !isPlainObject(cooldowns) || !Array.isArray(pendingFailures)) return state;
    for (const provider of navProviders) {
      const bypass = bypasses[provider];
      if (isPlainObject(bypass) && isTimestamp(bypass.since) && (bypass.reason === undefined || typeof bypass.reason === "string")) {
        state.bypasses[provider] = { since: bypass.since, reason: bypass.reason };
      }
      const cooldown = cooldowns[provider];
      if (isPlainObject(cooldown) && isOneOf(cooldown.kind, failureKinds) && typeof cooldown.reason === "string"
        && isTimestamp(cooldown.updatedAt) && (cooldown.until === undefined || isTimestamp(cooldown.until))) {
        state.cooldowns[provider] = { kind: cooldown.kind, reason: cooldown.reason, updatedAt: cooldown.updatedAt, until: cooldown.until };
      }
    }
    state.pendingFailures = pendingFailures.filter(isPendingFailure);
  } catch { /* Treat unreadable and corrupt state as absent. */ }
  return state;
}

export function getSessionNavState(cwd: string, sessionKey: string): SessionNavState {
  try { return readSessionState(sessionPath(cwd, sessionKey)); }
  catch { return emptySessionState(); }
}

// Session mutations are synchronous and brief, but sibling agents can share the file.
const sessionLockWait = new Int32Array(new SharedArrayBuffer(4));
function withSessionLock<T>(path: string, mutate: () => T): T {
  const attempt = lockAttempt(`${path}.lock`);
  const deadline = performance.now() + 1_000;
  try {
    for (;;) {
      const unlock = attempt.tryAcquire();
      if (unlock) {
        try { return mutate(); }
        finally { unlock(); }
      }
      if (performance.now() >= deadline) throw new Error(`Navigation session state is busy: ${path}.`);
      Atomics.wait(sessionLockWait, 0, 0, 10);
    }
  } finally { attempt.dispose(); }
}

function updateSessionState<T>(cwd: string, sessionKey: string, update: (state: SessionNavState) => T): T {
  const path = sessionPath(cwd, sessionKey);
  return withSessionLock(path, () => {
    const state = readSessionState(path);
    const result = update(state);
    writeJsonAtomic(path, state, { mode: 0o600 });
    return result;
  });
}

function clearProviderState(state: SessionNavState, provider: NavProvider) {
  delete state.bypasses[provider];
  delete state.cooldowns[provider];
  state.pendingFailures = state.pendingFailures.filter(entry => entry.provider !== provider);
}

export function isProviderBypassed(cwd: string, sessionKey: string, provider: NavProvider): boolean {
  return getSessionNavState(cwd, sessionKey).bypasses[provider] !== undefined;
}

export function setProviderBypass(cwd: string, sessionKey: string, provider: NavProvider, reason?: string): void {
  updateSessionState(cwd, sessionKey, state => {
    clearProviderState(state, provider);
    state.bypasses[provider] = { since: Date.now(), reason };
  });
}

export function clearProviderOverride(cwd: string, sessionKey: string, provider?: NavProvider): void {
  updateSessionState(cwd, sessionKey, state => {
    for (const key of provider ? [provider] : navProviders) clearProviderState(state, key);
  });
  try {
    const root = realpathSync(cwd);
    const targets: readonly GraphProvider[] = provider
      ? (isOneOf(provider, graphProviders) ? [provider] : [])
      : graphProviders;
    for (const target of targets) clearLastRepairFailure(root, target);
  } catch { /* Best effort if cwd no longer exists. */ }
}

export function getProviderCooldown(cwd: string, sessionKey: string, provider: NavProvider, now = Date.now()): CooldownEntry | undefined {
  const entry = getSessionNavState(cwd, sessionKey).cooldowns[provider];
  return entry?.until !== undefined && now >= entry.until ? undefined : entry;
}

export function recordProviderFailure(cwd: string, sessionKey: string, provider: NavProvider, kind: FailureKind, reason: string, now = Date.now()): CooldownEntry {
  return updateSessionState(cwd, sessionKey, state => state.cooldowns[provider] = {
    kind, reason, updatedAt: now, until: kind === "env" ? undefined : now + REPAIR_COOLDOWN_MS,
  });
}

export function recordPendingFailure(cwd: string, sessionKey: string, provider: NavProvider, kind: FailureKind, reason: string, agent?: string, now = Date.now()): void {
  updateSessionState(cwd, sessionKey, state => {
    let entry = state.pendingFailures.find(group => group.provider === provider && group.kind === kind && group.reason === reason);
    if (!entry) {
      entry = { provider, kind, reason, count: 0, agents: [], firstAt: now, lastAt: now };
      state.pendingFailures.push(entry);
    }
    entry.count++;
    entry.lastAt = now;
    if (agent?.trim() && !entry.agents.includes(agent)) entry.agents.push(agent);
  });
}

export function drainPendingFailures(cwd: string, sessionKey: string): PendingFailureGroup[] {
  const path = sessionPath(cwd, sessionKey);
  if (!readSessionState(path).pendingFailures.length) return [];
  return withSessionLock(path, () => {
    const state = readSessionState(path);
    const drained = state.pendingFailures;
    if (drained.length) writeJsonAtomic(path, { ...state, pendingFailures: [] }, { mode: 0o600 });
    return drained;
  });
}

export function cleanupSessionNavState(cwd: string, sessionKey: string): void {
  try { rmSync(sessionPath(cwd, sessionKey), { force: true }); }
  catch { /* The workspace or its cache may already have been removed. */ }
}
