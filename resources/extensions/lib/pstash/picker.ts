import type { Theme } from "@earendil-works/pi-coding-agent";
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
import { appendShortcutFooter, createOverlayBox, maxOverlayRows, type OverlayBox } from "../overlay-ui.ts";
import {
  filterPrompts,
  layoutShortcutRows,
  pickerShortcuts,
  previewLines,
  sanitizeDisplayText,
  singleLinePreview,
  type PickerMode,
  type StashedPrompt,
} from "../pstash.ts";

export type PickerResult =
  | { type: "select"; prompt: StashedPrompt; query: string }
  | { type: "new"; query: string }
  | { type: "edit"; prompt: StashedPrompt; query: string }
  | { type: "rename"; prompt: StashedPrompt; query: string }
  | { type: "delete"; prompt: StashedPrompt; query: string }
  | { type: "cancel" };

export interface PickerOptions {
  mode: PickerMode;
  prompts: StashedPrompt[];
  initialSelectedId?: string;
  initialQuery?: string;
}

export class PstashPicker implements Focusable {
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
      const idx = this.filtered.findIndex((prompt) => prompt.id === options.initialSelectedId);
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
    return maxOverlayRows(this.tui, 0.82);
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
      const preserved = this.filtered.findIndex((prompt) => prompt.id === keepSelectedId);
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

