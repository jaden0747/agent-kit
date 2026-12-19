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
export const TMUX_BUILD_RELEASE = `https://github.com/tmux/tmux-builds/releases/download/v${TMUX_BUILD_VERSION}`;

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

export interface TmuxVersion {
  major: number;
  minor: number;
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

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (/^\s*#/.test(line)) continue;
    if (COLORTERM_RE.test(line)) hasColorTerm = true;
    if (RGB_OVERRIDE_RE.test(line)) hasRgbOverride = true;
    if (SYNC_FEATURE_RE.test(line)) hasSyncFeature = true;
    if (ANCHOR_RE.test(line)) anchorIndex = index;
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

export function parseTmuxVersion(output: string): TmuxVersion | undefined {
  const match = /(?:^|\s|-)(\d+)\.(\d+)/.exec(output.trim());
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

export function supportsDec2026Sync(version: TmuxVersion | undefined): boolean {
  if (!version) return false;
  return version.major > 3 || (version.major === 3 && version.minor >= 7);
}
