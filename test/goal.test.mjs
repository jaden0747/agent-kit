import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createMockContext,
  createMockPi,
  installPiModuleStubs,
  setStubAgentDir,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
const { extractTextFromContent, resolveFastModel, runFastModelText } = await import(
  "../resources/extensions/lib/fast-model.ts"
);
const { formatCompactTranscript, sliceRecentMessages } = await import(
  "../resources/extensions/lib/transcript-slice.ts"
);
const {
  COMPLETION_CONFIDENCE_THRESHOLD,
  DEFAULT_MAX_TURNS,
  GOAL_ENTRY_TYPE,
  GOAL_NUDGE_CUSTOM_TYPE,
  MAX_ALLOWED_TURNS,
  MAX_CONSECUTIVE_ERRORS,
  buildGoalEvalPrompt,
  buildGoalNudgeContent,
  formatGoalStatus,
  formatGoalStatusPill,
  parseGoalCommand,
  parseGoalEvaluation,
  rebuildGoalState,
} = await import("../resources/extensions/lib/goal.ts");
const { default: registerGoal } = await import("../resources/extensions/goal.ts");

async function flushEval() {
  // Yield past evaluateGoal's setTimeout(0) hop and subsequent microtasks/Promise.race hops.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setImmediate(r));
}

function makeTempAgentDir(t, settings) {
  const dir = mkdtempSync(join(tmpdir(), "goal-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (settings !== undefined) {
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings), "utf8");
  }
  return dir;
}

function makeStreamResult({ content, stopReason = "stop", errorMessage } = {}) {
  return {
    result: async () => ({
      content: content ?? [{ type: "text", text: "" }],
      stopReason,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    }),
  };
}

