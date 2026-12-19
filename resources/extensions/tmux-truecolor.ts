import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch as osArch, homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const COLORTERM_LINE = "set-environment -g COLORTERM truecolor";
const RGB_OVERRIDE_LINE = 'set -ag terminal-overrides ",xterm-256color:RGB"';
const SYNC_FEATURE_LINE = 'set -as terminal-features ",xterm*:sync"';

const COLORTERM_RE =
  /^\s*(?:set-environment|setenv)\s+(?:-\w+\s+)*COLORTERM\s+(?:"(?:truecolor|24bit)"|'(?:truecolor|24bit)'|(?:truecolor|24bit))(?:\s*(?:#.*)?)$/;
const RGB_OVERRIDE_RE =
  /^\s*(?:set|set-option)\s+(?:-\w+\s+)*(?:terminal-overrides|terminal-features)\s+(?:"[^"]*:(?:RGB|Tc)\b[^"]*"|'[^']*:(?:RGB|Tc)\b[^']*'|\S*:(?:RGB|Tc)\b)/;
const SYNC_FEATURE_RE =
  /^\s*(?:set|set-option)\s+(?:-\w+\s+)*terminal-features\s+(?:"[^"]*:sync\b[^"]*"|'[^']*:sync\b[^']*'|\S*:sync\b)/;
const ANCHOR_RE =
  /^\s*(?:set|set-option)\s+(?:-\w+\s+)*(?:terminal-overrides|terminal-features|default-terminal)\b/;

export const TMUX_BUILD_VERSION = "3.8a";
const TMUX_BUILD_RELEASE = `https://github.com/tmux/tmux-builds/releases/download/v${TMUX_BUILD_VERSION}`;

export const TMUX_BUILDS: Record<string, { asset: string; sha256: string }> = {
  "linux-x64": {
    asset: `tmux-${TMUX_BUILD_VERSION}-linux-x86_64.tar.gz`,
    sha256: "246a351ab97115f5ed73b76e34cf483e7fdfbee36ba0b1d2ccac6b3210b59c20",
  },
  "linux-arm64": {
    asset: `tmux-${TMUX_BUILD_VERSION}-linux-arm64.tar.gz`,
    sha256: "8ded7724c932105d36caa6a3ba841f9dd4f31ae825c4c5e1edce8fd9a30ecca2",
  },
  "darwin-x64": {
    asset: `tmux-${TMUX_BUILD_VERSION}-macos-x86_64.tar.gz`,
    sha256: "d672f75b75151c27554ba0bd2ed18077db3d4117546381ec38ae5e669b2a2aba",
  },
  "darwin-arm64": {
    asset: `tmux-${TMUX_BUILD_VERSION}-macos-arm64.tar.gz`,
    sha256: "548ea629c0439c44d8fdae413af509aa26e1ede9fc579fd9bdd731ef7d918aa9",
  },
};

export interface PatchTmuxConfResult {
  next: string;
  addedColorTerm: boolean;
  addedRgbOverride: boolean;
  addedSyncFeature: boolean;
}

export function patchTmuxConf(content: string): PatchTmuxConfResult {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNewline = content.length > 0 && content.endsWith("\n");
  const lines = content.length === 0 ? [] : content.split(/\r?\n/);
  if (hasTrailingNewline) lines.pop();

  let hasColorTerm = false;
  let hasRgbOverride = false;
  let hasSyncFeature = false;
  let anchorIndex = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*#/.test(line)) continue;
    if (COLORTERM_RE.test(line)) hasColorTerm = true;
    if (RGB_OVERRIDE_RE.test(line)) hasRgbOverride = true;
    if (SYNC_FEATURE_RE.test(line)) hasSyncFeature = true;
    if (ANCHOR_RE.test(line)) anchorIndex = i;
  }

  const toInsert: string[] = [];
  if (!hasRgbOverride) toInsert.push(RGB_OVERRIDE_LINE);
  if (!hasColorTerm) toInsert.push(COLORTERM_LINE);
  if (!hasSyncFeature) toInsert.push(SYNC_FEATURE_LINE);

  if (toInsert.length === 0) {
    return { next: content, addedColorTerm: false, addedRgbOverride: false, addedSyncFeature: false };
  }

  if (anchorIndex >= 0) {
    lines.splice(anchorIndex + 1, 0, ...toInsert);
  } else {
    lines.push(...toInsert);
  }

  return {
    next: lines.join(eol) + eol,
    addedColorTerm: !hasColorTerm,
    addedRgbOverride: !hasRgbOverride,
    addedSyncFeature: !hasSyncFeature,
  };
}

export function parseTmuxVersion(output: string): { major: number; minor: number } | undefined {
  const match = /(?:^|\s|-)(\d+)\.(\d+)/.exec(output.trim());
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

export function supportsDec2026Sync(version: { major: number; minor: number } | undefined): boolean {
  if (!version) return false;
  return version.major > 3 || (version.major === 3 && version.minor >= 7);
}

function readExec(run: typeof execFileSync, bin: string, args: string[]): string | undefined {
  try {
    return String(run(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).trim();
  } catch {
    return undefined;
  }
}

function trySetLiveTmuxColorTerm(run: typeof execFileSync): boolean {
  try {
    run("tmux", ["set-environment", "-g", "COLORTERM", "truecolor"], { stdio: "ignore" });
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
    run("tmux", ["set-option", "-as", "terminal-features", ",xterm*:sync"], { stdio: "ignore" });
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

  try {
    const response = await fetchImpl(`${TMUX_BUILD_RELEASE}/${build.asset}`);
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
    run("tar", ["-xzf", archivePath, "-C", tmpDir], { stdio: "ignore" });

    const extracted = join(tmpDir, "tmux");
    if (!existsSync(extracted)) {
      throw Error(`Extracted archive did not contain tmux binary`);
    }

    mkdirSync(localBin, { recursive: true });
    const staged = join(localBin, `.tmux.tmp.${process.pid}`);
    copyFileSync(extracted, staged);
    chmodSync(staged, 0o755);
    renameSync(staged, target);

    const version = readExec(run, target, ["-V"]);
    return { installed: true, path: target, version };
  } catch (error) {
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
    writeFileSync(confPath, patched.next, "utf8");
  }

  const liveColorApplied = trySetLiveTmuxColorTerm(run);
  const liveSyncApplied = liveColorApplied ? tryEnableLiveTmuxSync(run) : false;
  const serverVersionRaw = liveColorApplied ? readExec(run, "tmux", ["display-message", "-p", "#{version}"]) : undefined;
  const serverVersion = serverVersionRaw ? parseTmuxVersion(serverVersionRaw) : undefined;

  const localVersionRaw = existsSync(localTmux) ? readExec(run, localTmux, ["-V"]) : undefined;
  const pathVersionRaw = readExec(run, "tmux", ["-V"]);
  const localOk = supportsDec2026Sync(localVersionRaw ? parseTmuxVersion(localVersionRaw) : undefined);
  const pathOk = supportsDec2026Sync(pathVersionRaw ? parseTmuxVersion(pathVersionRaw) : undefined);

  let upgradeNote: string | undefined;
  let upgradeWarning = false;
  let usableTmuxBin = localOk ? localTmux : "tmux";

  if (!localOk && !pathOk && options.upgrade !== false) {
    const installed = await installLatestTmux({
      platform,
      arch: options.arch,
      home,
      fetchImpl: options.fetchImpl,
      exec: run,
    });
    if (installed.installed) {
      usableTmuxBin = installed.path ?? localTmux;
      upgradeNote = `installed ${installed.version ?? `tmux ${TMUX_BUILD_VERSION}`} to ${usableTmuxBin}`;
    } else {
      upgradeWarning = true;
      upgradeNote = `could not upgrade tmux automatically (${installed.error}); install tmux 3.7+ manually for flicker-free DEC 2026 buffering`;
    }
  } else if (localOk && !pathOk) {
    upgradeNote = `${localVersionRaw} is already installed at ${localTmux} (run rehash or ensure ~/.local/bin is before /usr/bin in PATH)`;
  }

  const added: string[] = [];
  if (patched.addedRgbOverride) added.push("RGB terminal-overrides");
  if (patched.addedColorTerm) added.push("COLORTERM=truecolor");
  if (patched.addedSyncFeature) added.push("xterm*:sync");

  const parts = [
    changed
      ? `Updated ${confPath} (added ${added.join(", ")})`
      : `${confPath} already configures RGB, COLORTERM=truecolor, and xterm*:sync`,
  ];

  if (upgradeNote) parts.push(upgradeNote);

  if (liveColorApplied) {
    parts.push(
      liveSyncApplied
        ? "applied COLORTERM=truecolor and xterm*:sync to the running tmux server"
        : "applied COLORTERM=truecolor to the running tmux server",
    );
  } else {
    parts.push("no running tmux server updated (new sessions will load ~/.tmux.conf)");
  }

  if (localOk || (upgradeNote && !upgradeWarning)) {
    if (!isDirInPath(localBin, pathEnv)) {
      parts.push(`add ${localBin} to PATH so tmux resolves to the upgraded binary`);
    }
  }

  if (liveColorApplied && serverVersion && !supportsDec2026Sync(serverVersion)) {
    const restartCmd =
      usableTmuxBin === localTmux ? "tmux kill-server && rehash && ~/.local/bin/tmux" : "tmux kill-server && tmux";
    parts.push(`running tmux server is ${serverVersionRaw} — restart with: ${restartCmd}`);
  } else if (patched.addedRgbOverride && liveColorApplied) {
    parts.push("restart tmux so terminal-overrides :RGB takes effect");
  } else {
    parts.push("open a new tmux pane and restart pi (or run COLORTERM=truecolor pi)");
  }

  return { level: upgradeWarning ? "warning" : "info", message: parts.join(". ") + "." };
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
