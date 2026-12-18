import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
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
  analyzeContextBloat,
  bloatShortcuts,
  filterBloatCategories,
  filterBloatItems,
  formatCategorySummarySegments,
  formatPercent,
  formatTokens,
  layoutShortcutRows,
  nextViewMode,
  previewLines,
  renderBar,
  sanitizeDisplayText,
  singleLine,
  type BloatCategory,
  type BloatItem,
  type BloatReport,
  type BloatViewMode,
  type ProjectedEntrySnapshot,
  type SystemPromptOptionsSnapshot,
} from "./lib/context-bloat.ts";

interface OverlayOptions {
  report: BloatReport;
  initialMode: BloatViewMode;
  initialQuery?: string;
}

class ContextBloatOverlay implements Focusable {
  capturesViewportInput = true;

  private _focused = false;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly done: () => void;
  private readonly report: BloatReport;
  private readonly searchInput: Input;

  private mode: BloatViewMode;
  private categoryFilter: string | undefined;
  private filteredItems: BloatItem[] = [];
  private filteredCategories: BloatCategory[] = [];
  private selectedIndex = 0;
  private scrollOffset = 0;

  private expandedItem: BloatItem | undefined;
  private detailScrollOffset = 0;
  private lastDetailLineCount = 0;
  private lastDetailPageSize = 10;

  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    done: () => void,
    options: OverlayOptions,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
    this.report = options.report;
    this.mode = options.initialMode;

    this.searchInput = new Input({
      prompt: "/ ",
      placeholder: "Filter by tool, path, role, or text...",
      placeholderStyle: (text) => this.theme.fg("dim", text),
    });

    if (options.initialQuery) {
      this.searchInput.setValue(options.initialQuery);
    }

    this.recomputeLists();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value && !this.expandedItem;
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

  private maxOverlayRows(): number {
    const rows = this.tui.terminal.rows || 24;
    const usable = Math.max(10, rows - 2);
    return Math.min(usable, Math.max(10, Math.floor(rows * 0.86)));
  }

  private activeListLength(): number {
    return this.mode === "categories" ? this.filteredCategories.length : this.filteredItems.length;
  }

  private selectedItem(): BloatItem | undefined {
    if (this.mode === "categories") return undefined;
    return this.filteredItems[this.selectedIndex];
  }

  private selectedCategory(): BloatCategory | undefined {
    if (this.mode !== "categories") return undefined;
    return this.filteredCategories[this.selectedIndex];
  }

