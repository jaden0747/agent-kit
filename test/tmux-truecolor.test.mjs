import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import tmuxTruecolor, {
  TMUX_BUILDS,
  applyTmuxTruecolorFix,
  installLatestTmux,
  parseTmuxVersion,
  patchTmuxConf,
  supportsDec2026Sync,
} from "../resources/extensions/tmux-truecolor.ts";

test("patchTmuxConf adds RGB override, COLORTERM, and sync feature to empty config", () => {
  const result = patchTmuxConf("");
  assert.equal(result.addedRgbOverride, true);
  assert.equal(result.addedColorTerm, true);
  assert.equal(result.addedSyncFeature, true);
  assert.equal(
    result.next,
    [
      'set -ag terminal-overrides ",xterm-256color:RGB"',
      "set-environment -g COLORTERM truecolor",
      'set -as terminal-features ",xterm*:sync"',
      "",
    ].join("\n"),
  );
});

test("patchTmuxConf inserts missing COLORTERM and sync after existing RGB override", () => {
  const input = [
    'set -g default-terminal "tmux-256color"',
    'set -ag terminal-overrides ",xterm-256color:RGB"',
    "set -g mouse on",
    "",
  ].join("\n");
  const result = patchTmuxConf(input);
  assert.equal(result.addedRgbOverride, false);
  assert.equal(result.addedColorTerm, true);
  assert.equal(result.addedSyncFeature, true);
  assert.equal(
    result.next,
    [
      'set -g default-terminal "tmux-256color"',
      'set -ag terminal-overrides ",xterm-256color:RGB"',
      "set-environment -g COLORTERM truecolor",
      'set -as terminal-features ",xterm*:sync"',
      "set -g mouse on",
      "",
    ].join("\n"),
  );
});

test("patchTmuxConf is idempotent and recognizes terminal-features RGB:sync, Tc, and 24bit", () => {
  const input = [
    'set -as terminal-features ",xterm*:RGB:sync"',
    'setenv -g COLORTERM "24bit" # keep truecolor',
    "",
  ].join("\n");
  const result = patchTmuxConf(input);
  assert.equal(result.addedRgbOverride, false);
  assert.equal(result.addedColorTerm, false);
  assert.equal(result.addedSyncFeature, false);
  assert.equal(result.next, input);

  const tcInput = [
    'set-option -ga terminal-overrides ",*:Tc"',
    "set-environment -g COLORTERM truecolor",
    'set -as terminal-features ",xterm*:sync"',
    "",
  ].join("\n");
  const tcResult = patchTmuxConf(tcInput);
  assert.equal(tcResult.addedRgbOverride, false);
  assert.equal(tcResult.addedColorTerm, false);
  assert.equal(tcResult.addedSyncFeature, false);
  assert.equal(tcResult.next, tcInput);
});

test("patchTmuxConf ignores commented-out lines and preserves CRLF and missing trailing newline", () => {
  const input = [
    '# set -ag terminal-overrides ",xterm-256color:RGB"',
    "# set-environment -g COLORTERM truecolor",
    '# set -as terminal-features ",xterm*:sync"',
    "set -g mouse on",
  ].join("\r\n");
  const result = patchTmuxConf(input);
  assert.equal(result.addedRgbOverride, true);
  assert.equal(result.addedColorTerm, true);
  assert.equal(result.addedSyncFeature, true);
  assert.equal(
    result.next,
    [
      input,
      'set -ag terminal-overrides ",xterm-256color:RGB"',
      "set-environment -g COLORTERM truecolor",
      'set -as terminal-features ",xterm*:sync"',
      "",
    ].join("\r\n"),
  );
});

test("parseTmuxVersion and supportsDec2026Sync detect 3.7+ correctly", () => {
  assert.deepEqual(parseTmuxVersion("tmux 3.4"), { major: 3, minor: 4 });
  assert.deepEqual(parseTmuxVersion("tmux 3.8a"), { major: 3, minor: 8 });
  assert.deepEqual(parseTmuxVersion("3.7"), { major: 3, minor: 7 });
  assert.equal(parseTmuxVersion(""), undefined);

  assert.equal(supportsDec2026Sync(parseTmuxVersion("tmux 3.4")), false);
  assert.equal(supportsDec2026Sync(parseTmuxVersion("tmux 3.6b")), false);
  assert.equal(supportsDec2026Sync(parseTmuxVersion("tmux 3.7")), true);
  assert.equal(supportsDec2026Sync(parseTmuxVersion("tmux 3.8a")), true);
  assert.equal(supportsDec2026Sync(parseTmuxVersion("tmux 4.0")), true);
  assert.equal(supportsDec2026Sync(undefined), false);
});

