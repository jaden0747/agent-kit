import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
  const { mode, dirMode } = options;
  const resolvedDirMode = dirMode ?? (mode === 0o600 ? 0o700 : undefined);
  mkdirSync(dirname(filePath), {
    recursive: true,
    ...(resolvedDirMode !== undefined ? { mode: resolvedDirMode } : {}),
  });

  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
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