function createGoalSession(t, { settings, model, modelRegistry, branch = [], isIdle = true, hasPendingMessages = false } = {}) {
  const savedEnv = {
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_SUBAGENTS_HERDR_BRIDGE: process.env.PI_SUBAGENTS_HERDR_BRIDGE,
    KIT_HC_CHILD: process.env.KIT_HC_CHILD,
  };
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENTS_HERDR_BRIDGE;
  delete process.env.KIT_HC_CHILD;
  const prevAgentDir = getAgentDir();
  t.after(() => {
    setStubAgentDir(prevAgentDir);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const agentDir = makeTempAgentDir(t, settings);
  setStubAgentDir(agentDir);
  const piMock = createMockPi();
  const ctxMock = createMockContext({
    model: model ?? { provider: "anthropic", id: "claude-sonnet-4" },
    modelRegistry,
    branch,
    isIdle,
    hasPendingMessages,
  });
  // Mirror appendEntry onto the branch array so session_start/session_tree observe persisted entries.
  const origAppend = piMock.pi.appendEntry;
  piMock.pi.appendEntry = (customType, data) => {
    origAppend(customType, data);
    branch.push({ type: "custom", customType, data });
  };
  return { agentDir, piMock, ctxMock, branch };
}

function userMessage(text) {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistantMessage(text) {
  return { role: "assistant", content: [{ type: "text", text }] };
}

// ---------------------------------------------------------------------------
// lib/fast-model.ts
// ---------------------------------------------------------------------------

test("resolveFastModel uses configured promptSuggest.model and respects allowCurrentFallback", (t) => {
  const dirWithFast = makeTempAgentDir(t, { promptSuggest: { model: "openai/gpt-mini" } });
  const fastModel = { provider: "openai", id: "gpt-mini" };
  const currentModel = { provider: "anthropic", id: "claude-sonnet-4" };

  const ctx = {
    model: currentModel,
    modelRegistry: {
      find: (provider, id) => (provider === "openai" && id === "gpt-mini" ? fastModel : undefined),
    },
  };

  assert.deepEqual(resolveFastModel(ctx, { agentDir: dirWithFast }), {
    model: fastModel,
    modelKey: "openai/gpt-mini",
    source: "fast",
  });

  const dirEmpty = makeTempAgentDir(t, {});
  assert.equal(resolveFastModel(ctx, { agentDir: dirEmpty }), undefined);
  assert.deepEqual(resolveFastModel(ctx, { agentDir: dirEmpty, allowCurrentFallback: true }), {
    model: currentModel,
    modelKey: "anthropic/claude-sonnet-4",
    source: "current",
  });

  // Configured but not found in registry falls back only when allowed.
  const missingCtx = {
    model: currentModel,
    modelRegistry: { find: () => undefined },
  };
  assert.equal(resolveFastModel(missingCtx, { agentDir: dirWithFast }), undefined);
  assert.deepEqual(resolveFastModel(missingCtx, { agentDir: dirWithFast, allowCurrentFallback: true }), {
    model: currentModel,
    modelKey: "anthropic/claude-sonnet-4",
    source: "current",
  });
});

test("extractTextFromContent concatenates text blocks and ignores non-text parts", () => {
  assert.equal(extractTextFromContent("plain"), "plain");
  assert.equal(
    extractTextFromContent([
      { type: "thinking", thinking: "secret" },
      { type: "text", text: "hello " },
      { type: "image", data: "abc" },
      { type: "text", text: "world" },
    ]),
    "hello world",
  );
  assert.equal(extractTextFromContent(null), "");
});

test("runFastModelText omits reasoning, handles stopReason error/aborted, thrown exceptions, and missing model", async (t) => {
  const agentDir = makeTempAgentDir(t, { promptSuggest: { model: "openai/fast" } });
  const fastModel = { provider: "openai", id: "fast" };
  let capturedOptions;

  const okCtx = {
    model: undefined,
    modelRegistry: {
      find: () => fastModel,
      streamSimple: (_model, _context, options) => {
        capturedOptions = options;
        return makeStreamResult({ content: [{ type: "text", text: "ok response" }] });
      },
    },
  };

  const okRes = await runFastModelText(okCtx, {
    agentDir,
    systemPrompt: "sys",
    userMessage: "usr",
    maxTokens: 128,
    temperature: 0,
  });
  assert.deepEqual(okRes, {
    ok: true,
    text: "ok response",
    modelKey: "openai/fast",
    source: "fast",
  });
  assert.equal("reasoning" in capturedOptions, false);
  assert.equal(capturedOptions.maxTokens, 128);
  assert.equal(capturedOptions.temperature, 0);

  const noModelRes = await runFastModelText(
    { model: undefined, modelRegistry: { find: () => undefined } },
    { agentDir, systemPrompt: "s", userMessage: "u", maxTokens: 32 },
  );
  assert.deepEqual(noModelRes, { ok: false, reason: "no_model" });

  const errRes = await runFastModelText(
    {
      model: undefined,
      modelRegistry: {
        find: () => fastModel,
        streamSimple: () => makeStreamResult({ stopReason: "error", errorMessage: "rate limited" }),
      },
    },
    { agentDir, systemPrompt: "s", userMessage: "u", maxTokens: 32 },
  );
  assert.deepEqual(errRes, { ok: false, reason: "error", error: "rate limited" });

  const abortedStopRes = await runFastModelText(
    {
      model: undefined,
      modelRegistry: {
        find: () => fastModel,
        streamSimple: () => makeStreamResult({ stopReason: "aborted" }),
      },
    },
    { agentDir, systemPrompt: "s", userMessage: "u", maxTokens: 32 },
  );
  assert.deepEqual(abortedStopRes, { ok: false, reason: "aborted" });

  const throwRes = await runFastModelText(
    {
      model: undefined,
      modelRegistry: {
        find: () => fastModel,
        streamSimple: () => {
          throw new Error("boom");
        },
      },
    },
    { agentDir, systemPrompt: "s", userMessage: "u", maxTokens: 32 },
  );
  assert.deepEqual(throwRes, { ok: false, reason: "error", error: "boom" });
});

test("runFastModelText handles timeout and external abort forwarding cleanly", async (t) => {
  const agentDir = makeTempAgentDir(t, { promptSuggest: { model: "openai/fast" } });
  const fastModel = { provider: "openai", id: "fast" };

  let timeoutSignalAborted = false;
  const timeoutRes = await runFastModelText(
    {
      model: undefined,
      modelRegistry: {
        find: () => fastModel,
        streamSimple: (_m, _c, opts) => {
          opts.signal.addEventListener("abort", () => {
            timeoutSignalAborted = true;
          });
          return { result: () => new Promise(() => {}) };
        },
      },
    },
    { agentDir, systemPrompt: "s", userMessage: "u", maxTokens: 32, timeoutMs: 25 },
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.reason, "error");
  assert.match(timeoutRes.error, /Timed out/);
  assert.equal(timeoutSignalAborted, true);

  const external = new AbortController();
  let forwardedAbort = false;
  const promise = runFastModelText(
    {
      model: undefined,
      modelRegistry: {
        find: () => fastModel,
        streamSimple: (_m, _c, opts) => {
          opts.signal.addEventListener("abort", () => {
            forwardedAbort = true;
          });
          return { result: () => new Promise(() => {}) };
        },
      },
    },
    { agentDir, systemPrompt: "s", userMessage: "u", maxTokens: 32, signal: external.signal, timeoutMs: 5000 },
  );
  external.abort();
  const abortRes = await promise;
  assert.deepEqual(abortRes, { ok: false, reason: "aborted" });
  assert.equal(forwardedAbort, true);
});

test("runFastModelText swallows late stream.result() rejections after abort or timeout", async (t) => {
  const agentDir = makeTempAgentDir(t, { promptSuggest: { model: "openai/fast" } });
  const fastModel = { provider: "openai", id: "fast" };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let rejectAfterAbort;
  const external = new AbortController();
  const abortPromise = runFastModelText(
    {
      model: undefined,
      modelRegistry: {
        find: () => fastModel,
        streamSimple: () => ({
          result: () =>
            new Promise((_resolve, reject) => {
              rejectAfterAbort = () => reject(new Error("late abort failure"));
            }),
        }),
      },
    },
    { agentDir, systemPrompt: "s", userMessage: "u", maxTokens: 32, signal: external.signal, timeoutMs: 5000 },
  );
  external.abort();
  assert.deepEqual(await abortPromise, { ok: false, reason: "aborted" });
  rejectAfterAbort();

  let rejectAfterTimeout;
  const timeoutRes = await runFastModelText(
    {
      model: undefined,
      modelRegistry: {
        find: () => fastModel,
        streamSimple: () => ({
          result: () =>
            new Promise((_resolve, reject) => {
              rejectAfterTimeout = () => reject(new Error("late timeout failure"));
            }),
        }),
      },
    },
    { agentDir, systemPrompt: "s", userMessage: "u", maxTokens: 32, timeoutMs: 15 },
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.reason, "error");
  assert.match(timeoutRes.error, /Timed out/);
  rejectAfterTimeout();

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(unhandled, []);
});

// ---------------------------------------------------------------------------
// lib/transcript-slice.ts
// ---------------------------------------------------------------------------

test("sliceRecentMessages preserves tool-call pairs and drops orphaned leading toolResults", () => {
  const asstMulti = {
    role: "assistant",
    content: [
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/a.ts" } },
      { type: "toolCall", id: "c2", name: "read", arguments: { path: "src/b.ts" } },
    ],
  };
  const tr1 = { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "A" }] };
  const tr2 = { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "B" }] };
  const u1 = userMessage("check files");
  const finalAsst = assistantMessage("done");

  // Raw cut lands on tr1 -> includes matching asstMulti.
  const s1 = sliceRecentMessages([u1, asstMulti, tr1, tr2, finalAsst], 4);
  assert.deepEqual(s1, [asstMulti, tr1, tr2, finalAsst]);

  // Raw cut lands on tr2 -> walks back across tr1 and includes matching asstMulti.
  const s2 = sliceRecentMessages([u1, asstMulti, tr1, tr2, finalAsst], 3);
  assert.deepEqual(s2, [asstMulti, tr1, tr2, finalAsst]);

  // Unmatched toolCallId -> drops orphaned leading toolResult.
  const orphan = { role: "toolResult", toolCallId: "missing", toolName: "bash", content: [{ type: "text", text: "x" }] };
  const s3 = sliceRecentMessages([u1, orphan, finalAsst], 2);
  assert.deepEqual(s3, [finalAsst]);

  // Leading toolResult at index 0 -> dropped.
  const s4 = sliceRecentMessages([orphan, u1, finalAsst], 3);
  assert.deepEqual(s4, [u1, finalAsst]);

  // Mismatched assistant toolCallId -> drops orphan.
  const s5 = sliceRecentMessages([asstMulti, tr1, orphan, finalAsst], 2);
  assert.deepEqual(s5, [finalAsst]);

  assert.deepEqual(sliceRecentMessages([], 5), []);
  assert.deepEqual(sliceRecentMessages([u1], 0), []);
});