  handleInput(terminalInput: string): void {
    if (this.keybindings.matches(terminalInput, "tui.select.cancel") || matchesKey(terminalInput, "ctrl+c")) {
      this.done({ type: "cancel" });
      return;
    }

    const current = this.selectedPrompt();
    const query = this.searchInput.getValue();

    if (this.keybindings.matches(terminalInput, "tui.select.confirm") || matchesKey(terminalInput, "enter")) {
      if (current) {
        this.done({ type: "select", prompt: current, query });
      }
      return;
    }

    if (this.mode === "browse") {
      if (matchesKey(terminalInput, "ctrl+n")) {
        this.done({ type: "new", query });
        return;
      }
      if (matchesKey(terminalInput, "ctrl+e")) {
        if (current) this.done({ type: "edit", prompt: current, query });
        return;
      }
      if (matchesKey(terminalInput, "ctrl+r")) {
        if (current) this.done({ type: "rename", prompt: current, query });
        return;
      }
      if (matchesKey(terminalInput, "ctrl+d")) {
        if (current) this.done({ type: "delete", prompt: current, query });
        return;
      }
    }

    if (this.keybindings.matches(terminalInput, "tui.select.up") || matchesKey(terminalInput, "up")) {
      this.moveSelection(-1);
      this.refresh();
      return;
    }
    if (this.keybindings.matches(terminalInput, "tui.select.down") || matchesKey(terminalInput, "down")) {
      this.moveSelection(1);
      this.refresh();
      return;
    }
    if (this.keybindings.matches(terminalInput, "tui.select.pageUp") || matchesKey(terminalInput, "pageUp")) {
      this.moveSelection(-this.listCapacity());
      this.refresh();
      return;
    }
    if (this.keybindings.matches(terminalInput, "tui.select.pageDown") || matchesKey(terminalInput, "pageDown")) {
      this.moveSelection(this.listCapacity());
      this.refresh();
      return;
    }

    const prevId = current?.id;
    const prevValue = this.searchInput.getValue();
    this.searchInput.handleInput(terminalInput);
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

    const box = createOverlayBox(this.theme, width);
    const query = this.searchInput.getValue().trim();
    const selected = this.selectedPrompt();

    // Compute shortcut helper rows first so their height is always reserved and never clipped.
    const hints = pickerShortcuts({
      mode: this.mode,
      hasSelection: Boolean(selected),
      hasFilter: query.length > 0,
    });
    const shortcutRows = layoutShortcutRows(hints, box.contentWidth, visibleWidth);
    const footerLines = shortcutRows.length + 2; // divider + shortcut rows + bottom border
    const headerLines = 5; // top border + title + divider + search + divider
    const bodyBudget = Math.max(2, this.maxOverlayRows() - headerLines - footerLines);

    const lines: string[] = [
      box.topBorder(),
      this.renderHeader(box, query),
      box.divider(),
      box.frame(this.searchInput.render(box.contentWidth)[0] ?? ""),
      box.divider(),
    ];

    // Split bodyBudget between list and preview so the shortcut helper footer always fits.
    let listSlotBudget = bodyBudget;
    let previewSectionBudget = 0;
    if (selected && bodyBudget >= 5) {
      previewSectionBudget = Math.min(7, Math.max(3, Math.floor(bodyBudget * 0.4)));
      listSlotBudget = Math.max(1, bodyBudget - previewSectionBudget);
    }

    this.renderPromptList(lines, box, query, listSlotBudget);
    if (selected && previewSectionBudget >= 3) {
      this.renderPreviewPane(lines, selected, box, headerLines, bodyBudget);
    }
    appendShortcutFooter(lines, this.theme, box, shortcutRows);
    lines.push(box.bottomBorder());

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  private renderHeader(box: OverlayBox, query: string): string {
    const theme = this.theme;
    const total = this.allPrompts.length;
    const countText = query
      ? `${this.filtered.length}/${total}`
      : `${total} ${total === 1 ? "prompt" : "prompts"}`;
    const title = theme.fg("accent", theme.bold(this.headingText()));
    const badge = theme.fg("dim", countText);
    const titleSpace = Math.max(1, box.contentWidth - visibleWidth(badge) - 1);
    const clippedTitle = truncateToWidth(title, titleSpace, "…");
    const headerGap = Math.max(1, box.contentWidth - visibleWidth(clippedTitle) - visibleWidth(badge));
    return box.frame(`${clippedTitle}${" ".repeat(headerGap)}${badge}`);
  }

  private renderPromptList(lines: string[], box: OverlayBox, query: string, listSlotBudget: number): void {
    const theme = this.theme;
    const total = this.allPrompts.length;
    if (this.filtered.length === 0) {
      const emptyMessage =
        total === 0
          ? "No saved prompts yet. Press Ctrl+N to save your first prompt."
          : `No prompts match "${sanitizeDisplayText(query)}".`;
      lines.push(box.frame(theme.fg("muted", emptyMessage)));
      return;
    }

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
    const maxNameBudget = Math.max(4, Math.min(box.contentWidth - 4, Math.floor(box.contentWidth * 0.36)));
    const nameColWidth = Math.max(
      Math.min(10, maxNameBudget),
      Math.min(
        maxNameBudget,
        Math.max(...slice.map((prompt) => visibleWidth(sanitizeDisplayText(prompt.name)))) + 2,
      ),
    );

    for (let index = 0; index < slice.length; index++) {
      const prompt = slice[index]!;
      const isSelected = this.scrollOffset + index === this.selectedIndex;
      const prefix = isSelected ? theme.fg("accent", "▶ ") : "  ";
      const cleanName = sanitizeDisplayText(prompt.name);
      const clippedName = truncateToWidth(cleanName, nameColWidth, "…");
      const namePad = Math.max(1, nameColWidth - visibleWidth(clippedName) + 2);
      const styledName = isSelected ? theme.fg("accent", theme.bold(clippedName)) : theme.fg("text", clippedName);

      const remainingWidth = box.contentWidth - 2 - visibleWidth(clippedName) - namePad;
      let snippet = "";
      if (remainingWidth >= 6) {
        const preview = singleLinePreview(prompt.text, remainingWidth + 10);
        snippet = theme.fg("muted", truncateToWidth(preview, remainingWidth, "…"));
      }

      lines.push(box.frame(`${prefix}${styledName}${" ".repeat(namePad)}${snippet}`));
    }

    if (this.filtered.length > maxVisible) {
      const start = this.scrollOffset + 1;
      const end = Math.min(this.filtered.length, this.scrollOffset + maxVisible);
      lines.push(box.frame(theme.fg("dim", `Showing ${start}–${end} of ${this.filtered.length}`)));
    }
  }

  private renderPreviewPane(
    lines: string[],
    selected: StashedPrompt,
    box: OverlayBox,
    headerLines: number,
    bodyBudget: number,
  ): void {
    const theme = this.theme;
    const usedByList = lines.length - headerLines;
    const availablePreviewSection = Math.max(3, bodyBudget - usedByList);
    const previewContentBudget = Math.max(1, Math.min(5, availablePreviewSection - 2));

    lines.push(box.divider());
    lines.push(box.frame(theme.fg("muted", `Preview · ${sanitizeDisplayText(selected.name)}`)));

    const rawWrapped: string[] = [];
    for (const rawLine of sanitizeDisplayText(selected.text).split("\n")) {
      const wrapped = wrapTextWithAnsi(rawLine || " ", box.contentWidth);
      rawWrapped.push(...(wrapped.length > 0 ? wrapped : [" "]));
    }

    const willTruncate = rawWrapped.length > previewContentBudget;
    const shownCount = willTruncate && previewContentBudget > 1 ? previewContentBudget - 1 : previewContentBudget;
    const { lines: visiblePreview, remaining } = previewLines(rawWrapped.join("\n"), shownCount);
    for (const line of visiblePreview) {
      lines.push(box.frame(theme.fg("text", line)));
    }
    if (remaining > 0 && shownCount < previewContentBudget) {
      lines.push(box.frame(theme.fg("dim", `… (+${remaining} more ${remaining === 1 ? "line" : "lines"})`)));
    }
  }
}
