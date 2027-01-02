import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createMockContext,
  createMockPi,
  installPiModuleStubs,
  setStubAgentDir,
} from "./pi-extension-harness.mjs";
import {
  appendEntry,
  archiveLayerFile,
  archiveLayerPath,
  archiveTimestamp,
  exceedsNudgeThreshold,
  globalLayerPath,
  layerForType,
  mutateLayer,
  NUDGE_THRESHOLD_BYTES,
  parseEntryLine,
  parseMemoryFile,
  projectKey,
  projectLayerPath,
  serializeEntry,
  serializeMemory,
  scanForSecrets,
  writeMemoryFile,
} from "../resources/extensions/lib/auto-memory.ts";

installPiModuleStubs();

const { default: autoMemoryExtension } = await import("../resources/extensions/auto-memory.ts");

// realpathSync: macOS tmpdir lives under /var, which is a symlink to
// /private/var; the memory writer's symlink guard walks ancestors.
function makeTempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-kit-auto-memory-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("serializeMemory/parseMemoryFile roundtrip tagged entries, including brackets in text", () => {
  const entries = [
    { date: "2025-06-12", type: "pref", text: "prefers [strict] mode and terse replies" },
    { date: "2025-06-13", type: "feedback", text: "don't run npm install without asking" },
    { date: "2025-06-14", type: "project", text: "repo root is /srv/projects/agent-kit" },
    { date: "2025-06-15", type: "ref", text: "see docs/plan.md for decisions" },
  ];
  assert.deepEqual(parseMemoryFile(serializeMemory(entries)), entries);
});

test("parseMemoryFile handles CRLF files", () => {
  const content = "- [2025-06-12][pref] one\r\n- [2025-06-13][project] two\r\n";
  assert.deepEqual(parseMemoryFile(content), [
    { date: "2025-06-12", type: "pref", text: "one" },
    { date: "2025-06-13", type: "project", text: "two" },
  ]);
});

test("parseMemoryFile drops untagged lines", () => {
  const parsed = parseMemoryFile("random note\n- [2025-06-12][pref] real\nnot tagged either");
  assert.deepEqual(parsed, [{ date: "2025-06-12", type: "pref", text: "real" }]);
});

test("parseEntryLine accepts tagged lines and rejects malformed ones", () => {
  assert.deepEqual(parseEntryLine("- [2025-06-12][ref] docs link"), {
    date: "2025-06-12", type: "ref", text: "docs link",
  });
  assert.equal(parseEntryLine("- [2025-06-12][vibes] no"), undefined);
  assert.equal(parseEntryLine("[2025-06-12][pref] missing dash"), undefined);
});

test("serializeEntry collapses multi-line text so the file stays roundtrippable", () => {
  const line = serializeEntry({ date: "2025-06-12", type: "pref", text: "first\nsecond\n\nthird" });
  assert.equal(line, "- [2025-06-12][pref] first second third");
  assert.deepEqual(parseMemoryFile(`${line}\n`), [{ date: "2025-06-12", type: "pref", text: "first second third" }]);
});

test("serializeMemory([]) returns empty string, not a lone newline", () => {
  assert.equal(serializeMemory([]), "");
});

test("scanForSecrets rejects key-like content", () => {
  const rejects = [
    ["sk- API key", "use sk-AbCdEfGhIjKlMnOp1234 for CI", "API key"],
    ["ghp_ token", "ghp_16ZgH8iJ0aB1cD2eF3g4 in .env", "personal access token"],
    ["AWS key", "AKIAIOSFODNN7EXAMPLE belongs to prod", "AWS access key ID"],
    ["PEM block", "-----BEGIN RSA PRIVATE KEY-----", "PEM private key block"],
    ["password assignment", "password=hunter2secret", "assignment"],
    ["api_key assignment", "API_KEY: abcdef123456", "assignment"],
    ["standalone base64 blob", `blob ${"z".repeat(40)}`, "base64"],
    ["base64 blob before a period", `blob ${"z".repeat(40)}. done`, "base64"],
  ];
  for (const [label, text, reasonPart] of rejects) {
    const scan = scanForSecrets(text);
    assert.equal(scan.ok, false, `${label} should be rejected`);
    assert.ok(scan.reason.includes(reasonPart), `${label}: reason "${scan.reason}" lacks "${reasonPart}"`);
  }
});

