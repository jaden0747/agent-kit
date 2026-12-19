import { statSync } from "node:fs";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Focusable,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  defaultStorePath,
  deletePrompt,
  extractLastUserPrompt,
  filterPrompts,
  findPromptByName,
  getPstashCompletions,
  layoutShortcutRows,
  loadPrompts,
  markPromptUsed,
  normalizeName,
  parsePstashArgs,
  pickerShortcuts,
  previewLines,
  renamePrompt,
  sanitizeDisplayText,
  savePrompts,
  singleLinePreview,
  updatePromptText,
  upsertPrompt,
  validateName,
  type PickerMode,
  type StashedPrompt,
} from "./lib/pstash.ts";

type PickerResult =
  | { type: "select"; prompt: StashedPrompt; query: string }
  | { type: "new"; query: string }
  | { type: "edit"; prompt: StashedPrompt; query: string }
  | { type: "rename"; prompt: StashedPrompt; query: string }
  | { type: "delete"; prompt: StashedPrompt; query: string }
  | { type: "cancel" };

interface PickerOptions {
  mode: PickerMode;
  prompts: StashedPrompt[];
  initialSelectedId?: string;
  initialQuery?: string;
}

class PstashPicker implements Focusable {
  capturesViewportInput = true;

  private _focused = false;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly done: (result: PickerResult) => void;
  private readonly mode: PickerMode;
  private readonly allPrompts: StashedPrompt[];
  private readonly searchInput: Input;

  private filtered: StashedPrompt[];
  private selectedIndex = 0;
  private scrollOffset = 0;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    done: (result: PickerResult) => void,
    options: PickerOptions,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
    this.mode = options.mode;
    this.allPrompts = options.prompts;

    this.searchInput = new Input({
      prompt: "/ ",
      placeholder: "Type to filter prompts...",
      placeholderStyle: (text) => this.theme.fg("dim", text),
    });

    if (options.initialQuery) {
      this.searchInput.setValue(options.initialQuery);
    }

    this.filtered = filterPrompts(this.allPrompts, this.searchInput.getValue());