test("formatCompactTranscript strips thinking/VT chars, formats summaries/custom, and enforces maxChars", () => {
  const messages = [
    userMessage("old turn " + "x".repeat(200)),
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "HIDDEN_THOUGHT" },
        { type: "text", text: "\x1b[32mChecking\x1b[0m tests" },
        { type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "FAIL \x1b[31mboom\x1b[0m\u0007" }],
    },
    {
      role: "custom",
      customType: GOAL_NUDGE_CUSTOM_TYPE,
      content: "[Goal turn 1/10] Fix the failing test",
    },
  ];

  const full = formatCompactTranscript(messages, { maxChars: 8000 });
  assert.doesNotMatch(full, /HIDDEN_THOUGHT/);
  assert.doesNotMatch(full, /\x1b/);
  assert.doesNotMatch(full, /\u0007/);
  assert.match(full, /Assistant: Checking tests\n\[tool:bash npm test\]/);
  assert.match(full, /\[toolResult:bash err\] FAIL boom/);
  assert.match(full, /\[custom:kit-goal-nudge\] \[Goal turn 1\/10\] Fix the failing test/);

  // Tight maxChars keeps most recent turns and never exceeds limit.
  const trimmed = formatCompactTranscript(messages, { maxChars: 90 });
  assert.ok(trimmed.length <= 90, `expected <= 90 chars, got ${trimmed.length}`);
  assert.match(trimmed, /kit-goal-nudge/);
  assert.doesNotMatch(trimmed, /old turn/);

  // Single entry longer than maxChars is still strictly bounded.
  const single = formatCompactTranscript([userMessage("a".repeat(200))], { maxChars: 40 });
  assert.equal(single.length, 40);
  assert.equal(formatCompactTranscript(messages, { maxChars: 0 }), "");
});

test("formatCompactTranscript keeps contiguous tool calls and results together under maxChars", () => {
  const call = {
    role: "assistant",
    content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } }],
  };
  const result = {
    role: "toolResult",
    toolCallId: "t1",
    toolName: "bash",
    content: [{ type: "text", text: "PASS" }],
  };
  const latest = assistantMessage("done");
  const callEntry = "Assistant: [tool:bash npm test]";
  const resultEntry = "[toolResult:bash ok] PASS";
  const latestEntry = "Assistant: done";
  const full = `${callEntry}\n${resultEntry}\n${latestEntry}`;

  assert.equal(formatCompactTranscript([call, result, latest], { maxChars: full.length }), full);
  assert.equal(
    formatCompactTranscript([call, result, latest], { maxChars: resultEntry.length + 1 + latestEntry.length }),
    latestEntry,
  );
  assert.equal(
    formatCompactTranscript([call, result], { maxChars: callEntry.length + 1 }),
    `${callEntry}…`,
  );
});