test("scanForSecrets accepts long URL paths (finding 1 repro) and ordinary prose", () => {
  // 48-char path segment, all base64-class chars, no 32+ hex run: must NOT be rejected.
  const longSegment = "abcdefghijklmnopqrstuvwxyz0123456789WXYZabcdefgh";
  assert.equal(longSegment.length, 48);
  assert.ok(scanForSecrets(`see https://example.com/docs/${longSegment}/index for details`).ok);
  // Slashes inside the path join into one long base64-class run; still must not reject.
  assert.ok(scanForSecrets(`path https://example.com/${"ab/".repeat(25)}end is fine`).ok);
  // Finding 4: prose "secret = ..." is not an assignment secret.
  assert.ok(scanForSecrets("the secret = confidentiality123 in our docs").ok);
  // Blob below the 40-char floor is fine.
  assert.ok(scanForSecrets(`short blob ${"z".repeat(30)} only`).ok);
  assert.ok(scanForSecrets("Prefer terse replies; the user corrected verbosity twice.").ok);
});

test("scanForSecrets rejects 32+ char hex URL segments (known git-SHA tradeoff)", () => {
  // Pure-hex runs ≥32 chars inside a URL trip the hex-blob pattern: a deliberate
  // tradeoff so git SHAs and hex tokens embedded in URLs are not stored as memory.
  const sha = "0123456789abcdef0123456789abcdef";
  assert.equal(sha.length, 32);
  const scan = scanForSecrets(`see https://example.com/repo/commit/${sha} for the diff`);
  assert.equal(scan.ok, false);
  assert.ok(scan.reason.includes("hex"), `reason "${scan.reason}" lacks "hex"`);
});

test("layerForType routes pref/feedback to global and project/ref to project", () => {
  assert.equal(layerForType("pref"), "global");
  assert.equal(layerForType("feedback"), "global");
  assert.equal(layerForType("project"), "project");
  assert.equal(layerForType("ref"), "project");
});

test("projectKey slugs absolute paths like Pi's session-dir encoding", () => {
  assert.equal(projectKey("/home/dev/agent-kit"), "--home-dev-agent-kit--");
  // Inherited limitation (documented, deliberately kept platform-consistent):
  // "/a/b" and "/a-b" collide into the same key.
  assert.equal(projectKey("/a/b"), projectKey("/a-b"));
});

test("exceedsNudgeThreshold is strict: the threshold itself does not exceed", () => {
  assert.equal(exceedsNudgeThreshold(NUDGE_THRESHOLD_BYTES), false);
  assert.equal(exceedsNudgeThreshold(NUDGE_THRESHOLD_BYTES + 1), true);
});

test("archiveTimestamp dashes colons (kit backup convention)", () => {
  const stamp = archiveTimestamp(new Date("2025-06-12T10:30:45.123Z"));
  assert.equal(stamp, "2025-06-12T10-30-45.123Z");
  assert.ok(!stamp.includes(":"));
});

test("archiveLayerPath rejects timestamps containing path separators", () => {
  assert.throws(() => archiveLayerPath("/root", "2025/06-12"), /path separator/);
  assert.throws(() => archiveLayerPath("/root", "2025\\06-12"), /path separator/);
  assert.equal(
    archiveLayerPath("/root", "2025-06-12"),
    join("/root", "_archive", "2025-06-12", "MEMORY.md"),
  );
});

test("archiveLayerPath rejects empty or whitespace-only timestamps", () => {
  assert.throws(() => archiveLayerPath("/root", ""), /empty/);
  assert.throws(() => archiveLayerPath("/root", "   "), /empty/);
});

test("archiveLayerFile is a no-op (undefined) when the layer file is missing", (t) => {
  const root = makeTempDir(t);
  assert.equal(archiveLayerFile(root, globalLayerPath(root)), undefined);
  assert.equal(existsSync(join(root, "_archive")), false);
});

