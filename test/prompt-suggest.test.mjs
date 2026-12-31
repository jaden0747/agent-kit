import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  createMockContext,
  createMockPi,
  installPiModuleStubs,
  setStubMatchesKey,
  setStubAgentDir,
} from "./pi-extension-harness.mjs";

const CURSOR_MARKER = "\x1b_pi:c\x07";

installPiModuleStubs();

const { filterSuggestion } = await import("../resources/extensions/lib/prompt-suggest/filter.ts");
const { extractSuggestionContext } = await import("../resources/extensions/lib/prompt-suggest/context.ts");
const {
  addUsage,
  createEmptyStats,
  formatStatsReport,
  loadPrefs,
  savePrefs,
} = await import("../resources/extensions/lib/prompt-suggest/store.ts");
const {
  DEBOUNCE_MS,
  PROMPT_GLOW_INSTALLED_EVENT,
  PROMPT_SUGGEST_CONFIG_CHANGED_EVENT,
  defaultPrefsPath,
  resolvePromptSuggestModelRef,
} = await import("../resources/extensions/lib/prompt-suggest/config.ts");
const {
  applyGhostToRenderedLines,
  decorateEditorInPlace,
  fitGhostText,
  injectGhostIntoLine,
} = await import("../resources/extensions/lib/prompt-suggest/editor.ts");
const { default: registerPromptSuggest } = await import("../resources/extensions/prompt-suggest.ts");

function makeTempAgentDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "prompt-suggest-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeEditor(initial = "") {
  let text = initial;
  const submitted = [];
  const handled = [];
  const editor = {
    focused: true,
    state: { lines: [initial], cursorLine: 0, cursorCol: initial.length },
    actionHandlers: new Map(),
    setCursorCol(col) {
      this.state.cursorCol = col;
    },
    showingAutocomplete: false,
    getText() {
      return text;
    },
    setText(next) {
      text = next;
      this.state.lines = [next];
      this.state.cursorCol = next.length;
    },
    insertTextAtCursor(insert) {
      text += insert;
      this.state.lines = [text];
      this.state.cursorCol = text.length;
    },
    isShowingAutocomplete() {
      return this.showingAutocomplete;
    },
    handleInput(data) {
      handled.push(data);
      if (data === "\r") {
        submitted.push(text);
        text = "";
      } else if (data === "\x7f") {
        text = text.slice(0, -1);
      } else if (data.length === 1 && data >= " ") {
        text += data;
      }
    },
    render(width) {
      const inner = Math.max(0, width - 2);
      const cursor = `${CURSOR_MARKER}\x1b[7m \x1b[27m`;
      const pad = " ".repeat(Math.max(0, inner - 1));
      const border = "─".repeat(width);
      return [border, ` ${cursor}${pad} `, border];
    },
    _submitted: submitted,
    _handled: handled,
  };
  return editor;
}

test("filterSuggestion sanitizes VT codes and drops empty or fenced outputs", () => {
  assert.equal(filterSuggestion(""), undefined);
  assert.equal(filterSuggestion("   \n\t  "), undefined);
  assert.equal(filterSuggestion("```bash\nnpm test\n```"), undefined);
  assert.equal(filterSuggestion("~~~\nfoo\n~~~"), undefined);
  assert.equal(filterSuggestion("Run tests\x1b[31m now\x1b[0m\n"), "Run tests now");
  assert.equal(filterSuggestion("Chạy npm run check"), "Chạy npm run check");
});

test("extractSuggestionContext trims context, formats tool summaries, and requires an assistant turn", () => {
  assert.equal(extractSuggestionContext([]), undefined);
  assert.equal(extractSuggestionContext([{ role: "user", content: "hi" }]), undefined);

  const messages = [
    { role: "user", content: "Fix the failing test" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Checking editor.ts." },
        { type: "toolCall", id: "t1", name: "edit", arguments: { TargetFile: "/repo/resources/extensions/editor.ts" } },
      ],
    },
    { role: "toolResult", toolCallId: "t1", toolName: "edit", isError: false, content: "ok" },
    {
      role: "assistant",
      content: [{ type: "text", text: "Updated editor.ts." }],
    },
  ];
  const ctx = extractSuggestionContext(messages, 10, 4000);
  assert.ok(ctx);
  assert.match(ctx.systemPrompt, /user's point of view/i);
  assert.match(ctx.systemPrompt, /do NOT repeat/i);
  assert.match(ctx.userMessage, /User: Fix the failing test/);
  assert.match(ctx.userMessage, /Tool: edit extensions\/editor\.ts ok/);
  assert.match(ctx.userMessage, /Assistant: Updated editor\.ts\./);
  assert.match(ctx.userMessage, /Next message the user would type/);

  const longAssistant = `${"Summary detail. ".repeat(120)}Should we commit now?`;
  const longCtx = extractSuggestionContext(
    [
      { role: "user", content: "Wrap up" },
      { role: "assistant", content: [{ type: "text", text: longAssistant }] },
    ],
    10,
    4000,
  );
  assert.ok(longCtx);
  assert.match(longCtx.userMessage, /Should we commit now\?/);
  assert.ok(longCtx.userMessage.length <= 4000);
});