test("formatCompactTranscript handles real Pi user string, summaries, bashExecution, and assistant error shapes", () => {
  const messages = [
    { role: "user", content: "plain string prompt" },
    { role: "compactionSummary", summary: "Earlier work fixed parser", tokensBefore: 12000, timestamp: 1 },
    { role: "branchSummary", summary: "Explored alt approach", fromId: "abc", timestamp: 2 },
    {
      role: "bashExecution",
      command: "npm test",
      output: "PASS\n\x1b[32mall green\x1b[0m",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 3,
    },
    {
      role: "bashExecution",
      command: "sleep 60",
      output: "partial",
      exitCode: undefined,
      cancelled: true,
      truncated: false,
      timestamp: 4,
    },
    {
      role: "bashExecution",
      command: "secret-cmd",
      output: "SHOULD_NOT_APPEAR",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      excludeFromContext: true,
      timestamp: 5,
    },
    {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "429 \x1b[31mrate limit\x1b[0m",
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Partial reply" }],
      stopReason: "error",
      errorMessage: "connection reset",
    },
  ];

  const out = formatCompactTranscript(messages, { maxChars: 8000 });
  assert.match(out, /^User: plain string prompt$/m);
  assert.match(out, /^\[compaction\] Earlier work fixed parser$/m);
  assert.match(out, /^\[branch_summary\] Explored alt approach$/m);
  assert.match(out, /^\[bash exit 0\] \$ npm test\nPASS\nall green$/m);
  assert.match(out, /^\[bash cancelled\] \$ sleep 60\npartial$/m);
  assert.doesNotMatch(out, /secret-cmd/);
  assert.doesNotMatch(out, /SHOULD_NOT_APPEAR/);
  assert.match(out, /^Assistant: \[error: 429 rate limit\]$/m);
  assert.match(out, /^Assistant: Partial reply\n\[error: connection reset\]$/m);
  assert.doesNotMatch(out, /\x1b/);

  // Long bashExecution output is bounded by maxEntryChars without dropping the header.
  const bounded = formatCompactTranscript(
    [
      {
        role: "bashExecution",
        command: "cat big.log",
        output: "x".repeat(200),
        exitCode: 1,
        cancelled: false,
        truncated: true,
        timestamp: 6,
      },
    ],
    { maxEntryChars: 50, maxChars: 500 },
  );
  assert.ok(bounded.length <= 50, `expected <= 50 chars, got ${bounded.length}`);
  assert.match(bounded, /^\[bash exit 1\] \$ cat big\.log/);
});

// ---------------------------------------------------------------------------
// lib/goal.ts
// ---------------------------------------------------------------------------

test("parseGoalCommand handles status, set, flags, quotes, pause, resume, clear, and errors", () => {
  assert.deepEqual(parseGoalCommand(""), { action: "status" });
  assert.deepEqual(parseGoalCommand("  STATUS  "), { action: "status" });
  assert.deepEqual(parseGoalCommand("pause"), { action: "pause" });
  assert.deepEqual(parseGoalCommand("clear"), { action: "clear" });
  assert.deepEqual(parseGoalCommand("resume"), { action: "resume" });
  assert.deepEqual(parseGoalCommand("resume --max-turns 20"), { action: "resume", maxTurns: 20 });
  assert.deepEqual(parseGoalCommand("resume --turns=15"), { action: "resume", maxTurns: 15 });

  assert.deepEqual(parseGoalCommand("set make tests pass"), {
    action: "set",
    goal: "make tests pass",
    maxTurns: DEFAULT_MAX_TURNS,
  });
  assert.deepEqual(parseGoalCommand(`set --max-turns 5 "make tests pass"`), {
    action: "set",
    goal: "make tests pass",
    maxTurns: 5,
  });
  assert.deepEqual(parseGoalCommand("set --turns 12 'ship v1'"), {
    action: "set",
    goal: "ship v1",
    maxTurns: 12,
  });
  // Unbalanced/inner quotes stay intact.
  assert.deepEqual(parseGoalCommand(`set "alpha" and "beta"`), {
    action: "set",
    goal: `"alpha" and "beta"`,
    maxTurns: DEFAULT_MAX_TURNS,
  });

  // Errors
  assert.equal(parseGoalCommand("set").action, "error");
  assert.equal(parseGoalCommand(`set ""`).action, "error");
  assert.equal(parseGoalCommand("set --max-turns 0 goal").action, "error");
  assert.equal(parseGoalCommand(`set --max-turns ${MAX_ALLOWED_TURNS + 1} goal`).action, "error");
  assert.equal(parseGoalCommand("set --max-turns abc goal").action, "error");
  assert.equal(parseGoalCommand("set --max-turns= fix tests").action, "error");
  assert.equal(parseGoalCommand("set --max-turns=").action, "error");
  assert.equal(parseGoalCommand("set --turns= fix tests").action, "error");
  assert.equal(parseGoalCommand("set --turns=").action, "error");
  assert.equal(parseGoalCommand("pause extra").action, "error");
  assert.equal(parseGoalCommand("clear extra").action, "error");
  assert.equal(parseGoalCommand("resume extra").action, "error");
  assert.equal(parseGoalCommand("bogus").action, "error");
});

test("rebuildGoalState honors latest entry, clear sentinel, and skips corrupt entries", () => {
  const s1 = {
    goal: "first",
    status: "active",
    turnsUsed: 1,
    maxTurns: 5,
    consecutiveErrors: 0,
    createdAt: 100,
    updatedAt: 110,
  };
  const s2 = {
    ...s1,
    goal: "second",
    turnsUsed: 2,
    updatedAt: 120,
  };

  assert.equal(rebuildGoalState([]), undefined);
  assert.deepEqual(
    rebuildGoalState([
      { type: "custom", customType: GOAL_ENTRY_TYPE, data: s1 },
      { type: "custom", customType: "other", data: { foo: 1 } },
      { type: "custom", customType: GOAL_ENTRY_TYPE, data: s2 },
      { type: "custom", customType: GOAL_ENTRY_TYPE, data: { invalid: true } },
    ]),
    s2,
  );

  // Clear sentinel overrides earlier entries.
  assert.equal(
    rebuildGoalState([
      { type: "custom", customType: GOAL_ENTRY_TYPE, data: s2 },
      { type: "custom", customType: GOAL_ENTRY_TYPE, data: { cleared: true, updatedAt: 130 } },
    ]),
    undefined,
  );
});