test("archiveLayerFile avoids same-timestamp collisions", (t) => {
  const root = makeTempDir(t);
  const layerPath = globalLayerPath(root);
  writeMemoryFile(layerPath, "- [2025-06-12][pref] keep\n");
  const stamp = "2025-06-12T10-30-45.123Z";
  const first = archiveLayerFile(root, layerPath, stamp);
  const second = archiveLayerFile(root, layerPath, stamp);
  assert.equal(first, join(root, "_archive", stamp, "MEMORY.md"));
  assert.notEqual(second, first);
  assert.ok(second.startsWith(join(root, "_archive", `${stamp}-`)));
  assert.equal(readFileSync(first, "utf8"), "- [2025-06-12][pref] keep\n");
  assert.equal(readFileSync(second, "utf8"), "- [2025-06-12][pref] keep\n");
});

test("appendEntry creates the layer and appends entries in order", async (t) => {
  const root = makeTempDir(t);
  const layerPath = globalLayerPath(root);
  await appendEntry(layerPath, { date: "2025-06-12", type: "pref", text: "first" });
  await appendEntry(layerPath, { date: "2025-06-13", type: "pref", text: "second" });
  assert.deepEqual(parseMemoryFile(readFileSync(layerPath, "utf8")), [
    { date: "2025-06-12", type: "pref", text: "first" },
    { date: "2025-06-13", type: "pref", text: "second" },
  ]);
});

test("concurrent appendEntry calls do not interleave into lost writes", async (t) => {
  const root = makeTempDir(t);
  const layerPath = projectLayerPath(root, projectKey("/tmp/demo"));
  const texts = Array.from({ length: 8 }, (_, i) => `entry ${i}`);
  await Promise.all(texts.map((text) =>
    appendEntry(layerPath, { date: "2025-06-12", type: "project", text })));
  const entries = parseMemoryFile(readFileSync(layerPath, "utf8"));
  assert.equal(entries.length, texts.length);
  assert.deepEqual(entries.map((e) => e.text).sort(), [...texts].sort());
});

test("mutateLayer rewrites entries under the lock", async (t) => {
  const root = makeTempDir(t);
  const layerPath = globalLayerPath(root);
  await appendEntry(layerPath, { date: "2025-06-12", type: "pref", text: "stale note" });
  await appendEntry(layerPath, { date: "2025-06-13", type: "pref", text: "fresh note" });
  await mutateLayer(layerPath, (entries) => entries.filter((e) => e.text !== "stale note"));
  assert.deepEqual(parseMemoryFile(readFileSync(layerPath, "utf8")), [
    { date: "2025-06-13", type: "pref", text: "fresh note" },
  ]);
});

// ---------------------------------------------------------------------------
// Extension-level tests (reviewer findings R5-1/R5-2): toggle gating, child
// session block, remember tool behavior, /memory status and compact.
// ---------------------------------------------------------------------------

