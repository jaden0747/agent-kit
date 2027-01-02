import { registerHooks } from "node:module";
import { stripVTControlCharacters } from "node:util";

const HARNESS_STATE_KEY = Symbol.for("agent-kit.piTestHarnessState");

function getHarnessState() {
  if (!globalThis[HARNESS_STATE_KEY]) {
    globalThis[HARNESS_STATE_KEY] = {
      installed: false,
      agentDir: "/tmp/pi-test-agent",
      wrapCalls: 0,
      matchesKeyImpl: () => false,
    };
  }
  return globalThis[HARNESS_STATE_KEY];
}

export function installPiModuleStubs() {
  const state = getHarnessState();
  if (state.installed) return;
  state.installed = true;

  const codingAgentUrl = "pi-stub://coding-agent";
  const tuiUrl = "pi-stub://tui";
  const piAiUrl = "pi-stub://pi-ai";
  const piAiProvidersAllUrl = "pi-stub://pi-ai-providers-all";

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@earendil-works/pi-coding-agent") {
        return { url: codingAgentUrl, shortCircuit: true };
      }
      if (specifier === "@earendil-works/pi-tui") {
        return { url: tuiUrl, shortCircuit: true };
      }
      if (specifier === "@earendil-works/pi-ai" || specifier === "@earendil-works/pi-ai/compat") {
        return { url: piAiUrl, shortCircuit: true };
      }
      if (specifier === "@earendil-works/pi-ai/providers/all") {
        return { url: piAiProvidersAllUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === piAiProvidersAllUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
const CATALOG = {
  anthropic: [
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1000000,
      maxTokens: 128000,
      cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    },
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1000000,
      maxTokens: 128000,
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    },
  ],
  openai: [
    {
      id: "gpt-5.4",
      name: "GPT-5.4",
      api: "openai-responses",
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 272000,
      maxTokens: 128000,
      cost: {
        input: 2.5,
        output: 15,
        cacheRead: 0.25,
        cacheWrite: 0,
        tiers: [{ inputTokensAbove: 272000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
      },
    },
  ],
  google: [
    {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      api: "google-generative-ai",
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 65536,
      cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
    },
  ],
  openrouter: [
    {
      id: "deepseek/deepseek-r1",
      name: "DeepSeek R1",
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      reasoning: true,
      input: ["text"],
      contextWindow: 163840,
      maxTokens: 32768,
      cost: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
    },
  ],
};
export function getBuiltinProviders() {
  return Object.keys(CATALOG);
}
export function getBuiltinModels(provider) {
  return CATALOG[provider] ?? [];
}
`,
        };
      }
      if (url === piAiUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
export function anthropicMessagesApi() {
  return {
    stream() { throw new Error("anthropicMessagesApi.stream stub"); },
    streamSimple() { throw new Error("anthropicMessagesApi.streamSimple stub"); },
  };
}
export function openAICompletionsApi() {
  return {
    stream() { throw new Error("openAICompletionsApi.stream stub"); },
    streamSimple() { throw new Error("openAICompletionsApi.streamSimple stub"); },
  };
}
export function createProvider(input) {
  const models = [...(input.models ?? [])];
  const single = input.api && typeof input.api.stream === "function" ? input.api : undefined;
  const byApi = single || !input.api ? undefined : input.api;
  const apiFor = (model) => single ?? byApi?.[model.api];
  return {
    id: input.id,
    name: input.name ?? input.id,
    baseUrl: input.baseUrl,
    headers: input.headers,
    auth: input.auth,
    getModels: () => models,
    getAllModels: () => models,
    stream: (model, context, options) => apiFor(model).stream(model, context, options),
    streamSimple: (model, context, options) => apiFor(model).streamSimple(model, context, options),
  };
}
`,
        };
      }
      if (url === codingAgentUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
const state = globalThis[Symbol.for("agent-kit.piTestHarnessState")];
export const VERSION = "1.10.0-test";
export const CONFIG_DIR_NAME = ".pi";
export const DEFAULT_COMPACTION_SETTINGS = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };
export function getAgentDir() { return state.agentDir; }
export function parseFrontmatter(content) {
  const header = content.split("---")[1] ?? "";
  return { frontmatter: Object.fromEntries(header.trim().split("\\n").map(line => line.split(": "))) };
}
export function isToolCallEventType(toolName, event) { return Boolean(event) && event.toolName === toolName; }
export function renderDiff(raw) { return raw; }
export function estimateTokens(msg) { return Math.ceil(JSON.stringify(msg ?? "").length / 4); }
export class CustomEditor {
  constructor(tui, theme, keybindings) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.borderColor = (s) => s;
    this.paddingX = 0;
  }
  renderTopBorder(width) {
    const label = this._workingMessage ? "✻ " + this._workingMessage + " " : "";
    return label + "─".repeat(Math.max(0, width - label.length));
  }
  renderBottomBorder(width) {
    return "─".repeat(Math.max(0, width));
  }
  render(width) {
    return [this.renderTopBorder(width, 0), "", this.renderBottomBorder(width, 0)];
  }
}
`,
        };
      }
      if (url === tuiUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
import { stripVTControlCharacters } from "node:util";
const state = globalThis[Symbol.for("agent-kit.piTestHarnessState")];

export function visibleWidth(text) {
  return Array.from(stripVTControlCharacters(String(text ?? ""))).length;
}

export function truncateToWidth(text, width, ellipsis = "…") {
  const str = String(text ?? "");
  const plain = stripVTControlCharacters(str);
  const chars = Array.from(plain);
  if (chars.length <= width) return str;
  if (width <= 0) return "";
  if (width === 1) return ellipsis.slice(0, 1);
  return chars.slice(0, width - ellipsis.length).join("") + ellipsis;
}

export function sliceByColumn(text, start, length) {
  const chars = Array.from(stripVTControlCharacters(String(text ?? "")));
  return chars.slice(Math.max(0, start), Math.max(0, start) + Math.max(0, length)).join("");
}

export function wrapTextWithAnsi(text, width) {
  state.wrapCalls += 1;
  const limit = Math.max(1, width);
  const plain = String(text ?? "");
  if (!plain) return [""];
  const out = [];
  let remaining = plain;
  while (remaining.length > limit) {
    out.push(remaining.slice(0, limit));
    remaining = remaining.slice(limit);
  }
  out.push(remaining);
  return out;
}

export const CURSOR_MARKER = "\x1b_pi:c\x07";

export function matchesKey(data, keyId) {
  return state.matchesKeyImpl(data, keyId);
}

export function isKeyRelease(data) {
  return typeof data === "string" && data.includes(":3") && !data.includes("\x1b[200~");
}

export function isKeyRepeat(data) {
  return typeof data === "string" && data.includes(":2") && !data.includes("\x1b[200~");
}

export function rgbColor(r, g, b) {
  return { r, g, b };
}

export function mixColors(a, b, ratio) {
  if (!a || !b) throw new TypeError("mixColors requires valid colors");
  const t = Math.max(0, Math.min(1, ratio));
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
  };
}

export class Input {
  constructor() {
    this.value = "";
    this.focused = false;
  }
  getValue() { return this.value; }
  setValue(v) { this.value = String(v ?? ""); }
      handleInput(data) {
        if (data === String.fromCharCode(21)) this.value = "";
        else if (data === String.fromCharCode(127)) this.value = this.value.slice(0, -1);
        else this.value += data;
      }
  render(width) { return [truncateToWidth("> " + this.value, width, "…")]; }
}

export class Container {
  constructor() { this.children = []; }
  addChild(child) { this.children.push(child); }
  render(width) { return this.children.flatMap((c) => c.render(width)); }
}

export class Text {
  constructor(text = "") { this.text = text; }
  render() { return this.text.split("\\n"); }
}
`,
        };
      }
      return nextLoad(url, context);
    },
  });
}