test("store loads defaults on missing/corrupt files, persists atomically, and formats stats", (t) => {
  const dir = makeTempAgentDir(t);
  const path = defaultPrefsPath(dir);

  const missing = loadPrefs(path);
  assert.equal(missing.enabled, true);
  assert.equal(missing.stats.shown, 0);

  writeFileSync(path, "{bad json");
  const corrupt = loadPrefs(path);
  assert.equal(corrupt.enabled, true);

  const next = {
    enabled: false,
    stats: addUsage(
      { ...createEmptyStats(), shown: 4, accepted: 2, errors: 1 },
      { inputTokens: 300, outputTokens: 20, estCostUsd: 0.0012 },
    ),
  };
  savePrefs(path, next);
  const reloaded = loadPrefs(path);
  assert.deepEqual(reloaded, next);

  const report = formatStatsReport(reloaded.stats, reloaded.stats, "anthropic/claude-haiku-4-5", true);
  assert.match(report, /on \(anthropic\/claude-haiku-4-5\)/);
  assert.match(report, /4 shown, 2 accepted \(50%\), 1 err/);
  assert.match(report, /300 in \/ 20 out tok/);
  assert.match(report, /\$0\.0012/);
});

test("resolvePromptSuggestModelRef parses valid provider/id and rejects unset/off", () => {
  assert.equal(resolvePromptSuggestModelRef({}), undefined);
  assert.equal(resolvePromptSuggestModelRef({ promptSuggest: { model: "off" } }), undefined);
  assert.equal(resolvePromptSuggestModelRef({ promptSuggest: { model: "invalid" } }), undefined);
  assert.equal(
    resolvePromptSuggestModelRef({ promptSuggest: { model: "anthropic/claude-haiku-4-5" } }),
    "anthropic/claude-haiku-4-5",
  );
});

