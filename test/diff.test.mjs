import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  createMockContext,
  createMockPi,
  createMockTheme,
  createMockTui,
  installPiModuleStubs,
  setStubAgentDir,
  setStubMatchesKey,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { classifyFile, isGeneratedFile, isNoiseFile, isTestFile } = await import(
  "../resources/extensions/lib/diff/classify.ts"
);
const {
  ASK_CUT_NOTE,
  buildArmedAsk,
  fittedAskTextOf,
  formatAskScope,
  sanitizePathForModel,
} = await import("../resources/extensions/lib/diff/ask.ts");
const {
  defaultDiffPrefsPath,
  getRepoBaseMode,
  nextDiffBaseMode,
  saveRepoBaseMode,
} = await import("../resources/extensions/lib/diff/prefs.ts");
const {
  extractApplyPatchPaths,
  extractTurnDiffs,
  parsePiEditDiff,
} = await import("../resources/extensions/lib/diff/turns.ts");
const {
  classifyGitExecError,
  detectRepoRoot,
  fetchFileHunks,
  fetchWorkingDiff,
  normalizeRepoRelativePath,
  parseNameStatusZ,
  parseNumstatZ,
  parseUnifiedDiff,
  snapshotDirtyPaths,
} = await import("../resources/extensions/lib/diff/git.ts");
const { maxOverlayRows } = await import("../resources/extensions/lib/overlay-ui.ts");
const { DiffOverlay } = await import("../resources/extensions/lib/diff/overlay.ts");
const { createDiffExtension } = await import("../resources/extensions/diff.ts");

