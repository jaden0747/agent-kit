import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, rmdirSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { readJsonObject, writeJsonAtomic } from "./atomic-json.ts";
import { CRG_INDEX_RELATIVE, crgDirStatus, crgFreshness, parseCrgJson, runCodeReviewGraph, withCrgRepo } from "./crg.ts";
import { GRAPHIFY_INDEX_RELATIVE, checkGraphifyStaleness, graphifyDirStatus, runGraphifyCli } from "./graphify.ts";
import { findRecovery } from "./navigation-docs.ts";

type Provider = "crg" | "graphify";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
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

function git(cwd: string, args: string[], absentStatus?: number): Buffer | undefined {
  const result = spawnSync("git", args, {
    cwd, timeout: 15_000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (result.status === absentStatus) return undefined;
  throw new Error(`Could not fingerprint workspace: git ${args[0]} failed (${result.stderr.toString().trim()}).`);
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

const isGitWorkspace = (cwd: string) => git(cwd, ["rev-parse", "--is-inside-work-tree"], 128)?.toString().trim() === "true";
const metadata = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const gitHead = (cwd: string) => git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], 1)?.toString().trim();

export function workspaceHead(cwd: string): string | undefined {
  cwd = realpathSync(cwd);
  return isGitWorkspace(cwd) ? gitHead(cwd) : undefined;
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

function fingerprint(cwd: string, insideGit: boolean, snapshot?: Map<string, string>): string {
  const cache = cacheRoot();
  const head = insideGit ? gitHead(cwd) : undefined;
  const prefix = insideGit ? git(cwd, ["rev-parse", "--show-prefix"])!.toString().replace(/\n$/, "") : "";
  const hash = createHash("sha256").update(JSON.stringify([insideGit, head]));
  const dirty = insideGit
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none", "--", "."])!)
      .split("\0").filter(Boolean)
    : [...workspacePaths(cwd, cache)].sort().map(path => `?? ${path}`);
  if (insideGit && dirty.some(entry => entry[0] !== " " && entry[0] !== "?")) {
    hash.update(git(cwd, ["diff", "--cached", "--raw", "--no-abbrev", "-z", "--no-renames", "--", "."])!);
  }
  snapshot?.clear();
  for (const entry of dirty.sort()) {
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

/** Fingerprint HEAD and changes, optionally collecting absolute dirty worktree path identities. */
export function workspaceFingerprint(cwd: string, snapshot?: Map<string, string>): string {
  cwd = realpathSync(cwd);
  return fingerprint(cwd, isGitWorkspace(cwd), snapshot);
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

export function indexIdentity(cwd: string, provider: Provider): string | undefined {
  const index = join(cwd, provider === "crg" ? CRG_INDEX_RELATIVE : GRAPHIFY_INDEX_RELATIVE);
  const status = provider === "crg" ? crgDirStatus(cwd) : graphifyDirStatus(cwd);
  if (status === "unsafe") throw new Error(`Unsafe ${provider} index at ${index}.`);
  if (status === "missing") return undefined;
  const identity = metadata(lstatSync(index, { bigint: true }));
  if (provider !== "crg") return identity;
  try {
    const wal = lstatSync(`${index}-wal`, { bigint: true });
    if (!wal.isFile()) throw new Error(`Unsafe CRG journal at ${index}-wal.`);
    if (wal.size) return `${identity}/${metadata(wal)}`;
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
export function recoveryIdentity(cwd: string, provider: Provider): string | undefined {
  const before = indexIdentity(cwd, provider);
  if (!before) return undefined;
  const path = join(cwd, provider === "crg" ? CRG_INDEX_RELATIVE : GRAPHIFY_INDEX_RELATIVE);
  const main = fileDigest(path);
  const wal = provider === "crg" ? fileDigest(`${path}-wal`, true) : undefined;
  if (indexIdentity(cwd, provider) !== before) throw new Error(`${provider} index changed while reading recovery identity.`);
  return wal ? `${main}/${wal}` : main;
}

function isVerified(state: string, fingerprint: string, index: string | undefined): boolean {
  if (index === undefined) return false;
  try {
    const stamp = readJsonObject(state);
    return stamp.fingerprint === fingerprint && stamp.index === index;
  } catch {
    return false;
  }
}

async function lockRefresh(lock: string): Promise<() => void> {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = `${lock}-${owner}`;
  mkdirSync(candidate, { mode: 0o700 });
  const deadline = performance.now() + 150_000;
  try {
    mkdirSync(join(candidate, owner), { mode: 0o700 });
    for (;;) {
      try {
        // Rename acquires the lock atomically; an occupied lock is nonempty.
        renameSync(candidate, lock);
        return () => {
          rmdirSync(join(lock, owner));
          try { rmdirSync(lock); }
          catch (error) {
            if (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
          }
        };
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      let owners: string[];
      try { owners = readdirSync(lock); }
      catch (error) {
        if (!missing(error)) throw error;
        continue;
      }
      if (owners.length === 1) {
        const abandoned = /^([1-9]\d*)-[\da-f-]+$/.exec(owners[0]);
        if (abandoned) {
          try { process.kill(Number(abandoned[1]), 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              // Remove only this unique owner, never another process's lock.
              try { rmdirSync(join(lock, abandoned[0])); }
              catch (removeError) { if (!missing(removeError)) throw removeError; }
              continue;
            }
          }
        }
      }
      if (performance.now() >= deadline) throw new Error(`Navigation refresh lock is busy: ${lock}.`);
      await delay(50);
    }
  } finally {
    rmSync(candidate, { recursive: true, force: true });
  }
}

async function verifyIndex(cwd: string, provider: Provider): Promise<void> {
  if (provider === "graphify") {
    const graph = readJsonObject(join(cwd, GRAPHIFY_INDEX_RELATIVE));
    if (!Array.isArray(graph.nodes) || (!Array.isArray(graph.links) && !Array.isArray(graph.edges))) {
      throw new Error("Graphify did not produce a valid graph.");
    }
    const commit = typeof graph.built_at_commit === "string" ? graph.built_at_commit : undefined;
    if (checkGraphifyStaleness(cwd, commit).freshness === "stale") {
      throw new Error("Graphify still reports stale inputs after recovery.");
    }
    return;
  }
  const status = parseCrgJson(await runCodeReviewGraph(withCrgRepo(["status", "--json"], cwd), cwd));
  const unborn = status.vcs === "git" && status.built_at_commit === null && status.current_sha === ""
    && status.build_incomplete === false
    && !git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], 1);
  if (crgFreshness(status) !== "current" && !unborn) throw new Error("CRG did not report a current, complete index.");
}

async function verifyAndStamp(cwd: string, provider: Provider, state: string, before: string, beforeIndex: string | undefined) {
  if (workspaceFingerprint(cwd) !== before) throw new Error("Workspace changed during navigation refresh; retry.");
  const index = indexIdentity(cwd, provider);
  if (!index) throw new Error(`${provider} did not produce an index.`);
  if (recoveryIdentity(cwd, provider) === beforeIndex) throw new Error(`${provider} index contents did not change; cannot verify recovery.`);
  rmSync(state, { force: true });
  await verifyIndex(cwd, provider);
  const after = workspaceFingerprint(cwd);
  if (after !== before) throw new Error("Workspace changed during navigation refresh; retry.");
  if (indexIdentity(cwd, provider) !== index) throw new Error(`${provider} index changed during refresh verification.`);
  writeJsonAtomic(state, { fingerprint: after, index }, { mode: 0o600 });
}

/** Verify an index updated outside the guard using the pre-recovery digest and workspace fingerprint. */
export async function confirmRecovery(cwd: string, provider: Provider, beforeIndex: string | undefined, beforeFingerprint: string): Promise<void> {
  cwd = realpathSync(cwd);
  const state = join(cacheDir(cwd), `${provider}.json`);
  const unlock = await lockRefresh(`${state}.lock`);
  try {
    await verifyAndStamp(cwd, provider, state, beforeFingerprint, beforeIndex);
    audit(cwd, { event: "refresh", provider, action: "recovery", outcome: "success" });
  } catch (error) {
    audit(cwd, { event: "refresh", provider, action: "recovery", outcome: "failure" });
    throw error;
  } finally {
    unlock();
  }
}

/** Resolve only for a verified index. Read-only requests never refresh or write cache state. */
export async function ensureFresh(cwd: string, provider: Provider, readOnly: boolean): Promise<void> {
  cwd = realpathSync(cwd);
  const insideGit = isGitWorkspace(cwd);
  const state = join(cacheDir(cwd), `${provider}.json`);
  const lock = `${state}.lock`;
  if (readOnly) {
    if (!isVerified(state, fingerprint(cwd, insideGit), indexIdentity(cwd, provider))) {
      throw new Error(`${provider} index is missing, stale or unverified; refresh is disabled in read-only mode.`);
    }
    return;
  }
  const unlock = await lockRefresh(lock);
  try {
    const before = fingerprint(cwd, insideGit);
    const index = indexIdentity(cwd, provider);
    if (isVerified(state, before, index)) return;
    const paths = findRecovery(cwd, provider);
    if (paths.length) {
      throw new Error(`${provider} index is ${index ? "stale or unverified" : "missing"}. Read the workspace recovery instructions, follow the documented procedure, then verify recovery before retrying:\n${paths.map(path => `- ${path}`).join("\n")}`);
    }
    if (!index) {
      const path = provider === "crg" ? CRG_INDEX_RELATIVE : GRAPHIFY_INDEX_RELATIVE;
      throw new Error(`No existing ${provider} index at ${join(cwd, path)}. Automatic builds are disabled; build it explicitly and verify recovery before retrying.`);
    }
    const beforeIndex = recoveryIdentity(cwd, provider);
    rmSync(state, { force: true });
    try {
      if (provider === "graphify") await runGraphifyCli(["update", cwd], cwd);
      else await runCodeReviewGraph(withCrgRepo(["update", "--no-follow-symlinks", "--quiet", "--wait"], cwd), cwd);
      await verifyAndStamp(cwd, provider, state, before, beforeIndex);
      audit(cwd, { event: "refresh", provider, action: "update", outcome: "success" });
    } catch (error) {
      audit(cwd, { event: "refresh", provider, action: "update", outcome: "failure" });
      throw error;
    }
  } finally {
    unlock();
  }
}