test("parseGoalEvaluation parses raw/fenced/prose-wrapped JSON, clamps confidence, and rejects invalid shapes", () => {
  const raw = JSON.stringify({
    complete: false,
    confidence: 1.8,
    needsUser: false,
    reason: "Tests still failing",
    nextInstruction: "Run npm test and fix the assertion",
  });
  assert.deepEqual(parseGoalEvaluation(raw), {
    complete: false,
    confidence: 1,
    needsUser: false,
    reason: "Tests still failing",
    nextInstruction: "Run npm test and fix the assertion",
  });

  const fenced = "```json\n" + JSON.stringify({
    complete: true,
    confidence: -0.2,
    needsUser: false,
    reason: "All checks green",
    nextInstruction: "",
  }) + "\n```";
  assert.deepEqual(parseGoalEvaluation(fenced), {
    complete: true,
    confidence: 0,
    needsUser: false,
    reason: "All checks green",
    nextInstruction: "",
  });

  // Prose-wrapped fenced JSON.
  const proseFenced = [
    "Here is my evaluation:",
    "```json",
    JSON.stringify({
      complete: false,
      confidence: 0.55,
      needsUser: false,
      reason: "Config needs {foo} and } brace",
      nextInstruction: 'Fix "quoted" {bar} key',
    }),
    "```",
    "Hope this helps.",
  ].join("\n");
  assert.deepEqual(parseGoalEvaluation(proseFenced), {
    complete: false,
    confidence: 0.55,
    needsUser: false,
    reason: "Config needs {foo} and } brace",
    nextInstruction: 'Fix "quoted" {bar} key',
  });

  // Prose-wrapped raw JSON with braces, escaped quotes, and unrelated leading object.
  const proseRaw =
    'Note {meta} first: {"complete":true,"confidence":0.85,"needsUser":false,"reason":"Fixed {a} \\"b\\" }","nextInstruction":"Done {}"} trailing text.';
  assert.deepEqual(parseGoalEvaluation(proseRaw), {
    complete: true,
    confidence: 0.85,
    needsUser: false,
    reason: 'Fixed {a} "b" }',
    nextInstruction: "Done {}",
  });

  assert.equal(parseGoalEvaluation("not json"), undefined);
  assert.equal(parseGoalEvaluation("[]"), undefined);
  assert.equal(parseGoalEvaluation(`[${raw}]`), undefined);
  assert.equal(parseGoalEvaluation(`{"evaluation":${raw}}`), undefined);
  assert.equal(parseGoalEvaluation(JSON.stringify({ complete: "yes" })), undefined);
  assert.equal(
    parseGoalEvaluation(
      JSON.stringify({ complete: true, confidence: 0.9, needsUser: false, reason: "ok" }),
    ),
    undefined,
  );
});

test("parseGoalEvaluation rejects verdicts nested in prose-wrapped JSON containers", () => {
  const verdict = '{"complete":true,"confidence":1,"needsUser":false,"reason":"ok","nextInstruction":""}';
  const fencedArray = "Result:\n```json\n[" + verdict + "]\n```";

  assert.equal(parseGoalEvaluation(`Here is my evaluation: {"evaluation":${verdict}}`), undefined);
  assert.equal(parseGoalEvaluation(`Result: [${verdict}]`), undefined);
  assert.equal(parseGoalEvaluation(fencedArray), undefined);
  assert.equal(parseGoalEvaluation(`${fencedArray}\n${verdict}`), undefined);
  const standalone = verdict.replace('"ok"', '"final"');
  assert.equal(parseGoalEvaluation(`Metadata: {"evaluation":${verdict}}. Result: ${standalone}`)?.reason, "final");
});

test("goal formatters produce compact pill, prompt, nudge, and status text", () => {
  const active = {
    goal: "fix build",
    status: "active",
    turnsUsed: 2,
    maxTurns: 10,
    consecutiveErrors: 0,
    createdAt: 1,
    updatedAt: 2,
    lastReason: "still compiling",
    lastConfidence: 0.4,
  };
  assert.equal(formatGoalStatusPill(active), "goal 2/10");
  assert.equal(formatGoalStatusPill({ ...active, status: "paused" }), "goal paused 2/10");
  assert.equal(formatGoalStatusPill({ ...active, status: "stopped" }), "goal stopped 2/10");
  assert.equal(formatGoalStatusPill({ ...active, status: "completed" }), undefined);
  assert.equal(formatGoalStatusPill(undefined), undefined);

  const prompt = buildGoalEvalPrompt(active, "User: fix it");
  assert.match(prompt.systemPrompt, /ONLY raw JSON/);
  assert.match(prompt.userMessage, /fix build/);
  assert.match(prompt.userMessage, /2\/10/);

  const nudge = buildGoalNudgeContent(active, "Run tsc");
  assert.match(nudge, /^\[Goal turn 2\/10\] Run tsc\n/);
  assert.match(formatGoalStatus(active, { modelKey: "openai/mini", source: "fast" }), /openai\/mini \(fast\)/);
  assert.match(formatGoalStatus(undefined), /No active goal/);
});

// ---------------------------------------------------------------------------
// resources/extensions/goal.ts end-to-end
// ---------------------------------------------------------------------------