    if (options.initialSelectedId) {
      const idx = this.filtered.findIndex((item) => item.id === options.initialSelectedId);
      if (idx >= 0) this.selectedIndex = idx;
    }
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.searchInput.invalidate();
  }

  private refresh(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.tui.requestRender();
  }

  private selectedPrompt(): StashedPrompt | undefined {
    return this.filtered[this.selectedIndex];
  }

  private maxOverlayRows(): number {
    const rows = this.tui.terminal.rows || 24;
    const usable = Math.max(10, rows - 2);
    return Math.min(usable, Math.max(10, Math.floor(rows * 0.82)));
  }

  private listCapacity(shortcutRowCount = 2, hasPreview = true): number {
    const budget = this.maxOverlayRows() - 5 - (shortcutRowCount + 2);
    const previewReserve = hasPreview ? Math.min(6, Math.max(3, Math.floor(budget * 0.38))) : 0;
    return Math.max(1, Math.min(10, budget - previewReserve));
  }

  private applyFilter(keepSelectedId?: string): void {
    const query = this.searchInput.getValue();
    this.filtered = filterPrompts(this.allPrompts, query);
    if (this.filtered.length === 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      return;
    }
    if (keepSelectedId) {
      const preserved = this.filtered.findIndex((item) => item.id === keepSelectedId);
      if (preserved >= 0) {
        this.selectedIndex = preserved;
        return;
      }
    }
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.filtered.length - 1));
  }

  private moveSelection(delta: number): void {
    if (this.filtered.length === 0) return;
    this.selectedIndex = Math.max(0, Math.min(this.filtered.length - 1, this.selectedIndex + delta));
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
      this.done({ type: "cancel" });
      return;
    }

    const current = this.selectedPrompt();
    const query = this.searchInput.getValue();

    if (this.keybindings.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) {
      if (current) {
        this.done({ type: "select", prompt: current, query });
      }
      return;
    }

    if (this.mode === "browse") {
      if (matchesKey(data, "ctrl+n")) {
        this.done({ type: "new", query });
        return;
      }
      if (matchesKey(data, "ctrl+e")) {
        if (current) this.done({ type: "edit", prompt: current, query });
        return;
      }
      if (matchesKey(data, "ctrl+r")) {
        if (current) this.done({ type: "rename", prompt: current, query });
        return;
      }
      if (matchesKey(data, "ctrl+d")) {
        if (current) this.done({ type: "delete", prompt: current, query });
        return;
      }
    }

    if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "up")) {
      this.moveSelection(-1);
      this.refresh();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "down")) {
      this.moveSelection(1);
      this.refresh();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageUp") || matchesKey(data, "pageUp")) {
      this.moveSelection(-this.listCapacity());
      this.refresh();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageDown") || matchesKey(data, "pageDown")) {
      this.moveSelection(this.listCapacity());
      this.refresh();
      return;
    }

    const prevId = current?.id;
    const prevValue = this.searchInput.getValue();
    this.searchInput.handleInput(data);
    if (this.searchInput.getValue() !== prevValue) {
      this.selectedIndex = 0;
      this.applyFilter(prevId);
    }
    this.refresh();
  }

  private headingText(): string {
    switch (this.mode) {
      case "edit":
        return "Prompt Stash · Select prompt to edit";
      case "rename":
        return "Prompt Stash · Select prompt to rename";
      case "delete":
        return "Prompt Stash · Select prompt to delete";
      default:
        return "Prompt Stash";
    }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const th = this.theme;
    const boxWidth = Math.max(4, width);
    const innerWidth = boxWidth - 2;
    const contentWidth = Math.max(1, innerWidth - 2);
    const border = (str: string) => th.fg("border", str);

    const frame = (content: string): string => {
      const body = visibleWidth(content) > contentWidth ? truncateToWidth(content, contentWidth, "…") : content;
      const pad = Math.max(0, contentWidth - visibleWidth(body));
      return `${border("│")} ${body}${" ".repeat(pad)} ${border("│")}`;
    };

    const divider = (): string => `${border("├")}${border("─".repeat(innerWidth))}${border("┤")}`;

    const query = this.searchInput.getValue().trim();
    const total = this.allPrompts.length;
    const selected = this.selectedPrompt();

    // Compute shortcut helper rows first so their height is always reserved and never clipped.
    const hints = pickerShortcuts({
      mode: this.mode,
      hasSelection: Boolean(selected),
      hasFilter: query.length > 0,
    });
    const shortcutRows = layoutShortcutRows(hints, contentWidth, visibleWidth);
    const footerLines = shortcutRows.length + 2; // divider + shortcut rows + bottom border
    const headerLines = 5; // top border + title + divider + search + divider
    const bodyBudget = Math.max(2, this.maxOverlayRows() - headerLines - footerLines);

    const lines: string[] = [];
    lines.push(border(`╭${"─".repeat(innerWidth)}╮`));

    // Header
    const countText = query
      ? `${this.filtered.length}/${total}`
      : `${total} ${total === 1 ? "prompt" : "prompts"}`;
    const title = th.fg("accent", th.bold(this.headingText()));
    const badge = th.fg("dim", countText);
    const titleSpace = Math.max(1, contentWidth - visibleWidth(badge) - 1);
    const clippedTitle = truncateToWidth(title, titleSpace, "…");
    const headerGap = Math.max(1, contentWidth - visibleWidth(clippedTitle) - visibleWidth(badge));
    lines.push(frame(`${clippedTitle}${" ".repeat(headerGap)}${badge}`));

    // Search input
    lines.push(divider());
    const inputLine = this.searchInput.render(contentWidth)[0] ?? "";
    lines.push(frame(inputLine));
    lines.push(divider());

    // Split bodyBudget between list and preview so the shortcut helper footer always fits.
    let listSlotBudget = bodyBudget;
    let previewSectionBudget = 0;
    if (selected && bodyBudget >= 5) {
      previewSectionBudget = Math.min(7, Math.max(3, Math.floor(bodyBudget * 0.4)));
      listSlotBudget = Math.max(1, bodyBudget - previewSectionBudget);
    }

    // Prompt list
    if (this.filtered.length === 0) {
      const emptyMessage =
        total === 0
          ? "No saved prompts yet. Press Ctrl+N to save your first prompt."
          : `No prompts match "${sanitizeDisplayText(query)}".`;
      lines.push(frame(th.fg("muted", emptyMessage)));
    } else {
      const needsScrollInfo = this.filtered.length > Math.min(10, listSlotBudget);
      const maxVisible = Math.max(1, Math.min(10, listSlotBudget - (needsScrollInfo ? 1 : 0)));

      if (this.selectedIndex < this.scrollOffset) {
        this.scrollOffset = this.selectedIndex;
      } else if (this.selectedIndex >= this.scrollOffset + maxVisible) {
        this.scrollOffset = this.selectedIndex - maxVisible + 1;
      }
      const maxOffset = Math.max(0, this.filtered.length - maxVisible);
      this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxOffset));

      const slice = this.filtered.slice(this.scrollOffset, this.scrollOffset + maxVisible);
      const maxNameBudget = Math.max(4, Math.min(contentWidth - 4, Math.floor(contentWidth * 0.36)));
      const nameColWidth = Math.max(
        Math.min(10, maxNameBudget),
        Math.min(
          maxNameBudget,
          Math.max(...slice.map((item) => visibleWidth(sanitizeDisplayText(item.name)))) + 2,
        ),
      );

      for (let i = 0; i < slice.length; i++) {
        const prompt = slice[i]!;
        const absoluteIdx = this.scrollOffset + i;
        const isSelected = absoluteIdx === this.selectedIndex;
        const prefix = isSelected ? th.fg("accent", "▶ ") : "  ";
        const cleanName = sanitizeDisplayText(prompt.name);
        const clippedName = truncateToWidth(cleanName, nameColWidth, "…");
        const namePad = Math.max(1, nameColWidth - visibleWidth(clippedName) + 2);
        const styledName = isSelected ? th.fg("accent", th.bold(clippedName)) : th.fg("text", clippedName);

        const remainingWidth = contentWidth - 2 - visibleWidth(clippedName) - namePad;
        let snippet = "";
        if (remainingWidth >= 6) {
          const preview = singleLinePreview(prompt.text, remainingWidth + 10);
          snippet = th.fg("muted", truncateToWidth(preview, remainingWidth, "…"));
        }

        lines.push(frame(`${prefix}${styledName}${" ".repeat(namePad)}${snippet}`));
      }

      if (this.filtered.length > maxVisible) {
        const start = this.scrollOffset + 1;
        const end = Math.min(this.filtered.length, this.scrollOffset + maxVisible);
        lines.push(frame(th.fg("dim", `Showing ${start}–${end} of ${this.filtered.length}`)));
      }
    }

    // Live preview pane for the highlighted prompt
    if (selected && previewSectionBudget >= 3) {
      const usedByList = lines.length - headerLines;
      const availablePreviewSection = Math.max(3, bodyBudget - usedByList);
      const previewContentBudget = Math.max(1, Math.min(5, availablePreviewSection - 2));

      lines.push(divider());
      lines.push(frame(th.fg("muted", `Preview · ${sanitizeDisplayText(selected.name)}`)));

      const rawWrapped: string[] = [];
      for (const rawLine of sanitizeDisplayText(selected.text).split("\n")) {
        const wrapped = wrapTextWithAnsi(rawLine || " ", contentWidth);
        rawWrapped.push(...(wrapped.length > 0 ? wrapped : [" "]));
      }

      const willTruncate = rawWrapped.length > previewContentBudget;
      const shownCount = willTruncate && previewContentBudget > 1 ? previewContentBudget - 1 : previewContentBudget;
      const { lines: visiblePreview, remaining } = previewLines(rawWrapped.join("\n"), shownCount);
      for (const line of visiblePreview) {
        lines.push(frame(th.fg("text", line)));
      }
      if (remaining > 0 && shownCount < previewContentBudget) {
        lines.push(frame(th.fg("dim", `… (+${remaining} more ${remaining === 1 ? "line" : "lines"})`)));
      }
    }

    // Shortcut helper footer (wrapped so every shortcut stays visible)
    lines.push(divider());
    const separator = th.fg("dim", " · ");
    for (const row of shortcutRows) {
      const rendered = row
        .map((hint) => `${th.fg("accent", hint.key)} ${th.fg("dim", hint.label)}`)
        .join(separator);
      lines.push(frame(rendered));
    }

    lines.push(border(`╰${"─".repeat(innerWidth)}╯`));

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }
}

