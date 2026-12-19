import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { arch as osArch, homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  TMUX_BUILD_RELEASE,
  TMUX_BUILD_VERSION,
  TMUX_BUILDS,
  parseTmuxVersion,
  patchTmuxConf,
  supportsDec2026Sync,
  type PatchTmuxConfResult,
  type TmuxVersion,
} from "./lib/tmux-truecolor.ts";

export {
  TMUX_BUILD_VERSION,
  TMUX_BUILDS,
  parseTmuxVersion,
  patchTmuxConf,
  supportsDec2026Sync,
  type PatchTmuxConfResult,
};

const TMUX_CMD_TIMEOUT_MS = 5_000;
const TAR_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 30_000;

function writeTextAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  let mode: number | undefined;
  try {
    mode = statSync(filePath).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore temp cleanup errors
    }
    throw error;
  }
}

function readExec(run: typeof execFileSync, bin: string, args: string[]): string | undefined {
  try {
    return String(
      run(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: TMUX_CMD_TIMEOUT_MS }),
    ).trim();
  } catch {
    return undefined;
  }
}

function trySetLiveTmuxColorTerm(run: typeof execFileSync): boolean {
  try {
    run("tmux", ["set-environment", "-g", "COLORTERM", "truecolor"], {
      stdio: "ignore",
      timeout: TMUX_CMD_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

function tryEnableLiveTmuxSync(run: typeof execFileSync): boolean {
  const current = readExec(run, "tmux", ["show-options", "-gs", "terminal-features"]);
  if (current === undefined) return false;
  if (/:sync\b/.test(current)) return true;
  try {
    run("tmux", ["set-option", "-as", "terminal-features", ",xterm*:sync"], {
      stdio: "ignore",
      timeout: TMUX_CMD_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

function isDirInPath(dir: string, pathEnv: string): boolean {
  return pathEnv.split(delimiter).includes(dir);
}

export interface InstallTmuxOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  home?: string;
  fetchImpl?: typeof fetch;
  exec?: typeof execFileSync;
}

export async function installLatestTmux(options: InstallTmuxOptions = {}): Promise<{
  installed: boolean;
  path?: string;
  version?: string;
  error?: string;
}> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? osArch();
  const build = TMUX_BUILDS[`${platform}-${arch}`];
  if (!build) {
    return { installed: false, error: `No prebuilt tmux ${TMUX_BUILD_VERSION} binary for ${platform}-${arch}` };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const run = options.exec ?? execFileSync;
  const localBin = join(options.home ?? homedir(), ".local", "bin");
  const target = join(localBin, "tmux");
  const tmpDir = mkdtempSync(join(tmpdir(), "tmux-upgrade-"));
  let staged: string | undefined;

  try {
    const response = await fetchImpl(`${TMUX_BUILD_RELEASE}/${build.asset}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw Error(`Download failed (HTTP ${response.status}) for ${build.asset}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== build.sha256) {
      throw Error(`SHA-256 mismatch for ${build.asset}`);
    }

    const archivePath = join(tmpDir, build.asset);
    writeFileSync(archivePath, bytes);
    run("tar", ["-xzf", archivePath, "-C", tmpDir], { stdio: "ignore", timeout: TAR_TIMEOUT_MS });

    const extracted = join(tmpDir, "tmux");
    if (!existsSync(extracted)) {
      throw Error(`Extracted archive did not contain tmux binary`);
    }

    mkdirSync(localBin, { recursive: true });
    staged = join(localBin, `.tmux.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    copyFileSync(extracted, staged);
    chmodSync(staged, 0o755);
    renameSync(staged, target);
    staged = undefined;

    const version = readExec(run, target, ["-V"]);
    return { installed: true, path: target, version };
  } catch (error) {
    if (staged) {
      try {
        unlinkSync(staged);
      } catch {
        // ignore staged cleanup errors
      }
    }
    return { installed: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface FixTmuxColorOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  home?: string;
  pathEnv?: string;
  exec?: typeof execFileSync;
  fetchImpl?: typeof fetch;
  upgrade?: boolean;
}

interface TmuxEnvironmentProbe {
  liveColorApplied: boolean;
  liveSyncApplied: boolean;
  serverVersionRaw: string | undefined;
  serverVersion: TmuxVersion | undefined;
  localVersionRaw: string | undefined;
  localOk: boolean;
  pathOk: boolean;
}

function probeTmuxEnvironment(run: typeof execFileSync, localTmux: string): TmuxEnvironmentProbe {
  const liveColorApplied = trySetLiveTmuxColorTerm(run);
  const liveSyncApplied = liveColorApplied ? tryEnableLiveTmuxSync(run) : false;
  const serverVersionRaw = liveColorApplied ? readExec(run, "tmux", ["display-message", "-p", "#{version}"]) : undefined;
  const serverVersion = serverVersionRaw ? parseTmuxVersion(serverVersionRaw) : undefined;

  const localVersionRaw = existsSync(localTmux) ? readExec(run, localTmux, ["-V"]) : undefined;
  const pathVersionRaw = readExec(run, "tmux", ["-V"]);
  const localOk = supportsDec2026Sync(localVersionRaw ? parseTmuxVersion(localVersionRaw) : undefined);
  const pathOk = supportsDec2026Sync(pathVersionRaw ? parseTmuxVersion(pathVersionRaw) : undefined);

  return {
    liveColorApplied,
    liveSyncApplied,
    serverVersionRaw,
    serverVersion,
    localVersionRaw,
    localOk,
    pathOk,
  };
}

async function maybeUpgradeTmux(
  probe: TmuxEnvironmentProbe,
  params: {
    platform: NodeJS.Platform;
    arch?: string;
    home: string;
    localTmux: string;
    fetchImpl?: typeof fetch;
    run: typeof execFileSync;
    upgrade?: boolean;
  },
): Promise<{ upgradeNote?: string; upgradeWarning: boolean; usableTmuxBin: string }> {
  let upgradeNote: string | undefined;
  let upgradeWarning = false;
  let usableTmuxBin = probe.localOk ? params.localTmux : "tmux";

  if (!probe.localOk && !probe.pathOk && params.upgrade !== false) {
    const installed = await installLatestTmux({
      platform: params.platform,
      arch: params.arch,
      home: params.home,
      fetchImpl: params.fetchImpl,
      exec: params.run,
    });
    if (installed.installed) {
      usableTmuxBin = installed.path ?? params.localTmux;
      upgradeNote = `installed ${installed.version ?? `tmux ${TMUX_BUILD_VERSION}`} to ${usableTmuxBin}`;
    } else {
      upgradeWarning = true;
      upgradeNote = `could not upgrade tmux automatically (${installed.error}); install tmux 3.7+ manually for flicker-free DEC 2026 buffering`;
    }
  } else if (probe.localOk && !probe.pathOk) {
    upgradeNote = `${probe.localVersionRaw} is already installed at ${params.localTmux} (run rehash or ensure ~/.local/bin is before /usr/bin in PATH)`;
  }

  return { upgradeNote, upgradeWarning, usableTmuxBin };
}

function buildTmuxFixMessage(params: {
  confPath: string;
  patched: PatchTmuxConfResult;
  changed: boolean;
  probe: TmuxEnvironmentProbe;
  upgradeNote?: string;
  upgradeWarning: boolean;
  usableTmuxBin: string;
  localBin: string;
  localTmux: string;
  pathEnv: string;
}): string {
  const { patched, probe } = params;
  const added: string[] = [];
  if (patched.addedRgbOverride) added.push("RGB terminal-overrides");
  if (patched.addedColorTerm) added.push("COLORTERM=truecolor");
  if (patched.addedSyncFeature) added.push("xterm*:sync");

  const parts = [
    params.changed
      ? `Updated ${params.confPath} (added ${added.join(", ")})`
      : `${params.confPath} already configures RGB, COLORTERM=truecolor, and xterm*:sync`,
  ];

  if (params.upgradeNote) parts.push(params.upgradeNote);

  if (probe.liveColorApplied) {
    parts.push(
      probe.liveSyncApplied
        ? "applied COLORTERM=truecolor and xterm*:sync to the running tmux server"
        : "applied COLORTERM=truecolor to the running tmux server",
    );
  } else {
    parts.push("no running tmux server updated (new sessions will load ~/.tmux.conf)");
  }

  if (probe.localOk || (params.upgradeNote && !params.upgradeWarning)) {
    if (!isDirInPath(params.localBin, params.pathEnv)) {
      parts.push(`add ${params.localBin} to PATH so tmux resolves to the upgraded binary`);
    }
  }

  if (probe.liveColorApplied && probe.serverVersion && !supportsDec2026Sync(probe.serverVersion)) {
    const restartCmd =
      params.usableTmuxBin === params.localTmux
        ? "tmux kill-server && rehash && ~/.local/bin/tmux"
        : "tmux kill-server && tmux";
    parts.push(`running tmux server is ${probe.serverVersionRaw} — restart with: ${restartCmd}`);
  } else if (patched.addedRgbOverride && probe.liveColorApplied) {
    parts.push("restart tmux so terminal-overrides :RGB takes effect");
  } else {
    parts.push("open a new tmux pane and restart pi (or run COLORTERM=truecolor pi)");
  }

  return parts.join(". ") + ".";
}

export async function applyTmuxTruecolorFix(options: FixTmuxColorOptions = {}): Promise<{
  level: "info" | "warning";
  message: string;
}> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return {
      level: "info",
      message:
        "Run /fix-tmux-color inside WSL where tmux runs (native Windows Terminal already enables truecolor via WT_SESSION).",
    };
  }

  const home = options.home ?? homedir();
  const run = options.exec ?? execFileSync;
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  const localBin = join(home, ".local", "bin");
  const localTmux = join(localBin, "tmux");

  const confPath = join(home, ".tmux.conf");
  const existing = existsSync(confPath) ? readFileSync(confPath, "utf8") : "";
  const patched = patchTmuxConf(existing);
  const changed = patched.addedColorTerm || patched.addedRgbOverride || patched.addedSyncFeature;

  if (changed) {
    writeTextAtomic(confPath, patched.next);
  }

  const probe = probeTmuxEnvironment(run, localTmux);
  const { upgradeNote, upgradeWarning, usableTmuxBin } = await maybeUpgradeTmux(probe, {
    platform,
    arch: options.arch,
    home,
    localTmux,
    fetchImpl: options.fetchImpl,
    run,
    upgrade: options.upgrade,
  });

  const message = buildTmuxFixMessage({
    confPath,
    patched,
    changed,
    probe,
    upgradeNote,
    upgradeWarning,
    usableTmuxBin,
    localBin,
    localTmux,
    pathEnv,
  });

  return { level: upgradeWarning ? "warning" : "info", message };
}

export default function tmuxTruecolor(pi: ExtensionAPI) {
  pi.registerCommand("fix-tmux-color", {
    description:
      "Enable 24-bit truecolor + DEC 2026 sync in ~/.tmux.conf and upgrade tmux to 3.8a if needed (fixes WSL tmux banding/flicker)",
    handler: async (_args, ctx) => {
      const result = await applyTmuxTruecolorFix();
      ctx.ui.notify(result.message, result.level);
    },
  });
}
