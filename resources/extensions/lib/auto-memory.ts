import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { withFileLock, writeTextAtomic } from "./atomic-json.ts";

// Storage/routing logic for the auto-memory extension (plan.md). Pure logic +
// file IO only: no Pi imports, no TUI ops, never deletes anything.

export type MemoryType = "pref" | "feedback" | "project" | "ref";
export type MemoryLayer = "global" | "project";

export interface MemoryEntry {
  date: string; // YYYY-MM-DD
  type: MemoryType;
  text: string;
}

const GLOBAL_TYPES: ReadonlySet<MemoryType> = new Set(["pref", "feedback"]);
// Date check is intentionally lenient: shape only, not calendar validity.
const ENTRY_LINE = /^- \[(\d{4}-\d{2}-\d{2})\]\[(pref|feedback|project|ref)\] (.*)$/;

/** Kit precedent (workflow.ts, pstash.ts): PI_CODING_AGENT_DIR wins over ~/.pi/agent. */
export function memoryRoot(agentDir?: string): string {
  const base = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(base, "memory");
}

/**
 * Project key = readable slug, mirroring Pi's own session-dir encoding
 * (pi-coding-agent session-manager getDefaultSessionDirPath), so a project's
 * memory dir sits alongside its `~/.pi/agent/sessions/<slug>` dir.
 * Known limitation (inherited, kept deliberately platform-consistent):
 * `/a/b` and `/a-b` slug to the same key.
 */