function storePath(): string {
  return defaultStorePath(getAgentDir());
}

let completionCache: { path: string; mtimeMs: number; size: number; prompts: StashedPrompt[] } | undefined;

function invalidateCompletionCache(): void {
  completionCache = undefined;
}

function loadCachedPromptsForCompletion(): StashedPrompt[] {
  const path = storePath();
  let mtimeMs = -1;
  let size = -1;
  try {
    const info = statSync(path);
    mtimeMs = info.mtimeMs;
    size = info.size;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      completionCache = { path, mtimeMs: -1, size: -1, prompts: [] };
      return [];
    }
    throw err;
  }
  if (
    completionCache &&
    completionCache.path === path &&
    completionCache.mtimeMs === mtimeMs &&
    completionCache.size === size
  ) {
    return completionCache.prompts;
  }
  const prompts = loadPrompts(path);
  completionCache = { path, mtimeMs, size, prompts };
  return prompts;
}

function safeLoadPrompts(ctx?: ExtensionCommandContext): StashedPrompt[] | undefined {
  try {
    return loadPrompts(storePath());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx?.ui.notify(`pstash: ${message}`, "error");
    return undefined;
  }
}

function safeSavePrompts(prompts: readonly StashedPrompt[], ctx: ExtensionCommandContext): boolean {
  try {
    savePrompts(storePath(), prompts);
    invalidateCompletionCache();
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.ui.notify(`pstash: failed to save prompts (${message})`, "error");
    return false;
  }
}