// isChildSession() reads all three flags; worker shells may carry the herdr
// bridge one, so every registration test clears them first. Originals are
// saved/restored once at module level (below), not per startExtension call:
// a per-call save captures values an earlier call already deleted, and hooks
// running in registration order could restore undefined over the originals.
const CHILD_ENV_KEYS = ["PI_SUBAGENT_CHILD", "PI_SUBAGENTS_HERDR_BRIDGE", "KIT_HC_CHILD"];
const savedChildEnv = new Map(CHILD_ENV_KEYS.map((key) => [key, process.env[key]]));
test.after(() => {
  for (const [key, value] of savedChildEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function createTestPi() {
  const mock = createMockPi();
  const tools = new Map();
  mock.pi.registerTool = (def) => {
    tools.set(def.name, def);
  };
  return { ...mock, tools };
}

/**
 * Registers the extension against a fresh stub agent dir (mirrors
 * monitor.test.mjs createTestPi). `memoryConfig` is the literal content of
 * memory-config.json (undefined = file absent). `childEnvKey` simulates a
 * child session by setting that env flag to "1" before the factory runs.
 */
function startExtension(t, { memoryConfig, childEnvKey } = {}) {
  const dir = makeTempDir(t);
  if (memoryConfig !== undefined) writeFileSync(join(dir, "memory-config.json"), memoryConfig);
  setStubAgentDir(dir);
  t.after(() => setStubAgentDir("/tmp/pi-test-agent"));
  for (const key of CHILD_ENV_KEYS) delete process.env[key];
  if (childEnvKey) process.env[childEnvKey] = "1";
  const { pi, tools, commands, shortcuts, eventHandlers, busListeners } = createTestPi();
  const sentMessages = [];
  pi.sendMessage = (message, options) => {
    sentMessages.push({ message, options });
  };
  autoMemoryExtension(pi);
  return { dir, pi, tools, commands, shortcuts, eventHandlers, busListeners, sentMessages };
}

/** >16 KB of valid tagged entries: untagged filler would be dropped on append. */
function bigLayerContent(lineCount = 500) {
  return serializeMemory(Array.from({ length: lineCount }, (_, i) => ({
    date: "2025-01-01", type: "pref", text: `existing entry ${i} ${"x".repeat(16)}`,
  })));
}

test("auto-memory extension is fail-closed on the memory-config toggle", (t) => {
  // Absent runtime config → nothing registered (opt-in like herdr/rtk).
  const absent = startExtension(t);
  assert.equal(absent.tools.size, 0);
  assert.equal(absent.commands.size, 0);

  const off = startExtension(t, { memoryConfig: '{"memory": false}' });
  assert.equal(off.tools.size, 0);
  assert.equal(off.commands.size, 0);

  // Non-boolean true and malformed JSON both stay closed.
  const stringy = startExtension(t, { memoryConfig: '{"memory": "true"}' });
  assert.equal(stringy.tools.size, 0);
  assert.equal(stringy.commands.size, 0);
  const malformed = startExtension(t, { memoryConfig: "{not json" });
  assert.equal(malformed.tools.size, 0);
  assert.equal(malformed.commands.size, 0);

  // Explicit true → tool + command registered, and zero listeners/timers
  // (R5-2: nothing to clean up on session_shutdown).
  const on = startExtension(t, { memoryConfig: '{"memory": true}' });
  assert.ok(on.tools.has("remember"));
  assert.ok(on.commands.has("memory"));
  assert.equal(on.eventHandlers.size, 0);
  assert.equal(on.busListeners.size, 0);
  assert.equal(on.shortcuts.size, 0);
});

test("auto-memory extension skips registration in child sessions (decision 12)", (t) => {
  for (const key of CHILD_ENV_KEYS) {
    const { tools, commands } = startExtension(t, { memoryConfig: '{"memory": true}', childEnvKey: key });
    assert.equal(tools.size, 0, `${key}=1 should block remember registration`);
    assert.equal(commands.size, 0, `${key}=1 should block the /memory command`);
  }
});

test("remember tool routes valid entries to the global and project layers", async (t) => {
  const { dir, tools } = startExtension(t, { memoryConfig: '{"memory": true}' });
  const session = createMockContext({ cwd: "/tmp/project" });
  const root = join(dir, "memory");
  const globalPath = globalLayerPath(root);
  const projectPath = projectLayerPath(root, projectKey("/tmp/project"));
  const today = new Date().toISOString().slice(0, 10);

  const pref = await tools.get("remember").execute(
    "t1", { text: "prefers terse replies", type: "pref" }, undefined, undefined, session.ctx);
  assert.notEqual(pref.isError, true);
  assert.equal(pref.details.layer, "global");
  assert.equal(pref.details.path, globalPath);
  assert.match(pref.content[0].text, /Recorded \[pref\]/);

  await tools.get("remember").execute("t2", { text: "don't run npm install unprompted", type: "feedback" }, undefined, undefined, session.ctx);
  await tools.get("remember").execute("t3", { text: "repo root is /tmp/project", type: "project" }, undefined, undefined, session.ctx);
  await tools.get("remember").execute("t4", { text: "see plan.md for decisions", type: "ref" }, undefined, undefined, session.ctx);

  assert.deepEqual(parseMemoryFile(readFileSync(globalPath, "utf8")), [
    { date: today, type: "pref", text: "prefers terse replies" },
    { date: today, type: "feedback", text: "don't run npm install unprompted" },
  ]);
  assert.deepEqual(parseMemoryFile(readFileSync(projectPath, "utf8")), [
    { date: today, type: "project", text: "repo root is /tmp/project" },
    { date: today, type: "ref", text: "see plan.md for decisions" },
  ]);
});

test("remember tool rejects secrets, empty text, and unknown types without writing", async (t) => {
  const { dir, tools } = startExtension(t, { memoryConfig: '{"memory": true}' });
  const session = createMockContext({ cwd: "/tmp/project" });
  const root = join(dir, "memory");

  const secret = await tools.get("remember").execute(
    "t1", { text: "use sk-AbCdEfGhIjKlMnOp1234 for CI", type: "pref" }, undefined, undefined, session.ctx);
  assert.equal(secret.isError, true);
  assert.match(secret.content[0].text, /secret/i);
  assert.equal(existsSync(globalLayerPath(root)), false);
  assert.equal(existsSync(projectLayerPath(root, projectKey("/tmp/project"))), false);

  const empty = await tools.get("remember").execute("t2", { text: "   ", type: "pref" }, undefined, undefined, session.ctx);
  assert.equal(empty.isError, true);
  assert.match(empty.content[0].text, /Nothing to record/);

  const badType = await tools.get("remember").execute("t3", { text: "fine text", type: "vibes" }, undefined, undefined, session.ctx);
  assert.equal(badType.isError, true);
  assert.match(badType.content[0].text, /Unknown type/);
  assert.equal(existsSync(globalLayerPath(root)), false);
});

test("remember tool appends the nudge when the layer exceeds the soft threshold", async (t) => {
  const { dir, tools } = startExtension(t, { memoryConfig: '{"memory": true}' });
  const session = createMockContext({ cwd: "/tmp/project" });
  const root = join(dir, "memory");
  const globalPath = globalLayerPath(root);
  writeMemoryFile(globalPath, bigLayerContent());
  assert.ok(exceedsNudgeThreshold(readFileSync(globalPath).length));

  const result = await tools.get("remember").execute("t1", { text: "fresh note", type: "pref" }, undefined, undefined, session.ctx);
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /\/memory compact/);
  assert.ok(result.details.bytes > NUDGE_THRESHOLD_BYTES);
  assert.equal(parseMemoryFile(readFileSync(globalPath, "utf8")).length, 501);
});

test("/memory status reports layer paths, counts, nudge state, and usage", async (t) => {
  const { dir, commands } = startExtension(t, { memoryConfig: '{"memory": true}' });
  const session = createMockContext({ cwd: "/tmp/project" });
  const root = join(dir, "memory");
  const globalPath = globalLayerPath(root);
  const projectPath = projectLayerPath(root, projectKey("/tmp/project"));

  await commands.get("memory").handler("status", session.ctx);
  const status = session.notifications.at(-1)?.message ?? "";
  assert.ok(status.includes(globalPath));
  assert.ok(status.includes(projectPath));
  assert.match(status, /no file yet/); // project layer missing
  assert.match(status, new RegExp(String(NUDGE_THRESHOLD_BYTES))); // threshold stated

  await appendEntry(globalPath, { date: "2025-06-12", type: "pref", text: "one" });
  await commands.get("memory").handler("status", session.ctx);
  const withEntry = session.notifications.at(-1)?.message ?? "";
  assert.match(withEntry, /1 entries/);
  assert.match(withEntry, /last entry 2025-06-12/);

  writeMemoryFile(projectPath, bigLayerContent());
  await commands.get("memory").handler("status", session.ctx);
  assert.match(session.notifications.at(-1)?.message ?? "", /above nudge threshold/);

  await commands.get("memory").handler("bogus", session.ctx);
  const usage = session.notifications.at(-1);
  assert.equal(usage?.level, "warning");
  assert.match(usage?.message ?? "", /Usage: \/memory \[status\|compact\]/);
});

test("/memory status reports an unreadable layer instead of throwing", async (t) => {
  // chmod 000 does not block root on POSIX, and on Windows it only sets the
  // read-only bit (reads still succeed): skip rather than fake a pass.
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const { dir, commands } = startExtension(t, { memoryConfig: '{"memory": true}' });
  const session = createMockContext({ cwd: "/tmp/project" });
  const globalPath = globalLayerPath(join(dir, "memory"));
  writeMemoryFile(globalPath, "- [2025-06-12][pref] keep\n");
  chmodSync(globalPath, 0o000);
  try {
    assert.throws(() => readFileSync(globalPath, "utf8")); // guard: chmod actually blocks reads here
    await commands.get("memory").handler("status", session.ctx);
    const message = session.notifications.at(-1)?.message ?? "";
    assert.ok(message.includes(globalPath));
    assert.match(message, /unreadable/);
  } finally {
    chmodSync(globalPath, 0o600); // keep cleanup deterministic
  }
});

test("/memory compact archives existing layers then sends kit-memory-compact followUp", async (t) => {
  const { dir, commands, sentMessages } = startExtension(t, { memoryConfig: '{"memory": true}' });
  const session = createMockContext({ cwd: "/tmp/project" });
  const root = join(dir, "memory");
  const globalContent = "- [2025-06-12][pref] prefers terse replies\n";
  const projectContent = "- [2025-06-13][project] repo root is /tmp/project\n";
  writeMemoryFile(globalLayerPath(root), globalContent);
  writeMemoryFile(projectLayerPath(root, projectKey("/tmp/project")), projectContent);

  await commands.get("memory").handler("compact", session.ctx);

  assert.match(session.notifications.at(-1)?.message ?? "", /originals archived/);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].message.customType, "kit-memory-compact");
  assert.equal(sentMessages[0].message.display, true);
  assert.deepEqual(sentMessages[0].options, { triggerTurn: true, deliverAs: "followUp" });
  const prompt = sentMessages[0].message.content;
  assert.ok(prompt.includes(globalLayerPath(root)));
  assert.ok(prompt.includes(projectLayerPath(root, projectKey("/tmp/project"))));
  assert.match(prompt, /Phase 1 \(Orient\)/);
  assert.match(prompt, /relative dates.*absolute ISO dates.*YYYY-MM-DD/i);
  assert.match(prompt, /contradictions.*updating or deleting superseded/i);
  assert.match(prompt, /never drop.*pref.*feedback|pref.*feedback.*never drop/i);
  assert.match(prompt, /- \[YYYY-MM-DD\]\[type\] text/);
  assert.match(prompt, /pref \| feedback \| project \| ref/);
  assert.match(prompt, /Phase 4 \(Rewrite & Report\)/);

  // Both originals preserved under _archive/<timestamp>/MEMORY.md (decision 9).
  const archiveRoot = join(root, "_archive");
  const stamps = readdirSync(archiveRoot);
  assert.equal(stamps.length, 2);
  const archivedContents = stamps
    .map((stamp) => readFileSync(join(archiveRoot, stamp, "MEMORY.md"), "utf8"))
    .sort();
  assert.deepEqual(archivedContents, [globalContent, projectContent].sort());
});