export function projectKey(projectPath: string): string {
  const resolved = resolve(projectPath);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function globalLayerPath(root: string): string {
  return join(root, "global", "MEMORY.md");
}

export function projectLayerPath(root: string, key: string): string {
  return join(root, key, "MEMORY.md");
}

export function archiveLayerPath(root: string, timestamp: string): string {
  // Defensive: the timestamp names a directory, so it must not be empty and must not carry separators.
  if (!timestamp?.trim()) throw Error("Archive timestamp is empty");
  if (/[/\\]/.test(timestamp)) throw Error(`Archive timestamp contains a path separator: ${timestamp}`);
  return join(root, "_archive", timestamp, "MEMORY.md");
}

export function layerForType(type: MemoryType): MemoryLayer {
  return GLOBAL_TYPES.has(type) ? "global" : "project";
}

export function serializeEntry(entry: MemoryEntry): string {
  // Collapse newlines so an entry stays one tagged line and the file roundtrips.
  return `- [${entry.date}][${entry.type}] ${entry.text.replace(/\s*\n\s*/g, " ")}`;
}

export function parseEntryLine(line: string): MemoryEntry | undefined {
  const match = ENTRY_LINE.exec(line);
  if (!match) return undefined;
  return { date: match[1], type: match[2] as MemoryType, text: match[3] };
}

/** Tagged entries only; untagged lines are dropped on a rewrite (compaction owns cleanup). */
export function parseMemoryFile(content: string): MemoryEntry[] {
  return content.split(/\r?\n/).map(parseEntryLine).filter((entry): entry is MemoryEntry => entry !== undefined);
}

export function serializeMemory(entries: MemoryEntry[]): string {
  if (entries.length === 0) return "";
  return entries.map((entry) => serializeEntry(entry)).join("\n") + "\n";
}

// Initial deterministic reject set (plan.md open uncertainty #1); iterate as
// false positives/negatives surface. The structured result lets the tool
// notify the user instead of guessing what matched.
const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["OpenAI/Anthropic-style API key", /\bsk-[A-Za-z0-9_-]{16,}/],
  ["GitHub personal access token", /\bghp_[A-Za-z0-9]{20,}/],
  ["AWS access key ID", /\bAKIA[0-9A-Z]{16}\b/],
  ["PEM private key block", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  // `secret` omitted: prose like "the secret = confidentiality" is a false positive.
  ["password/token/api_key-style assignment", /\b(password|passwd|token|api[_-]?key)\s*[:=]\s*\S{6,}/i],
  // Whitespace-anchored so a 40+ char run inside a URL path cannot trigger this
  // (URL-internal runs are preceded by `.`/`/`, never whitespace). The trailing
  // anchor also accepts sentence punctuation so a trailing blob is still caught.
  ["long base64 blob", /(?:^|\s)[A-Za-z0-9+/]{40,}={0,2}(?:\s|$|[.,;:!?"'])/],
  // Known tradeoff: also rejects pure-hex URL segments ≥32 chars (git-SHA-like).
  ["long hex blob (note: also catches 40-char git SHAs)", /\b[0-9a-fA-F]{32,}\b/],
];

export type SecretScan = { ok: true } | { ok: false; reason: string };

export function scanForSecrets(text: string): SecretScan {
  for (const [label, pattern] of SECRET_PATTERNS) {
    if (pattern.test(text)) return { ok: false, reason: `Entry looks like it contains a secret (${label}).` };
  }
  return { ok: true };
}

/** Soft nudge threshold only (plan.md decision 7): nudge, never delete. */
export const NUDGE_THRESHOLD_BYTES = 16 * 1024;

export function exceedsNudgeThreshold(byteLength: number): boolean {
  return byteLength > NUDGE_THRESHOLD_BYTES;
}

/** Kit backup convention (lib/fsutil.mjs): ISO timestamp with colons dashed. */
export function archiveTimestamp(date: Date = new Date()): string {
  return date.toISOString().replaceAll(":", "-");
}

// Minimal replication of lib/fsutil.mjs assertNoSymlink: the repo lib/ is not
// synced into ~/.pi/agent/extensions, so it is not importable from here.
function assertNoSymlink(path: string, stopAt = homedir()): void {
  const stop = resolve(stopAt);
  for (let p = resolve(path); p !== stop && p !== dirname(p); p = dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw Error(`Refusing to modify through a link: ${p}`);
    }
  }
}

/** Atomic tmp+rename write, 0600 file / 0700 dirs, symlink-guarded (fsutil.mjs pattern). */
export function writeMemoryFile(path: string, content: string): void {
  assertNoSymlink(path);
  writeTextAtomic(path, content, { mode: 0o600 });
}

function readLayer(layerPath: string): MemoryEntry[] {
  if (!existsSync(layerPath)) return [];
  return parseMemoryFile(readFileSync(layerPath, "utf8"));
}

/**
 * Lock-protected append (precedents: workflow.ts, pstash.ts, subagent-profiles.ts):
 * withFileLock serializes the read→append→write cycle across sessions so
 * concurrent appends cannot interleave and lose entries.
 */
export async function appendEntry(layerPath: string, entry: MemoryEntry): Promise<void> {
  await withFileLock(layerPath, () => {
    writeMemoryFile(layerPath, serializeMemory([...readLayer(layerPath), entry]));
  });
}

/** Lock-protected rewrite: `change` maps the current entries to the new set. */
export async function mutateLayer(layerPath: string, change: (entries: MemoryEntry[]) => MemoryEntry[]): Promise<void> {
  await withFileLock(layerPath, () => {
    writeMemoryFile(layerPath, serializeMemory(change(readLayer(layerPath))));
  });
}

/**
 * Write `content` to _archive/<timestamp>/MEMORY.md, suffixing a same-millisecond
 * collision so two archives never overwrite each other. Returns the archive path.
 */
function writeArchiveCopy(root: string, content: string, timestamp: string): string {
  let stamp = timestamp;
  if (existsSync(archiveLayerPath(root, stamp))) stamp = `${stamp}-${randomBytes(4).toString("hex")}`;
  const archivePath = archiveLayerPath(root, stamp);
  writeMemoryFile(archivePath, content);
  return archivePath;
}

/**
 * Copy a layer file to _archive/<timestamp>/MEMORY.md before a rewrite.
 * Returns the archive path, or undefined (no-op) when the layer file is missing.
 */
export function archiveLayerFile(root: string, layerPath: string, timestamp = archiveTimestamp()): string | undefined {
  if (!existsSync(layerPath)) return undefined;
  return writeArchiveCopy(root, readFileSync(layerPath, "utf8"), timestamp);
}