function insertPrompt(prompts: StashedPrompt[], prompt: StashedPrompt, ctx: ExtensionCommandContext): void {
  try {
    const latest = safeLoadPrompts() ?? prompts;
    savePrompts(storePath(), markPromptUsed(latest, prompt.id));
    invalidateCompletionCache();
  } catch {
    // Still paste the prompt into the editor even if updating lastUsedAt fails.
  }
  ctx.ui.setEditorText(prompt.text);
  ctx.ui.notify(`Inserted "${prompt.name}"`, "info");
}

async function promptForValidName(
  ctx: ExtensionCommandContext,
  title: string,
  placeholder: string,
): Promise<string | undefined> {
  while (true) {
    const input = await ctx.ui.input(title, placeholder);
    if (input === undefined) return undefined;
    const error = validateName(input);
    if (!error) return normalizeName(input);
    ctx.ui.notify(error, "warning");
  }
}

async function saveFlow(
  prompts: StashedPrompt[],
  ctx: ExtensionCommandContext,
  options: { initialName?: string; prefillText?: string } = {},
): Promise<{ prompts: StashedPrompt[]; saved?: StashedPrompt }> {
  let name = options.initialName;
  if (name !== undefined) {
    const error = validateName(name);
    if (error) {
      ctx.ui.notify(error, "error");
      return { prompts };
    }
    name = normalizeName(name);
  } else {
    name = await promptForValidName(ctx, "Prompt name:", "e.g. review-pr");
    if (!name) return { prompts };
  }

  const latestBeforeConfirm = safeLoadPrompts(ctx);
  if (!latestBeforeConfirm) return { prompts };

  const existing = findPromptByName(latestBeforeConfirm, name);
  if (existing) {
    const overwrite = await ctx.ui.confirm(
      "Overwrite saved prompt?",
      `"${existing.name}" already exists. Overwrite it?`,
    );
    if (!overwrite) return { prompts: latestBeforeConfirm };
  }

  const prefill = options.prefillText ?? existing?.text ?? "";
  const text = await ctx.ui.editor(`Prompt text for "${name}":`, prefill);
  if (text === undefined) return { prompts: latestBeforeConfirm };
  if (!text.trim()) {
    ctx.ui.notify("Prompt text cannot be empty.", "warning");
    return { prompts: latestBeforeConfirm };
  }

  const latest = safeLoadPrompts(ctx);
  if (!latest) return { prompts: latestBeforeConfirm };

  const { prompts: next, entry, replaced } = upsertPrompt(latest, name, text);
  if (!safeSavePrompts(next, ctx)) return { prompts: latest };
  ctx.ui.notify(`${replaced ? "Updated" : "Saved"} prompt "${entry.name}"`, "info");
  return { prompts: next, saved: entry };
}