  private recomputeLists(keepKey?: string): void {
    const query = this.searchInput.getValue();
    const baseItems = this.mode === "timeline" ? this.report.items : this.report.largestItems;
    this.filteredItems = filterBloatItems(baseItems, query, this.categoryFilter);
    this.filteredCategories = filterBloatCategories(this.report.categories, query);

    const length = this.activeListLength();
    if (length === 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      return;
    }

    if (keepKey) {
      const idx =
        this.mode === "categories"
          ? this.filteredCategories.findIndex((c) => c.category === keepKey)
          : this.filteredItems.findIndex((item) => item.id === keepKey);
      if (idx >= 0) {
        this.selectedIndex = idx;
        return;
      }
    }

    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, length - 1));
  }

  private moveSelection(delta: number): void {
    const length = this.activeListLength();
    if (length === 0) return;
    this.selectedIndex = Math.max(0, Math.min(length - 1, this.selectedIndex + delta));
  }

  private listPageStep(): number {
    return Math.max(3, Math.min(10, Math.floor(this.maxOverlayRows() * 0.35)));
  }

  private openDetail(item: BloatItem): void {
    this.expandedItem = item;
    this.detailScrollOffset = 0;
    this.searchInput.focused = false;
    this.refresh();
  }

  private closeDetail(): void {
    this.expandedItem = undefined;
    this.detailScrollOffset = 0;
    this.searchInput.focused = this._focused;
    this.refresh();
  }

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) {
      this.done();
      return;
    }

    if (this.expandedItem) {
      if (
        this.keybindings.matches(data, "tui.select.cancel") ||
        this.keybindings.matches(data, "tui.select.confirm") ||
        matchesKey(data, "enter") ||
        matchesKey(data, "escape") ||
        data === "q"
      ) {
        this.closeDetail();
        return;
      }
      if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "up") || data === "k") {
        this.detailScrollOffset = Math.max(0, this.detailScrollOffset - 1);
        this.refresh();
        return;
      }
      if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "down") || data === "j") {
        const maxOffset = Math.max(0, this.lastDetailLineCount - this.lastDetailPageSize);
        this.detailScrollOffset = Math.min(maxOffset, this.detailScrollOffset + 1);
        this.refresh();
        return;
      }
      if (this.keybindings.matches(data, "tui.select.pageUp") || matchesKey(data, "pageUp")) {
        this.detailScrollOffset = Math.max(0, this.detailScrollOffset - this.lastDetailPageSize);
        this.refresh();
        return;
      }
      if (this.keybindings.matches(data, "tui.select.pageDown") || matchesKey(data, "pageDown")) {
        const maxOffset = Math.max(0, this.lastDetailLineCount - this.lastDetailPageSize);
        this.detailScrollOffset = Math.min(maxOffset, this.detailScrollOffset + this.lastDetailPageSize);
        this.refresh();
        return;
      }
      return;
    }

    if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "escape")) {
      this.done();
      return;
    }

    if (matchesKey(data, "tab")) {
      const currentKey = this.mode === "categories" ? this.selectedCategory()?.category : this.selectedItem()?.id;
      this.mode = nextViewMode(this.mode);
      if (this.mode === "categories") {
        this.categoryFilter = undefined;
      }
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      this.recomputeLists(currentKey);
      this.refresh();
      return;
    }

    if (matchesKey(data, "ctrl+u")) {
      if (this.searchInput.getValue().length > 0 || this.categoryFilter) {
        this.searchInput.setValue("");
        this.categoryFilter = undefined;
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.recomputeLists();
        this.refresh();
      }
      return;
    }

    if (this.keybindings.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) {
      if (this.mode === "categories") {
        const cat = this.selectedCategory();
        if (cat) {
          this.categoryFilter = cat.category;
          this.mode = "largest";
          this.selectedIndex = 0;
          this.scrollOffset = 0;
          this.recomputeLists();
          this.refresh();
        }
      } else {
        const item = this.selectedItem();
        if (item) {
          this.openDetail(item);
        }
      }
      return;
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
      this.moveSelection(-this.listPageStep());
      this.refresh();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageDown") || matchesKey(data, "pageDown")) {
      this.moveSelection(this.listPageStep());
      this.refresh();
      return;
    }

    const prevKey = this.mode === "categories" ? this.selectedCategory()?.category : this.selectedItem()?.id;
    const prevQuery = this.searchInput.getValue();
    this.searchInput.handleInput(data);
    if (this.searchInput.getValue() !== prevQuery) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      this.recomputeLists(prevKey);
    }
    this.refresh();
  }

  private headerUsageBadge(): string {
    const r = this.report;
    const parts: string[] = [];
    if (r.reportedTokens != null && r.contextWindow != null && r.contextWindow > 0) {
      const pct = r.contextPercent != null ? ` (${formatPercent(r.contextPercent)})` : "";
      parts.push(`${formatTokens(r.reportedTokens)}/${formatTokens(r.contextWindow)}${pct}`);
    } else if (r.reportedTokens != null) {
      parts.push(`${formatTokens(r.reportedTokens)} tok`);
    } else {
      parts.push(`est. ${formatTokens(r.estimatedTotalTokens)} tok`);
    }
    parts.push(`${r.messageCount} ${r.messageCount === 1 ? "msg" : "msgs"}`);
    if (r.compacted) parts.push("compacted");
    return parts.join(" · ");
  }

  private tokenColor(percent: number): "error" | "warning" | "accent" | "text" {
    if (percent >= 25) return "error";
    if (percent >= 12) return "warning";
    if (percent >= 5) return "accent";
    return "text";
  }

  private renderSummaryBar(contentWidth: number): string {
    const th = this.theme;
    const segments = formatCategorySummarySegments(this.report.categories, 5);
    if (segments.length === 0) {
      return th.fg("muted", "No active context items yet.");
    }
    const barBlocks = contentWidth >= 74 ? 5 : contentWidth >= 56 ? 3 : 0;
    const sep = th.fg("dim", " · ");
    const rendered = segments.map((seg) => {
      const label = th.fg("text", seg.category);
      const pct = th.fg(this.tokenColor(seg.percent), formatPercent(seg.percent));
      const bar = barBlocks > 0 ? ` ${th.fg("accent", renderBar(seg.percent, barBlocks))}` : "";
      return `${label} ${pct}${bar}`;
    });
    return truncateToWidth(rendered.join(sep), contentWidth, "…");
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const th = this.theme;
    const boxWidth = Math.max(28, width);
    const innerWidth = boxWidth - 2;
    const contentWidth = Math.max(1, innerWidth - 2);
    const border = (str: string) => th.fg("border", str);

    const frame = (content: string, preserveRaw = false): string => {
      const body = preserveRaw ? content : truncateToWidth(content, contentWidth, "…");
      const pad = Math.max(0, contentWidth - visibleWidth(body));
      return `${border("│")} ${body}${" ".repeat(pad)} ${border("│")}`;
    };

    const divider = (): string => `${border("├")}${border("─".repeat(innerWidth))}${border("┤")}`;

    const query = this.searchInput.getValue().trim();
    const hasFilter = query.length > 0 || Boolean(this.categoryFilter);
    const hints = bloatShortcuts({
      mode: this.mode,
      expanded: Boolean(this.expandedItem),
      hasSelection: this.activeListLength() > 0,
      hasFilter,
    });
    const shortcutRows = layoutShortcutRows(hints, contentWidth, visibleWidth);
    const footerLines = shortcutRows.length + 2; // divider + rows + bottom border

    const lines: string[] = [];
    lines.push(border(`╭${"─".repeat(innerWidth)}╮`));

    // Header
    const headingBase = this.expandedItem
      ? `Context Bloat · ${this.expandedItem.category}`
      : this.categoryFilter
        ? `Context Bloat · ${this.categoryFilter}`
        : "Context Bloat";
    const title = th.fg("accent", th.bold(headingBase));
    const badge = th.fg("dim", this.headerUsageBadge());
    const titleSpace = Math.max(1, contentWidth - visibleWidth(badge) - 1);
    const clippedTitle = truncateToWidth(title, titleSpace, "…");
    const headerGap = Math.max(1, contentWidth - visibleWidth(clippedTitle) - visibleWidth(badge));
    lines.push(frame(`${clippedTitle}${" ".repeat(headerGap)}${badge}`, true));

    if (this.expandedItem) {
      // Expanded full detail view
      const item = this.expandedItem;
      lines.push(divider());
      const subheader = `${item.seq === 0 ? "system" : `#${item.seq}`} · ${formatTokens(item.tokens)} tok (${formatPercent(item.percent)}) · ${sanitizeDisplayText(item.label)}`;
      lines.push(frame(th.fg("accent", subheader)));
      lines.push(divider());

      const headerLines = lines.length;
      const bodyBudget = Math.max(3, this.maxOverlayRows() - headerLines - footerLines);

      const wrapped: string[] = [];
      for (const rawLine of item.detailLines) {
        const chunks = wrapTextWithAnsi(rawLine || " ", contentWidth);
        wrapped.push(...(chunks.length > 0 ? chunks : [" "]));
      }

      const needsStatus = wrapped.length > bodyBudget;
      const pageSize = Math.max(1, bodyBudget - (needsStatus ? 1 : 0));
      this.lastDetailLineCount = wrapped.length;
      this.lastDetailPageSize = pageSize;
      const maxOffset = Math.max(0, wrapped.length - pageSize);
      this.detailScrollOffset = Math.max(0, Math.min(this.detailScrollOffset, maxOffset));

      const slice = wrapped.slice(this.detailScrollOffset, this.detailScrollOffset + pageSize);
      for (const line of slice) {
        lines.push(frame(th.fg("text", line)));
      }
      if (needsStatus) {
        const start = this.detailScrollOffset + 1;
        const end = Math.min(wrapped.length, this.detailScrollOffset + pageSize);
        lines.push(frame(th.fg("dim", `Lines ${start}–${end} of ${wrapped.length}`)));
      }
    } else {
      // Summary breakdown bar + filter input
      lines.push(divider());
      lines.push(frame(this.renderSummaryBar(contentWidth), true));
      lines.push(divider());
      const inputLine = this.searchInput.render(contentWidth)[0] ?? "";
      lines.push(frame(inputLine, true));
      lines.push(divider());

      const headerLines = lines.length;
      const bodyBudget = Math.max(3, this.maxOverlayRows() - headerLines - footerLines);

      const hasPreview = this.activeListLength() > 0 && bodyBudget >= 5;
      let previewSectionBudget = 0;
      let listSlotBudget = bodyBudget;
      if (hasPreview) {
        previewSectionBudget = Math.min(7, Math.max(3, Math.floor(bodyBudget * 0.36)));
        listSlotBudget = Math.max(1, bodyBudget - previewSectionBudget);
      }

      if (this.mode === "categories") {
        this.renderCategoriesList(lines, frame, contentWidth, listSlotBudget);
      } else {
        this.renderItemsList(lines, frame, contentWidth, listSlotBudget);
      }

      // Live preview pane
      if (hasPreview && previewSectionBudget >= 3) {
        const usedByList = lines.length - headerLines;
        const availablePreview = Math.max(3, bodyBudget - usedByList);
        const previewContentBudget = Math.max(1, Math.min(5, availablePreview - 2));

        lines.push(divider());
        if (this.mode === "categories") {
          const cat = this.selectedCategory();
          if (cat) {
            lines.push(
              frame(
                th.fg(
                  "muted",
                  `Top in ${cat.category} · ${formatTokens(cat.tokens)} tok (${formatPercent(cat.percent)}) · ${cat.count} ${cat.count === 1 ? "item" : "items"}`,
                ),
              ),
            );
            const shown = cat.topItems.slice(0, previewContentBudget);
            for (const item of shown) {
              const tokStr = `${formatTokens(item.tokens).padStart(5)} (${formatPercent(item.percent).padStart(3)})`;
              const row = `${th.fg(this.tokenColor(item.percent), tokStr)}  ${th.fg("text", sanitizeDisplayText(item.label))}`;
              lines.push(frame(row));
            }
          }
        } else {
          const item = this.selectedItem();
          if (item) {
            const meta = [
              `Preview · ${item.category}`,
              ...(item.seq > 0 ? [`#${item.seq}`] : []),
              `${formatTokens(item.tokens)} tok (${formatPercent(item.percent)})`,
              ...(item.lines > 0 ? [`${item.lines}L`] : []),
              ...(item.images > 0 ? [`${item.images} img`] : []),
            ].join(" · ");
            lines.push(frame(th.fg("muted", meta)));

            const rawWrapped: string[] = [];
            for (const rawLine of sanitizeDisplayText(item.preview).split("\n")) {
              const chunks = wrapTextWithAnsi(rawLine || " ", contentWidth);
              rawWrapped.push(...(chunks.length > 0 ? chunks : [" "]));
            }

            const willTruncate = rawWrapped.length > previewContentBudget;
            const shownCount =
              willTruncate && previewContentBudget > 1 ? previewContentBudget - 1 : previewContentBudget;
            const { lines: visiblePreview, remaining } = previewLines(rawWrapped.join("\n"), shownCount);
            for (const line of visiblePreview) {
              lines.push(frame(th.fg("text", line)));
            }
            if (remaining > 0 && shownCount < previewContentBudget) {
              lines.push(
                frame(
                  th.fg(
                    "dim",
                    `… (+${remaining} more ${remaining === 1 ? "line" : "lines"} · Enter to inspect)`,
                  ),
                ),
              );
            }
          }
        }
      }
    }

    // Shortcut helper footer (wrapped, always visible)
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

  private renderItemsList(
    lines: string[],
    frame: (content: string, preserveRaw?: boolean) => string,
    contentWidth: number,
    listSlotBudget: number,
  ): void {
    const th = this.theme;
    const total = this.filteredItems.length;
    if (total === 0) {
      const query = this.searchInput.getValue().trim();
      const emptyMsg =
        this.report.items.length === 0
          ? "Active context is empty."
          : query
            ? `No context items match "${sanitizeDisplayText(query)}".`
            : "No items in this category.";
      lines.push(frame(th.fg("muted", emptyMsg)));
      return;
    }

    const cap = Math.min(12, listSlotBudget);
    const needsScroll = total > cap;
    const maxVisible = Math.max(1, cap - (needsScroll ? 1 : 0));

    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + maxVisible) {
      this.scrollOffset = this.selectedIndex - maxVisible + 1;
    }
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, Math.max(0, total - maxVisible)));

    const slice = this.filteredItems.slice(this.scrollOffset, this.scrollOffset + maxVisible);
    const catWidth = Math.max(
      6,
      Math.min(11, Math.max(...slice.map((item) => visibleWidth(item.category)))),
    );
    const isTimeline = this.mode === "timeline";

    for (let i = 0; i < slice.length; i++) {
      const item = slice[i]!;
      const isSelected = this.scrollOffset + i === this.selectedIndex;
      const prefix = isSelected ? th.fg("accent", "▶ ") : "  ";
      const tokCol = formatTokens(item.tokens).padStart(5);
      const pctCol = formatPercent(item.percent).padStart(3);
      const metricPlain = isTimeline
        ? `${item.seq === 0 ? "sys" : `#${item.seq}`.padStart(3)} ${tokCol} (${pctCol}→${formatPercent(item.cumulativePercent).padStart(4)})`
        : `${tokCol} (${pctCol})`;
      const metricStyled = th.fg(this.tokenColor(item.percent), metricPlain);

      const catClipped = truncateToWidth(item.category, catWidth, "…");
      const catPad = " ".repeat(Math.max(1, catWidth - visibleWidth(catClipped) + 1));
      const catStyled = isSelected ? th.fg("accent", th.bold(catClipped)) : th.fg("muted", catClipped);

      const suffixPlain =
        item.images > 0
          ? `${item.images}img`
          : item.lines > 1
            ? `${item.lines}L`
            : "";
      const suffixWidth = suffixPlain ? visibleWidth(suffixPlain) + 2 : 0;

      const usedWidth = 2 + visibleWidth(metricPlain) + 2 + visibleWidth(catClipped) + catPad.length;
      const labelSpace = Math.max(6, contentWidth - usedWidth - suffixWidth);
      const displayLabel =
        item.role === "toolResult" && item.label.startsWith(`${item.category} `)
          ? item.label.slice(item.category.length + 1)
          : item.label;
      const cleanLabel = singleLine(displayLabel, labelSpace + 20);
      const clippedLabel = truncateToWidth(cleanLabel, labelSpace, "…");
      const labelStyled = isSelected ? th.fg("text", th.bold(clippedLabel)) : th.fg("text", clippedLabel);

      let row = `${prefix}${metricStyled}  ${catStyled}${catPad}${labelStyled}`;
      if (suffixPlain && contentWidth - visibleWidth(row) >= visibleWidth(suffixPlain) + 1) {
        const gap = contentWidth - visibleWidth(row) - visibleWidth(suffixPlain);
        row += `${" ".repeat(gap)}${th.fg("dim", suffixPlain)}`;
      }
      lines.push(frame(row, true));
    }

    if (total > maxVisible) {
      const start = this.scrollOffset + 1;
      const end = Math.min(total, this.scrollOffset + maxVisible);
      lines.push(frame(th.fg("dim", `Showing ${start}–${end} of ${total}`)));
    }
  }

  private renderCategoriesList(
    lines: string[],
    frame: (content: string, preserveRaw?: boolean) => string,
    contentWidth: number,
    listSlotBudget: number,
  ): void {
    const th = this.theme;
    const total = this.filteredCategories.length;
    if (total === 0) {
      lines.push(frame(th.fg("muted", "No matching categories.")));
      return;
    }

    const cap = Math.min(12, listSlotBudget);
    const needsScroll = total > cap;
    const maxVisible = Math.max(1, cap - (needsScroll ? 1 : 0));

    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + maxVisible) {
      this.scrollOffset = this.selectedIndex - maxVisible + 1;
    }
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, Math.max(0, total - maxVisible)));

    const slice = this.filteredCategories.slice(this.scrollOffset, this.scrollOffset + maxVisible);
    const nameWidth = Math.max(
      9,
      Math.min(16, Math.max(...slice.map((c) => visibleWidth(c.category)))),
    );
    const barWidth = contentWidth >= 68 ? 14 : contentWidth >= 52 ? 8 : 0;

    for (let i = 0; i < slice.length; i++) {
      const cat = slice[i]!;
      const isSelected = this.scrollOffset + i === this.selectedIndex;
      const prefix = isSelected ? th.fg("accent", "▶ ") : "  ";
      const clippedName = truncateToWidth(cat.category, nameWidth, "…");
      const namePad = " ".repeat(Math.max(1, nameWidth - visibleWidth(clippedName) + 1));
      const styledName = isSelected ? th.fg("accent", th.bold(clippedName)) : th.fg("text", clippedName);

      const tokCol = formatTokens(cat.tokens).padStart(5);
      const pctCol = formatPercent(cat.percent).padStart(3);
      const metric = th.fg(this.tokenColor(cat.percent), `${tokCol} (${pctCol})`);

      let barPart = "";
      if (barWidth > 0) {
        const blocks = renderBar(cat.percent, barWidth);
        const pad = " ".repeat(Math.max(0, barWidth - blocks.length));
        barPart = `  ${th.fg("accent", blocks)}${pad}`;
      }

      const metaPlain = `${cat.count} ${cat.count === 1 ? "item" : "items"} · max ${formatTokens(cat.maxItemTokens)}`;
      const base = `${prefix}${styledName}${namePad}${metric}${barPart}`;
      const remaining = contentWidth - visibleWidth(base) - 2;
      const metaPart =
        remaining >= 8 ? `  ${th.fg("dim", truncateToWidth(metaPlain, remaining, "…"))}` : "";

      lines.push(frame(`${base}${metaPart}`, true));
    }

    if (total > maxVisible) {
      const start = this.scrollOffset + 1;
      const end = Math.min(total, this.scrollOffset + maxVisible);
      lines.push(frame(th.fg("dim", `Showing ${start}–${end} of ${total} categories`)));
    }
  }
}