test("/memory compact no-ops when no layer files exist", async (t) => {
  const { dir, commands, sentMessages } = startExtension(t, { memoryConfig: '{"memory": true}' });
  const session = createMockContext({ cwd: "/tmp/project" });
  await commands.get("memory").handler("compact", session.ctx);
  assert.match(session.notifications.at(-1)?.message ?? "", /No memory files to compact yet/);
  assert.equal(sentMessages.length, 0);
  assert.equal(existsSync(join(dir, "memory", "_archive")), false);
});

test("/memory compact archives only the existing layer when the other is missing", async (t) => {
  const { dir, commands, sentMessages } = startExtension(t, { memoryConfig: '{"memory": true}' });
  const session = createMockContext({ cwd: "/tmp/project" });
  const root = join(dir, "memory");
  const globalContent = "- [2025-06-12][pref] prefers terse replies\n";
  writeMemoryFile(globalLayerPath(root), globalContent);

  await commands.get("memory").handler("compact", session.ctx);

  assert.equal(sentMessages.length, 1);
  assert.deepEqual(sentMessages[0].options, { triggerTurn: true, deliverAs: "followUp" });
  const archiveRoot = join(root, "_archive");
  const stamps = readdirSync(archiveRoot);
  assert.equal(stamps.length, 1);
  assert.equal(readFileSync(join(archiveRoot, stamps[0], "MEMORY.md"), "utf8"), globalContent);
});