test("applyTmuxTruecolorFix guides Windows native users without touching files", async () => {
  const home = mkdtempSync(join(tmpdir(), "tmux-truecolor-win-"));
  try {
    const result = await applyTmuxTruecolorFix({ platform: "win32", home });
    assert.match(result.message, /inside WSL/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("applyTmuxTruecolorFix updates ~/.tmux.conf, applies live env/sync, and warns if running server < 3.7", async () => {
  const home = mkdtempSync(join(tmpdir(), "tmux-truecolor-unix-"));
  try {
    const localBin = join(home, ".local", "bin");
    const confPath = join(home, ".tmux.conf");
    writeFileSync(confPath, 'set -g default-terminal "tmux-256color"\n', "utf8");

    const calls = [];
    const result = await applyTmuxTruecolorFix({
      platform: "linux",
      arch: "x64",
      home,
      pathEnv: `${localBin}:/usr/bin`,
      upgrade: false,
      exec: (bin, args) => {
        calls.push([bin, args]);
        if (bin === "tmux" && args[0] === "show-options") {
          return "terminal-features[0] xterm*:clipboard:title\n";
        }
        if (bin === "tmux" && args[0] === "display-message") {
          return "3.4\n";
        }
        if (bin === "tmux" && args[0] === "-V") {
          return "tmux 3.4\n";
        }
        return Buffer.alloc(0);
      },
    });

    assert.deepEqual(
      calls.filter(([bin, args]) => bin === "tmux" && (args[0] === "set-environment" || args[0] === "set-option")),
      [
        ["tmux", ["set-environment", "-g", "COLORTERM", "truecolor"]],
        ["tmux", ["set-option", "-as", "terminal-features", ",xterm*:sync"]],
      ],
    );
    assert.match(result.message, /added RGB terminal-overrides, COLORTERM=truecolor, xterm\*:sync/);
    assert.match(result.message, /running tmux server is 3\.4/);

    const updated = readFileSync(confPath, "utf8");
    assert.equal(
      updated,
      [
        'set -g default-terminal "tmux-256color"',
        'set -ag terminal-overrides ",xterm-256color:RGB"',
        "set-environment -g COLORTERM truecolor",
        'set -as terminal-features ",xterm*:sync"',
        "",
      ].join("\n"),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installLatestTmux rejects mismatched SHA-256 without writing ~/.local/bin/tmux", async () => {
  const home = mkdtempSync(join(tmpdir(), "tmux-truecolor-badhash-"));
  try {
    const result = await installLatestTmux({
      platform: "linux",
      arch: "x64",
      home,
      fetchImpl: async () => new Response(Buffer.from("corrupt")),
    });
    assert.equal(result.installed, false);
    assert.match(result.error ?? "", /SHA-256 mismatch/);
    assert.equal(existsSync(join(home, ".local", "bin", "tmux")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("applyTmuxTruecolorFix upgrades tmux when binary is below 3.7 and skips when already 3.8a", async () => {
  const home = mkdtempSync(join(tmpdir(), "tmux-truecolor-upgrade-"));
  try {
    const localBin = join(home, ".local", "bin");
    const fakePayload = Buffer.from("fake-archive");
    const fakeSha = createHash("sha256").update(fakePayload).digest("hex");
    const origSha = TMUX_BUILDS["linux-x64"].sha256;
    TMUX_BUILDS["linux-x64"].sha256 = fakeSha;
    try {
      const result = await applyTmuxTruecolorFix({
        platform: "linux",
        arch: "x64",
        home,
        pathEnv: `${localBin}:/usr/bin`,
        fetchImpl: async () => new Response(fakePayload),
        exec: (bin, args) => {
          if (bin === "tar") {
            const outDir = args[args.indexOf("-C") + 1];
            writeFileSync(join(outDir, "tmux"), "#!/bin/sh\necho tmux 3.8a\n", { mode: 0o755 });
            return Buffer.alloc(0);
          }
          if (bin === join(localBin, "tmux") && args[0] === "-V") return "tmux 3.8a\n";
          if (bin === "tmux" && args[0] === "-V") return "tmux 3.4\n";
          if (bin === "tmux" && args[0] === "display-message") return "3.4\n";
          if (bin === "tmux" && args[0] === "show-options") return "terminal-features[0] xterm*:sync\n";
          return Buffer.alloc(0);
        },
      });
      assert.equal(result.level, "info");
      assert.equal(existsSync(join(localBin, "tmux")), true);
      assert.match(result.message, /installed tmux 3\.8a/);
      assert.match(result.message, /tmux kill-server && rehash && ~\/\.local\/bin\/tmux/);
    } finally {
      TMUX_BUILDS["linux-x64"].sha256 = origSha;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installLatestTmux cleans up staged binary temp file if target rename fails", async () => {
  const home = mkdtempSync(join(tmpdir(), "tmux-truecolor-stage-cleanup-"));
  const localBin = join(home, ".local", "bin");
  const blockedTarget = join(localBin, "tmux");
  mkdirSync(blockedTarget, { recursive: true });
  const fakePayload = Buffer.from("fake-archive");
  const fakeSha = createHash("sha256").update(fakePayload).digest("hex");
  const origSha = TMUX_BUILDS["linux-x64"].sha256;
  TMUX_BUILDS["linux-x64"].sha256 = fakeSha;
  try {
    const result = await installLatestTmux({
      platform: "linux",
      arch: "x64",
      home,
      fetchImpl: async () => new Response(fakePayload),
      exec: (bin, args) => {
        if (bin === "tar") {
          const outDir = args[args.indexOf("-C") + 1];
          writeFileSync(join(outDir, "tmux"), "#!/bin/sh\necho tmux 3.8a\n", { mode: 0o755 });
        }
        return Buffer.alloc(0);
      },
    });
    assert.equal(result.installed, false);
    assert.deepEqual(
      readdirSync(localBin).filter((name) => name.startsWith(".tmux.tmp-")),
      [],
      "staged temp binary is cleaned up when rename fails",
    );
  } finally {
    TMUX_BUILDS["linux-x64"].sha256 = origSha;
    rmSync(home, { recursive: true, force: true });
  }
});

test("tmuxTruecolor registers /fix-tmux-color command", () => {
  let registered;
  tmuxTruecolor({
    registerCommand(name, config) {
      registered = { name, config };
    },
  });
  assert.equal(registered?.name, "fix-tmux-color");
  assert.equal(typeof registered?.config?.handler, "function");
});