function makeTempDir(t, prefix = "agent-kit-diff-test-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitSync(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function initTempRepo(t) {
  const dir = makeTempDir(t, "agent-kit-diff-repo-");
  gitSync(dir, ["init", "-b", "main"]);
  gitSync(dir, ["config", "user.name", "Test"]);
  gitSync(dir, ["config", "user.email", "test@example.com"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "src", "app.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
  writeFileSync(join(dir, "src", "old.ts"), "export const old = true;\n", "utf8");
  writeFileSync(join(dir, "test", "app.test.ts"), "console.log('ok');\n", "utf8");
  writeFileSync(join(dir, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
  gitSync(dir, ["add", "."]);
  gitSync(dir, ["commit", "-m", "initial"]);
  return dir;
}

function installOverlayKeyStub(t) {
  setStubMatchesKey((data, keyId) => {
    if (keyId === "escape") return data === "\x1b";
    if (keyId === "enter") return data === "\r";
    if (keyId === "down") return data === "\x1b[B";
    if (keyId === "up") return data === "\x1b[A";
    if (keyId === "left") return data === "\x1b[D";
    if (keyId === "right") return data === "\x1b[C";
    if (keyId === "ctrl+c") return data === "\x03";
    return false;
  });
  t.after(() => setStubMatchesKey(null));
}

test("classifyFile distinguishes source, test, and generated/lockfile paths", () => {
  assert.equal(classifyFile("src/index.ts"), "source");
  assert.equal(isNoiseFile("src/index.ts"), false);

  assert.equal(classifyFile("package-lock.json"), "generated");
  assert.equal(classifyFile("dist/bundle.js"), "generated");
  assert.equal(classifyFile("src/api.generated.ts"), "generated");
  assert.equal(classifyFile("types/foo.d.ts"), "generated");
  assert.equal(classifyFile("proto\\service.pb.ts"), "generated");
  assert.equal(isGeneratedFile("yarn.lock"), true);

  assert.equal(classifyFile("test/diff.test.mjs"), "test");
  assert.equal(classifyFile("src/foo.spec.ts"), "test");
  assert.equal(classifyFile("pkg/bar_test.go"), "test");
  assert.equal(isTestFile("__tests__/widget.tsx"), true);
  assert.equal(isNoiseFile("test/diff.test.mjs"), true);
});

test("ask helpers format scope cleanly, prevent fence breakout, cap oversized lines, and fit budgets", () => {
  assert.equal(sanitizePathForModel("src/app.ts"), "src/app.ts");
  assert.equal(sanitizePathForModel("bad<name>.ts"), "a file");
  assert.equal(sanitizePathForModel("bad\x1b[31m.ts"), "a file");
  assert.equal(sanitizePathForModel("   "), "a file");

  // Scope formatting: no double "vs", clean turn/unborn formatting, sanitized control/angle chars.
  assert.equal(formatAskScope("session vs HEAD"), "session vs HEAD");
  assert.equal(formatAskScope("HEAD"), "vs HEAD");
  assert.equal(formatAskScope("merge-base (main)"), "vs merge-base (main)");
  assert.equal(formatAskScope("Turn #3"), "from Turn #3");
  assert.equal(formatAskScope("unborn HEAD"), "unborn HEAD");
  assert.equal(formatAskScope("HEAD\x1b[31m<evil>\nline"), "vs HEADevil line");

  const sessionAsk = buildArmedAsk(
    "docs/workflow.md",
    "/repo",
    [
      {
        header: "@@ -1,3 +1,8 @@",
        oldStart: 1,
        oldCount: 3,
        newStart: 1,
        newCount: 8,
        lines: [
          " ```ts",
          "+const alpha = 'first line of code';",
          "+const beta = 'second line of code';",
          "+const gamma = 'third line of code';",
          "+const delta = 'fourth line of code';",
          " ```",
        ],
      },
    ],
    { baseLabel: "session vs HEAD" },
  );
  assert.match(sessionAsk.text, /diff of docs\/workflow\.md \(session vs HEAD\)/);
  assert.doesNotMatch(sessionAsk.text, /vs session vs/);
  // Embedded ``` forces a 4-backtick outer fence so CommonMark doesn't close early.
  assert.ok(sessionAsk.text.includes("````diff\n"));
  assert.ok(sessionAsk.text.endsWith("\n````"));

  // Truncated fit preserves the 4-backtick closing fence.
  const fencedFit = fittedAskTextOf(sessionAsk.text, sessionAsk.text.length - 10);
  assert.ok(fencedFit);
  assert.ok(fencedFit.endsWith("\n````"));
  assert.ok(fencedFit.includes(ASK_CUT_NOTE));

  // Oversized single minified line (> 24 KiB) is capped in buildArmedAsk so it still fits.
  const hugeLine = `+${"x".repeat(30_000)}`;
  const minifiedAsk = buildArmedAsk(
    "dist/app.js",
    "/repo",
    [{ header: "@@ -1,1 +1,1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [hugeLine] }],
    { baseLabel: "Turn #1" },
  );
  assert.match(minifiedAsk.text, /\(from Turn #1\)/);
  assert.equal(minifiedAsk.truncated, true);
  assert.match(minifiedAsk.text, /\[line truncated\]/);
  const fittedMinified = fittedAskTextOf(minifiedAsk.text);
  assert.ok(fittedMinified);
  assert.ok(fittedMinified.length <= 24_000);

  // If budget only fits intro + fence + `@@` header (zero real diff lines), return undefined.
  const introAndHeaderOnly = sessionAsk.text.split("\n").slice(0, 3).join("\n").length + ASK_CUT_NOTE.length + 8;
  assert.equal(fittedAskTextOf(sessionAsk.text, introAndHeaderOnly), undefined);
  assert.equal(fittedAskTextOf(sessionAsk.text, 20), undefined);
});

test("diff prefs persist per-repo base mode and fall back cleanly on corrupt JSON", (t) => {
  const dir = makeTempDir(t);
  const file = defaultDiffPrefsPath(dir);
  assert.equal(getRepoBaseMode(file, "/repo/a"), "session");

  saveRepoBaseMode(file, "/repo/a", "branch");
  saveRepoBaseMode(file, "/repo/b", "head");
  assert.equal(getRepoBaseMode(file, "/repo/a"), "branch");
  assert.equal(getRepoBaseMode(file, "/repo/b"), "head");

  writeFileSync(file, "{not json", "utf8");
  assert.equal(getRepoBaseMode(file, "/repo/a"), "session");

  assert.equal(nextDiffBaseMode("session", true), "head");
  assert.equal(nextDiffBaseMode("head", true), "branch");
  assert.equal(nextDiffBaseMode("branch", true), "session");
  assert.equal(nextDiffBaseMode("head", false), "session");
});

test("git parsers, error classification, and repo-relative path normalization handle edge cases", () => {
  const numstat = parseNumstatZ(
    "10\t2\tsrc/app.ts\x00-\t-\tassets/logo.png\x003\t1\t\x00src/old name.ts\x00src/new name.ts\x00",
  );
  assert.deepEqual(numstat, [
    { path: "src/app.ts", added: 10, removed: 2, binary: false },
    { path: "assets/logo.png", added: 0, removed: 0, binary: true },
    { path: "src/new name.ts", oldPath: "src/old name.ts", added: 3, removed: 1, binary: false },
  ]);

  const status = parseNameStatusZ("M\0src/app.ts\0R100\0src/old name.ts\0src/new name.ts\0D\0gone.ts\0");
  assert.equal(status.get("src/app.ts")?.status, "M");
  assert.equal(status.get("src/new name.ts")?.status, "R");
  assert.equal(status.get("src/new name.ts")?.oldPath, "src/old name.ts");
  assert.equal(status.get("gone.ts")?.status, "D");

  const parsed = parseUnifiedDiff(
    [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      "\\ No newline at end of file",
    ].join("\n"),
  );
  assert.equal(parsed.binary, false);
  assert.equal(parsed.hunks.length, 1);
  assert.equal(parsed.hunks[0].oldStart, 1);
  assert.equal(parsed.hunks[0].newCount, 3);
  assert.equal(parsed.hunks[0].lines.length, 5);

  // ERR_CHILD_PROCESS_STDIO_MAXBUFFER must not be misclassified as timedOut.
  const maxBuf = classifyGitExecError(
    Object.assign(new Error("stdout maxBuffer length exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      killed: true,
    }),
    "",
    "",
  );
  assert.equal(maxBuf.timedOut, false);
  assert.match(maxBuf.stderr, /buffer limit/i);

  const timeoutErr = classifyGitExecError(
    Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }),
    "",
    "",
  );
  assert.equal(timeoutErr.timedOut, true);

  // Repo-relative path normalization from root, subdirectory, outside repo, and ..foo.ts filenames.
  assert.equal(normalizeRepoRelativePath("./src/app.ts", "/repo", "/repo"), "src/app.ts");
  assert.equal(normalizeRepoRelativePath("src/a.ts", "/repo", "/repo/pkg"), "pkg/src/a.ts");
  assert.equal(normalizeRepoRelativePath("/repo/..foo.ts", "/repo", "/repo"), "..foo.ts");
  assert.equal(normalizeRepoRelativePath("../outside.ts", "/repo", "/repo"), undefined);
  assert.equal(normalizeRepoRelativePath("/etc/passwd", "/repo", "/repo"), undefined);
});

test("turns.ts prefers details.patch, parses unified apply_patch diffs, and avoids phantom write lines", () => {
  // Multi-hunk edit using details.patch preserves distinct oldStart/newStart.
  const patchText = [
    "@@ -1,2 +1,4 @@",
    " a",
    "+b1",
    "+b2",
    " c",
    "@@ -10,2 +12,2 @@",
    "-old",
    "+new",
    " end",
  ].join("\n");

  const applyPatchUnified = [
    "--- a/src/util.ts",
    "+++ b/src/util.ts",
    "@@ -1,2 +1,2 @@",
    "   indented()",
    "-  123 old",
    "+  456 new",
  ].join("\n");

  assert.deepEqual(
    extractApplyPatchPaths("*** Update File: src/a.ts\n*** Move to: src/b.ts\n*** Add File: src/c.ts\n"),
    ["src/a.ts", "src/b.ts", "src/c.ts"],
  );

  // parsePiEditDiff preserves unified diffs and skips unnumbered headers cleanly.
  const unifiedViaFallback = parsePiEditDiff(applyPatchUnified);
  assert.equal(unifiedViaFallback.added, 1);
  assert.equal(unifiedViaFallback.removed, 1);
  assert.equal(unifiedViaFallback.hunks[0].lines[0], "   indented()");
  assert.equal(unifiedViaFallback.hunks[0].lines[1], "-  123 old");

  const entries = [
    { type: "message", message: { role: "user", content: "Multi-hunk edit and patch" } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "c1", name: "edit", arguments: { path: "./src/app.ts" } },
          {
            type: "toolCall",
            id: "c2",
            name: "apply_patch",
            arguments: { patch: "*** Update File: src/util.ts\n@@\n-  123 old\n+  456 new\n" },
          },
          {
            type: "toolCall",
            id: "c3",
            name: "write",
            arguments: { path: "src/helper.ts", content: "line1\nline2\n" },
          },
          {
            type: "toolCall",
            id: "c4",
            name: "apply_patch",
            arguments: { patch: "*** Update File: src/old-name.ts\n*** Move to: src/new-name.ts\n" },
          },
        ],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "edit",
        isError: false,
        details: { patch: patchText, diff: " 1 a\n+2 b1" },
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "c2",
        toolName: "apply_patch",
        isError: false,
        details: { diff: applyPatchUnified },
      },
    },
    {
      type: "message",
      message: { role: "toolResult", toolCallId: "c3", toolName: "write", isError: false },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "c4",
        toolName: "apply_patch",
        isError: false,
        details: { diff: "Renamed file (no textual hunks)" },
      },
    },
  ];

  const turns = extractTurnDiffs(entries, "/repo", 63, "/repo");
  assert.equal(turns.length, 1);
  const byPath = new Map(turns[0].files.map((f) => [f.path, f]));

  // details.patch used: second hunk keeps newStart = 12 (not drifted to 10).
  const appEdit = byPath.get("src/app.ts");
  assert.ok(appEdit);
  assert.equal(appEdit.hunks.length, 2);
  assert.equal(appEdit.hunks[1].oldStart, 10);
  assert.equal(appEdit.hunks[1].newStart, 12);
  assert.equal(appEdit.added, 3);
  assert.equal(appEdit.removed, 1);

  // apply_patch unified diff with args.patch did not count ---/+++ or eat indentation.
  const utilEdit = byPath.get("src/util.ts");
  assert.ok(utilEdit);
  assert.equal(utilEdit.added, 1);
  assert.equal(utilEdit.removed, 1);
  assert.equal(utilEdit.hunks[0].lines[0], "   indented()");

  // write with trailing newline counts 2 lines (not 3) and has no phantom "+" blank line.
  const helperEdit = byPath.get("src/helper.ts");
  assert.ok(helperEdit);
  assert.equal(helperEdit.added, 2);
  assert.deepEqual(helperEdit.hunks[0].lines, ["+line1", "+line2"]);

  // Non-empty hunkless details.diff on apply_patch falls back to args.patch paths cleanly.
  const renamedOld = byPath.get("src/old-name.ts");
  const renamedNew = byPath.get("src/new-name.ts");
  assert.equal(renamedOld?.summaryNote, "patched via apply_patch");
  assert.equal(renamedNew?.summaryNote, "patched via apply_patch");
});

test("git integration: session/pre-session (-uall), symlinks, unborn HEAD, errors, and branch merge-base", async (t) => {
  const repo = initTempRepo(t);

  // Pre-session dirty tracked edit + untracked file inside a brand-new directory.
  const oldPath = join(repo, "src", "old.ts");
  writeFileSync(oldPath, "export const old = false;\n", "utf8");
  mkdirSync(join(repo, "pre-dir"), { recursive: true });
  const preNestedPath = join(repo, "pre-dir", "existing.ts");
  writeFileSync(preNestedPath, "export const pre = 1;\n", "utf8");
  const pastTime = new Date(Date.now() - 120_000);
  utimesSync(oldPath, pastTime, pastTime);
  utimesSync(preNestedPath, pastTime, pastTime);

  const preSessionDirty = await snapshotDirtyPaths(repo);
  assert.equal(preSessionDirty.has("src/old.ts"), true);
  // `-uall` ensures untracked files inside new directories are listed individually.
  assert.equal(preSessionDirty.has("pre-dir/existing.ts"), true);

  const sessionStartMs = Date.now() - 10_000;

  // Session edits: source, test, lockfile, untracked text, untracked binary, untracked symlink.
  writeFileSync(join(repo, "src", "app.ts"), "export const a = 1;\nexport const b = 42;\nexport const c = 3;\n", "utf8");
  writeFileSync(join(repo, "test", "app.test.ts"), "console.log('updated');\n", "utf8");
  writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3,"v":2}\n', "utf8");
  writeFileSync(join(repo, "src", "fresh.ts"), "export const fresh = true;\n", "utf8");
  writeFileSync(join(repo, "src", "raw.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  symlinkSync(join(repo, "src", "app.ts"), join(repo, "src", "link.ts"));

  assert.equal(await detectRepoRoot(join(repo, "src")), repo);

  const snap = await fetchWorkingDiff(repo, {
    base: "session",
    sessionStartMs,
    sessionTouchedPaths: new Set(["src/app.ts"]),
    preSessionPaths: preSessionDirty,
  });

  assert.equal(snap.error, undefined);
  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  assert.equal(byPath.get("src/app.ts")?.preSession, false);
  assert.equal(byPath.get("src/old.ts")?.preSession, true);
  assert.equal(byPath.get("pre-dir/existing.ts")?.preSession, true);
  assert.equal(byPath.get("test/app.test.ts")?.category, "test");
  assert.equal(byPath.get("package-lock.json")?.category, "generated");
  assert.equal(byPath.get("src/raw.bin")?.binary, true);

  const linkHunks = await fetchFileHunks(repo, byPath.get("src/link.ts"), snap.baseRef);
  assert.equal(linkHunks.hunks.length, 0);
  assert.equal(linkHunks.emptyReason, "Symbolic link");

  // Unborn HEAD repository works cleanly (no commits yet) and surfaces git errors when runner fails.
  const unbornRepo = makeTempDir(t, "agent-kit-unborn-");
  gitSync(unbornRepo, ["init", "-b", "main"]);
  writeFileSync(join(unbornRepo, "hello.ts"), "export const hi = 1;\n", "utf8");
  const unbornSnap = await fetchWorkingDiff(unbornRepo, { base: "session", sessionStartMs });
  assert.equal(unbornSnap.error, undefined);
  assert.equal(unbornSnap.baseLabel, "unborn HEAD");
  assert.ok(unbornSnap.files.some((f) => f.path === "hello.ts"));

  // Failing git runner on unborn HEAD must NOT be masked as a clean tree, and stderr must be sanitized.
  const errSnap = await fetchWorkingDiff(unbornRepo, {
    base: "session",
    sessionStartMs,
    runner: async (_cwd, args) => {
      if (args[0] === "diff") {
        return { exitCode: 128, stdout: "", stderr: "fatal: bad\x1b[31m\nhint: check", timedOut: false };
      }
      return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
    },
  });
  assert.ok(errSnap.error);
  assert.equal(errSnap.error.includes("\n"), false);
  assert.equal(errSnap.error.includes("\x1b"), false);
  assert.match(errSnap.error, /fatal: bad hint: check/);

  // Branch merge-base mode on a feature branch.
  gitSync(repo, ["checkout", "-b", "feature/test"]);
  gitSync(repo, ["add", "src/app.ts"]);
  gitSync(repo, ["commit", "-m", "feature commit"]);
  const branchSnap = await fetchWorkingDiff(repo, { base: "branch", sessionStartMs });
  assert.equal(branchSnap.base, "branch");
  assert.match(branchSnap.baseLabel, /merge-base/);
  assert.ok(branchSnap.files.some((f) => f.path === "src/app.ts"));
});

test("DiffOverlay enforces width & height budgets, sanitizes stderr, prevents async races, and handles narrow scroll/toggles", async (t) => {
  installOverlayKeyStub(t);

  const manyLines = Array.from({ length: 40 }, (_, i) => `+line ${i + 1}`);
  const manyFiles = Array.from({ length: 18 }, (_, i) => ({
    path: `src/file-${String(i + 1).padStart(2, "0")}.ts`,
    status: "M",
    added: 2,
    removed: 1,
    binary: false,
    category: "source",
    preSession: false,
  }));
  manyFiles.push(
    { path: "test/file.test.ts", status: "M", added: 3, removed: 0, binary: false, category: "test", preSession: false },
    { path: "src/dirty.ts", status: "M", added: 1, removed: 1, binary: false, category: "source", preSession: true },
  );

  const snapshot = {
    repoRoot: "/repo",
    repoName: "agent-kit",
    base: "session",
    baseRef: "HEAD",
    baseLabel: "session vs HEAD\x1b[31m",
    defaultBranch: "main",
    branchName: "main",
    files: manyFiles,
    totalAdded: 40,
    totalRemoved: 20,
    truncatedFiles: 12,
    durationMs: 12,
  };

  let hunkVersion = 1;
  let resolveSlowPreRefresh;
  let resolveFreshPostRefresh;
  let resolveArmFetch;
  const loadedKeys = [];

  const tui = createMockTui({ rows: 20 });
  const theme = createMockTheme();
  let result;
  let disarmedCount = 0;

  const overlay = new DiffOverlay(
    tui,
    theme,
    { matches: () => false },
    (r) => {
      result = r;
    },
    {
      initialSnapshot: snapshot,
      turns: [
        {
          turnNumber: 1,
          promptPreview: "Update app",
          files: [
            {
              path: "src/file-01.ts",
              status: "M",
              added: 1,
              removed: 0,
              category: "source",
              hunks: [
                { header: "@@ -1,1 +1,2 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 2, lines: ["+from turn"] },
              ],
            },
          ],
          totalAdded: 1,
          totalRemoved: 0,
        },
      ],
      loadSnapshot: async (base) => ({
        ...snapshot,
        base,
        baseLabel: base === "head" ? "HEAD" : "session vs HEAD",
      }),
      loadFileHunks: async (_snap, file) => {
        loadedKeys.push(`${hunkVersion}:${file.path}`);
        if (file.path === "src/file-01.ts" && hunkVersion === 1) {
          return new Promise((resolve) => {
            resolveSlowPreRefresh = () =>
              resolve({
                path: file.path,
                binary: false,
                hunks: [
                  { header: "@@ -1,1 +1,1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: ["+STALE"] },
                ],
              });
          });
        }
        if (file.path === "src/file-01.ts" && hunkVersion === 2 && resolveFreshPostRefresh === undefined) {
          return new Promise((resolve) => {
            resolveFreshPostRefresh = () =>
              resolve({
                path: file.path,
                binary: false,
                truncated: true,
                hunks: [
                  {
                    header: "@@ -1,1 +1,40 @@",
                    oldStart: 1,
                    oldCount: 1,
                    newStart: 1,
                    newCount: 40,
                    lines: manyLines,
                  },
                ],
              });
          });
        }
        if (file.path === "src/file-02.ts" && resolveArmFetch === undefined) {
          return new Promise((resolve) => {
            resolveArmFetch = () =>
              resolve({
                path: file.path,
                binary: false,
                hunks: [
                  { header: "@@ -1,1 +1,1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: ["+ARMED_LATE"] },
                ],
              });
          });
        }
        if (file.path === "test/file.test.ts") {
          return {
            path: file.path,
            binary: false,
            hunks: [],
            emptyReason: "fatal: multi\nline\x1b[31m error",
          };
        }
        return {
          path: file.path,
          binary: false,
          truncated: true,
          hunks: [
            {
              header: "@@ -1,1 +1,40 @@",
              oldStart: 1,
              oldCount: 1,
              newStart: 1,
              newCount: 40,
              lines: manyLines,
            },
          ],
        };
      },
      onDisarm: () => {
        disarmedCount += 1;
      },
    },
  );

  // Trigger refresh ('r') while initial slow fetch for file-01 is still in flight.
  hunkVersion = 2;
  overlay.handleInput("r");
  await new Promise((r) => setTimeout(r, 15));
  // Resolve the pre-refresh slow fetch while the post-refresh fetch for the same key is still active.
  resolveSlowPreRefresh?.();
  await new Promise((r) => setTimeout(r, 15));
  // Opening detail view / moving selection to the same item must NOT trigger a duplicate v2 fetch.
  overlay.handleInput("\r");
  assert.equal(
    loadedKeys.filter((k) => k === "2:src/file-01.ts").length,
    1,
    "stale fetch must not clear active loadingFileKey and cause duplicate loadFileHunks",
  );
  // Now resolve the fresh post-refresh fetch and verify fresh hunks (manyLines) won, not STALE.
  resolveFreshPostRefresh?.();
  await new Promise((r) => setTimeout(r, 15));

  const detailFresh = overlay.render(48).map(stripVTControlCharacters);
  assert.ok(detailFresh.some((line) => line.includes("line 1")));
  assert.ok(detailFresh.every((line) => !line.includes("STALE")));

  // Narrow width (48 cols wraps shortcuts to 3+ rows) + height budget check + G reaches true bottom (line 40).
  const expectedMaxRows = maxOverlayRows(tui, 0.86, 12);
  assert.ok(detailFresh.length <= expectedMaxRows, `detail view height ${detailFresh.length} > ${expectedMaxRows}`);
  overlay.handleInput("G");
  const detailBottom = overlay.render(48).map(stripVTControlCharacters);
  assert.ok(detailBottom.length <= expectedMaxRows, `detail bottom height ${detailBottom.length} > ${expectedMaxRows}`);
  assert.ok(detailBottom.some((line) => line.includes("line 40")), "G should scroll all the way to line 40 on narrow terminal");

  // Back to list view, check width & height budgets across narrow/wide widths.
  overlay.handleInput("\x1b");
  for (const width of [36, 48, 80, 120]) {
    const lines = overlay.render(width);
    assert.ok(lines.length <= expectedMaxRows, `list view height ${lines.length} > ${expectedMaxRows} at width ${width}`);
    for (const line of lines) {
      assert.equal(line.includes("\n"), false, "rendered line must never contain embedded newline");
      const len = Array.from(stripVTControlCharacters(line)).length;
      assert.ok(len <= width, `list view overflow at width ${width}: ${len} > ${width}`);
    }
  }

  // Filter for test/file.test.ts, open detail view, and verify multi-line stderr in emptyReason is sanitized cleanly.
  overlay.handleInput("/");
  overlay.handleInput("test/file");
  overlay.handleInput("\r"); // exit filter mode
  overlay.handleInput("\r"); // open detail view for test/file.test.ts
  await new Promise((r) => setTimeout(r, 15));
  const filteredDetailLines = overlay.render(80);
  for (const line of filteredDetailLines) {
    assert.equal(line.includes("\n"), false);
  }
  assert.match(filteredDetailLines.map(stripVTControlCharacters).join("\n"), /fatal: multi line error/);
  overlay.handleInput("\x1b"); // back to list view
  overlay.handleInput("\x1b"); // clears filter

  // Arm race: move to file-02 (whose hunk fetch is deferred), press 'a', then switch to turn ('t') before it resolves.
  overlay.handleInput("\x1b[B"); // file-02
  overlay.handleInput("a");
  overlay.handleInput("t"); // switches to Turn #1 while file-02 arm fetch is pending
  resolveArmFetch?.();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(result, undefined, "stale arm fetch must abort when user switches turn mid-fetch");

  // Toggling noise ('n') clamps selection & prefetches cleanly; arming Turn #1 succeeds with clean label.
  overlay.handleInput("n");
  overlay.handleInput("a");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(result?.type, "arm");
  assert.match(result?.ask.text, /\(from Turn #1\)/);

  // TUI safety rails: zero hardware cursor toggles or raw terminal writes.
  assert.equal(tui.cursorToggleCalls, 0);
  assert.equal(tui.writes.length, 0);
  assert.equal(disarmedCount, 0);
});

test("DiffOverlay blocks stale fetches during snapshot reload and aborts arming across turn wrap-around ABA", async (t) => {
  installOverlayKeyStub(t);
  const { tui, theme } = createMockContext({ rows: 24, columns: 80 });

  const makeSnap = (version) => ({
    repoRoot: "/repo",
    base: "head",
    baseLabel: `HEAD-v${version}`,
    baseRef: "HEAD",
    defaultBranch: "main",
    unbornHead: false,
    files: [
      { path: "src/a.ts", status: "M", added: 1, removed: 0, binary: false, category: "source", preSession: false },
      { path: "src/b.ts", status: "M", added: 2, removed: 0, binary: false, category: "source", preSession: false },
    ],
    totalAdded: 3,
    totalRemoved: 0,
    truncatedFiles: 0,
  });

  let resolveReload;
  let resolvePrefetchB;
  let resolveSlowArm;
  let v2BCalls = 0;
  const hunkCalls = [];
  let result;

  const overlay = new DiffOverlay(
    tui,
    theme,
    { matches: () => false },
    (r) => {
      result = r;
    },
    {
      initialSnapshot: makeSnap(1),
      turns: [
        {
          turnNumber: 1,
          promptPreview: "only turn",
          files: [
            {
              path: "src/t.ts",
              status: "M",
              added: 1,
              removed: 0,
              category: "source",
              hunks: [{ header: "@@ -1,1 +1,1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: ["+turn"] }],
            },
          ],
          totalAdded: 1,
          totalRemoved: 0,
        },
      ],
      loadSnapshot: () =>
        new Promise((resolve) => {
          resolveReload = () => resolve(makeSnap(2));
        }),
      loadFileHunks: async (snap, file) => {
        hunkCalls.push(`${snap.baseLabel}:${file.path}`);
        if (snap.baseLabel === "HEAD-v2" && file.path === "src/b.ts") {
          v2BCalls += 1;
          if (v2BCalls === 1) {
            return new Promise((resolve) => {
              resolvePrefetchB = () =>
                resolve({
                  path: file.path,
                  binary: false,
                  hunks: [{ header: "@@ -1,1 +1,1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: ["+prefetch-b"] }],
                });
            });
          }
          if (v2BCalls === 2) {
            return new Promise((resolve) => {
              resolveSlowArm = () =>
                resolve({
                  path: file.path,
                  binary: false,
                  hunks: [{ header: "@@ -1,1 +1,1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: ["+late-arm-b"] }],
                });
            });
          }
        }
        return {
          path: file.path,
          binary: false,
          hunks: [{ header: "@@ -1,1 +1,1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [`+${snap.baseLabel}`] }],
        };
      },
    },
  );
  t.after(() => overlay.dispose());

  // Wait for initial v1 prefetch of src/a.ts.
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(hunkCalls, ["HEAD-v1:src/a.ts"]);

  // Start slow refresh ('r'); while loadingSnapshot === true, navigating to src/b.ts and pressing 'a' must NOT fetch/arm v1.
  overlay.handleInput("r");
  overlay.handleInput("j"); // move to src/b.ts during reload
  overlay.handleInput("a"); // attempt arm during reload
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(hunkCalls, ["HEAD-v1:src/a.ts"], "must not fetch hunks against stale snapshot while reloading");
  assert.equal(result, undefined, "must not arm against stale snapshot while reloading");

  // Resolve reload -> v2 lands and prefetches HEAD-v2:src/a.ts cleanly.
  resolveReload?.();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(hunkCalls, ["HEAD-v1:src/a.ts", "HEAD-v2:src/a.ts"]);

  // Move to src/b.ts (defers prefetch #1), then press 'a' (defers arm request #2).
  overlay.handleInput("j");
  overlay.handleInput("a");
  assert.equal(v2BCalls, 2, "pressing 'a' while prefetch is pending must start the dedicated arm fetch");
  assert.equal(typeof resolveSlowArm, "function", "arm fetch promise must be deferred before cycling turns");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(result, undefined, "arm must remain pending until its fetch resolves");

  // Cycle turns TWICE (working -> Turn #1 -> working) before the arm fetch resolves.
  overlay.handleInput("t"); // Turn #1
  overlay.handleInput("t"); // wraps back to working tree (turnIndex === -1 again)
  resolveSlowArm?.();
  resolvePrefetchB?.();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(result, undefined, "turn wrap-around ABA must still cancel pending arm fetch");
});

test("diff extension tracks apply_patch & subdirectory paths, handles /diff status, streaming notice, and one-shot arming", async (t) => {
  installOverlayKeyStub(t);
  const agentDir = makeTempDir(t, "agent-kit-diff-agent-");
  setStubAgentDir(agentDir);
  const repo = initTempRepo(t);
  writeFileSync(join(repo, "src", "app.ts"), "export const a = 1;\nexport const b = 99;\n", "utf8");
  writeFileSync(join(repo, "src", "old.ts"), "export const old = false;\n", "utf8");
  const pastTime = new Date(Date.now() - 120_000);
  utimesSync(join(repo, "src", "old.ts"), pastTime, pastTime);
  utimesSync(join(repo, "src", "app.ts"), pastTime, pastTime);

  // Child session skips registration.
  const prevChild = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = "1";
  t.after(() => {
    if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevChild;
  });
  const childHarness = createMockPi();
  createDiffExtension()(childHarness.pi);
  assert.equal(childHarness.commands.has("diff"), false);
  delete process.env.PI_SUBAGENT_CHILD;

  // Main session registration running from a subdirectory `src/`.
  const harness = createMockPi();
  createDiffExtension()(harness.pi);
  assert.equal(harness.commands.has("diff"), true);

  let idle = false;
  const statuses = new Map();
  const session = createMockContext({
    cwd: join(repo, "src"),
    uiOverrides: {
      setStatus(key, text) {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
      async custom(factory) {
        let resolved;
        const overlay = factory(session.tui, session.theme, { matches: () => false }, (r) => {
          resolved = r;
        });
        await new Promise((r) => setTimeout(r, 25));
        overlay.handleInput("a");
        await new Promise((r) => setTimeout(r, 25));
        return resolved ?? { type: "close" };
      },
    },
  });
  session.ctx.isIdle = () => idle;

  await harness.emit("session_start", {}, session.ctx);
  // Emit apply_patch tool_result calls from subdirectory `src/` using both `patch` (Codex compat) and `input` schemas.
  await harness.emit(
    "tool_result",
    {
      toolName: "apply_patch",
      input: { patch: "*** Update File: ./old.ts\n@@\n-export const old = true;\n+export const old = false;\n" },
      isError: false,
      content: [],
    },
    session.ctx,
  );
  await harness.emit(
    "tool_result",
    {
      toolName: "apply_patch",
      input: { input: "*** Update File: ./app.ts\n@@\n-export const b = 2;\n+export const b = 99;\n" },
      isError: false,
      content: [],
    },
    session.ctx,
  );

  // `/diff status` reports both src/old.ts (`patch` schema) and src/app.ts (`input` schema) WITHOUT pre-session tags.
  const diffCmd = harness.commands.get("diff");
  await diffCmd.handler("status", session.ctx);
  const statusMsg = session.notifications.at(-1)?.message ?? "";
  assert.match(statusMsg, /M src\/old\.ts/);
  assert.doesNotMatch(statusMsg, /src\/old\.ts.*pre-session/);
  assert.match(statusMsg, /M src\/app\.ts/);
  assert.doesNotMatch(statusMsg, /src\/app\.ts.*pre-session/);

  // Arm while streaming (idle === false) includes idle-prompt note.
  await diffCmd.handler("head", session.ctx);
  assert.equal(getRepoBaseMode(defaultDiffPrefsPath(agentDir), repo), "head");
  assert.ok(statuses.get("diff-armed")?.startsWith("★ diff:"));
  assert.ok(session.notifications.some((n) => /once idle/.test(n.message)));

  // Non-user before_agent_start must NOT consume the armed diff.
  const nonUser = await harness.emit("before_agent_start", { messageType: "custom" }, session.ctx);
  assert.equal(nonUser, undefined);
  assert.ok(statuses.has("diff-armed"));

  // User before_agent_start consumes the armed diff once and clears status.
  idle = true;
  const userTurn = await harness.emit("before_agent_start", { messageType: "user", prompt: "explain" }, session.ctx);
  assert.equal(userTurn?.message?.customType, "diff-ask");
  assert.equal(userTurn?.message?.display, false);
  assert.match(userTurn?.message?.content, /\(vs HEAD\)/);
  assert.equal(statuses.has("diff-armed"), false);

  // Second user turn gets nothing (one-shot).
  const secondTurn = await harness.emit("before_agent_start", { messageType: "user", prompt: "next" }, session.ctx);
  assert.equal(secondTurn, undefined);

  // Arm again and test `/diff clear`.
  await diffCmd.handler("", session.ctx);
  assert.ok(statuses.has("diff-armed"));
  await diffCmd.handler("clear", session.ctx);
  assert.equal(statuses.has("diff-armed"), false);

  // Non-UI mode outputs text summary without calling ctx.ui.custom.
  const headless = createMockContext({ mode: "print", cwd: repo });
  await diffCmd.handler("", headless.ctx);
  assert.ok(headless.notifications.some((n) => /Diff \(/.test(n.message)));

  // Outside a git repo notifies cleanly.
  const nonRepo = makeTempDir(t, "agent-kit-non-repo-");
  const nonRepoSession = createMockContext({ cwd: nonRepo });
  await diffCmd.handler("", nonRepoSession.ctx);
  assert.ok(nonRepoSession.notifications.some((n) => /not inside a git repository/i.test(n.message)));

  await harness.emit("session_shutdown", {}, session.ctx);
});