test("goal extension skips registration completely in child sessions", () => {
  const prev = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = "1";
  try {
    const piMock = createMockPi();
    registerGoal(piMock.pi);
    assert.equal(piMock.commands.size, 0);
    assert.equal(piMock.eventHandlers.size, 0);
  } finally {
    if (prev === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prev;
  }
});

test("goal extension registers no tools/before_agent_start and spends zero calls with no active goal", async (t) => {
  let calls = 0;
  const { piMock, ctxMock } = createGoalSession(t, {
    branch: [{ type: "message", message: userMessage("hi") }],
    modelRegistry: {
      find: () => undefined,
      streamSimple: () => {
        calls += 1;
        return makeStreamResult();
      },
    },
  });

  registerGoal(piMock.pi);
  assert.equal(piMock.eventHandlers.has("before_agent_start"), false);
  assert.equal(piMock.pi.registerTool, undefined);

  await piMock.emit("session_start", { type: "session_start" }, ctxMock.ctx);
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  assert.equal(calls, 0);
  assert.equal(ctxMock.statuses.has("kit-goal"), false);
});

test("goal extension continues, completes on high confidence, pauses on needsUser/abort, and stops at maxTurns", async (t) => {
  const fastModel = { provider: "openai", id: "fast" };
  let nextResponse = {
    complete: false,
    confidence: 0.4,
    needsUser: false,
    reason: "Tests not run yet",
    nextInstruction: "Run node --test",
  };
  const { piMock, ctxMock } = createGoalSession(t, {
    settings: { promptSuggest: { model: "openai/fast" } },
    branch: [
      { type: "message", message: userMessage("fix tests") },
      { type: "message", message: assistantMessage("edited file") },
    ],
    modelRegistry: {
      find: (p, id) => (p === "openai" && id === "fast" ? fastModel : undefined),
      streamSimple: () => makeStreamResult({ content: [{ type: "text", text: JSON.stringify(nextResponse) }] }),
    },
  });

  registerGoal(piMock.pi);
  await piMock.emit("session_start", { type: "session_start" }, ctxMock.ctx);
  const cmd = piMock.commands.get("goal");

  // Set goal with max-turns 2
  await cmd.handler("set --max-turns 2 all tests pass", ctxMock.ctx);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal 0/2");

  // Turn 1: continue (agent_settled returns immediately without blocking on evaluation)
  let evalCalls = 0;
  let origStream = ctxMock.ctx.modelRegistry.streamSimple;
  ctxMock.ctx.modelRegistry.streamSimple = (...args) => {
    evalCalls += 1;
    return origStream(...args);
  };
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  assert.equal(evalCalls, 0);
  assert.equal(piMock.sentMessages.length, 0);
  await flushEval();
  assert.equal(evalCalls, 1);
  assert.equal(piMock.sentMessages.length, 1);
  assert.equal(piMock.sentMessages[0].message.customType, GOAL_NUDGE_CUSTOM_TYPE);
  assert.match(piMock.sentMessages[0].message.content, /\[Goal turn 1\/2\] Run node --test/);
  assert.deepEqual(piMock.sentMessages[0].options, { triggerTurn: true, deliverAs: "followUp" });
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal 1/2");
  assert.equal(rebuildGoalState(ctxMock.ctx.sessionManager.getBranch()).lastConfidence, 0.4);

  // Low-confidence complete does NOT complete
  nextResponse = {
    complete: true,
    confidence: COMPLETION_CONFIDENCE_THRESHOLD - 0.1,
    needsUser: false,
    reason: "Maybe done",
    nextInstruction: "Verify tests",
  };
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(piMock.sentMessages.length, 2);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal 2/2");

  // At maxTurns -> stopped without calling model again, and clears stale lastConfidence
  const callsBeforeStop = evalCalls;
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(evalCalls, callsBeforeStop);
  assert.equal(piMock.sentMessages.length, 2);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal stopped 2/2");
  assert.equal(rebuildGoalState(ctxMock.ctx.sessionManager.getBranch()).lastConfidence, undefined);

  // /goal pause refuses a stopped goal
  await cmd.handler("pause", ctxMock.ctx);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal stopped 2/2");
  assert.equal(ctxMock.notifications.at(-1).message, "No active goal to pause.");

  // Resume without extending rejects when at budget
  await cmd.handler("resume", ctxMock.ctx);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal stopped 2/2");

  // Resume with --max-turns <= turnsUsed rejects
  await cmd.handler("resume --max-turns 2", ctxMock.ctx);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal stopped 2/2");

  // Resume with --max-turns 5 succeeds and clears lastConfidence/lastVerdict
  await cmd.handler("resume --max-turns 5", ctxMock.ctx);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal 2/5");
  const resumedState = rebuildGoalState(ctxMock.ctx.sessionManager.getBranch());
  assert.equal(resumedState.lastConfidence, undefined);
  assert.equal(resumedState.lastVerdict, undefined);

  // Seed a confidence score, then abort pauses and clears lastConfidence
  nextResponse = {
    complete: false,
    confidence: 0.45,
    needsUser: false,
    reason: "Still working",
    nextInstruction: "Continue",
  };
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(rebuildGoalState(ctxMock.ctx.sessionManager.getBranch()).lastConfidence, 0.45);
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: true }, ctxMock.ctx);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal paused 3/5");
  assert.equal(rebuildGoalState(ctxMock.ctx.sessionManager.getBranch()).lastConfidence, undefined);

  // Manual pause clears stale lastConfidence too
  await cmd.handler("resume", ctxMock.ctx);
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(rebuildGoalState(ctxMock.ctx.sessionManager.getBranch()).lastConfidence, 0.45);
  await cmd.handler("pause", ctxMock.ctx);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal paused 4/5");
  assert.equal(rebuildGoalState(ctxMock.ctx.sessionManager.getBranch()).lastConfidence, undefined);

  // needsUser pauses
  await cmd.handler("resume", ctxMock.ctx);
  nextResponse = {
    complete: false,
    confidence: 0.3,
    needsUser: true,
    reason: "Need API key",
    nextInstruction: "",
  };
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal paused 4/5");
  assert.equal(rebuildGoalState(ctxMock.ctx.sessionManager.getBranch()).lastConfidence, 0.3);

  // High-confidence complete finishes and clears footer pill
  await cmd.handler("resume", ctxMock.ctx);
  nextResponse = {
    complete: true,
    confidence: COMPLETION_CONFIDENCE_THRESHOLD,
    needsUser: false,
    reason: "All tests pass",
    nextInstruction: "",
  };
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(ctxMock.statuses.has("kit-goal"), false);
  await cmd.handler("status", ctxMock.ctx);
  assert.match(ctxMock.notifications.at(-1).message, /\[completed\]/);
});