test("ghost rendering drops [Tab] hint before truncating, hides below 24 cols, and preserves line width", () => {
  assert.equal(fitGhostText("Run tests", 20, "  [Tab]"), "Run tests  [Tab]");
  assert.equal(fitGhostText("Run tests", 12, "  [Tab]"), "Run tests");
  assert.equal(fitGhostText("Run all unit tests now", 10, "  [Tab]"), "Run all u…");

  const editor = makeFakeEditor("");
  const wide = applyGhostToRenderedLines(editor.render(40), 40, "Run tests");
  assert.equal(wide.length, 3);
  assert.match(wide[1], /\x1b_pi:c\x07\x1b\[7m \x1b\[27m\x1b\[2mRun tests {2}\[Tab\]\x1b\[22m/);
  assert.equal(stripVTControlCharacters(wide[1].replaceAll(CURSOR_MARKER, "")).length, 40);

  const narrowLine = editor.render(20)[1];
  assert.equal(injectGhostIntoLine(narrowLine, 20, "Run tests"), narrowLine);

  // Real @earendil-works/pi-tui Editor emits APC fake-cursor markers before TUI resolves them.
  const apcLine = `${CURSOR_MARKER}\x1b_pi:fc\x07 \x1b_pi:/fc\x07${" ".repeat(39)}`;
  const apcInjected = injectGhostIntoLine(apcLine, 40, "Run tests");
  assert.match(apcInjected, /\x1b_pi:c\x07\x1b_pi:fc\x07 \x1b_pi:\/fc\x07\x1b\[2mRun tests {2}\[Tab\]\x1b\[22m/);
  assert.equal(
    stripVTControlCharacters(
      apcInjected
        .replaceAll(CURSOR_MARKER, "")
        .replaceAll("\x1b_pi:fc\x07", "")
        .replaceAll("\x1b_pi:/fc\x07", ""),
    ).length,
    40,
  );

  // Effort-level color styling wraps non-dim color tokens in SGR dim and avoids double-dimming dim tokens.
  const coloredNonDim = injectGhostIntoLine(apcLine, 40, "Run tests", {
    styleText: (text) => `\x1b[38;2;255;100;0m${text}\x1b[39m`,
  });
  assert.match(coloredNonDim, /\x1b_pi:\/fc\x07\x1b\[2m\x1b\[38;2;255;100;0mRun tests {2}\[Tab\]\x1b\[39m\x1b\[22m/);
  assert.equal(
    stripVTControlCharacters(
      coloredNonDim
        .replaceAll(CURSOR_MARKER, "")
        .replaceAll("\x1b_pi:fc\x07", "")
        .replaceAll("\x1b_pi:/fc\x07", ""),
    ).length,
    40,
  );

  const coloredAlreadyDim = injectGhostIntoLine(apcLine, 40, "Run tests", {
    styleText: (text) => `\x1b[38;5;8m\x1b[2m${text}\x1b[22;39m`,
  });
  assert.match(coloredAlreadyDim, /\x1b_pi:\/fc\x07\x1b\[38;5;8m\x1b\[2mRun tests {2}\[Tab\]\x1b\[22;39m/);
  assert.doesNotMatch(coloredAlreadyDim, /\x1b\[2m\x1b\[38;5;8m\x1b\[2m/);
});

test("decorateEditorInPlace preserves real Editor internals, prevents double-wrap, accepts Tab/Right, and yields to autocomplete", () => {
  setStubMatchesKey((data, keyId) => (keyId === "tab" && data === "\t") || (keyId === "right" && data === "\x1b[C"));
  try {
    const editor = makeFakeEditor("");
    let acceptedText;
    let ghost = "Run npm run check";
    const controller = {
      getDisplayedGhost: () => ghost,
      isEnabled: () => true,
      onAccepted(text) {
        acceptedText = text;
        ghost = undefined;
      },
      onBeforeInput() {},
      onAfterInput() {},
    };

    assert.equal(decorateEditorInPlace(editor, controller), true);
    assert.equal(decorateEditorInPlace(editor, controller), false);

    // Real Editor / pi-vimify internals remain intact on the instance.
    assert.equal(typeof editor.setCursorCol, "function");
    assert.ok(editor.state);
    assert.ok(editor.actionHandlers instanceof Map);

    // Yields to built-in autocomplete.
    editor.showingAutocomplete = true;
    editor.handleInput("\t");
    assert.equal(acceptedText, undefined);
    assert.equal(editor.getText(), "");
    editor.showingAutocomplete = false;

    // Tab accepts into draft without submitting.
    editor.handleInput("\t");
    assert.equal(acceptedText, "Run npm run check");
    assert.equal(editor.getText(), "Run npm run check");
    assert.deepEqual(editor._submitted, []);

    // Right arrow also accepts in INSERT mode.
    editor.setText("");
    acceptedText = undefined;
    ghost = "Commit changes";
    editor.handleInput("\x1b[C");
    assert.equal(acceptedText, "Commit changes");
    assert.equal(editor.getText(), "Commit changes");
  } finally {
    setStubMatchesKey(undefined);
  }
});

test("prompt-suggest extension stays off when unconfigured, decorates GlowEditor via event, runs on agent_settled, and restores cached ghost on clear", async (t) => {
  const dir = makeTempAgentDir(t);
  setStubAgentDir(dir);
  setStubMatchesKey((data, keyId) => keyId === "tab" && data === "\t");
  t.after(() => setStubMatchesKey(undefined));

  const settingsPath = join(dir, "settings.json");
  const model = { provider: "anthropic", id: "claude-haiku-4-5" };
  let streamCalls = [];
  let editorFactory;
  let renderCount = 0;

  const harness = createMockPi();
  registerPromptSuggest(harness.pi);

  const mock = createMockContext({ cwd: dir, model, thinkingLevel: "high" });
  mock.ctx.mode = "tui";
  mock.ctx.ui.theme.getThinkingBorderColor = (level) => {
    const code = level === "high" ? "38;2;255;170;0" : level === "low" ? "38;2;0;180;255" : "38;5;8";
    return (text) => `\x1b[${code}m${text}\x1b[39m`;
  };
  mock.ctx.ui.getEditorComponent = () => editorFactory;
  mock.ctx.ui.setEditorComponent = (fn) => {
    editorFactory = fn;
  };
  mock.ctx.sessionManager = {
    buildSessionProjection: () => ({
      messages: [
        { role: "user", content: "Add tests" },
        { role: "assistant", content: [{ type: "text", text: "Done." }] },
      ],
    }),
  };
  mock.ctx.modelRegistry = {
    find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
    streamSimple: (m, context, options) => {
      streamCalls.push({ model: m, context, options });
      return {
        result: async () => ({
          stopReason: "stop",
          content: [{ type: "text", text: "Run npm run check" }],
          usage: { input: 120, output: 8, cost: { total: 0.0005 } },
        }),
      };
    },
  };

  // Start without promptSuggest.model configured — must stay silently off.
  await harness.emit("session_start", {}, mock.ctx);
  await harness.emit("agent_settled", { aborted: false }, mock.ctx);
  await new Promise((r) => setTimeout(r, DEBOUNCE_MS + 60));
  assert.equal(streamCalls.length, 0);

  // /prompt-suggest status hints to configure via /profile.
  await harness.commands.get("prompt-suggest").handler("status", mock.ctx);
  assert.match(mock.notifications.at(-1).message, /suggestion model.*\/profile/);

  // Configure suggestion model and emit config-changed + prompt-glow:installed.
  writeFileSync(settingsPath, JSON.stringify({ promptSuggest: { model: "anthropic/claude-haiku-4-5" } }));
  const rawEditor = makeFakeEditor("");
  editorFactory = () => rawEditor;
  harness.pi.events.emit(PROMPT_GLOW_INSTALLED_EVENT, { ctx: mock.ctx });
  harness.pi.events.emit(PROMPT_SUGGEST_CONFIG_CHANGED_EVENT, { model: "anthropic/claude-haiku-4-5" });

  const decorated = editorFactory({ requestRender: () => { renderCount += 1; } }, {}, {});
  assert.equal(decorated, rawEditor, "must decorate real editor instance in place");

  // Errored or aborted turns must be skipped.
  await harness.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, mock.ctx);
  await harness.emit("agent_settled", { aborted: false }, mock.ctx);
  await new Promise((r) => setTimeout(r, DEBOUNCE_MS + 60));
  assert.equal(streamCalls.length, 0);

  await harness.emit("agent_settled", { aborted: true }, mock.ctx);
  await new Promise((r) => setTimeout(r, DEBOUNCE_MS + 60));
  assert.equal(streamCalls.length, 0);

  // Normal settled turn triggers debounced streamSimple with reasoning off + maxTokens 128.
  await harness.emit("message_end", { message: { role: "assistant", stopReason: "stop" } }, mock.ctx);
  await harness.emit("agent_settled", { aborted: false }, mock.ctx);
  await new Promise((r) => setTimeout(r, DEBOUNCE_MS + 80));

  assert.equal(streamCalls.length, 1);
  assert.equal(streamCalls[0].options.reasoning, undefined);
  assert.equal(streamCalls[0].options.maxTokens, 128);
  assert.ok(renderCount > 0);
  const highRendered = decorated.render(60)[1];
  assert.match(highRendered, /\x1b\[2m\x1b\[38;2;255;170;0mRun npm run check {2}\[Tab\]\x1b\[39m\x1b\[22m/);
  assert.match(stripVTControlCharacters(highRendered), /Run npm run check {2}\[Tab\]/);

  // Changing thinking level re-renders ghost with the new effort color.
  const rendersBeforeShift = renderCount;
  mock.ctx.thinkingLevel = "low";
  await harness.emit("thinking_level_select", { level: "low", previousLevel: "high" }, mock.ctx);
  assert.ok(renderCount > rendersBeforeShift);
  assert.match(decorated.render(60)[1], /\x1b\[2m\x1b\[38;2;0;180;255mRun npm run check {2}\[Tab\]\x1b\[39m\x1b\[22m/);

  // Typing hides ghost; clearing back to empty restores cached ghost with zero extra API calls.
  decorated.handleInput("a");
  assert.equal(decorated.getText(), "a");
  decorated.handleInput("\x7f");
  assert.equal(decorated.getText(), "");
  assert.match(stripVTControlCharacters(decorated.render(60)[1]), /Run npm run check {2}\[Tab\]/);
  assert.equal(streamCalls.length, 1);

  // Tab accepts into draft without submitting.
  decorated.handleInput("\t");
  assert.equal(decorated.getText(), "Run npm run check");
  assert.deepEqual(rawEditor._submitted, []);

  // /prompt-suggest stats reports both session and lifetime metrics.
  await harness.commands.get("prompt-suggest").handler("stats", mock.ctx);
  const statsMsg = mock.notifications.at(-1).message;
  assert.match(statsMsg, /Session: 1 shown, 1 accepted \(100%\)/);
  assert.match(statsMsg, /Lifetime: 1 shown, 1 accepted \(100%\)/);

  // Persisted prefs file reflects accepted count.
  const persisted = JSON.parse(readFileSync(defaultPrefsPath(dir), "utf8"));
  assert.equal(persisted.stats.accepted, 1);
  assert.equal(persisted.stats.shown, 1);

  // Toggle off persists enabled: false.
  await harness.commands.get("prompt-suggest").handler("off", mock.ctx);
  assert.equal(JSON.parse(readFileSync(defaultPrefsPath(dir), "utf8")).enabled, false);
});