export function setStubAgentDir(dir) {
  getHarnessState().agentDir = dir;
}

export function setStubMatchesKey(impl) {
  getHarnessState().matchesKeyImpl = impl ?? (() => false);
}

export function resetWrapCallCount() {
  getHarnessState().wrapCalls = 0;
}

export function getWrapCallCount() {
  return getHarnessState().wrapCalls;
}

export function createMockTheme() {
  const color = { r: 120, g: 160, b: 220 };
  return {
    fg: (_name, text) => text,
    bg: (_name, text) => text,
    bold: (text) => text,
    fgRgb: (_rgb, text) => text,
    style: (text) => text,
    getThinkingBorderColor: () => (text) => text,
    colors: {
      accent: color,
      border: color,
      dim: color,
      thinkingOff: color,
      thinkingMinimal: color,
      thinkingLow: color,
      thinkingMedium: color,
      thinkingHigh: color,
      thinkingXhigh: color,
      thinkingMax: color,
    },
  };
}

export function createMockTui({ rows = 30, showHardwareCursor = true, overlayOpen = false } = {}) {
  let hardwareCursor = showHardwareCursor;
  let overlay = overlayOpen;
  let renderRequests = 0;
  let cursorToggleCalls = 0;
  const writes = [];
  const terminal = {
    rows,
    write(chunk) {
      writes.push(chunk);
    },
  };
  return {
    terminal,
    getShowHardwareCursor() {
      return hardwareCursor;
    },
    setShowHardwareCursor(enabled) {
      cursorToggleCalls += 1;
      hardwareCursor = enabled;
    },
    hasOverlay() {
      return overlay;
    },
    setOverlayOpen(open) {
      overlay = open;
    },
    requestRender() {
      renderRequests += 1;
    },
    get renderRequests() {
      return renderRequests;
    },
    get cursorToggleCalls() {
      return cursorToggleCalls;
    },
    get writes() {
      return writes;
    },
  };
}