test("goal extension pauses immediately on assistant stopReason error and clears stale lastConfidence", async (t) => {
  const fastModel = { provider: "openai", id: "fast" };
  let evalCalls = 0;
  const branch = [
    {
      type: "custom",
      customType: GOAL_ENTRY_TYPE,
      data: {
        goal: "fix build",
        status: "active",
        turnsUsed: 1,
        maxTurns: 5,
        consecutiveErrors: 0,
        createdAt: 1,
        updatedAt: 2,
        lastConfidence: 0.5,
        lastVerdict: "continue",
      },
    },
    { type: "message", message: userMessage("run build") },
    {
      type: "message",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: "API error" },
    },
  ];
  const { piMock, ctxMock } = createGoalSession(t, {
    settings: { promptSuggest: { model: "openai/fast" } },
    branch,
    modelRegistry: {
      find: () => fastModel,
      streamSimple: () => {
        evalCalls += 1;
        return makeStreamResult();
      },
    },
  });

  registerGoal(piMock.pi);
  await piMock.emit("session_start", { type: "session_start" }, ctxMock.ctx);
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();

  assert.equal(evalCalls, 0);
  assert.equal(piMock.sentMessages.length, 0);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal paused 1/5");
  assert.equal(ctxMock.notifications.at(-1).level, "warning");
  assert.match(ctxMock.notifications.at(-1).message, /assistant error/i);
  const persisted = rebuildGoalState(branch);
  assert.equal(persisted.status, "paused");
  assert.equal(persisted.lastReason, "Paused after assistant error");
  assert.equal(persisted.lastConfidence, undefined);
});

test("goal extension auto-pauses after MAX_CONSECUTIVE_ERRORS evaluator errors and clears lastConfidence", async (t) => {
  const fastModel = { provider: "openai", id: "fast" };
  let reply = JSON.stringify({
    complete: false,
    confidence: 0.5,
    needsUser: false,
    reason: "keep going",
    nextInstruction: "step",
  });
  const { piMock, ctxMock, branch } = createGoalSession(t, {
    settings: { promptSuggest: { model: "openai/fast" } },
    branch: [{ type: "message", message: assistantMessage("working") }],
    modelRegistry: {
      find: () => fastModel,
      streamSimple: () => makeStreamResult({ content: [{ type: "text", text: reply }] }),
    },
  });

  registerGoal(piMock.pi);
  await piMock.emit("session_start", { type: "session_start" }, ctxMock.ctx);
  await piMock.commands.get("goal").handler("set ship it", ctxMock.ctx);

  // Seed lastConfidence via a successful evaluation first.
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(rebuildGoalState(branch).lastConfidence, 0.5);

  reply = "not-json";
  for (let i = 1; i < MAX_CONSECUTIVE_ERRORS; i += 1) {
    await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
    await flushEval();
    assert.equal(ctxMock.statuses.get("kit-goal"), "goal 1/10");
    assert.equal(rebuildGoalState(branch).lastConfidence, undefined);
  }
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal paused 1/10");
  assert.equal(rebuildGoalState(branch).lastConfidence, undefined);
  assert.match(ctxMock.notifications.at(-1).message, /auto-paused/i);
});