function parseBloatArgs(rawArgs: string): { mode: BloatViewMode; query?: string } {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { mode: "largest" };

  const [first, ...rest] = trimmed.split(/\s+/);
  const lower = first?.toLowerCase();
  if (lower === "largest" || lower === "size") {
    return { mode: "largest", query: rest.join(" ") || undefined };
  }
  if (lower === "categories" || lower === "category" || lower === "cat") {
    return { mode: "categories", query: rest.join(" ") || undefined };
  }
  if (lower === "timeline" || lower === "time" || lower === "chrono") {
    return { mode: "timeline", query: rest.join(" ") || undefined };
  }
  return { mode: "largest", query: trimmed };
}

function readSystemPromptOptions(ctx: ExtensionCommandContext): SystemPromptOptionsSnapshot | undefined {
  try {
    const opts = ctx.getSystemPromptOptions();
    if (!opts) return undefined;
    return {
      contextFiles: opts.contextFiles?.map((f) => ({ path: f.path, content: f.content })),
      activeTools: opts.activeTools,
    };
  } catch {
    return undefined;
  }
}

export default function contextBloatExtension(pi: ExtensionAPI) {
  pi.registerCommand("bloat", {
    description: "Inspect what is using context tokens in the current session",
    getArgumentCompletions(argumentPrefix: string) {
      const prefix = argumentPrefix.trim().toLowerCase();
      if (prefix.includes(" ")) return null;
      const views = [
        { value: "largest", label: "largest", description: "Sort active context items largest-first" },
        { value: "categories", label: "categories", description: "Group context usage by tool & role" },
        { value: "timeline", label: "timeline", description: "View context growth chronologically" },
      ];
      const matches = views.filter((v) => v.value.startsWith(prefix));
      return matches.length > 0 ? matches : null;
    },
    async handler(args, ctx) {
      if (!ctx.hasUI) return;

      const { mode, query } = parseBloatArgs(args);
      const projection = ctx.sessionManager.buildSessionProjection();
      const projectionEntries: ProjectedEntrySnapshot[] = projection.entries.map((entry) => ({
        sourceEntry: {
          id: entry.sourceEntry.id,
          type: entry.sourceEntry.type,
          timestamp: entry.sourceEntry.timestamp,
        },
        messages: entry.messages as unknown as ReadonlyArray<Record<string, unknown>>,
      }));

      const report = analyzeContextBloat({
        projectionEntries,
        contextUsage: ctx.getContextUsage(),
        systemPrompt: ctx.getSystemPrompt(),
        systemPromptOptions: readSystemPromptOptions(ctx),
      });

      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) =>
          new ContextBloatOverlay(tui, theme, keybindings, done, {
            report,
            initialMode: mode,
            initialQuery: query,
          }),
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "86%",
            minWidth: 50,
            maxWidth: 108,
            maxHeight: "88%",
          },
        },
      );
    },
  });
}