export function createMockPi({ activeTools = [], allTools = [], thinkingLevel = "off" } = {}) {
  const eventHandlers = new Map();
  const busListeners = new Map();
  const commands = new Map();
  const shortcuts = new Map();
  const registeredProviders = new Map();
  const toolRenderers = [];
  const markdownTransformers = [];
  const customEntries = [];
  const sentMessages = [];

  const pi = {
    on(event, handler) {
      const list = eventHandlers.get(event) ?? [];
      list.push(handler);
      eventHandlers.set(event, list);
      return () => {
        const current = eventHandlers.get(event);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    events: {
      on(channel, handler) {
        const list = busListeners.get(channel) ?? [];
        list.push(handler);
        busListeners.set(channel, list);
        return () => {
          const current = busListeners.get(channel);
          if (!current) return;
          const idx = current.indexOf(handler);
          if (idx >= 0) current.splice(idx, 1);
        };
      },
      emit(channel, payload) {
        for (const handler of [...(busListeners.get(channel) ?? [])]) {
          handler(payload);
        }
      },
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    registerProvider(nameOrProvider, config) {
      if (typeof nameOrProvider === "string") {
        registeredProviders.set(nameOrProvider, config);
      } else if (nameOrProvider && typeof nameOrProvider === "object" && "id" in nameOrProvider) {
        registeredProviders.set(nameOrProvider.id, nameOrProvider);
      }
    },
    registerShortcut(key, definition) {
      shortcuts.set(key, definition);
    },
    registerToolRenderer(fn) {
      toolRenderers.push(fn);
    },
    registerMarkdownTransformer(fn, options) {
      markdownTransformers.push({ fn, options });
    },
    appendEntry(customType, data) {
      customEntries.push({ customType, data });
    },
    sendMessage(message, options) {
      sentMessages.push({ message, options });
    },
    getActiveTools() {
      return [...activeTools];
    },
    getAllTools() {
      return [...allTools];
    },
    getThinkingLevel() {
      return thinkingLevel;
    },
    getCommands() {
      return [...commands.keys()].map((name) => ({ name }));
    },
    async exec() {
      return { code: 1, stdout: "", stderr: "" };
    },
  };

  return {
    pi,
    commands,
    shortcuts,
    registeredProviders,
    toolRenderers,
    markdownTransformers,
    customEntries,
    sentMessages,
    eventHandlers,
    busListeners,
    async emit(event, payload, ctx) {
      let lastResult;
      for (const handler of [...(eventHandlers.get(event) ?? [])]) {
        const result = await handler(payload, ctx);
        if (result !== undefined) lastResult = result;
      }
      return lastResult;
    },
    busListenerCount(channel) {
      return (busListeners.get(channel) ?? []).length;
    },
  };
}

export function createMockContext({
  mode = "tui",
  cwd = "/tmp/project",
  model = { provider: "anthropic", id: "claude-sonnet-4" },
  modelRegistry,
  thinkingLevel = "medium",
  branch = [],
  isIdle = true,
  hasPendingMessages = false,
  tui = createMockTui(),
  theme = createMockTheme(),
  uiOverrides = {},
} = {}) {
  const notifications = [];
  const widgets = new Map();
  const statuses = new Map();
  let idleState = isIdle;
  let pendingMessagesState = hasPendingMessages;
  let headerComponent;
  let footerComponent;
  let editorComponent;
  let terminalInputHandlers = [];
  let branchListeners = [];
  let hiddenThinkingLabel;
  let workingMessage = "";
  let editorText = "";

  const footerData = {
    getGitBranch: () => "main",
    getExtensionStatuses: () => statuses,
    onBranchChange(cb) {
      branchListeners.push(cb);
      return () => {
        branchListeners = branchListeners.filter((h) => h !== cb);
      };
    },
  };

  const ctx = {
    mode,
    cwd,
    model,
    ...(modelRegistry !== undefined ? { modelRegistry } : {}),
    thinkingLevel,
    hasUI: mode === "tui",
    isIdle: () => idleState,
    hasPendingMessages: () => pendingMessagesState,
    isProjectTrusted: () => true,
    getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
    getSystemPrompt: () => "system prompt",
    sessionManager: {
      getBranch: () => branch,
      getEntries: () => branch,
      getLeafId: () => "leaf-1",
      getHeader: () => ({ timestamp: new Date(Date.now() - 125_000).toISOString() }),
      buildSessionProjection: () => ({
        entries: branch.map((entry, index) =>
          entry.sourceEntry
            ? entry
            : {
                sourceEntry: {
                  id: entry.id ?? `entry-${index + 1}`,
                  type: entry.type ?? "message",
                  timestamp: entry.timestamp ?? new Date(1_700_000_000_000 + index * 1000).toISOString(),
                },
                messages: entry.type === "message" && entry.message ? [entry.message] : [],
              },
        ),
        messages: branch.filter((e) => e.type === "message").map((e) => e.message),
      }),
    },
    ui: {
      theme,
      notify(message, level = "info") {
        notifications.push({ message, level });
      },
      setStatus(key, text) {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
      setHiddenThinkingLabel(label) {
        hiddenThinkingLabel = label;
      },
      setToolsExpanded() {},
      setWorkingIndicator() {},
      setWorkingMessage(message = "") {
        workingMessage = message;
        if (editorComponent) editorComponent._workingMessage = workingMessage;
      },
      setEditorText(text) {
        editorText = text;
      },
      getEditorComponent() {
        return editorComponent;
      },
      setEditorComponent(factory) {
        editorComponent = factory ? factory(tui, theme, { matches: () => false }) : undefined;
        if (editorComponent) editorComponent._workingMessage = workingMessage;
      },
      setHeader(factory) {
        headerComponent = factory ? factory(tui, theme) : undefined;
      },
      setFooter(factory) {
        footerComponent = factory ? factory(tui, theme, footerData) : undefined;
      },
      setWidget(key, factory) {
        if (!factory) {
          widgets.delete(key);
        } else {
          widgets.set(key, Array.isArray(factory) ? { render: () => factory } : factory(tui, theme));
        }
      },
      onTerminalInput(handler) {
        terminalInputHandlers.push(handler);
        return () => {
          terminalInputHandlers = terminalInputHandlers.filter((h) => h !== handler);
        };
      },
      async input() {
        return undefined;
      },
      async confirm() {
        return false;
      },
      async editor() {
        return undefined;
      },
      async custom(factory) {
        let closed = false;
        const component = factory(tui, theme, { matches: () => false }, () => {
          closed = true;
        });
        return { component, closed };
      },
      ...uiOverrides,
    },
  };

  return {
    ctx,
    tui,
    theme,
    notifications,
    widgets,
    statuses,
    setIdle(value) {
      idleState = Boolean(value);
    },
    setHasPendingMessages(value) {
      pendingMessagesState = Boolean(value);
    },
    get headerComponent() {
      return headerComponent;
    },
    get footerComponent() {
      return footerComponent;
    },
    get editorComponent() {
      return editorComponent;
    },
    get editorText() {
      return editorText;
    },
    get hiddenThinkingLabel() {
      return hiddenThinkingLabel;
    },
    get terminalInputHandlerCount() {
      return terminalInputHandlers.length;
    },
    get branchListenerCount() {
      return branchListeners.length;
    },
    sendTerminalInput(data) {
      for (const handler of [...terminalInputHandlers]) {
        const res = handler(data);
        if (res?.consume) return res;
      }
      return undefined;
    },
    stripAnsi(lines) {
      return lines.map((l) => stripVTControlCharacters(l));
    },
  };
}