async function editFlow(
  prompts: StashedPrompt[],
  target: StashedPrompt,
  ctx: ExtensionCommandContext,
): Promise<{ prompts: StashedPrompt[]; updated?: StashedPrompt }> {
  const edited = await ctx.ui.editor(`Edit prompt "${target.name}":`, target.text);
  if (edited === undefined) return { prompts };
  if (!edited.trim()) {
    ctx.ui.notify("Prompt text cannot be empty.", "warning");
    return { prompts };
  }
  if (edited === target.text) {
    ctx.ui.notify("No changes made.", "info");
    return { prompts, updated: target };
  }

  const latest = safeLoadPrompts(ctx);
  if (!latest) return { prompts };

  let result: { prompts: StashedPrompt[]; entry: StashedPrompt };
  try {
    result = updatePromptText(latest, target.id, edited);
  } catch (err) {
    ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
    return { prompts: latest };
  }

  if (!safeSavePrompts(result.prompts, ctx)) return { prompts: latest };
  ctx.ui.notify(`Updated prompt "${result.entry.name}"`, "info");
  return { prompts: result.prompts, updated: result.entry };
}

async function renameFlow(
  prompts: StashedPrompt[],
  target: StashedPrompt,
  ctx: ExtensionCommandContext,
): Promise<{ prompts: StashedPrompt[]; renamed?: StashedPrompt }> {
  const newName = await promptForValidName(ctx, `Rename "${target.name}" to:`, target.name);
  if (!newName) return { prompts };
  if (newName === target.name) {
    ctx.ui.notify("Name unchanged.", "info");
    return { prompts, renamed: target };
  }

  const latest = safeLoadPrompts(ctx);
  if (!latest) return { prompts };

  let result: { prompts: StashedPrompt[]; entry: StashedPrompt };
  try {
    result = renamePrompt(latest, target.id, newName);
  } catch (err) {
    ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
    return { prompts: latest };
  }

  if (!safeSavePrompts(result.prompts, ctx)) return { prompts: latest };
  ctx.ui.notify(`Renamed "${target.name}" → "${result.entry.name}"`, "info");
  return { prompts: result.prompts, renamed: result.entry };
}

async function deleteFlow(
  prompts: StashedPrompt[],
  target: StashedPrompt,
  ctx: ExtensionCommandContext,
): Promise<{ prompts: StashedPrompt[]; deleted: boolean }> {
  const confirmed = await ctx.ui.confirm(
    "Delete saved prompt?",
    `Delete "${target.name}"? This cannot be undone.`,
  );
  if (!confirmed) return { prompts, deleted: false };

  const latest = safeLoadPrompts(ctx);
  if (!latest) return { prompts, deleted: false };

  const next = deletePrompt(latest, target.id);
  if (!safeSavePrompts(next, ctx)) return { prompts: latest, deleted: false };
  ctx.ui.notify(`Deleted prompt "${target.name}"`, "info");
  return { prompts: next, deleted: true };
}

async function openPicker(
  ctx: ExtensionCommandContext,
  options: PickerOptions,
): Promise<PickerResult> {
  const blockedMessage =
    options.mode === "edit"
      ? "Select a prompt to edit"
      : options.mode === "rename"
        ? "Select a prompt to rename"
        : options.mode === "delete"
          ? "Select a prompt to delete"
          : "Select a saved prompt";

  const result = await ctx.ui.custom<PickerResult>(
    (tui, theme, keybindings, done) => new PstashPicker(tui, theme, keybindings, done, options),
    {
      overlay: true,
      overlayOptions: { width: "78%", minWidth: 44, maxHeight: "82%", margin: 1 },
      blocked: { kind: "question", message: blockedMessage },
    },
  );
  return result ?? { type: "cancel" };
}

