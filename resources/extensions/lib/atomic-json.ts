import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Serialize short read/modify/write operations across Pi processes. Never hold
// this lock across UI interaction, or steal a slow writer's lock by age.
export async function withFileLock<T>(filePath: string, mutate: () => T): Promise<T> {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const lock = `${filePath}.lock`;
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt >= 50) throw Error(`Store busy; retry or check for an abandoned lock: ${lock}`);
      await delay(20);
    }
  }
  try { return await mutate(); }
  finally { rmdirSync(lock); }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Reads a JSON object from disk, returning `{}` if missing.
 * Throws on invalid JSON or non-object roots so callers never overwrite corrupted files.
 */
export function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const value: unknown = JSON.parse(raw);
  if (!isPlainObject(value)) throw Error(`Expected a JSON object: ${filePath}`);
  return value;
}

export interface WriteJsonAtomicOptions {
  mode?: number;
  dirMode?: number;
}

/**
 * Atomically writes formatted JSON via a unique `wx` temp file and rename, cleaning up on error.
 */
export function writeJsonAtomic(filePath: string, value: unknown, options: WriteJsonAtomicOptions = {}): void {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

export function writeTextAtomic(filePath: string, payload: string, options: WriteJsonAtomicOptions = {}): void {
  const { mode, dirMode } = options;
  const resolvedDirMode = dirMode ?? (mode === 0o600 ? 0o700 : undefined);
  mkdirSync(dirname(filePath), {
    recursive: true,
    ...(resolvedDirMode !== undefined ? { mode: resolvedDirMode } : {}),
  });

  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tempPath, payload, {
      encoding: "utf8",
      flag: "wx",
      ...(mode !== undefined ? { mode } : {}),
    });
    if (mode !== undefined) chmodSync(tempPath, mode);
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // ignore temp cleanup errors
    }
    throw error;
  }
}