test("goal extension skips during ui prompts / non-idle / pending messages and cancels in-flight evals", async (t) => {
  const fastModel = { provider: "openai", id: "fast" };
  let evalCalls = 0;
  let resolvePending;
  let seenSignal;

  const { piMock, ctxMock } = createGoalSession(t, {
    settings: { promptSuggest: { model: "openai/fast" } },
    branch: [{ type: "message", message: assistantMessage("working") }],
    modelRegistry: {
      find: () => fastModel,
      streamSimple: (_m, _c, opts) => {
        evalCalls += 1;
        seenSignal = opts.signal;
        return {
          result: () =>
            new Promise((resolve) => {
              resolvePending = () =>
                resolve({
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        complete: false,
                        confidence: 0.2,
                        needsUser: false,
                        reason: "keep going",
                        nextInstruction: "should not be sent",
                      }),
                    },
                  ],
                  stopReason: "stop",
                });
            }),
        };
      },
    },
  });

  registerGoal(piMock.pi);
  await piMock.emit("session_start", { type: "session_start" }, ctxMock.ctx);
  await piMock.commands.get("goal").handler("set finish task", ctxMock.ctx);

  // Nested ui_prompt_start / ui_prompt_end skips evaluation.
  await piMock.emit("ui_prompt_start", { type: "ui_prompt_start" }, ctxMock.ctx);
  await piMock.emit("ui_prompt_start", { type: "ui_prompt_start" }, ctxMock.ctx);
  await piMock.emit("ui_prompt_end", { type: "ui_prompt_end" }, ctxMock.ctx);
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(evalCalls, 0);
  await piMock.emit("ui_prompt_end", { type: "ui_prompt_end" }, ctxMock.ctx);

  // Non-idle and pending messages skip evaluation.
  ctxMock.setIdle(false);
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(evalCalls, 0);
  ctxMock.setIdle(true);

  ctxMock.setHasPendingMessages(true);
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(evalCalls, 0);
  ctxMock.setHasPendingMessages(false);

  // Cancel in-flight eval on user input after agent_settled has already returned.
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  assert.equal(evalCalls, 0);
  await flushEval();
  assert.equal(evalCalls, 1);
  await piMock.emit("input", { type: "input" }, ctxMock.ctx);
  assert.equal(seenSignal.aborted, true);
  resolvePending();
  await flushEval();
  assert.equal(piMock.sentMessages.length, 0);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal 0/10");

  // Cancel in-flight eval on /goal pause after agent_settled has already returned.
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(evalCalls, 2);
  await piMock.commands.get("goal").handler("pause", ctxMock.ctx);
  assert.equal(seenSignal.aborted, true);
  resolvePending();
  await flushEval();
  assert.equal(piMock.sentMessages.length, 0);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal paused 0/10");

  // Cancel in-flight eval on /goal clear after agent_settled has already returned.
  await piMock.commands.get("goal").handler("resume", ctxMock.ctx);
  await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
  await flushEval();
  assert.equal(evalCalls, 3);
  await piMock.commands.get("goal").handler("clear", ctxMock.ctx);
  assert.equal(seenSignal.aborted, true);
  resolvePending();
  await flushEval();
  assert.equal(piMock.sentMessages.length, 0);
  assert.equal(ctxMock.statuses.has("kit-goal"), false);
});

test("goal extension handles sendMessage errors without consuming a turn or leaking a rejection", async (t) => {
  const fastModel = { provider: "openai", id: "fast" };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const { piMock, ctxMock, branch } = createGoalSession(t, {
    settings: { promptSuggest: { model: "openai/fast" } },
    branch: [{ type: "message", message: assistantMessage("working") }],
    modelRegistry: {
      find: () => fastModel,
      streamSimple: () =>
        makeStreamResult({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                complete: false,
                confidence: 0.2,
                needsUser: false,
                reason: "still working",
                nextInstruction: "run checks",
              }),
            },
          ],
        }),
    },
  });
  const sendMessage = piMock.pi.sendMessage;

  registerGoal(piMock.pi);
  await piMock.emit("session_start", { type: "session_start" }, ctxMock.ctx);
  for (const [command, maxTurns] of [["set ship it", 10], ["set --max-turns 1 ship it", 1]]) {
    await t.test(`${maxTurns} available turns`, async () => {
      piMock.pi.sendMessage = () => {
        throw new Error("channel closed");
      };

      await piMock.commands.get("goal").handler(command, ctxMock.ctx);
      await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
      await flushEval();

      const failed = rebuildGoalState(branch);
      assert.equal(failed.turnsUsed, 0);
      assert.equal(failed.status, "active");
      assert.equal(failed.consecutiveErrors, 1);
      assert.equal(failed.lastVerdict, "error");
      assert.match(failed.lastReason, /channel closed/);
      assert.equal(ctxMock.statuses.get("kit-goal"), `goal 0/${maxTurns}`);
      assert.deepEqual(unhandled, []);
      assert.equal(ctxMock.notifications.at(-1).level, "warning");
      assert.match(ctxMock.notifications.at(-1).message, /channel closed/);

      // A later successful dispatch can still use the turn, even with a one-turn budget.
      piMock.pi.sendMessage = sendMessage;
      const sentBeforeRetry = piMock.sentMessages.length;
      await piMock.emit("agent_settled", { type: "agent_settled", aborted: false }, ctxMock.ctx);
      await flushEval();
      assert.equal(piMock.sentMessages.length, sentBeforeRetry + 1);
      assert.equal(rebuildGoalState(branch).turnsUsed, 1);
    });
  }
});

test("goal extension restores branch state across session_start/session_tree and respects /goal clear", async (t) => {
  const savedGoal = {
    goal: "branch goal",
    status: "active",
    turnsUsed: 3,
    maxTurns: 8,
    consecutiveErrors: 0,
    createdAt: 1,
    updatedAt: 2,
  };
  const { piMock, ctxMock, branch } = createGoalSession(t, {
    branch: [{ type: "custom", customType: GOAL_ENTRY_TYPE, data: savedGoal }],
    modelRegistry: { find: () => undefined },
  });

  registerGoal(piMock.pi);
  await piMock.emit("session_start", { type: "session_start" }, ctxMock.ctx);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal 3/8");

  // Clear appends sentinel and clears pill across tree reload.
  await piMock.commands.get("goal").handler("clear", ctxMock.ctx);
  assert.equal(ctxMock.statuses.has("kit-goal"), false);
  await piMock.emit("session_tree", { type: "session_tree" }, ctxMock.ctx);
  assert.equal(ctxMock.statuses.has("kit-goal"), false);

  // Switch branch to one containing savedGoal.
  branch.splice(0, branch.length, { type: "custom", customType: GOAL_ENTRY_TYPE, data: savedGoal });
  await piMock.emit("session_tree", { type: "session_tree" }, ctxMock.ctx);
  assert.equal(ctxMock.statuses.get("kit-goal"), "goal 3/8");
});