async function runBrowseLoop(initialPrompts: StashedPrompt[], ctx: ExtensionCommandContext): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("pstash picker requires interactive TUI mode.", "error");
    return;
  }

  let prompts = initialPrompts;
  let selectedId: string | undefined;
  let query = "";

  while (true) {
    const result = await openPicker(ctx, {
      mode: "browse",
      prompts,
      initialSelectedId: selectedId,
      initialQuery: query,
    });

    if (result.type === "cancel") return;

    if (result.type === "select") {
      insertPrompt(prompts, result.prompt, ctx);
      return;
    }

    query = result.query;

    if (result.type === "new") {
      const { prompts: next, saved } = await saveFlow(prompts, ctx);
      prompts = next;
      if (saved) {
        selectedId = saved.id;
        query = "";
      }
      continue;
    }

    if (result.type === "edit") {
      const { prompts: next, updated } = await editFlow(prompts, result.prompt, ctx);
      prompts = next;
      selectedId = updated?.id ?? result.prompt.id;
      continue;
    }

    if (result.type === "rename") {
      const { prompts: next, renamed } = await renameFlow(prompts, result.prompt, ctx);
      prompts = next;
      selectedId = renamed?.id ?? result.prompt.id;
      continue;
    }

    if (result.type === "delete") {
      const { prompts: next, deleted } = await deleteFlow(prompts, result.prompt, ctx);
      prompts = next;
      selectedId = deleted ? undefined : result.prompt.id;
    }
  }
}

async function resolveTargetPrompt(
  prompts: StashedPrompt[],
  name: string | undefined,
  mode: Exclude<PickerMode, "browse">,
  ctx: ExtensionCommandContext,
): Promise<StashedPrompt | undefined> {
  if (prompts.length === 0) {
    ctx.ui.notify("No saved prompts yet. Use /pstash save to add one.", "info");
    return undefined;
  }

  if (name) {
    const found = findPromptByName(prompts, name);
    if (!found) {
      ctx.ui.notify(`No saved prompt named "${name}".`, "warning");
      return undefined;
    }
    return found;
  }

  if (ctx.mode !== "tui") {
    ctx.ui.notify(`Specify a prompt name: /pstash ${mode} <name>`, "error");
    return undefined;
  }

  const picked = await openPicker(ctx, { mode, prompts });
  return picked.type === "select" ? picked.prompt : undefined;
}

export default function pstash(pi: ExtensionAPI) {
  pi.registerCommand("pstash", {
    description: "Browse, save, edit, and insert frequently used prompts",
    getArgumentCompletions: (prefix: string) => {
      try {
        return getPstashCompletions(prefix, loadCachedPromptsForCompletion());
      } catch {
        return null;
      }
    },
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("pstash requires an interactive UI.", "error");
        return;
      }

      const prompts = safeLoadPrompts(ctx);
      if (!prompts) return;

      const command = parsePstashArgs(args);

      switch (command.kind) {
        case "picker":
          await runBrowseLoop(prompts, ctx);
          return;

        case "insert": {
          const match = findPromptByName(prompts, command.name);
          if (!match) {
            ctx.ui.notify(`No saved prompt named "${command.name}". Run /pstash to browse.`, "warning");
            return;
          }
          insertPrompt(prompts, match, ctx);
          return;
        }

        case "save":
          await saveFlow(prompts, ctx, { initialName: command.name });
          return;

        case "save-last": {
          const lastPrompt = extractLastUserPrompt(ctx.sessionManager.getBranch());
          if (!lastPrompt) {
            ctx.ui.notify("No previous user prompt found in this session branch.", "warning");
            return;
          }
          await saveFlow(prompts, ctx, { initialName: command.name, prefillText: lastPrompt });
          return;
        }

        case "edit": {
          const target = await resolveTargetPrompt(prompts, command.name, "edit", ctx);
          if (target) await editFlow(prompts, target, ctx);
          return;
        }

        case "rename": {
          const target = await resolveTargetPrompt(prompts, command.name, "rename", ctx);
          if (target) await renameFlow(prompts, target, ctx);
          return;
        }

        case "delete": {
          const target = await resolveTargetPrompt(prompts, command.name, "delete", ctx);
          if (target) await deleteFlow(prompts, target, ctx);
          return;
        }
      }
    },
  });
}
