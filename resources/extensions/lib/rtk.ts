import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { readJsonObject, writeJsonAtomic } from "./atomic-json.ts";

export interface RtkState {
  enabled: boolean;
}

export interface RtkCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

export type RtkCommandRunner = (
  bin: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<RtkCommandResult>;

export type RewriteOutcome =
  | { kind: "rewritten"; command: string; exitCode: 0 | 3 }
  | { kind: "blocked"; reason: string }
  | {
      kind: "unchanged";
      reason: "disabled" | "no_bin" | "skipped" | "unsupported" | "same" | "error";
      exitCode?: number | null;
    };

export interface RewriteOptions {
  enabled: boolean;
  bin: string | undefined;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  runner?: RtkCommandRunner;
}

export interface RtkStatusInfo {
  enabled: boolean;
  disabledByEnv: boolean;
  bin: string | undefined;
  version: string | undefined;
  rewriteCount: number;
  lastCommand?: string;
}

const DEFAULT_REWRITE_TIMEOUT_MS = 500;
const ALREADY_RTK_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:["']?[^"'\s]*[/\\])?rtk(?:\.exe)?["']?(?:\s|$)/;
const INLINE_BYPASS_RE = /(?:^|\s)(?:RTK_DISABLED|RTK_BYPASS)=(?:1|true|yes)(?:\s|$)/i;

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  return /^(?:1|true|yes|on)$/i.test(value.trim());
}

function isFalsyFlag(value: string | undefined): boolean {
  if (!value) return false;
  return /^(?:0|false|no|off)$/i.test(value.trim());
}

export function isDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isFalsyFlag(env.PI_KIT_RTK) ||
    isTruthyFlag(env.RTK_DISABLED) ||
    isTruthyFlag(env.RTK_BYPASS)
  );
}

export function findRtkBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  userHome: string = homedir(),
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const win = platform === "win32";
  const p = win ? win32 : posix;
  const binName = win ? "rtk.exe" : "rtk";
  const sep = win ? ";" : ":";

  for (const entry of (env.PATH ?? "").split(sep)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !p.isAbsolute(dir)) continue;
    const candidate = p.join(dir, binName);
    if (exists(candidate)) return candidate;
  }

  const candidates: string[] = [];
  const installDir = env.RTK_INSTALL_DIR?.trim();
  if (installDir) candidates.push(p.join(installDir, binName));

  if (win) {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      candidates.push(p.join(localAppData, "Microsoft", "WinGet", "Links", binName));
      candidates.push(p.join(localAppData, "Programs", "rtk", binName));
    }
    candidates.push(p.join(userHome, ".cargo", "bin", binName));
    candidates.push(p.join(userHome, ".local", "bin", binName));
  } else {
    candidates.push(
      p.join(userHome, ".local", "bin", binName),
      p.join(userHome, ".cargo", "bin", binName),
      "/opt/homebrew/bin/rtk",
      "/usr/local/bin/rtk",
    );
  }

  return candidates.find((candidate) => exists(candidate));
}

export function shouldAttemptRewrite(
  command: string,
  options: { enabled: boolean; env?: NodeJS.ProcessEnv },
): boolean {
  if (!options.enabled || isDisabledByEnv(options.env)) return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (ALREADY_RTK_RE.test(trimmed)) return false;
  if (INLINE_BYPASS_RE.test(trimmed)) return false;
  return true;
}

export function defaultStatePath(agentDir: string): string {
  return join(agentDir, "rtk.json");
}

export function loadRtkState(filePath: string): RtkState {
  try {
    const raw = readJsonObject(filePath);
    if (typeof raw.enabled === "boolean") return { enabled: raw.enabled };
    return { enabled: true };
  } catch {
    return { enabled: true };
  }
}

export function saveRtkState(filePath: string, state: RtkState): void {
  writeJsonAtomic(filePath, { enabled: state.enabled }, { mode: 0o600 });
}

export function runRtkCommand(
  bin: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<RtkCommandResult> {
  return new Promise((resolve) => {
    execFile(
      bin,
      [...args],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          return;
        }
        const err = error as NodeJS.ErrnoException & { status?: number; code?: string | number };
        const numericCode = typeof err.code === "number" ? err.code : typeof err.status === "number" ? err.status : null;
        resolve({
          exitCode: numericCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          error: err,
        });
      },
    );
  });
}

export async function rewriteBashCommand(
  command: string,
  options: RewriteOptions,
): Promise<RewriteOutcome> {
  if (!options.enabled || isDisabledByEnv(options.env)) {
    return { kind: "unchanged", reason: "disabled" };
  }
  if (!options.bin) {
    return { kind: "unchanged", reason: "no_bin" };
  }
  if (!shouldAttemptRewrite(command, { enabled: options.enabled, env: options.env })) {
    return { kind: "unchanged", reason: "skipped" };
  }

  const runner = options.runner ?? runRtkCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REWRITE_TIMEOUT_MS;

  let result: RtkCommandResult;
  try {
    result = await runner(options.bin, ["rewrite", "--", command], timeoutMs);
  } catch {
    return { kind: "unchanged", reason: "error" };
  }

  const { exitCode } = result;
  if (exitCode === 0 || exitCode === 3) {
    const rewritten = result.stdout.replace(/\r?\n$/, "");
    if (!rewritten.trim() || rewritten === command || rewritten.trim() === command.trim()) {
      return { kind: "unchanged", reason: "same", exitCode };
    }
    return { kind: "rewritten", command: rewritten, exitCode };
  }

  if (exitCode === 2) {
    const message = result.stdout.trim();
    if (message) return { kind: "blocked", reason: message };
    return { kind: "unchanged", reason: "unsupported", exitCode: 2 };
  }

  if (exitCode === 1) {
    return { kind: "unchanged", reason: "unsupported", exitCode: 1 };
  }

  return { kind: "unchanged", reason: "error", exitCode };
}

export function parseRtkVersion(raw: string): string | undefined {
  return raw.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0];
}

export function formatRtkStatus(info: RtkStatusInfo): string {
  const stateLabel = info.disabledByEnv
    ? "disabled (env)"
    : !info.enabled
      ? "off"
      : !info.bin
        ? "inactive (rtk binary not found)"
        : "on";
  const parts = [`RTK: ${stateLabel}`];
  if (info.bin) {
    parts.push(info.version ? `v${info.version} (${info.bin})` : info.bin);
  }
  parts.push(`rewrites this session: ${info.rewriteCount}`);
  if (info.lastCommand) {
    const preview = info.lastCommand.length > 80 ? `${info.lastCommand.slice(0, 77)}...` : info.lastCommand;
    parts.push(`last: ${preview}`);
  }
  return parts.join(" | ");
}
